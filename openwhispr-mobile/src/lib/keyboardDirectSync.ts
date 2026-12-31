import { AppGroupStorage, APP_GROUP_KEYS } from '../../modules/app-group-storage/src';
import {
  localModelKeyForParakeetVersion,
  type LocalEngineChoice,
} from '@/services/transcription/localEngine';
import { DEFAULT_CLEANUP_PROMPT, DEFAULT_TRANSLATE_PROMPT } from '@/config/prompts/registry';
import { capDictionaryForLocalGguf } from '@/lib/localCleanupCatalog';
import {
  composerPromptParts,
  TONE_INSTRUCTIONS,
  type ComposerPromptParts,
} from '@/services/agent/composerPrompt';
import {
  buildKeyboardCalendarContext,
  type KeyboardCalendarContext,
} from '@/services/agent/composerContext';
import { buildProviderPrompt, cleanupToneSentence } from '@/services/reasoning/buildProviderPrompt';
import { catalogModelConfig } from '@/lib/mobileProviders';
import {
  startKeyboardOpenAIKeySync,
  type KeyboardOpenAIKeySync,
} from '@/lib/keyboardOpenAICredentialSync';
import {
  gatherKeyboardDirectInputs,
  subscribeKeyboardDirectInputs,
} from '@/lib/keyboardDirectInputs';
import type { KeyboardTone } from '@/types';

export type KeyboardDirectDisabledReason =
  | 'setting_off'
  | 'signed_out'
  | 'not_cloud'
  | 'custom_prompt'
  | 'policy'
  | 'word_limit'
  // Local Mode resolves to Whisper, which the keyboard can't run.
  | 'local_engine_unsupported'
  // Local Mode with no model installed.
  | 'local_model_missing';

export type KeyboardLocalModel =
  | 'openwhispr-ribbon-1'
  | 'parakeet-v2'
  | 'parakeet-v3'
  | 'parakeet-110m';

export interface KeyboardAppleCleanupConfig {
  instructions: string;
  required: boolean;
  customPrompt?: boolean;
  tones?: Record<string, string>;
}

/** Dictation with the user's own OpenAI key. The key itself is shared through the Keychain. */
export interface KeyboardOpenAIConfig {
  model: string;
  /** Null while cleanup is off or runs on the device (`appleCleanup`). */
  cleanup: {
    model: string;
    /** Left out for models that refuse one. */
    temperature?: number;
    prompt: string;
    /** Set while `prompt` is the user's own: the default prompt, which a preset rule uses instead. */
    presetPrompt?: string;
    /** The sentence each tone adds to the prompt. */
    tones: Record<string, string>;
  } | null;
}

/**
 * What the keyboard reads from the App Group (`keyboard_assistant_context`) to use the user's
 * calendar in its own assistant requests: the calendar, whose it is and when the app read it.
 * Kept apart from the snapshot, which the keyboard compares as text to remember a refusal and
 * which must not change each time a meeting ends.
 */
export type KeyboardAssistantContext = KeyboardCalendarContext & { userId: string; atMs: number };

// How long an unchanged calendar keeps the time it was first read at, so it isn't rewritten on
// every store change. The keyboard only needs to know it isn't a day old.
const CONTEXT_TIME_KEPT_MS = 60 * 60 * 1000;

/**
 * What the keyboard reads from the App Group (`keyboard_direct_config`) to dictate without the
 * app: plugins/keyboard-extension/ios/DirectDictationConfig.swift decodes it. Keep the keys and
 * `version` in step with that file.
 */
export interface KeyboardDirectConfig {
  version: 2;
  enabled: boolean;
  disabledReason: KeyboardDirectDisabledReason | null;
  engine: 'cloud' | 'local' | 'openai';
  openAI?: KeyboardOpenAIConfig;
  /** Set only when the keyboard transcribes on this iPhone, so null whenever the path is off. */
  local: { model: KeyboardLocalModel; languageHint: string | null } | null;
  userId: string | null;
  apiBaseUrl: string;
  appVersion: string | null;
  language: string | null;
  cleanup: {
    enabled: boolean;
    language: string | null;
    toneApplies: boolean;
    /** Present when the user has custom-instruction style rules, so the keyboard can call /api/reason directly. */
    customStyleTemplate?: string;
  };
  /**
   * Set when the keyboard may run Apple Intelligence (`FoundationModels`) cleanup on device.
   * `required: false` for Local Mode default prompt (falls back to raw if unavailable on device);
   * `required: true` for custom prompts or Cloud speech + On-Device cleanup (keyboard stands down
   * to the app if Apple Intelligence is unavailable on device).
   */
  appleCleanup: KeyboardAppleCleanupConfig | null;
  dictionary: { personal: string[]; shared: string[]; prompt: string };
  snippets: { trigger: string; replacement: string }[];
  /** `prompt` carries `{{targetLanguage}}`; the keyboard fills in the label of its target. */
  translation: { enabled: boolean; prompt: string };
  /**
   * Set when the keyboard may run the voice assistant itself: it transcribes the spoken
   * instruction and calls /api/agent/stream with these prompt parts. Null keeps the handoff.
   */
  assistant: { prompt: ComposerPromptParts } | null;
  /**
   * The keyboard records while other audio plays, pausing it for the take, instead of handing
   * off to the app (which plays along with it).
   */
  pauseOtherAudio: boolean;
}

