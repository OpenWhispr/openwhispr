import React from 'react';
import { Platform, Alert, PermissionsAndroid } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';
import { CloudMeetingScreen as MeetingRecordScreen } from '../CloudMeetingScreen';
import { CloudMeetingFinishError } from '@/android/useCloudMeeting';
import { resetActiveMeetingForTests, useActiveMeetingStore } from '@/android/activeMeetingStore';
import { useCloudFinish } from '@/android/notes/cloudFinishStore';

const mockCreateNote = jest.fn(() => ({ id: 7, content: '' }));
const mockFinalize = jest.fn(async () => undefined);
const mockReplace = jest.fn();
const mockLocalStart = jest.fn(async (): Promise<void> => undefined);
const mockCancelLocal = jest.fn(async () => undefined);
const mockStopCloud = jest.fn();
const mockCancelCloud = jest.fn(async (): Promise<void> => undefined);
const mockRealtimeStart = jest.fn();
let mockUseRealCloudHook = false;
const mockParts = [{ itemId: 'kept', text: 'Captured meeting text.', startMs: 0, endMs: 1000 }];
const mockNotes = {
  createMeetingNote: mockCreateNote,
  finalizeCloudMeeting: mockFinalize,
  updateNote: jest.fn(),
  transitionStatus: jest.fn(),
  deleteNote: jest.fn(),
  runMeetingPipeline: jest.fn(),
  isDiarizerAvailable: jest.fn(async () => true),
  isLocalAsrModelReady: jest.fn(async () => true),
  isDiarizerModelReady: jest.fn(async () => true),
  downloadDiarizerModel: jest.fn(),
  notes: [{ id: 7, transcriptionStatus: 'recording' }],
};
const mockLoadCalendars = jest.fn(async () => undefined);
const mockAccounts: unknown[] = [];
let mockUser = { id: 'a' };
let mockMode = 'cloud';
let mockAudioNamespace = '';
// No key saved for meetings: OpenWhispr Cloud connects.
let mockMeetingKey: { providerId: string } | null = null;
jest.mock('@/android/providers/liveMeeting', () => ({
  liveMeetingDeps: () => ({}),
  meetingKey: () => mockMeetingKey,
}));
jest.mock('@/android/accountData', () => ({
  useAccountData: {
    getState: () => ({
      owner: 'account:a',
      audioNamespace: mockAudioNamespace,
      revision: 1,
      error: null,
      blocked: false,
    }),
  },
}));
let mockFeature: (() => void) | undefined;
// What the paywall answers; false is a paywall closed without a purchase.
let mockGateAllows = true;
let mockBlur: (() => void) | undefined;
let mockFocus: (() => () => void) | undefined;
let mockAuthListener: ((state: unknown, previous: unknown) => void) | undefined;
let mockModeListener: ((state: unknown, previous: unknown) => void) | undefined;
let mockParams = { folderId: '2' };

const mockCancelDownload = jest.fn(async (_id: string) => undefined);
jest.mock('@/android/models', () => ({
  cancelAndroidDownload: (id: string) => mockCancelDownload(id),
}));
const mockDurableStart = jest.fn(async (): Promise<void> => undefined);
const mockDurableStop = jest.fn(async () => 'file:///app/documents/meeting-7.wav');
let mockOwnerValid = true;
let mockUseRealLocalContext = false;
const mockAuthListeners = new Set<(state: unknown, previous: unknown) => void>();
let mockSavedNote = {
  id: 7,
  clientNoteId: 'local-a7',
  createdAt: '2026-10-23 13:00:00',
  noteType: 'meeting',
  isPrivate: 1,
  deletedAt: null,
  sourceFile: 'file:///app/documents/meeting-7.wav',
  transcriptionStatus: 'recording',
};
jest.mock('@/android/LocalMeetingRecorder', () => ({
  LocalMeetingRecorder: jest.fn().mockImplementation(() => {
    return {
      uri: 'file:///app/documents/meeting-7.wav',
      start: mockDurableStart,
      stop: mockDurableStop,
    };
  }),
}));
jest.mock('@/android/localMeetingContext', () => ({
  createLocalMeetingContext: (_id: number, signal: AbortSignal = new AbortController().signal) =>
    mockUseRealLocalContext
      ? jest.requireActual('@/android/localMeetingContext').createLocalMeetingContext(_id, signal)
      : {
          signal,
          ownsNote: () => mockOwnerValid,
          ownsSavedNote: () => mockOwnerValid,
          recoverInterruptedNoteWhenOwnerReturns: jest.fn(),
          checkpoint: () => {
            if (!mockOwnerValid || signal.aborted)
              throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
          },
          dispose: jest.fn(),
        },
}));

