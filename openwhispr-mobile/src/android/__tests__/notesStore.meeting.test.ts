const mockSelectedMeetingSpeech = jest.fn(() => 'parakeet-v3');
let mockMeetingOnDevice = false;
jest.mock('@/android/meetingRouting', () => ({ meetingOnDevice: () => mockMeetingOnDevice }));
jest.mock('@/android/providers/liveMeeting', () => ({
  meetingKey: () => null,
  meetingKeyFileRoute: async () => null,
}));
jest.mock('@/lib/meetingAudioStorage', () => ({
  meetingAudioDirectory: () => 'file:///app/documents/',
  meetingAudioContext: () => ({ namespace: '', key: 'test', isCurrent: () => true }),
}));
const mockMeetingSpeechModel = jest.fn(async (): Promise<string | null> => 'parakeet-v3');
jest.mock('@/android/speechSelection', () => ({
  selectedSpeechModel: () => mockSelectedMeetingSpeech(),
  meetingSpeechModels: () => ['parakeet-v3'],
  meetingSpeechModel: () => mockMeetingSpeechModel(),
}));
jest.mock('expo-file-system/legacy', () => ({ documentDirectory: 'file:///app/documents/' }));
const mockProcessMeeting = jest.fn();
const mockGetDiarizer = jest.fn();
const mockLocalTranscribe = jest.fn();
const mockCloudTranscribe = jest.fn();
const mockGenerateNoteTitle = jest.fn();
const mockDeriveLocalTitle = jest.fn();
const mockPromptLocalReasoningFallback = jest.fn();
const mockLogTranscriptionCompleted = jest.fn();
const mockAuthState: { user: { id: string; email: string; emailVerified: boolean } | null } = {
  user: null,
};
const mockConfigState: {
  config: {
    autoGenerateNoteTitle: boolean;
    appleLocalIntelligenceEnabled?: boolean;
    inference?: { notes?: { mode: 'local' | 'providers' } };
  };
} = {
  config: { autoGenerateNoteTitle: false },
};
const mockAuthListeners = new Set<() => void>();
const mockModeListeners = new Set<(state: { activeMode: 'cloud' | 'private' }) => void>();
const mockProcessingModeState: { activeMode: 'cloud' | 'private' } = {
  activeMode: 'cloud',
};

jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
}));
jest.mock('@/data/remote/notesApi', () => ({
  deleteNote: jest.fn(),
}));
jest.mock('@/android/shared/data/remote/notesApi', () =>
  jest.requireMock('@/data/remote/notesApi'),
);
jest.mock('@/lib/uuid', () => ({
  randomUUID: () => 'test-uuid',
}));
jest.mock('@/android/shared/lib/uuid', () => jest.requireMock('@/lib/uuid'));
jest.mock('@/data', () => ({
  notesRepository: {
    // A meeting note is created in the private space, so its folder is resolved
    // from the private-space folders only — never a team space's "Meetings".
    getPrivateFolders: jest.fn(() => [
      { id: 2, name: 'Meetings', isDefault: 1, sortOrder: 1, deletedAt: null },
      { id: 1, name: 'Personal', isDefault: 1, sortOrder: 0, deletedAt: null },
    ]),
    getFolders: jest.fn(() => []),
    createNote: jest.fn(() => ({ id: 7, title: 'Untitled meeting', noteType: 'meeting' })),
    getNoteById: jest.fn(() => null),
    updateNote: jest.fn(),
    updateNoteMeta: jest.fn(),
    updateNoteCalendarContext: jest.fn(),
    setNotePrivacy: jest.fn(),
    clearNoteRemoteId: jest.fn(),
    clearNoteClientId: jest.fn(),
    getSyncState: jest.fn(),
    setSyncState: jest.fn(),
    clearSyncState: jest.fn(),
    getTranscriptionStatus: jest.fn(() => 'idle'),
    setTranscriptionStatus: jest.fn(),
    getSegments: jest.fn(() => []),
    replaceSegments: jest.fn(),
    getSpeakers: jest.fn(() => []),
    getActions: jest.fn(() => []),
    updateSpeaker: jest.fn(),
    mergeSpeakers: jest.fn(),
    getSpeakerProfiles: jest.fn(() => []),
    getSpeakerProfileById: jest.fn(() => null),
    createSpeakerProfile: jest.fn(),
    createOwnerProfileForSpeaker: jest.fn(),
    updateSpeakerProfile: jest.fn(),
    deleteSpeakerProfile: jest.fn(),
    deleteAllSpeakerProfiles: jest.fn(),
  },
  spacesRepository: {
    getPrivateSpace: jest.fn(() => ({ id: 1, kind: 'private' })),
    listSpaces: jest.fn(() => [
      { id: 1, kind: 'private' },
      { id: 3, kind: 'team' },
    ]),
  },
}));
jest.mock('@/android/shared/data', () => jest.requireMock('@/data'));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: {
    getState: () => mockProcessingModeState,
    subscribe: (fn: (state: { activeMode: 'cloud' | 'private' }) => void) => {
      mockModeListeners.add(fn);
      return () => mockModeListeners.delete(fn);
    },
  },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => mockAuthState,
    subscribe: (fn: () => void) => {
      mockAuthListeners.add(fn);
      return () => mockAuthListeners.delete(fn);
    },
  },
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => mockConfigState, subscribe: () => () => {} },
}));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/utils/generateTitle', () => ({
  generateNoteTitle: mockGenerateNoteTitle,
  deriveLocalTitle: mockDeriveLocalTitle,
}));
jest.mock('@/android/utils/generateTitle', () => jest.requireMock('@/utils/generateTitle'));
jest.mock('@/lib/localReasoningFallback', () => ({
  promptLocalReasoningFallback: (...args: unknown[]) => mockPromptLocalReasoningFallback(...args),
}));
jest.mock('@/android/dictation/localReasoningFallback', () =>
  jest.requireMock('@/lib/localReasoningFallback'),
);
jest.mock('@/lib/appsflyer', () => ({
  logTranscriptionCompleted: (...args: unknown[]) => mockLogTranscriptionCompleted(...args),
}));
jest.mock('@/android/lib/appsflyer', () => jest.requireMock('@/lib/appsflyer'));
jest.mock('@/services/reasoning/ReasoningService', () => ({
  ReasoningService: {
    processText: jest.fn(),
  },
}));
jest.mock('@/android/reasoning/ReasoningService', () =>
  jest.requireMock('@/services/reasoning/ReasoningService'),
);
jest.mock('@/lib/notes/localMeetingNotes', () => ({
  generateLocalMeetingNotes: jest.fn(),
}));
jest.mock('@/android/lib/notes/localMeetingNotes', () =>
  jest.requireMock('@/lib/notes/localMeetingNotes'),
);
jest.mock('@/services/diarization/DiarizationService', () => ({
  processMeeting: mockProcessMeeting,
}));
jest.mock('@/android/transcription/DiarizationService', () =>
  jest.requireMock('@/services/diarization/DiarizationService'),
);
jest.mock('@/lib/diarization/getDiarizer', () => ({
  getDiarizer: mockGetDiarizer,
}));
jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    transcribe: mockLocalTranscribe,
    isAvailable: jest.fn(() => true),
    isReadyForLanguage: jest.fn(async () => true),
  },
}));
jest.mock('@/android/transcription/LocalTranscriptionService', () =>
  jest.requireMock('@/services/transcription/LocalTranscriptionService'),
);
jest.mock('@/services/transcription/TranscriptionService', () => ({
  TranscriptionService: { transcribe: (...args: unknown[]) => mockCloudTranscribe(...args) },
}));
jest.mock('@/android/transcription/TranscriptionService', () =>
  jest.requireMock('@/services/transcription/TranscriptionService'),
);

import { Platform } from 'react-native';
import { useNotesStore as useIosNotesStore } from '@/store/useNotesStore';
import { useNotesStore as useAndroidNotesStore } from '@/store/useNotesStore.android';
// iOS cases run the iOS store; Android-only signatures are typed from Android's.
const iosStore = useIosNotesStore as unknown as typeof useAndroidNotesStore;
let useNotesStore = iosStore;
import { notesRepository, spacesRepository } from '@/data';
import { ReasoningService } from '@/services/reasoning/ReasoningService';
import { generateLocalMeetingNotes } from '@/lib/notes/localMeetingNotes';
import * as localReasoning from '@/android/shared/lib/localReasoning';
import type { Speaker } from '@/data/types';
import { SpeakerProfileOwnerAlreadyExistsError } from '@/data/local/notesRepository';
import * as Sentry from '@sentry/react-native';

const speaker = (overrides: Partial<Speaker>): Speaker =>
  ({
    id: 1,
    noteId: 7,
    speakerLabel: 'SPEAKER_00',
    displayName: null,
    profileId: null,
    color: null,
    sortOrder: 0,
    speakerStatus: 'provisional',
    speakerLocked: 0,
    speakerLockSource: null,
    clientId: null,
    remoteId: null,
    deletedAt: null,
    pendingSync: 0,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  }) as Speaker;

const segment = (text: string) => ({
  id: 20,
  noteId: 7,
  startMs: 0,
  endMs: 2000,
  text,
  speakerLabel: 'speaker_0',
  sortOrder: 0,
  clientId: null,
  remoteId: null,
  deletedAt: null,
  pendingSync: 1,
  createdAt: null,
  updatedAt: null,
});

const signedInUser = { id: 'user-1', email: 'user@example.com', emailVerified: true };

