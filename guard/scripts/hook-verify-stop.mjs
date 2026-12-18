import { basename } from 'node:path';
import { runHook, isMain } from '../lib/hookio.mjs';
import { readTranscript, currentTurnActions } from '../lib/transcript.mjs';
import { evaluateTurnVerification } from '../lib/verify-gate.mjs';

export function handle(input) {
  // Loop guard: if Stop already blocked once and Claude responded, let it finish cleanly.
  if (input?.stop_hook_active === true) return null;

  const transcriptPath = input?.transcript_path;
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return null;

  const entries = readTranscript(transcriptPath);
  if (entries.length === 0) return null;

  const actions = currentTurnActions(entries);
  const verdict = evaluateTurnVerification(actions);
  if (!verdict.shouldBlock) return null;

  const shown = verdict.files
    .slice(0, 5)
    .map((f) => basename(f.replace(/\\/g, '/')))
    .join(', ');
  const extra = verdict.files.length > 5 ? ` (+${verdict.files.length - 5} more)` : '';

  return {
    decision: 'block',
    reason:
      `aStack Guard (H1 verification gate): You edited code/script file(s) in this turn (${shown}${extra}) `
      + 'with no test, build, syntax check, or script run after the last edit. '
      + 'Run an appropriate verification command now and report its fresh output — '
      + 'or if nothing can run here, explicitly report it as "not run" and why.',
  };
}

if (isMain(import.meta.url)) {
  await runHook('hook-verify-stop', (input) => handle(input));
}
