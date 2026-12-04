import { useState, useCallback, useMemo, type ReactElement } from 'react';
import { View, ScrollView, Alert, ActionSheetIOS, RefreshControl } from 'react-native';
import { Text } from '@/components/ui/Text';

const SCROLL_PADDING = 16;
import { router } from 'expo-router';
import { useNotesStore } from '@/store/useNotesStore';
import { notesRepository } from '@/data';
import { NotesTopBar } from '@/components/notes/NotesTopBar';
import { GroupedList } from '@/components/notes/GroupedList';
import { FolderRow } from '@/components/notes/FolderRow';
import { NoteRow } from '@/components/notes/NoteRow';
import type { RestoreRow } from '@/components/ui/SwipeableCard';
import { SectionHeader } from '@/components/notes/SectionHeader';
import { NewFolderSheet } from '@/components/notes/NewFolderSheet';
import { SpacesSection } from '@/components/notes/SpacesSection';
import { PrivateWorkspaceSwitcher } from '@/components/notes/PrivateWorkspaceSwitcher';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { groupNotesByDate } from '@/lib/groupNotesByDate';
import { safeHaptics } from '@/lib/utils';
import { alertMeetingNoteNotDeletable, confirmDestructive } from '@/lib/alerts';
import { useLiveMeetingNoteId } from '@/components/notes/liveMeetingNote';
import { SyncStatusLabel } from '@/components/notes/SyncStatusLabel';
import { useManualSyncRefresh } from '@/hooks/useManualSyncRefresh';
import { Fab, FAB_BOTTOM_PADDING, type FabAction } from '@/components/ui/Fab';
import { readableColumn } from '@/components/ui/readableColumn';

const FAB_ACTIONS: FabAction[] = [
  { id: 'note', label: 'New Note', icon: 'square.and.pencil', mdIcon: 'SquarePen' },
  { id: 'meeting', label: 'Record meeting', icon: 'mic', mdIcon: 'Mic' },
  { id: 'folder', label: 'New Folder', icon: 'folder.badge.plus', mdIcon: 'FolderPlus' },
];

function renderWorkspaceTitle(heading: ReactElement): ReactElement {
  return <PrivateWorkspaceSwitcher heading={heading} />;
}

