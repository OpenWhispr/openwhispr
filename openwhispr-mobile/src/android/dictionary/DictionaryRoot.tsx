import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  FlatList,
  Pressable,
  TextInput,
  View,
  type ListRenderItem,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useScrollToTop } from '@react-navigation/native';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { SegmentedControl } from '@/components/ui/SegmentedControl.android';
import { safeHaptics } from '@/android/shared/lib/utils';
import { sharedWordKey } from '@/android/shared/lib/sharedDictionaryHints';
import type { Snippet } from '@/android/dictation/snippets';
import { useDictionaryStore, type DictionaryEntry } from '@/android/store/useDictionaryStore';
import { useSharedDictionaryStore } from '@/android/shared/store/useSharedDictionaryStore';
import { useSnippetsStore } from '@/android/store/useSnippetsStore';
import { useHome } from '../home/kit';
import { SearchField } from '../controls';
import { useTheme } from '../ThemeProvider';
import { useNavigationBarCanvas } from '../navigationBar';
import { useTabColors } from '../tabBar';
import { useSettingsToast } from '../settings/kit';
import {
  Card,
  Divider,
  IconButton,
  NewButton,
  NotesHeader,
  SectionLabel,
  useNotesLook,
} from '../notes/look';
import { SwipeRow } from '../notes/rows';
import {
  addWordsByHand,
  consumeRestoredRow,
  deleteSnippetWithUndo,
  deleteWordWithUndo,
} from './actions';
import { DictionaryEmpty } from './Empty';
import { loadLearnedWords, learnedInfo, reviewQueue, useAccountLearned } from './learned';
import { ReviewStack } from './ReviewStack';
import { searchSnippets, searchWords, sortWords } from './search';
import { AddWordsSheet, EditWordSheet, SnippetSheet } from './sheets';
import { shortDate } from './time';
import { useDictionaryT, type DictionaryT } from './strings';

type Mode = 'words' | 'snippets';

type ListRowItem =
  | {
      kind: 'word';
      key: string;
      entry: DictionaryEntry;
      keptAt: number | null;
      hiddenForYou: boolean;
    }
  | {
      kind: 'snippet';
      key: string;
      snippet: Snippet;
    };

/**
 * Draws one virtualized row slice so the FlatList items form a single continuous Fable card:
 * rounded 16 dp corners at the top and bottom, 1 px hairline border, outer lift shadow on the
 * ends, and inset dividers between. Keeping `{!first && <Divider />}` in slot 0 across all rows
 * preserves `{children}`'s child slot when row 0 is promoted or demoted.
 */
function CardRowFrame({
  first,
  last,
  children,
}: {
  first: boolean;
  last: boolean;
  children: React.ReactNode;
}) {
  const n = useNotesLook();
  const outerShadow =
    !first && last && typeof n.edge.boxShadow === 'string'
      ? n.edge.boxShadow.replace(/^inset[^,]+,\s*/, '')
      : undefined;
  return (
    <View
      style={[
        n.edge,
        {
          borderTopWidth: first ? 1 : 0,
          borderBottomWidth: last ? 1 : 0,
          borderTopLeftRadius: first ? 16 : 0,
          borderTopRightRadius: first ? 16 : 0,
          borderBottomLeftRadius: last ? 16 : 0,
          borderBottomRightRadius: last ? 16 : 0,
          overflow: 'hidden',
          ...(first ? null : { boxShadow: last ? outerShadow : 'none' }),
        },
      ]}
    >
      {!first && <Divider />}
      {children}
    </View>
  );
}

