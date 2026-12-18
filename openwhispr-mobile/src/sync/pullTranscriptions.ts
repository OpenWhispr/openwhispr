import { notesRepository } from '@/data';
import { fetchTranscriptions, type RemoteTranscription } from '@/data/remote/transcriptionsApi';
import { useTranscriptStore } from '@/store/useTranscriptStore';
import { TRANSCRIPTIONS_CURSOR_KEY } from './pullCursors';
import { SyncStalledError, uncheckedSync, type SyncCheckpoint } from './syncContext';

const PAGE_SIZE = 100;
const APPLY_BATCH_SIZE = 500;
// Re-read a small window behind the saved cursor so concurrent transactions that
// committed slightly after the previous pull are never missed (idempotent on apply).
const DELTA_READ_OVERLAP_MS = 10_000;

function toEpochMs(iso: string | null | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function deltaStartCursor(since: string): string {
  const ms = Date.parse(since);
  if (!Number.isFinite(ms)) return since;
  return new Date(Math.max(0, ms - DELTA_READ_OVERLAP_MS)).toISOString();
}

export async function pullTranscriptions(checkpoint: SyncCheckpoint = uncheckedSync): Promise<void> {
  checkpoint();
  const since = notesRepository.getSyncState(TRANSCRIPTIONS_CURSOR_KEY);
  const startEpoch = useTranscriptStore.getState().getHistoryEpoch();
  let cursor: string | undefined = since ? deltaStartCursor(since) : undefined;
  let maxUpdatedAtIso = since ?? '';
  let maxUpdatedAtMs = toEpochMs(since);
  let buffered: RemoteTranscription[] = [];

  const flushBuffered = async (): Promise<void> => {
    if (buffered.length === 0) return;
    const batch = buffered;
    buffered = [];
    await useTranscriptStore.getState().applySyncedTranscriptions(batch, startEpoch);
    checkpoint();
  };

  while (true) {
    checkpoint();
    const page = since
      ? await fetchTranscriptions({ limit: PAGE_SIZE, since: cursor })
      : await fetchTranscriptions({ limit: PAGE_SIZE, before: cursor });
    checkpoint();

    if (page.length === 0) break;

    buffered.push(...page);
    if (buffered.length >= APPLY_BATCH_SIZE) {
      await flushBuffered();
    }

    for (const remote of page) {
      const updatedMs = toEpochMs(remote.updated_at);
      if (updatedMs > maxUpdatedAtMs) {
        maxUpdatedAtMs = updatedMs;
        maxUpdatedAtIso = new Date(updatedMs).toISOString();
      }
    }

    if (page.length < PAGE_SIZE) break;
    const last = page[page.length - 1];
    const nextCursor = since ? last.updated_at : last.created_at;
    if (!nextCursor || nextCursor === cursor) {
      await flushBuffered();
      throw new SyncStalledError(
        `pullTranscriptions stalled on ${since ? 'delta' : 'snapshot'} cursor ${cursor ?? '(start)'}`,
      );
    }
    cursor = nextCursor;
  }

  await flushBuffered();
  checkpoint();
  if (maxUpdatedAtIso && useTranscriptStore.getState().getHistoryEpoch() === startEpoch) {
    notesRepository.setSyncState(TRANSCRIPTIONS_CURSOR_KEY, maxUpdatedAtIso);
  }
}
