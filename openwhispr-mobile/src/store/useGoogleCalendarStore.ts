import { create } from 'zustand';
import { useAuthStore } from './useAuthStore';
import { calendarRepository, resetCalendarRepository } from '@/data/calendarRepository';
import type { GoogleCalendar, GoogleCalendarAccount } from '@/data/calendarTypes';
import {
  connectGoogleCalendarAccount,
  disconnectGoogleCalendarAccount,
  refreshGoogleCalendarAccount,
} from '@/services/calendar/GoogleCalendarService';
import {
  CalendarConnectionChangedError,
  syncSelectedGoogleCalendarEventWindow,
} from '@/services/calendar/googleCalendarSync';
import type { ExchangeGoogleCalendarCodeInput } from '@/services/calendar/googleCalendarAuth';
import { calendarOwnerUserId } from '@/lib/calendar/calendarAccountStatus';
import { getErrorMessage } from '@/lib/utils';

type AccountFlagMap = Record<number, boolean>;

type CalendarSnapshot = {
  accounts: GoogleCalendarAccount[];
  calendarsByAccountId: Record<number, GoogleCalendar[]>;
};

interface GoogleCalendarState extends CalendarSnapshot {
  accountRevision: number;
  isLoading: boolean;
  isConnecting: boolean;
  isAuthSessionActive: boolean;
  refreshingAccountIds: AccountFlagMap;
  disconnectingAccountIds: AccountFlagMap;
  togglingCalendarIds: AccountFlagMap;
  error: string | null;

  load: () => Promise<void>;
  connect: (input: ExchangeGoogleCalendarCodeInput) => Promise<GoogleCalendarAccount>;
  refresh: (accountId: number) => Promise<void>;
  disconnect: (accountId: number) => Promise<void>;
  setCalendarSelected: (
    accountId: number,
    calendarLocalId: number,
    selected: boolean,
  ) => Promise<void>;
  setAuthSessionActive: (active: boolean) => void;
  clearError: () => void;
}

const readSnapshot = (): CalendarSnapshot => {
  const accounts = calendarRepository.getAccounts();
  const calendarsByAccountId: Record<number, GoogleCalendar[]> = {};
  for (const account of accounts) {
    calendarsByAccountId[account.id] = calendarRepository.getCalendars(account.id);
  }
  return { accounts, calendarsByAccountId };
};

const flag = (state: AccountFlagMap, id: number, value: boolean): AccountFlagMap => ({
  ...state,
  [id]: value,
});

export const useGoogleCalendarStore = create<GoogleCalendarState>((set) => ({
  accountRevision: 0,
  accounts: [],
  calendarsByAccountId: {},
  isLoading: false,
  isConnecting: false,
  isAuthSessionActive: false,
  refreshingAccountIds: {},
  disconnectingAccountIds: {},
  togglingCalendarIds: {},
  error: null,

  load: async () => {
    set({ isLoading: true, error: null });
    try {
      set({ ...readSnapshot(), isLoading: false });
    } catch (error) {
      set({ isLoading: false, error: getErrorMessage(error, 'Failed to load Google Calendar') });
    }
  },

  connect: (input) =>
    updateCalendar(
      () => connectGoogleCalendarAccount(input),
      (_, active) => ({ isConnecting: active }),
      'Failed to connect Google Calendar',
    ),

  refresh: (accountId) =>
    updateCalendar(
      () => refreshGoogleCalendarAccount(accountId),
      (state, active) => ({
        refreshingAccountIds: flag(state.refreshingAccountIds, accountId, active),
      }),
      'Failed to refresh Google Calendar',
    ),

  disconnect: (accountId) =>
    updateCalendar(
      () => disconnectGoogleCalendarAccount(accountId),
      (state, active) => ({
        disconnectingAccountIds: flag(state.disconnectingAccountIds, accountId, active),
      }),
      'Failed to disconnect Google Calendar',
    ),

  setCalendarSelected: (accountId, calendarLocalId, selected) =>
    updateCalendar(
      async () => {
        calendarRepository.setCalendarSelected(calendarLocalId, selected);
        if (selected) {
          try {
            await syncSelectedGoogleCalendarEventWindow(accountId);
          } catch (error) {
            if (!(error instanceof CalendarConnectionChangedError)) throw error;
          }
        }
      },
      (state, active) => ({
        togglingCalendarIds: flag(state.togglingCalendarIds, calendarLocalId, active),
      }),
      'Failed to update Google Calendar selection',
    ),

  setAuthSessionActive: (active) => set({ isAuthSessionActive: active }),
  clearError: () => set({ error: null }),
}));

// Keep results and errors from crossing even a sign-out followed by a sign-in as the same user.
async function updateCalendar<T>(
  operation: () => Promise<T>,
  busy: (state: GoogleCalendarState, active: boolean) => Partial<GoogleCalendarState>,
  failureMessage: string,
): Promise<T> {
  const { getState, setState } = useGoogleCalendarStore;
  const revision = getState().accountRevision;
  const finish = (error: string | null): void => {
    if (getState().accountRevision !== revision) throw new Error('Calendar account changed.');
    let snapshot: CalendarSnapshot | null = null;
    try {
      snapshot = readSnapshot();
    } catch (snapshotError) {
      setState((state) => ({ ...busy(state, false), error }));
      throw snapshotError;
    }
    setState((state) => ({ ...busy(state, false), ...snapshot, error }));
  };
  setState((state) => ({ ...busy(state, true), error: null }));
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    finish(getErrorMessage(error, failureMessage));
    throw error;
  }
  finish(null);
  return result;
}

let ownerId: string | null | undefined;

// Registered before auth initialization. Clear the in-memory view synchronously even if the next
// owner's calendar read fails. The repository keeps each owner's rows separately.
export function startCalendarAccountObserver(): () => void {
  const observe = (): void => {
    const id = calendarOwnerUserId(useAuthStore.getState().user);
    if (id === ownerId) return;
    ownerId = id;
    resetCalendarRepository();
    useGoogleCalendarStore.setState((state) => ({
      ...useGoogleCalendarStore.getInitialState(),
      accountRevision: state.accountRevision + 1,
    }));
  };
  observe();
  const unsubscribe = useAuthStore.subscribe(observe);
  return () => {
    unsubscribe();
    ownerId = undefined;
  };
}
