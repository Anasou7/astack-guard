import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { resolve as resolvePath, join as joinPath, dirname, basename } from 'node:path';

export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

export function readTranscript(filePath) {
  if (typeof filePath !== 'string' || !filePath) return [];
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push(value);
    }
  }
  return entries;
}

function blocks(entry) {
  const content = entry?.message?.content;
  return Array.isArray(content) ? content : [];
}

export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n\n');
}

// Genuine human prompt: type === "user", not isMeta, content not exclusively tool_result,
// and origin absent or origin.kind === "human" (excludes subagent/peer messages).
export function isUserPrompt(entry) {
  if (entry?.type !== 'user' || entry.isMeta) return false;
  if (entry.origin && entry.origin.kind !== 'human') return false;
  const content = entry.message?.content;
  if (typeof content === 'string') return content.trim().length > 0;
  return Array.isArray(content) && content.some((b) => b?.type !== 'tool_result');
}

export function lastPromptIndex(entries, end = entries.length) {
  for (let i = Math.min(end, entries.length) - 1; i >= 0; i--) {
    if (isUserPrompt(entries[i])) return i;
  }
  return -1;
}

function toolUses(entry) {
  if (entry?.type !== 'assistant') return [];
  return blocks(entry).filter((b) => b?.type === 'tool_use');
}

function truncateText(text, maxChars) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(0, maxChars - 3)).trimEnd() + '...';
}

export function recentHumanPrompts(entries, { count = 3, maxChars = 250 } = {}) {
  const prompts = [];
  for (let i = entries.length - 1; i >= 0 && prompts.length < count; i--) {
    if (!isUserPrompt(entries[i])) continue;
    const text = contentText(entries[i].message?.content);
    const clean = truncateText(text, maxChars);
    if (clean) prompts.unshift(clean);
  }
  return prompts;
}

export function buildToolResultMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    if (entry?.type !== 'user') continue;
    for (const b of blocks(entry)) {
      if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
      map.set(b.tool_use_id, {
        isError: b.is_error === true,
        text: contentText(b.content),
      });
    }
  }
  return map;
}

function extractFilePath(use) {
  const p = use?.input?.file_path ?? use?.input?.notebook_path;
  return typeof p === 'string' && p.trim() ? p.trim() : null;
}

function extractCommand(use) {
  const c = use?.input?.command ?? use?.input?.script;
  return typeof c === 'string' && c.trim() ? c.trim() : null;
}

const pathKey = (p) => p.replace(/\\/g, '/').toLowerCase();

export function sessionEditedFiles(entries, { limit = 15 } = {}) {
  const results = buildToolResultMap(entries);
  const ordered = [];
  const indexByKey = new Map();

  for (const entry of entries) {
    for (const use of toolUses(entry)) {
      if (!WRITE_TOOLS.has(use.name)) continue;
      const filePath = extractFilePath(use);
      if (!filePath) continue;
      const result = use.id ? results.get(use.id) : null;
      if (result?.isError) continue;

      const key = pathKey(filePath);
      if (indexByKey.has(key)) {
        ordered.splice(indexByKey.get(key), 1);
        // Rebuild index map after splice
        indexByKey.clear();
        ordered.forEach((p, idx) => indexByKey.set(pathKey(p), idx));
      }
      indexByKey.set(key, ordered.length);
      ordered.push(filePath);
    }
  }

  return ordered.slice(-limit);
}

export function currentTurnActions(entries) {
  const start = lastPromptIndex(entries) + 1;
  const results = buildToolResultMap(entries);
  const actions = [];
  let seq = 0;

  for (let i = start; i < entries.length; i++) {
    for (const use of toolUses(entries[i])) {
      if (!WRITE_TOOLS.has(use.name) && !SHELL_TOOLS.has(use.name)) continue;
      const result = use.id ? results.get(use.id) : null;
      actions.push({
        index: seq++,
        toolName: use.name,
        id: use.id ?? null,
        filePath: WRITE_TOOLS.has(use.name) ? extractFilePath(use) : null,
        command: SHELL_TOOLS.has(use.name) ? extractCommand(use) : null,
        isError: result?.isError === true,
        resultText: result?.text ?? '',
      });
    }
  }

  return actions;
}

const foldPath = (p) => {
  const s = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

function realPathOrAncestor(p) {
  const missing = [];
  let current = p;
  for (;;) {
    let exists = true;
    try {
      lstatSync(current);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return null;
      exists = false;
    }
    if (exists) {
      try {
        return joinPath(realpathSync.native(current), ...missing.reverse());
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) return null;
    missing.push(basename(current));
    current = parent;
  }
}

export function resolveSafeChildPath(filePath, cwd) {
  if (typeof filePath !== 'string' || !filePath || typeof cwd !== 'string' || !cwd) return null;
  if (filePath.split(/[\\/]+/).includes('..')) return null;

  const abs = resolvePath(cwd, filePath);
  const base = foldPath(resolvePath(cwd)).replace(/\/+$/, '');
  const folded = foldPath(abs);
  if (!folded.startsWith(`${base}/`)) return null;

  const realAbs = realPathOrAncestor(abs);
  const realBase = realPathOrAncestor(resolvePath(cwd));
  if (realAbs === null || realBase === null) return null;
  const realBaseKey = foldPath(realBase).replace(/\/+$/, '');
  if (!foldPath(realAbs).startsWith(`${realBaseKey}/`)) return null;

  return abs;
}

// Most recent assistant text in the current turn that precedes the given tool_use
// (or the end of the transcript when the tool_use is not written yet).
export function assistantTextBeforeToolUse(entries, toolUseId) {
  let end = entries.length;
  let endBlockLimit = 0;
  if (typeof toolUseId === 'string' && toolUseId) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const idx = blocks(entries[i]).findIndex((b) => b?.type === 'tool_use' && b.id === toolUseId);
      if (idx !== -1) {
        end = i;
        endBlockLimit = idx;
        break;
      }
    }
  }
  const start = lastPromptIndex(entries, end) + 1;
  for (let i = end; i >= start; i--) {
    const entry = entries[i];
    if (entry?.type !== 'assistant') continue;
    const all = blocks(entry);
    const list = i === end ? all.slice(0, endBlockLimit) : all;
    for (let j = list.length - 1; j >= 0; j--) {
      const b = list[j];
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) return b.text.trim();
    }
  }
  return null;
}