beforeEach(() => {
  useNotesStore = iosStore;
  // loadNotes/loadFolders read SQLite; stub them on the store for these unit tests.
  for (const store of [useIosNotesStore, useAndroidNotesStore])
    store.setState({
      folders: [],
      loadNotes: () => {},
      loadFolders: () => {},
      transcriptRevision: 0,
      meetingSpeakerEmbeddingsByNoteId: {},
    });
  jest.clearAllMocks();
  mockAuthState.user = null;
  mockConfigState.config.autoGenerateNoteTitle = false;
  delete mockConfigState.config.appleLocalIntelligenceEnabled;
  delete mockConfigState.config.inference;
  mockProcessingModeState.activeMode = 'cloud';
  mockProcessMeeting.mockResolvedValue({ speakerEmbeddingsByLabel: { speaker_0: [1, 0] } });
  mockGenerateNoteTitle.mockResolvedValue('Generated meeting title');
  mockDeriveLocalTitle.mockReturnValue('Local fallback title');
  (ReasoningService.processText as jest.Mock).mockResolvedValue({
    text: 'Generated meeting notes',
    model: 'test',
  });
  mockGetDiarizer.mockReturnValue({
    diarize: jest.fn(),
    isModelDownloaded: jest.fn(async () => true),
    downloadModel: jest.fn(async () => undefined),
    deleteModel: jest.fn(async () => undefined),
  });
  mockLocalTranscribe.mockResolvedValue({
    text: '',
    duration: 0,
    provider: 'local',
    segments: [],
  });
  (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('idle');
  (notesRepository.getPrivateFolders as jest.Mock).mockReturnValue([
    { id: 2, name: 'Meetings', isDefault: 1, sortOrder: 1, deletedAt: null },
    { id: 1, name: 'Personal', isDefault: 1, sortOrder: 0, deletedAt: null },
  ]);
  (notesRepository.createNote as jest.Mock).mockReturnValue({
    id: 7,
    title: 'Untitled meeting',
    noteType: 'meeting',
  });
  (notesRepository.getNoteById as jest.Mock).mockReturnValue(null);
  (notesRepository.getActions as jest.Mock).mockReturnValue([]);
  (notesRepository.getSpeakers as jest.Mock).mockReturnValue([]);
  (notesRepository.getSpeakerProfiles as jest.Mock).mockReturnValue([]);
  (notesRepository.getSpeakerProfileById as jest.Mock).mockReturnValue(null);
});

describe('createMeetingNote', () => {
  it('stamps meeting meta (no status) and sets recording via the guarded boundary', () => {
    const note = useNotesStore.getState().createMeetingNote(3);
    expect(note.id).toBe(7);
    expect(notesRepository.createNote).toHaveBeenCalledWith('Untitled meeting', '', 2);
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        noteType: 'meeting',
        diarizationEnabled: 1,
        expectedSpeakerCount: 3,
      }),
    );
    expect(notesRepository.updateNoteCalendarContext).not.toHaveBeenCalled();
    // status is NOT written via updateNoteMeta — it goes through the guarded transitionStatus
    expect(notesRepository.updateNoteMeta).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ transcriptionStatus: expect.anything() }),
    );
    expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledWith(7, 'recording');
  });

  it('falls back when the Meetings folder is missing', () => {
    (notesRepository.getPrivateFolders as jest.Mock).mockReturnValue([
      { id: 1, name: 'Personal', isDefault: 1, sortOrder: 0, deletedAt: null },
    ]);

    useNotesStore.getState().createMeetingNote();

    expect(notesRepository.createNote).toHaveBeenCalledWith('Untitled meeting', '', 1);
  });

  describe('started from a folder or space', () => {
    const PERSONAL_FOLDER = { id: 5, name: 'Clients', spaceId: 1, deletedAt: null };
    const TEAM_FOLDER = { id: 9, name: 'Team', spaceId: 3, deletedAt: null };
    const getFolders = notesRepository.getFolders as jest.Mock;
    const getPrivateFolders = notesRepository.getPrivateFolders as jest.Mock;
    const defaultGetFolders = getFolders.getMockImplementation();
    const defaultGetPrivateFolders = getPrivateFolders.getMockImplementation();

    beforeEach(() => {
      getFolders.mockReturnValue([PERSONAL_FOLDER, TEAM_FOLDER]);
      getPrivateFolders.mockReturnValue([
        { id: 2, name: 'Meetings', isDefault: 1, sortOrder: 1, spaceId: 1, deletedAt: null },
        PERSONAL_FOLDER,
      ]);
    });

    // clearAllMocks keeps implementations, so the folders above would leak into later tests.
    afterEach(() => {
      getFolders.mockImplementation(defaultGetFolders);
      getPrivateFolders.mockImplementation(defaultGetPrivateFolders);
    });

    it('files the meeting in the folder it was started from', () => {
      useNotesStore.getState().createMeetingNote({ folderId: 5 });
      expect(notesRepository.createNote).toHaveBeenCalledWith('Untitled meeting', '', 5);
    });

    it("files it in a team space's folder, or in the space itself with no folder open", () => {
      useNotesStore.getState().createMeetingNote({ folderId: 9 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 9);

      useNotesStore.getState().createMeetingNote({ spaceId: 3 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith(
        'Untitled meeting',
        '',
        undefined,
        3,
      );
    });

    it('keeps a Private-mode meeting out of team spaces, in Meetings', () => {
      mockProcessingModeState.activeMode = 'private';

      useNotesStore.getState().createMeetingNote({ folderId: 9 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);
      useNotesStore.getState().createMeetingNote({ spaceId: 3 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);
      useNotesStore.getState().createMeetingNote({ folderId: 5 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 5);
    });

    it('uses Meetings when the team space is unknown, gone, or not a number', () => {
      useNotesStore.getState().createMeetingNote({ spaceId: 404 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);
      useNotesStore.getState().createMeetingNote({ spaceId: Number('abc') });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);

      // Access to space 3 was removed while its screen was still open.
      (spacesRepository.listSpaces as jest.Mock).mockReturnValueOnce([{ id: 1, kind: 'private' }]);
      useNotesStore.getState().createMeetingNote({ spaceId: 3 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);
      (spacesRepository.listSpaces as jest.Mock).mockReturnValueOnce([{ id: 1, kind: 'private' }]);
      useNotesStore.getState().createMeetingNote({ folderId: 9 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);
    });

    it('uses Meetings when the folder is gone, or the space is the personal one', () => {
      useNotesStore.getState().createMeetingNote({ folderId: 404 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);
      useNotesStore.getState().createMeetingNote({ spaceId: 1 });
      expect(notesRepository.createNote).toHaveBeenLastCalledWith('Untitled meeting', '', 2);
    });
  });

  it('persists selected calendar context locally', () => {
    const participants = [
      {
        email: 'alice@example.com',
        displayName: 'Alice',
        responseStatus: 'accepted' as const,
        optional: false,
        organizer: false,
        resource: false,
        self: false,
      },
    ];

    useNotesStore.getState().createMeetingNote({
      expectedSpeakerCount: 2,
      calendarEventId: 'calendar-event-context',
      title: 'Customer Planning',
      participants,
    });

    expect(notesRepository.createNote).toHaveBeenCalledWith('Customer Planning', '', 2);
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        noteType: 'meeting',
        diarizationEnabled: 1,
        expectedSpeakerCount: 2,
      }),
    );
    expect(notesRepository.updateNoteCalendarContext).toHaveBeenCalledWith(7, {
      calendarEventId: 'calendar-event-context',
      participants: JSON.stringify(participants),
    });
  });

  it('stores empty participant arrays for selected events with no attendees', () => {
    useNotesStore.getState().createMeetingNote({
      calendarEventId: 'calendar-event-context',
      title: '   ',
      participants: [],
    });

    expect(notesRepository.createNote).toHaveBeenCalledWith('Untitled meeting', '', 2);
    expect(notesRepository.updateNoteCalendarContext).toHaveBeenCalledWith(7, {
      calendarEventId: 'calendar-event-context',
      participants: '[]',
    });
  });
});

describe('transitionStatus (guarded boundary)', () => {
  it('throws on an illegal jump and never writes', () => {
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('idle');
    expect(() => useNotesStore.getState().transitionStatus(7, 'done')).toThrow(/Illegal/);
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });
});

describe('finalizeCloudMeeting', () => {
  beforeEach(() => {
    let status = 'recording';
    (notesRepository.getTranscriptionStatus as jest.Mock).mockImplementation(() => status);
    (notesRepository.setTranscriptionStatus as jest.Mock).mockImplementation((_id, next) => {
      status = next;
    });
  });
  it('persists an incomplete Android transcript without generating notes or claiming completion', async () => {
    useNotesStore = useAndroidNotesStore;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({ id: 7, noteType: 'meeting' });
    await useNotesStore
      .getState()
      .finalizeCloudMeeting(
        7,
        [{ itemId: 'kept', text: 'Keep this part.', startMs: 0, endMs: 1000 }],
        2,
        { incomplete: true },
      );
    expect(notesRepository.replaceSegments).toHaveBeenCalledWith(7, [
      expect.objectContaining({ noteId: 7, text: 'Keep this part.' }),
    ]);
    expect(notesRepository.setTranscriptionStatus).toHaveBeenLastCalledWith(7, 'failed');
    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
    expect(notesRepository.updateNoteMeta).not.toHaveBeenCalled();
  });
  it('generates notes without exposing an unknown speaker label', async () => {
    mockAuthState.user = signedInUser;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Planning Sync',
      content: '',
      noteType: 'meeting',
      diarizationEnabled: 0,
      isPrivate: 0,
      deletedAt: null,
      enhancedAtContentHash: null,
      calendarEventId: null,
      participants: null,
    });
    (notesRepository.getActions as jest.Mock).mockReturnValue([
      {
        id: 1,
        name: 'Generate Notes',
        description: 'Turn rough dictation into clean, structured notes',
        prompt: 'Transform this meeting into notes.',
        isDefault: 1,
        sortOrder: 0,
        createdAt: null,
        updatedAt: null,
      },
    ]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      {
        ...segment('Ship the onboarding fix.'),
        speakerLabel: null,
      },
    ]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([]);

    await useNotesStore.getState().finalizeCloudMeeting(
      7,
      [
        {
          itemId: 'utterance-1',
          text: 'Ship the onboarding fix.',
          startMs: 0,
          endMs: 2000,
        },
      ],
      2,
    );

    expect(notesRepository.replaceSegments).toHaveBeenCalledWith(
      7,
      expect.arrayContaining([expect.objectContaining({ speakerLabel: null })]),
    );
    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).toContain(
      'Meeting transcript:\nPlanning Sync\n\n[0:00] Ship the onboarding fix.',
    );
    expect(request.text).not.toContain('Unknown speaker');
    expect(request.systemPrompt).toContain('Never output "Unknown speaker"');
    expect(mockLogTranscriptionCompleted).toHaveBeenCalledWith({
      source: 'meeting',
      provider: 'cloud',
    });
  });

  it.each([
    { utterances: [] },
    { utterances: [{ itemId: 'empty', text: '   ', startMs: 0, endMs: 1000 }] },
  ])('keeps an Android meeting without recognized words retryable', async ({ utterances }) => {
    const originalPlatform = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    useNotesStore = useAndroidNotesStore;
    try {
      (notesRepository.getNoteById as jest.Mock).mockReturnValue({
        id: 7,
        noteType: 'meeting',
        sourceFile: 'file:///app/documents/meeting-7.wav',
        content: 'Keep my typed notes.',
      });
      await useNotesStore.getState().finalizeCloudMeeting(7, utterances, 30);
      expect(notesRepository.setTranscriptionStatus).toHaveBeenLastCalledWith(7, 'failed');
      expect(notesRepository.updateNoteMeta).not.toHaveBeenCalled();
      expect(notesRepository.updateNote).not.toHaveBeenCalled();
      expect(ReasoningService.processText).not.toHaveBeenCalled();
      expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalPlatform, configurable: true });
    }
  });

  it('still completes Android meetings with recognized words', async () => {
    const originalPlatform = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    useNotesStore = useAndroidNotesStore;
    try {
      (notesRepository.getNoteById as jest.Mock).mockReturnValue({ id: 7, noteType: 'meeting' });
      await useNotesStore
        .getState()
        .finalizeCloudMeeting(
          7,
          [{ itemId: 'spoken', text: 'Keep these words.', startMs: 0, endMs: 1000 }],
          2,
        );
      expect(notesRepository.setTranscriptionStatus).toHaveBeenLastCalledWith(7, 'done');
      expect(mockLogTranscriptionCompleted).toHaveBeenCalledWith({
        source: 'meeting',
        provider: 'cloud',
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalPlatform, configurable: true });
    }
  });

  it('does not log an empty cloud meeting transcription', async () => {
    await useNotesStore.getState().finalizeCloudMeeting(7, [], 0);

    expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
  });

  it('does not log when cloud meeting persistence fails', async () => {
    (notesRepository.replaceSegments as jest.Mock).mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });

    await expect(
      useNotesStore
        .getState()
        .finalizeCloudMeeting(
          7,
          [{ itemId: 'utterance-1', text: 'Transcript', startMs: 0, endMs: 1000 }],
          1,
        ),
    ).rejects.toThrow('database unavailable');

    expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
  });
  it('retains the upstream iOS transition guard when already transcribing', async () => {
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('transcribing');
    await expect(useNotesStore.getState().finalizeCloudMeeting(7, [], 0)).rejects.toThrow(
      'Illegal transcription status transition: transcribing -> transcribing',
    );
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });

  it('finishes an Android recording with saved words that is already transcribing', async () => {
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({ id: 7, noteType: 'meeting' });
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('transcribing');
    await useAndroidNotesStore
      .getState()
      .finalizeCloudMeeting(
        7,
        [{ itemId: 'recovered', text: 'Saved words.', startMs: 0, endMs: 1000 }],
        1,
      );
    expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledTimes(1);
    expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledWith(7, 'done');
  });
});

