import "../models/registryBootstrap.js";
import {
  parseSelfHostedSttHeaders,
  reconcileSelfHostedSttHeaders,
  serializeSelfHostedSttHeaders,
} from "../helpers/selfHostedSttHeaders.js";
import { migrateLegacyCohereModelId } from "../helpers/cohereModelId.js";
import { RETIRED_TINFOIL_MODEL_NAMES } from "../config/retiredCloudModelPolicy.js";
import { create } from "zustand";
import { resolveSarvamMode, type SarvamMode } from "../utils/sarvam.js";
import { resolveGeminiTranscriptionMode, type GeminiTranscriptionMode } from "../utils/gemini.js";
import { clampUploadChunkSeconds, DEFAULT_UPLOAD_CHUNK_SECONDS } from "../utils/audioContainer";
import { GENERATE_NOTES_KEY } from "../helpers/builtinActions";
import { API_ENDPOINTS } from "../config/constants";
import { selectUiLanguage } from "../locales/uiLanguageRuntime";
import { readStoredAccountScopeUserId } from "../lib/authAccountScope";
import { ensureAgentNameInDictionary } from "../utils/agentName";
import { chooseDictionaryStartupAction } from "../helpers/dictionaryStartup";
import logger from "../utils/logger";
import whisperVadConstants from "../constants/whisperVad.json";
import type {
  ChineseScriptPreference,
  EnglishVariantPreference,
  LocalTranscriptionProvider,
  InferenceMode,
  LocalServerPrefs,
  MeetingDetectionApp,
  SelfHostedType,
} from "../types/electron";
import type { CalendarAccount, MicrosoftCalendarAccount } from "../types/calendar";
import { normalizeEmailDraftTarget, type EmailDraftTargetSetting } from "../utils/emailDraftTarget";
import {
  normalizeVoiceCallLanguage,
  normalizeVoiceCallSpeed,
  normalizeVoiceCallVoice,
} from "../utils/voiceCallSettings";
import type { VoiceCallLanguage, VoiceCallVoice } from "../services/voice/types";
import {
  normalizeAppRules,
  normalizeToneStyles,
  type AppDictationRule,
  type ToneStyles,
} from "../config/toneStyle";
import { PROMPT_KIND_LIST, type PromptKind } from "../config/prompts/registry";
import { sweepRetiredPromptOverrides } from "../config/retiredPrompts";
import {
  sweepRetiredCloudModelSelections,
  type RetiredModelProvider,
} from "../config/retiredCloudModels";
import {
  deriveReasoningMode,
  buildReasoningScopePatches,
  inheritsFallbackEndpoint,
} from "../helpers/reasoningRouting";
import { findStaleLocalModelKeys } from "../helpers/localModelSelections";
import { CHROMIUM_ALIAS_DEVICE_IDS } from "../helpers/micDeviceSelection";
import {
  INFERENCE_SCOPES,
  type InferenceScope,
  type InferenceScopeDefinition,
  type InferenceScopeStoreKeys,
  usesCloudModelCatalog,
} from "../config/inferenceScopes";
import {
  getChineseScriptPromptBias,
  normalizeChineseScriptPreference,
  resolveChineseScriptTarget,
} from "../utils/chineseScript";
import { normalizeEnglishVariantPreference } from "../utils/englishSpelling";
import { adjustBedrockModelForRegion } from "../utils/bedrockRegions";
import {
  getRetiredModel,
  registryData as modelRegistryData,
  subscribeRegistry,
} from "../models/registryData.js";
import {
  isAwaitingCatalog,
  offeredReplacement,
  retiredLocalSpeechReplacement,
  retiredReplacement,
} from "../models/modelLifecycle.js";
import { getCloudModelProviders } from "../models/cloudModelCatalog";
import { pickDefaultModelId } from "../models/providerDefaultModel";
import { OPENROUTER_DEFAULT_MODEL } from "../utils/openRouterModels";
// Both are leaves: tinfoilModelCache imports only a type from ModelRegistry and
// the switch store only zustand and a type, so neither reopens the ModelRegistry
// cycle.
import { readCachedTinfoilModels } from "../models/tinfoilModelCache";
import { queueRetiredModelSwitch, recordRetiredModelSwitch } from "./retiredModelSwitchStore";
import {
  MEETING_STREAMING_PROVIDER_IDS,
  resolveMeetingLocalModel,
} from "../helpers/meetingTranscriptionRouting";
import { STREAMING_ONLY_PROVIDERS } from "../helpers/transcriptionRoute";
import {
  isUploadOnlyTranscriptionModel,
  transcriptionModelsForContext,
} from "../models/appTranscriptionProviders.js";
import {
  acceptsUnlistedTranscriptionModel,
  getLocalTranscriptionModel,
  getTranscriptionSelection,
  isLocalModelAllowedByPolicy,
  isPolicyActionAllowed,
  isScreenContextAllowed,
  resolveEffectivePolicySelection,
  type PolicyDecisionSnapshot,
  type TranscriptionPolicyContext,
} from "./policyRules";
import { usePolicyStore } from "./policyStore";
import type {
  TranscriptionSettings,
  CleanupSettings,
  HotkeySettings,
  OnboardingSettings,
  MicrophoneSettings,
  ApiKeySettings,
  PrivacySettings,
  ThemeSettings,
  ChatAgentSettings,
} from "../hooks/useSettings";
import {
  getDictionaryHintTiers,
  getKeytermDictionaryWords,
  MAX_SHARED_KEYTERMS,
  type Snippet,
} from "../utils/snippets";
import {
  createCustomTransformId,
  createDefaultTransforms,
  getTransformDisplayName,
  MAX_CUSTOM_TRANSFORMS,
  normalizeCustomTransforms,
  normalizeTransformHotkeys,
} from "../helpers/transforms";
import { runsOnlyDictationCleanup } from "../config/cleanupPromptProfiles";
import {
  EMPTY_SHARED_HINTS,
  isTermLikeSharedWord,
  type ScopedSharedHintWords,
  type SharedHintWords,
} from "../utils/sharedDictionaryHints";
import {
  PROMPT_HEAD_TERMS,
  selectDictionaryPromptTiers,
  utf8ByteLength,
  WHISPER_DECODER_PROMPT_CHARS,
} from "../utils/dictionaryPromptCap";
import type { EnterpriseSetupMode } from "../types/enterpriseIdentity";
import { bindInferenceRouteSetupMode, getManagedScopeResolution } from "./enterpriseIdentityStore";
import { syncAfterLocalWrite } from "../services/syncAfterLocalWrite";
import {
  parseAnnotateTargetByContext,
  recordContextTarget,
} from "../components/annotate/annotateContextMemory";

let _ReasoningService: typeof import("../services/ReasoningService").default | null = null;

// Requires localStorage as well as window: the module-scope migrations below
// dereference the bare localStorage global, and test harnesses import this
// store with partial window stubs that don't define it.
const isBrowser = typeof window !== "undefined" && typeof localStorage !== "undefined";

const DEFAULT_CLOUD_TRANSCRIPTION_PROVIDER = "openai";

export const TRANSCRIPTION_POLICY_PROVIDER_IDS = [
  ...modelRegistryData.transcriptionProviders.map((provider) => provider.id),
  "custom",
] as const;

export const LLM_POLICY_PROVIDER_IDS = [
  ...modelRegistryData.cloudProviders.map((provider) => provider.id),
  "openrouter",
  "custom",
] as const;

// Azure, Vertex, and Managed Anthropic are not offered in the manual desktop
// enterprise picker (Managed Anthropic routes exclusively via enterpriseIdentityStore).
export const LLM_ENTERPRISE_POLICY_PROVIDER_IDS = ["bedrock"] as const;

// Managed transcription is Azure-only in this phase.
export const TRANSCRIPTION_ENTERPRISE_POLICY_PROVIDER_IDS = ["azure", "openai-compatible"] as const;

const TRANSCRIPTION_POLICY_CATALOG = {
  modes: ["openwhispr", "providers", "local", "self-hosted", "enterprise"] as const,
  byokProviders: TRANSCRIPTION_POLICY_PROVIDER_IDS,
  enterpriseProviders: TRANSCRIPTION_ENTERPRISE_POLICY_PROVIDER_IDS,
};

const MEETING_TRANSCRIPTION_POLICY_CATALOG = {
  modes: TRANSCRIPTION_POLICY_CATALOG.modes,
  enterpriseProviders: TRANSCRIPTION_ENTERPRISE_POLICY_PROVIDER_IDS,
  byokProviders: modelRegistryData.transcriptionProviders
    .filter(
      (provider) =>
        MEETING_STREAMING_PROVIDER_IDS.includes(provider.id) &&
        provider.models.some((model) => model.streaming)
    )
    .map((provider) => provider.id),
};

const LLM_POLICY_CATALOG = {
  modes: ["openwhispr", "providers", "local", "self-hosted", "enterprise"] as const,
  byokProviders: LLM_POLICY_PROVIDER_IDS,
  enterpriseProviders: LLM_ENTERPRISE_POLICY_PROVIDER_IDS,
};

const localLlmProviderIds = new Set(
  modelRegistryData.localProviders.map((provider) => provider.id)
);

const localLlmModelIds = new Set<string>(
  modelRegistryData.localProviders.flatMap((provider) => provider.models.map((model) => model.id))
);

function transcriptionProviderModels(
  providerId: string,
  context: TranscriptionPolicyContext
): Array<{ id: string; streaming?: boolean }> {
  const models: Array<{ id: string; streaming?: boolean }> =
    modelRegistryData.transcriptionProviders.find((provider) => provider.id === providerId)
      ?.models ?? [];
  return transcriptionModelsForContext(providerId, models, context);
}

function canInheritDictationProviderForMeeting(providerId: string): boolean {
  return (
    MEETING_TRANSCRIPTION_POLICY_CATALOG.byokProviders.includes(providerId) &&
    transcriptionProviderModels(providerId, "dictation").some((model) => model.streaming)
  );
}

function defaultTranscriptionModel(
  providerId: string,
  context: TranscriptionPolicyContext
): string {
  const named = modelRegistryData.transcriptionProviders.find(
    (p) => p.id === providerId
  )?.defaultModel;
  return (
    pickDefaultModelId({
      models: transcriptionProviderModels(providerId, context),
      defaultModel: named,
    }) || "whisper-1"
  );
}

function transcriptionModelBelongsToProvider(
  providerId: string,
  modelId: string,
  context: TranscriptionPolicyContext
): boolean {
  if (providerId === "custom") return Boolean(modelId);
  if (context !== "upload" && isUploadOnlyTranscriptionModel(providerId, modelId)) return false;
  // A stored vendor-prefixed OpenRouter id outlives its registry entry rather
  // than being reset on the next tab switch.
  if (acceptsUnlistedTranscriptionModel(providerId, modelId)) return true;
  return transcriptionProviderModels(providerId, context).some((model) => model.id === modelId);
}

function canonicalTranscriptionBaseUrl(providerId: string): string | null {
  return (
    modelRegistryData.transcriptionProviders.find((provider) => provider.id === providerId)
      ?.baseUrl ?? null
  );
}

// See isAwaitingCatalog. A local or enterprise ID is known, so it never passes as cloud.
function isAwaitingLlmCatalog(modelId: string): boolean {
  return (
    isAwaitingCatalog("cloudProviders", modelId, getCloudModelProviders()) &&
    isAwaitingCatalog("enterpriseProviders", modelId) &&
    isAwaitingCatalog("localProviders", modelId)
  );
}

export function reasoningModelBelongsToProvider(providerId: string, modelId: string): boolean {
  if (!modelId) return false;
  // Custom and OpenRouter ids are free-form; any remembered id is valid.
  // Tinfoil's separate live overlay is shared with the picker and policy defaults.
  if (providerId === "custom" || providerId === "openrouter") return true;
  return (
    getCloudModelProviders()
      .find((provider) => provider.id === providerId)
      ?.models.some((model) => model.id === modelId) ?? false
  );
}

function defaultLlmModel(mode: InferenceMode, providerId: string, bedrockRegion: string): string {
  if (providerId === "openrouter") return OPENROUTER_DEFAULT_MODEL;
  const providers =
    mode === "local"
      ? modelRegistryData.localProviders
      : mode === "enterprise"
        ? modelRegistryData.enterpriseProviders
        : getCloudModelProviders();
  const defaultModel = pickDefaultModelId(providers.find(({ id }) => id === providerId));
  return mode === "enterprise" && providerId === "bedrock"
    ? adjustBedrockModelForRegion(defaultModel, bedrockRegion)
    : defaultModel;
}

function readString(key: string, fallback: string): string {
  if (!isBrowser) return fallback;
  return localStorage.getItem(key) ?? fallback;
}

export const SARVAM_MODE_KEYS = {
  dictation: "sarvamMode",
  meeting: "meetingSarvamMode",
  upload: "uploadSarvamMode",
} as const satisfies Record<TranscriptionPolicyContext, string>;

// Only a choice from before the modes were split applies to all three contexts.
// Mark fresh profiles too, leaving their unset modes free to follow the default.
if (isBrowser && localStorage.getItem("sarvamModesMigrated") !== "true") {
  const previousMode = localStorage.getItem(SARVAM_MODE_KEYS.dictation);
  if (previousMode !== null) {
    for (const key of [SARVAM_MODE_KEYS.meeting, SARVAM_MODE_KEYS.upload]) {
      if (localStorage.getItem(key) === null)
        localStorage.setItem(key, resolveSarvamMode(previousMode));
    }
  }
  localStorage.setItem("sarvamModesMigrated", "true");
}

// Literal rather than an import from ModelRegistry: ModelRegistry imports this
// store, so importing back would create a require cycle.
const DEFAULT_COHERE_MODEL = "cohere-transcribe-03-2026";

function readLocalProvider(key: string): LocalTranscriptionProvider {
  const stored = readString(key, "whisper");
  return stored === "nvidia" || stored === "cohere" ? stored : "whisper";
}

// Meeting/upload keys defaulted to "whisper" even when never stored, so a
// fresh Parakeet/Cohere install resolved uploads against Whisper `base`.
function readScopedLocalProvider(scopeKey: string): LocalTranscriptionProvider {
  if (isBrowser && localStorage.getItem(scopeKey) === null) {
    return readLocalProvider("localTranscriptionProvider");
  }
  return readLocalProvider(scopeKey);
}

function readBoolean(key: string, fallback: boolean): boolean {
  if (!isBrowser) return fallback;
  const stored = localStorage.getItem(key);
  if (stored === null) return fallback;
  if (fallback === true) return stored !== "false";
  return stored === "true";
}

function readNumber(key: string, fallback: number): number {
  if (!isBrowser) return fallback;
  const parsed = parseInt(localStorage.getItem(key) ?? "", 10);
  return isNaN(parsed) ? fallback : parsed;
}

// Durations offered by the mic warm-hold select; unknown values snap to 0 (off)
// so a hand-edited localStorage entry can never hold the mic open indefinitely.
export const MIC_WARM_HOLD_CHOICES = [0, 10, 60, 900] as const;

function snapMicWarmHold(value: number): number {
  return (MIC_WARM_HOLD_CHOICES as readonly number[]).includes(value) ? value : 0;
}

// Retention periods offered for saved annotation captures (0 keeps them until
// deleted); a stored value outside them reads as 30 days.
const ANNOTATE_RETENTION_CHOICES: readonly number[] = [7, 30, 90, 0];

function snapAnnotateRetention(value: number): number {
  return ANNOTATE_RETENTION_CHOICES.includes(value) ? value : 30;
}

/** The microphone input Note Recording streams: 0 is Input 1, 1 is Input 2. */
export type MeetingMicChannel = 0 | 1;

function snapMeetingMicChannel(value: number): MeetingMicChannel {
  return value === 1 ? 1 : 0;
}

const SHARED_HINTS_KEY = "sharedDictionaryHints";
// workspaceStore's ACTIVE_WORKSPACE_KEY. Not imported, so this store stays off
// the workspace service's import graph.
const ACTIVE_WORKSPACE_STORAGE_KEY = "activeWorkspaceId";

function readStoredActiveWorkspaceId(): string | null {
  return isBrowser ? localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY) : null;
}

// Hints are persisted with the workspace they were built for. The key is shared
// between windows and survives restarts, so hints written under another
// workspace (or account) never apply, and a stale or hand-edited value never
// breaks the dictionary prompt. Words are checked again, since a build with
// looser rules may have written them.
function parseSharedHints(
  raw: string | null,
  activeWorkspaceId: string | null
): ScopedSharedHintWords {
  const currentAccountId = readStoredAccountScopeUserId();
  const empty = currentAccountId
    ? { ...EMPTY_SHARED_HINTS, accountId: currentAccountId }
    : EMPTY_SHARED_HINTS;
  if (raw === null) return empty;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return empty;
    const { accountId, workspaceId, space, workspace, suppressedPersonal } = parsed as Record<
      string,
      unknown
    >;
    if (workspaceId !== activeWorkspaceId) return empty;
    if (!Array.isArray(space) || !Array.isArray(workspace)) return empty;
    const words = (value: unknown[]): string[] =>
      value.filter((w): w is string => typeof w === "string");
    const sharedWords = (value: unknown[]): string[] => words(value).filter(isTermLikeSharedWord);
    // Moved personal words, not teammates': they only ever remove words.
    const suppressed = Array.isArray(suppressedPersonal) ? words(suppressedPersonal) : [];
    // Older caches predate the owner field and share the reconciled account's
    // lifetime. Explicit null records that no owner was known when we wrote it.
    const owner = accountId === undefined ? currentAccountId : accountId;
    return {
      space: sharedWords(space),
      workspace: sharedWords(workspace),
      ...(suppressed.length > 0 ? { suppressedPersonal: suppressed } : {}),
      ...(typeof owner === "string" && owner ? { accountId: owner } : {}),
    };
  } catch {
    return empty;
  }
}

function readPersistedSharedHints(): ScopedSharedHintWords {
  if (!isBrowser) return EMPTY_SHARED_HINTS;
  return parseSharedHints(localStorage.getItem(SHARED_HINTS_KEY), readStoredActiveWorkspaceId());
}

interface PromptDictionarySettings {
  customDictionary: string[];
  snippets: Snippet[];
  sharedDictionaryHints: ScopedSharedHintWords;
  preferredLanguage: string;
  chineseScriptPreference: string;
}

// The shared words that reach the transcription prompt beside the personal
// words and snippet triggers. Auto-learn treats these as already applying, so
// they follow the tightest STT paths: the Whisper decoder's window that local
// engines and OpenWhispr Cloud get, less the script bias (see audioManager's
// getCustomDictionaryPromptTiers), and the keyterm list, which drops words
// too long for a keyterm. The window is counted in UTF-8 bytes, as Groq counts
// its prompt: never less than the .length other paths count, so a non-Latin
// word kept here reaches every prompt. A team word cut from either is learned
// into Personal, where it is always sent.
function sharedWordsReachingPrompt(settings: PromptDictionarySettings): SharedHintWords {
  const scriptBias = getChineseScriptPromptBias(
    resolveChineseScriptTarget(settings.preferredLanguage, settings.chineseScriptPreference)
  );
  const [, space = [], workspace = []] = selectDictionaryPromptTiers(
    getDictionaryHintTiers(settings),
    Infinity,
    {
      sharedChars: WHISPER_DECODER_PROMPT_CHARS - (scriptBias ? utf8ByteLength(scriptBias) + 1 : 0),
      sharedWords: MAX_SHARED_KEYTERMS,
      totalTerms: PROMPT_HEAD_TERMS,
      measure: utf8ByteLength,
    }
  );
  const keyterms = new Set(getKeytermDictionaryWords(settings));
  const reaches = (word: string): boolean => keyterms.has(word);
  return { space: space.filter(reaches), workspace: workspace.filter(reaches) };
}

// The last list this window sent; every dictionary edit re-derives it, and
// most change nothing in it.
let lastSentSharedHints: string | null = null;
// The signed-in account this window's dictionary and snippets were loaded
// under, as main's database has it; undefined until first read. Main refuses a
// personal-list edit from any other.
let listsAccountId: string | null | undefined;
// Whose lists this window shows (main's visible account, which a signed-out
// sole account keeps), and a count of the times that changed once known. An
// editor captures the count when it opens, so its save can't land in the list
// of an account that took over meanwhile; a token rotation changes nothing.
let listsVisibleAccountId: string | null | undefined;
let listsOwnerRevision = 0;
const listsOwnerListeners = new Set<() => void>();

function noteListsVisibleAccount(next: string | null): void {
  const previous = listsVisibleAccountId;
  listsVisibleAccountId = next;
  if (previous === undefined || previous === next) return;
  listsOwnerRevision += 1;
  for (const listener of listsOwnerListeners) listener();
}

export function getListsOwnerRevision(): number {
  return listsOwnerRevision;
}

export function subscribeListsOwner(listener: () => void): () => void {
  listsOwnerListeners.add(listener);
  return () => {
    listsOwnerListeners.delete(listener);
  };
}

function listsOwnerChanged(listsOwner: number | undefined, list: string): boolean {
  if (listsOwner === undefined || listsOwner === listsOwnerRevision) return false;
  logger.info("Dropped a personal-list edit opened under another account", { list }, "settings");
  return true;
}

// SQLite owns the list after a write or refusal. A read that outlives an
// account change is dropped: that change's broadcast already brought the
// lists, and adopting this one would put them under the wrong owner.
async function adoptStoredDictionary(): Promise<void> {
  const owner = listsAccountId;
  const stored = await window.electronAPI?.getDictionary?.();
  if (!stored || listsAccountId !== owner) return;
  if (isBrowser) localStorage.setItem("customDictionary", JSON.stringify(stored));
  useSettingsStore.setState({ customDictionary: stored });
}

async function adoptStoredSnippets(): Promise<void> {
  const owner = listsAccountId;
  const stored = await window.electronAPI?.getSnippets?.();
  if (!stored || listsAccountId !== owner) return;
  if (isBrowser) localStorage.setItem("snippets", JSON.stringify(stored));
  useSettingsStore.setState({ snippets: stored });
}

// Auto-learn uses the prompt budget. Sherpa applies its own cap to the eligible
// shared words and needs the hidden fallback keys to filter its SQLite words.
function sendSharedHintsToMain(settings: PromptDictionarySettings): void {
  const promptHints = sharedWordsReachingPrompt(settings);
  const hotwordHints = settings.sharedDictionaryHints;
  const serialized = JSON.stringify([promptHints, hotwordHints]);
  if (serialized === lastSentSharedHints) return;
  lastSentSharedHints = serialized;
  window.electronAPI
    ?.setSharedDictionaryHints?.(promptHints, hotwordHints)
    ?.catch((err: unknown) => {
      lastSentSharedHints = null;
      logger.warn(
        "Failed to send shared dictionary hints to main",
        { error: (err as Error)?.message },
        "settings"
      );
    });
}

