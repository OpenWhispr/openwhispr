import { AppState, Platform } from 'react-native';
import { AppGroupStorage } from '../../modules/app-group-storage/src';
import { API_ENDPOINTS } from '@/config/constants';
import { requiresRealAccount } from '@/lib/accountAccess';
import { cloudAccessFor, workflowSelection, workflowSwitchedOff } from '@/lib/aiWorkflows';
import { getClientVersionHeader } from '@/lib/apiClient';
import { getDictationAgentName } from '@/lib/dictationAgent';
import { buildDictationHintTiers, buildLlmDictionary } from '@/lib/dictationHints';
import { snapshotTranscriptionJob } from '@/lib/inferenceRouting';
import { isAppleLocalIntelligenceEnabled } from '@/lib/localReasoning';
import {
  readKeyboardLocalEngine,
  refreshKeyboardLocalEngine,
  subscribeKeyboardLocalEngine,
} from '@/lib/keyboardLocalEngine';
import {
  keyboardDirectDictationEnabled,
  keyboardDirectPauseAudioEnabled,
} from '@/lib/keyboardDirectSetting';
import { isToneApplicable } from '@/lib/keyboardTone';
import { isTranslationApplicable } from '@/lib/keyboardTranslation';
import { getPreferredTranscriptionLanguage } from '@/lib/transcriptionLanguage';
import { cloudDictationPrompt } from '@/lib/transcriptionPromptCap';
import type { KeyboardAssistantContext, KeyboardDirectInputs } from '@/lib/keyboardDirectSync';
import {
  buildKeyboardCalendarContext,
  dictationAgentUsesNotes,
} from '@/services/agent/composerContext';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { getActiveCustomCleanupPrompt, useCustomPromptsStore } from '@/store/useCustomPromptsStore';
import { useDictionaryStore } from '@/store/useDictionaryStore';
import { useGoogleCalendarStore } from '@/store/useGoogleCalendarStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useSharedDictionaryStore } from '@/store/useSharedDictionaryStore';
import { useSnippetsStore } from '@/store/useSnippetsStore';
import { getUsageOwnerKey, useUsageStore } from '@/store/useUsageStore';

// Keyboard dictations are dictation contexts: snippet triggers ride with personal words.
const INCLUDE_SNIPPET_TRIGGERS = true;

export function dictationRoute(): KeyboardDirectInputs['route'] {
  try {
    const job = snapshotTranscriptionJob('dictation', ['cleanup']);
    return {
      provider: job.provider,
      cleanupMode: job.cleanupRoute?.mode ?? null,
      cleanupUnavailable: Boolean(job.cleanupUnavailable),
    };
  } catch {
    // A Bring Your Own Key route that isn't set up: not something the keyboard can send.
    return null;
  }
}

// Usage the app has loaded for this account. The keyboard path would only hit a 429 anyway,
// and a tap that opens the app explains the limit.
function overWordLimit(): boolean {
  const { usage, ownerKey } = useUsageStore.getState();
  if (!usage || !ownerKey || ownerKey !== getUsageOwnerKey()) return false;
  return usage.limit > 0 && usage.wordsRemaining <= 0;
}

// How long an unchanged calendar keeps the time it was first read at. The snapshot is rebuilt on
// every store change and written whenever its JSON differs, so a new time on each build would
// rewrite it each time; the keyboard only needs to know the calendar isn't a day old.
const CONTEXT_TIME_KEPT_MS = 60 * 60 * 1000;
let lastContext: KeyboardAssistantContext | null = null;

function assistantContext(now: number): KeyboardAssistantContext | null {
  const calendar = buildKeyboardCalendarContext(new Date(now));
  if (!calendar) {
    lastContext = null;
    return null;
  }
  const unchanged =
    lastContext !== null &&
    now - lastContext.atMs < CONTEXT_TIME_KEPT_MS &&
    JSON.stringify({ ...lastContext, atMs: 0 }) === JSON.stringify({ ...calendar, atMs: 0 });
  if (!unchanged) lastContext = { ...calendar, atMs: now };
  return lastContext;
}

// The voice assistant's route as the app would run it: the keyboard can only send it to
// OpenWhispr Cloud, which takes the assistant from a signed-in account only.
function assistantInputs(
  config: ReturnType<typeof useConfigStore.getState>['config'],
  user: ReturnType<typeof useAuthStore.getState>['user'],
  activeMode: ReturnType<typeof useProcessingModeStore.getState>['activeMode'],
): KeyboardDirectInputs['assistant'] {
  const cloudAccess = cloudAccessFor(user);
  const onCloud =
    !!config &&
    !workflowSwitchedOff(config, 'agent') &&
    cloudAccess === 'account' &&
    workflowSelection(config, 'agent', activeMode, cloudAccess).mode === 'openwhispr';
  // As AgentComposerService: no snippet triggers, and a language only when exactly one is set.
  const words = onCloud ? buildLlmDictionary(false) : { personal: [], shared: [] };
  const languages = config?.languages;
  return {
    onCloud,
    dictionary: { personal: words.personal, shared: words.shared },
    language: languages?.length === 1 ? languages[0] : null,
    // Where the app's own requests may read the calendar, the keyboard's may too.
    context:
      onCloud && dictationAgentUsesNotes(config, activeMode, user)
        ? assistantContext(Date.now())
        : null,
  };
}

