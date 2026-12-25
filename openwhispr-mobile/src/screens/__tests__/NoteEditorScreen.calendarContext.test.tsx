import React from 'react';
import { AccessibilityInfo, Alert, Modal, Platform, StyleSheet } from 'react-native';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import NoteEditorScreen from '@/screens/NoteEditorScreen';
import { ReasoningService } from '@/services/reasoning/ReasoningService';
import { generateNoteTitle } from '@/utils/generateTitle';
import { buildMeetingNotesInput } from '@/lib/notes/meetingNotesInput';
import { formatTranscriptForExport } from '@/lib/diarization/transcriptDisplay';
import { makeContentHash } from '@/lib/utils';
import { nothingToSummarizeHash } from '@/lib/notes/generateNotesPrompt';
import { clearLocalReasoningReadinessCache, LocalReasoningError } from '@/lib/localReasoning';
import { extractCorrections } from '@/lib/correctionLearner';
import type { Action, Note, Segment, Speaker, SpeakerProfile } from '@/data/types';
import type { PrivateWorkspace } from '@/lib/privateWorkspaces';
import type { Folder, Space } from '@/data';
import type { UserConfig } from '@/types';

const mockUpdateNote = jest.fn();
const mockDeleteNote = jest.fn();
const mockRetryMeetingTranscription = jest.fn();
const mockRenameSpeaker = jest.fn();
const mockMergeSpeakers = jest.fn();
const mockConfirmSpeakerSuggestion = jest.fn();
const mockRejectSpeakerSuggestion = jest.fn();
const mockInitializeActions = jest.fn();
const mockAddLearnedWords = jest.fn();
const mockUpdateConfig = jest.fn(async (updates: Record<string, unknown>) => {
  mockConfigState.config = { ...mockConfigState.config, ...updates };
});
const mockClaimSpeakerAsMe = jest.fn();
const mockLoadVoiceProfiles = jest.fn();

let mockNote: Note;
let mockRouteNoteId = '7';
let mockSegments: Segment[];
let mockSpeakers: Speaker[];
let mockActions: Action[];

const mockNotesState = {
  notes: [] as Note[],
  updateNote: mockUpdateNote,
  deleteNote: mockDeleteNote,
  retryMeetingTranscription: mockRetryMeetingTranscription,
  isMeetingAwaitingConnection: jest.fn(async (_noteId: number) => false),
  getNoteById: jest.fn((id: number) => (mockNote?.id === id ? mockNote : null)),
  getNoteSegments: jest.fn(() => mockSegments),
  getNoteSpeakers: jest.fn(() => mockSpeakers),
  renameSpeaker: mockRenameSpeaker,
  mergeSpeakers: mockMergeSpeakers,
  confirmSpeakerSuggestion: mockConfirmSpeakerSuggestion,
  rejectSpeakerSuggestion: mockRejectSpeakerSuggestion,
  getConflictedNote: jest.fn(() => null),
  resolveConflictKeepMine: jest.fn(),
  resolveConflictUseServer: jest.fn(),
  transcriptRevision: 0,
  folders: [] as Folder[],
  spaceFolders: [] as Folder[],
  spaces: [] as Space[],
  folderCounts: {} as Record<number, number>,
  moveNoteToFolder: jest.fn(),
  moveNoteToSpace: jest.fn(),
  createFolder: jest.fn(),
  getSpaceFolders: jest.fn(() => [] as Folder[]),
  getAllPrivateFolders: jest.fn((): Folder[] => mockNotesState.folders),
  privateWorkspaces: [] as PrivateWorkspace[],
  activePrivateWorkspaceId: null as string | null,
  defaultPrivateWorkspaceId: null as string | null,
  voiceProfiles: [] as SpeakerProfile[],
  meetingSpeakerEmbeddingsByNoteId: {} as Record<number, Record<string, number[]>>,
  claimSpeakerAsMe: mockClaimSpeakerAsMe,
  loadVoiceProfiles: mockLoadVoiceProfiles,
};

const mockActionsState = {
  actions: [] as Action[],
  initialize: mockInitializeActions,
};

const mockAuthState: { user: { id: string; email: string; emailVerified: boolean } | null } = {
  user: { id: 'user-1', email: 'user@example.com', emailVerified: true },
};

const mockProcessingModeState = {
  activeMode: 'cloud',
};

const mockConfigState: { config: Partial<UserConfig>; updateConfig: typeof mockUpdateConfig } = {
  config: { autoGenerateNoteTitle: false, appleLocalIntelligenceEnabled: true },
  updateConfig: mockUpdateConfig,
};

const mockDictionaryState = {
  entries: [] as { word: string }[],
  addLearnedWords: mockAddLearnedWords,
};

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const mockPush = jest.fn();
// Which note the running meeting is recording into, set per test.
const mockMeetingSession: { liveNoteId: number | null; open: boolean } = {
  liveNoteId: null,
  open: false,
};
jest.mock('@/components/notes/liveMeetingNote', () => ({
  useLiveMeetingNoteId: () => mockMeetingSession.liveNoteId,
  useMeetingOpen: () => mockMeetingSession.open,
}));
let mockLeaseHeld = false;
jest.mock('@/lib/captureLease', () => ({ isCaptureLeaseHeld: () => mockLeaseHeld }));
const mockSafeHaptics = jest.fn();
jest.mock('@/lib/utils', () => ({
  ...jest.requireActual<typeof import('@/lib/utils')>('@/lib/utils'),
  safeHaptics: (...args: unknown[]) => mockSafeHaptics(...args),
}));

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: mockRouteNoteId }),
  useRouter: () => ({
    push: mockPush,
    canGoBack: () => true,
    back: jest.fn(),
    replace: jest.fn(),
  }),
}));

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => undefined),
}));

jest.mock('@/lib/transcriptAudio', () => ({
  ...jest.requireActual('@/lib/transcriptAudio'),
  isManagedMeetingAudioUri: (noteId: number, uri?: string | null) =>
    uri === `managed://meeting-${noteId}.wav`,
}));

jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: (selector?: (state: typeof mockNotesState) => unknown) =>
    selector ? selector(mockNotesState) : mockNotesState,
}));

jest.mock('@/store/useActionsStore', () => ({
  useActionsStore: (selector: (state: typeof mockActionsState) => unknown) =>
    selector(mockActionsState),
}));

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: Object.assign(
    (selector: (state: typeof mockAuthState) => unknown) => selector(mockAuthState),
    { getState: () => mockAuthState },
  ),
}));

jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: Object.assign(
    (selector: (state: typeof mockProcessingModeState) => unknown) =>
      selector(mockProcessingModeState),
    { getState: () => mockProcessingModeState },
  ),
}));

jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: Object.assign(
    (selector?: (state: typeof mockConfigState) => unknown) =>
      selector ? selector(mockConfigState) : mockConfigState,
    { getState: () => mockConfigState },
  ),
}));

jest.mock('@/store/useDictionaryStore', () => ({
  useDictionaryStore: (selector: (state: typeof mockDictionaryState) => unknown) =>
    selector(mockDictionaryState),
}));

jest.mock('@/lib/dictationHints', () => ({
  buildEffectiveDictionaryWords: (): string[] => [],
  buildDictationHintTiers: (): string[][] => [[], [], []],
}));

jest.mock('@/store/useUsageStore', () => {
  const usageState = { usage: null, load: jest.fn(async () => ({ status: 'skipped' })) };
  const useUsageStore = (selector?: (state: typeof usageState) => unknown) =>
    selector ? selector(usageState) : usageState;
  useUsageStore.getState = () => usageState;
  return { useUsageStore };
});

let latestPreventRemove: {
  preventRemove: boolean;
  callback?: (event: { data: { action: unknown }; repeat: () => void }) => void;
} = { preventRemove: false };
jest.mock('expo-router/react-navigation', () => ({
  usePreventRemove: jest.fn(
    (
      preventRemove: boolean,
      callback?: (event: { data: { action: unknown }; repeat: () => void }) => void,
    ) => {
      latestPreventRemove = { preventRemove, callback };
    },
  ),
}));

const mockDictation: {
  isRecording: boolean;
  isProcessing: boolean;
  currentText: string;
  startRecording: jest.Mock;
  stopRecording: jest.Mock;
  cancelRecording?: jest.Mock;
  canResumeRecording?: () => boolean;
  audioRecorder?: {
    isRecording: boolean;
    getStatus: () => { isRecording: boolean };
    pause: jest.Mock;
    record: jest.Mock;
  } | null;
} = {
  isRecording: false,
  isProcessing: false,
  currentText: '',
  startRecording: jest.fn(),
  stopRecording: jest.fn(async () => {
    latestUseAudioRecordingOptions.onComplete?.('Dictated text');
  }),
  cancelRecording: jest.fn(async () => undefined),
  audioRecorder: null,
};
let latestUseAudioRecordingOptions: { onComplete?: (text: string) => void } = {};
const mockUseAudioRecording = jest.fn((options?: { onComplete?: (text: string) => void }) => {
  latestUseAudioRecordingOptions = options ?? {};
  return mockDictation;
});
jest.mock('@/hooks/useAudioRecording', () => ({
  useAudioRecording: (options?: { onComplete?: (text: string) => void }) =>
    mockUseAudioRecording(options),
}));

jest.mock('@/hooks/useKeyboardHeight', () => ({
  useKeyboardHeight: () => 0,
}));

jest.mock('@/services/reasoning/ReasoningService', () => ({
  ReasoningService: {
    processText: jest.fn(),
    chatOverNote: jest.fn(),
  },
  // Off device, so note actions keep the usual dictionary.
  resolveReasoningPlacement: () => ({ localRequired: false }),
}));

let mockAppleAvailability = 'available';
jest.mock('@/lib/appleLLM', () => ({
  AppleLLM: { getAvailability: jest.fn(async () => ({ status: mockAppleAvailability })) },
}));

const mockRegisterSuperwallGate = jest.fn(async ({ feature }: { feature?: () => void }) => {
  feature?.();
  return true;
});
jest.mock('@/hooks/useSuperwallGate', () => ({
  useSuperwallGate: () => ({ register: mockRegisterSuperwallGate }),
}));

jest.mock('@/utils/generateTitle', () => ({
  generateNoteTitle: jest.fn(),
}));

jest.mock('@/lib/privateMode', () => ({
  promptLocalModelFallback: jest.fn(),
}));

jest.mock('@/lib/correctionLearner', () => ({
  extractCorrections: jest.fn(() => []),
}));

jest.mock('@/components/ui/TabScreenHeader', () => ({
  TabScreenHeader: ({
    title,
    left,
    right,
  }: {
    title: string;
    left?: React.ReactNode;
    right?: React.ReactNode;
  }) =>
    (() => {
      const { Text: MockText, View: MockView } = require('react-native');
      return (
        <MockView>
          <MockText>{title}</MockText>
          {left}
          {right}
        </MockView>
      );
    })(),
}));

jest.mock('@/components/ui/Text', () => ({
  Text: ({ children, ...props }: { children?: React.ReactNode }) => {
    const MockReact = require('react');
    const { Text: MockText } = require('react-native');
    return MockReact.createElement(MockText, props, children);
  },
}));

