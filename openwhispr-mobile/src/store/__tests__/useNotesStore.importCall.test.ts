const mockDeleteAsync = jest.fn(async (): Promise<void> => undefined);
const mockMoveAsync = jest.fn(async (): Promise<void> => undefined);
const mockCopyAsync = jest.fn(async (): Promise<void> => undefined);
const mockGetInfoAsync = jest.fn(async () => ({ exists: true, size: 64_000 }));
const mockGetFreeDiskStorageAsync = jest.fn(async () => 500_000_000);
const mockWriteAsStringAsync = jest.fn(async (): Promise<void> => undefined);
const mockReadAsStringAsync = jest.fn(async (): Promise<string> => '');
const mockNetworkState = jest.fn(async () => ({ isConnected: true }));
const mockTranscodeToWav = jest.fn();
const mockAudioCleanup = jest.fn(async (): Promise<void> => undefined);
const mockAudioAvailable = jest.fn(() => true);
const mockExcludeFromBackup = jest.fn(async (): Promise<void> => undefined);
const mockIsMeetingActive = jest.fn(() => false);
const mockStartMeetingRecoveryOnce = jest.fn();
const mockLocalTranscribe = jest.fn();
const mockDiarize = jest.fn();
const mockLogTranscriptionCompleted = jest.fn();

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/documents/',
  cacheDirectory: 'file:///app/cache/',
  deleteAsync: (...args: unknown[]) => mockDeleteAsync(...(args as [])),
  moveAsync: (...args: unknown[]) => mockMoveAsync(...(args as [])),
  copyAsync: (...args: unknown[]) => mockCopyAsync(...(args as [])),
  getInfoAsync: (...args: unknown[]) => mockGetInfoAsync(...(args as [])),
  getFreeDiskStorageAsync: (...args: unknown[]) => mockGetFreeDiskStorageAsync(...(args as [])),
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
jest.mock('@/lib/appsflyer', () => ({
  logTranscriptionCompleted: (...args: unknown[]) => mockLogTranscriptionCompleted(...args),
}));
jest.mock('@/lib/diarization/getDiarizer', () => ({
  getDiarizer: () => ({
    isAvailable: () => true,
    isModelDownloaded: async () => true,
    diarize: (...args: unknown[]) => mockDiarize(...args),
    downloadModel: async () => undefined,
    deleteModel: async () => undefined,
  }),
}));
jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    isAvailable: () => true,
    isReadyForLanguage: async () => true,
    transcribe: (...args: unknown[]) => mockLocalTranscribe(...args),
  },
}));

const mockNotesById = new Map<number, Record<string, unknown>>();
const mockSegmentsByNoteId = new Map<number, Array<Record<string, unknown>>>();
let mockNextNoteId = 40;

