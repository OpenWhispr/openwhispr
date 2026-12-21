import type { GoogleCalendarEvent, Note } from '@/data';
import {
  createDefaultLookupDeps,
  lookupCalendar,
  lookupNotes,
  type FoundNotes,
  type LookupDeps,
} from '@/lib/assistant/lookupContext';
import type { InferenceRoute, InferenceSelection } from '@/lib/mobileProviders';
import { isLocalContextLimitError } from '@/lib/localReasoning';
import { tryParseNoteTimestamp } from '@/lib/parseNoteTimestamp';
import { abortError } from '@/services/providers/NativeProviderTransport';
import type { ReasoningResponse, ReasoningRoutingOptions } from '@/types';
import {
  countPeriodNotes,
  formatChatTime,
  isInChatCalendarWindow,
  markCitedSources,
  parseChatQuery,
  type ChatFollowUp,
  type ChatPayload,
} from './chatContext';
import { ChatEmptyAnswerError, ChatNotesReadError } from './chatErrorMessage';
import type { ChatMessage, ChatSource, ChatStep, ChatStepId } from './types';
import { buildBudgetedChatPayload, resolveChatBudget } from './chatBudget';

const CONTEXT_LIMIT_NOTE_CHAR_BUDGET = 3_000;
export interface ChatTurnInput {
  question: string;
  history: ChatMessage[];
  signal: AbortSignal;
  allowCloudFallback: boolean;
  onSteps: (steps: ChatStep[]) => void;
  now?: Date;
}

export interface ChatTurnResult {
  text: string;
  steps: ChatStep[];
  sources: ChatSource[];
}

export interface ChatModelRequest {
  systemPrompt: string;
  text: string;
  signal?: AbortSignal;
  routing?: ReasoningRoutingOptions;
  inferenceRoute?: InferenceRoute;
}

export interface ChatTurnDeps extends LookupDeps {
  isNotePrivate: (noteId: number) => boolean;
  chat: (request: ChatModelRequest) => Promise<ReasoningResponse>;
  getChatSelection: () => InferenceSelection | undefined;
}

// Required lazily, as ReasoningService does, so importing this module doesn't pull SQLite and the
// stores into the chat store's import graph.
export const createDefaultChatTurnDeps = (): ChatTurnDeps => ({
  ...createDefaultLookupDeps(),
  isNotePrivate: (noteId) => {
    const { notesRepository } = require('@/data') as typeof import('@/data');
    // Missing, deleted and revoked notes are no longer eligible to supply cloud context,
    // including excerpts retained in earlier answers.
    const note = notesRepository.getNoteById(noteId);
    return note == null || note.isPrivate === 1 || !!note.deletedAt || note.leftTeam === 1;
  },
  chat: (request) => {
    const { ReasoningService } =
      require('@/services/reasoning/ReasoningService') as typeof import('@/services/reasoning/ReasoningService');
    return ReasoningService.chat(request);
  },
  getChatSelection: () => {
    const { getInferenceSelection } =
      require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
    return getInferenceSelection('noteChat');
  },
});

// Hermes has no DOMException, so the abort is the plain AbortError the provider transport throws.
const throwIfAborted = (signal: AbortSignal): void => {
  if (signal.aborted) throw abortError('Aborted');
};

// The notes are read on this phone, so a failure there is reported as one rather than as the
// connection problem an unrecognised error reads as.
const readNotes = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    throw new ChatNotesReadError(error);
  }
};

// ReasoningService treats an inferenceRoute as the selection it would otherwise look up, and
// validates a provider route itself, so this only gives the selection the route's shape. No
// selection means OpenWhispr Cloud, which is what ReasoningService.chat does without one.
const toChatRoute = (selection: InferenceSelection | undefined): InferenceRoute => {
  if (selection?.mode !== 'providers') {
    return { mode: selection?.mode ?? 'openwhispr', scope: 'noteChat' };
  }
  return {
    ...selection,
    mode: 'providers',
    scope: 'noteChat',
    providerId: selection.providerId ?? '',
    modelId: selection.modelId ?? '',
    endpoint: selection.endpoint ?? '',
  };
};

// A later answer can quote one built from a private note without listing that note (one made on
// a local route, say), so a single such answer keeps the whole conversation out of the request.
// An answer whose sources can't be read may have used one too.
const usedPrivateNote = (
  history: ChatMessage[],
  isNotePrivate: (noteId: number) => boolean,
): boolean =>
  history.some(
    (message) =>
      message.role === 'assistant' &&
      (message.sourcesUnreadable === true ||
        message.sources.some((source) => isNotePrivate(source.noteId))),
  );

