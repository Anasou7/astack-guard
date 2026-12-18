import { execFileSync } from 'node:child_process';

const GIT_TIMEOUT_MS = 3000;
const MAX_DIRTY_FILES = 25;

function defaultGitExec(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    shell: false,
  });
}

function tryGit(exec, args, cwd) {
  try {
    return exec(args, cwd).trim();
  } catch {
    return null;
  }
}

function lastNonEmptyLine(text) {
  if (!text) return '';
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

export function readGitState(cwd, { exec = defaultGitExec } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return { isRepo: false };
  }

  const inside = tryGit(exec, ['rev-parse', '--is-inside-work-tree'], cwd);
  if (inside !== 'true') {
    return { isRepo: false };
  }

  const branch = tryGit(exec, ['rev-parse', '--abbrev-ref', 'HEAD'], cwd) || '(detached)';
  const head = tryGit(exec, ['log', '-1', '--oneline'], cwd) || '(no commits yet)';

  const rawCommits = tryGit(exec, ['log', '-5', '--oneline'], cwd);
  const recentCommits = rawCommits
    ? rawCommits.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];

  const rawStatus = tryGit(exec, ['status', '--porcelain=v1'], cwd);
  const allDirty = rawStatus
    ? rawStatus.split(/\r?\n/).filter((l) => l.trim().length > 0)
    : [];
  const dirtyFiles = allDirty.slice(0, MAX_DIRTY_FILES);
  if (allDirty.length > MAX_DIRTY_FILES) {
    dirtyFiles.push(`... (+${allDirty.length - MAX_DIRTY_FILES} more)`);
  }

  const unstagedStat = lastNonEmptyLine(tryGit(exec, ['diff', '--stat'], cwd));
  const stagedStat = lastNonEmptyLine(tryGit(exec, ['diff', '--cached', '--stat'], cwd));
  const statParts = [];
  if (stagedStat) statParts.push(`staged: ${stagedStat}`);
  if (unstagedStat) statParts.push(`unstaged: ${unstagedStat}`);

  return {
    isRepo: true,
    branch,
    head,
    dirtyFiles,
    diffStat: statParts.join(' | '),
    recentCommits,
  };
}
