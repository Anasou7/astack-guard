import { readFileSync } from 'node:fs';
import { relative, resolve as resolvePath } from 'node:path';
import { resolveSafeChildPath } from './transcript.mjs';

export const LOCKFILE_REL = '.claude/locked-files.txt';

function globPatternToRegExp(pattern, { caseInsensitive = process.platform === 'win32' } = {}) {
  let clean = pattern.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  if (clean.endsWith('/')) clean += '**';

  const hasSlash = clean.includes('/');
  let src = '';
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        src += '(?:[^/]*/)*';
        i += 2;
      } else {
        src += '.*';
        i += 1;
      }
    } else if (c === '*') {
      src += '[^/]*';
    } else if (c === '?') {
      src += '[^/]';
    } else {
      src += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }

  const anchored = hasSlash ? `^${src}$` : `^(?:.*/)?${src}$`;
  return new RegExp(anchored, caseInsensitive ? 'i' : '');
}

export function parseLockRules(rawText, opts = {}) {
  if (typeof rawText !== 'string') return [];
  const rules = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    let negated = false;
    let body = trimmed;
    if (body.startsWith('!')) {
      negated = true;
      body = body.slice(1).trim();
      if (!body) continue;
    }

    rules.push({
      pattern: trimmed,
      negated,
      regex: globPatternToRegExp(body, opts),
    });
  }
  return rules;
}

export function loadLockRules(cwd, opts = {}) {
  const lockPath = resolveSafeChildPath(LOCKFILE_REL, cwd);
  if (!lockPath) return null;

  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
  return parseLockRules(raw, opts);
}

export function matchLockedFile(relPath, rules) {
  if (typeof relPath !== 'string' || !relPath || !Array.isArray(rules)) {
    return { locked: false };
  }
  const normalized = relPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');

  let locked = false;
  let matchedPattern = null;
  for (const rule of rules) {
    if (rule.regex.test(normalized)) {
      locked = !rule.negated;
      matchedPattern = rule.negated ? null : rule.pattern;
    }
  }

  return locked ? { locked: true, pattern: matchedPattern } : { locked: false };
}

export function checkLockedEdit(filePath, cwd, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  if (typeof cwd !== 'string' || !cwd.trim()) return null;

  const rules = loadLockRules(cwd, opts);
  if (rules === null) return null; // Repo did not opt in.

  const absTarget = resolveSafeChildPath(filePath, cwd);
  if (!absTarget) return null; // Target outside this repo.

  const relPath = relative(resolvePath(cwd), absTarget).replace(/\\/g, '/');
  if (!relPath || relPath.startsWith('..')) return null;

  // Self-protect .claude/locked-files.txt whenever the repo has opted in.
  const caseInsensitive = opts.caseInsensitive ?? (process.platform === 'win32');
  const isLockfile = caseInsensitive
    ? relPath.toLowerCase() === LOCKFILE_REL
    : relPath === LOCKFILE_REL;
  if (isLockfile) {
    return { relPath, pattern: `${LOCKFILE_REL} (self-protected)` };
  }

  const verdict = matchLockedFile(relPath, rules);
  if (!verdict.locked) return null;

  return { relPath, pattern: verdict.pattern };
}