jest.mock('expo-router', () => ({
  router: { replace: (...args: unknown[]) => mockReplace(...args), back: jest.fn() },
  useLocalSearchParams: () => mockParams,
  useFocusEffect: (callback: () => () => void) => {
    require('react').useEffect(() => {
      mockFocus = callback;
      mockBlur = callback();
      return mockBlur;
    }, [callback]);
  },
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@react-navigation/native', () => ({ usePreventRemove: jest.fn() }));
jest.mock('@react-navigation/elements', () => ({ useHeaderHeight: () => 0 }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
jest.mock('expo-file-system/legacy', () => ({ documentDirectory: 'file:///app/documents/' }));
jest.mock('@/lib/meetingAudioStorage', () =>
  jest.requireActual('@/lib/meetingAudioStorage.android'),
);
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/Button', () => ({ Button: require('react-native').Pressable }));
jest.mock('@/android/shared/components/ui/Button', () =>
  jest.requireMock('@/components/ui/Button'),
);
jest.mock('@/components/features/WaveformVisualizer', () => ({ ProcessingWaveform: () => null }));
jest.mock('@/android/shared/components/features/WaveformVisualizer', () =>
  jest.requireMock('@/components/features/WaveformVisualizer'),
);
jest.mock('@/components/notes/CalendarEventPicker', () => ({ CalendarEventPicker: () => null }));
jest.mock('@/components/notes/SpeakerCountPrompt', () => ({
  SpeakerCountPrompt: ({ onSubmit }: { onSubmit: () => void }) =>
    require('react').createElement(require('react-native').Pressable, {
      testID: 'begin',
      onPress: onSubmit,
    }),
}));
const mockRequestSheet = jest.fn();
let mockLeaveProps:
  | {
      visible: boolean;
      onStopAndSave: () => void;
      onKeepRecording: () => void;
      onKeepOnlyAudio?: () => void;
    }
  | undefined;
jest.mock('@/android/notes/meetingSheetRequest', () => ({
  requestMeetingSheet: (...args: unknown[]) => mockRequestSheet(...args),
}));
jest.mock('@/android/notes/meetingWork', () => ({
  runMeetingWork: (_noteId: number, work: () => Promise<void>) => work(),
}));
jest.mock('@/android/notes/LeaveRecordingSheet', () => ({
  LeaveRecordingSheet: (props: {
    visible: boolean;
    onStopAndSave: () => void;
    onKeepRecording: () => void;
    onKeepOnlyAudio?: () => void;
  }) => {
    mockLeaveProps = props;
    const { Pressable, View } = require('react-native');
    return props.visible
      ? require('react').createElement(
          View,
          null,
          require('react').createElement(Pressable, {
            testID: 'leave-stop-save',
            onPress: props.onStopAndSave,
          }),
          require('react').createElement(Pressable, {
            testID: 'leave-keep-recording',
            onPress: props.onKeepRecording,
          }),
          require('react').createElement(Pressable, {
            testID: 'leave-keep-audio',
            onPress: props.onKeepOnlyAudio,
          }),
        )
      : null;
  },
}));
jest.mock('@/android/MeetingSetup', () => ({
  StartingView: () => null,
  MeetingSetup: ({ onStart, busy }: { onStart: () => void; busy: boolean }) =>
    require('react').createElement(require('react-native').Pressable, {
      testID: 'begin',
      onPress: onStart,
      disabled: busy,
    }),
}));
jest.mock('@/components/notes/CloudMeetingRecording.android', () => ({
  CloudMeetingRecording: ({
    onStop,
    stopLabel,
    error,
    rawNotes,
    onChangeRawNotes,
  }: {
    onStop: () => void;
    stopLabel?: string;
    error?: string;
    rawNotes: string;
    onChangeRawNotes: (text: string) => void;
  }) =>
    require('react').createElement(
      require('react-native').Pressable,
      { testID: 'stop', onPress: onStop },
      require('react').createElement(
        require('react-native').Text,
        null,
        error ?? stopLabel ?? 'Stop',
      ),
      require('react').createElement(require('react-native').TextInput, {
        testID: 'raw-notes',
        value: rawNotes,
        onChangeText: onChangeRawNotes,
      }),
    ),
}));
jest.mock('@/config/colors', () => ({ BRAND: '#222', iosColor: () => '#222' }));
jest.mock('@/android/shared/config/colors', () => jest.requireMock('@/config/colors'));
jest.mock('@/data', () => ({
  notesRepository: {
    updateNoteMeta: jest.fn(),
    getNoteById: () => mockSavedNote,
  },
}));
jest.mock('@/android/shared/data', () => jest.requireMock('@/data'));
jest.mock('@/data/calendarRepository', () => ({ calendarRepository: {} }));
jest.mock('@/android/shared/data/calendarRepository', () =>
  jest.requireMock('@/data/calendarRepository'),
);
jest.mock('@/lib/calendar/meetingContext', () => ({ buildCalendarMeetingContext: jest.fn() }));
jest.mock('@/android/shared/lib/calendar/meetingContext', () =>
  jest.requireMock('@/lib/calendar/meetingContext'),
);
jest.mock('@/lib/calendar/meetingSuggestions', () => ({
  getMeetingCalendarEventSuggestions: () => [],
}));
jest.mock('@/android/shared/lib/calendar/meetingSuggestions', () =>
  jest.requireMock('@/lib/calendar/meetingSuggestions'),
);
jest.mock('@/lib/transcriptionLanguage', () => ({ getPreferredTranscriptionLanguage: () => 'en' }));
jest.mock('@/android/shared/lib/transcriptionLanguage', () =>
  jest.requireMock('@/lib/transcriptionLanguage'),
);
jest.mock('@/hooks/useAudioRecording', () => ({
  useAudioRecording: () => ({ startRecording: mockLocalStart, cancelRecording: mockCancelLocal }),
}));
jest.mock('@/android/hooks/useAudioRecording', () => jest.requireMock('@/hooks/useAudioRecording'));
jest.mock('@/hooks/useKeyboardHeight', () => ({ useKeyboardHeight: () => 0 }));
jest.mock('@/android/shared/hooks/useKeyboardHeight', () =>
  jest.requireMock('@/hooks/useKeyboardHeight'),
);
jest.mock('@/hooks/useMeetingLiveActivity', () => ({ useMeetingLiveActivity: jest.fn() }));
jest.mock('@/android/shared/hooks/useMeetingLiveActivity', () =>
  jest.requireMock('@/hooks/useMeetingLiveActivity'),
);
let mockUsage: { isSubscribed: boolean } | null = null;
let mockUsageOvertaken = false;
let mockUsageListener: ((state: unknown) => void) | undefined;
jest.mock('@/android/store/useUsageStore', () => {
  const state = () => ({
    usage: null,
    ownerKey: null,
    isLoading: mockUsageOvertaken,
    load: async () =>
      mockUsageOvertaken
        ? { status: 'stale', usage: null }
        : { status: 'loaded', usage: mockUsage },
  });
  return {
    getUsageOwnerKey: () => 'owner:cookie',
    useUsageStore: {
      getState: state,
      subscribe: (listener: (value: unknown) => void) => {
        mockUsageListener = listener;
        return () => {
          mockUsageListener = undefined;
        };
      },
    },
  };
});
jest.mock('@/hooks/useSuperwallGate', () => ({
  useSuperwallGate: () => ({
    register: async ({ feature }: { feature: () => void }) => {
      mockFeature = feature;
      return mockGateAllows;
    },
  }),
}));
jest.mock('@/android/shared/hooks/useSuperwallGate', () =>
  jest.requireMock('@/hooks/useSuperwallGate'),
);
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: Object.assign((select: (s: typeof mockNotes) => unknown) => select(mockNotes), {
    getState: () => mockNotes,
  }),
}));
jest.mock('@/android/store/useNotesStore', () => jest.requireMock('@/store/useNotesStore'));
jest.mock('@/store/useGoogleCalendarStore', () => ({
  useGoogleCalendarStore: (select: (s: unknown) => unknown) =>
    select({ accounts: mockAccounts, load: mockLoadCalendars }),
}));
jest.mock('@/android/shared/store/useGoogleCalendarStore', () =>
  jest.requireMock('@/store/useGoogleCalendarStore'),
);
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => ({ user: mockUser }),
    subscribe: (listener: typeof mockAuthListener) => {
      if (listener) mockAuthListeners.add(listener);
      mockAuthListener = (state, previous) => {
        for (const callback of mockAuthListeners) callback(state, previous);
      };
      return () => {
        if (listener) mockAuthListeners.delete(listener);
      };
    },
  },
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: {
    getState: () => ({ activeMode: mockMode }),
    subscribe: (listener: typeof mockModeListener) => {
      mockModeListener = listener;
      return jest.fn();
    },
  },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);
