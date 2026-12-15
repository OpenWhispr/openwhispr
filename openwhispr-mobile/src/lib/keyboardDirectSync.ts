import { AppGroupStorage, APP_GROUP_KEYS } from '../../modules/app-group-storage/src';
import {
  localModelKeyForParakeetVersion,
  type LocalEngineChoice,
} from '@/services/transcription/localEngine';
import { DEFAULT_TRANSLATE_PROMPT } from '@/config/prompts/registry';
import { capDictionaryForLocalGguf, type LocalCleanupModelKey } from '@/lib/localCleanupCatalog';
import { composerPromptParts, type ComposerPromptParts } from '@/services/agent/composerPrompt';
import { buildTunedCleanupPrompt } from '@/services/reasoning/buildProviderPrompt';
import {
  gatherKeyboardDirectInputs,
  subscribeKeyboardDirectInputs,
} from '@/lib/keyboardDirectInputs';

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

export type KeyboardLocalModel = 'openwhispr-ribbon-1' | 'parakeet-v2' | 'parakeet-v3';

/**
 * What the keyboard reads from the App Group (`keyboard_direct_config`) to dictate without the
 * app: plugins/keyboard-extension/ios/DirectDictationConfig.swift decodes it. Keep the keys and
 * `version` in step with that file.
 */
export interface KeyboardDirectConfig {
  version: 2;
  enabled: boolean;
  disabledReason: KeyboardDirectDisabledReason | null;
  engine: 'cloud' | 'local';
  /** Set only when the keyboard transcribes on this iPhone, so null whenever the path is off. */
  local: { model: KeyboardLocalModel; languageHint: string | null } | null;
  /** Set when the keyboard runs OpenWhispr Text Edit GGUF cleanup locally after transcription. */
  localCleanup: {
    model: LocalCleanupModelKey;
    systemPrompt: string;
    isDefaultProfile: boolean;
  } | null;
  userId: string | null;
  apiBaseUrl: string;
  appVersion: string | null;
  language: string | null;
  cleanup: { enabled: boolean; language: string | null; toneApplies: boolean };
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
  hasSessionCookie: boolean;
  /** The dictation route as the app would snapshot it; null when no route can be built. */
  route: {
    provider: 'cloud' | 'byok' | 'local';
    cleanupMode: 'openwhispr' | 'local' | 'providers' | null;
    cleanupUnavailable: boolean;
  } | null;
  cleanupEnabled: boolean;
  customCleanupPrompt: boolean;
  /** The active custom cleanup prompt text, when one is configured. */
  customCleanupPromptText?: string;
  /** Assistant name for substituting `{{agentName}}` inside custom cleanup prompts. */
  cleanupAgentName?: string;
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
  /** The single selected language for Ribbon 1 / Parakeet's decoder hint; null for none or several. */
  localLanguageHint: string | null;
  /** The downloaded OpenWhispr Text Edit GGUF model to run inside the keyboard; null if none. */
  localCleanupModel?: LocalCleanupModelKey | null;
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
  };
}

// The keyboard sends one fused /api/transcribe request, so it may only take dictations the app
// itself would send that way: Cloud transcription, and cleanup either off or on OpenWhispr Cloud.
function sendsLikeTheApp({ route, cleanupEnabled }: KeyboardDirectInputs): boolean {
  if (route?.provider !== 'cloud') return false;
  if (!cleanupEnabled) return true;
  return route.cleanupMode === 'openwhispr' && !route.cleanupUnavailable;
}

function isLocal(inputs: KeyboardDirectInputs): boolean {
  return inputs.route?.provider === 'local';
}

function hasInKeyboardLocalCleanup(inputs: KeyboardDirectInputs): boolean {
  return Boolean(
    isLocal(inputs) &&
      inputs.cleanupEnabled &&
      inputs.route?.cleanupMode === 'local' &&
      !inputs.route.cleanupUnavailable &&
      inputs.localCleanupModel,
  );
}

// A Local take never reaches the network, so neither the session cookie nor anything the server
// enforces (policy, word limits) applies. The account is still required: a guest keeps the
// handoff. When an OpenWhispr Text Edit GGUF model is installed, the keyboard runs cleanup (including
// custom prompts) directly inside `.appex`; without one, a custom cleanup prompt keeps the handoff.
function localDisabledReason(inputs: KeyboardDirectInputs): KeyboardDirectDisabledReason | null {
  if (!inputs.userId) return 'signed_out';
  switch (inputs.localEngine?.engine) {
    case 'parakeet':
      return inputs.cleanupEnabled &&
        inputs.customCleanupPrompt &&
        !hasInKeyboardLocalCleanup(inputs)
        ? 'custom_prompt'
        : null;
    case 'whisper':
      return 'local_engine_unsupported';
    default:
      return 'local_model_missing';
  }
}

