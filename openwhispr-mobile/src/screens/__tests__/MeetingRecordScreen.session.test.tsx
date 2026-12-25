import { useState } from 'react';
import type React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Alert, AppState, DeviceEventEmitter } from 'react-native';
import type { RealtimeCallbacks } from '@/services/transcription/realtimeEvents';
import {
  MeetingSessionProvider,
  useMeetingSession,
  type MeetingSession,
} from '@/components/notes/MeetingSessionProvider';
import { MeetingRecordScreen } from '../MeetingRecordScreen';

// Exercise the real screen, provider and cloud and permission hooks against controlled events.

const mockNotesState = {
  notes: [] as { id: number; content: string; transcriptionStatus: string }[],
  createMeetingNote: jest.fn(),
  updateNote: jest.fn(),
  deleteNote: jest.fn(),
  transitionStatus: jest.fn(),
  runMeetingPipeline: jest.fn(),
  finalizeCloudMeeting: jest.fn(),
  appendCloudMeetingUtterance: jest.fn(),
  isDiarizerAvailable: jest.fn(async () => true),
  isDiarizerModelReady: jest.fn(async () => true),
  isLocalAsrModelReady: jest.fn(async () => true),
  downloadDiarizerModel: jest.fn(async () => undefined),
};
jest.mock('@/store/useNotesStore', () => {
  const useNotesStore = (selector?: (state: unknown) => unknown): unknown =>
    selector ? selector(mockNotesState) : mockNotesState;
  useNotesStore.getState = (): unknown => mockNotesState;
  return { useNotesStore };
});

const mockRecording = {
  startRecording: jest.fn(),
  stopRecordingRaw: jest.fn(),
  cancelRecording: jest.fn(),
  canResumeRecording: jest.fn(() => true),
  audioRecorder: null,
};
jest.mock('@/hooks/useAudioRecording', () => ({
  useAudioRecording: () => mockRecording,
}));
const mockLocalStop = jest.fn();
jest.mock('@/hooks/useLocalMeetingRecorder', () => ({
  useLocalMeetingRecorder: () => ({
    available: true,
    healthRecorder: null,
    start: jest.fn(),
    stop: mockLocalStop,
    cancel: jest.fn(),
  }),
}));

let mockCallbacks: RealtimeCallbacks;
const mockCloudStop = jest.fn();
const mockStartRealtime = jest.fn(async (_options: unknown, callbacks: RealtimeCallbacks) => {
  mockCallbacks = callbacks;
  return {
    capturedMs: () => 1200,
    droppedMs: () => 0,
    droppedWindows: () => [],
    utterances: () => [],
    stop: mockCloudStop,
  };
});
jest.mock('@/services/transcription/RealtimeMeetingWsService', () => ({
  startRealtimeMeetingWs: (options: unknown, callbacks: RealtimeCallbacks) =>
    mockStartRealtime(options, callbacks),
}));
let mockRecordingFailed: () => void;
jest.mock('../../../modules/live-pcm-streaming/src', () => ({
  addRecordingFailedListener: (listener: () => void) => {
    mockRecordingFailed = listener;
    return { remove: jest.fn() };
  },
}));
jest.mock('@/hooks/useMeetingRecorderHealth', () => ({
  useMeetingRecorderHealth: () => ({ capturing: true, capturedMs: 5000 }),
}));
jest.mock('@/hooks/useMeetingLiveActivity', () => ({ useMeetingLiveActivity: jest.fn() }));
const mockGetNotificationStatus = jest.fn();
const mockRequestNotifications = jest.fn();
jest.mock('@/lib/notifications', () => ({
  getNotificationStatus: () => mockGetNotificationStatus(),
  requestNotifications: () => mockRequestNotifications(),
}));
jest.mock('@/lib/meetingCaptureTelemetry', () => ({
  reportCaptureInterrupted: jest.fn(),
  reportMeetingFinished: jest.fn(),
  reportSessionEnded: jest.fn(),
}));
const mockGetNoteById = jest.fn();
jest.mock('@/data', () => ({
  notesRepository: {
    updateNoteMeta: jest.fn(),
    getNoteById: (id: number) => mockGetNoteById(id),
    getTranscriptionStatus: () => 'recording',
    getSegments: () => [],
  },
}));
const mockDeleteFile = jest.fn();
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  getInfoAsync: async () => ({ exists: true, size: 4096 }),
  deleteAsync: (uri: string) => mockDeleteFile(uri),
}));
jest.mock('@/lib/transcriptAudio', () => ({
  excludeMeetingFileFromBackup: jest.fn(() => Promise.resolve()),
  meetingRecordingUri: (noteId: number) => `file:///docs/meeting-audio/${noteId}.wav`,
}));
jest.mock('@/lib/sentry', () => ({
  Sentry: { captureException: jest.fn(), captureMessage: jest.fn() },
}));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguage: () => 'en',
  getPreferredTranscriptionLanguages: () => ['en'],
}));
// The permission alert's modal pulls in the icon set, which this suite does not render.
jest.mock('@/lib/permissions', () => ({ showMicPermissionAlert: jest.fn() }));

