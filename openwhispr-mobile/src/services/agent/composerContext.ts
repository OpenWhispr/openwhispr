import type { AuthUser } from '@/lib/authClient';
import type { InferenceSelection } from '@/lib/mobileProviders';
import type { ProcessingMode, UserConfig } from '@/types';
import {
  createDefaultLookupDeps,
  lookupCalendar,
  lookupNotes,
  type LookupDeps,
  type NotesLookup,
} from '@/lib/assistant/lookupContext';
import {
  formatCalendarDigest,
  formatUserContext,
  parseChatQuery,
  type CalendarDigest,
} from '@/lib/chat/chatContext';
import { USER_CONTEXT_HEADING } from './composerPrompt';
import { cloudAccessFor, workflowSelection } from '@/lib/aiWorkflows';
import { isNoteChatEnabled } from '@/lib/dictationAgent';

// The keyboard's card is small and its request is one of many a day, so it carries far less than
// a Chat question does: two notes, cut short, and the next week of the calendar.
const MAX_NOTES = 2;
const NOTE_CHAR_CAP = 1_500;
const NOTE_CHAR_BUDGET = 3_000;
const CALENDAR_CHAR_BUDGET = 1_500;
const CALENDAR_WINDOW_HOURS = 7 * 24;

// Each cue is a phrase about the user's own time or their own notes, never a look-alike word:
// "free", "tomorrow", "call" and "we agreed" turn up in instructions that ask for neither ("feel
// free to reach out", "tell her the call went well", "tell him we agreed on Friday"), and a match
// sends calendar or note text with the request. Written for dictated text, so apostrophes are
// optional. English only, like the note search's own parsing, and a question no phrase here
// covers ("who owns the migration") gets no context.
const APOSTROPHE = "['’]";
const EVENT = String.raw`(?:meeting|call|appointment)s?`;
const DAYPART = String.raw`(?:day|morning|afternoon|evening|week|tomorrow|today)`;
const CLOCK = String.raw`\d{1,2}(?::\d{2}\b|(?::\d{2})?\s*(?:[ap]\.?m\b|o${APOSTROPHE}?clock\b))`;
// The user's own time ("tell him I'm free after my 2pm", "when is my next meeting").
const SCHEDULE_CUE = new RegExp(
  [
    String.raw`\bmy\s+(?:calendar|schedule|availability)\b(?!\s+(?:link|invite|url))`,
    String.raw`\bmy\s+(?:next|first|last)\s+${EVENT}\b`,
    String.raw`\b(?:after|before|until|till|between|around)\s+my\s+(?:[\w-]+\s+)?${EVENT}\b`,
    String.raw`\b(?:when|what\s+time)(?:${APOSTROPHE}?s|\s+is|\s+does|\s+are|\s+do)\s+my\s+(?:[\w-]+\s+){0,2}?(?:${EVENT}|${DAYPART})\b`,
    String.raw`\b(?:am\s+i|when\s+i${APOSTROPHE}?m|when\s+i\s+am|if\s+i${APOSTROPHE}?m|times?\s+i${APOSTROPHE}?m)\s+(?:still\s+|not\s+|next\s+|double\s+)?(?:free|available|busy|booked)\b`,
    String.raw`\b(?:i${APOSTROPHE}?m|i\s+am|i${APOSTROPHE}?ll\s+be|i\s+will\s+be)\s+(?:still\s+|not\s+)?(?:free|available)\b(?!\s+(?:to\b|of\b|from\b|for\s+(?:hire|comment)|on\s+slack|in\s+\d))`,
    String.raw`\bmy\s+${CLOCK}`,
    String.raw`\bwhat(?:${APOSTROPHE}?s|\s+is|\s+do\s+i\s+have)\s+(?:next\s+)?on\s+(?:my\s+(?:plate|agenda|${DAYPART})|for\s+(?:today|tomorrow|tonight))\b`,
    String.raw`\bwhat\s+(?:do\s+i\s+have|have\s+i\s+got)\s+(?:on\s+)?(?:today|tomorrow|tonight|this|next)\b`,
    String.raw`\b(?:do|will)\s+i\s+have\s+(?:anything|something|time|any\s+${EVENT}|an?\s+${EVENT})\b`,
    String.raw`\b(?:what|which|how\s+many)\s+${EVENT}\s+do\s+i\s+have\b`,
    String.raw`\bwhat(?:${APOSTROPHE}?s|\s+is|\s+does)\s+my\s+${DAYPART}\b|\bis\s+my\s+${DAYPART}\b`,
    String.raw`\b(?:who|when|where)\s+am\s+i\s+meeting\b`,
    String.raw`\bwhen\s+(?:am\s+i|are\s+we)\s+(?:free|available|meeting)\b`,
    String.raw`\bcan\s+i\s+(?:make|do)\s+(?:an?\s+)?${CLOCK}`,
  ].join('|'),
  'i',
);
const GATHERING = String.raw`(?:meeting|call|sync|stand-?up|1:1|one-on-one|kickoff|review|interview|retro|discussion)`;
const DAYS = String.raw`(?:today|yesterday|last\s+week|this\s+morning)${APOSTROPHE}?s`;
const SAID = String.raw`(?:said|decided|agreed|discussed|mentioned|promised|talked\s+about|settled\s+on|concluded)`;
// Something the user's notes hold ("what did we decide about pricing", "the numbers from the Acme
// kickoff"). Asking what was said counts; saying it ("tell him we agreed on Friday") does not.
const NOTES_CUE = new RegExp(
  [
    String.raw`\b(?:my|our)\s+(?:\w+\s+)?notes\b`,
    String.raw`\bnotes\s+(?:from|on|about)\b`,
    String.raw`\b${GATHERING}\s+(?:notes|recap|summary|transcript)\b`,
    String.raw`\bwhat\s+(?:did|was|were)\s+(?!you\b)(?:\w+\s+){1,4}?(?:say|said|decided?|agreed?|discuss(?:ed)?|mention(?:ed)?|promised?|conclude[ds]?|settled?)\b`,
    String.raw`\b(?:what|everything)\s+(?!you\b)[\w-]+\s+${SAID}\b`,
    String.raw`\bwhat\s+happened\s+(?:in|at|on|during|with)\b`,
    String.raw`\b(?:notes?|items|steps|numbers?|figures?|decisions?|takeaways?|points?|outcomes?|feedback|details?|dates?|deadlines?)\s+from\s+(?:the|my|our|${DAYS}|yesterday|today)\b`,
    String.raw`\b(?:recap|summar(?:y|ize|ise))\s+(?:of\s+)?(?:the|my|our|${DAYS})\s+(?:[\w-]+\s+){0,3}?(?:${GATHERING}|notes)\b`,
    String.raw`\baction\s+items\b`,
  ].join('|'),
  'i',
);
// A question the message puts to someone else ("ask the vet when is my dog ready") is theirs to
// answer, whatever cue its words match.
const ASKED_OF_SOMEONE =
  /\bask\s+(?:(?!if\b|whether\b|to\b|for\b|about\b)[\w'’]+\s+){0,2}?(?:what|when|who|where|which|how|will|do|did|am|is|can)/i;
// Words that say who a message is for or how it goes out. A chat question has none; an
// instruction usually does, and a note matching only "send" or "her" was never asked for.
const ADDRESSING_WORDS = new Set([
  'tell',
  'ask',
  'say',
  'send',
  'email',
  'text',
  'message',
  'reply',
  'write',
  'remind',
  'let',
  'know',
  'give',
  'get',
  'got',
  'pull',
  'him',
  'her',
  'them',
  'team',
  'everyone',
  'recap',
  'summary',
  'summarize',
  'summarise',
  'action',
  'items',
  'notes',
  'note',
]);

/** Why the assistant can't read the user's notes and calendar, whatever its switch says. */
export type ComposerContextBlock = 'localMode' | 'chatOff' | 'chatOnDevice' | 'signIn';

/**
 * What keeps the assistant from the user's notes and calendar, or null when nothing does. Notes go
 * to a model only where the user's Chat may send notes off this phone: not in Local Mode, not
 * with Chat off or kept on this iPhone, and on OpenWhispr Cloud only for a signed-in account.
 * `agentRoute` is the route a request was started on; left out, it is the one a new request would
 * take.
 */
export function composerContextBlock(
  config: UserConfig | null,
  activeMode: ProcessingMode,
  user: AuthUser | null,
  agentRoute?: InferenceSelection,
): ComposerContextBlock | null {
  if (activeMode === 'private') return 'localMode';
  if (config && !isNoteChatEnabled(config)) return 'chatOff';
  const access = cloudAccessFor(user);
  if (workflowSelection(config, 'noteChat', activeMode, access).mode === 'local') {
    return 'chatOnDevice';
  }
  const route = agentRoute ?? workflowSelection(config, 'agent', activeMode, access);
  return route.mode === 'providers' || access === 'account' ? null : 'signIn';
}

/** Whether the assistant reads the user's notes and calendar for a request: its switch, where it can apply. */
export function dictationAgentUsesNotes(
  config: UserConfig | null,
  activeMode: ProcessingMode,
  user: AuthUser | null,
  agentRoute?: InferenceSelection,
): boolean {
  // Nothing is read before the config has loaded: the switch may be off in it.
  if (!config || !(config.dictationAgentUseNotes ?? true)) return false;
  return composerContextBlock(config, activeMode, user, agentRoute) === null;
}

export interface ComposerContext {
  /** The USER CONTEXT text. */
  text: string;
  /** The notes it quotes, checked again before the text is sent with a later request. */
  noteIds: number[];
}

// The calendar's accounts are read from this phone's copy, not the store the calendar screens
// fill: a launch from the keyboard may not have opened one.
const createComposerLookupDeps = (): LookupDeps => ({
  ...createDefaultLookupDeps(),
  getConnectedCalendarAccounts: () => {
    const { calendarRepository } = require('@/data') as typeof import('@/data');
    return calendarRepository.getAccounts();
  },
});

// The notes an instruction asks about. A topic is searched for across every note: a period the
// instruction also names ("tell Sam today what we decided about pricing") is as likely about the
// message as about the notes. The period's own notes are read only when the topic finds nothing,
// or there is no topic ("what did we discuss yesterday").
const findComposerNotes = (
  instruction: string,
  now: Date,
  deps: LookupDeps,
): { found: NotesLookup; terms: string[] } | null => {
  const { terms: words, scope } = parseChatQuery(instruction, now);
  const terms = words.filter((term) => !ADDRESSING_WORDS.has(term));
  const options = { includePrivate: false, maxNotes: MAX_NOTES };
  if (terms.length > 0) {
    const found = lookupNotes({ query: { terms, scope: null }, ...options }, deps);
    if (found.notes.length > 0) return { found, terms };
  }
  if (!scope) return null;
  return { found: lookupNotes({ query: { terms: [], scope }, ...options }, deps), terms: [] };
};

/**
 * The USER CONTEXT for a spoken instruction: the calendar when it asks about the user's time,
 * the matching notes when it points at something they hold. Null when it does neither or nothing
 * was found. Private notes are never read: the request leaves the phone. A failed read
 * leaves the request without context rather than failing it.
 */
export function lookupComposerContext(
  instruction: string,
  now: Date = new Date(),
  deps: LookupDeps = createComposerLookupDeps(),
): ComposerContext | null {
  try {
    if (ASKED_OF_SOMEONE.test(instruction)) return null;
    const wantsNotes = NOTES_CUE.test(instruction);
    const wantsCalendar = SCHEDULE_CUE.test(instruction);
    if (!wantsNotes && !wantsCalendar) return null;
    const lookup = wantsNotes ? findComposerNotes(instruction, now, deps) : null;
    const notes = lookup?.found.notes ?? [];
    const text = formatUserContext({
      notes,
      calendar: wantsCalendar ? lookupCalendar(deps, now) : null,
      now,
      terms: lookup?.terms ?? [],
      period: lookup?.found.period ?? undefined,
      transcripts: lookup?.found.transcripts,
      noteCharBudget: NOTE_CHAR_BUDGET,
      noteCharCap: NOTE_CHAR_CAP,
      calendarCharBudget: CALENDAR_CHAR_BUDGET,
    });
    return text ? { text, noteIds: notes.map((note) => note.id) } : null;
  } catch {
    return null;
  }
}

/**
 * The calendar for a keyboard that runs the assistant itself, with the app not running: it can't
 * read the database, so the app leaves it the coming week's meetings and the rules for using
 * them. `cue` and `skipCue` are the patterns above as text, so both sides attach the calendar to
 * the same instructions. Notes are never part of it.
 */
export interface KeyboardCalendarContext extends CalendarDigest {
  heading: string;
  cue: string;
  skipCue: string;
  /** The zone the lines' times are written in; the keyboard drops them in any other. */
  utcOffsetMinutes: number;
}

/** Null when no calendar can be read. */
export function buildKeyboardCalendarContext(
  now: Date = new Date(),
  deps: LookupDeps = createComposerLookupDeps(),
): KeyboardCalendarContext | null {
  try {
    const calendar = lookupCalendar(deps, now);
    if (!Array.isArray(calendar)) return null;
    return {
      heading: USER_CONTEXT_HEADING,
      cue: SCHEDULE_CUE.source,
      skipCue: ASKED_OF_SOMEONE.source,
      utcOffsetMinutes: -now.getTimezoneOffset(),
      ...formatCalendarDigest(calendar, now, CALENDAR_WINDOW_HOURS, CALENDAR_CHAR_BUDGET),
    };
  } catch {
    return null;
  }
}

/**
 * Whether every note a context quotes may still be sent: a note deleted, made private or left with
 * its team since is not, and neither is one that can't be read.
 */
export function composerContextNotesReadable(
  noteIds: number[],
  deps: LookupDeps = createDefaultLookupDeps(),
): boolean {
  try {
    return noteIds.every((noteId) => {
      const note = deps.getNote(noteId);
      return !!note && note.isPrivate !== 1 && !note.deletedAt && note.leftTeam !== 1;
    });
  } catch {
    return false;
  }
}