jest.mock('@/lib/accountAccess', () => ({
  canRunCloudMeeting: (_user: unknown, mode: string) => mode === 'cloud',
}));
jest.mock('@/android/lib/accountAccess', () => jest.requireMock('@/lib/accountAccess'));
jest.mock('@/android/meetingRouting', () => ({
  meetingOnDevice: () => false,
  meetingRoute: () =>
    mockMeetingKey ? 'own_key' : mockMode === 'cloud' ? 'cloud' : 'private_mode',
  meetingRecordsLive: (route: string) => route === 'cloud' || route === 'own_key',
}));
jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/android/lib/sentry', () => jest.requireMock('@/lib/sentry'));
jest.mock('@/lib/superwall', () => ({ SUPERWALL_PLACEMENTS: { meetingRecordStart: 'meeting' } }));
jest.mock('@/android/shared/lib/superwall', () => jest.requireMock('@/lib/superwall'));
jest.mock('@/android/RealtimeMeetingWsService', () => ({
  startRealtimeMeetingWs: (...args: unknown[]) => mockRealtimeStart(...args),
}));
jest.mock('@/android/useCloudMeeting', () => ({
  ...jest.requireActual('@/android/useCloudMeeting'),
  useCloudMeeting: (options: unknown) =>
    mockUseRealCloudHook
      ? jest.requireActual('@/android/useCloudMeeting').useCloudMeeting(options)
      : {
          stop: mockStopCloud,
          cancel: mockCancelCloud,
          elapsedSeconds: 2,
          status: 'live',
          utterances: mockParts,
          stopRequested: false,
        },
}));

