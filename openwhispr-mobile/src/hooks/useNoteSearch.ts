import { useMemo } from 'react';
import { notesRepository } from '@/data';
import { useNotesStore } from '@/store/useNotesStore';
import {
  filterSearchResults,
  groupSearchResults,
  type NoteSearchFilter,
  type NoteSearchGroup,
} from '@/lib/noteSearch';

/**
 * Notes whose title or text holds the query, narrowed by the filter and grouped by when they
 * were last changed. `folderId` is the folder "This folder" searches. The search stays mounted
 * under a note opened from it, so results are read again whenever notes change anywhere: every
 * edit, delete, move and sync pull reloads the store's note list, replacing its array.
 */
export function useNoteSearch(
  query: string,
  filter: NoteSearchFilter,
  folderId: number | null,
): { groups: NoteSearchGroup[]; isSearching: boolean; count: number } {
  const notes = useNotesStore((state) => state.notes);
  const folderCounts = useNotesStore((state) => state.folderCounts);
  const trimmed = query.trim();
  const scopeFolderId = filter === 'folder' && folderId != null ? folderId : undefined;

  const results = useMemo(() => {
    if (!trimmed) return [];
    return filterSearchResults(notesRepository.searchNotes(trimmed, scopeFolderId), filter);
    // notes and folderCounts only invalidate. The note list holds just the browsed folder, but
    // the store reloads it after every write to any note (updateNote, deleteNote, the moves,
    // sync), so a new array means the results may be stale. folderCounts covers folder changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmed, scopeFolderId, filter, notes, folderCounts]);

  const groups = useMemo(() => groupSearchResults(results), [results]);
  return { groups, isSearching: trimmed.length > 0, count: results.length };
}