function readStringArray(key: string, fallback: string[]): string[] {
  if (!isBrowser) return fallback;
  const stored = localStorage.getItem(key);
  if (stored === null) return fallback;
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

// Keeps only well-formed entries, so a hand-edited or corrupt value can't break
// the Settings rows or the card's ignore action.
function parseIgnoredApps(stored: string | null): MeetingDetectionApp[] {
  try {
    const parsed: unknown = JSON.parse(stored ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (app): app is MeetingDetectionApp =>
        typeof app?.id === "string" && typeof app?.name === "string"
    );
  } catch {
    return [];
  }
}

type MicrophoneSelectionMode = "system" | "built-in" | "specific";

export interface CustomTransform {
  id: string;
  name: string;
  instructions: string;
  respectToneStyle?: boolean;
  presetId?: string;
}

// `message` is main's translated reason, when it gave one.
export type HotkeyRegistrationResult = { success: boolean; message?: string };

function migrateMicrophoneSelectionMode() {
  if (!isBrowser) return;
  const selectedDeviceId = localStorage.getItem("selectedMicDeviceId") || "";
  const hasSpecificDevice =
    Boolean(selectedDeviceId) && !CHROMIUM_ALIAS_DEVICE_IDS.has(selectedDeviceId);
  const current = localStorage.getItem("microphoneSelectionMode");
  if (current === "system" || current === "built-in") return;
  if (current === "specific") {
    if (!hasSpecificDevice) {
      localStorage.setItem("microphoneSelectionMode", "system");
    }
    return;
  }

  const legacyBuiltIn = localStorage.getItem("preferBuiltInMic");
  const mode: MicrophoneSelectionMode =
    legacyBuiltIn === "true" ? "built-in" : hasSpecificDevice ? "specific" : "system";
  localStorage.setItem("microphoneSelectionMode", mode);
}

migrateMicrophoneSelectionMode();

// Automatic updates default on for new installs only. An install that already
// finished onboarding keeps the manual download-and-install flow until the
// user opts in.
function initializeAutoUpdatesDefault() {
  if (!isBrowser || localStorage.getItem("autoUpdatesEnabled") !== null) return;
  const isExistingInstall = localStorage.getItem("onboardingCompleted") === "true";
  localStorage.setItem("autoUpdatesEnabled", String(!isExistingInstall));
}

initializeAutoUpdatesDefault();

// Live transcription preview defaults on for new installs only. Existing
// installs that already finished onboarding keep it off unless opted in.
export function initializeTranscriptionPreviewDefault() {
  if (!isBrowser || localStorage.getItem("showTranscriptionPreview") !== null) return;
  const isExistingInstall = localStorage.getItem("onboardingCompleted") === "true";
  localStorage.setItem("showTranscriptionPreview", String(!isExistingInstall));
}

initializeTranscriptionPreviewDefault();

const BOOLEAN_SETTINGS = new Set([
  "useLocalWhisper",
  "meetingUseLocalWhisper",
  "uploadUseLocalWhisper",
  "allowOpenAIFallback",
  "allowLocalFallback",
  "assemblyAiStreaming",
  "autoGenerateNoteTitle",
  "useCleanupModel",
  "toneStyleEnabled",
  "useDictationAgent",
  "keepLocalModelLoaded",
  "unloadTranscriptionModelWhenIdle",
  "voiceAgentScreenContext",
  "annotateEnabled",
  "annotateAutoSubmit",
  "annotateNewChat",
  "annotateSaveCaptures",
  "useDictationAgentVisionModel",
  "useDictationTranslation",
  "translationDisableThinking",
  "preferBuiltInMic",
  "cloudBackupEnabled",
  "insightsSyncEnabled",
  "telemetryEnabled",
  "audioCuesEnabled",
  "pauseMediaOnDictation",
  "floatingIconAutoHide",
  "startMinimized",
  "meetingProcessDetection",
  "speakerDiarizationEnabled",
  "dictationSileroEnabled",
  "noteRecordingSileroEnabled",
  "meetingSileroEnabled",
  "meetingAecEnabled",
  "meetingMicChannelHintDismissed",
  "isSignedIn",
  "autoPasteEnabled",
  "keepTranscriptionInClipboard",
  "dataRetentionEnabled",
  "saveDiscardedTranscriptions",
  "noteFilesEnabled",
  "showTranscriptionPreview",
  "cleanupDisableThinking",
  "dictationAgentDisableThinking",
  "dictationAgentVisionDisableThinking",
  "noteFormattingDisableThinking",
  "chatAgentDisableThinking",
  "notificationsEnabled",
  "notifyMeetingDetection",
  "notifyCalendarReminders",
  "autoUpdatesEnabled",
  "gcalPrimaryOnly",
  "mcalPrimaryOnly",
  "appleCalendarConnected",
  "remoteTranscriptionConvertToWav",
  "customTranscriptionConvertToWav",
  "uploadRemoteTranscriptionConvertToWav",
  "uploadCustomTranscriptionConvertToWav",
  "uploadRemoteTranscriptionChunkingEnabled",
  "uploadCustomTranscriptionChunkingEnabled",
]);

const ARRAY_SETTINGS = new Set([
  "customDictionary",
  "snippets",
  "onboardingUseCases",
  "spokenLanguages",
  "translationTargets",
]);

const NUMERIC_SETTINGS = new Set([
  "micWarmHoldSeconds",
  "meetingMicChannel",
  "audioRetentionDays",
  "transcriptRetentionDays",
  "annotateCaptureRetentionDays",
  "whisperVadThreshold",
  "whisperVadMinSpeechDurationMs",
  "whisperVadMinSilenceDurationMs",
  "whisperVadMaxSpeechDurationS",
  "whisperVadSpeechPadMs",
  "whisperVadSamplesOverlap",
  "uploadRemoteTranscriptionChunkSeconds",
  "uploadCustomTranscriptionChunkSeconds",
]);

const WHISPER_VAD_DEFAULTS = whisperVadConstants.DEFAULTS;
const WHISPER_VAD_LIMITS = whisperVadConstants.LIMITS;

type WhisperVadKey = keyof typeof WHISPER_VAD_DEFAULTS;

const clampVadValue = (key: WhisperVadKey, raw: unknown): number => {
  const fallback = WHISPER_VAD_DEFAULTS[key];
  const n = raw === null || raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const { min, max, round } = WHISPER_VAD_LIMITS[key];
  const clamped = Math.min(max, Math.max(min, n));
  return round ? Math.round(clamped) : clamped;
};

const LANGUAGE_MIGRATIONS: Record<string, string> = { zh: "zh-CN" };

function migratePreferredLanguage() {
  if (!isBrowser) return;
  const stored = localStorage.getItem("preferredLanguage");
  if (stored && LANGUAGE_MIGRATIONS[stored]) {
    localStorage.setItem("preferredLanguage", LANGUAGE_MIGRATIONS[stored]);
  }
}

migratePreferredLanguage();

// Map the underlying transcription fields to the InferenceMode the Settings
// tabs select on. Single source of truth shared by the provider-settings
// migration and the onboarding "use this provider everywhere" action.
function deriveTranscriptionMode(
  useLocalWhisper: boolean,
  cloudTranscriptionMode: string | null,
  cloudTranscriptionProvider: string | null
): InferenceMode {
  if (useLocalWhisper) return "local";
  if (cloudTranscriptionMode === "byok") {
    return cloudTranscriptionProvider === "custom" ? "self-hosted" : "providers";
  }
  return "openwhispr";
}

// Map the legacy `cloudReasoningMode` + provider pair to the InferenceMode the
// Settings tabs select on. Shared by the provider-settings and agent-mode
// migrations and by healSkippedMeetingFollowModes(). Distinct from the imported
// deriveReasoningMode(), which collapses local and enterprise into "providers"
// on purpose for the cloud-only "use everywhere" action.
function deriveLegacyReasoningMode(
  cloudMode: string | null,
  provider: string | null
): InferenceMode {
  if (cloudMode !== "byok") return "openwhispr";
  if (provider === "custom") return "self-hosted";
  if (provider === "bedrock" || provider === "azure" || provider === "vertex") {
    return "enterprise";
  }
  if (provider && localLlmProviderIds.has(provider)) return "local";
  return "providers";
}

function migrateProviderSettings() {
  if (!isBrowser) return;
  if (localStorage.getItem("_providerSettingsMigrated") === "1") return;

  const cloudMode = localStorage.getItem("cloudTranscriptionMode");
  const useLocal = localStorage.getItem("useLocalWhisper") === "true";
  const provider = localStorage.getItem("cloudTranscriptionProvider");

  const transcriptionMode = deriveTranscriptionMode(useLocal, cloudMode, provider);
  localStorage.setItem("transcriptionMode", transcriptionMode);

  if (provider === "custom" && cloudMode === "byok") {
    localStorage.setItem("remoteTranscriptionType", "openai-compatible");
    const legacyBaseUrl = localStorage.getItem("cloudTranscriptionBaseUrl");
    const existingRemoteUrl = localStorage.getItem("remoteTranscriptionUrl");
    if (!existingRemoteUrl && legacyBaseUrl && legacyBaseUrl !== API_ENDPOINTS.TRANSCRIPTION_BASE) {
      localStorage.setItem("remoteTranscriptionUrl", legacyBaseUrl);
    }
  }

  const reasoningMode = localStorage.getItem("cloudReasoningMode");
  const reasoningProvider = localStorage.getItem("reasoningProvider");
  localStorage.setItem(
    "reasoningMode",
    deriveLegacyReasoningMode(reasoningMode, reasoningProvider)
  );

  if (reasoningProvider === "custom" && reasoningMode === "byok") {
    localStorage.setItem("remoteReasoningType", "openai-compatible");
  }

  localStorage.setItem("_providerSettingsMigrated", "1");
}

migrateProviderSettings();

// One-time migration for legacy `meetingFollows{Transcription,Reasoning}` flags.
// When the flag was true (the default), meeting/note recordings inherited the
// main dictation/intelligence settings. We've removed the toggle; copy the
// effective values into the dedicated meeting fields so post-migration reads
// (which always go through meeting fields) preserve every existing user's
// behavior. After migration the flag stays at "false" as a marker so this
// never runs again. Safe to delete after a few releases.
const MEETING_TRANSCRIPTION_PAIRS: ReadonlyArray<[string, string]> = [
  ["useLocalWhisper", "meetingUseLocalWhisper"],
  ["whisperModel", "meetingWhisperModel"],
  ["localTranscriptionProvider", "meetingLocalTranscriptionProvider"],
  ["parakeetModel", "meetingParakeetModel"],
  ["cohereModel", "meetingCohereModel"],
  ["cloudTranscriptionProvider", "meetingCloudTranscriptionProvider"],
  ["cloudTranscriptionModel", "meetingCloudTranscriptionModel"],
  ["cloudTranscriptionBaseUrl", "meetingCloudTranscriptionBaseUrl"],
  ["cloudTranscriptionMode", "meetingCloudTranscriptionMode"],
  ["transcriptionMode", "meetingTranscriptionMode"],
  ["remoteTranscriptionType", "meetingRemoteTranscriptionType"],
  ["remoteTranscriptionUrl", "meetingRemoteTranscriptionUrl"],
];
const MEETING_REASONING_PAIRS: ReadonlyArray<[string, string]> = [
  ["reasoningProvider", "meetingReasoningProvider"],
  ["reasoningModel", "meetingReasoningModel"],
  ["reasoningMode", "meetingReasoningMode"],
  ["cloudReasoningMode", "meetingCloudReasoningMode"],
  ["cloudReasoningBaseUrl", "meetingCloudReasoningBaseUrl"],
  ["remoteReasoningType", "meetingRemoteReasoningType"],
  ["remoteReasoningUrl", "meetingRemoteReasoningUrl"],
];

function migrateMeetingFollowFlags() {
  if (!isBrowser) return;
  for (const [flag, pairs] of [
    ["meetingFollowsTranscription", MEETING_TRANSCRIPTION_PAIRS],
    ["meetingFollowsReasoning", MEETING_REASONING_PAIRS],
  ] as const) {
    if (localStorage.getItem(flag) === "false") continue;
    for (const [src, dst] of pairs) {
      const v = localStorage.getItem(src);
      if (v !== null) localStorage.setItem(dst, v);
    }
    localStorage.setItem(flag, "false");
  }
}

// Runs after migrateProviderSettings() so the mode keys it derives and persists
// (`transcriptionMode`, `reasoningMode`, the `remote*` keys) exist to be copied.
// Before 1.10.0 it ran first, skipped those pairs, and latched — see
// healSkippedMeetingFollowModes() for the profiles that already did.
migrateMeetingFollowFlags();

// One-time seed of the dedicated audio-upload transcription settings. Runs
// after migrateProviderSettings() so the `transcriptionMode` it derives and
// persists is available to copy. Before this context existed the upload page
// used the base dictation settings, so copy each value the user actually set
// into the matching `upload*` key. Fresh installs have no base keys persisted,
// so nothing is copied and the upload context falls through to its OpenWhispr
// Cloud defaults.
const UPLOAD_TRANSCRIPTION_PAIRS: ReadonlyArray<[string, string]> = [
  ["useLocalWhisper", "uploadUseLocalWhisper"],
  ["whisperModel", "uploadWhisperModel"],
  ["localTranscriptionProvider", "uploadLocalTranscriptionProvider"],
  ["parakeetModel", "uploadParakeetModel"],
  ["cohereModel", "uploadCohereModel"],
  ["cloudTranscriptionProvider", "uploadCloudTranscriptionProvider"],
  ["cloudTranscriptionModel", "uploadCloudTranscriptionModel"],
  ["cloudTranscriptionBaseUrl", "uploadCloudTranscriptionBaseUrl"],
  ["customTranscriptionConvertToWav", "uploadCustomTranscriptionConvertToWav"],
  ["cloudTranscriptionMode", "uploadCloudTranscriptionMode"],
  ["transcriptionMode", "uploadTranscriptionMode"],
];

function migrateUploadTranscription() {
  if (!isBrowser) return;
  if (localStorage.getItem("uploadTranscriptionMigrated") === "true") return;
  for (const [src, dst] of UPLOAD_TRANSCRIPTION_PAIRS) {
    const v = localStorage.getItem(src);
    if (v !== null) localStorage.setItem(dst, v);
  }
  localStorage.setItem("uploadTranscriptionMigrated", "true");
}

migrateUploadTranscription();

// One-time seeds of the Upload (#2049) and Note Recording self-hosted servers.
// Each tab got its own URL and model keys after its initial scope migration had
// already latched, so existing profiles copy dictation's server once without a
// runtime fallback. Fresh installs have nothing to copy, and explicit keys win.
const SELF_HOSTED_SCOPE_SEEDS: ReadonlyArray<[string, ReadonlyArray<[string, string]>]> = [
  [
    "uploadSelfHostedMigrated",
    [
      ["remoteTranscriptionUrl", "uploadRemoteTranscriptionUrl"],
      ["remoteTranscriptionModel", "uploadRemoteTranscriptionModel"],
    ],
  ],
  [
    "meetingSelfHostedMigrated",
    [
      ["remoteTranscriptionUrl", "meetingRemoteTranscriptionUrl"],
      ["remoteTranscriptionModel", "meetingRemoteTranscriptionModel"],
    ],
  ],
];

function migrateScopedSelfHosted() {
  if (!isBrowser) return;
  for (const [flag, pairs] of SELF_HOSTED_SCOPE_SEEDS) {
    if (localStorage.getItem(flag) === "true") continue;
    for (const [src, dst] of pairs) {
      if (localStorage.getItem(dst) !== null) continue;
      const v = localStorage.getItem(src);
      if (v !== null) localStorage.setItem(dst, v);
    }
    localStorage.setItem(flag, "true");
  }
}

migrateScopedSelfHosted();

// Dictation and upload render `*TranscriptionMode` in their picker but route on
// `*UseLocalWhisper` (audioManager, fileTranscription) and `*CloudTranscriptionMode`
// (the `isOpenWhisprCloud` test), so routing can disagree with what the user sees
// (#2086). Must run after the upload one-shot copy, which mirrors the dictation
// keys desync-and-all and then latches.
//
// Note Recording is excluded: resolveMeetingTranscriptionOptions branches on
// `meetingTranscriptionMode`, the key MeetingSettings renders, so it cannot
// disagree, and no router reads `meetingUseLocalWhisper`.
//
// Never complete either rule symmetrically — it would start uploading audio from
// profiles that exist: the mode-less Settings toggle wrote the local flag alone
// until 6fb0c906, and ProviderSetupStep writes `cloudTranscriptionMode` before the
// commit that derives the mode.
const TRANSCRIPTION_ROUTING_KEYS: ReadonlyArray<{
  mode: keyof SettingsState;
  useLocal: keyof SettingsState;
  cloudMode: keyof SettingsState;
}> = [
  { mode: "transcriptionMode", useLocal: "useLocalWhisper", cloudMode: "cloudTranscriptionMode" },
  {
    mode: "uploadTranscriptionMode",
    useLocal: "uploadUseLocalWhisper",
    cloudMode: "uploadCloudTranscriptionMode",
  },
];

function reconcileTranscriptionRouting(): void {
  if (!isBrowser) return;
  const repaired: string[] = [];
  for (const keys of TRANSCRIPTION_ROUTING_KEYS) {
    const mode = localStorage.getItem(keys.mode);
    if (mode === "local" && localStorage.getItem(keys.useLocal) !== "true") {
      localStorage.setItem(keys.useLocal, "true");
      repaired.push(keys.useLocal);
    }
    // Stored value, not the upload resolver's inherited one: these modes are only
    // derivable when the scope's own cloud key is set, so unset is not a desync.
    if (
      (mode === "providers" || mode === "self-hosted") &&
      localStorage.getItem(keys.cloudMode) === "openwhispr"
    ) {
      localStorage.setItem(keys.cloudMode, "byok");
      repaired.push(keys.cloudMode);
    }
  }
  if (repaired.length === 0) return;

  logger.info(
    "Repaired transcription routing that disagreed with the selected mode",
    { keys: repaired },
    "settings"
  );
}

reconcileTranscriptionRouting();

function migrateAgentMode() {
  if (!isBrowser) return;
  if (localStorage.getItem("_agentModeMigrated") === "1") return;

  localStorage.setItem(
    "agentInferenceMode",
    deriveLegacyReasoningMode(
      localStorage.getItem("cloudAgentMode"),
      localStorage.getItem("agentProvider")
    )
  );

  localStorage.setItem("_agentModeMigrated", "1");
}

migrateAgentMode();

function migrateCustomPrompts() {
  if (!isBrowser) return;
  if (localStorage.getItem("_promptsMigrated") === "1") return;

  const legacyUnified = localStorage.getItem("customUnifiedPrompt");
  if (legacyUnified) {
    try {
      const parsed = JSON.parse(legacyUnified);
      if (typeof parsed === "string" && parsed.length > 0) {
        if (!localStorage.getItem("customPrompt.cleanup")) {
          localStorage.setItem("customPrompt.cleanup", parsed);
        }
        if (!localStorage.getItem("customPrompt.dictationAgent")) {
          localStorage.setItem("customPrompt.dictationAgent", parsed);
        }
      }
    } catch {}
    localStorage.removeItem("customUnifiedPrompt");
  }

  const legacyChat = localStorage.getItem("agentSystemPrompt");
  if (legacyChat && legacyChat.length > 0 && !localStorage.getItem("customPrompt.chatAgent")) {
    localStorage.setItem("customPrompt.chatAgent", legacyChat);
  }
  if (legacyChat !== null) localStorage.removeItem("agentSystemPrompt");

  localStorage.setItem("_promptsMigrated", "1");
}

migrateCustomPrompts();

// Overrides that byte-match a retired shipped default were persisted defaults,
// not user customizations; clear them so current defaults apply again.
function sweepRetiredCustomPrompts() {
  if (!isBrowser) return;
  void sweepRetiredPromptOverrides(localStorage, PROMPT_KIND_LIST)
    .then((swept) => {
      if (swept.length === 0) return;
      useSettingsStore.setState((s) => ({
        customPrompts: {
          ...s.customPrompts,
          ...Object.fromEntries(swept.map((kind) => [kind, ""])),
        },
      }));
      logger.info("Cleared retired default prompt overrides", { kinds: swept }, "settings");
    })
    .catch((error) => {
      logger.warn(
        "Retired prompt sweep failed",
        { error: error instanceof Error ? error.message : String(error) },
        "settings"
      );
    });
}

sweepRetiredCustomPrompts();

// One-time migration of legacy LLM-scope localStorage keys. Safe to delete
// after a few releases.
const LLM_SCOPE_KEY_PAIRS: ReadonlyArray<[string, string]> = [
  ["reasoningModel", "cleanupModel"],
  ["reasoningProvider", "cleanupProvider"],
  ["reasoningMode", "cleanupMode"],
  ["useReasoningModel", "useCleanupModel"],
  ["cloudReasoningMode", "cleanupCloudMode"],
  ["cloudReasoningBaseUrl", "cleanupCloudBaseUrl"],
  ["customReasoningApiKey", "cleanupCustomApiKey"],
  ["remoteReasoningUrl", "cleanupRemoteUrl"],
  ["meetingReasoningMode", "noteFormattingMode"],
  ["meetingReasoningProvider", "noteFormattingProvider"],
  ["meetingReasoningModel", "noteFormattingModel"],
  ["meetingCloudReasoningMode", "noteFormattingCloudMode"],
  ["meetingCloudReasoningBaseUrl", "noteFormattingCloudBaseUrl"],
  ["meetingRemoteReasoningUrl", "noteFormattingRemoteUrl"],
  ["agentInferenceMode", "chatAgentMode"],
  ["agentProvider", "chatAgentProvider"],
  ["agentModel", "chatAgentModel"],
  ["cloudAgentMode", "chatAgentCloudMode"],
  ["remoteAgentUrl", "chatAgentRemoteUrl"],
];

function migrateLLMScopeKeys() {
  if (!isBrowser) return;
  if (localStorage.getItem("_llmScopeKeysMigrated") === "1") return;

  for (const [oldKey, newKey] of LLM_SCOPE_KEY_PAIRS) {
    const value = localStorage.getItem(oldKey);
    if (value === null) continue;
    if (localStorage.getItem(newKey) === null) {
      localStorage.setItem(newKey, value);
    }
    localStorage.removeItem(oldKey);
  }

  localStorage.setItem("_llmScopeKeysMigrated", "1");
}

migrateLLMScopeKeys();

// The Voice Assistant scope shipped unseeded — empty provider and model, mode
// defaulting to cloud — while the assistant panel answered on the Chat scope.
// The assistant now answers on the Voice Assistant scope, so a profile that never
// configured it (no onboarding fan-out or Settings edit wrote its mode,
// provider or model) copies the Chat scope over once; otherwise a signed-in
// profile whose Chat runs local or BYOK would have its spoken commands move to
// the cloud default silently. The scope's custom key is a secret, so
// initializeSettings copies it once the secure store has loaded.
const SEEDED_SCOPE_FIELDS = [
  "mode",
  "provider",
  "model",
  "cloudMode",
  "cloudBaseUrl",
  "remoteUrl",
] as const;

function seedDictationAgentScopeFromChat() {
  if (!isBrowser) return;
  if (localStorage.getItem("_dictationAgentSeeded") !== null) return;

  const chat = INFERENCE_SCOPES.chatIntelligence.storeKeys;
  const agent = INFERENCE_SCOPES.dictationAgent.storeKeys;
  const configured = [agent.mode, agent.provider, agent.model].some(
    (key) => localStorage.getItem(key) !== null
  );
  if (configured) {
    localStorage.setItem("_dictationAgentSeeded", "1");
    return;
  }
  for (const field of SEEDED_SCOPE_FIELDS) {
    const value = localStorage.getItem(chat[field] as string);
    if (value !== null) localStorage.setItem(agent[field] as string, value);
  }
  localStorage.setItem("_dictationAgentSeeded", "key-pending");
}

seedDictationAgentScopeFromChat();

// Builds before 1.10.0 ran migrateMeetingFollowFlags() before
// migrateProviderSettings() had created `transcriptionMode` / `reasoningMode`,
// so a profile upgrading straight from ≤1.6.7 copied every Note Recording key
// except the two modes and then latched the follow flags.
//
// The two modes fail differently when absent, so they are healed differently.
// `meetingTranscriptionMode` has no fallback: selectResolvedMeetingTranscription
// passes it straight through and the store default sends note recordings to
// OpenWhispr Cloud, so every mode is reconstructed from the snapshot the copy
// did write — with the same functions migrateProviderSettings() uses, not from
// today's dictation keys, which the user may have changed since.
// `noteFormattingMode` does have one: an absent mode reads "openwhispr", but
// selectIsCloudNoteFormattingMode also requires cloudMode "openwhispr", and the
// copied cloudMode is "byok", so buildNoteFormattingOverrides emits no provider
// and processText dispatches from the dictation-cleanup scope. Note formatting
// therefore follows cleanup rather than leaking, and the only cohort at risk is
// one whose reasoning snapshot was local and whose cleanup has since moved
// cloud-ward. So that mode is healed local-ward only: pinning a cloud snapshot
// would override a since-local cleanup and send note text to a third party.
//
// Runs after migrateLLMScopeKeys() so a pre-1.7.0 profile's reasoning snapshot
// is under its final `noteFormatting*` names. `noteFormattingCloudMode` is the
// reasoning-side signal: the scope editor can write the provider alone but only
// ever writes cloudMode together with mode. Idempotent — writing a mode retires
// its own guard — and it never touches `meetingUseLocalWhisper`, which no router
// reads but which rule two below depends on.
function healSkippedMeetingFollowModes(): Record<string, InferenceMode> {
  if (!isBrowser) return {};
  const healed: Record<string, InferenceMode> = {};

  const meetingUseLocal = localStorage.getItem("meetingUseLocalWhisper");
  const meetingCloudMode = localStorage.getItem("meetingCloudTranscriptionMode");
  if (
    localStorage.getItem("meetingTranscriptionMode") === null &&
    (meetingUseLocal !== null || meetingCloudMode !== null)
  ) {
    const mode = deriveTranscriptionMode(
      meetingUseLocal === "true",
      meetingCloudMode,
      localStorage.getItem("meetingCloudTranscriptionProvider")
    );
    localStorage.setItem("meetingTranscriptionMode", mode);
    healed.meetingTranscriptionMode = mode;
  }

  // v1.6.8–v1.6.9's since-removed mode-less toggle wrote `useLocalWhisper` alone,
  // so a deliberate Local choice could sit under a stale cloud mode; v1.6.10's
  // wholesale copy carried both into Note Recording, where the mode is what
  // routes. The UI writes the flag as `mode === "local"`, so this pair can only
  // be that copy. Follow the flag — local-ward only.
  const meetingMode = localStorage.getItem("meetingTranscriptionMode");
  if (meetingUseLocal === "true" && meetingMode !== null && meetingMode !== "local") {
    localStorage.setItem("meetingTranscriptionMode", "local");
    healed.meetingTranscriptionMode = "local";
  }

  const noteFormattingCloudMode = localStorage.getItem("noteFormattingCloudMode");
  if (localStorage.getItem("noteFormattingMode") === null && noteFormattingCloudMode !== null) {
    const mode = deriveLegacyReasoningMode(
      noteFormattingCloudMode,
      localStorage.getItem("noteFormattingProvider")
    );
    // Local-ward only — see the header. Any other snapshot is left absent so
    // note formatting keeps following dictation cleanup, as it does today.
    if (mode === "local") {
      localStorage.setItem("noteFormattingMode", mode);
      healed.noteFormattingMode = mode;
    }
  }

  return healed;
}

const healedMeetingFollowModes = healSkippedMeetingFollowModes();
if (Object.keys(healedMeetingFollowModes).length > 0) {
  logger.info(
    "Re-derived Note Recording modes the follow-flag migration had skipped",
    healedMeetingFollowModes,
    "settings"
  );
}

// Resolve names offline, including retired models already removed from the cache.
// Unseeded replacements fall back to their id, as the live reconcile does.
function sweptModelName(providerId: RetiredModelProvider, modelId: string): string {
  if (providerId === "tinfoil" && RETIRED_TINFOIL_MODEL_NAMES[modelId]) {
    return RETIRED_TINFOIL_MODEL_NAMES[modelId];
  }
  const cached = providerId === "tinfoil" ? readCachedTinfoilModels().models : [];
  const named =
    cached.find((model) => model.id === modelId) ??
    modelRegistryData.cloudProviders
      .find((provider) => provider.id === providerId)
      ?.models.find((model) => model.id === modelId);
  return named?.name ?? modelId;
}

// A scope still pointing at a model its provider has retired 404s on every
// request. Runs after migrateLLMScopeKeys so scope values live under their
// final keys, and before the store reads them, so the first request of the
// session already carries a model the provider serves.
function migrateRetiredCloudModels() {
  if (!isBrowser) return;
  const swept = sweepRetiredCloudModelSelections(
    localStorage,
    Object.values(INFERENCE_SCOPES)
      .map(({ storeKeys }) => storeKeys)
      .filter(({ mode }) => {
        const storedMode = localStorage.getItem(mode);
        // An unset mode loads as the default, openwhispr.
        return !storedMode || usesCloudModelCatalog(storedMode);
      })
  );
  if (swept.length === 0) return;

  logger.info(
    "Repointed retired cloud model selections",
    { swept: swept.map(({ storeKey, from, to }) => ({ storeKey, from, to })) },
    "settings"
  );

  // Tell the user their model was switched out; for Tinfoil, getting here
  // first means reconcileSelectedModels no longer will. Several scopes can
  // share a retired model, so say so once per model.
  const announced = new Set<string>();
  for (const { provider, from, to } of swept) {
    const key = `${provider}:${from}`;
    if (announced.has(key)) continue;
    announced.add(key);
    recordRetiredModelSwitch({
      provider,
      from: sweptModelName(provider, from),
      to: sweptModelName(provider, to),
    });
  }
}

migrateRetiredCloudModels();

// 1.12.6 shipped BYOK Cohere under unprefixed catalog IDs ("transcribe-2.0",
// "transcribe-2.0-nano"). Repoint saved Cohere selections and per-provider
// memory to Cohere's API model names silently (same model, just fixed ID).
function migrateCohereByokModelIds() {
  if (!isBrowser) return;
  try {
    if (localStorage.getItem("_cohereByokModelIdsMigrated") === "1") return;

    const baseProvider = localStorage.getItem("cloudTranscriptionProvider");
    const scopes: ReadonlyArray<[string, string, boolean]> = [
      ["cloudTranscriptionProvider", "cloudTranscriptionModel", false],
      ["uploadCloudTranscriptionProvider", "uploadCloudTranscriptionModel", true],
      ["meetingCloudTranscriptionProvider", "meetingCloudTranscriptionModel", true],
    ];
    for (const [providerKey, modelKey, inheritsBase] of scopes) {
      const provider = localStorage.getItem(providerKey) || (inheritsBase ? baseProvider : null);
      if (provider !== "cohere") continue;
      const stored = localStorage.getItem(modelKey);
      if (!stored) continue;
      const next = migrateLegacyCohereModelId(stored);
      if (next !== stored) localStorage.setItem(modelKey, next);
    }

    const rawMemory = localStorage.getItem("transcriptionModelByProvider");
    if (rawMemory) {
      try {
        const memory = JSON.parse(rawMemory);
        if (memory && typeof memory === "object" && !Array.isArray(memory)) {
          let changed = false;
          for (const [key, value] of Object.entries(memory)) {
            if (!key.endsWith(":cohere") || typeof value !== "string") continue;
            const next = migrateLegacyCohereModelId(value);
            if (next !== value) {
              memory[key] = next;
              changed = true;
            }
          }
          if (changed) {
            localStorage.setItem("transcriptionModelByProvider", JSON.stringify(memory));
          }
        }
      } catch {
        // Malformed JSON falls back to {} when readModelMemory runs.
      }
    }

    localStorage.setItem("_cohereByokModelIdsMigrated", "1");
  } catch {
    // A storage failure leaves the sentinel unset so the next launch retries.
  }
}

migrateCohereByokModelIds();

export type SelfHostedSttHeader = { name: string; value: string };
// Dictation, uploads, and meetings can each point to a self-hosted server (#2049).
export type SelfHostedSttSurface = "dictation" | "upload" | "meeting";

export interface SettingsState
  extends
    TranscriptionSettings,
    CleanupSettings,
    HotkeySettings,
    OnboardingSettings,
    MicrophoneSettings,
    ApiKeySettings,
    PrivacySettings,
    ThemeSettings,
    ChatAgentSettings {
  agentName: string;
  /** Derived only: preserve a denied blank instead of inheriting a different saved model. */
  policyBlockedLocalScopes?: readonly (TranscriptionPolicyContext | InferenceScope)[];
  isSignedIn: boolean;
  audioCuesEnabled: boolean;
  pauseMediaOnDictation: boolean;
  floatingIconAutoHide: boolean;
  startMinimized: boolean;
  gcalAccounts: CalendarAccount[];
  gcalConnected: boolean;
  gcalEmail: string;
  mcalAccounts: MicrosoftCalendarAccount[];
  mcalConnected: boolean;
  notificationsEnabled: boolean;
  notifyMeetingDetection: boolean;
  notifyCalendarReminders: boolean;
  meetingDetectionIgnoredApps: MeetingDetectionApp[];
  autoUpdatesEnabled: boolean;
  gcalPrimaryOnly: boolean;
  mcalPrimaryOnly: boolean;
  appleCalendarConnected: boolean;
  meetingProcessDetection: boolean;
  speakerDiarizationEnabled: boolean;
  dictationSileroEnabled: boolean;
  noteRecordingSileroEnabled: boolean;
  meetingSileroEnabled: boolean;
  meetingAecEnabled: boolean;
  meetingMicChannel: MeetingMicChannel;
  meetingMicChannelHintDismissed: boolean;
  whisperVadThreshold: number;
  whisperVadMinSpeechDurationMs: number;
  whisperVadMinSilenceDurationMs: number;
  whisperVadMaxSpeechDurationS: number;
  whisperVadSpeechPadMs: number;
  whisperVadSamplesOverlap: number;
  panelStartPosition: "bottom-right" | "center" | "bottom-left";
  showTranscriptionPreview: boolean;
  autoPasteEnabled: boolean;
  keepTranscriptionInClipboard: boolean;
  noteFilesEnabled: boolean;
  noteFilesPath: string;

  transcriptionMode: InferenceMode;
  remoteTranscriptionType: SelfHostedType;
  remoteTranscriptionUrl: string;
  remoteTranscriptionModel: string;
  remoteTranscriptionConvertToWav: boolean;
  customTranscriptionConvertToWav: boolean;
  selfHostedSttHeaders: Record<SelfHostedSttSurface, SelfHostedSttHeader[]>;
  cleanupMode: InferenceMode;
  cleanupRemoteUrl: string;
  keepLocalModelLoaded: boolean;
  unloadTranscriptionModelWhenIdle: boolean;

  meetingTranscriptionMode: InferenceMode;
  meetingUseLocalWhisper: boolean;
  meetingWhisperModel: string;
  meetingLocalTranscriptionProvider: LocalTranscriptionProvider;
  meetingParakeetModel: string;
  meetingCohereModel: string;
  meetingRemovedLocalModel: string;
  meetingCloudTranscriptionProvider: string;
  meetingCloudTranscriptionModel: string;
  meetingCloudTranscriptionBaseUrl: string;
  meetingCloudTranscriptionMode: string;
  meetingRemoteTranscriptionType: SelfHostedType;
  meetingRemoteTranscriptionUrl: string;
  meetingRemoteTranscriptionModel: string;

  uploadTranscriptionMode: InferenceMode;
  uploadUseLocalWhisper: boolean;
  uploadWhisperModel: string;
  uploadLocalTranscriptionProvider: LocalTranscriptionProvider;
  uploadParakeetModel: string;
  uploadCohereModel: string;
  uploadCloudTranscriptionProvider: string;
  uploadCloudTranscriptionModel: string;
  uploadCloudTranscriptionBaseUrl: string;
  uploadCloudTranscriptionMode: string;
  uploadRemoteTranscriptionUrl: string;
  uploadRemoteTranscriptionModel: string;
  uploadRemoteTranscriptionConvertToWav: boolean;
  uploadCustomTranscriptionConvertToWav: boolean;
  uploadRemoteTranscriptionChunkingEnabled: boolean;
  uploadRemoteTranscriptionChunkSeconds: number;
  uploadCustomTranscriptionChunkingEnabled: boolean;
  uploadCustomTranscriptionChunkSeconds: number;

  /** Last model used per scope+provider (`"<context>:<providerId>"`), so switching providers restores it. */
  transcriptionModelByProvider: Record<string, string>;

  /** LLM twin of transcriptionModelByProvider, keyed `"<scope>:<providerId>"`. */
  reasoningModelByProvider: Record<string, string>;

  noteFormattingMode: InferenceMode;
  noteFormattingProvider: string;
  noteFormattingModel: string;
  noteFormattingCloudMode: string;
  noteFormattingCloudBaseUrl: string;
  noteFormattingRemoteUrl: string;
  noteFormattingCustomApiKey: string;

  translationMode: InferenceMode;
  translationProvider: string;
  translationModel: string;
  translationCloudMode: string;
  translationCloudBaseUrl: string;
  translationRemoteUrl: string;
  translationCustomApiKey: string;
  translationDisableThinking: boolean;
  translationReasoningEffort: string;
  useDictationTranslation: boolean;
  translationSourceLanguage: string;
  translationTargetLanguage: string;
  translationTargets: string[];

  dictationAgentMode: InferenceMode;
  dictationAgentProvider: string;
  dictationAgentModel: string;
  dictationAgentCloudMode: string;
  dictationAgentCloudBaseUrl: string;
  dictationAgentRemoteUrl: string;
  dictationAgentCustomApiKey: string;

  // Voice-agent screen context: opt-in screenshot capture, plus an optional
  // dedicated model used only when a screenshot is attached.
  voiceAgentScreenContext: boolean;
  // Voice calls: the voice and rate replies are spoken with, and the language a
  // call hears and answers in (separate from dictation's language).
  voiceCallVoice: VoiceCallVoice;
  voiceCallSpeed: number;
  voiceCallLanguage: VoiceCallLanguage;
  // Screen annotation overlay: circle UI while dictating and send to coding agents.
  annotateEnabled: boolean;
  annotateKey: string;
  annotateDefaultTarget: string;
  annotateLastTargetId: string;
  annotateAutoSubmit: boolean;
  annotateNewChat: boolean;
  annotateCropMode: "full" | "region";
  annotateSaveCaptures: boolean;
  annotateCaptureRetentionDays: number;
  annotateTargetByContext: Record<string, string>;
  emailDraftTarget: EmailDraftTargetSetting;
  defaultSummaryTemplateId: string;
  toneStyleEnabled: boolean;
  toneStyles: ToneStyles;
  appDictationRules: AppDictationRule[];
  useDictationAgentVisionModel: boolean;
  dictationAgentVisionMode: InferenceMode;
  dictationAgentVisionProvider: string;
  dictationAgentVisionModel: string;
  dictationAgentVisionCloudMode: string;
  dictationAgentVisionCloudBaseUrl: string;
  dictationAgentVisionCustomApiKey: string;

  cleanupDisableThinking: boolean;
  dictationAgentDisableThinking: boolean;
  dictationAgentVisionDisableThinking: boolean;
  noteFormattingDisableThinking: boolean;
  chatAgentDisableThinking: boolean;
  cleanupReasoningEffort: string;
  dictationAgentReasoningEffort: string;
  dictationAgentVisionReasoningEffort: string;
  noteFormattingReasoningEffort: string;
  chatAgentReasoningEffort: string;

  customPrompts: Record<PromptKind, string>;
  setCustomPrompt: (kind: PromptKind, value: string) => void;

  setDictationAgentMode: (mode: InferenceMode) => void;
  setDictationAgentProvider: (value: string) => void;
  setDictationAgentModel: (value: string) => void;
  setDictationAgentCloudMode: (value: string) => void;
  setDictationAgentCloudBaseUrl: (value: string) => void;
  setDictationAgentRemoteUrl: (url: string) => void;
  setDictationAgentCustomApiKey: (key: string) => void;

  setVoiceAgentScreenContext: (value: boolean) => void;
  setVoiceCallVoice: (value: VoiceCallVoice) => void;
  setVoiceCallSpeed: (value: number) => void;
  setVoiceCallLanguage: (value: VoiceCallLanguage) => void;
  setToneStyleEnabled: (value: boolean) => void;
  setToneStyles: (styles: ToneStyles) => void;
  setAppDictationRules: (rules: AppDictationRule[]) => void;
  setEmailDraftTarget: (value: EmailDraftTargetSetting) => void;
  setDefaultSummaryTemplateId: (clientId: string) => void;
  setUseDictationAgentVisionModel: (value: boolean) => void;
  setDictationAgentVisionProvider: (value: string) => void;
  setDictationAgentVisionModel: (value: string) => void;
  setDictationAgentVisionCloudMode: (value: string) => void;
  setDictationAgentVisionCloudBaseUrl: (value: string) => void;
  setDictationAgentVisionCustomApiKey: (key: string) => void;
  setDictationAgentVisionDisableThinking: (value: boolean) => void;

  setTranscriptionMode: (mode: InferenceMode) => void;
  setRemoteTranscriptionType: (type: SelfHostedType) => void;
  setRemoteTranscriptionUrl: (url: string) => void;
  setRemoteTranscriptionModel: (model: string) => void;
  setRemoteTranscriptionConvertToWav: (value: boolean) => void;
  setCustomTranscriptionConvertToWav: (value: boolean) => void;
  setSelfHostedSttHeaders: (surface: SelfHostedSttSurface, headers: SelfHostedSttHeader[]) => void;
  setCleanupMode: (mode: InferenceMode) => void;
  setCleanupRemoteUrl: (url: string) => void;
  setKeepLocalModelLoaded: (value: boolean) => void;
  setUnloadTranscriptionModelWhenIdle: (value: boolean) => void;

  setMeetingTranscriptionMode: (mode: InferenceMode) => void;
  setMeetingUseLocalWhisper: (value: boolean) => void;
  setMeetingWhisperModel: (value: string) => void;
  setMeetingLocalTranscriptionProvider: (value: LocalTranscriptionProvider) => void;
  setMeetingParakeetModel: (value: string) => void;
  setMeetingCohereModel: (value: string) => void;
  setMeetingCloudTranscriptionProvider: (value: string) => void;
  setMeetingCloudTranscriptionModel: (value: string) => void;
  setMeetingCloudTranscriptionBaseUrl: (value: string) => void;
  setMeetingCloudTranscriptionMode: (value: string) => void;
  setMeetingRemoteTranscriptionType: (type: SelfHostedType) => void;
  setMeetingRemoteTranscriptionUrl: (url: string) => void;
  setMeetingRemoteTranscriptionModel: (model: string) => void;

  setUploadTranscriptionMode: (mode: InferenceMode) => void;
  setUploadUseLocalWhisper: (value: boolean) => void;
  setUploadWhisperModel: (value: string) => void;
  setUploadLocalTranscriptionProvider: (value: LocalTranscriptionProvider) => void;
  setUploadParakeetModel: (value: string) => void;
  setUploadCohereModel: (value: string) => void;
  setUploadCloudTranscriptionProvider: (value: string) => void;
  setUploadCloudTranscriptionModel: (value: string) => void;
  setUploadCloudTranscriptionBaseUrl: (value: string) => void;
  setUploadCloudTranscriptionMode: (value: string) => void;
  setUploadRemoteTranscriptionUrl: (value: string) => void;
  setUploadRemoteTranscriptionModel: (value: string) => void;
  setUploadRemoteTranscriptionConvertToWav: (value: boolean) => void;
  setUploadCustomTranscriptionConvertToWav: (value: boolean) => void;
  setUploadRemoteTranscriptionChunkingEnabled: (value: boolean) => void;
  setUploadRemoteTranscriptionChunkSeconds: (seconds: number) => void;
  setUploadCustomTranscriptionChunkingEnabled: (value: boolean) => void;
  setUploadCustomTranscriptionChunkSeconds: (seconds: number) => void;

  setNoteFormattingMode: (mode: InferenceMode) => void;
  setNoteFormattingProvider: (value: string) => void;
  setNoteFormattingModel: (value: string) => void;
  setNoteFormattingCloudMode: (value: string) => void;
  setNoteFormattingCloudBaseUrl: (value: string) => void;
  setNoteFormattingRemoteUrl: (url: string) => void;
  setNoteFormattingCustomApiKey: (key: string) => void;

  setTranslationMode: (mode: InferenceMode) => void;
  setTranslationProvider: (value: string) => void;
  setTranslationModel: (value: string) => void;
  setTranslationCloudMode: (value: string) => void;
  setTranslationCloudBaseUrl: (value: string) => void;
  setTranslationRemoteUrl: (value: string) => void;
  setTranslationCustomApiKey: (value: string) => void;
  setTranslationDisableThinking: (value: boolean) => void;
  setUseDictationTranslation: (value: boolean) => void;
  setTranslationSourceLanguage: (value: string) => void;
  setTranslationTargetLanguage: (value: string) => void;
  setTranslationTargets: (targets: string[]) => void;

  setCleanupDisableThinking: (value: boolean) => void;
  setDictationAgentDisableThinking: (value: boolean) => void;
  setNoteFormattingDisableThinking: (value: boolean) => void;
  setChatAgentDisableThinking: (value: boolean) => void;

  setUseLocalWhisper: (value: boolean) => void;
  setWhisperModel: (value: string) => void;
  setLocalTranscriptionProvider: (value: LocalTranscriptionProvider) => void;
  setParakeetModel: (value: string) => void;
  setCohereModel: (value: string) => void;
  setAllowOpenAIFallback: (value: boolean) => void;
  setAllowLocalFallback: (value: boolean) => void;
  setFallbackWhisperModel: (value: string) => void;
  setPreferredLanguage: (value: string) => void;
  setChineseScriptPreference: (value: ChineseScriptPreference) => void;
  setEnglishVariantPreference: (value: EnglishVariantPreference) => void;
  setCloudTranscriptionProvider: (value: string) => void;
  setCloudTranscriptionModel: (value: string) => void;
  setCloudTranscriptionBaseUrl: (value: string) => void;
  setCloudTranscriptionMode: (value: string) => void;
  switchCloudTranscriptionProvider: (
    context: TranscriptionPolicyContext,
    providerId: string
  ) => void;
  switchReasoningProvider: (
    scope: InferenceScope,
    providerId: string,
    fallbackModel?: string
  ) => void;
  setCleanupCloudMode: (value: string) => void;
  setCleanupCloudBaseUrl: (value: string) => void;
  setCustomDictionary: (words: string[]) => void;
  setSharedDictionaryHints: (hints: SharedHintWords, workspaceId: string | null) => void;
  // `listsOwner`: the getListsOwnerRevision() an editor opened under; the edit
  // is dropped if the lists have belonged to another account since.
  updateCustomDictionary: (
    changes: { add?: string[]; remove?: string[] },
    listsOwner?: number
  ) => void;
  applyCustomDictionaryFromExternal: (words: string[]) => void;
  setSnippets: (snippets: Snippet[], listsOwner?: number) => void;
  applySnippetsFromExternal: (snippets: Snippet[]) => void;
  setAssemblyAiStreaming: (value: boolean) => void;
  setAutoGenerateNoteTitle: (value: boolean) => void;
  setUseCleanupModel: (value: boolean) => void;
  setUseDictationAgent: (value: boolean) => void;
  setCleanupModel: (value: string) => void;
  setCleanupProvider: (value: string) => void;
  setUiLanguage: (language: string) => void;

  setOpenaiApiKey: (key: string) => void;
  setAnthropicApiKey: (key: string) => void;
  setGeminiApiKey: (key: string) => void;
  setGroqApiKey: (key: string) => void;
  setXaiApiKey: (key: string) => void;
  setMistralApiKey: (key: string) => void;
  setSarvamApiKey: (key: string) => void;
  setOpenrouterApiKey: (key: string) => void;
  setCortiClientId: (key: string) => void;
  setCortiClientSecret: (key: string) => void;
  setCortiApiKey: (key: string) => void;
  setTinfoilApiKey: (key: string) => void;
  setDeepgramApiKey: (key: string) => void;
  setAssemblyaiApiKey: (key: string) => void;
  setZoomScribeApiKey: (key: string) => void;
  setElevenlabsApiKey: (key: string) => void;
  setCohereApiKey: (key: string) => void;
  setCustomTranscriptionApiKey: (key: string) => void;
  setCleanupCustomApiKey: (key: string) => void;

  sarvamMode: SarvamMode;
  meetingSarvamMode: SarvamMode;
  uploadSarvamMode: SarvamMode;
  setSarvamMode: (mode: string, context?: TranscriptionPolicyContext) => void;
  geminiTranscriptionMode: GeminiTranscriptionMode;
  setGeminiTranscriptionMode: (mode: string) => void;

  // Corti (BYOK)
  cortiEnvironment: string;
  cortiTenant: string;
  setCortiEnvironment: (value: string) => void;
  setCortiTenant: (value: string) => void;

  // Enterprise providers
  enterpriseSetupMode: EnterpriseSetupMode;
  enterpriseTranscriptionSetupMode: EnterpriseSetupMode;
  bedrockAuthMode: string;
  bedrockRegion: string;
  bedrockProfile: string;
  bedrockAccessKeyId: string;
  bedrockSecretAccessKey: string;
  bedrockSessionToken: string;
  azureEndpoint: string;
  azureApiKey: string;
  azureDeploymentName: string;
  azureApiVersion: string;
  vertexAuthMode: string;
  vertexProject: string;
  vertexLocation: string;
  vertexApiKey: string;
  setBedrockAuthMode: (value: string) => void;
  setEnterpriseSetupMode: (value: EnterpriseSetupMode) => void;
  setEnterpriseTranscriptionSetupMode: (value: EnterpriseSetupMode) => void;
  setBedrockRegion: (value: string) => void;
  setBedrockProfile: (value: string) => void;
  setBedrockAccessKeyId: (key: string) => void;
  setBedrockSecretAccessKey: (key: string) => void;
  setBedrockSessionToken: (key: string) => void;
  setAzureEndpoint: (value: string) => void;
  setAzureApiKey: (key: string) => void;
  setAzureDeploymentName: (value: string) => void;
  setAzureApiVersion: (value: string) => void;
  setVertexAuthMode: (value: string) => void;
  setVertexProject: (value: string) => void;
  setVertexLocation: (value: string) => void;
  setVertexApiKey: (key: string) => void;

  setDictationKey: (key: string) => void;
  setMeetingKey: (key: string) => void;
  setVoiceAgentKey: (key: string) => Promise<HotkeyRegistrationResult>;
  translationKey: string;
  setTranslationKey: (key: string) => Promise<HotkeyRegistrationResult>;
  setAnnotateEnabled: (enabled: boolean) => void;
  setAnnotateKey: (key: string) => Promise<HotkeyRegistrationResult>;
  setAnnotateDefaultTarget: (target: string) => void;
  setAnnotateLastTargetId: (targetId: string) => void;
  setAnnotateAutoSubmit: (enabled: boolean) => void;
  setAnnotateNewChat: (enabled: boolean) => void;
  setAnnotateCropMode: (mode: "full" | "region") => void;
  setAnnotateSaveCaptures: (enabled: boolean) => void;
  setAnnotateCaptureRetentionDays: (days: number) => void;
  rememberAnnotateTargetForContext: (contextKey: string, targetId: string) => void;
  customTransforms: CustomTransform[];
  transformHotkeys: Record<string, string>;
  setCustomTransforms: (transforms: CustomTransform[]) => void;
  addCustomTransform: (
    transform: Omit<CustomTransform, "id"> & { id?: string }
  ) => CustomTransform | null;
  updateCustomTransform: (id: string, patch: Partial<Omit<CustomTransform, "id">>) => void;
  deleteCustomTransform: (id: string) => Promise<HotkeyRegistrationResult>;
  setTransformHotkey: (
    transformId: string,
    hotkey: string,
    label?: string
  ) => Promise<HotkeyRegistrationResult>;
  setMeetingHotkeyLayoutMode: (mode: "side-panel" | "full-width") => void;
  setOnboardingUseCases: (useCases: string[]) => void;
  setOnboardingUseCaseNote: (note: string) => void;
  setSpokenLanguages: (languages: string[]) => void;
  setActivationMode: (mode: "tap" | "push") => void;

  setPreferBuiltInMic: (value: boolean) => void;
  setMicrophoneSelectionMode: (mode: MicrophoneSelectionMode) => void;
  setSelectedMicDevice: (deviceId: string, label: string) => void;
  setMicWarmHoldSeconds: (seconds: number) => void;

  setTheme: (value: "light" | "dark" | "auto") => void;
  setCloudBackupEnabled: (value: boolean) => void;
  setInsightsSyncEnabled: (value: boolean) => void;
  setTelemetryEnabled: (value: boolean) => void;
  setAudioRetentionDays: (days: number) => void;
  setTranscriptRetentionDays: (days: number) => void;
  setDataRetentionEnabled: (value: boolean) => void;
  setSaveDiscardedTranscriptions: (value: boolean) => void;
  setAudioCuesEnabled: (value: boolean) => void;
  setPauseMediaOnDictation: (value: boolean) => void;
  setFloatingIconAutoHide: (enabled: boolean) => void;
  setStartMinimized: (enabled: boolean) => void;
  setGcalAccounts: (accounts: CalendarAccount[]) => void;
  setMcalAccounts: (accounts: MicrosoftCalendarAccount[]) => void;
  setNotificationsEnabled: (value: boolean) => void;
  setNotifyMeetingDetection: (value: boolean) => void;
  setNotifyCalendarReminders: (value: boolean) => void;
  setMeetingDetectionIgnoredApps: (apps: MeetingDetectionApp[]) => void;
  setAutoUpdatesEnabled: (enabled: boolean) => void;
  setGcalPrimaryOnly: (value: boolean) => void;
  setMcalPrimaryOnly: (value: boolean) => void;
  setAppleCalendarConnected: (value: boolean) => void;
  setMeetingProcessDetection: (value: boolean) => void;
  setSpeakerDiarizationEnabled: (value: boolean) => void;
  setDictationSileroEnabled: (value: boolean) => void;
  setNoteRecordingSileroEnabled: (value: boolean) => void;
  setMeetingSileroEnabled: (value: boolean) => void;
  setMeetingAecEnabled: (value: boolean) => void;
  setMeetingMicChannel: (value: MeetingMicChannel) => void;
  setMeetingMicChannelHintDismissed: (value: boolean) => void;
  setWhisperVadThreshold: (value: number) => void;
  setWhisperVadMinSpeechDurationMs: (value: number) => void;
  setWhisperVadMinSilenceDurationMs: (value: number) => void;
  setWhisperVadMaxSpeechDurationS: (value: number) => void;
  setWhisperVadSpeechPadMs: (value: number) => void;
  setWhisperVadSamplesOverlap: (value: number) => void;
  setPanelStartPosition: (position: "bottom-right" | "center" | "bottom-left") => void;
  setShowTranscriptionPreview: (value: boolean) => void;
  setAutoPasteEnabled: (value: boolean) => void;
  setKeepTranscriptionInClipboard: (value: boolean) => void;
  setNoteFilesEnabled: (value: boolean) => void;
  setNoteFilesPath: (value: string) => void;
  setIsSignedIn: (value: boolean) => void;

  setChatAgentModel: (value: string) => void;
  setChatAgentProvider: (value: string) => void;
  setChatAgentCloudMode: (value: string) => void;
  setChatAgentMode: (mode: InferenceMode) => void;
  setChatAgentCloudBaseUrl: (value: string) => void;
  setChatAgentRemoteUrl: (url: string) => void;
  setChatAgentCustomApiKey: (key: string) => void;

  updateTranscriptionSettings: (settings: Partial<TranscriptionSettings>) => void;
  setCloudTranscriptionForAllScopes: (settings: Partial<TranscriptionSettings>) => void;
  updateCleanupSettings: (settings: Partial<CleanupSettings>) => void;
  setCloudReasoningForAllScopes: (
    settings: Partial<CleanupSettings & Pick<ApiKeySettings, "cleanupCustomApiKey">>
  ) => void;
  updateApiKeys: (keys: Partial<ApiKeySettings>) => void;
  updateChatAgentSettings: (settings: Partial<ChatAgentSettings>) => void;
}

function createStringSetter(key: string) {
  return (value: string) => {
    if (isBrowser) localStorage.setItem(key, value);
    useSettingsStore.setState({ [key]: value });
  };
}

// A blank Note Recording field inherits dictation. A batch-only dictation choice
// must not replace the provider or model the recorder was already using.
function preserveInheritedMeetingSelection(previous: SettingsState): void {
  const current = useSettingsStore.getState();
  if (!current.meetingCloudTranscriptionProvider)
    current.setMeetingCloudTranscriptionProvider(previous.cloudTranscriptionProvider);
  if (!current.meetingCloudTranscriptionModel)
    current.setMeetingCloudTranscriptionModel(previous.cloudTranscriptionModel);
}

function persistTranscriptionModelMemory(memory: Record<string, string>) {
  if (isBrowser) localStorage.setItem("transcriptionModelByProvider", JSON.stringify(memory));
  useSettingsStore.setState({ transcriptionModelByProvider: memory });
}

function persistReasoningModelMemory(memory: Record<string, string>) {
  if (isBrowser) localStorage.setItem("reasoningModelByProvider", JSON.stringify(memory));
  useSettingsStore.setState({ reasoningModelByProvider: memory });
}

function readModelMemory(key: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readString(key, "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

/** Writes a string setting whose key is computed rather than known up front. */
export function setStringSetting(key: keyof SettingsState, value: string): void {
  createStringSetter(key)(value);
}

function createBooleanSetter(key: string) {
  return (value: boolean) => {
    if (isBrowser) localStorage.setItem(key, String(value));
    useSettingsStore.setState({ [key]: value });
  };
}

// Synced from the setter, so only the window the change was made in tells main.
function createNotificationPreferenceSetter(key: string) {
  const setValue = createBooleanSetter(key);
  return (value: boolean) => {
    setValue(value);
    if (isBrowser) void window.electronAPI?.syncNotificationPreferences?.({ [key]: value });
  };
}

function createNumberSetter(key: string) {
  return (value: number) => {
    if (isBrowser) localStorage.setItem(key, String(value));
    useSettingsStore.setState({ [key]: value });
  };
}

// Setter for hotkeys that must be registered with the main process before
// being persisted. Rolls back to the previous key if registration fails.
// Resolves to false on failure so optimistic UIs (HotkeyListInput) can revert.
function createRegisteredHotkeySetter(
  key: "voiceAgentKey" | "translationKey" | "annotateKey",
  label: string,
  getRegisterFn: () => ((hotkey: string) => Promise<HotkeyRegistrationResult>) | undefined,
  fallbackSave?: (hotkey: string) => void
) {
  return async (hotkey: string): Promise<HotkeyRegistrationResult> => {
    if (!isBrowser) {
      useSettingsStore.setState({ [key]: hotkey });
      return { success: true };
    }

    const registerFn = getRegisterFn();
    if (!registerFn) {
      localStorage.setItem(key, hotkey);
      useSettingsStore.setState({ [key]: hotkey });
      fallbackSave?.(hotkey);
      return { success: true };
    }

    const previousKey = useSettingsStore.getState()[key];

    try {
      const result = await registerFn(hotkey);
      if (!result?.success) {
        localStorage.setItem(key, previousKey);
        useSettingsStore.setState({ [key]: previousKey });
        logger.warn(`Failed to update ${label}`, { hotkey, message: result?.message }, "settings");
        return { success: false, message: result?.message };
      }

      localStorage.setItem(key, hotkey);
      useSettingsStore.setState({ [key]: hotkey });
      return { success: true };
    } catch (error) {
      logger.warn(
        `Failed to update ${label}`,
        { hotkey, error: error instanceof Error ? error.message : String(error) },
        "settings"
      );
      return { success: false };
    }
  };
}

let envPersistTimer: ReturnType<typeof setTimeout> | null = null;
function debouncedPersistToEnv() {
  if (!isBrowser) return;
  if (envPersistTimer) clearTimeout(envPersistTimer);
  envPersistTimer = setTimeout(() => {
    window.electronAPI?.saveAllKeysToEnv?.().catch((err) => {
      logger.warn(
        "Failed to persist API keys to .env",
        { error: (err as Error).message },
        "settings"
      );
    });
  }, 1000);
}

const SECRET_IPC_SAVERS = {
  openai: "saveOpenAIKey",
  anthropic: "saveAnthropicKey",
  gemini: "saveGeminiKey",
  groq: "saveGroqKey",
  xai: "saveXaiKey",
  mistral: "saveMistralKey",
  sarvam: "saveSarvamKey",
  openrouter: "saveOpenrouterKey",
  cortiClientId: "saveCortiClientId",
  cortiClientSecret: "saveCortiClientSecret",
  cortiApiKey: "saveCortiKey",
  tinfoil: "saveTinfoilKey",
  deepgram: "saveDeepgramKey",
  assemblyai: "saveAssemblyAIKey",
  zoomScribe: "saveZoomScribeKey",
  elevenlabs: "saveElevenlabsKey",
  cohere: "saveCohereKey",
  customTranscription: "saveCustomTranscriptionKey",
  selfHostedSttHeaders: "saveSelfHostedSttHeaders",
  cleanupCustom: "saveCleanupCustomKey",
  noteFormattingCustom: "saveNoteFormattingCustomKey",
  translationCustom: "saveTranslationCustomKey",
  dictationAgentCustom: "saveDictationAgentCustomKey",
  dictationAgentVisionCustom: "saveDictationAgentVisionCustomKey",
  chatAgentCustom: "saveChatAgentCustomKey",
  bedrockAccessKeyId: "saveBedrockAccessKeyId",
  bedrockSecretAccessKey: "saveBedrockSecretAccessKey",
  bedrockSessionToken: "saveBedrockSessionToken",
  azureApiKey: "saveAzureApiKey",
  vertexApiKey: "saveVertexApiKey",
} as const;

type SecretProvider = keyof typeof SECRET_IPC_SAVERS;
const secretWriteVersions: Record<string, number> = {};

const secretGetters: Record<string, keyof Window["electronAPI"]> = {};
type SecretSaveOutcome = { published: boolean; persisted: boolean };
const secretSaveRequests: Record<string, Promise<SecretSaveOutcome> | undefined> = {};

async function saveSecret(provider: SecretProvider, key: string): Promise<SecretSaveOutcome> {
  if (!isBrowser) return { published: false, persisted: false };
  try {
    const save = window.electronAPI?.[SECRET_IPC_SAVERS[provider]] as
      ((key: string) => Promise<{ success?: boolean; code?: string }>) | undefined;
    const result = await save?.(key);
    const persisted = result?.success === true;
    if (!persisted) logger.warn("Failed to persist secret", { provider }, "settings");
    // A disk failure still acknowledges current main-process memory; a failed
    // IPC publication must not let inference silently fall back to an old key.
    return {
      published: persisted || result?.code === "SECRET_PERSIST_FAILED",
      persisted,
    };
  } catch {
    logger.warn("Failed to publish secret", { provider }, "settings");
    return { published: false, persisted: false };
  }
}

// Inference must not race a locally accepted edit with an older main-process value.
export async function waitForSecretPublication(storeKey: string): Promise<void> {
  let request = secretSaveRequests[storeKey];
  while (request) {
    const { published } = await request;
    if (request === secretSaveRequests[storeKey]) {
      if (!published) {
        throw Object.assign(new Error("Credential publication failed"), {
          code: "SECRET_PUBLICATION_FAILED",
        });
      }
      return;
    }
    request = secretSaveRequests[storeKey];
  }
}

const STALE_SECRET_LOCALSTORAGE_KEYS = [
  "openaiApiKey",
  "anthropicApiKey",
  "geminiApiKey",
  "groqApiKey",
  "xaiApiKey",
  "mistralApiKey",
  "sarvamApiKey",
  "openrouterApiKey",
  "cortiClientId",
  "cortiClientSecret",
  "cortiApiKey",
  "tinfoilApiKey",
  "deepgramApiKey",
  "assemblyaiApiKey",
  "zoomScribeApiKey",
  "elevenlabsApiKey",
  "cohereApiKey",
  "customTranscriptionApiKey",
  "selfHostedSttHeaders",
  "customReasoningApiKey",
  "cleanupCustomApiKey",
  "noteFormattingCustomApiKey",
  "translationCustomApiKey",
  "dictationAgentCustomApiKey",
  "dictationAgentVisionCustomApiKey",
  "chatAgentCustomApiKey",
  "bedrockAccessKeyId",
  "bedrockSecretAccessKey",
  "bedrockSessionToken",
  "azureApiKey",
  "vertexApiKey",
] as const;

function invalidateApiKeyCaches(provider?: "tinfoil") {
  if (provider === "tinfoil") {
    if (_ReasoningService) {
      _ReasoningService.clearApiKeyCache();
    } else {
      import("../services/ReasoningService")
        .then((mod) => {
          _ReasoningService = mod.default;
          _ReasoningService.clearApiKeyCache();
        })
        .catch(() => {});
    }
  }
  if (isBrowser) window.dispatchEvent(new Event("api-key-changed"));
}

// Dedicated key setters share write ownership and immediate secure publication.
// Provider-specific client invalidation (e.g. Tinfoil) remains separate.
function createSecretSetter(
  storeKey: string,
  saver: SecretProvider,
  cacheProvider?: Parameters<typeof invalidateApiKeyCaches>[0]
) {
  registerSecretGetter(storeKey, saver);
  return (key: string) => {
    const previous = useSettingsStore.getState()[storeKey as keyof SettingsState];
    writeSecret(storeKey, saver, key, key);
    if (previous !== key) invalidateApiKeyCaches(cacheProvider);
  };
}

function registerSecretGetter(storeKey: string, saver: SecretProvider) {
  secretGetters[storeKey] = SECRET_IPC_SAVERS[saver].replace(
    /^save/,
    "get"
  ) as keyof Window["electronAPI"];
}

function writeSecret(storeKey: string, saver: SecretProvider, value: unknown, saved: string) {
  secretWriteVersions[storeKey] = (secretWriteVersions[storeKey] ?? 0) + 1;
  useSettingsStore.setState({ [storeKey]: value });
  secretSaveRequests[storeKey] = saveSecret(saver, saved);
}

registerSecretGetter("selfHostedSttHeaders", "selfHostedSttHeaders");

export const MAX_TRANSLATION_TARGETS = 5;

export const useSettingsStore = create<SettingsState>()((set, get) => ({
  agentName: readString("agentName", "OpenWhispr").trim() || "OpenWhispr",
  uiLanguage: "en",
  useLocalWhisper: readBoolean("useLocalWhisper", false),
  whisperModel: readString("whisperModel", "base"),
  localTranscriptionProvider: readLocalProvider("localTranscriptionProvider"),
  parakeetModel: readString("parakeetModel", ""),
  cohereModel: readString("cohereModel", DEFAULT_COHERE_MODEL),
  allowOpenAIFallback: readBoolean("allowOpenAIFallback", false),
  allowLocalFallback: readBoolean("allowLocalFallback", false),
  fallbackWhisperModel: readString("fallbackWhisperModel", "base"),
  preferredLanguage: readString("preferredLanguage", "auto"),
  chineseScriptPreference: normalizeChineseScriptPreference(
    readString("chineseScriptPreference", "as-transcribed")
  ),
  englishVariantPreference: normalizeEnglishVariantPreference(
    readString("englishVariantPreference", "as-transcribed")
  ),
  cloudTranscriptionProvider: readString(
    "cloudTranscriptionProvider",
    DEFAULT_CLOUD_TRANSCRIPTION_PROVIDER
  ),
  cloudTranscriptionModel: readString("cloudTranscriptionModel", "gpt-4o-mini-transcribe"),
  cloudTranscriptionBaseUrl: readString(
    "cloudTranscriptionBaseUrl",
    API_ENDPOINTS.TRANSCRIPTION_BASE
  ),
  customTranscriptionConvertToWav: readBoolean("customTranscriptionConvertToWav", true),
  transcriptionModelByProvider: readModelMemory("transcriptionModelByProvider"),
  reasoningModelByProvider: readModelMemory("reasoningModelByProvider"),
  // Secrets aren't hydrated yet at construction; the BYOK default is set
  // post-hydration in initializeSettings.
  cloudTranscriptionMode: readString("cloudTranscriptionMode", "openwhispr"),
  cleanupCloudMode: readString("cleanupCloudMode", "openwhispr"),
  cleanupCloudBaseUrl: readString("cleanupCloudBaseUrl", API_ENDPOINTS.OPENAI_BASE),
  sarvamMode: resolveSarvamMode(readString("sarvamMode", "")),
  meetingSarvamMode: resolveSarvamMode(readString("meetingSarvamMode", "")),
  uploadSarvamMode: resolveSarvamMode(readString("uploadSarvamMode", "")),
  geminiTranscriptionMode: resolveGeminiTranscriptionMode(
    readString("geminiTranscriptionMode", "")
  ),
  cortiEnvironment: readString("cortiEnvironment", "us"),
  cortiTenant: readString("cortiTenant", "base"),
  customDictionary: readStringArray("customDictionary", []),
  sharedDictionaryHints: readPersistedSharedHints(),
  snippets: (() => {
    try {
      const parsed = JSON.parse(readString("snippets", "[]"));
      return Array.isArray(parsed) ? (parsed as Snippet[]) : [];
    } catch {
      return [];
    }
  })(),
  assemblyAiStreaming: readBoolean("assemblyAiStreaming", true),

  autoGenerateNoteTitle: readBoolean("autoGenerateNoteTitle", true),
  useCleanupModel: readBoolean("useCleanupModel", true),
  useDictationAgent: readBoolean("useDictationAgent", true),
  cleanupModel: readString("cleanupModel", ""),
  cleanupProvider: readString("cleanupProvider", "openai"),

  // Secrets hydrate from main process in initializeSettings, never from localStorage.
  openaiApiKey: "",
  anthropicApiKey: "",
  geminiApiKey: "",
  groqApiKey: "",
  xaiApiKey: "",
  mistralApiKey: "",
  sarvamApiKey: "",
  openrouterApiKey: "",
  cortiClientId: "",
  cortiClientSecret: "",
  cortiApiKey: "",
  tinfoilApiKey: "",
  deepgramApiKey: "",
  assemblyaiApiKey: "",
  zoomScribeApiKey: "",
  elevenlabsApiKey: "",
  cohereApiKey: "",
  customTranscriptionApiKey: "",
  cleanupCustomApiKey: "",

  // Enterprise providers
  enterpriseSetupMode: (() => {
    const v = readString("enterpriseSetupMode", "auto");
    if (v === "auto" || v === "managed" || v === "manual") return v;
    return "auto" as EnterpriseSetupMode;
  })(),
  enterpriseTranscriptionSetupMode: (() => {
    const v = readString("enterpriseTranscriptionSetupMode", "auto");
    if (v === "auto" || v === "managed" || v === "manual") return v;
    return "auto" as EnterpriseSetupMode;
  })(),
  bedrockAuthMode: readString("bedrockAuthMode", "sso"),
  bedrockRegion: readString("bedrockRegion", "us-east-1"),
  bedrockProfile: readString("bedrockProfile", ""),
  bedrockAccessKeyId: "",
  bedrockSecretAccessKey: "",
  bedrockSessionToken: "",
  azureEndpoint: readString("azureEndpoint", ""),
  azureApiKey: "",
  azureDeploymentName: readString("azureDeploymentName", ""),
  azureApiVersion: readString("azureApiVersion", "2024-10-21"),
  vertexAuthMode: readString("vertexAuthMode", "adc"),
  vertexProject: readString("vertexProject", ""),
  vertexLocation: readString("vertexLocation", "us-central1"),
  vertexApiKey: "",

  dictationKey: readString("dictationKey", ""),
  activeDictationKey: null,
  meetingKey: readString("meetingKey", ""),
  voiceAgentKey: readString("voiceAgentKey", ""),
  translationKey: readString("translationKey", ""),
  annotateKey: readString("annotateKey", ""),
  customTransforms: (() => {
    if (!isBrowser) return createDefaultTransforms();
    try {
      const raw = localStorage.getItem("customTransforms");
      if (raw === null) return createDefaultTransforms();
      return normalizeCustomTransforms(JSON.parse(raw));
    } catch {
      return createDefaultTransforms();
    }
  })(),
  transformHotkeys: (() => {
    try {
      return normalizeTransformHotkeys(JSON.parse(readString("transformHotkeys", "{}")));
    } catch {
      return {};
    }
  })(),
  onboardingUseCases: readStringArray("onboardingUseCases", []),
  onboardingUseCaseNote: readString("onboardingUseCaseNote", ""),
  spokenLanguages: readStringArray("spokenLanguages", []),
  meetingHotkeyLayoutMode: (readString("meetingHotkeyLayoutMode", "full-width") === "side-panel"
    ? "side-panel"
    : "full-width") as "side-panel" | "full-width",
  activationMode: (readString("activationMode", "tap") === "push" ? "push" : "tap") as
    "tap" | "push",

  microphoneSelectionMode: (() => {
    const mode = readString("microphoneSelectionMode", "system");
    return (
      mode === "built-in" || mode === "specific" ? mode : "system"
    ) as MicrophoneSelectionMode;
  })(),
  preferBuiltInMic: readBoolean("preferBuiltInMic", false),
  selectedMicDeviceId: readString("selectedMicDeviceId", ""),
  selectedMicDeviceLabel: readString("selectedMicDeviceLabel", ""),
  micWarmHoldSeconds: snapMicWarmHold(readNumber("micWarmHoldSeconds", 0)),

  theme: (() => {
    const v = readString("theme", "auto");
    if (v === "light" || v === "dark" || v === "auto") return v;
    return "auto" as const;
  })(),
  cloudBackupEnabled: readBoolean("cloudBackupEnabled", false),
  insightsSyncEnabled: readBoolean("insightsSyncEnabled", false),
  telemetryEnabled: readBoolean("telemetryEnabled", false),
  audioRetentionDays: readNumber("audioRetentionDays", 30),
  transcriptRetentionDays: readNumber("transcriptRetentionDays", 0),
  dataRetentionEnabled: readBoolean("dataRetentionEnabled", true),
  saveDiscardedTranscriptions: readBoolean("saveDiscardedTranscriptions", false),
  audioCuesEnabled: readBoolean("audioCuesEnabled", true),
  pauseMediaOnDictation: readBoolean("pauseMediaOnDictation", false),
  floatingIconAutoHide: readBoolean("floatingIconAutoHide", false),
  startMinimized: readBoolean("startMinimized", false),
  notificationsEnabled: readBoolean("notificationsEnabled", true),
  notifyMeetingDetection: readBoolean("notifyMeetingDetection", true),
  notifyCalendarReminders: readBoolean("notifyCalendarReminders", true),
  meetingDetectionIgnoredApps: parseIgnoredApps(readString("meetingDetectionIgnoredApps", "[]")),
  autoUpdatesEnabled: readBoolean("autoUpdatesEnabled", true),
  // Login lists come from main. The old shared cache can belong to another account.
  gcalAccounts: [],
  gcalConnected: false,
  gcalEmail: "",
  mcalAccounts: [],
  mcalConnected: false,
  gcalPrimaryOnly: readBoolean("gcalPrimaryOnly", true),
  mcalPrimaryOnly: readBoolean("mcalPrimaryOnly", true),
  appleCalendarConnected: readBoolean("appleCalendarConnected", false),
  meetingProcessDetection: readBoolean("meetingProcessDetection", true),
  speakerDiarizationEnabled: readBoolean("speakerDiarizationEnabled", true),
  // Off by default: VAD on pause-heavy dictations can strip the speech and make
  // Whisper hallucinate the dictionary prompt as the transcript (#1454).
  dictationSileroEnabled: readBoolean("dictationSileroEnabled", false),
  noteRecordingSileroEnabled: readBoolean("noteRecordingSileroEnabled", true),
  meetingSileroEnabled: readBoolean("meetingSileroEnabled", true),
  // Acoustic echo cancellation for meetings is opt-in: on headsets there's no
  // echo to cancel and it can suppress the mic entirely. See ipcHandlers AEC gate.
  meetingAecEnabled: readBoolean("meetingAecEnabled", false),
  // Input 1 unless the user picked Input 2 (a stereo interface with the mic on
  // its second input, #2893). The recording only ever suggests the switch.
  meetingMicChannel: snapMeetingMicChannel(readNumber("meetingMicChannel", 0)),
  meetingMicChannelHintDismissed: readBoolean("meetingMicChannelHintDismissed", false),
  whisperVadThreshold: clampVadValue("threshold", readString("whisperVadThreshold", "0.5")),
  whisperVadMinSpeechDurationMs: clampVadValue(
    "minSpeechDurationMs",
    readString("whisperVadMinSpeechDurationMs", "250")
  ),
  whisperVadMinSilenceDurationMs: clampVadValue(
    "minSilenceDurationMs",
    readString("whisperVadMinSilenceDurationMs", "200")
  ),
  whisperVadMaxSpeechDurationS: clampVadValue(
    "maxSpeechDurationS",
    readString("whisperVadMaxSpeechDurationS", "30")
  ),
  whisperVadSpeechPadMs: clampVadValue("speechPadMs", readString("whisperVadSpeechPadMs", "100")),
  whisperVadSamplesOverlap: clampVadValue(
    "samplesOverlap",
    readString("whisperVadSamplesOverlap", "0.5")
  ),
  panelStartPosition: (() => {
    const v = readString("panelStartPosition", "bottom-right");
    if (v === "bottom-right" || v === "center" || v === "bottom-left") return v;
    return "bottom-right" as const;
  })(),
  showTranscriptionPreview: readBoolean("showTranscriptionPreview", false),
  autoPasteEnabled: readBoolean("autoPasteEnabled", true),
  keepTranscriptionInClipboard: readBoolean("keepTranscriptionInClipboard", false),
  noteFilesEnabled: readBoolean("noteFilesEnabled", false),
  noteFilesPath: readString("noteFilesPath", ""),
  isSignedIn: readBoolean("isSignedIn", false),

  transcriptionMode: (() => {
    const v = readString("transcriptionMode", "openwhispr");
    if (v === "openwhispr" || v === "providers" || v === "local" || v === "self-hosted") return v;
    return "openwhispr" as InferenceMode;
  })(),
  remoteTranscriptionType: (() => {
    const v = readString("remoteTranscriptionType", "lan");
    return v === "openai-compatible" ? "openai-compatible" : ("lan" as SelfHostedType);
  })(),
  remoteTranscriptionUrl: readString("remoteTranscriptionUrl", ""),
  remoteTranscriptionModel: readString("remoteTranscriptionModel", ""),
  remoteTranscriptionConvertToWav: readBoolean("remoteTranscriptionConvertToWav", false),
  selfHostedSttHeaders: { dictation: [], upload: [], meeting: [] },
  cleanupMode: (() => {
    const v = readString("cleanupMode", "openwhispr");
    if (
      v === "openwhispr" ||
      v === "providers" ||
      v === "local" ||
      v === "self-hosted" ||
      v === "enterprise"
    )
      return v;
    return "openwhispr" as InferenceMode;
  })(),
  cleanupRemoteUrl: readString("cleanupRemoteUrl", ""),
  keepLocalModelLoaded: readBoolean("keepLocalModelLoaded", false),
  unloadTranscriptionModelWhenIdle: readBoolean("unloadTranscriptionModelWhenIdle", false),

  meetingTranscriptionMode: (() => {
    const v = readString("meetingTranscriptionMode", "openwhispr");
    if (v === "openwhispr" || v === "providers" || v === "local" || v === "self-hosted") return v;
    return "openwhispr" as InferenceMode;
  })(),
  meetingUseLocalWhisper: readBoolean("meetingUseLocalWhisper", false),
  meetingWhisperModel: readString("meetingWhisperModel", ""),
  meetingLocalTranscriptionProvider: readScopedLocalProvider("meetingLocalTranscriptionProvider"),
  meetingParakeetModel: readString("meetingParakeetModel", ""),
  meetingCohereModel: readString("meetingCohereModel", ""),
  meetingRemovedLocalModel: readString("meetingRemovedLocalModel", ""),
  meetingCloudTranscriptionProvider: readString("meetingCloudTranscriptionProvider", ""),
  meetingCloudTranscriptionModel: readString("meetingCloudTranscriptionModel", ""),
  meetingCloudTranscriptionBaseUrl: readString("meetingCloudTranscriptionBaseUrl", ""),
  meetingCloudTranscriptionMode: readString("meetingCloudTranscriptionMode", ""),
  meetingRemoteTranscriptionType: (() => {
    const v = readString("meetingRemoteTranscriptionType", "lan");
    return v === "openai-compatible" ? "openai-compatible" : ("lan" as SelfHostedType);
  })(),
  meetingRemoteTranscriptionUrl: readString("meetingRemoteTranscriptionUrl", ""),
  meetingRemoteTranscriptionModel: readString("meetingRemoteTranscriptionModel", ""),

  uploadTranscriptionMode: (() => {
    const v = readString("uploadTranscriptionMode", "openwhispr");
    if (v === "openwhispr" || v === "providers" || v === "local" || v === "self-hosted") return v;
    return "openwhispr" as InferenceMode;
  })(),
  uploadUseLocalWhisper: readBoolean("uploadUseLocalWhisper", false),
  uploadWhisperModel: readString("uploadWhisperModel", ""),
  uploadLocalTranscriptionProvider: readScopedLocalProvider("uploadLocalTranscriptionProvider"),
  uploadParakeetModel: readString("uploadParakeetModel", ""),
  uploadCohereModel: readString("uploadCohereModel", ""),
  uploadCloudTranscriptionProvider: readString("uploadCloudTranscriptionProvider", ""),
  uploadCloudTranscriptionModel: readString("uploadCloudTranscriptionModel", ""),
  uploadCloudTranscriptionBaseUrl: readString("uploadCloudTranscriptionBaseUrl", ""),
  uploadCloudTranscriptionMode: readString("uploadCloudTranscriptionMode", ""),
  uploadRemoteTranscriptionUrl: readString("uploadRemoteTranscriptionUrl", ""),
  uploadRemoteTranscriptionModel: readString("uploadRemoteTranscriptionModel", ""),
  uploadRemoteTranscriptionConvertToWav: readBoolean(
    "uploadRemoteTranscriptionConvertToWav",
    false
  ),
  uploadCustomTranscriptionConvertToWav: readBoolean("uploadCustomTranscriptionConvertToWav", true),
  uploadRemoteTranscriptionChunkingEnabled: readBoolean(
    "uploadRemoteTranscriptionChunkingEnabled",
    false
  ),
  uploadRemoteTranscriptionChunkSeconds: clampUploadChunkSeconds(
    readNumber("uploadRemoteTranscriptionChunkSeconds", DEFAULT_UPLOAD_CHUNK_SECONDS)
  ),
  uploadCustomTranscriptionChunkingEnabled: readBoolean(
    "uploadCustomTranscriptionChunkingEnabled",
    false
  ),
  uploadCustomTranscriptionChunkSeconds: clampUploadChunkSeconds(
    readNumber("uploadCustomTranscriptionChunkSeconds", DEFAULT_UPLOAD_CHUNK_SECONDS)
  ),

  noteFormattingMode: (() => {
    const v = readString("noteFormattingMode", "openwhispr");
    if (
      v === "openwhispr" ||
      v === "providers" ||
      v === "local" ||
      v === "self-hosted" ||
      v === "enterprise"
    )
      return v;
    return "openwhispr" as InferenceMode;
  })(),
  noteFormattingProvider: readString("noteFormattingProvider", ""),
  noteFormattingModel: readString("noteFormattingModel", ""),
  noteFormattingCloudMode: readString("noteFormattingCloudMode", ""),
  noteFormattingCloudBaseUrl: readString("noteFormattingCloudBaseUrl", ""),
  noteFormattingRemoteUrl: readString("noteFormattingRemoteUrl", ""),
  noteFormattingCustomApiKey: readString("noteFormattingCustomApiKey", ""),

  translationMode: (() => {
    const v = readString("translationMode", "openwhispr");
    if (
      v === "openwhispr" ||
      v === "providers" ||
      v === "local" ||
      v === "self-hosted" ||
      v === "enterprise"
    )
      return v;
    return "openwhispr" as InferenceMode;
  })(),
  translationProvider: readString("translationProvider", ""),
  translationModel: readString("translationModel", ""),
  translationCloudMode: readString("translationCloudMode", "openwhispr"),
  translationCloudBaseUrl: readString("translationCloudBaseUrl", ""),
  translationRemoteUrl: readString("translationRemoteUrl", ""),
  translationCustomApiKey: readString("translationCustomApiKey", ""),
  translationDisableThinking: readBoolean("translationDisableThinking", true),
  translationReasoningEffort: readString("translationReasoningEffort", ""),
  useDictationTranslation: readBoolean("useDictationTranslation", false),
  translationSourceLanguage: readString("translationSourceLanguage", "auto"),
  translationTargetLanguage: readString("translationTargetLanguage", ""),
  translationTargets: (() => {
    // Seed from the saved array; otherwise from the single active target if set.
    const stored = isBrowser ? localStorage.getItem("translationTargets") : null;
    if (stored !== null) return readStringArray("translationTargets", []);
    const active = readString("translationTargetLanguage", "");
    return active ? [active] : [];
  })(),

  setTranscriptionMode: createStringSetter("transcriptionMode") as (mode: InferenceMode) => void,
  setRemoteTranscriptionType: createStringSetter("remoteTranscriptionType") as (
    type: SelfHostedType
  ) => void,
  setRemoteTranscriptionUrl: createStringSetter("remoteTranscriptionUrl"),
  setRemoteTranscriptionModel: createStringSetter("remoteTranscriptionModel"),
  setRemoteTranscriptionConvertToWav: createBooleanSetter("remoteTranscriptionConvertToWav"),
  setCustomTranscriptionConvertToWav: createBooleanSetter("customTranscriptionConvertToWav"),
  setSelfHostedSttHeaders: (surface, headers) => {
    const previous = get().selfHostedSttHeaders;
    const next = { ...previous, [surface]: headers };
    const serialized = serializeSelfHostedSttHeaders(next);
    writeSecret("selfHostedSttHeaders", "selfHostedSttHeaders", next, serialized);
    if (serializeSelfHostedSttHeaders(previous) !== serialized) {
      invalidateApiKeyCaches();
    }
  },
  setCleanupMode: createStringSetter("cleanupMode") as (mode: InferenceMode) => void,
  setCleanupRemoteUrl: createStringSetter("cleanupRemoteUrl"),
  setKeepLocalModelLoaded: createBooleanSetter("keepLocalModelLoaded"),
  setUnloadTranscriptionModelWhenIdle: createBooleanSetter("unloadTranscriptionModelWhenIdle"),

  setMeetingTranscriptionMode: createStringSetter("meetingTranscriptionMode") as (
    mode: InferenceMode
  ) => void,
  setMeetingUseLocalWhisper: createBooleanSetter("meetingUseLocalWhisper"),
  setMeetingWhisperModel: createStringSetter("meetingWhisperModel"),
  setMeetingLocalTranscriptionProvider: (value: LocalTranscriptionProvider) => {
    if (isBrowser) localStorage.setItem("meetingLocalTranscriptionProvider", value);
    useSettingsStore.setState({ meetingLocalTranscriptionProvider: value });
  },
  setMeetingParakeetModel: createStringSetter("meetingParakeetModel"),
  setMeetingCohereModel: createStringSetter("meetingCohereModel"),
  setMeetingCloudTranscriptionProvider: createStringSetter("meetingCloudTranscriptionProvider"),
  setMeetingCloudTranscriptionModel: createStringSetter("meetingCloudTranscriptionModel"),
  setMeetingCloudTranscriptionBaseUrl: createStringSetter("meetingCloudTranscriptionBaseUrl"),
  setMeetingCloudTranscriptionMode: createStringSetter("meetingCloudTranscriptionMode"),
  setMeetingRemoteTranscriptionType: createStringSetter("meetingRemoteTranscriptionType") as (
    type: SelfHostedType
  ) => void,
  setMeetingRemoteTranscriptionUrl: createStringSetter("meetingRemoteTranscriptionUrl"),
  setMeetingRemoteTranscriptionModel: createStringSetter("meetingRemoteTranscriptionModel"),

  setUploadTranscriptionMode: createStringSetter("uploadTranscriptionMode") as (
    mode: InferenceMode
  ) => void,
  setUploadUseLocalWhisper: createBooleanSetter("uploadUseLocalWhisper"),
  setUploadWhisperModel: createStringSetter("uploadWhisperModel"),
  setUploadLocalTranscriptionProvider: (value: LocalTranscriptionProvider) => {
    if (isBrowser) localStorage.setItem("uploadLocalTranscriptionProvider", value);
    useSettingsStore.setState({ uploadLocalTranscriptionProvider: value });
  },
  setUploadParakeetModel: createStringSetter("uploadParakeetModel"),
  setUploadCohereModel: createStringSetter("uploadCohereModel"),
  setUploadCloudTranscriptionProvider: createStringSetter("uploadCloudTranscriptionProvider"),
  setUploadCloudTranscriptionModel: createStringSetter("uploadCloudTranscriptionModel"),
  setUploadCloudTranscriptionBaseUrl: createStringSetter("uploadCloudTranscriptionBaseUrl"),
  setUploadCloudTranscriptionMode: createStringSetter("uploadCloudTranscriptionMode"),
  setUploadRemoteTranscriptionUrl: createStringSetter("uploadRemoteTranscriptionUrl"),
  setUploadRemoteTranscriptionModel: createStringSetter("uploadRemoteTranscriptionModel"),
  setUploadRemoteTranscriptionConvertToWav: createBooleanSetter(
    "uploadRemoteTranscriptionConvertToWav"
  ),
  setUploadCustomTranscriptionConvertToWav: createBooleanSetter(
    "uploadCustomTranscriptionConvertToWav"
  ),
  setUploadRemoteTranscriptionChunkingEnabled: createBooleanSetter(
    "uploadRemoteTranscriptionChunkingEnabled"
  ),
  setUploadRemoteTranscriptionChunkSeconds: (value: number) => {
    const clamped = clampUploadChunkSeconds(value);
    if (isBrowser) localStorage.setItem("uploadRemoteTranscriptionChunkSeconds", String(clamped));
    useSettingsStore.setState({ uploadRemoteTranscriptionChunkSeconds: clamped });
  },
  setUploadCustomTranscriptionChunkingEnabled: createBooleanSetter(
    "uploadCustomTranscriptionChunkingEnabled"
  ),
  setUploadCustomTranscriptionChunkSeconds: (value: number) => {
    const clamped = clampUploadChunkSeconds(value);
    if (isBrowser) localStorage.setItem("uploadCustomTranscriptionChunkSeconds", String(clamped));
    useSettingsStore.setState({ uploadCustomTranscriptionChunkSeconds: clamped });
  },

  setNoteFormattingMode: createStringSetter("noteFormattingMode") as (mode: InferenceMode) => void,
  setNoteFormattingProvider: createStringSetter("noteFormattingProvider"),
  setNoteFormattingModel: createStringSetter("noteFormattingModel"),
  setNoteFormattingCloudMode: createStringSetter("noteFormattingCloudMode"),
  setNoteFormattingCloudBaseUrl: createStringSetter("noteFormattingCloudBaseUrl"),
  setNoteFormattingRemoteUrl: createStringSetter("noteFormattingRemoteUrl"),
  setNoteFormattingCustomApiKey: createSecretSetter(
    "noteFormattingCustomApiKey",
    "noteFormattingCustom"
  ),

  setTranslationMode: createStringSetter("translationMode") as (mode: InferenceMode) => void,
  setTranslationProvider: createStringSetter("translationProvider"),
  setTranslationModel: createStringSetter("translationModel"),
  setTranslationCloudMode: createStringSetter("translationCloudMode"),
  setTranslationCloudBaseUrl: createStringSetter("translationCloudBaseUrl"),
  setTranslationRemoteUrl: createStringSetter("translationRemoteUrl"),
  setTranslationCustomApiKey: createSecretSetter("translationCustomApiKey", "translationCustom"),
  setTranslationDisableThinking: createBooleanSetter("translationDisableThinking"),
  setUseDictationTranslation: createBooleanSetter("useDictationTranslation"),
  setTranslationSourceLanguage: createStringSetter("translationSourceLanguage"),
  setTranslationTargetLanguage: createStringSetter("translationTargetLanguage"),
  setTranslationTargets: (targets: string[]) => {
    const normalized = Array.from(
      new Set(targets.filter((v) => typeof v === "string" && v.trim() && v !== "auto"))
    );
    if (isBrowser) localStorage.setItem("translationTargets", JSON.stringify(normalized));
    set({ translationTargets: normalized });
  },

  chatAgentModel: readString("chatAgentModel", "openai/gpt-oss-120b"),
  chatAgentProvider: readString("chatAgentProvider", "groq"),
  chatAgentCloudMode: readString("chatAgentCloudMode", "openwhispr"),
  chatAgentMode: (() => {
    const v = readString("chatAgentMode", "openwhispr");
    if (
      v === "openwhispr" ||
      v === "providers" ||
      v === "local" ||
      v === "self-hosted" ||
      v === "enterprise"
    )
      return v;
    return "openwhispr" as InferenceMode;
  })(),
  chatAgentRemoteUrl: readString("chatAgentRemoteUrl", ""),
  chatAgentCloudBaseUrl: readString("chatAgentCloudBaseUrl", ""),
  chatAgentCustomApiKey: readString("chatAgentCustomApiKey", ""),

  dictationAgentMode: (() => {
    const v = readString("dictationAgentMode", "openwhispr");
    if (
      v === "openwhispr" ||
      v === "providers" ||
      v === "local" ||
      v === "self-hosted" ||
      v === "enterprise"
    )
      return v;
    return "openwhispr" as InferenceMode;
  })(),
  dictationAgentProvider: readString("dictationAgentProvider", ""),
  dictationAgentModel: readString("dictationAgentModel", ""),
  dictationAgentCloudMode: readString("dictationAgentCloudMode", "openwhispr"),
  dictationAgentCloudBaseUrl: readString("dictationAgentCloudBaseUrl", ""),
  dictationAgentRemoteUrl: readString("dictationAgentRemoteUrl", ""),
  dictationAgentCustomApiKey: readString("dictationAgentCustomApiKey", ""),

  voiceAgentScreenContext: readBoolean("voiceAgentScreenContext", false),
  voiceCallVoice: normalizeVoiceCallVoice(readString("voiceCallVoice", "")),
  voiceCallSpeed: normalizeVoiceCallSpeed(readString("voiceCallSpeed", "1")),
  voiceCallLanguage: normalizeVoiceCallLanguage(readString("voiceCallLanguage", "auto")),
  annotateEnabled: readBoolean("annotateEnabled", false),
  annotateDefaultTarget: readString("annotateDefaultTarget", "lastUsed"),
  annotateLastTargetId: readString("annotateLastTargetId", ""),
  annotateAutoSubmit: readBoolean("annotateAutoSubmit", false),
  annotateNewChat: readBoolean("annotateNewChat", false),
  annotateCropMode: readString("annotateCropMode", "full") === "region" ? "region" : "full",
  annotateSaveCaptures: readBoolean("annotateSaveCaptures", false),
  annotateCaptureRetentionDays: (() => {
    const raw = readString("annotateCaptureRetentionDays", "30").trim();
    return snapAnnotateRetention(raw === "" ? 30 : Number(raw));
  })(),
  annotateTargetByContext: parseAnnotateTargetByContext(readString("annotateTargetByContext", "")),
  emailDraftTarget: normalizeEmailDraftTarget(readString("emailDraftTarget", "auto")),
  defaultSummaryTemplateId: readString("defaultSummaryTemplateId", GENERATE_NOTES_KEY),
  toneStyleEnabled: readBoolean("toneStyleEnabled", false),
  toneStyles: normalizeToneStyles(readString("toneStyles", "")),
  appDictationRules: normalizeAppRules(readString("appDictationRules", "[]")),
  useDictationAgentVisionModel: readBoolean("useDictationAgentVisionModel", false),
  // Cloud already vision-routes screenshot commands, so the override is BYOK-only.
  dictationAgentVisionMode: "providers" as InferenceMode,
  dictationAgentVisionProvider: readString("dictationAgentVisionProvider", ""),
  dictationAgentVisionModel: readString("dictationAgentVisionModel", ""),
  dictationAgentVisionCloudMode: readString("dictationAgentVisionCloudMode", "openwhispr"),
  dictationAgentVisionCloudBaseUrl: readString("dictationAgentVisionCloudBaseUrl", ""),
  dictationAgentVisionCustomApiKey: readString("dictationAgentVisionCustomApiKey", ""),

  cleanupDisableThinking: readBoolean("cleanupDisableThinking", true),
  dictationAgentDisableThinking: readBoolean("dictationAgentDisableThinking", true),
  dictationAgentVisionDisableThinking: readBoolean("dictationAgentVisionDisableThinking", true),
  noteFormattingDisableThinking: readBoolean("noteFormattingDisableThinking", true),
  chatAgentDisableThinking: readBoolean("chatAgentDisableThinking", true),
  cleanupReasoningEffort: readString("cleanupReasoningEffort", ""),
  dictationAgentReasoningEffort: readString("dictationAgentReasoningEffort", ""),
  dictationAgentVisionReasoningEffort: readString("dictationAgentVisionReasoningEffort", ""),
  noteFormattingReasoningEffort: readString("noteFormattingReasoningEffort", ""),
  chatAgentReasoningEffort: readString("chatAgentReasoningEffort", ""),

  customPrompts: PROMPT_KIND_LIST.reduce(
    (acc, kind) => ({ ...acc, [kind]: readString(`customPrompt.${kind}`, "") }),
    {} as Record<PromptKind, string>
  ),
  setCustomPrompt: (kind, value) => {
    if (isBrowser) localStorage.setItem(`customPrompt.${kind}`, value);
    useSettingsStore.setState((s) => ({
      customPrompts: { ...s.customPrompts, [kind]: value },
    }));
  },

  setDictationAgentMode: createStringSetter("dictationAgentMode") as (mode: InferenceMode) => void,
  setDictationAgentProvider: createStringSetter("dictationAgentProvider"),
  setDictationAgentModel: createStringSetter("dictationAgentModel"),
  setDictationAgentCloudMode: createStringSetter("dictationAgentCloudMode"),
  setDictationAgentCloudBaseUrl: createStringSetter("dictationAgentCloudBaseUrl"),
  setDictationAgentRemoteUrl: createStringSetter("dictationAgentRemoteUrl"),
  setDictationAgentCustomApiKey: createSecretSetter(
    "dictationAgentCustomApiKey",
    "dictationAgentCustom"
  ),

  setVoiceAgentScreenContext: createBooleanSetter("voiceAgentScreenContext"),
  setVoiceCallVoice: createStringSetter("voiceCallVoice"),
  setVoiceCallSpeed: (value: number) => {
    const speed = normalizeVoiceCallSpeed(value);
    if (isBrowser) localStorage.setItem("voiceCallSpeed", String(speed));
    useSettingsStore.setState({ voiceCallSpeed: speed });
  },
  setVoiceCallLanguage: createStringSetter("voiceCallLanguage"),
  setAnnotateEnabled: createBooleanSetter("annotateEnabled"),
  setAnnotateDefaultTarget: createStringSetter("annotateDefaultTarget"),
  setAnnotateLastTargetId: createStringSetter("annotateLastTargetId"),
  setAnnotateAutoSubmit: createBooleanSetter("annotateAutoSubmit"),
  setAnnotateNewChat: createBooleanSetter("annotateNewChat"),
  setAnnotateCropMode: (mode: "full" | "region") => {
    const normalized = mode === "region" ? "region" : "full";
    if (isBrowser) localStorage.setItem("annotateCropMode", normalized);
    set({ annotateCropMode: normalized });
  },
  setAnnotateSaveCaptures: createBooleanSetter("annotateSaveCaptures"),
  setAnnotateCaptureRetentionDays: (days: number) => {
    const safe = snapAnnotateRetention(days);
    if (isBrowser) localStorage.setItem("annotateCaptureRetentionDays", String(safe));
    set({ annotateCaptureRetentionDays: safe });
  },
  rememberAnnotateTargetForContext: (contextKey: string, targetId: string) => {
    if (!contextKey || !targetId) return;
    const next = recordContextTarget(
      useSettingsStore.getState().annotateTargetByContext,
      contextKey,
      targetId
    );
    if (isBrowser) localStorage.setItem("annotateTargetByContext", JSON.stringify(next));
    set({ annotateTargetByContext: next });
  },
  setEmailDraftTarget: createStringSetter("emailDraftTarget"),
  setDefaultSummaryTemplateId: createStringSetter("defaultSummaryTemplateId"),
  setToneStyleEnabled: createBooleanSetter("toneStyleEnabled"),
  setToneStyles: (styles) => {
    if (isBrowser) localStorage.setItem("toneStyles", JSON.stringify(styles));
    useSettingsStore.setState({ toneStyles: styles });
  },
  setAppDictationRules: (rules) => {
    const normalized = normalizeAppRules(JSON.stringify(rules));
    if (isBrowser) localStorage.setItem("appDictationRules", JSON.stringify(normalized));
    useSettingsStore.setState({ appDictationRules: normalized });
  },
  setUseDictationAgentVisionModel: createBooleanSetter("useDictationAgentVisionModel"),
  setDictationAgentVisionProvider: createStringSetter("dictationAgentVisionProvider"),
  setDictationAgentVisionModel: createStringSetter("dictationAgentVisionModel"),
  setDictationAgentVisionCloudMode: createStringSetter("dictationAgentVisionCloudMode"),
  setDictationAgentVisionCloudBaseUrl: createStringSetter("dictationAgentVisionCloudBaseUrl"),
  setDictationAgentVisionCustomApiKey: createSecretSetter(
    "dictationAgentVisionCustomApiKey",
    "dictationAgentVisionCustom"
  ),

  setCleanupDisableThinking: createBooleanSetter("cleanupDisableThinking"),
  setDictationAgentDisableThinking: createBooleanSetter("dictationAgentDisableThinking"),
  setDictationAgentVisionDisableThinking: createBooleanSetter(
    "dictationAgentVisionDisableThinking"
  ),
  setNoteFormattingDisableThinking: createBooleanSetter("noteFormattingDisableThinking"),
  setChatAgentDisableThinking: createBooleanSetter("chatAgentDisableThinking"),

  setUseLocalWhisper: createBooleanSetter("useLocalWhisper"),
  setWhisperModel: createStringSetter("whisperModel"),
  setLocalTranscriptionProvider: (value: LocalTranscriptionProvider) => {
    if (isBrowser) localStorage.setItem("localTranscriptionProvider", value);
    set({ localTranscriptionProvider: value });
  },
  setParakeetModel: createStringSetter("parakeetModel"),
  setCohereModel: createStringSetter("cohereModel"),
  setAllowOpenAIFallback: createBooleanSetter("allowOpenAIFallback"),
  setAllowLocalFallback: createBooleanSetter("allowLocalFallback"),
  setFallbackWhisperModel: createStringSetter("fallbackWhisperModel"),
  setPreferredLanguage: createStringSetter("preferredLanguage"),
  setChineseScriptPreference: (value: ChineseScriptPreference) =>
    createStringSetter("chineseScriptPreference")(normalizeChineseScriptPreference(value)),
  setEnglishVariantPreference: (value: EnglishVariantPreference) =>
    createStringSetter("englishVariantPreference")(normalizeEnglishVariantPreference(value)),
  setCloudTranscriptionProvider: (providerId) => {
    const s = get();
    const meetingProviders = MEETING_TRANSCRIPTION_POLICY_CATALOG.byokProviders;
    const meetingProvider = s.meetingCloudTranscriptionProvider || s.cloudTranscriptionProvider;
    if (
      providerId !== s.cloudTranscriptionProvider &&
      providerId !== "openwhispr" &&
      !canInheritDictationProviderForMeeting(providerId) &&
      (s.meetingTranscriptionMode === "openwhispr" || meetingProviders.includes(meetingProvider))
    ) {
      preserveInheritedMeetingSelection(s);
    }
    setStringSetting("cloudTranscriptionProvider", providerId);
  },
  setCloudTranscriptionModel: createStringSetter("cloudTranscriptionModel"),
  setCloudTranscriptionBaseUrl: createStringSetter("cloudTranscriptionBaseUrl"),

  // Every provider shares one model slot per scope, so a plain provider write
  // destroys the outgoing provider's model (the "Parasail" wipe). This setter
  // remembers the outgoing model and restores the incoming provider's last one.
  switchCloudTranscriptionProvider: (context, providerId) => {
    const s = useSettingsStore.getState();
    const keys = TRANSCRIPTION_CONTEXT_KEYS.find((entry) => entry.context === context);
    if (!keys) return;
    // Meeting/upload raw keys default to "" (inherit from dictation), so work
    // against resolved values. Restoring writes a concrete model — the scope
    // stops inheriting the dictation model from that point on.
    const outgoingProvider = (s[keys.provider] as string) || s.cloudTranscriptionProvider;
    if (outgoingProvider === providerId) {
      setStringSetting(keys.provider, providerId);
      return;
    }
    const outgoingModel = (s[keys.model] as string) || s.cloudTranscriptionModel;
    const memory = { ...s.transcriptionModelByProvider };
    if (outgoingProvider && outgoingModel) {
      memory[`${context}:${outgoingProvider}`] = outgoingModel;
      persistTranscriptionModelMemory(memory);
    }
    const remembered = memory[`${context}:${providerId}`];
    if (context === "dictation") s.setCloudTranscriptionProvider(providerId);
    else setStringSetting(keys.provider, providerId);
    // OpenWhispr Cloud is not a catalog provider: it has no model to restore or default to.
    if (providerId === "openwhispr") return;
    setStringSetting(
      keys.model,
      remembered &&
        (transcriptionModelBelongsToProvider(providerId, remembered, context) ||
          isAwaitingCatalog("transcriptionProviders", remembered))
        ? remembered
        : defaultTranscriptionModel(providerId, context)
    );
  },

  // LLM twin of switchCloudTranscriptionProvider. The caller supplies the
  // provider's default model because dynamic catalogs (Tinfoil) live in the UI.
  switchReasoningProvider: (scope, providerId, fallbackModel = "") => {
    const s = useSettingsStore.getState();
    const cfg = selectResolvedLLMConfig(s, scope);
    const memory = { ...s.reasoningModelByProvider };
    // Only remember a model the outgoing provider actually owns — after a
    // local/cloud mode round-trip the shared slot can hold a foreign id.
    if (cfg.provider && cfg.provider !== providerId) {
      if (reasoningModelBelongsToProvider(cfg.provider, cfg.model)) {
        memory[`${scope}:${cfg.provider}`] = cfg.model;
        persistReasoningModelMemory(memory);
      }
    } else if (reasoningModelBelongsToProvider(providerId, cfg.model)) {
      // Reselecting the current provider with a model it owns: keep it.
      setResolvedLLMConfig(scope, { provider: providerId });
      return;
    }
    const remembered = memory[`${scope}:${providerId}`];
    setResolvedLLMConfig(scope, {
      provider: providerId,
      model:
        remembered &&
        (reasoningModelBelongsToProvider(providerId, remembered) ||
          isAwaitingLlmCatalog(remembered))
          ? remembered
          : fallbackModel,
    });
  },
  setCloudTranscriptionMode: createStringSetter("cloudTranscriptionMode"),
  setCleanupCloudMode: createStringSetter("cleanupCloudMode"),
  setCleanupCloudBaseUrl: createStringSetter("cleanupCloudBaseUrl"),
  setAssemblyAiStreaming: createBooleanSetter("assemblyAiStreaming"),
  setAutoGenerateNoteTitle: createBooleanSetter("autoGenerateNoteTitle"),
  setUseCleanupModel: createBooleanSetter("useCleanupModel"),
  setUseDictationAgent: createBooleanSetter("useDictationAgent"),
  setCleanupProvider: createStringSetter("cleanupProvider"),
  setCleanupModel: createStringSetter("cleanupModel"),

  // Derived from the active workspace's shared dictionary. The subscription
  // sends main separate copies for auto-learn and local hotwords.
  // Cleared hints are EMPTY with no workspace.
  setSharedDictionaryHints: (hints: SharedHintWords, workspaceId: string | null) => {
    if (!isBrowser) {
      set({ sharedDictionaryHints: hints });
      return;
    }
    // A window that hasn't heard of a workspace switch yet (storage events
    // arrive a task later) must not overwrite the hints every window reads,
    // and main's copy, with the old workspace's words or with none. It takes
    // what the current workspace has instead.
    if (workspaceId !== readStoredActiveWorkspaceId()) {
      set({ sharedDictionaryHints: readPersistedSharedHints() });
      return;
    }
    // Attach the source account once so a later prompt-only update cannot
    // relabel these words after another account has reconciled.
    const accountId = readStoredAccountScopeUserId();
    const scopedHints = accountId ? { ...hints, accountId } : hints;
    set({ sharedDictionaryHints: scopedHints });
    try {
      localStorage.setItem(SHARED_HINTS_KEY, JSON.stringify({ workspaceId, ...hints, accountId }));
    } catch (err) {
      // Quota: this window and main have the hints. Drop the stored copy so
      // other windows and the next launch don't apply outdated words.
      logger.warn(
        "Failed to persist shared dictionary hints",
        { error: (err as Error)?.message },
        "settings"
      );
      try {
        localStorage.removeItem(SHARED_HINTS_KEY);
      } catch {
        // Nothing more to do.
      }
    }
  },

  // Replaces the whole dictionary: anything absent from `words` is deleted.
  // Editing specific words wants updateCustomDictionary instead (#1295).
  setCustomDictionary: (words: string[]) => {
    if (isBrowser) localStorage.setItem("customDictionary", JSON.stringify(words));
    set({ customDictionary: words });
    window.electronAPI
      ?.setDictionary(words, listsAccountId)
      .then((result) =>
        result?.stale ? adoptStoredDictionary() : syncAfterLocalWrite("syncDictionaryNow")
      )
      .catch((err) => {
        logger.warn(
          "Failed to sync dictionary to SQLite",
          { error: (err as Error).message },
          "settings"
        );
      });
  },

  updateCustomDictionary: ({ add = [], remove = [] }, listsOwner) => {
    if (listsOwnerChanged(listsOwner, "dictionary")) return;
    const owner = listsAccountId;
    const removeLower = new Set(remove.map((w) => w.toLowerCase()));
    const addLower = new Set(add.map((w) => w.toLowerCase()));
    // Optimistic so the UI updates immediately; the stored list replaces it below.
    const optimistic = [
      ...get().customDictionary.filter((w) => {
        const lower = w.toLowerCase();
        return !removeLower.has(lower) && !addLower.has(lower);
      }),
      ...add,
    ];
    if (isBrowser) localStorage.setItem("customDictionary", JSON.stringify(optimistic));
    set({ customDictionary: optimistic });

    const api = window.electronAPI;
    if (!api) return;
    // Older preloads have no delta channel; fall back rather than drop the edit.
    const written = api.applyDictionaryChanges
      ? api.applyDictionaryChanges({ add, remove }, owner)
      : api.setDictionary(optimistic, owner);

    written
      .then(async (result) => {
        if (result?.stale) {
          await adoptStoredDictionary();
          return;
        }
        if (listsAccountId !== owner) return;
        // SQLite owns ordering, casing and dedupe — adopt what it stored.
        await adoptStoredDictionary();
        if (listsAccountId === owner) syncAfterLocalWrite("syncDictionaryNow");
      })
      .catch((err) => {
        logger.warn(
          "Failed to apply dictionary changes to SQLite",
          { error: (err as Error).message },
          "settings"
        );
      });
  },

  // For broadcasts from main process — DB is already authoritative, only update UI.
  applyCustomDictionaryFromExternal: (words: string[]) => {
    if (isBrowser) localStorage.setItem("customDictionary", JSON.stringify(words));
    set({ customDictionary: words });
  },

  setSnippets: (snippets: Snippet[], listsOwner?: number) => {
    if (listsOwnerChanged(listsOwner, "snippets")) return;
    if (isBrowser) localStorage.setItem("snippets", JSON.stringify(snippets));
    set({ snippets });
    window.electronAPI
      ?.setSnippets?.(snippets, listsAccountId)
      .then((result) =>
        result?.stale ? adoptStoredSnippets() : syncAfterLocalWrite("syncSnippetsNow")
      )
      .catch((err) => {
        logger.warn(
          "Failed to sync snippets to SQLite",
          { error: (err as Error).message },
          "settings"
        );
      });
  },

  // For broadcasts from main process — DB is already authoritative, only update UI.
  applySnippetsFromExternal: (snippets: Snippet[]) => {
    if (isBrowser) localStorage.setItem("snippets", JSON.stringify(snippets));
    set({ snippets });
  },

  setUiLanguage: selectUiLanguage,

  setOpenaiApiKey: createSecretSetter("openaiApiKey", "openai"),
  setAnthropicApiKey: createSecretSetter("anthropicApiKey", "anthropic"),
  setGeminiApiKey: createSecretSetter("geminiApiKey", "gemini"),
  setGroqApiKey: createSecretSetter("groqApiKey", "groq"),
  setXaiApiKey: createSecretSetter("xaiApiKey", "xai"),
  setSarvamMode: (mode, context = "dictation") =>
    setStringSetting(SARVAM_MODE_KEYS[context], resolveSarvamMode(mode)),
  setGeminiTranscriptionMode: (mode) =>
    setStringSetting("geminiTranscriptionMode", resolveGeminiTranscriptionMode(mode)),
  setSarvamApiKey: createSecretSetter("sarvamApiKey", "sarvam"),
  setMistralApiKey: createSecretSetter("mistralApiKey", "mistral"),
  setOpenrouterApiKey: createSecretSetter("openrouterApiKey", "openrouter"),
  setCortiClientId: createSecretSetter("cortiClientId", "cortiClientId"),
  setCortiClientSecret: createSecretSetter("cortiClientSecret", "cortiClientSecret"),
  setCortiApiKey: createSecretSetter("cortiApiKey", "cortiApiKey"),
  setCortiEnvironment: createStringSetter("cortiEnvironment"),
  setCortiTenant: createStringSetter("cortiTenant"),
  setTinfoilApiKey: createSecretSetter("tinfoilApiKey", "tinfoil", "tinfoil"),
  setDeepgramApiKey: createSecretSetter("deepgramApiKey", "deepgram"),
  setAssemblyaiApiKey: createSecretSetter("assemblyaiApiKey", "assemblyai"),
  setZoomScribeApiKey: createSecretSetter("zoomScribeApiKey", "zoomScribe"),
  setElevenlabsApiKey: createSecretSetter("elevenlabsApiKey", "elevenlabs"),
  setCohereApiKey: createSecretSetter("cohereApiKey", "cohere"),
  setCustomTranscriptionApiKey: createSecretSetter(
    "customTranscriptionApiKey",
    "customTranscription"
  ),
  setCleanupCustomApiKey: createSecretSetter("cleanupCustomApiKey", "cleanupCustom"),

  // Enterprise provider setters
  setEnterpriseSetupMode: createStringSetter("enterpriseSetupMode") as (
    value: EnterpriseSetupMode
  ) => void,
  setEnterpriseTranscriptionSetupMode: createStringSetter("enterpriseTranscriptionSetupMode") as (
    value: EnterpriseSetupMode
  ) => void,
  setBedrockAuthMode: (value: string) => {
    if (isBrowser) localStorage.setItem("bedrockAuthMode", value);
    set({ bedrockAuthMode: value });
  },
  setBedrockRegion: (value: string) => {
    if (isBrowser) localStorage.setItem("bedrockRegion", value);
    set({ bedrockRegion: value });
    window.electronAPI?.saveBedrockRegion?.(value);
    debouncedPersistToEnv();
  },
  setBedrockProfile: (value: string) => {
    if (isBrowser) localStorage.setItem("bedrockProfile", value);
    set({ bedrockProfile: value });
    window.electronAPI?.saveBedrockProfile?.(value);
    debouncedPersistToEnv();
  },
  setBedrockAccessKeyId: createSecretSetter("bedrockAccessKeyId", "bedrockAccessKeyId"),
  setBedrockSecretAccessKey: createSecretSetter("bedrockSecretAccessKey", "bedrockSecretAccessKey"),
  setBedrockSessionToken: createSecretSetter("bedrockSessionToken", "bedrockSessionToken"),
  setAzureEndpoint: (value: string) => {
    if (isBrowser) localStorage.setItem("azureEndpoint", value);
    set({ azureEndpoint: value });
    window.electronAPI?.saveAzureEndpoint?.(value);
    debouncedPersistToEnv();
  },
  setAzureApiKey: createSecretSetter("azureApiKey", "azureApiKey"),
  setAzureDeploymentName: (value: string) => {
    if (isBrowser) localStorage.setItem("azureDeploymentName", value);
    set({ azureDeploymentName: value });
    window.electronAPI?.saveAzureDeployment?.(value);
    debouncedPersistToEnv();
  },
  setAzureApiVersion: (value: string) => {
    if (isBrowser) localStorage.setItem("azureApiVersion", value);
    set({ azureApiVersion: value });
    window.electronAPI?.saveAzureApiVersion?.(value);
    debouncedPersistToEnv();
  },
  setVertexAuthMode: (value: string) => {
    if (isBrowser) localStorage.setItem("vertexAuthMode", value);
    set({ vertexAuthMode: value });
  },
  setVertexProject: (value: string) => {
    if (isBrowser) localStorage.setItem("vertexProject", value);
    set({ vertexProject: value });
    window.electronAPI?.saveVertexProject?.(value);
    debouncedPersistToEnv();
  },
  setVertexLocation: (value: string) => {
    if (isBrowser) localStorage.setItem("vertexLocation", value);
    set({ vertexLocation: value });
    window.electronAPI?.saveVertexLocation?.(value);
    debouncedPersistToEnv();
  },
  setVertexApiKey: createSecretSetter("vertexApiKey", "vertexApiKey"),

  setDictationKey: (key: string) => {
    if (isBrowser) localStorage.setItem("dictationKey", key);
    set({ dictationKey: key });
    if (isBrowser) {
      window.electronAPI?.notifyHotkeyChanged?.(key);
      window.electronAPI?.saveDictationKey?.(key);
    }
  },
  setMeetingKey: (key: string) => {
    if (isBrowser) localStorage.setItem("meetingKey", key);
    set({ meetingKey: key });
  },
  setVoiceAgentKey: createRegisteredHotkeySetter(
    "voiceAgentKey",
    "voice agent hotkey",
    () => window.electronAPI?.updateVoiceAgentHotkey
  ),
  setTranslationKey: createRegisteredHotkeySetter(
    "translationKey",
    "translation hotkey",
    () => window.electronAPI?.updateTranslationHotkey
  ),
  setAnnotateKey: createRegisteredHotkeySetter(
    "annotateKey",
    "annotate hotkey",
    () => window.electronAPI?.updateAnnotateHotkey
  ),
  setCustomTransforms: (transforms: CustomTransform[]) => {
    const normalized = normalizeCustomTransforms(transforms);
    if (isBrowser) localStorage.setItem("customTransforms", JSON.stringify(normalized));
    set({ customTransforms: normalized });
  },
  addCustomTransform: (transform) => {
    if (get().customTransforms.length >= MAX_CUSTOM_TRANSFORMS) return null;
    const id = transform.id?.trim() || createCustomTransformId();
    const candidate: CustomTransform = {
      id,
      name: transform.name.trim(),
      instructions: transform.instructions.trim(),
      respectToneStyle: transform.respectToneStyle === true,
      ...(transform.presetId ? { presetId: transform.presetId } : {}),
    };
    get().setCustomTransforms([...get().customTransforms, candidate]);
    return get().customTransforms.find((item) => item.id === id) ?? null;
  },
  updateCustomTransform: (id, patch) => {
    const transforms = get().customTransforms;
    const previous = transforms.find((item) => item.id === id);
    get().setCustomTransforms(
      transforms.map((item) => (item.id === id ? { ...item, ...patch } : item))
    );
    const updated = get().customTransforms.find((item) => item.id === id);
    const boundHotkey = get().transformHotkeys[id];
    if (boundHotkey && updated && previous && updated.name !== previous.name) {
      void window.electronAPI?.updateTransformHotkey?.(id, boundHotkey, updated.name, {
        labelOnly: true,
      });
    }
  },
  deleteCustomTransform: async (id) => {
    const existingHotkey = get().transformHotkeys[id];
    if (existingHotkey) {
      const unregistered = await get().setTransformHotkey(id, "");
      if (!unregistered.success) {
        return unregistered;
      }
    }
    get().setCustomTransforms(get().customTransforms.filter((item) => item.id !== id));
    return { success: true };
  },
  setTransformHotkey: async (
    transformId: string,
    hotkey: string,
    label?: string
  ): Promise<HotkeyRegistrationResult> => {
    const trimmed = hotkey.trim();
    if (!isBrowser || !window.electronAPI?.updateTransformHotkey) {
      const next = { ...get().transformHotkeys };
      if (trimmed) next[transformId] = trimmed;
      else delete next[transformId];
      if (isBrowser) localStorage.setItem("transformHotkeys", JSON.stringify(next));
      set({ transformHotkeys: next });
      return { success: true };
    }
    try {
      const result = await window.electronAPI.updateTransformHotkey(transformId, trimmed, label);
      if (result?.success) {
        const next = { ...get().transformHotkeys };
        if (trimmed) next[transformId] = trimmed;
        else delete next[transformId];
        localStorage.setItem("transformHotkeys", JSON.stringify(next));
        set({ transformHotkeys: next });
        return { success: true };
      }
      return { success: false, message: result?.message };
    } catch (error) {
      logger.warn(
        "Failed to register transform hotkey",
        { transformId, error: (error as Error).message },
        "settings"
      );
      return { success: false, message: (error as Error).message };
    }
  },

  setMeetingHotkeyLayoutMode: (mode: "side-panel" | "full-width") => {
    if (isBrowser) localStorage.setItem("meetingHotkeyLayoutMode", mode);
    set({ meetingHotkeyLayoutMode: mode });
  },

  setOnboardingUseCases: (useCases: string[]) => {
    if (isBrowser) localStorage.setItem("onboardingUseCases", JSON.stringify(useCases));
    set({ onboardingUseCases: useCases });
  },

  setOnboardingUseCaseNote: createStringSetter("onboardingUseCaseNote"),

  setSpokenLanguages: (languages: string[]) => {
    if (isBrowser) localStorage.setItem("spokenLanguages", JSON.stringify(languages));
    set({ spokenLanguages: languages });
  },

  setActivationMode: (mode: "tap" | "push") => {
    if (isBrowser) localStorage.setItem("activationMode", mode);
    set({ activationMode: mode });
    if (isBrowser) {
      window.electronAPI?.notifyActivationModeChanged?.(mode);
    }
  },

  setPreferBuiltInMic: (value: boolean) => {
    const mode: MicrophoneSelectionMode = value ? "built-in" : "system";
    if (isBrowser) {
      localStorage.setItem("preferBuiltInMic", String(value));
      localStorage.setItem("microphoneSelectionMode", mode);
    }
    set({ preferBuiltInMic: value, microphoneSelectionMode: mode });
  },
  setMicrophoneSelectionMode: (mode: MicrophoneSelectionMode) => {
    const normalized: MicrophoneSelectionMode =
      mode === "built-in" || mode === "specific" ? mode : "system";
    const preferBuiltInMic = normalized === "built-in";
    if (isBrowser) {
      localStorage.setItem("microphoneSelectionMode", normalized);
      localStorage.setItem("preferBuiltInMic", String(preferBuiltInMic));
    }
    set({ microphoneSelectionMode: normalized, preferBuiltInMic });
  },
  setSelectedMicDevice: (deviceId: string, label: string) => {
    if (isBrowser) {
      localStorage.setItem("selectedMicDeviceLabel", label);
      localStorage.setItem("selectedMicDeviceId", deviceId);
    }
    set({ selectedMicDeviceId: deviceId, selectedMicDeviceLabel: label });
  },

  setTheme: (value: "light" | "dark" | "auto") => {
    if (isBrowser) localStorage.setItem("theme", value);
    set({ theme: value });
  },

  setCloudBackupEnabled: createBooleanSetter("cloudBackupEnabled"),
  setInsightsSyncEnabled: createBooleanSetter("insightsSyncEnabled"),
  setTelemetryEnabled: createBooleanSetter("telemetryEnabled"),
  setMicWarmHoldSeconds: (value: number) => {
    const snapped = snapMicWarmHold(value);
    if (isBrowser) localStorage.setItem("micWarmHoldSeconds", String(snapped));
    set({ micWarmHoldSeconds: snapped });
  },
  setAudioRetentionDays: createNumberSetter("audioRetentionDays"),
  setTranscriptRetentionDays: createNumberSetter("transcriptRetentionDays"),
  setDataRetentionEnabled: (value: boolean) => {
    if (isBrowser) localStorage.setItem("dataRetentionEnabled", String(value));
    set({ dataRetentionEnabled: value });
    logger.info(
      value
        ? "Data retention enabled — transcriptions and audio will be saved"
        : "Data retention disabled — transcriptions and audio will not be saved",
      {},
      "settings"
    );
  },
  setSaveDiscardedTranscriptions: createBooleanSetter("saveDiscardedTranscriptions"),
  setAudioCuesEnabled: createBooleanSetter("audioCuesEnabled"),
  setPauseMediaOnDictation: createBooleanSetter("pauseMediaOnDictation"),

  setFloatingIconAutoHide: (enabled: boolean) => {
    if (get().floatingIconAutoHide === enabled) return;
    if (isBrowser) localStorage.setItem("floatingIconAutoHide", String(enabled));
    set({ floatingIconAutoHide: enabled });
    if (isBrowser) {
      window.electronAPI?.notifyFloatingIconAutoHideChanged?.(enabled);
    }
  },

  setStartMinimized: (enabled: boolean) => {
    if (get().startMinimized === enabled) return;
    if (isBrowser) localStorage.setItem("startMinimized", String(enabled));
    set({ startMinimized: enabled });
    if (isBrowser) {
      window.electronAPI?.notifyStartMinimizedChanged?.(enabled);
    }
  },

  setGcalAccounts: (accounts: CalendarAccount[]) => {
    useSettingsStore.setState({
      gcalAccounts: accounts,
      gcalConnected: accounts.length > 0,
      gcalEmail: accounts[0]?.email ?? "",
    });
  },
  setMcalAccounts: (accounts: MicrosoftCalendarAccount[]) => {
    useSettingsStore.setState({
      mcalAccounts: accounts,
      mcalConnected: accounts.some((account) => !account.needsReconnect),
    });
  },
  setNotificationsEnabled: createNotificationPreferenceSetter("notificationsEnabled"),
  setNotifyMeetingDetection: createNotificationPreferenceSetter("notifyMeetingDetection"),
  setNotifyCalendarReminders: createNotificationPreferenceSetter("notifyCalendarReminders"),
  setMeetingDetectionIgnoredApps: (apps: MeetingDetectionApp[]) => {
    if (isBrowser) localStorage.setItem("meetingDetectionIgnoredApps", JSON.stringify(apps));
    set({ meetingDetectionIgnoredApps: apps });
    if (isBrowser) {
      void window.electronAPI?.syncNotificationPreferences?.({ meetingDetectionIgnoredApps: apps });
    }
  },
  setAutoUpdatesEnabled: (enabled: boolean) => {
    if (isBrowser) localStorage.setItem("autoUpdatesEnabled", String(enabled));
    set({ autoUpdatesEnabled: enabled });
    if (isBrowser) window.electronAPI?.setAutoUpdatesEnabled?.(enabled);
  },
  setGcalPrimaryOnly: (value: boolean) => {
    if (isBrowser) localStorage.setItem("gcalPrimaryOnly", String(value));
    useSettingsStore.setState({ gcalPrimaryOnly: value });
    if (isBrowser) window.electronAPI?.gcalSetPrimaryOnly?.(value);
  },
  setMcalPrimaryOnly: (value: boolean) => {
    if (isBrowser) localStorage.setItem("mcalPrimaryOnly", String(value));
    useSettingsStore.setState({ mcalPrimaryOnly: value });
    if (isBrowser) window.electronAPI?.mcalSetPrimaryOnly?.(value);
  },
  setAppleCalendarConnected: createBooleanSetter("appleCalendarConnected"),
  setMeetingProcessDetection: createNotificationPreferenceSetter("meetingProcessDetection"),
  setSpeakerDiarizationEnabled: (value: boolean) => {
    if (isBrowser) localStorage.setItem("speakerDiarizationEnabled", String(value));
    useSettingsStore.setState({ speakerDiarizationEnabled: value });
    if (isBrowser) {
      window.electronAPI?.setSpeakerDiarizationEnabled?.(value);
    }
  },
  setDictationSileroEnabled: (value: boolean) => {
    if (isBrowser) localStorage.setItem("dictationSileroEnabled", String(value));
    useSettingsStore.setState({ dictationSileroEnabled: value });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ dictationSileroEnabled: value });
    }
  },
  setNoteRecordingSileroEnabled: (value: boolean) => {
    if (isBrowser) localStorage.setItem("noteRecordingSileroEnabled", String(value));
    useSettingsStore.setState({ noteRecordingSileroEnabled: value });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ noteRecordingSileroEnabled: value });
    }
  },
  setMeetingSileroEnabled: (value: boolean) => {
    if (isBrowser) localStorage.setItem("meetingSileroEnabled", String(value));
    useSettingsStore.setState({ meetingSileroEnabled: value });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ meetingSileroEnabled: value });
    }
  },
  setMeetingAecEnabled: createBooleanSetter("meetingAecEnabled"),
  setMeetingMicChannel: (value: MeetingMicChannel) => {
    const next = snapMeetingMicChannel(value);
    if (isBrowser) localStorage.setItem("meetingMicChannel", String(next));
    useSettingsStore.setState({ meetingMicChannel: next });
  },
  setMeetingMicChannelHintDismissed: createBooleanSetter("meetingMicChannelHintDismissed"),
  setWhisperVadThreshold: (value: number) => {
    const next = clampVadValue("threshold", value);
    if (isBrowser) localStorage.setItem("whisperVadThreshold", String(next));
    useSettingsStore.setState({ whisperVadThreshold: next });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ threshold: next });
    }
  },
  setWhisperVadMinSpeechDurationMs: (value: number) => {
    const next = clampVadValue("minSpeechDurationMs", value);
    if (isBrowser) localStorage.setItem("whisperVadMinSpeechDurationMs", String(next));
    useSettingsStore.setState({ whisperVadMinSpeechDurationMs: next });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ minSpeechDurationMs: next });
    }
  },
  setWhisperVadMinSilenceDurationMs: (value: number) => {
    const next = clampVadValue("minSilenceDurationMs", value);
    if (isBrowser) localStorage.setItem("whisperVadMinSilenceDurationMs", String(next));
    useSettingsStore.setState({ whisperVadMinSilenceDurationMs: next });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ minSilenceDurationMs: next });
    }
  },
  setWhisperVadMaxSpeechDurationS: (value: number) => {
    const next = clampVadValue("maxSpeechDurationS", value);
    if (isBrowser) localStorage.setItem("whisperVadMaxSpeechDurationS", String(next));
    useSettingsStore.setState({ whisperVadMaxSpeechDurationS: next });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ maxSpeechDurationS: next });
    }
  },
  setWhisperVadSpeechPadMs: (value: number) => {
    const next = clampVadValue("speechPadMs", value);
    if (isBrowser) localStorage.setItem("whisperVadSpeechPadMs", String(next));
    useSettingsStore.setState({ whisperVadSpeechPadMs: next });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ speechPadMs: next });
    }
  },
  setWhisperVadSamplesOverlap: (value: number) => {
    const next = clampVadValue("samplesOverlap", value);
    if (isBrowser) localStorage.setItem("whisperVadSamplesOverlap", String(next));
    useSettingsStore.setState({ whisperVadSamplesOverlap: next });
    if (isBrowser) {
      window.electronAPI?.setWhisperVadConfig?.({ samplesOverlap: next });
    }
  },
  setPanelStartPosition: (position: "bottom-right" | "center" | "bottom-left") => {
    if (get().panelStartPosition === position) return;
    if (isBrowser) localStorage.setItem("panelStartPosition", position);
    set({ panelStartPosition: position });
    if (isBrowser) {
      window.electronAPI?.notifyPanelStartPositionChanged?.(position);
    }
  },

  setShowTranscriptionPreview: createBooleanSetter("showTranscriptionPreview"),
  setAutoPasteEnabled: createBooleanSetter("autoPasteEnabled"),
  setKeepTranscriptionInClipboard: createBooleanSetter("keepTranscriptionInClipboard"),
  setNoteFilesEnabled: createBooleanSetter("noteFilesEnabled"),
  setNoteFilesPath: createStringSetter("noteFilesPath"),

  setIsSignedIn: (value: boolean) => {
    if (isBrowser) localStorage.setItem("isSignedIn", String(value));
    set({ isSignedIn: value });
  },

  setChatAgentModel: createStringSetter("chatAgentModel"),
  setChatAgentProvider: createStringSetter("chatAgentProvider"),
  setChatAgentCloudMode: createStringSetter("chatAgentCloudMode"),
  setChatAgentMode: createStringSetter("chatAgentMode") as (mode: InferenceMode) => void,
  setChatAgentCloudBaseUrl: createStringSetter("chatAgentCloudBaseUrl"),
  setChatAgentRemoteUrl: createStringSetter("chatAgentRemoteUrl"),
  setChatAgentCustomApiKey: createSecretSetter("chatAgentCustomApiKey", "chatAgentCustom"),

  updateTranscriptionSettings: (settings: Partial<TranscriptionSettings>) => {
    const s = useSettingsStore.getState();
    if (settings.useLocalWhisper !== undefined) s.setUseLocalWhisper(settings.useLocalWhisper);
    if (settings.uiLanguage !== undefined) s.setUiLanguage(settings.uiLanguage);
    if (settings.whisperModel !== undefined) s.setWhisperModel(settings.whisperModel);
    if (settings.localTranscriptionProvider !== undefined)
      s.setLocalTranscriptionProvider(settings.localTranscriptionProvider);
    if (settings.parakeetModel !== undefined) s.setParakeetModel(settings.parakeetModel);
    if (settings.cohereModel !== undefined) s.setCohereModel(settings.cohereModel);
    if (settings.allowOpenAIFallback !== undefined)
      s.setAllowOpenAIFallback(settings.allowOpenAIFallback);
    if (settings.allowLocalFallback !== undefined)
      s.setAllowLocalFallback(settings.allowLocalFallback);
    if (settings.fallbackWhisperModel !== undefined)
      s.setFallbackWhisperModel(settings.fallbackWhisperModel);
    if (settings.preferredLanguage !== undefined)
      s.setPreferredLanguage(settings.preferredLanguage);
    if (settings.chineseScriptPreference !== undefined)
      s.setChineseScriptPreference(settings.chineseScriptPreference);
    if (settings.englishVariantPreference !== undefined)
      s.setEnglishVariantPreference(settings.englishVariantPreference);
    if (settings.cloudTranscriptionProvider !== undefined)
      s.setCloudTranscriptionProvider(settings.cloudTranscriptionProvider);
    if (settings.cloudTranscriptionModel !== undefined)
      s.setCloudTranscriptionModel(settings.cloudTranscriptionModel);
    if (settings.geminiTranscriptionMode !== undefined)
      s.setGeminiTranscriptionMode(settings.geminiTranscriptionMode);
    if (settings.cloudTranscriptionBaseUrl !== undefined)
      s.setCloudTranscriptionBaseUrl(settings.cloudTranscriptionBaseUrl);
    if (settings.customTranscriptionConvertToWav !== undefined)
      s.setCustomTranscriptionConvertToWav(settings.customTranscriptionConvertToWav);
    if (settings.remoteTranscriptionConvertToWav !== undefined)
      s.setRemoteTranscriptionConvertToWav(settings.remoteTranscriptionConvertToWav);
    if (settings.cloudTranscriptionMode !== undefined)
      s.setCloudTranscriptionMode(settings.cloudTranscriptionMode);
    if (settings.customDictionary !== undefined) s.setCustomDictionary(settings.customDictionary);
    if (settings.snippets !== undefined) s.setSnippets(settings.snippets);
    if (settings.assemblyAiStreaming !== undefined)
      s.setAssemblyAiStreaming(settings.assemblyAiStreaming);
    if (settings.showTranscriptionPreview !== undefined)
      s.setShowTranscriptionPreview(settings.showTranscriptionPreview);
  },

  // Apply a transcription config to dictation, then mirror its cloud routing to
  // note recording and audio upload — used when onboarding picks one provider
  // for everything (e.g. Corti for medical providers).
  setCloudTranscriptionForAllScopes: (settings: Partial<TranscriptionSettings>) => {
    const s = useSettingsStore.getState();
    const { cloudTranscriptionProvider: selectedProvider, ...otherSettings } = settings;
    if (selectedProvider !== undefined)
      s.switchCloudTranscriptionProvider("dictation", selectedProvider);
    s.updateTranscriptionSettings(otherSettings);
    const {
      useLocalWhisper,
      localTranscriptionProvider,
      cloudTranscriptionMode,
      cloudTranscriptionProvider,
      cloudTranscriptionModel,
      remoteTranscriptionUrl,
      remoteTranscriptionModel,
      remoteTranscriptionConvertToWav,
      customTranscriptionConvertToWav,
    } = useSettingsStore.getState();
    // Each Settings tab selects on its InferenceMode field, so set it for every
    // scope — otherwise the UI keeps showing the previous mode (e.g. OpenWhispr
    // Cloud) even though the cloud routing now points at the new provider.
    const mode = deriveTranscriptionMode(
      useLocalWhisper,
      cloudTranscriptionMode,
      cloudTranscriptionProvider
    );
    s.setTranscriptionMode(mode);
    const hasSelfHostedServer = mode === "self-hosted" && Boolean(remoteTranscriptionUrl.trim());
    const uploadModel =
      mode === "providers" &&
      !transcriptionModelBelongsToProvider(
        cloudTranscriptionProvider,
        cloudTranscriptionModel,
        "upload"
      )
        ? defaultTranscriptionModel(cloudTranscriptionProvider, "upload")
        : cloudTranscriptionModel;
    const applyToMeeting =
      mode === "self-hosted"
        ? hasSelfHostedServer
        : mode !== "providers" || canInheritDictationProviderForMeeting(cloudTranscriptionProvider);
    if (applyToMeeting) {
      s.setMeetingTranscriptionMode(mode);
      s.setMeetingUseLocalWhisper(useLocalWhisper);
      s.setMeetingLocalTranscriptionProvider(localTranscriptionProvider);
      s.setMeetingCloudTranscriptionMode(cloudTranscriptionMode);
      s.setMeetingCloudTranscriptionProvider(cloudTranscriptionProvider);
      s.setMeetingCloudTranscriptionModel(cloudTranscriptionModel);
      if (hasSelfHostedServer) {
        s.setMeetingRemoteTranscriptionUrl(remoteTranscriptionUrl);
        s.setMeetingRemoteTranscriptionModel(remoteTranscriptionModel);
      }
    } else {
      // Onboarding can change the mode and model even when the provider stays the same.
      preserveInheritedMeetingSelection(s);
      if (!s.meetingCloudTranscriptionMode)
        s.setMeetingCloudTranscriptionMode(s.cloudTranscriptionMode);
    }
    s.setUploadTranscriptionMode(mode);
    s.setUploadUseLocalWhisper(useLocalWhisper);
    s.setUploadLocalTranscriptionProvider(localTranscriptionProvider);
    s.setUploadCloudTranscriptionMode(cloudTranscriptionMode);
    s.setUploadCloudTranscriptionProvider(cloudTranscriptionProvider);
    s.setUploadCloudTranscriptionModel(uploadModel);
    if (hasSelfHostedServer) {
      s.setUploadRemoteTranscriptionUrl(remoteTranscriptionUrl);
      s.setUploadRemoteTranscriptionModel(remoteTranscriptionModel);
      s.setUploadRemoteTranscriptionConvertToWav(remoteTranscriptionConvertToWav);
    } else if (mode === "self-hosted" && cloudTranscriptionProvider === "custom") {
      s.setUploadCustomTranscriptionConvertToWav(customTranscriptionConvertToWav);
    }
    // Seed the per-provider model memory so a later provider switch-and-return
    // in any scope restores the model onboarding chose.
    if (cloudTranscriptionProvider && cloudTranscriptionModel) {
      const memory = { ...useSettingsStore.getState().transcriptionModelByProvider };
      for (const { context } of TRANSCRIPTION_CONTEXT_KEYS) {
        if (context !== "meeting" || applyToMeeting) {
          memory[`${context}:${cloudTranscriptionProvider}`] =
            context === "upload" ? uploadModel : cloudTranscriptionModel;
        }
      }
      persistTranscriptionModelMemory(memory);
    }
  },

  updateCleanupSettings: (settings: Partial<CleanupSettings>) => {
    const s = useSettingsStore.getState();
    if (settings.useCleanupModel !== undefined) s.setUseCleanupModel(settings.useCleanupModel);
    if (settings.useDictationAgent !== undefined)
      s.setUseDictationAgent(settings.useDictationAgent);
    if (settings.cleanupModel !== undefined) s.setCleanupModel(settings.cleanupModel);
    if (settings.cleanupProvider !== undefined) s.setCleanupProvider(settings.cleanupProvider);
    if (settings.cleanupCloudBaseUrl !== undefined)
      s.setCleanupCloudBaseUrl(settings.cleanupCloudBaseUrl);
    if (settings.cleanupCloudMode !== undefined) s.setCleanupCloudMode(settings.cleanupCloudMode);
    if (settings.cleanupRemoteUrl !== undefined) s.setCleanupRemoteUrl(settings.cleanupRemoteUrl);
  },

  // Apply a cleanup config to dictation, then mirror its cloud routing to the
  // other three LLM scopes — used when onboarding routes every reasoning scope to
  // one provider so PHI never reaches a second LLM (e.g. Corti for medical providers).
  setCloudReasoningForAllScopes: (settings) => {
    const s = useSettingsStore.getState();
    // Onboarding routes every scope to the local runtime or the enterprise
    // provider by passing "local"/"enterprise" as cleanupCloudMode. Those are
    // InferenceModes of their own, not cloud routings — deriveReasoningMode
    // collapses everything non-byok to "openwhispr", which would misroute
    // privacy-local and manual-enterprise setups to the managed cloud. Map them
    // straight through and keep them out of the *CloudMode fields, which only
    // ever hold real cloud routings ("openwhispr"/"byok").
    const requestedCloudMode = settings.cleanupCloudMode ?? s.cleanupCloudMode;
    const isDirectMode = requestedCloudMode === "local" || requestedCloudMode === "enterprise";
    // Derive the mode from the incoming patch (falling back to current state) so
    // the helper patches are the single source of truth for every scope's mode.
    const mode = isDirectMode
      ? requestedCloudMode
      : deriveReasoningMode(requestedCloudMode, settings.cleanupProvider ?? s.cleanupProvider);
    const { dictationCleanup, ...mirrored } = buildReasoningScopePatches(
      isDirectMode ? { ...settings, cleanupCloudMode: undefined } : settings,
      mode
    );
    s.updateCleanupSettings(dictationCleanup);
    s.setCleanupMode(dictationCleanup.cleanupMode);
    if (dictationCleanup.cleanupCustomApiKey !== undefined) {
      s.setCleanupCustomApiKey(dictationCleanup.cleanupCustomApiKey);
    }
    // Each Settings tab selects on its own mode field, so every scope gets the
    // mode even when the routing fields are absent — otherwise the tab keeps
    // showing the previous provider despite the new cloud routing.
    for (const [scope, patch] of Object.entries(mirrored)) {
      setResolvedLLMConfig(scope as InferenceScope, patch);
    }
  },

  updateApiKeys: (keys: Partial<ApiKeySettings>) => {
    const s = useSettingsStore.getState();
    if (keys.openaiApiKey !== undefined) s.setOpenaiApiKey(keys.openaiApiKey);
    if (keys.anthropicApiKey !== undefined) s.setAnthropicApiKey(keys.anthropicApiKey);
    if (keys.geminiApiKey !== undefined) s.setGeminiApiKey(keys.geminiApiKey);
    if (keys.groqApiKey !== undefined) s.setGroqApiKey(keys.groqApiKey);
    if (keys.xaiApiKey !== undefined) s.setXaiApiKey(keys.xaiApiKey);
    if (keys.mistralApiKey !== undefined) s.setMistralApiKey(keys.mistralApiKey);
    if (keys.sarvamApiKey !== undefined) s.setSarvamApiKey(keys.sarvamApiKey);
    if (keys.openrouterApiKey !== undefined) s.setOpenrouterApiKey(keys.openrouterApiKey);
    if (keys.cortiClientId !== undefined) s.setCortiClientId(keys.cortiClientId);
    if (keys.cortiClientSecret !== undefined) s.setCortiClientSecret(keys.cortiClientSecret);
    if (keys.cortiApiKey !== undefined) s.setCortiApiKey(keys.cortiApiKey);
    if (keys.tinfoilApiKey !== undefined) s.setTinfoilApiKey(keys.tinfoilApiKey);
    if (keys.deepgramApiKey !== undefined) s.setDeepgramApiKey(keys.deepgramApiKey);
    if (keys.assemblyaiApiKey !== undefined) s.setAssemblyaiApiKey(keys.assemblyaiApiKey);
    if (keys.zoomScribeApiKey !== undefined) s.setZoomScribeApiKey(keys.zoomScribeApiKey);
    if (keys.elevenlabsApiKey !== undefined) s.setElevenlabsApiKey(keys.elevenlabsApiKey);
    if (keys.cohereApiKey !== undefined) s.setCohereApiKey(keys.cohereApiKey);
    if (keys.customTranscriptionApiKey !== undefined)
      s.setCustomTranscriptionApiKey(keys.customTranscriptionApiKey);
    if (keys.cleanupCustomApiKey !== undefined) s.setCleanupCustomApiKey(keys.cleanupCustomApiKey);
  },

  updateChatAgentSettings: (settings: Partial<ChatAgentSettings>) => {
    const s = useSettingsStore.getState();
    if (settings.chatAgentModel !== undefined) s.setChatAgentModel(settings.chatAgentModel);
    if (settings.chatAgentProvider !== undefined)
      s.setChatAgentProvider(settings.chatAgentProvider);
    if (settings.chatAgentCloudMode !== undefined)
      s.setChatAgentCloudMode(settings.chatAgentCloudMode);
  },
}));