export interface KeyboardDirectInputs {
  settingEnabled: boolean;
  /** The user's "Pause audio to dictate" choice. */
  pauseOtherAudio: boolean;
  /** The signed-in real account's id; null for a guest, an anonymous session or nobody. */
  userId: string | null;
  /** False on launch until sign-in state has been restored (prevents clobbering the saved snapshot). */
  authInitialized?: boolean;
  /** `keyboardOpenAIOwner`: undefined until sign-in is restored, null for nobody. */
  openAIOwner?: string | null;
  hasSessionCookie: boolean;
  /** The dictation route as the app would snapshot it; null when no route can be built. */
  route: {
    provider: 'cloud' | 'byok' | 'local';
    cleanupMode: 'openwhispr' | 'local' | 'providers' | null;
    cleanupUnavailable: boolean;
    openAI?: {
      model: string;
      cleanupModel: string | null;
      /** The organization allows the provider requests the keyboard would make. */
      policyAllows: boolean;
    };
  } | null;
  supportsDirectOpenAI?: boolean;
  cleanupEnabled: boolean;
  customCleanupPrompt: boolean;
  /** Active custom cleanup prompt text, used when building Apple Intelligence or OpenAI prompts. */
  customCleanupPromptText?: string;
  /**
   * Raw preferred cleanup language (preserving regional variants like `en-GB` or `zh-TW`),
   * matching `cleanupTranscript.ts`. Falls back to `language` when omitted.
   */
  cleanupLanguage?: string | null;
  /** Dictation assistant name substituted into `{{agentName}}` in cleanup prompts. */
  cleanupAgentName?: string;
  /** True when any enabled keyboard style rule uses a custom instruction. */
  hasCustomStyleRules?: boolean;
  /** True when the installed iOS native keyboard extension supports Apple Intelligence cleanup. */
  supportsAppleCleanup?: boolean;
  /** True when the user has Apple Intelligence local reasoning enabled on iOS. */
  appleIntelligenceEnabled?: boolean;
  /** True on launch before the first Apple Intelligence readiness check for OpenAI + local cleanup finishes. */
  openAIAppleReadinessPending?: boolean;
  cloudTranscriptionAllowed: boolean;
  overWordLimit: boolean;
  apiBaseUrl: string;
  appVersion: string | null;
  language: string | null;
  toneApplies: boolean;
  dictionary: { personal: string[]; shared: string[]; prompt: string };
  snippets: { trigger: string; replacement: string }[];
  /** The on-device engine a Local Mode dictation resolves to; null until it has been read. */
  localEngine: LocalEngineChoice | null;
  /** True on launch before the first async local-engine availability check finishes. */
  localEnginePending?: boolean;
  /** The single selected language for Ribbon 1 / Parakeet's decoder hint; null for none or several. */
  localLanguageHint: string | null;
  /** `isTranslationApplicable` for the dictation route, as the keyboard's Translate menu sees it. */
  translationApplies: boolean;
  /**
   * The voice assistant as the keyboard may run it. `onCloud`: it is switched on and runs on
   * OpenWhispr Cloud for a signed-in account, the only route the keyboard can send. The words
   * and language are the ones the app's composer puts in its prompt.
   */
  assistant: {
    onCloud: boolean;
    dictionary: { personal: string[]; shared: string[] };
    language: string | null;
    /** Whether the assistant may read the user's calendar (Use My Notes and Calendar). */
    usesCalendar: boolean;
  };
}

function resolveCustomCleanupPrompt(inputs: KeyboardDirectInputs): string | undefined {
  const raw = inputs.customCleanupPromptText;
  if (!raw?.trim()) return undefined;
  const agentName = inputs.cleanupAgentName?.trim() ?? '';
  const expanded = raw.replace(/\{\{agentName\}\}/g, (): string => agentName).trim();
  return expanded ? raw : undefined;
}

