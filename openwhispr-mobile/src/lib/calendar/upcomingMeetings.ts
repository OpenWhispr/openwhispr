import type {
  CalendarParticipant,
  CalendarRepository,
  GoogleCalendarAccount,
  GoogleCalendarEvent,
} from '@/data/calendarTypes';
import { getHumanParticipants, parseCalendarParticipants } from './meetingContext';

/** The local midnight that starts `now`'s day. */
function startOfDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** The local midnight that ends `now`'s day. */
function endOfDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
}

const normalizeEmail = (value: string | null | undefined): string | null =>
  value?.trim().toLowerCase() || null;

// Google event types that block time but aren't meetings: Focus time, Out of office, Working
// location, contacts' birthdays, and events Gmail adds (flights, reservations).
const NON_MEETING_EVENT_TYPES = new Set([
  'focusTime',
  'outOfOffice',
  'workingLocation',
  'birthday',
  'fromGmail',
]);

/** Which calendar an event was read from, for deciding whether it's the user's meeting. */
export type MeetingCalendarContext = {
  /** The account's primary calendar. Elsewhere `self` names that calendar, not the user. */
  onPrimaryCalendar: boolean;
  /** The connected Google account's address. */
  userEmail: string | null;
};

const PRIMARY_CALENDAR: MeetingCalendarContext = { onPrimaryCalendar: true, userEmail: null };

/**
 * Whether the event is one of the user's meetings, whatever its time. Not Focus time, Out of office
 * and the like. On the primary calendar every event counts unless the user declined it, and a solo
 * event (nobody else invited) still counts, since people book meetings that way too, unless it's
 * marked Free. On any other calendar (a colleague's, a team's) only an event the user is invited to,
 * organizes or created counts: someone else's appointments aren't the user's meetings.
 */
export function isUsersMeeting(
  event: GoogleCalendarEvent,
  calendar: MeetingCalendarContext = PRIMARY_CALENDAR,
): boolean {
  if (event.eventType && NON_MEETING_EVENT_TYPES.has(event.eventType)) return false;
  const participants = parseCalendarParticipants(event.attendeesJson) ?? [];
  const userEmail = normalizeEmail(calendar.userEmail);
  const isUser = (participant: CalendarParticipant) =>
    calendar.onPrimaryCalendar
      ? participant.self || (!!userEmail && participant.email === userEmail)
      : !!userEmail && participant.email === userEmail;

  const user = participants.find(isUser);
  if (user?.responseStatus === 'declined') return false;
  if (!calendar.onPrimaryCalendar && !user) {
    const isOwn =
      !!userEmail &&
      (normalizeEmail(event.organizerEmail) === userEmail ||
        normalizeEmail(event.creatorEmail) === userEmail);
    if (!isOwn) return false;
  }
  if (event.transparency === 'transparent') {
    // A Free block with nobody else on it is a reminder or a placeholder, not a meeting.
    return getHumanParticipants(participants).some((participant) => !isUser(participant));
  }
  return true;
}

/**
 * Whether an event belongs in Coming up: one of the user's timed meetings (`isUsersMeeting`), not
 * cancelled, not over yet, and starting before tonight's midnight. A meeting under way still counts.
 */
