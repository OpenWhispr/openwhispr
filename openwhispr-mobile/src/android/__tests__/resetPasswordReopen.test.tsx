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

  it('follows the sign-in when the screen reopens before it finishes', async () => {
    rememberResetEmail('alex@example.com');
    let finish: () => void = () => {};
    mockAuth.signIn.mockImplementation(
      (email: string) =>
        new Promise<void>((resolve) => {
          finish = () => {
            signInAs(email);
            resolve();
          };
        }),
    );
    const first = renderScreen();
    fireEvent.changeText(screen.getByPlaceholderText('newPasswordField'), 'a-new-password');
    await act(async () => {
      fireEvent.press(screen.getByText('savePassword'));
    });
    first.unmount();

    renderScreen();
    expect(screen.getByText('passwordUpdatedTitle')).toBeTruthy();
    expect(screen.getByText('passwordUpdatedSignIn')).toBeTruthy();
    await act(async () => finish());
    expect(screen.getByText('passwordUpdatedBody')).toBeTruthy();
    expect(screen.getByText('continue')).toBeTruthy();
  });

  it('says to sign in when the new password could not sign this phone in', async () => {
    rememberResetEmail('alex@example.com');
    mockAuth.signIn.mockRejectedValue(new Error('offline'));
    renderScreen();
    await savePassword();
    expect(screen.getByText('passwordUpdatedSignIn')).toBeTruthy();
    expect(resetDoneFor(TOKEN)).toEqual({ signedIn: false, email: 'alex@example.com' });
  });

  it('says to sign in when the link was asked for on another device', async () => {
    renderScreen();
    await savePassword();
    expect(mockAuth.signIn).not.toHaveBeenCalled();
    expect(screen.getByText('passwordUpdatedSignIn')).toBeTruthy();
  });

  it('still shows the form for a different link, or once the link has lapsed', async () => {
    renderScreen();
    await savePassword();
    renderScreen('another-token');
    expect(screen.getByText('newPasswordTitle')).toBeTruthy();
    expect(resetDoneFor(TOKEN, Date.now() + 61 * 60 * 1000)).toBeNull();
  });

  it('keeps the form when the save failed', async () => {
    rememberResetEmail('alex@example.com');
    mockReset.mockResolvedValue({ status: 400, code: 'INVALID_TOKEN' });
    renderScreen();
    await savePassword();
    expect(resetDoneFor(TOKEN)).toBeNull();
    expect(pendingResetEmail()).toBe('alex@example.com');
  });
});
