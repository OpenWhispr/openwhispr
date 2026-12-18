import { notesRepository } from '@/data';
import { fetchTranscriptions } from '@/data/remote/transcriptionsApi';
import { useTranscriptStore } from '@/store/useTranscriptStore';
import { TRANSCRIPTIONS_CURSOR_KEY } from './pullCursors';
import { uncheckedSync, type SyncCheckpoint } from './syncContext';

const PAGE_SIZE = 100;

export async function pullTranscriptions(checkpoint: SyncCheckpoint = uncheckedSync): Promise<void> {
  checkpoint();
  const since = notesRepository.getSyncState(TRANSCRIPTIONS_CURSOR_KEY);
  let cursor: string | undefined = since ?? undefined;
  let maxUpdatedAt = since ?? '';

  while (true) {
    checkpoint();
    const page = since
      ? await fetchTranscriptions({ limit: PAGE_SIZE, since: cursor })
      : await fetchTranscriptions({ limit: PAGE_SIZE, before: cursor });
    checkpoint();

    if (page.length === 0) break;

    await useTranscriptStore.getState().applySyncedTranscriptions(page);
    checkpoint();

    for (const remote of page) {
      if (remote.updated_at && remote.updated_at > maxUpdatedAt) {
        maxUpdatedAt = remote.updated_at;
      }
    }

    if (page.length < PAGE_SIZE) break;
    const last = page[page.length - 1];
    const nextCursor = since ? last.updated_at : last.created_at;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  checkpoint();
  if (maxUpdatedAt) {
    notesRepository.setSyncState(TRANSCRIPTIONS_CURSOR_KEY, maxUpdatedAt);
  }
}
