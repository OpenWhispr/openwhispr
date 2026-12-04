import { act, renderHook } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { useGoogleCalendarConnect } from '../useGoogleCalendarConnect';

const mockSession = { user: { id: 'first' } };
const mockCalendar = {
  accountRevision: 0,
  isAuthSessionActive: false,
  connect: jest.fn(),
  setAuthSessionActive: jest.fn(),
};
const mockPrompt = jest.fn();
const mockHaptics = jest.fn();
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: Object.assign((select: (state: unknown) => unknown) => select(mockSession), {
    getState: () => mockSession,
  }),
}));
jest.mock('@/store/useGoogleCalendarStore', () => ({
  useGoogleCalendarStore: Object.assign(
    (select: (state: unknown) => unknown) => select(mockCalendar),
    { getState: () => mockCalendar },
  ),
}));
jest.mock('@/services/calendar/googleCalendarConfig', () => ({
  GOOGLE_AUTH_DISCOVERY: {},
  getGoogleCalendarClientId: () => 'client',
}));
jest.mock('@/services/calendar/googleCalendarAuth', () => ({
  buildGoogleCalendarAuthRequest: () => ({ promptAsync: mockPrompt, codeVerifier: 'verifier' }),
}));
jest.mock('@/lib/utils', () => ({ safeHaptics: () => mockHaptics() }));
jest.mock('@/services/calendar/googleCalendarTelemetry', () => ({
  captureGoogleCalendarException: jest.fn(),
}));
jest.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => {} }));

function switchAccount(): void {
  mockSession.user = { id: 'second' };
  mockCalendar.accountRevision += 1;
}

const success = { type: 'success', params: { code: 'auth-code' } };

beforeEach(() => {
  jest.clearAllMocks();
  mockSession.user = { id: 'first' };
  mockPrompt.mockResolvedValue(success);
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it('does not launch an old connect callback after an account switch', async () => {
  const { result } = renderHook(() => useGoogleCalendarConnect());
  switchAccount();
  expect(await result.current.connect()).toBe(false);
  expect(mockPrompt).not.toHaveBeenCalled();
});

it.each(['prompt', 'exchange'])('ignores a switch during %s', async (step) => {
  const { result } = renderHook(() => useGoogleCalendarConnect());
  (step === 'prompt' ? mockPrompt : mockCalendar.connect).mockImplementationOnce(async () => {
    switchAccount();
    return success;
  });
  await act(async () => {
    expect(await result.current.connect()).toBe(false);
  });
  expect(mockCalendar.connect).toHaveBeenCalledTimes(step === 'prompt' ? 0 : 1);
  expect(mockCalendar.setAuthSessionActive).not.toHaveBeenCalledWith(false);
  expect(mockHaptics).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalled();
});

it('finishes normally when the account stays current', async () => {
  const { result } = renderHook(() => useGoogleCalendarConnect());
  expect(await result.current.connect()).toBe(true);
  expect(mockCalendar.setAuthSessionActive).toHaveBeenLastCalledWith(false);
  expect(mockHaptics).toHaveBeenCalled();
});

it('blocks anonymous sessions from connecting Google Calendar', async () => {
  (mockSession as { user: { id: string; isAnonymous?: boolean } | null }).user = {
    id: 'anon-1',
    isAnonymous: true,
  };
  const { result } = renderHook(() => useGoogleCalendarConnect());
  expect(await result.current.connect()).toBe(false);
  expect(mockPrompt).not.toHaveBeenCalled();
  expect(Alert.alert).toHaveBeenCalledWith(
    'Sign in required',
    'Sign in to connect Google Calendar.',
  );
});
