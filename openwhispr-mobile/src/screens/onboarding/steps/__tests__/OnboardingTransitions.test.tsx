import type React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import {
  Alert,
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  TextInput,
} from 'react-native';
import { KeyboardIntroStep } from '../KeyboardIntroStep';
import { MicrophoneStep } from '../MicrophoneStep';
import { KeyboardSwitchStep } from '../KeyboardSwitchStep';
import { WelcomeStep } from '../WelcomeStep';

jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('react-native-gesture-handler', () => {
  const { View } = require('react-native');
  return {
    GestureHandlerRootView: View,
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  };
});
jest.mock('@/hooks/useSheetDragToDismiss', () => ({
  useSheetDragToDismiss: () => ({ dragGesture: {}, sheetStyle: {} }),
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View, Text: require('react-native').Text },
  Easing: { out: jest.fn(), cubic: jest.fn() },
  useAnimatedStyle: () => ({}),
  useSharedValue: () => ({ value: 0 }),
  withDelay: jest.fn(),
  withRepeat: jest.fn(),
  withSequence: jest.fn(),
  withTiming: jest.fn(),
}));

let mockHeartbeatConfirmation: () => void;
jest.mock('@/hooks/useKeyboardHeartbeat', () => ({
  useKeyboardHeartbeat: (onConfirmed: () => void) => {
    mockHeartbeatConfirmation = onConfirmed;
    return false;
  },
}));

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/onboarding/AnimatedKeyboardPreview', () => ({
  AnimatedKeyboardPreview: () => null,
}));
jest.mock('@/components/onboarding/FullAccessReasons', () => ({ FullAccessReasons: () => null }));
jest.mock('@/components/onboarding/InstructionOverlay', () => ({ InstructionOverlay: () => null }));
jest.mock('@/lib/keyboardPipTutorial', () => ({
  startKeyboardPipTutorial: jest.fn(),
  stopKeyboardPipTutorial: jest.fn(),
}));
const mockMicPermission = jest.fn();
const mockRequestMicPermission = jest.fn();
jest.mock('@/utils/expoAudio', () => ({
  getExpoAudioModule: () => ({
    AudioModule: {
      getRecordingPermissionsAsync: () => mockMicPermission(),
      requestRecordingPermissionsAsync: () => mockRequestMicPermission(),
    },
  }),
}));
jest.mock('@/components/ui/OpenWhisprMark', () => ({ OpenWhisprMark: () => null }));
jest.mock('@/screens/AuthScreen', () => ({ __esModule: true, default: () => null }));
jest.mock('expo-video', () => ({
  VideoView: () => null,
  useVideoPlayer: () => ({ play: jest.fn(), pause: jest.fn() }),
}));
jest.mock('../../../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { armWarmMic: jest.fn() },
  addKeyboardStatusChangedListener: () => ({ remove: jest.fn() }),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({
      user: { id: 'anon', isAnonymous: true },
      isGuest: false,
      ensureAnonymousSession: jest.fn(),
    }),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (s: unknown) => unknown) =>
    selector({ config: { defaultMode: 'cloud' } }),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: {
    getState: () => ({ activeMode: 'cloud', isUserOverride: false, setActiveMode: jest.fn() }),
  },
}));
jest.mock('@/store/useHandoffStore', () => ({
  useHandoffStore: (selector: (s: unknown) => unknown) => selector({ isTranscribing: false }),
}));
jest.mock('@/sync/syncIdentity', () => ({ hasRealAccountHistory: () => false }));

const mockNext = jest.fn();
const mockBack = jest.fn();
const mockSkipKeyboard = jest.fn();
const mockFastTrack = jest.fn();
const mockPermission = jest.fn();
const mockKeyboardInstalled = jest.fn();
const mockIsInstalled = jest.fn();
let mockReplaying = false;
let mockReturningUser = false;

jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (selector: (state: unknown) => unknown) =>
    selector({
      goNext: mockNext,
      goBack: mockBack,
      skipKeyboardSetup: mockSkipKeyboard,
      startReturningUserFastTrack: mockFastTrack,
      setPermissionGranted: mockPermission,
      setKeyboardInstalled: mockKeyboardInstalled,
      replaying: mockReplaying,
      returningUser: mockReturningUser,
      selectedMode: null,
      keyboardSkipped: false,
      paywallHandled: false,
    }),
  getStepProgress: () => ({ current: 1, total: 7 }),
}));
jest.mock('@/lib/keyboardInstallation', () => ({ isKeyboardInstalled: () => mockIsInstalled() }));

