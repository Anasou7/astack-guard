import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handle as preCompact } from '../scripts/hook-precompact.mjs';
import { handle as compactResume } from '../scripts/hook-compact-resume.mjs';
import { snapshotPath, readSnapshot } from '../lib/snapshot.mjs';

const PRECOMPACT_SCRIPT = fileURLToPath(new URL('../scripts/hook-precompact.mjs', import.meta.url));
const RESUME_SCRIPT = fileURLToPath(new URL('../scripts/hook-compact-resume.mjs', import.meta.url));

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  }).trim();
}

function makeTempEnv({ withGit = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'astack-guard-compact-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'repo');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  if (withGit) {
    git(cwd, 'init', '-b', 'feature/t3-5');
    git(cwd, 'config', 'user.email', 'test@example.com');
    git(cwd, 'config', 'user.name', 'Test User');
    writeFileSync(join(cwd, 'app.js'), 'export const x = 1;\n', 'utf8');
    git(cwd, 'add', 'app.js');
    git(cwd, 'commit', '-m', 'initial commit');
  }

  return {
    root,
    dataDir,
    cwd,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function writeTranscript(dir, name, entries) {
  const p = join(dir, name);
  writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return p;
}

test('PreCompact -> SessionStart[compact] round-trip captures git, transcript, invariants, and MISTAKES.md without OpenBrain', () => {
  const env = makeTempEnv();
  try {
    writeFileSync(join(env.cwd, 'app.js'), 'export const x = 2;\n', 'utf8');
    writeFileSync(join(env.cwd, 'MISTAKES.md'), '# Mistakes\n- Always run wt-package.sh after editing it.\n', 'utf8');

    const transcriptPath = writeTranscript(env.root, 'sess-1.jsonl', [
      { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Implement rate limiting on /api/jobs.' } },
      { type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>meta noise</system-reminder>' } },
      { type: 'user', origin: { kind: 'peer' }, message: { role: 'user', content: 'Peer subagent message should be ignored.' } },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: join(env.cwd, 'app.js') } }],
        },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu2', name: 'Edit', input: { file_path: join(env.cwd, 'failed.js') } }],
        },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: 'not found' }] },
      },
    ]);

    const preOut = preCompact(
      { session_id: 'sess-main-1', cwd: env.cwd, transcript_path: transcriptPath, trigger: 'auto' },
      { dataDir: env.dataDir, now: () => new Date('2026-12-18T12:00:00.000Z') },
    );
    assert.equal(preOut, null);

    const saved = readSnapshot(env.dataDir, 'sess-main-1');
    assert.ok(saved);
    assert.equal(saved.git.branch, 'feature/t3-5');
    assert.deepEqual(saved.transcript.recentUserPrompts, ['Implement rate limiting on /api/jobs.']);
    assert.deepEqual(saved.transcript.editedFiles, [join(env.cwd, 'app.js')]);

    const resumeOut = compactResume(
      { session_id: 'sess-main-1', cwd: env.cwd, source: 'compact' },
      { dataDir: env.dataDir },
    );
    assert.equal(resumeOut.hookSpecificOutput.hookEventName, 'SessionStart');
    const ctx = resumeOut.hookSpecificOutput.additionalContext;

    assert.match(ctx, /Non-Negotiable Invariants/);
    assert.match(ctx, /Branch: feature\/t3-5/);
    assert.match(ctx, /app\.js/);
    assert.match(ctx, /Implement rate limiting on \/api\/jobs\./);
    assert.match(ctx, /Always run wt-package\.sh after editing it\./);

    // Strictly no OpenBrain, DECISIONS.md, or HANDOFF.md references.
    assert.doesNotMatch(ctx, /openbrain/i);
    assert.doesNotMatch(ctx, /DECISIONS\.md/);
    assert.doesNotMatch(ctx, /HANDOFF\.md/);
    assert.doesNotMatch(ctx, /Peer subagent message/);
    assert.doesNotMatch(ctx, /failed\.js/);
  } finally {
    env.cleanup();
  }
});