beforeEach(() => {
  resetActiveMeetingForTests();
  useCloudFinish.setState({ jobs: {} });
  jest.clearAllMocks();
  Platform.OS = 'android';
  jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue(PermissionsAndroid.RESULTS.GRANTED);
  mockOwnerValid = true;
  mockUseRealLocalContext = false;
  mockAuthListeners.clear();
  mockNotes.transitionStatus.mockReset();
  mockNotes.notes = [{ id: 7, transcriptionStatus: 'recording' }];
  mockSavedNote = { ...mockSavedNote, transcriptionStatus: 'recording', isPrivate: 1 };
  mockDurableStart.mockReset().mockResolvedValue(undefined);
  mockDurableStop.mockReset().mockResolvedValue('file:///app/documents/meeting-7.wav');
  mockNotes.runMeetingPipeline.mockReset().mockResolvedValue(undefined);
  mockNotes.isDiarizerModelReady.mockReset().mockResolvedValue(true);
  mockNotes.downloadDiarizerModel.mockReset().mockResolvedValue(undefined);
  mockUser = { id: 'a' };
  mockUseRealCloudHook = false;
  mockMode = 'cloud';
  mockAudioNamespace = '';
  mockParams = { folderId: '2' };
  mockFeature = undefined;
  mockGateAllows = true;
  mockMeetingKey = null;
  mockRequestSheet.mockClear();
  mockLeaveProps = undefined;
  mockFinalize.mockReset().mockResolvedValue(undefined);
  mockStopCloud.mockReset().mockResolvedValue(mockParts);
  mockCancelCloud.mockReset().mockResolvedValue(undefined);
  mockLocalStart.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  resetActiveMeetingForTests();
  jest.restoreAllMocks();
});

it.each([PermissionsAndroid.RESULTS.DENIED, PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN])(
  'keeps cloud meeting setup available without creating a note when microphone access is %s',
  async (result) => {
    jest.mocked(PermissionsAndroid.request).mockResolvedValueOnce(result);
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    await act(async () => mockFeature?.());
    expect(mockCreateNote).not.toHaveBeenCalled();
    expect(view.queryByTestId('stop')).toBeNull();
    expect(view.getByTestId('begin')).toBeTruthy();
    // Back to the Record a meeting sheet with its Microphone is off notice (Figma R5·3).
    expect(mockRequestSheet).toHaveBeenCalledWith('mic', { folderId: 2, spaceId: undefined });
    expect(Alert.alert).not.toHaveBeenCalled();

    await act(async () => fireEvent.press(view.getByTestId('begin')));
    await act(async () => {
      mockFeature?.();
      mockFeature?.();
    });
    expect(mockCreateNote).toHaveBeenCalledTimes(1);
    expect(view.getByTestId('stop')).toBeTruthy();
  },
);

it('keeps setup usable when the Android permission request fails', async () => {
  jest.mocked(PermissionsAndroid.request).mockRejectedValueOnce(new Error('Activity unavailable'));
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  expect(mockCreateNote).not.toHaveBeenCalled();
  expect(view.getByTestId('begin')).toBeTruthy();
  // Couldn't start recording on the sheet (Figma R5·4), no system alert.
  expect(mockRequestSheet).toHaveBeenCalledWith('failed', { folderId: 2, spaceId: undefined });
  expect(Alert.alert).not.toHaveBeenCalled();
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  expect(mockCreateNote).toHaveBeenCalledTimes(1);
});

