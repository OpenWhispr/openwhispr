import { act, fireEvent, render } from '@testing-library/react-native';
import { Keyboard } from 'react-native';
import { safeHaptics } from '@/lib/utils';
import { VoiceAgentStep } from '../VoiceAgentStep';

jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/lib/utils', () => ({ ...jest.requireActual('@/lib/utils'), safeHaptics: jest.fn() }));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: number) => require('react').useRef({ value }).current,
  withSequence: jest.fn(),
  withTiming: jest.fn(),
}));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: require('react-native').View }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => {
  const { Text } = require('react-native');
  return { SystemIcon: ({ name }: { name: string }) => <Text>{`[${name}]`}</Text> };
});

let mockListener: (event: { status?: string; error?: string }) => void;
jest.mock('../../../../../modules/app-group-storage/src', () => ({
  addKeyboardStatusChangedListener: (listener: typeof mockListener) => {
    mockListener = listener;
    return { remove: jest.fn() };
  },
}));

const mockRestoreHints = jest.fn();
const mockHideHints = jest.fn(() => mockRestoreHints);
const mockRestoreAgentTry = jest.fn();
const mockEnableAgentTry = jest.fn(() => mockRestoreAgentTry);
jest.mock('@/lib/keyboardAgentSync', () => ({
  hideKeyboardAgentHints: () => mockHideHints(),
  enableOnboardingAgentTry: () => mockEnableAgentTry(),
}));

const mockNext = jest.fn();
const mockBack = jest.fn();
jest.mock('@/hooks/useOnboardingStep', () => ({
  useOnboardingStep: () => ({
    goNext: mockNext,
    goBack: mockBack,
    progress: { current: 4, total: 7 },
  }),
}));

let mockMode: 'private' | 'cloud' | null = null;
let mockKeyboardSkipped = false;
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (selector: (s: unknown) => unknown) =>
    selector({ selectedMode: mockMode, keyboardSkipped: mockKeyboardSkipped }),
}));
const mockSetActiveMode = jest.fn();
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: {
    getState: () => ({
      activeMode: 'private',
      isUserOverride: false,
      setActiveMode: mockSetActiveMode,
    }),
  },
}));
let mockAgentEnabled: boolean | undefined = true;
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (s: unknown) => unknown) =>
    selector({ config: { defaultMode: 'cloud', dictationAgentEnabled: mockAgentEnabled } }),
}));
let mockUser: { id: string } | null = { id: 'anon' };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: mockUser, isGuest: false }),
}));
jest.mock('@/sync/syncIdentity', () => ({ hasRealAccountHistory: () => false }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  mockMode = null;
  mockKeyboardSkipped = false;
  mockAgentEnabled = true;
  mockUser = { id: 'anon' };
  mockNext.mockResolvedValue(undefined);
  mockBack.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
});

it('opens directly into the live keyboard try, unlocks the wand, and walks through insert', () => {
  const dismiss = jest.spyOn(Keyboard, 'dismiss');
  const screen = render(<VoiceAgentStep />);

  expect(screen.getByText('Try your voice assistant.')).toBeTruthy();
  expect(mockEnableAgentTry).toHaveBeenCalledTimes(1);
  expect(mockHideHints).toHaveBeenCalledTimes(1);

  act(() => mockListener({ status: 'recording' }));
  expect(screen.getByText('Say: “Tell Sam I’m running 10 minutes late.”')).toBeTruthy();

  act(() => mockListener({ status: 'agent_ready' }));
  expect(
    screen.getByText('Like it? Tap ✓ to insert — or tap Ask for changes to tweak it.'),
  ).toBeTruthy();

  fireEvent.changeText(screen.getByLabelText('Your message'), 'Hey Sam, running 10 mins late!');
  expect(screen.getByText('That’s your voice assistant.')).toBeTruthy();
  expect(screen.getByText('Inserted')).toBeTruthy();
  expect(dismiss).toHaveBeenCalled();
  expect(safeHaptics).toHaveBeenLastCalledWith('success');

  screen.unmount();
  expect(mockRestoreAgentTry).toHaveBeenCalledTimes(1);
  expect(mockRestoreHints).toHaveBeenCalledTimes(1);
});

it('shows the static example when keyboard setup was skipped without changing processing mode', () => {
  mockKeyboardSkipped = true;
  const screen = render(<VoiceAgentStep />);

  expect(
    screen.getByText(
      'Set up the OpenWhispr keyboard anytime to use the voice assistant in any app.',
    ),
  ).toBeTruthy();
  expect(screen.getByText('OpenWhispr drafts')).toBeTruthy();
  expect(mockEnableAgentTry).not.toHaveBeenCalled();
  expect(mockSetActiveMode).not.toHaveBeenCalled();
});

it('offers a Retry action on transient agent errors and restores live try', () => {
  const screen = render(<VoiceAgentStep />);

  act(() => mockListener({ status: 'agent_error', error: 'network_timeout' }));
  expect(screen.getByText('The voice assistant couldn’t finish. Try again.')).toBeTruthy();
  expect(screen.getByText('Retry')).toBeTruthy();

  fireEvent.press(screen.getByText('Retry'));
  expect(screen.queryByText('The voice assistant couldn’t finish. Try again.')).toBeNull();
  expect(screen.getByLabelText('Your message')).toBeTruthy();
});

it.each(['Continue', 'Skip'])('leaves the voice-agent step using %s', async (action) => {
  const screen = render(<VoiceAgentStep />);
  await act(async () => {
    fireEvent.press(screen.getByText(action));
  });
  expect(mockNext).toHaveBeenCalledTimes(1);
});