describe('runMeetingPipeline', () => {
  it('preserves the iOS metadata failure before entering pipeline cleanup', async () => {
    const loadNotes = jest.fn();
    useIosNotesStore.setState({ loadNotes });
    jest.mocked(notesRepository.updateNoteMeta).mockImplementationOnce(() => {
      throw new Error('Metadata write failed');
    });
    await expect(
      useIosNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2),
    ).rejects.toThrow('Metadata write failed');
    expect(mockProcessMeeting).not.toHaveBeenCalled();
    expect(loadNotes).not.toHaveBeenCalled();
  });

  it('logs a persisted local meeting transcription', async () => {
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Transcript')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(mockLogTranscriptionCompleted).toHaveBeenCalledWith({
      source: 'meeting',
      provider: 'local',
    });
  });

  it('does not log when local meeting transcription fails', async () => {
    mockProcessMeeting.mockRejectedValueOnce(new Error('transcription failed'));

    await expect(
      useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2),
    ).rejects.toThrow('transcription failed');

    expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
  });

  it('runs identification after processing and increments transcriptRevision', async () => {
    (notesRepository.getSpeakerProfiles as jest.Mock).mockReturnValue([
      {
        id: 99,
        displayName: 'Me',
        email: null,
        isOwner: 1,
        embedding: [1, 0],
        sampleCount: 1,
        consentAt: '2026-06-19T12:00:00.000Z',
        createdAt: null,
        updatedAt: null,
      },
    ]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, speakerLabel: 'speaker_0' }),
    ]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(7, {
      sourceFile: 'file://meeting.wav',
    });
    expect(mockProcessMeeting).toHaveBeenCalledWith(
      { noteId: 7, wavUri: 'file://meeting.wav', expectedSpeakerCount: 2, language: undefined },
      expect.objectContaining({ repo: notesRepository }),
    );
    expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(
      10,
      expect.objectContaining({
        displayName: 'Me',
        profileId: 99,
        speakerStatus: 'confirmed',
      }),
    );
    expect(useNotesStore.getState().transcriptRevision).toBe(1);
  });

  it('does not increment transcriptRevision when identification applies no writes', async () => {
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(useNotesStore.getState().transcriptRevision).toBe(0);
  });

  it('retries a failed meeting from its retained source file', async () => {
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Failed meeting',
      noteType: 'meeting',
      sourceFile: 'file:///app/documents/meeting-7.wav',
      expectedSpeakerCount: 3,
      deletedAt: null,
      participants: null,
    });
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Recovered transcript')]);

    await useNotesStore.getState().retryMeetingTranscription(7);

    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(7, {
      sourceFile: 'file:///app/documents/meeting-7.wav',
    });
    expect(mockProcessMeeting).toHaveBeenCalledWith(
      {
        noteId: 7,
        wavUri: 'file:///app/documents/meeting-7.wav',
        expectedSpeakerCount: 3,
        language: undefined,
      },
      expect.objectContaining({ repo: notesRepository }),
    );
    expect(mockLogTranscriptionCompleted).toHaveBeenCalledWith({
      source: 'meeting',
      provider: 'local',
    });
  });

  it('does not replace a selected calendar title with transcript auto-title', async () => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Customer Planning',
      calendarEventId: 'calendar-event-context',
      noteType: 'meeting',
      deletedAt: null,
      isPrivate: 0,
    });
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Discuss launch risks.')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
    expect(mockDeriveLocalTitle).not.toHaveBeenCalled();
    expect(notesRepository.updateNote).not.toHaveBeenCalledWith(7, {
      title: expect.any(String),
    });
  });

  it('allows transcript auto-title after a calendar note is cleared to the default title', async () => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      calendarEventId: 'calendar-event-context',
      noteType: 'meeting',
      deletedAt: null,
      isPrivate: 0,
    });
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Discuss launch risks.')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(mockGenerateNoteTitle).toHaveBeenCalledWith('Discuss launch risks.', {
      allowCloudFallback: true,
      isPrivateNote: false,
    });
    expect(notesRepository.updateNote).toHaveBeenCalledWith(7, {
      title: 'Generated meeting title',
    });
  });

  // Note formatting follows its own selection in Local Mode; only a private note stays here, and a
  // meeting recorded in Local Mode is private.
  it('titles a shared meeting note with its note formatting choice in Local Mode', async () => {
    mockAuthState.user = signedInUser;
    mockProcessingModeState.activeMode = 'private';
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      noteType: 'meeting',
      deletedAt: null,
      isPrivate: 0,
    });
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Discuss launch risks.')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(mockGenerateNoteTitle).toHaveBeenCalled();
    expect(mockDeriveLocalTitle).not.toHaveBeenCalled();
  });

  it('derives the title locally for notes marked private even in cloud mode', async () => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      noteType: 'meeting',
      deletedAt: null,
      isPrivate: 1,
    });
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Discuss launch risks.')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(mockDeriveLocalTitle).toHaveBeenCalledWith('Discuss launch risks.');
    expect(notesRepository.updateNote).toHaveBeenCalledWith(7, {
      title: 'Local fallback title',
    });
  });

  it('derives the title locally when signed out instead of making a doomed cloud call', async () => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      noteType: 'meeting',
      deletedAt: null,
      isPrivate: 0,
    });
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Discuss launch risks.')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
    expect(mockDeriveLocalTitle).toHaveBeenCalledWith('Discuss launch risks.');
    expect(notesRepository.updateNote).toHaveBeenCalledWith(7, {
      title: 'Local fallback title',
    });
  });

  it('auto-generates enhanced notes from the finished meeting transcript', async () => {
    mockAuthState.user = { id: 'user-1', email: 'user@example.com', emailVerified: true };
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Planning Sync',
      content: 'Customer launch risk came up twice. Prioritize onboarding.',
      noteType: 'meeting',
      isPrivate: 0,
      deletedAt: null,
      enhancedAtContentHash: null,
    });
    (notesRepository.getActions as jest.Mock).mockReturnValue([
      {
        id: 1,
        name: 'Generate Notes',
        description: 'Turn rough dictation into clean, structured notes',
        prompt: 'Transform this meeting into notes.',
        isDefault: 1,
        sortOrder: 0,
        createdAt: null,
        updatedAt: null,
      },
    ]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      {
        id: 20,
        noteId: 7,
        startMs: 0,
        endMs: 2000,
        text: 'We need to ship the onboarding fix.',
        speakerLabel: 'speaker_0',
        sortOrder: 0,
        clientId: null,
        remoteId: null,
        deletedAt: null,
        pendingSync: 1,
        createdAt: null,
        updatedAt: null,
      },
    ]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, speakerLabel: 'speaker_0' }),
    ]);
    (ReasoningService.processText as jest.Mock).mockResolvedValue({
      text: 'Summary\n\n## Action Items\n- [ ] Speaker 1: Ship the onboarding fix.',
      model: 'test',
    });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(ReasoningService.processText).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: expect.stringContaining('professional meeting notes assistant'),
        temperature: 0.3,
      }),
    );
    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).toContain(
      'Raw notes captured during the meeting:\nCustomer launch risk came up twice. Prioritize onboarding.',
    );
    expect(request.text).not.toContain('Calendar context');
    expect(request.text).toContain('[0:00] Speaker 1: We need to ship the onboarding fix.');
    expect(notesRepository.updateNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        enhancedContent: 'Summary\n\n## Action Items\n- [ ] Speaker 1: Ship the onboarding fix.',
        enhancementPrompt: 'Transform this meeting into notes.',
        enhancedAtContentHash: expect.any(String),
      }),
    );
  });

  describe('with generated notes already on the note', () => {
    const meetingNote = (enhancedContent: string | null) => ({
      id: 7,
      title: 'Planning Sync',
      content: 'Prioritize onboarding.',
      noteType: 'meeting',
      isPrivate: 0,
      deletedAt: null,
      enhancedContent,
      enhancedAtContentHash: null,
    });

    beforeEach(() => {
      mockAuthState.user = signedInUser;
      (notesRepository.getActions as jest.Mock).mockReturnValue([
        { id: 1, name: 'Generate Notes', prompt: 'Transform this meeting.', isDefault: 1 },
      ]);
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Ship the fix.')]);
      (ReasoningService.processText as jest.Mock).mockResolvedValue({
        text: 'Fresh notes',
        model: 'test',
      });
    });

    const wroteGeneratedNotes = (): boolean =>
      (notesRepository.updateNote as jest.Mock).mock.calls.some(
        ([, updates]) => updates.enhancedContent !== undefined,
      );

    it('keeps notes the user already has instead of generating over them', async () => {
      (notesRepository.getNoteById as jest.Mock).mockReturnValue(meetingNote('## My edited notes'));

      await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

      expect(ReasoningService.processText).not.toHaveBeenCalledWith(
        expect.objectContaining({ temperature: 0.3 }),
      );
      expect(wroteGeneratedNotes()).toBe(false);
    });

    it('drops the generated notes when the user wrote some while they were being made', async () => {
      let current = meetingNote(null);
      (notesRepository.getNoteById as jest.Mock).mockImplementation(() => current);
      (ReasoningService.processText as jest.Mock).mockImplementation(async () => {
        current = meetingNote('## Written meanwhile');
        return { text: 'Fresh notes', model: 'test' };
      });

      await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

      expect(ReasoningService.processText).toHaveBeenCalled();
      expect(wroteGeneratedNotes()).toBe(false);
    });
  });

  it('still offers to enable local AI when On-Device notes cannot run yet', async () => {
    mockConfigState.config.inference = { notes: { mode: 'local' } };
    mockConfigState.config.appleLocalIntelligenceEnabled = false;
    mockProcessingModeState.activeMode = 'private';
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Planning Sync',
      content: '',
      noteType: 'meeting',
      isPrivate: 0,
      deletedAt: null,
      enhancedAtContentHash: null,
    });
    (notesRepository.getActions as jest.Mock).mockReturnValue([
      { id: 1, name: 'Generate Notes', prompt: 'Transform this meeting.', isDefault: 1 },
    ]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Ship the fix.')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(generateLocalMeetingNotes).not.toHaveBeenCalled();
    expect(mockPromptLocalReasoningFallback).toHaveBeenCalled();
  });

  it('prompts before using cloud fallback when local auto meeting notes are unavailable', async () => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.appleLocalIntelligenceEnabled = false;
    mockProcessingModeState.activeMode = 'private';
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Planning Sync',
      content: 'Customer launch risk came up twice. Prioritize onboarding.',
      noteType: 'meeting',
      isPrivate: 1,
      deletedAt: null,
      enhancedAtContentHash: null,
    });
    (notesRepository.getActions as jest.Mock).mockReturnValue([
      {
        id: 1,
        name: 'Generate Notes',
        description: 'Turn rough dictation into clean, structured notes',
        prompt: 'Transform this meeting into notes.',
        isDefault: 1,
        sortOrder: 0,
        createdAt: null,
        updatedAt: null,
      },
    ]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      segment('We need to ship the onboarding fix.'),
    ]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, speakerLabel: 'speaker_0' }),
    ]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(mockPromptLocalReasoningFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        signedIn: true,
        onEnableLocal: expect.any(Function),
        onUseCloudOnce: expect.any(Function),
      }),
    );

    const promptOptions = mockPromptLocalReasoningFallback.mock.calls[0][0] as {
      onUseCloudOnce: () => Promise<void>;
    };
    await promptOptions.onUseCloudOnce();

    expect(ReasoningService.processText).toHaveBeenCalledWith(
      expect.objectContaining({
        routing: expect.objectContaining({
          allowCloudFallback: true,
          isPrivateNote: true,
        }),
      }),
    );
    expect(notesRepository.updateNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        enhancedContent: 'Generated meeting notes',
        enhancementPrompt: 'Transform this meeting into notes.',
      }),
    );
  });

  it('includes selected calendar context when auto-generating meeting notes', async () => {
    mockAuthState.user = { id: 'user-1', email: 'user@example.com', emailVerified: true };
    const participants = [
      {
        email: 'alice@example.com',
        displayName: 'Alice Adams',
        responseStatus: 'accepted' as const,
        optional: false,
        organizer: false,
        resource: false,
        self: false,
      },
      {
        email: 'declined@example.com',
        displayName: 'Declined Person',
        responseStatus: 'declined' as const,
        optional: false,
        organizer: false,
        resource: false,
        self: false,
      },
    ];
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Customer Planning',
      content: 'Alice owns the launch checklist.',
      calendarEventId: 'calendar-event-context',
      participants: JSON.stringify(participants),
      noteType: 'meeting',
      isPrivate: 0,
      deletedAt: null,
      enhancedAtContentHash: null,
    });
    (notesRepository.getActions as jest.Mock).mockReturnValue([
      {
        id: 1,
        name: 'Generate Notes',
        description: 'Turn rough dictation into clean, structured notes',
        prompt: 'Transform this meeting into notes.',
        isDefault: 1,
        sortOrder: 0,
        createdAt: null,
        updatedAt: null,
      },
    ]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      {
        id: 20,
        noteId: 7,
        startMs: 0,
        endMs: 2000,
        text: 'Alice can take the first pass.',
        speakerLabel: 'speaker_0',
        sortOrder: 0,
        clientId: null,
        remoteId: null,
        deletedAt: null,
        pendingSync: 1,
        createdAt: null,
        updatedAt: null,
      },
    ]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, speakerLabel: 'speaker_0' }),
    ]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).toContain(
      'Calendar context (for interpretation only; do not list this context automatically):',
    );
    expect(request.text).toContain('Event title: Customer Planning');
    expect(request.text).toContain('Possible participant hints: Alice Adams <alice@example.com>');
    expect(request.text).not.toContain('Meeting transcript:\nCustomer Planning');
    expect(request.text).not.toContain('Declined Person');
    expect(request.systemPrompt).toContain(
      'Do not list attendees just because they were provided.',
    );
  });
});