function disabledReason(inputs: KeyboardDirectInputs): KeyboardDirectDisabledReason | null {
  if (!inputs.settingEnabled) return 'setting_off';
  if (isLocal(inputs)) return localDisabledReason(inputs);
  if (!inputs.userId || !inputs.hasSessionCookie) return 'signed_out';
  if (!sendsLikeTheApp(inputs)) return 'not_cloud';
  // The fused request can't carry a custom prompt; with cleanup off there's nothing to carry.
  if (inputs.cleanupEnabled && inputs.customCleanupPrompt) return 'custom_prompt';
  if (!inputs.cloudTranscriptionAllowed) return 'policy';
  if (inputs.overWordLimit) return 'word_limit';
  return null;
}

/** Pure: the first failing condition, in the spec's order, sets `disabledReason`. */
export function buildKeyboardDirectConfig(inputs: KeyboardDirectInputs): KeyboardDirectConfig {
  const reason = disabledReason(inputs);
  const enabled = reason === null;
  const local = isLocal(inputs);
  const engine = inputs.localEngine;
  // The keyboard translates through /api/reason only, so a route whose AI runs on the device or
  // with the user's own provider (eligible here with cleanup off) never sends its text there. A
  // Local snapshot never translates either, whatever the cleanup route: the keyboard sends nothing
  // for a Local take (Local Mode with Cloud cleanup included), so a selected target hands the take
  // to the app.
  const translates =
    enabled && !local && inputs.translationApplies && inputs.route?.cleanupMode === 'openwhispr';
  // The assistant rides on the Cloud path's session and audio upload: a Local take never reaches
  // the network, and a provider or on-device assistant route is the app's to run.
  const assists = enabled && !local && inputs.assistant.onCloud;
  const localCleanup = (() => {
    if (!enabled || !hasInKeyboardLocalCleanup(inputs) || !inputs.localCleanupModel) {
      return null;
    }
    const capped = capDictionaryForLocalGguf(inputs.dictionary);
    const tuned = buildTunedCleanupPrompt({
      text: '',
      language: inputs.language ?? undefined,
      customDictionary: capped.personal,
      sharedDictionary: capped.shared,
      customPrompt: inputs.customCleanupPrompt ? inputs.customCleanupPromptText : undefined,
      agentName: inputs.cleanupAgentName,
    });
    return {
      model: inputs.localCleanupModel,
      systemPrompt: tuned.systemPrompt,
      isDefaultProfile: tuned.isDefaultProfile,
    };
  })();
  return {
    version: 2,
    enabled,
    disabledReason: reason,
    engine: local ? 'local' : 'cloud',
    local:
      enabled && local && engine?.engine === 'parakeet'
        ? {
            model: localModelKeyForParakeetVersion(engine.version),
            languageHint: inputs.localLanguageHint,
          }
        : null,
    localCleanup,
    // Nothing personal sits in the App Group for a path that is off.
    userId: enabled ? inputs.userId : null,
    apiBaseUrl: inputs.apiBaseUrl,
    appVersion: inputs.appVersion,
    language: inputs.language,
    // For Local takes, cleanup runs on-device via `localCleanup` when an OpenWhispr Text Edit
    // model is installed; on-device cleanup never receives a tone.
    cleanup: {
      enabled: local ? localCleanup !== null : inputs.cleanupEnabled,
      language: inputs.language,
      toneApplies: local ? false : inputs.toneApplies,
    },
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
}

const defaultDeps: KeyboardDirectSyncDeps = {
  gather: gatherKeyboardDirectInputs,
  subscribe: subscribeKeyboardDirectInputs,
  write: (json) => AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_DIRECT_CONFIG, json),
};

/** Keeps `keyboard_direct_config` up to date, writing only when the snapshot changes. */
export function startKeyboardDirectSync(deps: KeyboardDirectSyncDeps = defaultDeps): () => void {
  let written: string | null = null;
  const sync = (): void => {
    const json = JSON.stringify(buildKeyboardDirectConfig(deps.gather()));
    if (json === written) return;
    if (deps.write(json)) written = json;
  };
  sync();
  return deps.subscribe(sync);
}