jest.mock('expo-router', () => ({
  router: { replace: jest.fn(), back: jest.fn() },
  useLocalSearchParams: () => ({}),
  useFocusEffect: (effect: () => (() => void) | void) =>
    require('react').useEffect(effect, [effect]),
}));
jest.mock('expo-router/react-navigation', () => ({
  useHeaderHeight: () => 0,
  useNavigation: () => ({ getState: () => undefined }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/Button', () => ({
  Button: ({ onPress, children }: { onPress: () => void; children: unknown }) =>
    require('react').createElement(require('react-native').Text, { onPress }, children),
}));
jest.mock('@/components/features/WaveformVisualizer', () => ({ ProcessingWaveform: () => null }));
jest.mock('@/components/notes/CalendarEventPicker', () => ({ CalendarEventPicker: () => null }));
jest.mock('@/components/notes/SpeakerCountPrompt', () => ({
  SpeakerCountPrompt: ({ onSubmit }: { onSubmit: (n: number | undefined) => void }) =>
    require('react').createElement(
      require('react-native').Text,
      { testID: 'speaker-count-submit', onPress: () => onSubmit(3) },
      'How many people?',
    ),
}));
jest.mock('@/config/colors', () => ({ BRAND: '#000', iosColor: () => '#000' }));
jest.mock('@/data/calendarRepository', () => ({ calendarRepository: {} }));
jest.mock('@/lib/calendar/meetingContext', () => ({ buildCalendarMeetingContext: jest.fn() }));
jest.mock('@/lib/calendar/meetingSuggestions', () => ({
  getMeetingCalendarEventSuggestions: () => [],
}));
const mockCalendarState = { accounts: [], load: jest.fn(async () => undefined) };
jest.mock('@/store/useGoogleCalendarStore', () => ({
  useGoogleCalendarStore: Object.assign(
    (selector: (state: unknown) => unknown) => selector(mockCalendarState),
    { getState: () => mockCalendarState },
  ),
}));
jest.mock('@/store/useAuthStore', () => {
  const state = { user: { id: 'member' } };
  const useAuthStore = (selector: (value: typeof state) => unknown): unknown => selector(state);
  useAuthStore.getState = (): typeof state => state;
  return { useAuthStore };
});
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));
// Signed in and not private: the screen takes the cloud realtime path.
jest.mock('@/lib/accountAccess', () => ({ canRunCloudMeeting: () => true }));
jest.mock('@/lib/superwall', () => ({
  SUPERWALL_PLACEMENTS: { meetingRecordStart: 'meeting_record_start' },
}));

let session: MeetingSession;
const Probe = (): null => {
  session = useMeetingSession();
  return null;
};

// Stands in for navigation: the screen comes and goes while the provider stays mounted.
let setScreenShown: (shown: boolean) => void = () => undefined;
const App = (): React.JSX.Element => {
  const [shown, setShown] = useState(true);
  setScreenShown = setShown;
  return (
    <MeetingSessionProvider>
      <Probe />
      {shown ? <MeetingRecordScreen /> : null}
    </MeetingSessionProvider>
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockGetNotificationStatus.mockResolvedValue('undetermined');
  mockRequestNotifications.mockResolvedValue('granted');
  mockDeleteFile.mockResolvedValue(undefined);
  mockNotesState.finalizeCloudMeeting.mockResolvedValue({ owedMs: 0 });
  mockNotesState.notes = [];
  mockGetNoteById.mockImplementation(() => mockNotesState.notes[0]);
  mockNotesState.createMeetingNote.mockImplementation(() => {
    const note = {
      id: 42,
      title: 'Untitled meeting',
      content: '',
      transcriptionStatus: 'recording',
    };
    mockNotesState.notes = [note];
    return note;
  });
});