describe('voice profile enrollment', () => {
  const enrollmentInput = {
    recordings: [{ uri: 'file://take1.wav', mimeType: 'audio/wav' }],
    consentAccepted: true,
    consentAcceptedAt: '2026-06-19T12:00:00.000Z',
  };

  it('requires a downloaded diarizer model before processing enrollment audio', async () => {
    mockGetDiarizer.mockReturnValueOnce({
      diarize: jest.fn(),
      isModelDownloaded: jest.fn(async () => false),
      downloadModel: jest.fn(async () => undefined),
    });

    await expect(
      useNotesStore.getState().enrollVoiceProfile(enrollmentInput),
    ).rejects.toMatchObject({
      code: 'VOICE_ENROLLMENT_DIARIZER_MODEL_REQUIRED',
    });

    expect(notesRepository.createSpeakerProfile).not.toHaveBeenCalled();
  });

  it('downloads the diarizer model only through the explicit download action', async () => {
    const downloadModel = jest.fn(async () => undefined);
    mockGetDiarizer.mockReturnValueOnce({
      diarize: jest.fn(),
      isModelDownloaded: jest.fn(async () => false),
      downloadModel,
    });

    await useNotesStore.getState().downloadDiarizerModel();

    expect(downloadModel).toHaveBeenCalledTimes(1);
  });

  it('shares one model download between callers and is not ready until it finishes', async () => {
    let finish: () => void = () => {};
    const downloadModel = jest.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    mockGetDiarizer.mockReturnValue({
      diarize: jest.fn(),
      isModelDownloaded: jest.fn(async () => true),
      downloadModel,
    });

    const first = useNotesStore.getState().downloadDiarizerModel();
    const second = useNotesStore.getState().downloadDiarizerModel();
    await expect(useNotesStore.getState().isDiarizerModelReady()).resolves.toBe(false);
    finish();
    await Promise.all([first, second]);

    expect(downloadModel).toHaveBeenCalledTimes(1);
    await expect(useNotesStore.getState().isDiarizerModelReady()).resolves.toBe(true);
  });

  it('waits for a speaker-model download already running before diarizing a meeting', async () => {
    let finish: () => void = () => {};
    const diarize = jest.fn(async (_wavUri: string, _count?: number) => ({
      segments: [],
      embeddings: {},
    }));
    mockGetDiarizer.mockReturnValue({
      diarize,
      isModelDownloaded: jest.fn(async () => false),
      downloadModel: jest.fn(() => new Promise<void>((resolve) => (finish = resolve))),
    });
    mockProcessMeeting.mockImplementation(
      async (_input: unknown, deps: { diarizer: { diarize: typeof diarize } }) => {
        await deps.diarizer.diarize('file://meeting.wav', 2);
        return { speakerEmbeddingsByLabel: {} };
      },
    );

    const download = useNotesStore.getState().downloadDiarizerModel();
    expect(useNotesStore.getState().isDiarizerModelDownloading()).toBe(true);
    const pipeline = useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(diarize).not.toHaveBeenCalled();

    finish();
    await download;
    await pipeline;
    expect(diarize).toHaveBeenCalledWith('file://meeting.wav', 2);
    expect(useNotesStore.getState().isDiarizerModelDownloading()).toBe(false);
  });

  it('fetches a missing speaker model before separating speakers, and goes on if it fails', async () => {
    useNotesStore = useAndroidNotesStore;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({ id: 7, noteType: 'meeting' });
    const order: string[] = [];
    const diarize = jest.fn(async () => {
      order.push('diarize');
      return { segments: [], embeddings: {} };
    });
    const downloadModel = jest.fn(async () => {
      order.push('download');
      throw new Error('offline');
    });
    mockGetDiarizer.mockReturnValue({
      diarize,
      isModelDownloaded: jest.fn(async () => false),
      downloadModel,
    });
    mockProcessMeeting.mockImplementation(
      async (_input: unknown, deps: { diarizer: { diarize: typeof diarize } }) => {
        await deps.diarizer.diarize();
        return { speakerEmbeddingsByLabel: {} };
      },
    );
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    // processMeeting keeps the transcript without speakers when the model still isn't there.
    expect(order).toEqual(['download', 'diarize']);
    expect(useNotesStore.getState().isDiarizerModelDownloading()).toBe(false);
  });

  it('deletes the diarizer model through the explicit delete action', async () => {
    const deleteModel = jest.fn(async () => undefined);
    mockGetDiarizer.mockReturnValueOnce({
      diarize: jest.fn(),
      isModelDownloaded: jest.fn(async () => true),
      downloadModel: jest.fn(async () => undefined),
      deleteModel,
    });

    await useNotesStore.getState().deleteDiarizerModel();

    expect(deleteModel).toHaveBeenCalledTimes(1);
  });
});