jest.mock('@/components/ui/GlassIconButton', () => ({
  GlassIconButton: ({ children }: { children?: React.ReactNode }) =>
    (() => {
      const { View: MockView } = require('react-native');
      return <MockView>{children}</MockView>;
    })(),
  GlassCapsule: ({ children }: { children?: React.ReactNode }) =>
    (() => {
      const { View: MockView } = require('react-native');
      return <MockView>{children}</MockView>;
    })(),
}));

jest.mock('@/components/ui/SystemIcon', () => ({
  SystemIcon: () => null,
}));

jest.mock('@/components/ui/GlassBackButton', () => ({
  GlassBackButton: ({ fallbackRoute }: { fallbackRoute?: string }) =>
    (() => {
      const { Text: MockText } = require('react-native');
      return <MockText testID="back-button">{fallbackRoute}</MockText>;
    })(),
}));

jest.mock('@/components/notes/NoteActionsMenu', () => ({
  NoteActionsMenu: ({
    actions,
    onRunAction,
    onAskNote,
    askNoteDisabled,
    onViewTranscript,
  }: {
    actions: Action[];
    onRunAction: (action: Action) => void;
    onAskNote?: () => void;
    askNoteDisabled?: boolean;
    onViewTranscript?: () => void;
  }) =>
    (() => {
      const { Pressable: MockPressable, Text: MockText, View: MockView } = require('react-native');
      return (
        <MockView>
          {actions.map((action) => (
            <MockPressable
              key={action.id}
              testID={`run-action-${action.id}`}
              onPress={() => onRunAction(action)}
            >
              <MockText>{action.name}</MockText>
            </MockPressable>
          ))}
          {onAskNote ? (
            <MockText testID="menu-ask-note" accessibilityState={{ disabled: !!askNoteDisabled }}>
              Ask about this note
            </MockText>
          ) : null}
          {onViewTranscript ? (
            <MockPressable testID="menu-view-transcript" onPress={onViewTranscript}>
              <MockText>View Transcript</MockText>
            </MockPressable>
          ) : null}
        </MockView>
      );
    })(),
}));

jest.mock('@/components/notes/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) =>
    (() => {
      const { Text: MockText } = require('react-native');
      return <MockText>{content}</MockText>;
    })(),
}));

jest.mock('@/components/notes/SpeakerTranscript', () => ({
  SpeakerTranscript: ({
    blocks,
    onSpeakerPress,
  }: {
    blocks: { text: string }[];
    onSpeakerPress?: (block: { text: string }) => void;
  }) =>
    (() => {
      const { Text: MockText, View: MockView } = require('react-native');
      return (
        <MockView>
          {blocks.map((block, index) => (
            <MockText key={index} onPress={() => onSpeakerPress?.(block)}>
              {block.text}
            </MockText>
          ))}
        </MockView>
      );
    })(),
}));

jest.mock('@/components/notes/SpeakerRenameSheet', () => ({
  SpeakerRenameSheet: ({ visible }: { visible: boolean }) =>
    (() => {
      const { View: MockView } = require('react-native');
      return visible ? <MockView testID="speaker-rename-sheet" /> : null;
    })(),
}));

jest.mock('@/components/notes/SpeakerMergeSheet', () => ({
  SpeakerMergeSheet: () => null,
}));

jest.mock('@/components/notes/VoiceprintSuggestionSheet', () => ({
  VoiceprintSuggestionSheet: () => null,
}));

jest.mock('@/components/notes/TranscriptSheet', () => ({
  TranscriptSheet: ({
    visible,
    shareText,
    children,
  }: {
    visible: boolean;
    shareText: string;
    children?: React.ReactNode;
  }) =>
    (() => {
      const { Text: MockText, View: MockView } = require('react-native');
      return visible ? (
        <MockView>
          <MockText testID="transcript-sheet">{shareText}</MockText>
          {children}
        </MockView>
      ) : null;
    })(),
}));

jest.mock('@/components/notes/MoveToFolderSheet', () => ({
  MoveToFolderSheet: ({ visible, folders }: { visible: boolean; folders: { name: string }[] }) =>
    (() => {
      const { Text: MockText } = require('react-native');
      return visible ? (
        <MockText testID="move-sheet" accessibilityHint={folders.map((f) => f.name).join('|')}>
          move-sheet
        </MockText>
      ) : null;
    })(),
}));

jest.mock('@/components/notes/NoteChatSheet', () => ({
  NoteChatSheet: ({
    draft,
    error,
    canSend,
    suggestions,
    onDraftChange,
    onSend,
    onSuggestion,
    onClose,
  }: {
    draft: string;
    error: string | null;
    canSend: boolean;
    suggestions: readonly { label: string; prompt: string }[];
    onDraftChange: (text: string) => void;
    onSend: () => void;
    onSuggestion: (prompt: string) => void;
    onClose: () => void;
  }) =>
    (() => {
      const {
        Pressable: MockPressable,
        Text: MockText,
        TextInput: MockTextInput,
        View: MockView,
      } = require('react-native');
      return (
        <MockView>
          {error ? <MockText testID="chat-error">{error}</MockText> : null}
          <MockTextInput testID="chat-draft" value={draft} onChangeText={onDraftChange} />
          <MockPressable
            testID="chat-send"
            accessibilityState={{ disabled: !canSend }}
            onPress={onSend}
          />
          <MockPressable testID="chat-close" onPress={onClose} />
          {suggestions.map((suggestion) => (
            <MockPressable
              key={suggestion.label}
              testID={`chat-suggestion-${suggestion.label}`}
              onPress={() => onSuggestion(suggestion.prompt)}
            />
          ))}
        </MockView>
      );
    })(),
}));

/*
 * Keep the mocks above self-contained because Jest hoists mock factories before
 * imports are initialized.
 */

const defaultAction = (overrides: Partial<Action> = {}): Action =>
  ({
    id: 1,
    name: 'Generate Notes',
    description: 'Turn rough dictation into notes',
    prompt: 'Transform this meeting into notes.',
    isDefault: 1,
    sortOrder: 0,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  }) as Action;

const note = (overrides: Partial<Note> = {}): Note =>
  ({
    id: 7,
    title: 'Customer Planning',
    content: 'Alice owns the launch checklist.',
    folderId: 1,
    noteType: 'meeting',
    sourceFile: null,
    audioDurationSeconds: null,
    enhancedContent: null,
    enhancementPrompt: null,
    enhancedAtContentHash: null,
    diarizationEnabled: 1,
    expectedSpeakerCount: 2,
    transcriptionStatus: 'done',
    calendarEventId: 'calendar-event-context',
    participants: JSON.stringify([
      {
        email: 'alice@example.com',
        displayName: 'Alice Adams',
        responseStatus: 'accepted',
        optional: false,
        organizer: false,
        resource: false,
        self: false,
      },
    ]),
    clientNoteId: null,
    remoteId: null,
    deletedAt: null,
    pendingSync: 0,
    isPrivate: 0,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  }) as Note;

const segment = (overrides: Partial<Segment> = {}): Segment =>
  ({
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
    pendingSync: 0,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  }) as Segment;

