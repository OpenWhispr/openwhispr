import { create } from 'zustand';
import { calendarRepository } from '@/data/calendarRepository';
import type { GoogleCalendar, GoogleCalendarAccount } from '@/data/calendarTypes';
import {
  connectGoogleCalendarAccount,
  disconnectGoogleCalendarAccount,
  refreshGoogleCalendarAccount,
} from '@/services/calendar/GoogleCalendarService';
import { syncSelectedGoogleCalendarEventWindow } from '@/services/calendar/googleCalendarSync';
import type { ExchangeGoogleCalendarCodeInput } from '@/services/calendar/googleCalendarAuth';
import {
  bumpGoogleCalendarGeneration,
  getGoogleCalendarGeneration,
  isGoogleCalendarGenerationCurrent,
} from '@/services/calendar/googleCalendarAccountGeneration';
import { getErrorMessage } from '@/lib/utils';

type AccountFlagMap = Record<number, boolean>;

type CalendarSnapshot = {
  accounts: GoogleCalendarAccount[];
  calendarsByAccountId: Record<number, GoogleCalendar[]>;
};

interface GoogleCalendarState extends CalendarSnapshot {
  isLoading: boolean;
  isConnecting: boolean;
  isAuthSessionActive: boolean;
  refreshingAccountIds: AccountFlagMap;
  disconnectingAccountIds: AccountFlagMap;
  togglingCalendarIds: AccountFlagMap;
  error: string | null;

  load: () => Promise<void>;
  connect: (input: ExchangeGoogleCalendarCodeInput) => Promise<GoogleCalendarAccount | null>;
  refresh: (accountId: number) => Promise<void>;
  disconnect: (accountId: number) => Promise<void>;
  setCalendarSelected: (
    accountId: number,
    calendarLocalId: number,
    selected: boolean,
  ) => Promise<void>;
  setAuthSessionActive: (active: boolean) => void;
  clearError: () => void;
  reset: () => void;
}

const initialState = () => ({
  accounts: [] as GoogleCalendarAccount[],
  calendarsByAccountId: {} as Record<number, GoogleCalendar[]>,
  isLoading: false,
  isConnecting: false,
  isAuthSessionActive: false,
  refreshingAccountIds: {} as AccountFlagMap,
  disconnectingAccountIds: {} as AccountFlagMap,
  togglingCalendarIds: {} as AccountFlagMap,
  error: null as string | null,
});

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
  ...initialState(),

  load: async () => {
    set({ isLoading: true, error: null });
    try {
      set({ ...readSnapshot(), isLoading: false });
    } catch (error) {
      set({ isLoading: false, error: getErrorMessage(error, 'Failed to load Google Calendar') });
    }
  },

  connect: async (input) => {
    const startedAt = getGoogleCalendarGeneration();
    set({ isConnecting: true, error: null });
    try {
      const account = await connectGoogleCalendarAccount(input);
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return null;
      set({ ...readSnapshot(), isConnecting: false });
      return account;
    } catch (error) {
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return null;
      set({
        ...readSnapshot(),
        isConnecting: false,
        error: getErrorMessage(error, 'Failed to connect Google Calendar'),
      });
      throw error;
    }
  },

  refresh: async (accountId) => {
    const startedAt = getGoogleCalendarGeneration();
    set((state) => ({
      refreshingAccountIds: flag(state.refreshingAccountIds, accountId, true),
      error: null,
    }));
    try {
      await refreshGoogleCalendarAccount(accountId);
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return;
      set((state) => ({
        ...readSnapshot(),
        refreshingAccountIds: flag(state.refreshingAccountIds, accountId, false),
      }));
    } catch (error) {
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return;
      set((state) => ({
        ...readSnapshot(),
        refreshingAccountIds: flag(state.refreshingAccountIds, accountId, false),
        error: getErrorMessage(error, 'Failed to refresh Google Calendar'),
      }));
      throw error;
    }
  },

  disconnect: async (accountId) => {
    const startedAt = getGoogleCalendarGeneration();
    set((state) => ({
      disconnectingAccountIds: flag(state.disconnectingAccountIds, accountId, true),
      error: null,
    }));
    try {
      await disconnectGoogleCalendarAccount(accountId);
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return;
      set((state) => ({
        ...readSnapshot(),
        disconnectingAccountIds: flag(state.disconnectingAccountIds, accountId, false),
      }));
    } catch (error) {
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return;
      set((state) => ({
        ...readSnapshot(),
        disconnectingAccountIds: flag(state.disconnectingAccountIds, accountId, false),
        error: getErrorMessage(error, 'Failed to disconnect Google Calendar'),
      }));
      throw error;
    }
  },

  setCalendarSelected: async (accountId, calendarLocalId, selected) => {
    const startedAt = getGoogleCalendarGeneration();
    set((state) => ({
      togglingCalendarIds: flag(state.togglingCalendarIds, calendarLocalId, true),
      error: null,
    }));
    try {
      calendarRepository.setCalendarSelected(calendarLocalId, selected);
      if (selected) {
        await syncSelectedGoogleCalendarEventWindow(accountId);
      }
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return;
      set((state) => ({
        ...readSnapshot(),
        togglingCalendarIds: flag(state.togglingCalendarIds, calendarLocalId, false),
      }));
    } catch (error) {
      if (!isGoogleCalendarGenerationCurrent(startedAt)) return;
      set((state) => ({
        ...readSnapshot(),
        togglingCalendarIds: flag(state.togglingCalendarIds, calendarLocalId, false),
        error: getErrorMessage(error, 'Failed to update Google Calendar selection'),
      }));
      throw error;
    }
  },

  setAuthSessionActive: (active) => set({ isAuthSessionActive: active }),
  clearError: () => set({ error: null }),
  reset: () => {
    bumpGoogleCalendarGeneration();
    set(initialState());
  },
}));
