const mockDeleteAsync = jest.fn(
  async (_uri: string, _options?: object): Promise<void> => undefined,
);
const mockGetInfoAsync = jest.fn(
  async (_uri: string): Promise<{ exists: boolean; size?: number }> => ({ exists: false }),
);
const mockWriteAsStringAsync = jest.fn(
  async (_uri: string, _content: string): Promise<void> => undefined,
);
const mockReadAsStringAsync = jest.fn(async (_uri: string): Promise<string> => '');
const mockCloudTranscribe = jest.fn();
const mockExtractWavRange = jest.fn();
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/documents/',
  cacheDirectory: 'file:///app/cache/',
  deleteAsync: (uri: string, options?: object) => mockDeleteAsync(uri, options),
  getInfoAsync: (uri: string) => mockGetInfoAsync(uri),
  writeAsStringAsync: (uri: string, content: string) => mockWriteAsStringAsync(uri, content),
  readAsStringAsync: (uri: string) => mockReadAsStringAsync(uri),
}));
const mockNetworkState = jest.fn(
  async (): Promise<{ isConnected: boolean }> => ({
    isConnected: true,
  }),
);
jest.mock('expo-network', () => ({
  getNetworkStateAsync: () => mockNetworkState(),
}));
jest.mock('@/services/transcription/TranscriptionService', () => ({
  TranscriptionService: { transcribe: (...args: unknown[]) => mockCloudTranscribe(...args) },
}));
jest.mock('@/lib/notes/wavRange', () => ({
  ...jest.requireActual('@/lib/notes/wavRange'),
  extractWavRange: (...args: unknown[]) => mockExtractWavRange(...args),
}));
jest.mock('@/lib/permissions', () => ({
  isNoSpeechError: (error: unknown) => error instanceof Error && /no speech/i.test(error.message),
}));
const mockProcessMeeting = jest.fn();
const mockGetDiarizer = jest.fn();
const mockLocalTranscribe = jest.fn();
const mockLocalCleanup = jest.fn(async () => undefined);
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
const mockProcessingModeState: { activeMode: 'cloud' | 'private' } = {
  activeMode: 'cloud',
};

jest.mock('@sentry/react-native', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@/data/remote/notesApi', () => ({
  deleteNote: jest.fn(),
}));
jest.mock('@/lib/uuid', () => ({
  randomUUID: () => 'test-uuid',
}));
jest.mock('@/lib/dictationHints', () => ({
  buildDictationHintTiers: jest.fn(() => [[], [], []]),
}));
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
    setSummaryStatus: jest.fn(),
    resolveConflictKeepBoth: jest.fn(),
    resolveConflictUseServer: jest.fn(),
    getSegments: jest.fn(() => []),
    replaceSegments: jest.fn(),
    appendSegments: jest.fn(),
    getSpeakers: jest.fn(() => []),
    upsertSpeakers: jest.fn(),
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
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => mockProcessingModeState },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => mockAuthState, subscribe: () => () => {} },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => mockConfigState, subscribe: () => () => {} },
}));
jest.mock('@/utils/generateTitle', () => ({
  generateNoteTitle: mockGenerateNoteTitle,
  deriveLocalTitle: mockDeriveLocalTitle,
}));
jest.mock('@/lib/localReasoningFallback', () => ({
  promptLocalReasoningFallback: (...args: unknown[]) => mockPromptLocalReasoningFallback(...args),
}));
jest.mock('@/lib/appsflyer', () => ({
  logTranscriptionCompleted: (...args: unknown[]) => mockLogTranscriptionCompleted(...args),
}));
jest.mock('@/services/reasoning/ReasoningService', () => ({
  ReasoningService: {
    processText: jest.fn(),
  },
}));
jest.mock('@/lib/notes/localMeetingNotes', () => ({
  generateLocalMeetingNotes: jest.fn(),
}));
jest.mock('@/services/diarization/DiarizationService', () => ({
  ...jest.requireActual('@/services/diarization/DiarizationService'),
  processMeeting: mockProcessMeeting,
}));
jest.mock('@/lib/diarization/getDiarizer', () => ({
  getDiarizer: mockGetDiarizer,
}));
jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    transcribe: mockLocalTranscribe,
    cleanup: mockLocalCleanup,
    isAvailable: jest.fn(() => true),
    isReadyForLanguage: jest.fn(async () => true),
  },
}));

import { useNotesStore } from '../useNotesStore';
import { notesRepository, spacesRepository } from '@/data';
import { ReasoningService } from '@/services/reasoning/ReasoningService';
import { generateLocalMeetingNotes } from '@/lib/notes/localMeetingNotes';
import { buildDictationHintTiers } from '@/lib/dictationHints';
import * as localReasoning from '@/lib/localReasoning';
import type { Speaker } from '@/data/types';
import { SpeakerProfileOwnerAlreadyExistsError } from '@/data/local/notesRepository';
import * as Sentry from '@sentry/react-native';
import * as meetingPostPass from '@/lib/notes/meetingPostPass';
import { captureMeetingAccount } from '@/lib/notes/meetingAccountFence';

// The pipeline and Stop return once the transcript is done. The title and summary pass they
// start is all mocked promises here, so one turn of the event loop sees it through.
const summarySettled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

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

// Long enough to summarize: a transcript under about 20 words never reaches a model.
const SPOKEN =
  'We need to ship the onboarding fix before the launch next week, and confirm the checklist is ready for the whole team.';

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
  // loadNotes/loadFolders read SQLite; stub them on the store for these unit tests.
  useNotesStore.setState({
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
    // Off unless a test turns it on, as on Android: no speaker pass.
    isAvailable: () => false,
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

describe('meeting notes from Coming up', () => {
  const unrecorded = {
    id: 11,
    noteType: 'meeting',
    transcriptionStatus: 'idle',
    deletedAt: null,
    calendarEventId: JSON.stringify({ calendarId: 'primary', eventId: 'review' }),
    spaceId: 1,
    isPrivate: 0,
  };

  it('creates a calendar meeting note without starting a recording', () => {
    const note = useNotesStore.getState().createCalendarMeetingNote({
      calendarEventId: 'calendar-event-context',
      title: 'Design review',
      participants: [],
    });

    expect(note.id).toBe(7);
    expect(notesRepository.createNote).toHaveBeenCalledWith('Design review', '', 2);
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ noteType: 'meeting' }),
    );
    expect(notesRepository.updateNoteCalendarContext).toHaveBeenCalledWith(7, {
      calendarEventId: 'calendar-event-context',
      participants: '[]',
    });
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });

  it('starts recording into an unrecorded meeting note', () => {
    const stored = { ...unrecorded };
    (notesRepository.getNoteById as jest.Mock).mockReturnValue(stored);
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('idle');

    const note = useNotesStore
      .getState()
      .beginMeetingInNote(11, { expectedSpeakerCount: 4, diarizationEnabled: false });

    expect(note).toBe(stored);
    expect(notesRepository.createNote).not.toHaveBeenCalled();
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(11, {
      diarizationEnabled: 0,
      expectedSpeakerCount: 4,
    });
    expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledWith(11, 'recording');
  });

  it('refuses a note that is gone, not a meeting, or already recorded', () => {
    const begin = (): unknown => useNotesStore.getState().beginMeetingInNote(11, {});
    (notesRepository.getNoteById as jest.Mock).mockReturnValue(null);
    expect(begin()).toBeNull();

    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 11,
      noteType: 'personal',
      deletedAt: null,
    });
    expect(begin()).toBeNull();

    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      ...unrecorded,
      transcriptionStatus: 'done',
    });
    expect(begin()).toBeNull();

    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });

  it('makes a note made in Cloud mode private when it is recorded in Private mode', () => {
    mockProcessingModeState.activeMode = 'private';
    const stored = { ...unrecorded };
    (notesRepository.getNoteById as jest.Mock).mockReturnValue(stored);
    (notesRepository.setNotePrivacy as jest.Mock).mockImplementationOnce(() => {
      stored.isPrivate = 1;
    });
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('idle');

    expect(useNotesStore.getState().beginMeetingInNote(11, {})?.isPrivate).toBe(1);

    expect(notesRepository.setNotePrivacy).toHaveBeenCalledWith(11, true);
    expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledWith(11, 'recording');
  });

  it('refuses to start if the local privacy write fails', () => {
    mockProcessingModeState.activeMode = 'private';
    (notesRepository.getNoteById as jest.Mock).mockReturnValue(unrecorded);
    (notesRepository.setNotePrivacy as jest.Mock).mockImplementationOnce(() => {
      throw new Error('SQLite busy');
    });
    expect(useNotesStore.getState().beginMeetingInNote(11, {})).toBeNull();
    expect(notesRepository.updateNoteMeta).not.toHaveBeenCalled();
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });

  it('never starts cloud recording on a private note', () => {
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({ ...unrecorded, isPrivate: 1 });
    expect(
      useNotesStore.getState().beginMeetingInNote(11, { diarizationEnabled: false }),
    ).toBeNull();
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });

  it.each([
    { ownerUserId: 'someone-else', spaceId: 3 },
    { remoteId: 'r1', ownerUserId: null, spaceId: 3 },
    { sourceFile: 'file:///recording.wav' },
    { transcript: 'saved transcript' },
    { calendarEventId: 'desktop-event-id' },
    { conflictServerNote: '{}' },
  ])('rejects an ineligible note at start (%j)', (changes) => {
    mockAuthState.user = signedInUser;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({ ...unrecorded, ...changes });
    expect(useNotesStore.getState().beginMeetingInNote(11, {})).toBeNull();
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });

  it('refuses an idle note with transcript segments added since the prompt opened', () => {
    (notesRepository.getNoteById as jest.Mock).mockReturnValue(unrecorded);
    (notesRepository.getSegments as jest.Mock).mockReturnValueOnce([{ text: 'Saved elsewhere' }]);
    expect(useNotesStore.getState().beginMeetingInNote(11, {})).toBeNull();
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();
  });

  it('refuses a team space note in Private mode and leaves a note alone in Cloud mode', () => {
    mockAuthState.user = signedInUser;
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('idle');
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      ...unrecorded,
      remoteId: 'r1',
      ownerUserId: signedInUser.id,
      spaceId: 3,
    });
    mockProcessingModeState.activeMode = 'private';
    expect(useNotesStore.getState().beginMeetingInNote(11, {})).toBeNull();
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalled();

    mockProcessingModeState.activeMode = 'cloud';
    expect(useNotesStore.getState().beginMeetingInNote(11, {})).not.toBeNull();
    expect(notesRepository.setNotePrivacy).not.toHaveBeenCalled();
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
  it('generates notes without exposing an unknown speaker label', async () => {
    mockAuthState.user = signedInUser;
    (notesRepository.getTranscriptionStatus as jest.Mock)
      .mockReturnValueOnce('recording')
      .mockReturnValueOnce('transcribing');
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
        ...segment(`Ship the onboarding fix. ${SPOKEN}`),
        speakerLabel: null,
      },
    ]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([]);

    await useNotesStore.getState().finalizeCloudMeeting(
      7,
      {
        utterances: [
          {
            itemId: 'utterance-1',
            text: `Ship the onboarding fix. ${SPOKEN}`,
            startMs: 0,
            endMs: 2000,
          },
        ],
        droppedWindows: [],
        recordingUri: null,
      },
      2,
    );
    await summarySettled();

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

  it('does not log an empty cloud meeting transcription', async () => {
    (notesRepository.getTranscriptionStatus as jest.Mock)
      .mockReturnValueOnce('recording')
      .mockReturnValueOnce('transcribing');

    await useNotesStore
      .getState()
      .finalizeCloudMeeting(7, { utterances: [], droppedWindows: [], recordingUri: null }, 0);

    expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
  });

  it('does not log when cloud meeting persistence fails', async () => {
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValueOnce('recording');
    (notesRepository.replaceSegments as jest.Mock).mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });

    await expect(
      useNotesStore.getState().finalizeCloudMeeting(
        7,
        {
          utterances: [{ itemId: 'utterance-1', text: 'Transcript', startMs: 0, endMs: 1000 }],
          droppedWindows: [],
          recordingUri: null,
        },
        1,
      ),
    ).rejects.toThrow('database unavailable');

    expect(mockLogTranscriptionCompleted).not.toHaveBeenCalled();
  });
});