const speaker = (overrides: Partial<Speaker> = {}): Speaker =>
  ({
    id: 10,
    noteId: 7,
    speakerLabel: 'speaker_0',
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

const calendarContextInputForCurrentNote = (): string =>
  buildMeetingNotesInput({
    rawNotes: mockNote.content,
    transcript: formatTranscriptForExport({
      segments: mockSegments,
      speakers: mockSpeakers,
    }),
    meetingContext: {
      eventTitle: mockNote.title,
      participants: JSON.parse(mockNote.participants ?? '[]'),
    },
  });

beforeEach(() => {
  jest.clearAllMocks();
  clearLocalReasoningReadinessCache();
  mockRouteNoteId = '7';
  mockAppleAvailability = 'available';
  mockAuthState.user = { id: 'user-1', email: 'user@example.com', emailVerified: true };
  mockConfigState.config.inference = undefined;
  mockConfigState.config.dictationAgentEnabled = undefined;
  mockConfigState.config.noteChatEnabled = undefined;
  mockProcessingModeState.activeMode = 'cloud';
  mockActions = [defaultAction()];
  mockActionsState.actions = mockActions;
  mockNote = note();
  mockNotesState.notes = [mockNote];
  mockSegments = [segment()];
  mockSpeakers = [speaker()];
  mockConfigState.config.autoGenerateNoteTitle = false;
  mockConfigState.config.appleLocalIntelligenceEnabled = true;
  mockConfigState.config.voiceSetupBannerDismissedAt = undefined;
  mockNotesState.voiceProfiles = [];
  mockNotesState.meetingSpeakerEmbeddingsByNoteId = {};
  mockUpdateConfig.mockClear();
  (ReasoningService.processText as jest.Mock).mockResolvedValue({
    text: 'Generated calendar-aware notes',
    model: 'test',
  });
});

describe('NoteEditorScreen generated meeting context', () => {
  it('sends calendar context for the default Generate Notes action and stores that input hash', async () => {
    const { getByTestId } = render(<NoteEditorScreen />);

    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).toContain(
      'Calendar context (for interpretation only; do not list this context automatically):',
    );
    expect(request.text).toContain('Event title: Customer Planning');
    expect(request.text).toContain('Possible participant hints: Alice Adams <alice@example.com>');
    expect(request.text).not.toContain('Meeting transcript:\nCustomer Planning');

    await waitFor(() =>
      expect(mockUpdateNote).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          enhancedContent: 'Generated calendar-aware notes',
          enhancementPrompt: 'Transform this meeting into notes.',
          enhancedAtContentHash: makeContentHash(request.text),
        }),
      ),
    );
  });

  it('omits unknown speaker labels when manually regenerating cloud meeting notes', async () => {
    mockNote = note({
      title: 'Cloud Planning',
      content: '',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
    });
    mockNotesState.notes = [mockNote];
    const text = 'Ship the onboarding fix.';
    mockSegments = [segment({ text, speakerLabel: null })];
    mockSpeakers = [];

    const { getByTestId } = render(<NoteEditorScreen />);

    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).toContain(`Meeting transcript:\nCloud Planning\n\n[0:00] ${text}`);
    expect(request.text).not.toContain('Unknown speaker');
  });

  it('sends no participant hints and adds the unlabeled rule when the transcript names no speaker', async () => {
    mockSegments = [segment({ text: 'Ship the onboarding fix.', speakerLabel: null })];
    mockSpeakers = [];

    const { getByTestId } = render(<NoteEditorScreen />);

    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).toContain('Event title: Customer Planning');
    expect(request.text).not.toContain('Possible participant hints:');
    expect(request.systemPrompt).toContain('This transcript has no speaker labels');
  });

  it('offers enable local AI alongside cloud once when local intelligence is disabled', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockNote = note({ isPrivate: 1 });
    mockNotesState.notes = [mockNote];
    mockConfigState.config.appleLocalIntelligenceEnabled = false;
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);

    const { getByTestId } = render(<NoteEditorScreen />);

    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
    const buttons = alertSpy.mock.calls[0][2] ?? [];
    expect(buttons.map((button) => button.text)).toEqual([
      'Cancel',
      'Enable Local AI',
      'Use Cloud Once',
    ]);

    await act(async () => {
      buttons[1]?.onPress?.();
    });

    await waitFor(() =>
      expect(mockUpdateConfig).toHaveBeenCalledWith({
        appleLocalIntelligenceEnabled: true,
      }),
    );
    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));

    alertSpy.mockRestore();
    mockProcessingModeState.activeMode = 'cloud';
  });

  it('gives a custom action on a transcript the note itself and its own prompt', async () => {
    mockActions = [
      defaultAction(),
      defaultAction({ id: 2, name: 'Risks', prompt: 'List the risks.', isDefault: 0 }),
    ];
    mockActionsState.actions = mockActions;
    mockSegments = [segment({ speakerLabel: null })];
    mockSpeakers = [];

    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-2'));
    });

    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
    const request = (ReasoningService.processText as jest.Mock).mock.calls[0][0];
    expect(request.text).not.toContain('Event title: Customer Planning');
    expect(request.text).not.toBe(calendarContextInputForCurrentNote());
    expect(request.systemPrompt).toContain('You are a note enhancement assistant.');
    expect(request.systemPrompt).not.toContain('meeting notes assistant');
    expect(request.systemPrompt).not.toContain('NOTHING_TO_SUMMARIZE');
    await waitFor(() =>
      expect(mockUpdateNote).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ enhancedAtContentHash: makeContentHash(request.text) }),
      ),
    );
  });

  describe('with nothing to summarize', () => {
    let alertSpy: jest.SpyInstance;
    beforeEach(() => {
      alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    });
    afterEach(() => alertSpy.mockRestore());

    it('saves no notes and no title for a marker reply, and says why', async () => {
      mockConfigState.config.autoGenerateNoteTitle = true;
      (ReasoningService.processText as jest.Mock).mockResolvedValue({
        text: 'NOTHING_TO_SUMMARIZE',
        model: 'test',
      });

      const { getByTestId } = render(<NoteEditorScreen />);
      await act(async () => {
        fireEvent.press(getByTestId('run-action-1'));
      });

      await waitFor(() =>
        expect(alertSpy).toHaveBeenCalledWith('Nothing to summarize', expect.any(String)),
      );
      expect(mockUpdateNote).toHaveBeenCalledWith(7, {
        enhancedAtContentHash: nothingToSummarizeHash(
          makeContentHash(calendarContextInputForCurrentNote()),
        ),
      });
      expect(mockUpdateNote).not.toHaveBeenCalledWith(
        7,
        expect.objectContaining({ enhancedContent: expect.anything() }),
      );
      expect(generateNoteTitle).not.toHaveBeenCalled();
    });

    it('sends a transcript of a few words with no notes beside it to the model', async () => {
      mockNote = note({ content: '' });
      mockNotesState.notes = [mockNote];

      const { getByTestId } = render(<NoteEditorScreen />);
      await act(async () => {
        fireEvent.press(getByTestId('run-action-1'));
      });

      await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
      expect(alertSpy).not.toHaveBeenCalled();
    });

    it('keeps the notes the note already has', async () => {
      mockNote = note({ enhancedContent: '## Earlier notes', enhancedAtContentHash: 'older' });
      mockNotesState.notes = [mockNote];
      (ReasoningService.processText as jest.Mock).mockResolvedValue({
        text: 'NOTHING_TO_SUMMARIZE',
        model: 'test',
      });

      const { getByTestId } = render(<NoteEditorScreen />);
      await act(async () => {
        fireEvent.press(getByTestId('run-action-1'));
      });

      await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
      expect(mockUpdateNote).not.toHaveBeenCalled();
    });

    it('shows the notice on a note whose material was found empty', () => {
      mockNote = note({
        enhancedAtContentHash: nothingToSummarizeHash(
          makeContentHash(calendarContextInputForCurrentNote()),
        ),
      });
      mockNotesState.notes = [mockNote];

      const { getByTestId } = render(<NoteEditorScreen />);

      expect(getByTestId('nothing-to-summarize-notice')).toBeTruthy();
    });

    // Emptied notes keep the hash of the run that wrote them, which found plenty to summarize.
    it('shows no notice on a note whose generated notes the user emptied', () => {
      mockNote = note({
        enhancedContent: '',
        enhancedAtContentHash: makeContentHash(calendarContextInputForCurrentNote()),
      });
      mockNotesState.notes = [mockNote];

      const { queryByTestId } = render(<NoteEditorScreen />);

      expect(queryByTestId('nothing-to-summarize-notice')).toBeNull();
    });

    it('drops the notice once the material changes, and never shows it beside notes', () => {
      mockNote = note({
        enhancedAtContentHash: nothingToSummarizeHash(makeContentHash('an earlier transcript')),
      });
      mockNotesState.notes = [mockNote];
      const first = render(<NoteEditorScreen />);
      expect(first.queryByTestId('nothing-to-summarize-notice')).toBeNull();
      first.unmount();

      mockNote = note({
        enhancedContent: 'Generated calendar-aware notes',
        enhancedAtContentHash: makeContentHash(calendarContextInputForCurrentNote()),
      });
      mockNotesState.notes = [mockNote];
      const second = render(<NoteEditorScreen />);
      expect(second.queryByTestId('nothing-to-summarize-notice')).toBeNull();
    });
  });

  it('does not mark a freshly generated calendar-context note stale before actions load', () => {
    mockActions = [];
    mockActionsState.actions = mockActions;
    const currentInput = calendarContextInputForCurrentNote();
    mockNote = note({
      enhancedContent: 'Generated calendar-aware notes',
      enhancementPrompt: 'Transform this meeting into notes.',
      enhancedAtContentHash: makeContentHash(currentInput),
    });
    mockNotesState.notes = [mockNote];

    const { queryByTestId } = render(<NoteEditorScreen />);

    expect(queryByTestId('enhanced-stale-indicator')).toBeNull();
  });
});

describe('NoteEditorScreen note chat', () => {
  const PILL = 'note-ask-pill';

  it('shows the Ask pill instead of the menu entry once a meeting has finished', () => {
    const { getByTestId, queryByText } = render(<NoteEditorScreen />);
    expect(getByTestId(PILL)).toBeTruthy();
    expect(queryByText('Ask about this note')).toBeNull();
  });

  it('shows the Ask pill for a synced meeting that kept the local idle status', () => {
    mockNote = note({ transcriptionStatus: 'idle' });
    mockNotesState.notes = [mockNote];
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId(PILL)).toBeTruthy();
  });

  it('keeps the Ask pill once notes have been generated', () => {
    mockNote = note({
      enhancedContent: 'Generated calendar-aware notes',
      enhancementPrompt: 'Transform this meeting into notes.',
    });
    mockNotesState.notes = [mockNote];
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId(PILL)).toBeTruthy();
  });

  it.each(['recording', 'transcribing', 'diarizing'] as const)(
    'hides the Ask pill while the meeting is %s',
    (transcriptionStatus) => {
      mockNote = note({ transcriptionStatus });
      mockNotesState.notes = [mockNote];
      const { queryByTestId } = render(<NoteEditorScreen />);
      expect(queryByTestId(PILL)).toBeNull();
    },
  );

  it('keeps Ask about this note in the menu and note-worded shortcuts for a plain note', () => {
    mockNote = note({
      noteType: 'personal',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
    });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByText, getByTestId, queryByTestId } = render(<NoteEditorScreen />);
    expect(getByText('Ask about this note')).toBeTruthy();
    expect(queryByTestId(PILL)).toBeNull();
    expect(getByTestId('chat-suggestion-Summarize')).toBeTruthy();
    expect(queryByTestId('chat-suggestion-Key decisions')).toBeNull();
  });

  it('lets you ask about a plain note that only has generated notes', () => {
    mockNote = note({
      noteType: 'personal',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
      content: '',
      enhancedContent: '## Summary',
    });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId('menu-ask-note').props.accessibilityState.disabled).toBe(false);
  });

  it('disables Ask on an empty plain note', () => {
    mockNote = note({
      noteType: 'personal',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
      content: '',
    });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId('menu-ask-note').props.accessibilityState.disabled).toBe(true);
  });

  it('offers note-worded shortcuts for an uploaded recording', () => {
    mockNote = note({ noteType: 'upload', diarizationEnabled: 0, calendarEventId: null });
    mockNotesState.notes = [mockNote];
    const { getByTestId, queryByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId(PILL)).toBeTruthy();
    expect(getByTestId('chat-suggestion-Summarize')).toBeTruthy();
    expect(queryByTestId('chat-suggestion-Key decisions')).toBeNull();
  });

  it('hides every Ask entry point when note chat is off', () => {
    Object.assign(mockConfigState.config, { noteChatEnabled: false });
    const { queryByText, queryByTestId } = render(<NoteEditorScreen />);
    expect(queryByText('Ask about this note')).toBeNull();
    expect(queryByTestId(PILL)).toBeNull();
  });

  it('keeps note chat when only the voice assistant is off', () => {
    Object.assign(mockConfigState.config, { dictationAgentEnabled: false });
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId(PILL)).toBeTruthy();
  });

  it('sends a meeting shortcut prompt immediately when its chip is tapped', async () => {
    (ReasoningService.chatOverNote as jest.Mock).mockResolvedValue({ text: 'Answer', model: 'x' });
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });
    await waitFor(() => expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(1));
    expect((ReasoningService.chatOverNote as jest.Mock).mock.calls[0][0].question).toBe(
      'What are the next steps from the meeting above that I need to do?',
    );
  });

  it('asks about the note and its generated notes', async () => {
    mockNote = note({ enhancedContent: '## Summary\n- Launch Friday' });
    mockNotesState.notes = [mockNote];
    (ReasoningService.chatOverNote as jest.Mock).mockResolvedValue({ text: 'Answer', model: 'x' });
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });
    await waitFor(() => expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(1));
    const { context } = (ReasoningService.chatOverNote as jest.Mock).mock.calls[0][0];
    expect(context).toContain('Alice owns the launch checklist.');
    expect(context).toContain('Generated notes:\n## Summary\n- Launch Friday');
  });

  it('asks about the note alone when the generated notes push it past the on-device limit', async () => {
    mockNote = note({ enhancedContent: '## Summary\n- Launch Friday' });
    mockNotesState.notes = [mockNote];
    (ReasoningService.chatOverNote as jest.Mock)
      .mockRejectedValueOnce(new LocalReasoningError('LOCAL_CONTEXT_LIMIT', 'Too large'))
      .mockResolvedValueOnce({ text: 'Answer', model: 'x' });
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });
    await waitFor(() => expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(2));
    const retry = (ReasoningService.chatOverNote as jest.Mock).mock.calls[1][0];
    expect(retry.context).toContain('Alice owns the launch checklist.');
    expect(retry.context).not.toContain('Launch Friday');
  });

  it('does not ask again once the chat is closed', async () => {
    mockNote = note({ enhancedContent: '## Summary\n- Launch Friday' });
    mockNotesState.notes = [mockNote];
    let failFirstAsk: (error: Error) => void = () => undefined;
    (ReasoningService.chatOverNote as jest.Mock).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failFirstAsk = reject;
      }),
    );
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });
    await waitFor(() => expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(1));

    fireEvent.press(getByTestId('chat-close'));
    await act(async () => {
      failFirstAsk(new LocalReasoningError('LOCAL_CONTEXT_LIMIT', 'Too large'));
    });

    expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(1);
  });

  it('lets you send a question about a note that only has generated notes', () => {
    mockNote = note({
      noteType: 'personal',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
      content: '',
      enhancedContent: '## Summary',
    });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId('chat-send').props.accessibilityState.disabled).toBe(false);
  });

  it('asks only once when chat fails for another reason', async () => {
    mockNote = note({ enhancedContent: '## Summary\n- Launch Friday' });
    mockNotesState.notes = [mockNote];
    (ReasoningService.chatOverNote as jest.Mock).mockRejectedValueOnce(new Error('offline'));
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });
    await waitFor(() => expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(1);
  });
});