function Tile({ learned }: { learned: boolean }) {
  const k = useTheme().tokens;
  return (
    <View
      style={{
        width: 36,
        height: 36,
        borderRadius: 10,
        backgroundColor: k.tile,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {learned ? (
        <SystemIcon name="sparkles" mdName="Sparkles" size={17} color={k.secondary} />
      ) : (
        <Text style={{ fontSize: 14, lineHeight: 18, fontWeight: '500', color: k.secondary }}>
          Aa
        </Text>
      )}
    </View>
  );
}

function wordLine(
  entry: DictionaryEntry,
  keptAt: number | null,
  t: DictionaryT,
  language: string,
): string {
  if (entry.source === 'manual')
    return entry.addedAt
      ? t('addedByYouOn', { date: shortDate(entry.addedAt, language) })
      : t('addedByYou');
  if (keptAt) return t('learnedKeptOn', { date: shortDate(keptAt, language) });
  return entry.addedAt
    ? t('learnedOn', { date: shortDate(entry.addedAt, language) })
    : t('learned');
}

type WordRowProps = {
  entry: DictionaryEntry;
  keptAt: number | null;
  hiddenForYou: boolean;
  language: string;
  onEdit: (entry: DictionaryEntry) => void;
};

function areWordRowsEqual(prev: WordRowProps, next: WordRowProps): boolean {
  return (
    prev.entry.word === next.entry.word &&
    prev.entry.source === next.entry.source &&
    prev.entry.addedAt === next.entry.addedAt &&
    prev.entry.sharedAt === next.entry.sharedAt &&
    prev.keptAt === next.keptAt &&
    prev.hiddenForYou === next.hiddenForYou &&
    prev.language === next.language &&
    prev.onEdit === next.onEdit
  );
}

/** A word in the list: tap to edit (C3), swipe left to delete with Undo (C4). */
const WordRow = memo(function WordRow({
  entry,
  keptAt,
  hiddenForYou,
  language,
  onEdit,
}: WordRowProps) {
  const n = useNotesLook();
  const k = n.theme.tokens;
  const t = useDictionaryT();
  const line = wordLine(entry, keptAt, t, language);
  const sub = hiddenForYou ? `${line} · ${t('hiddenForYou')}` : line;
  const restored = useRef(consumeRestoredRow(entry.word)).current;
  const handleDelete = useCallback(() => deleteWordWithUndo(entry), [entry]);
  const handlePress = useCallback(() => onEdit(entry), [onEdit, entry]);
  return (
    <SwipeRow onDelete={handleDelete} restored={restored}>
      <Pressable
        cssInterop={false}
        accessibilityRole="button"
        accessibilityLabel={`${entry.word}, ${sub}`}
        onPress={handlePress}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 14,
          paddingVertical: 12,
          minHeight: 64,
          backgroundColor: pressed ? k.tile : k.surface,
        })}
      >
        <Tile learned={entry.source === 'learned'} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text numberOfLines={1} style={n.rowTitle}>
            {entry.word}
          </Text>
          <Text numberOfLines={1} style={n.rowSub}>
            {sub}
          </Text>
        </View>
      </Pressable>
    </SwipeRow>
  );
}, areWordRowsEqual);

type SnippetRowProps = {
  snippet: Snippet;
  onEdit: (snippet: Snippet) => void;
};

function areSnippetRowsEqual(prev: SnippetRowProps, next: SnippetRowProps): boolean {
  return (
    prev.snippet.trigger === next.snippet.trigger &&
    prev.snippet.replacement === next.snippet.replacement &&
    prev.onEdit === next.onEdit
  );
}

