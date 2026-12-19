import { runHook, isMain } from '../lib/hookio.mjs';
import { classifyCommand } from '../lib/gated-commands.mjs';
import { readTranscript, assistantTextBeforeToolUse } from '../lib/transcript.mjs';

const DESCRIPTION_MAX = 300;
const EXPLANATION_MAX = 600;

function clip(text, max) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

export function buildWhy(input, { loadTranscript = readTranscript } = {}) {
  const lines = [];
  const description = input?.tool_input?.description;
  if (typeof description === 'string' && description.trim()) {
    lines.push(`What Claude says this command does: ${clip(description, DESCRIPTION_MAX)}`);
  }
  let explanation = null;
  try {
    explanation = assistantTextBeforeToolUse(loadTranscript(input?.transcript_path), input?.tool_use_id);
  } catch {
    explanation = null;
  }
  if (explanation) {
    lines.push(`Claude's last message before this command: "${clip(explanation, EXPLANATION_MAX)}"`);
  }
  if (lines.length === 0) {
    lines.push('Claude gave no reason for this command. Consider denying it and asking why.');
  }
  return lines.join('\n');
}

export function handle(input, deps) {
  const command = input?.tool_input?.command ?? input?.tool_input?.script ?? '';
  if (typeof command !== 'string' || !command.trim()) return null;

  const match = classifyCommand(command);
  if (!match) return null;

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason:
        `aStack Guard — gated action (${match.category}: ${match.rule}) requires explicit user approval before running.\n` +
        buildWhy(input, deps),
    },
  };
}

if (isMain(import.meta.url)) {
  await runHook('hook-gated-cmd', (input) => handle(input));
}