beforeEach(() => {
  jest.clearAllMocks();
  mockNext.mockResolvedValue(undefined);
  mockBack.mockResolvedValue(undefined);
  mockSkipKeyboard.mockResolvedValue(undefined);
  mockFastTrack.mockResolvedValue(undefined);
  mockPermission.mockResolvedValue(undefined);
  mockMicPermission.mockResolvedValue({ granted: true, canAskAgain: true });
  mockRequestMicPermission.mockResolvedValue({ granted: true, canAskAgain: true });
  mockKeyboardInstalled.mockResolvedValue(undefined);
  mockIsInstalled.mockReturnValue(false);
  mockReplaying = false;
  mockReturningUser = false;
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('shows a Keyboard enabled confirmation before advancing on Settings return and stops polling', async () => {
  jest.useFakeTimers();
  let onState: ((state: 'background' | 'active') => void) | undefined;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    onState = listener;
    return { remove: jest.fn() };
  });
  const screen = render(<KeyboardIntroStep />);
  act(() => onState?.('background'));
  mockIsInstalled.mockReturnValue(true);
  await act(async () => {
    onState?.('active');
  });
  expect(screen.getByText('Keyboard enabled')).toBeTruthy();
  expect(mockNext).not.toHaveBeenCalled();

  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockNext).toHaveBeenCalledTimes(1);
  expect(mockNext).toHaveBeenCalledWith('keyboard-intro');
});

it('lets the user defer keyboard setup via Set up later', async () => {
  const screen = render(<KeyboardIntroStep />);
  fireEvent.press(screen.getByText('Set up later'));
  await waitFor(() => expect(mockSkipKeyboard).toHaveBeenCalledWith('keyboard-intro'));
});

it('pauses briefly then confirms and auto-advances when the keyboard is already enabled', async () => {
  jest.useFakeTimers();
  mockIsInstalled.mockReturnValue(true);
  const screen = render(<KeyboardIntroStep />);

  expect(screen.queryByText('Keyboard enabled')).toBeNull();
  expect(mockNext).not.toHaveBeenCalled();

  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(screen.getByText('Keyboard enabled')).toBeTruthy();
  expect(mockNext).not.toHaveBeenCalled();

  await act(async () => {
    jest.advanceTimersByTime(900);
  });
  expect(mockNext).toHaveBeenCalledWith('keyboard-intro');
  expect(mockKeyboardInstalled).toHaveBeenCalledWith(true);
});

it('uses the same brief confirmation and auto-advance on a replay when the keyboard is enabled', async () => {
  jest.useFakeTimers();
  mockReplaying = true;
  mockIsInstalled.mockReturnValue(true);
  const screen = render(<KeyboardIntroStep />);

  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(screen.getByText('Keyboard enabled')).toBeTruthy();
  expect(mockNext).not.toHaveBeenCalled();

  await act(async () => {
    jest.advanceTimersByTime(900);
  });
  expect(mockNext).toHaveBeenCalledWith('keyboard-intro');
  expect(mockKeyboardInstalled).toHaveBeenCalledWith(true);
});

it('transitions KeyboardSwitchStep in-place to dictation when heartbeat fires for new users', async () => {
  const screen = render(<KeyboardSwitchStep />);
  expect(screen.getByText('Switch to OpenWhispr.')).toBeTruthy();

  await act(async () => mockHeartbeatConfirmation());
  expect(await screen.findByText('Try dictating an email')).toBeTruthy();
  expect(mockNext).not.toHaveBeenCalled();
});

it('advances directly when heartbeat fires for returning users', async () => {
  mockReturningUser = true;
  render(<KeyboardSwitchStep />);
  await act(async () => mockHeartbeatConfirmation());
  await waitFor(() => expect(mockNext).toHaveBeenCalledWith('keyboard-switch'));
});

it('does not show the keyboard failure prompt when returning from Control Center without opening Settings', async () => {
  jest.useFakeTimers();
  let onState: ((state: 'inactive' | 'active') => void) | undefined;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    onState = listener;
    return { remove: jest.fn() };
  });
  const screen = render(<KeyboardIntroStep />);
  act(() => onState?.('inactive'));
  await act(async () => {
    onState?.('active');
  });
  await act(async () => {
    jest.advanceTimersByTime(1200);
  });
  expect(screen.queryByText('Did you enable the keyboard?')).toBeNull();
});

it('does not refocus the keyboard when skipping from the Help sheet', async () => {
  jest.useFakeTimers();
  const screen = render(<KeyboardSwitchStep />);
  act(() => jest.advanceTimersByTime(200));
  const focus = jest.mocked(TextInput.prototype.focus);
  focus.mockClear();

  fireEvent.press(screen.getByLabelText('Help'));
  fireEvent.press(screen.getByText('Skip for now'));
  act(() => screen.UNSAFE_getByType(Modal).props.onDismiss());

  expect(focus).not.toHaveBeenCalled();
  expect(mockSkipKeyboard).toHaveBeenCalledWith('keyboard-switch');
});

