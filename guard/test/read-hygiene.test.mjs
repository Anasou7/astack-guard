import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isSubagent, countTextLines, checkReadToolInput, checkShellReadCommand } from '../lib/read-hygiene.mjs';
import { handle } from '../scripts/hook-read-hygiene.mjs';

const HYGIENE_SCRIPT = fileURLToPath(new URL('../scripts/hook-read-hygiene.mjs', import.meta.url));

function makeLines(count, trailingNewline = true) {
  const lines = Array.from({ length: count }, (_, i) => `line ${i + 1}`);
  return lines.join('\n') + (trailingNewline ? '\n' : '');
}

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'astack-guard-hygiene-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('isSubagent detects agent_id, agent_type, and /subagents/ transcript path while preserving main sessions', () => {
  assert.equal(isSubagent({ agent_id: 'sub_123' }), true);
  assert.equal(isSubagent({ agent_type: 'Explore' }), true);
  assert.equal(isSubagent({ transcript_path: 'C:\\Users\\x\\.claude\\projects\\p\\abc\\subagents\\agent-1.jsonl' }), true);
  assert.equal(isSubagent({ session_id: 'main-1', transcript_path: 'C:\\Users\\x\\.claude\\projects\\p\\main.jsonl' }), false);
  assert.equal(isSubagent({}), false);
});

test('countTextLines counts exact boundary lines, skips binaries and missing files, and caps huge scans', () => {
  const env = makeTempDir();
  try {
    const f500 = join(env.dir, 'exact500.txt');
    const f501 = join(env.dir, 'over501.txt');
    const fNoTrail = join(env.dir, 'notrail501.txt');
    const fBin = join(env.dir, 'blob.dat');
    const fPng = join(env.dir, 'img.png');
    const fHuge = join(env.dir, 'huge.log');

    writeFileSync(f500, makeLines(500, true), 'utf8');
    writeFileSync(f501, makeLines(501, true), 'utf8');
    writeFileSync(fNoTrail, makeLines(501, false), 'utf8');
    writeFileSync(fBin, Buffer.from([0x41, 0x00, 0x42, 0x0a]));
    writeFileSync(fPng, makeLines(600, true), 'utf8');
    writeFileSync(fHuge, 'x'.repeat(120) + '\n' + ('abcdefghij\n'.repeat(2000)), 'utf8');

    assert.deepEqual(countTextLines(f500), { skipped: false, lines: 500, exact: true });
    assert.deepEqual(countTextLines(f501), { skipped: false, lines: 501, exact: true });
    assert.deepEqual(countTextLines(fNoTrail), { skipped: false, lines: 501, exact: true });
    assert.equal(countTextLines(fBin).skipped, true);
    assert.equal(countTextLines(fPng).skipped, true);
    assert.equal(countTextLines(join(env.dir, 'missing.txt')).skipped, true);

    const capped = countTextLines(fHuge, { threshold: 500, maxScanBytes: 8192 });
    assert.equal(capped.skipped, false);
    assert.equal(capped.exact, false);
    assert.ok(capped.lines > 500);
  } finally {
    env.cleanup();
  }
});

test('Read guard blocks unbounded >500-line reads, allows <=500-line, ranged reads, and subagents', () => {
  const env = makeTempDir();
  try {
    const small = join(env.dir, 'small.go');
    const big = join(env.dir, 'jobs.go');
    writeFileSync(small, makeLines(500), 'utf8');
    writeFileSync(big, makeLines(621), 'utf8');

    // Unbounded read of 621-line file -> deny
    const denied = handle({
      tool_name: 'Read',
      cwd: env.dir,
      tool_input: { file_path: big },
    });
    assert.equal(denied.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /jobs\.go has 621 lines/);

    // Boundary 500 lines -> allow
    assert.equal(handle({ tool_name: 'Read', cwd: env.dir, tool_input: { file_path: small } }), null);

    // Ranged reads (offset, limit, or pages) -> allow
    assert.equal(handle({ tool_name: 'Read', cwd: env.dir, tool_input: { file_path: big, offset: 1, limit: 80 } }), null);
    assert.equal(handle({ tool_name: 'Read', cwd: env.dir, tool_input: { file_path: big, limit: 50 } }), null);
    assert.equal(handle({ tool_name: 'Read', cwd: env.dir, tool_input: { file_path: big, offset: 200 } }), null);
    assert.equal(handle({ tool_name: 'Read', cwd: env.dir, tool_input: { file_path: big, pages: '1-3' } }), null);

    // Subagent exemptions -> allow
    assert.equal(handle({ tool_name: 'Read', cwd: env.dir, agent_id: 'sub_1', tool_input: { file_path: big } }), null);
    assert.equal(handle({ tool_name: 'Read', cwd: env.dir, agent_type: 'Explore', tool_input: { file_path: big } }), null);
    assert.equal(
      handle({
        tool_name: 'Read',
        cwd: env.dir,
        transcript_path: 'C:\\Users\\u\\.claude\\projects\\p\\s\\subagents\\agent-1.jsonl',
        tool_input: { file_path: big },
      }),
      null,
    );

    assert.equal(checkReadToolInput({ file_path: 'missing.go' }, env.dir), null);
  } finally {
    env.cleanup();
  }
});