export function isUpcomingMeetingToday(
  event: GoogleCalendarEvent,
  now: Date,
  calendar: MeetingCalendarContext = PRIMARY_CALENDAR,
): boolean {
  if (event.allDay) return false;
  if (event.status === 'cancelled') return false;
  const start = Date.parse(event.startAt);
  const end = Date.parse(event.endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  if (end <= now.getTime() || start >= endOfDay(now).getTime()) return false;
  return isUsersMeeting(event, calendar);
}

/**
 * The meeting an event is a copy of. The same meeting on two connected accounts, or on the primary
 * calendar and a colleague's, shares its iCalUID and start. Instances of a recurring meeting share
 * the iCalUID too, so the start is part of it. Without an iCalUID, the event itself.
 */
export function meetingIdentity(
  event: Pick<GoogleCalendarEvent, 'iCalUID' | 'startAt' | 'googleCalendarId' | 'googleEventId'>,
): string {
  const start = Date.parse(event.startAt);
  return event.iCalUID && Number.isFinite(start)
    ? `ical:${event.iCalUID}\u0000${start}`
    : `ref:${calendarEventKey(event)}`;
}

type CoverageRepo = Pick<CalendarRepository, 'getUpcomingEvents' | 'getSelectedCalendars'>;

function calendarContexts(
  account: GoogleCalendarAccount,
  repo: CoverageRepo,
): (event: GoogleCalendarEvent) => MeetingCalendarContext {
  const primaryIds = new Set(
    repo
      .getSelectedCalendars(account.id)
      .filter((calendar) => calendar.isPrimary)
      .map((calendar) => calendar.googleCalendarId),
  );
  const userEmail = normalizeEmail(account.email);
  return (event) => ({
    // Google names the primary calendar by the account's address.
    onPrimaryCalendar:
      primaryIds.has(event.googleCalendarId) ||
      event.googleCalendarId === 'primary' ||
      (!!userEmail && normalizeEmail(event.googleCalendarId) === userEmail),
    userEmail,
  });
}

// A meeting under way leads Coming up only for its first minutes, when its note is most likely
// wanted; after that the next meeting leads, so a long block can't hide it all day.
const UNDER_WAY_LEAD_MS = 15 * 60 * 1000;

/**
 * Which meeting leads: the latest one to have started in the last 15 minutes, else the next one
 * still to start, else (nothing else left today) the latest one under way.
 */
function leadIndex(meetings: GoogleCalendarEvent[], now: Date): number {
  const at = now.getTime();
  let justStarted = -1;
  let underWay = -1;
  let next = -1;
  meetings.forEach((event, index) => {
    const start = Date.parse(event.startAt);
    if (start > at) {
      if (next < 0) next = index;
    } else {
      underWay = index;
      if (at - start <= UNDER_WAY_LEAD_MS) justStarted = index;
    }
  });
  if (justStarted >= 0) return justStarted;
  return next >= 0 ? next : underWay;
}

/**
 * Today's remaining meetings across connected calendars. The one to show first leads (see
 * `leadIndex`); the rest follow soonest first.
 */
export function getTodaysMeetings(
  accounts: GoogleCalendarAccount[],
  repo: CoverageRepo,
  now: Date = new Date(),
): GoogleCalendarEvent[] {
  const fromIso = now.toISOString();
  const toIso = endOfDay(now).toISOString();
  const seen = new Set<string>();
  const meetings = accounts
    .filter((account) => account.status === 'connected')
    .flatMap((account) => {
      const contextFor = calendarContexts(account, repo);
      return repo
        .getUpcomingEvents(account.id, fromIso, toIso)
        .filter((event) => isUpcomingMeetingToday(event, now, contextFor(event)));
    })
    .sort(
      (left, right) =>
        Date.parse(left.startAt) - Date.parse(right.startAt) ||
        Date.parse(left.endAt) - Date.parse(right.endAt),
    )
    .filter((event) => {
      // The same meeting on two connected calendars shows once.
      const key = meetingIdentity(event);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const lead = leadIndex(meetings, now);
  return lead > 0
    ? [meetings[lead], ...meetings.slice(0, lead), ...meetings.slice(lead + 1)]
    : meetings;
}

/**
 * Every event stored for today on connected calendars, every copy and the ones already over
 * included: what a note's calendar link is resolved against.
 */
export function getTodaysCalendarEvents(
  accounts: GoogleCalendarAccount[],
  repo: Pick<CalendarRepository, 'getUpcomingEvents'>,
  now: Date = new Date(),
): GoogleCalendarEvent[] {
  const fromIso = startOfDay(now).toISOString();
  const toIso = endOfDay(now).toISOString();
  return accounts
    .filter((account) => account.status === 'connected')
    .flatMap((account) => repo.getUpcomingEvents(account.id, fromIso, toIso));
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

/** The calendar link a note stores: the event it was made from, and that event's iCalUID. */
export type CalendarNoteRef = {
  calendarId: string;
  eventId: string;
  /** Always written by `buildCalendarMeetingContext`, but null when Google gave none. */
  iCalUID: string | null;
};

export function parseCalendarNoteRef(calendarEventId: string | null): CalendarNoteRef | null {
  if (!calendarEventId) return null;
  try {
    const parsed = JSON.parse(calendarEventId) as {
      calendarId?: unknown;
      eventId?: unknown;
      iCalUID?: unknown;
    } | null;
    if (typeof parsed?.calendarId !== 'string' || typeof parsed.eventId !== 'string') return null;
    return {
      calendarId: parsed.calendarId,
      eventId: parsed.eventId,
      iCalUID: typeof parsed.iCalUID === 'string' && parsed.iCalUID ? parsed.iCalUID : null,
    };
  } catch {
    return null;
  }
}

export function calendarEventKeyFromNote(calendarEventId: string | null): string | null {
  const ref = parseCalendarNoteRef(calendarEventId);
  return ref ? `${ref.calendarId}\u0000${ref.eventId}` : null;
}

// An invitation keeps its Google event id on every attendee's calendar, so an iCalUID and event id
// pair still names one meeting (one instance, for a recurring one) when the copy a note was made
// from is no longer stored.
const sharedEventKey = (iCalUID: string, eventId: string) => `uid:${iCalUID}\u0000${eventId}`;

function eventMatchKeys(event: GoogleCalendarEvent): string[] {
  const keys = [meetingIdentity(event), `ref:${calendarEventKey(event)}`];
  if (event.iCalUID) keys.push(sharedEventKey(event.iCalUID, event.googleEventId));
  return keys;
}

/**
 * Finds the note taken for a meeting, whichever copy of it the note was made from. A note's link
 * names one copy (its calendar and event); it's resolved against `knownEvents` (today's stored
 * events, every copy, from `getTodaysCalendarEvents`) to the meeting's identity, the same one
 * Coming up de-duplicates on. Older links, and events without an iCalUID, match their own event.
 * The newest note wins when one meeting has several.
 */
export function createMeetingNoteFinder(
  notes: { id: number; calendarEventId: string | null }[],
  knownEvents: GoogleCalendarEvent[],
): (event: GoogleCalendarEvent) => number | null {
  const eventsByRef = new Map<string, GoogleCalendarEvent>();
  for (const known of knownEvents) eventsByRef.set(calendarEventKey(known), known);

  const noteIdsByKey = new Map<string, number>();
  const remember = (key: string, noteId: number) => {
    if ((noteIdsByKey.get(key) ?? -1) < noteId) noteIdsByKey.set(key, noteId);
  };
  for (const note of notes) {
    const ref = parseCalendarNoteRef(note.calendarEventId);
    if (!ref) continue;
    const refKey = `${ref.calendarId}\u0000${ref.eventId}`;
    remember(`ref:${refKey}`, note.id);
    const linked = eventsByRef.get(refKey);
    if (linked) remember(meetingIdentity(linked), note.id);
    const iCalUID = ref.iCalUID ?? linked?.iCalUID;
    if (iCalUID) remember(sharedEventKey(iCalUID, ref.eventId), note.id);
  }

  return (event) => {
    let found: number | null = null;
    for (const key of eventMatchKeys(event)) {
      const noteId = noteIdsByKey.get(key);
      if (noteId != null && (found == null || noteId > found)) found = noteId;
    }
    return found;
  };
}

/**
 * The calendar event a note is linked to, looked for in today's events; null when it isn't
 * today's or its calendar is gone. Coming up only makes notes for today's meetings. Falls back to
 * another copy of the same invitation when the linked copy's calendar is no longer connected.
 */
export function findTodaysLinkedEvent(
  calendarEventId: string | null,
  accounts: GoogleCalendarAccount[],
  repo: Pick<CalendarRepository, 'getUpcomingEvents'>,
  now: Date = new Date(),
): GoogleCalendarEvent | null {
  const ref = parseCalendarNoteRef(calendarEventId);
  if (!ref) return null;
  const key = `${ref.calendarId}\u0000${ref.eventId}`;
  const fromIso = startOfDay(now).toISOString();
  const toIso = endOfDay(now).toISOString();
  const events = accounts.flatMap((account) => repo.getUpcomingEvents(account.id, fromIso, toIso));
  return (
    events.find((event) => calendarEventKey(event) === key) ??
    (ref.iCalUID
      ? events.find((event) => event.iCalUID === ref.iCalUID && event.googleEventId === ref.eventId)
      : undefined) ??
    null
  );
}