function resolveCleanupLanguage(inputs: KeyboardDirectInputs): string | undefined {
  const language = inputs.cleanupLanguage !== undefined ? inputs.cleanupLanguage : inputs.language;
  return language ?? undefined;
}

function canUseKeyboardAppleCleanup(inputs: KeyboardDirectInputs): boolean {
  if (!inputs.cleanupEnabled || !inputs.appleIntelligenceEnabled) return false;
  if (inputs.route?.cleanupMode !== 'local' || inputs.route.cleanupUnavailable) return false;
  if (inputs.customCleanupPrompt && !resolveCustomCleanupPrompt(inputs)) return false;
  return true;
}

function canRequireKeyboardAppleCleanup(inputs: KeyboardDirectInputs): boolean {
  return Boolean(inputs.supportsAppleCleanup) && canUseKeyboardAppleCleanup(inputs);
}

function buildAppleCleanupConfig(
  inputs: KeyboardDirectInputs,
  local: boolean,
): KeyboardAppleCleanupConfig | null {
  if (!canUseKeyboardAppleCleanup(inputs)) return null;
  const required = !local || inputs.customCleanupPrompt;
  if (required && !inputs.supportsAppleCleanup) return null;

  const { personal, shared } = capDictionaryForLocalGguf(inputs.dictionary);
  const { systemPrompt } = buildProviderPrompt({
    text: '',
    language: resolveCleanupLanguage(inputs),
    customDictionary: personal.length > 0 ? personal : undefined,
    sharedDictionary: shared.length > 0 ? shared : undefined,
    customPrompt: inputs.customCleanupPrompt ? resolveCustomCleanupPrompt(inputs) : undefined,
    agentName: inputs.cleanupAgentName,
  });
  const instructions = systemPrompt.trim();
  if (!instructions) return null;

  // Match `transcribeAndCleanup.ts` (`cleanupToneForRequest`): tones are a Cloud cleanup option
  // and On-Device cleanup never takes one, so keyboard and app behave identically.
  return {
    instructions,
    required,
    ...(inputs.customCleanupPrompt ? { customPrompt: true } : {}),
  };
}

// The keyboard sends one fused /api/transcribe request, so it may only take dictations the app
// itself would send that way: Cloud transcription with cleanup off, OpenWhispr Cloud cleanup, or
// on-device Apple Intelligence cleanup on builds that run it inside the keyboard.
function sendsLikeTheApp(inputs: KeyboardDirectInputs): boolean {
  const { route, cleanupEnabled } = inputs;
  if (route?.provider !== 'cloud') return false;
  if (!cleanupEnabled) return true;
  if (route.cleanupMode === 'openwhispr' && !route.cleanupUnavailable) return true;
  return canRequireKeyboardAppleCleanup(inputs);
}

function isLocal(inputs: KeyboardDirectInputs): boolean {
  return inputs.route?.provider === 'local';
}

// A Local take never reaches the network, so neither the session cookie nor anything the server
// enforces (policy, word limits) applies. The account is still required: a guest keeps the
// handoff. Default cleanup runs via Apple Intelligence when available (falling back to raw text);
// a custom cleanup prompt keeps the handoff unless this build can run Apple Intelligence in the
// keyboard.
function localDisabledReason(inputs: KeyboardDirectInputs): KeyboardDirectDisabledReason | null {
  if (!inputs.userId) return 'signed_out';
  switch (inputs.localEngine?.engine) {
    case 'parakeet':
      return inputs.cleanupEnabled &&
        inputs.customCleanupPrompt &&
        !canRequireKeyboardAppleCleanup(inputs)
        ? 'custom_prompt'
        : null;
    case 'whisper':
      return 'local_engine_unsupported';
    default:
      return 'local_model_missing';
  }
}

function openAIEligible(inputs: KeyboardDirectInputs): boolean {
  return Boolean(
    inputs.supportsDirectOpenAI &&
      inputs.route?.provider === 'byok' &&
      inputs.route.openAI &&
      (!inputs.cleanupEnabled ||
        (!inputs.route.cleanupUnavailable &&
          (inputs.route.openAI.cleanupModel || canRequireKeyboardAppleCleanup(inputs)))),
  );
}

const CLEANUP_TONES: Record<string, string> = Object.fromEntries(
  (Object.keys(TONE_INSTRUCTIONS) as KeyboardTone[]).flatMap((tone) => {
    const sentence = cleanupToneSentence(tone);
    return sentence ? [[tone, sentence] as const] : [];
  }),
);

