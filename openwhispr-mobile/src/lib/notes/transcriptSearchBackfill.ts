import { notesRepository } from '@/data';
import { isMeetingActive } from '@/lib/notes/activeMeeting';
import { Sentry } from '@/lib/sentry';

// A batch holds the JS thread until it is done, and indexing a transcript takes longer the longer
// the meeting was, so a batch is kept small.
const BATCH_SIZE = 10;
const BATCH_GAP_MS = 200;
const MEETING_RETRY_MS = 30_000;

export interface TranscriptSearchBackfillDeps {
  indexBatch: (limit: number) => number;
  isMeetingActive: () => boolean;
  reportError: (error: unknown) => void;
}

/**
 * Makes transcripts saved before search read them searchable, a batch per timer tick so launch and
 * typing never wait on it, and never while a meeting records or finishes. What is left to do is
 * read from the database each time, so a killed app picks up where it stopped. A batch that fails
 * ends the pass until the next launch.
 */
export function runTranscriptSearchBackfill(deps: TranscriptSearchBackfillDeps): void {
  const step = (): void => {
    if (deps.isMeetingActive()) {
      setTimeout(step, MEETING_RETRY_MS);
      return;
    }
    let indexed: number;
    try {
      indexed = deps.indexBatch(BATCH_SIZE);
    } catch (error) {
      deps.reportError(error);
      return;
    }
    if (indexed === BATCH_SIZE) setTimeout(step, BATCH_GAP_MS);
  };
  setTimeout(step, BATCH_GAP_MS);
}

let hasStarted = false;

/** Runs the backfill once per JS runtime. Call after the notes store is initialized. */
export function startTranscriptSearchBackfillOnce(): void {
  if (hasStarted) return;
  hasStarted = true;
  runTranscriptSearchBackfill({
    indexBatch: (limit) => notesRepository.indexTranscriptsForSearch(limit),
    isMeetingActive,
    reportError: (error) =>
      Sentry.captureException(error, { tags: { feature: 'transcript-search-backfill' } }),
  });
}
