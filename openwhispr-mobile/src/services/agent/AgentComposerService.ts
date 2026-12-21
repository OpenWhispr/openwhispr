import type { InferenceSelection } from '@/lib/mobileProviders';
import { ApiError } from '@/lib/apiClient';
import { buildLlmDictionary } from '@/lib/dictationHints';
import { isAccountRequiredError } from '@/lib/accountRequiredError';
import { useConfigStore } from '@/store/useConfigStore';
import {
  readKeyboardAgentJob,
  writeKeyboardAgentResult,
  isKeyboardAgentCancelled,
} from '@/lib/keyboardAgentSync';
import { StorageService } from '@/services/storage/StorageService';
import { streamAgentText, type AgentMessage } from './AgentStreamClient';
import {
  buildComposerSystemPrompt,
  readComposerDisposition,
  type ComposerDisposition,
} from './composerPrompt';
import {
  composerContextNotesReadable,
  dictationAgentUsesNotes,
  lookupComposerContext,
  type ComposerContext,
} from './composerContext';
import type { AuthUser } from '@/lib/authClient';
import type { KeyboardAgentJob } from '@/lib/keyboardAgentSync';
import type { TextInferenceSnapshot } from '@/types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SESSION_TTL_MS = 15 * 60 * 1000;

/**
 * Maximum in-memory versions per session. Mirrors the App Group cap in
 * keyboardAgentSync (MAX_VERSIONS = 5) so both layers see consistent state.
 */
const MAX_SESSION_VERSIONS = 5;

/**
 * Sliding message window: system prompt + the last MAX_WINDOW_TURNS messages
 * are sent to the model. A turn = one user or assistant message. The full
 * history is retained (and persisted) — only the request payload is trimmed.
 * Pairs are kept intact: if the window would begin on an assistant message it
 * is dropped so the first message is always a user turn.
 */
export const MAX_WINDOW_TURNS = 8;

const REGENERATE_INSTRUCTION = 'Write a different version of the same request.';
// A different version of an answer must not be a different answer.
const REGENERATE_ANSWER_INSTRUCTION =
  'Answer the same question again in different words. Keep every fact the same.';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * In-memory agent session. `latestRequestId` is the timestamp-prefixed id of
 * the most recent generation/action started for this session; it drives the
 * supersede rule for both generateForJob (jobId) and handleAgentAction
 * (requestId).
 */
export interface AgentSession {
  inferenceRoute?: InferenceSelection;
  sessionId: string;
  selectedText?: string;
  messages: AgentMessage[];
  versions: string[];
  /** What each version is, in step with `versions`. Sessions saved before answers have none. */
  dispositions?: ComposerDisposition[];
  /**
   * Whether the session's replies say what they are (a draft or an answer). Set when it starts and
   * kept, so every version is asked for and read the same way.
   */
  answers?: boolean;
  /**
   * The calendar and notes looked up for the instruction the session started with. Later versions
   * are written from the same block, so they don't disagree about the facts, for as long as it may
   * still be sent (currentUserContext).
   */
  userContext?: ComposerContext;
  /** Unix ms of the last completed generation. Used for TTL pruning. */
  lastActivityAtMs: number;
  /** Latest requestId (jobId or action requestId) started for this session. */
  latestRequestId: string | null;
  /**
   * AbortController for the in-flight streamAgentText call. Shared across
   * generateForJob and handleAgentAction; a newer request aborts it.
   */
  inFlightController: AbortController | null;
}

/**
 * Serialized session shape (no AbortController). Persisted so keyboard
 * regenerate survives an app kill; rehydrated lazily on access.
 */
export interface PersistedAgentSession {
  inferenceRoute?: InferenceSelection;
  sessionId: string;
  selectedText?: string;
  messages: AgentMessage[];
  versions: string[];
  /** What each version is, in step with `versions`. Sessions saved before answers have none. */
  dispositions?: ComposerDisposition[];
  /**
   * Whether the session's replies say what they are (a draft or an answer). Set when it starts and
   * kept, so every version is asked for and read the same way.
   */
  answers?: boolean;
  /**
   * The calendar and notes looked up for the instruction the session started with. Later versions
   * are written from the same block, so they don't disagree about the facts, for as long as it may
   * still be sent (currentUserContext).
   */
  userContext?: ComposerContext;
  lastActivityAtMs: number;
  latestRequestId: string | null;
}

