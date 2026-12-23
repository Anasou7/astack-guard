import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, resolve as resolvePath } from 'node:path';
import { tokenizeSegment } from './gated-commands.mjs';

export const DEFAULT_MAX_LINES = 500;
const CHUNK_SIZE = 64 * 1024;
const DEFAULT_MAX_SCAN_BYTES = 1024 * 1024;

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.gz', '.bz2', '.xz', '.tar', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.wasm', '.o', '.a', '.pyc', '.class',
  '.mp4', '.mp3', '.wav', '.avi', '.mov', '.mkv', '.flac',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.sqlite', '.db', '.parquet',
]);

const PREFIX_WRAPPERS = new Set(['sudo', 'command', 'exec', 'env', 'time', 'nohup', '&']);
const SHELL_READ_BINS = new Set(['cat', 'get-content', 'gc', 'type']);

const BOUNDING_PIPE_BINS = new Set([
  'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag',
  'awk', 'gawk', 'sed', 'wc', 'cut', 'sort', 'uniq', 'jq', 'yq',
  'select-object', 'select', 'select-string', 'sls',
  'measure-object', 'measure', 'where-object', 'where', 'findstr',
]);

const PS_BOUNDING_FLAGS = new Set(['-totalcount', '-first', '-head', '-tail', '-last']);
const PS_VALUE_FLAGS = new Set(['-encoding', '-delimiter', '-readcount', '-stream', '-filter', '-include', '-exclude']);
const PS_PATH_FLAGS = new Set(['-path', '-literalpath']);

// Official Claude Code subagent signals: agent_id, agent_type, or /subagents/ transcript path.
// Intentionally does NOT check CLAUDE_CODE_CHILD_SESSION so nested desktop sessions stay protected.
export function isSubagent(input) {
  if (!input || typeof input !== 'object') return false;
  if (typeof input.agent_id === 'string' && input.agent_id.trim().length > 0) return true;
  if (typeof input.agent_type === 'string' && input.agent_type.trim().length > 0) return true;
  if (typeof input.transcript_path === 'string') {
    const normalized = input.transcript_path.replace(/\\/g, '/');
    if (/(^|\/)subagents\//i.test(normalized)) return true;
  }
  return false;
}

export function countTextLines(filePath, { threshold = DEFAULT_MAX_LINES, maxScanBytes = DEFAULT_MAX_SCAN_BYTES } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return { skipped: true };

  const ext = extname(filePath).toLowerCase();
  if (BINARY_EXTS.has(ext)) return { skipped: true };

  let st;
  try {
    st = statSync(filePath);
  } catch {
    return { skipped: true };
  }
  if (!st.isFile()) return { skipped: true };
  if (st.size === 0) return { skipped: false, lines: 0, exact: true };

  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, st.size));
    let totalRead = 0;
    let newlines = 0;
    let lastByte = 0;
    let checkedBinary = false;

    while (totalRead < maxScanBytes) {
      const toRead = Math.min(buf.length, maxScanBytes - totalRead);
      const n = readSync(fd, buf, 0, toRead, totalRead);
      if (n <= 0) break;

      if (!checkedBinary) {
        checkedBinary = true;
        const sampleLen = Math.min(n, 4096);
        for (let i = 0; i < sampleLen; i++) {
          if (buf[i] === 0) return { skipped: true };
        }
      }

      for (let i = 0; i < n; i++) {
        if (buf[i] === 0x0a) newlines += 1;
      }
      lastByte = buf[n - 1];
      totalRead += n;

      if (totalRead >= st.size) break;
      if (newlines > threshold && totalRead >= maxScanBytes) {
        return { skipped: false, lines: newlines, exact: false };
      }
    }

    const reachedEof = totalRead >= st.size;
    if (!reachedEof) {
      return { skipped: false, lines: newlines, exact: false };
    }
    const lines = lastByte === 0x0a ? newlines : newlines + 1;
    return { skipped: false, lines, exact: true };
  } catch {
    return { skipped: true };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function resolveCandidatePath(rawPath, cwd) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  if (isAbsolute(rawPath)) return rawPath;
  if (typeof cwd === 'string' && cwd.trim()) return resolvePath(cwd, rawPath);
  return resolvePath(rawPath);
}

export function checkReadToolInput(toolInput, cwd, opts = {}) {
  const threshold = opts.threshold ?? DEFAULT_MAX_LINES;
  if (!toolInput || typeof toolInput !== 'object') return null;

  // Ranged or paginated reads are always allowed.
  if (toolInput.offset !== undefined && toolInput.offset !== null) return null;
  if (toolInput.limit !== undefined && toolInput.limit !== null) return null;
  if (toolInput.pages !== undefined && toolInput.pages !== null) return null;

  const filePath = resolveCandidatePath(toolInput.file_path, cwd);
  if (!filePath) return null;

  const result = countTextLines(filePath, opts);
  if (result.skipped || result.lines <= threshold) return null;

  return { filePath, lines: result.lines, exact: result.exact };
}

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
    if (m) endTag = m[1] || m[2] || m[3];
  }
  return out.join('\n');
}

