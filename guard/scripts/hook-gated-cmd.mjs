import { runHook, isMain } from '../lib/hookio.mjs';
import { classifyCommand } from '../lib/gated-commands.mjs';

export function handle(input) {
  const command = input?.tool_input?.command ?? input?.tool_input?.script ?? '';
  if (typeof command !== 'string' || !command.trim()) return null;

  const match = classifyCommand(command);
  if (!match) return null;

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason:
        `aStack Guard — gated action (${match.category}: ${match.rule}) requires explicit user approval before running.`,
    },
  };
}

if (isMain(import.meta.url)) {
  await runHook('hook-gated-cmd', (input) => handle(input));
}
