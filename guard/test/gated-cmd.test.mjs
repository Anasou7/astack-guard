import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { classifyCommand } from '../lib/gated-commands.mjs';
import { handle } from '../scripts/hook-gated-cmd.mjs';

const GATED_SCRIPT = fileURLToPath(new URL('../scripts/hook-gated-cmd.mjs', import.meta.url));

const MUST_ASK = [
  ['git merge --ff-only feature/t3-5', 'git-merge'],
  ['git -C "E:\\Coding Workspace\\Tracking" merge main', 'git-merge'],
  ['git pull origin main', 'git-merge'],
  ['git rebase main', 'git-merge'],
  ['git cherry-pick abc1234', 'git-merge'],
  ['git fetch . t3.4-planner:master', 'git-merge'],
  ['git fetch origin +feat:refs/heads/main', 'git-merge'],
  ['git branch -D old-feature', 'git-merge'],
  ['git branch -f master HEAD', 'git-merge'],
  ['git push origin main', 'git-push'],
  ['git push --force-with-lease', 'git-push'],
  ['git reset --hard HEAD~1', 'git-destructive'],
  ['git clean -fd', 'git-destructive'],
  ['git clean -xdf', 'git-destructive'],
  ['git checkout -- .', 'git-destructive'],
  ['git checkout --force main', 'git-destructive'],
  ['git restore .', 'git-destructive'],
  ['git restore --worktree .', 'git-destructive'],
  ['git stash drop', 'git-destructive'],
  ['git stash clear', 'git-destructive'],
  ['rm -rf dist/', 'destructive-delete'],
  ['rm -fr ./tmp', 'destructive-delete'],
  ['Remove-Item -Path .\\dist -Recurse -Force', 'destructive-delete'],
  ['wrangler deploy', 'deploy-release'],
  ['npx wrangler pages deploy ./out', 'deploy-release'],
  ['vercel --prod', 'deploy-release'],
  ['fly deploy', 'deploy-release'],
  ['supabase functions deploy auth', 'deploy-release'],
  ['supabase db push', 'migration-db'],
  ['npx prisma migrate deploy', 'migration-db'],
  ['alembic upgrade head', 'migration-db'],
  ['docker volume rm data_vol', 'destructive-delete'],
  ['docker system prune -f', 'destructive-delete'],
  ['psql -c "DROP TABLE users;"', 'migration-db'],
  ['echo ok && git merge dev', 'git-merge'],
  ['bash -c "git push origin main"', 'git-push'],
  ['pwsh -Command "git reset --hard"', 'git-destructive'],
  ['echo $(git push origin main)', 'git-push'],
  ['"C:\\Program Files\\Git\\cmd\\git.exe" merge dev', 'git-merge'],
];

const MUST_PASS = [
  'git status',
  'git diff --stat',
  'git log -5 --oneline',
  'git add src/app.js',
  'git commit -m "guard against git merge and git push without go"',
  'git fetch',
  'git fetch origin',
  'git fetch https://github.com/org/repo.git',
  'git fetch git@github.com:org/repo.git',
  'git -C C:\\Users\\me\\repo fetch origin',
  'git push --dry-run origin main',
  'git push -n origin main',
  'git clean -n',
  'git clean -nd',
  'git branch -a',
  'git branch -d merged-branch',
  'git checkout -b new-feature',
  'git restore --staged .',
  'git reset --soft HEAD~1',
  'git merge --help',
  'npm install lodash',
  'pip install pytest',
  'npm test',
  'go test ./...',
  'node --test "guard/test/*.test.mjs"',
  'grep "git push" CLAUDE.md',
  'Remove-Item .\\dist -Recurse -Force -WhatIf',
  'kubectl apply -f manifest.yaml --dry-run=client',
  "cat <<'EOF'\ngit merge main\ngit push --force\nrm -rf /\nEOF",
];

test('classifyCommand catches all required gated/destructive commands', () => {
  for (const [cmd, expectedCategory] of MUST_ASK) {
    const match = classifyCommand(cmd);
    assert.ok(match, `Expected gated match for: ${cmd}`);
    assert.equal(match.category, expectedCategory, `Wrong category for: ${cmd}`);
  }
});

test('classifyCommand passes safe, dry-run, commit, install, and quoted-text commands', () => {
  for (const cmd of MUST_PASS) {
    const match = classifyCommand(cmd);
    assert.equal(match, null, `Unexpected gated match (${match?.rule}) for: ${cmd}`);
  }
});