describe('NoteEditorScreen note chat errors', () => {
  it('words an on-device failure in note chat instead of showing the native text', async () => {
    const chatErrorMessage = jest.requireActual('@/lib/chat/chatErrorMessage');
    const toChatErrorMessage = jest.spyOn(chatErrorMessage, 'toChatErrorMessage');
    (ReasoningService.chatOverNote as jest.Mock).mockRejectedValueOnce(
      new LocalReasoningError('APPLE_LLM_FAILED', 'GenerationError -1'),
    );
    const { getByTestId, findByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });

    expect((await findByTestId('chat-error')).props.children).toBe(
      chatErrorMessage.CHAT_ON_DEVICE_UNAVAILABLE_MESSAGE,
    );
    expect(toChatErrorMessage).toHaveBeenCalledWith(expect.any(LocalReasoningError), {
      surface: 'noteChat',
    });
    toChatErrorMessage.mockRestore();
  });

  it('says an empty answer came back rather than showing a blank bubble', async () => {
    const { CHAT_EMPTY_ANSWER_MESSAGE } = jest.requireActual('@/lib/chat/chatErrorMessage');
    (ReasoningService.chatOverNote as jest.Mock).mockResolvedValueOnce({ text: ' ', model: 'x' });
    const { getByTestId, findByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });
    expect((await findByTestId('chat-error')).props.children).toBe(CHAT_EMPTY_ANSWER_MESSAGE);
  });

  it('shows another failure’s own text', async () => {
    (ReasoningService.chatOverNote as jest.Mock).mockRejectedValueOnce(new Error('offline'));
    const { getByTestId, findByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('chat-suggestion-List action items'));
    });
    expect((await findByTestId('chat-error')).props.children).toBe('offline');
  });
});

describe('NoteEditorScreen recording note', () => {
  beforeEach(() => {
    mockMeetingSession.liveNoteId = null;
    mockLeaseHeld = false;
  });

  it('points a note the live session is recording back to the meeting', () => {
    mockNote = note({ transcriptionStatus: 'recording' });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    mockMeetingSession.liveNoteId = 7;
    const { getByText, getByTestId, queryByText } = render(<NoteEditorScreen />);

    // A recording note opens on its transcript, which shows the status.
    expect(getByText('This meeting is still recording.')).toBeTruthy();
    fireEvent.press(getByText('Open meeting'));
    expect(mockPush).toHaveBeenCalledWith('/(tabs)/(notes)/meeting-record');

    fireEvent.press(getByTestId('note-tab-notes'));
    expect(getByText('This meeting is still recording.')).toBeTruthy();
    expect(queryByText('You can edit these notes once the recording stops.')).toBeNull();
    mockPush.mockClear();
    fireEvent.press(getByText('Open meeting'));
    expect(mockPush).toHaveBeenCalledWith('/(tabs)/(notes)/meeting-record');
  });

  describe('while dictating', () => {
    afterEach(() => {
      mockDictation.isRecording = false;
      mockDictation.isProcessing = false;
      jest.useRealTimers();
    });

    it('shows no capsule, only the mic, until dictation starts', () => {
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      const { getByLabelText, queryByTestId } = render(<NoteEditorScreen />);
      expect(getByLabelText('Start dictation')).toBeTruthy();
      expect(queryByTestId('dictation-capsule')).toBeNull();
    });

    it('replaces the mic with a ticking capsule whose stop ends dictation', () => {
      jest.useFakeTimers();
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      mockDictation.isRecording = true;
      const { getByLabelText, getByTestId, getByText, queryByLabelText } = render(
        <NoteEditorScreen />,
      );

      expect(queryByLabelText('Start dictation')).toBeNull();
      expect(getByText('RECORDING')).toBeTruthy();
      expect(getByTestId('dictation-capsule-clock').props.children).toBe('00:00');
      act(() => {
        jest.advanceTimersByTime(3000);
      });
      expect(getByTestId('dictation-capsule-clock').props.children).toBe('00:03');

      fireEvent.press(getByLabelText('Stop dictation'));
      expect(mockDictation.stopRecording).toHaveBeenCalled();
    });

    it('configures note dictation with in-app-dictation lease and iOS background recording', () => {
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      render(<NoteEditorScreen />);

      expect(mockUseAudioRecording).toHaveBeenCalledWith(
        expect.objectContaining({
          allowsBackgroundRecording: true,
          captureLeaseOwner: 'in-app-dictation',
        }),
      );
    });

    it('shows NOT RECORDING and freezes the clock when the native recorder pauses, then alerts on partial capture', async () => {
      jest.useFakeTimers();
      const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      const recorder = {
        isRecording: true,
        getStatus: () => ({ isRecording: recorder.isRecording }),
        pause: jest.fn(),
        record: jest.fn(),
      };
      mockDictation.isRecording = true;
      mockDictation.audioRecorder = recorder;
      mockDictation.canResumeRecording = () => true;

      try {
        const { getByLabelText, getByTestId, getByText } = render(<NoteEditorScreen />);

        expect(getByText('RECORDING')).toBeTruthy();
        act(() => {
          jest.advanceTimersByTime(5000);
        });
        expect(getByTestId('dictation-capsule-clock').props.children).toBe('00:05');

        recorder.isRecording = false;
        act(() => {
          jest.advanceTimersByTime(35_000);
        });
        expect(getByText('NOT RECORDING')).toBeTruthy();
        expect(getByTestId('dictation-capsule-clock').props.children).toBe('00:05');

        await act(async () => {
          fireEvent.press(getByLabelText('Stop dictation'));
        });
        expect(mockDictation.stopRecording).toHaveBeenCalled();
        expect(alertSpy).toHaveBeenCalledWith(
          "Part of this dictation wasn't recorded",
          expect.stringContaining('under 1 min'),
        );
      } finally {
        mockDictation.audioRecorder = null;
        mockDictation.canResumeRecording = undefined;
        alertSpy.mockRestore();
      }
    });

    it('measures elapsed time at Stop so slow transcription does not trigger a false partial-capture alert', async () => {
      jest.useFakeTimers();
      const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      const recorder = {
        isRecording: true,
        getStatus: () => ({ isRecording: true }),
        pause: jest.fn(),
        record: jest.fn(),
      };
      mockDictation.isRecording = true;
      mockDictation.audioRecorder = recorder;
      mockDictation.canResumeRecording = () => true;
      mockDictation.stopRecording.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              latestUseAudioRecordingOptions.onComplete?.('Finished after slow upload');
              resolve();
            }, 45_000);
          }),
      );

      try {
        const { getByLabelText } = render(<NoteEditorScreen />);
        act(() => {
          jest.advanceTimersByTime(10_000);
        });

        await act(async () => {
          fireEvent.press(getByLabelText('Stop dictation'));
          jest.advanceTimersByTime(45_000);
        });

        expect(alertSpy).not.toHaveBeenCalled();
      } finally {
        mockDictation.audioRecorder = null;
        mockDictation.canResumeRecording = undefined;
        alertSpy.mockRestore();
      }
    });

    it('shows a dismissible Record Meeting tip after 3 minutes of note dictation', () => {
      jest.useFakeTimers();
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      mockDictation.isRecording = true;
      mockDictation.audioRecorder = null;

      const { getByLabelText, getByTestId, queryByTestId } = render(<NoteEditorScreen />);

      expect(queryByTestId('long-dictation-meeting-nudge')).toBeNull();
      act(() => {
        jest.advanceTimersByTime(180_000);
      });
      expect(getByTestId('long-dictation-meeting-nudge')).toBeTruthy();

      fireEvent.press(getByLabelText('Dismiss tip'));
      expect(queryByTestId('long-dictation-meeting-nudge')).toBeNull();
    });

    it('cancels recording and calls repeat() when confirming Discard on blocked back navigation', async () => {
      const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      mockDictation.isRecording = true;

      try {
        render(<NoteEditorScreen />);
        expect(latestPreventRemove.preventRemove).toBe(true);

        const repeat = jest.fn();
        act(() => {
          latestPreventRemove.callback?.({ data: { action: { type: 'GO_BACK' } }, repeat });
        });

        expect(alertSpy).toHaveBeenCalledWith(
          'Discard recording?',
          'Leaving now will stop and discard your active dictation recording.',
          expect.any(Array),
        );
        const buttons = alertSpy.mock.calls[0][2] ?? [];
        const discardButton = buttons.find((b) => b.text === 'Discard');
        expect(discardButton).toBeDefined();

        await act(async () => {
          discardButton?.onPress?.();
          await Promise.resolve();
        });

        expect(mockDictation.cancelRecording).toHaveBeenCalledTimes(1);
        expect(repeat).toHaveBeenCalledTimes(1);
      } finally {
        alertSpy.mockRestore();
      }
    });

    it('says it is transcribing, with no clock or stop, while the dictation is processed', () => {
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      mockDictation.isProcessing = true;
      const { getByText, queryByLabelText, queryByTestId } = render(<NoteEditorScreen />);

      expect(getByText('TRANSCRIBING…')).toBeTruthy();
      expect(queryByTestId('dictation-capsule-clock')).toBeNull();
      expect(queryByLabelText('Stop dictation')).toBeNull();
      expect(queryByLabelText('Start dictation')).toBeNull();
    });

    it('offers Record meeting only on a note this app made from a calendar event', () => {
      mockSegments = [];
      mockNote = note({
        noteType: 'meeting',
        transcriptionStatus: 'idle',
        calendarEventId: JSON.stringify({
          provider: 'google',
          accountSubject: 'sub-1',
          calendarId: 'primary',
          eventId: 'evt-1',
          iCalUID: 'uid-1@google.com',
        }),
      });
      mockNotesState.notes = [mockNote];
      const fromComingUp = render(<NoteEditorScreen />);
      expect(fromComingUp.getByTestId('record-meeting-capsule')).toBeTruthy();
      fromComingUp.unmount();

      // Desktop links a note to its own event id: a notes-only join keeps the usual editor.
      mockNote = note({
        noteType: 'meeting',
        transcriptionStatus: 'idle',
        calendarEventId: 'calendar-event-context',
      });
      mockNotesState.notes = [mockNote];
      const fromDesktop = render(<NoteEditorScreen />);
      expect(fromDesktop.queryByTestId('record-meeting-capsule')).toBeNull();
      expect(fromDesktop.getByLabelText('Start dictation')).toBeTruthy();
    });

    it('hides Record meeting on somebody else’s synced note', () => {
      mockSegments = [];
      mockNote = note({
        transcriptionStatus: 'idle',
        calendarEventId: JSON.stringify({ calendarId: 'primary', eventId: 'evt-1' }),
        remoteId: 'r1',
        ownerUserId: 'another-user',
      });
      mockNotesState.notes = [mockNote];
      const view = render(<NoteEditorScreen />);
      expect(view.queryByTestId('record-meeting-capsule')).toBeNull();
      expect(view.getByLabelText('Start dictation')).toBeTruthy();
    });

    it('only offers to start another meeting once the current one has closed', () => {
      mockSegments = [];
      mockNote = note({
        transcriptionStatus: 'idle',
        calendarEventId: JSON.stringify({ calendarId: 'primary', eventId: 'evt-1' }),
      });
      mockNotesState.notes = [mockNote];
      mockMeetingSession.open = true;
      const view = render(<NoteEditorScreen />);
      expect(view.queryByTestId('record-meeting-capsule')).toBeNull();
      mockMeetingSession.open = false;
      view.rerender(<NoteEditorScreen />);
      expect(view.getByTestId('record-meeting-capsule')).toBeTruthy();
    });

    it('stacks the capsule above the meeting bar while a meeting is open', () => {
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      mockDictation.isRecording = true;
      const dockBottom = (): number => {
        const view = render(<NoteEditorScreen />);
        const bottom = StyleSheet.flatten(view.getByTestId('dictation-capsule-dock').props.style)
          .bottom as number;
        view.unmount();
        return bottom;
      };

      const alone = dockBottom();
      mockMeetingSession.open = true;
      const withMeetingBar = dockBottom();
      mockMeetingSession.open = false;

      expect(withMeetingBar - alone).toBeGreaterThanOrEqual(44);
    });

    it('tells VoiceOver how long it has been dictating and when it moves on', () => {
      jest.useFakeTimers();
      const announce = jest
        .spyOn(AccessibilityInfo, 'announceForAccessibility')
        .mockImplementation(() => undefined);
      mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
      mockDictation.isRecording = true;
      const view = render(<NoteEditorScreen />);
      act(() => {
        jest.advanceTimersByTime(65_000);
      });
      expect(view.getByLabelText('Dictating, 1 minute 5 seconds')).toBeTruthy();

      mockDictation.isRecording = false;
      mockDictation.isProcessing = true;
      view.rerender(<NoteEditorScreen />);
      expect(announce).toHaveBeenCalledWith('Transcribing dictation');

      mockDictation.isProcessing = false;
      view.rerender(<NoteEditorScreen />);
      expect(announce).toHaveBeenCalledWith('Dictation finished');
      announce.mockRestore();
    });
  });

  it('refuses Dictate while a meeting holds the lease, before the haptic or the paywall', () => {
    mockNote = note({ noteType: 'note', transcriptionStatus: 'idle' });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    mockLeaseHeld = true;
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const { getByLabelText } = render(<NoteEditorScreen />);

    fireEvent.press(getByLabelText('Start dictation'));

    expect(alertSpy).toHaveBeenCalledWith(
      'Dictation failed',
      'A meeting is being recorded. End it to dictate.',
    );
    expect(mockSafeHaptics).not.toHaveBeenCalled();
    expect(mockRegisterSuperwallGate).not.toHaveBeenCalled();
  });

  it('keeps today’s text for a stuck recording note the session does not own', () => {
    mockNote = note({ transcriptionStatus: 'recording' });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByText, getByTestId, queryByText } = render(<NoteEditorScreen />);

    expect(getByText('Recording audio...')).toBeTruthy();
    fireEvent.press(getByTestId('note-tab-notes'));
    expect(getByText('You can edit these notes once the recording stops.')).toBeTruthy();
    expect(queryByText('Open meeting')).toBeNull();
  });
});

