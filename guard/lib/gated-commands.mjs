import { basename } from 'node:path';

const GIT_FLAGS_WITH_VALUE = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix',
]);

const GIT_FETCH_FLAGS_WITH_VALUE = new Set([
  '-j', '--jobs', '--depth', '--deepen', '--shallow-since', '--shallow-exclude',
  '--negotiation-tip', '--refmap', '-o', '--server-option', '--upload-pack', '--filter',
]);

const PREFIX_WRAPPERS = new Set(['sudo', 'command', 'exec', 'env', 'time', 'nohup', '&']);
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);

// Remove heredoc bodies so literal text inside `cat <<EOF ... EOF` never triggers rules.
function stripHeredocs(input) {
  const lines = input.split(/\r?\n/);
  const out = [];
  let endTag = null;
  for (const line of lines) {
    if (endTag !== null) {
      if (line.trim() === endTag) endTag = null;
      continue;
    }
    const m = line.match(/<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_-]*))/);
    out.push(line);
    if (m) {
      endTag = m[1] || m[2] || m[3];
    }
  }
  return out.join('\n');
}

// Split a shell command into top-level segments on unquoted ; && || | & newlines,
// and also collect inner `$(...)` subshell expressions so nested gated calls are inspected.
export function splitCommandSegments(rawCommand) {
  const cleaned = stripHeredocs(rawCommand);
  const segments = [];
  const subshells = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inSingle) {
      buf += ch;
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && next !== undefined) {
        buf += ch + next;
        i += 1;
        continue;
      }
      if (ch === '$' && next === '(') {
        const inner = extractBalancedParen(cleaned, i + 2);
        if (inner) {
          subshells.push(inner.content);
          buf += cleaned.slice(i, inner.endIndex + 1);
          i = inner.endIndex;
          continue;
        }
      }
      buf += ch;
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      buf += ch + next;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }

    if (ch === '$' && next === '(') {
      const inner = extractBalancedParen(cleaned, i + 2);
      if (inner) {
        subshells.push(inner.content);
        buf += cleaned.slice(i, inner.endIndex + 1);
        i = inner.endIndex;
        continue;
      }
    }

    // Comment outside quotes runs until newline.
    if (ch === '#' && (buf.length === 0 || /\s$/.test(buf))) {
      while (i < cleaned.length && cleaned[i] !== '\n') i += 1;
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      continue;
    }

    if (ch === '\n' || ch === ';') {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      i += 1;
      continue;
    }

    if (ch === '|') {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      continue;
    }

    // PowerShell call operator `& cmd` at start of segment is kept; trailing/infix `&` splits.
    if (ch === '&' && buf.trim().length > 0 && !/[0-9>]&/.test(cleaned.slice(Math.max(0, i - 2), i + 1))) {
      if (buf.trim()) segments.push(buf.trim());
      buf = '';
      continue;
    }

    buf += ch;
  }

  if (buf.trim()) segments.push(buf.trim());

  for (const sub of subshells) {
    segments.push(...splitCommandSegments(sub));
  }

  return segments;
}

function extractBalancedParen(str, startIndex) {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  for (let i = startIndex; i < str.length; i++) {
    const ch = str[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\\') { i += 1; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { content: str.slice(startIndex, i), endIndex: i };
    }
  }
  return null;
}

export function tokenizeSegment(segment) {
  const tokens = [];
  let cur = '';
  let quoted = false;
  let inSingle = false;
  let inDouble = false;

  const push = () => {
    if (cur.length > 0 || quoted) {
      tokens.push({ value: cur, quoted });
      cur = '';
      quoted = false;
    }
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < segment.length && (segment[i + 1] === '"' || segment[i + 1] === '\\')) {
        cur += segment[i + 1];
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'") { inSingle = true; quoted = true; continue; }
    if (ch === '"') { inDouble = true; quoted = true; continue; }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
  }
  push();
  return tokens;
}