const describeNextEvent = (
  events: GoogleCalendarEvent[],
  now: Date,
  windowHours: number,
): string => {
  const next = events.find((event) => isInChatCalendarWindow(event, now, windowHours));
  if (!next) return 'No meetings coming up';

  const summary = next.summary?.trim() || 'Untitled meeting';
  if (next.allDay) return `${summary} · all day`;
  const start = tryParseNoteTimestamp(next.startAt);
  return start ? `${summary} · ${formatChatTime(start)}` : summary;
};

// A follow-up naming no topic or period of its own ("Is that really in the meeting?") is about
// the notes the latest answer named, so they're read again, with the transcript lines the
// question that found them matched. An answer that named none leaves nothing to carry.
const findFollowUp = (history: ChatMessage[], now: Date): ChatFollowUp | null => {
  const index = history.map((message) => message.role).lastIndexOf('assistant');
  const answer = history[index];
  if (!answer || answer.sourcesUnreadable) return null;
  const noteIds = answer.sources
    .filter((source) => source.cited !== false)
    .map((source) => source.noteId);
  if (noteIds.length === 0) return null;
  // Topic-free follow-ups inherit the question that found these notes. Stop at a new period
  // or a break in the citations, so an unrelated earlier topic cannot supply their passages.
  for (let questionIndex = index - 1; questionIndex >= 0; questionIndex -= 2) {
    const asked = history[questionIndex];
    if (asked.role !== 'user') break;
    const query = parseChatQuery(asked.text, now);
    if (query.terms.length > 0 || query.scope) return { noteIds, terms: query.terms };
    const previous = history[questionIndex - 1];
    if (
      previous?.role !== 'assistant' ||
      previous.sourcesUnreadable ||
      !noteIds.every((noteId) =>
        previous.sources.some((source) => source.noteId === noteId && source.cited !== false),
      )
    ) {
      break;
    }
  }
  return { noteIds, terms: [] };
};

const describeFound = ({ total, period, followUp }: FoundNotes): string => {
  if (followUp) return `${total} ${total === 1 ? 'note' : 'notes'} from the last answer`;
  if (period) {
    const { scope } = period;
    if (total === 0) return `No ${scope.meetingsOnly ? 'meeting' : 'note'}s from ${scope.label}`;
    return countPeriodNotes(total, scope);
  }
  if (total === 0) return 'No matching notes';
  if (total === 1) return '1 note matches';
  return `${total} notes match`;
};

const describeReading = (sources: ChatSource[]): { active: string; done: string } => {
  const title = `“${sources[0].title}”`;
  const more = sources.length > 1 ? ` and ${sources.length - 1} more` : '';
  return { active: `Reading ${title}${more}…`, done: `Read ${title}${more}` };
};