describe('NoteEditorScreen missing note', () => {
  it('keeps a way back when the note is gone, on either stack', () => {
    mockNotesState.notes = [];
    mockRouteNoteId = '99';
    const { getByText, getByTestId, rerender } = render(<NoteEditorScreen />);
    expect(getByText('Note not found')).toBeTruthy();
    expect(getByTestId('back-button').props.children).toBe('/(tabs)/(notes)');

    rerender(
      <NoteEditorScreen stack={{ root: '/(tabs)/(chat)', routePrefix: '/(tabs)/(chat)/note' }} />,
    );
    expect(getByTestId('back-button').props.children).toBe('/(tabs)/(chat)');
  });
});

describe('NoteEditorScreen generated titles', () => {
  const personalNote = (title: string): Note =>
    note({
      title,
      noteType: 'personal',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
    });

  beforeEach(() => {
    mockConfigState.config.autoGenerateNoteTitle = true;
    mockSegments = [];
    mockSpeakers = [];
    (generateNoteTitle as jest.Mock).mockResolvedValue('Launch checklist');
  });

  it('applies the generated title to a note still carrying the default title', async () => {
    mockNote = personalNote('Untitled');
    mockNotesState.notes = [mockNote];

    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    await waitFor(() =>
      expect(mockUpdateNote).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ title: 'Launch checklist' }),
      ),
    );
  });

  it('keeps a title the user typed', async () => {
    mockNote = personalNote('Customer Planning');
    mockNotesState.notes = [mockNote];

    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    await waitFor(() => expect(mockUpdateNote).toHaveBeenCalledTimes(1));
    expect(mockUpdateNote.mock.calls[0][1]).not.toHaveProperty('title');
  });
});

jest.mock('@/components/notes/NoteShareSheet', () => ({ NoteShareSheet: () => null }));

it('runs signed-out note formatting through Providers without requiring a Cloud account', async () => {
  mockAuthState.user = null;
  mockConfigState.config.inference = {
    notes: {
      mode: 'providers',
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      credentialRef: 'provider.openai',
    },
  };
  const { getByTestId } = render(<NoteEditorScreen />);
  await act(async () => {
    fireEvent.press(getByTestId('run-action-1'));
  });
  await waitFor(() =>
    expect(ReasoningService.processText).toHaveBeenCalledWith(
      expect.objectContaining({ inferenceScope: 'notes' }),
    ),
  );
});

describe('NoteEditorScreen On-Device and provider routes', () => {
  let alertSpy: jest.SpyInstance;
  beforeEach(() => {
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  });
  afterEach(() => alertSpy.mockRestore());

  it('explains instead of offering Cloud when Note Formatting is On-Device', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockAppleAvailability = 'deviceNotEligible';
    mockConfigState.config.inference = { notes: { mode: 'local' } };
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });
    await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
    const [, message, buttons] = alertSpy.mock.calls[0];
    expect(message).toContain('Note Formatting is set to On-Device');
    expect((buttons ?? []).map((button: { text: string }) => button.text)).not.toContain(
      'Use Cloud Once',
    );
    expect(ReasoningService.processText).not.toHaveBeenCalled();
  });

  it('runs an On-Device action on a public note without the Cloud sign-in or paywall', async () => {
    // An anonymous session is exactly what the Cloud account check and paywall would stop.
    mockAuthState.user = { ...mockAuthState.user!, isAnonymous: true } as typeof mockAuthState.user;
    mockConfigState.config.inference = { notes: { mode: 'local' } };
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });
    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
    expect(mockRegisterSuperwallGate).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('names the provider when it offers to send a private note there once', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockNote = note({ isPrivate: 1 });
    mockNotesState.notes = [mockNote];
    mockAppleAvailability = 'deviceNotEligible';
    mockConfigState.config.inference = {
      notes: {
        mode: 'providers',
        providerId: 'groq',
        modelId: 'llama',
        credentialRef: 'provider.groq',
      },
    };
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });
    await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
    const [, message, buttons] = alertSpy.mock.calls[0];
    expect(message).toContain('Groq');
    expect(message).not.toMatch(/cloud AI/);
    const labels = (buttons ?? []).map((button: { text: string }) => button.text);
    expect(labels).toContain('Use Groq Once');
    expect(labels).not.toContain('Use Cloud Once');
  });

  it('still offers to enable local AI when the fallback is a provider', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockNote = note({ isPrivate: 1 });
    mockNotesState.notes = [mockNote];
    mockConfigState.config.appleLocalIntelligenceEnabled = false;
    mockConfigState.config.inference = {
      notes: {
        mode: 'providers',
        providerId: 'groq',
        modelId: 'llama',
        credentialRef: 'provider.groq',
      },
    };
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });
    await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
    const labels = (alertSpy.mock.calls[0][2] ?? []).map((button: { text: string }) => button.text);
    expect(labels).toEqual(['Cancel', 'Enable Local AI', 'Use Groq Once']);
  });

  // Note formatting follows its own selection in Local Mode; only a private note stays here.
  it('sends a shared note to the provider saved for note formatting in Local Mode', async () => {
    mockProcessingModeState.activeMode = 'private';
    mockAppleAvailability = 'deviceNotEligible';
    mockConfigState.config.inference = {
      notes: {
        mode: 'providers',
        providerId: 'groq',
        modelId: 'llama',
        credentialRef: 'provider.groq',
      },
    };
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });
    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('lets a signed-out user chat with a note when chat is On-Device', async () => {
    mockAuthState.user = null;
    mockConfigState.config.inference = { noteChat: { mode: 'local' } };
    (ReasoningService.chatOverNote as jest.Mock).mockResolvedValue({ text: 'Answer', model: 'x' });
    const { getByTestId } = render(<NoteEditorScreen />);
    fireEvent.changeText(getByTestId('chat-draft'), 'Who owns the launch?');
    await act(async () => {
      fireEvent.press(getByTestId('chat-send'));
    });
    await waitFor(() => expect(ReasoningService.chatOverNote).toHaveBeenCalledTimes(1));
    expect(alertSpy).not.toHaveBeenCalled();
    expect(mockRegisterSuperwallGate).not.toHaveBeenCalled();
  });
});

