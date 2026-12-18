import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isCodeOrScriptFile, isVerificationCommand } from '../lib/verify-gate.mjs';
import { handle } from '../scripts/hook-verify-stop.mjs';

const STOP_SCRIPT = fileURLToPath(new URL('../scripts/hook-verify-stop.mjs', import.meta.url));

function makeTranscript(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'astack-guard-stop-'));
  const file = join(dir, 'transcript.jsonl');
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function userPrompt(text) {
  return { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: text } };
}

function toolUse(id, name, input) {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } };
}

function toolResult(id, content = 'ok', isError = false) {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  };
}

test('isCodeOrScriptFile distinguishes code/scripts from docs/plans/assets', () => {
  assert.equal(isCodeOrScriptFile('src/server.ts'), true);
  assert.equal(isCodeOrScriptFile('scripts/wt-package.sh'), true);
  assert.equal(isCodeOrScriptFile('scripts/make-package.sh'), true);
  assert.equal(isCodeOrScriptFile('tools/check.ps1'), true);
  assert.equal(isCodeOrScriptFile('services/planner/main.py'), true);
  assert.equal(isCodeOrScriptFile('cmd/api/jobs.go'), true);
  assert.equal(isCodeOrScriptFile('Dockerfile'), true);
  assert.equal(isCodeOrScriptFile('scripts/deploy-helper'), true);

  assert.equal(isCodeOrScriptFile('docs/superpowers/plans/2026-12-18-plan.md'), false);
  assert.equal(isCodeOrScriptFile('README.md'), false);
  assert.equal(isCodeOrScriptFile('MISTAKES.md'), false);
  assert.equal(isCodeOrScriptFile('notes.txt'), false);
  assert.equal(isCodeOrScriptFile('assets/logo.png'), false);
});

test('isVerificationCommand accepts test/build/lint/script runs and ignores read-only inspection', () => {
  assert.equal(isVerificationCommand('node --test "guard/test/*.test.mjs"'), true);
  assert.equal(isVerificationCommand('go test ./...'), true);
  assert.equal(isVerificationCommand('pytest -q'), true);
  assert.equal(isVerificationCommand('cd web && npm run build'), true);
  assert.equal(isVerificationCommand('flutter analyze'), true);
  assert.equal(isVerificationCommand('bash -n scripts/wt-package.sh'), true);
  assert.equal(isVerificationCommand('./scripts/make-package.sh --dry-run', ['scripts/make-package.sh']), true);

  assert.equal(isVerificationCommand('git status'), false);
  assert.equal(isVerificationCommand('git diff --stat'), false);
  assert.equal(isVerificationCommand('ls -la'), false);
  assert.equal(isVerificationCommand('Get-Content app.js'), false);
});

test('Stop hook blocks when code/script is edited with no verification after the last edit', () => {
  const t1 = makeTranscript([
    userPrompt('Fix wt-package.sh'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\scripts\\wt-package.sh' }),
    toolResult('e1', 'updated'),
    toolUse('b1', 'Bash', { command: 'git diff scripts/wt-package.sh' }),
    toolResult('b1', 'diff output'),
  ]);
  try {
    const out = handle({ session_id: 's1', stop_hook_active: false, transcript_path: t1.file });
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /wt-package\.sh/);
  } finally {
    t1.cleanup();
  }
});