// Choosing personal setup moves optional managed scopes to the member's own route.
bindInferenceRouteSetupMode(
  () => useSettingsStore.getState().enterpriseSetupMode,
  (onChange) =>
    useSettingsStore.subscribe((state, previous) => {
      if (state.enterpriseSetupMode !== previous.enterpriseSetupMode) onChange();
    })
);

// Which shared words reach the prompt also depends on the personal words and
// snippet triggers ahead of them and on the script bias beside them, so main's
// copy is re-derived on any of these.
if (isBrowser) {
  useSettingsStore.subscribe((state, previous) => {
    if (
      state.sharedDictionaryHints !== previous.sharedDictionaryHints ||
      state.customDictionary !== previous.customDictionary ||
      state.snippets !== previous.snippets ||
      state.preferredLanguage !== previous.preferredLanguage ||
      state.chineseScriptPreference !== previous.chineseScriptPreference
    ) {
      sendSharedHintsToMain(state);
    }
  });
}

// --- Selectors (derived state, not stored) ---

// Route cleanup to Cloud on this, never on cleanupCloudMode alone: picking a local
// model sets cleanupMode and leaves that field stale.
export const selectIsCloudCleanupMode = (state: SettingsState) =>
  state.isSignedIn &&
  state.cleanupMode === "openwhispr" &&
  state.cleanupCloudMode === "openwhispr" &&
  getManagedScopeResolution("dictationCleanup", state.enterpriseSetupMode).kind === "manual";

