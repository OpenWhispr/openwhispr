import { AppState } from 'react-native';
import type { KeyboardTone } from '@/types';
import { DEFAULT_KEYBOARD_TONE, KEYBOARD_TONES } from '@/lib/keyboardTone';
import { findActiveStyleRule } from '@/lib/keyboardStyleRules';
import { readConfiguredStyleRules } from '@/lib/keyboardToneSync';
import { cloudAccessFor, voiceAssistantCanRun } from '@/lib/aiWorkflows';
import { getDictationAgentName, isDictationAgentEnabled } from '@/lib/dictationAgent';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { randomUUID } from '@/lib/uuid';
import { AppGroupStorage, APP_GROUP_KEYS } from '../../modules/app-group-storage/src';

// App Group UserDefaults is memory-mapped into the jetsam-constrained keyboard
// extension. Cap each version string and the total payload to keep the key small.
const MAX_VERSIONS = 5;
const MAX_VERSION_CHARS = 12_000; // Room for long multi-paragraph rewrites
const MAX_PAYLOAD_CHARS = 36_000; // ~36 KB total App Group UserDefaults budget

const FRESH_REQUEST_TTL_MS = 15_000;

function isFresh(atMs: number): boolean {
  const age = Date.now() - atMs;
  return Number.isFinite(atMs) && atMs > 0 && age >= 0 && age <= FRESH_REQUEST_TTL_MS;
}

// A deadline rather than a flag, so a step the app never left (killed mid-onboarding) stops
// hiding the keyboard's example instructions on its own.
const AGENT_HINTS_HIDDEN_TTL_MS = 15 * 60_000;

export interface KeyboardAgentRequest {
  kind: 'compose' | 'follow_up';
  sessionId?: string;
  selectedText?: string;
  contextBefore?: string;
  contextAfter?: string;
  requestedAtMs: number;
}

export interface KeyboardAgentJob {
  jobId: string;
  sessionId: string;
  kind: 'compose' | 'follow_up';
  selectedText?: string;
  contextBefore?: string;
  contextAfter?: string;
  tone: KeyboardTone;
  customStyle?: string;
  /** Explicit language override from a custom rule: null = auto-detect, undefined = global config. */
  language?: string | null;
  requestedAtMs: number;
}

export interface KeyboardAgentAction {
  type: 'regenerate';
  sessionId: string;
  requestId: string;
  atMs: number;
}

export interface KeyboardAgentResultInput {
  sessionId: string;
  jobId: string;
  versions: string[];
  /**
   * What each version is, in step with `versions`: 'draft' is text for the field, 'answer' a reply
   * to a question the user asked for themselves, which the card offers to copy first. Left out,
   * every version is a draft.
   */
  dispositions?: ('draft' | 'answer')[];
  activeIndex: number;
}

export interface KeyboardAgentResult extends KeyboardAgentResultInput {
  updatedAtMs: number;
}

// Required lazily: the auth store imports the composer, which imports this module.
function authStore(): (typeof import('@/store/useAuthStore'))['useAuthStore'] {
  return (require('@/store/useAuthStore') as typeof import('@/store/useAuthStore')).useAuthStore;
}

let onboardingAgentTryActive = false;

/**
 * Temporarily unlocks the keyboard wand for an anonymous session during onboarding's
 * live Voice Assistant try, restoring account-gated availability when the step unmounts.
 */
export function enableOnboardingAgentTry(): () => void {
  onboardingAgentTryActive = true;
  writeAgentMirrorKeys();
  return () => {
    onboardingAgentTryActive = false;
    writeAgentMirrorKeys();
  };
}

function writeAgentMirrorKeys(): void {
  const config = useConfigStore.getState().config;
  const mode = useProcessingModeStore.getState().activeMode;

  const effectiveConfig = config ?? { defaultMode: 'cloud' as const };
  const enabled = isDictationAgentEnabled(effectiveConfig);
  const auth = authStore().getState();
  const user = auth.user;
  const access =
    onboardingAgentTryActive && user?.isAnonymous && mode === 'cloud'
      ? 'account'
      : cloudAccessFor(user);
  // The keyboard dims the wand where it can't run, in any mode.
  const applicable = voiceAssistantCanRun(effectiveConfig, mode, access);
  const name = getDictationAgentName(effectiveConfig);
  const shareContext = config?.dictationAgentShareContext ?? false;

  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_AGENT_ENABLED, enabled ? '1' : '0');
  // Preserve the previous launch's applicability while auth restoration is still pending on
  // launch, unless the assistant itself is off or already applicable without an account.
  if (!enabled || applicable || auth.isInitialized !== false) {
    AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_AGENT_APPLICABLE, applicable ? '1' : '0');
  }
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_AGENT_NAME, name);
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_AGENT_SHARE_CONTEXT, shareContext ? '1' : '0');
}

