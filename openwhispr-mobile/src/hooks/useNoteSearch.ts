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
 * were last changed. `folderId` is the folder "This folder" searches. Results refresh when notes
 * are added or removed anywhere while the search is open.
 */
export function useNoteSearch(
  query: string,
  filter: NoteSearchFilter,
  folderId: number | null,
): { groups: NoteSearchGroup[]; isSearching: boolean; count: number } {
  const folderCounts = useNotesStore((state) => state.folderCounts);
  const trimmed = query.trim();
  const scopeFolderId = filter === 'folder' && folderId != null ? folderId : undefined;

  const results = useMemo(() => {
    if (!trimmed) return [];
    return filterSearchResults(notesRepository.searchNotes(trimmed, scopeFolderId), filter);
    // folderCounts only invalidates: it changes whenever a note is added, moved or removed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmed, scopeFolderId, filter, folderCounts]);

  const groups = useMemo(() => groupSearchResults(results), [results]);
  return { groups, isSearching: trimmed.length > 0, count: results.length };
}
