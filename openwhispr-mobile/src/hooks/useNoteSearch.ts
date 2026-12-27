import { useEffect, useMemo, useState } from 'react';
import { notesRepository } from '@/data';
import { useNotesStore } from '@/store/useNotesStore';
import {
  filterSearchResults,
  groupSearchResults,
  type NoteSearchFilter,
  type NoteSearchGroup,
} from '@/lib/noteSearch';

const SEARCH_DELAY_MS = 150;

/**
 * Notes whose title, text, AI summary or transcript holds the query, narrowed by the filter and
 * grouped by when they were last changed, with the part of each transcript that matched.
 * `folderId` is the folder "This folder" searches. The search stays mounted
 * under a note opened from it, so results are read again whenever notes change anywhere: every
 * edit, delete, move and sync pull reloads the store's note list, replacing its array.
 */
export function useNoteSearch(
  query: string,
  filter: NoteSearchFilter,
  folderId: number | null,
): {
  groups: NoteSearchGroup[];
  transcriptExcerpts: Map<number, string | null>;
  isSearching: boolean;
  count: number;
} {
  const notes = useNotesStore((state) => state.notes);
  const folderCounts = useNotesStore((state) => state.folderCounts);
  const trimmed = query.trim();
  // The query reads every transcript on the JS thread, so it waits for a pause in typing.
  const [searched, setSearched] = useState(trimmed);
  useEffect(() => {
    const timer = setTimeout(() => setSearched(trimmed), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [trimmed]);
  const scopeFolderId = filter === 'folder' && folderId != null ? folderId : undefined;

  const results = useMemo(() => {
    if (!trimmed || !searched) return [];
    return notesRepository.searchNotes(searched, scopeFolderId);
    // notes and folderCounts only invalidate. The note list holds just the browsed folder, but
    // the store reloads it after every write to any note (updateNote, deleteNote, the moves,
    // sync), so a new array means the results may be stale. folderCounts covers folder changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmed, searched, scopeFolderId, notes, folderCounts]);

  const filtered = useMemo(
    () =>
      filterSearchResults(
        results.map((result) => result.note),
        filter,
      ),
    [results, filter],
  );
  const groups = useMemo(() => groupSearchResults(filtered), [filtered]);
  const transcriptExcerpts = useMemo(
    () => new Map(results.map((result) => [result.note.id, result.transcriptExcerpt])),
    [results],
  );
  return { groups, transcriptExcerpts, isSearching: trimmed.length > 0, count: filtered.length };
}
