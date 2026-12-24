import { useEffect, useMemo, useState } from 'react';
import { notesRepository, type Note } from '@/data';
import { NOTE_ROW_PREVIEW_LENGTH } from '@/lib/notes/noteRowStatus';
import { useNotesStore } from '@/store/useNotesStore';

export interface NoteRowExtras {
  pushRejectedIds: ReadonlySet<number>;
  awaitingConnectionIds: ReadonlySet<number>;
  transcriptPreviews: ReadonlyMap<number, string>;
}

const NO_IDS: ReadonlySet<number> = new Set();

/** What a notes list shows on its rows that the note rows themselves don't carry. */
export function useNoteRowExtras(notes: Note[]): NoteRowExtras {
  const storeNotes = useNotesStore((s) => s.notes);
  const transcriptRevision = useNotesStore((s) => s.transcriptRevision);
  const isMeetingAwaitingConnection = useNotesStore((s) => s.isMeetingAwaitingConnection);

  const pushRejectedIds = useMemo(
    () => new Set(notesRepository.listPushRejectedNoteIds()),
    // The store reloads its notes after every sync pass, which is when this set changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [notes],
  );

  const transcriptPreviews = useMemo(
    () =>
      notesRepository.getTranscriptPreviews(
        notes.filter((note) => !note.content.trim()).map((note) => note.id),
        NOTE_ROW_PREVIEW_LENGTH,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [notes, transcriptRevision],
  );

  const failedIdsKey = notes
    .filter((note) => note.transcriptionStatus === 'failed')
    .map((note) => note.id)
    .join(',');
  const [awaiting, setAwaiting] = useState<{ key: string; ids: ReadonlySet<number> }>({
    key: '',
    ids: NO_IDS,
  });
  useEffect(() => {
    if (!failedIdsKey) {
      setAwaiting((prev) => (prev.key ? { key: '', ids: NO_IDS } : prev));
      return;
    }
    let cancelled = false;
    const ids = failedIdsKey.split(',').map(Number);
    Promise.all(ids.map((id) => isMeetingAwaitingConnection(id).catch(() => false))).then(
      (waiting) => {
        if (cancelled) return;
        setAwaiting({ key: failedIdsKey, ids: new Set(ids.filter((_, index) => waiting[index])) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [failedIdsKey, storeNotes, isMeetingAwaitingConnection]);

  return {
    pushRejectedIds,
    // An answer read for another set of failed notes says nothing about this one.
    awaitingConnectionIds: awaiting.key === failedIdsKey ? awaiting.ids : NO_IDS,
    transcriptPreviews,
  };
}
