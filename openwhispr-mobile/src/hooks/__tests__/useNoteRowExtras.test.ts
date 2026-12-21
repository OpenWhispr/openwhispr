import { act, renderHook } from '@testing-library/react-native';
import type { Note } from '@/data';
import { useNoteRowExtras } from '@/hooks/useNoteRowExtras';

const mockListPushRejectedNoteIds = jest.fn((): number[] => []);
const mockGetTranscriptPreviews = jest.fn(
  (_ids: number[], _maxLength: number) => new Map<number, string>(),
);
jest.mock('@/data', () => ({
  notesRepository: {
    listPushRejectedNoteIds: () => mockListPushRejectedNoteIds(),
    getTranscriptPreviews: (ids: number[], maxLength: number) =>
      mockGetTranscriptPreviews(ids, maxLength),
  },
}));

const mockNotesState = {
  transcriptRevision: 0,
  isMeetingAwaitingConnection: jest.fn(async (_noteId: number) => false),
};
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: (selector: (state: typeof mockNotesState) => unknown) => selector(mockNotesState),
}));

const note = (overrides: Partial<Note> & { id: number }): Note =>
  ({ content: 'Body', transcriptionStatus: 'idle', ...overrides }) as Note;

beforeEach(() => {
  jest.clearAllMocks();
  mockNotesState.isMeetingAwaitingConnection.mockResolvedValue(false);
});

describe('useNoteRowExtras', () => {
  it('reads the refused pushes and asks for a transcript line only for notes with no text', () => {
    mockListPushRejectedNoteIds.mockReturnValue([2]);
    mockGetTranscriptPreviews.mockReturnValue(new Map([[3, 'First line']]));

    const { result } = renderHook(() =>
      useNoteRowExtras([note({ id: 1 }), note({ id: 2 }), note({ id: 3, content: '  ' })]),
    );

    expect(mockGetTranscriptPreviews).toHaveBeenCalledWith([3], 200);
    expect([...result.current.pushRejectedIds]).toEqual([2]);
    expect(result.current.transcriptPreviews.get(3)).toBe('First line');
  });

  it('reads again when the notes reload, not on every render', () => {
    const first = [note({ id: 1 })];
    const { rerender } = renderHook(({ notes }: { notes: Note[] }) => useNoteRowExtras(notes), {
      initialProps: { notes: first },
    });
    rerender({ notes: first });
    expect(mockListPushRejectedNoteIds).toHaveBeenCalledTimes(1);

    rerender({ notes: [note({ id: 1 })] });
    expect(mockListPushRejectedNoteIds).toHaveBeenCalledTimes(2);
  });

  it('asks only about failed notes whether they are waiting for a connection', async () => {
    mockNotesState.isMeetingAwaitingConnection.mockImplementation(async (id) => id === 5);

    const { result } = renderHook(() =>
      useNoteRowExtras([
        note({ id: 4, transcriptionStatus: 'failed' }),
        note({ id: 5, transcriptionStatus: 'failed' }),
        note({ id: 6, transcriptionStatus: 'done' }),
      ]),
    );
    expect(result.current.awaitingConnectionIds.size).toBe(0);
    await act(async () => {});

    expect(mockNotesState.isMeetingAwaitingConnection.mock.calls.map(([id]) => id)).toEqual([4, 5]);
    expect([...result.current.awaitingConnectionIds]).toEqual([5]);
  });

  it('drops the answer once the failed notes change, and treats a failed read as not waiting', async () => {
    mockNotesState.isMeetingAwaitingConnection.mockResolvedValue(true);
    const { result, rerender } = renderHook(
      ({ notes }: { notes: Note[] }) => useNoteRowExtras(notes),
      { initialProps: { notes: [note({ id: 5, transcriptionStatus: 'failed' })] } },
    );
    await act(async () => {});
    expect([...result.current.awaitingConnectionIds]).toEqual([5]);

    mockNotesState.isMeetingAwaitingConnection.mockRejectedValue(new Error('disk'));
    rerender({ notes: [note({ id: 7, transcriptionStatus: 'failed' })] });
    expect(result.current.awaitingConnectionIds.size).toBe(0);
    await act(async () => {});
    expect(result.current.awaitingConnectionIds.size).toBe(0);
  });
});
