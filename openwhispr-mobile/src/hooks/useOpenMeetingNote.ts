import { useCallback } from 'react';
import { router } from 'expo-router';
import { notesRepository } from '@/data';
import type { TodaysMeeting } from '@/hooks/useTodaysMeetings';
import { buildCalendarMeetingContext } from '@/lib/calendar/meetingContext';
import { calendarEventKey, calendarEventKeyFromNote } from '@/lib/calendar/upcomingMeetings';
import { Sentry } from '@/lib/sentry';
import { safeHaptics } from '@/lib/utils';
import { useNotesStore } from '@/store/useNotesStore';

/**
 * Opens a meeting's note from Coming up: the one already taken for it, or a new meeting note
 * with its title and attendees, ready to write in or record.
 */
export function useOpenMeetingNote(): (meeting: TodaysMeeting) => void {
  const createCalendarMeetingNote = useNotesStore((state) => state.createCalendarMeetingNote);
  return useCallback(
    (meeting: TodaysMeeting) => {
      safeHaptics('selection');
      try {
        // Read again rather than trusting the list: a quick second tap must not make a second note.
        const key = calendarEventKey(meeting.event);
        const existing = notesRepository
          .getCalendarLinkedNotes()
          .filter((note) => calendarEventKeyFromNote(note.calendarEventId) === key)
          .sort((left, right) => right.id - left.id)[0];
        const noteId =
          existing?.id ??
          createCalendarMeetingNote(buildCalendarMeetingContext(meeting.event, meeting.account)).id;
        router.push(`/(tabs)/(notes)/${noteId}`);
      } catch (error) {
        Sentry.captureException(error, { tags: { feature: 'coming-up', operation: 'open_note' } });
      }
    },
    [createCalendarMeetingNote],
  );
}