function normalizeBin(tokenValue) {
  const base = basename(tokenValue.replace(/\\/g, '/')).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|ps1)$/, '');
}

function isEnvAssign(tok) {
  return !tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value);
}

function stripWrappers(tokens) {
  let i = 0;
  while (i < tokens.length) {
    if (isEnvAssign(tokens[i])) { i += 1; continue; }
    const bin = normalizeBin(tokens[i].value);
    if (PREFIX_WRAPPERS.has(bin)) {
      i += 1;
      // Skip flags belonging to sudo/env/command (e.g. `sudo -u root`, `env -i`)
      while (i < tokens.length && tokens[i].value.startsWith('-')) {
        const f = tokens[i].value;
        i += (f === '-u' || f === '-g') ? 2 : 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function hasHelpFlag(args) {
  return args.some((a) => a === '--help' || a === '-h');
}

function hasDryRunFlag(args) {
  return args.some((a) => a === '--dry-run' || a === '-n' || a === '-WhatIf' || a.toLowerCase() === '-whatif');
}

function hasShortFlag(args, letter) {
  for (const a of args) {
    if (a === '--') break;
    if (a.startsWith('-') && !a.startsWith('--') && a.length >= 2) {
      if (a.slice(1).includes(letter)) return true;
    }
  }
  return false;
}

function isRefspec(arg) {
  if (!arg || !arg.includes(':')) return false;
  if (arg.includes('://')) return false; // URL like https://... or ssh://...
  if (/^[A-Za-z]:[\\/]/.test(arg)) return false; // Windows drive path like C:\repo
  if (/^[^/:@]+@[^/:]+:/.test(arg)) return false; // SCP-style SSH remote git@github.com:org/repo
  return true;
}

function classifyGit(args, segment) {
  // Skip global git flags before subcommand.
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (!a.startsWith('-')) break;
    if (GIT_FLAGS_WITH_VALUE.has(a)) {
      i += 2;
    } else {
      i += 1;
    }
  }
  if (i >= args.length) return null;

  const sub = args[i].toLowerCase();
  const rest = args.slice(i + 1);
  if (hasHelpFlag(rest)) return null;

  if (sub === 'merge') return { category: 'git-merge', rule: 'git merge', segment };
  if (sub === 'pull') return { category: 'git-merge', rule: 'git pull', segment };
  if (sub === 'rebase') return { category: 'git-merge', rule: 'git rebase', segment };
  if (sub === 'cherry-pick') return { category: 'git-merge', rule: 'git cherry-pick', segment };

  if (sub === 'push') {
    if (hasDryRunFlag(rest)) return null;
    return { category: 'git-push', rule: 'git push', segment };
  }

  if (sub === 'fetch') {
    // Check positional args (after flags) for any `src:dst` branch refspec update.
    let j = 0;
    while (j < rest.length) {
      const a = rest[j];
      if (a === '--') { j += 1; break; }
      if (a.startsWith('-')) {
        j += GIT_FETCH_FLAGS_WITH_VALUE.has(a) ? 2 : 1;
        continue;
      }
      if (isRefspec(a)) {
        return { category: 'git-merge', rule: `git fetch refspec (${a})`, segment };
      }
      j += 1;
    }
    for (; j < rest.length; j++) {
      if (isRefspec(rest[j])) {
        return { category: 'git-merge', rule: `git fetch refspec (${rest[j]})`, segment };
      }
    }
    return null;
  }

  if (sub === 'reset') {
    if (rest.includes('--hard')) {
      return { category: 'git-destructive', rule: 'git reset --hard', segment };
    }
    return null;
  }

  if (sub === 'clean') {
    if (hasDryRunFlag(rest) || hasShortFlag(rest, 'n')) return null;
    if (rest.includes('--force') || hasShortFlag(rest, 'f')) {
      return { category: 'git-destructive', rule: 'git clean -f', segment };
    }
    return null;
  }

  if (sub === 'branch') {
    if (rest.includes('--force') || hasShortFlag(rest, 'D') || hasShortFlag(rest, 'f')) {
      return { category: 'git-merge', rule: 'git branch -D/--force', segment };
    }
    return null;
  }

  if (sub === 'checkout') {
    if (rest.includes('--force') || hasShortFlag(rest, 'f')) {
      return { category: 'git-destructive', rule: 'git checkout --force', segment };
    }
    const dd = rest.indexOf('--');
    if (dd >= 0) {
      const after = rest.slice(dd + 1);
      if (after.some((p) => p === '.' || p === './' || p === '*')) {
        return { category: 'git-destructive', rule: 'git checkout -- .', segment };
      }
    }
    return null;
  }

  if (sub === 'restore') {
    const stagedOnly = (rest.includes('--staged') || hasShortFlag(rest, 'S'))
      && !rest.includes('--worktree') && !hasShortFlag(rest, 'W');
    if (!stagedOnly) {
      const positionals = rest.filter((a) => !a.startsWith('-') && a !== '--');
      if (positionals.some((p) => p === '.' || p === './' || p === '*')) {
        return { category: 'git-destructive', rule: 'git restore .', segment };
      }
    }
    return null;
  }

  if (sub === 'stash') {
    const first = rest.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'drop' || first === 'clear') {
      return { category: 'git-destructive', rule: `git stash ${first}`, segment };
    }
    return null;
  }

  return null;
}

function classifyNonGit(bin, args, segment) {
  if (hasHelpFlag(args)) return null;

  // Unwrap `npx`, `pnpm exec`, `yarn` when delegating to deploy/migration CLIs.
  if (bin === 'npx' || bin === 'bunx') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += 1;
    if (i < args.length) {
      return classifyNonGit(normalizeBin(args[i]), args.slice(i + 1), segment);
    }
    return null;
  }
  if ((bin === 'pnpm' || bin === 'yarn') && args.length > 0) {
    const first = args[0].toLowerCase();
    if (first === 'exec' || first === 'dlx') {
      if (args.length > 1) return classifyNonGit(normalizeBin(args[1]), args.slice(2), segment);
      return null;
    }
    if (['prisma', 'wrangler', 'drizzle-kit', 'vercel', 'supabase'].includes(first)) {
      return classifyNonGit(first, args.slice(1), segment);
    }
  }

  if (bin === 'rm') {
    const recursive = args.includes('--recursive') || hasShortFlag(args, 'r') || hasShortFlag(args, 'R');
    const force = args.includes('--force') || hasShortFlag(args, 'f');
    if (recursive && force) {
      return { category: 'destructive-delete', rule: 'rm -rf', segment };
    }
    return null;
  }

  if (['remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir'].includes(bin)) {
    if (hasDryRunFlag(args)) return null;
    const lower = args.map((a) => a.toLowerCase());
    if (lower.includes('-recurse') && lower.includes('-force')) {
      return { category: 'destructive-delete', rule: 'Remove-Item -Recurse -Force', segment };
    }
    return null;
  }

  if (bin === 'wrangler') {
    if (hasDryRunFlag(args)) return null;
    const pos = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
    if (pos[0] === 'deploy' || pos[0] === 'publish' || (pos[0] === 'pages' && pos[1] === 'deploy')) {
      return { category: 'deploy-release', rule: `wrangler ${pos.slice(0, 2).join(' ')}`, segment };
    }
    return null;
  }

  if (bin === 'vercel') {
    const lower = args.map((a) => a.toLowerCase());
    if (lower.includes('--prod') || lower[0] === 'deploy') {
      return { category: 'deploy-release', rule: 'vercel deploy/--prod', segment };
    }
    return null;
  }

  if (bin === 'fly' || bin === 'flyctl') {
    const first = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'deploy') return { category: 'deploy-release', rule: `${bin} deploy`, segment };
    return null;
  }

  if (bin === 'supabase') {
    const pos = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
    if (pos[0] === 'functions' && pos[1] === 'deploy') {
      return { category: 'deploy-release', rule: 'supabase functions deploy', segment };
    }
    if ((pos[0] === 'db' && (pos[1] === 'push' || pos[1] === 'reset'))
      || (pos[0] === 'migration' && pos[1] === 'up')) {
      return { category: 'migration-db', rule: `supabase ${pos[0]} ${pos[1]}`, segment };
    }
    return null;
  }

  if (bin === 'prisma') {
    const pos = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
    if ((pos[0] === 'migrate' && (pos[1] === 'deploy' || pos[1] === 'reset'))
      || (pos[0] === 'db' && pos[1] === 'push')) {
      return { category: 'migration-db', rule: `prisma ${pos[0]} ${pos[1]}`, segment };
    }
    return null;
  }

  if (bin === 'drizzle-kit') {
    const first = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'push' || first === 'migrate') {
      return { category: 'migration-db', rule: `drizzle-kit ${first}`, segment };
    }
    return null;
  }

  if (bin === 'alembic') {
    const first = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'upgrade' || first === 'downgrade') {
      return { category: 'migration-db', rule: `alembic ${first}`, segment };
    }
    return null;
  }

  if (bin === 'goose') {
    const first = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'up' || first === 'down' || first === 'reset') {
      return { category: 'migration-db', rule: `goose ${first}`, segment };
    }
    return null;
  }

  if (bin === 'flyway') {
    const first = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'migrate' || first === 'clean') {
      return { category: 'migration-db', rule: `flyway ${first}`, segment };
    }
    return null;
  }

  if (bin === 'kubectl') {
    if (args.some((a) => a.startsWith('--dry-run'))) return null;
    const first = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'apply' || first === 'delete') {
      return { category: 'deploy-release', rule: `kubectl ${first}`, segment };
    }
    return null;
  }

  if (bin === 'terraform') {
    const first = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (first === 'apply' || first === 'destroy') {
      return { category: 'deploy-release', rule: `terraform ${first}`, segment };
    }
    return null;
  }

  if (bin === 'docker') {
    const pos = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
    if (pos[0] === 'push') return { category: 'deploy-release', rule: 'docker push', segment };
    if ((pos[0] === 'volume' && (pos[1] === 'rm' || pos[1] === 'prune'))
      || (pos[0] === 'system' && pos[1] === 'prune')) {
      return { category: 'destructive-delete', rule: `docker ${pos[0]} ${pos[1]}`, segment };
    }
    return null;
  }

  if (bin === 'psql' || bin === 'sqlite3' || bin === 'mysql') {
    const joined = args.join(' ');
    if (/\b(drop\s+(table|database|schema)|truncate\s+table?)\b/i.test(joined)) {
      return { category: 'migration-db', rule: `${bin} destructive SQL`, segment };
    }
    return null;
  }

  return null;
}

function classifySegment(segment, depth) {
  const rawTokens = tokenizeSegment(segment);
  const tokens = stripWrappers(rawTokens);
  if (tokens.length === 0) return null;

  const bin = normalizeBin(tokens[0].value);
  const args = tokens.slice(1).map((t) => t.value);

  // Unwrap shell-in-shell commands (`bash -c "..."`, `pwsh -Command "..."`, `cmd /c "..."`).
  if (SHELL_WRAPPERS.has(bin) && depth < 3) {
    for (let i = 0; i < args.length - 1; i++) {
      const f = args[i].toLowerCase();
      if (f === '-c' || f === '/c' || f === '-command') {
        const innerMatch = classifyCommand(args[i + 1], depth + 1);
        if (innerMatch) return innerMatch;
      }
    }
  }

  if (bin === 'git') return classifyGit(args, segment);
  return classifyNonGit(bin, args, segment);
}

export function classifyCommand(command, depth = 0) {
  if (typeof command !== 'string' || !command.trim() || depth > 3) return null;
  const segments = splitCommandSegments(command);
  for (const seg of segments) {
    const match = classifySegment(seg, depth);
    if (match) return match;
  }
  return null;
}