export async function runChatTurn(
  input: ChatTurnInput,
  deps: ChatTurnDeps = createDefaultChatTurnDeps(),
): Promise<ChatTurnResult> {
  const { question, signal, allowCloudFallback, onSteps, now = new Date() } = input;
  const steps: ChatStep[] = [];
  const setStep = (step: ChatStep): void => {
    const index = steps.findIndex((existing) => existing.id === step.id);
    if (index === -1) {
      steps.push(step);
    } else {
      const previous = steps[index];
      const activeLabel =
        step.activeLabel ??
        previous.activeLabel ??
        (previous.status === 'active' ? previous.label : undefined);
      steps[index] = step.status === 'done' && activeLabel ? { ...step, activeLabel } : step;
    }
    onSteps([...steps]);
  };
  const removeStep = (id: ChatStepId): void => {
    const index = steps.findIndex((existing) => existing.id === id);
    if (index === -1) return;
    steps.splice(index, 1);
    onSteps([...steps]);
  };

  throwIfAborted(signal);
  // Read once, so the notes picked for this route and the route that receives them can't diverge.
  const selection = deps.getChatSelection();
  const inferenceRoute = toChatRoute(selection);
  const query = parseChatQuery(question, now);
  const budget = await resolveChatBudget(inferenceRoute, !!query.scope && query.terms.length === 0);
  throwIfAborted(signal);
  const maxNotes = budget?.maxNotes ?? 4;
  const calendarWindowHours =
    inferenceRoute.mode !== 'providers' &&
    /\b(?:calendar|schedule|meetings?|busy|free)\b/i.test(question) &&
    /\b(?:(?:this|next|coming)\s+week|next\s+(?:7|seven)\s+days)\b/i.test(question)
      ? 168
      : 48;
  const includePrivate = selection?.mode === 'local';
  const history =
    includePrivate || !readNotes(() => usedPrivateNote(input.history, deps.isNotePrivate))
      ? input.history
      : [];

  let readingCalendar = false;
  const calendar = lookupCalendar(deps, now, () => {
    readingCalendar = true;
    setStep({ id: 'calendar', status: 'active', label: 'Checking your calendar…' });
  });
  if (readingCalendar) {
    if (Array.isArray(calendar)) {
      setStep({
        id: 'calendar',
        status: 'done',
        label: 'Checked your calendar',
        detail: describeNextEvent(calendar, now, calendarWindowHours),
      });
    } else {
      removeStep('calendar');
    }
    throwIfAborted(signal);
  }

  setStep({ id: 'search', status: 'active', label: 'Searching your notes…' });
  const found = readNotes(() =>
    lookupNotes(
      {
        query,
        includePrivate,
        maxNotes,
        followUp: query.terms.length === 0 && !query.scope ? findFollowUp(history, now) : null,
      },
      deps,
    ),
  );
  const { transcripts } = found;
  const { notes } = found;
  setStep({
    id: 'search',
    status: 'done',
    label: 'Searched your notes',
    detail: describeFound(found),
  });
  throwIfAborted(signal);

  const privateNoteIds = new Set(
    notes.filter((note) => note.isPrivate === 1).map((note) => note.id),
  );
  const buildPayload = (
    payloadNotes: Note[],
    options: { noteCharBudget?: number; history: ChatMessage[] },
  ): Promise<ChatPayload> =>
    buildBudgetedChatPayload(
      {
        question,
        notes: payloadNotes,
        calendar,
        calendarWindowHours,
        now,
        transcripts,
        period: found.period ?? undefined,
        followUp: found.followUp,
        ...options,
      },
      budget,
      signal,
    );

  let payload = await buildPayload(notes, { history });
  throwIfAborted(signal);
  if (payload.sources.length > 0) {
    const reading = describeReading(payload.sources);
    setStep({ id: 'read', status: 'active', label: reading.active });
    setStep({ id: 'read', status: 'done', label: reading.done });
  }

  setStep({ id: 'write', status: 'active', label: 'Writing your answer…' });
  // A failure after an abort reports the abort, so the caller never shows it as an error.
  const send = async (request: ChatPayload): Promise<ReasoningResponse> => {
    const isPrivateNote = request.sources.some((source) => privateNoteIds.has(source.noteId));
    try {
      return await deps.chat({
        systemPrompt: request.systemPrompt,
        text: request.text,
        signal,
        routing: isPrivateNote ? { allowCloudFallback, isPrivateNote } : { allowCloudFallback },
        inferenceRoute,
      });
    } catch (error) {
      throwIfAborted(signal);
      throw error;
    }
  };

  let response: ReasoningResponse;
  try {
    response = await send(payload);
  } catch (error) {
    if (!isLocalContextLimitError(error)) throw error;
    // Token estimates can still miss native overhead. Retry once with a smaller payload;
    // a retry that cuts nothing would fail the same way.
    const retryPayload = await buildPayload(notes.slice(0, 1), {
      noteCharBudget: CONTEXT_LIMIT_NOTE_CHAR_BUDGET,
      history: [],
    });
    throwIfAborted(signal);
    if (retryPayload.text === payload.text) throw error;
    payload = retryPayload;
    // The first payload always reads at least the note the retry keeps, so the read step is
    // already in place before the write step and is relabelled there.
    if (payload.sources.length > 0) {
      const reading = describeReading(payload.sources);
      setStep({ id: 'read', status: 'done', label: reading.done, activeLabel: reading.active });
    } else {
      removeStep('read');
    }
    response = await send(payload);
  }
  throwIfAborted(signal);
  // A reply that was only a <think> block arrives stripped to nothing.
  if (!response.text.trim()) throw new ChatEmptyAnswerError();

  setStep({ id: 'write', status: 'done', label: 'Wrote the answer' });
  return {
    text: response.text,
    steps: [...steps],
    sources: markCitedSources(payload.sources, response.text),
  };
}