describe('NoteEditorScreen body tabs', () => {
  const plainNote = (overrides: Partial<Note> = {}): Note =>
    note({
      noteType: 'personal',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
      ...overrides,
    });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('shows Transcript and My notes on a meeting before notes are generated', () => {
    const { getByTestId, queryByTestId, getByText } = render(<NoteEditorScreen />);
    expect(getByTestId('note-tab-transcript')).toBeTruthy();
    expect(getByTestId('note-tab-notes')).toBeTruthy();
    expect(queryByTestId('note-tab-enhanced')).toBeNull();
    expect(getByText('Alice can take the first pass.')).toBeTruthy();
  });

  it('shows Enhanced and My notes once notes are generated', () => {
    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    const { getByTestId, queryByTestId, getByText } = render(<NoteEditorScreen />);
    expect(getByTestId('note-tab-enhanced')).toBeTruthy();
    expect(getByTestId('note-tab-notes')).toBeTruthy();
    expect(queryByTestId('note-tab-transcript')).toBeNull();
    expect(getByText('## Summary')).toBeTruthy();
  });

  it('shows no tabs on a plain note without generated notes', () => {
    mockNote = plainNote();
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { queryByTestId, getByTestId } = render(<NoteEditorScreen />);
    expect(queryByTestId('note-tab-notes')).toBeNull();
    expect(getByTestId('note-content-input')).toBeTruthy();
  });

  it('shows the processing status on the Transcript tab and keeps My notes reachable', () => {
    mockNote = note({ transcriptionStatus: 'transcribing' });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByText, getByTestId, queryByTestId, queryByText } = render(<NoteEditorScreen />);
    expect(getByText('Transcribing audio...')).toBeTruthy();
    expect(queryByTestId('note-content-input')).toBeNull();

    fireEvent.press(getByTestId('note-tab-notes'));

    expect(getByTestId('note-content-input').props.value).toBe('Alice owns the launch checklist.');
    expect(queryByText('Transcribing audio...')).toBeNull();
  });

  it('keeps a failed transcript on its own tab beside the generated notes and My notes', async () => {
    mockNote = note({ transcriptionStatus: 'failed', enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { findByText, getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId('note-tab-enhanced')).toBeTruthy();
    expect(getByTestId('note-tab-notes')).toBeTruthy();

    fireEvent.press(getByTestId('note-tab-transcript'));

    expect(await findByText('Transcript failed')).toBeTruthy();
  });

  describe('a meeting waiting for the connection', () => {
    const WAITING =
      "Waiting for a connection. This meeting will be transcribed when you're back online.";
    const awaiting = mockNotesState.isMeetingAwaitingConnection;
    let alertSpy: jest.SpyInstance;

    beforeEach(() => {
      awaiting.mockResolvedValue(true);
      alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      mockNote = note({ transcriptionStatus: 'failed', sourceFile: 'managed://meeting-7.wav' });
      mockNotesState.notes = [mockNote];
      mockSegments = [];
    });
    afterEach(() => {
      awaiting.mockReset().mockResolvedValue(false);
      alertSpy.mockRestore();
    });

    it('says it will be transcribed once back online instead of offering Retry', async () => {
      const { findByText, queryByText } = render(<NoteEditorScreen />);

      expect(await findByText(WAITING)).toBeTruthy();
      expect(awaiting).toHaveBeenCalledWith(7);
      expect(queryByText('Transcript failed')).toBeNull();
      expect(queryByText('Retry transcription')).toBeNull();
    });

    it('offers Retry for a meeting that is not waiting', async () => {
      awaiting.mockResolvedValue(false);
      const { findByText, queryByText } = render(<NoteEditorScreen />);

      expect(await findByText('Retry transcription')).toBeTruthy();
      expect(queryByText(WAITING)).toBeNull();
    });

    it('offers Retry once an automatic upload was tried and refused', async () => {
      const screen = render(<NoteEditorScreen />);
      expect(await screen.findByText(WAITING)).toBeTruthy();

      mockNote = { ...mockNote, transcriptionStatus: 'transcribing' };
      mockNotesState.notes = [mockNote];
      screen.rerender(<NoteEditorScreen />);
      expect(screen.getByText('Transcribing audio...')).toBeTruthy();

      awaiting.mockResolvedValue(false);
      mockNote = { ...mockNote, transcriptionStatus: 'failed' };
      mockNotesState.notes = [mockNote];
      screen.rerender(<NoteEditorScreen />);

      expect(await screen.findByText('Retry transcription')).toBeTruthy();
      expect(screen.queryByText(WAITING)).toBeNull();
    });

    it('says so when Retry finds no connection, and shows the meeting waiting', async () => {
      awaiting.mockResolvedValueOnce(false).mockResolvedValue(true);
      mockRetryMeetingTranscription.mockResolvedValueOnce('waiting-for-connection');
      const { findByText } = render(<NoteEditorScreen />);

      fireEvent.press(await findByText('Retry transcription'));

      expect(await findByText(WAITING)).toBeTruthy();
      expect(alertSpy).toHaveBeenCalledWith(
        "You're offline",
        "This meeting will be transcribed when you're back online.",
      );
    });
  });

  it('lets an upload with a transcript keep editable notes without changing its transcript', () => {
    jest.useFakeTimers();
    mockNote = note({
      noteType: 'upload',
      calendarEventId: null,
      participants: null,
      content: '',
    });
    mockNotesState.notes = [mockNote];
    const { getByText, getByTestId, queryByTestId } = render(<NoteEditorScreen />);
    expect(getByText('Alice can take the first pass.')).toBeTruthy();
    expect(queryByTestId('note-content-input')).toBeNull();

    fireEvent.press(getByTestId('note-tab-notes'));
    expect(getByTestId('note-content-input').props.value).toBe('');
    expect(getByTestId('note-content-input').props.editable).toBe(true);
    expect(getByTestId('note-content-input').props.placeholder).toBe('Add your own notes…');
    fireEvent.changeText(getByTestId('note-content-input'), 'Send the revised checklist.');
    act(() => {
      jest.advanceTimersByTime(800);
    });
    expect(mockUpdateNote).toHaveBeenCalledWith(7, { content: 'Send the revised checklist.' });
    expect(extractCorrections).not.toHaveBeenCalled();

    fireEvent.press(getByTestId('note-tab-transcript'));
    expect(getByText('Alice can take the first pass.')).toBeTruthy();
    expect(queryByTestId('note-content-input')).toBeNull();
  });

  it('keeps an upload’s transcript tab and typed notes beside generated notes', () => {
    mockNote = note({
      noteType: 'upload',
      calendarEventId: null,
      participants: null,
      content: 'Send the revised checklist.',
      enhancedContent: '## Summary',
    });
    mockNotesState.notes = [mockNote];
    const { getByText, getByTestId, queryByTestId } = render(<NoteEditorScreen />);
    expect(getByText('## Summary')).toBeTruthy();
    expect(getByTestId('note-tab-enhanced')).toBeTruthy();
    expect(getByTestId('note-tab-transcript')).toBeTruthy();

    fireEvent.press(getByTestId('note-tab-notes'));
    expect(getByTestId('note-content-input').props.value).toBe('Send the revised checklist.');
    expect(getByTestId('note-content-input').props.editable).toBe(true);

    fireEvent.press(getByTestId('note-tab-transcript'));
    expect(getByText('Alice can take the first pass.')).toBeTruthy();
    expect(queryByTestId('note-content-input')).toBeNull();
  });

  it('shows an uploaded file without segments as its editable transcript text', () => {
    mockNote = note({
      noteType: 'upload',
      calendarEventId: null,
      participants: null,
      diarizationEnabled: 0,
      content: 'Alice can take the first pass.',
      enhancedContent: '## Summary',
    });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByTestId } = render(<NoteEditorScreen />);
    const bodyTab = getByTestId('note-tab-notes');
    expect(within(bodyTab).getByText('Transcript')).toBeTruthy();

    fireEvent.press(bodyTab);

    expect(getByTestId('note-content-input').props.value).toBe('Alice can take the first pass.');
  });

  it('saves edits to the typed meeting notes without learning dictionary corrections', () => {
    jest.useFakeTimers();
    const { getByTestId } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('note-tab-notes'));
    const input = getByTestId('note-content-input');
    expect(input.props.value).toBe('Alice owns the launch checklist.');

    fireEvent.changeText(input, 'Alice owns the launch checklist and the demo.');
    act(() => {
      jest.advanceTimersByTime(800);
    });

    // Only changed fields are saved.
    expect(mockUpdateNote).toHaveBeenCalledWith(7, {
      content: 'Alice owns the launch checklist and the demo.',
    });
    expect(extractCorrections).not.toHaveBeenCalled();
  });

  it('still learns dictionary corrections from plain note edits', () => {
    jest.useFakeTimers();
    mockNote = plainNote();
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByTestId } = render(<NoteEditorScreen />);
    fireEvent.changeText(getByTestId('note-content-input'), 'Alice owns the launch checklists.');
    act(() => {
      jest.advanceTimersByTime(800);
    });
    expect(extractCorrections).toHaveBeenCalled();
  });

  it('still learns dictionary corrections from a meeting without a transcript, which can be dictated into', () => {
    jest.useFakeTimers();
    mockNote = note({ transcriptionStatus: 'done' });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByTestId } = render(<NoteEditorScreen />);
    fireEvent.changeText(getByTestId('note-content-input'), 'Alice owns the launch checklists.');
    act(() => {
      jest.advanceTimersByTime(800);
    });
    expect(extractCorrections).toHaveBeenCalled();
  });

  it('keeps My notes read-only while the meeting is still recording them', () => {
    mockNote = note({ transcriptionStatus: 'recording' });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { getByTestId, getByText } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('note-tab-notes'));
    expect(getByTestId('note-content-input').props.editable).toBe(false);
    expect(getByText('You can edit these notes once the recording stops.')).toBeTruthy();
  });

  it('switches from Transcript to Enhanced when generated notes arrive', () => {
    const { rerender, getByText, queryByText } = render(<NoteEditorScreen />);
    expect(getByText('Alice can take the first pass.')).toBeTruthy();

    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    rerender(<NoteEditorScreen />);

    expect(getByText('## Summary')).toBeTruthy();
    expect(queryByText('Alice can take the first pass.')).toBeNull();
  });

  it('stays on My notes when generated notes arrive', () => {
    const { rerender, getByTestId } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('note-tab-notes'));

    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    rerender(<NoteEditorScreen />);

    expect(getByTestId('note-content-input')).toBeTruthy();
  });

  it('saves edits to the generated notes when Done is pressed', () => {
    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    const { getByTestId } = render(<NoteEditorScreen />);

    fireEvent.press(getByTestId('enhanced-edit'));
    fireEvent.changeText(getByTestId('enhanced-editor'), '## Summary\n- Launch Friday');
    fireEvent.press(getByTestId('enhanced-done'));

    expect(mockUpdateNote).toHaveBeenCalledWith(7, {
      enhancedContent: '## Summary\n- Launch Friday',
    });
  });

  it('saves an unfinished edit to the generated notes when the screen closes', () => {
    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    const { getByTestId, unmount } = render(<NoteEditorScreen />);

    fireEvent.press(getByTestId('enhanced-edit'));
    fireEvent.changeText(getByTestId('enhanced-editor'), '## Summary\n- Draft');
    unmount();

    expect(mockUpdateNote).toHaveBeenCalledWith(7, { enhancedContent: '## Summary\n- Draft' });
  });
});