describe('speaker mutations', () => {
  it('renameSpeaker writes locked fields from speakerState', () => {
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, displayName: 'Alice', speakerLocked: 0 }),
    ]);

    useNotesStore.getState().renameSpeaker(7, 10, ' Alice Cooper ');

    expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(10, {
      displayName: 'Alice Cooper',
      speakerStatus: 'locked',
      speakerLocked: 1,
      speakerLockSource: 'user',
    });
  });

  it('blank rename does not call the repository', () => {
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, displayName: 'Alice' }),
    ]);

    useNotesStore.getState().renameSpeaker(7, 10, '   ');

    expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
  });

  it('mergeSpeakers calls repository with a speakerState-derived target patch', () => {
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, speakerLabel: 'SPEAKER_00', displayName: 'Alice' }),
      speaker({
        id: 11,
        speakerLabel: 'SPEAKER_01',
        displayName: 'Bob',
        speakerStatus: 'confirmed',
      }),
    ]);

    useNotesStore.getState().mergeSpeakers(7, 10, 11);

    expect(notesRepository.mergeSpeakers).toHaveBeenCalledWith(7, 10, 11, {
      displayName: 'Bob',
      speakerStatus: 'locked',
      speakerLocked: 1,
      speakerLockSource: 'user',
    });
  });

  it('rename and merge increment transcriptRevision', () => {
    (notesRepository.getSpeakers as jest.Mock)
      .mockReturnValueOnce([speaker({ id: 10, displayName: 'Alice' })])
      .mockReturnValueOnce([
        speaker({ id: 10, speakerLabel: 'SPEAKER_00', displayName: 'Alice' }),
        speaker({ id: 11, speakerLabel: 'SPEAKER_01', displayName: 'Bob' }),
      ]);

    useNotesStore.getState().renameSpeaker(7, 10, 'Alicia');
    expect(useNotesStore.getState().transcriptRevision).toBe(1);

    useNotesStore.getState().mergeSpeakers(7, 10, 11);
    expect(useNotesStore.getState().transcriptRevision).toBe(2);
  });

  it('confirmSpeakerSuggestion locks the speaker and learns from the current meeting embedding', () => {
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({
        id: 10,
        speakerLabel: 'speaker_0',
        displayName: 'Alice?',
        profileId: 99,
        speakerStatus: 'suggested',
      }),
    ]);
    (notesRepository.getSpeakerProfileById as jest.Mock).mockReturnValue({
      id: 99,
      displayName: 'Alice',
      email: null,
      isOwner: 0,
      embedding: [1, 0],
      sampleCount: 1,
      consentAt: '2026-06-19T12:00:00.000Z',
      createdAt: null,
      updatedAt: null,
    });
    useNotesStore.setState({
      meetingSpeakerEmbeddingsByNoteId: { 7: { speaker_0: [0, 1] } },
      transcriptRevision: 0,
    });

    useNotesStore.getState().confirmSpeakerSuggestion(7, 10);

    expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(10, {
      displayName: 'Alice',
      speakerStatus: 'locked',
      speakerLocked: 1,
      speakerLockSource: 'user',
      profileId: 99,
    });
    expect(notesRepository.updateSpeakerProfile).toHaveBeenCalledWith(
      99,
      expect.objectContaining({ sampleCount: 2 }),
    );
    const profilePatch = (notesRepository.updateSpeakerProfile as jest.Mock).mock.calls[0][1];
    expect(profilePatch.embedding[0]).toBeCloseTo(Math.SQRT1_2);
    expect(profilePatch.embedding[1]).toBeCloseTo(Math.SQRT1_2);
    expect(useNotesStore.getState().transcriptRevision).toBe(1);
  });

  it('rejectSpeakerSuggestion clears tentative state without touching locked speakers', () => {
    (notesRepository.getSpeakers as jest.Mock).mockReturnValueOnce([
      speaker({
        id: 10,
        displayName: 'Alice',
        profileId: 99,
        speakerStatus: 'suggested',
      }),
    ]);

    useNotesStore.getState().rejectSpeakerSuggestion(7, 10);

    expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(10, {
      displayName: null,
      profileId: null,
      speakerStatus: 'provisional',
      speakerLocked: 0,
      speakerLockSource: null,
    });

    (notesRepository.updateSpeaker as jest.Mock).mockClear();
    (notesRepository.getSpeakers as jest.Mock).mockReturnValueOnce([
      speaker({
        id: 11,
        displayName: 'Locked Alice',
        profileId: 99,
        speakerStatus: 'locked',
        speakerLocked: 1,
        speakerLockSource: 'user',
      }),
    ]);

    useNotesStore.getState().rejectSpeakerSuggestion(7, 11);

    expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
  });

  describe('claimSpeakerAsMe', () => {
    let profiles: Array<Record<string, unknown>>;
    let rows: Speaker[];
    const ownerProfile = {
      id: 3,
      displayName: 'Me',
      isOwner: 1,
      email: null,
      embedding: [0.6, 0.8],
      sampleCount: 1,
    };

    beforeEach(() => {
      profiles = [];
      useNotesStore.setState({
        meetingSpeakerEmbeddingsByNoteId: { 7: { SPEAKER_01: [3, 4] } },
      });
      (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('done');
      (notesRepository.getSpeakerProfiles as jest.Mock).mockImplementation(() => profiles);
      rows = [speaker({ id: 10, speakerLabel: 'SPEAKER_01' })];
      (notesRepository.getSpeakers as jest.Mock).mockImplementation(() => rows);
      // Like the repository: the claimed speaker comes back locked to the new profile.
      (notesRepository.createOwnerProfileForSpeaker as jest.Mock).mockImplementation(
        (speakerId: number, _input: unknown, patch: Partial<Speaker>) => {
          profiles = [ownerProfile];
          rows = rows.map((row) =>
            row.id === speakerId ? { ...row, ...patch, profileId: ownerProfile.id } : row,
          );
          return ownerProfile;
        },
      );
    });

    it('creates your profile and links the speaker in a single atomic write', () => {
      useNotesStore.getState().claimSpeakerAsMe(7, 10);

      expect(notesRepository.createOwnerProfileForSpeaker).toHaveBeenCalledWith(
        10,
        {
          displayName: 'Me',
          // Stored normalized, like a guided-read sample.
          embedding: [0.6, 0.8],
          sampleCount: 1,
          consentAt: expect.any(String),
        },
        {
          displayName: 'Me',
          speakerStatus: 'locked',
          speakerLocked: 1,
          speakerLockSource: 'user',
        },
      );
      expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
      expect(useNotesStore.getState().voiceProfiles).toEqual([ownerProfile]);
      expect(useNotesStore.getState().transcriptRevision).toBe(1);
    });

    it('labels another speaker in the same meeting who has your voice', () => {
      useNotesStore.setState({
        meetingSpeakerEmbeddingsByNoteId: { 7: { SPEAKER_01: [3, 4], SPEAKER_02: [3, 4] } },
      });
      rows = [
        speaker({ id: 10, speakerLabel: 'SPEAKER_01' }),
        speaker({ id: 11, speakerLabel: 'SPEAKER_02', sortOrder: 1 }),
      ];

      useNotesStore.getState().claimSpeakerAsMe(7, 10);

      expect(notesRepository.updateSpeaker).toHaveBeenCalledTimes(1);
      expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(
        11,
        expect.objectContaining({ displayName: 'Me', profileId: 3 }),
      );
    });

    it("leaves a speaker linked to someone else's profile, or a rejected suggestion, alone", () => {
      const bob = { id: 4, displayName: 'Bob', isOwner: 0, email: null, embedding: [0, 1] };
      profiles = [bob];
      useNotesStore.setState({
        meetingSpeakerEmbeddingsByNoteId: {
          7: { SPEAKER_01: [3, 4], SPEAKER_02: [3, 4], SPEAKER_03: [0, 1] },
        },
      });
      rows = [
        speaker({ id: 10, speakerLabel: 'SPEAKER_01' }),
        // Auto-labelled Bob, though the voice matches yours.
        speaker({
          id: 11,
          speakerLabel: 'SPEAKER_02',
          sortOrder: 1,
          displayName: 'Bob',
          profileId: 4,
          speakerStatus: 'confirmed',
        }),
        // You rejected "Bob?" here; claiming must not suggest Bob again.
        speaker({ id: 12, speakerLabel: 'SPEAKER_03', sortOrder: 2 }),
      ];
      (notesRepository.createOwnerProfileForSpeaker as jest.Mock).mockImplementation(
        (speakerId: number, _input: unknown, patch: Partial<Speaker>) => {
          profiles = [bob, ownerProfile];
          rows = rows.map((row) =>
            row.id === speakerId ? { ...row, ...patch, profileId: ownerProfile.id } : row,
          );
          return ownerProfile;
        },
      );

      useNotesStore.getState().claimSpeakerAsMe(7, 10);

      expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
    });

    it('keeps the claim when labelling the rest of the meeting fails', () => {
      const failure = new Error('disk full');
      (notesRepository.updateSpeaker as jest.Mock).mockImplementationOnce(() => {
        throw failure;
      });
      useNotesStore.setState({
        meetingSpeakerEmbeddingsByNoteId: { 7: { SPEAKER_01: [3, 4], SPEAKER_02: [3, 4] } },
      });
      rows = [
        speaker({ id: 10, speakerLabel: 'SPEAKER_01' }),
        speaker({ id: 11, speakerLabel: 'SPEAKER_02', sortOrder: 1 }),
      ];

      expect(() => useNotesStore.getState().claimSpeakerAsMe(7, 10)).not.toThrow();

      expect(useNotesStore.getState().voiceProfiles).toEqual([ownerProfile]);
      expect(Sentry.captureException).toHaveBeenCalledWith(failure, expect.anything());
    });

    it('refuses without writing when you already have a profile', () => {
      profiles = [{ id: 1, isOwner: 1 }];

      expect(() => useNotesStore.getState().claimSpeakerAsMe(7, 10)).toThrow(
        SpeakerProfileOwnerAlreadyExistsError,
      );
      expect(notesRepository.createOwnerProfileForSpeaker).not.toHaveBeenCalled();
    });

    it('refuses without writing while the meeting is being processed again', () => {
      (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('diarizing');

      expect(() => useNotesStore.getState().claimSpeakerAsMe(7, 10)).toThrow();
      expect(notesRepository.createOwnerProfileForSpeaker).not.toHaveBeenCalled();
    });

    it.each([
      ['gone', {}],
      ['unusable', { 7: { SPEAKER_01: [0, 0] } }],
    ])('refuses without writing when the meeting sample is %s', (_label, embeddings) => {
      useNotesStore.setState({ meetingSpeakerEmbeddingsByNoteId: embeddings });

      expect(() => useNotesStore.getState().claimSpeakerAsMe(7, 10)).toThrow();
      expect(notesRepository.createOwnerProfileForSpeaker).not.toHaveBeenCalled();
    });

    it('refuses when the speaker is not on the note', () => {
      expect(() => useNotesStore.getState().claimSpeakerAsMe(7, 99)).toThrow();
      expect(notesRepository.createOwnerProfileForSpeaker).not.toHaveBeenCalled();
    });
  });

  describe('relabelMeetingSpeakers', () => {
    beforeEach(() => {
      (notesRepository.getSpeakerProfiles as jest.Mock).mockReturnValue([
        { id: 3, displayName: 'Me', isOwner: 1, email: null, embedding: [0.6, 0.8] },
      ]);
      (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
        speaker({ id: 10, speakerLabel: 'SPEAKER_01' }),
      ]);
    });

    it('labels a meeting still held in memory with a newly added voice', () => {
      useNotesStore.setState({ meetingSpeakerEmbeddingsByNoteId: { 7: { SPEAKER_01: [3, 4] } } });

      useNotesStore.getState().relabelMeetingSpeakers(7, 3);

      expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(
        10,
        expect.objectContaining({ displayName: 'Me', profileId: 3 }),
      );
      expect(useNotesStore.getState().transcriptRevision).toBe(1);
    });

    it('does nothing for a meeting whose samples are gone', () => {
      useNotesStore.setState({ meetingSpeakerEmbeddingsByNoteId: {} });

      useNotesStore.getState().relabelMeetingSpeakers(7, 3);

      expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
      expect(useNotesStore.getState().transcriptRevision).toBe(0);
    });

    it('writes nothing when the speaker already has the new label', () => {
      useNotesStore.setState({ meetingSpeakerEmbeddingsByNoteId: { 7: { SPEAKER_01: [3, 4] } } });
      (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
        speaker({
          id: 10,
          speakerLabel: 'SPEAKER_01',
          displayName: 'Me',
          profileId: 3,
          speakerStatus: 'confirmed',
        }),
      ]);

      useNotesStore.getState().relabelMeetingSpeakers(7, 3);

      expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
      expect(useNotesStore.getState().transcriptRevision).toBe(0);
    });
  });
});