it.each(['blur', 'unmount', 'account', 'mode', 'destination'] as const)(
  'does not start after a delayed microphone grant following %s',
  async (change) => {
    let grant!: (result: typeof PermissionsAndroid.RESULTS.GRANTED) => void;
    jest.mocked(PermissionsAndroid.request).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    expect(mockFeature).toBeUndefined();
    act(() => {
      if (change === 'blur') mockBlur?.();
      if (change === 'unmount') view.unmount();
      if (change === 'account') mockAuthListener?.({ user: { id: 'b' } }, { user: mockUser });
      if (change === 'mode') mockModeListener?.({ activeMode: 'private' }, { activeMode: 'cloud' });
      if (change === 'destination') {
        mockParams = { folderId: '3' };
        view.rerender(<MeetingRecordScreen />);
      }
    });
    await act(async () => grant(PermissionsAndroid.RESULTS.GRANTED));
    await act(async () => mockFeature?.());
    expect(mockCreateNote).not.toHaveBeenCalled();
    expect(mockFeature).toBeUndefined();
    // Still on the screen, a start that can't go on goes back to the sheet, never Starting for good.
    if (change === 'blur' || change === 'unmount') expect(mockRequestSheet).not.toHaveBeenCalled();
    else expect(mockRequestSheet).toHaveBeenCalledWith(null, expect.any(Object));
  },
);

it('removes the note of a start that failed before recording, as Couldn’t start says', async () => {
  const { notesRepository } = require('@/data') as {
    notesRepository: { updateNoteMeta: jest.Mock };
  };
  notesRepository.updateNoteMeta.mockImplementationOnce(() => {
    throw new Error('database busy');
  });
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  expect(mockNotes.deleteNote).toHaveBeenCalledWith(7);
  expect(mockNotes.transitionStatus).not.toHaveBeenCalled();
  expect(mockRequestSheet).toHaveBeenCalledWith('failed', {
    folderId: 2,
    spaceId: undefined,
    eventId: undefined,
  });
});

it('goes back to the Record a meeting sheet when the paywall closes without a purchase', async () => {
  mockGateAllows = false;
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  expect(mockCreateNote).not.toHaveBeenCalled();
  expect(mockRequestSheet).toHaveBeenCalledWith(null, { folderId: 2, spaceId: undefined });
  expect(Alert.alert).not.toHaveBeenCalled();
});

it.each(['blur', 'unmount', 'account', 'mode', 'destination'] as const)(
  'does not start from a late authorization after %s',
  async (change) => {
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    expect(mockFeature).toBeDefined();
    act(() => {
      if (change === 'blur') mockBlur?.();
      if (change === 'unmount') view.unmount();
      if (change === 'account') {
        mockAuthListener?.({ user: { id: 'b' } }, { user: mockUser });
        // Switching back must not resurrect the pending authorization.
        mockAuthListener?.({ user: mockUser }, { user: { id: 'b' } });
      }
      if (change === 'mode') {
        mockModeListener?.({ activeMode: 'private' }, { activeMode: 'cloud' });
      }
      if (change === 'destination') {
        mockParams = { folderId: '3' };
        view.rerender(<MeetingRecordScreen />);
      }
    });
    await act(async () => mockFeature?.());
    expect(mockCreateNote).not.toHaveBeenCalled();
    expect(mockLocalStart).not.toHaveBeenCalled();
  },
);

it('consumes a valid start once and persists partial text after finalization fails', async () => {
  mockStopCloud.mockRejectedValue(new CloudMeetingFinishError(new Error('Interrupted'), mockParts));
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => {
    mockFeature?.();
    mockFeature?.();
  });
  expect(mockCreateNote).toHaveBeenCalledTimes(1);
  await act(async () => fireEvent.press(view.getByTestId('stop')));
  expect(mockFinalize).toHaveBeenCalledWith(7, mockParts, 2, { incomplete: true });
  expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)/7');
});

const finishJob = () => useCloudFinish.getState().jobs[7];

it('opens the note at once on Stop while the last words save (Figma R2b)', async () => {
  let stopped!: (parts: typeof mockParts) => void;
  mockStopCloud.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        stopped = resolve;
      }),
  );
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  await act(async () => fireEvent.press(view.getByTestId('stop')));
  expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)/7');
  expect(finishJob()?.stage).toBe('saving');
  expect(mockFinalize).not.toHaveBeenCalled();
  await act(async () => stopped(mockParts));
  expect(mockFinalize).toHaveBeenCalledWith(7, mockParts, 2, { incomplete: false });
  expect(finishJob()).toBeUndefined();
});

it.each([true, false])(
  'keeps the recording when saving fails and Try again on the note finishes it (incomplete=%s)',
  async (incomplete) => {
    if (incomplete)
      mockStopCloud.mockRejectedValue(
        new CloudMeetingFinishError(new Error('Interrupted'), mockParts),
      );
    mockFinalize.mockRejectedValueOnce(new Error('database full'));
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    await act(async () => mockFeature?.());
    await act(async () => fireEvent.press(view.getByTestId('stop')));
    expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)/7');
    expect(finishJob()?.stage).toBe('failed');
    await act(async () => finishJob()!.retry!());
    expect(mockFinalize).toHaveBeenCalledTimes(2);
    expect(mockFinalize).toHaveBeenLastCalledWith(7, mockParts, 2, { incomplete });
    expect(mockCreateNote).toHaveBeenCalledTimes(1);
    expect(finishJob()).toBeUndefined();
  },
);

