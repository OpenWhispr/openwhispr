import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

const mockSearchNotes = jest.fn();
let mockParams: { folderId?: string } = {};
const mockPush = jest.fn();
const mockDeleteNote = jest.fn();
const mockOpenMove = jest.fn();
const mockConfirmDestructive = jest.fn();
const mockAlertNotDeletable = jest.fn();
jest.mock('@/data', () => ({
  notesRepository: { searchNotes: (...args: unknown[]) => mockSearchNotes(...args) },
}));
jest.mock('@/store/useNotesStore', () => {
  const { create } = require('zustand');
  const useNotesStore = create(() => ({
    notes: [],
    folderCounts: {},
    folders: [{ id: 7, name: 'Ideas' }],
    spaceFolders: [],
    setActiveNoteId: jest.fn(),
    deleteNote: (id: number) => mockDeleteNote(id),
  }));
  return { useNotesStore };
});
jest.mock('@/hooks/useMoveNote', () => ({
  useMoveNote: () => ({
    open: (id: number) => mockOpenMove(id),
    close: jest.fn(),
    sheetProps: { visible: false },
  }),
}));
jest.mock('@/components/notes/MoveToFolderSheet', () => ({ MoveToFolderSheet: () => null }));
jest.mock('@/lib/alerts', () => ({
  confirmDestructive: (...args: unknown[]) => mockConfirmDestructive(...args),
  alertMeetingNoteNotDeletable: () => mockAlertNotDeletable(),
}));
// The swipe itself is covered with NotesListScreen; here its two actions are plain buttons.
const mockRestoreRow = jest.fn();
jest.mock('@/components/ui/SwipeableCard', () => {
  const { Pressable, Text, View } = require('react-native');
  return {
    SwipeableCard: ({
      children,
      onDelete,
      onMove,
    }: {
      children: React.ReactNode;
      onDelete: (restore: () => void) => void;
      onMove?: () => void;
    }) => (
      <View>
        {children}
        <Pressable accessibilityLabel="Move" onPress={onMove}>
          <Text>Move</Text>
        </Pressable>
        <Pressable accessibilityLabel="Delete" onPress={() => onDelete(mockRestoreRow)}>
          <Text>Delete</Text>
        </Pressable>
      </View>
    ),
  };
});
jest.mock('expo-router', () => ({
  router: {
    push: (...args: unknown[]) => mockPush(...args),
    back: jest.fn(),
    canGoBack: () => true,
  },
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/GlassIconButton', () => ({ GlassIconButton: () => null }));
jest.mock('@/components/ui/SearchField', () => ({
  SearchField: ({ value, onChangeText }: { value: string; onChangeText: (t: string) => void }) => {
    const { TextInput } = require('react-native');
    return <TextInput testID="search-input" value={value} onChangeText={onChangeText} />;
  },
}));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

import NoteSearchScreen from '../NoteSearchScreen';
import { LiveMeetingNoteContext } from '@/components/notes/liveMeetingNote';
import { useNotesStore } from '@/store/useNotesStore';

const now = new Date().toISOString();
const notes = [
  {
    id: 1,
    title: 'Roadmap review',
    content: '',
    noteType: 'meeting',
    folderId: null,
    updatedAt: now,
  },
  { id: 2, title: 'Roadmap ideas', content: '', noteType: 'personal', folderId: 7, updatedAt: now },
];
const results = (found: object[], transcriptExcerpt: string | null = null) =>
  found.map((note) => ({ note, transcriptExcerpt }));

beforeEach(() => {
  mockParams = {};
  mockSearchNotes.mockReset().mockReturnValue(results(notes));
  mockPush.mockReset();
  mockDeleteNote.mockReset();
  mockOpenMove.mockReset();
  mockConfirmDestructive.mockReset();
  mockAlertNotDeletable.mockReset();
  mockRestoreRow.mockReset();
});

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function type(text: string) {
  fireEvent.changeText(screen.getByTestId('search-input'), text);
}

// The search runs once typing has paused.
function search(text: string) {
  type(text);
  act(() => jest.advanceTimersByTime(150));
}

it('searches once typing pauses, not on every keystroke', () => {
  mockSearchNotes.mockReturnValue([]);
  render(<NoteSearchScreen />);
  type('q');
  type('q3');
  expect(mockSearchNotes).not.toHaveBeenCalled();

  act(() => jest.advanceTimersByTime(150));

  expect(mockSearchNotes).toHaveBeenCalledTimes(1);
  expect(mockSearchNotes).toHaveBeenCalledWith('q3', undefined);
});

it('shows nothing until something is typed, then every match', () => {
  render(<NoteSearchScreen />);
  expect(mockSearchNotes).not.toHaveBeenCalled();
  search('roadmap');
  expect(mockSearchNotes).toHaveBeenCalledWith('roadmap', undefined);
  expect(screen.getByText('Today')).toBeTruthy();
  expect(screen.getByText(/^Meeting · /)).toBeTruthy();
  expect(screen.getByText(/^Ideas · /)).toBeTruthy();
});

it('narrows to meetings and to other notes', () => {
  render(<NoteSearchScreen />);
  search('roadmap');
  fireEvent.press(screen.getByText('Meetings'));
  expect(screen.queryByText(/^Ideas · /)).toBeNull();
  fireEvent.press(screen.getByText('Notes'));
  expect(screen.queryByText(/^Meeting · /)).toBeNull();
  expect(screen.getByText(/^Ideas · /)).toBeTruthy();
});

it('offers This folder only when opened from a folder, and starts on it', () => {
  const { unmount } = render(<NoteSearchScreen />);
  expect(screen.queryByText('This folder')).toBeNull();
  unmount();

  mockParams = { folderId: '7' };
  render(<NoteSearchScreen />);
  search('roadmap');
  expect(screen.getByText('This folder')).toBeTruthy();
  expect(mockSearchNotes).toHaveBeenLastCalledWith('roadmap', 7);
  fireEvent.press(screen.getByText('All'));
  expect(mockSearchNotes).toHaveBeenLastCalledWith('roadmap', undefined);
});

it('says when nothing matches', () => {
  mockSearchNotes.mockReturnValue([]);
  render(<NoteSearchScreen />);
  search('zebra');
  expect(screen.getByText('No results for "zebra"')).toBeTruthy();
});

it('shows the matching part of a transcript and says where it is from', () => {
  mockSearchNotes.mockReturnValue(
    results([notes[0]], 'to the offsite.\nThen Priya raised the Zanzibar contract and nobody'),
  );
  render(<NoteSearchScreen />);
  search('zanzibar');
  const row = screen.getByText(/^Meeting · /);
  expect(row).toHaveTextContent(/ · Transcript · “.*Priya raised the Zanzibar contract/);
  expect(screen.getByText('Zanzibar')).toBeTruthy();
});

it('names the AI summary when the match is there, and nothing for the note’s own text', () => {
  mockSearchNotes.mockReturnValue(
    results([
      { ...notes[0], enhancedContent: '## Decisions\n- Renew the Zanzibar contract' },
      { ...notes[1], content: 'Ask about the Zanzibar contract.' },
    ]),
  );
  render(<NoteSearchScreen />);
  search('zanzibar');
  expect(screen.getByText(/^Meeting · /)).toHaveTextContent(
    / · Enhanced · “Decisions Renew the Zanzibar contract”$/,
  );
  expect(screen.getByText(/^Ideas · /)).toHaveTextContent(
    /^Ideas · [^·]+ · “Ask about the Zanzibar contract.”$/,
  );
});

it('prefers the note’s own text to its transcript when both match', () => {
  mockSearchNotes.mockReturnValue(
    results([{ ...notes[0], content: 'Zanzibar follow-up' }], 'the Zanzibar contract'),
  );
  render(<NoteSearchScreen />);
  search('zanzibar');
  expect(screen.getByText(/^Meeting · /)).toHaveTextContent(
    /^Meeting · [^·]+ · “Zanzibar follow-up”$/,
  );
});

it('opens a result', () => {
  render(<NoteSearchScreen />);
  search('roadmap');
  fireEvent.press(screen.getByTestId('note-search-result-2'));
  expect(mockPush).toHaveBeenCalledWith('/(tabs)/(notes)/2');
});

it('reads the results again when a note changes under an open result', () => {
  render(<NoteSearchScreen />);
  search('roadmap');
  expect(screen.getByText('Roadmap review')).toBeTruthy();

  // Renamed in the editor opened from the result: the rename no longer matches.
  mockSearchNotes.mockReturnValue(results([notes[1]]));
  act(() => useNotesStore.setState({ notes: [] }));
  expect(screen.queryByText('Roadmap review')).toBeNull();
  expect(screen.getByText('Roadmap ideas')).toBeTruthy();

  mockSearchNotes.mockReturnValue(results([{ ...notes[1], title: 'Roadmap ideas v2' }]));
  act(() => useNotesStore.setState({ notes: [] }));
  expect(screen.getByText('Roadmap ideas v2')).toBeTruthy();
});

it('moves a result by long press or swipe', () => {
  render(<NoteSearchScreen />);
  search('roadmap');
  fireEvent(screen.getByTestId('note-search-result-2'), 'longPress');
  expect(mockOpenMove).toHaveBeenLastCalledWith(2);
  fireEvent.press(screen.getAllByLabelText('Move')[0]);
  expect(mockOpenMove).toHaveBeenLastCalledWith(1);
  expect(mockPush).not.toHaveBeenCalled();
});

it('deletes a result once confirmed, and puts the row back on cancel', () => {
  render(<NoteSearchScreen />);
  search('roadmap');
  fireEvent.press(screen.getAllByLabelText('Delete')[0]);
  expect(mockConfirmDestructive).toHaveBeenCalledTimes(1);
  const [title, , onConfirm, options] = mockConfirmDestructive.mock.calls[0];
  expect(title).toBe('Delete Note');
  expect(options.onCancel).toBe(mockRestoreRow);
  expect(mockDeleteNote).not.toHaveBeenCalled();
  onConfirm();
  expect(mockDeleteNote).toHaveBeenCalledWith(1);
});

it('refuses to delete the note a live meeting records into', () => {
  render(
    <LiveMeetingNoteContext.Provider value={1}>
      <NoteSearchScreen />
    </LiveMeetingNoteContext.Provider>,
  );
  search('roadmap');
  fireEvent.press(screen.getAllByLabelText('Delete')[0]);
  expect(mockRestoreRow).toHaveBeenCalledTimes(1);
  expect(mockAlertNotDeletable).toHaveBeenCalledTimes(1);
  expect(mockConfirmDestructive).not.toHaveBeenCalled();
  expect(mockDeleteNote).not.toHaveBeenCalled();
});