// The calendar tools read the shared provider-deduped events table, so any
// connected provider enables them.
export const selectCalendarConnected = (state: SettingsState) =>
  state.gcalConnected || state.mcalConnected || state.appleCalendarConnected;

export const selectEffectiveCleanupProvider = (state: SettingsState) =>
  selectIsCloudCleanupMode(state) ? "openwhispr" : state.cleanupProvider;

export const selectIsCloudChatAgentMode = (state: SettingsState) =>
  state.isSignedIn &&
  state.chatAgentMode === "openwhispr" &&
  state.chatAgentCloudMode === "openwhispr" &&
  getManagedScopeResolution("chatIntelligence", state.enterpriseSetupMode).kind === "manual";

export const selectIsCloudDictationAgentMode = (state: SettingsState) =>
  state.isSignedIn &&
  state.dictationAgentMode === "openwhispr" &&
  state.dictationAgentCloudMode === "openwhispr" &&
  getManagedScopeResolution("dictationAgent", state.enterpriseSetupMode).kind === "manual";

export const selectIsCloudTranslationMode = (state: SettingsState) =>
  state.isSignedIn &&
  state.translationMode === "openwhispr" &&
  state.translationCloudMode === "openwhispr" &&
  getManagedScopeResolution("dictationTranslation", state.enterpriseSetupMode).kind === "manual";

