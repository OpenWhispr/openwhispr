import { act, fireEvent, render } from '@testing-library/react-native';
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
    getState: () => ({ activeMode: 'private', isUserOverride: false, setActiveMode: mockSetActiveMode }),
  },
}));
let mockAgentEnabled: boolean | undefined = true;
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (s: unknown) => unknown) =>
    selector({ config: { defaultMode: 'cloud', dictationAgentEnabled: mockAgentEnabled } }),
}));
let mockUser: { id: string } | null = { id: 'anon' };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: mockUser }),
}));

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

it('shows the interactive 2-tap replica by default with Mic vs Wand legend', () => {
  const screen = render(<VoiceAgentStep />);
  expect(screen.getByText('Meet your voice assistant.')).toBeTruthy();
  expect(screen.getByText('Types exactly what you say')).toBeTruthy();
  expect(screen.getByText('Writes or rewrites what you ask')).toBeTruthy();
  expect(screen.getByLabelText('Try the voice assistant wand')).toBeTruthy();
});

it('walks through tapping the wand, toggling casual tone, and inserting the draft', () => {
  const screen = render(<VoiceAgentStep />);
  fireEvent.press(screen.getByLabelText('Try the voice assistant wand'));
  expect(screen.getByText('Drafting your message…')).toBeTruthy();

  act(() => {
    jest.advanceTimersByTime(1000);
  });
  expect(
    screen.getByText('Hey Sam, I’m running about 10 minutes late — see you soon!'),
  ).toBeTruthy();

  fireEvent.press(screen.getByText('Make more casual'));
  expect(screen.getByText('Hey Sam! Running ~10 mins behind, be right there!')).toBeTruthy();

  fireEvent.press(screen.getByLabelText('Insert draft'));
  expect(screen.getByText('Inserted')).toBeTruthy();
  expect(screen.getByText('Got it · Continue')).toBeTruthy();
  expect(safeHaptics).toHaveBeenLastCalledWith('success');
});

it('hides the live try option when keyboard was skipped or dictation agent is disabled', () => {
  mockKeyboardSkipped = true;
  const screen = render(<VoiceAgentStep />);
  expect(screen.queryByText('Try it live with your voice instead')).toBeNull();
  expect(mockSetActiveMode).not.toHaveBeenCalled();

  mockKeyboardSkipped = false;
  mockAgentEnabled = false;
  screen.rerender(<VoiceAgentStep />);
  expect(screen.queryByText('Try it live with your voice instead')).toBeNull();
});

it('does not override global processing mode while in interactive preview mode', () => {
  render(<VoiceAgentStep />);
  expect(mockSetActiveMode).not.toHaveBeenCalled();
});

it('lets eligible users switch to the 1-turn live try and enables anonymous wand access', () => {
  const screen = render(<VoiceAgentStep />);
  fireEvent.press(screen.getByText('Try it live with your voice instead'));

  expect(mockEnableAgentTry).toHaveBeenCalledTimes(1);
  expect(mockHideHints).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Try your voice assistant.')).toBeTruthy();

  act(() => mockListener({ status: 'recording' }));
  act(() => mockListener({ status: 'agent_ready' }));
  expect(
    screen.getByText('Like it? Tap ✓ to insert — or tap Ask for changes to tweak it.'),
  ).toBeTruthy();

  fireEvent.changeText(screen.getByLabelText('Your message'), 'Hey Sam, running 10 mins late!');
  expect(screen.getByText('That’s your voice assistant.')).toBeTruthy();

  screen.unmount();
  expect(mockRestoreAgentTry).toHaveBeenCalledTimes(1);
  expect(mockRestoreHints).toHaveBeenCalledTimes(1);
});

it.each(['Continue', 'Skip'])('leaves the voice-agent step using %s', async (action) => {
  const screen = render(<VoiceAgentStep />);
  await act(async () => {
    fireEvent.press(screen.getByText(action));
  });
  expect(mockNext).toHaveBeenCalledTimes(1);
});
