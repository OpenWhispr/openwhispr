jest.mock('expo-sqlite/localStorage/install', () => ({}));
jest.mock('@sentry/react-native', () => ({ captureException: jest.fn() }));
jest.mock('@/android/store/useNotesStore', () => ({ useNotesStore: { getState: () => ({}) } }));
import React from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';
import {
  consumeLiveMeetingClean,
  createLiveMeetingCheckpointer,
  setLiveMeetingClean,
} from '../liveMeetingCheckpoint';
import { formatMeetingClock, ActiveMeetingPill } from '../notes/ActiveMeetingBanner';
import { recoverOrphanedMeetings, type MeetingRecoveryDeps } from '../lib/meetingRecovery';
import { androidMeetingLifecycle } from '../meetingLifecycle';
import type { Note } from '@/android/shared/data';

const mockNavigate = jest.fn();
jest.mock('expo-router', () => ({
  router: { navigate: (...args: unknown[]) => mockNavigate(...args) },
  useSegments: () => ['(tabs)', '(notes)', 'index'],
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/android/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/android/shared/lib/utils', () => ({ safeHaptics: jest.fn() }));

const mockCheckpointRepo = jest.fn();
let mockSavedSegments: {
  id: number;
  noteId: number;
  text: string;
  startMs: number;
  endMs: number;
  speakerLabel: string | null;
  sortOrder: number;
}[] = [];

jest.mock('@/android/shared/data', () => ({
  notesRepository: {
    get checkpointLiveTranscript() {
      return mockCheckpointRepo;
    },
    getTranscriptionStatus: () => 'transcribing',
    getSegments: () => mockSavedSegments,
    getSpeakers: () => [{ speakerLabel: 'speaker_1' }, { speakerLabel: 'speaker_2' }],
    getNoteById: () => ({ id: 42 }),
  },
}));

const mockSliceWav = jest.fn();
jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: {
    sliceMeetingWav: (...args: unknown[]) => mockSliceWav(...args),
  },
}));

const mockTranscribe = jest.fn();
jest.mock('@/android/transcription/TranscriptionService', () => ({
  TranscriptionService: { transcribe: (...args: unknown[]) => mockTranscribe(...args) },
}));

