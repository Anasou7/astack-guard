import { runHook, isMain, validateSessionId } from '../lib/hookio.mjs';
import { readGitState } from '../lib/git.mjs';
import { readTranscript, recentHumanPrompts, sessionEditedFiles } from '../lib/transcript.mjs';
import { writeSnapshot } from '../lib/snapshot.mjs';

export function handle(input, { dataDir, now = () => new Date(), readGit = readGitState } = {}) {
  const sessionId = validateSessionId(input?.session_id);
  if (!sessionId) return null;

  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  const git = readGit(cwd);
  const entries = readTranscript(input.transcript_path);
  const recentUserPrompts = recentHumanPrompts(entries, { count: 3, maxChars: 250 });
  const editedFiles = sessionEditedFiles(entries, { limit: 15 });

  const nowDate = now();
  const snapshot = {
    version: 1,
    sessionId,
    capturedAt: nowDate.toISOString(),
    trigger: typeof input.trigger === 'string' ? input.trigger : 'unknown',
    cwd,
    git,
    transcript: {
      lastUserPrompt: recentUserPrompts[recentUserPrompts.length - 1] ?? '',
      recentUserPrompts,
      editedFiles,
    },
  };

  writeSnapshot(dataDir, sessionId, snapshot, { nowMs: nowDate.getTime() });
  return null;
}

if (isMain(import.meta.url)) {
  await runHook('hook-precompact', (input, ctx) => handle(input, ctx));
}
