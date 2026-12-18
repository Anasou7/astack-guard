import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isCouncilChild(env = process.env) {
  return env?.COUNCIL_CHILD === '1';
}

export function validateSessionId(id) {
  if (typeof id !== 'string') return null;
  return SESSION_ID_RE.test(id) ? id : null;
}

export function resolveDataDir(env = process.env) {
  if (typeof env?.CLAUDE_PLUGIN_DATA === 'string' && env.CLAUDE_PLUGIN_DATA.trim()) {
    return env.CLAUDE_PLUGIN_DATA.trim();
  }
  return join(tmpdir(), 'astack-guard');
}

export async function readStdinJson(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new Error('empty stdin');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('stdin JSON must be an object');
  }
  return parsed;
}

export function emit(obj, out = process.stdout) {
  if (obj === null || obj === undefined) return;
  out.write(JSON.stringify(obj));
}

export async function runHook(
  hookName,
  handler,
  { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {},
) {
  try {
    if (isCouncilChild(env)) return;
    const input = await readStdinJson(stdin);
    const dataDir = resolveDataDir(env);
    const output = await handler(input, { dataDir, env });
    emit(output, stdout);
  } catch (err) {
    const msg = String(err?.message ?? err).replace(/\s+/g, ' ').trim();
    stderr.write(`aStack Guard ${hookName}: ${msg}\n`);
  }
  process.exitCode = 0;
}

export function isMain(importMetaUrl) {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