const mockSaveLiveSpeakers = jest.fn();
const mockRunSpeakerPass = jest.fn(async () => 'applied');
jest.mock('../liveSpeakers/session', () => ({
  saveLiveSpeakers: (...args: unknown[]) => mockSaveLiveSpeakers(...args),
  runSpeakerPass: (...args: unknown[]) => mockRunSpeakerPass(...(args as [])),
}));
jest.mock('../liveSpeakers/whenSaved', () => jest.requireActual('../liveSpeakers/whenSaved'));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'josh', isAnonymous: false } }) },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));
jest.mock('@/android/shared/lib/notes/meetingTranscriptionId', () => ({
  getMeetingTranscriptionId: () => 'tid-42',
}));
jest.mock('@/android/shared/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguage: () => 'en',
}));
jest.mock('../localMeetingContext', () => ({ createLocalMeetingContext: jest.fn() }));
jest.mock('../cloudMeetingContext', () => ({
  createCloudMeetingContext: () => ({
    checkpoint: jest.fn(),
    dispose: jest.fn(),
    ownsSavedNote: () => true,
    recoverInterruptedNoteWhenOwnerReturns: jest.fn(),
  }),
}));
jest.mock('../meetingRouting', () => ({ meetingOnDevice: () => false }));
jest.mock('../meetingModels', () => ({ setMeetingDebugRun: jest.fn() }));
jest.mock('@/android/lib/debugLog', () => ({
  dlog: { info: jest.fn(), failure: jest.fn() },
  newRunId: () => 'm-rec',
  startTimer: () => () => 5,
}));
jest.mock('../providers/liveMeeting', () => ({
  meetingKey: () => null,
  meetingKeyFileRoute: async () => null,
}));
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  deleteAsync: jest.fn(async () => undefined),
}));
jest.mock('@/lib/transcriptAudio', () => ({
  isManagedMeetingAudioUri: (noteId: number, uri?: string | null) =>
    uri === `file:///docs/meeting-${noteId}.wav`,
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockSavedSegments = [];
  setLiveMeetingClean(42, false);
});

describe('liveMeetingCheckpoint', () => {
  it('throttles SQLite checkpoints and flushes immediately when AppState backgrounds', () => {
    jest.useFakeTimers();
    let appStateListener: ((state: AppStateStatus) => void) | undefined;
    const addListenerSpy = jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_type, handler) => {
        appStateListener = handler;
        return { remove: jest.fn() };
      });
    const storage = new Map<string, string>();
    const kv = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };

    try {
      const cp = createLiveMeetingCheckpointer(42, { intervalMs: 3000, storage: kv });
      cp.update(
        [
          { itemId: 'u1', text: 'First standup update.', startMs: 0, endMs: 2500 },
          { itemId: 'u2', text: 'Second standup update.', startMs: 2600, endMs: 5200 },
        ],
        { u1: 'speaker_1', u2: 'speaker_2' },
        6,
        true,
      );
      expect(mockCheckpointRepo).not.toHaveBeenCalled();
      expect(storage.get('meetingLiveClean:42')).toBe('1');

      // Immediate flush on background before the 3s timer fires.
      appStateListener?.('background');
      expect(mockCheckpointRepo).toHaveBeenCalledTimes(1);
      const [noteId, segments, speakerRows] = mockCheckpointRepo.mock.calls[0];
      expect(noteId).toBe(42);
      expect(segments).toHaveLength(2);
      expect(segments[0].speakerLabel).toBe('speaker_1');
      expect(segments[1].speakerLabel).toBe('speaker_2');
      expect(speakerRows.map((r: { speakerLabel: string }) => r.speakerLabel)).toEqual([
        'speaker_1',
        'speaker_2',
      ]);

      cp.dispose(false);
      expect(consumeLiveMeetingClean(42, kv)).toBe(true);
      expect(consumeLiveMeetingClean(42, kv)).toBe(false);
    } finally {
      addListenerSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe('recoverOrphanedMeetings + fast tail completion for interrupted 30-min Cloud meetings', () => {
  it('marks an orphaned recording note failed without automatic upload so checkpointed turns remain visible for Try again', async () => {
    const resumed: number[] = [];
    const deps: MeetingRecoveryDeps = {
      listNotes: () => [
        {
          id: 42,
          noteType: 'meeting',
          transcriptionStatus: 'recording',
          sourceFile: 'file:///docs/meeting-42.wav',
        } as Note,
      ],
      markFailed: jest.fn(),
      waitUntilActive: async () => undefined,
      resume: async (id) => {
        resumed.push(id);
      },
      storage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
      reportError: jest.fn(),
    };
    await recoverOrphanedMeetings(deps);
    expect(deps.markFailed).toHaveBeenCalledWith(42);
    expect(resumed).toEqual([]);
  });

  it('completes an interrupted 30-minute Cloud meeting by preserving 586 saved turns and uploading only the 3s tail', async () => {
    mockSavedSegments = [
      {
        id: 1,
        noteId: 42,
        text: 'Morning team, kicking off standup.',
        startMs: 0,
        endMs: 4200,
        speakerLabel: 'speaker_1',
        sortOrder: 0,
      },
      {
        id: 2,
        noteId: 42,
        text: 'Android dictionary virtualization is green.',
        startMs: 1_812_000,
        endMs: 1_816_200,
        speakerLabel: 'speaker_2',
        sortOrder: 1,
      },
    ];
    setLiveMeetingClean(42, true);
    mockSliceWav.mockResolvedValue({
      durationMs: 1_819_477,
      tailUri: 'file:///cache/meeting-tail-42.wav',
    });
    mockTranscribe.mockResolvedValue({
      text: 'Talk soon everyone.',
      duration: 3.2,
    });

    const { linesSaved } = jest.requireActual('../liveSpeakers/whenSaved');
    const finalizeCloudMeeting = jest.fn(async () => linesSaved(42));
    const store = {
      transitionStatus: jest.fn(),
      finalizeCloudMeeting,
      runMeetingPipeline: jest.fn(),
    };

    await androidMeetingLifecycle.retryTranscription!(
      { id: 42, sourceFile: 'file:///docs/meeting-42.wav', isPrivate: 0 } as never,
      () => store as never,
    );

    // Uploaded ONLY the 3-second tail slice, never the full 30-minute WAV!
    expect(mockSliceWav).toHaveBeenCalledWith('file:///docs/meeting-42.wav', 1_816_200, 180_000);
    expect(mockTranscribe).toHaveBeenCalledTimes(1);
    expect(mockTranscribe.mock.calls[0][0].audioUri).toBe('file:///cache/meeting-tail-42.wav');

    const [, utterances] = finalizeCloudMeeting.mock.calls[0] as unknown as [
      number,
      { text: string; startMs: number; endMs: number }[],
    ];
    expect(utterances).toHaveLength(3);
    expect(utterances.map((u) => u.text)).toEqual([
      'Morning team, kicking off standup.',
      'Android dictionary virtualization is green.',
      'Talk soon everyone.',
    ]);
    const savedLabels = mockSaveLiveSpeakers.mock.calls[0][3].labels;
    expect(Object.values(savedLabels)).toEqual(['speaker_1', 'speaker_2']);
    expect(mockRunSpeakerPass).toHaveBeenCalledTimes(1);
  });

  it('completes without re-uploading a 30-minute WAV when the short trailing silence returns 422 UNPROCESSABLE_AUDIO', async () => {
    mockSavedSegments = [
      {
        id: 1,
        noteId: 42,
        text: 'Standup wrapped up cleanly.',
        startMs: 0,
        endMs: 1_810_000,
        speakerLabel: 'speaker_1',
        sortOrder: 0,
      },
    ];
    setLiveMeetingClean(42, true);
    mockSliceWav.mockResolvedValue({
      durationMs: 1_815_000,
      tailUri: 'file:///cache/meeting-tail-silent.wav',
    });
    mockTranscribe.mockRejectedValueOnce(
      Object.assign(new Error('UNPROCESSABLE_AUDIO'), {
        status: 422,
        body: '{"code":"UNPROCESSABLE_AUDIO"}',
      }),
    );

    const { linesSaved } = jest.requireActual('../liveSpeakers/whenSaved');
    const finalizeCloudMeeting = jest.fn(async () => linesSaved(42));
    const store = {
      transitionStatus: jest.fn(),
      finalizeCloudMeeting,
      runMeetingPipeline: jest.fn(),
    };

    await androidMeetingLifecycle.retryTranscription!(
      { id: 42, sourceFile: 'file:///docs/meeting-42.wav', isPrivate: 0 } as never,
      () => store as never,
    );

    // Only the 1 tail call ran; never fell back to uploading the full 30-minute recording!
    expect(mockTranscribe).toHaveBeenCalledTimes(1);
    expect(finalizeCloudMeeting).toHaveBeenCalledTimes(1);
  });
});

describe('ActiveMeetingBanner', () => {
  it('formats mm:ss and h:mm:ss clocks and navigates back to meeting-record on tap', () => {
    expect(formatMeetingClock(1819)).toBe('30:19');
    expect(formatMeetingClock(3892)).toBe('1:04:52');

    const view = render(
      <ActiveMeetingPill
        banner={{
          noteId: 42,
          title: 'Team Standup',
          status: 'live',
          elapsedSeconds: 1819,
        }}
      />,
    );
    expect(view.getByText('30:19')).toBeTruthy();
    expect(view.getByText('Team Standup')).toBeTruthy();
    fireEvent.press(view.getByTestId('active-meeting-pill'));
    expect(mockNavigate).toHaveBeenCalledWith('/(tabs)/(notes)/meeting-record');
  });
});
