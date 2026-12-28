const mockDeleteAccountApi = jest.fn();
const mockSignOutApi = jest.fn();
const mockClearProviderCredentials = jest.fn();
const mockClearCalendars = jest.fn();
jest.mock('@/services/calendar/GoogleCalendarService', () => ({
  clearOwnedGoogleCalendars: (id: string) => mockClearCalendars(id),
}));

jest.mock('@/lib/authClient', () => ({
  getStoredSession: jest.fn(),
  clearSession: jest.fn(),
  signInWithEmail: jest.fn(),
  signUpWithEmail: jest.fn(),
  signOut: (...args: unknown[]) => mockSignOutApi(...args),
  signInWithGoogle: jest.fn(),
  signInWithApple: jest.fn(),
  signInWithMicrosoft: jest.fn(),
  signInAnonymously: jest.fn(),
  deleteAccount: (...args: unknown[]) => mockDeleteAccountApi(...args),
  getSession: jest.fn(),
  initAuthenticatedUser: jest.fn(),
}));
jest.mock('@/lib/sentry', () => ({
  Sentry: { captureMessage: jest.fn(), captureException: jest.fn() },
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: { getState: () => ({ reset: jest.fn(), load: jest.fn() }) },
}));
jest.mock('@/services/agent/AgentComposerService', () => ({ clearAllSessions: jest.fn() }));
const mockClearChatHistory = jest.fn();
const mockStopChatTurn = jest.fn();
const mockClearSharedCallImports = jest.fn();
const mockClearKeyboardDirectOutbox = jest.fn();
const mockConsumePendingSharedImportId = jest.fn();
jest.mock('@/lib/chat/chatHistory', () => ({
  clearChatHistory: (...args: unknown[]) => mockClearChatHistory(...args),
  stopChatTurn: (...args: unknown[]) => mockStopChatTurn(...args),
}));
jest.mock('@/lib/sharedCallImport', () => ({
  clearSharedCallImports: (...args: unknown[]) => mockClearSharedCallImports(...args),
}));
jest.mock('@/lib/keyboardDirectOutbox', () => ({
  clearKeyboardDirectOutbox: (...args: unknown[]) => mockClearKeyboardDirectOutbox(...args),
}));
jest.mock('@/lib/sharedCallImportLink', () => ({
  consumePendingSharedImportId: (...args: unknown[]) => mockConsumePendingSharedImportId(...args),
}));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  clearProviderCredentials: (...args: unknown[]) => mockClearProviderCredentials(...args),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

import { useAuthStore } from '@/store/useAuthStore';

const member = {
  id: 'member',
  email: 'member@example.com',
  emailVerified: true,
  isAnonymous: false,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockClearProviderCredentials.mockResolvedValue(undefined);
  mockClearSharedCallImports.mockResolvedValue(undefined);
  mockClearKeyboardDirectOutbox.mockResolvedValue(undefined);
  mockConsumePendingSharedImportId.mockReturnValue(null);
  mockDeleteAccountApi.mockResolvedValue(undefined);
  useAuthStore.setState({
    user: member,
    sessionCookie: 'fixture-session',
    isGuest: false,
    isInitialized: true,
    isLoading: false,
    error: null,
  });
});

it('erases provider keys once the account is deleted', async () => {
  await useAuthStore.getState().deleteAccount();
  expect(mockClearCalendars).toHaveBeenCalledWith(member.id);
  expect(mockClearProviderCredentials).toHaveBeenCalledTimes(1);
  expect(mockDeleteAccountApi.mock.invocationCallOrder[0]).toBeLessThan(
    mockClearProviderCredentials.mock.invocationCallOrder[0],
  );
  expect(useAuthStore.getState().user).toBeNull();
});

it('keeps provider keys when the account could not be deleted', async () => {
  mockDeleteAccountApi.mockRejectedValue(new Error('Network request failed'));
  await expect(useAuthStore.getState().deleteAccount()).rejects.toThrow('Network request failed');
  expect(mockClearCalendars).not.toHaveBeenCalled();
  expect(mockClearProviderCredentials).not.toHaveBeenCalled();
  expect(useAuthStore.getState()).toMatchObject({
    user: member,
    isLoading: false,
    error: 'Network request failed',
  });
});