it('retries repeated save failures with the real hook without reopening microphone capture', async () => {
  mockUseRealCloudHook = true;
  const finish = jest.fn(async () => {
    throw new Error('Interrupted');
  });
  mockRealtimeStart.mockResolvedValue({ stop: jest.fn(), finish, utterances: () => mockParts });
  mockFinalize
    .mockRejectedValueOnce(new Error('database full'))
    .mockRejectedValueOnce(new Error('still full'));
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  await act(async () => fireEvent.press(view.getByTestId('stop')));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect(finishJob()?.stage).toBe('failed');
    await act(async () => finishJob()!.retry!());
  }
  expect(mockRealtimeStart).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledTimes(1);
  expect(mockFinalize).toHaveBeenCalledTimes(3);
  expect(mockFinalize).toHaveBeenLastCalledWith(7, mockParts, 0, { incomplete: true });
  expect(finishJob()).toBeUndefined();
});

it('keeps a Cloud meeting recording in its account audio directory for recovery', async () => {
  mockAudioNamespace = '11111111-2222-4333-8444-555555555555';
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  expect(require('@/data').notesRepository.updateNoteMeta).toHaveBeenCalledWith(7, {
    sourceFile:
      'file:///app/documents/account-audio/11111111-2222-4333-8444-555555555555/meeting-7.wav',
  });
});

it('does not finalize a Cloud result after the account changes during Stop', async () => {
  let stopped!: (parts: typeof mockParts) => void;
  mockStopCloud.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        stopped = resolve;
      }),
  );
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  await act(async () => fireEvent.press(view.getByTestId('stop')));
  await act(async () => {
    const previous = { user: mockUser };
    mockUser = { id: 'b' };
    mockAuthListener?.({ user: mockUser }, previous);
    stopped(mockParts);
  });
  expect(mockFinalize).not.toHaveBeenCalled();
  expect(finishJob()).toBeUndefined();
});

it('restores Cloud Retry for the original account only after native Stop settles', async () => {
  mockUseRealCloudHook = true;
  mockUseRealLocalContext = true;
  mockSavedNote = { ...mockSavedNote, isPrivate: 0 };
  mockNotes.transitionStatus.mockImplementation((_id: number, status: string) => {
    mockSavedNote.transcriptionStatus = status;
  });
  let stopped!: () => void;
  const nativeStop = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  mockRealtimeStart.mockResolvedValue({ stop: () => nativeStop, utterances: () => mockParts });
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  await act(async () => {
    mockUser = { id: 'b' };
    mockAuthListener?.({ user: mockUser }, { user: { id: 'a' } });
  });
  view.unmount();
  await act(async () => {
    mockUser = { id: 'a' };
    mockAuthListener?.({ user: mockUser }, { user: { id: 'b' } });
  });
  expect(mockSavedNote.transcriptionStatus).toBe('recording');
  await act(async () => stopped());
  expect(mockSavedNote.transcriptionStatus).toBe('failed');
  expect(mockFinalize).not.toHaveBeenCalled();
});

it.each(['account', 'mode'] as const)(
  'stops Android Cloud capture on %s without saving into a stale screen',
  async (change) => {
    mockUseRealCloudHook = true;
    const stop = jest.fn();
    mockRealtimeStart.mockResolvedValue({ stop, utterances: () => mockParts });
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    await act(async () => mockFeature?.());
    const signal = mockRealtimeStart.mock.calls[0][0].signal;
    await act(async () => {
      if (change === 'account') {
        const previous = { user: mockUser };
        mockUser = { id: 'b' };
        mockAuthListener?.({ user: mockUser }, previous);
      }
      if (change === 'mode') {
        mockMode = 'private';
        mockModeListener?.({ activeMode: mockMode }, { activeMode: 'cloud' });
      }
    });
    expect(signal.aborted).toBe(true);
    expect(stop).toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  },
);