export function startKeyboardAgentSync(): () => void {
  writeAgentMirrorKeys();

  const unsubConfig = useConfigStore.subscribe(writeAgentMirrorKeys);
  const unsubMode = useProcessingModeStore.subscribe(writeAgentMirrorKeys);
  const unsubAuth = authStore().subscribe(writeAgentMirrorKeys);
  const appStateSub = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      writeAgentMirrorKeys();
    }
  });

  return () => {
    unsubConfig();
    unsubMode();
    unsubAuth();
    appStateSub.remove();
  };
}

// Reads and validates the one-shot keyboard_agent_request. Returns null on
// absence, invalid JSON, or a stale timestamp (>15s). On any failure the key
// is cleared so a corrupt/stale value doesn't block future requests.
//
// This TTL check is the only guard against replaying an old request: native
// launch (initializeSharedState) deliberately keeps a fresh request so a
// keyboard tap that cold-launches the app can still be consumed here.
//
// Idempotent per jobId: if the job key already holds a job for this jobId
// (e.g. a second synchronous-turn caller after the request was consumed),
// that job is returned directly without re-consuming the request.
export function snapshotKeyboardAgentRequest(jobId: string): KeyboardAgentJob | null {
  const existingJob = readKeyboardAgentJob(jobId);
  if (existingJob !== null) return existingJob;

  const raw = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_AGENT_REQUEST);
  if (raw === null) return null;

  let request: KeyboardAgentRequest;
  try {
    request = JSON.parse(raw) as KeyboardAgentRequest;
  } catch {
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_AGENT_REQUEST);
    return null;
  }

  if (!isFresh(request?.requestedAtMs)) {
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_AGENT_REQUEST);
    return null;
  }

  // Consume the request immediately — before writing the job — so a concurrent
  // caller on a separate event-queue tick cannot consume the same request twice.
  AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_AGENT_REQUEST);

  // follow_up without a sessionId falls back to compose: a fresh session has no
  // prior turns to revise, and keeping kind:'follow_up' would cause session_expired.
  const hasSession = request.kind === 'follow_up' && !!request.sessionId;
  const sessionId = hasSession ? (request.sessionId as string) : randomUUID();
  const kind: KeyboardAgentJob['kind'] =
    request.kind === 'follow_up' && !hasSession ? 'compose' : request.kind;

  const config = useConfigStore.getState().config;
  const appGroupRuleId = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_ACTIVE_STYLE_RULE_ID);
  const appGroupTone = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_DICTATION_TONE);
  const validTones = new Set<string>(KEYBOARD_TONES.map((t) => t.value));
  const rules = readConfiguredStyleRules();
  // If the keyboard wrote a built-in tone and cleared KEYBOARD_ACTIVE_STYLE_RULE_ID, do not
  // resurrect a stale activeKeyboardStyleRuleId from config before reconciliation runs.
  const effectiveRuleId =
    appGroupRuleId ??
    (appGroupTone && validTones.has(appGroupTone) ? null : config?.activeKeyboardStyleRuleId);
  const activeRule = findActiveStyleRule(rules, effectiveRuleId);
  const baseTone: KeyboardTone =
    appGroupTone && validTones.has(appGroupTone)
      ? (appGroupTone as KeyboardTone)
      : (config?.keyboardTone ?? DEFAULT_KEYBOARD_TONE);
  const tone: KeyboardTone = activeRule
    ? activeRule.style.mode === 'preset'
      ? activeRule.style.tone
      : DEFAULT_KEYBOARD_TONE
    : baseTone;
  const customStyle =
    activeRule?.style.mode === 'custom' ? activeRule.style.instruction : undefined;
  const ruleLanguage = activeRule?.overrides?.language;
  const language: string | null | undefined =
    ruleLanguage === 'auto' ? null : ruleLanguage ? ruleLanguage : undefined;

  const job: KeyboardAgentJob = {
    jobId,
    sessionId,
    kind,
    tone,
    ...(customStyle ? { customStyle } : {}),
    ...(language !== undefined ? { language } : {}),
    requestedAtMs: request.requestedAtMs,
    ...(request.selectedText !== undefined && { selectedText: request.selectedText }),
    ...(request.contextBefore !== undefined && { contextBefore: request.contextBefore }),
    ...(request.contextAfter !== undefined && { contextAfter: request.contextAfter }),
  };

  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_AGENT_JOB, JSON.stringify(job));

  return job;
}

// Reads, validates, and consumes the one-shot keyboard_agent_action (regenerate).
// Both the action key and its epoch-ms twin are cleared unconditionally so a
// corrupt or stale value can't block future actions or replay on next launch
// (native launch only drops a stale action, so a cold-launching tap survives).
// Returns null on absence, invalid JSON, missing fields, or stale timestamp (>15s).
export function consumeKeyboardAgentAction(): KeyboardAgentAction | null {
  const raw = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_AGENT_ACTION);
  if (raw === null) return null;

  const clear = (): void => {
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_AGENT_ACTION);
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_AGENT_ACTION_AT_MS);
  };

  const atMsRaw = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_AGENT_ACTION_AT_MS);
  const atMs = Number(atMsRaw);
  if (!isFresh(atMs)) {
    clear();
    return null;
  }

  let action: KeyboardAgentAction;
  try {
    action = JSON.parse(raw) as KeyboardAgentAction;
  } catch {
    clear();
    return null;
  }

  clear();

  if (action.type !== 'regenerate' || !action.sessionId || !action.requestId) {
    return null;
  }
  return action;
}

