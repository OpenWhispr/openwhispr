import { useCallback, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { calendarRepository } from '@/data/calendarRepository';
import { notesRepository } from '@/data';
import type { GoogleCalendarAccount, GoogleCalendarEvent } from '@/data/calendarTypes';
import { useAuthStore } from '@/store/useAuthStore';
import {
  calendarIssue,
  calendarOwnerUserId,
  canUseCalendar,
  type CalendarIssue,
} from '@/lib/calendar/calendarAccountStatus';
import {
  createMeetingNoteFinder,
  getTodaysCalendarEvents,
  getTodaysMeetings,
} from '@/lib/calendar/upcomingMeetings';
import { parseNoteTimestamp } from '@/lib/parseNoteTimestamp';
import { Sentry } from '@/lib/sentry';
import { useGoogleCalendarStore } from '@/store/useGoogleCalendarStore';
import { useNotesStore } from '@/store/useNotesStore';

export type TodaysMeeting = {
  event: GoogleCalendarEvent;
  account: GoogleCalendarAccount | undefined;
  /** The note already taken for this meeting, if there is one. */
  noteId: number | null;
};

// Events are pulled when a calendar is connected or refreshed. Notes asks again once they're
// this old, so a meeting added in Google during the day still shows up.
const STALE_SYNC_MS = 15 * 60 * 1000;
// Starting times ("In 12 min") and which meetings are over move with the clock.
const TICK_MS = 30 * 1000;

function isStale(account: GoogleCalendarAccount, now: number): boolean {
  // The calendar list may have synced just before the event window failed.
  if (account.status === 'error' || !account.lastSyncAt) return true;
  const synced = parseNoteTimestamp(account.lastSyncAt).getTime();
  return !Number.isFinite(synced) || now - synced > STALE_SYNC_MS;
}

/**
 * Today's remaining meetings for Coming up, the one to show first leading, each with the note
 * already taken for it. `connected`
 * is whether any Google Calendar is connected at all, so the section knows whether to show.
 */
export function useTodaysMeetings(): {
  connected: boolean;
  issue: CalendarIssue;
  meetings: TodaysMeeting[];
  now: Date;
} {
  const userId = useAuthStore((state) => calendarOwnerUserId(state.user));
  const storedAccounts = useGoogleCalendarStore((state) => state.accounts);
  const accounts = useMemo(
    () => storedAccounts.filter((account) => !!userId && account.ownerUserId === userId),
    [storedAccounts, userId],
  );
  const load = useGoogleCalendarStore((state) => state.load);
  const refresh = useGoogleCalendarStore((state) => state.refresh);
  // Notes change when a meeting note is made or deleted, which moves the has-note marker.
  const notes = useNotesStore((state) => state.notes);
  const [now, setNow] = useState(() => new Date());

  const refreshStale = useCallback(() => {
    const current = useGoogleCalendarStore.getState();
    if (!userId || userId !== calendarOwnerUserId(useAuthStore.getState().user)) return;
    const at = Date.now();
    for (const account of current.accounts) {
      if (account.ownerUserId !== userId) continue;
      if (!canUseCalendar(account) || current.refreshingAccountIds[account.id]) continue;
      if (isStale(account, at)) refresh(account.id).catch(() => undefined);
    }
  }, [refresh, userId]);

  useFocusEffect(
    useCallback(() => {
      setNow(new Date());
      load()
        .then(refreshStale)
        .catch(() => undefined);
      const timer = setInterval(() => setNow(new Date()), TICK_MS);
      // Ignore pure inactive -> active flickers (Control Center, Face ID) while still catching
      // iOS background -> inactive -> active foreground returns.
      let wasBackground = AppState.currentState === 'background';
      let sawInactive = false;
      const subscription = AppState.addEventListener('change', (next) => {
        if (next === 'background') {
          wasBackground = true;
          return;
        }
        if (next === 'inactive') {
          sawInactive = true;
          return;
        }
        if (next !== 'active') return;
        const fromInactiveOnly = sawInactive && !wasBackground;
        wasBackground = false;
        sawInactive = false;
        if (fromInactiveOnly) return;
        setNow(new Date());
        refreshStale();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [load, refreshStale]),
  );

  const minute = Math.floor(now.getTime() / 60_000);
  // Today's meetings, and every stored copy of today's events, which a note's link is resolved
  // against: a note made from one copy of a meeting is found from the copy the list shows.
  const { events, knownEvents } = useMemo(() => {
    try {
      const at = new Date(minute * 60_000);
      return {
        events: getTodaysMeetings(accounts, calendarRepository, at),
        knownEvents: getTodaysCalendarEvents(accounts, calendarRepository, at),
      };
    } catch (error) {
      Sentry.captureException(error, { tags: { feature: 'coming-up' } });
      return { events: [], knownEvents: [] };
    }
  }, [accounts, minute]);

  const linkedNotes = useMemo(() => {
    if (!userId || !accounts.length) return [];
    try {
      return notesRepository.getCalendarLinkedNotes(userId);
    } catch (error) {
      Sentry.captureException(error, { tags: { feature: 'coming-up' } });
      return [];
    }
    // The notes list is replaced after each write or pull.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, accounts.length, notes]);

  const meetings = useMemo(() => {
    const accountsById = new Map(accounts.map((account) => [account.id, account]));
    const findNote = createMeetingNoteFinder(linkedNotes, knownEvents);
    return events.map((event) => ({
      event,
      account: accountsById.get(event.accountId),
      noteId: findNote(event),
    }));
  }, [accounts, events, knownEvents, linkedNotes]);

  return {
    connected: accounts.some(canUseCalendar),
    issue: calendarIssue(accounts),
    meetings,
    now,
  };
}