it('does not open a synced source_file that is not the recording owned by this note', async () => {
  const mockRepository = jest.mocked(notesRepository);
  mockRepository.getNoteById.mockReturnValue({
    id: 7,
    sourceFile: 'file:///app/documents/SQLite/app.db',
  } as NonNullable<ReturnType<typeof notesRepository.getNoteById>>);
  await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toThrow(
    'Original audio',
  );
  expect(mockProcessMeeting).not.toHaveBeenCalled();
});

it('retains remote deletion retry identifiers when making a note private fails offline', async () => {
  const { deleteNote } = jest.requireMock('@/data/remote/notesApi');
  const mockRepository = jest.mocked(notesRepository);
  mockRepository.getNoteById.mockReturnValue({
    id: 1,
    remoteId: 'remote',
    clientNoteId: 'client',
    isPrivate: 1,
  } as NonNullable<ReturnType<typeof notesRepository.getNoteById>>);
  deleteNote.mockRejectedValueOnce(new Error('offline'));
  await expect(useNotesStore.getState().setNotePrivacy(1, true)).rejects.toThrow('offline');
  expect(notesRepository.clearNoteRemoteId).not.toHaveBeenCalled();
  expect(notesRepository.clearNoteClientId).not.toHaveBeenCalled();
});

describe('Android private meeting recovery ownership', () => {
  const originalPlatform = Platform.OS;
  beforeEach(() => {
    Platform.OS = 'android';
    useNotesStore = useAndroidNotesStore;
    mockProcessingModeState.activeMode = 'private';
    mockAuthState.user = { id: 'owner-a', email: 'test@example.invalid', emailVerified: true };
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      noteType: 'meeting',
      isPrivate: 1,
      title: 'Saved meeting',
      content: 'Original notes',
      sourceFile: 'file:///app/documents/meeting-7.wav',
      expectedSpeakerCount: 2,
    });
  });
  afterEach(() => {
    Platform.OS = originalPlatform;
    mockAuthListeners.clear();
    mockModeListeners.clear();
  });

  it.each(['private', 'cloud'] as const)(
    'retries private audio locally while the current mode is %s, without requiring sign-in',
    async (mode) => {
      mockProcessingModeState.activeMode = mode;
      mockAuthState.user = null;
      await useNotesStore.getState().retryMeetingTranscription(7);
      expect(mockProcessMeeting).toHaveBeenCalled();
      expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(7, {
        sourceFile: 'file:///app/documents/meeting-7.wav',
      });
      expect(ReasoningService.processText).not.toHaveBeenCalled();
    },
  );

  it.each(['account', 'account-return', 'mode'] as const)(
    'drops the result after a %s change',
    async (change) => {
      let finish!: (value: { speakerEmbeddingsByLabel: Record<string, number[]> }) => void;
      mockProcessMeeting.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const pending = useNotesStore
        .getState()
        .runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);
      const rejected = pending.catch((error: unknown) => error);
      if (change === 'mode') {
        mockProcessingModeState.activeMode = 'cloud';
        mockModeListeners.forEach((fn) => fn(mockProcessingModeState));
      } else {
        const owner = mockAuthState.user;
        mockAuthState.user = { id: 'owner-b', email: 'other@example.invalid', emailVerified: true };
        mockAuthListeners.forEach((fn) => fn());
        if (change === 'account-return') {
          mockAuthState.user = owner;
          mockAuthListeners.forEach((fn) => fn());
        }
      }
      finish({ speakerEmbeddingsByLabel: { speaker_0: [1, 0] } });
      expect(await rejected).toBeInstanceOf(Error);
      expect(useNotesStore.getState().meetingSpeakerEmbeddingsByNoteId[7]).toBeUndefined();
      expect(notesRepository.updateNote).not.toHaveBeenCalled();
      expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
      expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
      // A note of an account that left waits for that account to show Try again.
      expect(mockAuthListeners.size).toBe(change === 'account' ? 1 : 0);
      expect(mockModeListeners.size).toBe(0);
    },
  );
  it.each(['mode', 'account'] as const)(
    'leaves the note on Try again, never Transcribing, when a %s change stops it',
    async (change) => {
      (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('transcribing');
      let finish!: (value: { speakerEmbeddingsByLabel: Record<string, number[]> }) => void;
      mockProcessMeeting.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const owner = mockAuthState.user;
      const rejected = useNotesStore
        .getState()
        .runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2)
        .catch((error: unknown) => error);
      if (change === 'mode') {
        mockProcessingModeState.activeMode = 'cloud';
        mockModeListeners.forEach((fn) => fn(mockProcessingModeState));
      } else {
        mockAuthState.user = null;
        mockAuthListeners.forEach((fn) => fn());
      }
      finish({ speakerEmbeddingsByLabel: {} });
      expect(await rejected).toBeInstanceOf(Error);
      if (change === 'account') {
        // Not while someone else is signed in: when the owner comes back.
        expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalledWith(7, 'failed');
        mockAuthState.user = owner;
        mockAuthListeners.forEach((fn) => fn());
      }
      expect(notesRepository.setTranscriptionStatus).toHaveBeenLastCalledWith(7, 'failed');
    },
  );
  it('preserves the saved source and marks an explicitly cancelled job retryable', async () => {
    const controller = new AbortController();
    let finish!: (value: { speakerEmbeddingsByLabel: Record<string, number[]> }) => void;
    mockProcessMeeting.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('diarizing');
    const pending = useNotesStore
      .getState()
      .runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2, {
        signal: controller.signal,
      });
    const rejected = pending.catch((error: unknown) => error);
    controller.abort();
    finish({ speakerEmbeddingsByLabel: {} });
    expect(await rejected).toBeInstanceOf(Error);
    expect(notesRepository.setTranscriptionStatus).toHaveBeenLastCalledWith(7, 'failed');
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledTimes(1);
    expect(notesRepository.updateNote).not.toHaveBeenCalled();
  });

  it('does not save a title generated after the account changes', async () => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      segment('A real meeting transcript'),
    ]);
    jest.spyOn(localReasoning, 'shouldUseLocalReasoning').mockResolvedValue(true);
    let finish!: (title: string) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    mockGenerateNoteTitle.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = useNotesStore
      .getState()
      .runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);
    const rejected = pending.catch((error: unknown) => error);
    await ready;
    mockAuthState.user = null;
    mockAuthListeners.forEach((fn) => fn());
    finish('Late title');
    expect(await rejected).toBeInstanceOf(Error);
    expect(notesRepository.updateNote).not.toHaveBeenCalled();
  });

  it('is ready for a meeting on the phone once a meeting model is, whatever dictation uses', async () => {
    mockSelectedMeetingSpeech.mockReturnValue('moonshine-small');
    mockMeetingSpeechModel.mockResolvedValueOnce(null);
    await expect(useNotesStore.getState().isLocalAsrModelReady()).resolves.toBe(false);
    mockMeetingSpeechModel.mockResolvedValueOnce('parakeet-v3');
    await expect(useNotesStore.getState().isLocalAsrModelReady()).resolves.toBe(true);
  });
  it('does not save a generated summary after a mode change', async () => {
    mockConfigState.config.inference = { notes: { mode: 'local' } };
    (notesRepository.getActions as jest.Mock).mockReturnValue([
      { id: 1, name: 'Generate Notes', prompt: 'Transform this meeting.', isDefault: 1 },
    ]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      segment('A real meeting transcript'),
    ]);
    jest
      .spyOn(localReasoning, 'getLocalReasoningReadiness')
      .mockResolvedValue({ status: 'ready', tokenCounting: false });
    let finish!: (text: string) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    (generateLocalMeetingNotes as jest.Mock).mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = useNotesStore
      .getState()
      .runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);
    const rejected = pending.catch((error: unknown) => error);
    await ready;
    mockProcessingModeState.activeMode = 'cloud';
    mockModeListeners.forEach((fn) => fn(mockProcessingModeState));
    finish('Late summary');
    expect(await rejected).toBeInstanceOf(Error);
    expect(notesRepository.updateNote).not.toHaveBeenCalled();
    expect(ReasoningService.processText).not.toHaveBeenCalled();
  });
  it('drops a job whose note privacy changed while it was processing', async () => {
    let finish!: (value: { speakerEmbeddingsByLabel: Record<string, number[]> }) => void;
    mockProcessMeeting.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = useNotesStore
      .getState()
      .runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);
    const rejected = pending.catch((error: unknown) => error);
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      noteType: 'meeting',
      isPrivate: 0,
      content: 'Changed privacy',
    });
    finish({ speakerEmbeddingsByLabel: {} });
    expect(await rejected).toBeInstanceOf(Error);
    expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
    expect(notesRepository.updateNote).not.toHaveBeenCalled();
    expect(ReasoningService.processText).not.toHaveBeenCalled();
  });
});

