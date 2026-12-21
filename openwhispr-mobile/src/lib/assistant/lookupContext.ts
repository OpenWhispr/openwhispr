import type {
  ChatCandidateNotes,
  ChatCandidateOptions,
  GoogleCalendarAccount,
  GoogleCalendarEvent,
  Note,
} from '@/data';
import { canUseCalendar } from '@/lib/calendar/calendarAccountStatus';
import {
  lacksNoteText,
  parseChatQuery,
  type ChatCalendar,
  type ChatFollowUp,
  type ChatNotesPeriod,
  type ChatQuery,
  type ChatTimeScope,
} from '@/lib/chat/chatContext';

// The notes and calendar events a question is about, read on this phone. Chat builds its request
// from them, and so does the keyboard's assistant.

const NO_NOTES: ChatCandidateNotes = { notes: [], total: 0 };
// An all-day event is stored as UTC midnight to UTC midnight, so west of UTC today's ends before
// the local day does. A day's lookback keeps it; chatContext drops the events that have ended.
const CALENDAR_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export interface LookupDeps {
  getCandidateNotes: (terms: string[], options: ChatCandidateOptions) => ChatCandidateNotes;
  /** The note as stored, deleted or not, or null when there is none. */
  getNote: (noteId: number) => Note | null;
  /** The note's transcript, formatted for a model, or '' when it has none. */
  getNoteTranscript: (noteId: number) => string;
  getConnectedCalendarAccounts: () => GoogleCalendarAccount[];
  getCalendarEvents: (accounts: GoogleCalendarAccount[], now: Date) => GoogleCalendarEvent[];
}

// Required lazily, as ReasoningService does, so importing this module doesn't pull SQLite and the
// stores into the importer's graph.
export const createDefaultLookupDeps = (): LookupDeps => ({
  getCandidateNotes: (terms, options) => {
    const { notesRepository } = require('@/data') as typeof import('@/data');
    return notesRepository.getChatCandidateNotes(terms, options);
  },
  getNote: (noteId) => {
    const { notesRepository } = require('@/data') as typeof import('@/data');
    return notesRepository.getNoteById(noteId);
  },
  getNoteTranscript: (noteId) => {
    const { notesRepository } = require('@/data') as typeof import('@/data');
    const segments = notesRepository.getSegments(noteId);
    if (segments.length === 0) return '';
    const { formatTranscriptForExport } =
      require('@/lib/diarization/transcriptDisplay') as typeof import('@/lib/diarization/transcriptDisplay');
    const { buildMeetingNotesInput } =
      require('@/lib/notes/meetingNotesInput') as typeof import('@/lib/notes/meetingNotesInput');
    // Formatted as the note's own chat sends it; the note's title already heads its block.
    return buildMeetingNotesInput({
      transcript: formatTranscriptForExport({
        segments,
        speakers: notesRepository.getSpeakers(noteId),
      }),
    });
  },
  getConnectedCalendarAccounts: () => {
    const { useGoogleCalendarStore } =
      require('@/store/useGoogleCalendarStore') as typeof import('@/store/useGoogleCalendarStore');
    return useGoogleCalendarStore.getState().accounts;
  },
  getCalendarEvents: (accounts, now) => {
    const { calendarRepository } = require('@/data') as typeof import('@/data');
    const { getMeetingCalendarEventSuggestions } =
      require('@/lib/calendar/meetingSuggestions') as typeof import('@/lib/calendar/meetingSuggestions');
    return getMeetingCalendarEventSuggestions(
      accounts,
      calendarRepository,
      now,
      // The repository already reads the bounded seven-day cache. Limit the formatted
      // prompt instead, so later events aren't silently lost before omissions are counted.
      Infinity,
      CALENDAR_LOOKBACK_MS,
    );
  },
});

/**
 * The cached events of the calendars that can be read. A calendar that can't be read is reported
 * as unavailable, so the notes can still answer. `onReading` runs before the events are read,
 * which only happens when a usable calendar is connected.
 */
export const lookupCalendar = (
  deps: Pick<LookupDeps, 'getConnectedCalendarAccounts' | 'getCalendarEvents'>,
  now: Date,
  onReading?: () => void,
): ChatCalendar => {
  let accounts: GoogleCalendarAccount[];
  try {
    accounts = deps.getConnectedCalendarAccounts();
  } catch {
    return 'unavailable';
  }
  if (accounts.length === 0) return null;
  const usable = accounts.filter(canUseCalendar);
  if (usable.length === 0) return 'unavailable';
  onReading?.();
  try {
    return deps.getCalendarEvents(usable, now);
  } catch {
    return 'unavailable';
  }
};

export interface FoundNotes {
  /** The notes to send. */
  notes: Note[];
  /** How many notes match, or with a period how many it holds. */
  total: number;
  /** Null when the notes were searched for across every note. */
  period: ChatNotesPeriod | null;
  /** Set when the notes are the ones the latest answer named, read again for a follow-up. */
  followUp?: ChatFollowUp;
}

export interface NotesLookup extends FoundNotes {
  /**
   * Transcripts by note id, of the notes sent that have no text of their own or that matched in
   * their transcript.
   */
  transcripts: Map<number, string>;
}

