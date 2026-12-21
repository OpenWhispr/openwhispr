import type { AuthUser } from '@/lib/authClient';
import type { ProcessingMode, UserConfig } from '@/types';
import {
  createDefaultLookupDeps,
  lookupCalendar,
  lookupNotes,
  type LookupDeps,
} from '@/lib/assistant/lookupContext';
import { formatUserContext, parseChatQuery } from '@/lib/chat/chatContext';
import { isChatEnabled } from '@/lib/dictationAgent';

// The keyboard's card is small and its request is one of many a day, so it carries far less than
// a Chat question does: two notes, cut short, and the next 48 hours of the calendar.
const MAX_NOTES = 2;
const NOTE_CHAR_CAP = 1_500;
const NOTE_CHAR_BUDGET = 3_000;
const CALENDAR_CHAR_BUDGET = 1_500;

// What asks about the user's time ("tell him I'm free after my 2pm"). The note search drops these
// words, so they are checked for here.
const SCHEDULE_CUE =
  /\b(?:calendar|schedule[ds]?|meetings?|busy|free|available|availability|appointments?|today|tonight|tomorrow|(?:this|next)\s+week|my\s+\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)\b/i;
// What points at something the user's notes hold. Nearly every instruction has words a note
// somewhere matches ("tell", "thanks"), so without one of these, or a period ("yesterday"), no
// note is read: unrelated notes would be sent with a request that never asked for them.
const NOTES_CUE =
  /\b(?:notes?|meetings?|calls?|syncs?|stand-?ups?|1:1|one-on-one|discuss(?:ed|ion|ions)?|decid(?:e|ed)|decisions?|agreed|talked|said|mentioned|promised|action\s+items?|next\s+steps|follow(?:-|\s)?ups?|summar(?:y|ize|ise)|recap|transcript)\b/i;

/**
 * Whether the assistant may read the user's notes and calendar for a request. Not in Local Mode,
 * where nothing on the keyboard can ask before notes leave the phone, not for onboarding's
 * anonymous session, and not with Chat turned off, which is where the user agrees to notes being
 * sent to a model.
 */
export function dictationAgentUsesNotes(
  config: UserConfig | null,
  activeMode: ProcessingMode,
  user: Pick<AuthUser, 'isAnonymous'> | null | undefined,
): boolean {
  if (activeMode === 'private') return false;
  // Bring Your Own Key needs no account; OpenWhispr Cloud needs a real one.
  if (user?.isAnonymous || (activeMode === 'cloud' && !user)) return false;
  return (config?.dictationAgentUseNotes ?? true) && isChatEnabled(config);
}

/**
 * The USER CONTEXT text for a spoken instruction: the calendar when it asks about the user's time,
 * the matching notes when it points at something they hold. Null when it does neither or nothing
 * was found. Private notes are never read: the request leaves the phone. A failed read
 * leaves the request without context rather than failing it.
 */
export function lookupComposerContext(
  instruction: string,
  now: Date = new Date(),
  deps?: LookupDeps,
): string | null {
  const lookup = deps ?? createDefaultLookupDeps();
  try {
    const query = parseChatQuery(instruction, now);
    const wantsNotes = !!query.scope || (query.terms.length > 0 && NOTES_CUE.test(instruction));
    const wantsCalendar = !!query.scope || SCHEDULE_CUE.test(instruction);
    if (!wantsNotes && !wantsCalendar) return null;
    const found = wantsNotes
      ? lookupNotes({ query, includePrivate: false, maxNotes: MAX_NOTES }, lookup)
      : null;
    return formatUserContext({
      notes: found?.notes ?? [],
      calendar: wantsCalendar ? lookupCalendar(lookup, now) : null,
      now,
      terms: query.terms,
      transcripts: found?.transcripts,
      noteCharBudget: NOTE_CHAR_BUDGET,
      noteCharCap: NOTE_CHAR_CAP,
      calendarCharBudget: CALENDAR_CHAR_BUDGET,
    });
  } catch {
    return null;
  }
}
