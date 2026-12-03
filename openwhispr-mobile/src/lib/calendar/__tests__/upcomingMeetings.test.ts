import type {
  CalendarRepository,
  GoogleCalendarAccount,
  GoogleCalendarEvent,
} from '@/data/calendarTypes';
import {
  attendeeInitials,
  attendeeLabel,
  calendarEventKey,
  calendarEventKeyFromNote,
  findTodaysLinkedEvent,
  formatMeetingLength,
  getTodaysMeetings,
  isUpcomingMeetingToday,
  meetingAttendees,
  meetingStartsIn,
} from '../upcomingMeetings';

const account = (overrides: Partial<GoogleCalendarAccount> = {}): GoogleCalendarAccount =>
  ({
    id: 1,
    googleSubject: `sub-${overrides.id ?? 1}`,
    status: 'connected',
    ...overrides,
  }) as GoogleCalendarAccount;

const at = (hours: number, minutes = 0): string =>
  new Date(2026, 11, 3, hours, minutes).toISOString();

const event = (overrides: Partial<GoogleCalendarEvent> = {}): GoogleCalendarEvent =>
  ({
    id: 1,
    accountId: 1,
    googleCalendarId: 'primary',
    googleEventId: `event-${overrides.id ?? 1}`,
    iCalUID: null,
    summary: 'Standup',
    startAt: at(10),
    endAt: at(10, 30),
    allDay: 0,
    status: 'confirmed',
    attendeesJson: null,
    ...overrides,
  }) as GoogleCalendarEvent;

const NOW = new Date(2026, 11, 3, 9, 48);

const repoWith = (byAccount: Record<number, GoogleCalendarEvent[]>) => {
  const getUpcomingEvents = jest.fn((accountId: number) => byAccount[accountId] ?? []);
  return { getUpcomingEvents } satisfies Pick<CalendarRepository, 'getUpcomingEvents'>;
};

describe('isUpcomingMeetingToday', () => {
  it('keeps a timed meeting later today, and one under way', () => {
    expect(isUpcomingMeetingToday(event(), NOW)).toBe(true);
    expect(isUpcomingMeetingToday(event({ startAt: at(9, 30), endAt: at(10) }), NOW)).toBe(true);
  });

  it('drops all-day, cancelled, finished, declined and tomorrow’s events', () => {
    expect(isUpcomingMeetingToday(event({ allDay: 1 }), NOW)).toBe(false);
    expect(isUpcomingMeetingToday(event({ status: 'cancelled' }), NOW)).toBe(false);
    expect(isUpcomingMeetingToday(event({ startAt: at(9), endAt: at(9, 30) }), NOW)).toBe(false);
    expect(
      isUpcomingMeetingToday(
        event({
          attendeesJson: JSON.stringify([
            { email: 'me@acme.com', self: true, responseStatus: 'declined' },
          ]),
        }),
        NOW,
      ),
    ).toBe(false);
    expect(
      isUpcomingMeetingToday(
        event({
          startAt: new Date(2026, 11, 4, 0, 0).toISOString(),
          endAt: new Date(2026, 11, 4, 1, 0).toISOString(),
        }),
        NOW,
      ),
    ).toBe(false);
  });
});

describe('getTodaysMeetings', () => {
  it('merges connected accounts soonest first and shows a shared meeting once', () => {
    const repo = repoWith({
      1: [
        event({ id: 1, startAt: at(14), endAt: at(15), iCalUID: 'shared' }),
        event({ id: 2, startAt: at(11), endAt: at(11, 30) }),
      ],
      2: [
        event({ id: 3, accountId: 2, startAt: at(14), endAt: at(15), iCalUID: 'shared' }),
        event({ id: 4, accountId: 2, startAt: at(10), endAt: at(10, 30) }),
      ],
      3: [event({ id: 5, accountId: 3 })],
    });

    const meetings = getTodaysMeetings(
      [account({ id: 1 }), account({ id: 2 }), account({ id: 3, status: 'needs_reconnect' })],
      repo,
      NOW,
    );

    expect(meetings.map((m) => m.id)).toEqual([4, 2, 1]);
    expect(repo.getUpcomingEvents).not.toHaveBeenCalledWith(
      3,
      expect.anything(),
      expect.anything(),
    );
    expect(repo.getUpcomingEvents).toHaveBeenCalledWith(
      1,
      NOW.toISOString(),
      new Date(2026, 11, 4).toISOString(),
    );
  });

  it('is empty once the day’s meetings are over', () => {
    const repo = repoWith({ 1: [event({ startAt: at(8), endAt: at(9) })] });
    expect(getTodaysMeetings([account()], repo, NOW)).toEqual([]);
  });
});

describe('labels', () => {
  it('says how long until a meeting starts', () => {
    expect(meetingStartsIn(event(), NOW)).toBe('In 12 min');
    expect(meetingStartsIn(event({ startAt: at(9, 30) }), NOW)).toBe('Now');
    expect(meetingStartsIn(event({ startAt: at(11, 48) }), NOW)).toBe('In 2 hr');
    expect(meetingStartsIn(event({ startAt: at(11, 3) }), NOW)).toBe('In 1 hr 15 min');
  });

  it('says how long a meeting runs', () => {
    expect(formatMeetingLength(event())).toBe('30 min');
    expect(formatMeetingLength(event({ endAt: at(11) }))).toBe('1 hr');
    expect(formatMeetingLength(event({ endAt: at(11, 30) }))).toBe('1 hr 30 min');
  });

  it('names attendees, leaving out rooms and anyone who declined', () => {
    const attendees = meetingAttendees(
      event({
        attendeesJson: JSON.stringify([
          { email: 'sam@acme.com', displayName: 'Sam Rivera' },
          { email: 'me@acme.com', self: true },
          { email: 'room@resource.calendar.google.com', resource: true },
          { email: 'no@acme.com', responseStatus: 'declined' },
        ]),
      }),
    );
    expect(attendees.map(attendeeLabel)).toEqual(['Sam Rivera', 'You']);
    expect(attendees.map(attendeeInitials)).toEqual(['SR', 'M']);
  });
});

describe('linking notes to events', () => {
  const stored = JSON.stringify({
    provider: 'google_calendar',
    accountSubject: 'sub-1',
    calendarId: 'primary',
    eventId: 'event-7',
    iCalUID: null,
  });

  it('reads the event a note is linked to', () => {
    expect(calendarEventKeyFromNote(stored)).toBe(
      calendarEventKey({ googleCalendarId: 'primary', googleEventId: 'event-7' }),
    );
    expect(calendarEventKeyFromNote('desktop-event-id')).toBeNull();
    expect(calendarEventKeyFromNote(null)).toBeNull();
  });

  it('finds a linked note’s event among today’s', () => {
    const linked = event({ id: 7 });
    const repo = repoWith({ 1: [event({ id: 6 }), linked] });
    expect(findTodaysLinkedEvent(stored, [account()], repo, NOW)).toBe(linked);
    expect(findTodaysLinkedEvent('other', [account()], repo, NOW)).toBeNull();
  });
});
