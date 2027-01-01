import { AppState, Platform } from 'react-native';
import { AppGroupStorage } from '../../modules/app-group-storage/src';
import { API_ENDPOINTS } from '@/config/constants';
import { requiresRealAccount } from '@/lib/accountAccess';
import { cloudAccessFor, workflowSelection, workflowSwitchedOff } from '@/lib/aiWorkflows';
import { getClientVersionHeader } from '@/lib/apiClient';
import { getDictationAgentName } from '@/lib/dictationAgent';
import { buildDictationHintTiers, buildLlmDictionary } from '@/lib/dictationHints';
import { snapshotTranscriptionJob } from '@/lib/inferenceRouting';
import { getLocalReasoningReadiness, isAppleLocalIntelligenceEnabled } from '@/lib/localReasoning';
import {
  hasResolvedKeyboardLocalEngine,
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
import { cloudDictationPrompt, providerDictationPrompt } from '@/lib/transcriptionPromptCap';
import {
  KEYBOARD_OPENAI_ENDPOINT,
  keyboardOpenAIOwner,
  keyboardOpenAIRoute,
  policyAllowsKeyboardOpenAI,
} from '@/lib/keyboardDirectOpenAI';
import type { KeyboardDirectInputs } from '@/lib/keyboardDirectSync';
import { dictationAgentUsesNotes } from '@/services/agent/composerContext';
import {
  getCachedProviderPolicy,
  getProviderPolicy,
  subscribeProviderPolicyChanges,
} from '@/services/providers/ProviderPolicy';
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

// Last verified device readiness for Apple Intelligence on OpenAI + local cleanup routes;
// null until checked (failing closed for OpenAI so the key isn't shared on unsupported devices).
// Never affects Cloud or Local Mode routes.
let openAIAppleIntelligenceReady: boolean | null = null;

export function dictationRoute(): KeyboardDirectInputs['route'] {
  try {
    const job = snapshotTranscriptionJob('dictation', ['cleanup']);
    const openAI = keyboardOpenAIRoute(job);
    const cleanupEnabled = useConfigStore.getState().config?.cleanupEnabled ?? true;
    return {
      provider: job.provider,
      cleanupMode: job.cleanupRoute?.mode ?? null,
      cleanupUnavailable: Boolean(job.cleanupUnavailable),
      ...(openAI
        ? {
            openAI: {
              ...openAI,
              policyAllows: policyAllowsKeyboardOpenAI(
                job,
                getCachedProviderPolicy(),
                cleanupEnabled,
              ),
            },
          }
        : {}),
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
    usesCalendar: onCloud && dictationAgentUsesNotes(config, activeMode, user),
  };
}

export function gatherKeyboardDirectInputs(): KeyboardDirectInputs {
  const config = useConfigStore.getState().config;
  const auth = useAuthStore.getState();
  const { user, sessionCookie } = auth;
  const { activeMode } = useProcessingModeStore.getState();
  const cleanupEnabled = config?.cleanupEnabled ?? true;
  const snippetState = useSnippetsStore.getState();
  const llm = buildLlmDictionary(INCLUDE_SNIPPET_TRIGGERS);
  const language = getPreferredTranscriptionLanguage() ?? null;
  const route = dictationRoute();
  const tiers = buildDictationHintTiers(INCLUDE_SNIPPET_TRIGGERS);
  const promptRoute = route?.openAI
    ? {
        providerId: 'openai',
        endpoint: KEYBOARD_OPENAI_ENDPOINT,
        modelId: route.openAI.model,
      }
    : null;
  const guest = requiresRealAccount(user);
  const customCleanupPromptText = getActiveCustomCleanupPrompt();
  const preferredLanguage = config?.preferredLanguage;
  const cleanupLanguage =
    preferredLanguage && preferredLanguage !== 'auto' ? preferredLanguage : null;
  const isIos = Platform.OS === 'ios';
  const openAINeedsAppleReadiness =
    isIos &&
    AppGroupStorage.supportsKeyboardDirectOpenAI &&
    AppGroupStorage.supportsKeyboardAppleCleanup &&
    keyboardDirectDictationEnabled(config) &&
    cleanupEnabled &&
    isAppleLocalIntelligenceEnabled(config) &&
    Boolean(route?.openAI) &&
    route?.cleanupMode === 'local' &&
    !route.cleanupUnavailable;
  return {
    settingEnabled: keyboardDirectDictationEnabled(config),
    pauseOtherAudio: keyboardDirectPauseAudioEnabled(config),
    userId: guest ? null : (user?.id ?? null),
    authInitialized: auth.isInitialized,
    openAIOwner: keyboardOpenAIOwner(auth),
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
    supportsDirectOpenAI: isIos && AppGroupStorage.supportsKeyboardDirectOpenAI,
    appleIntelligenceEnabled:
      isIos &&
      isAppleLocalIntelligenceEnabled(config) &&
      (!route?.openAI || openAIAppleIntelligenceReady === true),
    openAIAppleReadinessPending: openAINeedsAppleReadiness && openAIAppleIntelligenceReady === null,
    // The app reads no workspace policy before it uploads a Cloud keyboard dictation; the server
    // refuses with 403, which turns the keyboard's path off until this snapshot changes.
    cloudTranscriptionAllowed: true,
    overWordLimit: overWordLimit(),
    apiBaseUrl: API_ENDPOINTS.OPENWHISPR_API,
    appVersion: getClientVersionHeader()['x-openwhispr-version'] ?? null,
    language,
    toneApplies: !route?.cleanupUnavailable && isToneApplicable(route?.cleanupMode, cleanupEnabled),
    dictionary: {
      personal: llm.personal,
      shared: llm.shared,
      prompt: promptRoute
        ? providerDictationPrompt(tiers, promptRoute)
        : cloudDictationPrompt(tiers),
    },
    snippets: snippetState.isLoaded
      ? snippetState.entries.map(({ trigger, replacement }) => ({ trigger, replacement }))
      : [],
    localEngine: readKeyboardLocalEngine(),
    localEnginePending: !hasResolvedKeyboardLocalEngine(),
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
  let active = true;
  const refreshLocalEngine = (): void => {
    refreshKeyboardLocalEngine().catch(() => {});
  };
  const isOpenAIDirectActive = (): boolean => {
    const config = useConfigStore.getState().config;
    if (
      Platform.OS !== 'ios' ||
      !AppGroupStorage.supportsKeyboardDirectOpenAI ||
      !keyboardDirectDictationEnabled(config)
    ) {
      return false;
    }
    const route = dictationRoute();
    if (!route?.openAI) return false;
    const cleanupEnabled = config?.cleanupEnabled ?? true;
    if (!cleanupEnabled) return true;
    if (route.cleanupUnavailable) return false;
    return Boolean(
      route.openAI.cleanupModel ||
        (AppGroupStorage.supportsKeyboardAppleCleanup &&
          isAppleLocalIntelligenceEnabled(config) &&
          route.cleanupMode === 'local'),
    );
  };
  // Asked only for the route that needs it, like the app's own provider requests. A verified
  // answer reaches `listener` through subscribeProviderPolicyChanges.
  const refreshPolicy = (): void => {
    if (!isOpenAIDirectActive()) return;
    getProviderPolicy().catch(() => {});
  };
  let hadOpenAIDirect = isOpenAIDirectActive();
  const refreshPolicyForRouteChange = (): void => {
    const nowOpenAIDirect = isOpenAIDirectActive();
    const enteredOpenAI = !hadOpenAIDirect && nowOpenAIDirect;
    hadOpenAIDirect = nowOpenAIDirect;
    if (enteredOpenAI || (nowOpenAIDirect && getCachedProviderPolicy().status === 'pending')) {
      refreshPolicy();
    }
  };
  let appleCheckGeneration = 0;
  const refreshAppleIntelligence = (): void => {
    const config = useConfigStore.getState().config;
    const route = dictationRoute();
    const needed =
      Platform.OS === 'ios' &&
      AppGroupStorage.supportsKeyboardDirectOpenAI &&
      AppGroupStorage.supportsKeyboardAppleCleanup &&
      keyboardDirectDictationEnabled(config) &&
      (config?.cleanupEnabled ?? true) &&
      isAppleLocalIntelligenceEnabled(config) &&
      Boolean(route?.openAI) &&
      route?.cleanupMode === 'local' &&
      !route.cleanupUnavailable;
    if (!needed) {
      appleCheckGeneration += 1;
      openAIAppleIntelligenceReady = null;
      return;
    }
    const token = ++appleCheckGeneration;
    getLocalReasoningReadiness({ refresh: true })
      .then((readiness) => {
        if (!active || token !== appleCheckGeneration) return;
        const nextReady = readiness.status === 'ready';
        if (openAIAppleIntelligenceReady === nextReady) return;
        openAIAppleIntelligenceReady = nextReady;
        listener();
      })
      .catch(() => {
        if (!active || token !== appleCheckGeneration) return;
        const changed = openAIAppleIntelligenceReady !== false;
        openAIAppleIntelligenceReady = false;
        if (changed) listener();
      });
  };
  const unsubscribers = [
    useConfigStore.subscribe(listener),
    // The picked model and the languages live in the config; installed models only change on
    // download or delete (LocalParakeetService refreshes then) or while the app was away.
    useConfigStore.subscribe(refreshLocalEngine),
    subscribeKeyboardLocalEngine(listener),
    // The mode is saved after the config, so either can be what completes the OpenAI route.
    useConfigStore.subscribe(refreshPolicyForRouteChange),
    useProcessingModeStore.subscribe(refreshPolicyForRouteChange),
    useConfigStore.subscribe(refreshAppleIntelligence),
    useProcessingModeStore.subscribe(refreshAppleIntelligence),
    subscribeProviderPolicyChanges(listener),
    useAuthStore.subscribe(listener),
    useAuthStore.subscribe((state, previous) => {
      if (state.user !== previous.user || state.sessionCookie !== previous.sessionCookie)
        refreshPolicy();
    }),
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
    refreshPolicy();
    refreshAppleIntelligence();
  });
  refreshLocalEngine();
  refreshPolicy();
  refreshAppleIntelligence();
  return () => {
    active = false;
    appleCheckGeneration += 1;
    openAIAppleIntelligenceReady = null;
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    appState.remove();
  };
}
