import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifySearch } from '../lib/search-routing.mjs';
import { handle } from '../scripts/hook-search-routing.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/hook-search-routing.mjs', import.meta.url));

function setup({ explore = 'mcpServers:\n  - serena:\n      command: serena\n' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'astack-guard-routing-'));
  const cwd = join(dir, 'repo');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'pay.ts'), 'export function chargeCard() {}\n');
  writeFileSync(join(cwd, 'test.log'), 'FAIL one\n');
  const config = join(dir, 'config');
  mkdirSync(join(config, 'agents'), { recursive: true });
  if (explore !== null) writeFileSync(join(config, 'agents', 'Explore.md'), `---\nname: Explore\n${explore}---\nbody\n`);
  const dataDir = join(dir, 'data');
  const opts = { dataDir, env: { CLAUDE_CONFIG_DIR: config } };
  const main = (tool_name, tool_input, extra = {}) =>
    handle({ session_id: 's1', prompt_id: 'p1', cwd, tool_name, tool_input, ...extra }, opts);
  return {
    dir, cwd, config, dataDir, main,
    grep: (pattern = 'retry policy', extra) => main('Grep', { pattern }, extra),
    explore: (tool_name, tool_input, agent_id = 'a1') => main(tool_name, tool_input, { agent_id, agent_type: 'Explore' }),
    log: () => {
      const f = join(dataDir, 'search-routing', 'log.jsonl');
      return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const withEnv = (fn, opts) => async () => {
  const env = setup(opts);
  try { await fn(env); } finally { env.cleanup(); }
};
const decision = (out) => out?.hookSpecificOutput?.permissionDecision ?? 'pass';
const reason = (out) => out.hookSpecificOutput.permissionDecisionReason;

// --- What counts as a code search ---

test('classifySearch: repo-wide searches count', withEnv(({ cwd }) => {
  const cases = [
    ['Grep', { pattern: 'x y' }],
    ['Grep', { pattern: 'x y', path: 'src' }],
    ['Bash', { command: 'grep -rn "x y" src' }],
    ['Bash', { command: 'cd /repo && rg -n -g "*.ts" "x y"' }],
    ['Bash', { command: 'grep -n "x y" src/*.ts' }],
    ['Bash', { command: 'git grep -n "x y"' }],
    ['Bash', { command: 'git -C /repo grep "x y"' }],
    ['Bash', { command: 'find . -name "*.ts" | xargs grep -l "x y"' }],
    ['PowerShell', { command: 'Get-ChildItem -Recurse -Filter *.ts | Select-String -Pattern "x y"' }],
    ['PowerShell', { command: 'Select-String -Path src\\*.ts -Pattern "x y"' }],
  ];
  for (const [tool, input] of cases) {
    assert.equal(classifySearch(tool, input, cwd)?.pattern, 'x y', JSON.stringify(input));
  }
}));

test('classifySearch: single files, output filters and other commands do not count', withEnv(({ cwd }) => {
  const cases = [
    ['Grep', { pattern: 'FAIL', path: 'test.log' }],
    ['Bash', { command: 'grep -n FAIL test.log' }],
    ['Bash', { command: 'cd sub && grep -n FAIL other.log' }],
    ['Bash', { command: 'F=docs/plan.md; grep -n "x y" "$F" Dockerfile' }],
    ['Bash', { command: 'npm test 2>&1 | grep -i fail' }],
    ['Bash', { command: 'git log --oneline | grep fix' }],
    ['Bash', { command: 'echo "grep -rn foo src"' }],
    ['Bash', { command: 'git status' }],
    ['PowerShell', { command: 'Get-Content test.log | Select-String FAIL' }],
    ['PowerShell', { command: 'Select-String -Path test.log -Pattern FAIL' }],
    ['Read', { file_path: 'src/pay.ts' }],
  ];
  for (const [tool, input] of cases) {
    assert.equal(classifySearch(tool, input, cwd), null, JSON.stringify(input));
  }
}));

test('classifySearch: spots code symbols, not words, logs or docs', withEnv(({ cwd }) => {
  const symbol = (tool, input) => classifySearch(tool, input, cwd)?.symbol;
  assert.equal(symbol('Grep', { pattern: 'chargeCard' }), 'chargeCard');
  assert.equal(symbol('Grep', { pattern: '\\bcharge_card\\b' }), 'charge_card');
  assert.equal(symbol('Grep', { pattern: 'function charge' }), 'charge');
  assert.equal(symbol('Grep', { pattern: 'charge\\(' }), 'charge');
  assert.equal(symbol('Bash', { command: 'grep -rn -A 3 "class PaymentClient" src' }), 'PaymentClient');
  assert.equal(symbol('Bash', { command: 'rg -e chargeCard' }), 'chargeCard');
  for (const pattern of ['error', 'TODO', 'retry policy', 'chargeCard|refund', 'foo.*bar', 'max-width']) {
    assert.equal(symbol('Grep', { pattern }), null, pattern);
  }
  assert.equal(symbol('Grep', { pattern: 'chargeCard', glob: '*.md' }), null);
  assert.equal(symbol('Bash', { command: 'grep -rn --include=*.json chargeCard .' }), null);
}));

// --- Main chat: hand off after a few searches ---

test('main chat: first 3 searches pass, the 4th is blocked once, then searches pass', withEnv(({ grep }) => {
  assert.deepEqual([1, 2, 3].map(() => decision(grep())), ['pass', 'pass', 'pass']);
  const blocked = grep();
  assert.equal(decision(blocked), 'deny');
  assert.equal(blocked.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(reason(blocked), /subagent_type "Explore"/);
  assert.equal(decision(grep()), 'pass');
  assert.equal(decision(grep()), 'pass');
}));

test('main chat: a new user message starts a new count', withEnv(({ grep }) => {
  for (let i = 0; i < 3; i++) grep();
  assert.equal(decision(grep('x y', { prompt_id: 'p2' })), 'pass');
  assert.equal(decision(grep()), 'deny');
}));

test('main chat: no block once the request was already handed to Explore', withEnv(({ main, grep }) => {
  main('Agent', { subagent_type: 'Explore', prompt: 'q' });
  assert.deepEqual([1, 2, 3, 4, 5].map(() => decision(grep())), Array(5).fill('pass'));
}));

test('main chat: starting a different agent does not count as a hand-off', withEnv(({ main, grep }) => {
  main('Agent', { subagent_type: 'general-purpose', prompt: 'q' });
  for (let i = 0; i < 3; i++) grep();
  assert.equal(decision(grep()), 'deny');
}));

test('other subagents are never blocked', withEnv(({ grep }) => {
  const as = { agent_id: 'g1', agent_type: 'general-purpose' };
  assert.deepEqual([1, 2, 3, 4, 5].map(() => decision(grep('chargeCard', as))), Array(5).fill('pass'));
}));

// --- Inside Explore: Serena first for symbols ---

test('Explore: a symbol search is blocked once per run and names the Serena tools', withEnv(({ explore }) => {
  const blocked = explore('Grep', { pattern: 'chargeCard' });
  assert.equal(decision(blocked), 'deny');
  assert.match(reason(blocked), /mcp__serena__find_symbol/);
  assert.match(reason(blocked), /mcp__serena__find_referencing_symbols/);
  assert.equal(decision(explore('Grep', { pattern: 'chargeCard' })), 'pass');
  assert.equal(decision(explore('Grep', { pattern: 'chargeCard' }, 'a2')), 'deny');
}));

test('Explore: text searches pass', withEnv(({ explore }) => {
  assert.deepEqual([1, 2, 3, 4, 5].map(() => decision(explore('Grep', { pattern: 'retry policy' }))), Array(5).fill('pass'));
}));

test('Explore: no block once the run has used Serena', withEnv(({ explore }) => {
  assert.equal(explore('mcp__serena__find_symbol', { name_path: 'chargeCard' }), null);
  assert.equal(decision(explore('Grep', { pattern: 'chargeCard' })), 'pass');
}));

// --- Safety ---

for (const [name, explore] of [['is missing', null], ['has no Serena', 'model: haiku\n']]) {
  test(`stays silent when the Explore override ${name}`, withEnv(({ grep, explore: ex }) => {
    assert.deepEqual([1, 2, 3, 4].map(() => decision(grep())), Array(4).fill('pass'));
    assert.equal(decision(ex('Grep', { pattern: 'chargeCard' })), 'pass');
  }, { explore }));
}

test('stays silent when session or prompt ids are missing or unsafe', withEnv(({ grep, dataDir }) => {
  for (const extra of [{ session_id: '../../evil' }, { prompt_id: undefined }, { prompt_id: '../evil' }]) {
    assert.deepEqual([1, 2, 3, 4].map(() => decision(grep('x y', extra))), Array(4).fill('pass'));
  }
  assert.equal(existsSync(dataDir), false);
}));

test('log records blocks, hand-offs and Serena calls without search text or paths', withEnv(({ grep, main, explore, log }) => {
  for (let i = 0; i < 4; i++) grep('secret phrase');
  main('Agent', { subagent_type: 'Explore', prompt: 'secret phrase' });
  explore('Grep', { pattern: 'chargeCard' });
  explore('mcp__serena__find_symbol', { name_path: 'chargeCard' });
  assert.deepEqual(log().map((e) => e.event), ['blocked-main', 'handed-off', 'blocked-explore', 'serena-call']);
  assert.equal(log()[1].afterBlock, true);
  assert.equal(log()[3].tool, 'find_symbol');
  assert.doesNotMatch(JSON.stringify(log()), /secret phrase|chargeCard|repo/);
}));

test('real script: parallel searches produce exactly one block', withEnv(async ({ cwd, config, dataDir }) => {
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { ...process.env, COUNCIL_CHILD: '', CLAUDE_PLUGIN_DATA: dataDir, CLAUDE_CONFIG_DIR: config },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
    child.stdin.end(JSON.stringify({ session_id: 's1', prompt_id: 'p1', cwd, tool_name: 'Grep', tool_input: { pattern: 'x y' } }));
  });
  const outs = await Promise.all(Array.from({ length: 10 }, run));
  assert.equal(outs.filter((o) => o.includes('"deny"')).length, 1);
}));

test('real script: bad input fails open', () => {
  const res = spawnSync(process.execPath, [SCRIPT], { input: '{nope', encoding: 'utf8', env: { ...process.env, COUNCIL_CHILD: '' } });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
});

test('hooks.json runs the search-routing hook for every tool it handles, and only those', () => {
  const cfg = JSON.parse(readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));
  const group = cfg.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes('hook-search-routing.mjs')));
  assert.ok(group, 'hook-search-routing.mjs is not registered');
  // Claude Code tests a matcher holding ".*" as an unanchored regular expression.
  const matcher = new RegExp(group.matcher);
  for (const tool of ['Grep', 'Bash', 'PowerShell', 'Agent', 'mcp__serena__find_symbol']) assert.equal(matcher.test(tool), true, tool);
  for (const tool of ['Read', 'BashOutput', 'ListAgents', 'mcp__openbrain__add_note']) assert.equal(matcher.test(tool), false, tool);
});
