const mockDeleteAsync = jest.fn(async (): Promise<void> => undefined);
const mockMoveAsync = jest.fn(async (): Promise<void> => undefined);
const mockGetInfoAsync = jest.fn(async () => ({ exists: true, size: 64_000 }));
const mockWriteAsStringAsync = jest.fn(async (): Promise<void> => undefined);
const mockReadAsStringAsync = jest.fn(async (): Promise<string> => '');
const mockNetworkState = jest.fn(async () => ({ isConnected: true }));
const mockTranscodeToWav = jest.fn();
const mockAudioCleanup = jest.fn(async (): Promise<void> => undefined);
const mockAudioAvailable = jest.fn(() => true);
const mockExcludeFromBackup = jest.fn(async (): Promise<void> => undefined);
const mockIsMeetingActive = jest.fn(() => false);
const mockStartMeetingRecoveryOnce = jest.fn();

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/documents/',
  cacheDirectory: 'file:///app/cache/',
  deleteAsync: (...args: unknown[]) => mockDeleteAsync(...(args as [])),
  moveAsync: (...args: unknown[]) => mockMoveAsync(...(args as [])),
  getInfoAsync: (...args: unknown[]) => mockGetInfoAsync(...(args as [])),
  writeAsStringAsync: (...args: unknown[]) => mockWriteAsStringAsync(...(args as [])),
  readAsStringAsync: (...args: unknown[]) => mockReadAsStringAsync(...(args as [])),
}));
jest.mock('expo-network', () => ({
  getNetworkStateAsync: () => mockNetworkState(),
}));
jest.mock('../../../modules/audio-tools/src', () => ({
  AudioTools: {
    isAvailable: () => mockAudioAvailable(),
    transcodeToWav: (...args: unknown[]) => mockTranscodeToWav(...args),
    cleanup: (...args: unknown[]) => mockAudioCleanup(...(args as [])),
  },
}));
jest.mock('../../../modules/live-pcm-streaming/src', () => ({
  LivePCMStreaming: {
    excludeFromBackup: (...args: unknown[]) => mockExcludeFromBackup(...(args as [])),
  },
}));
jest.mock('@/lib/notes/activeMeeting', () => ({
  activeMeetingNoteId: () => null,
  isMeetingActive: () => mockIsMeetingActive(),
}));
jest.mock('@/lib/meetingRecovery', () => ({
  startMeetingRecoveryOnce: () => mockStartMeetingRecoveryOnce(),
}));
jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@/data/remote/notesApi', () => ({
  deleteNote: jest.fn(),
}));
jest.mock('@/lib/uuid', () => ({
  randomUUID: () => 'import-test-uuid',
}));
jest.mock('@/lib/localReasoningFallback', () => ({
  promptLocalReasoningFallback: jest.fn(),
}));

const mockNotesById = new Map<number, Record<string, unknown>>();
let mockNextNoteId = 40;

jest.mock('@/data', () => ({
  notesRepository: {
    getPrivateFolders: jest.fn(() => [
      { id: 2, name: 'Meetings', isDefault: 1, sortOrder: 1, deletedAt: null },
    ]),
    getFolders: jest.fn(() => [
      { id: 2, name: 'Meetings', isDefault: 1, sortOrder: 1, deletedAt: null },
    ]),
    createNote: jest.fn((title: string) => {
      const id = mockNextNoteId++;
      const row = {
        id,
        title,
        content: '',
        noteType: 'note',
        transcriptionStatus: 'idle',
        diarizationEnabled: 1,
        expectedSpeakerCount: null,
        isPrivate: 0,
        sourceFile: null,
        audioDurationSeconds: null,
        deletedAt: null,
      };
      mockNotesById.set(id, row);
      return row;
    }),
    getNoteById: jest.fn((id: number) => mockNotesById.get(id) ?? null),
    getAllNotes: jest.fn(() => [...mockNotesById.values()]),
    getNotesByFolder: jest.fn(() => [...mockNotesById.values()]),
    getSpaceNotesWithoutFolder: jest.fn(() => [...mockNotesById.values()]),
    getFolderCounts: jest.fn(() => ({})),
    getActions: jest.fn(() => []),
    updateNoteMeta: jest.fn((id: number, patch: Record<string, unknown>) => {
      const row = mockNotesById.get(id);
      if (row) Object.assign(row, patch);
    }),
    updateNoteCalendarContext: jest.fn(),
    setNotePrivacy: jest.fn((id: number, isPrivate: boolean) => {
      const row = mockNotesById.get(id);
      if (row) row.isPrivate = isPrivate ? 1 : 0;
    }),
    deleteNote: jest.fn((id: number) => {
      mockNotesById.delete(id);
    }),
    hardDeleteNote: jest.fn((id: number) => {
      mockNotesById.delete(id);
    }),
    getTranscriptionStatus: jest.fn(
      (id: number) => mockNotesById.get(id)?.transcriptionStatus ?? 'idle',
    ),
    setTranscriptionStatus: jest.fn((id: number, status: string) => {
      const row = mockNotesById.get(id);
      if (row) row.transcriptionStatus = status;
    }),
    getSegments: jest.fn(() => []),
    getSpeakers: jest.fn(() => []),
    getSyncState: jest.fn(),
    setSyncState: jest.fn(),
    seedDefaultFolders: jest.fn(),
    seedDefaultActions: jest.fn(),
  },
  spacesRepository: {
    listSpaces: jest.fn(() => [{ id: 1, kind: 'private', name: 'Private' }]),
    getPrivateSpace: jest.fn(() => ({ id: 1, kind: 'private', name: 'Private' })),
  },
}));

