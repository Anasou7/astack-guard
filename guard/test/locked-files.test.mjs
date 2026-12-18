import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseLockRules, matchLockedFile, checkLockedEdit } from '../lib/locked-files.mjs';
import { handle } from '../scripts/hook-locked-files.mjs';

const LOCKED_SCRIPT = fileURLToPath(new URL('../scripts/hook-locked-files.mjs', import.meta.url));

function makeRepo({ lockContent = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'astack-guard-locked-'));
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  if (lockContent !== null) {
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'locked-files.txt'), lockContent, 'utf8');
  }
  return { root, cwd, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('Guard D has zero effect when .claude/locked-files.txt does not exist', () => {
  const repo = makeRepo({ lockContent: null });
  try {
    assert.equal(
      handle({ tool_name: 'Edit', cwd: repo.cwd, tool_input: { file_path: join(repo.cwd, 'migrations', '001.sql') } }),
      null,
    );
    assert.equal(
      handle({ tool_name: 'Write', cwd: repo.cwd, tool_input: { file_path: join(repo.cwd, '.claude', 'locked-files.txt') } }),
      null,
    );
  } finally {
    repo.cleanup();
  }
});

test('parseLockRules and matchLockedFile handle globs, comments, directory shorthand, basenames, and negations', () => {
  const rules = parseLockRules([
    '# Protected files',
    '',
    'migrations/**',
    '!migrations/README.md',
    'config/prod.json',
    'scripts/',
    '*.lock',
    '**/schema.prisma',
  ].join('\n'));

  assert.equal(matchLockedFile('migrations/001_init.sql', rules).locked, true);
  assert.equal(matchLockedFile('migrations/sub/002.sql', rules).locked, true);
  assert.equal(matchLockedFile('migrations/README.md', rules).locked, false);
  assert.equal(matchLockedFile('config/prod.json', rules).locked, true);
  assert.equal(matchLockedFile('config/dev.json', rules).locked, false);
  assert.equal(matchLockedFile('scripts/release.sh', rules).locked, true);
  assert.equal(matchLockedFile('Cargo.lock', rules).locked, true);
  assert.equal(matchLockedFile('apps/web/yarn.lock', rules).locked, true);
  assert.equal(matchLockedFile('schema.prisma', rules).locked, true);
  assert.equal(matchLockedFile('services/api/prisma/schema.prisma', rules).locked, true);
  assert.equal(matchLockedFile('src/app.ts', rules).locked, false);
});

test('Guard D returns permissionDecision: ask on locked files, self-protects locked-files.txt, and enforces inside subagents', () => {
  const repo = makeRepo({
    lockContent: '# Lock migrations & prod config\nmigrations/**\n!migrations/README.md\nconfig/prod.json\n',
  });
  try {
    // Locked migration file via Edit
    const hit1 = handle({
      tool_name: 'Edit',
      cwd: repo.cwd,
      tool_input: { file_path: join(repo.cwd, 'migrations', '20261218_init.sql') },
    });
    assert.equal(hit1.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(hit1.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(hit1.hookSpecificOutput.permissionDecisionReason, /migrations\/20261218_init\.sql/);
    assert.match(hit1.hookSpecificOutput.permissionDecisionReason, /migrations\/\*\*/);

    // Negated exception -> allowed
    assert.equal(
      handle({
        tool_name: 'Edit',
        cwd: repo.cwd,
        tool_input: { file_path: join(repo.cwd, 'migrations', 'README.md') },
      }),
      null,
    );

    // Self-protection of .claude/locked-files.txt
    const selfHit = handle({
      tool_name: 'Write',
      cwd: repo.cwd,
      tool_input: { file_path: join(repo.cwd, '.claude', 'locked-files.txt') },
    });
    assert.equal(selfHit.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(selfHit.hookSpecificOutput.permissionDecisionReason, /self-protected/);

    // Subagent edit on a locked file is STILL gated (NOT exempted!)
    const subHit = handle({
      tool_name: 'Edit',
      cwd: repo.cwd,
      agent_id: 'sub_42',
      agent_type: 'worker',
      tool_input: { file_path: join(repo.cwd, 'config', 'prod.json') },
    });
    assert.equal(subHit.hookSpecificOutput.permissionDecision, 'ask');

    // NotebookEdit uses notebook_path
    const nbHit = handle({
      tool_name: 'NotebookEdit',
      cwd: repo.cwd,
      tool_input: { notebook_path: join(repo.cwd, 'migrations', 'scratch.ipynb') },
    });
    assert.equal(nbHit.hookSpecificOutput.permissionDecision, 'ask');

    // Unlocked file and out-of-repo file pass silently
    assert.equal(
      handle({ tool_name: 'Edit', cwd: repo.cwd, tool_input: { file_path: join(repo.cwd, 'src', 'index.ts') } }),
      null,
    );
    assert.equal(
      handle({ tool_name: 'Edit', cwd: repo.cwd, tool_input: { file_path: join(repo.root, 'outside.txt') } }),
      null,
    );
  } finally {
    repo.cleanup();
  }
});

test('symlinked .claude/locked-files.txt pointing outside cwd is refused safely', () => {
  const repo = makeRepo({ lockContent: null });
  try {
    const outsideLock = join(repo.root, 'outside-locks.txt');
    writeFileSync(outsideLock, '**\n', 'utf8');
    mkdirSync(join(repo.cwd, '.claude'), { recursive: true });
    let linked = false;
    try {
      symlinkSync(outsideLock, join(repo.cwd, '.claude', 'locked-files.txt'));
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      assert.equal(checkLockedEdit(join(repo.cwd, 'src', 'app.ts'), repo.cwd), null);
    }
  } finally {
    repo.cleanup();
  }
});

test('hook-locked-files subprocess emits ask JSON, respects COUNCIL_CHILD=1, and fails open', () => {
  const repo = makeRepo({ lockContent: 'migrations/**\n' });
  try {
    const payload = JSON.stringify({
      tool_name: 'Edit',
      cwd: repo.cwd,
      tool_input: { file_path: join(repo.cwd, 'migrations', '001.sql') },
    });

    const resAsk = spawnSync(process.execPath, [LOCKED_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '' },
    });
    assert.equal(resAsk.status, 0);
    assert.equal(JSON.parse(resAsk.stdout).hookSpecificOutput.permissionDecision, 'ask');

    const resChild = spawnSync(process.execPath, [LOCKED_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '1' },
    });
    assert.equal(resChild.status, 0);
    assert.equal(resChild.stdout, '');

    const resBad = spawnSync(process.execPath, [LOCKED_SCRIPT], {
      input: '{bad json',
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '' },
    });
    assert.equal(resBad.status, 0);
    assert.equal(resBad.stdout, '');
  } finally {
    repo.cleanup();
  }
});