function buildOpenAIConfig(
  inputs: KeyboardDirectInputs,
  { model, cleanupModel }: { model: string; cleanupModel: string | null },
  cleansOnDevice: boolean,
): KeyboardOpenAIConfig {
  if (!inputs.cleanupEnabled || cleansOnDevice || !cleanupModel) return { model, cleanup: null };
  const customPrompt = inputs.customCleanupPrompt ? resolveCustomCleanupPrompt(inputs) : undefined;
  const promptWith = (prompt: string | undefined): string =>
    buildProviderPrompt({
      text: '',
      language: resolveCleanupLanguage(inputs),
      customDictionary: inputs.dictionary.personal,
      sharedDictionary: inputs.dictionary.shared,
      customPrompt: prompt,
      agentName: inputs.cleanupAgentName,
    }).systemPrompt;
  return {
    model,
    cleanup: {
      model: cleanupModel,
      // As ReasoningService asks for cleanup.
      ...(catalogModelConfig('openai', cleanupModel).supportsTemperature ? { temperature: 0 } : {}),
      prompt: promptWith(customPrompt),
      ...(customPrompt && inputs.toneApplies ? { presetPrompt: promptWith(undefined) } : {}),
      tones: inputs.toneApplies ? CLEANUP_TONES : {},
    },
  };
}

function disabledReason(inputs: KeyboardDirectInputs): KeyboardDirectDisabledReason | null {
  if (!inputs.settingEnabled) return 'setting_off';
  if (isLocal(inputs)) return localDisabledReason(inputs);
  if (openAIEligible(inputs)) {
    if (!inputs.openAIOwner) return 'signed_out';
    return inputs.route?.openAI?.policyAllows ? null : 'policy';
  }
  if (!inputs.userId || !inputs.hasSessionCookie) return 'signed_out';
  if (!sendsLikeTheApp(inputs)) return 'not_cloud';
  // The fused /api/transcribe request can't carry a custom prompt; on-device Apple Intelligence
  // cleanup applies it directly in the keyboard, and with cleanup off there's nothing to carry.
  if (
    inputs.cleanupEnabled &&
    inputs.customCleanupPrompt &&
    !canRequireKeyboardAppleCleanup(inputs)
  ) {
    return 'custom_prompt';
  }
  if (!inputs.cloudTranscriptionAllowed) return 'policy';
  if (inputs.overWordLimit) return 'word_limit';
  return null;
}

/** Pure: the first failing condition, in the spec's order, sets `disabledReason`. */
export function buildKeyboardDirectConfig(inputs: KeyboardDirectInputs): KeyboardDirectConfig {
  const reason = disabledReason(inputs);
  const enabled = reason === null;
  const local = isLocal(inputs);
  const openAI = enabled && openAIEligible(inputs) ? inputs.route?.openAI : undefined;
  const engine = inputs.localEngine;
  const appleCleanup = enabled ? buildAppleCleanupConfig(inputs, local) : null;
  // The keyboard translates through /api/reason only, so a route whose AI runs on the device or
  // with the user's own provider (eligible here with cleanup off) never sends its text there. A
  // Local snapshot never translates either, whatever the cleanup route: the keyboard sends nothing
  // for a Local take (Local Mode with Cloud cleanup included), so a selected target hands the take
  // to the app.
  const translates =
    enabled &&
    !local &&
    !openAI &&
    inputs.translationApplies &&
    inputs.route?.cleanupMode === 'openwhispr';
  // The assistant rides on the Cloud path's session and audio upload: a Local take never reaches
  // the network, and a provider or on-device assistant route is the app's to run.
  const assists = enabled && !local && !openAI && inputs.assistant.onCloud;
  const serverCleanupEnabled =
    !local &&
    !openAI &&
    inputs.cleanupEnabled &&
    inputs.route?.cleanupMode === 'openwhispr' &&
    !inputs.route.cleanupUnavailable;
  return {
    version: 2,
    enabled,
    disabledReason: reason,
    engine: openAI ? 'openai' : local ? 'local' : 'cloud',
    ...(openAI ? { openAI: buildOpenAIConfig(inputs, openAI, appleCleanup !== null) } : {}),
    local:
      enabled && local && engine?.engine === 'parakeet'
        ? {
            model: localModelKeyForParakeetVersion(engine.version),
            languageHint: inputs.localLanguageHint,
          }
        : null,
    // Nothing personal sits in the App Group for a path that is off.
    userId: enabled ? ((openAI ? inputs.openAIOwner : inputs.userId) ?? null) : null,
    apiBaseUrl: inputs.apiBaseUrl,
    appVersion: inputs.appVersion,
    language: inputs.language,
    // Server-side cleanup runs only for OpenWhispr Cloud cleanup; Local Mode and Apple
    // Intelligence cleanup leave `/api/transcribe` in raw transcription mode.
    cleanup: {
      enabled: serverCleanupEnabled,
      language: inputs.language,
      toneApplies: local || appleCleanup ? false : inputs.toneApplies,
      ...(enabled && serverCleanupEnabled && inputs.hasCustomStyleRules
        ? {
            customStyleTemplate: DEFAULT_CLEANUP_PROMPT.replace(
              /\{\{agentName\}\}/g,
              (): string => inputs.cleanupAgentName?.trim() ?? '',
            ),
          }
        : {}),
    },
    appleCleanup,
    dictionary: enabled ? inputs.dictionary : { personal: [], shared: [], prompt: '' },
    snippets: enabled ? inputs.snippets : [],
    translation: { enabled: translates, prompt: translates ? DEFAULT_TRANSLATE_PROMPT : '' },
    assistant: assists
      ? {
          prompt: composerPromptParts({
            customDictionary: inputs.assistant.dictionary.personal,
            sharedDictionary: inputs.assistant.dictionary.shared,
            language: inputs.assistant.language ?? undefined,
          }),
        }
      : null,
    pauseOtherAudio: enabled && inputs.pauseOtherAudio,
  };
}