describe('NoteEditorScreen replacing generated notes', () => {
  let alertSpy: jest.SpyInstance;
  beforeEach(() => {
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
  });
  afterEach(() => alertSpy.mockRestore());

  const pressReplace = async (): Promise<void> => {
    const buttons = (alertSpy.mock.calls[0][2] ?? []) as { text: string; onPress?: () => void }[];
    await act(async () => {
      buttons.find((button) => button.text === 'Replace')?.onPress?.();
    });
  };

  it('asks before an action replaces the generated notes', async () => {
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    expect(alertSpy).toHaveBeenCalledWith(
      'Replace enhanced notes?',
      'Running this action replaces the current enhanced notes, including any edits.',
      expect.any(Array),
    );
    expect(ReasoningService.processText).not.toHaveBeenCalled();

    await pressReplace();
    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
  });

  it('leaves the notes alone when the replacement is cancelled', async () => {
    const { getByTestId } = render(<NoteEditorScreen />);
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });
    const buttons = (alertSpy.mock.calls[0][2] ?? []) as { text: string; style?: string }[];
    expect(buttons.map((button) => button.text)).toEqual(['Cancel', 'Replace']);
    expect(buttons[0].style).toBe('cancel');
    expect(ReasoningService.processText).not.toHaveBeenCalled();
  });

  const runActionOverEdit = async (): Promise<ReturnType<typeof render>> => {
    const screen = render(<NoteEditorScreen />);
    fireEvent.press(screen.getByTestId('enhanced-edit'));
    fireEvent.changeText(screen.getByTestId('enhanced-editor'), '## Edited');
    await act(async () => {
      fireEvent.press(screen.getByTestId('run-action-1'));
    });
    await pressReplace();
    await waitFor(() => expect(ReasoningService.processText).toHaveBeenCalledTimes(1));
    // Outlast the 800 ms save debounce.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });
    return screen;
  };
  const savedEnhanced = (): unknown[] =>
    mockUpdateNote.mock.calls
      .map(([, updates]) => updates.enhancedContent)
      .filter((value) => value !== undefined);

  it('saves an unsaved edit before the action, so it cannot overwrite the new notes', async () => {
    await runActionOverEdit();

    const saved = savedEnhanced();
    expect(saved[0]).toBe('## Edited');
    expect(saved.filter((value) => value === '## Edited')).toHaveLength(1);
  });

  it('asks before replacing notes typed since they were last cleared', async () => {
    mockUpdateNote.mockImplementation((id: number, updates: Partial<Note>) => {
      mockNote = { ...mockNote!, ...updates };
      mockNotesState.notes = [mockNote];
    });
    const { getByTestId, rerender } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('enhanced-edit'));
    fireEvent.changeText(getByTestId('enhanced-editor'), '');
    // Outlast the 800 ms save debounce, so the cleared notes are what is saved.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });
    rerender(<NoteEditorScreen />);
    expect(mockNote?.enhancedContent).toBe('');

    fireEvent.changeText(getByTestId('enhanced-editor'), '## Rewritten');
    await act(async () => {
      fireEvent.press(getByTestId('run-action-1'));
    });

    expect(alertSpy).toHaveBeenCalledWith(
      'Replace enhanced notes?',
      expect.any(String),
      expect.any(Array),
    );
    expect(ReasoningService.processText).not.toHaveBeenCalled();
  });

  it('keeps an unsaved edit when the action fails', async () => {
    (ReasoningService.processText as jest.Mock).mockRejectedValueOnce(new Error('offline'));

    await runActionOverEdit();

    expect(savedEnhanced()).toEqual(['## Edited']);
  });
});

describe('NoteEditorScreen switching notes', () => {
  it('closes an open speaker sheet when another note opens', () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const { getByText, queryByTestId, rerender } = render(<NoteEditorScreen />);
    fireEvent.press(getByText('Alice can take the first pass.'));
    const buttons = (alertSpy.mock.calls[0][2] ?? []) as { text: string; onPress?: () => void }[];
    act(() => {
      buttons.find((button) => button.text === 'Rename')?.onPress?.();
    });
    expect(queryByTestId('speaker-rename-sheet')).toBeTruthy();

    mockRouteNoteId = '8';
    mockNote = note({ id: 8 });
    mockNotesState.notes = [mockNote];
    rerender(<NoteEditorScreen />);

    expect(queryByTestId('speaker-rename-sheet')).toBeNull();
    alertSpy.mockRestore();
  });
});

describe('NoteEditorScreen transcript sheet', () => {
  it('opens the full transcript from View Transcript', () => {
    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    const { getByTestId, queryByTestId } = render(<NoteEditorScreen />);
    expect(queryByTestId('transcript-sheet')).toBeNull();

    fireEvent.press(getByTestId('menu-view-transcript'));

    expect(getByTestId('transcript-sheet').props.children).toContain(
      'Alice can take the first pass.',
    );
  });

  it('offers View Transcript before notes are generated too', () => {
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId('menu-view-transcript')).toBeTruthy();
  });

  it('has no View Transcript on a plain note', () => {
    mockNote = note({
      noteType: 'personal',
      diarizationEnabled: 0,
      calendarEventId: null,
      participants: null,
    });
    mockNotesState.notes = [mockNote];
    mockSegments = [];
    const { queryByTestId } = render(<NoteEditorScreen />);
    expect(queryByTestId('menu-view-transcript')).toBeNull();
  });
});

describe('NoteEditorScreen meta row', () => {
  beforeEach(() => {
    mockNotesState.folders = [
      {
        id: 1,
        name: 'Meetings',
        isDefault: 0,
        sortOrder: 0,
        spaceId: 1,
        clientFolderId: null,
        remoteId: null,
        deletedAt: null,
        pendingSync: 0,
        createdAt: null,
        updatedAt: null,
      } as Folder,
    ];
  });
  afterEach(() => {
    mockNotesState.folders = [];
    mockNotesState.spaces = [];
  });

  it('shows the attendees and folder of a calendar meeting', () => {
    const { getByTestId, getByText } = render(<NoteEditorScreen />);
    expect(getByTestId('note-meta-attendees')).toBeTruthy();
    expect(getByText('Alice')).toBeTruthy();
    expect(getByText('Meetings')).toBeTruthy();
  });

  it('opens the folder picker from the folder chip', () => {
    const { getByTestId, queryByTestId } = render(<NoteEditorScreen />);
    expect(queryByTestId('move-sheet')).toBeNull();
    fireEvent.press(getByTestId('note-meta-folder'));
    expect(getByTestId('move-sheet')).toBeTruthy();
  });

  it('lists the attendees from the attendees chip', () => {
    const { getByTestId, getByText } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('note-meta-attendees'));
    expect(getByText('Attendees')).toBeTruthy();
    expect(getByText('Alice Adams')).toBeTruthy();
  });

  it('hides the attendees chip on a note without attendees', () => {
    mockNote = note({ calendarEventId: null, participants: null });
    mockNotesState.notes = [mockNote];
    const { queryByTestId } = render(<NoteEditorScreen />);
    expect(queryByTestId('note-meta-attendees')).toBeNull();
  });

  it('names a note’s folder in another workspace’s Private than the one on screen', () => {
    const roadmap = {
      ...mockNotesState.folders[0],
      id: 5,
      name: 'Roadmap',
      privateWorkspaceId: 'workspace-acme',
    } as Folder;
    mockNotesState.getAllPrivateFolders.mockReturnValue([...mockNotesState.folders, roadmap]);
    mockNote = note({ folderId: 5 });
    mockNotesState.notes = [mockNote];
    try {
      const { getByText, queryByText } = render(<NoteEditorScreen />);
      expect(getByText('Roadmap')).toBeTruthy();
      expect(queryByText('Meetings')).toBeNull();
    } finally {
      mockNotesState.getAllPrivateFolders.mockImplementation(
        (): Folder[] => mockNotesState.folders,
      );
    }
  });

  it.each(['workspace-own', null])(
    'labels departed folders but only offers current Private targets with default %s',
    (defaultId): void => {
      const lost = {
        ...mockNotesState.folders[0],
        id: 6,
        name: 'Old team notes',
        privateWorkspaceId: 'workspace-gone',
      } as Folder;
      const lostSibling = { ...lost, id: 7, name: 'Old sibling folder' };
      mockNotesState.privateWorkspaces = defaultId
        ? [{ id: defaultId, name: 'Mine', is_default: true }]
        : [];
      mockNotesState.defaultPrivateWorkspaceId = defaultId;
      mockNotesState.getAllPrivateFolders.mockReturnValue([
        ...mockNotesState.folders,
        lost,
        lostSibling,
      ]);
      mockNote = note({ folderId: 6 });
      mockNotesState.notes = [mockNote];
      try {
        const { getByText, getByTestId } = render(<NoteEditorScreen />);
        expect(getByText('Old team notes')).toBeTruthy();
        fireEvent.press(getByTestId('note-meta-folder'));
        expect(getByTestId('move-sheet').props.accessibilityHint).toBe('Meetings');
      } finally {
        mockNotesState.privateWorkspaces = [];
        mockNotesState.defaultPrivateWorkspaceId = null;
        mockNotesState.getAllPrivateFolders.mockImplementation(
          (): Folder[] => mockNotesState.folders,
        );
      }
    },
  );

  it('offers no folders for a note whose Space is not on this device', () => {
    mockNote = note({ spaceId: 99 });
    mockNotesState.notes = [mockNote];
    const { queryByTestId, queryByText } = render(<NoteEditorScreen />);
    expect(queryByTestId('note-meta-folder')).toBeNull();
    expect(queryByText('Meetings')).toBeNull();
  });

  it('closes the folder picker if the note’s Space disappears while it is open', () => {
    mockNote = note({ spaceId: 1 });
    mockNotesState.notes = [mockNote];
    mockNotesState.spaces = [{ id: 1, kind: 'private', name: 'Private' } as Space];
    const { getByTestId, queryByTestId, rerender } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('note-meta-folder'));
    expect(getByTestId('move-sheet')).toBeTruthy();

    mockNotesState.spaces = [];
    rerender(<NoteEditorScreen />);
    expect(queryByTestId('move-sheet')).toBeNull();

    // It stays closed when the Space comes back.
    mockNotesState.spaces = [{ id: 1, kind: 'private', name: 'Private' } as Space];
    rerender(<NoteEditorScreen />);
    expect(queryByTestId('move-sheet')).toBeNull();
  });

  it('closes the folder picker when another note opens', () => {
    const { getByTestId, queryByTestId, rerender } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('note-meta-folder'));
    expect(getByTestId('move-sheet')).toBeTruthy();

    mockRouteNoteId = '8';
    mockNote = note({ id: 8 });
    mockNotesState.notes = [mockNote];
    rerender(<NoteEditorScreen />);

    expect(queryByTestId('move-sheet')).toBeNull();
  });

  describe('on a team note', () => {
    const teamSpace = { id: 2, kind: 'team', name: 'Engineering', workspaceId: 'w1' } as Space;
    const participants = JSON.stringify([
      {
        email: 'sam@example.com',
        displayName: 'Sam Lee',
        responseStatus: 'accepted',
        organizer: true,
        resource: false,
        self: true,
      },
      {
        email: 'user@example.com',
        displayName: 'Uma User',
        responseStatus: 'accepted',
        organizer: false,
        resource: false,
        self: false,
      },
    ]);
    beforeEach(() => {
      mockNotesState.spaces = [teamSpace];
    });

    it('labels you, not the teammate who created the note, as You', () => {
      mockNote = note({ spaceId: 2, ownerUserId: 'teammate-9', participants });
      mockNotesState.notes = [mockNote];
      const { getByTestId, getByText, queryByText } = render(<NoteEditorScreen />);
      expect(getByText('Sam +1')).toBeTruthy();

      fireEvent.press(getByTestId('note-meta-attendees'));
      expect(getByText('Sam Lee')).toBeTruthy();
      expect(getByText('You')).toBeTruthy();
      expect(queryByText('Uma User')).toBeNull();
    });

    it('labels you, not the teammate who created the note, as You while its Space is unknown', () => {
      mockNotesState.spaces = [];
      mockNote = note({ spaceId: 2, ownerUserId: 'teammate-9', participants });
      mockNotesState.notes = [mockNote];
      const { getByTestId, getByText, queryByText } = render(<NoteEditorScreen />);
      fireEvent.press(getByTestId('note-meta-attendees'));
      expect(getByText('Sam Lee')).toBeTruthy();
      expect(getByText('You')).toBeTruthy();
      expect(queryByText('Uma User')).toBeNull();
    });

    it('trusts your calendar’s own row on a team note you created', () => {
      // Your calendar account needn't share your OpenWhispr address.
      const ownCalendar = JSON.stringify([
        {
          email: 'uma@corp.example',
          displayName: 'Uma User',
          responseStatus: 'accepted',
          organizer: false,
          resource: false,
          self: true,
        },
        {
          email: 'sam@example.com',
          displayName: 'Sam Lee',
          responseStatus: 'accepted',
          organizer: false,
          resource: false,
          self: false,
        },
      ]);
      mockNote = note({ spaceId: 2, ownerUserId: 'user-1', participants: ownCalendar });
      mockNotesState.notes = [mockNote];
      const { getByTestId, getByText, queryByText } = render(<NoteEditorScreen />);
      expect(getByText('Sam +1')).toBeTruthy();
      fireEvent.press(getByTestId('note-meta-attendees'));
      expect(getByText('You')).toBeTruthy();
      expect(queryByText('Uma User')).toBeNull();
    });
  });

  it('dates a note pulled before its creation time synced by its last edit, not the pull', () => {
    mockNote = note({ createdAt: '2025-09-27 08:00:00', updatedAt: '2025-06-26T12:00:00.000Z' });
    mockNotesState.notes = [mockNote];
    const { getByText, queryByText } = render(<NoteEditorScreen />);
    expect(getByText(/^Jun 26, 2025/)).toBeTruthy();
    expect(queryByText(/^Sep 27, 2025/)).toBeNull();
  });

  it('keeps that date after the note is edited on this device', () => {
    mockNote = note({
      createdAt: '2025-09-27 08:00:00',
      updatedAt: '2025-09-28 10:00:00',
      cloudUpdatedAt: '2025-06-26T12:00:00.000Z',
    });
    mockNotesState.notes = [mockNote];
    const { getByText, queryByText } = render(<NoteEditorScreen />);
    expect(getByText(/^Jun 26, 2025/)).toBeTruthy();
    expect(queryByText(/^Sep 27, 2025/)).toBeNull();
  });
});

