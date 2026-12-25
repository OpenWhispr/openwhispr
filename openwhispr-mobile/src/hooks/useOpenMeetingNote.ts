import { useCallback, useRef } from 'react';
import { router, useFocusEffect } from 'expo-router';
import { notesRepository } from '@/data';
import { calendarRepository } from '@/data/calendarRepository';
import type { TodaysMeeting } from '@/hooks/useTodaysMeetings';
import { buildCalendarMeetingContext, meetingCalendarContext } from '@/lib/calendar/meetingContext';
import { calendarOwnerUserId, canUseCalendar } from '@/lib/calendar/calendarAccountStatus';
import { createMeetingNoteFinder, getTodaysCalendarEvents } from '@/lib/calendar/upcomingMeetings';
import { Sentry } from '@/lib/sentry';
import { safeHaptics } from '@/lib/utils';
import { useAuthStore } from '@/store/useAuthStore';
import { useNotesStore } from '@/store/useNotesStore';

// Taps after an open are ignored until the screen is back in front, or this long at the most, so
// a navigation that never blurs the screen can't leave meetings unopenable.
const OPEN_LOCK_MS = 2000;

/**
 * Opens a meeting's note from Coming up: the one already taken for it, or a new meeting note
 * with its title and attendees, ready to write in or record.
 */
export function useOpenMeetingNote(): (meeting: TodaysMeeting) => void {
  const createCalendarMeetingNote = useNotesStore((state) => state.createCalendarMeetingNote);
  // When the last open started. A quick second tap lands before the editor covers the screen and
  // would push a second editor on top of the first.
  const openedAt = useRef<number | null>(null);
  useFocusEffect(
    useCallback(() => {
      openedAt.current = null;
    }, []),
  );
  return useCallback(
    (meeting: TodaysMeeting) => {
      const at = Date.now();
      if (openedAt.current != null && at - openedAt.current < OPEN_LOCK_MS) return;
      openedAt.current = at;
      safeHaptics('selection');
      try {
        // Read again rather than trusting the list: a quick second tap must not make a second
        // note, and a note made from another calendar's copy of the meeting is the same note.
        const userId = calendarOwnerUserId(useAuthStore.getState().user);
        const accounts = calendarRepository.getAccounts();
        if (
          !userId ||
          meeting.account?.ownerUserId !== userId ||
          !accounts.some(
            (account) => account.id === meeting.event.accountId && canUseCalendar(account),
          )
        ) {
          openedAt.current = null;
          return;
        }
        const findNote = createMeetingNoteFinder(
          notesRepository.getCalendarLinkedNotes(userId),
          getTodaysCalendarEvents(accounts, calendarRepository),
        );
        const calendarRow = calendarRepository.getCalendarByGoogleId(
          meeting.event.accountId,
          meeting.event.googleCalendarId,
        );
        const calendarContext =
          calendarRow && meeting.account
            ? meetingCalendarContext(
                meeting.event.googleCalendarId,
                !!calendarRow.isPrimary,
                meeting.account.email,
              )
            : null;
        const noteId =
          findNote(meeting.event) ??
          createCalendarMeetingNote(
            buildCalendarMeetingContext(meeting.event, meeting.account, calendarContext),
          ).id;
        router.push(`/(tabs)/(notes)/${noteId}`);
      } catch (error) {
        openedAt.current = null;
        Sentry.captureException(error, { tags: { feature: 'coming-up', operation: 'open_note' } });
      }
    },
    [createCalendarMeetingNote],
  );
}
