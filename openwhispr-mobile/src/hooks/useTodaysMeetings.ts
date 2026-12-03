import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { calendarRepository } from '@/data/calendarRepository';
import { notesRepository } from '@/data';
import type { GoogleCalendarAccount, GoogleCalendarEvent } from '@/data/calendarTypes';
import {
  calendarEventKey,
  calendarEventKeyFromNote,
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
  if (!account.lastSyncAt) return true;
  const synced = parseNoteTimestamp(account.lastSyncAt).getTime();
  return !Number.isFinite(synced) || now - synced > STALE_SYNC_MS;
}

/**
 * Today's remaining meetings for Coming up, each with the note already taken for it. `connected`
 * is whether any Google Calendar is connected at all, so the section knows whether to show.
 */
export function useTodaysMeetings(): {
  connected: boolean;
  meetings: TodaysMeeting[];
  now: Date;
} {
  const accounts = useGoogleCalendarStore((state) => state.accounts);
  const load = useGoogleCalendarStore((state) => state.load);
  const refresh = useGoogleCalendarStore((state) => state.refresh);
  // Notes change when a meeting note is made or deleted, which moves the has-note marker.
  const notes = useNotesStore((state) => state.notes);
  const [now, setNow] = useState(() => new Date());

  const refreshStale = useCallback(() => {
    const current = useGoogleCalendarStore.getState();
    const at = Date.now();
    for (const account of current.accounts) {
      if (account.status !== 'connected' || current.refreshingAccountIds[account.id]) continue;
      if (isStale(account, at)) refresh(account.id).catch(() => undefined);
    }
  }, [refresh]);

  useFocusEffect(
    useCallback(() => {
      setNow(new Date());
      load()
        .then(refreshStale)
        .catch(() => undefined);
      const timer = setInterval(() => setNow(new Date()), TICK_MS);
      const subscription = AppState.addEventListener('change', (next) => {
        if (next !== 'active') return;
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
  const events = useMemo(() => {
    try {
      return getTodaysMeetings(accounts, calendarRepository, new Date(minute * 60_000));
    } catch (error) {
      Sentry.captureException(error, { tags: { feature: 'coming-up' } });
      return [];
    }
  }, [accounts, minute]);

  const [noteIdsByKey, setNoteIdsByKey] = useState<Map<string, number>>(new Map());
  useEffect(() => {
    try {
      const byKey = new Map<string, number>();
      for (const note of notesRepository.getCalendarLinkedNotes()) {
        const key = calendarEventKeyFromNote(note.calendarEventId);
        // The newest note wins when one meeting has several.
        if (key && (byKey.get(key) ?? -1) < note.id) byKey.set(key, note.id);
      }
      setNoteIdsByKey(byKey);
    } catch (error) {
      Sentry.captureException(error, { tags: { feature: 'coming-up' } });
    }
  }, [notes]);

  const meetings = useMemo(() => {
    const accountsById = new Map(accounts.map((account) => [account.id, account]));
    return events.map((event) => ({
      event,
      account: accountsById.get(event.accountId),
      noteId: noteIdsByKey.get(calendarEventKey(event)) ?? null,
    }));
  }, [accounts, events, noteIdsByKey]);

  return {
    connected: accounts.some((account) => account.status === 'connected'),
    meetings,
    now,
  };
}