export function gatherKeyboardDirectInputs(): KeyboardDirectInputs {
  const config = useConfigStore.getState().config;
  const { user, sessionCookie } = useAuthStore.getState();
  const { activeMode } = useProcessingModeStore.getState();
  const cleanupEnabled = config?.cleanupEnabled ?? true;
  const snippetState = useSnippetsStore.getState();
  const llm = buildLlmDictionary(INCLUDE_SNIPPET_TRIGGERS);
  const language = getPreferredTranscriptionLanguage() ?? null;
  const route = dictationRoute();
  const guest = requiresRealAccount(user);
  const customCleanupPromptText = getActiveCustomCleanupPrompt();
  const preferredLanguage = config?.preferredLanguage;
  const cleanupLanguage =
    preferredLanguage && preferredLanguage !== 'auto' ? preferredLanguage : null;
  const isIos = Platform.OS === 'ios';
  return {
    settingEnabled: keyboardDirectDictationEnabled(config),
    pauseOtherAudio: keyboardDirectPauseAudioEnabled(config),
    userId: guest ? null : (user?.id ?? null),
    hasSessionCookie: Boolean(sessionCookie?.trim()),
    route,
    cleanupEnabled,
    customCleanupPrompt: customCleanupPromptText !== undefined,
    customCleanupPromptText: isIos ? customCleanupPromptText : undefined,
    cleanupLanguage: isIos ? cleanupLanguage : undefined,
    cleanupAgentName: isIos
      ? getDictationAgentName(config ?? { defaultMode: activeMode })
      : undefined,
    hasCustomStyleRules:
      isIos &&
      Boolean(
        config?.keyboardStyleRules?.some(
          (rule) => rule.enabled && rule.style.mode === 'custom' && rule.style.instruction.trim(),
        ),
      ),
    supportsAppleCleanup: isIos && AppGroupStorage.supportsKeyboardAppleCleanup,
    appleIntelligenceEnabled: isIos && isAppleLocalIntelligenceEnabled(config),
    // The app reads no workspace policy before it uploads a keyboard dictation; the server
    // refuses with 403, which turns the keyboard's path off until this snapshot changes.
    cloudTranscriptionAllowed: true,
    overWordLimit: overWordLimit(),
    apiBaseUrl: API_ENDPOINTS.OPENWHISPR_API,
    appVersion: getClientVersionHeader()['x-openwhispr-version'] ?? null,
    language,
    toneApplies: isToneApplicable(activeMode, cleanupEnabled),
    dictionary: {
      personal: llm.personal,
      shared: llm.shared,
      prompt: cloudDictationPrompt(buildDictationHintTiers(INCLUDE_SNIPPET_TRIGGERS)),
    },
    snippets: snippetState.isLoaded
      ? snippetState.entries.map(({ trigger, replacement }) => ({ trigger, replacement }))
      : [],
    localEngine: readKeyboardLocalEngine(),
    // Parakeet takes the hint only for exactly one selected language, as the cloud API does.
    localLanguageHint: language,
    translationApplies: isTranslationApplicable({
      mode: route?.cleanupMode ?? null,
      cleanupUnavailable: route?.cleanupUnavailable ?? false,
      guest,
    }),
    assistant: assistantInputs(config, user, activeMode),
  };
}

/** Calls `listener` whenever anything the snapshot reads may have changed. */
export function subscribeKeyboardDirectInputs(listener: () => void): () => void {
  const refreshLocalEngine = (): void => {
    refreshKeyboardLocalEngine().catch(() => {});
  };
  const unsubscribers = [
    useConfigStore.subscribe(listener),
    // The picked model and the languages live in the config; installed models only change on
    // download or delete (LocalParakeetService refreshes then) or while the app was away.
    useConfigStore.subscribe(refreshLocalEngine),
    subscribeKeyboardLocalEngine(listener),
    useAuthStore.subscribe(listener),
    useProcessingModeStore.subscribe(listener),
    useSnippetsStore.subscribe(listener),
    useDictionaryStore.subscribe(listener),
    useSharedDictionaryStore.subscribe(listener),
    useCustomPromptsStore.subscribe(listener),
    useUsageStore.subscribe(listener),
    useGoogleCalendarStore.subscribe(listener),
  ];
  const appState = AppState.addEventListener('change', (state) => {
    // Leaving the app is the last chance to leave the keyboard a current calendar.
    if (state === 'background') listener();
    if (state !== 'active') return;
    listener();
    refreshLocalEngine();
  });
  refreshLocalEngine();
  return () => {
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    appState.remove();
  };
}
