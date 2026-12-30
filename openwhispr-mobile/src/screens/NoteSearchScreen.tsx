import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Pressable, ScrollView, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { SearchField } from '@/components/ui/SearchField';
import { GlassIconButton } from '@/components/ui/GlassIconButton';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { readableColumn } from '@/components/ui/readableColumn';
import { SwipeableCard, type RestoreRow } from '@/components/ui/SwipeableCard';
import { MoveToFolderSheet } from '@/components/notes/MoveToFolderSheet';
import { useLiveMeetingNoteId } from '@/components/notes/liveMeetingNote';
import { useMoveNote } from '@/hooks/useMoveNote';
import { useNoteSearch } from '@/hooks/useNoteSearch';
import { useReducedMotionFlag } from '@/hooks/useMotion';
import { useNotesStore } from '@/store/useNotesStore';
import {
  highlightParts,
  searchMatch,
  searchResultTime,
  type NoteSearchFilter,
  type NoteSearchGroup,
} from '@/lib/noteSearch';
import { getNoteBodyTabLabel } from '@/lib/notes/noteBodyTabs';
import { safeHaptics } from '@/lib/utils';
import { alertMeetingNoteNotDeletable, confirmDestructive } from '@/lib/alerts';
import type { Note } from '@/data';
import { CARD_RADIUS, CARD_SHADOW } from '@/components/ui/cardShadow';
import { useThemePalette } from '@/hooks/useThemePalette';

function Highlighted({
  text,
  query,
  className,
  numberOfLines,
}: {
  text: string;
  query: string;
  className: string;
  numberOfLines: number;
}) {
  return (
    <Text className={className} numberOfLines={numberOfLines}>
      {highlightParts(text, query).map((part, i) =>
        part.match ? (
          <Text key={i} className="font-semibold text-link">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}

function FilterChip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  const { isDark } = useThemePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        selected || isDark ? null : CARD_SHADOW,
        { borderCurve: 'continuous', opacity: pressed ? 0.7 : 1 },
      ]}
      className={`h-8 justify-center rounded-full px-3.5 ${
        selected ? 'bg-brand' : 'border border-border-default bg-surface-primary'
      }`}
    >
      <Text className={`text-[13px] font-semibold ${selected ? 'text-white' : 'text-label'}`}>
        {label}
      </Text>
    </Pressable>
  );
}

function ResultRow({
  note,
  transcriptExcerpt,
  group,
  query,
  folderName,
  onDelete,
  onMove,
}: {
  note: Note;
  transcriptExcerpt: string | null;
  group: NoteSearchGroup['key'];
  query: string;
  folderName: string | undefined;
  onDelete: (restore: RestoreRow) => void;
  onMove: () => void;
}) {
  const kind = note.noteType === 'meeting' ? 'Meeting' : (folderName ?? 'Note');
  const { source, excerpt } = searchMatch(note, transcriptExcerpt, query);
  // The note's own text needs no label; a summary or transcript is named as its tab is.
  const sourceLabel =
    source === 'enhanced' || source === 'transcript'
      ? getNoteBodyTabLabel(source, { contentIsTranscript: false })
      : null;
  // Swipe for Move and Delete and long-press for Move, as on the notes list's rows.
  return (
    <SwipeableCard inset onDelete={onDelete} onMove={onMove}>
      <Pressable
        testID={`note-search-result-${note.id}`}
        accessibilityRole="button"
        onPress={() => {
          safeHaptics('selection');
          useNotesStore.getState().setActiveNoteId(note.id);
          router.push(`/(tabs)/(notes)/${note.id}`);
        }}
        onLongPress={onMove}
        className="gap-1 px-4 py-3 active:bg-tertiarySystemFill"
      >
        <Highlighted
          text={note.title || 'Untitled'}
          query={query}
          numberOfLines={1}
          className="text-[16px] font-semibold text-label"
        />
        <Text className="text-[13px] text-secondaryLabel" numberOfLines={1}>
          {`${kind} · ${searchResultTime(note, group)}`}
          {sourceLabel ? ` · ${sourceLabel}` : ''}
          {excerpt ? ' · “' : ''}
          {excerpt
            ? highlightParts(excerpt, query).map((part, i) =>
                part.match ? (
                  <Text key={i} className="font-semibold text-label">
                    {part.text}
                  </Text>
                ) : (
                  part.text
                ),
              )
            : null}
          {excerpt ? '”' : ''}
        </Text>
      </Pressable>
    </SwipeableCard>
  );
}

/**
 * Full-screen note search, opened from the glass magnifier on Notes. The field takes focus at
 * once; chips narrow the results to meetings, other notes, or the folder search was opened from.
 */
