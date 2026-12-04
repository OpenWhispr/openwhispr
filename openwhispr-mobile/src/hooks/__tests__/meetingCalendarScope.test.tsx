import { act, renderHook } from '@testing-library/react-native';
import { useTodaysMeetings } from '../useTodaysMeetings';
import { useOpenMeetingNote } from '../useOpenMeetingNote';

let mockUserId = 'first';
const mockAccount = { id: 1, ownerUserId: 'first', status: 'connected' };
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