describe('Android Cloud meeting ownership', () => {
  const originalPlatform = Platform.OS;
  beforeEach(() => {
    const savedState = new Map<string, string>();
    (notesRepository.getSyncState as jest.Mock).mockImplementation(
      (key: string) => savedState.get(key) ?? null,
    );
    (notesRepository.setSyncState as jest.Mock).mockImplementation((key: string, value: string) => {
      savedState.set(key, value);
    });
    Platform.OS = 'android';
    useNotesStore = useAndroidNotesStore;
    mockAuthState.user = signedInUser;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      noteType: 'meeting',
      isPrivate: 0,
      title: 'Saved meeting',
      content: '',
      sourceFile: 'file:///app/documents/meeting-7.wav',
    });
    let status = 'failed';
    (notesRepository.getTranscriptionStatus as jest.Mock).mockImplementation(() => status);
    (notesRepository.setTranscriptionStatus as jest.Mock).mockImplementation((_id, next) => {
      status = next;
    });
  });
  afterEach(() => {
    Platform.OS = originalPlatform;
    mockAuthListeners.clear();
    mockModeListeners.clear();
  });

  it('reuses a persisted usage identity when a saved Cloud meeting fails and is retried', async () => {
    const failure = new Error('Connection lost after processing the first chunk');
    mockCloudTranscribe.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);

    await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toBe(failure);
    await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toBe(failure);

    const firstId = mockCloudTranscribe.mock.calls[0][0].clientTranscriptionId;
    expect(firstId).toEqual(expect.any(String));
    expect(firstId).not.toBe('');
    expect(mockCloudTranscribe.mock.calls[1][0].clientTranscriptionId).toBe(firstId);
    expect(notesRepository.setSyncState).toHaveBeenCalledWith(expect.any(String), firstId);
    expect(notesRepository.getTranscriptionStatus(7)).toBe('failed');
  });

  it('uses the current finalizer after an asynchronous Android retry upload', async () => {
    let finish!: (value: { text: string; duration: number }) => void;
    mockCloudTranscribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const original = useNotesStore.getState().finalizeCloudMeeting;
    const finalize = jest.fn().mockResolvedValue(undefined);
    const pending = useNotesStore.getState().retryMeetingTranscription(7);
    useNotesStore.setState({ finalizeCloudMeeting: finalize });
    try {
      finish({ text: 'Saved speech', duration: 1 });
      await pending;
      expect(finalize).toHaveBeenCalledWith(
        7,
        [{ itemId: 'recovered-7-0', text: 'Saved speech', startMs: 0, endMs: 1000 }],
        1,
      );
    } finally {
      useNotesStore.setState({ finalizeCloudMeeting: original });
    }
  });

  it('does not upload if its retry identity cannot be saved', async () => {
    const storageFailure = new Error('Database is full');
    (notesRepository.setSyncState as jest.Mock).mockImplementationOnce(() => {
      throw storageFailure;
    });
    await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toBe(
      storageFailure,
    );
    expect(mockCloudTranscribe).not.toHaveBeenCalled();
    expect(notesRepository.getTranscriptionStatus(7)).toBe('failed');
  });

  it('declares meeting purpose on a recovered Cloud recording and preserves a policy refusal', async () => {
    const refusal = Object.assign(
      new Error('Meeting recording is disabled by your organization.'),
      {
        status: 403,
        code: 'POLICY_MEETING_RECORDING_DISABLED',
      },
    );
    mockCloudTranscribe.mockRejectedValueOnce(refusal);
    await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toBe(refusal);
    expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
    expect(mockCloudTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'meeting',
        requestContext: 'file',
        audioUri: 'file:///app/documents/meeting-7.wav',
      }),
    );
    expect(notesRepository.getTranscriptionStatus(7)).toBe('failed');
    expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'aborts a retry and restores Retry only for its returning owner (returnBeforeSettle=%s)',
    async (returns) => {
      const note = notesRepository.getNoteById(7)!;
      const ownerNote = { ...note, clientNoteId: 'owner-note', ownerUserId: signedInUser.id };
      const otherNote = { ...note, clientNoteId: 'other-note', ownerUserId: 'other-account' };
      const notesByAccount = new Map([
        [signedInUser.id, ownerNote],
        ['other-account', otherNote],
      ]);
      const statuses = new Map([
        [signedInUser.id, 'failed'],
        ['other-account', 'done'],
      ]);
      (notesRepository.getNoteById as jest.Mock).mockImplementation(
        () => notesByAccount.get(mockAuthState.user?.id ?? '') ?? null,
      );
      (notesRepository.getTranscriptionStatus as jest.Mock).mockImplementation(() =>
        statuses.get(mockAuthState.user?.id ?? ''),
      );
      (notesRepository.setTranscriptionStatus as jest.Mock).mockImplementation(
        (_id: number, status: string) => statuses.set(mockAuthState.user?.id ?? '', status),
      );
      let finish!: (value: { text: string; duration: number }) => void;
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      mockCloudTranscribe.mockImplementationOnce(() => {
        started();
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      const pending = useNotesStore.getState().retryMeetingTranscription(7);
      const rejected = pending.catch((error: unknown) => error);
      await ready;
      const uploadSignal = mockCloudTranscribe.mock.calls[0][0].signal as AbortSignal | undefined;
      const wasAbortedBeforeSwitch = uploadSignal?.aborted;
      mockAuthState.user = { ...signedInUser, id: 'other-account' };
      mockAuthListeners.forEach((fn) => fn());
      if (returns) {
        mockAuthState.user = signedInUser;
        mockAuthListeners.forEach((fn) => fn());
      }
      (notesRepository.setTranscriptionStatus as jest.Mock).mockClear();
      finish({ text: 'Late private transcript', duration: 4 });
      expect(await rejected).toBeInstanceOf(Error);
      expect(wasAbortedBeforeSwitch).toBe(false);
      expect(uploadSignal?.aborted).toBe(true);
      expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
      expect(statuses.get('other-account')).toBe('done');
      if (!returns) {
        expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
        expect(statuses.get(signedInUser.id)).toBe('transcribing');
        mockAuthState.user = signedInUser;
        mockAuthListeners.forEach((fn) => fn());
      }
      expect(statuses.get(signedInUser.id)).toBe('failed');
      expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledTimes(1);
      expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledWith(7, 'failed');
      expect(notesRepository.updateNote).not.toHaveBeenCalled();
      expect(mockAuthListeners.size).toBe(0);
      const firstId = mockCloudTranscribe.mock.calls[0][0].clientTranscriptionId;
      const failure = new Error('Second attempt refused');
      mockCloudTranscribe.mockRejectedValueOnce(failure);
      await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toBe(failure);
      expect(mockCloudTranscribe.mock.calls[1][0].clientTranscriptionId).toBe(firstId);
      expect(notesRepository.setSyncState).toHaveBeenCalledTimes(1);
      expect(ownerNote.sourceFile).toBe(note.sourceFile);
      expect(statuses.get('other-account')).toBe('done');
    },
  );

  it('does not let an old account-cancelled upload fail a newer Cloud retry', async () => {
    const uploads: ((value: { text: string; duration: number }) => void)[] = [];
    mockCloudTranscribe.mockImplementation(() => new Promise((resolve) => uploads.push(resolve)));
    const old = useNotesStore
      .getState()
      .retryMeetingTranscription(7)
      .catch((error) => error);
    mockAuthState.user = { ...signedInUser, id: 'other-account' };
    mockAuthListeners.forEach((fn) => fn());
    mockAuthState.user = signedInUser;
    mockAuthListeners.forEach((fn) => fn());
    useNotesStore.getState().transitionStatus(7, 'failed');
    const newer = useNotesStore.getState().retryMeetingTranscription(7);
    uploads[0]({ text: 'Stale transcript', duration: 4 });
    const oldResult = await old;
    const statusWhileNewerRuns = notesRepository.getTranscriptionStatus(7);
    uploads[1]({ text: 'Current transcript', duration: 5 });
    await newer;
    expect(oldResult).toBeInstanceOf(Error);
    expect(statusWhileNewerRuns).toBe('transcribing');
    expect(notesRepository.getTranscriptionStatus(7)).toBe('done');
    expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
    expect(mockAuthListeners.size).toBe(0);
  });

  it('does not let an old mode-cancelled upload fail a newer Local retry', async () => {
    let finishOld!: (value: { text: string; duration: number }) => void;
    mockCloudTranscribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    const old = useNotesStore
      .getState()
      .retryMeetingTranscription(7)
      .catch((error) => error);
    mockProcessingModeState.activeMode = 'private';
    mockModeListeners.forEach((fn) => fn(mockProcessingModeState));
    // Meetings are now set to run on the phone, so the newer retry runs locally.
    mockMeetingOnDevice = true;
    useNotesStore.getState().transitionStatus(7, 'failed');
    const original = useNotesStore.getState().runMeetingPipeline;
    let finishLocal!: () => void;
    const local = jest.fn(async (noteId: number) => {
      useNotesStore.getState().transitionStatus(noteId, 'transcribing');
      await new Promise<void>((resolve) => {
        finishLocal = resolve;
      });
      useNotesStore.getState().transitionStatus(noteId, 'done');
    });
    useNotesStore.setState({ runMeetingPipeline: local });
    try {
      const newer = useNotesStore.getState().retryMeetingTranscription(7);
      finishOld({ text: 'Stale Cloud transcript', duration: 4 });
      const oldResult = await old;
      const statusWhileLocalRuns = notesRepository.getTranscriptionStatus(7);
      finishLocal();
      await newer;
      expect(oldResult).toBeInstanceOf(Error);
      expect(local).toHaveBeenCalledWith(7, 'file:///app/documents/meeting-7.wav', undefined);
      expect(statusWhileLocalRuns).toBe('transcribing');
      expect(notesRepository.getTranscriptionStatus(7)).toBe('done');
      expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
      expect(mockAuthListeners.size).toBe(0);
    } finally {
      useNotesStore.setState({ runMeetingPipeline: original });
      mockMeetingOnDevice = false;
    }
  });

  it('keeps retry attempts separate for equal note IDs in different accounts', async () => {
    const note = notesRepository.getNoteById(7)!;
    const notes = new Map([
      [signedInUser.id, { ...note, clientNoteId: 'owner-note', ownerUserId: signedInUser.id }],
      ['other-account', { ...note, clientNoteId: 'other-note', ownerUserId: 'other-account' }],
    ]);
    const statuses = new Map([
      [signedInUser.id, 'failed'],
      ['other-account', 'failed'],
    ]);
    (notesRepository.getNoteById as jest.Mock).mockImplementation(
      () => notes.get(mockAuthState.user?.id ?? '') ?? null,
    );
    (notesRepository.getTranscriptionStatus as jest.Mock).mockImplementation(() =>
      statuses.get(mockAuthState.user?.id ?? ''),
    );
    (notesRepository.setTranscriptionStatus as jest.Mock).mockImplementation(
      (_id: number, status: string) => statuses.set(mockAuthState.user?.id ?? '', status),
    );
    let finishOld!: (value: { text: string; duration: number }) => void;
    mockCloudTranscribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    const old = useNotesStore
      .getState()
      .retryMeetingTranscription(7)
      .catch((error) => error);
    mockAuthState.user = { ...signedInUser, id: 'other-account' };
    mockAuthListeners.forEach((fn) => fn());
    const refusal = new Error('Other account request refused');
    mockCloudTranscribe.mockRejectedValueOnce(refusal);
    await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toBe(refusal);
    finishOld({ text: 'Stale owner transcript', duration: 4 });
    expect(await old).toBeInstanceOf(Error);
    expect(statuses.get(signedInUser.id)).toBe('transcribing');
    mockAuthState.user = signedInUser;
    mockAuthListeners.forEach((fn) => fn());
    expect(statuses.get(signedInUser.id)).toBe('failed');
    expect(statuses.get('other-account')).toBe('failed');
    expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
    expect(mockAuthListeners.size).toBe(0);
  });

  it('does not save a Cloud title after switching away and back', async () => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('transcribing');
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Saved transcript')]);
    let finish!: (title: string) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    mockGenerateNoteTitle.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = useNotesStore.getState().finalizeCloudMeeting(
      7,
      [
        {
          itemId: 'spoken',
          text: 'Saved transcript',
          startMs: 0,
          endMs: 1000,
        },
      ],
      1,
    );
    const rejected = pending.catch((error: unknown) => error);
    await ready;
    mockAuthState.user = null;
    mockAuthListeners.forEach((fn) => fn());
    mockAuthState.user = signedInUser;
    mockAuthListeners.forEach((fn) => fn());
    finish('Late title');
    expect(await rejected).toBeInstanceOf(Error);
    expect(notesRepository.updateNote).not.toHaveBeenCalled();
    expect(mockAuthListeners.size).toBe(0);
  });
});

