import { useMemo, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { SearchField } from '@/components/ui/SearchField';
import { GlassIconButton } from '@/components/ui/GlassIconButton';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { readableColumn } from '@/components/ui/readableColumn';
import { useNoteSearch } from '@/hooks/useNoteSearch';
import { useNotesStore } from '@/store/useNotesStore';
import {
  highlightParts,
  searchExcerpt,
  searchResultTime,
  type NoteSearchFilter,
  type NoteSearchGroup,
} from '@/lib/noteSearch';
import { safeHaptics } from '@/lib/utils';
import type { Note } from '@/data';

const CARD_SHADOW = {
  shadowColor: '#000000',
  shadowOpacity: 0.06,
  shadowRadius: 8,
  shadowOffset: { width: 0, height: 2 },
  elevation: 2,
};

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
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
      className={`h-8 justify-center rounded-full px-3.5 ${
        selected ? 'bg-[#111113]' : 'border border-separator/40 bg-secondarySystemGroupedBackground'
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
  group,
  query,
  folderName,
}: {
  note: Note;
  group: NoteSearchGroup['key'];
  query: string;
  folderName: string | undefined;
}) {
  const kind = note.noteType === 'meeting' ? 'Meeting' : (folderName ?? 'Note');
  const excerpt = searchExcerpt(note.content, query);
  return (
    <Pressable
      testID={`note-search-result-${note.id}`}
      accessibilityRole="button"
      onPress={() => {
        safeHaptics('selection');
        useNotesStore.getState().setActiveNoteId(note.id);
        router.push(`/(tabs)/(notes)/${note.id}`);
      }}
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
  );
}

/**
 * Full-screen note search, opened from the glass magnifier on Notes. The field takes focus at
 * once; chips narrow the results to meetings, other notes, or the folder search was opened from.
 */
export default function NoteSearchScreen() {
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ folderId?: string }>();
  const folderId = params.folderId ? Number(params.folderId) : null;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<NoteSearchFilter>(folderId != null ? 'folder' : 'all');
  const folders = useNotesStore((state) => state.folders);
  const spaceFolders = useNotesStore((state) => state.spaceFolders);
  const { groups, isSearching } = useNoteSearch(query, filter, folderId);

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
        <View className="min-h-[44px] flex-row items-center gap-3">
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
                style={[CARD_SHADOW, { borderCurve: 'continuous' }]}
                className="mx-4 overflow-hidden rounded-2xl border border-separator/40 bg-secondarySystemGroupedBackground"
              >
                {group.notes.map((note, i) => (
                  <View key={note.id}>
                    {i > 0 ? <View className="ml-4 h-px bg-separator" /> : null}
                    <ResultRow
                      note={note}
                      group={group.key}
                      query={query}
                      folderName={
                        note.folderId != null ? folderNames.get(note.folderId) : undefined
                      }
                    />
                  </View>
                ))}
              </View>
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}