// Split raw command into pipeline chains (on unquoted ; && || & newlines), then split each chain on unquoted |.
export function splitPipelineChains(rawCommand) {
  const cleaned = stripHeredocs(rawCommand);
  const chains = [];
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
      if (ch === '\\' && next !== undefined) { buf += ch + next; i += 1; continue; }
      buf += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\\' && next !== undefined) { buf += ch + next; i += 1; continue; }
    if (ch === "'") { inSingle = true; buf += ch; continue; }
    if (ch === '"') { inDouble = true; buf += ch; continue; }
    if (ch === '#' && (buf.length === 0 || /\s$/.test(buf))) {
      while (i < cleaned.length && cleaned[i] !== '\n') i += 1;
      if (buf.trim()) chains.push(buf.trim());
      buf = '';
      continue;
    }
    if (ch === '\n' || ch === ';') {
      if (buf.trim()) chains.push(buf.trim());
      buf = '';
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (buf.trim()) chains.push(buf.trim());
      buf = '';
      i += 1;
      continue;
    }
    if (ch === '&' && buf.trim().length > 0 && !/[0-9>]&/.test(cleaned.slice(Math.max(0, i - 2), i + 1))) {
      if (buf.trim()) chains.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) chains.push(buf.trim());
  return chains;
}

export function splitPipes(chain) {
  const stages = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < chain.length; i++) {
    const ch = chain[i];
    const next = chain[i + 1];
    if (inSingle) { buf += ch; if (ch === "'") inSingle = false; continue; }
    if (inDouble) {
      if (ch === '\\' && next !== undefined) { buf += ch + next; i += 1; continue; }
      buf += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\\' && next !== undefined) { buf += ch + next; i += 1; continue; }
    if (ch === "'") { inSingle = true; buf += ch; continue; }
    if (ch === '"') { inDouble = true; buf += ch; continue; }
    if (ch === '|') {
      if (buf.trim()) stages.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) stages.push(buf.trim());
  return stages;
}

function hasUnquotedRedirectOrHeredoc(stage) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    const next = stage[i + 1];
    if (inSingle) { if (ch === "'") inSingle = false; continue; }
    if (inDouble) {
      if (ch === '\\' && next !== undefined) { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '\\' && next !== undefined) { i += 1; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '>') return true;
    if (ch === '<' && next === '<') return true;
  }
  return false;
}

function normalizeBin(tokenValue) {
  const base = basename(tokenValue.replace(/\\/g, '/')).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|ps1)$/, '');
}

export function extractStageCommand(stage) {
  const raw = tokenizeSegment(stage);
  let i = 0;
  while (i < raw.length) {
    if (!raw[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[i].value)) { i += 1; continue; }
    const b = normalizeBin(raw[i].value);
    if (PREFIX_WRAPPERS.has(b)) { i += 1; continue; }
    break;
  }
  if (i >= raw.length) return null;
  return {
    bin: normalizeBin(raw[i].value),
    args: raw.slice(i + 1).map((t) => t.value),
  };
}

function extractReadFiles(bin, args) {
  if (bin === 'cat') {
    const files = [];
    for (const a of args) {
      if (!a || a === '-' || a.startsWith('-')) continue;
      files.push(a);
    }
    return { bounded: false, files };
  }

  // PowerShell Get-Content / gc / type
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const lower = a.toLowerCase();
    if (PS_BOUNDING_FLAGS.has(lower)) {
      return { bounded: true, files: [] };
    }
    if (PS_PATH_FLAGS.has(lower)) {
      if (i + 1 < args.length) {
        files.push(args[i + 1]);
        i += 1;
      }
      continue;
    }
    if (PS_VALUE_FLAGS.has(lower)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    files.push(a);
  }
  return { bounded: false, files };
}

export function checkShellReadCommand(command, cwd, opts = {}) {
  const threshold = opts.threshold ?? DEFAULT_MAX_LINES;
  if (typeof command !== 'string' || !command.trim()) return null;

  const chains = splitPipelineChains(command);
  for (const chain of chains) {
    const stages = splitPipes(chain);
    for (let idx = 0; idx < stages.length; idx++) {
      const stage = stages[idx];
      if (hasUnquotedRedirectOrHeredoc(stage)) continue;

      const parsed = extractStageCommand(stage);
      if (!parsed || !SHELL_READ_BINS.has(parsed.bin)) continue;

      // If any downstream pipe stage bounds or filters output, allow it.
      const downstreamBounded = stages.slice(idx + 1).some((down) => {
        const downCmd = extractStageCommand(down);
        return Boolean(downCmd && BOUNDING_PIPE_BINS.has(downCmd.bin));
      });
      if (downstreamBounded) continue;

      const { bounded, files } = extractReadFiles(parsed.bin, parsed.args);
      if (bounded) continue;

      for (const f of files) {
        const resolved = resolveCandidatePath(f, cwd);
        if (!resolved) continue;
        const result = countTextLines(resolved, opts);
        if (!result.skipped && result.lines > threshold) {
          return { bin: parsed.bin, filePath: resolved, lines: result.lines, exact: result.exact };
        }
      }
    }
  }

  return null;
}