// A period's notes are all read, the ones matching the question's words first, since the words
// that ask about a period ("What did I work on today?") rarely name what is in it. "Recently" only
// hints at a period, so when none of its notes match, every note is searched, and its notes are
// read only when that finds nothing either. A note is found only once `pick` keeps it, so an
// empty match (a failed recording) decides nothing.
const findNotes = (
  { terms, scope }: ChatQuery,
  find: (terms: string[], window?: ChatTimeScope) => ChatCandidateNotes,
  pick: (notes: Note[]) => Note[],
): FoundNotes => {
  const searchAll = (): FoundNotes => {
    const found = terms.length > 0 ? find(terms) : NO_NOTES;
    return { notes: pick(found.notes), total: found.total, period: null };
  };
  if (!scope) return searchAll();

  const matches = terms.length > 0 ? pick(find(terms, scope).notes) : [];
  if (matches.length === 0 && scope.soft) {
    const everywhere = searchAll();
    if (everywhere.notes.length > 0) return everywhere;
  }
  const inPeriod = find([], scope);
  const matchIds = new Set(matches.map((note) => note.id));
  return {
    notes: pick([...matches, ...inPeriod.notes.filter((note) => !matchIds.has(note.id))]),
    total: inPeriod.total,
    period: { scope, total: inPeriod.total, matched: matches.length > 0 },
  };
};

export interface NotesLookupInput {
  query: ChatQuery;
  /** Private notes may be read only when the request stays on this phone. */
  includePrivate: boolean;
  maxNotes: number;
  /** The notes a follow-up with no topic of its own is about, read again when they still can be. */
  followUp?: ChatFollowUp | null;
}

// Only notes whose words match, or that were made in the period the question names, are found: a
// question about something else gets no notes rather than unrelated ones.
export const lookupNotes = (
  { query, includePrivate, maxNotes, followUp }: NotesLookupInput,
  deps: Pick<LookupDeps, 'getCandidateNotes' | 'getNote' | 'getNoteTranscript'>,
): NotesLookup => {
  // Spare candidates let empty recordings be skipped without losing useful matches.
  const matchPool = maxNotes * 2;
  // The repository already filters private notes; this keeps them out whatever it returns.
  const allowed = (notes: Note[]): Note[] =>
    includePrivate ? notes : notes.filter((note) => note.isPrivate !== 1);
  // Transcripts of the notes with no text of their own, read once whether a note is sent or passed
  // over for having nothing in it, and of the notes sent that matched in their transcript.
  const transcripts = new Map<number, string>();
  const transcriptMatches = new Set<number>();
  const hasContent = (note: Note): boolean => {
    if (!lacksNoteText(note)) return true;
    const transcript = transcripts.get(note.id) ?? deps.getNoteTranscript(note.id);
    transcripts.set(note.id, transcript);
    return transcript.trim() !== '';
  };
  // The repository ranks by how well, and how rarely, the terms match the title, the text, the
  // summary and the transcript, so its order stands. It stops at the notes it keeps, so no spare
  // transcript is read.
  const pick = (candidates: Note[]): Note[] => {
    const picked: Note[] = [];
    for (const note of allowed(candidates)) {
      if (picked.length >= maxNotes) break;
      if (hasContent(note)) picked.push(note);
    }
    return picked;
  };
  // A deleted note, or one from a team the user left, can't be read again.
  const readAgain = (noteIds: number[]): Note[] =>
    noteIds.flatMap((noteId) => {
      const note = deps.getNote(noteId);
      return note && !note.deletedAt && note.leftTeam !== 1 ? [note] : [];
    });

  const carried = followUp ? pick(readAgain(followUp.noteIds)) : [];
  if (followUp && carried.length > 0) {
    for (const note of carried) {
      if (!transcripts.has(note.id)) transcripts.set(note.id, deps.getNoteTranscript(note.id));
    }
    return { notes: carried, total: carried.length, period: null, followUp, transcripts };
  }
  const found = findNotes(
    query,
    (terms, window) => {
      const candidates = deps.getCandidateNotes(terms, {
        includePrivate,
        limit: matchPool,
        window,
      });
      candidates.transcriptMatchIds?.forEach((id) => transcriptMatches.add(id));
      return candidates;
    },
    pick,
  );
  // A note found through what was said in it is sent with those lines, not its summary alone.
  for (const note of found.notes) {
    if (transcriptMatches.has(note.id) && !transcripts.has(note.id)) {
      transcripts.set(note.id, deps.getNoteTranscript(note.id));
    }
  }
  return { ...found, transcripts };
};

export interface LookupContextInput {
  question: string;
  now: Date;
  includePrivate: boolean;
  maxNotes: number;
}

export interface LookupContext extends NotesLookup {
  query: ChatQuery;
  calendar: ChatCalendar;
}

/** The calendar and the notes a question is about, in one read. Throws when the notes can't be read. */
export const lookupContext = (
  { question, now, includePrivate, maxNotes }: LookupContextInput,
  deps: LookupDeps = createDefaultLookupDeps(),
): LookupContext => {
  const query = parseChatQuery(question, now);
  const calendar = lookupCalendar(deps, now);
  return { query, calendar, ...lookupNotes({ query, includePrivate, maxNotes }, deps) };
};