describe('meeting post-pass', () => {
  const RECORDING = 'file:///app/documents/meeting-7.wav';
  let status: string;
  let note: Record<string, unknown> | null;
  const SIDECAR = 'file:///app/documents/meeting-7.backfill.json';
  let filesOnDisk: Set<string>;
  let fileContents: Map<string, string>;
  const sidecarWindows = (): unknown =>
    fileContents.has(SIDECAR) && filesOnDisk.has(SIDECAR)
      ? JSON.parse(fileContents.get(SIDECAR) ?? '').windows
      : null;

  const utterance = (text: string, startMs: number, endMs: number) => ({
    itemId: `u-${startMs}`,
    text,
    startMs,
    endMs,
  });

  const finalize = (
    result: Partial<
      Parameters<ReturnType<typeof useNotesStore.getState>['finalizeCloudMeeting']>[1]
    >,
    capturedSeconds = 3600,
    fence?: ReturnType<typeof captureMeetingAccount>,
  ): Promise<{ owedMs: number }> =>
    useNotesStore
      .getState()
      .finalizeCloudMeeting(
        7,
        { utterances: [], droppedWindows: [], recordingUri: RECORDING, ...result },
        capturedSeconds,
        { fence },
      );

  const savedTexts = (call: number): string[] =>
    (notesRepository.replaceSegments as jest.Mock).mock.calls[call][1].map(
      (row: { text: string }) => row.text,
    );

  beforeEach(() => {
    mockAuthState.user = signedInUser;
    mockNetworkState.mockResolvedValue({ isConnected: true });
    status = 'recording';
    filesOnDisk = new Set([RECORDING]);
    fileContents = new Map();
    mockWriteAsStringAsync.mockImplementation(async (uri: string, content: string) => {
      filesOnDisk.add(uri);
      fileContents.set(uri, content);
    });
    mockReadAsStringAsync.mockImplementation(async (uri: string) => fileContents.get(uri) ?? '');
    note = {
      id: 7,
      title: 'Untitled meeting',
      content: '',
      noteType: 'meeting',
      diarizationEnabled: 0,
      isPrivate: 0,
      deletedAt: null,
      sourceFile: RECORDING,
      calendarEventId: null,
      participants: null,
      enhancedContent: null,
      expectedSpeakerCount: null,
    };
    (notesRepository.getTranscriptionStatus as jest.Mock).mockImplementation(() => status);
    (notesRepository.setTranscriptionStatus as jest.Mock).mockImplementation((_id, to) => {
      status = to;
    });
    (notesRepository.getNoteById as jest.Mock).mockImplementation(() => note);
    (notesRepository.updateNoteMeta as jest.Mock).mockImplementation((_id, updates) => {
      if (note) note = { ...note, ...updates };
    });
    mockDeleteAsync.mockImplementation(async (uri: string) => {
      filesOnDisk.delete(uri);
    });
    mockGetInfoAsync.mockImplementation(async (uri: string) => ({
      exists: filesOnDisk.has(uri),
      size: 44 + 32 * 60_000,
    }));
    mockExtractWavRange.mockImplementation(
      async (_uri: string, startMs: number) => `file:///app/cache/range-${startMs}.wav`,
    );
    mockCloudTranscribe.mockImplementation(async ({ audioUri }: { audioUri: string }) => ({
      text: audioUri === RECORDING ? 'Whole recording.' : `Backfilled ${audioUri.slice(-14)}`,
      duration: 0,
      provider: 'cloud',
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    (notesRepository.getSegments as jest.Mock).mockReset().mockReturnValue([]);
    (notesRepository.updateNoteMeta as jest.Mock).mockReset();
    (notesRepository.setTranscriptionStatus as jest.Mock).mockReset();
  });

  it('writes the live transcript and the backfilled gap in time order', async () => {
    await finalize({
      utterances: [utterance('Before.', 0, 1000), utterance('After.', 200_000, 201_000)],
      droppedWindows: [{ startMs: 100_000, endMs: 190_000 }],
    });

    expect(mockExtractWavRange).toHaveBeenCalledWith(RECORDING, 100_000, 190_000);
    expect(savedTexts(0)).toEqual(['Before.', 'After.']);
    expect(savedTexts(1)).toEqual(['Before.', expect.stringContaining('Backfilled'), 'After.']);
    expect(
      (notesRepository.replaceSegments as jest.Mock).mock.calls[1][1].map(
        (row: { sortOrder: number }) => row.sortOrder,
      ),
    ).toEqual([0, 1, 2]);
    expect(status).toBe('done');
    // Every gap transcribed: nothing left for the recording to give.
    expect(filesOnDisk.has(RECORDING)).toBe(false);
    expect(note?.sourceFile).toBeNull();
    expect(sidecarWindows()).toBeNull();
  });

  it('saves the live transcript in the order spoken when a later turn finished first', async () => {
    // At a leg rotation the retired leg's last turn finishes after the new leg's first.
    await finalize({
      utterances: [
        utterance('New leg.', 60_000, 62_000),
        utterance('Retired leg.', 58_000, 60_500),
      ],
    });

    const rows = (notesRepository.replaceSegments as jest.Mock).mock.calls[0][1];
    expect(
      rows.map((row: { text: string; sortOrder: number }) => [row.text, row.sortOrder]),
    ).toEqual([
      ['Retired leg.', 0],
      ['New leg.', 1],
    ]);
  });

  it('does not backfill or touch the file when nothing was dropped', async () => {
    await finalize({ utterances: [utterance('All heard.', 0, 1000)] });

    expect(mockExtractWavRange).not.toHaveBeenCalled();
    expect(mockCloudTranscribe).not.toHaveBeenCalled();
    expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
    expect(status).toBe('done');
  });

  it('recovers a short unsent replay tail after going offline without repeating the live prefix', async () => {
    const tail = { startMs: 1000, endMs: 2000, replayTail: true } as const;
    mockNetworkState.mockResolvedValue({ isConnected: false });
    await finalize({ utterances: [utterance('First part.', 25, 900)], droppedWindows: [tail] }, 2);
    expect(sidecarWindows()).toEqual([tail]);
    expect(filesOnDisk.has(RECORDING)).toBe(true);

    mockNetworkState.mockResolvedValue({ isConnected: true });
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      { ...segment('First part.'), startMs: 25, endMs: 900 },
    ]);
    mockCloudTranscribe.mockResolvedValue({ text: 'Last part.', provider: 'cloud' });
    await useNotesStore.getState().resumeMeetingBackfill(7);
    expect(mockExtractWavRange).toHaveBeenCalledWith(RECORDING, 1000, 2000);
    expect(savedTexts(1)).toEqual(['First part.', 'Last part.']);
    expect(filesOnDisk.has(RECORDING)).toBe(false);
    expect(sidecarWindows()).toBeNull();
  });

  it('recovers both short gaps around a live word without transcribing it twice', async () => {
    mockCloudTranscribe
      .mockResolvedValueOnce({ text: 'Missing phrase.', provider: 'cloud' })
      .mockResolvedValueOnce({ text: 'Final phrase.', provider: 'cloud' });
    const result = await finalize(
      {
        utterances: [utterance('Intro.', 0, 1000), utterance('Middle.', 2000, 2500)],
        droppedWindows: [
          { startMs: 1000, endMs: 2000, replayTail: true },
          { startMs: 2500, endMs: 3500, replayTail: true },
        ],
      },
      3.5,
    );

    expect(mockExtractWavRange.mock.calls).toEqual([
      [RECORDING, 1000, 2000],
      [RECORDING, 2500, 3500],
    ]);
    expect(savedTexts(1)).toEqual(['Intro.', 'Missing phrase.', 'Middle.', 'Final phrase.']);
    expect(result.owedMs).toBe(0);
    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(false);
    expect(sidecarWindows()).toBeNull();
  });

  it('keeps the live transcript when the backfill throws', async () => {
    jest
      .spyOn(meetingPostPass, 'backfillDroppedAudio')
      .mockRejectedValueOnce(new Error('unexpected'));

    await finalize({
      utterances: [utterance('Kept.', 0, 1000)],
      droppedWindows: [{ startMs: 10_000, endMs: 20_000 }],
    });

    expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
    expect(savedTexts(0)).toEqual(['Kept.']);
    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(true);
    expect(sidecarWindows()).toEqual([{ startMs: 10_000, endMs: 20_000 }]);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'meeting-post-pass-backfill-failed',
      expect.objectContaining({ tags: expect.objectContaining({ feature: 'meeting-post-pass' }) }),
    );
  });

  it('deletes the recording and clears sourceFile once the note is done', async () => {
    await finalize({ utterances: [utterance('Done.', 0, 1000)] });

    expect(status).toBe('done');
    expect(mockDeleteAsync).toHaveBeenCalledWith(RECORDING, { idempotent: true });
    expect(filesOnDisk.has(RECORDING)).toBe(false);
    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(7, { sourceFile: null });
  });

  it('keeps the recording and records what it still owes when backfill pieces failed', async () => {
    mockCloudTranscribe.mockImplementation(async ({ audioUri }: { audioUri: string }) => {
      if (audioUri.endsWith('range-10000.wav')) return { text: 'Recovered.', duration: 0 };
      throw new Error('Network request failed');
    });

    await finalize({
      utterances: [utterance('Live.', 0, 1000)],
      droppedWindows: [
        { startMs: 10_000, endMs: 20_000 },
        { startMs: 30_000, endMs: 40_000 },
        { startMs: 50_000, endMs: 60_000 },
      ],
    });

    // The second piece fails twice; the third is not tried.
    expect(mockCloudTranscribe).toHaveBeenCalledTimes(3);
    expect(savedTexts(1)).toEqual(['Live.', 'Recovered.']);
    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(true);
    expect(note?.sourceFile).toBe(RECORDING);
    expect(sidecarWindows()).toEqual([
      { startMs: 30_000, endMs: 40_000 },
      { startMs: 50_000, endMs: 60_000 },
    ]);
    expect(Sentry.captureMessage).toHaveBeenCalledWith('meeting-post-pass-incomplete', {
      level: 'warning',
      tags: { feature: 'meeting-post-pass' },
      extra: { failedPieces: 2, failedMs: 20_000 },
    });
  });

  it('keeps the recording when what it still owes cannot be recorded', async () => {
    mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));
    mockWriteAsStringAsync.mockRejectedValue(new Error('disk full'));

    await finalize({
      utterances: [utterance('Live.', 0, 1000)],
      droppedWindows: [{ startMs: 10_000, endMs: 20_000 }],
    });

    // The post-pass still ran from the list in memory.
    expect(mockExtractWavRange).toHaveBeenCalledWith(RECORDING, 10_000, 20_000);
    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(true);
    expect(note?.sourceFile).toBe(RECORDING);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'meeting-backfill-sidecar-failed',
      expect.objectContaining({ tags: expect.objectContaining({ feature: 'meeting-post-pass' }) }),
    );
  });

  it('records every dropped stretch beside the recording before the post-pass starts', async () => {
    const windows = [
      { startMs: 10_000, endMs: 20_000 },
      { startMs: 30_000, endMs: 40_000 },
    ];
    const seenAtFirstUpload: { sidecar: unknown; status: string }[] = [];
    mockCloudTranscribe.mockImplementation(async () => {
      if (seenAtFirstUpload.length === 0)
        seenAtFirstUpload.push({ sidecar: sidecarWindows(), status });
      return { text: 'Recovered.', duration: 0 };
    });

    await finalize({ utterances: [utterance('Live.', 0, 1000)], droppedWindows: windows });

    // A kill during the uploads leaves a note that is not done, with the list on disk.
    expect(seenAtFirstUpload).toEqual([{ sidecar: windows, status: 'transcribing' }]);
    expect(status).toBe('done');
    expect(sidecarWindows()).toBeNull();
  });

  it('is done only once the list beside the recording says what is still owed', async () => {
    mockCloudTranscribe.mockImplementation(async ({ audioUri }: { audioUri: string }) => {
      if (audioUri.endsWith('range-10000.wav')) return { text: 'Recovered.', duration: 0 };
      throw new Error('Network request failed');
    });
    const statusAtWrite: string[] = [];
    mockWriteAsStringAsync.mockImplementation(async (uri: string, content: string) => {
      statusAtWrite.push(status);
      filesOnDisk.add(uri);
      fileContents.set(uri, content);
    });

    await finalize({
      utterances: [utterance('Live.', 0, 1000)],
      droppedWindows: [
        { startMs: 10_000, endMs: 20_000 },
        { startMs: 30_000, endMs: 40_000 },
      ],
    });

    expect(statusAtWrite.length).toBeGreaterThanOrEqual(2);
    expect(statusAtWrite).not.toContain('done');
    expect(status).toBe('done');
    expect(sidecarWindows()).toEqual([{ startMs: 30_000, endMs: 40_000 }]);
  });

  it('says how much audio the note still owes', async () => {
    await expect(
      finalize({
        utterances: [utterance('Live.', 0, 1000)],
        droppedWindows: [{ startMs: 10_000, endMs: 20_000 }],
      }),
    ).resolves.toEqual({ owedMs: 0 });

    status = 'recording';
    filesOnDisk.add(RECORDING);
    note = { ...note, sourceFile: RECORDING };
    mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));
    await expect(
      finalize({
        utterances: [utterance('Live.', 0, 1000)],
        droppedWindows: [
          { startMs: 10_000, endMs: 20_000 },
          { startMs: 30_000, endMs: 45_000 },
        ],
      }),
    ).resolves.toEqual({ owedMs: 25_000 });
  });

  it('reports owed audio it could not save as unsaved, never as owed', async () => {
    mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));
    mockWriteAsStringAsync.mockRejectedValue(new Error('disk full'));

    await expect(
      finalize({
        utterances: [utterance('Live.', 0, 1000)],
        droppedWindows: [{ startMs: 10_000, endMs: 70_000 }],
      }),
    ).resolves.toEqual({ owedMs: 0, unsavedOwedMs: 60_000 });
  });

  describe('stopped with no connection', () => {
    beforeEach(() => {
      mockNetworkState.mockResolvedValue({ isConnected: false });
    });

    it('ends done with the live text and keeps the recording for the stretches it owes', async () => {
      const windows = [{ startMs: 10_000, endMs: 70_000 }];

      const outcome = await finalize({
        utterances: [utterance('Live.', 0, 1000)],
        droppedWindows: windows,
      });

      // Nothing is uploaded: each attempt would only wait out a timeout on the processing screen.
      expect(mockExtractWavRange).not.toHaveBeenCalled();
      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(status).toBe('done');
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(note?.sourceFile).toBe(RECORDING);
      expect(sidecarWindows()).toEqual(windows);
      expect(outcome).toEqual({ owedMs: 60_000 });
    });

    it('waits for the connection with the recording when nothing was heard live', async () => {
      note = { ...note, sourceFile: null };

      await finalize({ utterances: [], droppedWindows: [{ startMs: 0, endMs: 600_000 }] });

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      // Settled, so nothing holds the processing screen, but not presented as a failure.
      expect(status).toBe('failed');
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(note?.sourceFile).toBe(RECORDING);
      expect(JSON.parse(fileContents.get(SIDECAR) ?? '{}')).toEqual({
        version: 1,
        windows: [],
        awaitingConnection: { accountId: 'user-1' },
      });
      await expect(useNotesStore.getState().isMeetingAwaitingConnection(7)).resolves.toBe(true);
    });

    it('marks the meeting waiting before it settles, so a kill in between resumes it', async () => {
      const statusAtWrite: string[] = [];
      mockWriteAsStringAsync.mockImplementation(async (uri: string, content: string) => {
        statusAtWrite.push(status);
        filesOnDisk.add(uri);
        fileContents.set(uri, content);
      });

      await finalize({ utterances: [] });

      expect(statusAtWrite).toEqual(['transcribing']);
      expect(status).toBe('failed');
    });

    it('ends failed with Retry when the waiting mark cannot be written', async () => {
      mockWriteAsStringAsync.mockRejectedValue(new Error('disk full'));

      await finalize({ utterances: [] });

      expect(status).toBe('failed');
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      await expect(useNotesStore.getState().isMeetingAwaitingConnection(7)).resolves.toBe(false);
    });

    it('still finishes a meeting that dropped nothing', async () => {
      await finalize({ utterances: [utterance('All heard.', 0, 1000)] });

      expect(status).toBe('done');
      expect(filesOnDisk.has(RECORDING)).toBe(false);
    });
  });

  it('leaves a changed account no cloud transcription and keeps the recording', async () => {
    const fence = captureMeetingAccount();
    mockAuthState.user = { ...signedInUser, id: 'user-2' };

    await finalize(
      { utterances: [], droppedWindows: [{ startMs: 0, endMs: 600_000 }] },
      3600,
      fence,
    );

    expect(mockCloudTranscribe).not.toHaveBeenCalled();
    expect(status).toBe('failed');
    expect(filesOnDisk.has(RECORDING)).toBe(true);
    // Retry, not a wait that would upload under whoever is signed in.
    expect(filesOnDisk.has(SIDECAR)).toBe(false);
    await expect(useNotesStore.getState().isMeetingAwaitingConnection(7)).resolves.toBe(false);
  });

  it('leaves a changed account Retry even when offline at Stop', async () => {
    const fence = captureMeetingAccount();
    mockAuthState.user = { ...signedInUser, id: 'user-2' };
    mockNetworkState.mockResolvedValue({ isConnected: false });

    await finalize({ utterances: [] }, 3600, fence);

    expect(status).toBe('failed');
    expect(filesOnDisk.has(SIDECAR)).toBe(false);
    await expect(useNotesStore.getState().isMeetingAwaitingConnection(7)).resolves.toBe(false);
  });

  it('leaves the dropped stretches owed, with no upload, when the account changed', async () => {
    const fence = captureMeetingAccount();
    mockAuthState.user = { ...signedInUser, id: 'user-2' };

    await finalize(
      {
        utterances: [utterance('Live.', 0, 1000)],
        droppedWindows: [{ startMs: 10_000, endMs: 20_000 }],
      },
      3600,
      fence,
    );

    expect(mockCloudTranscribe).not.toHaveBeenCalled();
    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(true);
    expect(sidecarWindows()).toEqual([{ startMs: 10_000, endMs: 20_000 }]);
    expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
  });

  it('goes straight to the whole file when nothing was heard live', async () => {
    await finalize({ utterances: [], droppedWindows: [{ startMs: 0, endMs: 600_000 }] });

    expect(mockExtractWavRange).not.toHaveBeenCalled();
    expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
    expect(mockCloudTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({ audioUri: RECORDING }),
    );
    expect(status).toBe('done');
  });

  it('keeps the text of the other chunks when one chunk of the recording is silent', async () => {
    // As TranscriptionService now answers a recording whose middle chunk heard no speech.
    mockCloudTranscribe.mockResolvedValue({
      text: 'First part. Last part.',
      duration: 0,
      provider: 'cloud',
      segments: [
        { text: 'First part.', t0: 0, t1: 12_000 },
        { text: 'Last part.', t0: 24_000, t1: 36_000 },
      ],
    });

    await finalize({ utterances: [] });

    expect(savedTexts(1)).toEqual(['First part.', 'Last part.']);
    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(false);
  });

  it('clears what the recording owed once the recording is deleted', async () => {
    filesOnDisk.add(SIDECAR);
    fileContents.set(SIDECAR, JSON.stringify({ version: 1, windows: [] }));

    await useNotesStore.getState().discardMeetingRecording(7);

    expect(filesOnDisk.has(RECORDING)).toBe(false);
    expect(filesOnDisk.has(SIDECAR)).toBe(false);
  });

  it('keeps the link when the recording could not be deleted', async () => {
    mockDeleteAsync.mockRejectedValueOnce(Object.assign(new Error('/private/path'), { code: 'E' }));

    await finalize({ utterances: [utterance('Done.', 0, 1000)] });

    expect(status).toBe('done');
    expect(note?.sourceFile).toBe(RECORDING);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'meeting-recording-discard-failed',
      expect.objectContaining({ tags: expect.objectContaining({ feature: 'meeting-post-pass' }) }),
    );
    expect(JSON.stringify((Sentry.captureMessage as jest.Mock).mock.calls)).not.toContain(
      'private',
    );
  });

  it('transcribes the whole recording when nothing was heard live', async () => {
    await finalize({ utterances: [] });

    expect(mockCloudTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({ audioUri: RECORDING, provider: 'cloud', purpose: 'meeting' }),
    );
    expect(
      savedTexts((notesRepository.replaceSegments as jest.Mock).mock.calls.length - 1),
    ).toEqual(['Whole recording.']);
    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(false);
    expect(note?.sourceFile).toBeNull();
  });

  it('ends failed with the recording linked when nothing could be transcribed', async () => {
    mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));

    await expect(finalize({ utterances: [] })).resolves.toEqual({ owedMs: 0 });

    expect(status).toBe('failed');
    expect(mockDeleteAsync).not.toHaveBeenCalled();
    expect(note?.sourceFile).toBe(RECORDING);
    // Online and refused: Retry, as before, not a wait for a connection it already had.
    expect(filesOnDisk.has(SIDECAR)).toBe(false);
    await expect(useNotesStore.getState().isMeetingAwaitingConnection(7)).resolves.toBe(false);
  });

  it('ends done and empty when the recording holds no speech', async () => {
    mockCloudTranscribe.mockRejectedValue(new Error('No speech detected'));

    await finalize({ utterances: [] });

    expect(status).toBe('done');
    expect(filesOnDisk.has(RECORDING)).toBe(false);
  });

  it('keeps a meeting with no recording as before', async () => {
    note = { ...note, sourceFile: null };
    await finalize({
      utterances: [],
      droppedWindows: [{ startMs: 0, endMs: 10_000 }],
      recordingUri: null,
    });

    expect(mockCloudTranscribe).not.toHaveBeenCalled();
    expect(mockExtractWavRange).not.toHaveBeenCalled();
    expect(mockDeleteAsync).not.toHaveBeenCalled();
    expect(status).toBe('done');
  });

  it('writes nothing more for a note deleted during the post-pass', async () => {
    mockCloudTranscribe.mockImplementation(async () => {
      note = { ...note, deletedAt: '2026-11-24 10:00:00' };
      return { text: 'Late text.', duration: 0, provider: 'cloud' };
    });

    await finalize({
      utterances: [utterance('Live.', 0, 1000)],
      droppedWindows: [{ startMs: 10_000, endMs: 20_000 }],
    });

    // Deleting the note removed its segments; the merged list must not bring them back.
    expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
  });

  it('does not bring back segments for a note deleted while its recording was transcribed', async () => {
    mockCloudTranscribe.mockImplementation(async () => {
      note = { ...note, deletedAt: '2026-11-24 10:00:00' };
      return { text: 'Late text.', duration: 0, provider: 'cloud' };
    });

    await finalize({ utterances: [] });

    expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
    expect(savedTexts(0)).toEqual([]);
  });

  describe('speaker pass', () => {
    let statuses: string[];
    let saved: { text: string; startMs: number; endMs: number; speakerLabel: string | null }[];
    let diarize: jest.Mock;
    let modelDownloaded: boolean;
    let available: boolean;

    const diarization = {
      speakerCount: 2,
      segments: [
        { start: 0, end: 4, speakerId: 0 },
        { start: 5, end: 9, speakerId: 1 },
      ],
      embeddings: { 0: [1, 0], 1: [0, 1] },
    };

    const lastLabels = (): (string | null)[] => {
      const calls = (notesRepository.replaceSegments as jest.Mock).mock.calls;
      return calls[calls.length - 1][1].map(
        (row: { speakerLabel: string | null }) => row.speakerLabel,
      );
    };

    beforeEach(() => {
      statuses = [];
      saved = [];
      modelDownloaded = true;
      available = true;
      (notesRepository.setTranscriptionStatus as jest.Mock).mockImplementation((_id, to) => {
        status = to;
        statuses.push(to);
      });
      (notesRepository.replaceSegments as jest.Mock).mockImplementation((_id, rows) => {
        saved = rows;
      });
      (notesRepository.getSegments as jest.Mock).mockImplementation(() =>
        saved.map((row, index) => ({ ...segment(row.text), ...row, id: 100 + index })),
      );
      diarize = jest.fn(async (uri: string) => {
        // The diarizer reads the file, so it must still be there.
        if (!filesOnDisk.has(uri)) throw new Error('missing file');
        return diarization;
      });
      mockGetDiarizer.mockReturnValue({
        isAvailable: () => available,
        isModelDownloaded: jest.fn(async () => modelDownloaded),
        downloadModel: jest.fn(async () => undefined),
        deleteModel: jest.fn(async () => undefined),
        diarize,
      });
    });

    afterEach(() => {
      (notesRepository.replaceSegments as jest.Mock).mockReset();
      (notesRepository.upsertSpeakers as jest.Mock).mockReset();
    });

    it('labels a cloud meeting when the model is downloaded', async () => {
      note = { ...note, expectedSpeakerCount: 2 };

      await finalize({ utterances: [utterance('Hi.', 0, 2000), utterance('Hello.', 6000, 8000)] });

      expect(diarize).toHaveBeenCalledWith(RECORDING, 2);
      expect(lastLabels()).toEqual(['speaker_0', 'speaker_1']);
      expect(saved.map((row) => row.text)).toEqual(['Hi.', 'Hello.']);
      expect(notesRepository.upsertSpeakers).toHaveBeenCalledWith(7, [
        expect.objectContaining({ speakerLabel: 'speaker_0', speakerStatus: 'provisional' }),
        expect.objectContaining({ speakerLabel: 'speaker_1', speakerStatus: 'provisional' }),
      ]);
      expect(note?.diarizationEnabled).toBe(1);
      expect(statuses).toEqual(['transcribing', 'diarizing', 'done']);
      expect(useNotesStore.getState().meetingSpeakerEmbeddingsByNoteId[7]).toEqual({
        speaker_0: [1, 0],
        speaker_1: [0, 1],
      });
      expect(filesOnDisk.has(RECORDING)).toBe(false);
      expect(Sentry.captureMessage).toHaveBeenCalledWith('meeting-speaker-pass', {
        level: 'info',
        tags: { feature: 'meeting-post-pass', outcome: 'labelled' },
        extra: { durationMs: expect.any(Number), audioMs: 60_000, speakers: 2 },
      });
    });

    it('empties the list beside the recording before the speaker pass once every stretch is in', async () => {
      let owedAtSpeakerPass: unknown;
      diarize.mockImplementation(async () => {
        owedAtSpeakerPass = sidecarWindows();
        return diarization;
      });

      await finalize({
        utterances: [utterance('Hi.', 0, 2000)],
        droppedWindows: [{ startMs: 10_000, endMs: 20_000 }],
      });

      // A kill during the pass leaves a list that owes nothing, so recovery uploads nothing again.
      expect(owedAtSpeakerPass).toEqual([]);
      expect(status).toBe('done');
      expect(filesOnDisk.has(RECORDING)).toBe(false);
      expect(sidecarWindows()).toBeNull();
    });

    it('identifies speakers from saved voice profiles', async () => {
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

      await finalize({ utterances: [utterance('Hi.', 0, 2000)] });

      expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(
        10,
        expect.objectContaining({ displayName: 'Me', profileId: 99 }),
      );
      expect(useNotesStore.getState().transcriptRevision).toBe(1);
    });

    it('leaves a backfilled stretch unlabelled when no one speaker holds most of it', async () => {
      mockCloudTranscribe.mockResolvedValue({ text: 'Several people.', duration: 0 });
      diarize.mockResolvedValue({
        speakerCount: 3,
        segments: [
          { start: 0, end: 2, speakerId: 0 },
          { start: 10, end: 60, speakerId: 0 },
          { start: 60, end: 90, speakerId: 1 },
          { start: 90, end: 130, speakerId: 2 },
        ],
        embeddings: { 0: [1, 0], 1: [0, 1], 2: [1, 1] },
      });

      await finalize({
        utterances: [utterance('Live.', 0, 2000)],
        droppedWindows: [{ startMs: 10_000, endMs: 130_000 }],
      });

      expect(saved.map((row) => row.text)).toEqual(['Live.', 'Several people.']);
      expect(lastLabels()).toEqual(['speaker_0', null]);
      expect(notesRepository.upsertSpeakers).toHaveBeenCalledWith(7, [
        expect.objectContaining({ speakerLabel: 'speaker_0' }),
      ]);
    });

    describe('a turn two speakers share', () => {
      const SHARED = 'Alpha one two. Bravo one two. Delta one two. Gamma one two.';
      const twoVoices = {
        speakerCount: 2,
        segments: [
          { start: 0, end: 14, speakerId: 0 },
          { start: 14, end: 24, speakerId: 1 },
        ],
        embeddings: { 0: [1, 0], 1: [0, 1] },
      };
      const rows = (): [string, number, number, string | null][] =>
        saved.map((row) => [row.text, row.startMs, row.endMs, row.speakerLabel]);

      beforeEach(() => {
        diarize.mockResolvedValue(twoVoices);
      });

      it("splits a live turn timed by the provider's own speech start and end, once", async () => {
        await finalize({ utterances: [utterance(SHARED, 4000, 24_000)] });

        const split = rows();
        expect(split.map(([text, , , label]) => [text, label])).toEqual([
          ['Alpha one two. Bravo one two.', 'speaker_0'],
          ['Delta one two. Gamma one two.', 'speaker_1'],
        ]);
        expect([split[0][1], split[1][2]]).toEqual([4000, 24_000]);

        // A later pass (launch recovery, a resumed backfill) adds no rows, whatever it hears.
        filesOnDisk.add(RECORDING);
        note = { ...note, sourceFile: RECORDING };
        diarize.mockResolvedValue({
          speakerCount: 3,
          segments: [
            { start: 4, end: 9, speakerId: 2 },
            { start: 9, end: 14, speakerId: 0 },
            { start: 14, end: 19, speakerId: 1 },
            { start: 19, end: 24, speakerId: 2 },
          ],
          embeddings: { 0: [1, 0], 1: [0, 1], 2: [1, 1] },
        });
        await expect(
          useNotesStore.getState().labelMeetingSpeakers(7, { utteranceTimed: true }),
        ).resolves.toBe(true);

        expect(diarize).toHaveBeenCalledTimes(2);
        expect(rows().map(([text, startMs, endMs]) => [text, startMs, endMs])).toEqual(
          split.map(([text, startMs, endMs]) => [text, startMs, endMs]),
        );
      });

      it('keeps a turn whole when its times are an estimate', async () => {
        await finalize({
          utterances: [{ ...utterance(SHARED, 4000, 24_000), timingEstimated: true }],
        });

        expect(rows().map(([text, startMs, endMs]) => [text, startMs, endMs])).toEqual([
          [SHARED, 4000, 24_000],
        ]);
      });

      it('keeps a backfilled piece whole, and a merge after the speaker pass adds no copy', async () => {
        mockCloudTranscribe.mockResolvedValue({ text: SHARED, duration: 20, provider: 'cloud' });

        await finalize({
          utterances: [utterance('Live.', 0, 2000)],
          droppedWindows: [{ startMs: 4000, endMs: 24_000 }],
        });

        expect(rows().map(([text, startMs, endMs]) => [text, startMs, endMs])).toEqual([
          ['Live.', 0, 2000],
          [SHARED, 4000, 24_000],
        ]);
        expect(
          meetingPostPass
            .mergeTranscript(saved, [
              { text: SHARED, startMs: 4000, endMs: 24_000, speakerLabel: null },
            ])
            .map((row) => row.text),
        ).toEqual(['Live.', SHARED]);
      });
    });

    it('leaves the transcript alone when the model is missing', async () => {
      modelDownloaded = false;

      await finalize({ utterances: [utterance('Hi.', 0, 2000)] });

      expect(diarize).not.toHaveBeenCalled();
      expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
      expect(notesRepository.upsertSpeakers).not.toHaveBeenCalled();
      expect(statuses).toEqual(['transcribing', 'done']);
    });

    describe('alongside a backfill', () => {
      const oweTen = (): void => {
        filesOnDisk.add(SIDECAR);
        fileContents.set(
          SIDECAR,
          JSON.stringify({ version: 1, windows: [{ startMs: 10_000, endMs: 20_000 }] }),
        );
      };

      beforeEach(() => {
        status = 'done';
        saved = [
          { text: 'Hi.', startMs: 0, endMs: 2000, speakerLabel: null },
          { text: 'Hello.', startMs: 6000, endMs: 8000, speakerLabel: null },
        ];
        oweTen();
      });

      it('keeps a resume off a note whose speakers are being labelled', async () => {
        let finishDiarize: () => void = () => undefined;
        diarize.mockImplementation(
          (uri: string) =>
            new Promise((resolve, reject) => {
              finishDiarize = () =>
                filesOnDisk.has(uri) ? resolve(diarization) : reject(new Error('missing file'));
            }),
        );

        const labelling = useNotesStore
          .getState()
          .labelMeetingSpeakers(7, { utteranceTimed: true, exclusive: true });
        await new Promise((resolve) => setImmediate(resolve));
        await useNotesStore.getState().resumeMeetingBackfill(7);
        expect(mockCloudTranscribe).not.toHaveBeenCalled();
        expect(filesOnDisk.has(RECORDING)).toBe(true);

        finishDiarize();
        await expect(labelling).resolves.toBe(true);
      });

      it('labels nothing while a resume holds the note', async () => {
        let finishUpload: () => void = () => undefined;
        mockCloudTranscribe.mockImplementation(
          () =>
            new Promise((resolve) => {
              finishUpload = () => resolve({ text: 'Late.', duration: 0 });
            }),
        );

        const resuming = useNotesStore.getState().resumeMeetingBackfill(7);
        await new Promise((resolve) => setImmediate(resolve));
        await expect(
          useNotesStore
            .getState()
            .labelMeetingSpeakers(7, { utteranceTimed: true, exclusive: true }),
        ).resolves.toBe(false);
        expect(diarize).not.toHaveBeenCalled();

        finishUpload();
        await resuming;
      });

      it('labels only the stretch a resume added, leaving rows the first pass left unlabelled', async () => {
        saved = [
          { text: 'Hi.', startMs: 0, endMs: 2000, speakerLabel: 'speaker_0' },
          // Its time was made up, so the first pass gave it no speaker.
          { text: 'Stray.', startMs: 3000, endMs: 4000, speakerLabel: null },
        ];
        diarize.mockResolvedValue({
          ...diarization,
          segments: [
            { start: 0, end: 4, speakerId: 0 },
            { start: 10, end: 20, speakerId: 1 },
          ],
        });

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(diarize).toHaveBeenCalledTimes(1);
        expect(saved.map((row) => row.text)).toEqual([
          'Hi.',
          'Stray.',
          expect.stringContaining('Backfilled'),
        ]);
        expect(lastLabels()).toEqual(['speaker_0', null, 'speaker_1']);
      });

      it('runs no speaker pass after a resume when the first pass labelled nothing', async () => {
        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(saved).toHaveLength(3);
        expect(diarize).not.toHaveBeenCalled();
      });

      it('runs no speaker pass after a resume that added no transcript', async () => {
        saved = [{ text: 'Hi.', startMs: 0, endMs: 2000, speakerLabel: 'speaker_0' }];
        mockCloudTranscribe.mockResolvedValue({ text: '', duration: 0, provider: 'cloud' });

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(diarize).not.toHaveBeenCalled();
      });

      it('skips rewriting segments when a resume speaker pass assigns no new labels', async () => {
        saved = [{ text: 'Hi.', startMs: 0, endMs: 2000, speakerLabel: 'speaker_0' }];
        // Diarizer returns only the old speaker at 0..2s; backfilled 10..20s gets no label.
        diarize.mockResolvedValue({
          ...diarization,
          segments: [{ start: 0, end: 2, speakerId: 0 }],
        });

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(diarize).toHaveBeenCalledTimes(1);
        // Only the backfill merge wrote segments — the no-op speaker pass did not rewrite them.
        expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
      });

      it('labels a chunk saved before shouldStop paused an earlier resume', async () => {
        saved = [{ text: 'Hi.', startMs: 0, endMs: 2000, speakerLabel: 'speaker_0' }];
        filesOnDisk.add(SIDECAR);
        fileContents.set(
          SIDECAR,
          JSON.stringify({
            version: 1,
            windows: [
              { startMs: 10_000, endMs: 20_000 },
              { startMs: 30_000, endMs: 40_000 },
            ],
          }),
        );
        let uploads = 0;
        mockCloudTranscribe.mockImplementation(async () => {
          uploads += 1;
          return { text: `Backfilled ${uploads}`, duration: 10, provider: 'cloud' };
        });
        diarize.mockResolvedValue({
          ...diarization,
          segments: [
            { start: 0, end: 2, speakerId: 0 },
            { start: 10, end: 20, speakerId: 1 },
            { start: 30, end: 40, speakerId: 1 },
          ],
        });

        // First resume transcribes W1, then pauses before W2 via shouldStop.
        await useNotesStore.getState().resumeMeetingBackfill(7, {
          shouldStop: () => uploads >= 1,
        });
        expect(diarize).not.toHaveBeenCalled();
        expect(lastLabels()).toEqual(['speaker_0', null]);
        // Kept on disk, so a restart between the two resumes loses nothing.
        expect(JSON.parse(fileContents.get(SIDECAR) ?? '{}').unlabelled).toEqual([
          { startMs: 10_000, endMs: 20_000 },
        ]);

        // Second resume finishes W2 and labels BOTH the deferred W1 and W2.
        await useNotesStore.getState().resumeMeetingBackfill(7);
        expect(diarize).toHaveBeenCalledTimes(1);
        expect(lastLabels()).toEqual(['speaker_0', 'speaker_1', 'speaker_1']);
      });
    });

    it('does nothing where the diarizer is unavailable', async () => {
      available = false;

      await expect(
        useNotesStore.getState().labelMeetingSpeakers(7, { utteranceTimed: true }),
      ).resolves.toBe(false);
      expect(diarize).not.toHaveBeenCalled();
    });

    it('leaves the transcript alone and ends done when the diarizer throws', async () => {
      diarize.mockRejectedValue(new Error('/private/var/meeting-7.wav: engine failed'));

      await finalize({ utterances: [utterance('Hi.', 0, 2000)] });

      expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
      expect(saved).toEqual([expect.objectContaining({ text: 'Hi.', speakerLabel: null })]);
      expect(notesRepository.upsertSpeakers).not.toHaveBeenCalled();
      expect(note?.diarizationEnabled).toBe(0);
      expect(statuses).toEqual(['transcribing', 'diarizing', 'done']);
      expect(filesOnDisk.has(RECORDING)).toBe(false);
      expect(note?.sourceFile).toBeNull();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'meeting-speaker-pass',
        expect.objectContaining({
          tags: expect.objectContaining({ outcome: 'failed' }),
        }),
      );
      expect(JSON.stringify((Sentry.captureMessage as jest.Mock).mock.calls)).not.toContain(
        'private',
      );
    });

    it('puts the segments back when writing the speakers fails', async () => {
      (notesRepository.upsertSpeakers as jest.Mock).mockImplementation(() => {
        throw new Error('database unavailable');
      });

      await finalize({ utterances: [utterance('Hi.', 0, 2000)] });

      expect(saved).toEqual([expect.objectContaining({ text: 'Hi.', speakerLabel: null })]);
      expect(status).toBe('done');
    });

    it('writes nothing for a note deleted while the diarizer ran', async () => {
      diarize.mockImplementation(async () => {
        note = { ...note, deletedAt: '2026-11-24 10:00:00' };
        return diarization;
      });

      await expect(
        useNotesStore.getState().labelMeetingSpeakers(7, { utteranceTimed: true }),
      ).resolves.toBe(false);
      expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
      expect(notesRepository.upsertSpeakers).not.toHaveBeenCalled();
    });

    it('does nothing when the segments are not utterance-timed', async () => {
      status = 'transcribing';

      await expect(
        useNotesStore.getState().labelMeetingSpeakers(7, { utteranceTimed: false }),
      ).resolves.toBe(false);
      expect(diarize).not.toHaveBeenCalled();
      expect(status).toBe('transcribing');
    });

    it('does not label speakers when an utterance has no timing', async () => {
      await finalize({
        utterances: [
          utterance('Timed.', 0, 2000),
          { itemId: 'u-untimed', text: 'Untimed.', startMs: null, endMs: null },
        ],
      });

      expect(diarize).not.toHaveBeenCalled();
      expect(status).toBe('done');
      expect(saved.map((row) => row.text)).toEqual(['Timed.', 'Untimed.']);
      expect(filesOnDisk.has(RECORDING)).toBe(false);
    });

    it('still labels timed utterances when a single stray utterance in a multi-turn meeting lacks VAD timing', async () => {
      await finalize({
        utterances: [
          utterance('Turn 1.', 0, 1500),
          utterance('Turn 2.', 1600, 3200),
          utterance('Turn 3.', 5200, 6800),
          utterance('Turn 4.', 7000, 8600),
          { itemId: 'u-untimed', text: 'Stray untimed.', startMs: null, endMs: null },
        ],
      });

      expect(diarize).toHaveBeenCalledWith(RECORDING, 8);
      expect(lastLabels()).toEqual(['speaker_0', 'speaker_0', 'speaker_1', 'speaker_1', null]);
    });

    it('saves an utterance two speakers share as a row for each, numbered in order', async () => {
      diarize.mockResolvedValue({
        speakerCount: 2,
        segments: [
          { start: 0, end: 12, speakerId: 0 },
          { start: 12, end: 22, speakerId: 1 },
        ],
        embeddings: { 0: [1, 0], 1: [0, 1] },
      });

      await finalize({
        utterances: [
          utterance('Hello there.', 0, 1500),
          utterance('Alpha one two. Bravo one two. Delta one two. Gamma one two.', 2000, 22_000),
        ],
      });

      const calls = (notesRepository.replaceSegments as jest.Mock).mock.calls;
      const rows = calls[calls.length - 1][1] as {
        text: string;
        speakerLabel: string | null;
        sortOrder: number;
      }[];
      expect(rows.map((row) => [row.sortOrder, row.speakerLabel, row.text])).toEqual([
        [0, 'speaker_0', 'Hello there.'],
        [1, 'speaker_0', 'Alpha one two. Bravo one two.'],
        [2, 'speaker_1', 'Delta one two. Gamma one two.'],
      ]);
    });

    it('still resolves false when the database read in its failure path throws', async () => {
      saved = [{ text: 'Hi.', startMs: 0, endMs: 2000, speakerLabel: null }];
      status = 'transcribing';
      let reads = 0;
      (notesRepository.getNoteById as jest.Mock).mockImplementation(() => {
        reads += 1;
        // Reads 1 and 2 are the gate and the after-diarize check; the third is the restore's.
        if (reads > 2) throw new Error('database unavailable');
        return note;
      });
      (notesRepository.upsertSpeakers as jest.Mock).mockImplementation(() => {
        throw new Error('write failed');
      });

      await expect(
        useNotesStore.getState().labelMeetingSpeakers(7, { utteranceTimed: true }),
      ).resolves.toBe(false);
      expect(reads).toBe(3);
    });

    it('does not label a whole-file transcription sent whole with no timing', async () => {
      await finalize({ utterances: [] });

      expect(diarize).not.toHaveBeenCalled();
      expect(status).toBe('done');
    });

    it('does not label a whole-file transcription timed only by its chunks', async () => {
      mockCloudTranscribe.mockResolvedValue({
        text: 'First two minutes. Next two minutes.',
        duration: 0,
        segments: [
          { text: 'First two minutes.', t0: 0, t1: 11_500 },
          { text: 'Next two minutes.', t0: 11_500, t1: 23_000 },
        ],
      });

      await finalize({ utterances: [] });

      expect(diarize).not.toHaveBeenCalled();
      expect(lastLabels()).toEqual([null, null]);
      expect(status).toBe('done');
    });

    describe('a whole-file transcription the server timed by phrase', () => {
      beforeEach(() => {
        mockCloudTranscribe.mockResolvedValue({
          text: 'Shall we start? Yes, go ahead.',
          duration: 0,
          segmentGranularity: 'utterance',
          segments: [
            { text: 'Shall we start?', t0: 100, t1: 300 },
            { text: 'Yes, go ahead.', t0: 400, t1: 600 },
          ],
        });
        diarize.mockResolvedValue({
          speakerCount: 2,
          segments: [
            { start: 0, end: 3.5, speakerId: 0 },
            { start: 3.5, end: 7, speakerId: 1 },
          ],
          embeddings: { 0: [1, 0], 1: [0, 1] },
        });
      });

      it('labels its speakers while the recording is still on disk', async () => {
        let recordingAtSpeakerPass = false;
        diarize.mockImplementationOnce(async () => {
          recordingAtSpeakerPass = filesOnDisk.has(RECORDING);
          return {
            speakerCount: 2,
            segments: [
              { start: 0, end: 3.5, speakerId: 0 },
              { start: 3.5, end: 7, speakerId: 1 },
            ],
            embeddings: { 0: [1, 0], 1: [0, 1] },
          };
        });

        await finalize({ utterances: [] });

        expect(recordingAtSpeakerPass).toBe(true);
        expect(saved.map((row) => row.text)).toEqual(['Shall we start?', 'Yes, go ahead.']);
        expect(lastLabels()).toEqual(['speaker_0', 'speaker_1']);
        expect(statuses).toEqual(['transcribing', 'diarizing', 'done']);
        expect(filesOnDisk.has(RECORDING)).toBe(false);
      });

      it('is saved unlabelled when the speaker model is not installed', async () => {
        modelDownloaded = false;

        await finalize({ utterances: [] });

        expect(diarize).not.toHaveBeenCalled();
        expect(lastLabels()).toEqual([null, null]);
        expect(status).toBe('done');
      });

      it('is saved unlabelled, and done, when the speaker pass fails', async () => {
        diarize.mockRejectedValue(new Error('diarizer crashed'));

        await finalize({ utterances: [] });

        expect(lastLabels()).toEqual([null, null]);
        expect(status).toBe('done');
      });
    });
  });

  it('leaves what Stop could not transcribe owed with no failed attempt, so the next resume runs', async () => {
    mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));

    await finalize({
      utterances: [utterance('Hi.', 0, 2000)],
      droppedWindows: [{ startMs: 10_000, endMs: 20_000 }],
    });

    const written = JSON.parse(fileContents.get(SIDECAR) ?? '{}');
    expect(written.windows).toEqual([{ startMs: 10_000, endMs: 20_000 }]);
    expect(written.attempts ?? 0).toBe(0);
  });

  describe('resuming a backfill at launch', () => {
    const owe = (windows: { startMs: number; endMs: number }[]): void => {
      filesOnDisk.add(SIDECAR);
      fileContents.set(SIDECAR, JSON.stringify({ version: 1, windows }));
    };
    const liveRow = (text: string, startMs: number, sortOrder: number) => ({
      ...segment(text),
      id: 100 + sortOrder,
      startMs,
      endMs: startMs + 1000,
      speakerLabel: 'SPEAKER_00',
      sortOrder,
    });

    beforeEach(() => {
      status = 'done';
      (notesRepository.getSegments as jest.Mock).mockReturnValue([
        liveRow('Before.', 0, 0),
        liveRow('After.', 200_000, 1),
      ]);
    });

    it('merges the owed audio into the saved transcript and deletes the recording', async () => {
      owe([{ startMs: 100_000, endMs: 110_000 }]);

      await useNotesStore.getState().resumeMeetingBackfill(7);

      expect(mockExtractWavRange).toHaveBeenCalledWith(RECORDING, 100_000, 110_000);
      expect(savedTexts(0)).toEqual(['Before.', expect.stringContaining('Backfilled'), 'After.']);
      // The saved rows keep their speakers; only their order numbers move.
      expect((notesRepository.replaceSegments as jest.Mock).mock.calls[0][1][0]).toEqual(
        expect.objectContaining({ text: 'Before.', speakerLabel: 'SPEAKER_00', startMs: 0 }),
      );
      expect(status).toBe('done');
      expect(filesOnDisk.has(RECORDING)).toBe(false);
      expect(filesOnDisk.has(SIDECAR)).toBe(false);
      expect(note?.sourceFile).toBeNull();
    });

    it('keeps the recording and what is still owed when pieces fail again', async () => {
      owe([
        { startMs: 10_000, endMs: 20_000 },
        { startMs: 30_000, endMs: 40_000 },
      ]);
      mockCloudTranscribe.mockImplementation(async ({ audioUri }: { audioUri: string }) => {
        if (audioUri.endsWith('range-10000.wav')) return { text: 'Recovered.', duration: 0 };
        throw new Error('Network request failed');
      });

      await useNotesStore.getState().resumeMeetingBackfill(7);

      expect(savedTexts(0)).toEqual(['Before.', 'Recovered.', 'After.']);
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(note?.sourceFile).toBe(RECORDING);
      expect(sidecarWindows()).toEqual([{ startMs: 30_000, endMs: 40_000 }]);
    });

    it.each([null, 'SPEAKER_01'])(
      'does not add a piece a killed earlier run already merged (speaker %s)',
      async (speakerLabel) => {
        owe([{ startMs: 100_000, endMs: 110_000 }]);
        (notesRepository.getSegments as jest.Mock).mockReturnValue([
          liveRow('Before.', 0, 0),
          { ...liveRow('Merged earlier.', 100_000, 1), endMs: 110_000, speakerLabel },
          liveRow('After.', 200_000, 2),
        ]);

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(savedTexts(0)).toEqual(['Before.', 'Merged earlier.', 'After.']);
        expect(filesOnDisk.has(RECORDING)).toBe(false);
      },
    );

    it('does nothing for a deleted note, a note not done, or no owed audio', async () => {
      owe([{ startMs: 10_000, endMs: 20_000 }]);
      note = { ...note, deletedAt: '2026-11-24' };
      await useNotesStore.getState().resumeMeetingBackfill(7);
      note = { ...note, deletedAt: null };
      status = 'failed';
      await useNotesStore.getState().resumeMeetingBackfill(7);
      status = 'done';
      owe([]);
      await useNotesStore.getState().resumeMeetingBackfill(7);

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
      expect(filesOnDisk.has(RECORDING)).toBe(true);
    });

    it('uploads nothing for a meeting that may not use the cloud', async () => {
      owe([{ startMs: 10_000, endMs: 20_000 }]);
      // Signed out: the audio stays on the phone until the cloud is allowed again.
      mockAuthState.user = null;
      await useNotesStore.getState().resumeMeetingBackfill(7);
      mockAuthState.user = signedInUser;
      note = { ...note, isPrivate: 1 };
      await useNotesStore.getState().resumeMeetingBackfill(7);

      expect(mockExtractWavRange).not.toHaveBeenCalled();
      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(sidecarWindows()).toEqual([{ startMs: 10_000, endMs: 20_000 }]);
    });

    it('runs one resume at a time for a note', async () => {
      owe([{ startMs: 100_000, endMs: 110_000 }]);

      await Promise.all([
        useNotesStore.getState().resumeMeetingBackfill(7),
        useNotesStore.getState().resumeMeetingBackfill(7),
      ]);

      expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
      expect(notesRepository.replaceSegments).toHaveBeenCalledTimes(1);
    });

    it('keeps the recording when what is still owed cannot be written again', async () => {
      owe([{ startMs: 10_000, endMs: 20_000 }]);
      mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));
      mockWriteAsStringAsync.mockRejectedValue(new Error('disk full'));

      await useNotesStore.getState().resumeMeetingBackfill(7);

      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(sidecarWindows()).toEqual([{ startMs: 10_000, endMs: 20_000 }]);
    });

    it('writes nothing for a note deleted while the owed audio was transcribed', async () => {
      owe([{ startMs: 10_000, endMs: 20_000 }]);
      mockCloudTranscribe.mockImplementation(async () => {
        note = { ...note, deletedAt: '2026-11-24' };
        return { text: 'Late.', duration: 0 };
      });

      await useNotesStore.getState().resumeMeetingBackfill(7);

      expect(notesRepository.replaceSegments).not.toHaveBeenCalled();
    });

    describe('retries', () => {
      const NOW = 50_000_000;
      const MIN = 60_000;
      const sidecar = (): Record<string, unknown> => JSON.parse(fileContents.get(SIDECAR) ?? '{}');
      let nowSpy: jest.SpyInstance<number, []>;

      beforeEach(() => {
        nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
      });
      afterEach(() => nowSpy.mockRestore());

      it('counts a resume that gets nothing through and waits before the next', async () => {
        owe([{ startMs: 10_000, endMs: 20_000 }]);
        mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));

        await useNotesStore.getState().resumeMeetingBackfill(7);
        expect(sidecar()).toMatchObject({ attempts: 1, lastAttemptAt: NOW });
        expect(mockCloudTranscribe).toHaveBeenCalledTimes(2); // one piece, tried twice

        nowSpy.mockReturnValue(NOW + 5 * MIN - 1);
        await useNotesStore.getState().resumeMeetingBackfill(7);
        expect(mockCloudTranscribe).toHaveBeenCalledTimes(2);

        nowSpy.mockReturnValue(NOW + 5 * MIN);
        await useNotesStore.getState().resumeMeetingBackfill(7);
        expect(mockCloudTranscribe).toHaveBeenCalledTimes(4);
        expect(sidecar()).toMatchObject({ attempts: 2, lastAttemptAt: NOW + 5 * MIN });
        expect(filesOnDisk.has(RECORDING)).toBe(true);
      });

      it('starts the count again after a resume that gets a piece through', async () => {
        filesOnDisk.add(SIDECAR);
        fileContents.set(
          SIDECAR,
          JSON.stringify({
            version: 1,
            windows: [
              { startMs: 10_000, endMs: 20_000 },
              { startMs: 30_000, endMs: 40_000 },
            ],
            attempts: 3,
            lastAttemptAt: NOW - 6 * 60 * MIN,
          }),
        );
        mockCloudTranscribe.mockImplementation(async ({ audioUri }: { audioUri: string }) => {
          if (audioUri.endsWith('range-10000.wav')) return { text: 'Recovered.', duration: 0 };
          throw new Error('Network request failed');
        });

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(sidecar()).toMatchObject({
          windows: [{ startMs: 30_000, endMs: 40_000 }],
          attempts: 0,
        });
      });

      it('does not count a resume paused for a meeting', async () => {
        filesOnDisk.add(SIDECAR);
        fileContents.set(
          SIDECAR,
          JSON.stringify({
            version: 1,
            windows: [{ startMs: 0, endMs: 250_000 }],
            attempts: 1,
            lastAttemptAt: NOW - 5 * MIN,
          }),
        );

        await useNotesStore.getState().resumeMeetingBackfill(7, { shouldStop: () => true });

        expect(mockCloudTranscribe).not.toHaveBeenCalled();
        expect(sidecar()).toMatchObject({ attempts: 1, lastAttemptAt: NOW - 5 * MIN });
        expect(filesOnDisk.has(RECORDING)).toBe(true);
      });

      it('stops between pieces once a meeting starts, keeping the rest owed', async () => {
        owe([{ startMs: 0, endMs: 250_000 }]);
        let capturing = false;
        mockCloudTranscribe.mockImplementation(async () => {
          capturing = true;
          return { text: 'First piece.', duration: 0 };
        });

        await useNotesStore.getState().resumeMeetingBackfill(7, { shouldStop: () => capturing });

        expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
        expect(sidecar()).toMatchObject({
          windows: [
            { startMs: 120_000, endMs: 240_000 },
            { startMs: 240_000, endMs: 250_000 },
          ],
          attempts: 0,
        });
        expect(filesOnDisk.has(RECORDING)).toBe(true);
      });
    });

    describe('the title and summary', () => {
      const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
      const wroteTitle = (): boolean =>
        (notesRepository.updateNote as jest.Mock).mock.calls.some(
          ([, updates]) => updates.title !== undefined,
        );

      beforeEach(() => {
        mockConfigState.config.autoGenerateNoteTitle = true;
        (notesRepository.getActions as jest.Mock).mockReturnValue([
          { id: 1, name: 'Generate Notes', prompt: 'Transform this meeting.', isDefault: 1 },
        ]);
        owe([{ startMs: 100_000, endMs: 110_000 }]);
      });

      it('brings a placeholder title and a missing summary up to date once the audio is in', async () => {
        // Stopped offline: both failed then, so the note kept the default title and no summary.
        // The user's own notes make even two lines of transcript worth summarizing.
        note = { ...note, content: 'Renewal is due in March.' };
        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(mockGenerateNoteTitle).toHaveBeenCalledWith('Before. After.', {
          allowCloudFallback: true,
          isPrivateNote: false,
        });
        expect(notesRepository.updateNote).toHaveBeenCalledWith(7, {
          title: 'Generated meeting title',
        });
        expect(notesRepository.updateNote).toHaveBeenCalledWith(
          7,
          expect.objectContaining({ enhancedContent: 'Generated meeting notes' }),
        );
      });

      it('keeps a title the user gave the note and a summary it already has', async () => {
        note = { ...note, title: 'Q3 planning', enhancedContent: '## My notes' };

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
        expect(ReasoningService.processText).not.toHaveBeenCalled();
        expect(notesRepository.updateNote).not.toHaveBeenCalled();
      });

      it('keeps a title the user typed while the new one was generated', async () => {
        mockGenerateNoteTitle.mockImplementationOnce(async () => {
          note = { ...note, title: 'Renamed' };
          return 'Generated meeting title';
        });

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(wroteTitle()).toBe(false);
      });

      it('writes no title to a note deleted while it was generated', async () => {
        mockGenerateNoteTitle.mockImplementationOnce(async () => {
          note = { ...note, deletedAt: '2026-11-26T12:00:00.000Z' };
          return 'Generated meeting title';
        });

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(wroteTitle()).toBe(false);
      });

      it('keeps the title the resume gave a recovered meeting when recovery finishes its notes', async () => {
        await useNotesStore.getState().resumeMeetingBackfill(7);
        note = { ...note, title: 'Generated meeting title' };
        mockGenerateNoteTitle.mockClear();

        await useNotesStore.getState().finishRecoveredMeetingNotes(7);

        expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
      });

      it('leaves them alone when nothing got through', async () => {
        mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
        expect(ReasoningService.processText).not.toHaveBeenCalled();
      });

      it('leaves them to the run that finishes the audio when a meeting paused this one', async () => {
        owe([{ startMs: 0, endMs: 250_000 }]);
        let capturing = false;
        mockCloudTranscribe.mockImplementation(async () => {
          capturing = true;
          return { text: 'First piece.', duration: 0 };
        });

        await useNotesStore.getState().resumeMeetingBackfill(7, { shouldStop: () => capturing });

        expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
        expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
        expect(ReasoningService.processText).not.toHaveBeenCalled();
      });

      it('uses no cloud for them when the account changed during the upload', async () => {
        mockCloudTranscribe.mockImplementation(async () => {
          mockAuthState.user = { ...signedInUser, id: 'user-2' };
          return { text: 'Backfilled.', duration: 0 };
        });

        await useNotesStore.getState().resumeMeetingBackfill(7);

        expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
        expect(ReasoningService.processText).not.toHaveBeenCalled();
        expect(notesRepository.updateNote).toHaveBeenCalledWith(7, {
          title: 'Local fallback title',
        });
      });

      it('lets the next run start while they are generated', async () => {
        owe([
          { startMs: 100_000, endMs: 110_000 },
          { startMs: 150_000, endMs: 160_000 },
        ]);
        mockCloudTranscribe.mockImplementation(async ({ audioUri }: { audioUri: string }) => {
          if (audioUri.endsWith('range-150000.wav')) throw new Error('Network request failed');
          return { text: 'First.', duration: 0 };
        });
        let releaseTitle: (title: string) => void = () => undefined;
        mockGenerateNoteTitle.mockImplementationOnce(
          () =>
            new Promise<string>((resolve) => {
              releaseTitle = resolve;
            }),
        );

        const first = useNotesStore.getState().resumeMeetingBackfill(7);
        for (let i = 0; i < 50 && mockGenerateNoteTitle.mock.calls.length === 0; i += 1) {
          await flush();
        }
        expect(mockGenerateNoteTitle).toHaveBeenCalledTimes(1);

        mockCloudTranscribe.mockResolvedValue({ text: 'Second.', duration: 0 });
        // The second run uploads at once; only its wait for the note's one summary pass is held.
        const second = useNotesStore.getState().resumeMeetingBackfill(7);
        for (let i = 0; i < 50 && filesOnDisk.has(RECORDING); i += 1) {
          await flush();
        }

        expect(mockExtractWavRange).toHaveBeenLastCalledWith(RECORDING, 150_000, 160_000);
        expect(filesOnDisk.has(RECORDING)).toBe(false);
        expect(mockGenerateNoteTitle).toHaveBeenCalledTimes(1);
        releaseTitle('Late title');
        await first;
        await second;
      });
    });

    it('never throws', async () => {
      owe([{ startMs: 10_000, endMs: 20_000 }]);
      (notesRepository.getNoteById as jest.Mock).mockImplementation(() => {
        throw new Error('/private/db');
      });

      await expect(useNotesStore.getState().resumeMeetingBackfill(7)).resolves.toBeUndefined();
    });
  });

  describe('retry', () => {
    beforeEach(() => {
      status = 'failed';
    });

    it('retries a cloud meeting from its recording through the cloud', async () => {
      await useNotesStore.getState().retryMeetingTranscription(7);

      expect(mockProcessMeeting).not.toHaveBeenCalled();
      expect(mockCloudTranscribe).toHaveBeenCalledWith(
        expect.objectContaining({ audioUri: RECORDING, provider: 'cloud' }),
      );
      expect(savedTexts(0)).toEqual(['Whole recording.']);
      expect(status).toBe('done');
    });

    it('deletes the recording after a successful retry', async () => {
      await useNotesStore.getState().retryMeetingTranscription(7);

      expect(filesOnDisk.has(RECORDING)).toBe(false);
      expect(note?.sourceFile).toBeNull();
    });

    it('keeps the recording when the note ends failed', async () => {
      mockCloudTranscribe.mockRejectedValue(new Error('Network request failed'));

      await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toThrow(
        'Network',
      );

      expect(status).toBe('failed');
      expect(mockDeleteAsync).not.toHaveBeenCalled();
      expect(note?.sourceFile).toBe(RECORDING);
    });

    it('keeps the saved live transcript when the retry hears no speech', async () => {
      mockCloudTranscribe.mockRejectedValue(new Error('No speech detected'));
      (notesRepository.getSegments as jest.Mock).mockReturnValue([
        { ...segment('Saved live.'), speakerLabel: null },
      ]);

      await useNotesStore.getState().retryMeetingTranscription(7);

      expect(savedTexts(0)).toEqual(['Saved live.']);
      expect(status).toBe('done');
    });

    it('still retries an on-device meeting through the on-device pipeline', async () => {
      note = { ...note, diarizationEnabled: 1 };

      await useNotesStore.getState().retryMeetingTranscription(7);

      expect(mockProcessMeeting).toHaveBeenCalled();
      expect(mockCloudTranscribe).not.toHaveBeenCalled();
    });
  });

  describe('a meeting waiting for the connection', () => {
    const NOW = 50_000_000;
    const MIN = 60_000;
    let nowSpy: jest.SpyInstance<number, []>;
    const sidecar = (): Record<string, unknown> => JSON.parse(fileContents.get(SIDECAR) ?? '{}');
    const awaitConnection = (
      accountId: string | null = 'user-1',
      retry: { attempts: number; lastAttemptAt: number } | null = null,
    ): void => {
      filesOnDisk.add(SIDECAR);
      fileContents.set(
        SIDECAR,
        JSON.stringify({
          version: 1,
          windows: [],
          awaitingConnection: { accountId },
          ...(retry ?? {}),
        }),
      );
    };
    const resume = (shouldStop?: () => boolean): Promise<void> =>
      useNotesStore.getState().resumeMeetingBackfill(7, { shouldStop });
    const waiting = (): Promise<boolean> => useNotesStore.getState().isMeetingAwaitingConnection(7);

    beforeEach(() => {
      status = 'failed';
      awaitConnection();
      nowSpy = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });
    afterEach(() => nowSpy.mockRestore());

    it('transcribes the whole recording once online, then finishes like any meeting', async () => {
      await resume();

      expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
      expect(mockCloudTranscribe).toHaveBeenCalledWith(
        expect.objectContaining({ audioUri: RECORDING, provider: 'cloud', purpose: 'meeting' }),
      );
      expect(savedTexts(0)).toEqual(['Whole recording.']);
      expect(status).toBe('done');
      expect(mockLogTranscriptionCompleted).toHaveBeenCalledWith({
        source: 'meeting',
        provider: 'cloud',
      });
      expect(filesOnDisk.has(RECORDING)).toBe(false);
      expect(filesOnDisk.has(SIDECAR)).toBe(false);
      expect(note?.sourceFile).toBeNull();
      await expect(waiting()).resolves.toBe(false);
    });

    it('is transcribing, never done, while the upload runs', async () => {
      let statusDuringUpload = '';
      mockCloudTranscribe.mockImplementation(async () => {
        statusDuringUpload = status;
        return { text: 'Whole recording.', duration: 0 };
      });

      await resume();

      expect(statusDuringUpload).toBe('transcribing');
    });

    it('keeps waiting offline, uploading nothing and counting nothing', async () => {
      mockNetworkState.mockResolvedValue({ isConnected: false });

      await resume();

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(status).toBe('failed');
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(sidecar().attempts ?? 0).toBe(0);
      await expect(waiting()).resolves.toBe(true);
    });

    it('runs once when two triggers arrive together', async () => {
      await Promise.all([
        resume(),
        resume(),
        useNotesStore.getState().retryMeetingTranscription(7),
      ]);

      expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
      expect(status).toBe('done');
    });

    it('does not start while a meeting is being captured, and counts nothing', async () => {
      await resume(() => true);

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(sidecar().attempts ?? 0).toBe(0);
    });

    it('ends failed with Retry after a server failure, and waits out the backoff', async () => {
      mockCloudTranscribe.mockRejectedValue(new Error('Server refused'));

      await resume();
      expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);
      expect(status).toBe('failed');
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(sidecar()).toMatchObject({ attempts: 1, lastAttemptAt: NOW });
      // Online and refused: no longer just waiting for a connection.
      await expect(waiting()).resolves.toBe(false);

      nowSpy.mockReturnValue(NOW + 5 * MIN - 1);
      await resume();
      expect(mockCloudTranscribe).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(NOW + 5 * MIN);
      await resume();
      expect(mockCloudTranscribe).toHaveBeenCalledTimes(2);
      expect(sidecar()).toMatchObject({ attempts: 2, lastAttemptAt: NOW + 5 * MIN });
    });

    it('counts an attempt before the upload, so one that kills the app still backs off', async () => {
      let attemptsAtUpload: unknown = null;
      mockCloudTranscribe.mockImplementation(async () => {
        attemptsAtUpload = sidecar().attempts;
        return { text: 'Whole recording.', duration: 0 };
      });

      await resume();

      expect(attemptsAtUpload).toBe(1);
    });

    it('never uploads under another account, and leaves the note Retry', async () => {
      awaitConnection('user-2');

      await resume();

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(status).toBe('failed');
      expect(filesOnDisk.has(RECORDING)).toBe(true);
      expect(filesOnDisk.has(SIDECAR)).toBe(false);
      await expect(waiting()).resolves.toBe(false);
    });

    it('keeps waiting while signed out, for the next sign-in to decide', async () => {
      // Your own provider keys keep the cloud allowed with no one signed in.
      mockConfigState.config.inference = { notes: { mode: 'providers' } };
      mockAuthState.user = null;

      await resume();

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(filesOnDisk.has(SIDECAR)).toBe(true);
    });

    it('uploads nothing for a meeting that may not use the cloud', async () => {
      note = { ...note, isPrivate: 1 };

      await resume();

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
      expect(filesOnDisk.has(SIDECAR)).toBe(true);
    });

    it('drops the mark once the transcript is in, even if the recording stays on disk', async () => {
      mockDeleteAsync.mockImplementation(async (uri: string) => {
        if (uri !== RECORDING) filesOnDisk.delete(uri);
      });

      await resume();

      expect(status).toBe('done');
      expect(filesOnDisk.has(SIDECAR)).toBe(false);
    });

    it('leaves a note whose Retry is running to that Retry', async () => {
      status = 'transcribing';

      await resume();

      expect(mockCloudTranscribe).not.toHaveBeenCalled();
    });

    describe('Retry', () => {
      it('offline uploads nothing and keeps the note waiting', async () => {
        mockNetworkState.mockResolvedValue({ isConnected: false });

        await expect(useNotesStore.getState().retryMeetingTranscription(7)).resolves.toBe(
          'waiting-for-connection',
        );

        expect(mockCloudTranscribe).not.toHaveBeenCalled();
        expect(status).toBe('failed');
        await expect(waiting()).resolves.toBe(true);
      });

      it('offline after a server failure waits for the connection again', async () => {
        fileContents.delete(SIDECAR);
        filesOnDisk.delete(SIDECAR);
        mockNetworkState.mockResolvedValue({ isConnected: false });

        await useNotesStore.getState().retryMeetingTranscription(7);

        expect(sidecar()).toEqual({
          version: 1,
          windows: [],
          awaitingConnection: { accountId: 'user-1' },
        });
        await expect(waiting()).resolves.toBe(true);
      });

      it('offline says so, uploading nothing, when the wait cannot be recorded', async () => {
        mockNetworkState.mockResolvedValue({ isConnected: false });
        mockWriteAsStringAsync.mockRejectedValue(new Error('disk full'));

        await expect(useNotesStore.getState().retryMeetingTranscription(7)).rejects.toThrow(
          "You're offline",
        );

        expect(mockCloudTranscribe).not.toHaveBeenCalled();
        expect(status).toBe('failed');
      });

      it('online transcribes at once', async () => {
        await expect(useNotesStore.getState().retryMeetingTranscription(7)).resolves.toBe(
          'transcribed',
        );

        expect(status).toBe('done');
        expect(filesOnDisk.has(SIDECAR)).toBe(false);
      });

      it('offline still runs an on-device meeting, which needs no connection', async () => {
        note = { ...note, diarizationEnabled: 1 };
        mockNetworkState.mockResolvedValue({ isConnected: false });

        await useNotesStore.getState().retryMeetingTranscription(7);

        expect(mockProcessMeeting).toHaveBeenCalled();
      });
    });

    describe('isMeetingAwaitingConnection', () => {
      it('is false for a done note, a note with no mark, or owed windows', async () => {
        status = 'done';
        await expect(waiting()).resolves.toBe(false);
        status = 'failed';
        filesOnDisk.delete(SIDECAR);
        await expect(waiting()).resolves.toBe(false);
        filesOnDisk.add(SIDECAR);
        fileContents.set(
          SIDECAR,
          JSON.stringify({ version: 1, windows: [{ startMs: 0, endMs: 1 }] }),
        );
        await expect(waiting()).resolves.toBe(false);
      });
    });
  });
});