export const selectIsCloudNoteFormattingMode = (state: SettingsState) => {
  const cfg = selectResolvedNoteFormatting(state);
  return state.isSignedIn && cfg.mode === "openwhispr" && cfg.cloudMode === "openwhispr";
};

export interface ResolvedMeetingTranscription {
  useLocalWhisper: boolean;
  whisperModel: string;
  localTranscriptionProvider: LocalTranscriptionProvider;
  parakeetModel: string;
  cohereModel: string;
  cloudTranscriptionProvider: string;
  cloudTranscriptionModel: string;
  cloudTranscriptionBaseUrl: string;
  cloudTranscriptionMode: string;
  transcriptionMode: InferenceMode;
  remoteTranscriptionType: SelfHostedType;
  remoteTranscriptionUrl: string;
  remoteTranscriptionModel: string;
}

export const selectResolvedMeetingTranscription = (
  state: SettingsState
): ResolvedMeetingTranscription => ({
  useLocalWhisper: state.meetingUseLocalWhisper,
  whisperModel: state.policyBlockedLocalScopes?.includes("meeting")
    ? ""
    : state.meetingWhisperModel || state.whisperModel,
  localTranscriptionProvider: state.meetingLocalTranscriptionProvider,
  parakeetModel: state.policyBlockedLocalScopes?.includes("meeting")
    ? ""
    : state.meetingParakeetModel || state.parakeetModel,
  cohereModel: state.policyBlockedLocalScopes?.includes("meeting")
    ? ""
    : state.meetingCohereModel || state.cohereModel,
  cloudTranscriptionProvider:
    state.meetingCloudTranscriptionProvider || state.cloudTranscriptionProvider,
  cloudTranscriptionModel: state.meetingCloudTranscriptionModel || state.cloudTranscriptionModel,
  cloudTranscriptionBaseUrl:
    state.meetingCloudTranscriptionBaseUrl || state.cloudTranscriptionBaseUrl || "",
  cloudTranscriptionMode: state.meetingCloudTranscriptionMode || state.cloudTranscriptionMode,
  transcriptionMode: state.meetingTranscriptionMode,
  remoteTranscriptionType: state.meetingRemoteTranscriptionType,
  remoteTranscriptionUrl: state.meetingRemoteTranscriptionUrl,
  remoteTranscriptionModel: state.meetingRemoteTranscriptionModel,
});

