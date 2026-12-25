import type {
  CalendarRepository,
  GoogleCalendar,
  GoogleCalendarAccount,
  GoogleCalendarEvent,
} from '@/data/calendarTypes';
import {
  attendeeInitials,
  attendeeLabel,
  calendarEventKey,
  calendarEventKeyFromNote,
  createMeetingNoteFinder,
  findTodaysLinkedEvent,
  formatMeetingLength,
  getTodaysMeetings,
  isUpcomingMeetingToday,
  isUsersMeeting,
  meetingAttendees,
  meetingStartsIn,
} from '../upcomingMeetings';

const account = (overrides: Partial<GoogleCalendarAccount> = {}): GoogleCalendarAccount =>
  ({
    id: 1,
    ownerUserId: 'user-1',
    credentialRef: null,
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

const repoWith = (
  byAccount: Record<number, GoogleCalendarEvent[]>,
  calendarsByAccount: Record<number, Partial<GoogleCalendar>[]> = {},
) => {
  const getUpcomingEvents = jest.fn((accountId: number) => byAccount[accountId] ?? []);
  const getSelectedCalendars = jest.fn(
    (accountId: number) =>
      (calendarsByAccount[accountId] ?? [
        { googleCalendarId: 'primary', isPrimary: 1 },
      ]) as GoogleCalendar[],
  );
  return { getUpcomingEvents, getSelectedCalendars } satisfies Pick<
    CalendarRepository,
    'getUpcomingEvents' | 'getSelectedCalendars'
  >;
};

const attendeeList = (...people: object[]) => JSON.stringify(people);
const ME = 'me@acme.com';
const SHARED_CALENDAR = { onPrimaryCalendar: false, userEmail: ME };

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

describe('isUsersMeeting', () => {
  it('leaves out Focus time, Out of office, Working location, birthdays and Gmail events', () => {
    for (const eventType of [
      'focusTime',
      'outOfOffice',
      'workingLocation',
      'birthday',
      'fromGmail',
    ]) {
      expect(isUsersMeeting(event({ eventType }))).toBe(false);
    }
    expect(isUsersMeeting(event({ eventType: 'default' }))).toBe(true);
    // Rows synced before the type was kept.
    expect(isUsersMeeting(event({ eventType: null }))).toBe(true);
  });

  it('keeps a solo event on the primary calendar unless it is marked Free', () => {
    expect(isUsersMeeting(event())).toBe(true);
    expect(isUsersMeeting(event({ transparency: 'opaque' }))).toBe(true);
    expect(isUsersMeeting(event({ transparency: 'transparent' }))).toBe(false);
    expect(
      isUsersMeeting(
        event({
          transparency: 'transparent',
          attendeesJson: attendeeList({ email: ME, self: true, organizer: true }),
        }),
      ),
    ).toBe(false);
    // A meeting with other people marked Free is still a meeting.
    expect(
      isUsersMeeting(
        event({
          transparency: 'transparent',
          attendeesJson: attendeeList({ email: ME, self: true }, { email: 'sam@acme.com' }),
        }),
      ),
    ).toBe(true);
  });

  it('on another calendar, keeps only what the user is invited to, organizes or created', () => {
    // A colleague's calendar: `self` there is the colleague, not the user.
    const colleagues = attendeeList(
      { email: 'ana@acme.com', self: true, organizer: true },
      { email: 'sam@acme.com' },
    );
    expect(isUsersMeeting(event({ attendeesJson: colleagues }), SHARED_CALENDAR)).toBe(false);
    expect(isUsersMeeting(event({ organizerEmail: 'ana@acme.com' }), SHARED_CALENDAR)).toBe(false);
    expect(
      isUsersMeeting(
        event({
          attendeesJson: attendeeList({ email: 'ana@acme.com', self: true }, { email: ME }),
        }),
        SHARED_CALENDAR,
      ),
    ).toBe(true);
    expect(
      isUsersMeeting(
        event({
          attendeesJson: attendeeList(
            { email: 'ana@acme.com', self: true },
            { email: ME, responseStatus: 'declined' },
          ),
        }),
        SHARED_CALENDAR,
      ),
    ).toBe(false);
    expect(
      isUsersMeeting(
        event({ organizerEmail: 'team@group.calendar.google.com', creatorEmail: ME }),
        SHARED_CALENDAR,
      ),
    ).toBe(true);
    expect(
      isUsersMeeting(event({ creatorEmail: ME }), { onPrimaryCalendar: false, userEmail: null }),
    ).toBe(false);
  });
});

describe('getTodaysMeetings', () => {
  it('leaves Focus time out, so it never hides the next meeting', () => {
    const repo = repoWith({
      1: [
        event({ id: 1, startAt: at(9), endAt: at(17), eventType: 'focusTime' }),
        event({ id: 2, startAt: at(11), endAt: at(11, 30) }),
      ],
    });
    expect(getTodaysMeetings([account()], repo, NOW).map((m) => m.id)).toEqual([2]);
  });

  it('puts the next meeting ahead of a long one that started a while ago', () => {
    const repo = repoWith({
      1: [
        event({ id: 1, startAt: at(9), endAt: at(17), summary: 'Workshop' }),
        event({ id: 2, startAt: at(14), endAt: at(15) }),
        event({ id: 3, startAt: at(11), endAt: at(11, 30) }),
      ],
    });
    expect(getTodaysMeetings([account()], repo, NOW).map((m) => m.id)).toEqual([3, 1, 2]);
  });

  it('leads with a meeting that just started, and with one under way once nothing is left', () => {
    const justStarted = repoWith({
      1: [
        event({ id: 1, startAt: at(9, 40), endAt: at(10, 30) }),
        event({ id: 2, startAt: at(10), endAt: at(10, 30) }),
      ],
    });
    expect(getTodaysMeetings([account()], justStarted, NOW).map((m) => m.id)).toEqual([1, 2]);

    const lastOne = repoWith({ 1: [event({ id: 1, startAt: at(9), endAt: at(17) })] });
    expect(getTodaysMeetings([account()], lastOne, NOW).map((m) => m.id)).toEqual([1]);
  });

  it('leaves out events on a shared calendar the user is not invited to', () => {
    const repo = repoWith(
      {
        1: [
          event({
            id: 1,
            googleCalendarId: 'ana@acme.com',
            startAt: at(9),
            endAt: at(17),
            attendeesJson: attendeeList({ email: 'ana@acme.com', self: true, organizer: true }),
          }),
          event({ id: 2, googleCalendarId: 'me@acme.com', startAt: at(11), endAt: at(11, 30) }),
        ],
      },
      {
        1: [
          { googleCalendarId: 'me@acme.com', isPrimary: 1 },
          { googleCalendarId: 'ana@acme.com', isPrimary: 0 },
        ],
      },
    );
    expect(getTodaysMeetings([account({ email: ME })], repo, NOW).map((m) => m.id)).toEqual([2]);
  });

  it('keeps each instance of a recurring meeting', () => {
    const repo = repoWith({
      1: [
        event({ id: 1, googleEventId: 'r_1000', iCalUID: 'series', startAt: at(10) }),
        event({ id: 2, googleEventId: 'r_1500', iCalUID: 'series', startAt: at(15) }),
      ],
    });
    expect(getTodaysMeetings([account()], repo, NOW).map((m) => m.id)).toEqual([1, 2]);
  });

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

  it('finds another copy of the invitation once the linked calendar is gone', () => {
    const copy = event({ id: 8, accountId: 2, googleCalendarId: 'me@two.com', iCalUID: 'uid-7' });
    const repo = repoWith({ 2: [copy] });
    const link = linkTo({ calendarId: 'primary', eventId: 'event-8', iCalUID: 'uid-7' });
    expect(findTodaysLinkedEvent(link, [account({ id: 2 })], repo, NOW)).toBe(copy);
  });
});

const linkTo = (ref: { calendarId: string; eventId: string; iCalUID?: string | null }) =>
  JSON.stringify({ provider: 'google_calendar', accountSubject: 'sub-1', iCalUID: null, ...ref });

describe('finding the note taken for a meeting', () => {
  // One meeting on two connected accounts. An invitation imported from elsewhere can carry a
  // different Google event id on each calendar; only the iCalUID and start are shared.
  const onFirst = event({
    id: 1,
    googleCalendarId: 'me@one.com',
    googleEventId: 'abc',
    iCalUID: 'meeting-uid',
    startAt: at(11),
    endAt: at(11, 30),
  });
  const onSecond = event({
    id: 2,
    accountId: 2,
    googleCalendarId: 'me@two.com',
    googleEventId: 'xyz',
    iCalUID: 'meeting-uid',
    startAt: at(11),
    endAt: at(11, 30),
  });

  it('finds a note made from the other calendar’s copy', () => {
    const notes = [
      {
        id: 40,
        calendarEventId: linkTo({
          calendarId: 'me@two.com',
          eventId: 'xyz',
          iCalUID: 'meeting-uid',
        }),
      },
    ];
    const find = createMeetingNoteFinder(notes, [onFirst, onSecond]);
    expect(find(onFirst)).toBe(40);
    expect(find(onSecond)).toBe(40);
  });

  it('reopens a desktop note across copies without treating it as a mobile recording placeholder', () => {
    const link = onSecond.googleEventId;
    const later = { ...onFirst, googleEventId: 'next-instance', startAt: at(14) };
    const find = createMeetingNoteFinder(
      [{ id: 40, calendarEventId: link }],
      [onFirst, onSecond, later],
    );
    expect(find(onFirst)).toBe(40);
    expect(find(onSecond)).toBe(40);
    expect(find(later)).toBeNull();
    expect(calendarEventKeyFromNote(link)).toBeNull();
  });

  it('does not guess when different meetings have the same plain desktop ID', () => {
    const link = onFirst.googleEventId;
    const other = { ...onSecond, googleEventId: link, iCalUID: 'different' };
    const find = createMeetingNoteFinder([{ id: 40, calendarEventId: link }], [onFirst, other]);
    expect(find(onFirst)).toBeNull();
    expect(find(other)).toBeNull();
  });

  it('finds it when the copy it was made from is no longer stored, by its shared event id', () => {
    const sameId = { ...onSecond, googleEventId: 'abc' };
    const notes = [
      {
        id: 41,
        calendarEventId: linkTo({
          calendarId: 'me@two.com',
          eventId: 'abc',
          iCalUID: 'meeting-uid',
        }),
      },
    ];
    expect(createMeetingNoteFinder(notes, [onFirst])(onFirst)).toBe(41);
    expect(createMeetingNoteFinder(notes, [onFirst])(sameId)).toBe(41);
  });

  it('never matches another instance of a recurring meeting', () => {
    const morning = event({
      id: 3,
      googleEventId: 'series_20261203T100000Z',
      iCalUID: 'series',
      startAt: at(10),
    });
    const afternoon = event({
      id: 4,
      googleEventId: 'series_20261203T150000Z',
      iCalUID: 'series',
      startAt: at(15),
    });
    const notes = [
      {
        id: 50,
        calendarEventId: linkTo({
          calendarId: 'primary',
          eventId: 'series_20261203T100000Z',
          iCalUID: 'series',
        }),
      },
      // Yesterday's instance, no longer stored.
      {
        id: 51,
        calendarEventId: linkTo({
          calendarId: 'primary',
          eventId: 'series_20261202T150000Z',
          iCalUID: 'series',
        }),
      },
    ];
    const find = createMeetingNoteFinder(notes, [morning, afternoon]);
    expect(find(morning)).toBe(50);
    expect(find(afternoon)).toBeNull();
  });

  it('still matches links without an iCalUID, and nothing for links it can’t read', () => {
    const notes = [
      { id: 60, calendarEventId: linkTo({ calendarId: 'primary', eventId: 'event-9' }) },
      { id: 61, calendarEventId: 'desktop-event-id' },
      { id: 62, calendarEventId: null },
    ];
    const plain = event({ id: 9 });
    const find = createMeetingNoteFinder(notes, [plain]);
    expect(find(plain)).toBe(60);
    expect(find(event({ id: 10 }))).toBeNull();
  });

  it('resolves an old link without an iCalUID to its meeting, so other copies match too', () => {
    const notes = [
      { id: 70, calendarEventId: linkTo({ calendarId: 'me@two.com', eventId: 'xyz' }) },
    ];
    expect(createMeetingNoteFinder(notes, [onFirst, onSecond])(onFirst)).toBe(70);
  });

  it('picks the newest note when a meeting has several', () => {
    const notes = [
      { id: 80, calendarEventId: linkTo({ calendarId: 'me@one.com', eventId: 'abc' }) },
      { id: 81, calendarEventId: linkTo({ calendarId: 'me@two.com', eventId: 'xyz' }) },
    ];
    expect(createMeetingNoteFinder(notes, [onFirst, onSecond])(onFirst)).toBe(81);
  });
});