// True when the keyboard raised the shared cancel flag (the user tapped X on the
// "Writing" pill). Read without clearing — the recording-stopped path and the
// composer's pre-write checkpoint both observe the same request; the keyboard
// clears it after the recording stops. Lets a generation drop its result before
// writing it, so a cancelled compose/action never surfaces the review card.
export function isKeyboardAgentCancelled(): boolean {
  return AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_CANCEL_REQUESTED) === '1';
}

export function readKeyboardAgentJob(jobId: string): KeyboardAgentJob | null {
  const raw = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_AGENT_JOB);
  if (raw === null) return null;

  let job: KeyboardAgentJob;
  try {
    job = JSON.parse(raw) as KeyboardAgentJob;
  } catch {
    return null;
  }

  return job.jobId === jobId ? job : null;
}

// Clears the per-job key. The result key is intentionally NOT cleared here —
// it must survive app death so the keyboard can insert/dismiss after a crash.
// The result key is cleared by the keyboard after insert/dismiss and by
// initializeSharedState on app launch.
export function clearKeyboardAgentJob(): void {
  AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_AGENT_JOB);
}

// Onboarding's voice assistant step tells the user what to say, so the keyboard's example
// instruction would contradict it. Hides the examples; the returned function shows them again.
// The deadline is renewed whenever the app comes back to the foreground, so a user who leaves
// the step open past it doesn't get examples back.
export function hideKeyboardAgentHints(): () => void {
  const renewDeadline = (): void => {
    AppGroupStorage.setItem(
      APP_GROUP_KEYS.KEYBOARD_AGENT_HINTS_HIDDEN_UNTIL_MS,
      String(Date.now() + AGENT_HINTS_HIDDEN_TTL_MS),
    );
  };
  renewDeadline();
  const appStateSub = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      renewDeadline();
    }
  });

  return (): void => {
    appStateSub.remove();
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_AGENT_HINTS_HIDDEN_UNTIL_MS);
  };
}

// The draft the keyboard's card opens on, picked as its readAgentResult picks it: the active
// version, the first without one, clamped to the list. It is written before agent_ready, so a
// listener for that status reads the new one.
export function readKeyboardAgentDraft(): string | null {
  const raw = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_AGENT_RESULT);
  if (raw === null) return null;
  try {
    const { versions, activeIndex } = JSON.parse(raw) as Partial<KeyboardAgentResult>;
    if (!Array.isArray(versions) || !versions.length) return null;
    if (!versions.every((version) => typeof version === 'string')) return null;
    const index = Number.isInteger(activeIndex) ? (activeIndex as number) : 0;
    return versions[Math.min(Math.max(index, 0), versions.length - 1)];
  } catch {
    return null;
  }
}

function clampUtf16(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const last = value.charCodeAt(maxChars - 1);
  // Avoid splitting a UTF-16 surrogate pair (e.g. an emoji) at the boundary.
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
  return value.slice(0, end);
}

// Enforces the 5-version cap and trims oversized strings to stay within the
// keyboard extension's jetsam budget. Adjusts activeIndex after each trim.
export function writeKeyboardAgentResult(input: KeyboardAgentResultInput): void {
  const droppedByCap = Math.max(0, input.versions.length - MAX_VERSIONS);
  const versions = input.versions.slice(-MAX_VERSIONS).map((v) => clampUtf16(v, MAX_VERSION_CHARS));
  // Kept only when it lines up with the versions, and cut wherever they are.
  const dispositions =
    input.dispositions?.length === input.versions.length
      ? input.dispositions.slice(-MAX_VERSIONS)
      : undefined;

  let activeIndex = Math.max(0, input.activeIndex - droppedByCap);

  const result: KeyboardAgentResult = {
    sessionId: input.sessionId,
    jobId: input.jobId,
    versions,
    ...(dispositions && { dispositions }),
    activeIndex,
    updatedAtMs: Date.now(),
  };

  let payload = JSON.stringify(result);

  while (payload.length > MAX_PAYLOAD_CHARS && result.versions.length > 1) {
    result.versions = result.versions.slice(1);
    if (result.dispositions) result.dispositions = result.dispositions.slice(1);
    activeIndex = Math.max(0, activeIndex - 1);
    result.activeIndex = Math.min(activeIndex, result.versions.length - 1);
    payload = JSON.stringify(result);
  }

  result.activeIndex = Math.min(result.activeIndex, result.versions.length - 1);
  AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_AGENT_RESULT, JSON.stringify(result));
}
