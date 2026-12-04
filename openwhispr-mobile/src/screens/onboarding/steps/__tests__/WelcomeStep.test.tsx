import { Platform } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { WelcomeStep, welcomeVideoMaxWidth } from '../WelcomeStep';

const mockGoNext = jest.fn();
jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/hooks/useOnboardingStep', () => ({
  useOnboardingStep: () => ({ goNext: mockGoNext }),
}));
jest.mock('@/components/onboarding/AnimatedKeyboardPreview', () => ({
  AnimatedKeyboardPreview: () => null,
}));
jest.mock('expo-video', () => ({
  VideoView: () => null,
  useVideoPlayer: () => ({ play: jest.fn(), pause: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: require('react-native').View }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

beforeEach(() => {
  jest.clearAllMocks();
  mockGoNext.mockResolvedValue(undefined);
});

it('leads with the security promise beside the set-up video', () => {
  const screen = render(<WelcomeStep />);
  expect(screen.getByRole('header')).toHaveTextContent('Security-first speech to text');
  for (const text of [
    'Dictate naturally anywhere on iPhone. Emails, messages, notes and AI chats.',
    'No selling your data',
    'No advertising profile',
    'You control where processing happens',
  ]) {
    expect(screen.getByText(text)).toBeTruthy();
  }
});

it('moves on when Set up is tapped', async () => {
  const screen = render(<WelcomeStep />);
  fireEvent.press(screen.getByText('Set up'));
  await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
});

it('keeps the set-up video within its share of short windows', () => {
  // A 6.1-inch iPhone: the cap sits above the video's width-driven size (345 pt wide).
  expect(welcomeVideoMaxWidth(852)).toBeGreaterThan(345);
  // The iPhone Duo's inner display held sideways: the video shrinks to fit 669 pt.
  expect(welcomeVideoMaxWidth(669)).toBe(321);
});

it('uses in-app dictation copy on Android instead of mentioning iPhone', () => {
  const original = Platform.OS;
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
  try {
    const screen = render(<WelcomeStep />);
    expect(
      screen.getByText('Dictate naturally right in OpenWhispr. Notes, meetings, and voice drafts.'),
    ).toBeTruthy();
    expect(screen.queryByText(/anywhere on iPhone/i)).toBeNull();
  } finally {
    Object.defineProperty(Platform, 'OS', { value: original, configurable: true });
  }
});
