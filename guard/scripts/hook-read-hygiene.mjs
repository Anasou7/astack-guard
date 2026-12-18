import { basename } from 'node:path';
import { runHook, isMain } from '../lib/hookio.mjs';
import {
  DEFAULT_MAX_LINES,
  isSubagent,
  checkReadToolInput,
  checkShellReadCommand,
} from '../lib/read-hygiene.mjs';

function formatLineCount(lines, exact) {
  return exact ? `${lines} lines` : `${lines}+ lines`;
}

export function handle(input, opts = {}) {
  // Exempt delegated subagents so offloaded large-file exploration never loops.
  if (isSubagent(input)) return null;

  const toolName = input?.tool_name;
  const cwd = typeof input?.cwd === 'string' ? input.cwd : '';
  const threshold = opts.threshold ?? DEFAULT_MAX_LINES;

  if (toolName === 'Read') {
    const hit = checkReadToolInput(input.tool_input, cwd, opts);
    if (!hit) return null;
    const name = basename(hit.filePath.replace(/\\/g, '/'));
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          `aStack Guard (context hygiene): ${name} has ${formatLineCount(hit.lines, hit.exact)} (>${threshold}) `
          + 'and was read without offset/limit. Use Grep + Read with offset/limit to read only the lines you need, '
          + 'or delegate broad exploration of this file to a read-only subagent.',
      },
    };
  }

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = input?.tool_input?.command ?? input?.tool_input?.script ?? '';
    const hit = checkShellReadCommand(command, cwd, opts);
    if (!hit) return null;
    const name = basename(hit.filePath.replace(/\\/g, '/'));
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          `aStack Guard (context hygiene): unbounded '${hit.bin}' on ${name} (${formatLineCount(hit.lines, hit.exact)}, >${threshold}). `
          + 'Use a bounded read (head/tail/grep, Get-Content -TotalCount / Select-Object, or Grep + Read with offset/limit), '
          + 'or delegate exploration to a read-only subagent.',
      },
    };
  }

  return null;
}

if (isMain(import.meta.url)) {
  await runHook('hook-read-hygiene', (input) => handle(input));
}