const SnippetRow = memo(function SnippetRow({ snippet, onEdit }: SnippetRowProps) {
  const n = useNotesLook();
  const k = n.theme.tokens;
  const restored = useRef(consumeRestoredRow(`snippet:${snippet.trigger}`)).current;
  const handleDelete = useCallback(() => deleteSnippetWithUndo(snippet), [snippet]);
  const handlePress = useCallback(() => onEdit(snippet), [onEdit, snippet]);
  const singleLineReplacement = useMemo(
    () => snippet.replacement.replace(/\s+/g, ' '),
    [snippet.replacement],
  );
  return (
    <SwipeRow onDelete={handleDelete} restored={restored}>
      <Pressable
        cssInterop={false}
        accessibilityRole="button"
        accessibilityLabel={`${snippet.trigger}, ${snippet.replacement}`}
        onPress={handlePress}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 14,
          paddingVertical: 12,
          minHeight: 64,
          backgroundColor: pressed ? k.tile : k.surface,
        })}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            backgroundColor: k.tile,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <SystemIcon name="text.bubble" mdName="MessagesSquare" size={18} color={k.secondary} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text numberOfLines={1} style={n.rowTitle}>
            {snippet.trigger}
          </Text>
          <Text numberOfLines={1} style={n.rowSub}>
            {singleLineReplacement}
          </Text>
        </View>
      </Pressable>
    </SwipeRow>
  );
}, areSnippetRowsEqual);

/** Words that apply from a shared list; managed on desktop, so the row only says so. */
function TeamWordsRow({ moved, topSpacing = 0 }: { moved: string[]; topSpacing?: number }) {
  const n = useNotesLook();
  const k = n.theme.tokens;
  const t = useDictionaryT();
  const summary = useSharedDictionaryStore((s) => s.summary);
  if (!summary || summary.count === 0) return null;
  const workspace = summary.workspaceName.trim() || t('yourWorkspace');
  const title =
    summary.count === 1
      ? t('teamWordsOne', { workspace })
      : t('teamWordsMany', { count: summary.count, workspace });
  const movedLine =
    moved.length === 0
      ? ''
      : moved.length === 1
        ? ` ${t('teamWordsMovedOne', { word: moved[0] })}`
        : ` ${t('teamWordsMovedMany', { count: moved.length })}`;
  return (
    <View style={topSpacing > 0 ? { paddingTop: topSpacing } : undefined}>
      <Card>
        <View
          accessible
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            padding: 14,
            minHeight: 64,
          }}
        >
          <View
            style={{
              width: 36,
              height: 36,
              borderRadius: 10,
              backgroundColor: k.tile,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <SystemIcon name="person.2" mdName="Users" size={18} color={k.secondary} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={n.rowTitle}>{title}</Text>
            <Text style={n.rowSub}>
              {t('teamWordsBody')}
              {movedLine}
            </Text>
          </View>
        </View>
      </Card>
    </View>
  );
}

/** C5: the shared search field, with Cancel beside it to leave search. */
function SearchBar({
  value,
  onChange,
  onCancel,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  placeholder: string;
}) {
  const k = useTheme().tokens;
  const t = useDictionaryT();
  const input = useRef<TextInput>(null);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48 }}>
      <SearchField
        ref={input}
        autoFocus
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        clearLabel={t('clear')}
        autoCapitalize="none"
        style={{ flex: 1 }}
      />
      <Pressable
        cssInterop={false}
        accessibilityRole="button"
        onPress={onCancel}
        hitSlop={8}
        style={({ pressed }) => ({
          minHeight: 44,
          justifyContent: 'center',
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Text style={{ color: k.accent, fontSize: 16, lineHeight: 22, fontWeight: '500' }}>
          {t('cancel')}
        </Text>
      </Pressable>
    </View>
  );
}

/** C5's "Add “Synty”" row: adds exactly what was typed. */
function AddQueryRow({ query }: { query: string }) {
  const n = useNotesLook();
  const k = n.theme.tokens;
  const t = useDictionaryT();
  return (
    <Card>
      <Pressable
        cssInterop={false}
        accessibilityRole="button"
        onPress={() => {
          safeHaptics('success');
          addWordsByHand([query.trim()]);
        }}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          padding: 14,
          minHeight: 64,
          backgroundColor: pressed ? k.tile : k.surface,
        })}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            backgroundColor: k.selFill,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <SystemIcon name="plus" mdName="Plus" size={18} color={k.accent} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text numberOfLines={1} style={[n.rowTitle, { color: k.accent }]}>
            {t('addQuery', { query: query.trim() })}
          </Text>
          <Text style={n.rowSub}>{t('toYourWords')}</Text>
        </View>
      </Pressable>
    </Card>
  );
}