describe('live cloud meeting transcript', () => {
  beforeEach(() => {
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('recording');
  });

  it('ignores a live utterance once the meeting is no longer recording', () => {
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReturnValue('done');

    useNotesStore
      .getState()
      .appendCloudMeetingUtterance(
        7,
        { itemId: 'late', text: 'Too late.', startMs: 0, endMs: 1 },
        0,
        0,
      );

    expect(notesRepository.appendSegments).not.toHaveBeenCalled();
  });

  it('saves a live utterance with its own timing', () => {
    useNotesStore
      .getState()
      .appendCloudMeetingUtterance(
        7,
        { itemId: 'u-3', text: '  Ship it. ', startMs: 4000, endMs: 6500 },
        2,
        9000,
      );

    expect(notesRepository.appendSegments).toHaveBeenCalledWith(7, [
      expect.objectContaining({
        noteId: 7,
        text: 'Ship it.',
        startMs: 4000,
        endMs: 6500,
        sortOrder: 2,
        speakerLabel: null,
      }),
    ]);
  });

  it('falls back to the captured clock when the server sent no timing', () => {
    useNotesStore
      .getState()
      .appendCloudMeetingUtterance(
        7,
        { itemId: 'u-1', text: 'No timing.', startMs: null, endMs: null },
        0,
        61_000,
      );

    expect(notesRepository.appendSegments).toHaveBeenCalledWith(7, [
      expect.objectContaining({ startMs: 61_000, endMs: 61_000, sortOrder: 0 }),
    ]);
  });

  it('reports a failed write and does not throw', () => {
    (notesRepository.appendSegments as jest.Mock).mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    expect(() =>
      useNotesStore
        .getState()
        .appendCloudMeetingUtterance(
          7,
          { itemId: 'u-1', text: 'Secret words.', startMs: 0, endMs: 1 },
          0,
          0,
        ),
    ).not.toThrow();

    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { feature: 'meeting-live-transcript' },
    });
  });

  it('keeps a transcript recovered mid-post-pass through legal status moves', () => {
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReset().mockReturnValue('diarizing');
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      { ...segment('One.'), id: 1, startMs: 0, endMs: 900, speakerLabel: null, sortOrder: 0 },
    ]);

    useNotesStore.getState().keepCloudMeetingTranscript(7);

    expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledTimes(1);
    expect(notesRepository.setTranscriptionStatus).toHaveBeenCalledWith(7, 'done');
  });

  it('keeps a recovered transcript and marks the note done', () => {
    (notesRepository.getTranscriptionStatus as jest.Mock)
      .mockReset()
      .mockReturnValueOnce('recording') // keep reads where the meeting stopped
      .mockReturnValueOnce('recording')
      .mockReturnValueOnce('transcribing');
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      { ...segment('One.'), id: 1, startMs: 0, endMs: 900, speakerLabel: null, sortOrder: 0 },
      { ...segment('Two.'), id: 2, startMs: 1000, endMs: 2000, speakerLabel: null, sortOrder: 1 },
    ]);

    useNotesStore.getState().keepCloudMeetingTranscript(7);

    expect(notesRepository.setTranscriptionStatus).toHaveBeenNthCalledWith(1, 7, 'transcribing');
    expect(notesRepository.setTranscriptionStatus).toHaveBeenNthCalledWith(2, 7, 'done');
    // Re-saved so the kept transcript is marked for sync like a normal Stop.
    expect(notesRepository.replaceSegments).toHaveBeenCalledWith(7, [
      { noteId: 7, text: 'One.', startMs: 0, endMs: 900, speakerLabel: null, sortOrder: 0 },
      { noteId: 7, text: 'Two.', startMs: 1000, endMs: 2000, speakerLabel: null, sortOrder: 1 },
    ]);
  });

  it('keeps a recovered transcript in the order spoken, not the order it was saved in', () => {
    (notesRepository.getTranscriptionStatus as jest.Mock).mockReset().mockReturnValue('diarizing');
    // Live rows are numbered as each utterance finishes: a retired leg's last turn comes late.
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      {
        ...segment('New leg.'),
        id: 1,
        startMs: 60_000,
        endMs: 62_000,
        speakerLabel: null,
        sortOrder: 0,
      },
      {
        ...segment('Retired leg.'),
        id: 2,
        startMs: 58_000,
        endMs: 60_500,
        speakerLabel: null,
        sortOrder: 1,
      },
    ]);

    useNotesStore.getState().keepCloudMeetingTranscript(7);

    expect(notesRepository.replaceSegments).toHaveBeenCalledWith(7, [
      {
        noteId: 7,
        text: 'Retired leg.',
        startMs: 58_000,
        endMs: 60_500,
        speakerLabel: null,
        sortOrder: 0,
      },
      {
        noteId: 7,
        text: 'New leg.',
        startMs: 60_000,
        endMs: 62_000,
        speakerLabel: null,
        sortOrder: 1,
      },
    ]);
  });
});