it('keeps Android Cloud capture running across blur and unmount, exposes banner state, and re-attaches on return', async () => {
  mockUseRealCloudHook = true;
  const stop = jest.fn(async () => undefined);
  const finish = jest.fn(async () => undefined);
  mockRealtimeStart.mockResolvedValue({ stop, finish, utterances: () => mockParts });
  const first = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(first.getByTestId('begin')));
  await act(async () => mockFeature?.());
  const signal = mockRealtimeStart.mock.calls[0][0].signal;
  act(() => fireEvent.changeText(first.getByTestId('raw-notes'), 'Standup bullet 1'));

  await act(async () => mockBlur?.());
  first.unmount();

  expect(signal.aborted).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(useActiveMeetingStore.getState().banner).toMatchObject({
    noteId: 7,
    status: 'live',
  });
  expect(mockNotes.updateNote).toHaveBeenCalledWith(7, { content: 'Standup bullet 1' });

  const returned = render(<MeetingRecordScreen />);
  expect(mockRealtimeStart).toHaveBeenCalledTimes(1);
  expect(returned.getByTestId('raw-notes').props.value).toBe('Standup bullet 1');
  expect(returned.getByTestId('stop')).toBeTruthy();

  await act(async () => fireEvent.press(returned.getByTestId('stop')));
  expect(finish).toHaveBeenCalledTimes(1);
  expect(mockFinalize).toHaveBeenCalledWith(7, mockParts, expect.any(Number), {
    incomplete: false,
  });
  expect(useActiveMeetingStore.getState().banner).toBeNull();
});

it('stops Android Cloud capture when the account changes while unmounted on another tab', async () => {
  mockUseRealCloudHook = true;
  const stop = jest.fn(async () => undefined);
  mockRealtimeStart.mockResolvedValue({ stop, utterances: () => mockParts });
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  const signal = mockRealtimeStart.mock.calls[0][0].signal;
  await act(async () => mockBlur?.());
  view.unmount();

  await act(async () => {
    const previous = { user: mockUser };
    mockUser = { id: 'b' };
    mockAuthListener?.({ user: mockUser }, previous);
  });

  expect(signal.aborted).toBe(true);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(useActiveMeetingStore.getState().banner).toBeNull();
});

it('finalizes a background Cloud meeting when notification Stop fires while unmounted', async () => {
  mockUseRealCloudHook = true;
  let callbacks: { onStopRequested?: () => void } | undefined;
  const finish = jest.fn(async () => undefined);
  mockRealtimeStart.mockImplementation(async (_opts: unknown, events: unknown) => {
    callbacks = events as { onStopRequested?: () => void };
    return { stop: jest.fn(async () => undefined), finish, utterances: () => mockParts };
  });
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  await act(async () => mockBlur?.());
  view.unmount();

  await act(async () => {
    callbacks?.onStopRequested?.();
  });

  expect(finish).toHaveBeenCalledTimes(1);
  expect(mockFinalize).toHaveBeenCalledWith(7, mockParts, expect.any(Number), {
    incomplete: false,
  });
  expect(mockReplace).not.toHaveBeenCalled();
  expect(useActiveMeetingStore.getState().banner).toBeNull();
});

it('keeps recording alive when flushing the draft throws on blur, then retries saving the draft on Stop', async () => {
  mockUseRealCloudHook = true;
  const stop = jest.fn(async () => undefined);
  const finish = jest.fn(async () => undefined);
  mockRealtimeStart.mockResolvedValue({ stop, finish, utterances: () => mockParts });
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  const signal = mockRealtimeStart.mock.calls[0][0].signal;
  mockNotes.updateNote.mockImplementationOnce(() => {
    throw new Error('database temporarily locked');
  });
  act(() => fireEvent.changeText(view.getByTestId('raw-notes'), 'Keep this draft'));
  await act(async () => mockBlur?.());
  expect(signal.aborted).toBe(false);
  expect(stop).not.toHaveBeenCalled();

  await act(async () => fireEvent.press(view.getByTestId('stop')));
  expect(mockNotes.updateNote).toHaveBeenLastCalledWith(7, { content: 'Keep this draft' });
  expect(mockFinalize).toHaveBeenCalled();
});

it('allows retry after a cancelled recording status could not be saved', async () => {
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  mockNotes.transitionStatus.mockImplementationOnce(() => {
    throw new Error('database busy');
  });
  await act(async () => {
    mockMode = 'private';
    mockModeListener?.({ activeMode: mockMode }, { activeMode: 'cloud' });
  });
  expect(mockReplace).not.toHaveBeenCalled();
  expect(view.getByText('meetingSaveFailedBody')).toBeTruthy();
  await act(async () => fireEvent.press(view.getByTestId('stop')));
  expect(mockNotes.transitionStatus).toHaveBeenCalledTimes(2);
  expect(mockNotes.transitionStatus).toHaveBeenLastCalledWith(7, 'failed');
  expect(mockReplace).toHaveBeenCalledWith('/(tabs)/(notes)/7');
});