function FloatingAddButton({
  hidden,
  label,
  onPress,
}: {
  hidden: boolean;
  label: string;
  onPress: () => void;
}) {
  // The Undo toast sits where the add button floats; it steps aside until the toast closes.
  const undoShowing = useSettingsToast((state) => state.action != null);
  // A plain toast ("Added 2 words") shows 2.4 s where the add button floats; the button steps
  // aside for it too, and comes back once it has gone.
  const toastId = useSettingsToast((state) => state.id);
  const [plainToast, setPlainToast] = useState(false);
  const firstToastId = useRef(toastId);
  useEffect(() => {
    if (toastId === firstToastId.current) return;
    setPlainToast(true);
    const timer = setTimeout(() => setPlainToast(false), 2600);
    return () => clearTimeout(timer);
  }, [toastId]);
  if (hidden || undoShowing || plainToast) return null;
  return <NewButton onPress={onPress} bottom={16} label={label} />;
}

const keyExtractor = (item: ListRowItem) => item.key;

/**
 * Android's Dictionary in OpenWhispr's design (Figma "C · Josh's picks"): C1 the words with
 * the learned-word review stack, C4 swipe to delete with Undo, C5 search, C6 the empty
 * states and C13 snippets. The sheets (C2, C3 and the snippet sheet) live in ./sheets.
 */