export interface AgentAction {
  type: 'regenerate';
  sessionId: string;
  /** Timestamp-prefixed id (`<ms>-<uuid>`) — same supersede semantics as jobId. */
  requestId: string;
  /** Epoch ms the action was posted (keyboard acceptance keys on updatedAtMs >= atMs). */
  atMs: number;
}

/**
 * Dependencies injected by the caller (Task 9). Keeps the service free of
 * direct native-module imports, which simplifies testing.
 */
export interface AgentComposerConfig {
  /**
   * Writes keyboard status + optional detail string to the App Group.
   * Mirrors the `setKeyboardStatus` closure in useKeyboardHandoff.
   */
  setKeyboardStatus: (status: string, detail?: string) => void;
}

/** A keyboard job carries the agent route snapshotted when its recording started. */
export interface AgentJobConfig
  extends AgentComposerConfig,
    Pick<TextInferenceSnapshot, 'agentRoute'> {}

// ---------------------------------------------------------------------------
// Module-level session map (in-memory; persisted via StorageService)
// ---------------------------------------------------------------------------

const sessions = new Map<string, AgentSession>();
let rehydrated = false;

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function toPersisted(session: AgentSession): PersistedAgentSession {
  return {
    sessionId: session.sessionId,
    inferenceRoute: session.inferenceRoute,
    ...(session.selectedText !== undefined && { selectedText: session.selectedText }),
    messages: session.messages,
    versions: session.versions,
    ...(session.dispositions && { dispositions: session.dispositions }),
    ...(session.answers && { answers: true }),
    ...(session.userContext && { userContext: session.userContext }),
    lastActivityAtMs: session.lastActivityAtMs,
    latestRequestId: session.latestRequestId,
  };
}

function persistSessions(): void {
  const payload: PersistedAgentSession[] = [];
  for (const session of sessions.values()) {
    if (!isExpired(session)) payload.push(toPersisted(session));
  }
  try {
    StorageService.saveAgentSessions(payload);
  } catch {
    // Storage quota exceeded or unavailable — persistence failure must not
    // affect protocol behavior (result already written + agent_ready still fires).
    console.warn('[AgentComposerService] Failed to persist agent sessions');
  }
}

/**
 * Merges persisted sessions into the in-memory map the first time the map is
 * accessed in this process. Expired rows are skipped; live in-memory sessions
 * always win over a stored copy.
 */