export interface ResolvedUploadTranscription {
  useLocalWhisper: boolean;
  whisperModel: string;
  localTranscriptionProvider: LocalTranscriptionProvider;
  parakeetModel: string;
  cohereModel: string;
  cloudTranscriptionProvider: string;
  cloudTranscriptionModel: string;
  cloudTranscriptionBaseUrl: string;
  cloudTranscriptionMode: string;
  transcriptionMode: InferenceMode;
  remoteTranscriptionUrl: string;
  remoteTranscriptionModel: string;
  remoteTranscriptionConvertToWav: boolean;
  customTranscriptionConvertToWav: boolean;
  remoteTranscriptionChunkingEnabled: boolean;
  remoteTranscriptionChunkSeconds: number;
  customTranscriptionChunkingEnabled: boolean;
  customTranscriptionChunkSeconds: number;
}

// Audio upload is batch (not streaming), so unset values fall back to the base
// dictation settings — matching the behavior before upload had its own context.
// A realtime-only dictation provider is the exception: it has no batch route, so
// inheriting it would fail every upload closed. Uploads take the default provider
// instead, and the dictation model stays behind with the provider it belongs to.
// The self-hosted server is the exception the other way: it never inherits, so
// uploads go only to the server the Upload tab shows (#2049).
// migrateUploadSelfHosted() seeds it once for profiles from before the tab had its own.
export const selectResolvedUploadTranscription = (
  state: SettingsState
): ResolvedUploadTranscription => {
  const inheritsDictationProvider = !STREAMING_ONLY_PROVIDERS.has(state.cloudTranscriptionProvider);
  return {
    useLocalWhisper: state.uploadUseLocalWhisper,
    whisperModel: state.policyBlockedLocalScopes?.includes("upload")
      ? ""
      : state.uploadWhisperModel || state.whisperModel,
    localTranscriptionProvider: state.uploadLocalTranscriptionProvider,
    parakeetModel: state.policyBlockedLocalScopes?.includes("upload")
      ? ""
      : state.uploadParakeetModel || state.parakeetModel,
    cohereModel: state.policyBlockedLocalScopes?.includes("upload")
      ? ""
      : state.uploadCohereModel || state.cohereModel,
    cloudTranscriptionProvider:
      state.uploadCloudTranscriptionProvider ||
      (inheritsDictationProvider
        ? state.cloudTranscriptionProvider
        : DEFAULT_CLOUD_TRANSCRIPTION_PROVIDER),
    cloudTranscriptionModel:
      state.uploadCloudTranscriptionModel ||
      (inheritsDictationProvider ? state.cloudTranscriptionModel : ""),
    cloudTranscriptionBaseUrl:
      state.uploadCloudTranscriptionBaseUrl || state.cloudTranscriptionBaseUrl || "",
    cloudTranscriptionMode: state.uploadCloudTranscriptionMode || state.cloudTranscriptionMode,
    transcriptionMode: state.uploadTranscriptionMode,
    remoteTranscriptionUrl: state.uploadRemoteTranscriptionUrl,
    remoteTranscriptionModel: state.uploadRemoteTranscriptionModel,
    remoteTranscriptionConvertToWav: state.uploadRemoteTranscriptionConvertToWav,
    customTranscriptionConvertToWav: state.uploadCustomTranscriptionConvertToWav,
    remoteTranscriptionChunkingEnabled: state.uploadRemoteTranscriptionChunkingEnabled,
    remoteTranscriptionChunkSeconds: state.uploadRemoteTranscriptionChunkSeconds,
    customTranscriptionChunkingEnabled: state.uploadCustomTranscriptionChunkingEnabled,
    customTranscriptionChunkSeconds: state.uploadCustomTranscriptionChunkSeconds,
  };
};

export interface ResolvedNoteFormatting {
  provider: string;
  model: string;
  mode: InferenceMode;
  cloudMode: string;
  cloudBaseUrl: string;
  remoteUrl: string;
  customApiKey: string;
}

export const selectResolvedNoteFormatting = (state: SettingsState): ResolvedNoteFormatting => {
  const cfg = selectResolvedLLMConfig(state, "noteFormatting");
  const cleanup =
    cfg.mode === "providers" || cfg.mode === "self-hosted"
      ? selectResolvedLLMConfig(state, "dictationCleanup")
      : undefined;
  // The endpoint falls back to dictation cleanup, so the key that opens it must too,
  // or an inherited endpoint gets called with no credential.
  const borrowsEndpoint =
    cleanup &&
    inheritsFallbackEndpoint(
      {
        mode: cfg.mode,
        cloudBaseUrl: state.noteFormattingCloudBaseUrl,
        remoteUrl: state.noteFormattingRemoteUrl,
      },
      cleanup.mode
    );
  return {
    provider: cfg.provider,
    model: cfg.model,
    mode: cfg.mode,
    cloudMode: cfg.cloudMode || "",
    cloudBaseUrl: cfg.cloudBaseUrl || "",
    remoteUrl: cfg.remoteUrl || "",
    customApiKey: cfg.customApiKey || (borrowsEndpoint ? cleanup.customApiKey || "" : ""),
  };
};

export interface ResolvedLLMConfig {
  scope: InferenceScope;
  mode: InferenceMode;
  provider: string;
  model: string;
  cloudMode?: string;
  cloudBaseUrl?: string;
  remoteUrl?: string;
  customApiKey?: string;
  disableThinking: boolean;
  reasoningEffort?: string;
}

export const selectResolvedLLMConfig = (
  state: SettingsState,
  scope: InferenceScope
): ResolvedLLMConfig => {
  const def: InferenceScopeDefinition = INFERENCE_SCOPES[scope];
  const read = (field: keyof InferenceScopeStoreKeys): string | undefined => {
    const key = def.storeKeys[field];
    if (!key) return undefined;
    return (state[key] as string | undefined) || undefined;
  };

  const disableThinkingKey = def.storeKeys.disableThinking;
  const disableThinking = disableThinkingKey ? (state[disableThinkingKey] as boolean) : true;
  const reasoningEffort = read("reasoningEffort");
  const managed = getManagedScopeResolution(scope, state.enterpriseSetupMode);
  if (managed.kind !== "manual") {
    return {
      scope,
      mode: "enterprise",
      provider: managed.kind === "managed" ? managed.provider : "",
      model: managed.kind === "managed" ? managed.model : "",
      disableThinking,
      reasoningEffort,
    };
  }
  const mode = state[def.storeKeys.mode] as InferenceMode;
  const parent = def.fallbackScope
    ? selectResolvedLLMConfig(state, def.fallbackScope as InferenceScope)
    : undefined;
  // A local scope runs only local models, and a non-cleanup scope never borrows a
  // transcript-only cleanup fine-tune. A parent moved to another mode can still hold a
  // general local model (a mode switch keeps the model), so an inheriting scope keeps working.
  const fallback =
    (mode === "local" && parent?.mode !== "local" && !localLlmModelIds.has(parent?.model ?? "")) ||
    (scope !== "dictationCleanup" &&
      ((parent?.model ?? "").startsWith("openwhispr-text-edit-") ||
        (parent?.model ?? "").startsWith("openwhispr-cleanup-")))
      ? undefined
      : parent;

  return {
    scope,
    mode,
    provider: read("provider") || fallback?.provider || "",
    model: state.policyBlockedLocalScopes?.includes(scope)
      ? ""
      : read("model") || fallback?.model || "",
    cloudMode: read("cloudMode") || fallback?.cloudMode,
    cloudBaseUrl: read("cloudBaseUrl") || fallback?.cloudBaseUrl,
    remoteUrl: read("remoteUrl") || fallback?.remoteUrl,
    // Not inherited here: the settings editor renders this field, and a borrowed key
    // in it would be committed to this scope's storage by an idle edit. Inheritance
    // belongs on the request path — see selectResolvedNoteFormatting.
    customApiKey: read("customApiKey"),
    disableThinking,
    reasoningEffort,
  };
};

// Scope custom keys are secrets kept in the OS secure store, not localStorage
// (which is stripped on startup). Writes must go through their dedicated
// setters so the values survive restarts.
const SECRET_SCOPE_KEY_SETTERS = {
  cleanupCustomApiKey: "setCleanupCustomApiKey",
  noteFormattingCustomApiKey: "setNoteFormattingCustomApiKey",
  translationCustomApiKey: "setTranslationCustomApiKey",
  dictationAgentCustomApiKey: "setDictationAgentCustomApiKey",
  dictationAgentVisionCustomApiKey: "setDictationAgentVisionCustomApiKey",
  chatAgentCustomApiKey: "setChatAgentCustomApiKey",
} as const;

export function setResolvedLLMConfig(
  scope: InferenceScope,
  patch: Partial<Omit<ResolvedLLMConfig, "scope">>
): void {
  const def: InferenceScopeDefinition = INFERENCE_SCOPES[scope];
  const updates: Partial<SettingsState> = {};
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const storeKey = def.storeKeys[field as keyof InferenceScopeStoreKeys];
    if (!storeKey) continue;
    const secretSetter =
      SECRET_SCOPE_KEY_SETTERS[storeKey as keyof typeof SECRET_SCOPE_KEY_SETTERS];
    if (secretSetter) {
      useSettingsStore.getState()[secretSetter](value as string);
      continue;
    }
    if (isBrowser) {
      localStorage.setItem(
        storeKey as string,
        typeof value === "boolean" ? String(value) : (value as string)
      );
    }
    (updates as Record<string, unknown>)[storeKey as string] = value;
  }
  if (Object.keys(updates).length > 0) useSettingsStore.setState(updates);
}

export function isCloudChatAgentMode() {
  return selectIsCloudChatAgentMode(getSettings());
}

