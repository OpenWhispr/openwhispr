import React from 'react';
import { Alert, Platform } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { Transcript } from '@/types';

let mockRouteParams: { proCompletion?: string } = {};
const mockRouterSetParams = jest.fn();
const mockRegisterSuperwallGate = jest.fn();
let mockPaywallStatus = 'idle';
const mockUsageStoreState = { usage: null, load: jest.fn() };
const mockProcessingModeStoreState = {
  activeMode: 'cloud',
  setActiveMode: jest.fn(),
};
const mockTranscriptStoreState = {
  transcripts: [] as Transcript[],
  deleteTranscript: jest.fn(),
  retryTranscript: jest.fn(),
};
const mockHandoffStoreState = {
  isActive: false,
  isCheckingInitialUrl: false,
  noSpeechDetected: false,
  isTranscribing: false,
};

const mockRouterPush = jest.fn();
jest.mock('expo-router', () => ({
  router: {
    setParams: (...args: unknown[]) => mockRouterSetParams(...args),
    push: jest.fn((...args: unknown[]) => mockRouterPush(...args)),
    replace: jest.fn(),
  },
  useLocalSearchParams: () => mockRouteParams,
}));
const mockSetStringAsync = jest.fn();
jest.mock('expo-clipboard', () => ({
  setStringAsync: (...args: unknown[]) => mockSetStringAsync(...args),
}));
jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children, ...props }: { children?: React.ReactNode }) => {
    const { View } = require('react-native');
    return <View {...props}>{children}</View>;
  },
}));
jest.mock('react-native-svg', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: View,
    Circle: View,
    Defs: View,
    LinearGradient: View,
    Path: View,
    Stop: View,
  };
});
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  const transition = { duration: () => ({}) };

  return {
    __esModule: true,
    default: { View },
    FadeInDown: transition,
    FadeOutDown: transition,
    useSharedValue: () => ({ value: 0 }),
    useAnimatedStyle: () => ({}),
    withRepeat: jest.fn(),
    withSequence: jest.fn(),
    withTiming: jest.fn(),
    cancelAnimation: jest.fn(),
  };
});
jest.mock('@/lib/inferenceRouting', () => ({ getTranscriptionProvider: () => 'private' }));
type RecordingOptions = { onComplete: (text: string) => void; onError: (error: Error) => void };
const mockRecording = {
  isRecording: false,
  isProcessing: false,
  isSupported: true,
  startRecording: jest.fn(),
  stopRecording: jest.fn(),
  cancelRecording: jest.fn(),
  audioRecorder: null,
};
const mockUseAudioRecording = jest.fn((_options: RecordingOptions) => mockRecording);
jest.mock('@/hooks/useAudioRecording', () => ({
  useAudioRecording: (options: RecordingOptions) => mockUseAudioRecording(options),
}));
jest.mock('@/hooks/useAudioWaveform', () => ({
  useAudioWaveform: () => ({ currentAmplitude: 0, waveformData: [] }),
}));
jest.mock('@/lib/permissions', () => ({
  isMicPermissionError: jest.fn(() => false),
  isNoSpeechError: (error: Error) => error.message === 'No speech detected',
  showMicPermissionAlert: jest.fn(),
}));
let mockLeaseHeld = false;
jest.mock('@/lib/captureLease', () => ({ isCaptureLeaseHeld: () => mockLeaseHeld }));
let mockFileProcessing = false;
const mockPickAndTranscribeFile = jest.fn();
jest.mock('@/hooks/useFileUpload', () => ({
  useFileUpload: () => ({
    isProcessing: mockFileProcessing,
    pickAndTranscribeFile: mockPickAndTranscribeFile,
  }),
}));
jest.mock('@/hooks/useUsageLimitRecovery', () => ({
  useUsageLimitRecovery: () => ({
    handleUsageLimitReached: jest.fn(),
    isRecoveringUsageLimit: false,
  }),
}));
jest.mock('@/hooks/useAppInit', () => ({ useAppInit: jest.fn() }));
jest.mock('expo-router/react-navigation', () => ({ useIsFocused: () => true }));
const mockSkipReviewThisVisit = jest.fn();
const mockUseAppReviewPrompt = jest.fn((_input: { busy: boolean; interrupted: boolean }) => ({
  hideStarCard: false,
  skipVisit: mockSkipReviewThisVisit,
}));
jest.mock('@/hooks/useAppReviewPrompt', () => ({
  useAppReviewPrompt: (input: { busy: boolean; interrupted: boolean }) =>
    mockUseAppReviewPrompt(input),
}));
jest.mock('@/hooks/useSuperwallGate', () => ({
  useSuperwallGate: () => ({
    register: mockRegisterSuperwallGate,
    state: { status: mockPaywallStatus },
  }),
}));
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: (selector: (state: typeof mockTranscriptStoreState) => unknown) =>
    selector(mockTranscriptStoreState),
}));
const mockCreateNote = jest.fn(() => ({ id: 99 }));
const mockGetPrivateNoteFolderId = jest.fn(() => 7);
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: {
    getState: () => ({
      createNote: mockCreateNote,
      getPrivateNoteFolderId: mockGetPrivateNoteFolderId,
    }),
  },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: Object.assign(
    (selector: (state: typeof mockProcessingModeStoreState) => unknown) =>
      selector(mockProcessingModeStoreState),
    { getState: () => mockProcessingModeStoreState },
  ),
}));
jest.mock('@/store/useModelDownloadStore', () => ({
  useModelDownloadStore: (selector: (state: { completedCount: number }) => unknown) =>
    selector({ completedCount: 0 }),
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: Object.assign(
    (selector: (state: typeof mockUsageStoreState) => unknown) => selector(mockUsageStoreState),
    { getState: () => mockUsageStoreState },
  ),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: { updateConfig: jest.Mock }) => unknown) =>
    selector({ updateConfig: jest.fn() }),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: { user: null }) => unknown) => selector({ user: null }),
}));
jest.mock('@/store/useHandoffStore', () => ({
  useHandoffStore: (selector: (state: typeof mockHandoffStoreState) => unknown) =>
    selector(mockHandoffStoreState),
}));
jest.mock('@/services/transcription/TranscriptionService', () => ({
  TranscriptionService: { prepareLocal: jest.fn() },
}));
jest.mock('@/lib/privateMode', () => ({
  getPrivateModeReadiness: jest.fn(() => new Promise(() => {})),
  getPrivateModeUnavailableMessage: jest.fn(),
  promptLocalModelFallback: jest.fn(),
}));
jest.mock('@/lib/transcriptionLanguage', () => ({ getPreferredTranscriptionLanguage: jest.fn() }));
jest.mock('@/lib/accountAccess', () => ({
  accountRequiredForCloud: jest.fn(),
  cloudModeRequiresAccount: jest.fn(() => false),
  showAccountRequiredAlert: jest.fn(),
}));
const mockSafeHaptics = jest.fn();
jest.mock('@/lib/utils', () => ({
  safeHaptics: (...args: unknown[]) => mockSafeHaptics(...args),
}));
jest.mock('@/config/colors', () => ({
  BRAND: '#000000',
  CHAT_COLORS: { successForeground: '#1E7A3D' },
  iosColor: jest.fn(() => '#000000'),
}));
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getItem: jest.fn(), setItem: jest.fn() },
  APP_GROUP_KEYS: {},
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/features/WaveformVisualizer', () => ({ ProcessingWaveform: () => null }));
let latestTranscriptModalProps: {
  visible?: boolean;
  onDismiss?: () => void;
  onSaveAsNote?: (text: string) => void;
} = {};
jest.mock('@/components/features/TranscriptModal', () => ({
  TranscriptModal: (props: typeof latestTranscriptModalProps) => {
    latestTranscriptModalProps = props;
    return null;
  },
}));
let mockKeyboardInstalled = true;
let mockHasKeyboard = true;
jest.mock('@/components/features/KeyboardSetupCard', () => ({
  hasOpenWhisprKeyboard: () => mockHasKeyboard,
  useKeyboardInstalled: () => mockKeyboardInstalled,
  KeyboardSetupCard: () => {
    const { View } = require('react-native');
    return <View testID="keyboard-setup-card" />;
  },
}));
jest.mock('@/components/features/RecordingOverlay', () => ({
  RecordingOverlay: ({ visible }: { visible: boolean }) => {
    const { View } = require('react-native');
    return visible ? <View testID="recording-overlay" /> : null;
  },
}));
jest.mock('@/components/features/ParakeetNudgeBanner', () => ({ ParakeetNudgeBanner: () => null }));
jest.mock('@/components/features/KeyboardFullAccessBanner', () => ({
  KeyboardFullAccessBanner: () => null,
}));
jest.mock('@/components/features/HardwareKeyboardNudgeBanner', () => ({
  HardwareKeyboardNudgeBanner: () => null,
}));
jest.mock('@/components/features/GitHubStarNudgeBanner', () => ({
  GitHubStarNudgeBanner: () => null,
}));
jest.mock('@/components/ui/SwipeableCard', () => ({
  SwipeableCard: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/Glass', () => ({
  Glass: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/DictationModeControl', () => ({ DictationModeControl: () => null }));
jest.mock('@/components/ui/UsageMeter', () => ({ UsageLimitBanner: () => null }));
jest.mock('@/components/ui/GradientGlassSurface', () => ({ GradientGlassSurface: () => null }));

import HomeScreen from '../HomeScreen';

describe('HomeScreen rating prompt', () => {
  afterEach(() => {
    mockPaywallStatus = 'idle';
    mockFileProcessing = false;
    mockHandoffStoreState.isActive = false;
  });

  it('may ask on a quiet Home', () => {
    render(<HomeScreen />);
    expect(mockUseAppReviewPrompt).toHaveBeenLastCalledWith({ busy: false, interrupted: false });
  });

  it('is ruled out while an upload runs', () => {
    mockFileProcessing = true;
    render(<HomeScreen />);
    expect(mockUseAppReviewPrompt).toHaveBeenLastCalledWith({ busy: false, interrupted: true });
  });

  it('is ruled out by a keyboard handoff and by a paywall', () => {
    mockHandoffStoreState.isActive = true;
    render(<HomeScreen />).unmount();
    expect(mockUseAppReviewPrompt).toHaveBeenLastCalledWith({ busy: false, interrupted: true });

    mockHandoffStoreState.isActive = false;
    mockPaywallStatus = 'presented';
    render(<HomeScreen />);
    expect(mockUseAppReviewPrompt).toHaveBeenLastCalledWith({ busy: false, interrupted: true });
  });
});

describe('HomeScreen recent transcriptions', () => {
  afterEach(() => {
    mockTranscriptStoreState.transcripts = [];
  });

  it('shows the newest 30 entries in descending order', () => {
    mockTranscriptStoreState.transcripts = Array.from(
      { length: 31 },
      (_, index): Transcript => ({
        id: String(index),
        text: `Dictation ${index}`,
        createdAt: index,
        updatedAt: index,
        provider: 'cloud',
      }),
    );
    render(<HomeScreen />);

    const rows = screen.getAllByText(/^Dictation \d+$/);
    expect(rows).toHaveLength(30);
    expect(rows[0]).toHaveTextContent('Dictation 30');
    expect(rows[29]).toHaveTextContent(/^Dictation 1$/);
    expect(screen.queryByText('Dictation 0')).toBeNull();
    expect(screen.getByTestId('home-history-load-more')).toHaveTextContent(
      'Show older dictations (1 more)',
    );
  });

  it('loads older dictations beyond 30 when tapping Show older dictations', () => {
    mockTranscriptStoreState.transcripts = Array.from(
      { length: 65 },
      (_, index): Transcript => ({
        id: String(index),
        text: `Dictation ${index}`,
        createdAt: index,
        updatedAt: index,
        provider: 'cloud',
      }),
    );
    render(<HomeScreen />);

    expect(screen.getAllByText(/^Dictation \d+$/)).toHaveLength(30);
    expect(screen.getByTestId('home-history-load-more')).toHaveTextContent(
      'Show older dictations (35 more)',
    );

    fireEvent.press(screen.getByTestId('home-history-load-more'));
    expect(screen.getAllByText(/^Dictation \d+$/)).toHaveLength(60);
    expect(screen.getByTestId('home-history-load-more')).toHaveTextContent(
      'Show older dictations (5 more)',
    );

    fireEvent.press(screen.getByTestId('home-history-load-more'));
    expect(screen.getAllByText(/^Dictation \d+$/)).toHaveLength(65);
    expect(screen.getByText('Dictation 0')).toBeTruthy();
    expect(screen.queryByTestId('home-history-load-more')).toBeNull();
  });

  it('saves a transcript as a note and defers iOS navigation until modal onDismiss', () => {
    jest.clearAllMocks();
    mockTranscriptStoreState.transcripts = [
      {
        id: 't1',
        text: 'Buy oat milk tomorrow morning',
        createdAt: 1000,
        updatedAt: 1000,
        provider: 'cloud',
      },
    ];
    render(<HomeScreen />);

    fireEvent.press(screen.getByText('Buy oat milk tomorrow morning'));
    expect(latestTranscriptModalProps.visible).toBe(true);

    act(() => {
      latestTranscriptModalProps.onSaveAsNote?.('Buy oat milk tomorrow morning');
      // Rapid second tap must be ignored while modal is closing.
      latestTranscriptModalProps.onSaveAsNote?.('Buy oat milk tomorrow morning');
    });

    expect(mockCreateNote).toHaveBeenCalledTimes(1);
    expect(mockCreateNote).toHaveBeenCalledWith(
      'Buy oat milk tomorrow morning',
      'Buy oat milk tomorrow morning',
      7,
    );
    expect(latestTranscriptModalProps.visible).toBe(false);
    expect(mockRouterPush).not.toHaveBeenCalled();

    act(() => {
      latestTranscriptModalProps.onDismiss?.();
    });
    expect(mockRouterPush).toHaveBeenCalledWith('/(tabs)/(notes)/99', { withAnchor: true });
  });

  it('guards Android Save Note against double-taps and navigates with withAnchor', () => {
    jest.clearAllMocks();
    const originalOs = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    try {
      mockTranscriptStoreState.transcripts = [
        {
          id: 't-android',
          text: 'Android reminder note',
          createdAt: 1000,
          updatedAt: 1000,
          provider: 'cloud',
        },
      ];
      render(<HomeScreen />);

      fireEvent.press(screen.getByText('Android reminder note'));
      act(() => {
        latestTranscriptModalProps.onSaveAsNote?.('Android reminder note');
        latestTranscriptModalProps.onSaveAsNote?.('Android reminder note');
      });

      expect(mockCreateNote).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).toHaveBeenCalledWith('/(tabs)/(notes)/99', { withAnchor: true });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    }
  });

  it('resets pagination back to 30 after history is cleared', () => {
    const makeItems = (count: number): Transcript[] =>
      Array.from({ length: count }, (_, index) => ({
        id: String(index),
        text: `Dictation ${index}`,
        createdAt: index,
        updatedAt: index,
        provider: 'cloud',
      }));
    mockTranscriptStoreState.transcripts = makeItems(65);
    const view = render(<HomeScreen />);

    fireEvent.press(screen.getByTestId('home-history-load-more'));
    expect(screen.getAllByText(/^Dictation \d+$/)).toHaveLength(60);

    mockTranscriptStoreState.transcripts = [];
    view.rerender(<HomeScreen />);

    mockTranscriptStoreState.transcripts = makeItems(65);
    view.rerender(<HomeScreen />);
    expect(screen.getAllByText(/^Dictation \d+$/)).toHaveLength(30);
  });
});

describe('HomeScreen Pro completion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRouteParams = {};
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  it.each([
    ['purchased', 'Welcome to OpenWhispr Pro'],
    ['restored', 'OpenWhispr Pro Restored'],
  ] as const)('clears a valid %s completion once without showing it again', (completion, title) => {
    mockRouteParams = { proCompletion: completion };
    const view = render(<HomeScreen />);

    expect(mockRouterSetParams).toHaveBeenCalledWith({ proCompletion: undefined });
    expect(Alert.alert).toHaveBeenCalledWith(title, expect.any(String), [
      { text: 'Start using Pro' },
    ]);

    mockRouteParams = {};
    view.rerender(<HomeScreen />);

    expect(mockRouterSetParams).toHaveBeenCalledTimes(1);
    expect(Alert.alert).toHaveBeenCalledTimes(1);
  });

  it('ignores an unknown completion value', () => {
    mockRouteParams = { proCompletion: 'dismissed' };
    render(<HomeScreen />);

    expect(mockRouterSetParams).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
  });
});

describe('HomeScreen Dictation tab', () => {
  afterEach(() => {
    mockKeyboardInstalled = true;
    mockFileProcessing = false;
    mockTranscriptStoreState.transcripts = [];
  });

  it('has no record button: dictation happens in the keyboard', () => {
    render(<HomeScreen />);
    expect(screen.queryByTestId('home-record-button')).toBeNull();
    expect(screen.getByLabelText('Upload audio')).toBeTruthy();
    // No recorder is created where the keyboard does the recording.
    expect(mockUseAudioRecording).not.toHaveBeenCalled();
  });

  it('uploads a file from the upload button', async () => {
    render(<HomeScreen />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('home-upload-button'));
    });
    expect(mockPickAndTranscribeFile).toHaveBeenCalledTimes(1);
    expect(mockSkipReviewThisVisit).toHaveBeenCalled();
  });

  it('says it is transcribing while a file uploads', () => {
    mockFileProcessing = true;
    render(<HomeScreen />);
    expect(screen.getByText('Transcribing…')).toBeTruthy();
    expect(screen.getByTestId('home-upload-button').props.accessibilityState).toMatchObject({
      disabled: true,
      busy: true,
    });
  });

  it('shows the keyboard setup card only until the keyboard is added', () => {
    mockKeyboardInstalled = false;
    const view = render(<HomeScreen />);
    expect(screen.getByTestId('keyboard-setup-card')).toBeTruthy();
    expect(screen.queryByTestId('dictation-analytics-empty')).toBeNull();

    mockKeyboardInstalled = true;
    view.rerender(<HomeScreen />);
    expect(screen.queryByTestId('keyboard-setup-card')).toBeNull();
    expect(screen.getByTestId('dictation-analytics-empty')).toBeTruthy();
  });

  it('says where dictations will show while there are none', () => {
    render(<HomeScreen />);
    expect(screen.getByTestId('dictation-analytics-empty')).toBeTruthy();
    expect(screen.getByText('Say your first words')).toBeTruthy();
    expect(screen.getByText('Your dictations will show up here.')).toBeTruthy();
  });

  it('shows dictation analytics above upload and ignores file uploads', () => {
    const now = Date.now();
    mockTranscriptStoreState.transcripts = [
      {
        id: 'd1',
        text: 'one two three four',
        createdAt: now,
        updatedAt: now,
        provider: 'cloud',
        requestContext: 'keyboard',
      },
      {
        id: 'u1',
        text: 'uploaded voice memo words',
        createdAt: now,
        updatedAt: now,
        provider: 'cloud',
        requestContext: 'file',
      },
    ];
    render(<HomeScreen />);
    expect(screen.getByTestId('analytics-words-value')).toHaveTextContent('4');
    expect(screen.getByTestId('analytics-streak-value')).toHaveTextContent('1 day');
    expect(screen.getByTestId('analytics-dictations-value')).toHaveTextContent('1');
  });

  it('groups history by day with where each came from', () => {
    const now = Date.now();
    mockTranscriptStoreState.transcripts = [
      {
        id: 'a',
        text: 'From the keyboard',
        createdAt: now - 2 * 60_000,
        updatedAt: now,
        provider: 'cloud',
        requestContext: 'keyboard',
      },
      {
        id: 'b',
        text: 'From a file',
        createdAt: now - 26 * 3_600_000,
        updatedAt: now,
        provider: 'cloud',
        requestContext: 'file',
        duration: 180,
      },
    ];
    render(<HomeScreen />);
    expect(screen.getByText('Today')).toBeTruthy();
    expect(screen.getByText('2 min ago')).toBeTruthy();
    expect(screen.getByText(/· Upload · 3 min$/)).toBeTruthy();
    expect(screen.queryByText('Your dictations will show up here.')).toBeNull();
  });
});

