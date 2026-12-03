import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

const mockSearchNotes = jest.fn();
let mockParams: { folderId?: string } = {};
const mockPush = jest.fn();
jest.mock('@/data', () => ({
  notesRepository: { searchNotes: (...args: unknown[]) => mockSearchNotes(...args) },
}));
jest.mock('@/store/useNotesStore', () => {
  const state = { folderCounts: {}, folders: [{ id: 7, name: 'Ideas' }], spaceFolders: [] };
  const useNotesStore = (selector: (s: unknown) => unknown) => selector(state);
  useNotesStore.getState = () => ({ setActiveNoteId: jest.fn() });
  return { useNotesStore };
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

beforeEach(() => {
  mockParams = {};
  mockSearchNotes.mockReset().mockReturnValue(notes);
  mockPush.mockReset();
});

function search(text: string) {
  fireEvent.changeText(screen.getByTestId('search-input'), text);
}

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

it('opens a result', () => {
  render(<NoteSearchScreen />);
  search('roadmap');
  fireEvent.press(screen.getByTestId('note-search-result-2'));
  expect(mockPush).toHaveBeenCalledWith('/(tabs)/(notes)/2');
});