// What resolveLocalServerNeeds (main process) decides the shared llama-server
// from. The policy-effective resolved configs carry fallback inheritance,
// enterprise overrides and policy clamps, so they match what requests run on.
export function selectLocalServerPrefs(
  rawState: SettingsState,
  policyState: PolicyDecisionSnapshot
): LocalServerPrefs {
  const state = selectPolicyEffectiveSettings(rawState, policyState);
  const cleanup = selectResolvedLLMConfig(state, "dictationCleanup");
  const dictationAgent = selectResolvedLLMConfig(state, "dictationAgent");
  const noteFormatting = selectResolvedLLMConfig(state, "noteFormatting");
  const chat = selectResolvedLLMConfig(state, "chatIntelligence");
  const translation = selectResolvedLLMConfig(state, "dictationTranslation");
  const canRunTransforms = !runsOnlyDictationCleanup(cleanup.model);
  return {
    useCleanupModel: state.useCleanupModel,
    cleanupMode: cleanup.mode,
    cleanupModel: cleanup.model,
    usesTransforms: Object.keys(state.transformHotkeys ?? {}).length > 0 && canRunTransforms,
    hasEligibleTransforms: (state.customTransforms?.length ?? 0) > 0 && canRunTransforms,
    useDictationAgent: state.useDictationAgent,
    dictationAgentMode: dictationAgent.mode,
    dictationAgentModel: dictationAgent.model,
    noteFormattingMode: noteFormatting.mode,
    noteFormattingModel: noteFormatting.model,
    chatAgentMode: chat.mode,
    chatAgentModel: chat.model,
    useDictationTranslation: state.useDictationTranslation,
    translationMode: translation.mode,
    translationModel: translation.model,
  };
}

export function selectDictationSpeechPrefs(
  rawState: SettingsState,
  policyState: PolicyDecisionSnapshot
): {
  useLocalWhisper: boolean;
  localTranscriptionProvider: LocalTranscriptionProvider;
  model: string | undefined;
} {
  const state = selectPolicyEffectiveSettings(rawState, policyState);
  const managed = getManagedScopeResolution(
    "transcription",
    state.enterpriseTranscriptionSetupMode,
    "batch"
  );
  const useLocalWhisper =
    state.useLocalWhisper &&
    managed.kind === "manual" &&
    !state.policyBlockedLocalScopes?.includes("dictation");
  const model = useLocalWhisper
    ? state.localTranscriptionProvider === "nvidia"
      ? state.parakeetModel
      : state.localTranscriptionProvider === "cohere"
        ? state.cohereModel
        : state.whisperModel
    : "";
  return {
    useLocalWhisper,
    localTranscriptionProvider: state.localTranscriptionProvider,
    model: model || undefined,
  };
}

// --- Convenience getters for non-React code ---

interface TranscriptionContextKeys {
  context: TranscriptionPolicyContext;
  mode: keyof SettingsState;
  useLocal: keyof SettingsState;
  cloudMode: keyof SettingsState;
  provider: keyof SettingsState;
  model: keyof SettingsState;
  baseUrl: keyof SettingsState;
}

const TRANSCRIPTION_CONTEXT_KEYS: readonly TranscriptionContextKeys[] = [
  {
    context: "dictation",
    mode: "transcriptionMode",
    useLocal: "useLocalWhisper",
    cloudMode: "cloudTranscriptionMode",
    provider: "cloudTranscriptionProvider",
    model: "cloudTranscriptionModel",
    baseUrl: "cloudTranscriptionBaseUrl",
  },
  {
    context: "meeting",
    mode: "meetingTranscriptionMode",
    useLocal: "meetingUseLocalWhisper",
    cloudMode: "meetingCloudTranscriptionMode",
    provider: "meetingCloudTranscriptionProvider",
    model: "meetingCloudTranscriptionModel",
    baseUrl: "meetingCloudTranscriptionBaseUrl",
  },
  {
    context: "upload",
    mode: "uploadTranscriptionMode",
    useLocal: "uploadUseLocalWhisper",
    cloudMode: "uploadCloudTranscriptionMode",
    provider: "uploadCloudTranscriptionProvider",
    model: "uploadCloudTranscriptionModel",
    baseUrl: "uploadCloudTranscriptionBaseUrl",
  },
];

const LOCAL_TRANSCRIPTION_MODEL_FIELDS = ["whisperModel", "parakeetModel", "cohereModel"] as const;

function transcriptionModelKey(
  context: TranscriptionPolicyContext,
  field: (typeof LOCAL_TRANSCRIPTION_MODEL_FIELDS)[number]
): keyof SettingsState {
  return (
    context === "dictation" ? field : `${context}${field[0].toUpperCase()}${field.slice(1)}`
  ) as keyof SettingsState;
}

type PolicyBlockedLocalScope = TranscriptionPolicyContext | InferenceScope;

const NO_BLOCKED_LOCAL_SCOPES: readonly PolicyBlockedLocalScope[] = Object.freeze([]);
const internedBlockedLocalScopes = new Map<string, readonly PolicyBlockedLocalScope[]>();

// Selectors compare the overlay field by field (useShallow), so equal contents
// must be the same array or a mounted component re-renders without end. Scopes
// are pushed in a fixed order, which bounds this map to the subsets of them.
function internBlockedLocalScopes(
  scopes: PolicyBlockedLocalScope[]
): readonly PolicyBlockedLocalScope[] {
  if (scopes.length === 0) return NO_BLOCKED_LOCAL_SCOPES;
  const key = scopes.join("\0");
  let interned = internedBlockedLocalScopes.get(key);
  if (!interned) {
    interned = Object.freeze([...scopes]);
    internedBlockedLocalScopes.set(key, interned);
  }
  return interned;
}

/**
 * Overlay managed policy choices for rendering and future requests while
 * leaving Zustand/localStorage preferences untouched for policy removal.
 */
export function selectPolicyEffectiveSettings(
  state: SettingsState,
  policyState: PolicyDecisionSnapshot
): SettingsState {
  if (policyState.status === "idle" || policyState.status === "unmanaged") return state;
  if (policyState.status !== "managed" || !policyState.policy) return state;

  const effective = { ...state };
  const writable = effective as unknown as Record<string, unknown>;
  const blockedLocalScopes: PolicyBlockedLocalScope[] = [];

  if (!isScreenContextAllowed(policyState)) {
    writable.voiceAgentScreenContext = false;
    writable.annotateEnabled = false;
    writable.annotateSaveCaptures = false;
  }

  for (const keys of TRANSCRIPTION_CONTEXT_KEYS) {
    const rawSelection = getTranscriptionSelection(state, keys.context);
    const selection = resolveEffectivePolicySelection(
      policyState,
      "transcription",
      rawSelection,
      keys.context === "meeting"
        ? MEETING_TRANSCRIPTION_POLICY_CATALOG
        : TRANSCRIPTION_POLICY_CATALOG
    );
    if (!selection) continue;

    writable[keys.mode] = selection.mode;
    writable[keys.useLocal] = selection.mode === "local";
    writable[keys.cloudMode] = selection.mode === "openwhispr" ? "openwhispr" : "byok";
    if (selection.mode === "providers") {
      const providerChanged = selection.provider !== rawSelection.provider;
      writable[keys.provider] = selection.provider;
      const model = state[keys.model] as string;
      if (
        providerChanged ||
        (!transcriptionModelBelongsToProvider(selection.provider, model, keys.context) &&
          !isAwaitingCatalog("transcriptionProviders", model))
      ) {
        const replacement =
          !providerChanged &&
          retiredReplacement("transcriptionProviders", selection.provider, model);
        writable[keys.model] =
          replacement &&
          transcriptionModelBelongsToProvider(selection.provider, replacement, keys.context)
            ? replacement
            : defaultTranscriptionModel(selection.provider, keys.context);
      }

      const canonicalBaseUrl = canonicalTranscriptionBaseUrl(selection.provider);
      if (canonicalBaseUrl) {
        writable[keys.baseUrl] = canonicalBaseUrl;
      } else if (providerChanged) {
        // A fallback to Custom must not reinterpret another provider's endpoint
        // as user authorization to send content there.
        writable[keys.baseUrl] = "";
      }
    } else if (selection.mode === "enterprise") {
      // The managed deployment/endpoint is resolved separately by
      // enterpriseIdentityStore; the provider id here only needs to satisfy
      // the policy gate (isTranscriptionContextAllowed).
      writable[keys.provider] = selection.provider;
    }

    // Judged after the clamp: only a member left on Local goes inert. One whose
    // workspace turned Local off has already moved to an allowed mode.
    if (
      selection.mode === "local" &&
      !isLocalModelAllowedByPolicy(
        policyState,
        "transcription",
        getLocalTranscriptionModel(state, keys.context)
      )
    ) {
      blockedLocalScopes.push(keys.context);
      for (const field of LOCAL_TRANSCRIPTION_MODEL_FIELDS) {
        writable[transcriptionModelKey(keys.context, field)] = "";
      }
    } else if (keys.context !== "dictation" && blockedLocalScopes.includes("dictation")) {
      // Dictation's blanked models are the ones this context inherits, and its
      // own raw selection already passed.
      for (const field of LOCAL_TRANSCRIPTION_MODEL_FIELDS) {
        const key = transcriptionModelKey(keys.context, field);
        writable[key] = state[key] || state[field];
      }
    }
  }

  const resolvedConfigs = Object.fromEntries(
    (Object.keys(INFERENCE_SCOPES) as InferenceScope[]).map((scope) => [
      scope,
      selectResolvedLLMConfig(state, scope),
    ])
  ) as Record<InferenceScope, ResolvedLLMConfig>;

  for (const scope of Object.keys(INFERENCE_SCOPES) as InferenceScope[]) {
    const definition: InferenceScopeDefinition = INFERENCE_SCOPES[scope];
    const managed = getManagedScopeResolution(scope, state.enterpriseSetupMode);
    if (managed.kind !== "manual") {
      writable[definition.storeKeys.mode] = "enterprise";
      if (definition.storeKeys.cloudMode) writable[definition.storeKeys.cloudMode] = "byok";
      writable[definition.storeKeys.provider] = managed.kind === "managed" ? managed.provider : "";
      writable[definition.storeKeys.model] = managed.kind === "managed" ? managed.model : "";
      continue;
    }
    // An optional override with no model of its own is not a choice to clamp.
    const rawModel = state[definition.storeKeys.model] as string | undefined;
    if (definition.optional && !rawModel?.trim()) continue;
    const config = resolvedConfigs[scope];
    const selection = resolveEffectivePolicySelection(
      policyState,
      "llm",
      { mode: config.mode, provider: config.provider },
      LLM_POLICY_CATALOG
    );
    if (!selection) continue;

    if (definition.optional && selection.mode !== config.mode) {
      // A forbidden override goes inert; Cloud would count as chosen even without a model.
      writable[definition.storeKeys.model] = "";
      continue;
    }

    writable[definition.storeKeys.mode] = selection.mode;
    if (definition.storeKeys.cloudMode) {
      writable[definition.storeKeys.cloudMode] =
        selection.mode === "openwhispr" ? "openwhispr" : "byok";
    }

    // A local scope with no model is switched off on this device (onboarding's
    // local setup, a deleted model); a default would name a model nobody downloaded.
    if (selection.mode === "local" && config.mode === "local" && !config.model) {
      writable[definition.storeKeys.provider] = config.provider;
      writable[definition.storeKeys.model] = "";
      // Under an allow-list a blank is a choice still to make, which the refusal explains.
      if (!isLocalModelAllowedByPolicy(policyState, "llm", "")) blockedLocalScopes.push(scope);
      continue;
    }

    let provider = selection.provider;
    if (selection.mode === "openwhispr") provider = "openwhispr";
    if (selection.mode === "self-hosted") provider = "lan";
    if (selection.mode === "local" && !localLlmProviderIds.has(provider)) {
      provider = modelRegistryData.localProviders[0]?.id ?? "";
    }
    writable[definition.storeKeys.provider] = provider;

    if (
      definition.storeKeys.cloudBaseUrl &&
      selection.mode === "providers" &&
      provider === "custom" &&
      config.provider !== "custom"
    ) {
      writable[definition.storeKeys.cloudBaseUrl] = "";
    }

    if (
      selection.mode === "providers" ||
      selection.mode === "enterprise" ||
      selection.mode === "local"
    ) {
      const providerChanged = selection.mode !== config.mode || provider !== config.provider;
      if (providerChanged && definition.optional) {
        // A repointed override is no longer the user's choice: inert until they pick again.
        writable[definition.storeKeys.model] = "";
      } else {
        // A blank model stays blank under a managed policy: the default may not
        // be installed, and only the member chooses what runs.
        writable[definition.storeKeys.model] =
          !providerChanged && config.model
            ? config.model
            : !providerChanged && selection.mode === "local"
              ? ""
              : defaultLlmModel(selection.mode, provider, state.bedrockRegion);
      }
    }

    const model = writable[definition.storeKeys.model] as string;
    if (
      selection.mode === "local" &&
      (model || !definition.optional) &&
      !isLocalModelAllowedByPolicy(policyState, "llm", model)
    ) {
      blockedLocalScopes.push(scope);
      writable[definition.storeKeys.model] = "";
    }
  }

  effective.policyBlockedLocalScopes = internBlockedLocalScopes(blockedLocalScopes);
  return effective;
}

export function getSettings(): SettingsState {
  return selectPolicyEffectiveSettings(useSettingsStore.getState(), usePolicyStore.getState());
}

const MEETING_MODEL_KEYS = {
  whisper: "meetingWhisperModel",
  nvidia: "meetingParakeetModel",
  cohere: "meetingCohereModel",
} as const;

export function selectSavedMeetingLocalModel(state: SettingsState): string {
  return state.meetingRemovedLocalModel
    ? ""
    : state[MEETING_MODEL_KEYS[state.meetingLocalTranscriptionProvider]];
}

export function meetingUsesLocalModel(modelType: "whisper" | "parakeet", modelId: string): boolean {
  const state = getSettings();
  if (
    state.meetingTranscriptionMode !== "local" ||
    state.meetingRemovedLocalModel ||
    state.policyBlockedLocalScopes?.includes("meeting") ||
    getManagedScopeResolution("transcription", state.enterpriseTranscriptionSetupMode, "realtime")
      .kind !== "manual"
  )
    return false;
  const resolved = selectResolvedMeetingTranscription(state);
  const localProvider = resolved.localTranscriptionProvider;
  const manager = localProvider === "whisper" ? "whisper" : "parakeet";
  return (
    modelType === manager && modelId === resolveMeetingLocalModel({ ...resolved, localProvider })
  );
}

export function recordMeetingLocalModelDeletion(
  modelType: "whisper" | "parakeet",
  modelId: string
): void {
  if (!meetingUsesLocalModel(modelType, modelId)) return;
  const state = useSettingsStore.getState();
  const key = MEETING_MODEL_KEYS[state.meetingLocalTranscriptionProvider];
  // The marker also protects an inherited choice: clearing a field alone would
  // immediately route the next note to Dictation's model or an engine default.
  setStringSetting("meetingRemovedLocalModel", modelId);
  if (state[key] === modelId) setStringSetting(key, "");
}

export function selectMeetingLocalModel(
  modelId: string,
  provider: LocalTranscriptionProvider
): void {
  const state = useSettingsStore.getState();
  setStringSetting(MEETING_MODEL_KEYS[provider], modelId);
  // Even a matching provider may only be inherited from Dictation until saved.
  state.setMeetingLocalTranscriptionProvider(provider);
  if (state.meetingRemovedLocalModel) setStringSetting("meetingRemovedLocalModel", "");
}

/**
 * Drops any local model selection the model cache no longer backs — a scope left
 * pointing at a deleted model fails at inference time with an error the user has
 * no way to act on. Cleared rather than repointed so the picker asks again.
 */
export function clearMissingLocalModelSelections(isInstalled: (modelId: string) => boolean): void {
  const settings = useSettingsStore.getState() as unknown as Record<string, unknown>;
  const staleKeys: string[] = findStaleLocalModelKeys(
    Object.values(INFERENCE_SCOPES),
    settings,
    isInstalled
  );
  for (const key of staleKeys) {
    setStringSetting(key as keyof SettingsState, "");
  }
}

// Another window may have made this move first; the first one tells the user.
function moveSelection(storeKey: string, to: string): { alreadyMoved: boolean } {
  const alreadyMoved = isBrowser && localStorage.getItem(storeKey) === to;
  setStringSetting(storeKey as keyof SettingsState, to);
  return { alreadyMoved };
}

function retiredLocalLlm(modelId: string) {
  for (const provider of modelRegistryData.localProviders) {
    const retired = getRetiredModel("localProviders", provider.id, modelId);
    if (retired) return { retired, providerId: provider.id };
  }
  return undefined;
}

/**
 * Moves every local scope off a GGUF model the catalog retired: to its replacement when
 * that is on disk, otherwise to no selection, so the picker asks again.
 */
export async function reconcileRetiredLocalLlmSelections(installed?: Set<string>): Promise<void> {
  const state = useSettingsStore.getState() as unknown as Record<string, unknown>;
  const stale = Object.values(INFERENCE_SCOPES).flatMap(({ storeKeys }) => {
    const modelId = state[storeKeys.model] as string;
    const found = state[storeKeys.mode] === "local" ? retiredLocalLlm(modelId) : null;
    return found ? [{ storeKey: storeKeys.model, modelId, ...found }] : [];
  });
  if (stale.length === 0) return;
  const onDisk =
    installed ??
    new Set(
      ((await window.electronAPI?.modelGetAll?.()) ?? [])
        .filter((model) => model.isDownloaded)
        .map((model) => model.id)
    );
  for (const { storeKey, modelId, retired, providerId } of stale) {
    // The user may have picked another model while the disk was read.
    if ((useSettingsStore.getState() as unknown as Record<string, unknown>)[storeKey] !== modelId)
      continue;
    const to =
      offeredReplacement("localProviders", providerId, modelId, (id) => onDisk.has(id)) ?? "";
    const { alreadyMoved } = moveSelection(storeKey, to);
    logger.info("Repointed retired local model", { scope: storeKey, to }, "settings");
    if (alreadyMoved) continue;
    const toName = modelRegistryData.localProviders
      .flatMap((provider) => provider.models)
      .find((model) => model.id === to)?.name;
    queueRetiredModelSwitch({
      provider: "",
      from: retired.name,
      to: toName ?? to,
      messageKey: to ? "reasoning.localModelRetired" : "reasoning.localModelRetiredChooseAnother",
    });
  }
}

/** Reconciles every scope against the models actually on disk. */
export async function reconcileLocalModelSelections(): Promise<void> {
  if (!isBrowser || !window.electronAPI?.modelGetAll) return;

  const models = await window.electronAPI.modelGetAll();
  const installed = new Set(models.filter((model) => model.isDownloaded).map((model) => model.id));
  await reconcileRetiredLocalLlmSelections(installed);
  clearMissingLocalModelSelections((modelId) => installed.has(modelId));
}

const LOCAL_SPEECH_CONTEXTS = [
  ["useLocalWhisper", "localTranscriptionProvider", "whisperModel", "parakeetModel", "cohereModel"],
  [
    "meetingUseLocalWhisper",
    "meetingLocalTranscriptionProvider",
    "meetingWhisperModel",
    "meetingParakeetModel",
    "meetingCohereModel",
  ],
  [
    "uploadUseLocalWhisper",
    "uploadLocalTranscriptionProvider",
    "uploadWhisperModel",
    "uploadParakeetModel",
    "uploadCohereModel",
  ],
] as const;

/** Every saved local speech model, so cleaning up retired files spares one still selected. */
export function selectedLocalSpeechModelIds(): string[] {
  const state = useSettingsStore.getState() as unknown as Record<string, unknown>;
  const keys = [
    ...LOCAL_SPEECH_CONTEXTS.flatMap(([, , ...models]) => models),
    "fallbackWhisperModel",
  ];
  return [...new Set(keys.map((key) => state[key]).filter((id) => typeof id === "string"))];
}

// Retired local speech models already announced as kept, so a selection that stays on one
// is told once rather than at every launch.
const KEPT_RETIRED_SPEECH_KEY = "retiredSpeechModelsKeptNoticed";

// Which local speech models are on disk, retired ones included. Null when the disk can't be
// read, so a selection on a retired file that may still be there isn't moved off it for good.
async function downloadedSpeechModels(
  section: "whisperModels" | "parakeetModels",
  retiredIds: string[]
): Promise<Set<string> | null> {
  const api = isBrowser ? window.electronAPI : undefined;
  try {
    const whisper = section === "whisperModels";
    const [list, ...retired] = await Promise.all([
      whisper ? api?.listWhisperModels?.() : api?.listParakeetModels?.(),
      ...retiredIds.map((id) =>
        whisper ? api?.checkModelStatus?.(id) : api?.checkParakeetModelStatus?.(id)
      ),
    ]);
    return new Set(
      [...(list?.models ?? []), ...retired].flatMap((model) =>
        model?.downloaded ? [model.model] : []
      )
    );
  } catch {
    return null;
  }
}

// A policy that hasn't resolved yet judges nothing, so it can't steer a permanent move.
function isSpeechModelAllowed(modelId: string): boolean {
  const policyState = usePolicyStore.getState();
  return (
    !isPolicyActionAllowed(policyState) ||
    isLocalModelAllowedByPolicy(policyState, "transcription", modelId)
  );
}

/**
 * Moves saved Whisper and sherpa-onnx selections off a retired model (see
 * retiredLocalSpeechReplacement for the order); a retired file still on disk keeps running
 * unless its named replacement is downloaded too. Only a context using that engine tells the
 * user: a cloud user still stores the default Whisper model.
 */
export async function reconcileRetiredLocalSpeechSelections(): Promise<void> {
  const state = useSettingsStore.getState() as unknown as Record<string, unknown>;
  const contexts = LOCAL_SPEECH_CONTEXTS.flatMap(
    ([useLocal, provider, whisper, parakeet, cohere]) => {
      const inUse = (engine: string): boolean =>
        state[useLocal] === true && state[provider] === engine;
      return [
        { section: "whisperModels", storeKey: whisper, inUse: inUse("whisper") },
        { section: "parakeetModels", storeKey: parakeet, inUse: inUse("nvidia") },
        { section: "parakeetModels", storeKey: cohere, inUse: inUse("cohere") },
      ] as const;
    }
  );
  const stale = [
    ...contexts,
    { section: "whisperModels", storeKey: "fallbackWhisperModel", inUse: false } as const,
  ].flatMap((context) => {
    const from = state[context.storeKey] as string;
    const retired = from ? getRetiredModel(context.section, "", from) : undefined;
    return retired ? [{ ...context, from, retired }] : [];
  });
  if (stale.length === 0) return;

  const retiredIds = (section: string): string[] => [
    ...new Set(stale.filter((entry) => entry.section === section).map((entry) => entry.from)),
  ];
  const [whisperOnDisk, parakeetOnDisk] = await Promise.all([
    downloadedSpeechModels("whisperModels", retiredIds("whisperModels")),
    downloadedSpeechModels("parakeetModels", retiredIds("parakeetModels")),
  ]);
  let kept: string[] = [];
  try {
    kept = isBrowser ? JSON.parse(localStorage.getItem(KEPT_RETIRED_SPEECH_KEY) ?? "[]") : [];
  } catch {
    // Unreadable: announce again.
  }

  for (const { section, storeKey, inUse, from, retired } of stale) {
    // The user may have picked another model while the disk was read.
    if ((useSettingsStore.getState() as unknown as Record<string, unknown>)[storeKey] !== from)
      continue;
    const onDisk = section === "whisperModels" ? whisperOnDisk : parakeetOnDisk;
    if (!onDisk) continue;
    const to = retiredLocalSpeechReplacement(
      section,
      from,
      (id) => onDisk.has(id),
      isSpeechModelAllowed
    );
    if (!to) {
      const keptKey = `${section}:${from}`;
      if (!inUse || !onDisk.has(from) || kept.includes(keptKey)) continue;
      kept = [...kept, keptKey];
      if (isBrowser) localStorage.setItem(KEPT_RETIRED_SPEECH_KEY, JSON.stringify(kept));
      queueRetiredModelSwitch({
        provider: "",
        from: retired.name,
        to: "",
        messageKey: "reasoning.localModelRetiredKept",
      });
      continue;
    }
    const { alreadyMoved } = moveSelection(storeKey, to);
    logger.info("Repointed retired local speech model", { scope: storeKey, from, to }, "settings");
    if (!inUse || alreadyMoved) continue;
    queueRetiredModelSwitch({
      provider: "",
      from: retired.name,
      to: modelRegistryData[section][to]?.name ?? to,
      messageKey: "reasoning.localModelRetired",
    });
  }
}

/**
 * Repoints every scope still selecting a model the catalog has retired at its
 * replacement (or the provider's default), and tells the user; otherwise every request
 * fails with an error they can't act on. A cloud model that belongs to another provider
 * is repointed to this provider's default, with its own notice. While a catalog is
 * pending (isAwaitingCatalog), an ID no catalog knows is left alone instead: it may be
 * one of that catalog's additions. An enterprise scope only follows a named replacement,
 * since its other IDs are deployment names. Custom, OpenRouter and Tinfoil ids are
 * skipped: they're free-form or reconciled from the live catalog in tinfoilModels.ts.
 */
export function reconcileRetiredCloudModelSelections(): void {
  const state = useSettingsStore.getState() as unknown as Record<string, unknown>;
  const repoint = (
    section: "cloudProviders" | "enterpriseProviders" | "transcriptionProviders",
    storeKey: string,
    provider: string,
    from: string,
    to: string,
    announce: boolean,
    storedTo = to
  ) => {
    const { alreadyMoved } = moveSelection(storeKey, storedTo);
    logger.info(
      "Repointed retired model selection",
      { scope: storeKey, from, to: storedTo },
      "settings"
    );
    if (!announce || alreadyMoved) return;
    const retired = getRetiredModel(section, provider, from);
    const providerDef = modelRegistryData[section].find((p) => p.id === provider);
    queueRetiredModelSwitch({
      provider,
      providerName: providerDef?.name ?? provider,
      from: retired?.name ?? from,
      to: providerDef?.models.find((model) => model.id === to)?.name ?? to,
      ...(retired ? {} : { messageKey: "reasoning.modelUnavailableSwitched" }),
    });
  };
  const cloudProviders = getCloudModelProviders();
  for (const scope of Object.values(INFERENCE_SCOPES)) {
    const mode = state[scope.storeKeys.mode];
    const provider = state[scope.storeKeys.provider] as string;
    const model = state[scope.storeKeys.model] as string;
    if (!provider || !model) continue;
    if (mode === "enterprise") {
      const offered = modelRegistryData.enterpriseProviders.find((p) => p.id === provider)?.models;
      // Bedrock stores profile IDs for the user's region; the catalog lists us. ones.
      const bedrock = provider === "bedrock";
      const catalogId = bedrock ? adjustBedrockModelForRegion(model, "us-east-1") : model;
      const named = offeredReplacement("enterpriseProviders", provider, catalogId, (id) =>
        Boolean(offered?.some((m) => m.id === id))
      );
      if (named)
        repoint(
          "enterpriseProviders",
          scope.storeKeys.model,
          provider,
          catalogId,
          named,
          true,
          bedrock ? adjustBedrockModelForRegion(named, state.bedrockRegion as string) : named
        );
      continue;
    }
    if (!usesCloudModelCatalog(mode) || provider === "tinfoil") continue;
    const providerDef = cloudProviders.find((p) => p.id === provider);
    if (!providerDef || reasoningModelBelongsToProvider(provider, model)) continue;
    const replacement =
      retiredReplacement("cloudProviders", provider, model, cloudProviders) ??
      (isAwaitingLlmCatalog(model) ? null : pickDefaultModelId(providerDef));
    // An OpenWhispr Cloud scope only stores this pair and never sends it, so moving it
    // is not news to its user.
    if (replacement)
      repoint(
        "cloudProviders",
        scope.storeKeys.model,
        provider,
        model,
        replacement,
        mode === "providers"
      );
  }
  for (const keys of TRANSCRIPTION_CONTEXT_KEYS) {
    if (state[keys.mode] !== "providers") continue;
    const provider = state[keys.provider] as string;
    const model = state[keys.model] as string;
    if (!provider || !model || !getRetiredModel("transcriptionProviders", provider, model))
      continue;
    // Each context offers its own models (meetings stream), so the move stays within them,
    // as the policy repair does.
    const replacement =
      offeredReplacement("transcriptionProviders", provider, model, (id) =>
        transcriptionModelBelongsToProvider(provider, id, keys.context)
      ) ?? defaultTranscriptionModel(provider, keys.context);
    if (replacement)
      repoint("transcriptionProviders", keys.model, provider, model, replacement, true);
  }
}

export function getEffectiveCleanupModel() {
  const state = getSettings();
  if (selectIsCloudCleanupMode(state)) {
    return "";
  }
  return selectResolvedLLMConfig(state, "dictationCleanup").model;
}

export function isCloudCleanupMode() {
  return selectIsCloudCleanupMode(getSettings());
}

export function isCloudDictationAgentMode() {
  return selectIsCloudDictationAgentMode(getSettings());
}

export function isCloudTranslationMode() {
  return selectIsCloudTranslationMode(getSettings());
}

// --- Initialization ---

// One-time migration: scope custom keys lived in plaintext localStorage before
// moving to the OS secure store. Prefer the secure value; otherwise push the
// legacy plaintext copy into the secure store — the stale-secret sweep in
// initializeSettings then strips it from localStorage unless that write failed.
async function migrateScopeCustomKeys(
  entries: ReadonlyArray<[keyof SettingsState & string, string | null | undefined, string]>,
  owns: (key: string) => boolean,
  ownsLocal: (key: string) => boolean,
  getSecretVersion: (key: string) => number,
  migratedSecretMaxVersions: Map<string, number>,
  unmigrated: Set<string>
): Promise<Partial<SettingsState>> {
  const updates: Record<string, string> = {};
  for (const [storeKey, secureValue, saverName] of entries) {
    if (!owns(storeKey)) continue;
    let value = secureValue || "";
    let migratedMaxVersion: number | undefined;
    if (!value) {
      const legacy = localStorage.getItem(storeKey)?.trim() || "";
      if (legacy) {
        value = legacy;
        const versionBefore = getSecretVersion(storeKey);
        const save = window.electronAPI?.[saverName as keyof typeof window.electronAPI] as
          | ((key: string) => Promise<{ success?: boolean; code?: string; version?: number }>)
          | undefined;
        try {
          const result = await save?.(legacy);
          if (!result?.success) unmigrated.add(storeKey);
          const published = result?.success === true || result?.code === "SECRET_PERSIST_FAILED";
          // Our own migration save emits a single secret-key-changed broadcast before
          // the IPC invoke resolves; retain ownership of that migrated value unless a
          // local edit or a newer external broadcast superseded it.
          const publishedVersion =
            typeof result?.version === "number" ? result.version : versionBefore + 1;
          if (published && ownsLocal(storeKey) && getSecretVersion(storeKey) <= publishedVersion) {
            migratedMaxVersion = publishedVersion;
          }
        } catch {
          unmigrated.add(storeKey);
        }
      }
    }
    if (migratedMaxVersion !== undefined) {
      migratedSecretMaxVersions.set(storeKey, migratedMaxVersion);
      updates[storeKey] = value;
    } else if (owns(storeKey)) {
      updates[storeKey] = value;
    }
  }
  return updates as Partial<SettingsState>;
}

let hasInitialized = false;

