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

let mockListener: (event: { status?: string; error?: string; updatedAtMs?: string }) => void;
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
let mockDraft: string | null = null;
jest.mock('@/lib/keyboardAgentSync', () => ({
  hideKeyboardAgentHints: () => mockHideHints(),
  enableOnboardingAgentTry: () => mockEnableAgentTry(),
  readKeyboardAgentDraft: () => mockDraft,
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
const mockEnsureSession = jest.fn();
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: mockUser, isGuest: false, ensureAnonymousSession: mockEnsureSession }),
}));
jest.mock('@/sync/syncIdentity', () => ({ hasRealAccountHistory: () => false }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  mockMode = null;
  mockKeyboardSkipped = false;
  mockAgentEnabled = true;
  mockUser = { id: 'anon' };
  mockDraft = null;
  mockNext.mockResolvedValue(undefined);
  mockBack.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
});

it('guides through wand tap, landlord request, placeholder follow-up, and insert', () => {
  const dismiss = jest.spyOn(Keyboard, 'dismiss');
  const screen = render(<VoiceAgentStep />);

  expect(screen.getByText('Meet your voice assistant.')).toBeTruthy();
  expect(screen.getByText('To: Landlord')).toBeTruthy();
  expect(
    screen.getByLabelText('Tap the voice assistant button, the wand, on your keyboard.'),
  ).toBeTruthy();
  expect(mockEnableAgentTry).toHaveBeenCalledTimes(1);
  expect(mockHideHints).toHaveBeenCalledTimes(1);

  act(() => mockListener({ status: 'recording' }));
  expect(
    screen.getByText(
      'Say: “Write a message to my landlord asking if I can pay rent two days late.”',
    ),
  ).toBeTruthy();

  mockDraft = 'Hi [Landlord’s Name], could I pay rent two days late? Best, [Your Name]';
  act(() => mockListener({ status: 'agent_ready', updatedAtMs: '1000' }));
  // Duplicate Darwin notification with the same timestamp should not advance to refined.
  act(() => mockListener({ status: 'agent_ready', updatedAtMs: '1000' }));
  expect(
    screen.getByText(
      'Now tap Ask for changes and fill in [Landlord’s Name] and [Your Name]. Say: “My landlord is Maria, and sign it Alex.”',
    ),
  ).toBeTruthy();

  mockDraft = 'Hi Maria, could I pay rent two days late? Best, Alex';
  act(() => mockListener({ status: 'agent_ready', updatedAtMs: '2000' }));
  expect(screen.getByText('Tap ✓ to insert it.')).toBeTruthy();

  fireEvent.changeText(screen.getByLabelText('Your message'), mockDraft);
  expect(screen.getByText('That’s your voice assistant.')).toBeTruthy();
  expect(screen.getByText('Inserted')).toBeTruthy();
  expect(dismiss).toHaveBeenCalled();
  expect(safeHaptics).toHaveBeenLastCalledWith('success');

  screen.unmount();
  expect(mockRestoreAgentTry).toHaveBeenCalledTimes(1);
  expect(mockRestoreHints).toHaveBeenCalledTimes(1);
});

it('shows the static landlord example when keyboard setup was skipped without changing processing mode', () => {
  mockKeyboardSkipped = true;
  const screen = render(<VoiceAgentStep />);

  expect(
    screen.getByText(
      'Set up the OpenWhispr keyboard anytime to use the voice assistant in any app.',
    ),
  ).toBeTruthy();
  expect(screen.getByText('Example request')).toBeTruthy();
  expect(screen.getByText('Example response')).toBeTruthy();
  expect(mockEnableAgentTry).not.toHaveBeenCalled();
  expect(mockSetActiveMode).not.toHaveBeenCalled();
});

it('offers a Retry action on transient agent errors and restores live try', async () => {
  const screen = render(<VoiceAgentStep />);

  act(() => mockListener({ status: 'agent_error', error: 'network_timeout' }));
  expect(
    screen.getByText('The voice assistant couldn’t finish. Try again or skip for now.'),
  ).toBeTruthy();
  expect(screen.getByText('Retry')).toBeTruthy();

  await act(async () => {
    fireEvent.press(screen.getByText('Retry'));
  });
  expect(
    screen.queryByText('The voice assistant couldn’t finish. Try again or skip for now.'),
  ).toBeNull();
  expect(screen.getByLabelText('Your message')).toBeTruthy();
});

it.each(['Continue', 'Skip'])('leaves the voice-agent step using %s', async (action) => {
  const screen = render(<VoiceAgentStep />);
  await act(async () => {
    fireEvent.press(screen.getByText(action));
  });
  expect(mockNext).toHaveBeenCalledTimes(1);
});