it('opens help with a Skip for now escape hatch and restores keyboard focus on close', () => {
  jest.useFakeTimers();
  const screen = render(<KeyboardSwitchStep />);
  expect(screen.UNSAFE_queryByType(KeyboardAvoidingView)).toBeNull();
  act(() => jest.advanceTimersByTime(200));
  const focus = jest.mocked(TextInput.prototype.focus);
  focus.mockClear();

  const dismiss = jest.spyOn(Keyboard, 'dismiss');
  fireEvent.press(screen.getByLabelText('Help'));
  expect(dismiss).toHaveBeenCalled();
  expect(screen.getByText('Can’t switch to OpenWhispr?')).toBeTruthy();
  expect(screen.getByText('Skip for now')).toBeTruthy();

  fireEvent.press(screen.getByText('Close'));
  expect(focus).not.toHaveBeenCalled();

  act(() => screen.UNSAFE_getByType(Modal).props.onDismiss());
  expect(focus).toHaveBeenCalledTimes(1);
});

it('allows a granted microphone step to retry a failed progress save', async () => {
  jest.useFakeTimers();
  mockNext.mockRejectedValueOnce(
    new Error("Calling the 'setValueWithKeyAsync' function has failed"),
  );
  const screen = render(<MicrophoneStep />);
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    jest.advanceTimersByTime(500);
  });
  expect(screen.getByText('Microphone enabled')).toBeTruthy();
  await act(async () => {
    jest.advanceTimersByTime(900);
  });
  expect(await screen.findByText('Could not save progress.')).toBeTruthy();
  await act(async () => {
    fireEvent.press(screen.getByText('Retry'));
  });
  expect(mockNext).toHaveBeenCalledTimes(2);
});

it('shows a retryable error when Welcome Get Started cannot save progress', async () => {
  mockNext.mockRejectedValueOnce(
    new Error("Calling the 'setValueWithKeyAsync' function has failed"),
  );
  const screen = render(<WelcomeStep />);
  fireEvent.press(screen.getByText('Get Started'));
  expect(await screen.findByText('Could not save your progress. Try again.')).toBeTruthy();
  fireEvent.press(screen.getByText('Retry'));
  await waitFor(() => expect(mockNext).toHaveBeenCalledTimes(2));
});

it('explains a failed continue from the blocked-microphone alert', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  mockMicPermission.mockResolvedValue({ granted: false, canAskAgain: true });
  mockRequestMicPermission.mockResolvedValue({ granted: false, canAskAgain: false });
  mockNext.mockRejectedValueOnce(
    new Error("Calling the 'setValueWithKeyAsync' function has failed"),
  );
  const screen = render(<MicrophoneStep />);
  await screen.findByText('Allow microphone access');
  fireEvent.press(screen.getByText('Continue'));
  await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
  const buttons = alert.mock.calls[0][2] ?? [];
  await act(async () => buttons.find((button) => button.text === 'Continue')?.onPress?.());
  expect(alert).toHaveBeenLastCalledWith('Could not continue', 'Could not save progress.');
});

it('shows a brief Microphone enabled confirmation beat after granting permission interactively', async () => {
  jest.useFakeTimers();
  mockMicPermission.mockResolvedValue({ granted: false, canAskAgain: true });
  mockRequestMicPermission.mockResolvedValue({ granted: true, canAskAgain: true });

  const screen = render(<MicrophoneStep />);
  await screen.findByText('Allow microphone access');

  await act(async () => {
    fireEvent.press(screen.getByText('Continue'));
  });

  expect(screen.getByText('Microphone enabled')).toBeTruthy();
  expect(mockNext).not.toHaveBeenCalled();

  await act(async () => {
    jest.advanceTimersByTime(900);
  });

  expect(mockNext).toHaveBeenCalledWith('microphone');
});

it('shows a Checking indicator while polling on return from Settings', async () => {
  jest.useFakeTimers();
  jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
  let onState: ((state: 'background' | 'active') => void) | undefined;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    onState = listener;
    return { remove: jest.fn() };
  });

  const screen = render(<KeyboardIntroStep />);
  await act(async () => {
    fireEvent.press(screen.getByText('Open Settings'));
  });

  act(() => onState?.('background'));
  await act(async () => {
    onState?.('active');
  });

  expect(screen.getByText('Checking…')).toBeTruthy();

  await act(async () => {
    jest.advanceTimersByTime(1200);
  });

  expect(screen.queryByText('Checking…')).toBeNull();
  expect(screen.getByText('Did you enable the keyboard?')).toBeTruthy();
});