// Subscribe before reading either provider. A broadcast or a completed
// connect during hydration replaces the array and wins over the initial read.
async function initializeCalendarAccounts(): Promise<void> {
  const api = window.electronAPI;
  const { gcalAccounts, mcalAccounts, setGcalAccounts, setMcalAccounts } =
    useSettingsStore.getState();
  api?.onGcalConnectionChanged?.((data: { accounts?: CalendarAccount[] }) => {
    if (Array.isArray(data?.accounts)) setGcalAccounts(data.accounts);
  });
  api?.onMcalConnectionChanged?.((data: { accounts?: MicrosoftCalendarAccount[] }) => {
    if (Array.isArray(data?.accounts)) setMcalAccounts(data.accounts);
  });

  async function hydrate<T>(
    provider: string,
    read: (() => Promise<{ accounts: T[]; failed?: boolean }>) | undefined,
    unchanged: () => boolean,
    apply: (accounts: T[]) => void
  ) {
    try {
      const status = await read?.();
      if (status && !status.failed && Array.isArray(status.accounts) && unchanged()) {
        apply(status.accounts);
      }
    } catch (err) {
      logger.warn(
        `Failed to hydrate ${provider} Calendar accounts`,
        { error: (err as Error).message },
        "settings"
      );
    }
  }
  await Promise.all([
    hydrate(
      "Google",
      api?.gcalGetConnectionStatus,
      () => useSettingsStore.getState().gcalAccounts === gcalAccounts,
      setGcalAccounts
    ),
    hydrate(
      "Microsoft",
      api?.mcalGetConnectionStatus,
      () => useSettingsStore.getState().mcalAccounts === mcalAccounts,
      setMcalAccounts
    ),
  ]);
}

export async function initializeSettings(): Promise<void> {
  if (hasInitialized) return;
  hasInitialized = true;

  if (!isBrowser) return;

  localStorage.removeItem("gcalAccounts");
  localStorage.removeItem("mcalAccounts");
  const calendarAccounts = initializeCalendarAccounts();

  const state = useSettingsStore.getState();
  const secretVersions: Record<string, number> = {};
  let disposed = false;
  const disposeSecrets = window.electronAPI?.onSecretKeyChanged?.((metadata) => {
    if (!metadata || typeof metadata.key !== "string") return;
    const { key, version } = metadata;
    if (
      !Object.hasOwn(secretGetters, key) ||
      !Number.isSafeInteger(version) ||
      version <= (secretVersions[key] ?? 0)
    )
      return;
    secretVersions[key] = version;
    const ownership = secretWriteVersions[key];
    const get = window.electronAPI?.[secretGetters[key]] as
      (() => Promise<string | null>) | undefined;
    const publication = secretSaveRequests[key];
    // Metadata can recover a failed local publication. Wait for an in-flight
    // write, but let the owned authoritative read replace a settled failure.
    void (publication ?? Promise.resolve())
      .then(() => get?.())
      .then((value) => {
        if (
          disposed ||
          secretVersions[key] !== version ||
          secretWriteVersions[key] !== ownership ||
          (value !== null && typeof value !== "string")
        )
          return;
        const normalized = value ?? "";
        if (secretSaveRequests[key] === publication) delete secretSaveRequests[key];
        let changed = false;
        useSettingsStore.setState((state) => {
          if (key === "selfHostedSttHeaders") {
            const next = reconcileSelfHostedSttHeaders(state.selfHostedSttHeaders, normalized);
            changed =
              serializeSelfHostedSttHeaders(state.selfHostedSttHeaders) !==
              serializeSelfHostedSttHeaders(next);
            return { [key]: next };
          }
          changed = state[key as keyof SettingsState] !== normalized;
          return changed ? { [key]: normalized } : {};
        });
        if (changed) {
          invalidateApiKeyCaches(key === "tinfoilApiKey" ? "tinfoil" : undefined);
        }
      })
      .catch(() => {
        logger.warn("Failed to refresh changed credential", { key }, "settings");
      });
  });
  window.addEventListener(
    "beforeunload",
    () => {
      disposed = true;
      disposeSecrets?.();
    },
    { once: true }
  );

  // Sync remaining Zustand preferences when another window writes to localStorage.
  // Register before any startup await so edits made in another window during
  // hydration (such as creating or binding a transform) are never missed.
  window.addEventListener("storage", (event) => {
    // Another window switched or cleared the workspace: the persisted hints
    // belong to the old one now. A removed hints key (another window's quota
    // fallback) empties them too, before removals are skipped below.
    if (
      event.storageArea === localStorage &&
      (event.key === ACTIVE_WORKSPACE_STORAGE_KEY ||
        (event.key === SHARED_HINTS_KEY && event.newValue === null))
    ) {
      useSettingsStore.setState({ sharedDictionaryHints: readPersistedSharedHints() });
      return;
    }
    if (
      event.storageArea === localStorage &&
      event.key === "customTransforms" &&
      event.newValue === null
    ) {
      useSettingsStore.setState({ customTransforms: createDefaultTransforms() });
      return;
    }
    if (
      event.storageArea === localStorage &&
      event.key === "transformHotkeys" &&
      event.newValue === null
    ) {
      useSettingsStore.setState({ transformHotkeys: {} });
      return;
    }
    if (
      event.storageArea === localStorage &&
      event.newValue === null &&
      (event.key === "annotateTargetByContext" || event.key === "annotateLastTargetId")
    ) {
      useSettingsStore.setState(
        event.key === "annotateTargetByContext"
          ? { annotateTargetByContext: {} }
          : { annotateLastTargetId: "" }
      );
      return;
    }
    if (
      event.storageArea === localStorage &&
      event.key === "appDictationRules" &&
      event.newValue === null
    ) {
      useSettingsStore.setState({ appDictationRules: [] });
      return;
    }
    if (
      !event.key ||
      event.key === "agentName" ||
      event.storageArea !== localStorage ||
      event.newValue === null
    )
      return;

    const { key, newValue } = event;
    if (key === "gcalAccounts" || key === "mcalAccounts" || key === "uiLanguage") return;

    if (key.startsWith("customPrompt.")) {
      const kind = key.slice("customPrompt.".length) as PromptKind;
      if (!PROMPT_KIND_LIST.includes(kind)) return;
      useSettingsStore.setState((s) => ({
        customPrompts: { ...s.customPrompts, [kind]: newValue },
      }));
      return;
    }

    if (key === "customTransforms") {
      try {
        useSettingsStore.setState({
          customTransforms: normalizeCustomTransforms(JSON.parse(newValue)),
        });
      } catch {
        // Ignore corrupt cross-window payload rather than wiping transforms.
      }
      return;
    }

    if (key === "transformHotkeys") {
      try {
        useSettingsStore.setState({
          transformHotkeys: normalizeTransformHotkeys(JSON.parse(newValue)),
        });
      } catch {
        useSettingsStore.setState({ transformHotkeys: {} });
      }
      return;
    }

    const latest = useSettingsStore.getState();
    if (
      !(key in latest) ||
      typeof (latest as unknown as Record<string, unknown>)[key] === "function"
    )
      return;

    let value: unknown;
    if (BOOLEAN_SETTINGS.has(key)) {
      value = newValue === "true";
    } else if (key === "meetingDetectionIgnoredApps") {
      value = parseIgnoredApps(newValue);
    } else if (key === "annotateTargetByContext") {
      value = parseAnnotateTargetByContext(newValue);
    } else if (key === "annotateCropMode") {
      value = newValue === "region" ? "region" : "full";
    } else if (ARRAY_SETTINGS.has(key)) {
      try {
        const parsed = JSON.parse(newValue);
        value = Array.isArray(parsed) ? parsed : [];
      } catch {
        value = [];
      }
    } else if (key === SHARED_HINTS_KEY) {
      value = parseSharedHints(newValue, localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY));
    } else if (NUMERIC_SETTINGS.has(key)) {
      const trimmed = typeof newValue === "string" ? newValue.trim() : "";
      const parsed = trimmed === "" ? Number.NaN : Number(trimmed);
      if (Number.isNaN(parsed)) {
        value =
          key === "audioRetentionDays" || key === "annotateCaptureRetentionDays"
            ? 30
            : (latest as unknown as Record<string, unknown>)[key];
      } else if (key === "audioRetentionDays") {
        value = Math.round(parsed);
      } else if (key === "annotateCaptureRetentionDays") {
        value = snapAnnotateRetention(parsed);
      } else if (key === "micWarmHoldSeconds") {
        // Same whitelist as the setter — a hand-edited localStorage value
        // synced from another window must not exceed the offered durations.
        value = snapMicWarmHold(parsed);
      } else if (key === "meetingMicChannel") {
        value = snapMeetingMicChannel(parsed);
      } else if (
        key === "uploadRemoteTranscriptionChunkSeconds" ||
        key === "uploadCustomTranscriptionChunkSeconds"
      ) {
        value = clampUploadChunkSeconds(parsed);
      } else {
        value = parsed;
      }
    } else if (key === "sarvamMode" || key === "meetingSarvamMode" || key === "uploadSarvamMode") {
      value = resolveSarvamMode(newValue);
    } else if (key === "geminiTranscriptionMode") {
      value = resolveGeminiTranscriptionMode(newValue);
    } else if (key === "emailDraftTarget") {
      value = normalizeEmailDraftTarget(newValue);
    } else if (key === "voiceCallVoice") {
      value = normalizeVoiceCallVoice(newValue);
    } else if (key === "voiceCallSpeed") {
      value = normalizeVoiceCallSpeed(newValue);
    } else if (key === "voiceCallLanguage") {
      value = normalizeVoiceCallLanguage(newValue);
    } else if (key === "toneStyles") {
      value = normalizeToneStyles(newValue);
    } else if (key === "appDictationRules") {
      value = normalizeAppRules(newValue);
    } else if (key === "englishVariantPreference") {
      value = normalizeEnglishVariantPreference(newValue);
    } else {
      value = newValue;
    }

    useSettingsStore.setState({ [key]: value });
  });
  const hydrationVersions = { ...secretWriteVersions };
  const ownsLocalSecret = (key: string) => secretWriteVersions[key] === hydrationVersions[key];
  const ownsSecret = (key: string) => ownsLocalSecret(key) && secretVersions[key] === undefined;

  if (window.electronAPI) {
    // Preferences are already in localStorage; do not wait for secret or provider hydration.
    try {
      await window.electronAPI.syncNotificationPreferences?.({
        notificationsEnabled: state.notificationsEnabled,
        notifyMeetingDetection: state.notifyMeetingDetection,
        notifyCalendarReminders: state.notifyCalendarReminders,
        meetingProcessDetection: state.meetingProcessDetection,
        meetingDetectionIgnoredApps: state.meetingDetectionIgnoredApps,
      });
    } catch (err) {
      logger.warn(
        "Failed to sync notification preferences on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Main starts every launch with no hints; prime it with the persisted ones.
    sendSharedHintsToMain(useSettingsStore.getState());

    try {
      const [
        openai,
        anthropic,
        gemini,
        groq,
        xai,
        mistral,
        sarvam,
        openrouter,
        cortiClientId,
        cortiClientSecret,
        cortiApiKey,
        tinfoil,
        selfHostedSttHeaders,
        customTx,
        customRx,
        noteFormattingCustom,
        translationCustom,
        dictationAgentCustom,
        dictationAgentVisionCustom,
        chatAgentCustom,
        bedrockAccessKeyId,
        bedrockSecretAccessKey,
        bedrockSessionToken,
        azureApiKey,
        vertexApiKey,
        deepgram,
        assemblyai,
        zoomScribe,
        elevenlabs,
        cohere,
      ] = await Promise.all([
        window.electronAPI.getOpenAIKey?.(),
        window.electronAPI.getAnthropicKey?.(),
        window.electronAPI.getGeminiKey?.(),
        window.electronAPI.getGroqKey?.(),
        window.electronAPI.getXaiKey?.(),
        window.electronAPI.getMistralKey?.(),
        window.electronAPI.getSarvamKey?.(),
        window.electronAPI.getOpenrouterKey?.(),
        window.electronAPI.getCortiClientId?.(),
        window.electronAPI.getCortiClientSecret?.(),
        window.electronAPI.getCortiKey?.(),
        window.electronAPI.getTinfoilKey?.(),
        window.electronAPI.getSelfHostedSttHeaders?.(),
        window.electronAPI.getCustomTranscriptionKey?.(),
        window.electronAPI.getCleanupCustomKey?.(),
        window.electronAPI.getNoteFormattingCustomKey?.(),
        window.electronAPI.getTranslationCustomKey?.(),
        window.electronAPI.getDictationAgentCustomKey?.(),
        window.electronAPI.getDictationAgentVisionCustomKey?.(),
        window.electronAPI.getChatAgentCustomKey?.(),
        window.electronAPI.getBedrockAccessKeyId?.(),
        window.electronAPI.getBedrockSecretAccessKey?.(),
        window.electronAPI.getBedrockSessionToken?.(),
        window.electronAPI.getAzureApiKey?.(),
        window.electronAPI.getVertexApiKey?.(),
        window.electronAPI.getDeepgramKey?.(),
        window.electronAPI.getAssemblyAIKey?.(),
        window.electronAPI.getZoomScribeKey?.(),
        window.electronAPI.getElevenlabsKey?.(),
        window.electronAPI.getCohereKey?.(),
      ]);

      const unmigratedKeys = new Set<string>();
      const migratedSecretMaxVersions = new Map<string, number>();
      const hydratedSecrets = {
        openaiApiKey: openai || "",
        anthropicApiKey: anthropic || "",
        geminiApiKey: gemini || "",
        groqApiKey: groq || "",
        xaiApiKey: xai || "",
        mistralApiKey: mistral || "",
        sarvamApiKey: sarvam || "",
        openrouterApiKey: openrouter || "",
        cortiClientId: cortiClientId || "",
        cortiClientSecret: cortiClientSecret || "",
        cortiApiKey: cortiApiKey || "",
        tinfoilApiKey: tinfoil || "",
        selfHostedSttHeaders: parseSelfHostedSttHeaders(selfHostedSttHeaders),
        customTranscriptionApiKey: customTx || "",
        cleanupCustomApiKey: customRx || "",
        bedrockAccessKeyId: bedrockAccessKeyId || "",
        ...(await migrateScopeCustomKeys(
          [
            ["noteFormattingCustomApiKey", noteFormattingCustom, "saveNoteFormattingCustomKey"],
            ["translationCustomApiKey", translationCustom, "saveTranslationCustomKey"],
            ["dictationAgentCustomApiKey", dictationAgentCustom, "saveDictationAgentCustomKey"],
            [
              "dictationAgentVisionCustomApiKey",
              dictationAgentVisionCustom,
              "saveDictationAgentVisionCustomKey",
            ],
            ["chatAgentCustomApiKey", chatAgentCustom, "saveChatAgentCustomKey"],
          ],
          ownsSecret,
          ownsLocalSecret,
          (key) => secretVersions[key] ?? 0,
          migratedSecretMaxVersions,
          unmigratedKeys
        )),
        bedrockSecretAccessKey: bedrockSecretAccessKey || "",
        bedrockSessionToken: bedrockSessionToken || "",
        azureApiKey: azureApiKey || "",
        vertexApiKey: vertexApiKey || "",
        deepgramApiKey: deepgram || "",
        assemblyaiApiKey: assemblyai || "",
        zoomScribeApiKey: zoomScribe || "",
        elevenlabsApiKey: elevenlabs || "",
        cohereApiKey: cohere || "",
      };
      const canApplyHydratedSecret = (key: string) => {
        if (ownsSecret(key)) return true;
        const migratedMaxVersion = migratedSecretMaxVersions.get(key);
        return (
          migratedMaxVersion !== undefined &&
          ownsLocalSecret(key) &&
          (secretVersions[key] ?? 0) <= migratedMaxVersion
        );
      };
      useSettingsStore.setState(
        Object.fromEntries(
          Object.entries(hydratedSecrets).filter(([key]) => canApplyHydratedSecret(key))
        )
      );

      if (localStorage.getItem("_dictationAgentSeeded") === "key-pending") {
        const { chatAgentCustomApiKey, dictationAgentCustomApiKey, setDictationAgentCustomApiKey } =
          useSettingsStore.getState();
        const chatHydrated =
          !unmigratedKeys.has("chatAgentCustomApiKey") &&
          canApplyHydratedSecret("chatAgentCustomApiKey");
        if (chatHydrated) {
          if (
            chatAgentCustomApiKey &&
            !dictationAgentCustomApiKey &&
            ownsSecret("dictationAgentCustomApiKey")
          ) {
            setDictationAgentCustomApiKey(chatAgentCustomApiKey);
            const seedRequest = secretSaveRequests["dictationAgentCustomApiKey"];
            if (!seedRequest || (await seedRequest).persisted) {
              localStorage.setItem("_dictationAgentSeeded", "1");
            }
          } else {
            localStorage.setItem("_dictationAgentSeeded", "1");
          }
        }
      }

      if (!localStorage.getItem("enterpriseSetupMode")) {
        // One-time migration. "Managed by default" is meant to equip employees who never chose a
        // provider — not to move someone who deliberately set up local, self-hosted, BYOK, or
        // enterprise inference. Anyone with an existing choice starts on "manual" and opts in.
        const hasChosenProvider =
          Object.values(INFERENCE_SCOPES).some((scope) => {
            const stored = localStorage.getItem(scope.storeKeys.mode as string);
            return Boolean(stored) && stored !== "openwhispr";
          }) ||
          Boolean(
            useSettingsStore.getState().bedrockProfile.trim() ||
            (bedrockAccessKeyId && bedrockSecretAccessKey) ||
            azureApiKey
          );
        const enterpriseSetupMode: EnterpriseSetupMode = hasChosenProvider ? "manual" : "auto";
        localStorage.setItem("enterpriseSetupMode", enterpriseSetupMode);
        useSettingsStore.setState({ enterpriseSetupMode });
      }

      for (const key of STALE_SECRET_LOCALSTORAGE_KEYS) {
        if (!unmigratedKeys.has(key)) localStorage.removeItem(key);
      }
      // Latch for the one-time semantic reindex that no longer exists (#2143).
      localStorage.removeItem("semanticReindexVersion");

      // Users who configured OpenRouter through the Custom tab keep their key
      // in the shared custom slot — seed the dedicated slot from it once.
      const hydrated = useSettingsStore.getState();
      if (
        ownsSecret("openrouterApiKey") &&
        ownsSecret("cleanupCustomApiKey") &&
        !hydrated.openrouterApiKey &&
        hydrated.cleanupCustomApiKey
      ) {
        const usesOpenRouterViaCustom = (Object.keys(INFERENCE_SCOPES) as InferenceScope[]).some(
          (scope) => {
            const cfg = selectResolvedLLMConfig(hydrated, scope);
            return cfg.provider === "custom" && (cfg.cloudBaseUrl || "").includes("openrouter.ai");
          }
        );
        if (usesOpenRouterViaCustom) {
          hydrated.setOpenrouterApiKey(hydrated.cleanupCustomApiKey);
        }
      }
    } catch (err) {
      logger.warn(
        "Failed to hydrate secrets from main process",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Sync dictation key from main process.
    // localStorage holds the user's preferred hotkey. Only populate from .env
    // when localStorage is empty (fresh install / cleared data).
    try {
      if (!state.dictationKey) {
        const envKey = await window.electronAPI.getDictationKey?.();
        if (envKey) {
          createStringSetter("dictationKey")(envKey);
        }
      }
    } catch (err) {
      logger.warn(
        "Failed to sync dictation key on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Sync voice agent hotkey from main process
    try {
      const envKey = await window.electronAPI.getVoiceAgentKey?.();
      if (envKey && envKey !== state.voiceAgentKey) {
        createStringSetter("voiceAgentKey")(envKey);
      }
    } catch (err) {
      logger.warn(
        "Failed to sync voice agent hotkey on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Sync translation hotkey from main process
    try {
      const envKey = await window.electronAPI.getTranslationKey?.();
      if (envKey && envKey !== state.translationKey) {
        createStringSetter("translationKey")(envKey);
      }
    } catch (err) {
      logger.warn(
        "Failed to sync translation hotkey on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Sync annotate hotkey from main process
    try {
      const envKey = await window.electronAPI.getAnnotateKey?.();
      if (envKey) {
        if (envKey !== state.annotateKey) createStringSetter("annotateKey")(envKey);
        // Main registers the hotkey from the saved key alone, so a saved key
        // means the feature is on.
        if (!state.annotateEnabled) createBooleanSetter("annotateEnabled")(true);
      } else if (typeof envKey === "string" && state.annotateKey) {
        createStringSetter("annotateKey")("");
      }
    } catch (err) {
      logger.warn(
        "Failed to sync annotate hotkey on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Sync transform hotkeys from main process and prune any orphaned custom transform bindings
    try {
      const envTransformHotkeys = await window.electronAPI.getTransformHotkeys?.();
      if (envTransformHotkeys && typeof envTransformHotkeys === "object") {
        // Re-read persisted transforms directly so another window's newly created
        // transform is never mistaken for an orphan and pruned from main.
        const persistedRaw = isBrowser ? localStorage.getItem("customTransforms") : null;
        let latestTransforms = useSettingsStore.getState().customTransforms;
        if (persistedRaw !== null) {
          try {
            latestTransforms = normalizeCustomTransforms(JSON.parse(persistedRaw));
          } catch {
            // Keep current in-memory transforms on corrupt payload.
          }
        }
        const i18nMod = await import("../i18n").catch(() => null);
        const translate = i18nMod?.default?.t?.bind(i18nMod.default);
        const currentState = useSettingsStore.getState();
        const normalized = normalizeTransformHotkeys(envTransformHotkeys) as Record<string, string>;
        const kept: Record<string, string> = {};
        for (const [id, key] of Object.entries(normalized)) {
          const item = latestTransforms.find((entry) => entry.id === id);
          if (item) {
            kept[id] = key;
            // Main restores the key without its name, which conflict messages use; an
            // unchanged built-in is the one name main has itself.
            if (item.presetId !== id) {
              const displayName = translate
                ? getTransformDisplayName(id, latestTransforms, translate)
                : item.name;
              void window.electronAPI.updateTransformHotkey?.(id, key, displayName, {
                labelOnly: true,
              });
            }
          } else {
            void window.electronAPI.updateTransformHotkey?.(id, "");
          }
        }
        const currentJson = JSON.stringify(currentState.transformHotkeys);
        const nextJson = JSON.stringify(kept);
        if (nextJson !== currentJson) {
          if (isBrowser) localStorage.setItem("transformHotkeys", nextJson);
          useSettingsStore.setState({ transformHotkeys: kept });
        }
      }
    } catch (err) {
      logger.warn(
        "Failed to sync transform hotkeys on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    const migratedLang = isBrowser ? localStorage.getItem("preferredLanguage") : null;
    if (migratedLang && migratedLang !== state.preferredLanguage) {
      useSettingsStore.setState({ preferredLanguage: migratedLang });
    }

    // Sync dictionary from SQLite <-> localStorage.
    // Prefer SQLite whenever it has entries (same policy as snippets). A stale
    // cache used to win when both sides were non-empty; ensureAgentNameInDictionary
    // then wrote that cache through setDictionary and wiped newer DB words (#1295).
    let dictionarySyncSucceeded = !window.electronAPI?.getDictionary;
    try {
      if (window.electronAPI.getDictionary) {
        const currentDictionary = useSettingsStore.getState().customDictionary;
        const dbWords = await window.electronAPI.getDictionary();
        const decision = chooseDictionaryStartupAction(dbWords, currentDictionary);
        // A cache SQLite can't match may be another account's list, so main
        // writes it only into a database that has never held a dictionary.
        // SQLite is read again after the seed, as for snippets: whether this
        // window's seed or another's landed, the cache takes what was stored.
        if (decision.action === "push-local-to-db") {
          await window.electronAPI.seedDictionary?.(decision.words);
        }
        if (decision.action !== "noop") {
          const storedWords =
            decision.action === "push-local-to-db"
              ? await window.electronAPI.getDictionary()
              : dbWords;
          if (isBrowser) localStorage.setItem("customDictionary", JSON.stringify(storedWords));
          useSettingsStore.setState({ customDictionary: storedWords });
        }
        dictionarySyncSucceeded = true;
      }
    } catch (err) {
      logger.warn(
        "Failed to sync dictionary on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Sync snippets from SQLite <-> localStorage
    try {
      if (window.electronAPI.getSnippets) {
        const currentSnippets = useSettingsStore.getState().snippets;
        const dbSnippets = await window.electronAPI.getSnippets();
        if (dbSnippets.length === 0 && currentSnippets.length > 0) {
          // As with the dictionary: only into a database that has never held any.
          await window.electronAPI.seedSnippets?.(currentSnippets);
          const normalizedSnippets = await window.electronAPI.getSnippets();
          if (isBrowser) localStorage.setItem("snippets", JSON.stringify(normalizedSnippets));
          useSettingsStore.setState({ snippets: normalizedSnippets });
        } else if (dbSnippets.length > 0) {
          if (isBrowser) localStorage.setItem("snippets", JSON.stringify(dbSnippets));
          useSettingsStore.setState({ snippets: dbSnippets });
        }
      }
    } catch (err) {
      logger.warn(
        "Failed to sync snippets on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    try {
      await window.electronAPI.setAutoUpdatesEnabled?.(
        useSettingsStore.getState().autoUpdatesEnabled
      );
    } catch (err) {
      logger.warn(
        "Failed to sync automatic updates preference on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // The main-process DB is the source of truth for the Apple Calendar connection
    try {
      const status = await window.electronAPI.acalGetConnectionStatus?.();
      if (status) {
        useSettingsStore.getState().setAppleCalendarConnected(status.connected);
      }
    } catch (err) {
      logger.warn(
        "Failed to hydrate Apple Calendar connection status",
        { error: (err as Error).message },
        "settings"
      );
    }

    await calendarAccounts;

    try {
      const currentState = useSettingsStore.getState();
      await window.electronAPI.gcalSetPrimaryOnly?.(currentState.gcalPrimaryOnly);
    } catch (err) {
      logger.warn(
        "Failed to sync gcal primary-only on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    try {
      const currentState = useSettingsStore.getState();
      await window.electronAPI.mcalSetPrimaryOnly?.(currentState.mcalPrimaryOnly);
    } catch (err) {
      logger.warn(
        "Failed to sync mcal primary-only on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    try {
      const currentState = useSettingsStore.getState();
      await window.electronAPI.setSpeakerDiarizationEnabled?.(
        currentState.speakerDiarizationEnabled
      );
    } catch (err) {
      logger.warn(
        "Failed to sync speaker diarization preference on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    try {
      const currentState = useSettingsStore.getState();
      await window.electronAPI.setWhisperVadConfig?.({
        dictationSileroEnabled: currentState.dictationSileroEnabled,
        noteRecordingSileroEnabled: currentState.noteRecordingSileroEnabled,
        meetingSileroEnabled: currentState.meetingSileroEnabled,
        threshold: currentState.whisperVadThreshold,
        minSpeechDurationMs: currentState.whisperVadMinSpeechDurationMs,
        minSilenceDurationMs: currentState.whisperVadMinSilenceDurationMs,
        maxSpeechDurationS: currentState.whisperVadMaxSpeechDurationS,
        speechPadMs: currentState.whisperVadSpeechPadMs,
        samplesOverlap: currentState.whisperVadSamplesOverlap,
      });
    } catch (err) {
      logger.warn(
        "Failed to sync whisper VAD config on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    const moveRetiredSpeech = (): void => {
      reconcileRetiredLocalSpeechSelections().catch((err: Error) =>
        logger.warn("Failed to move retired speech models", { error: err.message }, "settings")
      );
    };
    reconcileRetiredCloudModelSelections();
    moveRetiredSpeech();
    // A publication that retires a model mid-session moves its selections at once.
    subscribeRegistry(() => {
      reconcileRetiredCloudModelSelections();
      moveRetiredSpeech();
      reconcileRetiredLocalLlmSelections().catch((err: Error) =>
        logger.warn("Failed to move retired local models", { error: err.message }, "settings")
      );
    });

    try {
      await reconcileLocalModelSelections();
    } catch (err) {
      logger.warn(
        "Failed to reconcile local model selections on startup",
        { error: (err as Error).message },
        "settings"
      );
    }

    // Only after a successful DB↔cache reconcile. If the read failed, the cache
    // may still be stale — writing it via setCustomDictionary would wipe SQLite.
    if (dictionarySyncSucceeded) {
      ensureAgentNameInDictionary();
    }
  }

  void window.electronAPI
    ?.getDatabaseAccountScope?.()
    .then((scope) => {
      if (listsAccountId === undefined) listsAccountId = scope.accountId;
      if (listsVisibleAccountId === undefined) listsVisibleAccountId = scope.visibleAccountId;
    })
    .catch((error) => {
      logger.warn(
        "Failed to read the lists' account scope",
        { error: (error as Error).message },
        "settings"
      );
    });
  window.electronAPI?.onDatabaseAccountScopeChanged?.((scope) => {
    // Which agent a site or app last went to is the previous account's.
    if (listsAccountId !== undefined && scope.accountId !== listsAccountId) {
      localStorage.removeItem("annotateTargetByContext");
      localStorage.removeItem("annotateLastTargetId");
      useSettingsStore.setState({ annotateTargetByContext: {}, annotateLastTargetId: "" });
    }
    listsAccountId = scope.accountId;
    noteListsVisibleAccount(scope.visibleAccountId);
  });

  // Active hotkey updates from backend — display state, never persisted.
  window.electronAPI?.onDictationKeyActive?.((key: string) => {
    useSettingsStore.setState({ activeDictationKey: key });
  });

  // Sync settings pushed from main process (e.g., hotkey changed in control panel)
  window.electronAPI?.onSettingUpdated?.((data) => {
    if (data.key === "uiLanguage") return;
    const state = useSettingsStore.getState();
    if (
      data.key in state &&
      typeof (state as unknown as Record<string, unknown>)[data.key] !== "function"
    ) {
      if (data.persist !== false) {
        localStorage.setItem(
          data.key,
          typeof data.value === "string" ? data.value : JSON.stringify(data.value)
        );
      }
      useSettingsStore.setState({ [data.key]: data.value });
    }
  });

  // Read the active shortcut and mode after subscribing so a fallback during
  // hydration reaches this window without persisting the temporary values.
  try {
    const activeKey = await window.electronAPI?.getActiveDictationKey?.();
    if (activeKey) useSettingsStore.setState({ activeDictationKey: activeKey });
  } catch (err) {
    logger.warn(
      "Failed to sync active dictation key on startup",
      { error: (err as Error).message },
      "settings"
    );
  }

  try {
    const mode = await window.electronAPI?.getActivationMode?.();
    if (mode) useSettingsStore.setState({ activationMode: mode });
  } catch (err) {
    logger.warn(
      "Failed to sync activation mode on startup",
      { error: (err as Error).message },
      "settings"
    );
  }
}