describe('runMeetingPipeline', () => {
  it('logs a persisted local meeting transcription', async () => {
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Transcript')]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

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
    await summarySettled();

    expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(7, {
      sourceFile: 'file://meeting.wav',
    });
    expect(mockProcessMeeting).toHaveBeenCalledWith(
      {
        noteId: 7,
        wavUri: 'file://meeting.wav',
        expectedSpeakerCount: 2,
        language: undefined,
        languages: [],
      },
      expect.objectContaining({
        repo: expect.objectContaining({
          setTranscriptionStatus: expect.any(Function),
        }),
      }),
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

  it("gives on-device transcription the user's dictionary as its prompt", async () => {
    (buildDictationHintTiers as jest.Mock).mockReturnValueOnce([['Piha'], ['Gizmo'], []]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    const [, deps] = mockProcessMeeting.mock.calls[0] as [
      unknown,
      { transcribe: (uri: string, opts: { wordTimestamps: boolean }) => unknown },
    ];
    deps.transcribe('file://meeting.wav', { wordTimestamps: true });
    expect(mockLocalTranscribe).toHaveBeenCalledWith('file://meeting.wav', {
      language: undefined,
      wordTimestamps: true,
      prompt: 'Gizmo, Piha',
    });
  });

  it('sends on-device transcription no prompt when the dictionary is empty', async () => {
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    const [, deps] = mockProcessMeeting.mock.calls[0] as [
      unknown,
      { transcribe: (uri: string, opts: { wordTimestamps: boolean }) => unknown },
    ];
    deps.transcribe('file://meeting.wav', { wordTimestamps: true });
    expect(mockLocalTranscribe).toHaveBeenCalledWith('file://meeting.wav', {
      language: undefined,
      wordTimestamps: true,
    });
  });

  it('does not increment transcriptRevision when identification applies no writes', async () => {
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(useNotesStore.getState().transcriptRevision).toBe(0);
  });

  it('releases local ASR models before running speaker diarization', async () => {
    const callOrder: string[] = [];
    mockLocalCleanup.mockImplementationOnce(async () => {
      callOrder.push('asr-cleanup');
    });
    const mockDiarize = jest.fn(async () => {
      callOrder.push('diarize');
      return { segments: [], embeddings: {} };
    });
    mockGetDiarizer.mockReturnValue({
      isAvailable: () => true,
      diarize: mockDiarize,
      isModelDownloaded: jest.fn(async () => true),
      downloadModel: jest.fn(async () => undefined),
      deleteModel: jest.fn(async () => undefined),
    });
    mockProcessMeeting.mockImplementationOnce(async (_input, deps) => {
      await deps.diarizer.diarize('file://meeting.wav', 2);
      return { speakerEmbeddingsByLabel: {} };
    });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(callOrder).toEqual(['asr-cleanup', 'diarize']);
  });

  it('still runs speaker diarization when local ASR cleanup rejects', async () => {
    mockLocalCleanup.mockRejectedValueOnce(new Error('cleanup failed'));
    const mockDiarize = jest.fn(async () => ({ segments: [], embeddings: {} }));
    mockGetDiarizer.mockReturnValue({
      isAvailable: () => true,
      diarize: mockDiarize,
      isModelDownloaded: jest.fn(async () => true),
      downloadModel: jest.fn(async () => undefined),
      deleteModel: jest.fn(async () => undefined),
    });
    mockProcessMeeting.mockImplementationOnce(async (_input, deps) => {
      await deps.diarizer.diarize('file://meeting.wav', 2);
      return { speakerEmbeddingsByLabel: {} };
    });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(mockDiarize).toHaveBeenCalledWith('file://meeting.wav', 2);
  });

  it('releases local ASR models after processMeeting when skipDiarization is true', async () => {
    await useNotesStore
      .getState()
      .runMeetingPipeline(7, 'file://meeting.wav', 2, { skipDiarization: true });

    expect(mockLocalCleanup).toHaveBeenCalledTimes(1);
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
        languages: [],
        shouldAbort: expect.any(Function),
      },
      expect.objectContaining({
        repo: expect.objectContaining({
          setTranscriptionStatus: expect.any(Function),
        }),
      }),
    );
    expect(mockLogTranscriptionCompleted).toHaveBeenCalledWith({
      source: 'meeting',
      provider: 'local',
    });
  });

  describe('the recording', () => {
    const recordingUri = 'file:///app/documents/meeting-7.wav';
    const meetingWithRecording = {
      id: 7,
      title: 'Untitled meeting',
      noteType: 'meeting',
      sourceFile: recordingUri,
      deletedAt: null,
      isPrivate: 0,
      participants: null,
    };

    beforeEach(() => {
      (notesRepository.getNoteById as jest.Mock).mockReturnValue(meetingWithRecording);
    });

    it('deletes the recording once an on-device meeting is done', async () => {
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Transcript')]);

      await useNotesStore.getState().runMeetingPipeline(7, recordingUri, 2);
      await summarySettled();

      expect(mockDeleteAsync.mock.calls.filter(([uri]) => uri === recordingUri)).toHaveLength(1);
      expect(notesRepository.updateNoteMeta).toHaveBeenCalledWith(7, { sourceFile: null });
    });

    it('keeps the recording when the on-device pipeline fails', async () => {
      mockProcessMeeting.mockImplementationOnce(async () => {
        notesRepository.setTranscriptionStatus(7, 'failed');
        throw new Error('transcription failed');
      });

      await expect(useNotesStore.getState().runMeetingPipeline(7, recordingUri, 2)).rejects.toThrow(
        'transcription failed',
      );

      expect(notesRepository.setTranscriptionStatus).toHaveBeenLastCalledWith(7, 'failed');
      expect(mockDeleteAsync).not.toHaveBeenCalledWith(recordingUri, expect.anything());
      expect(notesRepository.updateNoteMeta).not.toHaveBeenCalledWith(7, { sourceFile: null });
    });

    it('still identifies speakers before the recording goes', async () => {
      mockConfigState.config.autoGenerateNoteTitle = true;
      mockAuthState.user = signedInUser;
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment('Transcript')]);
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

      await useNotesStore.getState().runMeetingPipeline(7, recordingUri, 2);
      await summarySettled();

      expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(
        10,
        expect.objectContaining({ profileId: 99 }),
      );
      // The pipeline's embeddings stay in memory for That's me once the file is gone.
      expect(useNotesStore.getState().meetingSpeakerEmbeddingsByNoteId[7]).toEqual({
        speaker_0: [1, 0],
      });
      const identifiedAt = (notesRepository.updateSpeaker as jest.Mock).mock.invocationCallOrder[0];
      const deletedAt = mockDeleteAsync.mock.invocationCallOrder[0];
      const titledAt = mockGenerateNoteTitle.mock.invocationCallOrder[0];
      expect(identifiedAt).toBeLessThan(deletedAt);
      expect(deletedAt).toBeLessThan(titledAt);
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
    await summarySettled();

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
    await summarySettled();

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
    await summarySettled();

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
    await summarySettled();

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
    await summarySettled();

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
    await summarySettled();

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

  describe('with nothing to summarize', () => {
    const emptyMeeting = (content = '') => ({
      id: 7,
      title: 'Planning Sync',
      content,
      noteType: 'meeting',
      isPrivate: 0,
      deletedAt: null,
      enhancedContent: null,
      enhancedAtContentHash: null,
    });
    const notesRequests = (): unknown[] =>
      (ReasoningService.processText as jest.Mock).mock.calls.filter(
        ([request]) => request.temperature === 0.3,
      );
    const savedNothingToSummarize = (): void => {
      // Not the plain input hash, which a note whose notes were emptied keeps.
      expect(notesRepository.updateNote).toHaveBeenCalledWith(7, {
        enhancedAtContentHash: expect.stringMatching(/^nothing-to-summarize:.+/),
      });
      expect(notesRepository.updateNote).not.toHaveBeenCalledWith(
        7,
        expect.objectContaining({ enhancedContent: expect.anything() }),
      );
    };

    beforeEach(() => {
      mockAuthState.user = signedInUser;
      (notesRepository.getActions as jest.Mock).mockReturnValue([
        { id: 1, name: 'Generate Notes', prompt: 'Transform this meeting.', isDefault: 1 },
      ]);
      (notesRepository.getNoteById as jest.Mock).mockReturnValue(emptyMeeting());
    });

    it.each([
      [
        'a 15-word memo',
        'Remind me to call the dentist on Friday and move the car before street cleaning.',
      ],
      ['a short Thai meeting', 'เราตกลงเลื่อนการเปิดตัวไปวันศุกร์ และสมชายจะส่งงบประมาณพรุ่งนี้'],
      ['a greeting', 'Hello? Can you hear me? Testing.'],
    ])('sends %s to the model, which decides', async (_, text) => {
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(text)]);
      (ReasoningService.processText as jest.Mock).mockResolvedValue({
        text: 'Short notes.',
        model: 'test',
      });

      await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
      await summarySettled();

      const requests = notesRequests() as [{ text: string }][];
      expect(requests).toHaveLength(1);
      expect(requests[0][0].text).toContain(text);
      expect(notesRepository.updateNote).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ enhancedContent: 'Short notes.' }),
      );
    });

    it('saves no notes when the model answers that there is nothing to summarize', async () => {
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
      (ReasoningService.processText as jest.Mock).mockResolvedValue({
        text: '**NOTHING_TO_SUMMARIZE**',
        model: 'test',
      });

      await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
      await summarySettled();

      expect(notesRequests()).toHaveLength(1);
      savedNothingToSummarize();
    });

    it('does not ask again about material already found empty', async () => {
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
      (ReasoningService.processText as jest.Mock).mockResolvedValue({
        text: 'NOTHING_TO_SUMMARIZE',
        model: 'test',
      });
      await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
      await summarySettled();
      const [, { enhancedAtContentHash }] = (
        notesRepository.updateNote as jest.Mock
      ).mock.calls.find(([, updates]) => updates.enhancedAtContentHash !== undefined);
      (notesRepository.getNoteById as jest.Mock).mockReturnValue({
        ...emptyMeeting(),
        enhancedAtContentHash,
      });
      (ReasoningService.processText as jest.Mock).mockClear();

      await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
      await summarySettled();

      expect(notesRequests()).toHaveLength(0);
    });

    it("gives the notes request the user's dictionary", async () => {
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
      // Read once for the transcription prompt and once for the notes request.
      (buildDictationHintTiers as jest.Mock)
        .mockReturnValueOnce([['Piha'], ['Gizmo'], []])
        .mockReturnValueOnce([['Piha'], ['Gizmo'], []]);

      await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
      await summarySettled();

      const [request] = notesRequests()[0] as [{ systemPrompt: string }];
      expect(request.systemPrompt).toContain(
        'Custom Dictionary (use these exact spellings when they appear in the text): Piha',
      );
      expect(request.systemPrompt).toContain('"Gizmo"');
    });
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
      (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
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
      await summarySettled();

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
      await summarySettled();

      expect(ReasoningService.processText).toHaveBeenCalled();
      expect(wroteGeneratedNotes()).toBe(false);
    });
  });

  it('writes On-Device meeting notes through the chunked local path when signed in', async () => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.inference = { notes: { mode: 'local' } };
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
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
    (generateLocalMeetingNotes as jest.Mock).mockResolvedValue('Local notes');
    jest
      .spyOn(localReasoning, 'getLocalReasoningReadiness')
      .mockResolvedValueOnce({ status: 'ready', tokenCounting: false });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(generateLocalMeetingNotes).toHaveBeenCalledWith(7, {
      actionPrompt: 'Transform this meeting.',
      dictionaryTiers: [[], [], []],
    });
    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(notesRepository.updateNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: 'Local notes' }),
    );
  });

  it.each([
    ['records nothing for a run that wrote no text, so the next run tries again', '', false],
    ['records nothing to summarize for the marker', 'NOTHING_TO_SUMMARIZE', true],
  ])('on this iPhone, %s', async (_, reply, recorded) => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.inference = { notes: { mode: 'local' } };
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
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
    (generateLocalMeetingNotes as jest.Mock).mockResolvedValue(reply);
    jest
      .spyOn(localReasoning, 'getLocalReasoningReadiness')
      .mockResolvedValueOnce({ status: 'ready', tokenCounting: false });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(generateLocalMeetingNotes).toHaveBeenCalledTimes(1);
    const hashWrites = (notesRepository.updateNote as jest.Mock).mock.calls.filter(
      ([, updates]) => updates.enhancedAtContentHash !== undefined,
    );
    expect(hashWrites.map(([, updates]) => updates)).toEqual(
      recorded
        ? [{ enhancedAtContentHash: expect.stringMatching(/^nothing-to-summarize:.+/) }]
        : [],
    );
    expect(notesRepository.updateNote).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: expect.anything() }),
    );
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
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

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
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, speakerLabel: 'speaker_0' }),
    ]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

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
        text: `Alice can take the first pass. ${SPOKEN}`,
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
    await summarySettled();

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

  it('omits calendar participant hints and adds unlabeled rule when auto-generating notes for a transcript without speaker labels', async () => {
    mockAuthState.user = signedInUser;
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
    ];
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Customer Planning',
      content: '',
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
      { ...segment(`We should ship the onboarding fix. ${SPOKEN}`), speakerLabel: null },
    ]);
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([]);

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).toContain('Event title: Customer Planning');
    expect(request.text).not.toContain('Possible participant hints:');
    expect(request.text).not.toContain('Alice Adams');
    expect(request.systemPrompt).toContain('This transcript has no speaker labels');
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

