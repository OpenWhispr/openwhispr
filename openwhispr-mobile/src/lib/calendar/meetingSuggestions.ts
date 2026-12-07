import type {
  CalendarRepository,
  GoogleCalendarAccount,
  GoogleCalendarEvent,
} from '@/data/calendarTypes';
import { canUseCalendar } from './calendarAccountStatus';
import { meetingCalendarContext } from './meetingContext';
import { isUsersMeeting, meetingIdentity } from './upcomingMeetings';

export const CALENDAR_EVENT_LOOKBACK_MS = 15 * 60 * 1000;
export const CALENDAR_EVENT_LOOKAHEAD_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CALENDAR_EVENT_SUGGESTIONS = 6;

const compareEventsByStart = (left: GoogleCalendarEvent, right: GoogleCalendarEvent): number => {
  const start = left.startAt.localeCompare(right.startAt);
  if (start !== 0) return start;
  const end = left.endAt.localeCompare(right.endAt);
  if (end !== 0) return end;
  return (left.summary ?? '').localeCompare(right.summary ?? '');
};

export function getMeetingCalendarEventSuggestions(
  accounts: GoogleCalendarAccount[],
  repo: Pick<CalendarRepository, 'getUpcomingEvents'> &
    Partial<Pick<CalendarRepository, 'getSelectedCalendars'>>,
  now = new Date(),
  limit = MAX_CALENDAR_EVENT_SUGGESTIONS,
  lookbackMs = CALENDAR_EVENT_LOOKBACK_MS,
): GoogleCalendarEvent[] {
  const fromIso = new Date(now.getTime() - lookbackMs).toISOString();
  const toIso = new Date(now.getTime() + CALENDAR_EVENT_LOOKAHEAD_MS).toISOString();
  const seen = new Set<string>();
  return accounts
    .filter(canUseCalendar)
    .flatMap((account) => {
      const calendars = repo.getSelectedCalendars?.(account.id) ?? [];
      const hasCalendarMeta = calendars.length > 0;
      const primaryIds = new Set(
        calendars
          .filter((calendar) => calendar.isPrimary)
          .map((calendar) => calendar.googleCalendarId),
      );
      return repo
        .getUpcomingEvents(account.id, fromIso, toIso)
        .filter((event) =>
          isUsersMeeting(
            event,
            hasCalendarMeta
              ? meetingCalendarContext(
                  event.googleCalendarId,
                  primaryIds.has(event.googleCalendarId),
                  account.email,
                )
              : { onPrimaryCalendar: true, userEmail: account.email },
          ),
        );
    })
    .sort(compareEventsByStart)
    .filter((event) => {
      if (!event.iCalUID && (!event.googleCalendarId || !event.googleEventId)) return true;
      const key = meetingIdentity(event);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}
