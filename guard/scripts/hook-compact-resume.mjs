import { runHook, isMain, validateSessionId } from '../lib/hookio.mjs';
import { readGitState } from '../lib/git.mjs';
import { readSnapshot, readMistakesFile, formatPostCompactContext } from '../lib/snapshot.mjs';

export function handle(input, { dataDir, readGit = readGitState } = {}) {
  const sessionId = validateSessionId(input?.session_id);
  const cwd = typeof input?.cwd === 'string' ? input.cwd : '';

  const snapshot = sessionId ? readSnapshot(dataDir, sessionId) : null;
  const liveGit = snapshot?.git?.isRepo ? null : readGit(cwd);
  const mistakes = readMistakesFile(cwd);

  const additionalContext = formatPostCompactContext({
    snapshot,
    liveGit,
    mistakes,
    cwd,
  });

  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  };
}

if (isMain(import.meta.url)) {
  await runHook('hook-compact-resume', (input, ctx) => handle(input, ctx));
}