test('Bash/PowerShell shell bypass guard catches unbounded cat/Get-Content and allows bounded pipes and subagents', () => {
  const env = makeTempDir();
  try {
    const small = join(env.dir, 'small.py');
    const big = join(env.dir, 'main.py');
    writeFileSync(small, makeLines(200), 'utf8');
    writeFileSync(big, makeLines(519), 'utf8');

    const mustDeny = [
      ['Bash', 'cat main.py'],
      ['Bash', 'cat -n main.py'],
      ['Bash', 'echo start && cat main.py'],
      ['PowerShell', 'Get-Content main.py'],
      ['PowerShell', 'Get-Content -Path main.py -Raw'],
      ['PowerShell', 'gc -LiteralPath main.py'],
      ['PowerShell', 'type main.py'],
      ['Bash', 'cat main.py | tee copy.py'],
    ];

    for (const [toolName, cmd] of mustDeny) {
      const out = handle({ tool_name: toolName, cwd: env.dir, tool_input: { command: cmd } });
      assert.ok(out, `Expected deny for ${toolName}: ${cmd}`);
      assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /main\.py \(519 lines/);
    }

    const mustAllow = [
      ['Bash', 'cat small.py'],
      ['Bash', 'cat main.py | head -n 50'],
      ['Bash', 'cat main.py | tail -n 30'],
      ['Bash', 'cat main.py | grep "def run"'],
      ['Bash', 'cat main.py | wc -l'],
      ['Bash', 'cat main.py | sed -n "1,40p"'],
      ['Bash', 'cat main.py > backup.py'],
      ['Bash', "cat <<'EOF'\nmain.py\nEOF"],
      ['Bash', 'type git'],
      ['PowerShell', 'Get-Content main.py -TotalCount 50'],
      ['PowerShell', 'Get-Content main.py -Tail 25'],
      ['PowerShell', 'Get-Content main.py | Select-Object -First 40'],
      ['PowerShell', 'Get-Content main.py | Select-Object -Skip 100 -First 50'],
      ['PowerShell', 'Get-Content main.py | Select-String "route"'],
      ['PowerShell', 'gc main.py -First 20'],
    ];

    for (const [toolName, cmd] of mustAllow) {
      const out = handle({ tool_name: toolName, cwd: env.dir, tool_input: { command: cmd } });
      assert.equal(out, null, `Unexpected deny for ${toolName}: ${cmd}`);
    }

    // Subagents are also exempted on shell reads.
    assert.equal(
      handle({ tool_name: 'Bash', cwd: env.dir, agent_id: 'sub_9', tool_input: { command: 'cat main.py' } }),
      null,
    );
    assert.equal(
      handle({ tool_name: 'PowerShell', cwd: env.dir, agent_type: 'Explore', tool_input: { command: 'Get-Content main.py' } }),
      null,
    );
    assert.equal(checkShellReadCommand('cat does-not-exist.py', env.dir), null);
  } finally {
    env.cleanup();
  }
});

test('hook-read-hygiene subprocess denies unbounded Read/cat, respects COUNCIL_CHILD=1, and fails open', () => {
  const env = makeTempDir();
  try {
    const big = join(env.dir, 'big.ts');
    writeFileSync(big, makeLines(550), 'utf8');

    const resRead = spawnSync(process.execPath, [HYGIENE_SCRIPT], {
      input: JSON.stringify({ tool_name: 'Read', cwd: env.dir, tool_input: { file_path: big } }),
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '' },
    });
    assert.equal(resRead.status, 0);
    assert.equal(JSON.parse(resRead.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const resBash = spawnSync(process.execPath, [HYGIENE_SCRIPT], {
      input: JSON.stringify({ tool_name: 'Bash', cwd: env.dir, tool_input: { command: 'cat big.ts' } }),
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '' },
    });
    assert.equal(resBash.status, 0);
    assert.equal(JSON.parse(resBash.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const resChild = spawnSync(process.execPath, [HYGIENE_SCRIPT], {
      input: JSON.stringify({ tool_name: 'Read', cwd: env.dir, tool_input: { file_path: big } }),
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '1' },
    });
    assert.equal(resChild.status, 0);
    assert.equal(resChild.stdout, '');

    const resBad = spawnSync(process.execPath, [HYGIENE_SCRIPT], {
      input: 'not-json',
      encoding: 'utf8',
      env: { ...process.env, COUNCIL_CHILD: '' },
    });
    assert.equal(resBad.status, 0);
    assert.equal(resBad.stdout, '');
  } finally {
    env.cleanup();
  }
});