function ensureRehydrated(): void {
  if (rehydrated) return;
  rehydrated = true;
  const stored = StorageService.loadAgentSessions();
  if (!stored) return;
  for (const persisted of stored) {
    if (sessions.has(persisted.sessionId)) continue;
    if (Date.now() - persisted.lastActivityAtMs > SESSION_TTL_MS) continue;
    sessions.set(persisted.sessionId, {
      ...persisted,
      inferenceRoute: persisted.inferenceRoute ?? { mode: 'openwhispr' },
      inFlightController: null,
    });
  }
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

function isExpired(session: AgentSession): boolean {
  return Date.now() - session.lastActivityAtMs > SESSION_TTL_MS;
}

function getSession(sessionId: string): AgentSession | null {
  ensureRehydrated();
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (isExpired(session)) {
    sessions.delete(sessionId);
    return null;
  }
  return session;
}

function createSession(
  sessionId: string,
  inferenceRoute: InferenceSelection,
  selectedText?: string,
): AgentSession {
  const trimmedSelected = selectedText?.trim();
  const session: AgentSession = {
    sessionId,
    inferenceRoute: { ...inferenceRoute },
    ...(trimmedSelected ? { selectedText: trimmedSelected } : {}),
    messages: [],
    versions: [],
    lastActivityAtMs: Date.now(),
    latestRequestId: null,
    inFlightController: null,
  };
  sessions.set(sessionId, session);
  return session;
}

// ---------------------------------------------------------------------------
// Supersede rule (timestamp-prefixed requestId — mirrors useKeyboardHandoff)
// ---------------------------------------------------------------------------

/** Extracts the leading `<ms>` from a `<ms>-<suffix>` id. Null if unparsable. */
function requestTimestampMs(requestId: string | null | undefined): number | null {
  const ms = Number(requestId?.split('-')[0]);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * True when `requestId` is at least as new as the session's latest. Unparsable
 * ids fall back to strict equality, matching the recording-handoff idiom.
 */
function isCurrentRequest(session: AgentSession, requestId: string): boolean {
  const latest = session.latestRequestId;
  if (!latest || latest === requestId) return true;
  const mine = requestTimestampMs(requestId);
  const theirs = requestTimestampMs(latest);
  return mine !== null && theirs !== null && mine >= theirs;
}

// ---------------------------------------------------------------------------
// Config resolution
// ---------------------------------------------------------------------------

// Personal words, and at most MAX_SHARED_WORDS_IN_LLM_PROMPTS shared ones kept apart.
function resolveDictionary(): { customDictionary?: string[]; sharedDictionary?: string[] } {
  const { personal, shared } = buildLlmDictionary(false);
  return {
    ...(personal.length > 0 ? { customDictionary: personal } : {}),
    ...(shared.length > 0 ? { sharedDictionary: shared } : {}),
  };
}

/**
 * Resolve the language label passed to buildComposerSystemPrompt. Config stores
 * ISO codes (e.g. 'en'); we forward the code directly, matching cleanupTranscript.
 */
function resolveLanguage(): string | undefined {
  const cfg = useConfigStore.getState().config;
  const languages = cfg?.languages;
  if (!languages || languages.length !== 1) return undefined;
  return languages[0];
}

// Required lazily: the auth store imports this module.
function currentUser(): AuthUser | null {
  const { useAuthStore } = require('@/store/useAuthStore') as typeof import('@/store/useAuthStore');
  return useAuthStore.getState().user;
}

/** Whether a session's requests may carry the user's notes and calendar right now. */
function mayUseNotes(session: AgentSession): boolean {
  const { useProcessingModeStore } =
    require('@/store/useProcessingModeStore') as typeof import('@/store/useProcessingModeStore');
  return dictationAgentUsesNotes(
    useConfigStore.getState().config,
    useProcessingModeStore.getState().activeMode,
    currentUser(),
    session.inferenceRoute,
  );
}

/** The user's calendar and notes for the instruction a session starts with, when it may read them. */
function lookupUserContext(session: AgentSession, instruction: string): ComposerContext | null {
  if (!mayUseNotes(session)) return null;
  // The calendar store is filled by the screens that show it, which a launch from the keyboard
  // may not have opened. Its load reads this phone's copy before it first yields, so the accounts
  // are there for the lookup; nothing here waits, which keeps a request's start in one step for
  // the supersede rule.
  const { useGoogleCalendarStore } =
    require('@/store/useGoogleCalendarStore') as typeof import('@/store/useGoogleCalendarStore');
  if (useGoogleCalendarStore.getState().accounts.length === 0) {
    useGoogleCalendarStore
      .getState()
      .load()
      .catch(() => undefined);
  }
  return lookupComposerContext(instruction);
}

/**
 * The session's USER CONTEXT for a later request. It is dropped for good once it may no longer
 * be sent: the switch, Chat or the mode changed since, or a note it quotes was deleted, made
 * private or left with its team.
 */
function currentUserContext(session: AgentSession): string | undefined {
  const context = session.userContext;
  if (!context) return undefined;
  if (mayUseNotes(session) && composerContextNotesReadable(context.noteIds)) return context.text;
  session.userContext = undefined;
  return undefined;
}

// ---------------------------------------------------------------------------
// Message windowing
// ---------------------------------------------------------------------------

/**
 * Returns the last MAX_WINDOW_TURNS messages, dropping a leading assistant turn
 * so the window always starts on a user message (keeping user→assistant pairs
 * intact). Callers append the new user message before windowing.
 */
function windowMessages(messages: AgentMessage[]): AgentMessage[] {
  const windowed = messages.slice(-MAX_WINDOW_TURNS);
  if (windowed.length > 0 && windowed[0].role === 'assistant') {
    return windowed.slice(1);
  }
  return windowed;
}

// ---------------------------------------------------------------------------
// Shared streaming pipeline
// ---------------------------------------------------------------------------

/** Maps a stream error to a keyboard status. Silent when the call was superseded. */
function reportStreamError(
  err: unknown,
  controller: AbortController,
  setKeyboardStatus: AgentComposerConfig['setKeyboardStatus'],
): void {
  // Own signal aborted ⇒ superseded by a newer call; stay silent so we don't
  // clobber the newer job's status.
  if (controller.signal.aborted) return;
  if (err instanceof ApiError && err.status === 429) {
    setKeyboardStatus('agent_error', 'usage_limit');
    return;
  }
  // An anonymous onboarding session is refused outright; only an account
  // clears it, so the keyboard must not present it as retryable.
  if (isAccountRequiredError(err)) {
    setKeyboardStatus('agent_error', 'account_required');
    return;
  }
  const detail = err instanceof Error ? err.message : 'agent_error';
  setKeyboardStatus('agent_error', detail);
}

/**
 * Streams a completion for a session, then commits it. Handles supersession
 * (abort + shared controller + requestId currency), the sliding window, the
 * version cap, persistence, and terminal status writes.
 *
 * `commit` performs the caller-specific final currency check and result write
 * (job-key check for generateForJob) and returns false to drop silently.
 */
async function runGeneration(params: {
  session: AgentSession;
  requestId: string;
  userMessage: AgentMessage;
  systemPrompt: string;
  setKeyboardStatus: AgentComposerConfig['setKeyboardStatus'];
  /** Whether the system prompt asked for a first line saying what the reply is. */
  readsDisposition: boolean;
  commit: (versions: string[], dispositions: ComposerDisposition[]) => boolean;
}): Promise<void> {
  const {
    session,
    requestId,
    userMessage,
    systemPrompt,
    setKeyboardStatus,
    readsDisposition,
    commit,
  } = params;

  session.inFlightController?.abort();
  session.latestRequestId = requestId;

  const messages: AgentMessage[] = [...session.messages, userMessage];

  const controller = new AbortController();
  session.inFlightController = controller;

  let generatedText: string;
  try {
    if (session.inferenceRoute?.mode === 'providers') {
      const { resolveMobileProviderRoute } =
        require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
      // The provider saved for the voice assistant is the user's choice, in Local Mode too.
      const route = await resolveMobileProviderRoute('agent', session.inferenceRoute, false, true);
      if (controller.signal.aborted) return;
      session.inferenceRoute = route;
    }
    generatedText = await streamAgentText({
      inferenceRoute: session.inferenceRoute,
      messages: windowMessages(messages),
      systemPrompt,
      sessionId: session.sessionId,
      signal: controller.signal,
    });
  } catch (err) {
    if (session.inFlightController === controller) session.inFlightController = null;
    reportStreamError(err, controller, setKeyboardStatus);
    return;
  }

  if (session.inFlightController === controller) session.inFlightController = null;

  if (!isCurrentRequest(session, requestId)) return;

  // A reply that wasn't asked for a first line is its text whatever it opens with.
  const { disposition, text } = readsDisposition
    ? readComposerDisposition(generatedText)
    : { disposition: 'draft' as const, text: generatedText };
  const versions = [...session.versions, text].slice(-MAX_SESSION_VERSIONS);
  // Sessions saved before answers existed hold drafts only.
  const earlier = session.dispositions ?? session.versions.map((): ComposerDisposition => 'draft');
  const dispositions = [...earlier, disposition].slice(-MAX_SESSION_VERSIONS);
  if (!commit(versions, dispositions)) return;

  // The reply is kept as the model wrote it, first line included, so later turns follow its shape.
  session.messages = [...messages, { role: 'assistant', content: generatedText }];
  session.versions = versions;
  session.dispositions = dispositions;
  session.lastActivityAtMs = Date.now();
  persistSessions();

  setKeyboardStatus('agent_ready', undefined);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generates agent text for a keyboard agent job (compose / follow_up).
 *
 * compose starts a fresh session; follow_up requires a live one. The job's
 * `jobId` doubles as its requestId for the supersede rule. On success the
 * result is written to the App Group and the session history is extended.
 * Errors set agent_error (429 → usage_limit; superseded abort → silent).
 */
export async function generateForJob(
  job: KeyboardAgentJob,
  instruction: string,
  config: AgentJobConfig,
): Promise<void> {
  const { setKeyboardStatus, agentRoute } = config;
  const { jobId, sessionId, kind, tone, selectedText, contextBefore, contextAfter } = job;

  let session: AgentSession;
  if (kind === 'compose') {
    if (!agentRoute) {
      setKeyboardStatus('agent_error', 'agent_setup_required');
      return;
    }
    // compose always gets a fresh session (idempotent: overwrite any stale one).
    sessions.get(sessionId)?.inFlightController?.abort();
    session = createSession(sessionId, agentRoute, selectedText);
    // Onboarding's anonymous try is scripted around a draft to insert, so it gets no answers.
    session.answers = !session.selectedText && !currentUser()?.isAnonymous;
  } else {
    const existing = getSession(sessionId);
    if (!existing) {
      setKeyboardStatus('agent_error', 'session_expired');
      return;
    }
    session = existing;
  }

  const userMessage: AgentMessage =
    kind === 'follow_up'
      ? { role: 'user', content: `Revise your latest version: ${instruction}` }
      : { role: 'user', content: instruction };

  if (kind === 'compose' && !session.selectedText) {
    session.userContext = lookupUserContext(session, instruction) ?? undefined;
  }

  const rewrittenText = selectedText ?? session.selectedText;
  const systemPrompt = buildComposerSystemPrompt({
    tone,
    ...resolveDictionary(),
    contextBefore,
    contextAfter,
    selectedText: rewrittenText,
    language: resolveLanguage(),
    userContext: currentUserContext(session),
    allowAnswers: session.answers,
  });

  await runGeneration({
    session,
    requestId: jobId,
    userMessage,
    systemPrompt,
    setKeyboardStatus,
    readsDisposition: !!session.answers && !rewrittenText,
    commit: (versions, dispositions) => {
      // Pre-write cancel checkpoint: the user tapped X on the "Writing" pill.
      // Drop the result before writing so the keyboard never shows a card for a
      // cancelled compose (the keyboard also rejects a late agent_ready by job).
      if (isKeyboardAgentCancelled()) return false;
      const currentJob = readKeyboardAgentJob(jobId);
      if (!currentJob || currentJob.jobId !== jobId) return false;
      writeKeyboardAgentResult({
        sessionId,
        jobId,
        versions,
        dispositions,
        activeIndex: versions.length - 1,
      });
      return true;
    },
  });
}

/**
 * Handles a one-shot keyboard action (regenerate). Appends an imperative asking
 * for a different version, streams under the session's system prompt params,
 * pushes a new version, and writes the result with `jobId = action.requestId`
 * and the original sessionId (the keyboard keys acceptance on updatedAtMs).
 *
 * Missing/expired session → agent_error/session_expired (no stream). Errors map
 * exactly like generateForJob. The requestId participates in the supersede rule.
 */
export async function handleAgentAction(
  action: AgentAction,
  config: AgentComposerConfig,
): Promise<void> {
  const { setKeyboardStatus } = config;
  const { sessionId, requestId } = action;

  const session = getSession(sessionId);
  if (!session) {
    setKeyboardStatus('agent_error', 'session_expired');
    return;
  }

  if (!isCurrentRequest(session, requestId)) return;

  setKeyboardStatus('agent_generating', undefined);

  const systemPrompt = buildComposerSystemPrompt({
    tone: undefined,
    ...resolveDictionary(),
    selectedText: session.selectedText,
    language: resolveLanguage(),
    userContext: currentUserContext(session),
    allowAnswers: session.answers,
  });

  await runGeneration({
    session,
    requestId,
    userMessage: {
      role: 'user',
      content:
        session.dispositions?.at(-1) === 'answer'
          ? REGENERATE_ANSWER_INSTRUCTION
          : REGENERATE_INSTRUCTION,
    },
    systemPrompt,
    setKeyboardStatus,
    readsDisposition: !!session.answers && !session.selectedText,
    commit: (versions, dispositions) => {
      // Pre-write cancel checkpoint: X on the "Writing" pill during a regenerate.
      // Drop before writing so a cancelled action never re-shows the card (the
      // keyboard also rejects a late agent_ready for this session/action).
      if (isKeyboardAgentCancelled()) return false;
      writeKeyboardAgentResult({
        sessionId,
        jobId: requestId,
        versions,
        dispositions,
        activeIndex: versions.length - 1,
      });
      return true;
    },
  });
}

// ---------------------------------------------------------------------------
// Utility exports (tests + Task 9 cleanup)
// ---------------------------------------------------------------------------

/** Removes a session from the in-memory map and re-persists. */
export function clearSession(sessionId: string): void {
  if (sessions.delete(sessionId)) persistSessions();
}

/**
 * Clears every session — in-memory and persisted (sign-out / delete-account, so
 * one user's instructions + generated text never leak to the next). Resets the
 * rehydration guard so a later session doesn't re-merge the dropped rows.
 */
export function clearAllSessions(): void {
  sessions.clear();
  rehydrated = false;
  try {
    StorageService.clearAgentSessions();
  } catch {
    console.warn('[AgentComposerService] Failed to clear persisted agent sessions');
  }
}

export function getActiveSession(sessionId: string): AgentSession | null {
  return getSession(sessionId);
}
