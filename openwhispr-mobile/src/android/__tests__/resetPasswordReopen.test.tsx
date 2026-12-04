import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { ResetPasswordScreen } from '../auth/ResetPasswordScreen';
import { pendingResetEmail, rememberResetEmail, resetDoneFor } from '../auth/passwordReset';

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  },
});

type User = { email: string; isAnonymous: boolean };
const mockAuth: {
  user: User | null;
  signIn: jest.Mock;
  clearError: jest.Mock;
  listeners: Set<() => void>;
} = {
  user: null,
  signIn: jest.fn(),
  clearError: jest.fn(),
  listeners: new Set(),
};
const mockReset = jest.fn();

jest.mock('@/android/store/useAuthStore', () => {
  const { useSyncExternalStore } = jest.requireActual('react');
  const useAuthStore = (selector: (state: unknown) => unknown) => {
    useSyncExternalStore(
      (listener: () => void) => {
        mockAuth.listeners.add(listener);
        return () => mockAuth.listeners.delete(listener);
      },
      () => mockAuth.user,
    );
    return selector(mockAuth);
  };
  useAuthStore.getState = () => mockAuth;
  useAuthStore.setState = jest.fn();
  return { useAuthStore };
});
jest.mock('@/android/lib/authClient', () => ({
  resetPasswordWithToken: (...args: unknown[]) => mockReset(...args),
}));
jest.mock('@/android/shared/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('../settings/kit', () => ({ showToast: jest.fn() }));
jest.mock('../auth/authErrors', () => ({ rememberSignInMethod: jest.fn() }));
jest.mock('../auth/strings', () => ({
  useAuthT: () => (key: string) => key,
}));
jest.mock('../auth/ForgotPassword', () => {
  const { Text } = jest.requireActual('react-native');
  return { ForgotPassword: ({ title }: { title: string }) => <Text>{title}</Text> };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('../auth/look', () => {
  const { Pressable, Text, TextInput, View } = jest.requireActual('react-native');
  return {
    AuthBackground: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
    AuthHeader: () => null,
    AuthTitle: ({ children }: { children: string }) => <Text>{children}</Text>,
    AuthLine: ({ text }: { text: string }) => <Text>{text}</Text>,
    FieldNote: ({ text }: { text: string }) => <Text>{text}</Text>,
    AuthField: ({
      value,
      onChangeText,
      placeholder,
    }: {
      value: string;
      onChangeText: (value: string) => void;
      placeholder: string;
    }) => <TextInput value={value} onChangeText={onChangeText} placeholder={placeholder} />,
    WhiteButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
      <Pressable onPress={onPress}>
        <Text>{label}</Text>
      </Pressable>
    ),
    authLayout: { content: {}, stack: {}, group: {} },
  };
});

const TOKEN = 'reset-token-1';

function signInAs(email: string) {
  mockAuth.user = { email, isAnonymous: false };
  mockAuth.listeners.forEach((listener) => listener());
}

function renderScreen(token = TOKEN) {
  const onSignIn = jest.fn();
  const onContinue = jest.fn();
  const view = render(
    <ResetPasswordScreen
      token={token}
      invalid={false}
      onSignIn={onSignIn}
      onContinue={onContinue}
    />,
  );
  return { ...view, onSignIn, onContinue };
}

async function savePassword() {
  fireEvent.changeText(screen.getByPlaceholderText('newPasswordField'), 'a-new-password');
  await act(async () => {
    fireEvent.press(screen.getByText('savePassword'));
  });
}

beforeEach(() => {
  store.clear();
  mockAuth.user = null;
  mockAuth.listeners.clear();
  mockAuth.signIn.mockReset();
  mockReset.mockReset().mockResolvedValue({ status: 200 });
});

describe('reset screen reopened after the new password signs in', () => {
  it('shows Password updated, not an empty form, on the reopened copy', async () => {
    rememberResetEmail('alex@example.com');
    // Root rebuilds the navigator as the sign-in lands, unmounting the copy that saved.
    let first: ReturnType<typeof renderScreen> | null = null;
    mockAuth.signIn.mockImplementation(async (email: string) => {
      signInAs(email);
      first?.unmount();
    });
    first = renderScreen();
    await savePassword();

    // The For <email> line goes with the spent link, even though the saving copy unmounted.
    expect(pendingResetEmail()).toBeNull();
    expect(resetDoneFor(TOKEN)).toEqual({ signedIn: true, email: 'alex@example.com' });

    const second = renderScreen();
    expect(screen.getByText('passwordUpdatedTitle')).toBeTruthy();
    expect(screen.getByText('passwordUpdatedBody')).toBeTruthy();
    expect(screen.queryByText('newPasswordTitle')).toBeNull();
    fireEvent.press(screen.getByText('continue'));
    expect(second.onContinue).toHaveBeenCalled();
  });

  it('shows Continue when the screen reopens before the sign-in call returns', async () => {
    rememberResetEmail('alex@example.com');
    // The real order: the store sets the user and bumps the account together, the navigator
    // rebuilds and reopens the screen, and only then does signIn() return to the old copy.
    let first: ReturnType<typeof renderScreen> | null = null;
    let finish: () => void = () => {};
    mockAuth.signIn.mockImplementation(
      (email: string) =>
        new Promise<void>((resolve) => {
          signInAs(email);
          first?.unmount();
          finish = resolve;
        }),
    );
    first = renderScreen();
    await savePassword();
    expect(resetDoneFor(TOKEN)).toEqual({ signedIn: null, email: 'alex@example.com' });

    renderScreen();
    expect(screen.getByText('passwordUpdatedBody')).toBeTruthy();
    expect(screen.getByText('continue')).toBeTruthy();
    await act(async () => finish());
    expect(resetDoneFor(TOKEN)).toEqual({ signedIn: true, email: 'alex@example.com' });
    expect(screen.getByText('continue')).toBeTruthy();
  });

  it('says to sign in when the new password could not sign this phone in', async () => {
    rememberResetEmail('alex@example.com');
    // The store reports a failed sign-in in its own state and resolves; the user stays out.
    mockAuth.signIn.mockResolvedValue(undefined);
    renderScreen();
    await savePassword();
    expect(screen.getByText('passwordUpdatedSignIn')).toBeTruthy();
    expect(screen.getByText('signIn')).toBeTruthy();
    expect(resetDoneFor(TOKEN)).toEqual({ signedIn: false, email: 'alex@example.com' });
  });

  it('says to sign in when the link was asked for on another device', async () => {
    renderScreen();
    await savePassword();
    expect(mockAuth.signIn).not.toHaveBeenCalled();
    expect(screen.getByText('passwordUpdatedSignIn')).toBeTruthy();
  });

  it('says to sign in when the same link opens again signed out or as someone else', async () => {
    rememberResetEmail('alex@example.com');
    mockAuth.signIn.mockImplementation(async (email: string) => signInAs(email));
    const first = renderScreen();
    await savePassword();
    first.unmount();

    mockAuth.user = null;
    const signedOut = renderScreen();
    expect(screen.getByText('passwordUpdatedSignIn')).toBeTruthy();
    signedOut.unmount();

    signInAs('sam@example.com');
    renderScreen();
    expect(screen.getByText('passwordUpdatedSignIn')).toBeTruthy();
    expect(screen.queryByText('continue')).toBeNull();
  });

  it('keeps Password updated on a screen left open past the link’s hour', async () => {
    rememberResetEmail('alex@example.com');
    mockAuth.signIn.mockImplementation(async (email: string) => signInAs(email));
    const first = renderScreen();
    await savePassword();
    first.unmount();
    renderScreen();
    expect(screen.getByText('continue')).toBeTruthy();

    const later = Date.now() + 61 * 60 * 1000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      // Any redraw (a new user object, a language change) after the record lapses.
      act(() => signInAs('alex@example.com'));
      expect(screen.getByText('passwordUpdatedBody')).toBeTruthy();
      expect(screen.getByText('continue')).toBeTruthy();
    } finally {
      now.mockRestore();
    }
  });

  it('still shows the form for a different link, or once the link has lapsed', async () => {
    renderScreen();
    await savePassword();
    renderScreen('another-token');
    expect(screen.getByText('newPasswordTitle')).toBeTruthy();
    expect(resetDoneFor(TOKEN, Date.now() + 61 * 60 * 1000)).toBeNull();
  });

  it('shows the expired page and keeps the email when the server refuses the link', async () => {
    rememberResetEmail('alex@example.com');
    mockReset.mockResolvedValue({ status: 400, code: 'INVALID_TOKEN' });
    renderScreen();
    await savePassword();
    expect(screen.getByText('linkExpiredTitle')).toBeTruthy();
    expect(resetDoneFor(TOKEN)).toBeNull();
    expect(pendingResetEmail()).toBe('alex@example.com');
  });

  it('keeps the form when the save could not reach the server', async () => {
    rememberResetEmail('alex@example.com');
    mockReset.mockResolvedValue({ status: null });
    renderScreen();
    await savePassword();
    expect(screen.getByText('newPasswordTitle')).toBeTruthy();
    expect(resetDoneFor(TOKEN)).toBeNull();
    expect(pendingResetEmail()).toBe('alex@example.com');
  });
});