// Android has no OpenWhispr keyboard, so the tab keeps the in-app record button.
describe('HomeScreen without the OpenWhispr keyboard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHasKeyboard = false;
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });
  afterEach(() => {
    mockHasKeyboard = true;
    mockLeaseHeld = false;
    mockRecording.isRecording = false;
    mockRecording.isProcessing = false;
  });

  // The toasts hide on a timer. Only the timers are faked: with nextTick, microtasks and
  // setImmediate faked too, the next test file in this worker could hang in its cleanup.
  function useFakeToastTimers() {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
  }

  function recordingOptions(): RecordingOptions {
    return mockUseAudioRecording.mock.calls[mockUseAudioRecording.mock.calls.length - 1][0];
  }

  it('shows the record button beside upload, and no setup card', () => {
    render(<HomeScreen />);
    expect(screen.getByTestId('home-record-button')).toBeTruthy();
    expect(screen.getByText('Tap to record')).toBeTruthy();
    expect(screen.getByTestId('home-upload-button')).toBeTruthy();
    expect(screen.queryByTestId('keyboard-setup-card')).toBeNull();
  });

  it('starts recording from the record button', async () => {
    render(<HomeScreen />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('home-record-button'));
    });
    expect(mockSafeHaptics).toHaveBeenCalledWith('heavy');
    expect(mockRecording.startRecording).toHaveBeenCalledTimes(1);
  });

  it('refuses the record button during a meeting, before the haptic or the paywall', async () => {
    mockLeaseHeld = true;
    render(<HomeScreen />);

    await act(async () => {
      fireEvent.press(screen.getByTestId('home-record-button'));
    });

    expect(Alert.alert).toHaveBeenCalledWith(
      'Error',
      'A meeting is being recorded. End it to dictate.',
    );
    expect(mockSafeHaptics).not.toHaveBeenCalled();
    expect(mockRegisterSuperwallGate).not.toHaveBeenCalled();
    expect(mockRecording.startRecording).not.toHaveBeenCalled();
  });

  it('shows the recording overlay and holds uploads while recording', () => {
    mockRecording.isRecording = true;
    render(<HomeScreen />);
    expect(screen.getByTestId('recording-overlay')).toBeTruthy();
    expect(screen.getByTestId('home-upload-button').props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });

  it('records into history and copies the transcript', () => {
    useFakeToastTimers();
    render(<HomeScreen />);
    expect(recordingOptions()).toMatchObject({ recordsDictation: true });

    act(() => recordingOptions().onComplete('Hello there'));

    expect(mockSetStringAsync).toHaveBeenCalledWith('Hello there');
    expect(screen.getByText('Copied to clipboard')).toBeTruthy();
    act(() => jest.advanceTimersByTime(2500));
    expect(screen.queryByText('Copied to clipboard')).toBeNull();
    jest.useRealTimers();
  });

  it('says when no speech was detected', () => {
    useFakeToastTimers();
    render(<HomeScreen />);

    act(() => recordingOptions().onError(new Error('No speech detected')));

    expect(screen.getByText('No speech detected')).toBeTruthy();
    expect(Alert.alert).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(2500));
    expect(screen.queryByText('No speech detected')).toBeNull();
    jest.useRealTimers();
  });
});

// Private mode is set in AI Models; Home only shows that it's on.
describe('HomeScreen Local Mode badge', () => {
  afterEach(() => {
    mockProcessingModeStoreState.activeMode = 'cloud';
  });

  it('opens AI Models from the badge while Local Mode is on', () => {
    mockProcessingModeStoreState.activeMode = 'private';
    render(<HomeScreen />);
    const badge = screen.getByLabelText('Local Mode is on');
    expect(badge.props.accessibilityRole).toBe('button');
    fireEvent.press(badge);
    expect(require('expo-router').router.push).toHaveBeenCalledWith('/(account)/ai-models');
  });

  it.each(['cloud', 'providers'])('shows no mode switch or badge in %s mode', (mode) => {
    mockProcessingModeStoreState.activeMode = mode;
    render(<HomeScreen />);
    expect(screen.queryByLabelText('Local Mode is on')).toBeNull();
    expect(screen.queryByLabelText('Cloud transcription')).toBeNull();
    expect(screen.queryByLabelText('Transcription: Bring Your Own Key')).toBeNull();
  });
});
