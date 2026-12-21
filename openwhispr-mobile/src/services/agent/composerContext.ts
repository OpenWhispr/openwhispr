import type { AuthUser } from '@/lib/authClient';
import type { InferenceSelection } from '@/lib/mobileProviders';
import type { ProcessingMode, UserConfig } from '@/types';
import {
  createDefaultLookupDeps,
  lookupCalendar,
  lookupNotes,
  type LookupDeps,
} from '@/lib/assistant/lookupContext';
import { formatUserContext, parseChatQuery } from '@/lib/chat/chatContext';
import { cloudAccessFor, workflowSelection } from '@/lib/aiWorkflows';
import { isNoteChatEnabled } from '@/lib/dictationAgent';

// The keyboard's card is small and its request is one of many a day, so it carries far less than
// a Chat question does: two notes, cut short, and the next 48 hours of the calendar.
const MAX_NOTES = 2;
const NOTE_CHAR_CAP = 1_500;
const NOTE_CHAR_BUDGET = 3_000;
const CALENDAR_CHAR_BUDGET = 1_500;

// Each cue is a phrase about the user's own time or their own notes, never a lone word: "free",
// "tomorrow", "call" and "note" turn up in instructions that ask for neither ("feel free to reach
// out", "tell her the call went well"), and a match sends calendar or note text with the request.
// English only, like the note search's own parsing.
const APOSTROPHE = "['’]";
// The user's own time ("tell him I'm free after my 2pm", "when is my next meeting").
const SCHEDULE_CUE = new RegExp(
  [
    String.raw`\bmy\s+(?:calendar|schedule|availability)\b`,
    String.raw`\bmy\s+(?:(?:next|first|last)\s+)?(?:meetings?|calls?|appointments?)\b`,
    String.raw`\b(?:i${APOSTROPHE}?m|i\s+am|am\s+i|i${APOSTROPHE}?ll\s+be|i\s+will\s+be|we${APOSTROPHE}?re|we\s+are|are\s+we)\s+(?:still\s+|not\s+)?(?:free|available|busy|booked)\b`,
    String.raw`\bmy\s+\d{1,2}(?::\d{2}\b|(?::\d{2})?\s*(?:[ap]\.?m\b\.?|o${APOSTROPHE}?clock\b))`,
    String.raw`\bwhat(?:${APOSTROPHE}s|\s+is|\s+do\s+i\s+have)\s+on\s+(?:my|for\s+(?:today|tomorrow|tonight))\b`,
    String.raw`\bwhat\s+do\s+i\s+have\s+(?:today|tomorrow|tonight|this|next)\b`,
    String.raw`\bwhen\s+(?:am\s+i|are\s+we|do\s+i|do\s+we)\b`,
  ].join('|'),
  'i',
);
const GATHERING = String.raw`(?:meeting|call|sync|stand-?up|1:1|one-on-one|kickoff|review|interview|retro|discussion)`;
// Something the user's notes hold ("what did we decide about pricing", "from the Acme kickoff").
const NOTES_CUE = new RegExp(
  [
    String.raw`\b(?:my|our)\s+(?:\w+\s+)?notes\b`,
    String.raw`\bnotes\s+(?:from|on|about)\b`,
    String.raw`\b${GATHERING}\s+(?:notes|recap|summary|transcript)\b`,
    String.raw`\bwhat\s+(?:did|was|were)\s+(?:\w+\s+){1,4}?(?:say|said|decided?|agreed?|discuss(?:ed)?|mention(?:ed)?|promised?|conclude[ds]?|settled?)\b`,
    String.raw`\b(?:what|as|like)\s+(?:we|they)\s+(?:decided|agreed|discussed|talked\s+about)\b`,
    String.raw`\bwhat\s+[\w-]+\s+(?:said|decided|agreed|discussed|mentioned|promised)\s+(?:about|on|regarding|in|at|during)\b`,
    String.raw`\bwe\s+(?:decided|agreed|discussed|talked\s+about|settled\s+on|concluded)\b`,
    String.raw`\bfrom\s+(?:the|my|our|(?:today|yesterday|last\s+week|this\s+morning)${APOSTROPHE}s)\s+(?:[\w-]+\s+){0,3}?${GATHERING}\b`,
    String.raw`\b(?:recap|summar(?:y|ize|ise))\b[^.?!]{0,40}\b(?:${GATHERING}|notes)\b`,
    String.raw`\baction\s+items\b`,
  ].join('|'),
  'i',
);

/** Why the assistant can't read the user's notes and calendar, whatever its switch says. */
export type ComposerContextBlock = 'localMode' | 'chatOff' | 'chatOnDevice' | 'signIn';

/**
 * What keeps the assistant from the user's notes and calendar, or null when nothing does. Notes go
 * to a model only where the user's Chat already sends them: not in Local Mode, not with Chat off
 * or kept on this iPhone, and on OpenWhispr Cloud only for a signed-in account. `agentRoute` is
 * the route a request was started on; left out, it is the one a new request would take.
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

/**
 * The USER CONTEXT for a spoken instruction: the calendar when it asks about the user's time,
 * the matching notes when it points at something they hold. Null when it does neither or nothing
 * was found. Private notes are never read: the request leaves the phone. A failed read
 * leaves the request without context rather than failing it.
 */
export function lookupComposerContext(
  instruction: string,
  now: Date = new Date(),
  deps: LookupDeps = createDefaultLookupDeps(),
): ComposerContext | null {
  try {
    const query = parseChatQuery(instruction, now);
    // A period alone ("tell mom I can't come today") asks for neither: it only narrows a note
    // search a cue asked for.
    const wantsNotes =
      NOTES_CUE.test(instruction) && (query.terms.length > 0 || query.scope !== undefined);
    const wantsCalendar = SCHEDULE_CUE.test(instruction);
    if (!wantsNotes && !wantsCalendar) return null;
    const found = wantsNotes
      ? lookupNotes({ query, includePrivate: false, maxNotes: MAX_NOTES }, deps)
      : null;
    const notes = found?.notes ?? [];
    const text = formatUserContext({
      notes,
      calendar: wantsCalendar ? lookupCalendar(deps, now) : null,
      now,
      terms: query.terms,
      transcripts: found?.transcripts,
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