test('hook-gated-cmd returns PreToolUse permissionDecision: ask for Bash and PowerShell', () => {
  const bashOut = handle({ tool_name: 'Bash', tool_input: { command: 'git fetch . t3.4-planner:master' } });
  assert.equal(bashOut.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(bashOut.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(bashOut.hookSpecificOutput.permissionDecisionReason, /git fetch refspec/);

  const psOut = handle({ tool_name: 'PowerShell', tool_input: { command: 'git merge --ff-only t3.5' } });
  assert.equal(psOut.hookSpecificOutput.permissionDecision, 'ask');

  const safeOut = handle({ tool_name: 'Bash', tool_input: { command: 'git commit -m "clean commit"' } });
  assert.equal(safeOut, null);
});

test('hook-gated-cmd subprocess emits ask JSON, and fails open', () => {
  const resAsk = spawnSync(process.execPath, [GATED_SCRIPT], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }),
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(resAsk.status, 0);
  const parsed = JSON.parse(resAsk.stdout);
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'ask');


  const resBad = spawnSync(process.execPath, [GATED_SCRIPT], {
    input: '{{{bad',
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(resBad.status, 0);
  assert.equal(resBad.stdout, '');
});

const human = (text) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: text } });
const said = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const callTool = (id, command) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});

test('ask reason includes the Bash description and Claude\'s message before the tool call', () => {
  const entries = [
    human('old prompt'),
    said('Old text from an earlier turn.'),
    human('Publish the branch'),
    said('Pushing the branch so the PR can be opened.'),
    callTool('t1', 'git push origin feat'),
    said('Text after the call must not be used.'),
  ];
  const out = handle(
    {
      tool_name: 'Bash',
      tool_use_id: 't1',
      transcript_path: 'x',
      tool_input: { command: 'git push origin feat', description: 'Push feat branch to origin' },
    },
    { loadTranscript: () => entries },
  );
  const reason = out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /gated action \(git-push/);
  assert.match(reason, /What Claude says this command does: Push feat branch to origin/);
  assert.match(reason, /Claude's last message before this command: "Pushing the branch so the PR can be opened\."/);
  assert.doesNotMatch(reason, /Old text|after the call/);
});

test('ask reason falls back to latest text in the turn when tool_use is not in the transcript yet', () => {
  const entries = [human('old'), said('stale'), human('go'), said('Merging feature into main as approved.')];
  const reason = handle(
    { tool_name: 'Bash', tool_use_id: 'missing', tool_input: { command: 'git merge feature' } },
    { loadTranscript: () => entries },
  ).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /"Merging feature into main as approved\."/);
  assert.doesNotMatch(reason, /What Claude says/);
});

test('ask reason says no reason was given when there is no description or text this turn', () => {
  const entries = [human('old'), said('stale from earlier turn'), human('do it'), callTool('t9', 'git push')];
  const reason = handle(
    { tool_name: 'Bash', tool_use_id: 't9', tool_input: { command: 'git push' } },
    { loadTranscript: () => entries },
  ).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /Claude gave no reason for this command/);
  assert.doesNotMatch(reason, /stale/);
});

test('ask reason clips long text and survives a transcript loader that throws', () => {
  const long = 'word '.repeat(400);
  const reason = handle(
    { tool_name: 'Bash', tool_input: { command: 'git push', description: long } },
    { loadTranscript: () => { throw new Error('boom'); } },
  ).hookSpecificOutput.permissionDecisionReason;
  const line = reason.split('\n').find((l) => l.startsWith('What Claude says'));
  assert.ok(line.length <= 'What Claude says this command does: '.length + 300);
  assert.match(line, /…$/);
});

test('hook-gated-cmd subprocess reads the real transcript file for the reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'astack-guard-gated-'));
  try {
    const file = join(dir, 't.jsonl');
    const entries = [human('ship it'), said('Pushing so CI runs on the fix.'), callTool('t2', 'git push')];
    writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const res = spawnSync(process.execPath, [GATED_SCRIPT], {
      input: JSON.stringify({ tool_name: 'Bash', tool_use_id: 't2', transcript_path: file, tool_input: { command: 'git push' } }),
      encoding: 'utf8',
      env: { ...process.env },
    });
    assert.equal(res.status, 0);
    assert.match(JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason, /Pushing so CI runs on the fix\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
