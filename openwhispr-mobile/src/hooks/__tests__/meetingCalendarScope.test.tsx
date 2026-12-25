import { act, renderHook } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import { useTodaysMeetings } from '../useTodaysMeetings';
import { useOpenMeetingNote } from '../useOpenMeetingNote';

let mockUserId = 'first';
const mockAccount = {
  id: 1,
  ownerUserId: 'first',
  status: 'connected',
  lastSyncAt: null as string | null,
};
const mockRefresh = jest.fn(async () => {});
const mockCreate = jest.fn(() => ({ id: 5 }));
const mockPush = jest.fn();
const mockCalendars = {
  accounts: [mockAccount],
  load: async () => {},
  refresh: mockRefresh,
  refreshingAccountIds: {},
};
const mockNotes = { notes: [], createCalendarMeetingNote: mockCreate };
const mockEvent = {
  googleCalendarId: 'primary',
  googleEventId: '1',
  accountId: 1,
  startAt: new Date(Date.now() - 60_000).toISOString(),
  endAt: new Date(Date.now() + 60_000).toISOString(),
};

jest.mock('@/store/useAuthStore', () => {
  const getState = () => ({ user: { id: mockUserId } });
  return {
    useAuthStore: Object.assign((select: (state: unknown) => unknown) => select(getState()), {
      getState,
    }),
  };
});
jest.mock('@/store/useGoogleCalendarStore', () => ({
  useGoogleCalendarStore: Object.assign(
    (select: (state: unknown) => unknown) => select(mockCalendars),
    { getState: () => mockCalendars },
  ),
}));
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: (select: (state: unknown) => unknown) => select(mockNotes),
}));
jest.mock('@/data', () => ({ notesRepository: { getCalendarLinkedNotes: () => [] } }));
jest.mock('@/data/calendarRepository', () => ({
  calendarRepository: {
    getAccounts: () => mockCalendars.accounts,
    getSelectedCalendars: () => [],
    getUpcomingEvents: () => [mockEvent],
  },
}));
jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('expo-router', () => ({
  router: { push: (route: string) => mockPush(route) },
  useFocusEffect: (fn: () => void) => require('react').useEffect(fn, [fn]),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockUserId = 'first';
  mockCalendars.accounts = [mockAccount];
});

it('ignores a stale account snapshot, pending refresh and tap across a switch', async () => {
  const { result, rerender } = renderHook(() => ({
    today: useTodaysMeetings(),
    open: useOpenMeetingNote(),
  }));
  const { today, open } = result.current;
  expect(today.meetings).toHaveLength(1);
  mockUserId = 'second';
  rerender({});
  await act(async () => open(today.meetings[0]));
  expect(result.current.today.connected).toBe(false);
  expect(result.current.today.meetings).toEqual([]);
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
});

it('keeps cached meetings after a failed refresh and retries on focus and foreground', async () => {
  let foreground!: () => void;
  jest.spyOn(AppState, 'addEventListener').mockImplementationOnce((_type, handler) => {
    foreground = () => (handler as (state: AppStateStatus) => void)('active');
    return { remove: jest.fn() };
  });
  const lastSyncAt = new Date().toISOString();
  mockCalendars.accounts = [{ ...mockAccount, status: 'error', lastSyncAt }];
  mockRefresh.mockRejectedValueOnce(new Error('offline'));
  const { result, rerender } = renderHook(() => useTodaysMeetings());
  await act(async () => {});
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(result.current.issue).toBe('error');
  expect(result.current.meetings[0].event).toBe(mockEvent);
  await act(async () => foreground());
  expect(mockRefresh).toHaveBeenCalledTimes(2);
  mockCalendars.accounts = [{ ...mockAccount, lastSyncAt }];
  rerender({});
  expect(result.current.issue).toBeNull();
  await act(async () => foreground());
  expect(mockRefresh).toHaveBeenCalledTimes(2);
});

it('does not automatically retry or open a cached meeting after access is revoked', async () => {
  const { result, rerender } = renderHook(() => ({
    today: useTodaysMeetings(),
    open: useOpenMeetingNote(),
  }));
  const meeting = result.current.today.meetings[0];
  mockCalendars.accounts = [{ ...mockAccount, status: 'needs_reconnect' }];
  rerender({});
  await act(async () => result.current.open(meeting));
  expect(result.current.today.issue).toBe('needs_reconnect');
  expect(result.current.today.meetings).toEqual([]);
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
});
