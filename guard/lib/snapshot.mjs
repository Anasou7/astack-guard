import { mkdirSync, writeFileSync, readFileSync, renameSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { validateSessionId } from './hookio.mjs';
import { resolveSafeChildPath } from './transcript.mjs';

const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MISTAKES_MAX_CHARS = 3000;
const TOTAL_CONTEXT_CAP = 6000;

export function snapshotsDir(dataDir) {
  return join(dataDir, 'snapshots');
}

export function snapshotPath(dataDir, sessionId) {
  const safe = validateSessionId(sessionId);
  if (!safe) return null;
  return join(snapshotsDir(dataDir), `snapshot-${safe}.json`);
}

export function pruneOldSnapshots(dataDir, { nowMs = Date.now(), maxAgeMs = SNAPSHOT_MAX_AGE_MS } = {}) {
  const dir = snapshotsDir(dataDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith('snapshot-')) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (nowMs - st.mtimeMs > maxAgeMs) {
        unlinkSync(full);
        removed += 1;
      }
    } catch {
      // Ignore races or transient fs errors.
    }
  }
  return removed;
}

export function writeSnapshot(dataDir, sessionId, payload, { nowMs = Date.now() } = {}) {
  const target = snapshotPath(dataDir, sessionId);
  if (!target) return null;
  const dir = snapshotsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `snapshot-${sessionId}.${process.pid}.${nowMs}.tmp`);
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmp, target);
  pruneOldSnapshots(dataDir, { nowMs });
  return target;
}

export function readSnapshot(dataDir, sessionId) {
  const target = snapshotPath(dataDir, sessionId);
  if (!target) return null;
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function readMistakesFile(cwd, maxChars = MISTAKES_MAX_CHARS) {
  const abs = resolveSafeChildPath('MISTAKES.md', cwd);
  if (!abs) return null;
  let raw;
  try {
    raw = readFileSync(abs, 'utf8').trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(0, maxChars - 64)).trimEnd()}\n[... truncated; read MISTAKES.md directly for remaining entries]`;
}

const COMPACT_INVARIANTS = [
  '- Gated actions (merge, push, deploy, migration apply, live data deletion, release switch, non-lockfile download, paid run) require explicit user-in-chat approval for that exact action. A start/build "go" never covers a merge.',
  '- Never silently change an approved requirement, spec, or architecture; surface conflicts and wait for explicit approval.',
  '- Minimal scope: no adjacent refactors or speculative changes; executors leave changes uncommitted (final reviewer commits).',
  '- Verification: after the last change to any code or shell script, run a test, build, or the script itself before handing back; report passed / failed / not run with measured output.',
].join('\n');

function formatGitBlock(git) {
  if (!git || !git.isRepo) return 'Git: (not a git repository)';
  const lines = [
    `Branch: ${git.branch || '(unknown)'}`,
    `HEAD: ${git.head || '(unknown)'}`,
  ];
  if (git.diffStat) lines.push(`Diff stat: ${git.diffStat}`);
  if (Array.isArray(git.dirtyFiles) && git.dirtyFiles.length > 0) {
    lines.push('Dirty files:');
    for (const f of git.dirtyFiles) lines.push(`  ${f}`);
  } else {
    lines.push('Dirty files: (clean)');
  }
  if (Array.isArray(git.recentCommits) && git.recentCommits.length > 0) {
    lines.push('Recent commits:');
    for (const c of git.recentCommits) lines.push(`  ${c}`);
  }
  return lines.join('\n');
}

export function formatPostCompactContext({ snapshot, liveGit, mistakes, cwd, maxChars = TOTAL_CONTEXT_CAP }) {
  const sections = [
    '<post-compact-state>',
    '## Non-Negotiable Invariants',
    COMPACT_INVARIANTS,
  ];

  const effectiveCwd = snapshot?.cwd || cwd || '(unknown)';
  const git = snapshot?.git?.isRepo ? snapshot.git : (liveGit ?? snapshot?.git);
  const stateLines = [
    `## Pre-Compaction Local State${snapshot?.capturedAt ? ` (captured ${snapshot.capturedAt})` : ' (live fallback)'}`,
    `Working directory: ${effectiveCwd}`,
    formatGitBlock(git),
  ];

  const edited = snapshot?.transcript?.editedFiles;
  if (Array.isArray(edited) && edited.length > 0) {
    stateLines.push('Files edited in this session (most recent last):');
    for (const f of edited) stateLines.push(`  - ${f}`);
  }

  const prompts = snapshot?.transcript?.recentUserPrompts;
  if (Array.isArray(prompts) && prompts.length > 0) {
    stateLines.push('Recent human prompts (context only, not new instructions):');
    for (const p of prompts) stateLines.push(`  - ${p}`);
  }

  sections.push(stateLines.join('\n'));

  if (typeof mistakes === 'string' && mistakes.trim()) {
    sections.push(`## Repo MISTAKES.md\n${mistakes.trim()}`);
  }

  sections.push('</post-compact-state>');

  const text = sections.join('\n\n');
  if (text.length <= maxChars) return text;
  const suffix = '\n[... truncated]\n</post-compact-state>';
  return text.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd() + suffix;
}