const mockAuthState: {
  user: { id: string; email: string; emailVerified: boolean; isAnonymous?: boolean } | null;
} = {
  user: { id: 'user-1', email: 'test@example.com', emailVerified: true },
};
const mockProcessingModeState: { activeMode: 'cloud' | 'private' } = {
  activeMode: 'cloud',
};

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => mockAuthState },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => mockProcessingModeState },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: {} }) },
}));

import { notesRepository } from '@/data';
import { useNotesStore } from '../useNotesStore';

const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('useNotesStore.importAudioIntoMeetingNote', () => {
  const originalState = {
    initialize: useNotesStore.getState().initialize,
    runMeetingPipeline: useNotesStore.getState().runMeetingPipeline,
    transcribeMeetingRecording: useNotesStore.getState().transcribeMeetingRecording,
    isLocalAsrModelReady: useNotesStore.getState().isLocalAsrModelReady,
    isDiarizerAvailable: useNotesStore.getState().isDiarizerAvailable,
    isDiarizerModelReady: useNotesStore.getState().isDiarizerModelReady,
  };

  let mockInitialize: jest.Mock;
  let mockIsLocalAsrModelReady: jest.Mock;
  let mockIsDiarizerAvailable: jest.Mock;
  let mockIsDiarizerModelReady: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockNotesById.clear();
    mockNextNoteId = 40;
    mockAudioAvailable.mockReturnValue(true);
    mockIsMeetingActive.mockReturnValue(false);
    mockNetworkState.mockResolvedValue({ isConnected: true });
    mockTranscodeToWav.mockResolvedValue({
      uri: 'file:///app/cache/transcoded-call.wav',
      durationMs: 42_000,
    });
    mockAuthState.user = { id: 'user-1', email: 'test@example.com', emailVerified: true };
    mockProcessingModeState.activeMode = 'cloud';
    mockInitialize = jest.fn(() => useNotesStore.setState({ isInitialized: true }));
    mockIsLocalAsrModelReady = jest.fn(async () => true);
    mockIsDiarizerAvailable = jest.fn(async () => true);
    mockIsDiarizerModelReady = jest.fn(async () => true);
    useNotesStore.setState({
      isInitialized: false,
      initialize: mockInitialize,
      runMeetingPipeline: jest.fn(async () => undefined),
      transcribeMeetingRecording: jest.fn(async () => undefined),
      isLocalAsrModelReady: mockIsLocalAsrModelReady,
      isDiarizerAvailable: mockIsDiarizerAvailable,
      isDiarizerModelReady: mockIsDiarizerModelReady,
    });
  });

  afterAll(() => {
    useNotesStore.setState(originalState);
  });

  it('initializes store on cold launch, transcodes, stores managed WAV + duration, and runs cloud transcription with keepNamedTitle', async () => {
    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///app-group/shared-imports/abc.m4a',
      fileName: 'Call with Sarah.m4a',
    });
    await flushAsync();

    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(mockStartMeetingRecoveryOnce).toHaveBeenCalledTimes(1);
    expect(note.id).toBe(40);
    expect(note.title).toBe('Call with Sarah');
    expect(mockMoveAsync).toHaveBeenCalledWith({
      from: 'file:///app/cache/transcoded-call.wav',
      to: 'file:///app/documents/meeting-40.wav',
    });
    expect(mockExcludeFromBackup).toHaveBeenCalledWith('file:///app/documents/meeting-40.wav');
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(40, {
      sourceFile: 'file:///app/documents/meeting-40.wav',
      audioDurationSeconds: 42,
    });
    expect(useNotesStore.getState().transcribeMeetingRecording).toHaveBeenCalledWith(
      40,
      expect.objectContaining({ fence: expect.any(Object), keepNamedTitle: true }),
    );
    expect(useNotesStore.getState().runMeetingPipeline).not.toHaveBeenCalled();
  });

  it('queues cloud imports as awaiting connection when offline', async () => {
    mockNetworkState.mockResolvedValue({ isConnected: false });

    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Call Recording.m4a',
    });
    await flushAsync();

    expect(note.id).toBe(40);
    expect(mockNotesById.get(40)?.transcriptionStatus).toBe('failed');
    expect(mockWriteAsStringAsync).toHaveBeenCalledWith(
      'file:///app/documents/meeting-40.backfill.json',
      expect.stringContaining('"awaitingConnection"'),
    );
    expect(useNotesStore.getState().transcribeMeetingRecording).not.toHaveBeenCalled();
  });

  it('runs the on-device diarized pipeline with 2 speakers in Private mode when models are ready', async () => {
    mockProcessingModeState.activeMode = 'private';

    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Call Recording.m4a',
    });
    await flushAsync();

    expect(note.id).toBe(40);
    expect(mockNotesById.get(40)?.isPrivate).toBe(1);
    expect(useNotesStore.getState().runMeetingPipeline).toHaveBeenCalledWith(
      40,
      'file:///app/documents/meeting-40.wav',
      2,
      expect.objectContaining({ keepNamedTitle: true, skipDiarization: false }),
    );
  });

  it('skips diarization in Private mode when diarizer model is not downloaded and persists diarizationEnabled = 0 for later retries', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockIsDiarizerModelReady.mockResolvedValue(false);

    await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Call Recording.m4a',
    });
    await flushAsync();

    expect(mockNotesById.get(40)?.diarizationEnabled).toBe(0);
    expect(useNotesStore.getState().runMeetingPipeline).toHaveBeenCalledWith(
      40,
      'file:///app/documents/meeting-40.wav',
      2,
      expect.objectContaining({ keepNamedTitle: true, skipDiarization: true }),
    );
  });

  it('fails fast with distinct error messages for Private mode vs signed-out Cloud mode when no local ASR model is downloaded', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockIsLocalAsrModelReady.mockResolvedValue(false);

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'Call.m4a',
      }),
    ).rejects.toMatchObject({
      code: 'LOCAL_MODEL_REQUIRED',
      message: expect.stringMatching(/Settings → AI Models/i),
    });

    mockProcessingModeState.activeMode = 'cloud';
    mockAuthState.user = {
      id: 'anon-1',
      email: '',
      emailVerified: false,
      isAnonymous: true,
    };
    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'Call.m4a',
      }),
    ).rejects.toMatchObject({
      code: 'ACCOUNT_REQUIRED',
      message: expect.stringMatching(/Sign in to import call recordings in Cloud mode/i),
    });

    expect(notesRepository.createNote).not.toHaveBeenCalled();
    expect(mockTranscodeToWav).not.toHaveBeenCalled();
  });

  it('imports WhatsApp .opus voice notes in both Cloud and Private mode and lets AI title generic WhatsApp filenames', async () => {
    const cloudNote = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///app-group/shared-imports/wa-1.opus',
      fileName: 'AUDIO-2026-12-14-14-30-00.opus',
    });
    await flushAsync();
    expect(cloudNote.id).toBe(40);
    expect(cloudNote.title).toBe('Untitled meeting');
    expect(mockTranscodeToWav).toHaveBeenCalledWith('file:///app-group/shared-imports/wa-1.opus');
    expect(useNotesStore.getState().transcribeMeetingRecording).toHaveBeenCalledWith(
      40,
      expect.objectContaining({ keepNamedTitle: true }),
    );

    mockProcessingModeState.activeMode = 'private';
    const privateNote = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///app-group/shared-imports/wa-2.opus',
      fileName: 'PTT-20261214-WA0001.opus',
    });
    await flushAsync();
    expect(privateNote.id).toBe(41);
    expect(mockNotesById.get(41)?.isPrivate).toBe(1);
    expect(useNotesStore.getState().runMeetingPipeline).toHaveBeenCalledWith(
      41,
      'file:///app/documents/meeting-41.wav',
      2,
      expect.objectContaining({ keepNamedTitle: true, skipDiarization: false }),
    );
  });

  it('rejects unsupported formats, zero-duration audio, and imports during an active meeting', async () => {
    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/recording.webm',
        fileName: 'recording.webm',
      }),
    ).rejects.toThrow(/format can't be imported/i);

    mockIsMeetingActive.mockReturnValue(true);
    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'call.m4a',
      }),
    ).rejects.toThrow(/Finish your current meeting/i);
    mockIsMeetingActive.mockReturnValue(false);

    mockTranscodeToWav.mockResolvedValueOnce({
      uri: 'file:///app/cache/empty.wav',
      durationMs: 0,
    });
    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/empty.m4a',
        fileName: 'empty.m4a',
      }),
    ).rejects.toThrow(/playable audio/i);
    expect(mockAudioCleanup).toHaveBeenCalledWith(['file:///app/cache/empty.wav']);
    expect(notesRepository.createNote).not.toHaveBeenCalled();
  });

  it('aborts and cleans up temp WAV if account switches mid-transcode', async () => {
    mockTranscodeToWav.mockImplementationOnce(async () => {
      mockAuthState.user = { id: 'user-2', email: 'other@example.com', emailVerified: true };
      return { uri: 'file:///app/cache/switched.wav', durationMs: 12_000 };
    });

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'Call.m4a',
      }),
    ).rejects.toThrow(/Account changed/i);

    expect(notesRepository.createNote).not.toHaveBeenCalled();
    expect(mockAudioCleanup).toHaveBeenCalledWith(['file:///app/cache/switched.wav']);
  });

  it('aborts without uploading to Cloud if processing mode flips to Private mid-transcode', async () => {
    mockTranscodeToWav.mockImplementationOnce(async () => {
      mockProcessingModeState.activeMode = 'private';
      return { uri: 'file:///app/cache/privacy-flip.wav', durationMs: 12_000 };
    });

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'Call.m4a',
      }),
    ).rejects.toMatchObject({ code: 'MODE_CHANGED' });

    expect(notesRepository.createNote).not.toHaveBeenCalled();
    expect(useNotesStore.getState().transcribeMeetingRecording).not.toHaveBeenCalled();
    expect(mockAudioCleanup).toHaveBeenCalledWith(['file:///app/cache/privacy-flip.wav']);
  });

  it('hard-deletes the created note and deletes managed WAV if post-move setup fails', async () => {
    mockProcessingModeState.activeMode = 'private';
    const updateMeta = notesRepository.updateNoteMeta as jest.Mock;
    const origImpl = updateMeta.getMockImplementation();
    let calls = 0;
    updateMeta.mockImplementation((id: number, patch: Record<string, unknown>) => {
      calls += 1;
      // Call 1 is insertMeetingNote; call 2 is post-move sourceFile + audioDurationSeconds.
      if (calls === 2) {
        throw new Error('Metadata write failed');
      }
      return origImpl?.(id, patch);
    });

    try {
      await expect(
        useNotesStore.getState().importAudioIntoMeetingNote({
          audioUri: 'file:///tmp/call.m4a',
          fileName: 'Call.m4a',
        }),
      ).rejects.toThrow('Metadata write failed');
    } finally {
      if (origImpl) updateMeta.mockImplementation(origImpl);
    }

    expect(notesRepository.hardDeleteNote).toHaveBeenCalledWith(40);
    expect(mockDeleteAsync).toHaveBeenCalledWith('file:///app/documents/meeting-40.wav', {
      idempotent: true,
    });
  });

  it('hard-deletes the created note and cleans up temp WAV if moving audio fails', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockMoveAsync.mockRejectedValueOnce(new Error('Disk full'));

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'Call.m4a',
      }),
    ).rejects.toThrow('Disk full');

    expect(notesRepository.hardDeleteNote).toHaveBeenCalledWith(40);
    expect(mockAudioCleanup).toHaveBeenCalledWith(['file:///app/cache/transcoded-call.wav']);
  });

  it('preserves keepNamedTitle and skipDiarization on retryMeetingTranscription for imported calls', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockIsDiarizerModelReady.mockResolvedValue(false);
    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Call with Sarah.m4a',
    });
    await flushAsync();

    (useNotesStore.getState().runMeetingPipeline as jest.Mock).mockClear();
    const outcome = await useNotesStore.getState().retryMeetingTranscription(note.id);
    expect(outcome).toBe('transcribed');
    expect(useNotesStore.getState().runMeetingPipeline).toHaveBeenCalledWith(
      note.id,
      'file:///app/documents/meeting-40.wav',
      2,
      expect.objectContaining({
        keepNamedTitle: true,
        skipDiarization: true,
      }),
    );
  });
});
