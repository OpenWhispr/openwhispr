import type {
  ChatCandidateNotes,
  ChatCandidateOptions,
  GoogleCalendarAccount,
  GoogleCalendarEvent,
  Note,
} from '@/data';
import { lookupCalendar, lookupContext, type LookupDeps } from '../lookupContext';

// Built with local-time constructors so assertions don't depend on the machine's timezone.
const NOW = new Date(2026, 9, 22, 9, 0, 0);

const makeNote = (overrides: Partial<Note> & { id: number }): Note =>
  ({
    title: 'Untitled',
    content: '',
    enhancedContent: null,
    isPrivate: 0,
    updatedAt: new Date(2026, 9, 20, 12, 0, 0).toISOString(),
    ...overrides,
  }) as Note;

const CONNECTED = { id: 1, status: 'connected' } as GoogleCalendarAccount;
const DISCONNECTED = { id: 2, status: 'needs_reconnect' } as GoogleCalendarAccount;
const STANDUP = {
  id: 1,
  summary: 'Standup',
  startAt: new Date(2026, 9, 22, 14, 0, 0).toISOString(),
  endAt: new Date(2026, 9, 22, 14, 30, 0).toISOString(),
  allDay: 0,
} as GoogleCalendarEvent;

const PRICING = makeNote({ id: 1, title: 'Pricing call', content: 'Pricing stays at $12.' });
const ROADMAP = makeNote({ id: 2, title: 'Roadmap review', content: 'Pricing page ships in May.' });
const SECRET = makeNote({ id: 3, title: 'Pricing secrets', content: 'Private.', isPrivate: 1 });

// Stands in for the repository: the matches for any terms or a period, nothing for neither.
const candidatesFrom = (matched: Note[]) =>
  jest.fn((terms: string[], { limit, window }: ChatCandidateOptions): ChatCandidateNotes => {
    const notes = terms.length > 0 || window ? matched : [];
    return { notes: notes.slice(0, limit), total: notes.length };
  });

const makeDeps = (overrides: Partial<LookupDeps> = {}): LookupDeps => ({
  getCandidateNotes: candidatesFrom([PRICING, ROADMAP]),
  getNote: jest.fn(() => null),
  getNoteTranscript: jest.fn(() => ''),
  getConnectedCalendarAccounts: jest.fn(() => [CONNECTED]),
  getCalendarEvents: jest.fn(() => [STANDUP]),
  ...overrides,
});

const lookup = (question: string, deps: LookupDeps, includePrivate = false) =>
  lookupContext({ question, now: NOW, includePrivate, maxNotes: 2 }, deps);

describe('lookupContext', () => {
  it('finds the notes a topic question names, and the calendar', () => {
    const deps = makeDeps();
    const found = lookup('What did we decide about pricing?', deps);

    expect(found.notes).toEqual([PRICING, ROADMAP]);
    expect(found.total).toBe(2);
    expect(found.period).toBeNull();
    expect(found.calendar).toEqual([STANDUP]);
    expect(found.query.terms).toContain('pricing');
    expect(deps.getCandidateNotes).toHaveBeenCalledWith(
      expect.arrayContaining(['pricing']),
      expect.objectContaining({ includePrivate: false, limit: 4 }),
    );
  });

  it('reads a period the question names, whatever its notes are about', () => {
    const deps = makeDeps({ getCandidateNotes: candidatesFrom([ROADMAP]) });
    const found = lookup('What did I work on today?', deps);

    expect(found.notes).toEqual([ROADMAP]);
    expect(found.period).toMatchObject({ total: 1, matched: false });
    expect(jest.mocked(deps.getCandidateNotes).mock.calls[0][1].window).toBeDefined();
  });

  it('finds nothing for a question naming neither a topic nor a period', () => {
    const deps = makeDeps();
    const found = lookup('What did we decide?', deps);

    expect(found.notes).toEqual([]);
    expect(deps.getCandidateNotes).not.toHaveBeenCalled();
  });

  it('keeps a private note out of a request that leaves the phone, whatever the repository returns', () => {
    const deps = makeDeps({ getCandidateNotes: candidatesFrom([SECRET, PRICING]) });

    expect(lookup('pricing', deps).notes).toEqual([PRICING]);
    expect(lookup('pricing', deps, true).notes).toEqual([SECRET, PRICING]);
  });

  it('sends a note with no text of its own only when its transcript says something', () => {
    const empty = makeNote({ id: 4, title: 'Failed recording' });
    const spoken = makeNote({ id: 5, title: 'Pricing sync' });
    const deps = makeDeps({
      getCandidateNotes: candidatesFrom([empty, spoken]),
      getNoteTranscript: jest.fn((id: number) => (id === 5 ? 'Dana: pricing is final.' : '')),
    });
    const found = lookup('pricing', deps);

    expect(found.notes).toEqual([spoken]);
    expect(found.transcripts.get(5)).toBe('Dana: pricing is final.');
  });

  it('stops at the most notes asked for', () => {
    const third = makeNote({ id: 6, title: 'Pricing recap', content: 'Recap.' });
    const deps = makeDeps({ getCandidateNotes: candidatesFrom([PRICING, ROADMAP, third]) });

    expect(lookup('pricing', deps).notes).toEqual([PRICING, ROADMAP]);
  });

  it('lets a failed note read reach the caller', () => {
    const deps = makeDeps({
      getCandidateNotes: jest.fn(() => {
        throw new Error('database is locked');
      }),
    });

    expect(() => lookup('pricing', deps)).toThrow('database is locked');
  });
});

describe('lookupCalendar', () => {
  it('is null when no calendar is connected', () => {
    const deps = makeDeps({ getConnectedCalendarAccounts: jest.fn(() => []) });

    expect(lookupCalendar(deps, NOW)).toBeNull();
    expect(deps.getCalendarEvents).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the accounts cannot be read',
      {
        getConnectedCalendarAccounts: jest.fn((): GoogleCalendarAccount[] => {
          throw new Error('store');
        }),
      },
    ],
    [
      'no connected calendar can be used',
      { getConnectedCalendarAccounts: jest.fn(() => [DISCONNECTED]) },
    ],
    [
      'the events cannot be read',
      {
        getCalendarEvents: jest.fn((): GoogleCalendarEvent[] => {
          throw new Error('sqlite');
        }),
      },
    ],
  ])('is unavailable when %s', (_label, overrides) => {
    expect(lookupCalendar(makeDeps(overrides), NOW)).toBe('unavailable');
  });

  it('reads only the usable calendars, and says so first', () => {
    const deps = makeDeps({
      getConnectedCalendarAccounts: jest.fn(() => [CONNECTED, DISCONNECTED]),
    });
    const onReading = jest.fn();

    expect(lookupCalendar(deps, NOW, onReading)).toEqual([STANDUP]);
    expect(onReading).toHaveBeenCalledTimes(1);
    expect(deps.getCalendarEvents).toHaveBeenCalledWith([CONNECTED], NOW);
  });
});
