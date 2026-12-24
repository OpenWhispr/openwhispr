import { Linking } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/GoogleMark', () => ({ GoogleMark: () => null }));
jest.mock('@/components/ui/MicrosoftMark', () => ({ MicrosoftMark: () => null }));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: require('react-native').View }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('expo-apple-authentication', () => ({
  isAvailableAsync: jest.fn(async () => true),
}));
jest.mock('@/lib/authClient', () => ({
  checkUserExists: jest.fn(async () => 'signup'),
}));
jest.mock('@/lib/utils', () => ({
  ...jest.requireActual('@/lib/utils'),
  safeHaptics: jest.fn(),
}));

const mockGoNext = jest.fn();
const mockGoBack = jest.fn();
const mockCaptureException = jest.fn();
const mockContinueAsGuest = jest.fn();
const mockSignInWithGoogle = jest.fn();
const mockSignUp = jest.fn();
let mockSelectedMode: 'cloud' | 'private' | null = 'cloud';

jest.mock('@/lib/sentry', () => ({
  Sentry: { captureException: (...args: unknown[]) => mockCaptureException(...args) },
}));
jest.mock('@/store/useOnboardingStore', () => ({
  getStepProgress: () => ({ current: 6, total: 8 }),
  useOnboardingStore: (selector: (s: unknown) => unknown) =>
    selector({ goNext: mockGoNext, goBack: mockGoBack, selectedMode: mockSelectedMode }),
}));

type MockAuthState = {
  user: { id: string; isAnonymous: boolean } | null;
  isGuest: boolean;
  isLoading: boolean;
  loadingProvider: string | null;
  error: string | null;
  clearError: jest.Mock;
  signIn: jest.Mock;
  signUp: jest.Mock;
  signInWithApple: jest.Mock;
  signInWithGoogle: jest.Mock;
  signInWithMicrosoft: jest.Mock;
  continueAsGuest: jest.Mock;
};
let mockAuthState: MockAuthState;
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (s: MockAuthState) => unknown) => selector(mockAuthState),
}));

import { CreateAccountStep } from '../CreateAccountStep';

beforeEach(() => {
  jest.clearAllMocks();
  mockSelectedMode = 'cloud';
  mockGoNext.mockResolvedValue(undefined);
  mockContinueAsGuest.mockResolvedValue(undefined);
  mockAuthState = {
    user: null,
    isGuest: false,
    isLoading: false,
    loadingProvider: null,
    error: null,
    clearError: jest.fn(),
    signIn: jest.fn(),
    signUp: mockSignUp,
    signInWithApple: jest.fn(),
    signInWithGoogle: mockSignInWithGoogle,
    signInWithMicrosoft: jest.fn(),
    continueAsGuest: mockContinueAsGuest,
  };
});

async function renderStep() {
  const screen = render(<CreateAccountStep />);
  await act(async () => {});
  return screen;
}

describe('CreateAccountStep', () => {
  it('stays put while the user is only an anonymous onboarding session', async () => {
    mockAuthState.user = { id: 'anon-user', isAnonymous: true };
    await renderStep();
    expect(mockGoNext).not.toHaveBeenCalled();
  });

  it('advances quietly without flashing signup once a real account exists', async () => {
    mockAuthState.user = { id: 'real-user', isAnonymous: false };
    const screen = await renderStep();
    expect(mockGoNext).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Continue with Google')).toBeNull();
  });

  it('advances for a legacy Local guest with no anonymous session', async () => {
    mockSelectedMode = 'private';
    mockAuthState.isGuest = true;
    await renderStep();
    expect(mockGoNext).toHaveBeenCalledTimes(1);
  });

  it('lets a guest who switched to Cloud sign in instead of auto-skipping', async () => {
    mockSelectedMode = 'cloud';
    mockAuthState.isGuest = true;
    const screen = await renderStep();
    expect(mockGoNext).not.toHaveBeenCalled();
    expect(screen.getByText('Continue with Google')).toBeTruthy();
  });

  it('advances when the user skips, keeping the anonymous session', async () => {
    mockAuthState.user = { id: 'anon-user', isAnonymous: true };
    const { getByText } = await renderStep();
    fireEvent.press(getByText('Skip'));
    await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
    expect(mockContinueAsGuest).not.toHaveBeenCalled();
  });

  it('falls back to continueAsGuest and advances on first tap when skipping with no session in Cloud mode', async () => {
    mockSelectedMode = 'cloud';
    const { getByText } = await renderStep();
    fireEvent.press(getByText('Skip'));
    await waitFor(() => expect(mockContinueAsGuest).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(1));
  });

  it('validates email, walks through signup, and clears name on Back', async () => {
    const screen = await renderStep();
    fireEvent.changeText(screen.getByLabelText('Email address'), 'not-an-email');
    fireEvent.press(screen.getByLabelText('Continue with email'));
    expect(screen.getByText('Enter a valid email address.')).toBeTruthy();

    fireEvent.changeText(screen.getByLabelText('Email address'), 'alex@example.com');
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Continue with email'));
    });

    expect(await screen.findByText('Create your account.')).toBeTruthy();
    fireEvent.changeText(screen.getByLabelText('Full name'), 'Alex');
    fireEvent.changeText(screen.getByLabelText('Password'), 'password123');
    fireEvent.press(screen.getByLabelText('Back'));

    expect(await screen.findByText('Save your setup & sync.')).toBeTruthy();
  });

  it('opens clickable Terms of Service and Privacy Policy links', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const { getByText } = await renderStep();
    fireEvent.press(getByText('Terms of Service'));
    fireEvent.press(getByText('Privacy Policy'));
    expect(openURL).toHaveBeenCalledWith('https://openwhispr.com/terms');
    expect(openURL).toHaveBeenCalledWith('https://openwhispr.com/privacy');
    openURL.mockRestore();
  });

  it('reports a failed advance and lets the user retry', async () => {
    mockAuthState.user = { id: 'real-user', isAnonymous: false };
    mockGoNext.mockRejectedValueOnce(new Error('keychain unavailable'));

    const { findByText } = await renderStep();
    expect(await findByText('Could not save your progress. Try again.')).toBeTruthy();
    fireEvent.press(await findByText('Retry'));

    await waitFor(() => expect(mockGoNext).toHaveBeenCalledTimes(2));
  });
});