describe('Android On device meeting: Note formatting decides the title and summary', () => {
  const originalPlatform = Platform.OS;
  const textModel =
    require('@/android/LocalTextModel') as typeof import('@/android/LocalTextModel');
  const setPhoneModel = (status: 'ready' | 'modelNotReady') =>
    jest
      .spyOn(textModel, 'androidTextReadiness')
      .mockResolvedValue({ status, contextSize: 4096, tokenCounting: false });
  const keyNotes = { notes: { mode: 'providers' } } as never;
  const phoneNotes = { notes: { mode: 'local' } } as never;

  beforeEach(() => {
    Platform.OS = 'android';
    useNotesStore = useAndroidNotesStore;
    // Meeting recording On device: it decides only where the meeting is transcribed.
    mockMeetingOnDevice = true;
    mockAuthState.user = signedInUser;
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      noteType: 'meeting',
      deletedAt: null,
      isPrivate: 0,
    });
    (notesRepository.getActions as jest.Mock).mockReturnValue([
      { id: 1, name: 'Generate Notes', prompt: 'Transform this meeting.', isDefault: 1 },
    ]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Discuss launch risks.')]);
  });
  afterEach(() => {
    Platform.OS = originalPlatform;
    mockMeetingOnDevice = false;
    jest.restoreAllMocks();
  });

  it('writes the title and summary through the Note formatting key', async () => {
    mockConfigState.config.inference = keyNotes;
    setPhoneModel('modelNotReady');

    await expect(useNotesStore.getState().willSummarizeMeeting(7)).resolves.toBe(true);
    await useNotesStore.getState().runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);

    expect(mockGenerateNoteTitle).toHaveBeenCalledWith('Discuss launch risks.', {
      isPrivateNote: false,
      allowCloudFallback: true,
    });
    expect(ReasoningService.processText).toHaveBeenCalledWith(
      expect.objectContaining({ inferenceScope: 'notes' }),
    );
    expect(generateLocalMeetingNotes).not.toHaveBeenCalled();
  });

  it('writes them with the phone text model when Note formatting is On device', async () => {
    mockConfigState.config.inference = phoneNotes;
    setPhoneModel('ready');
    (generateLocalMeetingNotes as jest.Mock).mockResolvedValueOnce('Phone summary');

    await expect(useNotesStore.getState().willSummarizeMeeting(7)).resolves.toBe(true);
    await useNotesStore.getState().runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);

    expect(mockGenerateNoteTitle).toHaveBeenCalledWith('Discuss launch risks.', {
      isPrivateNote: false,
      allowCloudFallback: false,
    });
    expect(generateLocalMeetingNotes).toHaveBeenCalledWith(7, expect.anything());
    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(notesRepository.updateNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: 'Phone summary' }),
    );
  });

  it.each([
    ['fails to give its notes as JSON', () => Promise.reject(new Error('JSON Parse error: <'))],
    ['gives empty notes', () => Promise.resolve('')],
  ])(
    'falls back to the plain prompt on the phone when the text model %s',
    async (_case, structured) => {
      mockConfigState.config.inference = phoneNotes;
      setPhoneModel('ready');
      (generateLocalMeetingNotes as jest.Mock).mockImplementationOnce(structured);
      (ReasoningService.processText as jest.Mock).mockResolvedValueOnce({
        text: 'Plain phone summary',
        model: 'qwen-small',
      });

      await useNotesStore
        .getState()
        .runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);

      expect(ReasoningService.processText).toHaveBeenCalledTimes(1);
      expect(ReasoningService.processText).toHaveBeenCalledWith(
        expect.objectContaining({
          inferenceScope: 'notes',
          routing: expect.objectContaining({ isPrivateNote: true, allowCloudFallback: false }),
        }),
      );
      expect(notesRepository.updateNote).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ enhancedContent: 'Plain phone summary' }),
      );
    },
  );

  it('keeps the first words as the title and writes no summary with no text model', async () => {
    mockConfigState.config.inference = phoneNotes;
    setPhoneModel('modelNotReady');

    await expect(useNotesStore.getState().willSummarizeMeeting(7)).resolves.toBe(false);
    await useNotesStore.getState().runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);

    expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
    expect(mockDeriveLocalTitle).toHaveBeenCalledWith('Discuss launch risks.');
    expect(notesRepository.updateNote).toHaveBeenCalledWith(7, { title: 'Local fallback title' });
    expect(generateLocalMeetingNotes).not.toHaveBeenCalled();
    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(mockPromptLocalReasoningFallback).not.toHaveBeenCalled();
  });

  it('falls back to the first words when the phone model fails to title it', async () => {
    mockConfigState.config.inference = phoneNotes;
    setPhoneModel('ready');
    mockGenerateNoteTitle.mockRejectedValueOnce(new Error('model crashed'));
    (generateLocalMeetingNotes as jest.Mock).mockResolvedValueOnce('');

    await useNotesStore.getState().runMeetingPipeline(7, 'file:///app/documents/meeting-7.wav', 2);

    expect(notesRepository.updateNote).toHaveBeenCalledWith(7, { title: 'Local fallback title' });
  });

  describe('writeMeetingSummaryOnPhone (after Download model)', () => {
    beforeEach(() => {
      mockConfigState.config.inference = phoneNotes;
      setPhoneModel('ready');
      (generateLocalMeetingNotes as jest.Mock).mockResolvedValue('Phone summary');
    });

    it('replaces the first-words title and writes the summary on the phone', async () => {
      (notesRepository.getNoteById as jest.Mock).mockReturnValue({
        id: 7,
        title: 'Local fallback title',
        noteType: 'meeting',
        deletedAt: null,
        isPrivate: 0,
      });

      await useNotesStore.getState().writeMeetingSummaryOnPhone(7);

      expect(notesRepository.updateNote).toHaveBeenCalledWith(7, {
        title: 'Generated meeting title',
      });
      expect(notesRepository.updateNote).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ enhancedContent: 'Phone summary' }),
      );
      expect(ReasoningService.processText).not.toHaveBeenCalled();
    });

    it('keeps a title the user typed', async () => {
      (notesRepository.getNoteById as jest.Mock).mockReturnValue({
        id: 7,
        title: 'Launch sync with Daniel',
        noteType: 'meeting',
        deletedAt: null,
        isPrivate: 0,
      });

      await useNotesStore.getState().writeMeetingSummaryOnPhone(7);

      expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
      expect(notesRepository.updateNote).not.toHaveBeenCalledWith(7, {
        title: expect.any(String),
      });
      expect(generateLocalMeetingNotes).toHaveBeenCalled();
    });
  });
});