export default function NoteSearchScreen() {
  const { isDark } = useThemePalette();
  const reducedMotion = useReducedMotionFlag();
  const insets = useSafeAreaInsets();
  const chipsEntrance = useRef(new Animated.Value(reducedMotion ? 1 : 0)).current;

  useEffect(() => {
    if (reducedMotion) {
      chipsEntrance.setValue(1);
      return;
    }
    Animated.timing(chipsEntrance, {
      toValue: 1,
      duration: 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [chipsEntrance, reducedMotion]);
  const params = useLocalSearchParams<{ folderId?: string }>();
  const folderId = params.folderId ? Number(params.folderId) : null;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<NoteSearchFilter>(folderId != null ? 'folder' : 'all');
  const folders = useNotesStore((state) => state.folders);
  const spaceFolders = useNotesStore((state) => state.spaceFolders);
  const deleteNote = useNotesStore((state) => state.deleteNote);
  const { groups, transcriptExcerpts, isSearching } = useNoteSearch(query, filter, folderId);
  // Each note resolves its own space and Private workspace once picked, so these only stand in
  // until then.
  const move = useMoveNote({ scopeSpaceId: null, targetFolders: folders, excludeFolderId: null });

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

  const folderNames = useMemo(() => {
    const names = new Map<number, string>();
    for (const folder of [...folders, ...spaceFolders]) names.set(folder.id, folder.name);
    return names;
  }, [folders, spaceFolders]);

  const chips: { id: NoteSearchFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'meetings', label: 'Meetings' },
    { id: 'notes', label: 'Notes' },
    ...(folderId != null ? [{ id: 'folder' as const, label: 'This folder' }] : []),
  ];

  const close = () => {
    safeHaptics('selection');
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/(notes)');
  };

  return (
    <View className="flex-1 bg-systemBackground">
      <View className="px-4" style={[readableColumn, { paddingTop: insets.top + 8 }]}>
        <View className="min-h-[44px] flex-row items-center gap-2.5">
          <SearchField
            value={query}
            onChangeText={setQuery}
            placeholder="Search notes"
            accessibilityLabel="Search notes"
            autoFocus
          />
          <GlassIconButton accessibilityLabel="Close search" onPress={close}>
            <SystemIcon name="xmark" mdName="X" size={14} color="label" />
          </GlassIconButton>
        </View>
        <Animated.View
          style={{
            opacity: chipsEntrance,
            transform: [
              {
                translateY: chipsEntrance.interpolate({
                  inputRange: [0, 1],
                  outputRange: [-6, 0],
                }),
              },
            ],
          }}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            className="mt-3 grow-0"
            contentContainerStyle={{ gap: 8 }}
          >
            {chips.map((chip) => (
              <FilterChip
                key={chip.id}
                label={chip.label}
                selected={filter === chip.id}
                onPress={() => {
                  safeHaptics('selection');
                  setFilter(chip.id);
                }}
              />
            ))}
          </ScrollView>
        </Animated.View>
      </View>

      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={[readableColumn, { paddingBottom: insets.bottom + 24 }]}
      >
        {!isSearching ? null : groups.length === 0 ? (
          <View testID="note-search-empty" className="mt-16 items-center gap-2 px-8">
            <SystemIcon name="magnifyingglass" mdName="Search" size={32} color="quaternaryLabel" />
            <Text className="text-center text-[15px] text-tertiaryLabel">
              {`No results for "${query.trim()}"`}
            </Text>
          </View>
        ) : (
          groups.map((group) => (
            <View key={group.key} testID={`note-search-${group.key}`}>
              <Text
                accessibilityRole="header"
                className="mx-8 mb-2 mt-5 text-xs font-semibold uppercase tracking-wider text-secondaryLabel"
              >
                {group.label}
              </Text>
              <View
                style={[
                  { borderRadius: CARD_RADIUS, borderCurve: 'continuous' },
                  !isDark && CARD_SHADOW,
                ]}
                className="mx-4 bg-surface-primary"
              >
                <View
                  style={{ borderCurve: 'continuous' }}
                  className="overflow-hidden rounded-[16px] border border-border-default"
                >
                  {group.notes.map((note, i) => (
                    <View key={note.id}>
                      {i > 0 ? <View className="ml-4 h-px bg-border-default" /> : null}
                      <ResultRow
                        note={note}
                        transcriptExcerpt={transcriptExcerpts.get(note.id) ?? null}
                        group={group.key}
                        query={query}
                        folderName={
                          note.folderId != null ? folderNames.get(note.folderId) : undefined
                        }
                        onDelete={(restoreRow) => handleDeleteNote(note.id, restoreRow)}
                        onMove={() => move.open(note.id)}
                      />
                    </View>
                  ))}
                </View>
              </View>
            </View>
          ))
        )}
      </ScrollView>

      <MoveToFolderSheet {...move.sheetProps} />
    </View>
  );
}