describe('NoteEditorScreen clearing generated notes', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps the editor open when the generated notes are cleared mid-edit', () => {
    jest.useFakeTimers();
    mockNote = note({ enhancedContent: '## Summary' });
    mockNotesState.notes = [mockNote];
    const { getByTestId, rerender } = render(<NoteEditorScreen />);

    fireEvent.press(getByTestId('enhanced-edit'));
    fireEvent.changeText(getByTestId('enhanced-editor'), '');
    act(() => {
      jest.advanceTimersByTime(800);
    });
    expect(mockUpdateNote).toHaveBeenCalledWith(7, { enhancedContent: '' });

    // The store now holds the cleared notes.
    mockNote = note({ enhancedContent: '' });
    mockNotesState.notes = [mockNote];
    rerender(<NoteEditorScreen />);

    fireEvent.changeText(getByTestId('enhanced-editor'), '## Rewritten');
    fireEvent.press(getByTestId('enhanced-done'));
    expect(mockUpdateNote).toHaveBeenLastCalledWith(7, { enhancedContent: '## Rewritten' });
  });
});

describe('NoteEditorScreen voice setup', () => {
  let alertSpy: jest.SpyInstance;
  const longSegments = (): Segment[] => [
    segment({
      id: 20,
      speakerLabel: 'speaker_0',
      startMs: 0,
      endMs: 15000,
      text: 'I will own the launch.',
    }),
  ];

  beforeEach(() => {
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    mockNote = note({ sourceFile: 'managed://meeting-7.wav', transcriptionStatus: 'done' });
    mockNotesState.notes = [mockNote];
    mockSegments = longSegments();
    mockSpeakers = [speaker()];
    mockNotesState.meetingSpeakerEmbeddingsByNoteId = { 7: { speaker_0: [0.1, 0.2] } };
  });
  afterEach(() => alertSpy.mockRestore());

  it('offers voice setup on a meeting recorded on this device', () => {
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId('voice-setup-banner')).toBeTruthy();
  });

  it('loads your voice profiles, which a meeting opened straight from recording never did', () => {
    render(<NoteEditorScreen />);
    expect(mockLoadVoiceProfiles).toHaveBeenCalled();
  });

  it('offers it once the recording is gone, from the samples held in memory', () => {
    mockNote = note({ sourceFile: null, transcriptionStatus: 'done' });
    mockNotesState.notes = [mockNote];
    const { getByTestId } = render(<NoteEditorScreen />);
    expect(getByTestId('voice-setup-banner')).toBeTruthy();
  });

  it('does not offer it on a meeting without speaker labels, or once you have a profile', () => {
    mockNote = note({ sourceFile: 'managed://meeting-7.wav', diarizationEnabled: 0 });
    mockNotesState.notes = [mockNote];
    const { queryByTestId, rerender } = render(<NoteEditorScreen />);
    expect(queryByTestId('voice-setup-banner')).toBeNull();

    mockNote = note({ sourceFile: 'managed://meeting-7.wav' });
    mockNotesState.notes = [mockNote];
    mockNotesState.voiceProfiles = [{ id: 1, isOwner: 1 } as SpeakerProfile];
    rerender(<NoteEditorScreen />);
    expect(queryByTestId('voice-setup-banner')).toBeNull();
  });

  it("doesn't offer it once this meeting's samples are gone, such as after a restart", () => {
    mockNotesState.meetingSpeakerEmbeddingsByNoteId = {};
    const { queryByTestId } = render(<NoteEditorScreen />);
    expect(queryByTestId('voice-setup-banner')).toBeNull();
  });

  it('waits for settings to load, so a dismissed banner never flashes', () => {
    const loaded = mockConfigState.config;
    mockConfigState.config = null as unknown as Partial<UserConfig>;
    try {
      const { queryByTestId } = render(<NoteEditorScreen />);
      expect(queryByTestId('voice-setup-banner')).toBeNull();
    } finally {
      mockConfigState.config = loaded;
    }
  });

  it('hides the banner for good when dismissed, under its own setting', () => {
    const { getByTestId } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('voice-setup-banner-dismiss'));
    expect(mockUpdateConfig).toHaveBeenCalledWith({
      voiceSetupBannerDismissedAt: expect.any(String),
    });
  });

  it('still shows for someone who dismissed the old notes-list card', () => {
    (mockConfigState.config as Record<string, unknown>).voiceProfilePromptDismissedAt =
      '2026-09-01T00:00:00.000Z';
    try {
      const { getByTestId } = render(<NoteEditorScreen />);
      expect(getByTestId('voice-setup-banner')).toBeTruthy();
    } finally {
      delete (mockConfigState.config as Record<string, unknown>).voiceProfilePromptDismissedAt;
    }
  });

  it('makes the tapped speaker your voice', () => {
    const { getByTestId, getByText } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('voice-setup-banner-set-up'));
    fireEvent.press(getByTestId('thats-me-10'));

    expect(mockClaimSpeakerAsMe).toHaveBeenCalledWith(7, 10);
    expect(getByText('Got it')).toBeTruthy();
  });

  it('explains and keeps the script offer when the sample is gone', () => {
    mockClaimSpeakerAsMe.mockImplementationOnce(() => {
      throw new Error("This meeting's voice sample is no longer available.");
    });
    const { getByTestId, queryByText } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('voice-setup-banner-set-up'));
    fireEvent.press(getByTestId('thats-me-10'));

    expect(alertSpy).toHaveBeenCalledWith(
      "Couldn't save your voice",
      'Read a short script instead to teach OpenWhispr your voice.',
    );
    expect(queryByText('Got it')).toBeNull();
    expect(getByTestId('thats-me-read-script')).toBeTruthy();
  });

  it("doesn't suggest the script when you already have a voice profile", () => {
    const { SpeakerProfileOwnerAlreadyExistsError } = jest.requireActual(
      '@/data/local/notesRepository',
    );
    mockClaimSpeakerAsMe.mockImplementationOnce(() => {
      throw new SpeakerProfileOwnerAlreadyExistsError();
    });
    const { getByTestId } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('voice-setup-banner-set-up'));
    fireEvent.press(getByTestId('thats-me-10'));

    expect(alertSpy).toHaveBeenCalledWith(
      "You've already taught OpenWhispr your voice",
      'Open it in Voice Profiles and choose Retrain Voice.',
    );
    // Reloading picks up the profile, which hides the banner.
    expect(mockLoadVoiceProfiles).toHaveBeenCalledTimes(2);
  });

  it('opens the script for this meeting once the sheet has finished closing', () => {
    const { getByTestId, UNSAFE_getAllByType } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('voice-setup-banner-set-up'));
    const sheet = UNSAFE_getAllByType(Modal).find(
      (modal) => modal.props.presentationStyle === 'pageSheet' && modal.props.visible,
    );
    fireEvent.press(getByTestId('thats-me-read-script'));

    // Pushing while the sheet slides away gets dropped on iOS.
    expect(mockPush).not.toHaveBeenCalled();
    act(() => sheet?.props.onDismiss());

    expect(mockPush).toHaveBeenCalledWith('/(tabs)/(notes)/voice-enrollment?owner=1&noteId=7');
  });

  it('opens the script right away on Android, which has no sheet onDismiss', () => {
    const platform = Platform.OS;
    Platform.OS = 'android';
    try {
      const { getByTestId } = render(<NoteEditorScreen />);
      fireEvent.press(getByTestId('voice-setup-banner-set-up'));
      fireEvent.press(getByTestId('thats-me-read-script'));

      expect(mockPush).toHaveBeenCalledWith('/(tabs)/(notes)/voice-enrollment?owner=1&noteId=7');
    } finally {
      Platform.OS = platform;
    }
  });

  it('opens the script on the stack the note was opened from', () => {
    const platform = Platform.OS;
    Platform.OS = 'android';
    try {
      const { getByTestId } = render(
        <NoteEditorScreen stack={{ root: '/(tabs)/(chat)', routePrefix: '/(tabs)/(chat)/note' }} />,
      );
      fireEvent.press(getByTestId('voice-setup-banner-set-up'));
      fireEvent.press(getByTestId('thats-me-read-script'));

      expect(mockPush).toHaveBeenCalledWith(
        '/(tabs)/(chat)/note/voice-enrollment?owner=1&noteId=7',
      );
    } finally {
      Platform.OS = platform;
    }
  });

  it("doesn't open the script for another note after switching mid-close", () => {
    const { getByTestId, UNSAFE_getAllByType, rerender } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('voice-setup-banner-set-up'));
    const sheet = UNSAFE_getAllByType(Modal).find(
      (modal) => modal.props.presentationStyle === 'pageSheet' && modal.props.visible,
    );
    fireEvent.press(getByTestId('thats-me-read-script'));

    mockRouteNoteId = '8';
    mockNote = note({ id: 8, sourceFile: 'managed://meeting-8.wav' });
    mockNotesState.notes = [mockNote];
    rerender(<NoteEditorScreen />);
    act(() => sheet?.props.onDismiss());

    expect(mockPush).not.toHaveBeenCalled();
  });

  it('closes the sheet when another note opens', () => {
    const { getByTestId, queryByTestId, rerender } = render(<NoteEditorScreen />);
    fireEvent.press(getByTestId('voice-setup-banner-set-up'));
    expect(getByTestId('thats-me-sheet')).toBeTruthy();

    mockRouteNoteId = '8';
    mockNote = note({ id: 8, sourceFile: 'managed://meeting-8.wav' });
    mockNotesState.notes = [mockNote];
    rerender(<NoteEditorScreen />);

    expect(queryByTestId('thats-me-sheet')).toBeNull();
  });
});