describe('meeting account fence', () => {
  const meetingNote = {
    id: 7,
    title: 'Untitled meeting',
    content: '',
    noteType: 'meeting',
    diarizationEnabled: 1,
    isPrivate: 0,
    deletedAt: null,
    enhancedContent: null,
    enhancedAtContentHash: null,
    calendarEventId: null,
    participants: null,
  };

  beforeEach(() => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue(meetingNote);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([segment(SPOKEN)]);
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
    (notesRepository.getSpeakers as jest.Mock).mockReturnValue([
      speaker({ id: 10, speakerLabel: 'speaker_0' }),
    ]);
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
  });

  afterEach(() => {
    (notesRepository.getSegments as jest.Mock).mockReset().mockReturnValue([]);
  });

  const expectNoAccountUse = (): void => {
    expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(notesRepository.updateSpeaker).not.toHaveBeenCalled();
    expect(notesRepository.updateNote).toHaveBeenCalledWith(7, { title: 'Local fallback title' });
  };

  it('a local meeting whose account changes during processing uses no cloud or profiles and still finishes', async () => {
    mockAuthState.user = signedInUser;
    const fence = captureMeetingAccount();
    mockAuthState.user = { ...signedInUser, id: 'user-2' };

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2, { fence });
    await summarySettled();

    expect(mockProcessMeeting).toHaveBeenCalledTimes(1);
    expectNoAccountUse();
    expect(useNotesStore.getState().meetingSpeakerEmbeddingsByNoteId[7]).toBeUndefined();
  });

  it('keeps the same account unchanged: cloud title, notes and profiles', async () => {
    mockAuthState.user = signedInUser;
    const fence = captureMeetingAccount();

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2, { fence });
    await summarySettled();

    expect(mockGenerateNoteTitle).toHaveBeenCalledWith(SPOKEN, {
      allowCloudFallback: true,
      isPrivateNote: false,
    });
    expect(ReasoningService.processText).toHaveBeenCalledTimes(1);
    expect(notesRepository.updateSpeaker).toHaveBeenCalledWith(
      10,
      expect.objectContaining({ profileId: 99 }),
    );
  });

  it('a signed-out start with a sign-in mid-processing makes no cloud calls', async () => {
    mockAuthState.user = null;
    const fence = captureMeetingAccount();
    mockAuthState.user = signedInUser;

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2, { fence });
    await summarySettled();

    expectNoAccountUse();
  });

  it('a cloud meeting whose account changed generates no title or notes and matches no profiles', async () => {
    mockAuthState.user = signedInUser;
    const fence = captureMeetingAccount();
    mockAuthState.user = { ...signedInUser, id: 'user-2' };
    (notesRepository.getTranscriptionStatus as jest.Mock)
      .mockReturnValueOnce('recording')
      .mockReturnValueOnce('transcribing');

    await useNotesStore.getState().finalizeCloudMeeting(
      7,
      {
        utterances: [{ itemId: 'u', text: 'Ship the fix.', startMs: 0, endMs: 2000 }],
        droppedWindows: [],
        recordingUri: null,
      },
      2,
      { fence },
    );
    await summarySettled();

    expectNoAccountUse();
  });
});