test('Stop hook blocks when code is edited AGAIN after an earlier test run', () => {
  const t = makeTranscript([
    userPrompt('Update jobs.go'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\jobs.go' }),
    toolResult('e1'),
    toolUse('b1', 'Bash', { command: 'go test ./...' }),
    toolResult('b1', 'PASS'),
    toolUse('e2', 'Edit', { file_path: 'E:\\Repo\\jobs.go' }),
    toolResult('e2'),
  ]);
  try {
    const out = handle({ session_id: 's1', stop_hook_active: false, transcript_path: t.file });
    assert.equal(out.decision, 'block');
  } finally {
    t.cleanup();
  }
});

test('Stop hook blocks if the only post-edit test call was rejected by the user', () => {
  const t = makeTranscript([
    userPrompt('Fix main.py'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\main.py' }),
    toolResult('e1'),
    toolUse('b1', 'Bash', { command: 'pytest' }),
    toolResult('b1', "The user doesn't want to proceed with this tool use. The tool use was rejected.", true),
  ]);
  try {
    const out = handle({ session_id: 's1', stop_hook_active: false, transcript_path: t.file });
    assert.equal(out.decision, 'block');
  } finally {
    t.cleanup();
  }
});

test('Stop hook allows stop when verified after last edit (including script syntax check)', () => {
  const t = makeTranscript([
    userPrompt('Fix wt-package.sh'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\scripts\\wt-package.sh' }),
    toolResult('e1'),
    toolUse('b1', 'Bash', { command: 'bash -n scripts/wt-package.sh' }),
    toolResult('b1', ''),
  ]);
  try {
    const out = handle({ session_id: 's1', stop_hook_active: false, transcript_path: t.file });
    assert.equal(out, null);
  } finally {
    t.cleanup();
  }
});

test('Stop hook allows stop on stop_hook_active, Q&A, plan-only, doc-only, failed edit, and prior-turn edits', () => {
  // 1. stop_hook_active loop guard
  const tLoop = makeTranscript([
    userPrompt('Edit app.ts'),
    toolUse('e1', 'Write', { file_path: 'E:\\Repo\\app.ts' }),
    toolResult('e1'),
  ]);
  try {
    assert.equal(handle({ session_id: 's1', stop_hook_active: true, transcript_path: tLoop.file }), null);
  } finally {
    tLoop.cleanup();
  }

  // 2. Plan-only & doc-only turn (never collides with astack-council)
  const tPlan = makeTranscript([
    userPrompt('Write implementation plan'),
    toolUse('w1', 'Write', { file_path: 'E:\\Repo\\docs\\superpowers\\plans\\2026-12-18-export.md' }),
    toolResult('w1'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\README.md' }),
    toolResult('e1'),
  ]);
  try {
    assert.equal(handle({ session_id: 's1', stop_hook_active: false, transcript_path: tPlan.file }), null);
  } finally {
    tPlan.cleanup();
  }

  // 3. Q&A turn after an older unverified turn
  const tQa = makeTranscript([
    userPrompt('Edit app.ts'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\app.ts' }),
    toolResult('e1'),
    userPrompt('What does app.ts do?'),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'It handles auth.' }] } },
  ]);
  try {
    assert.equal(handle({ session_id: 's1', stop_hook_active: false, transcript_path: tQa.file }), null);
  } finally {
    tQa.cleanup();
  }

  // 4. Failed edit call (file was not modified)
  const tErr = makeTranscript([
    userPrompt('Edit app.ts'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\app.ts' }),
    toolResult('e1', 'old_string not found', true),
  ]);
  try {
    assert.equal(handle({ session_id: 's1', stop_hook_active: false, transcript_path: tErr.file }), null);
  } finally {
    tErr.cleanup();
  }
});

test('hook-verify-stop subprocess blocks unverified edit, respects COUNCIL_CHILD=1, and fails open', () => {
  const t = makeTranscript([
    userPrompt('Fix app.js'),
    toolUse('e1', 'Edit', { file_path: 'E:\\Repo\\app.js' }),
    toolResult('e1'),
  ]);
  try {
    const payload = JSON.stringify({ session_id: 's1', stop_hook_active: false, transcript_path: t.file });

    const resBlock = spawnSync(process.execPath, [STOP_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '' },
    });
    assert.equal(resBlock.status, 0);
    const parsed = JSON.parse(resBlock.stdout);
    assert.equal(parsed.decision, 'block');

    const resChild = spawnSync(process.execPath, [STOP_SCRIPT], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '1' },
    });
    assert.equal(resChild.status, 0);
    assert.equal(resChild.stdout, '');

    const resBad = spawnSync(process.execPath, [STOP_SCRIPT], {
      input: 'invalid-json',
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '' },
    });
    assert.equal(resBad.status, 0);
    assert.equal(resBad.stdout, '');
  } finally {
    t.cleanup();
  }
});
