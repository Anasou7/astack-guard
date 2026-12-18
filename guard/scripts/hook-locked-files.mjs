import { runHook, isMain } from '../lib/hookio.mjs';
import { checkLockedEdit } from '../lib/locked-files.mjs';

export function handle(input, opts = {}) {
  const filePath = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path ?? '';
  const cwd = typeof input?.cwd === 'string' ? input.cwd : '';

  const hit = checkLockedEdit(filePath, cwd, opts);
  if (!hit) return null;

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason:
        `aStack Guard (protected file): '${hit.relPath}' matches '${hit.pattern}' in .claude/locked-files.txt. `
        + 'Confirm if editing this file is intentional.',
    },
  };
}

if (isMain(import.meta.url)) {
  await runHook('hook-locked-files', (input) => handle(input));
}
