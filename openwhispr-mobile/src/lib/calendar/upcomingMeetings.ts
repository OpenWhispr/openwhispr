import type {
  CalendarParticipant,
  CalendarRepository,
  GoogleCalendarAccount,
  GoogleCalendarEvent,
} from '@/data/calendarTypes';
import {
  getHumanParticipants,
  isDeclinedByUser,
  parseCalendarParticipants,
} from './meetingContext';

/** The local midnight that ends `now`'s day. */
function endOfDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
}

/**
 * Whether an event belongs in Coming up: a timed meeting the user hasn't declined, not cancelled,
 * not over yet, and starting before tonight's midnight. A meeting already under way still counts.
 */
export function isUpcomingMeetingToday(event: GoogleCalendarEvent, now: Date): boolean {
  if (event.allDay) return false;
  if (event.status === 'cancelled') return false;
  const start = Date.parse(event.startAt);
  const end = Date.parse(event.endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  if (end <= now.getTime() || start >= endOfDay(now).getTime()) return false;
  return !isDeclinedByUser(event);
}

/** Today's remaining meetings across connected calendars, soonest first. */
export function getTodaysMeetings(
  accounts: GoogleCalendarAccount[],
  repo: Pick<CalendarRepository, 'getUpcomingEvents'>,
  now: Date = new Date(),
): GoogleCalendarEvent[] {
  const fromIso = now.toISOString();
  const toIso = endOfDay(now).toISOString();
  const seen = new Set<string>();
  return accounts
    .filter((account) => account.status === 'connected')
    .flatMap((account) => repo.getUpcomingEvents(account.id, fromIso, toIso))
    .filter((event) => isUpcomingMeetingToday(event, now))
    .filter((event) => {
      // The same meeting on two connected calendars shows once.
      const key = event.iCalUID ? `${event.iCalUID}|${event.startAt}` : `id:${event.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (left, right) =>
        Date.parse(left.startAt) - Date.parse(right.startAt) ||
        Date.parse(left.endAt) - Date.parse(right.endAt),
    );
}

function formatClockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "10:00 AM – 10:30 AM", in the device's own clock format. */
export function formatMeetingTimeRange(event: Pick<GoogleCalendarEvent, 'startAt' | 'endAt'>) {
  return `${formatClockTime(event.startAt)} – ${formatClockTime(event.endAt)}`;
}

/** The start time alone, for the list's time column. */
export function formatMeetingStart(event: Pick<GoogleCalendarEvent, 'startAt'>): string {
  return formatClockTime(event.startAt);
}

/** How long until the meeting starts: "Now", "In 12 min", "In 2 hr", "In 1 hr 15 min". */
export function meetingStartsIn(
  event: Pick<GoogleCalendarEvent, 'startAt'>,
  now: Date = new Date(),
): string {
  const minutes = Math.ceil((Date.parse(event.startAt) - now.getTime()) / 60_000);
  if (minutes <= 0) return 'Now';
  if (minutes < 60) return `In ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `In ${hours} hr ${rest} min` : `In ${hours} hr`;
}

/** "30 min", "1 hr", "1 hr 30 min". */
export function formatMeetingLength(event: Pick<GoogleCalendarEvent, 'startAt' | 'endAt'>) {
  const minutes = Math.max(
    0,
    Math.round((Date.parse(event.endAt) - Date.parse(event.startAt)) / 60_000),
  );
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

/** The people invited, without rooms or anyone who declined. */
export function meetingAttendees(event: GoogleCalendarEvent): CalendarParticipant[] {
  return getHumanParticipants(parseCalendarParticipants(event.attendeesJson) ?? []);
}

/** Up to two initials for an avatar: "Sam Rivera" → "SR", "ana@acme.com" → "A". */
export function attendeeInitials(participant: CalendarParticipant): string {
  const name = participant.displayName?.trim();
  if (name) {
    const words = name.split(/\s+/).filter(Boolean);
    const first = words[0]?.[0] ?? '';
    const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? '') : '';
    return (first + last).toUpperCase();
  }
  return (participant.email?.[0] ?? '?').toUpperCase();
}

/** A participant's name for a chip: "You" for the user, else their name or address. */
export function attendeeLabel(participant: CalendarParticipant): string {
  if (participant.self) return 'You';
  return participant.displayName?.trim() || participant.email || 'Guest';
}

const AVATAR_COLORS = ['#5B8DEF', '#E8833A', '#3FB27F', '#B26FD6', '#E05C7A', '#3AAFC0'] as const;

/** A steady colour per person, so the same face keeps its colour across the app. */
export function attendeeColor(participant: CalendarParticipant): string {
  const key = participant.email ?? participant.displayName ?? '';
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) % 2_147_483_647;
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

/**
 * The part of a stored calendar link that names one meeting: its calendar and event. Notes store
 * the link as the JSON `buildCalendarMeetingContext` writes; anything else matches nothing.
 */
export function calendarEventKey(
  event: Pick<GoogleCalendarEvent, 'googleCalendarId' | 'googleEventId'>,
): string {
  return `${event.googleCalendarId}\u0000${event.googleEventId}`;
}

export function calendarEventKeyFromNote(calendarEventId: string | null): string | null {
  if (!calendarEventId) return null;
  try {
    const parsed = JSON.parse(calendarEventId) as { calendarId?: unknown; eventId?: unknown };
    if (typeof parsed.calendarId !== 'string' || typeof parsed.eventId !== 'string') return null;
    return `${parsed.calendarId}\u0000${parsed.eventId}`;
  } catch {
    return null;
  }
}

/**
 * The calendar event a note is linked to, looked for in today's events; null when it isn't
 * today's or its calendar is gone. Coming up only makes notes for today's meetings.
 */
export function findTodaysLinkedEvent(
  calendarEventId: string | null,
  accounts: GoogleCalendarAccount[],
  repo: Pick<CalendarRepository, 'getUpcomingEvents'>,
  now: Date = new Date(),
): GoogleCalendarEvent | null {
  const key = calendarEventKeyFromNote(calendarEventId);
  if (!key) return null;
  const fromIso = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const toIso = endOfDay(now).toISOString();
  for (const account of accounts) {
    const match = repo
      .getUpcomingEvents(account.id, fromIso, toIso)
      .find((event) => calendarEventKey(event) === key);
    if (match) return match;
  }
  return null;
}
