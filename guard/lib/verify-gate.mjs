import { basename, extname } from 'node:path';
import { WRITE_TOOLS, SHELL_TOOLS } from './transcript.mjs';
import { splitCommandSegments, tokenizeSegment } from './gated-commands.mjs';

const NON_CODE_EXTS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.csv', '.tsv',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf',
  '.woff', '.woff2', '.ttf', '.otf', '.map', '.lock',
]);

const CODE_AND_SCRIPT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.py', '.pyw',
  '.go',
  '.rs',
  '.dart',
  '.java', '.kt', '.kts', '.scala', '.groovy',
  '.cs', '.fs', '.vb',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp',
  '.rb', '.php', '.swift', '.lua', '.pl', '.r', '.ex', '.exs', '.zig',
  '.sql', '.graphql', '.gql', '.proto',
  '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue', '.svelte', '.astro',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.psd1', '.bat', '.cmd',
]);

const CODE_BASENAMES = new Set(['makefile', 'dockerfile', 'justfile', 'rakefile']);

const INSPECTION_BINS = new Set([
  'ls', 'dir', 'cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'ag', 'find', 'fd',
  'pwd', 'echo', 'printf', 'wc', 'stat', 'file', 'which', 'where', 'cd', 'true', 'false',
  'get-content', 'get-childitem', 'select-string', 'test-path', 'write-output', 'write-host',
  'get-location', 'set-location',
]);

const READONLY_GIT_SUBS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'merge-base', 'ls-files', 'blame', 'tag',
]);

const DIRECT_CHECK_BINS = new Set([
  'pytest', 'vitest', 'jest', 'mocha', 'playwright', 'cypress', 'tsc', 'eslint', 'biome',
  'ruff', 'mypy', 'flake8', 'tox', 'nox', 'golangci-lint', 'staticcheck', 'shellcheck',
  'make', 'cmake', 'ctest', 'just', 'ninja', 'mvn', 'gradle', 'gradlew',
]);

export function isCodeOrScriptFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const normalized = filePath.replace(/\\/g, '/');
  const lower = normalized.toLowerCase();
  const base = basename(lower);
  const ext = extname(lower);

  if (NON_CODE_EXTS.has(ext)) return false;
  if (CODE_AND_SCRIPT_EXTS.has(ext)) return true;
  if (CODE_BASENAMES.has(base) || base.startsWith('dockerfile.')) return true;

  // Extensionless executable scripts under scripts/ or bin/.
  if (!ext && /(^|\/)(scripts|bin)\/[^/]+$/.test(lower)) return true;

  return false;
}

function normalizeBin(tokenValue) {
  const base = basename(tokenValue.replace(/\\/g, '/')).toLowerCase();
  return base.replace(/\.(exe|cmd|bat)$/, '');
}

function isUserRejected(action) {
  if (!action?.isError) return false;
  return /tool use was rejected|doesn't want to proceed|denied by/i.test(action.resultText || '');
}

