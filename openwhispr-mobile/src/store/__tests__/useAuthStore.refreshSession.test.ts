const mockGetSession = jest.fn();
const mockGetStoredSession = jest.fn();

jest.mock('@/lib/authClient', () => ({
  getStoredSession: (...args: unknown[]) => mockGetStoredSession(...args),
  clearSession: jest.fn(),
  signInWithEmail: jest.fn(),
  signUpWithEmail: jest.fn(),
  signOut: jest.fn(),
  signInWithGoogle: jest.fn(),
  signInWithApple: jest.fn(),
  signInWithMicrosoft: jest.fn(),
  signInAnonymously: jest.fn(),
  deleteAccount: jest.fn(),
  getSession: (...args: unknown[]) => mockGetSession(...args),
  initAuthenticatedUser: jest.fn(),
}));
jest.mock('@/lib/sentry', () => ({
  Sentry: { captureMessage: jest.fn(), captureException: jest.fn() },
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: { getState: () => ({ reset: jest.fn(), load: jest.fn() }) },
}));
jest.mock('@/services/agent/AgentComposerService', () => ({ clearAllSessions: jest.fn() }));
jest.mock('@/lib/chat/chatHistory', () => ({
  clearChatHistory: jest.fn(),
  stopChatTurn: jest.fn(),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

import type { AuthUser } from '@/lib/authClient';
import { useAuthStore } from '@/store/useAuthStore';

const unverifiedUser: AuthUser = {
  id: 'user-1',
  email: 'sam@example.com',
  name: 'Sam',
  emailVerified: false,
  isAnonymous: false,
};

const verifiedUser: AuthUser = {
  ...unverifiedUser,
  emailVerified: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(() => {
  jest.clearAllMocks();
  useAuthStore.setState({
    user: unverifiedUser,
    sessionCookie: 'cookie-1',
    isGuest: false,
    isLoading: false,
    loadingProvider: null,
    isInitialized: true,
    error: null,
  });
});

describe('useAuthStore.refreshSession', () => {
  it('bypasses cookie cache and updates emailVerified when the server returns fresh user data', async () => {
    mockGetSession.mockResolvedValueOnce(verifiedUser);
    mockGetStoredSession.mockResolvedValueOnce('cookie-2');

    await useAuthStore.getState().refreshSession();

    expect(mockGetSession).toHaveBeenCalledWith({ disableCookieCache: true });
    expect(useAuthStore.getState().user).toEqual(verifiedUser);
    expect(useAuthStore.getState().sessionCookie).toBe('cookie-2');
  });

  it('preserves existing sessionCookie when getStoredSession returns null', async () => {
    mockGetSession.mockResolvedValueOnce(verifiedUser);
    mockGetStoredSession.mockResolvedValueOnce(null);

    await useAuthStore.getState().refreshSession();

    expect(useAuthStore.getState().user).toEqual(verifiedUser);
    expect(useAuthStore.getState().sessionCookie).toBe('cookie-1');
  });

  it('keeps user reference unchanged when nothing changed', async () => {
    mockGetSession.mockResolvedValueOnce({ ...unverifiedUser });
    mockGetStoredSession.mockResolvedValueOnce('cookie-1');
    const previousUser = useAuthStore.getState().user;

    await useAuthStore.getState().refreshSession();

    expect(useAuthStore.getState().user).toBe(previousUser);
  });

  it('no-ops when signed out or loading, and preserves state on transient errors or null session', async () => {
    useAuthStore.setState({ user: null, sessionCookie: null });
    await useAuthStore.getState().refreshSession();
    expect(mockGetSession).not.toHaveBeenCalled();

    useAuthStore.setState({ user: unverifiedUser, sessionCookie: 'cookie-1', isLoading: true });
    await useAuthStore.getState().refreshSession();
    expect(mockGetSession).not.toHaveBeenCalled();

    useAuthStore.setState({ isLoading: false });
    mockGetSession.mockRejectedValueOnce(new Error('offline'));
    await useAuthStore.getState().refreshSession();
    expect(useAuthStore.getState().user).toEqual(unverifiedUser);

    mockGetSession.mockResolvedValueOnce(null);
    await useAuthStore.getState().refreshSession();
    expect(useAuthStore.getState().user).toEqual(unverifiedUser);
  });

  it('ignores response belonging to a different user id', async () => {
    mockGetSession.mockResolvedValueOnce({ ...verifiedUser, id: 'other-user' });

    await useAuthStore.getState().refreshSession();

    expect(useAuthStore.getState().user).toEqual(unverifiedUser);
    expect(mockGetStoredSession).not.toHaveBeenCalled();
  });

  it('ignores stale refresh if user signs out or switches accounts mid-flight', async () => {
    const sessionReq = deferred<AuthUser | null>();
    mockGetSession.mockReturnValueOnce(sessionReq.promise);

    const pending = useAuthStore.getState().refreshSession();
    useAuthStore.setState({ user: null, sessionCookie: null });
    sessionReq.resolve(verifiedUser);
    await pending;

    expect(useAuthStore.getState().user).toBeNull();
    expect(mockGetStoredSession).not.toHaveBeenCalled();

    // Also guard after the second await (getStoredSession).
    useAuthStore.setState({ user: unverifiedUser, sessionCookie: 'cookie-1' });
    mockGetSession.mockResolvedValueOnce(verifiedUser);
    const cookieReq = deferred<string | null>();
    mockGetStoredSession.mockReturnValueOnce(cookieReq.promise);

    const pending2 = useAuthStore.getState().refreshSession();
    await Promise.resolve();
    useAuthStore.setState({ sessionCookie: 'newer-cookie' });
    cookieReq.resolve('stale-cookie');
    await pending2;

    expect(useAuthStore.getState().user).toEqual(unverifiedUser);
    expect(useAuthStore.getState().sessionCookie).toBe('newer-cookie');
  });

  it('deduplicates concurrent refreshSession calls', async () => {
    const sessionReq = deferred<AuthUser | null>();
    mockGetSession.mockReturnValueOnce(sessionReq.promise);
    mockGetStoredSession.mockResolvedValueOnce('cookie-1');

    const first = useAuthStore.getState().refreshSession();
    const second = useAuthStore.getState().refreshSession();
    expect(mockGetSession).toHaveBeenCalledTimes(1);

    sessionReq.resolve(verifiedUser);
    await Promise.all([first, second]);
    expect(useAuthStore.getState().user).toEqual(verifiedUser);
  });
});