export default function DictionaryRoot() {
  const k = useTheme().tokens;
  const ty = useHome().type;
  const t = useDictionaryT();
  const { i18n } = useTranslation();
  const language = i18n.language;
  const listRef = useRef<FlatList<ListRowItem>>(null);
  useScrollToTop(listRef);
  useNavigationBarCanvas(useTabColors().bar);

  const allEntries = useDictionaryStore((s) => s.entries);
  const wordsLoaded = useDictionaryStore((s) => s.isLoaded);
  const loadWords = useDictionaryStore((s) => s.load);
  const snippets = useSnippetsStore((s) => s.entries);
  const snippetsLoaded = useSnippetsStore((s) => s.isLoaded);
  const loadSnippets = useSnippetsStore((s) => s.load);
  const sharedWordsLower = useSharedDictionaryStore((s) => s.sharedWordsLower);
  const hiddenOnlyKeys = useSharedDictionaryStore((s) => s.hiddenOnlyKeys);
  const learned = useAccountLearned();
  useEffect(() => {
    if (!wordsLoaded) void loadWords();
    if (!snippetsLoaded) void loadSnippets();
    void loadLearnedWords();
  }, [wordsLoaded, snippetsLoaded, loadWords, loadSnippets]);

  const [mode, setMode] = useState<Mode>('words');
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [addVisible, setAddVisible] = useState(false);
  const [editing, setEditing] = useState<DictionaryEntry | null>(null);
  const [snippetSheet, setSnippetSheet] = useState<{ snippet: Snippet | null } | null>(null);

  // A word moved into a shared list applies as a team word until its shared copy is gone, so
  // it leaves "your words" and the team row names it instead.
  const { entries, moved } = useMemo(() => {
    const kept: DictionaryEntry[] = [];
    const movedWords: string[] = [];
    for (const entry of allEntries) {
      if (entry.sharedAt && sharedWordsLower.has(sharedWordKey(entry.word)))
        movedWords.push(entry.word);
      else kept.push(entry);
    }
    return { entries: kept, moved: movedWords };
  }, [allEntries, sharedWordsLower]);

  const review = useMemo(() => reviewQueue(entries, learned), [entries, learned]);
  const yours = useMemo(() => {
    const reviewing = new Set(review.map((item) => item.word.toLowerCase()));
    return sortWords(
      reviewing.size === 0
        ? entries
        : entries.filter((entry) => !reviewing.has(entry.word.toLowerCase())),
    );
  }, [entries, review]);

  const closeSearch = useCallback(() => {
    setSearching(false);
    setQuery('');
  }, []);
  useEffect(() => {
    if (!searching) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      closeSearch();
      return true;
    });
    return () => sub.remove();
  }, [searching, closeSearch]);

  const onAdd = useCallback(() => {
    if (mode === 'words') setAddVisible(true);
    else setSnippetSheet({ snippet: null });
  }, [mode]);

  const onEditWord = useCallback((entry: DictionaryEntry) => setEditing(entry), []);
  const onEditSnippet = useCallback((snippet: Snippet) => setSnippetSheet({ snippet }), []);
  const closeAdd = useCallback(() => setAddVisible(false), []);
  const closeEdit = useCallback(() => setEditing(null), []);
  const closeSnippetSheet = useCallback(() => setSnippetSheet(null), []);

  const wordSearch = useMemo(
    () =>
      searching && mode === 'words' ? searchWords(entries, query) : { exact: null, matches: [] },
    [searching, mode, entries, query],
  );
  const snippetHits = useMemo(
    () => (searching && mode === 'snippets' ? searchSnippets(snippets, query) : []),
    [searching, mode, snippets, query],
  );

  const wordsEmpty = wordsLoaded && entries.length === 0 && moved.length === 0;
  const snippetsEmpty = snippetsLoaded && snippets.length === 0;
  const showEmpty = !searching && (mode === 'words' ? wordsEmpty : snippetsEmpty);

  const toWordItems = useCallback(
    (sourceEntries: DictionaryEntry[]): ListRowItem[] =>
      sourceEntries.map((entry) => ({
        kind: 'word',
        key: `word:${entry.word}`,
        entry,
        keptAt:
          entry.source === 'learned' ? (learnedInfo(learned, entry.word)?.keptAt ?? null) : null,
        hiddenForYou: Boolean(entry.sharedAt && hiddenOnlyKeys.has(sharedWordKey(entry.word))),
      })),
    [learned, hiddenOnlyKeys],
  );

  const toSnippetItems = useCallback(
    (sourceSnippets: Snippet[]): ListRowItem[] =>
      sourceSnippets.map((snippet) => ({
        kind: 'snippet',
        key: `snippet:${snippet.trigger}`,
        snippet,
      })),
    [],
  );

  const trimmedQuery = query.trim();

  const rows = useMemo<ListRowItem[]>(() => {
    if (showEmpty) return [];
    if (searching) {
      if (mode === 'words') {
        if (!trimmedQuery) return [];
        const combined = [...(wordSearch.exact ? [wordSearch.exact] : []), ...wordSearch.matches];
        return toWordItems(combined);
      }
      return toSnippetItems(snippetHits);
    }
    if (mode === 'words') return toWordItems(yours);
    return toSnippetItems(snippets);
  }, [
    showEmpty,
    searching,
    mode,
    trimmedQuery,
    wordSearch,
    snippetHits,
    yours,
    snippets,
    toWordItems,
    toSnippetItems,
  ]);

  const rowCount = rows.length;

  const renderItem = useCallback<ListRenderItem<ListRowItem>>(
    ({ item, index }) => (
      <CardRowFrame first={index === 0} last={index === rowCount - 1}>
        {item.kind === 'word' ? (
          <WordRow
            entry={item.entry}
            keptAt={item.keptAt}
            hiddenForYou={item.hiddenForYou}
            language={language}
            onEdit={onEditWord}
          />
        ) : (
          <SnippetRow snippet={item.snippet} onEdit={onEditSnippet} />
        )}
      </CardRowFrame>
    ),
    [rowCount, language, onEditWord, onEditSnippet],
  );

  const listHeader = useMemo(() => {
    if (showEmpty) return null;
    if (searching) {
      if (mode === 'words' && trimmedQuery) {
        return (
          <View style={{ gap: 12, paddingBottom: rowCount > 0 ? 12 : 0 }}>
            {!wordSearch.exact && (
              <>
                <SectionLabel label={t('noWordCalled', { query: trimmedQuery })} />
                <AddQueryRow query={query} />
              </>
            )}
            {rowCount > 0 && (
              <>
                <View style={{ height: 4 }} />
                <SectionLabel label={wordSearch.exact ? t('matches') : t('closeMatches')} />
              </>
            )}
          </View>
        );
      }
      return null;
    }
    if (mode === 'words') {
      if (review.length === 0 && yours.length === 0) return null;
      return (
        <View style={{ gap: 12, paddingBottom: yours.length > 0 ? 12 : 0 }}>
          {review.length > 0 && (
            <View style={{ marginBottom: 8 }}>
              <ReviewStack items={review} />
            </View>
          )}
          {yours.length > 0 && <SectionLabel label={t('yourWords', { count: yours.length })} />}
        </View>
      );
    }
    return (
      <View style={{ paddingBottom: 12 }}>
        <SectionLabel label={t('sayTheTrigger')} />
      </View>
    );
  }, [
    showEmpty,
    searching,
    mode,
    trimmedQuery,
    rowCount,
    wordSearch.exact,
    t,
    query,
    review,
    yours.length,
  ]);

  const listFooter = useMemo(() => {
    if (showEmpty || searching || mode !== 'words') return null;
    const hasAbove = review.length > 0 || yours.length > 0;
    return <TeamWordsRow moved={moved} topSpacing={hasAbove ? 12 : 0} />;
  }, [showEmpty, searching, mode, review.length, yours.length, moved]);

  const listEmpty = useMemo(() => {
    if (showEmpty) return <DictionaryEmpty variant={mode} onAdd={onAdd} />;
    if (searching && mode === 'snippets' && trimmedQuery) {
      return (
        <Text style={[ty.footnote, { textAlign: 'center', paddingTop: 48 }]}>
          {t('noSnippetCalled', { query: trimmedQuery })}
        </Text>
      );
    }
    return null;
  }, [showEmpty, mode, onAdd, searching, trimmedQuery, ty.footnote, t]);

  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={{ flex: 1, backgroundColor: k.canvas }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 16, gap: 16 }}>
        {searching ? (
          <SearchBar
            value={query}
            onChange={setQuery}
            onCancel={closeSearch}
            placeholder={mode === 'words' ? t('searchWords') : t('searchSnippets')}
          />
        ) : (
          <>
            <NotesHeader
              title={t('dictionary')}
              right={
                showEmpty ? undefined : (
                  <IconButton
                    icon="Search"
                    label={t('search')}
                    onPress={() => setSearching(true)}
                  />
                )
              }
            />
            <SegmentedControl<Mode>
              value={mode}
              onChange={(next) => {
                safeHaptics('selection');
                setMode(next);
              }}
              options={[
                {
                  value: 'words',
                  label: t('words'),
                  count: wordsEmpty ? undefined : entries.length,
                },
                {
                  value: 'snippets',
                  label: t('snippets'),
                  count: snippetsEmpty ? undefined : snippets.length,
                },
              ]}
            />
          </>
        )}
      </View>
      <FlatList
        ref={listRef}
        data={rows}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        ListHeaderComponent={listHeader}
        ListFooterComponent={listFooter}
        ListEmptyComponent={listEmpty}
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={5}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ padding: 16, paddingBottom: 112, flexGrow: 1 }}
      />
      <FloatingAddButton
        hidden={showEmpty || searching}
        onPress={onAdd}
        label={mode === 'words' ? t('addWord') : t('addSnippet')}
      />
      <AddWordsSheet visible={addVisible} onClose={closeAdd} />
      <EditWordSheet entry={editing} onClose={closeEdit} />
      <SnippetSheet
        visible={snippetSheet != null}
        snippet={snippetSheet?.snippet ?? null}
        onClose={closeSnippetSheet}
      />
    </SafeAreaView>
  );
}