jest.mock('@/lib/dictationHints', () => ({
  buildDictationHintTiers: jest.fn(() => [[], [], []]),
}));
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
    getAllNotes: jest.fn(() => [...mockNotesById.values()].map((n) => ({ ...n }))),
    getNotesByFolder: jest.fn(() => [...mockNotesById.values()].map((n) => ({ ...n }))),
    getSpaceNotesWithoutFolder: jest.fn(() => [...mockNotesById.values()].map((n) => ({ ...n }))),
    getFolderCounts: jest.fn(() => ({})),
    getActions: jest.fn(() => []),
    updateNote: jest.fn((id: number, patch: Record<string, unknown>) => {
      const row = mockNotesById.get(id);
      if (row) Object.assign(row, patch);
    }),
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
      mockSegmentsByNoteId.delete(id);
    }),
    hardDeleteNote: jest.fn((id: number) => {
      mockNotesById.delete(id);
      mockSegmentsByNoteId.delete(id);
    }),
    getTranscriptionStatus: jest.fn(
      (id: number) => mockNotesById.get(id)?.transcriptionStatus ?? 'idle',
    ),
    setTranscriptionStatus: jest.fn((id: number, status: string) => {
      const row = mockNotesById.get(id);
      if (row) row.transcriptionStatus = status;
    }),
    getSegments: jest.fn((id: number) => mockSegmentsByNoteId.get(id) ?? []),
    replaceSegments: jest.fn((id: number, segs: Array<Record<string, unknown>>) => {
      mockSegmentsByNoteId.set(id, segs);
    }),
    getSpeakers: jest.fn(() => []),
    upsertSpeakers: jest.fn(),
    updateSpeaker: jest.fn(),
    getSpeakerProfiles: jest.fn(() => []),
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
  isGuest: boolean;
} = {
  user: { id: 'user-1', email: 'test@example.com', emailVerified: true },
  isGuest: false,
};
const mockProcessingModeState: { activeMode: 'cloud' | 'private' } = {
  activeMode: 'cloud',
};
const mockConfigState: {
  config: {
    autoGenerateNoteTitle?: boolean;
    inference?: { notes?: { mode: 'local' | 'providers' } };
  };
} = {
  config: { autoGenerateNoteTitle: false },
};

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => mockAuthState },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => mockProcessingModeState },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => mockConfigState },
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
    mockSegmentsByNoteId.clear();
    mockNextNoteId = 40;
    mockAudioAvailable.mockReturnValue(true);
    mockIsMeetingActive.mockReturnValue(false);
    mockNetworkState.mockResolvedValue({ isConnected: true });
    mockGetInfoAsync.mockResolvedValue({ exists: false, size: 0 });
    mockTranscodeToWav.mockResolvedValue({
      uri: 'file:///app/cache/transcoded-call.wav',
      durationMs: 42_000,
    });
    mockLocalTranscribe.mockResolvedValue({
      text: 'Hello there',
      duration: 2,
      provider: 'local',
      segments: [
        { text: 'Hello', t0: 0, t1: 60 },
        { text: 'there', t0: 70, t1: 150 },
      ],
    });
    mockDiarize.mockResolvedValue({
      speakerCount: 1,
      segments: [{ start: 0, end: 2.0, speakerId: 0 }],
      embeddings: { 0: [1, 0] },
    });
    mockAuthState.user = { id: 'user-1', email: 'test@example.com', emailVerified: true };
    mockAuthState.isGuest = false;
    mockProcessingModeState.activeMode = 'cloud';
    mockConfigState.config = { autoGenerateNoteTitle: false };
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

  it('runs the on-device diarized pipeline with an automatic speaker count in Private mode when models are ready', async () => {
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
      undefined,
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
      undefined,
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
      message: expect.stringMatching(/Account → AI Models/i),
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
      undefined,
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

  it('aborts with MODE_CHANGED and cleans up temp audio when a signed-out non-guest Cloud-mode import flips to Private mid-transcode', async () => {
    mockAuthState.user = null;
    mockAuthState.isGuest = false;
    mockProcessingModeState.activeMode = 'cloud';
    mockTranscodeToWav.mockImplementationOnce(async () => {
      mockProcessingModeState.activeMode = 'private';
      return { uri: 'file:///app/cache/signed-out-privacy-flip.wav', durationMs: 12_000 };
    });

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'Call.m4a',
      }),
    ).rejects.toMatchObject({ code: 'MODE_CHANGED' });

    expect(notesRepository.createNote).not.toHaveBeenCalled();
    expect(useNotesStore.getState().runMeetingPipeline).not.toHaveBeenCalled();
    expect(useNotesStore.getState().transcribeMeetingRecording).not.toHaveBeenCalled();
    expect(mockAudioCleanup).toHaveBeenCalledWith([
      'file:///app/cache/signed-out-privacy-flip.wav',
    ]);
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
    expect(mockCopyAsync).not.toHaveBeenCalled();
    expect(mockAudioCleanup).toHaveBeenCalledWith(['file:///app/cache/transcoded-call.wav']);
  });

  it('falls back to copyAsync and cleans up source temp WAV when moveAsync hits expo-file-system not-writable error on tmp/', async () => {
    const tmpWavUri =
      'file:///private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_1.wav';
    mockTranscodeToWav.mockResolvedValueOnce({ uri: tmpWavUri, durationMs: 12_500 });
    mockMoveAsync.mockRejectedValueOnce(
      new Error(
        "File '/private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_1.wav/..' is not writable",
      ),
    );

    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///app/group/shared-imports/voice-note.opus',
      fileName: 'PTT-20261215-WA0001.opus',
    });
    await flushAsync();

    expect(note.id).toBe(40);
    expect(note.transcriptionStatus).toBe('transcribing');
    expect(mockMoveAsync).toHaveBeenCalledWith({
      from: tmpWavUri,
      to: 'file:///app/documents/meeting-40.wav',
    });
    expect(mockCopyAsync).toHaveBeenCalledWith({
      from: tmpWavUri,
      to: 'file:///app/documents/meeting-40.wav',
    });
    expect(mockExcludeFromBackup).toHaveBeenCalledWith('file:///app/documents/meeting-40.wav');
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(40, {
      sourceFile: 'file:///app/documents/meeting-40.wav',
      audioDurationSeconds: 13,
    });
    expect(mockAudioCleanup).toHaveBeenCalledWith([tmpWavUri]);
    expect(notesRepository.hardDeleteNote).not.toHaveBeenCalled();
  });

  it('does not fall back to copyAsync on non-permission moveAsync errors even for tmp/ URIs', async () => {
    const tmpWavUri =
      'file:///private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_2.wav';
    mockTranscodeToWav.mockResolvedValueOnce({ uri: tmpWavUri, durationMs: 12_500 });
    mockMoveAsync.mockRejectedValueOnce(new Error('Disk full'));

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///app/group/shared-imports/voice-note.opus',
        fileName: 'PTT-20261215-WA0002.opus',
      }),
    ).rejects.toThrow('Disk full');

    expect(mockCopyAsync).not.toHaveBeenCalled();
    expect(notesRepository.hardDeleteNote).toHaveBeenCalledWith(40);
    expect(mockAudioCleanup).toHaveBeenCalledWith([tmpWavUri]);
  });

  it('rolls back note, destUri, and source temp WAV if copyAsync fallback fails and maps low-disk E_FILE_NOT_COPIED to AUDIO_DISK_FULL_ERROR', async () => {
    const tmpWavUri =
      'file:///private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_3.wav';
    mockTranscodeToWav.mockResolvedValueOnce({ uri: tmpWavUri, durationMs: 12_500 });
    mockMoveAsync.mockRejectedValueOnce(
      new Error(
        "File '/private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_3.wav/..' is not writable",
      ),
    );
    mockCopyAsync.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "File 'file:///private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_3.wav' could not be copied to 'file:///app/documents/meeting-40.wav'.",
        ),
        { code: 'E_FILE_NOT_COPIED' },
      ),
    );
    mockGetFreeDiskStorageAsync.mockResolvedValueOnce(16_000);

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///app/group/shared-imports/voice-note.opus',
        fileName: 'PTT-20261215-WA0003.opus',
      }),
    ).rejects.toMatchObject({ code: 'AUDIO_DISK_FULL_ERROR' });

    expect(notesRepository.hardDeleteNote).toHaveBeenCalledWith(40);
    expect(mockDeleteAsync).toHaveBeenCalledTimes(2);
    expect(mockDeleteAsync).toHaveBeenNthCalledWith(2, 'file:///app/documents/meeting-40.wav', {
      idempotent: true,
    });
    expect(mockAudioCleanup).toHaveBeenCalledWith([tmpWavUri]);
  });

  it('cleans up both destUri and source temp WAV if saving metadata fails after copyAsync fallback', async () => {
    const tmpWavUri =
      'file:///private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_4.wav';
    mockTranscodeToWav.mockResolvedValueOnce({ uri: tmpWavUri, durationMs: 12_500 });
    mockMoveAsync.mockRejectedValueOnce(
      new Error(
        "File '/private/var/mobile/Containers/Data/Application/123/tmp/audiotools_transcode_4.wav/..' is not writable",
      ),
    );
    const updateNoteMetaMock = notesRepository.updateNoteMeta as jest.Mock;
    const origUpdateNoteMeta = updateNoteMetaMock.getMockImplementation();
    updateNoteMetaMock.mockImplementation((id: number, meta: Record<string, unknown>) => {
      if (meta.sourceFile) {
        throw new Error('SQLite write failed');
      }
      return origUpdateNoteMeta?.(id, meta);
    });

    try {
      await expect(
        useNotesStore.getState().importAudioIntoMeetingNote({
          audioUri: 'file:///app/group/shared-imports/voice-note.opus',
          fileName: 'PTT-20261215-WA0004.opus',
        }),
      ).rejects.toThrow('SQLite write failed');
    } finally {
      if (origUpdateNoteMeta) {
        updateNoteMetaMock.mockImplementation(origUpdateNoteMeta);
      }
    }

    expect(mockCopyAsync).toHaveBeenCalledTimes(1);
    expect(notesRepository.hardDeleteNote).toHaveBeenCalledWith(40);
    expect(mockDeleteAsync).toHaveBeenCalledTimes(2);
    expect(mockDeleteAsync).toHaveBeenNthCalledWith(2, 'file:///app/documents/meeting-40.wav', {
      idempotent: true,
    });
    expect(mockAudioCleanup).toHaveBeenCalledWith([tmpWavUri]);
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
      undefined,
      expect.objectContaining({
        keepNamedTitle: true,
        skipDiarization: true,
        abortIfDeleted: true,
      }),
    );
  });

  it('synchronously sets transcriptionStatus to transcribing on local import before runMeetingPipeline resolves, and live-syncs loadNotes across real processMeeting transitions', async () => {
    mockProcessingModeState.activeMode = 'private';
    let releaseTranscribe!: () => void;
    let statusDuringDiarize: string | null | undefined;

    mockLocalTranscribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseTranscribe = () =>
            resolve({
              text: 'Hello there',
              duration: 2,
              provider: 'local',
              segments: [
                { text: 'Hello', t0: 0, t1: 60 },
                { text: 'there', t0: 70, t1: 150 },
              ],
            });
        }),
    );
    mockDiarize.mockImplementationOnce(async () => {
      // Immediately after processMeeting advances to 'diarizing', store notes must already reflect it.
      statusDuringDiarize = useNotesStore
        .getState()
        .notes.find((n) => n.id === 40)?.transcriptionStatus;
      return {
        speakerCount: 1,
        segments: [{ start: 0, end: 2.0, speakerId: 0 }],
        embeddings: { 0: [1, 0] },
      };
    });

    useNotesStore.setState({ runMeetingPipeline: originalState.runMeetingPipeline });

    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Call with Alex.m4a',
    });

    // Synchronously visible as 'transcribing' before the async ASR/diarizer finishes.
    expect(note.transcriptionStatus).toBe('transcribing');
    expect(useNotesStore.getState().notes.find((n) => n.id === note.id)?.transcriptionStatus).toBe(
      'transcribing',
    );

    await flushAsync();
    releaseTranscribe();
    await flushAsync();
    await flushAsync();

    expect(statusDuringDiarize).toBe('diarizing');
    expect(mockNotesById.get(note.id)?.transcriptionStatus).toBe('done');
    expect(useNotesStore.getState().notes.find((n) => n.id === note.id)?.transcriptionStatus).toBe(
      'done',
    );
  });

  it('keeps back-to-back local imports in transcribing status while note #2 is queued behind note #1', async () => {
    mockProcessingModeState.activeMode = 'private';
    let releaseFirst!: () => void;
    let startedSecond = false;

    mockLocalTranscribe
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                text: 'First call',
                duration: 2,
                provider: 'local',
                segments: [
                  { text: 'First', t0: 0, t1: 50 },
                  { text: 'call', t0: 55, t1: 100 },
                ],
              });
          }),
      )
      .mockImplementationOnce(async () => {
        startedSecond = true;
        return {
          text: 'Second call',
          duration: 2,
          provider: 'local',
          segments: [
            { text: 'Second', t0: 0, t1: 50 },
            { text: 'call', t0: 55, t1: 100 },
          ],
        };
      });

    useNotesStore.setState({ runMeetingPipeline: originalState.runMeetingPipeline });

    const note1 = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call-1.m4a',
      fileName: 'First Call.m4a',
    });
    const note2 = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call-2.m4a',
      fileName: 'Second Call.m4a',
    });
    await flushAsync();

    expect(startedSecond).toBe(false);
    expect(note1.transcriptionStatus).toBe('transcribing');
    expect(note2.transcriptionStatus).toBe('transcribing');
    expect(mockNotesById.get(note2.id)?.transcriptionStatus).toBe('transcribing');

    releaseFirst();
    await flushAsync();
    await flushAsync();
    await flushAsync();

    expect(startedSecond).toBe(true);
    expect(mockNotesById.get(note1.id)?.transcriptionStatus).toBe('done');
    expect(mockNotesById.get(note2.id)?.transcriptionStatus).toBe('done');
  });

  it('keeps retryMeetingTranscription local for anonymous users and signed-out BYOK-notes users', async () => {
    mockProcessingModeState.activeMode = 'cloud';
    mockIsDiarizerModelReady.mockResolvedValue(false);

    // Case 1: Anonymous user imported locally with diarizationEnabled = 0.
    mockAuthState.user = {
      id: 'anon-1',
      email: '',
      emailVerified: false,
      isAnonymous: true,
    };
    const anonNote = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/anon-call.m4a',
      fileName: 'Anon Call.m4a',
    });
    await flushAsync();
    expect(mockNotesById.get(anonNote.id)?.isPrivate).toBe(0);
    expect(mockNotesById.get(anonNote.id)?.diarizationEnabled).toBe(0);

    (useNotesStore.getState().runMeetingPipeline as jest.Mock).mockClear();
    (useNotesStore.getState().transcribeMeetingRecording as jest.Mock).mockClear();
    await useNotesStore.getState().retryMeetingTranscription(anonNote.id);
    expect(useNotesStore.getState().runMeetingPipeline).toHaveBeenCalledTimes(1);
    expect(useNotesStore.getState().transcribeMeetingRecording).not.toHaveBeenCalled();

    // Case 2: Signed-out user with BYOK notes configured imported locally with diarizationEnabled = 0.
    mockAuthState.user = null;
    mockConfigState.config = {
      autoGenerateNoteTitle: false,
      inference: { notes: { mode: 'providers' } },
    };
    const byokNote = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/byok-call.m4a',
      fileName: 'BYOK Call.m4a',
    });
    await flushAsync();

    (useNotesStore.getState().runMeetingPipeline as jest.Mock).mockClear();
    (useNotesStore.getState().transcribeMeetingRecording as jest.Mock).mockClear();
    await useNotesStore.getState().retryMeetingTranscription(byokNote.id);
    expect(useNotesStore.getState().runMeetingPipeline).toHaveBeenCalledTimes(1);
    expect(useNotesStore.getState().transcribeMeetingRecording).not.toHaveBeenCalled();
  });

  it('transitions a live Cloud import note to failed instead of leaving it stuck in transcribing when account switches mid-flight', async () => {
    let resolveNetwork!: (state: { isConnected: boolean }) => void;
    mockNetworkState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNetwork = resolve;
        }),
    );

    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Cloud Call.m4a',
    });
    expect(note.transcriptionStatus).toBe('transcribing');

    // Switch account before the offline check settles.
    mockAuthState.user = { id: 'user-2', email: 'other@example.com', emailVerified: true };
    resolveNetwork({ isConnected: false });
    await flushAsync();

    expect(mockNotesById.get(note.id)?.transcriptionStatus).toBe('failed');
    expect(mockWriteAsStringAsync).not.toHaveBeenCalled();
    expect(useNotesStore.getState().transcribeMeetingRecording).not.toHaveBeenCalled();
  });

  it('treats guest users as Private even when activeMode is still cloud on cold launch', async () => {
    mockAuthState.user = null;
    mockAuthState.isGuest = true;
    mockProcessingModeState.activeMode = 'cloud';

    mockIsLocalAsrModelReady.mockResolvedValueOnce(false);
    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/guest-call.m4a',
        fileName: 'Guest Call.m4a',
      }),
    ).rejects.toMatchObject({
      code: 'LOCAL_MODEL_REQUIRED',
      message: expect.stringMatching(/Account → AI Models/i),
    });

    mockIsLocalAsrModelReady.mockResolvedValueOnce(true);
    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/guest-call.m4a',
      fileName: 'Guest Call.m4a',
    });
    await flushAsync();

    expect(mockNotesById.get(note.id)?.isPrivate).toBe(1);
    expect(useNotesStore.getState().runMeetingPipeline).toHaveBeenCalledTimes(1);
    expect(useNotesStore.getState().transcribeMeetingRecording).not.toHaveBeenCalled();
  });

  it('aborts with MEETING_ACTIVE and cleans up temp WAV if a live meeting starts during transcodeToWav', async () => {
    mockTranscodeToWav.mockImplementationOnce(async () => {
      mockIsMeetingActive.mockReturnValue(true);
      return { uri: 'file:///app/cache/mid-meeting.wav', durationMs: 12_000 };
    });

    await expect(
      useNotesStore.getState().importAudioIntoMeetingNote({
        audioUri: 'file:///tmp/call.m4a',
        fileName: 'Call.m4a',
      }),
    ).rejects.toMatchObject({ code: 'MEETING_ACTIVE' });

    expect(notesRepository.createNote).not.toHaveBeenCalled();
    expect(mockAudioCleanup).toHaveBeenCalledWith(['file:///app/cache/mid-meeting.wav']);
  });

  it('aborts retryMeetingTranscription cleanly without persisting segments when the note is deleted mid-retry', async () => {
    mockProcessingModeState.activeMode = 'private';
    let releaseRetryTranscribe!: () => void;

    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Call.m4a',
    });
    await flushAsync();
    mockNotesById.get(note.id)!.transcriptionStatus = 'failed';

    mockLocalTranscribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseRetryTranscribe = () =>
            resolve({
              text: 'Should be discarded',
              duration: 2,
              provider: 'local',
              segments: [{ text: 'Should be discarded', t0: 0, t1: 100 }],
            });
        }),
    );

    useNotesStore.setState({ runMeetingPipeline: originalState.runMeetingPipeline });
    const retryPromise = useNotesStore.getState().retryMeetingTranscription(note.id);
    await flushAsync();

    // User deletes the note while the retry is transcribing.
    useNotesStore.getState().deleteNote(note.id);
    releaseRetryTranscribe();
    await retryPromise;

    expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
    expect(mockNotesById.has(note.id)).toBe(false);
  });

  it('transitions a live local import note to failed if runMeetingPipeline rejects before processMeeting runs', async () => {
    mockProcessingModeState.activeMode = 'private';
    let rejectPipeline!: (err: Error) => void;
    (useNotesStore.getState().runMeetingPipeline as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPipeline = reject;
        }),
    );

    const note = await useNotesStore.getState().importAudioIntoMeetingNote({
      audioUri: 'file:///tmp/call.m4a',
      fileName: 'Local Failure Call.m4a',
    });
    expect(note.transcriptionStatus).toBe('transcribing');

    rejectPipeline(new Error('Native pipeline init failed'));
    await flushAsync();

    expect(mockNotesById.get(note.id)?.transcriptionStatus).toBe('failed');
    expect(useNotesStore.getState().notes.find((n) => n.id === note.id)?.transcriptionStatus).toBe(
      'failed',
    );
  });
});
