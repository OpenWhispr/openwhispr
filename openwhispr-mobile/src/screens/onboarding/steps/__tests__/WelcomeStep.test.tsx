import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { WelcomeStep, welcomeVideoMaxWidth } from '../WelcomeStep';

const mockGoNext = jest.fn();
const mockFastTrack = jest.fn();
let mockUser: { id: string; isAnonymous: boolean } | null = null;

jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/hooks/useOnboardingStep', () => ({
  useOnboardingStep: () => ({ goNext: mockGoNext }),
}));
jest.mock('@/store/useOnboardingStore', () => ({
  useOnboardingStore: (selector: (s: unknown) => unknown) =>
    selector({ startReturningUserFastTrack: mockFastTrack }),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: mockUser }),
}));
jest.mock('@/screens/AuthScreen', () => {
  const { Pressable, Text } = require('react-native');
  return {
    __esModule: true,
    default: ({ onClose }: { onClose?: () => void }) => (
      <Pressable onPress={onClose}>
        <Text>Auth Modal</Text>
      </Pressable>
    ),
  };
});
jest.mock('@/components/onboarding/AnimatedKeyboardPreview', () => ({
  AnimatedKeyboardPreview: () => null,
}));
jest.mock('@/components/ui/OpenWhisprMark', () => ({ OpenWhisprMark: () => null }));
jest.mock('expo-video', () => ({
  VideoView: () => null,
  useVideoPlayer: () => ({ play: jest.fn(), pause: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: require('react-native').View }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = null;
  mockGoNext.mockResolvedValue(undefined);
  mockFastTrack.mockResolvedValue(undefined);
});

it('leads with the security promise beside the set-up video', () => {
  const screen = render(<WelcomeStep />);
  expect(screen.getByRole('header')).toHaveTextContent('Security-first speech to text');
  for (const text of [
    'Dictate 3× faster in any app, capture meeting notes, and chat with your ideas.',
    'No selling your data',
    'No advertising profile',
    'Cloud or 100% on-device — you choose',
  ]) {
    expect(screen.getByText(text)).toBeTruthy();
  }
});

it('moves on when Get Started is tapped', async () => {
  const screen = render(<WelcomeStep />);
  fireEvent.press(screen.getByText('Get Started'));
  await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
});

  it('lets returning users sign in and enters the device-setup fast track', async () => {
    const screen = render(<WelcomeStep />);
    fireEvent.press(screen.getByText('Already have an account? Sign in'));
    expect(await screen.findByText('Auth Modal')).toBeTruthy();

    mockUser = { id: 'real-user', isAnonymous: false };
    screen.rerender(<WelcomeStep />);

    await waitFor(() => expect(mockFastTrack).toHaveBeenCalledTimes(1));
  });

  it('hides the Sign in button when a real account is already signed in', () => {
    mockUser = { id: 'real-user', isAnonymous: false };
    const screen = render(<WelcomeStep />);
    expect(screen.queryByText('Already have an account? Sign in')).toBeNull();
  });

  it('keeps the set-up video within its share of short windows', () => {
    expect(welcomeVideoMaxWidth(852)).toBeGreaterThan(320);
    expect(welcomeVideoMaxWidth(669)).toBe(260);
  });