afterEach(() => jest.restoreAllMocks());

const continueButton = () =>
  screen.getByRole('button', { name: 'Continue to notification permissions' });

const confirmEndMeetingAlert = (): void => {
  const calls = (Alert.alert as jest.Mock).mock.calls;
  const last = calls[calls.length - 1];
  const buttons = last?.[2] as Array<{ text?: string; onPress?: () => void }> | undefined;
  buttons?.find((b) => b.text === 'End meeting')?.onPress?.();
};

describe('MeetingRecordScreen with the real session', () => {
  it('leaving the screen keeps the cloud meeting running, and coming back shows it', async () => {
    render(<App />);
    // The start first reads the phone's free storage.
    await act(async () => {
      fireEvent.press(screen.getByTestId('speaker-count-submit'));
    });

    expect(session.phase).toBe('cloud-recording');
    expect(mockNotesState.createMeetingNote).toHaveBeenCalledTimes(1);
    act(() => {
      mockCallbacks.onUtterance?.({
        itemId: 'one',
        text: 'We ship on Friday',
        startMs: 0,
        endMs: 1200,
      });
      mockCallbacks.onPartial?.('and then', 'two');
    });
    expect(screen.getByText('We ship on Friday')).toBeTruthy();
    expect(continueButton()).toBeTruthy();

    act(() => setScreenShown(false));
    act(() => session.setRawNotes('Decisions'));

    expect(screen.queryByText('We ship on Friday')).toBeNull();
    expect(screen.queryByText('Continue')).toBeNull();
    expect(session.phase).toBe('cloud-recording');
    expect(session.noteId).toBe(42);
    expect(mockCloudStop).not.toHaveBeenCalled();
    expect(mockNotesState.finalizeCloudMeeting).not.toHaveBeenCalled();
    expect(mockNotesState.transitionStatus).not.toHaveBeenCalled();

    act(() => setScreenShown(true));
    expect(screen.getByText('We ship on Friday')).toBeTruthy();
    expect(screen.getByText('and then')).toBeTruthy();
    expect(screen.queryByTestId('speaker-count-submit')).toBeNull();
    fireEvent.press(screen.getByTestId('meeting-tab-notes'));
    expect(screen.getByDisplayValue('Decisions')).toBeTruthy();
    expect(mockStartRealtime).toHaveBeenCalledTimes(1);
    expect(mockNotesState.createMeetingNote).toHaveBeenCalledTimes(1);
    expect(mockGetNotificationStatus).toHaveBeenCalledTimes(1);
    expect(mockRequestNotifications).not.toHaveBeenCalled();
    fireEvent.press(continueButton());
    expect(mockRequestNotifications).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Continue')).toBeNull();
  });

  it.each(['local', 'cloud'])('leaves Stop usable beside the %s explanation', async (path) => {
    render(<App />);
    await act(async () => {
      if (path === 'local') await session.startLocal({ context: null });
      else session.startCloud({ context: null });
    });
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(screen.getByText('Know when recording pauses')).toBeTruthy();
    expect(continueButton()).toBeTruthy();
    const onContinue = session.requestPauseNotifications;

    await act(async () => {
      fireEvent.press(screen.getByText('Stop'));
      confirmEndMeetingAlert();
      onContinue?.();
    });

    expect(path === 'local' ? mockLocalStop : mockCloudStop).toHaveBeenCalledTimes(1);
    expect(session.phase).toBe('idle');
    expect(screen.queryByText('Continue')).toBeNull();
    expect(mockRequestNotifications).not.toHaveBeenCalled();
  });

  it.each(['local', 'cloud'])('keeps %s notes and Stop available while typing', async (path) => {
    render(<App />);
    await act(async () => {
      if (path === 'local') await session.startLocal({ context: null });
      else session.startCloud({ context: null });
    });
    if (path === 'cloud') fireEvent.press(screen.getByTestId('meeting-tab-notes'));
    expect(continueButton()).toBeTruthy();
    const field = screen.getByTestId('meeting-raw-notes');

    act(() => {
      DeviceEventEmitter.emit('keyboardWillChangeFrame', { endCoordinates: { height: 291 } });
    });
    expect(screen.queryByText('Continue')).toBeNull();
    expect(screen.getByText('Stop')).toBeTruthy();
    expect(screen.getByTestId('meeting-raw-notes')).toBe(field);
    fireEvent.changeText(field, 'Decisions');

    act(() => {
      DeviceEventEmitter.emit('keyboardWillHide', {});
    });
    expect(continueButton()).toBeTruthy();
    expect(screen.getByDisplayValue('Decisions')).toBe(field);
    expect(mockRequestNotifications).not.toHaveBeenCalled();
    expect(mockGetNotificationStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.press(screen.getByText('Stop'));
      confirmEndMeetingAlert();
    });
    expect(mockNotesState.updateNote).toHaveBeenCalledWith(42, { content: 'Decisions' });
  });

  it('a pending permission read cannot offer Continue after an external Stop', async () => {
    let resolveStatus = (): void => {};
    mockGetNotificationStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStatus = () => resolve('undetermined');
      }),
    );
    render(<App />);
    await act(async () => {
      session.startCloud({ context: null });
    });
    expect(mockGetNotificationStatus).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Continue')).toBeNull();

    await act(async () => {
      const stopping = session.stop();
      resolveStatus();
      await stopping;
    });
    expect(session.phase).toBe('idle');
    expect(session.requestPauseNotifications).toBeNull();
    expect(screen.queryByText('Continue')).toBeNull();
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('keeps the offer while recording without a stream, until the writer also fails', async () => {
    render(<App />);
    await act(async () => {
      session.startCloud({ context: null });
    });
    act(() => {
      mockCallbacks.onStreamEnded?.({
        error: new Error('Stream closed'),
        capturing: true,
        refusedStart: false,
      });
    });
    expect(session.cloud.status).toBe('recording-only');
    expect(continueButton()).toBeTruthy();
    const onContinue = session.requestPauseNotifications;
    act(() => {
      mockRecordingFailed();
      onContinue?.();
    });
    expect(mockRequestNotifications).not.toHaveBeenCalled();
    expect(screen.queryByText('Continue')).toBeNull();
    expect(screen.getByText('Stop')).toBeTruthy();
  });

  it('keeps an edited title when a delayed policy refusal arrives off screen', async () => {
    render(<App />);
    await act(async () => {
      session.startCloud({ context: null });
    });
    act(() => mockCallbacks.onReconnecting?.());
    act(() => setScreenShown(false));
    mockGetNoteById.mockReturnValueOnce({ ...mockNotesState.notes[0], title: 'Launch review' });
    // A different folder is open. The visible notes no longer include this meeting.
    mockNotesState.notes = [];
    await act(async () => {
      mockCallbacks.onStreamEnded?.({
        error: new Error('Recording disabled by your organization'),
        capturing: false,
        refusedStart: true,
      });
      mockCallbacks.onClose?.();
    });
    expect(session.phase).toBe('idle');
    expect(mockDeleteFile).toHaveBeenCalledWith('file:///docs/meeting-audio/42.wav');
    expect(mockNotesState.deleteNote).not.toHaveBeenCalled();
    expect(mockNotesState.transitionStatus).toHaveBeenCalledWith(42, 'failed');
    expect(mockNotesState.finalizeCloudMeeting).not.toHaveBeenCalled();
    expect(mockNotesState.updateNote).not.toHaveBeenCalled();
  });

  it('a policy refusal invalidates Continue and wins over Stop before React renders', async () => {
    render(<App />);
    await act(async () => {
      session.startCloud({ context: null });
    });
    expect(continueButton()).toBeTruthy();
    const onContinue = session.requestPauseNotifications;
    await act(async () => {
      mockCallbacks.onStreamEnded?.({
        error: new Error('Recording disabled by your organization'),
        capturing: false,
        refusedStart: true,
      });
      mockCallbacks.onClose?.();
      onContinue?.();
      await session.stop();
    });

    expect(mockRequestNotifications).not.toHaveBeenCalled();
    expect(session.phase).toBe('idle');
    expect(screen.queryByText('Continue')).toBeNull();
    expect(mockDeleteFile).toHaveBeenCalledWith('file:///docs/meeting-audio/42.wav');
    expect(mockNotesState.deleteNote).toHaveBeenCalledTimes(1);
    expect(mockNotesState.finalizeCloudMeeting).not.toHaveBeenCalled();

    // A retry can reuse the same note id. The previous meeting's action stays inert.
    await act(async () => {
      await session.startLocal({ context: null });
    });
    act(() => onContinue?.());
    expect(mockRequestNotifications).not.toHaveBeenCalled();
    fireEvent.press(continueButton());
    expect(mockRequestNotifications).toHaveBeenCalledTimes(1);
  });
});
