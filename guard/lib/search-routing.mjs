import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { extractStageCommand, splitPipelineChains, splitPipes } from './read-hygiene.mjs';

export const MAIN_SEARCH_LIMIT = 3;
const STATE_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

const GREP_BINS = new Set(['grep', 'egrep', 'fgrep']);
const RG_BINS = new Set(['rg', 'ag']);
const PS_SEARCH_BINS = new Set(['select-string', 'sls']);
const PS_LISTERS = new Set(['get-childitem', 'gci', 'dir', 'ls']);
const LONG_VALUE_FLAGS = new Set(['--after-context', '--before-context', '--context', '--max-count', '--exclude', '--exclude-dir']);
const LONG_GLOB_FLAGS = new Set(['--include', '--glob', '--iglob', '--type']);
const PS_VALUE_FLAGS = new Set(['-context', '-encoding', '-exclude', '-include', '-culture']);
const NON_CODE = new Set(['md', 'mdx', 'txt', 'log', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'ini', 'env', 'lock', 'csv', 'html', 'css', 'scss', 'svg', 'xml']);

// A keyword, a trailing "(", camelCase/PascalCase or snake_case marks a code symbol. A plain word does not.
const SYMBOL_RE = /^(?:\\b)?((?:function|class|def|func|fn|const|interface|type|struct|enum)\s+)?([A-Za-z_$][\w$]*)(?:\\b)?(\\?\()?$/;

function symbolIn(pattern, globs) {
  const exts = globs.filter((g) => !g.startsWith('!'))
    .flatMap((g) => (/\.?\{?([\w,]+)\}?$/.exec(g)?.[1] ?? '').toLowerCase().split(',')).filter(Boolean);
  if (exts.length > 0 && exts.every((e) => NON_CODE.has(e))) return null;
  const m = SYMBOL_RE.exec(pattern);
  if (!m) return null;
  const [, keyword, name, paren] = m;
  return keyword || paren || /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/.test(name) ? name : null;
}

// Missing paths count as files when they carry an extension: an earlier `cd` can hide the real location.
function isSingleFile(path, cwd) {
  if (/[*?{[]/.test(path)) return false;
  try {
    const st = statSync(isAbsolute(path) || !cwd ? path : resolvePath(cwd, path));
    if (st.isFile()) return true;
    if (st.isDirectory()) return false;
  } catch { /* fall through to the name */ }
  return extname(path) !== '';
}

function parseUnixSearch(args) {
  const out = { pattern: null, paths: [], globs: [], recursive: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [flag, value] = a.split(/=(.*)/s);
      if (flag === '--recursive') out.recursive = true;
      else if (LONG_GLOB_FLAGS.has(flag)) out.globs.push(value ?? args[++i] ?? '');
      else if (flag === '--regexp') out.pattern = value ?? args[++i] ?? '';
      else if (LONG_VALUE_FLAGS.has(flag) && value === undefined) i += 1;
    } else if (/^-[A-Za-z]/.test(a)) {
      if (/[rR]/.test(a)) out.recursive = true;
      const last = a.at(-1);
      if (last === 'e') out.pattern = args[++i] ?? '';
      else if (last === 'g' || last === 't') out.globs.push(args[++i] ?? '');
      else if ('ABCmf'.includes(last)) i += 1;
    } else if (out.pattern === null) out.pattern = a;
    else if (!/^\d*>/.test(a)) out.paths.push(a);
  }
  return out;
}

function parsePowerShellSearch(args) {
  const out = { pattern: null, paths: [], globs: [], recursive: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].toLowerCase();
    if (flag === '-pattern') out.pattern = args[++i] ?? '';
    else if (flag === '-path' || flag === '-literalpath') out.paths.push(args[++i] ?? '');
    else if (PS_VALUE_FLAGS.has(flag)) i += 1;
    else if (flag.startsWith('-')) continue;
    else if (out.pattern === null) out.pattern = args[i];
    else out.paths.push(args[i]);
  }
  return out;
}

function searchInStage(stage, index, firstBin, cwd) {
  let cmd = extractStageCommand(stage);
  if (!cmd) return null;
  let { bin, args } = cmd;
  let fedFiles = false;

  if (bin === 'xargs') {
    const at = args.findIndex((a) => GREP_BINS.has(a) || RG_BINS.has(a));
    if (at === -1) return null;
    [bin, args, fedFiles] = [args[at], args.slice(at + 1), true];
  } else if (bin === 'git') {
    const at = args[0] === '-C' ? 2 : 0;
    if (args[at] !== 'grep') return null;
    [bin, args] = ['rg', args.slice(at + 1)];
  } else if (index > 0) {
    // Later pipe stages only filter output, unless PowerShell is piping files into Select-String.
    if (!PS_SEARCH_BINS.has(bin) || !PS_LISTERS.has(firstBin)) return null;
    fedFiles = true;
  }

  const isPs = PS_SEARCH_BINS.has(bin);
  if (!isPs && !GREP_BINS.has(bin) && !RG_BINS.has(bin)) return null;
  const s = isPs ? parsePowerShellSearch(args) : parseUnixSearch(args);
  if (!s.pattern) return null;
  if (!fedFiles) {
    // Without -r, grep and Select-String only read stdin or the files they are given.
    if (!RG_BINS.has(bin) && !s.recursive && !s.paths.some((p) => /[*?[]/.test(p))) return null;
    if (s.paths.length > 0 && s.paths.every((p) => isSingleFile(p, cwd))) return null;
  }
  return { pattern: s.pattern, symbol: symbolIn(s.pattern, s.globs) };
}

// Returns { pattern, symbol } for a search across several files, or null for anything else.
export function classifySearch(toolName, toolInput, cwd) {
  if (toolName === 'Grep') {
    const { pattern, path, glob, type } = toolInput ?? {};
    if (typeof pattern !== 'string' || !pattern) return null;
    if (typeof path === 'string' && path && isSingleFile(path, cwd)) return null;
    return { pattern, symbol: symbolIn(pattern, [glob, type].filter((g) => typeof g === 'string' && g)) };
  }
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return null;
  const command = toolInput?.command;
  if (typeof command !== 'string') return null;
  const found = splitPipelineChains(command).flatMap((chain) => {
    const stages = splitPipes(chain);
    const firstBin = extractStageCommand(stages[0] ?? '')?.bin;
    return stages.map((stage, i) => searchInStage(stage, i, firstBin, cwd)).filter(Boolean);
  });
  return found.find((s) => s.symbol) ?? found[0] ?? null;
}

// The hooks only act while the user's Explore override exists and carries Serena.
export function exploreHasSerena(env = process.env) {
  try {
    const file = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'agents', 'Explore.md');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
    return /^mcpServers:/m.test(frontmatter) && /^\s*-\s*serena\b/m.test(frontmatter);
  } catch {
    return false;
  }
}

// Marker files instead of one JSON file: parallel tool calls run this hook in parallel processes.
export function openState(dataDir, nowMs = Date.now()) {
  const dir = join(dataDir, 'search-routing');
  mkdirSync(dir, { recursive: true });
  const at = (key) => join(dir, `${key}.state`);
  return {
    has: (key) => existsSync(at(key)),
    mark: (key) => appendFileSync(at(key), ''),
    bump: (key) => {
      appendFileSync(at(key), '.');
      return statSync(at(key)).size;
    },
    claim: (key) => {
      try {
        closeSync(openSync(at(key), 'wx'));
      } catch (err) {
        if (err.code === 'EEXIST') return false;
        throw err;
      }
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.state')) continue;
        try {
          if (nowMs - statSync(join(dir, name)).mtimeMs > STATE_MAX_AGE_MS) unlinkSync(join(dir, name));
        } catch { /* another process removed it */ }
      }
      return true;
    },
    log: (entry) => appendFileSync(join(dir, 'log.jsonl'), `${JSON.stringify({ ts: new Date(nowMs).toISOString(), ...entry })}\n`),
  };
}