it('finishes a completed deletion even if the keys cannot be erased', async () => {
  mockClearProviderCredentials.mockRejectedValue(new Error('Unable to clear provider credentials'));
  await useAuthStore.getState().deleteAccount();
  expect(useAuthStore.getState()).toMatchObject({ user: null, isLoading: false, error: null });
});

it('keeps provider keys when the user only signs out', async () => {
  await useAuthStore.getState().signOut();
  expect(mockClearProviderCredentials).not.toHaveBeenCalled();
});

it('clears local chat history on sign-out and on account deletion', async () => {
  await useAuthStore.getState().signOut();
  expect(mockClearChatHistory).toHaveBeenCalledTimes(1);

  useAuthStore.setState({ user: member, sessionCookie: 'fixture-session' });
  await useAuthStore.getState().deleteAccount();
  expect(mockClearChatHistory).toHaveBeenCalledTimes(2);
});

it('keeps local chats when a guest or anonymous session signs out, as it keeps their notes', async () => {
  useAuthStore.setState({ user: { ...member, id: 'anon', isAnonymous: true } });
  await useAuthStore.getState().signOut();

  useAuthStore.setState({ user: null, sessionCookie: null, isGuest: true });
  await useAuthStore.getState().signOut();

  expect(mockClearChatHistory).not.toHaveBeenCalled();
  // The turn that was running still stops, so its answer isn't saved after the session has gone.
  expect(mockStopChatTurn).toHaveBeenCalledTimes(2);
});

it('clears an anonymous session’s chats when its account is deleted', async () => {
  useAuthStore.setState({ user: { ...member, id: 'anon', isAnonymous: true } });
  await useAuthStore.getState().deleteAccount();
  expect(mockClearChatHistory).toHaveBeenCalledTimes(1);
});

it('finishes signing out when the chat history cannot be cleared', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockClearChatHistory.mockImplementationOnce(() => {
    throw new Error('Cannot find module');
  });
  await expect(useAuthStore.getState().signOut()).resolves.toBeUndefined();
  expect(useAuthStore.getState()).toMatchObject({ user: null, isLoading: false });
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});

it('clears staged shared call imports and pending import id on sign-out and account deletion', async () => {
  await useAuthStore.getState().signOut();
  expect(mockConsumePendingSharedImportId).toHaveBeenCalledTimes(1);
  expect(mockClearSharedCallImports).toHaveBeenCalledTimes(1);

  useAuthStore.setState({ user: member, sessionCookie: 'fixture-session' });
  await useAuthStore.getState().deleteAccount();
  expect(mockConsumePendingSharedImportId).toHaveBeenCalledTimes(2);
  expect(mockClearSharedCallImports).toHaveBeenCalledTimes(2);
  expect(mockDeleteAccountApi.mock.invocationCallOrder[0]).toBeLessThan(
    mockClearSharedCallImports.mock.invocationCallOrder[1],
  );
});

it('keeps staged shared call imports when deleteAccount fails', async () => {
  mockDeleteAccountApi.mockRejectedValue(new Error('Network request failed'));
  await expect(useAuthStore.getState().deleteAccount()).rejects.toThrow('Network request failed');
  expect(mockConsumePendingSharedImportId).not.toHaveBeenCalled();
  expect(mockClearSharedCallImports).not.toHaveBeenCalled();
  expect(mockClearKeyboardDirectOutbox).not.toHaveBeenCalled();
});

it('clears the keyboard direct outbox after account deletion succeeds', async () => {
  await useAuthStore.getState().deleteAccount();
  expect(mockClearKeyboardDirectOutbox).toHaveBeenCalledTimes(1);
  expect(mockDeleteAccountApi.mock.invocationCallOrder[0]).toBeLessThan(
    mockClearKeyboardDirectOutbox.mock.invocationCallOrder[0],
  );
});