function segmentIsVerification(segment, editedBasenames) {
  const tokens = tokenizeSegment(segment);
  let i = 0;
  while (i < tokens.length && !tokens[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].value)) {
    i += 1;
  }
  if (i < tokens.length && tokens[i].value === '&') i += 1;
  const rest = tokens.slice(i);
  if (rest.length === 0) return false;

  const rawFirst = rest[0].value;
  const bin = normalizeBin(rawFirst);
  const args = rest.slice(1).map((t) => t.value);
  const lowerArgs = args.map((a) => a.toLowerCase());

  if (INSPECTION_BINS.has(bin)) return false;

  if (bin === 'git') {
    let g = 0;
    while (g < args.length && args[g].startsWith('-')) {
      g += (args[g] === '-C' || args[g] === '-c') ? 2 : 1;
    }
    const sub = args[g]?.toLowerCase();
    if (!sub || READONLY_GIT_SUBS.has(sub)) return false;
    return false;
  }

  // Direct execution of an edited script (e.g. `./wt-package.sh`, `bash wt-package.sh`).
  const baseWithExt = basename(rawFirst.replace(/\\/g, '/')).toLowerCase();
  if (editedBasenames.has(baseWithExt)) return true;
  if (args.some((a) => editedBasenames.has(basename(a.replace(/\\/g, '/')).toLowerCase()))) {
    if (['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'node', 'python', 'python3', 'py', 'ruby', 'php', 'dart', 'go'].includes(bin)) {
      return true;
    }
  }

  if (DIRECT_CHECK_BINS.has(bin)) return true;

  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    const first = lowerArgs[0];
    if (['test', 't', 'build', 'lint', 'typecheck', 'check', 'verify', 'ci'].includes(first)) return true;
    if (first === 'run' && lowerArgs[1]) {
      return /(test|build|lint|typecheck|check|verify|compile|dev|start|ci)/.test(lowerArgs[1]);
    }
    if (first === 'exec' && lowerArgs[1]) {
      return DIRECT_CHECK_BINS.has(normalizeBin(lowerArgs[1]));
    }
    return false;
  }

  if (bin === 'npx' || bin === 'bunx') {
    const target = lowerArgs.find((a) => !a.startsWith('-'));
    return Boolean(target && (DIRECT_CHECK_BINS.has(normalizeBin(target)) || target === 'tsx' || target === 'prettier'));
  }

  if (bin === 'node') {
    if (lowerArgs.includes('--test') || lowerArgs.includes('--check') || lowerArgs.includes('-c')) return true;
    // Running a local .js/.mjs/.cjs script (not just `node -v`).
    if (lowerArgs.some((a) => /\.(m|c)?js$/.test(a))) return true;
    return false;
  }

  if (bin === 'python' || bin === 'python3' || bin === 'py') {
    const mIdx = lowerArgs.indexOf('-m');
    if (mIdx >= 0 && ['pytest', 'unittest', 'py_compile', 'compileall', 'mypy', 'ruff', 'flake8'].includes(lowerArgs[mIdx + 1])) {
      return true;
    }
    if (lowerArgs.some((a) => /\.py$/.test(a))) return true;
    return false;
  }

  if (bin === 'uv') {
    return lowerArgs[0] === 'run';
  }

  if (bin === 'go') {
    return ['test', 'build', 'vet', 'run'].includes(lowerArgs[0]);
  }

  if (bin === 'cargo') {
    return ['test', 'build', 'check', 'clippy', 'run'].includes(lowerArgs[0]);
  }

  if (bin === 'flutter' || bin === 'dart') {
    return ['test', 'analyze', 'build', 'compile', 'run'].includes(lowerArgs[0]);
  }

  if (bin === 'dotnet') {
    return ['test', 'build', 'run'].includes(lowerArgs[0]);
  }

  if (bin === 'docker') {
    if (lowerArgs[0] === 'build') return true;
    if (lowerArgs[0] === 'compose' && ['build', 'config', 'up', 'run'].includes(lowerArgs[1])) return true;
    return false;
  }

  if (bin === 'bash' || bin === 'sh' || bin === 'zsh') {
    if (lowerArgs.includes('-n')) return true;
    if (lowerArgs.some((a) => /\.(sh|bash|zsh)$/.test(a))) return true;
    return false;
  }

  if (bin === 'pwsh' || bin === 'powershell') {
    if (lowerArgs.includes('-file') || lowerArgs.some((a) => /\.ps1$/.test(a))) return true;
    return false;
  }

  return false;
}

export function isVerificationCommand(command, editedFiles = []) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const editedBasenames = new Set(
    editedFiles
      .filter((f) => typeof f === 'string' && f)
      .map((f) => basename(f.replace(/\\/g, '/')).toLowerCase()),
  );
  const segments = splitCommandSegments(command);
  return segments.some((seg) => segmentIsVerification(seg, editedBasenames));
}

export function evaluateTurnVerification(turnActions) {
  if (!Array.isArray(turnActions) || turnActions.length === 0) {
    return { shouldBlock: false, reason: 'no-actions', files: [] };
  }

  let lastCodeEditIndex = -1;
  const editedSet = new Set();
  const editedFiles = [];

  for (const action of turnActions) {
    if (!WRITE_TOOLS.has(action.toolName)) continue;
    if (action.isError || !action.filePath) continue;
    if (!isCodeOrScriptFile(action.filePath)) continue;

    lastCodeEditIndex = action.index;
    const key = action.filePath.replace(/\\/g, '/').toLowerCase();
    if (!editedSet.has(key)) {
      editedSet.add(key);
      editedFiles.push(action.filePath);
    }
  }

  if (lastCodeEditIndex < 0) {
    return { shouldBlock: false, reason: 'no-code-edits', files: [] };
  }

  for (const action of turnActions) {
    if (action.index <= lastCodeEditIndex) continue;
    if (!SHELL_TOOLS.has(action.toolName)) continue;
    if (isUserRejected(action)) continue;
    if (isVerificationCommand(action.command, editedFiles)) {
      return { shouldBlock: false, reason: 'verified', files: editedFiles };
    }
  }

  return { shouldBlock: true, reason: 'unverified-code-edit', files: editedFiles };
}