export interface KeyboardDirectSyncDeps {
  gather: () => KeyboardDirectInputs;
  subscribe: (listener: () => void) => () => void;
  write: (json: string) => boolean;
  readCalendar: () => KeyboardCalendarContext | null;
  /** Null removes it. */
  writeContext: (json: string | null) => boolean;
  startOpenAIKeySync: () => KeyboardOpenAIKeySync;
}

const defaultDeps: KeyboardDirectSyncDeps = {
  gather: gatherKeyboardDirectInputs,
  subscribe: subscribeKeyboardDirectInputs,
  write: (json) => AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_DIRECT_CONFIG, json),
  readCalendar: buildKeyboardCalendarContext,
  writeContext: (json) =>
    json === null
      ? AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ASSISTANT_CONTEXT)
      : AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_ASSISTANT_CONTEXT, json),
  startOpenAIKeySync: startKeyboardOpenAIKeySync,
};

/**
 * Keeps `keyboard_direct_config` up to date, writing only when the snapshot changes, and beside
 * it the calendar for a keyboard that runs the assistant itself. The calendar is read and left
 * there only while that assistant may use it, and removed as soon as it may not. The user's OpenAI
 * key is shared for exactly as long as the snapshot sends to OpenAI.
 */
export function startKeyboardDirectSync(deps: KeyboardDirectSyncDeps = defaultDeps): () => void {
  let written: string | null = null;
  // Undefined until the first pass, which removes whatever an earlier launch left.
  let context: KeyboardAssistantContext | null | undefined;
  const openAIKey = deps.startOpenAIKeySync();

  const syncContext = (calendar: KeyboardCalendarContext | null, userId: string | null): void => {
    if (!calendar || !userId) {
      if (context !== null && deps.writeContext(null)) context = null;
      return;
    }
    const next: KeyboardAssistantContext = { ...calendar, userId, atMs: Date.now() };
    const unchanged =
      context &&
      next.atMs - context.atMs < CONTEXT_TIME_KEPT_MS &&
      JSON.stringify({ ...context, atMs: 0 }) === JSON.stringify({ ...next, atMs: 0 });
    if (!unchanged && deps.writeContext(JSON.stringify(next))) context = next;
  };

  const sync = (): void => {
    const inputs = deps.gather();
    // On launch, auth restoration and async native readiness checks (local model availability,
    // Apple Intelligence) may not have finished yet: preserve the previous launch's snapshot
    // rather than temporarily overwriting it with disabled/signed_out/local_model_missing.
    if (inputs.settingEnabled) {
      if (
        inputs.supportsDirectOpenAI &&
        inputs.route?.openAI &&
        (inputs.openAIOwner === undefined ||
          (written === null && inputs.openAIAppleReadinessPending))
      ) {
        return;
      }
      if (
        written === null &&
        (inputs.authInitialized === false ||
          (isLocal(inputs) && Boolean(inputs.userId) && inputs.localEnginePending))
      ) {
        return;
      }
    }
    const config = buildKeyboardDirectConfig(inputs);
    openAIKey.share(config.openAI ? config.userId : null);
    syncContext(
      config.assistant && inputs.assistant.usesCalendar ? deps.readCalendar() : null,
      config.userId,
    );
    const json = JSON.stringify(config);
    if (json === written) return;
    if (deps.write(json)) written = json;
  };
  sync();
  const unsubscribe = deps.subscribe(sync);
  return () => {
    unsubscribe();
    openAIKey.stop();
  };
}
