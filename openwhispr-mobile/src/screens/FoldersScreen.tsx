import { useState, useCallback, useMemo, type ReactElement } from 'react';
import { View, ScrollView, Alert, ActionSheetIOS, Platform, RefreshControl } from 'react-native';

const SCROLL_PADDING = 16;
import { router } from 'expo-router';
import { useNotesStore } from '@/store/useNotesStore';
import { NotesTopBar } from '@/components/notes/NotesTopBar';
import { GroupedList } from '@/components/notes/GroupedList';
import { FolderRow } from '@/components/notes/FolderRow';
import { SectionHeader } from '@/components/notes/SectionHeader';
import { NewFolderSheet } from '@/components/notes/NewFolderSheet';
import { ImportCallSheet } from '@/components/notes/ImportCallSheet';
import { SpacesSection } from '@/components/notes/SpacesSection';
import { PrivateWorkspaceSwitcher } from '@/components/notes/PrivateWorkspaceSwitcher';
import { safeHaptics } from '@/lib/utils';
import { confirmDestructive } from '@/lib/alerts';
import { SyncStatusLabel } from '@/components/notes/SyncStatusLabel';
import { useManualSyncRefresh } from '@/hooks/useManualSyncRefresh';
import { Fab, FAB_BOTTOM_PADDING, type FabAction } from '@/components/ui/Fab';
import { readableColumn } from '@/components/ui/readableColumn';
import { CalendarConnectCard } from '@/components/notes/CalendarConnectCard';
import { CalendarSyncNotice } from '@/components/notes/CalendarSyncNotice';
import { GoogleCalendarConnectSheet } from '@/components/notes/GoogleCalendarConnectSheet';
import { useCalendarConnectCard } from '@/hooks/useCalendarConnectCard';
import { ComingUpSection } from '@/components/notes/ComingUpSection';
import { useTodaysMeetings } from '@/hooks/useTodaysMeetings';
import { useOpenMeetingNote } from '@/hooks/useOpenMeetingNote';

const NEW_NOTE_FAB_ACTION: FabAction = {
  id: 'note',
  label: 'New Note',
  icon: 'square.and.pencil',
  mdIcon: 'SquarePen',
};

const RECORD_MEETING_FAB_ACTION: FabAction = {
  id: 'meeting',
  label: 'Record meeting',
  icon: 'mic',
  mdIcon: 'Mic',
};

const IMPORT_CALL_FAB_ACTION: FabAction = {
  id: 'import-call',
  label: 'Import call',
  icon: 'phone.arrow.down.left',
  mdIcon: 'PhoneIncoming',
};

const NEW_FOLDER_FAB_ACTION: FabAction = {
  id: 'folder',
  label: 'New Folder',
  icon: 'folder.badge.plus',
  mdIcon: 'FolderPlus',
};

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
    createNote,
    createFolder,
    renameFolder,
    deleteFolderSafe,
  } = useNotesStore();
  const [newFolderVisible, setNewFolderVisible] = useState(false);
  const [importCallVisible, setImportCallVisible] = useState(false);
  const [connectSheetVisible, setConnectSheetVisible] = useState(false);
  const calendarCard = useCalendarConnectCard();
  const today = useTodaysMeetings();
  const openMeeting = useOpenMeetingNote();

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
      } else if (id === 'import-call') {
        setImportCallVisible(true);
      } else if (id === 'folder') {
        handleNewFolder();
      }
    },
    [handleCompose, handleNewFolder],
  );

  const fabActions = useMemo<FabAction[]>(
    () => [
      NEW_NOTE_FAB_ACTION,
      RECORD_MEETING_FAB_ACTION,
      ...(Platform.OS === 'ios' ? [IMPORT_CALL_FAB_ACTION] : []),
      NEW_FOLDER_FAB_ACTION,
    ],
    [],
  );

  return (
    <View className="flex-1 bg-systemBackground">
      <NotesTopBar
        title="Folders"
        wrapTitle={renderWorkspaceTitle}
        onSearchPress={() => router.push('/(tabs)/(notes)/search')}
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

        {calendarCard.visible ? (
          <View className="mb-2">
            <CalendarConnectCard now={today.now} onConnect={() => setConnectSheetVisible(true)} />
          </View>
        ) : null}

        <CalendarSyncNotice issue={today.issue} />
        {today.connected && (today.meetings.length > 0 || !today.issue) ? (
          <ComingUpSection
            meetings={today.meetings}
            now={today.now}
            onOpenMeeting={openMeeting}
            onShowMore={() => router.push('/(tabs)/(notes)/upcoming')}
          />
        ) : null}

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
                onLongPress={() => handleFolderLongPress(folder.id, folder.name, folder.isDefault)}
              />
            ))}
          </GroupedList>

          <SpacesSection spaces={teamSpaces} onSelect={goToSpace} />
        </>
      </ScrollView>

      <Fab
        icon="plus"
        mdIcon="Plus"
        accessibilityLabel="Create"
        actions={fabActions}
        onActionPress={handleFabAction}
      />

      <GoogleCalendarConnectSheet
        visible={connectSheetVisible}
        onClose={() => setConnectSheetVisible(false)}
      />

      <NewFolderSheet
        visible={newFolderVisible}
        onClose={() => setNewFolderVisible(false)}
        onCreate={handleCreateFolder}
      />

      {Platform.OS === 'ios' ? (
        <ImportCallSheet visible={importCallVisible} onClose={() => setImportCallVisible(false)} />
      ) : null}
    </View>
  );
}