test('nested concurrent sessions keep isolated snapshots keyed by session_id', () => {
  const env = makeTempEnv();
  try {
    const tMain = writeTranscript(env.root, 'main.jsonl', [
      { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Main direction chat prompt' } },
    ]);
    const tNested = writeTranscript(env.root, 'nested.jsonl', [
      { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Nested T3.5 task prompt' } },
    ]);

    preCompact({ session_id: 'sess-main', cwd: env.cwd, transcript_path: tMain }, { dataDir: env.dataDir });
    preCompact({ session_id: 'sess-nested-t35', cwd: env.cwd, transcript_path: tNested }, { dataDir: env.dataDir });

    assert.ok(existsSync(snapshotPath(env.dataDir, 'sess-main')));
    assert.ok(existsSync(snapshotPath(env.dataDir, 'sess-nested-t35')));

    const mainCtx = compactResume({ session_id: 'sess-main', cwd: env.cwd }, { dataDir: env.dataDir })
      .hookSpecificOutput.additionalContext;
    const nestedCtx = compactResume({ session_id: 'sess-nested-t35', cwd: env.cwd }, { dataDir: env.dataDir })
      .hookSpecificOutput.additionalContext;

    assert.match(mainCtx, /Main direction chat prompt/);
    assert.doesNotMatch(mainCtx, /Nested T3\.5 task prompt/);
    assert.match(nestedCtx, /Nested T3\.5 task prompt/);
    assert.doesNotMatch(nestedCtx, /Main direction chat prompt/);
  } finally {
    env.cleanup();
  }
});

test('SessionStart[compact] falls back to live git when snapshot is missing and handles non-git folders', () => {
  const gitEnv = makeTempEnv({ withGit: true });
  const plainEnv = makeTempEnv({ withGit: false });
  try {
    const out1 = compactResume({ session_id: 'no-prior-snap', cwd: gitEnv.cwd }, { dataDir: gitEnv.dataDir });
    assert.match(out1.hookSpecificOutput.additionalContext, /live fallback/);
    assert.match(out1.hookSpecificOutput.additionalContext, /Branch: feature\/t3-5/);

    const out2 = compactResume({ session_id: 'plain-sess', cwd: plainEnv.cwd }, { dataDir: plainEnv.dataDir });
    assert.match(out2.hookSpecificOutput.additionalContext, /not a git repository/);
  } finally {
    gitEnv.cleanup();
    plainEnv.cleanup();
  }
});

test('oversized MISTAKES.md is truncated and symlink escaping cwd is refused', () => {
  const env = makeTempEnv();
  try {
    writeFileSync(join(env.cwd, 'MISTAKES.md'), 'A'.repeat(5000), 'utf8');
    const out = compactResume({ session_id: 'big-mistakes', cwd: env.cwd }, { dataDir: env.dataDir });
    const ctx = out.hookSpecificOutput.additionalContext;
    assert.ok(ctx.length <= 6000);
    assert.match(ctx, /truncated; read MISTAKES\.md directly/);

    // Symlink escape check (skip gracefully if Windows privileges disallow file symlinks).
    const outsideFile = join(env.root, 'secret.txt');
    writeFileSync(outsideFile, 'OUTSIDE_SECRET_CONTENT', 'utf8');
    rmSync(join(env.cwd, 'MISTAKES.md'));
    let linked = false;
    try {
      symlinkSync(outsideFile, join(env.cwd, 'MISTAKES.md'));
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      const escapedOut = compactResume({ session_id: 'sym-test', cwd: env.cwd }, { dataDir: env.dataDir });
      assert.doesNotMatch(escapedOut.hookSpecificOutput.additionalContext, /OUTSIDE_SECRET_CONTENT/);
    }
  } finally {
    env.cleanup();
  }
});

test('PreCompact and SessionStart[compact] subprocesses work end-to-end and respect COUNCIL_CHILD=1', () => {
  const env = makeTempEnv();
  try {
    const payload = JSON.stringify({ session_id: 'subproc-1', cwd: env.cwd, trigger: 'manual' });
    const res1 = spawnSync(process.execPath, [PRECOMPACT_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PLUGIN_DATA: env.dataDir, COUNCIL_CHILD: '' },
    });
    assert.equal(res1.status, 0);
    assert.equal(res1.stdout, '');

    const res2 = spawnSync(process.execPath, [RESUME_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PLUGIN_DATA: env.dataDir, COUNCIL_CHILD: '' },
    });
    assert.equal(res2.status, 0);
    const parsed = JSON.parse(res2.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(parsed.hookSpecificOutput.additionalContext, /Branch: feature\/t3-5/);

    // COUNCIL_CHILD=1 must exit silently.
    const resChild = spawnSync(process.execPath, [RESUME_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PLUGIN_DATA: env.dataDir, COUNCIL_CHILD: '1' },
    });
    assert.equal(resChild.status, 0);
    assert.equal(resChild.stdout, '');

    // Malformed stdin must fail open (exit 0, empty stdout).
    const resBad = spawnSync(process.execPath, [RESUME_SCRIPT], {
      input: 'not-json',
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PLUGIN_DATA: env.dataDir, COUNCIL_CHILD: '' },
    });
    assert.equal(resBad.status, 0);
    assert.equal(resBad.stdout, '');
  } finally {
    env.cleanup();
  }
});