it('never restores a failed-cancellation draft to a different account', async () => {
  mockUseRealLocalContext = true;
  let stopped!: () => void;
  mockCancelCloud.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        stopped = resolve;
      }),
  );
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  await act(async () => mockFeature?.());
  act(() => fireEvent.changeText(view.getByTestId('raw-notes'), 'Account A private draft'));
  mockNotes.updateNote.mockImplementationOnce(() => {
    throw new Error('database full');
  });
  await act(async () => {
    mockMode = 'private';
    mockModeListener?.({ activeMode: mockMode }, { activeMode: 'cloud' });
  });
  await act(async () => {
    mockUser = { id: 'b' };
    mockAuthListener?.({ user: mockUser }, { user: { id: 'a' } });
    stopped();
  });
  expect(view.queryByTestId('raw-notes')).toBeNull();
  expect(view.getByTestId('begin')).toBeTruthy();
  expect(mockReplace).not.toHaveBeenCalled();
});
it('clears setup busy state when a pending permission request is abandoned offscreen', async () => {
  let grant!: (value: typeof PermissionsAndroid.RESULTS.GRANTED) => void;
  jest.mocked(PermissionsAndroid.request).mockReturnValueOnce(
    new Promise((resolve) => {
      grant = resolve;
    }),
  );
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  expect(view.getByTestId('begin')).toBeDisabled();
  await act(async () => mockBlur?.());
  act(() => {
    mockFocus?.();
  });
  await act(async () => grant(PermissionsAndroid.RESULTS.GRANTED));
  expect(view.getByTestId('begin')).toBeEnabled();
  expect(mockCreateNote).not.toHaveBeenCalled();
});

it('starts a meeting on a saved key without the paywall gate', async () => {
  mockMeetingKey = { providerId: 'deepgram' };
  const view = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(view.getByTestId('begin')));
  expect(mockFeature).toBeUndefined();
  expect(mockCreateNote).toHaveBeenCalledTimes(1);
  expect(view.getByTestId('stop')).toBeTruthy();
});

it('starts a paid plan without the paywall, reading the plan of an account that just signed in', async () => {
  mockUsage = { isSubscribed: true };
  try {
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    expect(mockFeature).toBeUndefined();
    expect(mockCreateNote).toHaveBeenCalledTimes(1);
  } finally {
    mockUsage = null;
  }
});

it('still asks Superwall about a free plan on Cloud', async () => {
  mockUsage = { isSubscribed: false };
  try {
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    expect(mockFeature).toEqual(expect.any(Function));
  } finally {
    mockUsage = null;
  }
});

it('waits for the plan load a sign-in started when it overtakes the start', async () => {
  mockUsageOvertaken = true;
  try {
    const view = render(<MeetingRecordScreen />);
    await act(async () => fireEvent.press(view.getByTestId('begin')));
    expect(mockCreateNote).not.toHaveBeenCalled();
    await act(async () =>
      mockUsageListener?.({
        usage: { isSubscribed: true },
        ownerKey: 'owner:cookie',
        isLoading: false,
      }),
    );
    expect(mockFeature).toBeUndefined();
    expect(mockCreateNote).toHaveBeenCalledTimes(1);
  } finally {
    mockUsageOvertaken = false;
  }
});

it('starts a clean second meeting without leaking utterances or stopRequested from a prior notification-stopped meeting', async () => {
  mockUseRealCloudHook = true;
  let callbacks:
    | {
        onStopRequested?: () => void;
        onUtterances?: (u: typeof mockParts) => void;
      }
    | undefined;
  const finish1 = jest.fn(async () => undefined);
  const finish2 = jest.fn(async () => undefined);
  let startCount = 0;
  mockRealtimeStart.mockImplementation(async (_opts: unknown, events: unknown) => {
    startCount += 1;
    callbacks = events as typeof callbacks;
    return {
      stop: jest.fn(async () => undefined),
      finish: startCount === 1 ? finish1 : finish2,
      utterances: () => (startCount === 1 ? mockParts : []),
    };
  });
  mockCreateNote
    .mockReturnValueOnce({ id: 7, content: '' })
    .mockReturnValueOnce({ id: 8, content: '' });

  const first = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(first.getByTestId('begin')));
  await act(async () => mockFeature?.());
  act(() => callbacks?.onUtterances?.(mockParts));
  await act(async () => callbacks?.onStopRequested?.());
  first.unmount();
  expect(finish1).toHaveBeenCalledTimes(1);

  const second = render(<MeetingRecordScreen />);
  await act(async () => fireEvent.press(second.getByTestId('begin')));
  await act(async () => mockFeature?.());

  expect(finish2).not.toHaveBeenCalled();
  expect(useActiveMeetingStore.getState().utterances).toEqual([]);
  expect(useActiveMeetingStore.getState().stopRequested).toBe(false);
  expect(useActiveMeetingStore.getState().banner?.noteId).toBe(8);
});