describe('summary status', () => {
  const generateNotesAction = {
    id: 1,
    name: 'Generate Notes',
    description: 'Turn rough dictation into clean, structured notes',
    prompt: 'Transform this meeting into notes.',
    isDefault: 1,
    sortOrder: 0,
    createdAt: null,
    updatedAt: null,
  };
  const statuses = (): unknown[] =>
    (notesRepository.setSummaryStatus as jest.Mock).mock.calls.map(([, status]) => status);
  const holdSummary = (): {
    release: (text: string) => void;
    fail: (error: Error) => void;
  } => {
    let release: (text: string) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    (ReasoningService.processText as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          release = (text) => resolve({ text, model: 'test' });
          fail = reject;
        }),
    );
    return { release: (text) => release(text), fail: (error) => fail(error) };
  };

  beforeEach(() => {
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
    (notesRepository.getActions as jest.Mock).mockReturnValue([generateNotesAction]);
    (notesRepository.getSegments as jest.Mock).mockReturnValue([
      segment(`Ship the onboarding fix. ${SPOKEN}`),
    ]);
  });

  it('keeps a title the user typed while the title was being generated', async () => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    const meeting = {
      id: 7,
      title: 'Untitled meeting',
      content: '',
      noteType: 'meeting',
      diarizationEnabled: 0,
      isPrivate: 0,
      deletedAt: null,
      enhancedAtContentHash: null,
      calendarEventId: null,
      participants: null,
    };
    (notesRepository.getNoteById as jest.Mock).mockReturnValue(meeting);
    mockGenerateNoteTitle.mockImplementationOnce(async () => {
      (notesRepository.getNoteById as jest.Mock).mockReturnValue({
        ...meeting,
        title: 'Weekly sync with Dana',
      });
      return 'Generated meeting title';
    });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(mockGenerateNoteTitle).toHaveBeenCalledTimes(1);
    expect(notesRepository.updateNote).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ title: expect.anything() }),
    );
  });

  it('shows a generated title as soon as it is written', async () => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      content: '',
      noteType: 'meeting',
      diarizationEnabled: 0,
      isPrivate: 0,
      deletedAt: null,
      enhancedAtContentHash: null,
      calendarEventId: null,
      participants: null,
    });
    const summary = holdSummary();
    const loadNotes = jest.fn();
    useNotesStore.setState({ loadNotes });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    const update = notesRepository.updateNote as jest.Mock;
    const titleWrite = update.mock.calls.findIndex(
      ([, patch]) => patch.title === 'Generated meeting title',
    );
    const reloads = [...loadNotes.mock.invocationCallOrder];
    summary.release('Notes.');
    await summarySettled();

    expect(titleWrite).toBeGreaterThanOrEqual(0);
    expect(reloads.some((order) => order > update.mock.invocationCallOrder[titleWrite])).toBe(true);
  });

  it('the on-device pipeline returns with the transcript while the summary is still being written', async () => {
    const summary = holdSummary();

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(ReasoningService.processText).toHaveBeenCalledTimes(1);
    expect(notesRepository.updateNote).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: expect.anything() }),
    );
    expect(statuses()).toEqual(['pending', 'running']);

    summary.release('Generated meeting notes');
    await summarySettled();

    expect(notesRepository.updateNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: 'Generated meeting notes' }),
    );
    expect(statuses()).toEqual(['pending', 'running', null]);
  });

  it('marks the note pending before the pipeline returns', async () => {
    const summary = holdSummary();
    let markedAtDone: unknown[] = [];
    (notesRepository.updateNoteMeta as jest.Mock).mockImplementation((_id, updates) => {
      // The recording is unlinked as the last step before the pipeline lets go of the note.
      if (updates.sourceFile === null) markedAtDone = statuses();
    });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);

    expect(markedAtDone).toEqual([]);
    expect(statuses()[0]).toBe('pending');
    await summarySettled();
    summary.release('Generated meeting notes');
    await summarySettled();
    (notesRepository.updateNoteMeta as jest.Mock).mockReset();
  });

  it('a cloud Stop returns with the transcript done while the summary is still being written', async () => {
    (notesRepository.getTranscriptionStatus as jest.Mock)
      .mockReturnValueOnce('recording')
      .mockReturnValueOnce('transcribing');
    const summary = holdSummary();

    const result = await useNotesStore.getState().finalizeCloudMeeting(
      7,
      {
        utterances: [{ itemId: 'u', text: 'Ship the fix.', startMs: 0, endMs: 2000 }],
        droppedWindows: [],
        recordingUri: null,
      },
      2,
    );

    expect(result).toEqual({ owedMs: 0 });
    expect(notesRepository.setTranscriptionStatus).toHaveBeenLastCalledWith(7, 'done');
    expect(statuses()[0]).toBe('pending');
    await summarySettled();
    expect(statuses()).toEqual(['pending', 'running']);

    summary.release('Generated meeting notes');
    await summarySettled();
    expect(statuses()).toEqual(['pending', 'running', null]);
  });

  it('records a summary that failed, and Retry runs it again', async () => {
    const summary = holdSummary();
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    summary.fail(new Error('Network request failed'));
    await summarySettled();

    expect(statuses()).toEqual(['pending', 'running', 'failed']);
    expect(notesRepository.setTranscriptionStatus).not.toHaveBeenCalledWith(7, 'failed');

    await useNotesStore.getState().retryMeetingSummary(7);

    expect(ReasoningService.processText).toHaveBeenCalledTimes(2);
    expect(statuses()).toEqual(['pending', 'running', 'failed', 'pending', 'running', null]);
    expect(notesRepository.updateNote).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: 'Generated meeting notes' }),
    );
  });

  it('runs one summary pass for a note at a time', async () => {
    const summary = holdSummary();
    const first = useNotesStore.getState().retryMeetingSummary(7);
    const second = useNotesStore.getState().finishRecoveredMeetingNotes(7);
    await summarySettled();

    expect(ReasoningService.processText).toHaveBeenCalledTimes(1);
    summary.release('Generated meeting notes');
    await Promise.all([first, second]);

    expect(ReasoningService.processText).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['pending', 'running', null]);
  });

  it('a recovered meeting has its summary run again and its mark cleared', async () => {
    await useNotesStore.getState().finishRecoveredMeetingNotes(7);

    expect(ReasoningService.processText).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['pending', 'running', null]);
  });

  it('clears the mark when there is nothing for a summary to do', async () => {
    (notesRepository.getSegments as jest.Mock).mockReturnValue([]);

    await useNotesStore.getState().retryMeetingSummary(7);

    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['pending', 'running', null]);
  });

  it.each([
    ['deleted', { deletedAt: '2026-01-01 00:00:00' }],
    ['not a meeting', { noteType: 'personal' }],
  ])('leaves a note that is %s unmarked', async (_label, changes) => {
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Planning Sync',
      content: '',
      noteType: 'meeting',
      isPrivate: 0,
      deletedAt: null,
      ...changes,
    });

    await useNotesStore.getState().retryMeetingSummary(7);

    expect(notesRepository.setSummaryStatus).not.toHaveBeenCalled();
    expect(ReasoningService.processText).not.toHaveBeenCalled();
  });

  it('a pipeline that fails starts no summary', async () => {
    mockProcessMeeting.mockRejectedValueOnce(new Error('transcription failed'));

    await expect(
      useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2),
    ).rejects.toThrow('transcription failed');
    await summarySettled();

    expect(notesRepository.setSummaryStatus).not.toHaveBeenCalled();
  });

  it('marks summary failed when the model returns empty text instead of clearing status', async () => {
    const summary = holdSummary();
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    summary.release('   ');
    await summarySettled();

    expect(statuses()).toEqual(['pending', 'running', 'failed']);
    expect(notesRepository.updateNote).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: expect.anything() }),
    );
  });

  it('keeps a user-typed title saved before auto-titling begins', async () => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Weekly sync with Dana',
      content: '',
      noteType: 'meeting',
      diarizationEnabled: 0,
      isPrivate: 0,
      deletedAt: null,
      enhancedAtContentHash: null,
      calendarEventId: null,
      participants: null,
    });

    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    expect(mockGenerateNoteTitle).not.toHaveBeenCalled();
    expect(notesRepository.updateNote).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ title: expect.anything() }),
    );
  });

  it('does not write generated notes onto a note deleted while the summary ran', async () => {
    const summary = holdSummary();
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      content: '',
      noteType: 'meeting',
      deletedAt: '2026-12-23T10:00:00.000Z',
    });
    summary.release('Late summary');
    await summarySettled();

    expect(notesRepository.updateNote).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ enhancedContent: 'Late summary' }),
    );
  });

  it('reloads folders when resolving a conflict with Keep both or Use server copy', () => {
    const loadNotes = jest.fn();
    const loadFolders = jest.fn();
    useNotesStore.setState({ loadNotes, loadFolders });
    (notesRepository.resolveConflictKeepBoth as jest.Mock).mockReturnValue(99);

    expect(useNotesStore.getState().resolveConflictKeepBoth(7)).toBe(99);
    expect(loadNotes).toHaveBeenCalledTimes(1);
    expect(loadFolders).toHaveBeenCalledTimes(1);

    useNotesStore.getState().resolveConflictUseServer(7);
    expect(loadNotes).toHaveBeenCalledTimes(2);
    expect(loadFolders).toHaveBeenCalledTimes(2);
  });

  it('does not stamp failed over a note settled while a background summary was running', async () => {
    const summary = holdSummary();
    await useNotesStore.getState().runMeetingPipeline(7, 'file://meeting.wav', 2);
    await summarySettled();

    // A manual action or sync pull settled the note and cleared summaryStatus to null.
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      content: '',
      noteType: 'meeting',
      deletedAt: null,
      enhancedContent: null,
      summaryStatus: null,
    });
    summary.fail(new Error('Network request failed'));
    await summarySettled();

    expect(statuses()).toEqual(['pending', 'running']);
  });

  it('routes Use Cloud Once fallback through startMeetingSummary so failures mark summaryStatus failed', async () => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.inference = undefined;
    mockConfigState.config.appleLocalIntelligenceEnabled = false;
    mockProcessingModeState.activeMode = 'private';
    (notesRepository.getNoteById as jest.Mock).mockReturnValue({
      id: 7,
      title: 'Untitled meeting',
      content: '',
      noteType: 'meeting',
      diarizationEnabled: 0,
      isPrivate: 1,
      deletedAt: null,
      enhancedAtContentHash: null,
      calendarEventId: null,
      participants: null,
    });

    await useNotesStore.getState().retryMeetingSummary(7);
    expect(mockPromptLocalReasoningFallback).toHaveBeenCalledTimes(1);
    const options = mockPromptLocalReasoningFallback.mock.calls[0][0] as {
      onUseCloudOnce?: () => Promise<void>;
    };
    expect(typeof options.onUseCloudOnce).toBe('function');

    (notesRepository.setSummaryStatus as jest.Mock).mockClear();
    (ReasoningService.processText as jest.Mock).mockRejectedValueOnce(new Error('cloud down'));
    await options.onUseCloudOnce?.();

    expect(statuses()).toEqual(['pending', 'running', 'failed']);
  });

  it('keeps On-Device mode localOnly and never offers cloud when Apple FM is unavailable', async () => {
    mockAuthState.user = signedInUser;
    mockConfigState.config.inference = { notes: { mode: 'local' } };
    mockConfigState.config.appleLocalIntelligenceEnabled = false;

    await useNotesStore.getState().retryMeetingSummary(7);

    expect(ReasoningService.processText).not.toHaveBeenCalled();
    expect(mockPromptLocalReasoningFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        localOnly: true,
        onUseCloudOnce: undefined,
      }),
    );
  });
});