export default function FoldersScreen(): ReactElement {
  const {
    folders,
    folderCounts,
    spaces,
    privateWorkspaces,
    activePrivateWorkspaceId,
    getPrivateNoteFolderId,
    setActiveFolderId,
    setActiveSpaceId,
    setActiveNoteId,
    createNote,
    createFolder,
    renameFolder,
    deleteFolderSafe,
    deleteNote,
  } = useNotesStore();
  const [searchValue, setSearchValue] = useState('');
  const [newFolderVisible, setNewFolderVisible] = useState(false);

  const trimmedQuery = searchValue.trim();
  const isSearching = trimmedQuery.length > 0;

  // folderCounts is included so results refresh when notes are added/removed
  // anywhere in the app while a search is open.
  const searchResults = useMemo(() => {
    if (!isSearching) return [];
    return notesRepository.searchNotes(trimmedQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmedQuery, isSearching, folderCounts]);

  const buckets = useMemo(() => groupNotesByDate(searchResults), [searchResults]);

  // With a Private per workspace the screen shows one workspace at a time, as desktop does:
  // its Private above and its team spaces below. The unassigned Personal list belongs to no
  // workspace, so it keeps every team space in reach.
  const teamSpaces = useMemo(
    () =>
      spaces.filter(
        (s) =>
          s.kind === 'team' &&
          (privateWorkspaces.length === 0 ||
            activePrivateWorkspaceId === null ||
            s.workspaceId === activePrivateWorkspaceId),
      ),
    [spaces, privateWorkspaces, activePrivateWorkspaceId],
  );

  const { refreshing, onRefresh } = useManualSyncRefresh();

  const goToFolder = useCallback(
    (folderId: number) => {
      safeHaptics('selection');
      setActiveFolderId(folderId);
      router.push({ pathname: '/(tabs)/(notes)/notes', params: { folderId: String(folderId) } });
    },
    [setActiveFolderId],
  );

  const goToSpace = useCallback(
    (spaceId: number) => {
      safeHaptics('selection');
      setActiveSpaceId(spaceId);
      router.push({ pathname: '/(tabs)/(notes)/notes', params: { spaceId: String(spaceId) } });
    },
    [setActiveSpaceId],
  );

  const handleCompose = useCallback(() => {
    const note = createNote(undefined, undefined, getPrivateNoteFolderId());
    router.push(`/(tabs)/(notes)/${note.id}`);
  }, [createNote, getPrivateNoteFolderId]);

  const handleNotePress = useCallback(
    (id: number) => {
      safeHaptics('selection');
      setActiveNoteId(id);
      router.push(`/(tabs)/(notes)/${id}`);
    },
    [setActiveNoteId],
  );

  const liveMeetingNoteId = useLiveMeetingNoteId();
  const handleDeleteNote = useCallback(
    (id: number, restoreRow: RestoreRow) => {
      // The store refuses it too; answering here keeps the swiped row from staying hidden.
      if (id === liveMeetingNoteId) {
        restoreRow();
        alertMeetingNoteNotDeletable();
        return;
      }
      confirmDestructive(
        'Delete Note',
        'This note will be deleted permanently.',
        () => {
          safeHaptics('warning');
          deleteNote(id);
        },
        { onCancel: restoreRow },
      );
    },
    [deleteNote, liveMeetingNoteId],
  );

  const handleNewFolder = useCallback(() => {
    safeHaptics('light');
    setNewFolderVisible(true);
  }, []);

  const handleCreateFolder = useCallback(
    (name: string) => {
      createFolder(name);
    },
    [createFolder],
  );

  const handleFolderLongPress = useCallback(
    (folderId: number, folderName: string, isDefault: number | null) => {
      if (isDefault) {
        safeHaptics('light');
        return;
      }
      safeHaptics('medium');
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: ['Rename', 'Delete', 'Cancel'],
          destructiveButtonIndex: 1,
          cancelButtonIndex: 2,
        },
        (index) => {
          if (index === 0) {
            Alert.prompt('Rename Folder', '', (text) => {
              const trimmed = text?.trim();
              if (trimmed) renameFolder(folderId, trimmed);
            });
          } else if (index === 1) {
            const noteCount = folderCounts[folderId] ?? 0;
            confirmDestructive(
              'Delete Folder',
              noteCount > 0
                ? `"${folderName}" and its ${noteCount} ${noteCount === 1 ? 'note' : 'notes'} will be deleted.`
                : `"${folderName}" will be deleted.`,
              () => deleteFolderSafe(folderId),
            );
          }
        },
      );
    },
    [renameFolder, deleteFolderSafe, folderCounts],
  );

  const handleFabAction = useCallback(
    (id: string) => {
      if (id === 'note') {
        handleCompose();
      } else if (id === 'meeting') {
        router.push('/(tabs)/(notes)/meeting-record');
      } else if (id === 'folder') {
        handleNewFolder();
      }
    },
    [handleCompose, handleNewFolder],
  );

  return (
    <View className="flex-1 bg-systemBackground">
      <NotesTopBar
        title={isSearching ? 'Search' : 'Folders'}
        wrapTitle={isSearching ? undefined : renderWorkspaceTitle}
        searchValue={searchValue}
        onSearchChange={setSearchValue}
      />
      <ScrollView
        contentContainerStyle={[
          readableColumn,
          { padding: SCROLL_PADDING, paddingBottom: FAB_BOTTOM_PADDING },
        ]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <SyncStatusLabel />

        {isSearching ? (
          buckets.length === 0 ? (
            <GroupedList>
              <GroupedList.Row contentInsetLeft={16}>
                <View className="items-center gap-2 py-8">
                  <SystemIcon
                    name="magnifyingglass"
                    mdName="Search"
                    size={32}
                    color="quaternaryLabel"
                  />
                  <Text className="text-[15px] text-tertiaryLabel">
                    {`No results for "${trimmedQuery}"`}
                  </Text>
                </View>
              </GroupedList.Row>
            </GroupedList>
          ) : (
            buckets.map((bucket) => (
              <View key={bucket.key}>
                <SectionHeader label={bucket.label} />
                <GroupedList dividerInset={16} tinted>
                  {bucket.notes.map((note) => (
                    <NoteRow
                      key={note.id}
                      note={note}
                      bucket={bucket.key}
                      tinted
                      onPress={() => handleNotePress(note.id)}
                      onDelete={(restoreRow) => handleDeleteNote(note.id, restoreRow)}
                    />
                  ))}
                </GroupedList>
              </View>
            ))
          )
        ) : (
          <>
            <SectionHeader label="Private Space" />
            <GroupedList>
              {folders.map((folder) => (
                <FolderRow
                  key={folder.id}
                  sfName="folder"
                  mdName="Folder"
                  label={folder.name}
                  count={folderCounts[folder.id] ?? 0}
                  onPress={() => goToFolder(folder.id)}
                  onLongPress={() =>
                    handleFolderLongPress(folder.id, folder.name, folder.isDefault)
                  }
                />
              ))}
            </GroupedList>

            <SpacesSection spaces={teamSpaces} onSelect={goToSpace} />
          </>
        )}
      </ScrollView>

      <Fab
        icon="plus"
        mdIcon="Plus"
        accessibilityLabel="Create"
        actions={FAB_ACTIONS}
        onActionPress={handleFabAction}
      />

      <NewFolderSheet
        visible={newFolderVisible}
        onClose={() => setNewFolderVisible(false)}
        onCreate={handleCreateFolder}
      />
    </View>
  );
}
