import {
  resolveSarvamInputLanguage,
  sarvamKeyterms,
  sarvamTranscriptLanguage,
} from "../utils/sarvam.js";
import {
  captureInferenceOwner,
  DICTATION_INFERENCE_SCOPES,
  getManagedScopeResolution,
  refreshEnterpriseIdentityForUse,
} from "../stores/enterpriseIdentityStore.ts";
import { selfHostedSttRequest } from "./selfHostedSttHeaders.js";
import i18n from "../i18n";
import ReasoningService from "../services/ReasoningService";
import logger from "../utils/logger";
import { selectionEditFailureKey } from "../utils/selectionEditFailure";
import {
  assertValidCleanupOutput,
  isFillerOnly,
  isPlausibleCombinedCleanup,
} from "../utils/cleanupOutput";
import { isAzureOpenAIEndpoint } from "../utils/urlUtils";
import { withSessionRefresh } from "../lib/auth";
import {
  getBaseLanguageCode,
  getCloudTranscriptionLanguageHint,
  getLanguageLabel,
  getProviderLanguageHint,
  getWhisperLanguageHint,
} from "../utils/languageSupport";
import { convertToWav, needsWavConversion } from "../utils/audioContainer";
import { closeAudioContextQuietly, resumeAudioContextWithTimeout } from "../utils/audioContext";
import { analyserRms } from "../utils/audioLevel";
import {
  applyChineseScript,
  applyChineseScriptAfterCleanup,
  mergeWhisperPrompt,
  resolveChineseScriptTarget,
  getCleanupLanguageContext,
} from "../utils/chineseScript";
import {
  applyEnglishSpelling,
  resolveDetectedEnglishOutputLanguage,
  resolveEnglishVariantTarget,
} from "../utils/englishSpelling";
import {
  createLocalSpeechGateState,
  getLocalSpeechGateDecision,
  recordLocalSpeechWindow,
  recordPcm16SpeechWindow,
} from "./localSpeechGate";
import { reacquireIfDead } from "./micTrackHealth";
import { isMicWarm, WARMUP_ACQUIRE_TIMEOUT_MS } from "./micWarmState";
import {
  PreparedMicCapture,
  disposePreparedCapture,
  discardPreRoll,
  PRE_ROLL_MAX_AGE_MS,
} from "./preparedMicCapture";
import { MicStreamHold } from "./micStreamHold";
import { PcmTap } from "./pcmTap";
import { getPlatform } from "../utils/platform";
import {
  STREAMING_PCM_FRAME_SAMPLES,
  getPcmStreamingWorkletUrl,
} from "../utils/pcmStreamingWorklet";
import { ActiveMicRecoveryController } from "./activeMicRecovery";
import { followsSystemDefaultMic } from "./micSelectionRecovery";
import {
  isCacheableMicrophoneResolution,
  resolvePreferredMicrophone,
  TRANSCRIPTION_AUDIO_CONSTRAINTS,
} from "./microphoneSelection";
import { isStaleDeviceError } from "./staleMicDevice";
import { describeMicStartError } from "./micStartError";
import { shouldSaveDiscardedRecording } from "./discardedRecording";
import {
  ANALYTICS_COUNTER_VERSION,
  countSpokenWords,
  localDateKey,
  resolveAnalyticsMode,
} from "./analytics";
import * as settingsStoreModule from "../stores/settingsStore";
import {
  getSettings,
  useSettingsStore,
  getEffectiveCleanupModel,
  isCloudCleanupMode,
  isCloudDictationAgentMode,
  isCloudTranslationMode,
  selectResolvedLLMConfig,
} from "../stores/settingsStore";

import {
  effectiveAudioRetentionDays,
  effectiveLocalHistoryEnabled,
  isAgentAllowed,
  isCloudBackupAllowed,
  isLlmSelectionAllowed,
  isLocalChoiceRefusal,
  isLocalModelAllowedByPolicy,
  isTranscriptionContextAllowed,
  isTranscriptionSelectionAllowed,
  localModelRefusal,
} from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import { runningPolicyCheck } from "../services/reasoningPolicy";
import {
  getBatchTranscriptionModel,
  getCloudModel,
  getProviderDisplayName,
  getTranscriptionProvider,
  getTranscriptionProviders,
  isOnlineParakeetModel,
  isSherpaLocalProvider,
} from "../models/ModelRegistry";
import { TINFOIL_PROXY_REQUIRED_ERROR } from "../services/transcriptionBaseUrl";
import {
  batchTranscriptionHttpError,
  isStreamingOnlySelection,
  resolveByokModel,
  resolveTranscriptionRoute,
} from "./transcriptionRoute.ts";
import {
  allowsPersonalDictationCleanup,
  canUseAssemblyAiRewrite,
  canUseGeminiSmartCleanup,
  getManagedTranscriptionResolution,
  isManagedTranscriptionActive,
} from "../services/managedTranscription.ts";
import { resolveEffectiveGeminiMode } from "../utils/gemini.js";
import { getTranscriptionApiKey } from "../services/fileTranscription";
import { shouldSkipTranscriptionApiKey } from "./transcriptionAuth";
import { supportsWhisperSegments } from "./uploadTimestamps";
import { dropNoSpeechSegments } from "./noSpeechSegments";
import {
  isHostedSttStreaming,
  isSelfHostedTranscription,
  resolveSelfHostedTranscriptionModel,
} from "./selfHostedTranscription";
import {
  failsOverStreamingSession,
  holdsAudioUntilConnected,
  isSarvamAccountFailure,
  isByokAssemblyAiStream,
  isByokLiveCaptureStream,
  isTranscriptionPolicyRefusal,
  resolveStreamingFallbackTarget,
  resolveStreamingStartFallback,
} from "./transcriptionFallback";
import { transcriptionFailureOutcome } from "./transcriptionFailureOutcome";
import { IPC_ERROR_FIELDS, errorFromIpcResult } from "./ipcErrorFields";
import {
  PROVIDER_ERROR_CODES,
  asProviderError,
  providerError,
  providerHttpError,
  redactProviderBody,
} from "./providerHttpErrors";
import {
  executeTranslationChain,
  hasTextContent,
  resolveTranslatedText,
  shouldRunTranslateStep,
} from "./translationChain";
import {
  cleanupUnconfiguredNotice,
  providerCleanupStandsIn,
  resolveDictationRouteKind,
  resolveAgentImageTarget,
} from "./dictationRouting";
import {
  resolveDictationAgentInference,
  resolveDictationAgentVisionInference,
} from "./dictationAgentInference";
import { agentScreenRoute, subscribeScreenRouteChange } from "./agentScreenContext";
import {
  cancelRequest,
  isRequestCancelled,
  trackRequest,
} from "../services/ai/requestCancellation";
import { providerSupportsImages } from "../services/ai/inferenceProviders";
import { resolveDictationTranslationInference } from "./dictationTranslationInference";
import {
  resolvePrompt,
  appendScreenContextSuffix,
  hasEffectiveCustomCleanupPrompt,
} from "../config/prompts";
import {
  appRuleSttLanguages,
  applyAppRuleOverrides,
  findAppRuleById,
  hasEnabledAppRules,
  resolveDictationToneStyle,
  toMainProcessRuleMatchers,
} from "../config/toneStyle";
import {
  resolveCloudCleanupTonePayload,
  selectionEditToneSentence,
} from "../config/prompts/toneStyle";
import { syncService } from "../services/SyncService.js";
import { evaluateFinishedRecording, withSalvageWarning } from "./recordingValidation";
import { isEmptyRecording } from "./recordingGuard";
import { shouldRetryWithoutScreenContext } from "../utils/screenContextFallback";
import { startRecordingSpool, takeInterruptedRecordings } from "./recordingSpool";
import {
  analyzeDictionaryPromptFragment,
  DICTIONARY_ECHO_CODE,
  dictionaryEchoError,
  matchesDictionaryPrompt,
  isSingleKeytermUtterance,
  payloadSendsDictionaryBias,
  stripTrailingDictionaryEcho,
} from "../utils/dictionaryEchoFilter.js";
import {
  dictionaryPromptLength,
  dictionaryPromptLimit,
  dictionaryReachesTranscriptionModel,
  formatDictionaryPrompt,
  isUnsupportedPromptError,
  joinDictionaryPromptTiers,
  PROMPT_HEAD_TERMS,
  selectDictionaryPromptTiers,
  sharedDictionaryPromptChars,
  WHISPER_DECODER_PROMPT_CHARS,
} from "../utils/dictionaryPromptCap.js";
import {
  dictionaryKeywordOverflow,
  dictionaryKeywords,
  usesTranscriptionKeywords,
} from "../utils/dictionaryKeywords.js";
import {
  dictionaryWordKey,
  getDictionaryHintTiers,
  getEffectiveDictionaryWords,
  matchedSnippetTriggers,
  hasOnlyGroundedSnippetExpansions,
  preservesSnippetExpansions,
  standaloneSnippetTrigger,
  getPersonalDictionaryWords,
  getKeytermDictionaryWords,
  limitBatchKeyterms,
  getCloudLlmDictionaryFields,
  getDictionaryHintWords,
  getKeywordDictionaryWords,
  getLlmDictionaryWords,
  MAX_SHARED_KEYTERMS,
} from "../utils/snippets";
import { sanitizeElevenLabsKeyterms } from "../utils/elevenLabsKeyterms.js";
import { SCRIBE_SILENCE_MARKER } from "../utils/scribeSilence.js";
import { normalizeAgentSelectionContext } from "../utils/agentSelectionContext";
import { getAgentName } from "../utils/agentName";
import { shouldDisplayDictationPreview } from "../utils/transcriptionPreview";
import {
  buildSelectionEditSystemPrompt,
  buildSelectionEditUserPrompt,
  buildLocalSelectionEditSystemPrompt,
  buildLocalSelectionEditUserPrompt,
  createSelectionCompletionMarker,
  extractLocalSelectionEditReplacement,
  SELECTION_EDIT_RESPONSE_FORMAT,
  extractSelectionEditReplacement,
  getSelectionCaptureDisposition,
  isSelectionQuestionResponse,
} from "./selectionEditing";
import {
  isOpenAiRealtimeSelection,
  isGeminiLiveSelection,
  isElevenLabsRealtimeDictationSelection,
  defaultStreamingProviderName,
  HOSTED_STT_MODEL,
  HOSTED_STT_PROVIDER,
  isHostedSttProviderValue,
  hostedSttDetectedLanguageFields,
  resolveHostedSttLanguageRoutingMode,
  resolveHostedSttPipelineVariant,
  resolveManagedHostedSttRoute,
  resolveManagedGeminiRoute,
  resolveStreamingProviderName,
  buildStreamingSessionOptions,
  isCloudMeteredStream,
  evaluateHostedSttLanguageRouting,
  hasHostedSttExperiment,
  STT_EXPERIMENT_CONFIG_TTL_MS,
} from "./dictationStreamingRouting";
import { selectedFourierBatch } from "./fourierPilotSelection";

const REASONING_CACHE_TTL = 30000; // 30 seconds

// How long one dictation may wait in all to learn which app it goes into, and
// how much of that its transcription may wait for a rule's language.
const TARGET_WAIT_BUDGET_MS = 1500;
const STT_LANGUAGE_WAIT_MS = 300;
// A server-side rollout change (a provider switched on or rolled back) must
// reach a long-running app without a restart.
const STT_CONFIG_TTL_MS = 15 * 60 * 1000;
const RECORDING_TIMESLICE_MS = 250; // flush chunks periodically so short recordings still carry audio frames. See #871.
// A silent mic is tried again after this long, so one slow Bluetooth/USB wake
// doesn't cost the whole session. Each further rejection in a row waits longer,
// since every try on a mic that stays dead delays that dictation by seconds.
const REJECTED_MIC_COOLDOWN_MS = 60_000;
const REJECTED_MIC_COOLDOWN_GROWTH = 5;
// Failure detector only: fires when the worklet or audio graph is dead and never flushes.
const PREVIEW_FLUSH_WATCHDOG_MS = 1000;
const STREAMING_PCM_SAMPLE_RATE = 16000;
const STREAMING_PCM_FRAME_BYTES = STREAMING_PCM_FRAME_SAMPLES * Int16Array.BYTES_PER_ELEMENT;
const neverCancelled = () => false;
const MIN_SPARSE_RECORDING_DURATION_SECONDS = 3;
const MIN_UNIQUE_WORD_GAIN = 2;

function throwIfRecordingCancelled(wasCancelled, transcript = "") {
  if (wasCancelled()) {
    const error = new DOMException("Transcription cancelled", "AbortError");
    if (typeof transcript === "string" && transcript) error.transcript = transcript;
    throw error;
  }
}

function createAssemblyAiAudioQueue(send) {
  const frames = [];
  let state = "pending";
  let timer = null;

  const sendNext = () => {
    if (state !== "active" || timer !== null) return;
    const payload = frames.shift();
    if (!payload) return;

    // Use the actual send time. After a stall, catching up would burst audio
    // faster than AssemblyAI's realtime rate limit.
    const samples = payload.byteLength / Int16Array.BYTES_PER_ELEMENT;
    timer = setTimeout(
      () => {
        timer = null;
        sendNext();
      },
      Math.ceil((samples * 1000) / STREAMING_PCM_SAMPLE_RATE)
    );
    send(payload);
  };

  return {
    enqueue(frame) {
      if (state === "cancelled") return;
      // The last worklet frame can be shorter than the transport's minimum.
      let payload = frame;
      if (frame.byteLength < STREAMING_PCM_FRAME_BYTES) {
        const padded = new Uint8Array(STREAMING_PCM_FRAME_BYTES);
        padded.set(new Uint8Array(frame));
        payload = padded.buffer;
      }
      frames.push(payload);
      sendNext();
    },
    start() {
      if (state === "cancelled") return;
      state = "active";
      sendNext();
    },
    // At stop, sends what the paced replay still holds at once, as main sends
    // audio held through the connect when the session begins, so the stop
    // never waits out the backlog at 1x.
    flush() {
      clearTimeout(timer);
      timer = null;
      frames.splice(0).forEach(send);
    },
    cancel() {
      state = "cancelled";
      clearTimeout(timer);
      timer = null;
      frames.length = 0;
    },
  };
}

// A selection edit that fails leaves its transcript behind; it rides out on the
// error so the failed history entry keeps it. Only those errors carry it: they
// are created per dictation, while others can be one cached rejection shared by
// every dictation. Non-enumerable, so a logged error never writes the text out.
const attachTranscript = (error, transcript, clientTranscriptionId) => {
  if (!error?.selectionEditFatal || error.transcript !== undefined) return;
  const text = typeof transcript === "string" ? transcript.trim() : "";
  if (!text) return;
  Object.defineProperty(error, "transcript", { value: text, configurable: true });
  if (clientTranscriptionId) {
    Object.defineProperty(error, "transcriptClientId", {
      value: clientTranscriptionId,
      configurable: true,
    });
  }
};

const cleanupFailureFromError = (error) => ({
  message: error?.message || String(error),
  ...(error?.messageKey ? { messageKey: error.messageKey } : {}),
  ...(error?.messageParams ? { messageParams: error.messageParams } : {}),
  ...(error?.surface ? { surface: error.surface } : {}),
  ...(error?.settingsTarget ? { settingsTarget: error.settingsTarget } : {}),
  ...(error?.action ? { action: error.action } : {}),
  ...(error?.actionKey ? { actionKey: error.actionKey } : {}),
  ...(error?.copyCommand ? { copyCommand: error.copyCommand } : {}),
  ...(error?.technicalDetails ? { technicalDetails: error.technicalDetails } : {}),
});

const cloudSignInRequiredError = () => {
  const err = new Error(
    "OpenWhispr Cloud requires sign-in. Please sign in again or switch to BYOK mode."
  );
  err.code = "AUTH_REQUIRED";
  err.messageKey = "hooks.audioRecording.errorDescriptions.sessionExpired";
  return err;
};

const micDeviceKey = (settings) =>
  `${settings.microphoneSelectionMode}|${settings.selectedMicDeviceId}`;

function getEffectiveRetentionPreferences() {
  const settings = getSettings();
  const policyState = usePolicyStore.getState();
  return {
    dataRetentionEnabled: effectiveLocalHistoryEnabled(policyState, settings.dataRetentionEnabled),
    audioRetentionDays: effectiveAudioRetentionDays(policyState, settings.audioRetentionDays),
  };
}

// A refusal at the weekly Cloud limit says whether History keeps its recording,
// which a retry there can transcribe once the limit is lifted.
function limitRefusalReport(report, keepsRecording) {
  if (report?.code !== "LIMIT_REACHED") return report;
  const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
  return {
    ...report,
    recordingKept: keepsRecording && dataRetentionEnabled && audioRetentionDays > 0,
  };
}

// Insights sync is opt-in, so nothing analytics-only may ride along on a cloud
// request until the user has enabled it. History retention gates it too: the
// local write below the same gate is skipped, and the cloud must not keep rows
// the device never recorded. Managed workspaces that forbid cloud backup forbid
// these counters with it — they are user data leaving the device like any other.
function analyticsSyncEnabled(settings = getSettings()) {
  return (
    settings.isSignedIn &&
    settings.insightsSyncEnabled &&
    isCloudBackupAllowed(usePolicyStore.getState()) &&
    getEffectiveRetentionPreferences().dataRetentionEnabled
  );
}

function buildCloudCleanupDictionary(settings, rawText) {
  const fields = getCloudLlmDictionaryFields(settings);
  const matchedTriggers = matchedSnippetTriggers(rawText, settings?.snippets);
  if (matchedTriggers.length === 0) return fields;
  const seen = new Set(
    [...fields.customDictionary, ...(fields.sharedDictionary ?? [])].map(dictionaryWordKey)
  );
  const additions = matchedTriggers.filter((word) => {
    const key = dictionaryWordKey(word);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return additions.length > 0
    ? { ...fields, customDictionary: [...fields.customDictionary, ...additions] }
    : fields;
}

function cloudDictionaryValidationLists(cloudDictionary, skip = false) {
  if (skip || !cloudDictionary) return undefined;
  const lists = [];
  if (
    Array.isArray(cloudDictionary.customDictionary) &&
    cloudDictionary.customDictionary.length >= 2
  ) {
    lists.push(cloudDictionary.customDictionary);
  }
  if (
    Array.isArray(cloudDictionary.sharedDictionary) &&
    cloudDictionary.sharedDictionary.length >= 2
  ) {
    lists.push(cloudDictionary.sharedDictionary);
  }
  return lists.length > 0 ? lists : undefined;
}

// Shared by the agent route and its text-only retry, which needs the prompt
// without the screen-context suffix.
function dictationAgentPrompt(settings, agentName) {
  return resolvePrompt("dictationAgent", {
    agentName,
    language: settings.preferredLanguage,
    customDictionary: getLlmDictionaryWords(settings, { includeTriggers: false }),
    uiLanguage: settings.uiLanguage,
  });
}

function dictationAgentReachable(settings) {
  return resolveDictationAgentInference(settings, { isCloudAgent: isCloudDictationAgentMode() })
    .reachable;
}

function translationChainReachable(settings) {
  return resolveDictationTranslationInference(settings, {
    isCloudTranslation: isCloudTranslationMode(),
  }).reachable;
}

function resolveReasoningRoute(
  text,
  settings,
  agentName,
  voiceAgentRequested,
  translationRequested,
  screenContext,
  _detectedLanguage,
  transcriptLanguage
) {
  const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
  // Pin cleanup to 0 where supported; bridges otherwise default to 0.7 (local)
  // or 0.3 (Anthropic/enterprise). Zero does not guarantee determinism.
  // Direct Gemini owns its defaults (3: 1.0, older: 0); check mode to ignore stale providers.
  const cleanupTemperature =
    cleanup.mode === "providers" && cleanup.provider === "gemini" ? undefined : 0;
  const cleanupReachable =
    !!settings.useCleanupModel && (!!cleanup.model?.trim() || isCloudCleanupMode());
  const agent = resolveDictationAgentInference(settings, {
    isCloudAgent: isCloudDictationAgentMode(),
  });

  const translation = resolveDictationTranslationInference(settings, {
    isCloudTranslation: isCloudTranslationMode(),
  });

  const kind = resolveDictationRouteKind({
    cleanupReachable,
    voiceAgentRequested,
    translationRequested,
    translationReachable: translation.reachable,
  });
  logger.logReasoning("ROUTE_RESOLVED", {
    kind,
    voiceAgentRequested,
    agentReachable: agent.reachable,
    agentMode: settings.dictationAgentMode,
    agentProvider: agent.displayProvider,
    agentModel: agent.model,
    hasScreenContext: !!screenContext,
  });
  if (translationRequested && kind !== "translation") {
    logger.warn(
      "Translation requested but unreachable, falling back",
      {
        kind,
        useDictationTranslation: settings.useDictationTranslation,
        hasTarget: !!settings.translationTargetLanguage?.trim(),
      },
      "transcription"
    );
  }
  // Shared by ordinary cleanup and the translation chain's cleanup step.
  // A truncated reply must fail rather than replace the dictation with its first part:
  // the cleanup route pastes the raw transcript and the chain translates it, and both
  // raise the cleanup-failed toast (#2091).
  const cleanupConfig = {
    ...getCleanupLanguageContext(
      transcriptLanguage ??
        (translationRequested ? settings.translationSourceLanguage : settings.preferredLanguage),
      settings.chineseScriptPreference,
      settings.englishVariantPreference
    ),
    inferenceScope: /** @type {const} */ ("dictationCleanup"),
    disableThinking: settings.cleanupDisableThinking,
    reasoningEffort: settings.cleanupReasoningEffort,
    temperature: cleanupTemperature,
    requireCompleteOutput: true,
  };
  if (kind === "translation") {
    return {
      kind: "translation",
      model: translation.model,
      cleanupReachable,
      cleanupConfig,
      config: {
        ...translation.config,
        systemPrompt: resolvePrompt("translate", {
          agentName,
          targetLanguageLabel: getLanguageLabel(settings.translationTargetLanguage),
          customDictionary: getLlmDictionaryWords(settings, { includeTriggers: false }),
          uiLanguage: settings.uiLanguage,
        }),
      },
    };
  }
  if (kind === "agent") {
    const vision = resolveDictationAgentVisionInference(settings, {
      isSignedIn: settings.isSignedIn,
    });
    const { attach, useVisionOverride } = resolveAgentImageTarget({
      hasScreenContext: !!screenContext,
      visionOverrideActive: vision.active,
      visionProviderImageWired: providerSupportsImages(vision.config.provider),
      baseProviderImageWired: providerSupportsImages(agent.config.provider),
      isCloudAgent: isCloudDictationAgentMode(),
      baseModelSupportsVision: !!getCloudModel(agent.model, agent.config.provider)?.supportsVision,
    });
    const target = useVisionOverride ? vision : agent;
    logger.logReasoning("AGENT_IMAGE_TARGET", {
      hasScreenContext: !!screenContext,
      visionOverrideActive: vision.active,
      attach,
      useVisionOverride,
    });

    const systemPrompt = dictationAgentPrompt(settings, agentName);

    return {
      kind: "agent",
      cleanupReachable,
      model: target.model,
      config: {
        ...target.config,
        systemPrompt: attach
          ? appendScreenContextSuffix(systemPrompt, settings.uiLanguage)
          : systemPrompt,
        ...(attach ? { screenContext, textOnlySystemPrompt: systemPrompt } : {}),
        // Selection edits run on this (dictation) scope, so they need it
        // reachable; standalone commands resolve the same scope again in the
        // agent window and report their own configuration problems there.
        selectionEditReachable: agent.reachable,
        // The assistant re-decides attach/drop for its own request, so carry
        // the raw screenshot past this attach gate for that path.
        ...(screenContext ? { rawScreenContext: screenContext } : {}),
      },
    };
  }
  if (kind === "cleanup") {
    return { kind: "cleanup", cleanupReachable, config: cleanupConfig };
  }
  return { kind: "skip", cleanupReachable };
}

const PLACEHOLDER_KEYS = {
  openai: "your_openai_api_key_here",
  groq: "your_groq_api_key_here",
  xai: "your_xai_api_key_here",
  mistral: "your_mistral_api_key_here",
};

const isValidApiKey = (key, provider = "openai") => {
  if (!key || key.trim() === "") return false;
  const placeholder = PLACEHOLDER_KEYS[provider] || PLACEHOLDER_KEYS.openai;
  return key !== placeholder;
};

// Dictation won't wait out another model's answer: past this it goes in as spoken.
const DICTATION_MODEL_BUSY_WAIT_MS = 2000;

// Realtime providers expose no finalize handshake (unlike Deepgram/AssemblyAI/
// Corti), so the transcript tail lands whenever it lands — wait, don't sleep.
const STREAMING_FINAL_QUIET_MS = 250;
const STREAMING_FINAL_CEILING_MS = 2000;

// Both realtime providers share the dictation realtime IPC surface and differ
// only in the token-provider id. Forcing `provider` here (even though
// buildStreamingSessionOptions already stamps it) is pinned by
// audioManagerStreamingRouting.test.js: the hardened main-process allowlist
// fails closed on an options object that lost the tag (#1624).
const makeDictationRealtimeProvider = (id) => ({
  awaitsFinalTranscript: true,
  warmup: (opts) => window.electronAPI.dictationRealtimeWarmup({ ...opts, provider: id }),
  start: (opts) => window.electronAPI.dictationRealtimeStart({ ...opts, provider: id }),
  send: (buf) => window.electronAPI.dictationRealtimeSend(buf),
  stop: () => window.electronAPI.dictationRealtimeStop(),
  onPartial: (cb) => window.electronAPI.onDictationRealtimePartial(cb),
  onFinal: (cb) => window.electronAPI.onDictationRealtimeFinal(cb),
  onError: (cb) => window.electronAPI.onDictationRealtimeError(cb),
  onSessionEnd: (cb) => window.electronAPI.onDictationRealtimeSessionEnd(cb),
});

const STREAMING_PROVIDERS = {
  deepgram: {
    warmup: (opts) => window.electronAPI.deepgramStreamingWarmup(opts),
    start: (opts) => window.electronAPI.deepgramStreamingStart(opts),
    send: (buf) => window.electronAPI.deepgramStreamingSend(buf),
    finalize: () => window.electronAPI.deepgramStreamingFinalize(),
    stop: () => window.electronAPI.deepgramStreamingStop(),
    status: () => window.electronAPI.deepgramStreamingStatus(),
    onPartial: (cb) => window.electronAPI.onDeepgramPartialTranscript(cb),
    onFinal: (cb) => window.electronAPI.onDeepgramFinalTranscript(cb),
    onError: (cb) => window.electronAPI.onDeepgramError(cb),
    onSessionEnd: (cb) => window.electronAPI.onDeepgramSessionEnd(cb),
  },
  assemblyai: {
    warmup: (opts) => window.electronAPI.assemblyAiStreamingWarmup(opts),
    start: (opts) => window.electronAPI.assemblyAiStreamingStart(opts),
    send: (buf) => window.electronAPI.assemblyAiStreamingSend(buf),
    finalize: () => window.electronAPI.assemblyAiStreamingForceEndpoint(),
    stop: () => window.electronAPI.assemblyAiStreamingStop(),
    status: () => window.electronAPI.assemblyAiStreamingStatus(),
    onPartial: (cb) => window.electronAPI.onAssemblyAiPartialTranscript(cb),
    onFinal: (cb) => window.electronAPI.onAssemblyAiFinalTranscript(cb),
    onError: (cb) => window.electronAPI.onAssemblyAiError(cb),
    onSessionEnd: (cb) => window.electronAPI.onAssemblyAiSessionEnd(cb),
  },
  "openai-realtime": makeDictationRealtimeProvider("openai-realtime"),
  "elevenlabs-realtime": makeDictationRealtimeProvider("elevenlabs-realtime"),
  sarvam: {
    ...makeDictationRealtimeProvider("sarvam"),
    finalizeAcknowledged: true,
    finalize: () => window.electronAPI.dictationRealtimeFinalize(),
  },
  [HOSTED_STT_PROVIDER]: {
    ...makeDictationRealtimeProvider(HOSTED_STT_PROVIDER),
    finalizeAcknowledged: true,
    finalize: () => window.electronAPI.dictationRealtimeFinalize(),
  },
  gemini: {
    finalizeAcknowledged: true,
    // Its stop result supersedes the streamed finals: it also carries a last
    // turn the server never finalized.
    preferStopTranscript: true,
    warmup: (opts) => window.electronAPI.geminiStreamingWarmup(opts),
    start: (opts) => window.electronAPI.geminiStreamingStart(opts),
    send: (buf) => window.electronAPI.geminiStreamingSend(buf),
    finalize: () => window.electronAPI.geminiStreamingFinalize(),
    stop: () => window.electronAPI.geminiStreamingStop(),
    status: () => window.electronAPI.geminiStreamingStatus(),
    onPartial: (cb) => window.electronAPI.onGeminiPartialTranscript(cb),
    onFinal: (cb) => window.electronAPI.onGeminiFinalTranscript(cb),
    onError: (cb) => window.electronAPI.onGeminiError(cb),
    onSessionEnd: (cb) => window.electronAPI.onGeminiSessionEnd(cb),
  },
  corti: {
    warmup: (opts) => window.electronAPI.cortiStreamingWarmup(opts),
    start: (opts) => window.electronAPI.cortiStreamingStart(opts),
    send: (buf) => window.electronAPI.cortiStreamingSend(buf),
    finalize: () => window.electronAPI.cortiStreamingFinalize(),
    stop: () => window.electronAPI.cortiStreamingStop(),
    status: () => window.electronAPI.cortiStreamingStatus(),
    onPartial: (cb) => window.electronAPI.onCortiPartialTranscript(cb),
    onFinal: (cb) => window.electronAPI.onCortiFinalTranscript(cb),
    onError: (cb) => window.electronAPI.onCortiError(cb),
    onSessionEnd: (cb) => window.electronAPI.onCortiSessionEnd(cb),
  },
  "tinfoil-realtime": makeDictationRealtimeProvider("tinfoil-realtime"),
  // After the worklet flush, finalize starts session.close -> session.closed
  // (5 s cap) immediately; stop then reads the already drained transcript.
  "zoom-realtime": {
    ...makeDictationRealtimeProvider("zoom-realtime"),
    finalizeAcknowledged: true,
    finalize: () => window.electronAPI.dictationRealtimeFinalize(),
    preferStopTranscript: true,
  },
};

// Batch providers that must transcribe via a main-process proxy (CORS,
// non-Bearer auth, OAuth, or attested transport) instead of a renderer fetch.
function audioExtensionForMime(mimeType) {
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("mp4")) return "mp4";
  if (mimeType.includes("mpeg")) return "mp3";
  if (mimeType.includes("wav")) return "wav";
  return "webm";
}

// Workspace-managed Azure STT: the Entra token lives in the main process, so
// dictation dispatches over IPC exactly like the proxied providers below.
const MANAGED_TRANSCRIPTION_SPEC = {
  displayName: "Managed Azure",
  ipc: () => window.electronAPI?.managedTranscribe,
  buildPayload: ({ audioBuffer, language, dictionaryPrompt, managedResolution, mimeType }) => ({
    audioBuffer,
    fileName: `audio.${audioExtensionForMime(mimeType)}`,
    mimeType,
    language,
    prompt: dictionaryPrompt || undefined,
    managed: { provider: managedResolution.provider, context: managedResolution.context },
  }),
};

// One spoken keyterm is valid dictation. Check a personal-only recital when the
// request also included shared hints, using only terms the provider received.
function rejectOrStripKeytermEcho(text, acceptedKeyterms, settings, sanitizeKeyterms) {
  if (acceptedKeyterms.length < 2 || isSingleKeytermUtterance(text, acceptedKeyterms)) return text;
  const sentPrompt = acceptedKeyterms.join(", ");
  const personal = new Set(sanitizeKeyterms(getPersonalDictionaryWords(settings)));
  const personalKeyterms = acceptedKeyterms.filter((term) => personal.has(term));
  if (
    matchesDictionaryPrompt(text, sentPrompt) ||
    (personalKeyterms.length > 1 &&
      personalKeyterms.length < acceptedKeyterms.length &&
      matchesDictionaryPrompt(text, personalKeyterms.join(", ")))
  ) {
    throw dictionaryEchoError();
  }
  return stripTrailingDictionaryEcho(text, sentPrompt, acceptedKeyterms);
}

// Mistral caps individual words, which can split a multi-word dictionary entry.
// Keep the original separators so a surviving phrase is still one echo candidate.
function mistralDictionaryHead(prompt, wordCount) {
  if (!prompt || wordCount === 0) return null;
  for (const word of prompt.matchAll(/[^,\s]+/g)) {
    wordCount -= 1;
    if (wordCount === 0) return prompt.slice(0, word.index + word[0].length);
  }
  return prompt;
}

// `echoPrompt` gives the dictionary in the order the payload carries it, for
// the trailing-echo strip; without one it's the Whisper-order `prompt`.
// `rejectOrStripEcho` replaces both echo checks for an entry that judges an echo
// against its own result.
const PROXY_TRANSCRIPTION_PROVIDERS = {
  zoom: {
    displayName: "Zoom Scribe",
    ipc: () => window.electronAPI?.proxyZoomScribeTranscription,
    buildPayload: ({ audioBuffer, model, language, keyterms, mimeType }) => ({
      audioBuffer,
      mimeType,
      model,
      language,
      vocabulary: keyterms.length > 0 ? keyterms : undefined,
    }),
  },
  tinfoil: {
    displayName: "Tinfoil",
    ipc: () => window.electronAPI?.proxyTinfoilTranscription,
    buildPayload: ({ audioBuffer, language, dictionaryPrompt }) => ({
      audioBuffer,
      language,
      prompt: dictionaryPrompt || undefined,
    }),
  },
  sarvam: {
    displayName: "Sarvam AI",
    ipc: () => window.electronAPI?.proxySarvamTranscription,
    buildPayload: ({ audioBuffer, model, language, apiSettings, sarvamMode, sarvamCaptureId }) => ({
      audioBuffer,
      model,
      language,
      sarvamMode: sarvamMode ?? apiSettings.sarvamMode,
      ...(sarvamCaptureId && { sarvamCaptureId }),
      ...(model === "saaras:v4" && {
        keyterms: sarvamKeyterms(getEffectiveDictionaryWords(apiSettings)),
      }),
    }),
    rejectOrStripEcho: ({ text }, { keyterms = [] }, settings) =>
      rejectOrStripKeytermEcho(text, keyterms, settings, sarvamKeyterms),
  },
  mistral: {
    displayName: "Mistral",
    ipc: () => window.electronAPI?.proxyMistralTranscription,
    // contextBias keeps the HEAD of the list, so it reads the prompt in priority
    // order (personal words first), not the Whisper order that ends with them.
    buildPayload: ({ audioBuffer, model, language, priorityDictionaryPrompt }) => {
      const payload = { audioBuffer, model, language };
      const tokens = (priorityDictionaryPrompt || "")
        .split(",")
        .flatMap((entry) => entry.trim().split(/\s+/))
        .filter(Boolean)
        .slice(0, 100);
      if (tokens.length > 0) payload.contextBias = tokens;
      return payload;
    },
    echoPrompt: ({ priorityDictionaryPrompt }) => priorityDictionaryPrompt,
  },
  gemini: {
    displayName: "Gemini",
    ipc: () => window.electronAPI?.proxyGeminiTranscription,
    buildPayload: ({ audioBuffer, model, language, keyterms, geminiMode }) => ({
      audioBuffer,
      model,
      language,
      keyterms: keyterms.length > 0 ? keyterms : undefined,
      ...(geminiMode === "smart" ? { geminiMode: "smart" } : {}),
    }),
    echoPrompt: ({ keyterms }) => keyterms.join(", "),
  },
  elevenlabs: {
    displayName: "ElevenLabs",
    ipc: () => window.electronAPI?.proxyElevenlabsTranscription,
    // The uncut dictionary, not the shared `keyterms`: cut to 50 characters, a
    // longer term would pass the length rule and go out as a fragment.
    buildPayload: ({ audioBuffer, model, language, apiSettings }) => ({
      audioBuffer,
      model,
      language,
      keyterms: sanitizeElevenLabsKeyterms(getEffectiveDictionaryWords(apiSettings)),
    }),
    // Scribe can retry without refused hints. Only its final request could leave an echo.
    rejectOrStripEcho: ({ text, acceptedKeyterms = [] }, _payload, settings) =>
      rejectOrStripKeytermEcho(text, acceptedKeyterms, settings, sanitizeElevenLabsKeyterms),
  },
  cohere: {
    displayName: "Cohere",
    ipc: () => window.electronAPI?.proxyCohereTranscription,
    buildPayload: ({ audioBuffer, model, language }) => ({
      audioBuffer,
      model,
      language,
    }),
  },
  xai: {
    displayName: "xAI",
    ipc: () => window.electronAPI?.proxyXaiTranscription,
    buildPayload: ({ audioBuffer, language, keyterms }) => {
      const payload = { audioBuffer, language: language !== "auto" ? language : undefined };
      if (keyterms.length > 0) payload.keyterms = keyterms;
      return payload;
    },
    echoPrompt: ({ keyterms }) => keyterms.join(", "),
  },
  // Only the Dictation model reaches here: resolveBatchRoute refuses AssemblyAI's
  // realtime models before dispatch.
  assemblyai: {
    displayName: "AssemblyAI",
    ipc: () => window.electronAPI?.proxyAssemblyAiTranscription,
    buildPayload: ({ audioBuffer, mimeType, durationSeconds, language, keyterms }) => ({
      audioBuffer,
      mimeType,
      durationSeconds,
      language: language !== "auto" ? language : undefined,
      keyterms: keyterms.length > 0 ? keyterms : undefined,
    }),
    echoPrompt: ({ keyterms }) => keyterms.join(", "),
  },
  corti: {
    displayName: "Corti",
    ipc: () => window.electronAPI?.proxyCortiTranscription,
    buildPayload: ({ audioBuffer, language, apiSettings }) => ({
      audioBuffer,
      // Corti requires a concrete primaryLanguage; default to English when auto-detecting
      language: language || "en",
      environment: apiSettings.cortiEnvironment || "us",
      tenant: (apiSettings.cortiTenant || "").trim() || "base",
    }),
  },
};

// A local model the app does not know is a setup problem, never a reason to send a
// local-mode user's audio to a cloud provider.
const isUnknownLocalModelError = (error) =>
  /Invalid (model name|Parakeet model):/.test(error?.message ?? "");

function notifyUsageChanged() {
  window.electronAPI?.emitSyncEvent?.("usage-changed")?.catch((error) => {
    logger.error("Failed to notify usage changed", { error: error.message });
  });
}

class AudioManager {
  constructor() {
    this.mediaRecorder = null;
    this.audioChunks = [];
    this.isRecording = false;
    this.isProcessing = false;
    this.onStateChange = null;
    this.onError = null;
    this.onTranscriptionComplete = null;
    this.onPartialTranscript = null;
    this.micCaptureStatus = "inactive";
    this.cachedApiKey = null;
    this.cachedApiKeyProvider = null;
    this._micWarmedAt = 0;
    this._startInProgress = false;
    this._disposed = false;
    this._micOpenReported = false;
    this.preparedMicCapture = new PreparedMicCapture({
      dispose: (prepared) => this._disposePrepared(prepared),
      onActiveChange: () => {
        this._syncMicOpenGate();
        this.onStateChange?.(this.getState());
      },
    });
    const micSettings = getSettings();
    this._micHoldSeconds = Number(micSettings.micWarmHoldSeconds) || 0;
    this._micDeviceKey = micDeviceKey(micSettings);
    this.micStreamHold = new MicStreamHold({
      holdSeconds: this._micHoldSeconds,
      onHoldChange: () => this._syncMicOpenGate(),
      isBusy: () =>
        this.isRecording ||
        this.isStreaming ||
        this.mediaRecorder?.state === "recording" ||
        this.preparedMicCapture.active,
    });

    // Every window owns an AudioManager (dictation and the agent overlay), so
    // the hold has to follow the setting here rather than in one window's hook.
    this._unsubscribeSettings = useSettingsStore.subscribe((state) => {
      if (this.screenCaptureRoute && !this.isScreenRouteCurrent(this.screenCaptureRoute)) {
        this.screenContextPromise = null;
        this.screenCaptureRoute = null;
        window.electronAPI?.invalidateScreenContext?.();
      }
      const holdSeconds = Number(state.micWarmHoldSeconds) || 0;
      if (holdSeconds !== this._micHoldSeconds) {
        this._micHoldSeconds = holdSeconds;
        this.micStreamHold.setHoldSeconds(holdSeconds);
      }
      const deviceKey = micDeviceKey(state);
      if (deviceKey !== this._micDeviceKey) {
        this._micDeviceKey = deviceKey;
        this.cachedMicDeviceId = null;
        this._clearRejectedMicDevice();
        this._micWarmedAt = 0;
        this.cancelPreparedMicCapture();
        this.micStreamHold.drop();
      }
    });

    this._onApiKeyChanged = () => {
      this.cachedApiKey = null;
      this.cachedApiKeyProvider = null;
      // Replace a socket warmed with the previous key now rather than at the next
      // start. A key save in Settings is no reason to open the mic.
      if (!this.isRecording && !this.isProcessing && this.shouldUseStreaming()) {
        this.warmupStreamingConnection({ warmMic: false });
      }
    };
    window.addEventListener("api-key-changed", this._onApiKeyChanged);

    // Invalidate the pinned mic device when the OS adds/removes/suspends inputs.
    // Otherwise wake-after-idle keeps requesting a stale deviceId that yields silence.
    this._onDeviceChange = () => {
      this.cachedMicDeviceId = null;
      this._micWarmedAt = 0;
      this._clearRejectedMicDevice();
      // Opening Bluetooth mics (e.g. AirPods A2DP -> HFP) fires devicechange
      // mid-acquire; cancelling an in-flight prepare kills the new stream and
      // forces a second profile switch. Only discard an idle cached capture.
      if (!this._startInProgress && !this.preparedMicCapture.pending) {
        this.cancelPreparedMicCapture();
      }
      this.micStreamHold.drop();
      if (!this.isStreaming && !this.streamingStartInProgress) {
        this._discardPersistentAudioContext();
      }
      // The main process keeps the OS default mic until told it changed, so
      // re-resolve now, or the next hotkey press would pin the old default.
      window.electronAPI?.getSystemDefaultMicrophone?.({ refresh: true })?.catch(() => {});
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", this._onDeviceChange);
    this._levelBuf = { current: null };
    this.recordingStartTime = null;
    this.reasoningAvailabilityCache = { value: false, expiresAt: 0 };
    this.cachedReasoningPreference = null;
    this.isStreaming = false;
    this.streamingAudioContext = null;
    this.streamingSource = null;
    this.streamingAnalyser = null;
    this.streamingProcessor = null;
    this.streamingStream = null;
    this.streamingCleanupFns = [];
    this.streamingFinalText = "";
    this.streamingPartialText = "";
    this.streamingSupportsLivePartials = true;
    this._geminiLivePartialsByLanguage = new Map();
    this.streamingTextBump = null;
    this.streamingTextDebounce = null;
    this.cachedMicDeviceId = null;
    this._defaultMicLabel = "";
    this._clearRejectedMicDevice();
    this.persistentAudioContext = null;
    this.workletModuleLoaded = false;
    this.workletBlobUrl = null;
    this.streamingStartInProgress = false;
    this._streamingStartSettlementWaiters = [];
    this.stopRequestedDuringStreamingStart = false;
    this._streamingStopPromise = null;
    this._streamingStopMode = null;
    this._connectingCaptureStop = null;
    this._cancelPendingStreamingFinal = null;
    this._streamingSessionGeneration = 0;
    this._streamingCancellationGeneration = 0;
    this._activeTranscriptionAbortController = null;
    this._activeStreamingSessionId = null;
    this._streamingMeteredByCloud = false;
    this._activeStreamingProviderName = null;
    this._activeStreamingConfig = null;
    this._activePipelineOptions = undefined;
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];
    this._recordingSpool = null;
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.translationApplied = false;
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    this._shownCleanupSetupKey = null;
    this._processingCancellationGeneration = 0;
    this._activeProcessingPipeline = null;
    this.screenContextPromise = null;
    this.screenCaptureRoute = null;
    this._clearDictationTargetState();
    this.lastToneAppCategory = null;
    this.toneStyleStartDeadline = 0;
    this.selectionCapturePromise = null;
    this.sttConfig = null;
    this.sttConfigFetchedAt = null;
    // Bumped by invalidateSttConfig, so a fetch issued before it (for the
    // previous account, say) can't install its answer afterwards.
    this.sttConfigGeneration = 0;
    this.streamingFallbackReason = null;
    this._streamingFailoverReason = null;
    this._streamingSpeechGateState = null;
    this.warmupFailureStreak = 0;
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    this._localSpeechGateState = null;
    this._streamingCommitActive = false;
    this._previewFlushResolve = null;
    this._batchSegments = [];
    this._batchPcmTap = null;
    this._rotatingBatchRecorder = null;
    this._rotationResolve = null;
    this._batchStopRequested = false;
    this._cancelRequestedDuringMicRecovery = false;
    this._streamingFallbackSegments = [];
    this._streamingMicSwapPromise = null;
    this.micRecovery = new ActiveMicRecoveryController({
      mediaDevices: navigator.mediaDevices,
      // Recovery waits for the default-mic lookup; a dictation's start and warm-up don't (#2765).
      acquire: async (reason) => {
        try {
          const constraints = await this.getAudioConstraints(
            false,
            reason === "devicechange" || reason === "devicechange-ended",
            true
          );
          this._throwIfDisposed();
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (error) {
          if (this._disposed) throw error;
          logger.debug(
            "Preferred mic unavailable during recovery, falling back to default",
            { error: error.message },
            "audio"
          );
          const fallback = await this.getAudioConstraints(true, false, true);
          this._throwIfDisposed();
          return navigator.mediaDevices.getUserMedia(fallback);
        }
      },
      onRecovered: (replacement, previous) => this.replaceActiveMic(replacement, previous),
      onStatusChange: (status) => this.setMicCaptureStatus(status),
      logger,
      logScope: "audio",
    });
  }

  // A recording's chunks are spooled until its result is saved, so a hung or
  // crashed app can hand the audio back on the next launch (#2073). Recovered
  // audio lands in history, so spool none the user wouldn't keep.
  _startRecordingSpool() {
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    if (!dataRetentionEnabled || audioRetentionDays <= 0) return null;
    return startRecordingSpool(this.translationRequested ? "translation" : null);
  }

  _takeRecordingSpool() {
    const spool = this._recordingSpool;
    this._recordingSpool = null;
    return spool;
  }

  getWorkletBlobUrl() {
    this.workletBlobUrl ||= getPcmStreamingWorkletUrl();
    return this.workletBlobUrl;
  }

  // The dictionary words a prompt keeps, highest priority first: personal words
  // and snippet triggers, then space and workspace words. A caller with a
  // provider request limit passes it and its shared limits. Without one
  // (OpenWhispr Cloud, local engines, the proxied providers) the personal list
  // is sent whole, as it always was, and shared words only fill the Whisper
  // decoder's window beside the script bias, at most PROMPT_HEAD_TERMS terms in
  // all: past the window a decoder never reads them, and the Cloud API's Groq
  // and Gemini routes keep the HEAD of an over-long prompt, which opens with
  // shared words.
  getCustomDictionaryPromptTiers(maxChars, sharedLimits) {
    const settings = getSettings();
    const tiers = getDictionaryHintTiers(settings);
    if (maxChars !== undefined) return selectDictionaryPromptTiers(tiers, maxChars, sharedLimits);
    const scriptBias = this.getWhisperPrompt(settings, null);
    return selectDictionaryPromptTiers(tiers, Infinity, {
      sharedChars: WHISPER_DECODER_PROMPT_CHARS - (scriptBias ? scriptBias.length + 1 : 0),
      sharedWords: MAX_SHARED_KEYTERMS,
      totalTerms: PROMPT_HEAD_TERMS,
    });
  }

  // Personal words and snippet triggers end the prompt, where a Whisper decoder
  // reads (see getCustomDictionaryPromptTiers).
  getCustomDictionaryPrompt(maxChars, sharedLimits) {
    return (
      joinDictionaryPromptTiers(this.getCustomDictionaryPromptTiers(maxChars, sharedLimits)) || null
    );
  }

  // The personal part of getCustomDictionaryPrompt(), which sends it whole, for
  // echo checks.
  getPersonalDictionaryPrompt(settings = getSettings()) {
    return getDictionaryHintTiers(settings)[0].join(", ") || null;
  }

  // Script conversion targets whatever the user ends up pasting: the translation
  // target when translating, otherwise the dictation language. Using the STT
  // language here would force zh-TW source audio back to Traditional even when
  // the user asked to translate into Simplified.
  //
  // Only a completed translate step actually moves text into the target language.
  // When translation is unreachable, skipped or fails, the source transcript is
  // what gets pasted, so it must be scripted as the STT language — otherwise a
  // failed ja → zh-CN run would run Japanese through OpenCC (会議の資料 → 会议の数据).
  getEffectiveOutputLanguage(
    settings,
    transcriptLanguage,
    effectiveTranslationRequested = this.translationRequested
  ) {
    if (effectiveTranslationRequested && this.translationApplied) {
      return settings.translationTargetLanguage || "auto";
    }
    return transcriptLanguage ?? this.getEffectiveSttLanguage(settings);
  }

  // Whisper only accepts language "zh"; script (简体/繁體) is applied here. See #975.
  // No transcript exists yet, so only an explicit zh-CN/zh-TW may bias the prompt.
  getWhisperPrompt(settings = getSettings(), dictionaryPrompt = this.getCustomDictionaryPrompt()) {
    return mergeWhisperPrompt(
      dictionaryPrompt,
      resolveChineseScriptTarget(
        this.getEffectiveSttLanguage(settings),
        settings.chineseScriptPreference
      )
    );
  }

  // Cleanup runs before the translate step, so it still works in the STT language.
  getEffectiveCleanupLanguageContext(settings, transcriptLanguage) {
    return getCleanupLanguageContext(
      transcriptLanguage ?? this.getEffectiveSttLanguage(settings),
      settings.chineseScriptPreference,
      settings.englishVariantPreference
    );
  }

  finalizeChineseScript(
    text,
    settings = getSettings(),
    { afterCleanup = false, transcriptLanguage, effectiveTranslationRequested } = {}
  ) {
    // A selection edit has already applied its explicit language instruction.
    // A dictation-wide script preference must not rewrite that document again.
    if (this.pendingSelectionEdit) return text;
    const target = resolveChineseScriptTarget(
      this.getEffectiveOutputLanguage(
        settings,
        transcriptLanguage,
        effectiveTranslationRequested ?? this.translationRequested
      ),
      settings.chineseScriptPreference,
      text
    );
    return afterCleanup
      ? applyChineseScriptAfterCleanup(text, target)
      : applyChineseScript(text, target);
  }

  finalizeEnglishSpelling(
    text,
    settings = getSettings(),
    { transcriptLanguage, detectedLanguage, effectiveTranslationRequested } = {}
  ) {
    if (this.pendingSelectionEdit) return text;
    const outputLanguage = resolveDetectedEnglishOutputLanguage(
      this.getEffectiveOutputLanguage(settings, transcriptLanguage, effectiveTranslationRequested),
      detectedLanguage
    );
    const target = resolveEnglishVariantTarget(
      outputLanguage,
      settings.englishVariantPreference,
      text
    );
    if (!target) return text;
    return applyEnglishSpelling(text, target, {
      preserveWords: getDictionaryHintWords(settings),
    });
  }

  // Check the dictionary on its own as well as the full prompt: the echo filter needs
  // 70% of the prompt's words to appear, and a Chinese script bias counts as one more
  // word, which alone pushes a one- or two-term dictionary under the threshold.
  // Shared words dilute that share the same way, so when the prompt carried any,
  // an echo of the user's own words is checked on its own too, as it was before
  // shared words existed. Pass the dictionary the request carried (and its
  // personal part) when it was built with its own budget.
  isDictionaryEcho(text, dictionaryPrompt, personalPrompt) {
    if (dictionaryPrompt === undefined) {
      dictionaryPrompt = this.getCustomDictionaryPrompt();
      personalPrompt = this.getPersonalDictionaryPrompt();
    }
    const settings = getSettings();
    const prompts = [dictionaryPrompt];
    if (personalPrompt && personalPrompt !== dictionaryPrompt) prompts.push(personalPrompt);
    return prompts.some(
      (prompt) =>
        matchesDictionaryPrompt(text, prompt) ||
        matchesDictionaryPrompt(text, this.getWhisperPrompt(settings, prompt))
    );
  }

  // Drops a hint list the model recited after the speech (#2581). Pass the
  // prompt the request actually carried: a capped prompt can only echo itself.
  // Snippet triggers beside the dictionary never start or count toward a recital.
  stripTrailingDictionaryEcho(text, sentPrompt) {
    const stripped = stripTrailingDictionaryEcho(text, sentPrompt, this.getCustomDictionaryArray());
    if (stripped !== text) {
      logger.debug(
        "Stripped trailing dictionary echo",
        { originalLength: text.length, strippedLength: stripped.length },
        "transcription"
      );
    }
    return stripped;
  }

  setCallbacks({
    onStateChange,
    onError,
    // Optional: the agent overlay has no dictation toast surface.
    onNoAudio = undefined,
    onTranscriptionComplete,
    onPartialTranscript,
    onStreamingCommit,
    onTranslationFallback,
    onRouteFenced,
  }) {
    this.onStateChange = onStateChange;
    this.onError = onError;
    this.onNoAudio = onNoAudio;
    this.onTranscriptionComplete = onTranscriptionComplete;
    this.onPartialTranscript = onPartialTranscript;
    this.onStreamingCommit = onStreamingCommit;
    this.onTranslationFallback = onTranslationFallback;
    this.onRouteFenced = onRouteFenced;
  }

  // Fail-open: translation degraded/failed but raw text is still pasted. Surface why.
  notifyTranslationFallback(reason, error = null) {
    this.onTranslationFallback?.({ reason, error });
  }

  setMicCaptureStatus(status) {
    if (this.micCaptureStatus === status) return;
    this.micCaptureStatus = status;
    this.onStateChange?.({
      isRecording: this.isRecording,
      isProcessing: this.isProcessing,
      isStreaming: this.isStreaming,
      isPreparing: this.preparedMicCapture.active,
      micCaptureStatus: status,
    });
  }

  async beginMicRecovery(stream) {
    // A stop/cancel can land during the awaits between recorder start and this
    // call; never arm recovery for a recording that already ended.
    if (!this.isRecording) return;
    await this.micRecovery.start(stream, {
      followDefault: followsSystemDefaultMic(getSettings()),
    });
  }

  async replaceActiveMic(replacement, previous) {
    if (!this.isRecording) throw new Error("Recording is no longer active");
    if (this.isStreaming) {
      await this.replaceStreamingMic(replacement, previous);
    } else {
      await this.replaceBatchMic(replacement, previous);
    }
  }

  async mergeRecordedSegments(segments) {
    // Header-only segments carry no audio frames and crash FFmpeg's concat (#871).
    const usable = segments.filter((segment) => segment && !isEmptyRecording(segment.size));
    if (usable.length === 0) return null;
    if (usable.length === 1) return usable[0];
    const payload = await Promise.all(
      usable.map(async (segment) => ({
        buffer: await segment.arrayBuffer(),
        mimeType: segment.type || "audio/webm",
      }))
    );
    const result = await window.electronAPI.mergeAudioSegments(payload);
    if (!result?.success) throw new Error(result?.error || "Failed to merge audio segments");
    return new Blob([result.buffer], { type: result.mimeType });
  }

  getLargestRecordedSegment(segments) {
    return segments
      .filter((segment) => segment && !isEmptyRecording(segment.size))
      .reduce(
        (largest, segment) => (segment.size > (largest?.size || 0) ? segment : largest),
        null
      );
  }

  setVoiceAgentRequested(requested) {
    this.voiceAgentRequested = requested;
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    // No recording must ever see a stale capture (e.g. left over from a
    // cancelled voice-agent recording, even after the setting was turned
    // off). A live voice-agent start re-captures right after this call.
    this.screenContextPromise = null;
    this.screenCaptureRoute = null;
    this._clearDictationTargetState();
    // Same for a prefetched selection: bounded to one recording, so a read taken
    // in an earlier app can never be edited in place by this command.
    this.selectionCapturePromise = null;
  }

  setTranslationRequested(requested) {
    this.translationRequested = requested;
    this.translationApplied = false;
  }

  _clearDictationTargetState() {
    this._toneStyleCaptureGeneration = (this._toneStyleCaptureGeneration || 0) + 1;
    this.toneStylePromise = null;
    this.resolvedDictationTarget = null;
    this.activeRuleLanguageOverride = null;
    this.pendingDeliveryOverrides = null;
    this._targetWaitLeftMs = TARGET_WAIT_BUDGET_MS;
    this._sttLanguageSent = false;
  }

  // In translation mode the STT hint is the configured source language, not
  // the UI-wide preferred language; an explicit per-app language override wins.
  getEffectiveSttLanguage(settings) {
    if (this.activeRuleLanguageOverride) {
      return this.activeRuleLanguageOverride;
    }
    const ruleForcesTranslationOff =
      this.resolvedDictationTarget?.matchedRule?.overrides?.translationTarget === "off";
    if (this.translationRequested && !ruleForcesTranslationOff) {
      return settings.translationSourceLanguage || "auto";
    }
    return settings.preferredLanguage;
  }

  // Kicked off at voice-agent recording start (so the screenshot reflects the
  // invocation moment) and consumed after transcription by the reasoning route.
  beginScreenContextCapture() {
    const route = agentScreenRoute();
    if (!route.automatic) return;
    this.screenCaptureRoute = route.key;
    this.screenContextPromise = window.electronAPI?.captureScreenContext?.() ?? null;
  }

  isScreenRouteCurrent(key) {
    const route = agentScreenRoute();
    return route.automatic && key === this.screenCaptureRoute && key === route.key;
  }

  // Kicked off at voice-agent recording start, alongside the screenshot, so the
  // read resolves while the user is still speaking.
  beginSelectionCapture() {
    this.selectionCapturePromise = window.electronAPI?.captureSelectedText?.() ?? null;
    // Marks the stored promise handled without consuming it: a failure nobody is
    // awaiting yet must not surface as an unhandled rejection, and the awaiting
    // caller must still see the original error.
    this.selectionCapturePromise?.catch(() => {});
  }

  consumeSelectionCapture() {
    const pending = this.selectionCapturePromise;
    this.selectionCapturePromise = null;
    return pending ?? window.electronAPI?.captureSelectedText?.();
  }

  async consumeScreenContext() {
    const pending = this.screenContextPromise;
    const route = this.screenCaptureRoute;
    this.screenContextPromise = null;
    if (!pending) return null;
    try {
      // Capture resolves in well under a second; the race only protects the
      // paste path if the IPC ever hangs.
      const image = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      if (!image) logger.logReasoning("SCREEN_CONTEXT_UNAVAILABLE", {});
      if (!image || !route || !this.isScreenRouteCurrent(route)) return null;
      return { ...image, screenRoute: route };
    } catch {
      return null;
    }
  }

  // Kicked off at dictation start while Tone & Style or any app/website rule is active,
  // so the target app is resolved while the user speaks.
  beginToneStyleCapture() {
    this._clearDictationTargetState();
    const settings = getSettings();
    if (!settings.toneStyleEnabled && !hasEnabledAppRules(settings.appDictationRules)) return;
    const matchers = toMainProcessRuleMatchers(settings.appDictationRules);
    this.toneStylePromise =
      window.electronAPI?.resolveDictationTarget?.(matchers)?.catch(() => null) ?? null;
    // A Hosted STT or language-override start waits at most 250 ms from here for
    // the app, so the wait overlaps the mic opening instead of delaying the cue.
    this.toneStyleStartDeadline = performance.now() + 250;
  }

  // The lookup normally lands while the user speaks. All the waits of one
  // dictation draw on one budget, so a lookup that hangs delays it only once.
  async resolveActiveDictationTarget(maxWaitMs = Infinity) {
    if (this.resolvedDictationTarget != null) return this.resolvedDictationTarget;
    const pending = this.toneStylePromise;
    if (!pending) return null;

    const generation = this._toneStyleCaptureGeneration;
    const timedOut = Symbol("timeout");
    const waitStartedAt = performance.now();
    const target = await Promise.race([
      pending,
      new Promise((resolve) =>
        setTimeout(
          () => resolve(timedOut),
          Math.max(0, Math.min(maxWaitMs, this._targetWaitLeftMs))
        )
      ),
    ]);
    // Guard against a cancelled/previous recording's late IPC resolution clobbering a new recording.
    if (generation !== this._toneStyleCaptureGeneration) return null;
    this._targetWaitLeftMs -= performance.now() - waitStartedAt;
    if (target === timedOut) return null;
    if (this.resolvedDictationTarget != null) return this.resolvedDictationTarget;

    this.toneStylePromise = null;
    const rule = findAppRuleById(getSettings().appDictationRules, target?.matchedRuleId);
    // Found too late to transcribe in the rule's language: cleanup must not be
    // told the transcript is in it either.
    const matchedRule =
      this._sttLanguageSent && rule?.overrides?.language
        ? { ...rule, overrides: { ...rule.overrides, language: undefined } }
        : rule;
    this.resolvedDictationTarget = { appCategory: target?.appCategory ?? null, matchedRule };

    const { language, autoPaste, keepInClipboard } = matchedRule?.overrides ?? {};
    if (language) this.activeRuleLanguageOverride = language;
    if (typeof autoPaste === "boolean" || typeof keepInClipboard === "boolean") {
      this.pendingDeliveryOverrides = {
        ...(typeof autoPaste === "boolean" ? { autoPaste } : {}),
        ...(typeof keepInClipboard === "boolean" ? { keepInClipboard } : {}),
      };
    }
    return this.resolvedDictationTarget;
  }

  // Tone & Style alone needs the app only once cleanup runs (consumeToneStyle),
  // so without rules nothing waits for it here.
  async resolveActiveAppRule(maxWaitMs) {
    if (!hasEnabledAppRules(getSettings().appDictationRules)) return null;
    return (await this.resolveActiveDictationTarget(maxWaitMs))?.matchedRule ?? null;
  }

  _ruleSttLanguages() {
    const { appDictationRules, preferredLanguage } = getSettings();
    return appRuleSttLanguages(appDictationRules, this.translationRequested, preferredLanguage);
  }

  // A rule's language can move a Cloud dictation between streaming and batch
  // (Hosted STT covers 25 languages), and a Cohere server runs one language, so a
  // live preview in another would reload the model for the final transcript. Only
  // then does the start have to know the app before the microphone opens; every
  // other route settles the language with the audio already running.
  appRuleMayChangeStart() {
    if (!this.toneStylePromise) return false;
    const languages = this._ruleSttLanguages();
    const { showTranscriptionPreview, localTranscriptionProvider } = getSettings();
    if (
      showTranscriptionPreview &&
      localTranscriptionProvider === "cohere" &&
      this._runsLocalPreview()
    ) {
      return languages.length > 0;
    }
    const usesStreaming = this.shouldUseStreaming();
    return languages.some(
      (language) => this.shouldUseStreaming(undefined, language) !== usesStreaming
    );
  }

  // Runs right before a recording is transcribed, the last moment a rule's
  // language can count. Only a rule that changes the language is worth a wait.
  async _settleSttLanguage() {
    this._sttLanguageSent = false;
    await this.resolveActiveAppRule(this._ruleSttLanguages().length ? STT_LANGUAGE_WAIT_MS : 0);
    this._sttLanguageSent = true;
  }

  // Consumed by the cleanup route, and by an agent command's rewrite of the
  // selection. An app that can't be told in time reads as other. Filler alone
  // has nothing to restyle, and Cloud fails a custom prompt that leaves nothing.
  async consumeToneStyle(text) {
    if (!this.toneStylePromise && !this.resolvedDictationTarget) return null;
    const target = await this.resolveActiveDictationTarget();
    const settings = getSettings();
    const toneStyle = resolveDictationToneStyle(
      settings.toneStyles,
      target?.appCategory ?? null,
      target?.matchedRule,
      settings.toneStyleEnabled
    );
    if (toneStyle?.customStyle && text !== undefined && isFillerOnly(text)) return null;
    if (toneStyle) {
      logger.logReasoning("TONE_STYLE", {
        appCategory: toneStyle.appCategory,
        tone: toneStyle.tone,
        hasCustomStyle: Boolean(toneStyle.customStyle),
        fromAppRule: Boolean(toneStyle.fromAppRule),
      });
    }
    return toneStyle;
  }

  // An agent-route failure pastes the spoken command verbatim into the focused
  // app — surface that. Cleanup failures stay quiet; raw text is a fine result.
  _notifyAgentReasoningFailed() {
    this.onError?.({
      code: "AGENT_REASONING_FAILED",
      title: "Agent Unavailable",
      messageKey: "hooks.audioRecording.errorDescriptions.agentReasoningFailed",
    });
  }

  // The command still ran, so this is a downgrade notice rather than a failure.
  _notifyScreenContextSkipped() {
    this.onError?.({
      code: "SCREEN_CONTEXT_SKIPPED",
      title: "Screen Context Skipped",
      messageKey: "hooks.audioRecording.errorDescriptions.screenContextSkipped",
      variant: "default",
    });
  }

  isRecordingAllowedByPolicy() {
    const policyState = usePolicyStore.getState();
    return (
      (isManagedTranscriptionActive() ||
        isTranscriptionContextAllowed(
          policyState,
          getSettings(),
          "dictation",
          allowsPersonalDictationCleanup
        )) &&
      (!this.voiceAgentRequested || isAgentAllowed(policyState))
    );
  }

  assertAgentAllowedByPolicy() {
    if (isAgentAllowed(usePolicyStore.getState())) return;
    const error = new Error("AI agent use is restricted by your organization.");
    error.code = "POLICY_RESTRICTED";
    error.messageKey = "common.policyAgentRestricted";
    throw error;
  }

  setSttConfig(config) {
    this.sttConfig = config;
    this.sttConfigFetchedAt = Date.now();
  }

  isSttConfigStale(now = Date.now()) {
    // Re-check opt-in language experiments frequently so a server rollback
    // takes effect on the next recording after at most 30 s of cached config.
    const ttl =
      hasHostedSttExperiment(this.sttConfig) || this.sttConfig?.optionalBatchModels?.length
        ? STT_EXPERIMENT_CONFIG_TTL_MS
        : STT_CONFIG_TTL_MS;
    return !this.sttConfig || !this.sttConfigFetchedAt || now - this.sttConfigFetchedAt > ttl;
  }

  invalidateSttConfig() {
    this.sttConfig = null;
    this.sttConfigFetchedAt = null;
    this.sttConfigGeneration += 1;
    this._geminiLivePartialsByLanguage?.clear();
  }

  _geminiLivePartialsLanguageKey(settings = getSettings()) {
    const normalized = buildStreamingSessionOptions({
      providerName: "gemini",
      settings,
      language: this.getEffectiveSttLanguage(settings),
    }).language;
    return normalized || "auto";
  }

  _resolveInitialStreamingPreviewSupport(providerName, settings) {
    if (!shouldDisplayDictationPreview(settings.showTranscriptionPreview, this.voiceAgentRequested))
      return "disabled";
    if (providerName === "tinfoil-realtime") return "disabled";
    if (providerName === HOSTED_STT_PROVIDER) return "unsupported";
    if (settings.cloudTranscriptionMode === "byok") return "supported";
    if (settings.cloudTranscriptionMode === "openwhispr") {
      if (providerName !== "gemini") return "supported";
      const cached = this._geminiLivePartialsByLanguage?.get(
        this._geminiLivePartialsLanguageKey(settings)
      );
      if (cached === true) return "supported";
      if (cached === false) return "unsupported";
      return "pending";
    }
    return "disabled";
  }

  getStreamingProvider(name) {
    const provider = STREAMING_PROVIDERS[name];
    const liveCaptureId = this._activeStreamingConfig?.liveCapture?.id;
    if ((name === "openai-realtime" || name === "elevenlabs-realtime") && liveCaptureId) {
      return {
        ...provider,
        send: (buffer) => window.electronAPI.dictationRealtimeSend(buffer, liveCaptureId),
        stop: () => window.electronAPI.dictationRealtimeStop(liveCaptureId),
        abort: () => window.electronAPI.dictationRealtimeAbort(liveCaptureId),
      };
    }
    const captureId = this._activeStreamingConfig?.sarvamCaptureId;
    if (name === "sarvam" && captureId) {
      return {
        ...provider,
        send: (buffer) => window.electronAPI.dictationRealtimeSend(buffer, captureId),
        finalize: () => window.electronAPI.dictationRealtimeFinalize(captureId),
        stop: () => window.electronAPI.dictationRealtimeStop(captureId),
      };
    }
    return provider;
  }

  // The provider the active streaming session started on. The sttConfig can be
  // refreshed mid-recording and resolve a different provider, but the open
  // socket, its final and its disconnect belong to the one that started.
  getActiveStreamingProviderName() {
    return this._activeStreamingProviderName ?? this.getStreamingProviderName();
  }

  // Only the session that set the active fields clears them: a newer start
  // may already own them.
  _endStreamingSession(sessionId) {
    if (this._activeStreamingSessionId !== sessionId) return;
    this._activeStreamingSessionId = null;
    this._activeStreamingProviderName = null;
    this._activeStreamingConfig?.unsubscribeAccountRetirement?.();
    if (this._activeStreamingConfig?.sarvamCaptureId)
      window.electronAPI?.releaseSarvamDictation?.(this._activeStreamingConfig.sarvamCaptureId);
    this._activeStreamingConfig = null;
    this._cancelPendingStreamingFinal = null;
    this._connectingCaptureStop = null;
    this._activePipelineOptions = undefined;
    this._assemblyAiAudioQueue?.cancel();
    this._assemblyAiAudioQueue = null;
    this._earlyStreamingCaptureStop = null;
  }

  getStreamingProviderName() {
    // Every AudioManager instance records dictation; notes and meetings have
    // their own routing, so the context is a literal here.
    const settings = getSettings();
    const name = resolveStreamingProviderName({
      settings,
      context: "dictation",
      sttConfig: this.sttConfig,
      language: this.getEffectiveSttLanguage(settings),
    });
    // A server-driven sttConfig.streamingProvider we don't recognize must fall
    // back to a provider we can run — and the reported name must match the
    // channel bindings actually used, so the main process is never handed a
    // provider id it would fail closed on.
    return STREAMING_PROVIDERS[name] ? name : defaultStreamingProviderName("dictation");
  }

  _clearRejectedMicDevice() {
    this.rejectedMicDeviceId = null;
    this._micRejectionCount = 0;
    this._rejectedMicExpiresAt = 0;
  }

  // Null once the cooldown is over; the device and its count stay, so another
  // rejection waits longer.
  _getActiveRejectedMicDeviceId() {
    return Date.now() < this._rejectedMicExpiresAt ? this.rejectedMicDeviceId : null;
  }

  _rejectMicDevice(deviceId) {
    if (!deviceId) return;
    if (deviceId !== this.rejectedMicDeviceId) this._clearRejectedMicDevice();
    const cooldownMs =
      REJECTED_MIC_COOLDOWN_MS * REJECTED_MIC_COOLDOWN_GROWTH ** this._micRejectionCount;
    this.rejectedMicDeviceId = deviceId;
    this._micRejectionCount += 1;
    this._rejectedMicExpiresAt = Date.now() + cooldownMs;
    logger.warn(
      "Temporarily bypassing silent microphone; falling back to system default",
      {
        deviceId: deviceId.slice(0, 20) + "...",
        cooldownMs,
      },
      "audio"
    );
  }

  async getAudioConstraints(
    forceDefaultMic = false,
    refreshSystemDefault = false,
    waitForSystemDefault = false
  ) {
    const settings = getSettings();
    const noProcessing = TRANSCRIPTION_AUDIO_CONSTRAINTS;
    const rejectedMicDeviceId = this._getActiveRejectedMicDeviceId();

    if (
      !forceDefaultMic &&
      !refreshSystemDefault &&
      this.cachedMicDeviceId &&
      this.cachedMicDeviceId !== rejectedMicDeviceId
    ) {
      return {
        audio: { deviceId: { exact: this.cachedMicDeviceId }, ...noProcessing },
      };
    }

    try {
      const resolution = await resolvePreferredMicrophone({
        settings,
        forceSystemDefault: forceDefaultMic,
        refreshSystemDefault: forceDefaultMic || refreshSystemDefault,
        waitForSystemDefault,
      });
      const deviceId = resolution.device?.deviceId;

      if (deviceId && deviceId !== rejectedMicDeviceId) {
        // The default is a stand-in when forced, so the next press resolves again.
        if (!forceDefaultMic && isCacheableMicrophoneResolution(resolution)) {
          this.cachedMicDeviceId = deviceId;
        }
        if (deviceId === "default") this._defaultMicLabel = resolution.device.label;
        logger.debug(
          "Resolved microphone input",
          {
            mode: resolution.mode,
            status: resolution.status,
            label: resolution.device.label,
          },
          "audio"
        );
        return { audio: { deviceId: { exact: deviceId }, ...noProcessing } };
      }

      if (deviceId && deviceId === rejectedMicDeviceId) {
        logger.warn(
          "Selected microphone is in temporary silent-device cooldown; using browser fallback",
          {
            mode: resolution.mode,
            label: resolution.device.label,
            remainingMs: this._rejectedMicExpiresAt - Date.now(),
          },
          "audio"
        );
      } else {
        logger.debug(
          "Microphone selection could not be pinned; using browser fallback",
          { mode: resolution.mode, status: resolution.status },
          "audio"
        );
      }
    } catch (error) {
      logger.debug(
        "Failed to resolve microphone selection; using browser fallback",
        { error: error.message },
        "audio"
      );
    }

    return { audio: { ...noProcessing } };
  }

  // Chromium rotates device IDs, so a mic that just failed to open may be listed
  // under a new one. Otherwise only the default is left to try.
  async _getStartConstraints(forceDefaultMic, staleMicDeviceId) {
    const constraints = await this.getAudioConstraints(forceDefaultMic);
    if (forceDefaultMic || !staleMicDeviceId) return constraints;
    const deviceId = constraints.audio.deviceId?.exact;
    return deviceId && deviceId !== staleMicDeviceId ? constraints : this.getAudioConstraints(true);
  }

  async cacheMicrophoneDeviceId() {
    if (this.cachedMicDeviceId) return; // Already cached

    try {
      const resolution = await resolvePreferredMicrophone({ settings: getSettings() });
      if (isCacheableMicrophoneResolution(resolution)) {
        this.cachedMicDeviceId = resolution.device.deviceId;
        logger.debug(
          "Microphone device ID pre-cached",
          { mode: resolution.mode, status: resolution.status },
          "audio"
        );
      }
    } catch (error) {
      logger.debug("Failed to pre-cache microphone device ID", { error: error.message }, "audio");
    }
  }

  // Open the mic the moment a dictation is likely (push-to-talk key-down,
  // toggle press) and hand the same stream — plus everything its pre-roll
  // recorder already captured — to the real recording. Replaces the one-shot
  // warmupMicDriver (#845): a raced warm-up never resolved before the
  // recording's own open, so it only ever added a concurrent double open.
  async prepareMicCapture() {
    // Preparing opens the device, so it answers to the same policy as the
    // recording it anticipates — otherwise a blocked user's key-down would
    // still light the mic and buffer pre-roll.
    if (this._disposed || !this.isRecordingAllowedByPolicy()) return null;
    // A start already awaiting the mic open leaves isRecording false for as long
    // as that open takes, so without this guard a second prepare would open the
    // device again and buffer a pre-roll no recording ever answers.
    if (
      this._startInProgress ||
      this.isRecording ||
      this.isProcessing ||
      this.isStreaming ||
      this._streamingStopPromise ||
      this.mediaRecorder?.state === "recording"
    ) {
      return null;
    }
    try {
      const prepared = await this.preparedMicCapture.prepare(async () => {
        // Built before the mic opens so its graph is rendering by the time the
        // pre-roll recorder starts; a tap attached later misses the first frames.
        const pcmTap = this._startPcmTap();
        try {
          const constraints = await this.getAudioConstraints();
          const stream = await this._acquireCaptureStream(constraints);
          const value = {
            stream,
            constraints,
            recorder: null,
            chunks: [],
            pcmTap: null,
            startedAt: Date.now(),
          };
          if (!this.shouldUseStreaming()) this._startPreRollRecorder(value, pcmTap);
          if (!value.pcmTap) pcmTap?.close();
          return value;
        } catch (error) {
          pcmTap?.close();
          throw error;
        }
      });
      if (prepared) {
        logger.debug("Microphone capture prepared", { preRoll: !!prepared.recorder }, "audio");
      }
      return prepared;
    } catch (e) {
      logger.debug("Mic capture preparation failed (non-critical)", { error: e.message }, "audio");
      return null;
    }
  }

  cancelPreparedMicCapture() {
    this.preparedMicCapture.cancel();
  }

  // Tells the main process whether this renderer is holding the mic open outside
  // a recording — an idle hold or a prepared capture. Recordings are gated by
  // setUserRecording instead. Without this the device-global macOS/Linux mic
  // signal reports our own capture as a meeting.
  _syncMicOpenGate() {
    const open = this.micStreamHold.active || this.preparedMicCapture.active;
    if (open === this._micOpenReported) return;
    this._micOpenReported = open;
    window.electronAPI?.micWarmHoldChanged?.(open);
  }

  _disposePrepared(prepared) {
    if (!prepared) return;
    disposePreparedCapture(prepared);
    this._markCaptureStreamReleased();
  }

  // Record from the instant the prepared stream delivers frames. If the hold
  // guard confirms a real dictation these chunks become the recording's opening;
  // a cancel discards them without the audio ever leaving the renderer.
  _startPreRollRecorder(prepared, pcmTap) {
    try {
      const recorder = new MediaRecorder(prepared.stream);
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) prepared.chunks.push(event.data);
      };
      recorder.start(RECORDING_TIMESLICE_MS);
      pcmTap?.attach(prepared.stream);
      prepared.recorder = recorder;
      prepared.pcmTap = pcmTap;
    } catch (e) {
      logger.debug("Pre-roll recorder unavailable", { error: e.message }, "audio");
    }
  }

  // Managed enterprise STT outranks the local lane, so the local engine never
  // sees this recording, and its refusal must not stop the enterprise route.
  _runsLocalPreview() {
    return Boolean(getSettings().useLocalWhisper) && !getManagedTranscriptionResolution();
  }

  // Offline local engines decode a renderer-captured 16 kHz WAV as-is, so the
  // batch recorder gets a PCM shadow (PcmTap). Online models commit their own
  // stream and every cloud lane wants the smaller WebM, so those get none.
  _startPcmTap() {
    const settings = getSettings();
    const { useLocalWhisper, localTranscriptionProvider, parakeetModel } = settings;
    const offlineLocal =
      useLocalWhisper &&
      !getManagedTranscriptionResolution() &&
      !(localTranscriptionProvider === "nvidia" && isOnlineParakeetModel(parakeetModel));
    if (!offlineLocal) return null;
    const enableMacWindowCache =
      localTranscriptionProvider === "nvidia" &&
      Boolean(parakeetModel) &&
      getPlatform() === "darwin" &&
      typeof window !== "undefined" &&
      typeof window.electronAPI?.transcribeLocalParakeet === "function";
    try {
      return new PcmTap(
        this.getWorkletBlobUrl(),
        enableMacWindowCache
          ? {
              onCheckpoint: (wavBuffer, session) => {
                if (!this.isRecording) return { skipped: true };
                const current = getSettings();
                return window.electronAPI.transcribeLocalParakeet(wavBuffer, {
                  model: current.parakeetModel || parakeetModel,
                  language: getBaseLanguageCode(this.getEffectiveSttLanguage(current)),
                  session,
                  cacheOnly: true,
                });
              },
            }
          : undefined
      );
    } catch (e) {
      logger.debug("PCM tap unavailable", { error: e.message }, "audio");
      return null;
    }
  }

  _closeBatchPcmTap() {
    this._batchPcmTap?.close();
    this._batchPcmTap = null;
  }

  // "default" names whichever input the OS uses, so its key carries that input's
  // label: a default that switches while the mic opens must not be held as the new one.
  _constraintsKey(constraints) {
    const key = JSON.stringify(constraints?.audio ?? constraints ?? {});
    return constraints?.audio?.deviceId?.exact === "default" ? key + this._defaultMicLabel : key;
  }

  _stampMicWarm() {
    this._micWarmedAt = Date.now();
  }

  // Every capture-stream release funnels through here: the driver was
  // demonstrably open, so stamp warmth (a free warm window for the next open,
  // replacing #1284's post-transcription re-warm and its extra device open)
  // and restart the idle-hold countdown.
  _markCaptureStreamReleased() {
    this._stampMicWarm();
    this.micStreamHold.touch();
  }

  // A late open must never repopulate a discarded manager's warm mic hold.
  _throwIfDisposed(stream) {
    if (!this._disposed) return;
    stream?.getTracks().forEach((track) => track.stop());
    throw new DOMException("Capture cancelled", "AbortError");
  }

  async _acquireCaptureStream(constraints) {
    this._throwIfDisposed();
    const key = this._constraintsKey(constraints);
    const held = this.micStreamHold.acquireClone(key);
    if (held) {
      this._stampMicWarm();
      return held;
    }
    const rawStream = await navigator.mediaDevices.getUserMedia(constraints);
    this._throwIfDisposed(rawStream);
    let fellBack = false;
    const stream = await this.acquireHealthyMicStream(rawStream, constraints, () => {
      fellBack = true;
    });
    this._throwIfDisposed(stream);
    this._stampMicWarm();
    const micDeviceId = constraints.audio?.deviceId?.exact ?? null;
    if (!fellBack && micDeviceId === this.rejectedMicDeviceId) this._clearRejectedMicDevice();
    // A fallback is held under the unpinned constraints the cooldown asks for, not
    // as the rejected mic, so that mic is tried again once the cooldown is over.
    return this.micStreamHold.adoptAndClone(
      stream,
      fellBack ? this._constraintsKey({ audio: TRANSCRIPTION_AUDIO_CONSTRAINTS }) : key
    );
  }

  // TTL-gated warm-up used only by the streaming-connection warm-up. The
  // recording paths never warm-then-discard — they open once via
  // prepareMicCapture and keep the stream. A stream resolving past the deadline
  // still stamps warmth: the driver did come up, which is exactly what the
  // slowest machines need recorded (#845).
  async _warmMicDriverIfCold(logCategory) {
    // A held master already has the driver up; opening a second device to prove
    // it is the concurrent double open this replaced.
    if (this.micStreamHold.active) {
      this._stampMicWarm();
      return;
    }
    if (isMicWarm(this._micWarmedAt, Date.now())) return;
    try {
      const constraints = await this.getAudioConstraints();
      if (this._disposed) return;
      const streamPromise = navigator.mediaDevices.getUserMedia(constraints);
      streamPromise
        .then((stream) => {
          stream.getTracks().forEach((track) => track.stop());
          this._stampMicWarm();
        })
        .catch(() => {});
      let timer = null;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("mic warmup timed out")),
          WARMUP_ACQUIRE_TIMEOUT_MS
        );
      });
      try {
        await Promise.race([streamPromise, deadline]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      logger.debug("Microphone driver pre-warmed", {}, logCategory);
    } catch (e) {
      logger.debug("Mic driver warmup failed (non-critical)", { error: e.message }, logCategory);
    }
  }

  // Recovers a dead/muted capture: retries the same device, then hops to the OS default,
  // temporarily bypassing a silent pinned device. Throws MicUnusableError when no
  // input delivers audio. See #1152.
  async acquireHealthyMicStream(rawStream, constraints, onFallback) {
    const pinnedMicDeviceId = constraints.audio?.deviceId?.exact ?? null;
    let fallbackMicUnusable = false;
    const retryConstraints = async (forceDefault = false) => {
      const next = await this.getAudioConstraints(forceDefault);
      this._throwIfDisposed();
      return next;
    };
    const stream = await reacquireIfDead(
      rawStream,
      () => {
        this.cachedMicDeviceId = null;
        return retryConstraints();
      },
      logger,
      // Unpinned opens too, otherwise a muted default records silence unnoticed.
      {
        getConstraints: () => retryConstraints(true),
        onDeviceRejected: () => {
          onFallback?.();
          this._rejectMicDevice(pinnedMicDeviceId);
        },
        onFallbackUnusable: () => {
          fallbackMicUnusable = true;
        },
      }
    );

    if (fallbackMicUnusable) {
      stream.getTracks().forEach((track) => track.stop());
      const micError = new Error("No microphone is delivering audio");
      micError.name = "MicUnusableError";
      throw micError;
    }

    return stream;
  }

  async startRecording(
    forceDefaultMic = false,
    sameOwner = captureInferenceOwner(DICTATION_INFERENCE_SCOPES),
    { staleMicDeviceId = null } = {}
  ) {
    let prepared = null;
    let preparedAdopted = false;
    let freshTap = null;
    let constraints = null;
    if (this._disposed) return false;
    this._startInProgress = true;
    try {
      if (!this.isRecordingAllowedByPolicy()) {
        logger.warn("Recording blocked by workspace policy", {}, "audio");
        return false;
      }
      if (
        this.isRecording ||
        this.isProcessing ||
        this.isStreaming ||
        this._streamingStopPromise ||
        this.mediaRecorder?.state === "recording"
      ) {
        return false;
      }

      this._recordingOwner = sameOwner;
      const activationGeneration = this._activationCaptureGeneration ?? 0;
      if (
        !sameOwner() ||
        !(await this._beginActivationCapture()) ||
        activationGeneration !== (this._activationCaptureGeneration ?? 0)
      )
        return false;
      const startRequestedAt = performance.now();
      prepared = forceDefaultMic || staleMicDeviceId ? null : await this.preparedMicCapture.take();
      constraints =
        prepared?.constraints ??
        (await this._getStartConstraints(forceDefaultMic, staleMicDeviceId));
      // Without a prepared capture the tap starts here, before the mic opens.
      freshTap = prepared ? null : this._startPcmTap();
      const micStream = prepared?.stream ?? (await this._acquireCaptureStream(constraints));
      if (this._disposed || !sameOwner()) {
        if (prepared) this._disposePrepared(prepared);
        else {
          freshTap?.close();
          micStream.getTracks().forEach((track) => track.stop());
          this._markCaptureStreamReleased();
        }
        this._cancelActivationCapture(this._takeActivationCapture());
        return false;
      }
      const micReadyAt = performance.now();

      const audioTrack = micStream.getAudioTracks()[0];

      if (audioTrack) {
        const settings = audioTrack.getSettings();
        logger.info(
          "Recording started with microphone",
          {
            label: audioTrack.label,
            deviceId: settings.deviceId?.slice(0, 20) + "...",
            sampleRate: settings.sampleRate,
            channelCount: settings.channelCount,
            muted: audioTrack.muted,
            readyState: audioTrack.readyState,
          },
          "audio"
        );
      }

      try {
        this._silenceCtx = new AudioContext();
        if (this._silenceCtx.state === "suspended") {
          // Not awaited — resume() can hang when the output device is wedged.
          this._silenceCtx.resume().catch(() => {});
        }
        this._silenceAnalyser = this._silenceCtx.createAnalyser();
        this._silenceAnalyser.fftSize = 2048;
        this._silenceSource = this._silenceCtx.createMediaStreamSource(micStream);
        this._silenceSource.connect(this._silenceAnalyser);
        this._localSpeechGateState = createLocalSpeechGateState();
        const dataArray = new Uint8Array(this._silenceAnalyser.fftSize);
        this._silenceInterval = setInterval(() => {
          // A stalled context reads flat silence; recording no windows fails the gate open.
          if (this._silenceCtx?.state !== "running") return;
          this._silenceAnalyser.getByteTimeDomainData(dataArray);
          let sum = 0;
          let peak = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const v = (dataArray[i] - 128) / 128;
            sum += v * v;
            const abs = Math.abs(v);
            if (abs > peak) peak = abs;
          }
          const rms = Math.sqrt(sum / dataArray.length);
          recordLocalSpeechWindow(this._localSpeechGateState, rms, peak);
        }, 100);
      } catch (e) {
        logger.warn("Audio level gate setup failed, skipping", { error: e.message }, "audio");
        this._localSpeechGateState = null;
      }

      this.audioChunks = [];
      this._batchSegments = [];
      this._closeBatchPcmTap();
      this._batchStopRequested = false;
      this._cancelRequestedDuringMicRecovery = false;
      this._receivedAudioData = false;
      const preRollUsable =
        prepared?.recorder?.state === "recording" &&
        Date.now() - prepared.startedAt <= PRE_ROLL_MAX_AGE_MS;
      if (!preRollUsable) discardPreRoll(prepared);
      const preRoll = preRollUsable
        ? { recorder: prepared.recorder, chunks: prepared.chunks }
        : null;
      // Pre-roll audio is part of the recording, so the reported duration
      // starts when the prepared stream started — but only when its recorder
      // was adopted; a prepared stream without pre-roll contributes no audio
      // before this point, and back-dating would inflate durationSeconds.
      this.recordingStartTime = preRoll ? prepared.startedAt : Date.now();
      // The tap shadows the recorder from its first frame: the pre-roll's own,
      // or the one built before the mic opened. A tap started now would miss
      // the opening, so an unusable pre-roll leaves the WebM path in charge.
      this._batchPcmTap = preRoll ? prepared.pcmTap : freshTap;
      this._recordingSpool = this._startRecordingSpool();
      this.createBatchRecorder(micStream, preRoll);
      freshTap?.attach(micStream);
      preparedAdopted = true;
      this.isRecording = true;
      this.onStateChange?.({
        isRecording: true,
        isProcessing: false,
        micCaptureStatus: "active",
      });
      logger.info(
        "Recording start timing",
        {
          micReadyMs: Math.round(micReadyAt - startRequestedAt),
          totalMs: Math.round(performance.now() - startRequestedAt),
          usedPreparedCapture: !!prepared,
          preparedAgeMs: prepared?.startedAt ? Date.now() - prepared.startedAt : 0,
        },
        "audio"
      );

      const {
        showTranscriptionPreview,
        useLocalWhisper,
        localTranscriptionProvider,
        whisperModel,
        parakeetModel,
        cohereModel,
      } = getSettings();
      const isNvidia = localTranscriptionProvider === "nvidia";
      // Online models stream+commit during capture, so PCM runs even with preview off.
      const streamingCommit = useLocalWhisper && isNvidia && isOnlineParakeetModel(parakeetModel);
      this._streamingCommitActive = false;
      if (this._runsLocalPreview() && (showTranscriptionPreview || streamingCommit)) {
        try {
          this._previewAudioContext = new AudioContext({ sampleRate: 16000 });
          this._previewSource = this._previewAudioContext.createMediaStreamSource(micStream);
          await this._previewAudioContext.audioWorklet.addModule(this.getWorkletBlobUrl());
          // The recorder's stop event can lag behind cleanup. Never restart
          // preview or mic recovery on its already released stream.
          if (this._disposed) return false;
          if (!sameOwner()) {
            this.cancelRecording();
            return false;
          }

          this._previewProcessor = new AudioWorkletNode(
            this._previewAudioContext,
            "pcm-streaming-processor",
            { channelCount: 1, channelCountMode: "explicit" }
          );
          this._previewProcessor.port.onmessage = (event) => {
            if (event.data === "flushed") {
              this._previewFlushResolve?.();
              return;
            }
            if (sameOwner()) window.electronAPI?.sendDictationPreviewAudio?.(event.data);
          };
          this._previewSource.connect(this._previewProcessor);

          const model = isNvidia
            ? parakeetModel
            : localTranscriptionProvider === "cohere"
              ? cohereModel
              : whisperModel;
          const language = getBaseLanguageCode(this.getEffectiveSttLanguage(getSettings()));
          window.electronAPI?.startDictationPreview?.({
            provider: localTranscriptionProvider,
            model,
            language,
            display: shouldDisplayDictationPreview(
              showTranscriptionPreview,
              this.voiceAgentRequested
            ),
          });
          this._streamingCommitActive = streamingCommit;
        } catch (e) {
          if (this._disposed) return false;
          logger.warn("Preview worklet setup failed", { error: e.message }, "audio");
        }
      }

      await this.beginMicRecovery(micStream);
      return !this._disposed;
    } catch (error) {
      this._cancelActivationCapture(this._takeActivationCapture());
      // A prepared value the recording never adopted still owns a live stream
      // (and possibly a pre-roll recorder); release it before any retry.
      freshTap?.close();
      if (prepared && !preparedAdopted) this._disposePrepared(prepared);
      const attemptedDeviceId = constraints?.audio?.deviceId?.exact ?? null;
      if (
        isStaleDeviceError(error) &&
        !forceDefaultMic &&
        attemptedDeviceId &&
        attemptedDeviceId !== "default"
      ) {
        // Pinned mic is gone (Chromium rotates IDs / device unplugged). Retry on its new ID,
        // then once on the default mic. See #900.
        const useDefaultMic = Boolean(staleMicDeviceId);
        this.cachedMicDeviceId = null;
        logger.warn("Pinned microphone unavailable, retrying", { useDefaultMic }, "audio");
        return this.startRecording(useDefaultMic, sameOwner, {
          staleMicDeviceId: attemptedDeviceId,
        });
      }

      this._clearDictationTargetState();
      this.onError?.(
        describeMicStartError(error) ?? {
          title: "Recording Error",
          description: `Failed to access microphone: ${error.message}`,
        }
      );
      return false;
    } finally {
      this._startInProgress = false;
    }
  }

  createBatchRecorder(micStream, adoption = null) {
    // Adopting the pre-roll recorder keeps every chunk captured since key-down:
    // rebinding the handlers below transfers ownership with no gap and no
    // re-encode, and the seeded chunks become the recording's opening.
    const recorder = adoption?.recorder ?? new MediaRecorder(micStream);
    const segmentChunks = adoption ? [...adoption.chunks] : [];
    if (segmentChunks.length > 0) {
      this._receivedAudioData = true;
      // The speech-gate analyser only attaches at recording start, so it never
      // measured these frames. Fail the gate open rather than let it discard a
      // short utterance spoken entirely in pre-roll (#845).
      this._localSpeechGateState = null;
    }
    this.mediaRecorder = recorder;
    this.audioChunks = segmentChunks;
    this.recordingMimeType = recorder.mimeType || "audio/webm";
    // Bound to this recorder: its last chunk lands after a cancel, when the
    // manager may already belong to the next recording.
    const spoolChunk = this._recordingSpool?.addSegment(this.recordingMimeType);
    segmentChunks.forEach((chunk) => spoolChunk?.(chunk));

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        this._receivedAudioData = true;
        segmentChunks.push(event.data);
        spoolChunk?.(event.data);
      }
    };

    recorder.onstop = async () => {
      const segment = new Blob(segmentChunks, { type: recorder.mimeType || "audio/webm" });
      segmentChunks.length = 0;
      const rotating = this._rotatingBatchRecorder === recorder;
      // The recorder also stops on its own when its mic track dies (the stream
      // goes inactive). While recovery is armed, treat that like a rotation:
      // bank the segment and keep the recording alive for the replacement mic.
      if (rotating || this.micRecovery.started) {
        if (segment.size > 0) this._batchSegments.push(segment);
        micStream.getTracks().forEach((track) => track.stop());
        this._markCaptureStreamReleased();
        if (rotating) {
          this._rotatingBatchRecorder = null;
          this._rotationResolve?.();
          this._rotationResolve = null;
        } else {
          void this.micRecovery.recover("recorder-stopped");
        }
        return;
      }

      micStream.getTracks().forEach((track) => track.stop());
      this._markCaptureStreamReleased();
      await this.finalizeBatchRecording(segment);
    };

    if (!adoption) recorder.start(RECORDING_TIMESLICE_MS);
    return recorder;
  }

  async finalizeBatchRecording(finalSegment) {
    // Taken now, so a cancelled pipeline that settles late can't end the next
    // recording's spool.
    const spool = this._takeRecordingSpool();
    const activationCapture = this._takeActivationCapture();
    try {
      if (activationCapture)
        void window.electronAPI?.stopActivationCapture?.(activationCapture).catch(() => {});
      await this._finalizeBatchRecording(finalSegment, activationCapture);
    } finally {
      this._cancelActivationCapture(activationCapture);
      spool?.finish();
    }
  }

  async _finalizeBatchRecording(finalSegment, activationCapture = null) {
    const processingPipeline = this._startProcessingPipeline();
    processingPipeline.activationCapture = activationCapture;
    const wasCancelled = () => this._shouldAbandonProcessingPipeline(processingPipeline);
    this.micRecovery.stop();
    this.teardownSpeechGate();
    const previewStopPromise = this.cleanupPreview({
      showCleanup: this.shouldShowPreviewCleanupState(),
    });
    const rawWavPromise = this._batchPcmTap?.stop();
    this._batchPcmTap = null;
    this.isRecording = false;
    this.isProcessing = true;
    this.onStateChange?.({
      isRecording: false,
      isProcessing: true,
      micCaptureStatus: "inactive",
    });

    const segments = finalSegment ? [...this._batchSegments, finalSegment] : this._batchSegments;
    this._batchSegments = [];
    const segmentsCount = segments.filter((segment) => segment?.size > 0).length;
    const durationSeconds = this.recordingStartTime
      ? (Date.now() - this.recordingStartTime) / 1000
      : null;
    const analyticsOccurredAt = new Date(this.recordingStartTime || Date.now()).toISOString();
    const abandonBatch = async (blob = null) => {
      if (!processingPipeline.sameOwner()) {
        const recoverable = blob?.size ? blob : this.getLargestRecordedSegment(segments);
        processingPipeline.resultHandled = this._keepRouteFencedDictation(
          processingPipeline.sameOwner,
          { durationSeconds, analyticsOccurredAt },
          "",
          recoverable?.size ? recoverable : null
        );
        await processingPipeline.resultHandled;
      }
      this.recordingStartTime = null;
      this._settleProcessingPipeline(processingPipeline);
    };
    let audioBlob = null;
    let salvagedRecording = false;
    try {
      audioBlob = await this.mergeRecordedSegments(segments);
    } catch (error) {
      if (wasCancelled()) {
        await abandonBatch();
        return;
      }
      logger.error("Failed to assemble recovered recording", { error: error.message }, "audio");
      // Salvage the largest segment rather than dropping the whole recording.
      audioBlob = this.getLargestRecordedSegment(segments);
      salvagedRecording = !!audioBlob;
    }
    if (wasCancelled()) {
      await abandonBatch(audioBlob);
      return;
    }
    audioBlob = audioBlob || new Blob([], { type: this.recordingMimeType || "audio/webm" });
    this.lastAudioBlob = audioBlob;

    logger.info(
      "Recording stopped",
      {
        blobSize: audioBlob.size,
        blobType: audioBlob.type,
        segmentsCount,
      },
      "audio"
    );

    this.recordingStartTime = null;
    const recordingCheck = evaluateFinishedRecording({
      blobSize: audioBlob.size,
      receivedAudioData: this._receivedAudioData,
    });
    if (!recordingCheck.usable) {
      logger.info(
        "Dropping degenerate recording before transcription",
        {
          blobSize: audioBlob.size,
          reason: recordingCheck.reason,
          receivedAudioData: this._receivedAudioData,
        },
        "audio"
      );
      if (!this._settleProcessingPipeline(processingPipeline)) return;
      this._localSpeechGateState = null;
      this.onTranscriptionComplete?.({ success: true, text: "" });
      return;
    }
    // A preview policy refusal also forbids decoding the full recording.
    const previewStop = await previewStopPromise;
    if (wasCancelled()) {
      await abandonBatch(audioBlob);
      return;
    }
    this._streamingCommitActive = false;
    const rawWav = await rawWavPromise;
    if (wasCancelled()) {
      await abandonBatch(audioBlob);
      return;
    }

    await this.processAudio(
      audioBlob,
      {
        durationSeconds,
        analyticsOccurredAt,
        ...(salvagedRecording ? { salvagedRecording: true } : {}),
        ...(previewStop?.streamed ? { streamedText: previewStop.text } : {}),
        ...(isTranscriptionPolicyRefusal(previewStop) ? { localPolicyRefusal: previewStop } : {}),
        ...(rawWav ? { rawWav } : {}),
      },
      processingPipeline
    );
    await processingPipeline.resultHandled;
  }

  async replaceBatchMic(replacement) {
    try {
      const recorder = this.mediaRecorder;
      if (!recorder) throw new Error("Batch recorder is no longer active");
      // An auto-stopped recorder (mic track died) already banked its segment in
      // onstop; only a live recorder needs the explicit rotation handshake.
      if (recorder.state === "recording") {
        await new Promise((resolve) => {
          this._rotatingBatchRecorder = recorder;
          this._rotationResolve = resolve;
          recorder.stop();
        });
      }
      if (!this.isRecording) throw new Error("Recording stopped during microphone recovery");

      this._silenceSource?.disconnect();
      if (this._silenceCtx && this._silenceAnalyser) {
        this._silenceSource = this._silenceCtx.createMediaStreamSource(replacement);
        this._silenceSource.connect(this._silenceAnalyser);
      }
      this._previewSource?.disconnect();
      if (this._previewAudioContext && this._previewProcessor) {
        this._previewSource = this._previewAudioContext.createMediaStreamSource(replacement);
        this._previewSource.connect(this._previewProcessor);
      }
      this._batchPcmTap?.attach(replacement);
      this.createBatchRecorder(replacement);
    } finally {
      // Honor a stop/cancel that arrived mid-rotation even when the swap failed —
      // dropping it would leave an unstoppable recording (isRecording stuck true).
      const cancelRequested = this._cancelRequestedDuringMicRecovery;
      const stopRequested = this._batchStopRequested;
      this._cancelRequestedDuringMicRecovery = false;
      this._batchStopRequested = false;
      if (cancelRequested) this.cancelRecording();
      else if (stopRequested) this.stopRecording();
    }
  }

  stopRecording() {
    if (this._batchStopRequested) return false;
    this.micRecovery.stop();
    if (this._rotatingBatchRecorder) {
      this._batchStopRequested = true;
      return true;
    }
    if (this.mediaRecorder?.state === "recording") {
      this.mediaRecorder.stop();
      // The recorder becomes inactive before its final audio and stop events arrive.
      this._batchStopRequested = true;
      return true;
    }
    if (this.isRecording && !this.isStreaming) {
      // The mic died mid-recovery, so no live recorder exists; finalize what
      // was captured instead of leaving the recording unstoppable.
      void this.finalizeBatchRecording(null);
      return true;
    }
    return false;
  }

  teardownSpeechGate() {
    if (this._silenceInterval) {
      clearInterval(this._silenceInterval);
      this._silenceInterval = null;
    }
    this._silenceCtx?.close().catch(() => {});
    this._silenceCtx = null;
    this._silenceAnalyser = null;
    this._silenceSource = null;
    if (this._levelBuf) this._levelBuf.current = null;
  }

  // Live input level (RMS 0..~1) for the waveform, read from whichever
  // pipeline is recording: the batch speech-gate analyser or the streaming
  // path's analyser. Null (waveform rests) when neither is live.
  getRecordingAudioLevel() {
    const pair = this._silenceAnalyser
      ? { ctx: this._silenceCtx, analyser: this._silenceAnalyser }
      : this.streamingAnalyser
        ? { ctx: this.streamingAudioContext, analyser: this.streamingAnalyser }
        : null;
    if (!pair?.ctx) return null;
    if (pair.ctx.state === "suspended" || pair.ctx.state === "interrupted") {
      // A suspended/interrupted context reads flat silence — nudge it awake
      // (not awaited; resume() can hang when the output device is wedged).
      pair.ctx.resume?.().catch?.(() => {});
      return null;
    }
    if (pair.ctx.state !== "running") return null;
    this._levelBuf ??= { current: null };
    return analyserRms(pair.analyser, this._levelBuf, { sampleRate: pair.ctx.sampleRate });
  }

  cancelRecording() {
    this._cancelActivationCapture(this._takeActivationCapture());
    this.micRecovery.stop();
    if (this._rotatingBatchRecorder) {
      this._cancelRequestedDuringMicRecovery = true;
      return true;
    }
    if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
      const recorder = this.mediaRecorder;
      const discarded = this.takeDiscardedBatchSnapshot();
      this.mediaRecorder.onstop = () => {
        recorder.stream?.getTracks().forEach((track) => track.stop());
        this.persistDiscardedBatchRecording(discarded);
      };

      // Detach from manager state before recorder.stop(): its final
      // dataavailable/onstop land async and must not block or observe the
      // next recording.
      this.resetDiscardedBatchRecordingState();

      recorder.stop();

      if (recorder.stream) {
        recorder.stream.getTracks().forEach((track) => track.stop());
        this._markCaptureStreamReleased();
      }

      return true;
    }
    if (this.isRecording && !this.isStreaming) {
      // If stopRecording() already called recorder.stop(), detach its pending
      // onstop so it cannot later enter finalizeBatchRecording and duplicate
      // the discarded history entry or route-fenced toast.
      if (this.mediaRecorder) {
        const stopping = this.mediaRecorder;
        stopping.onstop = () => {
          stopping.stream?.getTracks().forEach((track) => track.stop());
          this._markCaptureStreamReleased();
        };
      }
      // The mic died mid-recovery or recorder was already stopping; discard what
      // was captured instead of leaving the recording uncancelable.
      this.discardBatchRecording();
      return true;
    }
    return false;
  }

  discardBatchRecording() {
    const discarded = this.takeDiscardedBatchSnapshot();
    this.resetDiscardedBatchRecordingState();
    this.persistDiscardedBatchRecording(discarded);
  }

  takeDiscardedBatchSnapshot() {
    return {
      durationSeconds: this.recordingStartTime
        ? (Date.now() - this.recordingStartTime) / 1000
        : null,
      analyticsOccurredAt: new Date(this.recordingStartTime || Date.now()).toISOString(),
      chunks: this.audioChunks,
      segments: this._batchSegments,
      mimeType: this.recordingMimeType,
      historyRoute: this._discardedHistoryRoute(),
    };
  }

  resetDiscardedBatchRecordingState() {
    this._takeRecordingSpool()?.finish();
    this.teardownSpeechGate();
    this._localSpeechGateState = null;

    this.cleanupPreview({ dismiss: true });
    this._closeBatchPcmTap();
    this.isRecording = false;
    this.isProcessing = false;
    this.mediaRecorder = null;
    this.audioChunks = [];
    this._batchSegments = [];
    this.recordingStartTime = null;
    this._clearDictationTargetState();
    this.onStateChange?.({ isRecording: false, isProcessing: false });
  }

  persistDiscardedBatchRecording({
    durationSeconds,
    analyticsOccurredAt,
    chunks,
    segments,
    mimeType,
    historyRoute,
  }) {
    // This must run after MediaRecorder's final dataavailable event, so decide
    // whether to retain the discarded audio from the snapshot rather than live
    // manager state (which may already belong to a new recording).
    const shouldSave =
      shouldSaveDiscardedRecording(getSettings(), durationSeconds, usePolicyStore.getState()) &&
      (chunks.length > 0 || segments.length > 0);
    if (shouldSave) {
      // Assemble and save in the background — the merge crosses IPC into FFmpeg
      // and must not delay the recorder becoming available again.
      void (async () => {
        try {
          const current = new Blob(chunks, { type: mimeType });
          const blob = await this.mergeRecordedSegments([...segments, current]);
          if (blob)
            await this.saveDiscardedTranscription(
              blob,
              durationSeconds,
              analyticsOccurredAt,
              await historyRoute
            );
        } catch (error) {
          const fallback = this.getLargestRecordedSegment([
            ...segments,
            new Blob(chunks, { type: mimeType }),
          ]);
          if (fallback) {
            try {
              await this.saveDiscardedTranscription(
                fallback,
                durationSeconds,
                analyticsOccurredAt,
                await historyRoute
              );
            } catch (fallbackError) {
              logger.warn(
                "Failed to save discarded recording fallback",
                { error: fallbackError.message },
                "audio"
              );
            }
            return;
          }
          logger.warn("Failed to save discarded recording", { error: error.message }, "audio");
        }
      })();
    }
  }

  _startProcessingPipeline() {
    const pipeline = {
      sameOwner: this._recordingOwner ?? captureInferenceOwner(DICTATION_INFERENCE_SCOPES),
      cancellationGeneration: this._processingCancellationGeneration ?? 0,
    };
    this._activeProcessingPipeline = pipeline;
    return pipeline;
  }

  // A dictation fenced off a managed route it left is never sent anywhere else.
  // Its own audio and any transcript wait in history for a retry instead.
  _keepRouteFencedDictation(sameOwner, metadata = {}, transcript = "", audioBlob = null) {
    if (sameOwner()) return undefined;
    const hasTranscript = typeof transcript === "string" && transcript.trim().length > 0;
    if (!audioBlob && !hasTranscript) {
      this.onRouteFenced?.({ saved: false, kind: "none" });
      return Promise.resolve(false);
    }
    return Promise.resolve(
      this.saveFailedTranscription(
        "Your account or workspace changed while you were dictating.",
        "WORKSPACE_CHANGED",
        metadata,
        { transcript: hasTranscript ? transcript : "", audioBlob }
      )
    ).then((saved) => {
      const persisted = Boolean(saved);
      const kind = !persisted ? "none" : hasTranscript ? "transcript" : "audio";
      this.onRouteFenced?.({ saved: persisted, kind });
      return persisted;
    });
  }

  _shouldAbandonProcessingPipeline(pipeline) {
    return (
      !pipeline.sameOwner() ||
      pipeline.cancellationGeneration !== (this._processingCancellationGeneration ?? 0) ||
      this._activeProcessingPipeline !== pipeline
    );
  }

  _settleProcessingPipeline(pipeline) {
    if (this._activeProcessingPipeline !== pipeline) return false;
    this._activeProcessingPipeline = null;
    // A cancelled pipeline can settle after the next recording has started,
    // whose app this state then describes.
    if (this.isProcessing) {
      this._clearDictationTargetState();
      this.isProcessing = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false });
    }
    return true;
  }

  cancelProcessing() {
    this._cancelActivationCapture(this._activeProcessingPipeline?.activationCapture);
    if (this.isProcessing) {
      if (this._connectingCaptureStop && this.streamingStartInProgress) {
        void this.cancelStreamingRecording();
        return true;
      }
      this._processingCancellationGeneration = (this._processingCancellationGeneration ?? 0) + 1;
      if (this._earlyStreamingCaptureStop && !this._streamingStopPromise) {
        void this.cancelStreamingRecording();
        return true;
      }
      this._requestStreamingCancellation();
      // Streaming finalization can be inside a provider or model await that
      // cannot be aborted. Keep the lifecycle truthfully busy until that await
      // observes the generation change and exits; advertising idle while the
      // stop promise still blocks a new recording makes hotkeys appear broken.
      if (this._streamingStopPromise) {
        if (this._streamingStopMode === "finalize") {
          window.electronAPI?.dismissDictationPreview?.();
        }
        return true;
      }

      this._clearDictationTargetState();
      this.isProcessing = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false });
      // finalizeBatchRecording's earlier cleanupPreview() call (without
      // dismiss:true) put the live-transcript panel in a "hold" state, and the
      // processAudio cancel guard skips onError, so dismiss the preview here.
      window.electronAPI?.dismissDictationPreview?.();
      return true;
    }
    return false;
  }

  async processAudio(audioBlob, metadata = {}, processingPipeline = null) {
    const pipeline = processingPipeline ?? this._startProcessingPipeline();
    if (processingPipeline && this._activeProcessingPipeline !== processingPipeline) return;
    const wasCancelled = () => this._shouldAbandonProcessingPipeline(pipeline);
    if (wasCancelled()) {
      pipeline.resultHandled = this._keepRouteFencedDictation(
        pipeline.sameOwner,
        metadata,
        "",
        audioBlob
      );
      this._settleProcessingPipeline(pipeline);
      return;
    }
    const pipelineStart = performance.now();
    let settings = getSettings();
    let noAudioDetected = false;
    const speechGateDecision = getLocalSpeechGateDecision(this._localSpeechGateState);
    this._localSpeechGateState = null;

    const shouldUseStrongLocalWhisperGate =
      settings.useLocalWhisper && settings.localTranscriptionProvider === "whisper";
    if (
      speechGateDecision.skip &&
      (speechGateDecision.reason === "silence" || shouldUseStrongLocalWhisperGate)
    ) {
      logger.info(
        "Speech gate skipped transcription",
        {
          reason: speechGateDecision.reason,
          useLocalWhisper: settings.useLocalWhisper,
          localProvider: settings.localTranscriptionProvider,
          peakRms: speechGateDecision.peakRms?.toFixed(4),
          peakAmplitude: speechGateDecision.peakAmplitude?.toFixed(4),
          speechWindowCount: speechGateDecision.speechWindowCount,
          maxConsecutiveSpeechWindows: speechGateDecision.maxConsecutiveSpeechWindows,
        },
        "audio"
      );
      if (!this._settleProcessingPipeline(pipeline)) return;
      this.onTranscriptionComplete?.({ success: true, text: "" });
      return;
    }

    try {
      const refresh = refreshEnterpriseIdentityForUse();
      if (refresh) {
        await refresh;
        if (wasCancelled()) {
          pipeline.resultHandled = this._keepRouteFencedDictation(
            pipeline.sameOwner,
            metadata,
            "",
            audioBlob
          );
          return;
        }
        settings = getSettings();
      }
      await this._settleSttLanguage();
      const useLocalWhisper = settings.useLocalWhisper;
      const localProvider = settings.localTranscriptionProvider;
      const whisperModel = settings.whisperModel;
      const parakeetModel = settings.parakeetModel || "parakeet-tdt-0.6b-v3";

      const cloudTranscriptionMode = settings.cloudTranscriptionMode;
      const isSignedIn = settings.isSignedIn;

      const isOpenWhisprCloudMode = !useLocalWhisper && cloudTranscriptionMode === "openwhispr";
      const useCloud = isOpenWhisprCloudMode && isSignedIn;
      logger.debug(
        "Transcription routing",
        { useLocalWhisper, useCloud, isSignedIn, cloudTranscriptionMode },
        "transcription"
      );

      let result;
      let activeModel;
      // Managed enterprise STT outranks the local and OpenWhispr Cloud lanes,
      // matching the LLM scopes; users opt out via "Use personal setup" when
      // the administrator allows it. Error resolutions fail closed inside
      // processWithOpenAIAPI with their own code.
      const managedTranscription = getManagedTranscriptionResolution();
      if (managedTranscription) {
        activeModel =
          managedTranscription.kind === "managed" ? managedTranscription.deployment : null;
        result = await this.processWithOpenAIAPI(audioBlob, metadata, wasCancelled);
      } else if (useLocalWhisper) {
        if (isTranscriptionPolicyRefusal(metadata.localPolicyRefusal)) {
          throw errorFromIpcResult(metadata.localPolicyRefusal);
        }
        // Judges the saved model, not parakeetModel: its default is for guests and
        // unmanaged users, so a settled managed policy refuses a blank here.
        const savedLocalModel =
          localProvider === "cohere"
            ? settings.cohereModel
            : isSherpaLocalProvider(localProvider)
              ? settings.parakeetModel
              : whisperModel;
        const policyState = usePolicyStore.getState();
        if (
          settings.policyBlockedLocalScopes?.includes("dictation") ||
          // A lookup in flight decides nothing here: main's gate holds its own verdict.
          (policyState.status !== "loading" &&
            !isLocalModelAllowedByPolicy(policyState, "transcription", savedLocalModel ?? ""))
        ) {
          const { code, messageKey, settingsTarget } = localModelRefusal(
            policyState,
            "transcription"
          );
          throw Object.assign(new Error(i18n.t(messageKey)), {
            code,
            messageKey,
            ...(isLocalChoiceRefusal(code) ? { settingsTarget } : {}),
          });
        }
        if (isSherpaLocalProvider(localProvider)) {
          activeModel = localProvider === "cohere" ? settings.cohereModel : parakeetModel;
          result = await this.processWithLocalParakeet(
            audioBlob,
            activeModel,
            metadata,
            wasCancelled
          );
        } else {
          activeModel = whisperModel;
          result = await this.processWithLocalWhisper(
            audioBlob,
            whisperModel,
            metadata,
            wasCancelled
          );
        }
      } else if (isOpenWhisprCloudMode) {
        if (!isSignedIn) throw cloudSignInRequiredError();
        activeModel = "openwhispr-cloud";
        result = await this.processWithOpenWhisprCloud(audioBlob, metadata, wasCancelled);
      } else {
        activeModel = this.getTranscriptionModel();
        result = await this.processWithOpenAIAPI(audioBlob, metadata, wasCancelled);
      }

      if (wasCancelled() || !this.isProcessing) {
        pipeline.resultHandled = this._keepRouteFencedDictation(
          pipeline.sameOwner,
          metadata,
          result?.text || "",
          audioBlob
        );
        return;
      }

      this.lastAudioMetadata = {
        durationMs: metadata?.durationSeconds
          ? Math.round(metadata.durationSeconds * 1000)
          : Math.round(performance.now() - pipelineStart),
        provider: result?.source || (useLocalWhisper ? localProvider : "cloud"),
        model: activeModel || null,
      };

      // A salvaged WebM only matters to whoever decoded it; the tap's WAV spans
      // the whole recording.
      result = withSalvageWarning(result, metadata.salvagedRecording && !result?.decodedRawWav);

      await this.resolveActiveAppRule();
      result = {
        ...result,
        // Every lane's recording names its capture, as OpenWhispr Cloud's
        // already do, so its Insights row and its funnel fact share one id.
        clientTranscriptionId: result?.clientTranscriptionId || crypto.randomUUID(),
        ...(metadata.analyticsOccurredAt
          ? { analyticsOccurredAt: metadata.analyticsOccurredAt }
          : {}),
        ...this._takePendingResultExtras(),
      };
      // Settles once the result is delivered and saved; the recording's spool
      // waits for it, so a main process that hangs on the paste or the save
      // can't take the audio with it.
      await this._completeActivationCapture(pipeline.activationCapture, result);
      if (wasCancelled()) {
        pipeline.resultHandled = this._keepRouteFencedDictation(
          pipeline.sameOwner,
          metadata,
          result.text || "",
          audioBlob
        );
        return;
      }
      this._recordDictationCompleted(result);
      pipeline.resultHandled = this.onTranscriptionComplete?.(result, pipeline.sameOwner);

      if (result?.source === "openwhispr") {
        notifyUsageChanged();
      }

      const roundTripDurationMs = Math.round(performance.now() - pipelineStart);

      const timingData = {
        mode: useLocalWhisper ? `local-${localProvider}` : "cloud",
        model: activeModel,
        audioDurationMs: metadata.durationSeconds
          ? Math.round(metadata.durationSeconds * 1000)
          : null,
        reasoningProcessingDurationMs: result?.timings?.reasoningProcessingDurationMs ?? null,
        roundTripDurationMs,
        audioSizeBytes: audioBlob.size,
        audioFormat: audioBlob.type,
        outputTextLength: result?.text?.length,
      };

      if (useLocalWhisper) {
        timingData.audioConversionDurationMs = result?.timings?.audioConversionDurationMs ?? null;
      }
      timingData.transcriptionProcessingDurationMs =
        result?.timings?.transcriptionProcessingDurationMs ?? null;

      logger.info("Pipeline timing", timingData, "performance");
    } catch (error) {
      const errorAtMs = Math.round(performance.now() - pipelineStart);

      if (wasCancelled()) {
        // The user cancelled mid-pipeline; the aborted request's rejection is
        // the expected outcome, not a failure to report or persist. A route
        // change is no choice of the user's, so that recording is kept.
        logger.info("Transcription cancelled by user", { errorAtMs }, "performance");
        pipeline.resultHandled = this._keepRouteFencedDictation(
          pipeline.sameOwner,
          metadata,
          typeof error?.transcript === "string" ? error.transcript : "",
          audioBlob
        );
        return;
      }

      logger.error(
        "Pipeline failed",
        {
          errorAtMs,
          error: error.message,
        },
        "performance"
      );

      const outcome = transcriptionFailureOutcome(error);
      noAudioDetected = outcome.noAudio;
      const keepsRecording = outcome.keepAudio && Boolean(this.lastAudioBlob);
      if (outcome.report) this.onError?.(limitRefusalReport(outcome.report, keepsRecording));
      if (keepsRecording) {
        pipeline.resultHandled = this.saveFailedTranscription(
          error.message,
          error.code || null,
          metadata,
          { transcript: error.transcript, clientTranscriptionId: error.transcriptClientId }
        );
      }
    } finally {
      const shouldNotifyNoAudio =
        !wasCancelled() && noAudioDetected && this._activeProcessingPipeline === pipeline;
      this._settleProcessingPipeline(pipeline);
      // Every provider reports genuine silence through this one post-processing
      // outcome. The pill can now leave thinking before the error surface takes
      // ownership, instead of receiving an IPC event mid-pipeline.
      if (shouldNotifyNoAudio) this.onNoAudio?.();
    }
  }

  async processWithLocalWhisper(
    audioBlob,
    model = "base",
    metadata = {},
    wasCancelled = neverCancelled
  ) {
    const timings = {};

    try {
      // The PCM tap's WAV skips FFmpeg in the main process; the WebM stays the
      // fallback and is what history and any cloud retry receive.
      const source = metadata.rawWav ?? audioBlob;
      const arrayBuffer = await source.arrayBuffer();
      const language = getBaseLanguageCode(this.getEffectiveSttLanguage(getSettings()));
      const options = { model };
      if (language) {
        options.language = language;
      }

      // Add custom dictionary as initial prompt to help Whisper recognize specific words
      const customDictionaryPrompt = this.getCustomDictionaryPrompt();
      const dictionaryPrompt = this.getWhisperPrompt();
      // Shared words dilute the echo filter's word share, so an echo of the
      // user's own words is checked on its own too (see isDictionaryEcho).
      const personalDictionaryPrompt = this.getPersonalDictionaryPrompt();
      const echoPrompts = [dictionaryPrompt, customDictionaryPrompt];
      if (personalDictionaryPrompt && personalDictionaryPrompt !== customDictionaryPrompt) {
        echoPrompts.push(personalDictionaryPrompt);
      }
      const matchesAnyEchoPrompt = (text) =>
        echoPrompts.some((prompt) => matchesDictionaryPrompt(text, prompt));
      if (dictionaryPrompt) {
        options.initialPrompt = dictionaryPrompt;
      }

      logger.debug(
        "Local transcription starting",
        {
          audioFormat: source.type,
          audioSizeBytes: source.size,
        },
        "performance"
      );

      const transcriptionStart = performance.now();
      let result = await window.electronAPI.transcribeLocalWhisper(arrayBuffer, options);
      if (isTranscriptionPolicyRefusal(result)) throw errorFromIpcResult(result);
      timings.transcriptionProcessingDurationMs = Math.round(
        performance.now() - transcriptionStart
      );

      logger.debug(
        "Local transcription complete",
        {
          transcriptionProcessingDurationMs: timings.transcriptionProcessingDurationMs,
          success: result.success,
        },
        "performance"
      );

      if (result.success && result.text) {
        const strictDictionaryEcho = Boolean(dictionaryPrompt && matchesAnyEchoPrompt(result.text));
        const initialFragment = analyzeDictionaryPromptFragment(result.text, dictionaryPrompt);
        const dictionaryPromptFragment = !strictDictionaryEcho && initialFragment.isPromptFragment;
        // A non-repeated fragment can only be replaced by the sparse-recording rule
        // below, so on a short recording the retry would be decoded and then discarded.
        const retryCanBeAdopted =
          strictDictionaryEcho ||
          initialFragment.hasRepeatedWords ||
          (Number.isFinite(metadata.durationSeconds) &&
            metadata.durationSeconds >= MIN_SPARSE_RECORDING_DURATION_SECONDS);

        if ((strictDictionaryEcho || dictionaryPromptFragment) && retryCanBeAdopted) {
          // A prompt-free, VAD-free retry distinguishes real speech from Whisper
          // continuing either the whole dictionary prompt or a short fragment of it.
          const retryStart = performance.now();
          let retry = null;
          try {
            retry = await window.electronAPI.transcribeLocalWhisper(arrayBuffer, {
              model: options.model,
              ...(options.language ? { language: options.language } : {}),
              skipVad: true,
            });
            if (isTranscriptionPolicyRefusal(retry)) throw errorFromIpcResult(retry);
          } catch (retryError) {
            if (isTranscriptionPolicyRefusal(retryError)) throw retryError;
            if (strictDictionaryEcho) throw retryError;
            // A heuristic recovery is best-effort; keep the initial text if it fails.
            logger.warn(
              "Dictionary-fragment retry failed; keeping the initial transcript",
              { message: retryError?.message },
              "audio"
            );
          }

          const retryText = retry?.success && typeof retry.text === "string" ? retry.text : "";
          const hasRetryText = Boolean(retryText.trim());
          const retryFragment = analyzeDictionaryPromptFragment(retryText, dictionaryPrompt);
          const retryStrictDictionaryEcho = Boolean(
            hasRetryText && matchesAnyEchoPrompt(retryText)
          );
          // On the strict path a short, dictionary-spelled retry is the recovered
          // dictation (#1454), not a second echo — only another full-prompt echo
          // disqualifies it. The fragment test applies to the heuristic path alone.
          const retryStillPromptLike = strictDictionaryEcho
            ? retryStrictDictionaryEcho
            : retryStrictDictionaryEcho || retryFragment.isPromptFragment;
          const retryAddsUniqueWords =
            retryFragment.uniqueWordCount > initialFragment.uniqueWordCount;
          const repeatedFragmentRecovered =
            initialFragment.hasRepeatedWords && retryAddsUniqueWords;
          // A non-repeated dictionary term or snippet is valid short-form
          // dictation unless a long recording yields substantially more content.
          const sparseRecordingRecovered =
            Number.isFinite(metadata.durationSeconds) &&
            metadata.durationSeconds >= MIN_SPARSE_RECORDING_DURATION_SECONDS &&
            retryFragment.uniqueWordCount >= initialFragment.uniqueWordCount + MIN_UNIQUE_WORD_GAIN;
          const recovered =
            hasRetryText &&
            !retryStillPromptLike &&
            (strictDictionaryEcho || repeatedFragmentRecovered || sparseRecordingRecovered);

          logger.info(
            "Local dictionary-prompt recovery attempt",
            {
              reason: strictDictionaryEcho ? "strict-echo" : "prompt-fragment",
              retryDurationMs: Math.round(performance.now() - retryStart),
              promptLength: dictionaryPrompt.length,
              initialTextLength: result.text.length,
              retryTextLength: retryText.length,
              recovered,
            },
            "audio"
          );

          timings.transcriptionProcessingDurationMs = Math.round(
            performance.now() - transcriptionStart
          );

          if (recovered) {
            result = retry;
          } else if (strictDictionaryEcho) {
            throw dictionaryEchoError();
          }
        }
        const rawText = result.text;
        const reasoningStart = performance.now();
        const text = await this.processTranscription(result.text, "local", wasCancelled);
        timings.reasoningProcessingDurationMs = Math.round(performance.now() - reasoningStart);

        if (text !== null && text !== undefined) {
          return {
            success: true,
            text: text || result.text,
            rawText,
            source: "local",
            timings,
            ...(metadata.rawWav ? { decodedRawWav: true } : {}),
          };
        } else {
          throw new Error("No text transcribed");
        }
      } else if (result.success === false && result.message === "No audio detected") {
        throw new Error("No audio detected");
      } else {
        throw new Error(result.message || result.error || "Local Whisper transcription failed");
      }
    } catch (error) {
      if (isTranscriptionPolicyRefusal(error)) throw error;
      if (error.selectionEditFatal) {
        throw error;
      }
      if (error.message === "No audio detected") {
        throw error;
      }

      const {
        allowOpenAIFallback,
        useLocalWhisper: isLocalMode,
        cloudTranscriptionProvider,
      } = getSettings();
      // A policy-blocked fallback surfaces the local failure, not a policy error.
      const fallbackAllowedByPolicy = isTranscriptionSelectionAllowed(usePolicyStore.getState(), {
        mode: "providers",
        provider: cloudTranscriptionProvider || "openai",
      });

      if (
        allowOpenAIFallback &&
        isLocalMode &&
        fallbackAllowedByPolicy &&
        !isUnknownLocalModelError(error)
      ) {
        try {
          const fallbackResult = await this.processWithOpenAIAPI(audioBlob, metadata, wasCancelled);
          return { ...fallbackResult, source: "openai-fallback" };
        } catch (fallbackError) {
          if (
            fallbackError.name === "AbortError" ||
            fallbackError.code === "NO_SPEECH_DETECTED" ||
            isTranscriptionPolicyRefusal(fallbackError) ||
            fallbackError.selectionEditFatal
          ) {
            throw fallbackError;
          }
          throw new Error(
            `Local Whisper failed: ${error.message}. OpenAI fallback also failed: ${fallbackError.message}`
          );
        }
      } else {
        throw new Error(`Local Whisper failed: ${error.message}`);
      }
    }
  }

  async processWithLocalParakeet(
    audioBlob,
    model = "parakeet-tdt-0.6b-v3",
    metadata = {},
    wasCancelled = neverCancelled
  ) {
    const timings = {};

    try {
      let result;
      const streamedText =
        typeof metadata.streamedText === "string" ? metadata.streamedText.trim() : null;
      // An empty stream is indistinguishable from silence; let the offline decode settle it.
      if (streamedText) {
        logger.debug("Parakeet using committed streaming transcript", { model }, "performance");
        timings.transcriptionProcessingDurationMs = 0;
        result = { success: true, text: streamedText };
      } else {
        const source = metadata.rawWav ?? audioBlob;
        const arrayBuffer = await source.arrayBuffer();

        logger.debug(
          "Parakeet transcription starting",
          {
            audioFormat: source.type,
            audioSizeBytes: source.size,
            model,
          },
          "performance"
        );

        const transcriptionStart = performance.now();
        const session = source === metadata.rawWav ? metadata.rawWav?.sessionId : undefined;
        result = await window.electronAPI.transcribeLocalParakeet(arrayBuffer, {
          model,
          language: getBaseLanguageCode(this.getEffectiveSttLanguage(getSettings())),
          speechGate: true,
          ...(session ? { session, closeSession: true } : {}),
        });
        if (isTranscriptionPolicyRefusal(result)) throw errorFromIpcResult(result);
        timings.transcriptionProcessingDurationMs = Math.round(
          performance.now() - transcriptionStart
        );

        logger.debug(
          "Parakeet transcription complete",
          {
            transcriptionProcessingDurationMs: timings.transcriptionProcessingDurationMs,
            success: result.success,
          },
          "performance"
        );
      }

      if (result.success && result.text) {
        const rawText = result.text;
        const reasoningStart = performance.now();
        const text = await this.processTranscription(result.text, "local-parakeet", wasCancelled);
        timings.reasoningProcessingDurationMs = Math.round(performance.now() - reasoningStart);

        if (text !== null && text !== undefined) {
          return {
            success: true,
            text: text || result.text,
            rawText,
            source: "local-parakeet",
            timings,
            ...(result.warning ? { warning: result.warning } : {}),
            ...(metadata.rawWav ? { decodedRawWav: true } : {}),
          };
        } else {
          throw new Error("No text transcribed");
        }
      } else if (result.success === false && result.message === "No audio detected") {
        throw new Error("No audio detected");
      } else {
        throw new Error(result.message || result.error || "Parakeet transcription failed");
      }
    } catch (error) {
      if (isTranscriptionPolicyRefusal(error)) throw error;
      if (error.selectionEditFatal) {
        throw error;
      }
      if (error.message === "No audio detected") {
        throw error;
      }

      const {
        allowOpenAIFallback,
        useLocalWhisper: isLocalMode,
        cloudTranscriptionProvider,
      } = getSettings();
      // A policy-blocked fallback surfaces the local failure, not a policy error.
      const fallbackAllowedByPolicy = isTranscriptionSelectionAllowed(usePolicyStore.getState(), {
        mode: "providers",
        provider: cloudTranscriptionProvider || "openai",
      });

      if (
        allowOpenAIFallback &&
        isLocalMode &&
        fallbackAllowedByPolicy &&
        !isUnknownLocalModelError(error)
      ) {
        try {
          const fallbackResult = await this.processWithOpenAIAPI(audioBlob, metadata, wasCancelled);
          return { ...fallbackResult, source: "openai-fallback" };
        } catch (fallbackError) {
          if (
            fallbackError.name === "AbortError" ||
            fallbackError.code === "NO_SPEECH_DETECTED" ||
            isTranscriptionPolicyRefusal(fallbackError) ||
            fallbackError.selectionEditFatal
          ) {
            throw fallbackError;
          }
          throw new Error(
            `Parakeet failed: ${error.message}. OpenAI fallback also failed: ${fallbackError.message}`
          );
        }
      } else {
        throw new Error(`Parakeet failed: ${error.message}`);
      }
    }
  }

  async getAPIKey() {
    const s = getSettings();
    if (shouldSkipTranscriptionApiKey(s)) {
      return null;
    }

    const provider = s.cloudTranscriptionProvider || "openai";
    const providerSecretKeys = {
      custom: ["customTranscriptionApiKey"],
      mistral: ["mistralApiKey"],
      corti: ["cortiClientId", "cortiClientSecret"],
      tinfoil: ["tinfoilApiKey"],
      gemini: ["geminiApiKey"],
      elevenlabs: ["elevenlabsApiKey"],
      cohere: ["cohereApiKey"],
      groq: ["groqApiKey"],
      xai: ["xaiApiKey"],
      assemblyai: ["assemblyaiApiKey"],
      openrouter: ["openrouterApiKey"],
      deepgram: ["deepgramApiKey"],
      sarvam: ["sarvamApiKey"],
      zoom: ["zoomScribeApiKey"],
      openai: ["openaiApiKey"],
    }[provider] || ["openaiApiKey"];
    if (typeof settingsStoreModule.waitForSecretPublication === "function") {
      await Promise.all(
        providerSecretKeys.map((key) => settingsStoreModule.waitForSecretPublication(key))
      );
    }

    // Check cache (invalidate if provider changed)
    if (this.cachedApiKey !== null && this.cachedApiKeyProvider === provider) {
      return this.cachedApiKey;
    }

    let apiKey = null;

    if (provider === "custom") {
      // Prefer store value (user-entered via UI) over main process (.env)
      apiKey = s.customTranscriptionApiKey || "";
      if (!apiKey.trim()) {
        try {
          apiKey = await window.electronAPI.getCustomTranscriptionKey?.();
        } catch (err) {
          logger.debug(
            "Failed to get custom transcription key via IPC",
            { error: err?.message },
            "transcription"
          );
        }
      }
      apiKey = apiKey?.trim() || "";

      logger.debug(
        "Custom STT API key retrieval",
        {
          provider,
          hasKey: !!apiKey,
          keyLength: apiKey?.length || 0,
        },
        "transcription"
      );

      // For custom, we allow null/empty - the endpoint may not require auth
      if (!apiKey) {
        apiKey = null;
      }
    } else if (provider === "mistral") {
      // Prefer store value (user-entered via UI) over main process (.env)
      // to avoid stale keys in process.env after auth mode transitions
      apiKey = s.mistralApiKey;
      if (!isValidApiKey(apiKey, "mistral")) {
        apiKey = await window.electronAPI.getMistralKey?.();
      }
      if (!isValidApiKey(apiKey, "mistral")) {
        const err = new Error(
          "Mistral API key not found. Please set your API key in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
    } else if (provider === "corti") {
      // Tokens are minted in the main process; only verify credentials exist here
      let clientId = s.cortiClientId;
      let clientSecret = s.cortiClientSecret;
      if (!clientId?.trim() || !clientSecret?.trim()) {
        [clientId, clientSecret] = await Promise.all([
          window.electronAPI.getCortiClientId?.(),
          window.electronAPI.getCortiClientSecret?.(),
        ]);
      }
      if (!clientId?.trim() || !clientSecret?.trim()) {
        const err = new Error(
          "Corti credentials not found. Please set your Client ID and Client Secret in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
      apiKey = null;
    } else if (provider === "zoom") {
      apiKey = s.zoomScribeApiKey;
      if (!apiKey?.trim()) {
        apiKey = await window.electronAPI.getZoomScribeKey?.();
      }
      if (!apiKey?.trim()) {
        throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
          provider: "Zoom Scribe",
          surface: "transcription",
        });
      }
    } else if (provider === "tinfoil") {
      apiKey = s.tinfoilApiKey;
      if (!apiKey?.trim()) {
        apiKey = await window.electronAPI.getTinfoilKey?.();
      }
      if (!apiKey?.trim()) {
        const err = new Error(
          "Tinfoil API key not found. Please set your API key in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
    } else if (provider === "gemini") {
      apiKey = s.geminiApiKey;
      if (!apiKey?.trim()) {
        apiKey = await window.electronAPI.getGeminiKey?.();
      }
      if (!apiKey?.trim()) {
        const err = new Error(
          "Gemini API key not found. Please set your API key in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
    } else if (provider === "elevenlabs") {
      apiKey = s.elevenlabsApiKey;
      if (!apiKey?.trim()) {
        apiKey = await window.electronAPI.getElevenlabsKey?.();
      }
      if (!apiKey?.trim()) {
        throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
          provider: "ElevenLabs",
          surface: "transcription",
        });
      }
    } else if (provider === "cohere") {
      apiKey = s.cohereApiKey;
      if (!apiKey?.trim()) {
        apiKey = await window.electronAPI.getCohereKey?.();
      }
      if (!apiKey?.trim()) {
        throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
          provider: "Cohere",
          surface: "transcription",
        });
      }
    } else if (provider === "groq") {
      // Prefer store value (user-entered via UI) over main process (.env)
      apiKey = s.groqApiKey;
      if (!isValidApiKey(apiKey, "groq")) {
        apiKey = await window.electronAPI.getGroqKey?.();
      }
      if (!isValidApiKey(apiKey, "groq")) {
        const err = new Error(
          "Groq API key not found. Please set your API key in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
    } else if (provider === "xai") {
      apiKey = s.xaiApiKey;
      if (!isValidApiKey(apiKey, "xai")) {
        apiKey = await window.electronAPI.getXaiKey?.();
      }
      if (!isValidApiKey(apiKey, "xai")) {
        const err = new Error(
          "xAI API key not found. Please set your API key in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
    } else if (provider === "assemblyai") {
      // The Dictation proxy reads the key in main; only verify one exists here.
      apiKey = s.assemblyaiApiKey;
      if (!apiKey?.trim()) {
        apiKey = await window.electronAPI.getAssemblyAIKey?.();
      }
      if (!apiKey?.trim()) {
        const err = new Error(
          "AssemblyAI API key not found. Please set your API key in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        err.messageKey = "hooks.audioRecording.errorDescriptions.providerKeyMissing";
        throw err;
      }
    } else if (provider === "openrouter") {
      apiKey = s.openrouterApiKey;
      if (!apiKey?.trim()) {
        apiKey = await window.electronAPI.getOpenrouterKey?.();
      }
      if (!apiKey?.trim()) {
        const err = new Error(
          "OpenRouter API key not found. Please set your API key in the Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
    } else {
      // Default to OpenAI
      // Prefer store value (user-entered via UI) over main process (.env)
      // to avoid stale keys in process.env after auth mode transitions
      apiKey = s.openaiApiKey;
      if (!isValidApiKey(apiKey, "openai")) {
        apiKey = await window.electronAPI.getOpenAIKey();
      }
      if (!isValidApiKey(apiKey, "openai")) {
        const err = new Error(
          "OpenAI API key not found. Please set your API key in the .env file or Control Panel."
        );
        err.code = "API_KEY_MISSING";
        throw err;
      }
    }

    this.cachedApiKey = apiKey;
    this.cachedApiKeyProvider = provider;
    return apiKey;
  }

  async processWithReasoningModel(
    text,
    model,
    agentName,
    config,
    { wasCancelled = neverCancelled, onScriptHandled } = {}
  ) {
    throwIfRecordingCancelled(wasCancelled);
    if (config?.requiresAgent) this.assertAgentAllowedByPolicy();
    const image = config?.screenContext;
    let releaseScreenRequest;
    if (image?.screenRoute) {
      if (this.isScreenRouteCurrent(image.screenRoute)) {
        const requestId = crypto.randomUUID();
        const release = trackRequest(requestId);
        const unsubscribe = subscribeScreenRouteChange(() => cancelRequest(requestId));
        releaseScreenRequest = () => {
          unsubscribe();
          release();
        };
        config = {
          ...config,
          requestId,
          screenContext: { data: image.data, mediaType: image.mediaType },
        };
      } else {
        config = { ...config, screenContext: undefined, systemPrompt: config.textOnlySystemPrompt };
      }
    }
    logger.logReasoning("CALLING_REASONING_SERVICE", {
      model,
      agentName,
      textLength: text.length,
      hasOverrides: !!config,
    });

    const startTime = Date.now();

    try {
      const result = await ReasoningService.processText(
        text,
        model,
        agentName,
        {
          ...config,
          busyWaitMs: DICTATION_MODEL_BUSY_WAIT_MS,
        },
        onScriptHandled
      );

      const processingTime = Date.now() - startTime;

      logger.logReasoning("REASONING_SERVICE_COMPLETE", {
        model,
        processingTimeMs: processingTime,
        resultLength: result.length,
        success: true,
      });

      return result;
    } catch (error) {
      const processingTime = Date.now() - startTime;

      logger.logReasoning("REASONING_SERVICE_ERROR", {
        model,
        processingTimeMs: processingTime,
        error: error.message,
        stack: error.stack,
      });

      // Only retry a rejected screenshot. A timeout or lost response may
      // mean the command already ran. Swap in the pre-built prompt
      // that never had the screen-context suffix. Rebuilding from scratch
      // would drop the selection-edit instructions and completion marker.
      // rawScreenContext/selectionEditReachable are routing-only keys (see
      // processAgentCommand) — keep the retry config clean of them too.
      if (config?.screenContext) {
        throwIfRecordingCancelled(wasCancelled);
        if (isRequestCancelled(config.requestId) || !shouldRetryWithoutScreenContext(error))
          throw error;
        const {
          screenContext,
          rawScreenContext,
          selectionEditReachable,
          textOnlySystemPrompt,
          ...textOnlyConfig
        } = config;
        const result = await ReasoningService.processText(text, model, agentName, {
          ...textOnlyConfig,
          busyWaitMs: DICTATION_MODEL_BUSY_WAIT_MS,
          systemPrompt: textOnlySystemPrompt ?? dictationAgentPrompt(getSettings(), agentName),
        });
        this._notifyScreenContextSkipped();
        return result;
      }

      throw error;
    } finally {
      releaseScreenRequest?.();
    }
  }

  // Assistant-first banking: the command is answered in the agent window with
  // the chat's tools and memory once transcription completes; nothing types
  // at the cursor. The transcript flows back as the result text so history
  // and previews stay truthful.
  _bankAssistantDirective(transcript, config, selectedContext) {
    if (!this.isProcessing) return;
    this.pendingAssistantConversation = {
      transcript,
      // resolveReasoningRoute mirrors an attached screenContext into
      // rawScreenContext (same object), so the raw carry is the single source
      // to read — it also survives when this attach gate dropped the image
      // (the assistant re-decides for its own request).
      screenContext:
        config?.rawScreenContext?.screenRoute &&
        !this.isScreenRouteCurrent(config.rawScreenContext.screenRoute)
          ? null
          : (config?.rawScreenContext ?? null),
      ...(selectedContext ? { selectedContext } : {}),
    };
  }

  // What History keeps so a Retry runs the dictation the same way: whether it
  // was translated, which a rule can decide either way, and the rule itself.
  _historyRoute(
    rule = this.resolvedDictationTarget?.matchedRule ?? null,
    { translationRequested, voiceAgentRequested } = this
  ) {
    const effective = applyAppRuleOverrides(
      getSettings(),
      rule,
      translationRequested,
      voiceAgentRequested
    );
    return {
      routeKind: effective.translationRequested ? "translation" : null,
      ...(rule ? { appRuleId: rule.id } : {}),
    };
  }

  // A cancelled dictation is saved once the manager may belong to the next one,
  // and its app lookup was usually never read, so everything is taken from this
  // one before the first await.
  async _discardedHistoryRoute() {
    const { resolvedDictationTarget, toneStylePromise } = this;
    const { translationRequested, voiceAgentRequested } = this;
    let rule = resolvedDictationTarget?.matchedRule ?? null;
    if (!resolvedDictationTarget && toneStylePromise) {
      const target = await Promise.race([
        toneStylePromise,
        new Promise((resolve) => setTimeout(() => resolve(null), TARGET_WAIT_BUDGET_MS)),
      ]);
      rule = findAppRuleById(getSettings().appDictationRules, target?.matchedRuleId);
    }
    return this._historyRoute(rule, { translationRequested, voiceAgentRequested });
  }

  // Consume the directives banked during reasoning so that exactly one
  // transcription result — batch or streaming — carries them.
  _takePendingResultExtras() {
    const extras = {
      ...(this.pendingAssistantConversation
        ? { assistantConversation: this.pendingAssistantConversation }
        : {}),
      ...(this.pendingSelectionEdit ? { selectionEdit: this.pendingSelectionEdit } : {}),
      ...(this.pendingCleanupFailure ? { cleanupFailure: this.pendingCleanupFailure } : {}),
      ...(this.pendingDeliveryOverrides
        ? { deliveryOverrides: this.pendingDeliveryOverrides }
        : {}),
      historyRoute: this._historyRoute(),
    };
    this.pendingAssistantConversation = null;
    this.pendingSelectionEdit = null;
    this.pendingCleanupFailure = null;
    this.pendingDeliveryOverrides = null;
    return extras;
  }

  // Assistant-first commands make no LLM call here — the agent window resolves
  // the Voice Assistant scope itself — so the org policy guard must run at bank time.
  _bankPanelAgentCommand(text, _agentName, config, { selectedText } = {}) {
    this.assertAgentAllowedByPolicy();
    // Text selected in another app goes with the command as its selected
    // context, the way the agent window carries one.
    this._bankAssistantDirective(
      text,
      config,
      selectedText === undefined
        ? undefined
        : { text: selectedText, sourceMessageId: "", source: "external" }
    );
    return text;
  }

  async processAgentCommand(text, model, agentName, config, wasCancelled = neverCancelled) {
    if (wasCancelled()) return text;

    let capture;
    try {
      capture = await this.consumeSelectionCapture();
    } catch (cause) {
      const error = new Error(
        `Selection edit could not safely read the selection: ${cause.message}`
      );
      error.code = "SELECTION_EDIT_CAPTURE_FAILED";
      error.messageKey = "hooks.audioRecording.selectionEditing.unavailable";
      error.selectionEditFatal = true;
      error.cause = cause;
      throw error;
    }
    if (wasCancelled()) return text;

    const captureDisposition = getSelectionCaptureDisposition(capture);

    if (!config?.selectionEditReachable) {
      // No in-place editor: the assistant never types, so only a readable
      // selection rides along; every other capture sends the plain command.
      return this._bankPanelAgentCommand(text, agentName, config, {
        selectedText:
          captureDisposition === "selection" && typeof capture?.text === "string"
            ? capture.text
            : undefined,
      });
    }

    if (capture?.status === "too_large") {
      // A large selection definitely exists, so running the command as plain
      // agent dictation would paste over it — the one capture failure that
      // must not fall through.
      const error = new Error(
        `Selected text exceeds the ${capture.maxCharacters || 6000} character limit`
      );
      error.code = "SELECTION_EDIT_TOO_LARGE";
      error.messageKey = "hooks.audioRecording.selectionEditing.tooLarge";
      error.selectionEditFatal = true;
      throw error;
    }

    if (captureDisposition === "standalone") {
      return this._bankPanelAgentCommand(text, agentName, config);
    }

    if (capture?.status !== "selected") {
      // A captured target changing, a synthetic-copy failure, or an unexpected
      // accessibility result is ambiguous: a normal agent paste could overwrite
      // unrelated selected text. Abort instead of falling through.
      const error = new Error("Selection edit could not safely verify the selected text");
      error.code = "SELECTION_EDIT_CAPTURE_FAILED";
      error.messageKey =
        captureDisposition === "changed"
          ? "hooks.audioRecording.selectionEditing.changed"
          : "hooks.audioRecording.selectionEditing.unavailable";
      error.selectionEditFatal = true;
      throw error;
    }

    const toneStyle = await this.consumeToneStyle();

    // These are routing directives for this method, not reasoning options —
    // strip them before the config reaches ReasoningService.
    const { selectionEditReachable, rawScreenContext, ...reasoningOptions } = config ?? {};
    const selectionConfig = {
      ...reasoningOptions,
      maxTokens: Math.max(config?.maxTokens || 0, 8192),
      contextSize: Math.max(config?.contextSize || 0, 16384),
      temperature: config?.temperature ?? 0.2,
      requireCompleteOutput: true,
    };
    const isLocalSelection = config?.provider === "local";
    const isCloudScreenSelection =
      config?.provider === "openwhispr" && Boolean(selectionConfig.screenContext);
    const usesJsonResponse = isLocalSelection || isCloudScreenSelection;
    const toneSentence = toneStyle ? selectionEditToneSentence(toneStyle) : "";
    const withToneSentence = (prompt) =>
      toneSentence ? `${String(prompt ?? "").trim()}\n\n${toneSentence}` : prompt;
    let userPrompt;
    let completionMarker;
    if (usesJsonResponse) {
      const settings = getSettings();
      selectionConfig.systemPrompt = buildLocalSelectionEditSystemPrompt({
        customPrompt: isLocalSelection
          ? (settings.customPrompts.dictationAgent || "").replace(
              /\{\{agentName\}\}/g,
              agentName?.trim() || "Assistant"
            )
          : withToneSentence(config.systemPrompt),
        dictionary: isLocalSelection
          ? getLlmDictionaryWords(settings, { includeTriggers: false })
          : [],
        toneSentence: isLocalSelection ? toneSentence : "",
      });
      if (isLocalSelection) {
        selectionConfig.responseFormat = SELECTION_EDIT_RESPONSE_FORMAT;
        selectionConfig.disableThinking = true;
      }
      if (isCloudScreenSelection) {
        // Retain the JSON contract when a rejected screenshot is retried;
        // /reason can also return partial output for a non-length finish.
        selectionConfig.textOnlySystemPrompt = buildLocalSelectionEditSystemPrompt({
          customPrompt: withToneSentence(
            config.textOnlySystemPrompt ?? dictationAgentPrompt(settings, agentName)
          ),
        });
      }
      userPrompt = buildLocalSelectionEditUserPrompt(text, capture.text);
    } else {
      completionMarker = createSelectionCompletionMarker();
      selectionConfig.systemPrompt = buildSelectionEditSystemPrompt(
        withToneSentence(config?.systemPrompt),
        completionMarker
      );
      if (selectionConfig.textOnlySystemPrompt) {
        // The text-only retry prompt must carry the same selection-edit
        // instructions and marker, or a rejected screenshot loses the command.
        selectionConfig.textOnlySystemPrompt = buildSelectionEditSystemPrompt(
          withToneSentence(selectionConfig.textOnlySystemPrompt),
          completionMarker
        );
      }
      userPrompt = buildSelectionEditUserPrompt(text, capture.text);
    }

    try {
      const result = await this.processWithReasoningModel(
        userPrompt,
        model,
        agentName,
        selectionConfig,
        { wasCancelled }
      );
      if (wasCancelled()) return text;
      if (!isSelectionQuestionResponse(result, completionMarker)) {
        const replacement = usesJsonResponse
          ? extractLocalSelectionEditReplacement(result)
          : extractSelectionEditReplacement(result, completionMarker);
        this.pendingSelectionEdit = { sessionId: capture.sessionId };
        return replacement;
      }
    } catch (cause) {
      const error = Object.assign(new Error(`Selection edit failed: ${cause.message}`), cause);
      error.code = cause.code || "SELECTION_EDIT_REASONING_FAILED";
      error.messageKey =
        selectionEditFailureKey(cause) ||
        cause.messageKey ||
        "hooks.audioRecording.selectionEditing.reasoningFailed";
      error.selectionEditFatal = true;
      error.cause = cause;
      throw error;
    }

    // The editor judged the command a question about the selection: answer it
    // in the agent window with the selection as context, leaving it untouched.
    return this._bankPanelAgentCommand(text, agentName, config, {
      selectedText: capture.text,
    });
  }

  async isReasoningAvailable(settingsOverride = null) {
    if (typeof window === "undefined") {
      return false;
    }

    const s = settingsOverride || getSettings();
    const useReasoning =
      !!s.useCleanupModel || dictationAgentReachable(s) || translationChainReachable(s);
    const now = Date.now();
    // A managed setup that loads, fails or changes provider on any dictation scope decides anew.
    const managedKey = DICTATION_INFERENCE_SCOPES.map((scope) => {
      const managed = getManagedScopeResolution(scope, s.enterpriseSetupMode);
      return managed.kind === "managed" ? `managed:${managed.provider}` : managed.kind;
    }).join("|");
    const cacheValid =
      !settingsOverride &&
      this.reasoningAvailabilityCache &&
      now < this.reasoningAvailabilityCache.expiresAt &&
      this.cachedReasoningPreference === useReasoning &&
      this.cachedReasoningManagedKey === managedKey;
    if (!settingsOverride) this.cachedReasoningManagedKey = managedKey;

    if (cacheValid) {
      return this.reasoningAvailabilityCache.value;
    }

    logger.logReasoning("REASONING_STORAGE_CHECK", {
      useReasoning,
    });

    if (!useReasoning) {
      if (!settingsOverride) {
        this.reasoningAvailabilityCache = {
          value: false,
          expiresAt: now + REASONING_CACHE_TTL,
        };
        this.cachedReasoningPreference = useReasoning;
      }
      return false;
    }

    if (s.useCleanupModel && isCloudCleanupMode()) {
      if (!settingsOverride) {
        this.reasoningAvailabilityCache = {
          value: true,
          expiresAt: now + REASONING_CACHE_TTL,
        };
        this.cachedReasoningPreference = useReasoning;
      }
      return true;
    }

    try {
      const isAvailable = await ReasoningService.isAvailable();

      logger.logReasoning("REASONING_AVAILABILITY", {
        isAvailable,
        reasoningEnabled: useReasoning,
        finalDecision: useReasoning && isAvailable,
      });

      this.reasoningAvailabilityCache = {
        value: isAvailable,
        expiresAt: now + REASONING_CACHE_TTL,
      };
      this.cachedReasoningPreference = useReasoning;

      return isAvailable;
    } catch (error) {
      logger.logReasoning("REASONING_AVAILABILITY_ERROR", {
        error: error.message,
        stack: error.stack,
      });

      this.reasoningAvailabilityCache = {
        value: false,
        expiresAt: now + REASONING_CACHE_TTL,
      };
      this.cachedReasoningPreference = useReasoning;
      return false;
    }
  }

  // Cleanup-then-translate chain shared by batch, cloud, and streaming paths: Step 1
  // (optional cleanup) soft-fails to input; Step 2 translates unless source === target.
  // Translation keeps its source's tone, so a rule's style goes to the cleanup
  // step and carries through. Tone & Style's own tones stay out of it.
  async runTranslationChain({
    text,
    settings,
    agentName,
    route,
    cleanup,
    wasCancelled = neverCancelled,
  }) {
    const appToneStyle =
      route.cleanupReachable && !wasCancelled() ? await this.consumeToneStyle(text) : null;
    const toneStyle = appToneStyle?.fromAppRule ? appToneStyle : null;
    let scriptHandled = false;
    const markScriptHandled = () => {
      scriptHandled = true;
    };
    const runCleanup = async (currentText) => {
      if (cleanup.mode === "cloudReason") {
        const context = this.getEffectiveCleanupLanguageContext(
          settings,
          route.cleanupConfig?.language
        );
        const { customPrompt, usesSavedPrompt, toneFields } = resolveCloudCleanupTonePayload(
          toneStyle,
          this.getCustomPrompt(),
          settings.uiLanguage || "en",
          context
        );
        const skipCustomCleanupGuards = usesSavedPrompt || Boolean(toneStyle?.customStyle?.trim());
        const cloudDictionary = buildCloudCleanupDictionary(settings, currentText);
        const reasonResult = await withSessionRefresh(async () => {
          throwIfRecordingCancelled(wasCancelled);
          const res = await window.electronAPI.cloudReason(currentText, {
            agentName,
            promptMode: "cleanup",
            purpose: "cleanup",
            ...cloudDictionary,
            customPrompt,
            ...toneFields,
            ...context,
            locale: settings.uiLanguage || "en",
            ...(cleanup.meta || {}),
          });
          if (!res.success) {
            throw errorFromIpcResult({ ...res, error: res.error || "Cloud reasoning failed" });
          }
          return res;
        });
        if (!reasonResult.success || !hasTextContent(reasonResult.text)) return null;
        if (!usesSavedPrompt) {
          assertValidCleanupOutput(currentText, reasonResult.text, {
            dictionaryLists: cloudDictionaryValidationLists(
              cloudDictionary,
              skipCustomCleanupGuards || Boolean(context.cleanupScript)
            ),
          });
        }
        const finalized = this.finalizeCleanedTranscript(currentText, reasonResult.text, settings, {
          skipSnippetGuard: skipCustomCleanupGuards,
        });
        if (
          context.cleanupScript &&
          reasonResult.cleanupApplied === true &&
          finalized === reasonResult.text
        ) {
          markScriptHandled();
        }
        return finalized;
      }
      const cleanupModel = cleanup.model;
      if (cleanupModel) {
        return this._runModelCleanup(
          currentText,
          cleanupModel,
          agentName,
          { ...route.cleanupConfig, toneStyle },
          settings,
          { wasCancelled, onScriptHandled: markScriptHandled }
        );
      }
      return null;
    };

    const runTranslate = async (currentText) =>
      this.processWithReasoningModel(currentText, route.model, agentName, route.config, {
        wasCancelled,
      });

    try {
      const chainResult = await executeTranslationChain({
        text,
        cleanupReachable: route.cleanupReachable,
        cleanupIsCloud: cleanup.mode === "cloudReason",
        runCleanup,
        runTranslate,
        shouldTranslate: shouldRunTranslateStep(
          route.cleanupConfig?.language ?? settings.translationSourceLanguage,
          settings.translationTargetLanguage
        ),
        translateIsCloud: route.config?.provider === "openwhispr",
        onCleanupError: (cleanupError) => {
          throwIfRecordingCancelled(wasCancelled);
          const { level = "error", channel, extra } = cleanup.log || {};
          logger[level](
            "Cleanup step failed in translation chain, translating raw transcript",
            { ...(extra || {}), error: cleanupError.message },
            channel
          );
          // The chain translates the raw transcript, so the dropped cleanup has to
          // surface the same toast the cleanup route raises (#2091).
          this.pendingCleanupFailure = cleanupFailureFromError(cleanupError);
        },
        onEmptyTranslate: () => {
          const { channel } = cleanup.log || {};
          logger.warn("Translation step returned empty text, keeping previous text", {}, channel);
          this.notifyTranslationFallback("failed");
        },
        // No fallback toast here: an echoed translation usually means the dictation was
        // already in the target language, which the current app treats as silent success.
        onUnchangedTranslate: () => {
          const { channel } = cleanup.log || {};
          logger.warn("Translation step returned unchanged text, keeping source text", {}, channel);
        },
      });
      throwIfRecordingCancelled(wasCancelled);
      this.translationApplied = chainResult.translated;
      return { ...chainResult, scriptHandled: scriptHandled && chainResult.cleanupRetained };
    } catch (translateError) {
      throwIfRecordingCancelled(wasCancelled);
      // Translate step threw: raw text is still pasted by the caller. Surface the failure.
      this.notifyTranslationFallback("failed", translateError);
      throw translateError;
    }
  }

  // Runs wherever a dictation's route is decided, with the reachability that
  // decision used. The notice reaches the user through the result extras.
  _noteCleanupRoute(settings, { kind, cleanupReachable }, { skipCleanup = false } = {}) {
    if (skipCleanup) return;
    if (
      settings.useCleanupModel &&
      !cleanupReachable &&
      (kind === "skip" || kind === "translation")
    ) {
      const managed = getManagedScopeResolution("dictationCleanup", settings.enterpriseSetupMode);
      if (managed.kind === "error") {
        this.pendingCleanupFailure ??= { ...cleanupFailureFromError(managed), surface: "llm" };
        return;
      }
    }
    const { forget, notice } = cleanupUnconfiguredNotice(this._shownCleanupSetupKey, {
      // A translation runs its cleanup step first, so a blocked one is skipped too.
      skipped:
        kind === "skip" ||
        (kind === "translation" &&
          !!settings.policyBlockedLocalScopes?.includes("dictationCleanup")),
      cleanupReachable,
      settings,
    });
    if (forget) this._shownCleanupSetupKey = null;
    if (notice && !this.pendingCleanupFailure) this.pendingCleanupFailure = notice;
  }

  // A BYOK cleanup model is selected, but the availability check found no API key
  // for any provider, so this one has none either. Reports the failure the cleanup
  // route raises when it runs, as the Cloud and streaming paths already do.
  _noteMissingCleanupKey(settings) {
    const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
    if (cleanup.mode !== "providers" || cleanup.provider === "custom") return;
    this.pendingCleanupFailure = cleanupFailureFromError(
      providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
        provider: getProviderDisplayName(cleanup.provider),
        surface: "llm",
      })
    );
  }

  // The renderer confirms an unconfigured-cleanup notice once it is on screen, so
  // a dictation cancelled or discarded before then never uses up the warning.
  markCleanupNoticeShown(failure) {
    if (failure?.setupKey) this._shownCleanupSetupKey = failure.setupKey;
  }

  isStandaloneSnippetDictation(text, settings) {
    return standaloneSnippetTrigger(text, settings?.snippets) !== null;
  }

  finalizeCleanedTranscript(rawText, cleanedText, settings, { skipSnippetGuard = false } = {}) {
    if (!hasTextContent(cleanedText)) return rawText;
    if (
      !skipSnippetGuard &&
      !hasOnlyGroundedSnippetExpansions(rawText, cleanedText, settings?.snippets)
    ) {
      logger.logReasoning("CLEANUP_SNIPPET_FALLBACK", {
        rawLength: rawText.length,
        cleanedLength: cleanedText.length,
      });
      this.pendingCleanupFailure = {
        message: "AI cleanup inserted an unspoken snippet trigger. Your original text was kept.",
        messageKey: "hooks.audioRecording.errorDescriptions.cleanupUnexpectedSnippet",
      };
      return rawText;
    }
    return cleanedText;
  }

  async _runModelCleanup(
    rawText,
    model,
    agentName,
    baseConfig,
    settings,
    { wasCancelled, onScriptHandled } = {}
  ) {
    let cleanupScriptHandled = false;
    const matchedTriggers = matchedSnippetTriggers(rawText, settings?.snippets);
    const cleanupModelConfig = {
      ...baseConfig,
      ...(matchedTriggers.length > 0 ? { extraDictionaryWords: matchedTriggers } : {}),
    };
    const reasoned = await this.processWithReasoningModel(
      rawText,
      model,
      agentName,
      cleanupModelConfig,
      {
        wasCancelled,
        onScriptHandled: () => {
          cleanupScriptHandled = true;
        },
      }
    );
    const skipSnippetGuard = hasEffectiveCustomCleanupPrompt(
      cleanupModelConfig,
      settings?.customPrompts?.cleanup
    );
    const finalized = this.finalizeCleanedTranscript(rawText, reasoned, settings, {
      skipSnippetGuard,
    });
    if (cleanupScriptHandled && finalized === reasoned) onScriptHandled?.();
    return finalized;
  }

  async processTranscription(text, source, wasCancelled = neverCancelled, options = {}) {
    try {
      let scriptHandled = false;
      let effectiveSettings = getSettings();
      let effectiveTranslationRequested = this.translationRequested;
      const result = await this.processTranscriptionCore(text, source, wasCancelled, {
        ...options,
        onScriptHandled: () => {
          scriptHandled = true;
        },
        onEffectiveContext: (ctx) => {
          effectiveSettings = ctx.settings;
          effectiveTranslationRequested = ctx.translationRequested;
        },
      });
      if (wasCancelled()) return result;
      const scripted = await this.finalizeChineseScript(result, effectiveSettings, {
        afterCleanup: scriptHandled,
        transcriptLanguage: options.transcriptLanguage,
        effectiveTranslationRequested,
      });
      return this.finalizeEnglishSpelling(scripted, effectiveSettings, {
        transcriptLanguage: options.transcriptLanguage,
        effectiveTranslationRequested,
      });
    } catch (error) {
      attachTranscript(error, text);
      throw error;
    }
  }

  async processTranscriptionCore(
    text,
    source,
    wasCancelled = neverCancelled,
    {
      cleanedText,
      geminiSmart = false,
      transcriptLanguage,
      onScriptHandled,
      onEffectiveContext,
    } = {}
  ) {
    const normalizedText = typeof text === "string" ? text.trim() : "";

    if (!normalizedText) {
      logger.logReasoning("TRANSCRIPTION_EMPTY_SKIPPING_REASONING", {
        source,
        reason: "Empty text after normalization",
      });
      return normalizedText;
    }
    if (wasCancelled()) return normalizedText;

    logger.logReasoning("TRANSCRIPTION_RECEIVED", {
      source,
      textLength: normalizedText.length,
      textPreview: normalizedText.substring(0, 100) + (normalizedText.length > 100 ? "..." : ""),
      timestamp: new Date().toISOString(),
    });

    const cleanupModel = getEffectiveCleanupModel();
    const isCloud = isCloudCleanupMode();
    const baseSettings = getSettings();
    const matchedRule = await this.resolveActiveAppRule();
    if (wasCancelled()) return normalizedText;
    const {
      settings,
      translationRequested: effectiveTranslationRequested,
      skipCleanup,
    } = applyAppRuleOverrides(
      baseSettings,
      matchedRule,
      this.translationRequested,
      this.voiceAgentRequested
    );
    onEffectiveContext?.({ settings, translationRequested: effectiveTranslationRequested });
    if (
      !this.voiceAgentRequested &&
      !effectiveTranslationRequested &&
      this.isStandaloneSnippetDictation(normalizedText, settings)
    ) {
      logger.logReasoning("REASONING_SKIPPED", {
        reason: "Standalone snippet trigger",
      });
      return normalizedText;
    }
    const cleanupProvider = settings.cleanupProvider || "auto";
    const cleanupReachable = !!settings.useCleanupModel && (!!cleanupModel || isCloud);
    const agentName =
      typeof window !== "undefined" && window.localStorage ? getAgentName() : "OpenWhispr";

    // A provider that cleaned the transcript itself (AssemblyAI Dictation) can
    // stand in for the cleanup step. Voice-assistant commands and translation
    // still take the verbatim transcript below.
    const providerCleanedText = typeof cleanedText === "string" ? cleanedText.trim() : "";
    const hasAppRuleStyle = ["preset", "custom"].includes(matchedRule?.style.mode);
    if (
      providerCleanedText &&
      !this.voiceAgentRequested &&
      !effectiveTranslationRequested &&
      providerCleanupStandsIn(settings, {
        cleanupReachable,
        providerLlmAllowed: canUseAssemblyAiRewrite(),
        hasAppRuleStyle,
      })
    ) {
      try {
        assertValidCleanupOutput(normalizedText, providerCleanedText);
      } catch (error) {
        this.pendingCleanupFailure = cleanupFailureFromError(error);
        return normalizedText;
      }
      // Stricter than finalizeCleanedTranscript: the provider is never told the
      // spoken triggers, so a rewrite that drops or reorders one keeps the raw text.
      if (!preservesSnippetExpansions(normalizedText, providerCleanedText, settings.snippets)) {
        return normalizedText;
      }
      logger.logReasoning("PROVIDER_CLEANUP_USED", { source });
      return providerCleanedText;
    }
    if (
      geminiSmart &&
      !this.voiceAgentRequested &&
      !effectiveTranslationRequested &&
      providerCleanupStandsIn(settings, {
        cleanupReachable,
        providerLlmAllowed: canUseGeminiSmartCleanup(),
        hasAppRuleStyle,
      })
    ) {
      logger.logReasoning("PROVIDER_CLEANUP_USED", { source });
      return normalizedText;
    }
    if (
      !cleanupReachable &&
      !(effectiveTranslationRequested && translationChainReachable(settings)) &&
      // A voice-assistant command always routes: standalone commands go to the
      // assistant, which reports a missing model in-conversation.
      !this.voiceAgentRequested
    ) {
      logger.logReasoning("REASONING_SKIPPED", {
        reason: "No cleanup or dictation-agent model available",
      });
      if (effectiveTranslationRequested) {
        this.notifyTranslationFallback("unreachable");
      }
      this._noteCleanupRoute(settings, { kind: "skip", cleanupReachable }, { skipCleanup });
      return normalizedText;
    }

    const translatesOnCloud =
      effectiveTranslationRequested &&
      isCloudTranslationMode() &&
      translationChainReachable(settings);
    const useReasoning =
      this.voiceAgentRequested ||
      translatesOnCloud ||
      (await this.isReasoningAvailable(matchedRule ? settings : null));
    if (wasCancelled()) return normalizedText;

    logger.logReasoning("REASONING_CHECK", {
      useReasoning,
      cleanupModel,
      cleanupProvider,
      agentName,
    });
    // Nothing can run cleanup although the assistant could, so no route is decided.
    if (!useReasoning) {
      if (effectiveTranslationRequested) this.notifyTranslationFallback("unreachable");
      this._noteCleanupRoute(settings, { kind: "skip", cleanupReachable }, { skipCleanup });
      if (cleanupReachable) this._noteMissingCleanupKey(settings);
    }

    if (useReasoning) {
      let route;
      try {
        const screenContext = this.voiceAgentRequested ? await this.consumeScreenContext() : null;
        if (wasCancelled()) return normalizedText;
        route = resolveReasoningRoute(
          normalizedText,
          settings,
          agentName,
          this.voiceAgentRequested,
          effectiveTranslationRequested,
          screenContext,
          undefined,
          transcriptLanguage
        );
        if (
          effectiveTranslationRequested &&
          !this.voiceAgentRequested &&
          route.kind !== "translation"
        ) {
          this.notifyTranslationFallback("unreachable");
        }
        this._noteCleanupRoute(settings, route, { skipCleanup });
        if (route.kind === "skip") return normalizedText;

        if (route.kind === "translation") {
          const { text: translatedText, scriptHandled } = await this.runTranslationChain({
            text: normalizedText,
            settings,
            agentName,
            route,
            wasCancelled,
            cleanup: {
              mode: isCloud ? "cloudReason" : "model",
              model: cleanupModel,
              log: { level: "warn", channel: "notes", extra: { source } },
            },
          });

          logger.logReasoning("REASONING_SUCCESS", {
            resultLength: translatedText.length,
            resultPreview:
              translatedText.substring(0, 100) + (translatedText.length > 100 ? "..." : ""),
            processingTime: new Date().toISOString(),
          });

          if (scriptHandled) onScriptHandled?.();
          return translatedText;
        }

        const targetModel = route.kind === "agent" ? route.model : cleanupModel;
        const matchedTriggers =
          route.kind === "cleanup" ? matchedSnippetTriggers(normalizedText, settings.snippets) : [];
        const reasoningConfig =
          route.kind === "cleanup"
            ? {
                ...route.config,
                toneStyle: await this.consumeToneStyle(normalizedText),
                ...(matchedTriggers.length > 0 ? { extraDictionaryWords: matchedTriggers } : {}),
              }
            : route.config;

        logger.logReasoning("SENDING_TO_REASONING", {
          preparedTextLength: normalizedText.length,
          model: targetModel,
          provider: route.config?.provider || cleanupProvider,
          path: route.kind,
          disableThinking: reasoningConfig?.disableThinking,
        });

        let cleanupScriptHandled = false;
        const result =
          route.kind === "agent"
            ? await this.processAgentCommand(
                normalizedText,
                targetModel,
                agentName,
                {
                  ...reasoningConfig,
                  requiresAgent: true,
                },
                wasCancelled
              )
            : await this.processWithReasoningModel(
                normalizedText,
                targetModel,
                agentName,
                reasoningConfig,
                {
                  wasCancelled,
                  onScriptHandled: () => {
                    cleanupScriptHandled = true;
                  },
                }
              );

        logger.logReasoning("REASONING_SUCCESS", {
          resultLength: result.length,
          resultPreview: result.substring(0, 100) + (result.length > 100 ? "..." : ""),
          processingTime: new Date().toISOString(),
        });

        if (route.kind === "cleanup") {
          const skipSnippetGuard = hasEffectiveCustomCleanupPrompt(
            reasoningConfig,
            settings.customPrompts?.cleanup
          );
          const finalized = this.finalizeCleanedTranscript(normalizedText, result, settings, {
            skipSnippetGuard,
          });
          if (cleanupScriptHandled && finalized === result) onScriptHandled?.();
          return finalized;
        }

        // A blank reply must not wipe the dictation — keep the transcript (#1616).
        return hasTextContent(result) ? result : normalizedText;
      } catch (error) {
        if (error.selectionEditFatal) throw error;
        if (wasCancelled()) return normalizedText;
        logger.logReasoning("REASONING_FAILED", {
          error: error.message,
          stack: error.stack,
          fallbackToCleanup: true,
        });
        logger.warn("Reasoning failed", { source, error: error.message }, "notes");
        if (route?.kind === "cleanup") this.pendingCleanupFailure = cleanupFailureFromError(error);
        if (route?.kind === "agent") this._notifyAgentReasoningFailed();
      }
    }

    logger.logReasoning("USING_STANDARD_CLEANUP", {
      reason: useReasoning ? "Reasoning failed" : "Reasoning not enabled",
    });

    return normalizedText;
  }

  shouldStreamTranscription(model, provider) {
    if (provider !== "openai") {
      return false;
    }
    const normalized = typeof model === "string" ? model.trim() : "";
    if (!normalized || normalized === "whisper-1") {
      return false;
    }
    if (
      normalized === "gpt-transcribe" ||
      normalized === "gpt-4o-transcribe" ||
      normalized === "gpt-4o-transcribe-diarize"
    ) {
      return true;
    }
    return normalized.startsWith("gpt-4o-mini-transcribe");
  }

  async readTranscriptionStream(response) {
    const reader = response.body?.getReader();
    if (!reader) {
      logger.error("Streaming response body not available", {}, "transcription");
      throw new Error("Streaming response body not available");
    }

    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let collectedText = "";
    let finalText = null;
    let eventCount = 0;
    const eventTypes = {};

    const handleEvent = (payload) => {
      if (!payload || typeof payload !== "object") {
        return;
      }
      eventCount++;
      const eventType = payload.type || "unknown";
      eventTypes[eventType] = (eventTypes[eventType] || 0) + 1;

      logger.debug(
        "Stream event received",
        {
          type: eventType,
          eventNumber: eventCount,
          payloadKeys: Object.keys(payload),
        },
        "transcription"
      );

      if (payload.type === "transcript.text.delta" && typeof payload.delta === "string") {
        collectedText += payload.delta;
        return;
      }
      if (payload.type === "transcript.text.segment" && typeof payload.text === "string") {
        collectedText += payload.text;
        return;
      }
      if (payload.type === "transcript.text.done" && typeof payload.text === "string") {
        finalText = payload.text;
        logger.debug(
          "Final transcript received",
          {
            textLength: payload.text.length,
          },
          "transcription"
        );
      }
    };

    logger.debug("Starting to read transcription stream", {}, "transcription");

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        logger.debug(
          "Stream reading complete",
          {
            eventCount,
            eventTypes,
            collectedTextLength: collectedText.length,
            hasFinalText: finalText !== null,
          },
          "transcription"
        );
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      buffer += chunk;

      // Log first chunk to see format
      if (eventCount === 0 && chunk.length > 0) {
        logger.debug(
          "First stream chunk received",
          {
            chunkLength: chunk.length,
            chunkPreview: chunk.substring(0, 500),
          },
          "transcription"
        );
      }

      // Process complete lines from the buffer
      // Each SSE event is "data: <json>\n" followed by empty line
      const lines = buffer.split("\n");
      buffer = "";

      for (const line of lines) {
        const trimmedLine = line.trim();

        // Skip empty lines
        if (!trimmedLine) {
          continue;
        }

        // Extract data from "data: " prefix
        let data = "";
        if (trimmedLine.startsWith("data: ")) {
          data = trimmedLine.slice(6);
        } else if (trimmedLine.startsWith("data:")) {
          data = trimmedLine.slice(5).trim();
        } else {
          // Not a data line, could be leftover - keep in buffer
          buffer += line + "\n";
          continue;
        }

        // Handle [DONE] marker
        if (data === "[DONE]") {
          finalText = finalText ?? collectedText;
          continue;
        }

        // Try to parse JSON
        try {
          const parsed = JSON.parse(data);
          handleEvent(parsed);
        } catch (error) {
          // Incomplete JSON - put back in buffer for next iteration
          buffer += line + "\n";
        }
      }
    }

    const result = finalText ?? collectedText;
    logger.debug(
      "Stream processing complete",
      {
        resultLength: result.length,
        usedFinalText: finalText !== null,
        eventCount,
        eventTypes,
      },
      "transcription"
    );

    return result;
  }

  async processWithOpenWhisprCloud(audioBlob, metadata = {}, wasCancelled = neverCancelled) {
    if (!navigator.onLine) {
      const err = new Error("You're offline. Cloud transcription requires an internet connection.");
      err.code = "OFFLINE";
      err.messageKey = "hooks.audioRecording.errorDescriptions.offline";
      throw err;
    }

    const timings = {};
    const settings = getSettings();
    const isCloudCleanup = isCloudCleanupMode();
    const language = getCloudTranscriptionLanguageHint(this.getEffectiveSttLanguage(settings));

    const arrayBuffer = await audioBlob.arrayBuffer();
    const audioSizeBytes = audioBlob.size;
    const audioFormat = audioBlob.type;
    const opts = {};
    const analyticsOccurredAt = new Date(metadata.analyticsOccurredAt || Date.now());
    if (language) opts.language = language;
    const streamingFallbackReason =
      metadata.streamingFallbackReason ?? this.consumeStreamingFallbackReason(settings);
    if (streamingFallbackReason) opts.streamingFallbackReason = streamingFallbackReason;
    if (metadata.hostedSttLanguageRouting)
      opts.hostedSttLanguageRouting = metadata.hostedSttLanguageRouting;
    if (metadata.hostedSttCleanup) opts.hostedSttCleanup = metadata.hostedSttCleanup;
    // Hosted STT's audio estimate rides along for the backend's per-user gate
    // only. It is never the declared `language`: /api/transcribe picks models
    // by declared language, and the fallback must be the request the user
    // would make without Hosted STT.
    const detectedLanguageFields = metadata.detectedLanguageFields || {};
    Object.assign(opts, detectedLanguageFields);
    if (analyticsSyncEnabled(settings)) {
      opts.analyticsOccurredAt = analyticsOccurredAt.toISOString();
      opts.localDate = localDateKey(analyticsOccurredAt);
    }
    // Only cloud cleanup writes a combined STT log; translation alone and raw rules do not.
    // A voice assistant recording never runs cleanup, so this upload is its log.
    const isRawRule = this.resolvedDictationTarget?.matchedRule?.style?.mode === "raw";
    if (settings.useCleanupModel && isCloudCleanup && !this.voiceAgentRequested && !isRawRule) {
      opts.sendLogs = "false";
    }

    const dictionaryPrompt = this.getWhisperPrompt(settings);
    if (dictionaryPrompt) opts.prompt = dictionaryPrompt;
    else if (
      this.sttConfig?.optionalBatchModels &&
      selectedFourierBatch(this.sttConfig, settings, language)
    )
      opts.fourierAccount = this.sttConfig.optionalBatchModelAccount;

    // Use withSessionRefresh to handle AUTH_EXPIRED automatically
    const transcriptionStart = performance.now();
    const result = await withSessionRefresh(async () => {
      throwIfRecordingCancelled(wasCancelled);
      const res = await window.electronAPI.cloudTranscribe(arrayBuffer, opts);
      if (!res.success) {
        const err = new Error(res.error || "Cloud transcription failed");
        err.code = res.code;
        // Main words a request that never reached the cloud (no connection).
        for (const key of ["messageKey", "messageParams", "technicalDetails", "surface"]) {
          if (res[key] !== undefined) err[key] = res[key];
        }
        // The recording is kept by saveFailedTranscription, so point the user
        // at History rather than leaving them with a raw main-process string.
        if (res.code === "CHUNK_LOSS_EXCEEDED") {
          err.messageKey = "hooks.audioRecording.errorDescriptions.chunkLoss";
        }
        throw err;
      }
      return res;
    });
    timings.transcriptionProcessingDurationMs = Math.round(performance.now() - transcriptionStart);

    throwIfRecordingCancelled(wasCancelled, result.text);
    if (this.isDictionaryEcho(result.text)) {
      throw dictionaryEchoError();
    }
    const rawText = this.stripTrailingDictionaryEcho(result.text, dictionaryPrompt);
    let processedText = rawText;
    let scriptHandled = false;
    let finalizeSettings = settings;
    let finalizeTranslationRequested = this.translationRequested;
    if (processedText) {
      const reasoningStart = performance.now();
      const agentName = getAgentName();
      const screenContext = this.voiceAgentRequested ? await this.consumeScreenContext() : null;
      throwIfRecordingCancelled(wasCancelled, rawText);
      const matchedRule = await this.resolveActiveAppRule();
      throwIfRecordingCancelled(wasCancelled, rawText);
      const {
        settings: effectiveSettings,
        translationRequested: effectiveTranslationRequested,
        skipCleanup,
      } = applyAppRuleOverrides(
        settings,
        matchedRule,
        this.translationRequested,
        this.voiceAgentRequested
      );
      finalizeSettings = effectiveSettings;
      finalizeTranslationRequested = effectiveTranslationRequested;
      const route = resolveReasoningRoute(
        processedText,
        effectiveSettings,
        agentName,
        this.voiceAgentRequested,
        effectiveTranslationRequested,
        screenContext,
        result.sttLanguage
      );
      if (
        effectiveTranslationRequested &&
        !this.voiceAgentRequested &&
        route.kind !== "translation"
      ) {
        this.notifyTranslationFallback("unreachable");
      }
      const skipForStandaloneSnippet =
        !this.voiceAgentRequested &&
        !effectiveTranslationRequested &&
        this.isStandaloneSnippetDictation(processedText, effectiveSettings);
      if (!skipForStandaloneSnippet) {
        this._noteCleanupRoute(effectiveSettings, route, { skipCleanup });
      }
      // A cancelled upload can still resolve after the next dictation started;
      // reading the tone then would take that dictation's app.
      const toneStyle =
        route.kind === "cleanup" && !skipForStandaloneSnippet && !wasCancelled()
          ? await this.consumeToneStyle(processedText)
          : null;

      try {
        if (route.kind === "agent") {
          const reasoned = await this.processAgentCommand(
            processedText,
            route.model,
            agentName,
            {
              ...route.config,
              requiresAgent: true,
            },
            wasCancelled
          );
          if (hasTextContent(reasoned)) processedText = reasoned;
        } else if (skipForStandaloneSnippet) {
          logger.logReasoning("REASONING_SKIPPED", {
            reason: "Standalone snippet trigger",
          });
        } else if (route.kind === "cleanup" && isCloudCleanup) {
          const context = this.getEffectiveCleanupLanguageContext(
            effectiveSettings,
            route.config.language
          );
          const { customPrompt, usesSavedPrompt, toneFields } = resolveCloudCleanupTonePayload(
            toneStyle,
            this.getCustomPrompt(),
            effectiveSettings.uiLanguage || "en",
            context
          );
          const cloudDictionary = buildCloudCleanupDictionary(effectiveSettings, processedText);
          const reasonResult = await withSessionRefresh(async () => {
            throwIfRecordingCancelled(wasCancelled);
            const res = await window.electronAPI.cloudReason(processedText, {
              agentName,
              promptMode: "cleanup",
              purpose: "cleanup",
              ...cloudDictionary,
              customPrompt,
              ...toneFields,
              ...context,
              locale: effectiveSettings.uiLanguage || "en",
              streamingFallbackReason,
              hostedSttLanguageRouting: metadata.hostedSttLanguageRouting,
              hostedSttCleanup: metadata.hostedSttCleanup,
              ...detectedLanguageFields,
              sttProvider: result.sttProvider,
              sttModel: result.sttModel,
              sttProcessingMs: result.sttProcessingMs,
              sttWordCount: result.sttWordCount,
              sttLanguage: result.sttLanguage,
              audioDurationMs: result.audioDurationMs,
              audioSizeBytes,
              audioFormat,
            });
            if (!res.success) {
              throw errorFromIpcResult({ ...res, error: res.error || "Cloud reasoning failed" });
            }
            return res;
          });

          // Cloud cleanup can return success with empty text; keep the raw transcription instead of wiping it.
          if (reasonResult.success && hasTextContent(reasonResult.text)) {
            const skipCustomCleanupGuards =
              usesSavedPrompt || Boolean(toneStyle?.customStyle?.trim());
            if (!usesSavedPrompt) {
              assertValidCleanupOutput(processedText, reasonResult.text, {
                dictionaryLists: cloudDictionaryValidationLists(
                  cloudDictionary,
                  skipCustomCleanupGuards || Boolean(context.cleanupScript)
                ),
              });
            }
            const finalized = this.finalizeCleanedTranscript(
              processedText,
              reasonResult.text,
              effectiveSettings,
              { skipSnippetGuard: skipCustomCleanupGuards }
            );
            scriptHandled =
              !!context.cleanupScript &&
              reasonResult.cleanupApplied === true &&
              finalized === reasonResult.text;
            processedText = finalized;
          }
        } else if (route.kind === "cleanup") {
          const effectiveModel = getEffectiveCleanupModel();
          if (effectiveModel) {
            processedText = await this._runModelCleanup(
              processedText,
              effectiveModel,
              agentName,
              { ...route.config, toneStyle },
              effectiveSettings,
              {
                wasCancelled,
                onScriptHandled: () => {
                  scriptHandled = true;
                },
              }
            );
          }
        } else if (route.kind === "translation") {
          const chainResult = await this.runTranslationChain({
            text: processedText,
            settings: effectiveSettings,
            agentName,
            route,
            wasCancelled,
            cleanup: isCloudCleanup
              ? {
                  mode: "cloudReason",
                  meta: {
                    streamingFallbackReason,
                    hostedSttLanguageRouting: metadata.hostedSttLanguageRouting,
                    hostedSttCleanup: metadata.hostedSttCleanup,
                    ...detectedLanguageFields,
                    sttProvider: result.sttProvider,
                    sttModel: result.sttModel,
                    sttProcessingMs: result.sttProcessingMs,
                    sttWordCount: result.sttWordCount,
                    sttLanguage: result.sttLanguage,
                    audioDurationMs: result.audioDurationMs,
                    audioSizeBytes,
                    audioFormat,
                  },
                  log: { level: "error", channel: "transcription" },
                }
              : {
                  mode: "model",
                  model: getEffectiveCleanupModel(),
                  log: { level: "error", channel: "transcription" },
                },
          });
          processedText = resolveTranslatedText(processedText, chainResult);
          scriptHandled = chainResult.scriptHandled;
        }
      } catch (reasonError) {
        if (reasonError.selectionEditFatal) {
          // Cloud already recorded this transcription under its client id; the
          // failed entry reuses it so a later retry syncs onto the same row.
          attachTranscript(reasonError, rawText, result.clientTranscriptionId);
          throw reasonError;
        }
        if (!wasCancelled()) {
          logger.error(
            "Cloud reasoning failed, using raw transcription",
            { error: reasonError.message },
            "transcription"
          );
          if (route.kind === "cleanup") {
            this.pendingCleanupFailure = cleanupFailureFromError(reasonError);
          }
          if (route.kind === "agent") this._notifyAgentReasoningFailed();
        }
      }
      timings.reasoningProcessingDurationMs = Math.round(performance.now() - reasoningStart);
    }

    const scriptedText = await this.finalizeChineseScript(processedText, finalizeSettings, {
      afterCleanup: scriptHandled,
      effectiveTranslationRequested: finalizeTranslationRequested,
    });
    return {
      success: true,
      text: this.finalizeEnglishSpelling(scriptedText, finalizeSettings, {
        detectedLanguage: result.sttLanguage,
        effectiveTranslationRequested: finalizeTranslationRequested,
      }),
      rawText,
      source: "openwhispr",
      timings,
      limitReached: result.limitReached,
      wordsUsed: result.wordsUsed,
      wordsRemaining: result.wordsRemaining,
      clientTranscriptionId: result.clientTranscriptionId,
      analyticsOccurredAt: analyticsOccurredAt.toISOString(),
      ...(result.warning ? { warning: result.warning } : {}),
    };
  }

  // Personal words first, then the active workspace's shared words; no snippet
  // triggers, which are phrases rather than terms.
  getCustomDictionaryArray() {
    return getEffectiveDictionaryWords(getSettings());
  }

  getCustomPrompt() {
    return getSettings().customPrompts.cleanup || undefined;
  }

  // A custom cleanup prompt takes no tone, as on the server, so only the
  // built-in prompt depends on the app being dictated into.
  cleanupTakesTone(settings) {
    return settings.toneStyleEnabled && !this.getCustomPrompt();
  }

  getKeyterms() {
    return getKeytermDictionaryWords(getSettings());
  }

  async processWithOpenAIAPI(audioBlob, metadata = {}, wasCancelled = neverCancelled) {
    throwIfRecordingCancelled(wasCancelled);
    const timings = {};
    let requestController = null;
    let unsubscribePolicy;
    const apiSettings = getSettings();
    const inputLanguage = metadata.sarvamInputLanguage ?? this.getEffectiveSttLanguage(apiSettings);
    const language = getBaseLanguageCode(inputLanguage);
    const allowLocalFallback = apiSettings.allowLocalFallback;
    const fallbackModel = apiSettings.fallbackWhisperModel || "base";

    try {
      const durationSeconds = metadata.durationSeconds ?? null;
      const model = this.getTranscriptionModel();
      const provider = apiSettings.cloudTranscriptionProvider || "openai";

      logger.debug(
        "Transcription request starting",
        {
          provider,
          model,
          blobSize: audioBlob.size,
          blobType: audioBlob.type,
          durationSeconds,
          language,
        },
        "transcription"
      );

      // Managed enterprise STT outranks every personal setting.
      const managedResolution = getManagedTranscriptionResolution();
      if (managedResolution?.kind === "error") {
        throw Object.assign(new Error(managedResolution.message), {
          code: managedResolution.code,
          messageKey: managedResolution.messageKey,
        });
      }

      // Route before reading a key: the resolver's fail-closed guards name the
      // real problem (a realtime-only provider, or its missing key), whereas the
      // key read blames the OpenAI key for a provider that never uses it.
      const route = managedResolution
        ? null
        : this.resolveBatchRoute(apiSettings, model, language ?? "auto");
      requestController = new AbortController();
      this._activeTranscriptionAbortController = requestController;
      const selection = {
        mode: managedResolution
          ? "enterprise"
          : route.provider === "self-hosted" || apiSettings.transcriptionMode === "self-hosted"
            ? "self-hosted"
            : "providers",
        provider: managedResolution?.provider ?? route.provider,
        model: managedResolution ? managedResolution.deployment : route.model,
      };
      // The recording is already made: only a settled denial stops it, not a
      // verdict that is still loading, as a rotated token's is.
      const stopIfDisallowed = runningPolicyCheck(() => {
        if (
          !isTranscriptionSelectionAllowed(
            usePolicyStore.getState(),
            selection,
            allowsPersonalDictationCleanup
          )
        )
          requestController.abort();
      });
      unsubscribePolicy = usePolicyStore.subscribe(stopIfDisallowed);
      stopIfDisallowed();
      if (!managedResolution && route.provider === "sarvam") {
        await settingsStoreModule.waitForSecretPublication?.("sarvamApiKey");
      }
      const apiKey =
        managedResolution || route.provider === "sarvam" ? null : await this.getAPIKey();
      throwIfRecordingCancelled(wasCancelled);
      requestController?.signal.throwIfAborted();
      const optimizedAudio = audioBlob;

      // Dispatch before endpoint resolution (which defaults to OpenAI and would leak
      // the key). Self-hosted wins, so a leftover proxied provider isn't diverted here.
      const proxySpec = managedResolution
        ? MANAGED_TRANSCRIPTION_SPEC
        : PROXY_TRANSCRIPTION_PROVIDERS[provider];
      if (proxySpec && (managedResolution || !isSelfHostedTranscription(apiSettings))) {
        const providerName = managedResolution ? `${managedResolution.provider}-managed` : provider;
        const call = proxySpec.ipc();
        if (!call) {
          throw new Error(`${proxySpec.displayName} transcription is unavailable in this window`);
        }
        const apiCallStart = performance.now();
        const proxyDictionaryPrompt = this.getWhisperPrompt(apiSettings);
        const audioBuffer = await optimizedAudio.arrayBuffer();
        requestController.signal.throwIfAborted();
        const priorityDictionary = this.getCustomDictionaryPromptTiers().flat().join(", ") || null;
        const geminiSmartAllowed = providerName === "gemini" ? canUseGeminiSmartCleanup() : false;
        let geminiMode = "verbatim";
        if (providerName === "gemini") {
          if (metadata.geminiMode !== undefined) {
            geminiMode =
              metadata.geminiMode === "smart" && geminiSmartAllowed ? "smart" : "verbatim";
          } else {
            const matchedRule = await this.resolveActiveAppRule();
            const ruleOverrides = applyAppRuleOverrides(
              apiSettings,
              matchedRule,
              this.translationRequested,
              this.voiceAgentRequested
            );
            geminiMode = resolveEffectiveGeminiMode(ruleOverrides.settings, {
              voiceAgentRequested: this.voiceAgentRequested,
              translationRequested: ruleOverrides.translationRequested,
              providerLlmAllowed: geminiSmartAllowed,
              cleanupReachable: Boolean(getEffectiveCleanupModel() || isCloudCleanupMode()),
              hasAppRuleStyle: ["preset", "custom"].includes(matchedRule?.style.mode),
            });
          }
        }
        const proxyArgs = {
          audioBuffer,
          durationSeconds,
          model,
          language: getProviderLanguageHint(managedResolution?.provider ?? provider, language),
          apiSettings,
          managedResolution,
          mimeType: optimizedAudio.type || "audio/webm",
          dictionaryPrompt: proxyDictionaryPrompt,
          sarvamMode: metadata.sarvamMode,
          sarvamCaptureId: metadata.sarvamCaptureId,
          geminiMode,
          priorityDictionaryPrompt: this.getWhisperPrompt(apiSettings, priorityDictionary),
          keyterms: limitBatchKeyterms(this.getKeyterms()),
        };
        const proxyPayload = proxySpec.buildPayload(proxyArgs);
        // Managed Azure is enterprise: its failures keep their own shape.
        const classifyProxyFailure = (err) =>
          managedResolution
            ? err
            : asProviderError(err, { provider: proxySpec.displayName, surface: "transcription" });
        let result;
        try {
          requestController.signal.throwIfAborted();
          throwIfRecordingCancelled(wasCancelled);
          result = await call(proxyPayload);
        } catch (err) {
          throw classifyProxyFailure(err);
        }
        requestController.signal.throwIfAborted();
        if (result?.error) {
          // Main serialises an unclassified network failure as its bare
          // message (net::ERR_*), so classify the rebuilt error here.
          throw classifyProxyFailure(errorFromIpcResult(result));
        }
        let proxyText = result?.text;
        if (proxySpec.rejectOrStripEcho) {
          proxyText = proxySpec.rejectOrStripEcho(result, proxyPayload, apiSettings);
        } else if (payloadSendsDictionaryBias(proxyPayload)) {
          const proxyEchoPrompt = proxySpec.echoPrompt?.(proxyArgs) ?? proxyDictionaryPrompt;
          proxyText = this.stripTrailingDictionaryEcho(proxyText, proxyEchoPrompt);
          const personalPrompt = this.getPersonalDictionaryPrompt(apiSettings);
          let echoDictionary = [];
          if (proxyPayload.contextBias) {
            // The script instruction, if sent, occupies the first context_bias word.
            // isDictionaryEcho checks the remaining dictionary with and without it.
            const scriptBias = this.getWhisperPrompt(apiSettings, null);
            const wordCount = proxyPayload.contextBias.length - (scriptBias ? 1 : 0);
            echoDictionary = [priorityDictionary, personalPrompt].map((prompt) =>
              mistralDictionaryHead(prompt, wordCount)
            );
          } else if (proxyPayload.keyterms) {
            echoDictionary = [proxyPayload.keyterms.join(", "), personalPrompt];
          }
          if (this.isDictionaryEcho(result.text, ...echoDictionary)) throw dictionaryEchoError();
        }
        if (!proxyText?.trim()) {
          throw new Error(`No text transcribed - ${proxySpec.displayName} response was empty`);
        }
        timings.transcriptionProcessingDurationMs = Math.round(performance.now() - apiCallStart);
        const reasoningStart = performance.now();
        const transcriptLanguage = sarvamTranscriptLanguage(
          providerName,
          proxyPayload.sarvamMode,
          inputLanguage
        );
        const text = await this.processTranscription(proxyText, providerName, wasCancelled, {
          ...(transcriptLanguage && { transcriptLanguage }),
          // A rewrite of a transcript that recited the dictionary still carries the recital.
          cleanedText: proxyText === result.text ? result.cleanedText : undefined,
          ...(providerName === "gemini" && proxyPayload.geminiMode === "smart"
            ? { geminiSmart: true }
            : {}),
        });
        timings.reasoningProcessingDurationMs = Math.round(performance.now() - reasoningStart);

        throwIfRecordingCancelled(wasCancelled, proxyText);
        const source = (await this.isReasoningAvailable())
          ? `${providerName}-reasoned`
          : providerName;
        stopIfDisallowed();
        requestController.signal.throwIfAborted();
        return {
          success: true,
          text,
          rawText: proxyText,
          source,
          timings,
          // Managed audio over the upload limit is chunked; lost chunks leave a partial transcript.
          ...(result.warning ? { warning: result.warning } : {}),
        };
      }

      // Some Custom or Self-Hosted endpoints decode the upload and reject anything
      // that isn't WAV/MP3/FLAC (Azure MAI-Transcribe via OpenRouter or
      // llama.cpp's llama-server), which Chromium's WebM/Opus recordings always
      // are. Re-encode when enabled for the active route; a conversion failure
      // falls through to the original bytes so this can only widen what works.
      let uploadAudio = optimizedAudio;
      if (
        needsWavConversion(
          route.provider,
          optimizedAudio.type || "audio/webm",
          optimizedAudio.size,
          apiSettings
        )
      ) {
        try {
          const wavAudio = await convertToWav(optimizedAudio);
          // Keep compressed recordings usable on size-capped endpoints when
          // PCM expansion would exceed the upload limit.
          if (route.sizeCapBytes == null || wavAudio.size <= route.sizeCapBytes) {
            uploadAudio = wavAudio;
          }
          logger.debug(
            "Prepared recording for endpoint",
            {
              provider: route.provider,
              fromType: optimizedAudio.type,
              fromSize: optimizedAudio.size,
              toType: uploadAudio.type,
              toSize: uploadAudio.size,
            },
            "transcription"
          );
        } catch (conversionError) {
          logger.warn(
            "WAV re-encode failed; uploading original container",
            { error: conversionError?.message, type: optimizedAudio.type },
            "transcription"
          );
        }
      }

      // Decoding can outlive cancellation and a newer recording's request.
      throwIfRecordingCancelled(wasCancelled);
      requestController.signal.throwIfAborted();

      const formData = new FormData();
      // Determine the correct file extension based on the blob type
      const mimeType = uploadAudio.type || "audio/webm";
      const extension = audioExtensionForMime(mimeType);

      logger.debug(
        "FormData preparation",
        {
          mimeType,
          extension,
          optimizedSize: uploadAudio.size,
          hasApiKey: !!apiKey,
        },
        "transcription"
      );

      formData.append("file", uploadAudio, `audio.${extension}`);
      formData.append("model", model);

      if (route.language && model !== HOSTED_STT_MODEL) {
        formData.append("language", route.language);
      }

      const endpoint = this.getTranscriptionEndpoint(route);
      const selfHostedRoute =
        selection.mode === "self-hosted" ||
        route.provider === "self-hosted" ||
        route.provider === "custom";
      const promptRouteKey = `${endpoint}\0${model ?? ""}`;
      // OpenRouter drops `prompt`, Parakeet / Hosted STT reject or ignore it,
      // and a self-hosted endpoint that already rejected `prompt` this session
      // stays prompt-free — in every case nothing can echo the dictionary back.
      let sendsDictionary =
        model !== HOSTED_STT_MODEL &&
        dictionaryReachesTranscriptionModel(endpoint, { model }) &&
        !(selfHostedRoute && this._promptUnsupportedRoutes?.has(promptRouteKey));

      // gpt-transcribe takes the dictionary on its own keywords[] channel (see
      // dictionaryKeywords), highest priority first so the keyword cap only ever
      // drops shared words, of which it gets MAX_SHARED_KEYTERMS at most. Its
      // prompt carries only the Chinese script bias and the terms past the
      // keyword cap.
      const usesKeywords = usesTranscriptionKeywords(model);
      const keywordDictionary = usesKeywords
        ? getKeywordDictionaryWords(apiSettings).join(", ") || null
        : null;

      // Prompt budgets follow each provider's real limit (see dictionaryPromptCap):
      // Groq's 896-byte request cap, the Whisper decoders' window, and a far
      // larger context guard for the 4o transcribe models, which are LLMs and
      // read the whole thing. The script bias shares the budget, so the
      // dictionary gets what it leaves, cut between whole terms. Every length
      // checked against the budget is counted the provider's way (`measure`).
      const maxPromptLength = dictionaryPromptLimit({ provider, endpoint, model });
      const measure = dictionaryPromptLength({ provider, endpoint });
      const scriptBias = this.getWhisperPrompt(apiSettings, null);
      const scriptBiasOverhead = scriptBias ? measure(scriptBias) + 1 : 0;
      const dictionaryBudget = Math.max(0, maxPromptLength - scriptBiasOverhead);
      const uncutDictionary = usesKeywords
        ? dictionaryKeywordOverflow(keywordDictionary)
        : this.getCustomDictionaryPrompt(Infinity);
      // Shared words get the same limits as on every other STT path: at most
      // MAX_SHARED_KEYTERMS, and on a Whisper decoder only what it reads.
      const promptDictionaryTiers = usesKeywords
        ? null
        : this.getCustomDictionaryPromptTiers(dictionaryBudget, {
            sharedChars: sharedDictionaryPromptChars(maxPromptLength) - scriptBiasOverhead,
            sharedWords: MAX_SHARED_KEYTERMS,
            measure,
          });
      const promptDictionary = usesKeywords
        ? formatDictionaryPrompt([uncutDictionary?.split(", ") ?? []], dictionaryBudget, {
            measure,
          }) || null
        : joinDictionaryPromptTiers(promptDictionaryTiers) || null;
      // An echo of the user's own words is checked on its own too (isDictionaryEcho).
      const personalEchoPrompt = usesKeywords
        ? this.getPersonalDictionaryPrompt(apiSettings)
        : promptDictionaryTiers[0].join(", ") || null;
      const promptTruncated = (promptDictionary?.length ?? 0) < (uncutDictionary?.length ?? 0);
      // Echoes are classified against this exact string (see dictionaryPromptCap).
      const dictionaryPrompt = this.getWhisperPrompt(apiSettings, promptDictionary);
      if (dictionaryPrompt && sendsDictionary) {
        if (promptTruncated) {
          logger.debug(
            "Custom dictionary prompt truncated",
            {
              originalLength: measure(uncutDictionary),
              truncatedLength: measure(promptDictionary ?? ""),
              maxLength: maxPromptLength,
            },
            "transcription"
          );
        }
        formData.append("prompt", dictionaryPrompt);
      }
      if (usesKeywords && sendsDictionary) {
        for (const keyword of dictionaryKeywords(keywordDictionary)) {
          formData.append("keywords[]", keyword);
        }
      }
      // The terms the model could recite. gpt-transcribe got them as keywords[]
      // plus the prompt's overflow; when the overflow was capped, count only the
      // keywords.
      const sentDictionaryPrompt = usesKeywords
        ? promptTruncated
          ? dictionaryKeywords(keywordDictionary).join(", ")
          : keywordDictionary
        : dictionaryPrompt;

      const shouldStream = this.shouldStreamTranscription(model, provider);
      if (shouldStream) {
        formData.append("stream", "true");
      }
      // verbose_json carries the per-segment no-speech scores dropNoSpeechSegments
      // reads; the timestamp gate keeps it to the providers and models that accept it.
      const requestsSegments = !shouldStream && supportsWhisperSegments(route.provider, model);
      if (requestsSegments) {
        formData.append("response_format", "verbose_json");
      }

      const apiCallStart = performance.now();

      logger.debug(
        "Making transcription API request",
        { endpoint, shouldStream, model, provider, hasApiKey: !!apiKey },
        "transcription"
      );

      // Build headers - only include Authorization if we have an API key
      const headers = {};
      if (apiKey) {
        // Azure OpenAI authenticates API keys via the `api-key` header, not a
        // Bearer token (which it reserves for Entra ID access tokens).
        if (isAzureOpenAIEndpoint(endpoint)) {
          headers["api-key"] = apiKey;
        } else {
          headers.Authorization = `Bearer ${apiKey}`;
        }
      }

      logger.debug(
        "STT request details",
        {
          endpoint,
          method: "POST",
          hasAuthHeader: !!apiKey,
          formDataFields: [
            "file",
            "model",
            formData.has("language") ? "language" : null,
            formData.has("prompt") ? "prompt" : null,
            formData.has("keywords[]") ? "keywords[]" : null,
            shouldStream ? "stream" : null,
            requestsSegments ? "response_format" : null,
          ].filter(Boolean),
        },
        "transcription"
      );

      // Name the resolved route, not cloudTranscriptionProvider: self-hosted
      // dictation keeps that setting (usually "openai") while posting to the
      // user's own server.
      const providerErrorContext = {
        provider: getTranscriptionProvider(route.provider)?.name ?? route.provider,
        selfHosted: route.provider === "self-hosted" || route.provider === "custom",
        model: route.model ?? model,
        surface: "transcription",
      };

      const request =
        route.provider === "self-hosted"
          ? selfHostedSttRequest(getSettings().selfHostedSttHeaders?.dictation, headers)
          : { headers, redirect: "follow" };
      const postTranscription = async () => {
        let res;
        try {
          res = await fetch(endpoint, {
            method: "POST",
            headers: request.headers,
            body: formData,
            // Chromium reports a refused redirect as a network failure; "manual" returns it as a
            // response, so it can be named.
            redirect: request.redirect === "error" ? "manual" : request.redirect,
            signal: requestController.signal,
          });
        } catch (err) {
          throw asProviderError(err, providerErrorContext);
        }
        if (res.type === "opaqueredirect") {
          throw providerError(PROVIDER_ERROR_CODES.REDIRECTED, providerErrorContext);
        }
        return res;
      };

      let response = await postTranscription();
      let responseContentType = response.headers.get("content-type") || "";

      logger.debug(
        "Transcription API response received",
        {
          status: response.status,
          statusText: response.statusText,
          contentType: responseContentType,
          ok: response.ok,
        },
        "transcription"
      );

      if (!response.ok) {
        let errorText = await response.text();
        if (
          selfHostedRoute &&
          formData.has("prompt") &&
          isUnsupportedPromptError(response.status, errorText)
        ) {
          logger.warn(
            "Self-hosted transcription endpoint rejected prompt; retrying without prompt",
            { endpoint, model, status: response.status },
            "transcription"
          );
          formData.delete("prompt");
          sendsDictionary = false;
          requestController.signal.throwIfAborted();
          response = await postTranscription();
          responseContentType = response.headers.get("content-type") || "";
          if (response.ok) {
            // Only a prompt-free success shows that the prompt was the problem.
            this._promptUnsupportedRoutes ??= new Set();
            this._promptUnsupportedRoutes.add(promptRouteKey);
          } else {
            errorText = await response.text();
          }
        }
        if (!response.ok) {
          logger.error(
            "Transcription API error response",
            {
              status: response.status,
              errorText: redactProviderBody(errorText),
            },
            "transcription"
          );
          throw Object.assign(
            providerHttpError({
              ...providerErrorContext,
              status: response.status,
              body: errorText,
              headers: response.headers,
            }),
            batchTranscriptionHttpError(response.status, endpoint)
          );
        }
      }

      let result;
      const contentType = responseContentType;

      if (shouldStream && contentType.includes("text/event-stream")) {
        logger.debug("Processing streaming response", { contentType }, "transcription");
        const streamedText = await this.readTranscriptionStream(response);
        result = { text: streamedText };
        logger.debug(
          "Streaming response parsed",
          {
            hasText: !!streamedText,
            textLength: streamedText?.length,
          },
          "transcription"
        );
      } else {
        const rawText = await response.text();
        try {
          result = JSON.parse(rawText);
        } catch (parseError) {
          logger.error(
            "Failed to parse JSON response",
            {
              parseError: parseError.message,
              responseLength: rawText.length,
            },
            "transcription"
          );
          throw new Error(`Failed to parse API response: ${parseError.message}`);
        }

        if (requestsSegments) {
          const spokenText = dropNoSpeechSegments(result, { prompt: formData.get("prompt") });
          if (spokenText !== result.text) {
            logger.debug(
              "Dropped no-speech segments",
              { originalLength: result.text?.length, keptLength: spokenText?.length },
              "transcription"
            );
            result = { ...result, text: spokenText };
          }
        }

        logger.debug(
          "Parsed transcription result",
          {
            hasText: !!result.text,
            textLength: result.text?.length,
            resultKeys: Object.keys(result),
          },
          "transcription"
        );
      }

      requestController.signal.throwIfAborted();
      // Check for text - handle both empty string and missing field. ElevenLabs
      // Scribe answers silence with "[pause]" instead of an empty string.
      const spokenText = result.text?.trim();
      if (spokenText && spokenText !== SCRIBE_SILENCE_MARKER) {
        if (
          sendsDictionary &&
          this.isDictionaryEcho(
            result.text,
            usesKeywords ? keywordDictionary : promptDictionary,
            personalEchoPrompt
          )
        ) {
          throw dictionaryEchoError();
        }
        timings.transcriptionProcessingDurationMs = Math.round(performance.now() - apiCallStart);
        const rawText = this.stripTrailingDictionaryEcho(
          result.text,
          sendsDictionary ? sentDictionaryPrompt : null
        );

        const reasoningStart = performance.now();
        const text = await this.processTranscription(rawText, "openai", wasCancelled);
        timings.reasoningProcessingDurationMs = Math.round(performance.now() - reasoningStart);

        throwIfRecordingCancelled(wasCancelled, rawText);
        const source = (await this.isReasoningAvailable()) ? "openai-reasoned" : "openai";
        requestController.signal.throwIfAborted();
        logger.debug(
          "Transcription successful",
          {
            originalLength: result.text.length,
            processedLength: text.length,
            source,
            transcriptionProcessingDurationMs: timings.transcriptionProcessingDurationMs,
            reasoningProcessingDurationMs: timings.reasoningProcessingDurationMs,
          },
          "transcription"
        );
        return { success: true, text, rawText, source, timings };
      } else {
        // Log at info level so it shows without debug mode
        logger.info(
          "Transcription returned empty - check audio input",
          {
            model,
            provider,
            endpoint,
            blobSize: audioBlob.size,
            blobType: audioBlob.type,
            mimeType,
            extension,
            resultKeys: Object.keys(result),
          },
          "transcription"
        );
        logger.error(
          "No text in transcription result",
          {
            provider,
            model,
            segmentCount: result.segments?.length ?? 0,
          },
          "transcription"
        );
        throw new Error(
          "No text transcribed - audio may be too short, silent, or in an unsupported format"
        );
      }
    } catch (error) {
      if (wasCancelled()) {
        if (typeof error?.transcript === "string" && error.transcript) throw error;
        throwIfRecordingCancelled(wasCancelled);
      }
      requestController?.signal.throwIfAborted();
      if (
        error.name === "AbortError" ||
        error.code === "AUTH_CONTEXT_CHANGED" ||
        error.code === "PROVIDER_CREDENTIAL_CHANGED" ||
        isTranscriptionPolicyRefusal(error)
      )
        throw error;
      if (error.selectionEditFatal) {
        throw error;
      }
      if (error.message === "No audio detected" || error.code === "NO_SPEECH_DETECTED") {
        throw error;
      }

      const isOpenAIMode = !getSettings().useLocalWhisper;
      // A policy-blocked fallback surfaces the cloud failure, not a policy error.
      const fallbackAllowedByPolicy = isTranscriptionSelectionAllowed(usePolicyStore.getState(), {
        mode: "local",
        provider: "",
        model: fallbackModel,
      });

      if (allowLocalFallback && isOpenAIMode && fallbackAllowedByPolicy) {
        try {
          const arrayBuffer = await audioBlob.arrayBuffer();
          const options = { model: fallbackModel };
          const whisperLanguage = getWhisperLanguageHint(inputLanguage);
          if (whisperLanguage) options.language = getBaseLanguageCode(whisperLanguage);
          const customDictionaryPrompt = this.getCustomDictionaryPrompt();
          const dictionaryPrompt = this.getWhisperPrompt();
          const personalDictionaryPrompt = this.getPersonalDictionaryPrompt();
          if (dictionaryPrompt) options.initialPrompt = dictionaryPrompt;

          throwIfRecordingCancelled(wasCancelled);
          let result = await window.electronAPI.transcribeLocalWhisper(arrayBuffer, options);
          if (isTranscriptionPolicyRefusal(result)) throw errorFromIpcResult(result);

          if (result.success && result.text) {
            let retried = false;
            if (
              dictionaryPrompt &&
              this.isDictionaryEcho(result.text, customDictionaryPrompt, personalDictionaryPrompt)
            ) {
              throwIfRecordingCancelled(wasCancelled);
              const retry = await window.electronAPI.transcribeLocalWhisper(arrayBuffer, {
                model: fallbackModel,
                ...(options.language ? { language: options.language } : {}),
                skipVad: true,
              });
              if (isTranscriptionPolicyRefusal(retry)) throw errorFromIpcResult(retry);

              const retryText = retry?.success && typeof retry.text === "string" ? retry.text : "";
              const hasRetryText = Boolean(retryText.trim());
              const isSilenceResult = !retry?.success && retry?.message === "No audio detected";
              const dictionaryWords = this.getCustomDictionaryPromptTiers().flat();
              const singleTerm = isSingleKeytermUtterance(result.text, dictionaryWords);

              if (singleTerm) {
                if (hasRetryText) {
                  const initialWords = analyzeDictionaryPromptFragment(
                    result.text,
                    dictionaryPrompt
                  ).uniqueWordCount;
                  const retryWords = analyzeDictionaryPromptFragment(
                    retryText,
                    dictionaryPrompt
                  ).uniqueWordCount;
                  if (retryWords >= initialWords + MIN_UNIQUE_WORD_GAIN) {
                    result = retry;
                    retried = true;
                  }
                } else if (retry?.success || isSilenceResult) {
                  throw dictionaryEchoError();
                } else {
                  throw error;
                }
              } else if (
                hasRetryText &&
                !this.isDictionaryEcho(retryText, customDictionaryPrompt, personalDictionaryPrompt)
              ) {
                result = retry;
                retried = true;
              } else if (retry?.success || isSilenceResult) {
                throw dictionaryEchoError();
              } else {
                throw error;
              }
            }
            const rawText = retried
              ? result.text
              : this.stripTrailingDictionaryEcho(result.text, dictionaryPrompt);
            const text = await this.processTranscription(rawText, "local-fallback", wasCancelled, {
              transcriptLanguage: whisperLanguage || "auto",
            });
            if (text) {
              return { success: true, text, rawText, source: "local-fallback" };
            }
          }
          throw error;
        } catch (fallbackError) {
          if (fallbackError.name === "AbortError") throw fallbackError;
          if (isTranscriptionPolicyRefusal(fallbackError)) throw fallbackError;
          if (fallbackError.code === DICTIONARY_ECHO_CODE) throw fallbackError;
          if (fallbackError.selectionEditFatal) {
            throw fallbackError;
          }
          const wrapped = new Error(
            `OpenAI API failed: ${error.message}. Local fallback also failed: ${fallbackError.message}`
          );
          // The toast renders the cloud failure, so its message params and details
          // must survive the wrap, or the copy shows a bare "{{provider}}".
          for (const key of IPC_ERROR_FIELDS) {
            if (error[key] !== undefined) wrapped[key] = error[key];
          }
          throw wrapped;
        }
      }
      throw error;
    } finally {
      unsubscribePolicy?.();
      if (this._activeTranscriptionAbortController === requestController) {
        this._activeTranscriptionAbortController = null;
      }
    }
  }

  getTranscriptionModel() {
    try {
      const s = getSettings();
      const selfHostedModel = resolveSelfHostedTranscriptionModel(s);
      if (selfHostedModel) return selfHostedModel;
      const provider = s.cloudTranscriptionProvider || "openai";
      // A streaming selection needs the provider's batch fallback. A selected
      // compatible batch model must retain its own ID, including live additions.
      const batchModel = getBatchTranscriptionModel(provider);
      const selectedModel = getTranscriptionProvider(provider)?.models.find(
        (model) => model.id === s.cloudTranscriptionModel?.trim()
      );
      if (batchModel && (!selectedModel || selectedModel.streaming)) return batchModel;
      return resolveByokModel(provider, s.cloudTranscriptionModel);
    } catch (error) {
      return "gpt-transcribe";
    }
  }

  // Local-vs-cloud is decided upstream, so useLocalWhisper is forced off here:
  // the local→cloud fallback resolves its cloud endpoint through this too.
  resolveBatchRoute(settings, deploymentName = "", effectiveLanguage) {
    const provider = settings.cloudTranscriptionProvider || "openai";
    const route = resolveTranscriptionRoute({
      settings: {
        ...settings,
        useLocalWhisper: false,
        transcriptionMode:
          settings.transcriptionMode === "local" ? "providers" : settings.transcriptionMode,
      },
      policy: usePolicyStore.getState(),
      providers: getTranscriptionProviders(),
      // Batch-capable selections check main-process credentials in getAPIKey
      // when the renderer's key has not hydrated yet.
      hasProviderKey: isStreamingOnlySelection(provider, deploymentName)
        ? Boolean(getTranscriptionApiKey(provider, settings))
        : undefined,
      request: { model: deploymentName, effectiveLanguage },
    });
    if (route.transport === "error") {
      const error = new Error(route.message);
      if (route.code) error.code = route.code;
      if (route.messageKey) error.messageKey = route.messageKey;
      throw error;
    }
    return route;
  }

  getTranscriptionEndpoint(route) {
    if (route.transport !== "http-batch") {
      // Proxied providers are dispatched before endpoint resolution; reaching
      // here means that guard was bypassed — never fall open to a default.
      throw new Error(
        route.provider === "tinfoil"
          ? TINFOIL_PROXY_REQUIRED_ERROR
          : `${route.provider} transcription must go through the main-process proxy`
      );
    }
    logger.debug(
      "STT endpoint resolved",
      { endpoint: route.endpoint, provider: route.provider },
      "transcription"
    );
    return route.endpoint;
  }

  async safePaste(text, options = {}) {
    try {
      const result = await window.electronAPI.pasteText(text, options);
      if (
        result?.success === false &&
        result.code === "ACCESSIBILITY_PERMISSION_REQUIRED" &&
        result.clipboardCopied === true
      ) {
        this.onError?.({
          title: "Paste Error",
          code: result.code,
          clipboardCopied: true,
          transcript: text,
          ...(result.targetAppName ? { targetAppName: result.targetAppName } : {}),
        });
        return { pasted: false };
      }
      return {
        pasted: result?.pasted === true,
        ...(result?.reason ? { reason: result.reason } : {}),
        ...(result?.targetAppName ? { targetAppName: result.targetAppName } : {}),
        ...(result?.appControlScoped ? { appControlScoped: true } : {}),
      };
    } catch (error) {
      const message =
        error?.message ??
        (typeof error?.toString === "function" ? error.toString() : String(error));
      this.onError?.({
        title: "Paste Error",
        code: "PASTE_FAILED",
        // Keep the platform's guidance, without Electron's IPC wrapper around it.
        description: message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, ""),
      });
      return { pasted: false };
    }
  }

  async _beginActivationCapture() {
    if (this._activationCapture || this.voiceAgentRequested) return true;
    const generation = this._activationCaptureGeneration ?? 0;
    try {
      const id = await window.electronAPI?.beginActivationCapture?.();
      if (generation !== (this._activationCaptureGeneration ?? 0)) {
        this._cancelActivationCapture(id);
        return false;
      }
      this._activationCapture = id;
    } catch {
      // Marketing capture must never interrupt dictation.
    }
    return generation === (this._activationCaptureGeneration ?? 0);
  }

  _takeActivationCapture() {
    this._activationCaptureGeneration = (this._activationCaptureGeneration ?? 0) + 1;
    const id = this._activationCapture;
    this._activationCapture = null;
    return id;
  }

  _cancelActivationCapture(id) {
    if (id) void window.electronAPI?.cancelActivationCapture?.(id).catch(() => {});
  }

  async _completeActivationCapture(id, result) {
    if (!id) return;
    const words =
      result?.success && !result.assistantConversation && !result.selectionEdit
        ? countSpokenWords(result.rawText)
        : 0;
    try {
      await window.electronAPI?.finishActivationCapture?.(id, words);
    } catch {
      // The main-process pending capture fences completeness after write failure.
    }
  }

  // The dashboard's first-200-words fact, by the activation capture's rule:
  // the original words before cleanup, never an assistant command or a
  // selection edit. Neither awaited nor allowed to throw, so it can't hold up
  // or break the paste.
  _recordDictationCompleted(result) {
    try {
      const words =
        result?.success && !result.assistantConversation && !result.selectionEdit
          ? countSpokenWords(result.rawText)
          : 0;
      if (words === 0 || !result.clientTranscriptionId) return;
      void window.electronAPI
        ?.recordDictationCompleted?.({
          captureId: result.clientTranscriptionId,
          words,
          mode: resolveAnalyticsMode(getSettings(), this.lastAudioMetadata?.provider),
          ...(result.analyticsOccurredAt ? { startedAt: result.analyticsOccurredAt } : {}),
        })
        .catch(() => {});
    } catch {
      // Measurement must never interrupt dictation.
    }
  }

  async saveTranscription(
    text,
    rawText = null,
    { clientTranscriptionId, analyticsOccurredAt, historyRoute } = {}
  ) {
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    if (!dataRetentionEnabled) {
      logger.debug("Skipping transcription save — data retention disabled", {}, "audio");
      this.lastAudioBlob = null;
      this.lastAudioMetadata = null;
      return true;
    }

    const eventId = clientTranscriptionId || crypto.randomUUID();
    const occurredAt = analyticsOccurredAt ? new Date(analyticsOccurredAt) : new Date();
    const metadata = this.lastAudioMetadata || {};
    try {
      await window.electronAPI.recordAnalyticsEvent({
        eventId,
        wordCount: countSpokenWords(rawText || text),
        occurredAt: occurredAt.toISOString(),
        localDate: localDateKey(occurredAt),
        spokenDurationMs: metadata.durationMs || null,
        mode: resolveAnalyticsMode(getSettings(), metadata.provider),
        provider: metadata.provider || null,
        model: metadata.model || null,
      });
    } catch (analyticsError) {
      logger.warn(
        "Failed to record local analytics event",
        { error: analyticsError.message },
        "analytics"
      );
    }

    try {
      const result = await window.electronAPI.saveTranscription(text, rawText, {
        clientTranscriptionId: eventId,
        ...(historyRoute ?? this._historyRoute()),
        analyticsOccurredAt: occurredAt.toISOString(),
      });
      if (result?.id) syncService.debouncedPush("transcription", result.id);

      // Save audio if we have a captured blob and the transcription was saved successfully
      if (result?.id && this.lastAudioBlob) {
        if (audioRetentionDays > 0) {
          try {
            const arrayBuffer = await this.lastAudioBlob.arrayBuffer();
            await window.electronAPI.saveTranscriptionAudio(
              result.id,
              arrayBuffer,
              this.lastAudioMetadata
            );
          } catch (audioErr) {
            // Non-blocking: transcription is saved even if audio save fails
            logger.warn("Failed to save transcription audio", { error: audioErr.message }, "audio");
          }
        }
        this.lastAudioBlob = null;
        this.lastAudioMetadata = null;
      }

      return true;
    } catch (error) {
      return false;
    }
  }

  async saveFailedTranscription(
    errorMessage,
    errorCode = null,
    metadata = {},
    { transcript = "", clientTranscriptionId, audioBlob = this.lastAudioBlob } = {}
  ) {
    // A caller that names its own audio leaves the last recording's to its owner.
    const ownsLastAudio = audioBlob === this.lastAudioBlob;
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    if (!dataRetentionEnabled) {
      logger.debug("Skipping failed transcription save — data retention disabled", {}, "audio");
      if (ownsLastAudio) {
        this.lastAudioBlob = null;
        this.lastAudioMetadata = null;
      }
      return false;
    }

    try {
      // Empty when transcription itself failed; otherwise the transcript a later
      // step could not process, kept as both the entry's text and its raw text.
      const keptTranscript = typeof transcript === "string" ? transcript : "";
      const result = await window.electronAPI.saveTranscription(
        keptTranscript,
        keptTranscript || null,
        {
          status: "failed",
          errorMessage,
          errorCode,
          ...this._historyRoute(),
          ...(clientTranscriptionId ? { clientTranscriptionId } : {}),
          ...(metadata?.analyticsOccurredAt
            ? { analyticsOccurredAt: metadata.analyticsOccurredAt }
            : {}),
        }
      );

      let audioSaved = false;
      if (result?.id && audioBlob) {
        if (audioRetentionDays > 0) {
          try {
            const durationMs = metadata?.durationSeconds
              ? Math.round(metadata.durationSeconds * 1000)
              : null;
            const arrayBuffer = await audioBlob.arrayBuffer();
            const audioResult = await window.electronAPI.saveTranscriptionAudio(
              result.id,
              arrayBuffer,
              {
                durationMs,
                provider: null,
                model: null,
              }
            );
            audioSaved = audioResult?.success === true;
            if (!audioSaved) {
              logger.warn(
                "Failed to save audio for failed transcription",
                {
                  error: audioResult?.error || "Audio write failed",
                },
                "audio"
              );
            }
          } catch (audioErr) {
            logger.warn(
              "Failed to save audio for failed transcription",
              {
                error: audioErr.message,
              },
              "audio"
            );
          }
        }
        if (ownsLastAudio) {
          this.lastAudioBlob = null;
          this.lastAudioMetadata = null;
        }
      }
      return Boolean(result?.id && (keptTranscript || audioSaved));
    } catch (error) {
      logger.error(
        "Failed to save failed transcription record",
        {
          error: error.message,
        },
        "audio"
      );
      return false;
    }
  }

  async saveDiscardedTranscription(blob, durationSeconds, analyticsOccurredAt, historyRoute) {
    let savedId = null;
    try {
      const result = await window.electronAPI.saveTranscription("", null, {
        status: "discarded",
        ...historyRoute,
        ...(analyticsOccurredAt ? { analyticsOccurredAt } : {}),
      });
      if (!result?.id) return;
      savedId = result.id;

      if (blob) {
        const durationMs = durationSeconds ? Math.round(durationSeconds * 1000) : null;
        const arrayBuffer = await blob.arrayBuffer();
        await window.electronAPI.saveTranscriptionAudio(savedId, arrayBuffer, {
          durationMs,
          provider: null,
          model: null,
        });
      }

      syncService.debouncedPush("transcription", savedId);
    } catch (error) {
      logger.error(
        "Failed to save discarded transcription record",
        { error: error.message },
        "audio"
      );
      // A discarded row is only recoverable through its audio; if the audio save
      // failed, drop the dead row instead of leaving an empty unrecoverable entry. See #907.
      if (savedId != null) {
        try {
          await window.electronAPI.deleteTranscription(savedId);
        } catch (cleanupError) {
          logger.warn(
            "Failed to clean up discarded row after audio save failure",
            { error: cleanupError.message },
            "audio"
          );
        }
      }
    }
  }

  // Recordings a hung or crashed app never saved come back as failed entries
  // the user can retry. One that fails to save stays spooled for the next
  // launch. Runs at launch, which also opens the spool before any recording.
  async recoverInterruptedRecordings(errorMessage) {
    let recordings;
    try {
      recordings = await takeInterruptedRecordings();
    } catch (error) {
      logger.warn("Failed to read interrupted recordings", { error: error.message }, "audio");
      return;
    }
    const { dataRetentionEnabled, audioRetentionDays } = getEffectiveRetentionPreferences();
    const keepAudio = dataRetentionEnabled && audioRetentionDays > 0;
    for (const recording of recordings) {
      if (!keepAudio || (await this._saveInterruptedRecording(recording, errorMessage))) {
        recording.discard();
      }
    }
  }

  async _saveInterruptedRecording({ segments, startedAt, durationMs, routeKind }, errorMessage) {
    let audio;
    try {
      audio = await this.mergeRecordedSegments(segments);
    } catch (error) {
      logger.warn("Failed to merge interrupted recording", { error: error.message }, "audio");
      audio = this.getLargestRecordedSegment(segments);
    }
    // Header-only chunks: the app hung before any audio was captured.
    if (!audio) return true;

    let savedId = null;
    try {
      const result = await window.electronAPI.saveTranscription("", null, {
        status: "failed",
        errorMessage,
        errorCode: "CRASH_RECOVERY",
        routeKind,
        analyticsOccurredAt: new Date(startedAt).toISOString(),
      });
      savedId = result?.id ?? null;
      if (savedId === null) return false;
      const audioResult = await window.electronAPI.saveTranscriptionAudio(
        savedId,
        await audio.arrayBuffer(),
        { durationMs, provider: null, model: null }
      );
      if (!audioResult?.success) throw new Error("Failed to save recovered audio");
      syncService.debouncedPush("transcription", savedId);
      logger.info("Recovered interrupted recording", { id: savedId, durationMs }, "audio");
      return true;
    } catch (error) {
      logger.error("Failed to save interrupted recording", { error: error.message }, "audio");
      // Without its audio the row can't be retried; the next launch tries again.
      if (savedId !== null) {
        await window.electronAPI.deleteTranscription(savedId).catch(() => {});
      }
      return false;
    }
  }

  getState() {
    return {
      isRecording: this.isRecording,
      isProcessing: this.isProcessing,
      isStreaming: this.isStreaming,
      isPreparing: this.preparedMicCapture.active,
      isStreamingStartInProgress: this.streamingStartInProgress,
      isFinalizingStreaming: Boolean(this._streamingStopPromise),
      micCaptureStatus: this.micCaptureStatus,
    };
  }

  shouldUseStreaming(isSignedInOverride, sttLanguage) {
    const s = getSettings();
    const language = sttLanguage ?? this.getEffectiveSttLanguage(s);
    if (s.useLocalWhisper) return false;

    // Managed enterprise STT is batch-only and outranks personal streaming
    // setups; an error resolution must fail closed on the batch path too.
    if (getManagedTranscriptionResolution()) return false;

    if (this.sttConfig?.optionalBatchModels && selectedFourierBatch(this.sttConfig, s, language))
      return false;

    if (isHostedSttStreaming(s)) return Boolean(s.customTranscriptionApiKey);

    // Self-hosted transcription is batch HTTP to the user's server, never cloud realtime WS.
    if (isSelfHostedTranscription(s)) return false;

    if (
      s.cloudTranscriptionMode === "openwhispr" &&
      isHostedSttProviderValue(this.sttConfig?.streamingProvider)
    ) {
      // A language the model does not cover takes the batch path, which
      // carries the language, instead of a socket that would ignore it.
      const route = resolveManagedHostedSttRoute({
        settings: s,
        sttConfig: this.sttConfig,
        language,
      });
      return route === HOSTED_STT_PROVIDER && Boolean(isSignedInOverride ?? s.isSignedIn);
    }

    if (resolveManagedGeminiRoute({ settings: s, sttConfig: this.sttConfig }) === "gemini") {
      return Boolean(isSignedInOverride ?? s.isSignedIn);
    }

    if (s.cloudTranscriptionMode === "byok" && s.cloudTranscriptionProvider === "sarvam") {
      return Boolean(s.sarvamApiKey);
    }

    // Corti (BYOK) streams over its own WSS — independent of OpenWhispr Cloud.
    if (s.cloudTranscriptionProvider === "corti" && s.cloudTranscriptionMode === "byok") {
      return !!(s.cortiClientId && s.cortiClientSecret);
    }

    // Zoom Scribe streams (Live) on its BYOK key; its batch route is Fast.
    if (s.cloudTranscriptionMode === "byok" && s.cloudTranscriptionProvider === "zoom") {
      return Boolean(getTranscriptionApiKey("zoom", s));
    }

    // Tinfoil realtime streams without an OpenWhispr account.
    if (s.cloudTranscriptionProvider === "tinfoil") {
      const provider = getTranscriptionProvider("tinfoil");
      const model = provider?.models.find((m) => m.id === s.cloudTranscriptionModel);
      return !!model?.streaming && !!s.tinfoilApiKey;
    }

    // Gemini Live streams over its own WSS on either credential; the batch
    // Gemini model on the same provider stays on HTTP.
    if (s.cloudTranscriptionProvider === "gemini") {
      if (!isGeminiLiveSelection(s)) return false;
      if (s.cloudTranscriptionMode === "byok") return !!s.geminiApiKey;
      return !!(isSignedInOverride ?? s.isSignedIn);
    }

    if (s.cloudTranscriptionMode === "byok" && s.cloudTranscriptionProvider === "elevenlabs") {
      return (
        isElevenLabsRealtimeDictationSelection(s) &&
        Boolean(getTranscriptionApiKey("elevenlabs", s))
      );
    }

    // Realtime-only providers (BYOK) stream over their own WSS and have no batch
    // endpoint at all — transcriptionRoute fails those closed — so gate on the
    // key instead of letting them fall through to the HTTP path.
    if (
      s.cloudTranscriptionMode === "byok" &&
      isStreamingOnlySelection(s.cloudTranscriptionProvider, s.cloudTranscriptionModel)
    ) {
      return Boolean(getTranscriptionApiKey(s.cloudTranscriptionProvider, s));
    }

    // The managed-cloud bootstrap only controls OpenWhispr Cloud. A user's
    // BYOK realtime model must not be downgraded because managed dictation is
    // configured for batch processing.
    if (s.cloudTranscriptionMode === "openwhispr" && this.sttConfig?.dictation?.mode === "batch") {
      return false;
    }

    if (isOpenAiRealtimeSelection(s)) {
      // Realtime WS is OpenAI-only — other providers fall through to HTTP.
      if ((s.cloudTranscriptionProvider || "openai") !== "openai") return false;
      if (s.cloudTranscriptionMode === "byok") return !!s.openaiApiKey;
      if (s.cloudTranscriptionMode === "openwhispr") return !!(isSignedInOverride ?? s.isSignedIn);
      return false;
    }

    if (s.cloudTranscriptionMode !== "openwhispr" || !(isSignedInOverride ?? s.isSignedIn)) {
      return false;
    }
    if (!this.sttConfig) return false;
    return this.sttConfig.dictation?.mode === "streaming";
  }

  getPipelineCleanupOptions(
    settings,
    {
      voiceAgentRequested = this.voiceAgentRequested,
      translationRequested = this.translationRequested,
      appCategory = null,
      matchedRule = null,
    } = {}
  ) {
    const hasPipeline =
      resolveHostedSttPipelineVariant(this.sttConfig) === "gemma12" ||
      this.sttConfig?.geminiPipeline === "gemma12" ||
      this.sttConfig?.geminiPipeline === "gemma31";
    if (
      !hasPipeline ||
      settings.useLocalWhisper ||
      settings.cloudTranscriptionMode !== "openwhispr" ||
      !settings.useCleanupModel ||
      !isCloudCleanupMode() ||
      !isLlmSelectionAllowed(usePolicyStore.getState(), { mode: "openwhispr" }) ||
      voiceAgentRequested ||
      translationRequested
    )
      return undefined;
    const languageContext = this.getEffectiveCleanupLanguageContext(settings);
    return {
      agentName: getAgentName() || "",
      ...getCloudLlmDictionaryFields(settings),
      ...(() => {
        const toneStyle =
          matchedRule || this.cleanupTakesTone(settings)
            ? resolveDictationToneStyle(
                settings.toneStyles,
                appCategory,
                matchedRule,
                settings.toneStyleEnabled
              )
            : null;
        const { customPrompt, toneFields } = resolveCloudCleanupTonePayload(
          toneStyle,
          this.getCustomPrompt(),
          settings.uiLanguage || "en",
          languageContext
        );
        return { customPrompt, ...toneFields };
      })(),
      ...languageContext,
      locale: settings.uiLanguage || "en",
    };
  }

  async warmupStreamingConnection({ isSignedIn: isSignedInOverride, warmMic = true } = {}) {
    if (this._disposed) return false;
    if (!this.isRecordingAllowedByPolicy()) {
      logger.debug("Streaming warmup skipped by workspace policy", {}, "streaming");
      return false;
    }
    if (!this.shouldUseStreaming(isSignedInOverride)) {
      logger.debug("Streaming warmup skipped - not in streaming mode", {}, "streaming");
      return false;
    }

    try {
      const providerName = this.getStreamingProviderName();
      const provider = STREAMING_PROVIDERS[providerName];
      let warmupSessionOptions = null;
      const [, wsResult] = await Promise.all([
        this.cacheMicrophoneDeviceId(),
        withSessionRefresh(async () => {
          const settings = getSettings();
          warmupSessionOptions = buildStreamingSessionOptions({
            providerName,
            settings,
            language: settings.preferredLanguage,
            keyterms: this.getKeyterms(),
            voiceAgentRequested: false,
            translationRequested: false,
            geminiSmartAllowed: providerName === "gemini" ? canUseGeminiSmartCleanup() : false,
            cleanupReachable: Boolean(getEffectiveCleanupModel() || isCloudCleanupMode()),
            // Warmup runs while idle, so the socket is for an ordinary
            // dictation into the app the last start learned in time (Tone &
            // Style). With no app known, a start whose cleanup takes a tone
            // mints no combined cleanup, so neither does warmup.
            pipelineOptions:
              (this.cleanupTakesTone(settings) || hasEnabledAppRules(settings.appDictationRules)) &&
              !this.lastToneAppCategory
                ? undefined
                : this.getPipelineCleanupOptions(settings, {
                    voiceAgentRequested: false,
                    translationRequested: false,
                    appCategory: this.lastToneAppCategory,
                  }),
          });
          const res = await provider.warmup(warmupSessionOptions);
          // Throw error to trigger retry if AUTH_EXPIRED
          if (!res.success && res.code) {
            const err = new Error(res.error || "Warmup failed");
            err.code = res.code;
            throw err;
          }
          return res;
        }),
      ]);

      if (this._disposed) return false;
      if (wsResult.success) {
        if (
          providerName === "gemini" &&
          warmupSessionOptions?.mode === "openwhispr" &&
          typeof wsResult.supportsLivePartials === "boolean"
        ) {
          (this._geminiLivePartialsByLanguage ??= new Map()).set(
            warmupSessionOptions.language || "auto",
            wsResult.supportsLivePartials
          );
        }
        // Pre-load AudioWorklet module so first recording is faster
        try {
          const audioContext = await this.getOrCreateAudioContext();
          if (!this.workletModuleLoaded) {
            await audioContext.audioWorklet.addModule(this.getWorkletBlobUrl());
            this.workletModuleLoaded = true;
            logger.debug("AudioWorklet module pre-loaded during warmup", {}, "streaming");
          }
        } catch (e) {
          logger.debug(
            "AudioWorklet pre-load failed (will retry on recording)",
            { error: e.message },
            "streaming"
          );
        }

        // Warm up the OS audio driver by briefly acquiring the mic, then
        // releasing. TTL-gated: drivers go cold again after idle, so this must
        // re-fire once the warm window lapses (#845).
        if (this._disposed) return false;
        if (warmMic) await this._warmMicDriverIfCold("streaming");

        this.warmupFailureStreak = 0;
        logger.info(
          "Streaming connection warmed up",
          { alreadyWarm: wsResult.alreadyWarm, micCached: !!this.cachedMicDeviceId },
          "streaming"
        );
        return true;
      } else if (wsResult.code === "NO_API") {
        logger.debug("Streaming warmup skipped - API not configured", {}, "streaming");
        return false;
      } else {
        this._reportWarmupFailure(providerName, wsResult.error, wsResult.code);
        return false;
      }
    } catch (error) {
      this._reportWarmupFailure(this.getStreamingProviderName(), error.message, error.code);
      return false;
    }
  }

  // Warmup exercises the same connect that recording start will make, so a
  // failing warmup predicts a guaranteed user-facing failure at the next
  // keypress — #1624 logged exactly this on every idle cycle for days at warn
  // level and nobody saw it. Error level, provider named, streak counted.
  _reportWarmupFailure(provider, error, code) {
    this.warmupFailureStreak += 1;
    logger.error(
      "Streaming warmup failed",
      { provider, error, code, consecutiveFailures: this.warmupFailureStreak },
      "streaming"
    );
  }

  _discardPersistentAudioContext() {
    closeAudioContextQuietly(this.persistentAudioContext);
    this.persistentAudioContext = null;
    this.workletModuleLoaded = false;
  }

  async getOrCreateAudioContext() {
    const existing = this.persistentAudioContext;
    if (existing && existing.state !== "closed") {
      if (!existing.state || existing.state === "running") {
        return existing;
      }
      const resumed = await resumeAudioContextWithTimeout(existing);
      if (resumed && existing.state === "running") {
        return existing;
      }
      logger.warn(
        "Recycling unresponsive persistent AudioContext",
        { state: existing.state, resumed },
        "audio"
      );
      this._discardPersistentAudioContext();
    }
    this._throwIfDisposed();
    const created = new AudioContext({ sampleRate: STREAMING_PCM_SAMPLE_RATE });
    this.persistentAudioContext = created;
    this.workletModuleLoaded = false;
    if (created.state === "suspended" || created.state === "interrupted") {
      await resumeAudioContextWithTimeout(created);
    }
    return created;
  }

  startStreamingFallbackRecorder(stream) {
    try {
      const chunks = [];
      const recorder = new MediaRecorder(stream);
      const spoolChunk = this._recordingSpool?.addSegment(recorder.mimeType || "audio/webm");
      recorder.ondataavailable = (event) => {
        if (event.data?.size > 0) {
          chunks.push(event.data);
          spoolChunk?.(event.data);
        }
      };
      recorder.start(RECORDING_TIMESLICE_MS);
      this.streamingFallbackRecorder = recorder;
      this.streamingFallbackChunks = chunks;
      return recorder;
    } catch (error) {
      logger.debug("Fallback recorder failed to start", { error: error.message }, "streaming");
      this.streamingFallbackRecorder = null;
      return null;
    }
  }

  async finishStreamingFallbackSegment() {
    const recorder = this.streamingFallbackRecorder;
    if (!recorder) return null;
    const chunks = this.streamingFallbackChunks;
    const collect = () => new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
    let blob;
    if (recorder.state === "recording") {
      blob = await new Promise((resolve) => {
        recorder.onstop = () => resolve(collect());
        recorder.stop();
      });
    } else {
      // The recorder auto-stops when its track dies; its chunks still hold the
      // audio captured up to that point.
      blob = collect();
    }
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];
    if (blob?.size > 0) this._streamingFallbackSegments.push(blob);
    return blob;
  }

  async collectStreamingFallbackAudio() {
    try {
      return await this.mergeRecordedSegments(this._streamingFallbackSegments);
    } catch (error) {
      logger.warn(
        "Failed to merge streaming fallback audio",
        { error: error.message },
        "streaming"
      );
      return this.getLargestRecordedSegment(this._streamingFallbackSegments);
    }
  }

  async replaceStreamingMic(replacement, previous) {
    if (!this.streamingProcessor || !this.streamingAudioContext) {
      throw new Error("Streaming audio pipeline is unavailable");
    }
    const swap = (async () => {
      const nextSource = this.streamingAudioContext.createMediaStreamSource(replacement);
      nextSource.connect(this.streamingProcessor);
      this.streamingSource?.disconnect();
      this.streamingSource = nextSource;
      if (this.streamingAnalyser) this.streamingSource.connect(this.streamingAnalyser);
      await this.finishStreamingFallbackSegment();
      if (!this.isStreaming || !this.isRecording) {
        throw new Error("Streaming stopped during microphone recovery");
      }
      this.startStreamingFallbackRecorder(replacement);
      previous?.getTracks().forEach((track) => track.stop());
      this.streamingStream = replacement;
    })();
    // Expose the swap so stopStreamingRecording can wait for it instead of
    // racing it (losing the newest fallback segment / orphaning a recorder).
    this._streamingMicSwapPromise = swap.catch(() => {});
    try {
      await swap;
    } finally {
      this._streamingMicSwapPromise = null;
    }
  }

  _waitForStreamingStartSettlement() {
    if (!this.streamingStartInProgress) return Promise.resolve();
    return new Promise((resolve) => {
      this._streamingStartSettlementWaiters.push(resolve);
    });
  }

  _settleStreamingStart() {
    this.streamingStartInProgress = false;
    for (const resolve of this._streamingStartSettlementWaiters.splice(0)) resolve();
  }

  // Turns a failed dictation-realtime-start result into a batch fallback or
  // the error the user must see.
  classifyStreamingStartResult(res, { useLocalWhisper }) {
    if (res.success) return res;
    if (res.code === "NO_API") return { needsFallback: true };
    if (res.code === "NETWORK_ERROR" && useLocalWhisper) {
      this.onError?.({
        code: "NETWORK_ERROR",
        title: "streaming.errors.cloudUnreachable.title",
        description: "Cloud unreachable — using local engine for this recording.",
        messageKey: "streaming.errors.cloudUnreachable.fallback",
      });
      return { needsFallback: true };
    }
    const activeProvider = this.getActiveStreamingProviderName();
    const fallbackReason = resolveStreamingStartFallback({
      providerName: activeProvider,
      cloudTranscriptionMode: getSettings().cloudTranscriptionMode,
      result: res,
    });
    if (fallbackReason) {
      // The cached config advertised a route the server no longer grants: drop
      // it so the next recording refetches instead of retrying a denied route.
      if (res.code === "FEATURE_NOT_ENABLED") this.invalidateSttConfig();
      if (activeProvider === HOSTED_STT_PROVIDER) {
        this.streamingFallbackReason = fallbackReason;
      }
      this._streamingStartFallbackReason = fallbackReason;
      logger.warn(
        "Streaming session unavailable, falling back to batch recording",
        { code: res.code, status: res.status, reason: fallbackReason, error: res.error },
        "streaming"
      );
      return { needsFallback: true };
    }
    if (res.code === "LIMIT_REACHED" && Number.isFinite(res.details?.wordsUsed)) {
      // Same upgrade prompt a batch upload opens when it crosses the quota.
      window.electronAPI?.notifyLimitReached?.({
        wordsUsed: res.details.wordsUsed,
        limit: Number.isFinite(res.details.limit) ? res.details.limit : 2000,
      });
    }
    const err = errorFromIpcResult({
      ...res,
      error: res.error || "Failed to start streaming session",
    });
    err.networkCode = res.networkCode;
    throw err;
  }

  // Why this cloud upload is batch instead of the managed Hosted STT stream, for
  // the rollout's fallback-rate metric. Cleared on read: it describes one recording.
  consumeStreamingFallbackReason(settings) {
    const reason = this.streamingFallbackReason;
    this.streamingFallbackReason = null;
    if (reason) return reason;
    const route = resolveManagedHostedSttRoute({
      settings,
      sttConfig: this.sttConfig,
      language: this.getEffectiveSttLanguage(settings),
    });
    return route === "language_unsupported" ? route : undefined;
  }

  async startStreamingRecording(
    forceDefaultMic = false,
    sameOwner = captureInferenceOwner(DICTATION_INFERENCE_SCOPES),
    { staleMicDeviceId = null } = {}
  ) {
    let usedPreparedCapture = false;
    let sessionId = null;
    let providerName = null;
    let streamingPreviewOpened = false;
    let startWasCancelled = () => false;
    let constraints = null;
    if (this._disposed) return false;
    this._startInProgress = true;
    try {
      if (!this.isRecordingAllowedByPolicy()) {
        logger.warn("Streaming recording blocked by workspace policy", {}, "audio");
        return false;
      }
      if (this.streamingStartInProgress) {
        return false;
      }
      this.streamingStartInProgress = true;

      if (this.isRecording || this.isStreaming || this.isProcessing || this._streamingStopPromise) {
        this._settleStreamingStart();
        return false;
      }

      this.stopRequestedDuringStreamingStart = false;
      this._recordingOwner = sameOwner;
      const activationGeneration = this._activationCaptureGeneration ?? 0;
      if (
        !sameOwner() ||
        !(await this._beginActivationCapture()) ||
        activationGeneration !== (this._activationCaptureGeneration ?? 0)
      ) {
        this._settleStreamingStart();
        return false;
      }
      sessionId = (this._streamingSessionGeneration || 0) + 1;
      this._streamingSessionGeneration = sessionId;
      this.streamingFallbackReason = null;
      this._streamingStartFallbackReason = null;
      this._streamingFailoverReason = null;
      this._streamingSpeechGateState = createLocalSpeechGateState();
      this._activeStreamingSessionId = sessionId;
      providerName = this.getStreamingProviderName();
      this._activeStreamingProviderName = providerName;
      this._activeStreamingConfig = { ...this.sttConfig };
      const ownsSession = () => this._activeStreamingSessionId === sessionId && sameOwner();
      const cancellationGeneration = this._streamingCancellationGeneration;
      startWasCancelled = () =>
        this._disposed || cancellationGeneration !== this._streamingCancellationGeneration;
      const captureSettings = getSettings();
      const isLiveCapture = isByokLiveCaptureStream({
        providerName,
        cloudTranscriptionMode: captureSettings.cloudTranscriptionMode,
        cloudTranscriptionModel: captureSettings.cloudTranscriptionModel,
      });
      if (isLiveCapture) {
        this._activeStreamingConfig.liveCapture = {
          id: crypto.randomUUID(),
          provider: captureSettings.cloudTranscriptionProvider || "openai",
          model: captureSettings.cloudTranscriptionModel,
        };
      }
      if (providerName === "sarvam") {
        const captureId = crypto.randomUUID();
        const settings = getSettings();
        this._activeStreamingConfig.sarvamModel = settings.cloudTranscriptionModel;
        this._activeStreamingConfig.sarvamInputLanguage = resolveSarvamInputLanguage(
          this.getEffectiveSttLanguage(settings)
        );
        this._activeStreamingConfig.sarvamCaptureId = captureId;
        // Account ownership spans microphone startup, the socket and any batch fallback.
        this._activeStreamingConfig.unsubscribeAccountRetirement =
          window.electronAPI?.onDictationRealtimeError?.((error) => {
            if (
              !ownsSession() ||
              error?.code !== "AUTH_CONTEXT_CHANGED" ||
              error.sarvamCaptureId !== captureId
            )
              return;
            this.lastAudioBlob = null;
            void this.cancelStreamingRecording();
            this.onError?.({
              title: "Streaming Error",
              description: error.error,
              code: error.code,
            });
          });
        window.electronAPI?.reserveSarvamDictation?.(captureId);
      }

      // Scoped senders close over their recording ID.
      const provider = this.getStreamingProvider(providerName);
      const assemblyAiAudioQueue = isByokAssemblyAiStream({
        providerName,
        cloudTranscriptionMode: getSettings().cloudTranscriptionMode,
      })
        ? createAssemblyAiAudioQueue((frame) => provider.send(frame))
        : null;
      this._assemblyAiAudioQueue = assemblyAiAudioQueue;

      const t0 = performance.now();
      const prepared =
        forceDefaultMic || staleMicDeviceId ? null : await this.preparedMicCapture.take();
      // Prepared while batch mode was expected; keep the stream, drop the pre-roll
      // (the streaming transcript comes from the PCM worklet, not these chunks).
      discardPreRoll(prepared);
      usedPreparedCapture = !!prepared;
      // A cancelled preparation resolves to null. Do not open a replacement mic.
      if (startWasCancelled()) {
        this._disposePrepared(prepared);
        this._settleStreamingStart();
        return false;
      }
      constraints =
        prepared?.constraints ??
        (await this._getStartConstraints(forceDefaultMic, staleMicDeviceId));
      const tConstraints = performance.now();

      // 1. Get mic stream (can take 10-15s on a cold driver — unless a prepared
      //    capture or a held master stream already opened the device).
      const stream = prepared?.stream ?? (await this._acquireCaptureStream(constraints));
      const tMedia = performance.now();
      if (startWasCancelled() || !sameOwner()) {
        stream.getTracks().forEach((track) => track.stop());
        this._markCaptureStreamReleased();
        throw new DOMException("Transcription cancelled", "AbortError");
      }

      // Cleanup must be able to release the mic while context or worklet setup awaits.
      this.streamingStream = stream;

      const audioTrack = stream.getAudioTracks()[0];

      if (audioTrack) {
        const settings = audioTrack.getSettings();
        logger.info(
          "Streaming recording started with microphone",
          {
            label: audioTrack.label,
            deviceId: settings.deviceId?.slice(0, 20) + "...",
            sampleRate: settings.sampleRate,
            channelCount: settings.channelCount,
            usedCachedId: !!this.cachedMicDeviceId,
            muted: audioTrack.muted,
            readyState: audioTrack.readyState,
          },
          "audio"
        );
      }

      // Start fallback recorder in case streaming produces no results.
      this._streamingFallbackSegments = [];
      this._recordingSpool = this._startRecordingSpool();
      this.startStreamingFallbackRecorder(stream);

      // 2. Set up the audio pipeline to capture while the provider connects.
      const audioContext = await this.getOrCreateAudioContext();
      if (startWasCancelled()) {
        this._settleStreamingStart();
        return false;
      }
      this.streamingAudioContext = audioContext;
      this.streamingSource = audioContext.createMediaStreamSource(stream);

      // Level source for the live waveform: the batch path reads the
      // speech-gate analyser, which never attaches to streaming recordings.
      this.streamingAnalyser = audioContext.createAnalyser();
      this.streamingAnalyser.fftSize = 2048;
      this.streamingSource.connect(this.streamingAnalyser);

      if (!this.workletModuleLoaded) {
        await audioContext.audioWorklet.addModule(this.getWorkletBlobUrl());
        this.workletModuleLoaded = true;
      }

      if (startWasCancelled()) {
        this._settleStreamingStart();
        return false;
      }
      // Downmix in Web Audio before the PCM worklet reads its single input channel.
      this.streamingProcessor = new AudioWorkletNode(audioContext, "pcm-streaming-processor", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      // Decided once per session, so a config refresh mid-recording cannot
      // change how this session's stream errors are handled. Only a
      // session whose fallback recorder started has a capture to fail over
      // to; stop finishes that recorder before a refused commit can arrive.
      const holdUntilConnected = holdsAudioUntilConnected({
        providerName,
        cloudTranscriptionMode: captureSettings.cloudTranscriptionMode,
        cloudTranscriptionModel: captureSettings.cloudTranscriptionModel,
      });
      const failsOver =
        Boolean(this.streamingFallbackRecorder) &&
        failsOverStreamingSession({
          providerName,
          cloudTranscriptionMode: captureSettings.cloudTranscriptionMode,
          cloudTranscriptionModel: captureSettings.cloudTranscriptionModel,
        });
      // These routes cue the user before their session exists, and main can drop
      // what reaches a connection it replaces (a warmup for another route, a failed
      // one, a session retry). So the audio waits here until the session has started.
      let heldFrames = holdUntilConnected ? [] : null;
      let workletFlushed = false;

      this.streamingProcessor.port.onmessage = (event) => {
        // The worklet posts its remaining PCM followed by a "flushed" sentinel
        // on stop; always settle the flush waiter even if ownership changed so
        // flushStreamingWorklet never hangs until its watchdog expires.
        if (event.data === "flushed") {
          workletFlushed = true;
          this._streamingFlushResolve?.();
          return;
        }
        if (!ownsSession() || !this.isStreaming || workletFlushed) return;
        // Measured from the first chunk: a recording that fails over later
        // still has its opening words in the gate.
        recordPcm16SpeechWindow(this._streamingSpeechGateState, event.data);
        if (this._streamingFailoverReason) return;
        if (assemblyAiAudioQueue) assemblyAiAudioQueue.enqueue(event.data);
        else if (heldFrames) heldFrames.push(event.data);
        else provider.send(event.data);
      };

      this.isStreaming = true;
      this.streamingSource.connect(this.streamingProcessor);

      const tPipeline = performance.now();

      // 3. Register IPC event listeners BEFORE connecting, so no transcript
      //    events are lost during the connect handshake.
      this.streamingFinalText = "";
      this.streamingPartialText = "";
      this.streamingSupportsLivePartials = true;
      this.streamingTextBump = null;
      this.streamingTextDebounce = null;

      const partialCleanup = provider.onPartial((text) => {
        if (!ownsSession()) return;
        this.streamingPartialText = text;
        this.streamingTextBump?.();
        this.onPartialTranscript?.(text);
      });

      const finalCleanup = provider.onFinal((text) => {
        if (!ownsSession()) return;
        // text = accumulated final text from streaming provider.
        // Extract just the new segment (delta from previous accumulated final),
        // or notify on any non-prefix revision or cleared partial (e.g. Gemini Smart
        // rewriting, clearing, or trimming a filler-only turn).
        const prevText = this.streamingFinalText;
        const hadPartial = Boolean(this.streamingPartialText);
        this.streamingFinalText = text;
        this.streamingPartialText = "";
        this.streamingTextBump?.();
        const newSegment = text.startsWith(prevText) ? text.slice(prevText.length) : text;
        if (newSegment || text !== prevText || hadPartial) {
          this.onStreamingCommit?.(newSegment);
        }
      });

      const errorCleanup = provider.onError((error) => {
        if (!ownsSession() || error?.code === "AUTH_CONTEXT_CHANGED") return;
        if (providerName === "sarvam" && isSarvamAccountFailure(error)) {
          if (error.sarvamCaptureId !== this._activeStreamingConfig.sarvamCaptureId) return;
          this._activeStreamingConfig.sarvamFailure = errorFromIpcResult(error);
        }
        logger.error("Streaming provider error", { error }, "streaming");
        assemblyAiAudioQueue?.cancel();
        // Managed Hosted STT refuses a second concurrent recording on the account,
        // and any of these sockets can drop mid-recording. The fallback recorder
        // has the whole capture, so keep recording and let stop upload it rather
        // than cutting the user off behind an error.
        if (failsOver) {
          this._streamingFailoverReason ??= "stream_no_final";
          return;
        }
        if (!this._activeStreamingConfig?.sarvamFailure) {
          if (typeof error === "string") {
            this.onError?.({ title: "Streaming Error", description: error });
          } else {
            // A fatal Sarvam error arrives as IPC error fields, which carry its translation.
            const failure = errorFromIpcResult(error);
            this.onError?.({ ...failure, title: "Streaming Error", description: failure.message });
          }
        }
        if (this.isStreaming) {
          logger.warn("Connection lost during streaming, auto-stopping", {}, "streaming");
          this.stopStreamingRecording().catch((e) => {
            logger.error(
              "Auto-stop after connection loss failed",
              { error: e.message },
              "streaming"
            );
          });
        }
      });

      const sessionEndCleanup = provider.onSessionEnd((data) => {
        if (!ownsSession()) return;
        logger.debug("Streaming session ended", data, "streaming");
        if (data.text) {
          this.streamingFinalText = data.text;
        }
      });

      this.streamingCleanupFns = [partialCleanup, finalCleanup, errorCleanup, sessionEndCleanup];
      if (startWasCancelled()) {
        // Cancelled while the mic was opening: never flip to recording.
        await this.cleanupStreaming();
        // cancelStreamingRecording may already be awaiting this start's
        // settlement before it can disconnect the provider.
        this._settleStreamingStart();
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
        return false;
      }
      this.isRecording = true;
      this.recordingStartTime = Date.now();
      this.onStateChange?.({ isRecording: true, isProcessing: false, isStreaming: true });
      const openStreamingPreview = () => {
        if (streamingPreviewOpened) return;
        streamingPreviewOpened = true;
        void window.electronAPI
          ?.updateDictationPreview?.("", { openSession: true })
          ?.catch((error) =>
            logger.warn("Failed to open streaming transcription preview", {
              error: error?.message,
            })
          );
      };
      const initialPreviewSupport = this._resolveInitialStreamingPreviewSupport(
        providerName,
        captureSettings
      );
      if (initialPreviewSupport === "supported") {
        this.streamingSupportsLivePartials = true;
        if (!this.stopRequestedDuringStreamingStart) {
          openStreamingPreview();
        }
      } else if (initialPreviewSupport === "unsupported") {
        this.streamingSupportsLivePartials = false;
        window.electronAPI?.hideDictationPreview?.();
      }
      await this.beginMicRecovery(stream);

      // A combined cleanup's prompt is fixed when its session is minted, so when
      // the cleanup takes a tone the start waits briefly for the app being
      // dictated into before minting. Audio from the wait is held until the
      // session has started: with no warm socket main has nowhere to buffer it,
      // and a warm one minted for another app is replaced. An app not known by
      // then (a Wayland AT-SPI target takes about a second) gets no combined
      // cleanup: /api/reason cleans up in its tone at stop.
      const pipelineSettings = getSettings();
      const needsPipelineToneWait =
        (providerName === HOSTED_STT_PROVIDER || providerName === "gemini") &&
        (this.cleanupTakesTone(pipelineSettings) ||
          hasEnabledAppRules(pipelineSettings.appDictationRules)) &&
        this.getPipelineCleanupOptions(pipelineSettings);
      const needsLanguageWait =
        Boolean(this.toneStylePromise) && this._ruleSttLanguages().length > 0;
      let earlyTarget = null;
      if (needsPipelineToneWait || needsLanguageWait) {
        heldFrames ??= [];
        const waitMs = Math.max(0, this.toneStyleStartDeadline - performance.now());
        earlyTarget = await this.resolveActiveDictationTarget(waitMs);
      }
      this._sttLanguageSent = true;
      if (providerName === "sarvam" && this._activeStreamingConfig) {
        this._activeStreamingConfig.sarvamInputLanguage = resolveSarvamInputLanguage(
          this.getEffectiveSttLanguage(getSettings())
        );
      }
      if (startWasCancelled()) {
        // cancelStreamingRecording waits for this settlement before it
        // releases the capture; minting a session now would only waste one.
        this._settleStreamingStart();
        return false;
      }
      if (needsPipelineToneWait || needsLanguageWait) {
        this.lastToneAppCategory = earlyTarget?.appCategory ?? null;
      }
      const earlyTranslation = earlyTarget?.matchedRule?.overrides?.translationTarget;
      const ruleDisablesCombinedCleanup =
        earlyTarget?.matchedRule?.style?.mode === "raw" ||
        earlyTarget?.matchedRule?.style?.mode === "custom" ||
        Boolean(earlyTranslation && earlyTranslation !== "off");
      this._activePipelineOptions =
        ruleDisablesCombinedCleanup ||
        ((this.cleanupTakesTone(pipelineSettings) ||
          hasEnabledAppRules(pipelineSettings.appDictationRules)) &&
          !this.lastToneAppCategory)
          ? undefined
          : this.getPipelineCleanupOptions(pipelineSettings, {
              appCategory: this.lastToneAppCategory,
              matchedRule: earlyTarget?.matchedRule ?? null,
            });

      // 4. Connect WebSocket.
      const result = await withSessionRefresh(async () => {
        if (!sameOwner() || startWasCancelled())
          throw new DOMException("Transcription cancelled", "AbortError");
        const streamingSettings =
          providerName === "openai-realtime" || providerName === "elevenlabs-realtime"
            ? captureSettings
            : getSettings();
        const { useLocalWhisper } = streamingSettings;
        const sessionOptions = buildStreamingSessionOptions({
          providerName,
          settings: streamingSettings,
          language:
            this._activeStreamingConfig?.sarvamInputLanguage ??
            this.getEffectiveSttLanguage(streamingSettings),
          keyterms: this.getKeyterms(),
          voiceAgentRequested: this.voiceAgentRequested,
          translationRequested: this.translationRequested,
          geminiSmartAllowed: providerName === "gemini" ? canUseGeminiSmartCleanup() : false,
          cleanupReachable: Boolean(getEffectiveCleanupModel() || isCloudCleanupMode()),
          pipelineOptions: this._activePipelineOptions,
        });
        // Decided from the credentials this session opens with, so a mode
        // switch before stop cannot move its words in or out of Cloud usage.
        this._streamingMeteredByCloud = isCloudMeteredStream(sessionOptions);
        if (isLiveCapture)
          sessionOptions.liveCaptureId = this._activeStreamingConfig.liveCapture.id;
        if (providerName === "sarvam") {
          this._activeStreamingConfig.sarvamMode = sessionOptions.sarvamMode;
          sessionOptions.sarvamCaptureId = this._activeStreamingConfig.sarvamCaptureId;
        }
        if (providerName === "gemini") {
          this._activeStreamingConfig.geminiMode = sessionOptions.geminiMode;
        }
        const res = await provider.start(sessionOptions);
        if (providerName === HOSTED_STT_PROVIDER) {
          this.streamingSupportsLivePartials = false;
        } else {
          this.streamingSupportsLivePartials = res?.supportsLivePartials !== false;
        }
        if (providerName === "gemini" && sessionOptions.mode === "openwhispr" && res?.success) {
          (this._geminiLivePartialsByLanguage ??= new Map()).set(
            sessionOptions.language || "auto",
            this.streamingSupportsLivePartials
          );
        }
        if (!this.streamingSupportsLivePartials) {
          if (streamingPreviewOpened || captureSettings.showTranscriptionPreview) {
            window.electronAPI?.hideDictationPreview?.();
          }
        } else if (
          (initialPreviewSupport === "pending" || initialPreviewSupport === "unsupported") &&
          res?.success &&
          !startWasCancelled() &&
          !this.stopRequestedDuringStreamingStart
        ) {
          openStreamingPreview();
        }
        // The user is gone: no upgrade prompt, session refresh or retry for this answer.
        if (startWasCancelled()) return res;

        return this.classifyStreamingStartResult(res, { useLocalWhisper });
      });
      const tWs = performance.now();
      this._settleStreamingStart();
      if (startWasCancelled()) return false;
      if (!sameOwner()) {
        await this.cancelStreamingRecording();
        return false;
      }

      if (result.needsFallback && streamingPreviewOpened) {
        window.electronAPI?.hideDictationPreview?.();
      }

      const startFallbackReason =
        this._streamingStartFallbackReason || this.streamingFallbackReason;
      this._streamingStartFallbackReason = null;
      // Even after release, the fallback recorder holds the original capture.
      // Reopening the microphone would lose it and record past the hotkey.
      if (
        result.needsFallback &&
        (this._connectingCaptureStop || (startFallbackReason && this.streamingFallbackRecorder))
      ) {
        this._streamingFailoverReason = startFallbackReason || "session_unavailable";
        this.streamingFallbackReason = null;
        heldFrames = null;
        logger.info(
          "Streaming unavailable, keeping audio for batch transcription",
          { providerName, reason: this._streamingFailoverReason },
          "streaming"
        );
        if (this.stopRequestedDuringStreamingStart) return this._applyDeferredStreamingStop();
        return true;
      }

      if (result.needsFallback) {
        if (this._earlyStreamingCaptureStop) {
          // Stop already closed the mic. Let the normal batch pipeline recheck
          // the selected route and policy using the capture we retained.
          assemblyAiAudioQueue.cancel();
          return this.stopStreamingRecording({ batchFallback: true });
        }
        this.isRecording = false;
        this.recordingStartTime = null;
        this.stopRequestedDuringStreamingStart = false;
        await this.cleanupStreaming();
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
        logger.debug("Streaming unavailable, falling back to regular recording", {}, "streaming");
        return this.startRecording(false, sameOwner);
      }

      if (ownsSession()) {
        assemblyAiAudioQueue?.start();
        if (!this._streamingFailoverReason) heldFrames?.forEach((frame) => provider.send(frame));
      }
      heldFrames = null;

      logger.info(
        "Streaming start timing",
        {
          constraintsMs: Math.round(tConstraints - t0),
          getUserMediaMs: Math.round(tMedia - tConstraints),
          pipelineMs: Math.round(tPipeline - tMedia),
          wsConnectMs: Math.round(tWs - tPipeline),
          totalMs: Math.round(tWs - t0),
          usedWarmConnection: result.usedWarmConnection,
          usedPreparedCapture,
          micWarm: isMicWarm(this._micWarmedAt, Date.now()),
        },
        "streaming"
      );

      if (this.stopRequestedDuringStreamingStart) {
        return holdUntilConnected
          ? this._applyDeferredStreamingStop()
          : this.stopStreamingRecording();
      }
      return true;
    } catch (error) {
      const stopRequested = this.stopRequestedDuringStreamingStart;
      this._cancelActivationCapture(this._takeActivationCapture());
      this._settleStreamingStart();
      this.stopRequestedDuringStreamingStart = false;
      if (streamingPreviewOpened) {
        streamingPreviewOpened = false;
        window.electronAPI?.hideDictationPreview?.();
      }

      if (startWasCancelled()) return false;

      if (!sameOwner()) {
        // Start has settled, so cancellation alone would skip a mic acquired
        // before the worklet could start streaming.
        if (this.isStreaming) await this.cancelStreamingRecording();
        else await this.cleanupStreaming();
        return false;
      }
      const attemptedDeviceId = constraints?.audio?.deviceId?.exact ?? null;
      if (
        isStaleDeviceError(error) &&
        !forceDefaultMic &&
        !stopRequested &&
        attemptedDeviceId &&
        attemptedDeviceId !== "default"
      ) {
        // Pinned mic is gone (Chromium rotates IDs / device unplugged). Retry on its new ID,
        // then once on the default mic. See #900.
        const useDefaultMic = Boolean(staleMicDeviceId);
        this.cachedMicDeviceId = null;
        await this.cleanupStreaming();
        this.isRecording = false;
        this.recordingStartTime = null;
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
        logger.warn("Pinned microphone unavailable, retrying", { useDefaultMic }, "streaming");
        return this.startStreamingRecording(useDefaultMic, sameOwner, {
          staleMicDeviceId: attemptedDeviceId,
        });
      }

      logger.error(
        "Failed to start streaming recording",
        { provider: providerName, error: error.message, code: error.code },
        "streaming"
      );

      let errorTitle = "Streaming Error";
      let errorDescription = `Failed to start streaming: ${error.message}`;

      if (error.code === "AUTH_EXPIRED" || error.code === "AUTH_REQUIRED") {
        errorTitle = "Sign-in Required";
        errorDescription =
          "Your OpenWhispr Cloud session is unavailable. Please sign in again from Settings.";
      } else if (error.code === "NETWORK_ERROR") {
        errorTitle = "streaming.errors.cloudUnreachable.title";
        errorDescription = error.messageKey || "streaming.errors.cloudUnreachable.generic";
      }

      if (providerName === "sarvam" && isSarvamAccountFailure(error) && this.recordingStartTime) {
        const startedAt = this.recordingStartTime;
        const capture = this.stopConnectingCapture();
        await capture.finished;
        if (!startWasCancelled()) {
          const capturedAudio = await this.collectStreamingFallbackAudio();
          if (capturedAudio && !startWasCancelled()) {
            this.lastAudioBlob = capturedAudio;
            await this.saveFailedTranscription(error.message, error.code, {
              durationSeconds: (capture.endedAt - startedAt) / 1000,
              analyticsOccurredAt: new Date(startedAt).toISOString(),
            });
          }
        }
        this._streamingFallbackSegments = [];
      }
      if (!startWasCancelled()) {
        this.onError?.(
          describeMicStartError(error) ?? {
            ...transcriptionFailureOutcome(error).report,
            title: errorTitle,
            description: errorDescription,
          }
        );
      }

      if (this._earlyStreamingCaptureStop) {
        await this._earlyStreamingCaptureStop.completion;
        if (startWasCancelled()) return false;
        this.isProcessing = false;
      }
      await this.cleanupStreaming();
      this._clearDictationTargetState();
      this.isRecording = false;
      this.isProcessing = false;
      this.recordingStartTime = null;
      this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
      return false;
    } finally {
      this._startInProgress = false;
    }
  }

  // Resolves once the transcript stops moving. An outstanding partial proves its
  // final is still in flight, so only the ceiling ends the wait until it lands —
  // a plain debounce would expire on the very tail this exists to catch.
  awaitStreamingTextSettled(ceilingMs = STREAMING_FINAL_CEILING_MS) {
    return new Promise((resolve) => {
      const settle = () => {
        clearTimeout(this.streamingTextDebounce);
        clearTimeout(ceiling);
        this.streamingTextBump = null;
        this.streamingTextDebounce = null;
        resolve();
      };
      const ceiling = setTimeout(settle, ceilingMs);
      const arm = () => {
        clearTimeout(this.streamingTextDebounce);
        if (this.streamingPartialText) return;
        this.streamingTextDebounce = setTimeout(settle, STREAMING_FINAL_QUIET_MS);
      };
      this.streamingTextBump = arm;
      arm();
    });
  }

  async flushStreamingWorklet() {
    const processor = this.streamingProcessor;
    if (!processor) return;
    let watchdog;
    const flushed = new Promise((resolve, reject) => {
      this._streamingFlushResolve = resolve;
      watchdog = setTimeout(
        () => reject(new Error("Audio worklet did not flush")),
        PREVIEW_FLUSH_WATCHDOG_MS
      );
    });
    try {
      processor.port.postMessage("stop");
      await flushed;
    } finally {
      clearTimeout(watchdog);
      if (this.streamingProcessor === processor) {
        this._streamingFlushResolve = null;
        processor.port.onmessage = null;
        processor.disconnect();
        this.streamingProcessor = null;
      }
    }
  }

  // Release the capture independently of the WebSocket handshake. Its held
  // PCM, including the worklet's last partial frame, can still be submitted.
  stopConnectingCapture() {
    if (this._connectingCaptureStop) return this._connectingCaptureStop;
    this.isRecording = false;
    this.isProcessing = true;
    this.micRecovery.stop();
    this.streamingSource?.disconnect();
    const endedAt = Date.now();
    const finished = this._streamingMicSwapPromise || this.finishStreamingFallbackSegment();
    const flush = this.streamingProcessor
      ? this.flushStreamingWorklet().catch((error) => ({ success: false, error: error.message }))
      : null;
    this._connectingCaptureStop = { endedAt, finished, flush };
    this.streamingStream?.getTracks().forEach((track) => track.stop());
    this.onStateChange?.({ isRecording: false, isProcessing: true, isStreaming: false });
    return this._connectingCaptureStop;
  }

  // The start resolves once the recording has begun. The stop finalizes on its own,
  // so its outcome (an error or no-speech pill) never reads as a fresh start.
  _applyDeferredStreamingStop() {
    this.stopRequestedDuringStreamingStart = false;
    logger.debug("Applying deferred streaming stop requested during startup", {}, "streaming");
    void this.stopStreamingRecording().catch((error) =>
      logger.error("Deferred streaming stop failed", { error: error.message }, "streaming")
    );
    return true;
  }

  finishAssemblyAiCapture() {
    // Detach the input and stop the recorder now. The worklet can still post
    // its last captured samples after the live input has been released.
    const flushed = this.flushStreamingWorklet().catch((error) => {
      logger.warn("AssemblyAI capture did not flush", { error: error.message }, "streaming");
    });
    this.disconnectStreamingSource();
    const fallback =
      this._streamingMicSwapPromise ??
      this.finishStreamingFallbackSegment().catch((error) => {
        logger.warn(
          "AssemblyAI fallback recording did not finish",
          { error: error.message },
          "streaming"
        );
      });
    this.releaseStreamingCaptureStream();
    return Promise.all([flushed, fallback]);
  }

  stopStreamingCaptureDuringStart() {
    const liveCaptureId = this._activeStreamingConfig?.liveCapture?.id;
    if (!this.streamingStartInProgress || (!this._assemblyAiAudioQueue && !liveCaptureId))
      return false;
    if (!this.isRecording) {
      if (
        this._earlyStreamingCaptureStop ||
        this._connectingCaptureStop ||
        this._streamingStopPromise
      )
        return false;
      // A release before the capture report must also close a mic that is open
      // while Chromium is still preparing the audio context or worklet.
      void this.cancelStreamingRecording();
      return true;
    }
    this.stopRequestedDuringStreamingStart = true;
    if (liveCaptureId) {
      this.stopConnectingCapture();
      return true;
    }
    this.isRecording = false;
    this.isProcessing = true;
    this.micRecovery.stop();

    const completion = this.finishAssemblyAiCapture();
    if (this._activationCapture) {
      void window.electronAPI?.stopActivationCapture?.(this._activationCapture).catch(() => {});
    }
    this._earlyStreamingCaptureStop = {
      stoppedAt: Date.now(),
      completion,
    };
    this.onStateChange?.({ isRecording: false, isProcessing: true, isStreaming: false });
    return true;
  }

  async stopStreamingRecording({ batchFallback = false } = {}) {
    if (this.streamingStartInProgress) {
      if (this.stopStreamingCaptureDuringStart()) return true;
      this.stopRequestedDuringStreamingStart = true;
      const activeProvider = this.getActiveStreamingProviderName();
      if (this.isRecording && (activeProvider === "sarvam" || activeProvider === "gemini")) {
        this.stopConnectingCapture();
      }
      logger.debug("Streaming stop requested while start is in progress", {}, "streaming");
      return true;
    }

    if (this._streamingStopPromise) {
      return this._streamingStopPromise;
    }
    if (!this.isStreaming) return false;

    const sessionId = this._activeStreamingSessionId;
    const spool = this._takeRecordingSpool();
    const delivery = { activationCapture: this._takeActivationCapture(), batchFallback };
    if (delivery.activationCapture && !this._earlyStreamingCaptureStop)
      void window.electronAPI?.stopActivationCapture?.(delivery.activationCapture).catch(() => {});
    const stopPromise = this._finalizeStreamingRecording(sessionId, delivery);
    this._streamingStopPromise = stopPromise;
    this._streamingStopMode = "finalize";
    try {
      return await stopPromise;
    } finally {
      // The stop settles at delivery; the spool waits until the result is saved.
      this._cancelActivationCapture(delivery.activationCapture);
      if (spool) void Promise.resolve(delivery.resultHandled).finally(() => spool.finish());
      if (this._streamingStopPromise === stopPromise) {
        this._streamingStopPromise = null;
        this._streamingStopMode = null;
      }
      this._endStreamingSession(sessionId);

      // Finalization has several provider/reasoning awaits. A thrown error must
      // never leave the renderer or main process stuck in a busy lifecycle.
      const needsIdleNotification = this.isRecording || this.isProcessing || this.isStreaming;
      this.isRecording = false;
      this.isProcessing = false;
      this.isStreaming = false;
      if (needsIdleNotification) {
        this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
      }
    }
  }

  _requestStreamingCancellation() {
    this._streamingCancellationGeneration += 1;
    this._cancelPendingStreamingFinal?.();
    this._assemblyAiAudioQueue?.cancel();
    ReasoningService.cancelAllRequests();
    window.electronAPI?.cancelCloudTranscription?.();
    this._activeTranscriptionAbortController?.abort();
    this._activeTranscriptionAbortController = null;
    this.pendingSelectionEdit = null;
    this.pendingAssistantConversation = null;
    this.pendingCleanupFailure = null;
    this.screenContextPromise = null;
    this.screenCaptureRoute = null;
    this._clearDictationTargetState();
    this.selectionCapturePromise = null;
  }

  async cancelStreamingRecording() {
    this._cancelActivationCapture(this._takeActivationCapture());
    if (this._streamingStopPromise) {
      if (this._streamingStopMode === "finalize") {
        this._activeProcessingPipeline = null;
        this._requestStreamingCancellation();
      }
      return this._streamingStopPromise;
    }
    if (!this.isStreaming && !this.streamingStartInProgress) {
      return false;
    }

    const sessionId = this._activeStreamingSessionId;
    const spool = this._takeRecordingSpool();
    const providerName = this.getActiveStreamingProviderName();
    const provider = this.getStreamingProvider(providerName);
    const cancelPromise = (async () => {
      this._requestStreamingCancellation();
      this.stopRequestedDuringStreamingStart = false;
      this.recordingStartTime = null;
      this.isRecording = false;
      this._activeProcessingPipeline = null;
      this.isProcessing = true;
      this.micRecovery.stop();
      this.cleanupStreamingAudio();
      this.cleanupStreamingListeners(sessionId);
      this._streamingFallbackSegments = [];
      this.onStateChange?.({ isRecording: false, isProcessing: true, isStreaming: false });

      // Abort the captured Live session before awaiting startup. A cancellation
      // sent before dispatch is harmless, and the cancelled start never dispatches.
      const liveAbort = provider.abort?.().catch(() => {});
      // Esc is live during a per-recording cold connect, which can take seconds.
      // Stopping aborts the mint and socket, so the start settles now and the pill
      // doesn't sit busy until the connect times out.
      const cancelSettings = getSettings();
      if (
        !liveAbort &&
        this.streamingStartInProgress &&
        holdsAudioUntilConnected({
          providerName,
          cloudTranscriptionMode: cancelSettings.cloudTranscriptionMode,
          cloudTranscriptionModel: cancelSettings.cloudTranscriptionModel,
        })
      ) {
        void this.getStreamingProvider(providerName)
          .stop()
          .catch(() => {});
      }

      const providerStop = this._waitForStreamingStartSettlement()
        .then(async () => {
          await this._earlyStreamingCaptureStop?.completion;
          // Startup may have attached replacement capture resources after the
          // first synchronous cleanup. Reclaim them once startup can no longer
          // mutate the session, then disconnect its provider.
          this.micRecovery.stop();
          this.cleanupStreamingAudio();
          this.cleanupStreamingListeners(sessionId);
          return liveAbort || this.getStreamingProvider(providerName).stop?.();
        })
        .catch((error) => {
          logger.debug(
            "Streaming disconnect after cancellation failed",
            { error: error.message },
            "streaming"
          );
        });
      // MediaRecorder posts its final chunk and stop after release. Wait for
      // that callback before dropping the cancelled recording's segments.
      await Promise.all([
        providerStop,
        this.cleanupPreview({ dismiss: true }),
        this._connectingCaptureStop?.finished,
      ]);
      this._streamingFallbackSegments = [];
      return true;
    })();

    this._streamingStopPromise = cancelPromise;
    this._streamingStopMode = "cancel";
    try {
      return await cancelPromise;
    } finally {
      spool?.finish();
      if (this._streamingStopPromise === cancelPromise) {
        this._streamingStopPromise = null;
        this._streamingStopMode = null;
      }
      this._endStreamingSession(sessionId);
      this.isRecording = false;
      this.isProcessing = false;
      this.isStreaming = false;
      this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
    }
  }

  async _finalizeStreamingRecording(sessionId, delivery = {}) {
    if (
      sessionId !== null &&
      sessionId !== undefined &&
      this._activeStreamingSessionId !== sessionId
    ) {
      return false;
    }

    const providerName = this.getActiveStreamingProviderName();
    const provider = this.getStreamingProvider(providerName);
    const liveCapture = this._activeStreamingConfig?.liveCapture;
    const cancellationGeneration = this._streamingCancellationGeneration;
    const sameOwner = this._recordingOwner ?? captureInferenceOwner(DICTATION_INFERENCE_SCOPES);
    const wasCancelled = () =>
      !sameOwner() || cancellationGeneration !== this._streamingCancellationGeneration;
    let cancelledSocketStop;
    let fallbackBlob = null;
    let finalText = "";
    // What a dropped Gemini session had heard, kept in case the upload fails too.
    let droppedStreamText = "";
    const durationSeconds = this.recordingStartTime
      ? ((this._connectingCaptureStop?.endedAt ??
          this._earlyStreamingCaptureStop?.stoppedAt ??
          Date.now()) -
          this.recordingStartTime) /
        1000
      : null;
    const analyticsOccurredAt = new Date(this.recordingStartTime || Date.now());
    const keepFencedTranscript = (overrideTranscript) => {
      window.electronAPI?.dismissDictationPreview?.();
      const fencedText =
        typeof overrideTranscript === "string"
          ? overrideTranscript
          : finalText || this.streamingFinalText || this.streamingPartialText || "";
      const fencedAudio =
        fallbackBlob || this.getLargestRecordedSegment(this._streamingFallbackSegments || []);
      delivery.resultHandled = this._keepRouteFencedDictation(
        sameOwner,
        { durationSeconds, analyticsOccurredAt: analyticsOccurredAt.toISOString() },
        fencedText,
        fencedAudio
      );
      return true;
    };
    const abandonFinalization = async () => {
      window.electronAPI?.dismissDictationPreview?.();
      if (!sameOwner()) keepFencedTranscript();
      this.cleanupStreamingAudio();
      this.cleanupStreamingListeners(sessionId);
      this._streamingFallbackSegments = [];
      try {
        await (cancelledSocketStop || (provider.abort ? provider.abort() : provider.stop?.()));
      } catch (error) {
        logger.debug(
          "Streaming disconnect after cancellation failed",
          { error: error.message },
          "streaming"
        );
      }
      return true;
    };

    const stoppedCapture = this._earlyStreamingCaptureStop;
    if (liveCapture) {
      this._cancelPendingStreamingFinal = () => {
        this._cancelPendingStreamingFinal = null;
        this._streamingFlushResolve?.();
        cancelledSocketStop = provider.abort().catch(() => {});
      };
    }

    // Enter processing synchronously, before any mic/provider await. This is
    // the authoritative guard that makes a second hotkey a no-op for the full
    // finalization and reasoning interval.
    // Supersede cancelled batch work that may still be settling in the background.
    this._activeProcessingPipeline = null;
    this.isRecording = false;
    this.isProcessing = true;
    this.recordingStartTime = null;
    this.onStateChange?.({ isRecording: false, isProcessing: true, isStreaming: false });

    this.micRecovery.stop();
    if (this._connectingCaptureStop) await this._connectingCaptureStop.finished;
    if (stoppedCapture) {
      await stoppedCapture.completion;
    } else if (this._assemblyAiAudioQueue) {
      await this.finishAssemblyAiCapture();
    } else if (this._streamingMicSwapPromise) {
      // Let the swap finish its fallback segment before ending the capture.
      await this._streamingMicSwapPromise;
    }
    if (wasCancelled()) return abandonFinalization();

    const t0 = performance.now();
    finalText = this.streamingFinalText || "";

    // Sarvam's session.end can take up to 15 seconds. Closing its socket settles
    // the pending final immediately, including when the user cancels processing.
    const finalizeAcknowledgedStream = async () => {
      if (providerName === "sarvam" || providerName === "gemini")
        this._cancelPendingStreamingFinal = () => {
          this._cancelPendingStreamingFinal = null;
          cancelledSocketStop = provider.stop().catch(() => {});
        };
      try {
        return await provider.finalize();
      } catch (error) {
        return { success: false, error: error.message };
      } finally {
        this._cancelPendingStreamingFinal = null;
      }
    };
    let acknowledgedFinal = null;
    let finalAcknowledged = false;
    let hostedSttFinal = null;
    let pipelineFinal = null;
    let liveAudioFlushed = true;
    // The worklet emits PCM followed by "flushed" on the same message port.
    // IPC sends and the finalization invoke preserve that order in the main process.
    if (liveCapture) {
      try {
        const flush = await (this._connectingCaptureStop?.flush ?? this.flushStreamingWorklet());
        liveAudioFlushed = flush?.success !== false;
      } catch {
        liveAudioFlushed = false;
      }
      if (wasCancelled()) return abandonFinalization();
    } else if (
      !this._streamingFailoverReason &&
      provider.finalizeAcknowledged &&
      (this.streamingProcessor || this._connectingCaptureStop?.flush)
    ) {
      try {
        acknowledgedFinal = await (this._connectingCaptureStop?.flush ??
          this.flushStreamingWorklet());
      } catch (error) {
        // An incomplete acknowledged capture must use the fallback recording.
        acknowledgedFinal = Promise.resolve({ success: false, error: error.message });
      }
      if (wasCancelled()) return abandonFinalization();
      acknowledgedFinal ||= finalizeAcknowledgedStream();
    } else if (this.streamingProcessor) {
      try {
        this.streamingProcessor.port.postMessage("stop");
        this.streamingProcessor.disconnect();
      } catch {
        /* Capture is already stopped. */
      }
      this.streamingProcessor = null;
    }
    this.disconnectStreamingSource();
    this.streamingAnalyser = null;
    this.streamingAudioContext = null;

    // Stop fallback recorder before stopping media tracks
    await this.finishStreamingFallbackSegment();
    if (wasCancelled()) return abandonFinalization();
    fallbackBlob = await this.collectStreamingFallbackAudio();
    if (wasCancelled()) return abandonFinalization();
    if (fallbackBlob) {
      this.lastAudioBlob = fallbackBlob;
    }
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];
    this._streamingFallbackSegments = [];

    this.releaseStreamingCaptureStream();
    const tAudioCleanup = performance.now();

    if (delivery.batchFallback) {
      window.electronAPI?.dismissDictationPreview?.();
      this.isStreaming = false;
      this.cleanupStreamingListeners(sessionId);
      await (provider.abort ? provider.abort() : provider.stop()).catch((error) => {
        logger.debug("Streaming disconnect error", { error: error.message }, "streaming");
      });
      if (wasCancelled()) return keepFencedTranscript();
      if (!fallbackBlob?.size) return true;
      const pipeline = this._startProcessingPipeline();
      pipeline.activationCapture = delivery.activationCapture;
      this._localSpeechGateState = this._streamingSpeechGateState;
      await this.processAudio(
        fallbackBlob,
        { durationSeconds, analyticsOccurredAt: analyticsOccurredAt.toISOString() },
        pipeline
      );
      delivery.resultHandled = pipeline.resultHandled;
      return true;
    }

    // 2. Wait for flushed buffer to travel: port -> main thread -> IPC -> WebSocket -> server.
    //    Then mark streaming done so no further audio is forwarded. AssemblyAI's
    //    capture already awaited the worklet flush; send what its paced queue
    //    still holds at once.
    if (this._assemblyAiAudioQueue) {
      this._assemblyAiAudioQueue.flush();
    } else if (!provider.finalizeAcknowledged && !liveCapture) {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (wasCancelled()) return abandonFinalization();
    this.isStreaming = false;
    const tFlush = performance.now();

    // 3. Finalize tells the provider to process any buffered audio and send final results.
    //    Wait for the transcript to settle before disconnecting.
    if (this._streamingFailoverReason) {
      // Mid-recording socket failover already stopped forwarding audio; skip
      // provider finalization so the full fallback capture is transcribed.
    } else if (provider.finalizeAcknowledged) {
      const result = await (acknowledgedFinal || finalizeAcknowledgedStream());
      finalAcknowledged = result?.success === true;
      if (
        finalAcknowledged &&
        (providerName === HOSTED_STT_PROVIDER || providerName === "gemini")
      ) {
        pipelineFinal = result;
      }
      if (finalAcknowledged && providerName === HOSTED_STT_PROVIDER) hostedSttFinal = result;
      if (finalAcknowledged && typeof result.text === "string") {
        this.streamingFinalText = result.text;
      }
      if (!result?.success) {
        if (providerName === "sarvam" && result && isSarvamAccountFailure(result))
          this._activeStreamingConfig.sarvamFailure = errorFromIpcResult(result);
        if (providerName === "gemini") this._streamingFailoverReason ??= "stream_no_final";
        logger.warn("Streaming finalization failed", { error: result?.error }, "streaming");
      }
    } else if (provider.awaitsFinalTranscript) {
      provider.finalize?.();
      // Live-capture streams finalize inside stop() when buffered audio is committed.
      if (!liveCapture) await this.awaitStreamingTextSettled(provider.finalCeilingMs);
    } else {
      provider.finalize?.();
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (wasCancelled()) return abandonFinalization();
    const tForceEndpoint = performance.now();

    const stopResult = await (liveAudioFlushed ? provider.stop() : provider.abort()).catch((e) => {
      logger.debug("Streaming disconnect error", { error: e.message }, "streaming");
      return { success: false };
    });
    const tTerminate = performance.now();

    const liveHadPreview = Boolean(liveCapture && this.streamingPartialText);
    if (liveCapture) {
      this._cancelPendingStreamingFinal = null;
      finalAcknowledged =
        liveAudioFlushed && stopResult?.success === true && stopResult.finalStatus === "completed";
      finalText = finalAcknowledged ? stopResult.text || "" : "";
      this._streamingFailoverReason = finalAcknowledged ? null : "stream_no_final";
    } else if (providerName === "sarvam") {
      // A partial or an earlier utterance omits the tail when the socket drops.
      finalText = finalAcknowledged ? this.streamingFinalText : "";
      if (!finalAcknowledged) this._streamingFailoverReason ??= "stream_no_final";
    } else if (this._streamingFailoverReason) {
      // Discard any partial pre-drop transcript so the full fallback recording is uploaded.
      finalText = "";
      if (providerName === "gemini") {
        const heardText =
          stopResult?.text || this.streamingFinalText || this.streamingPartialText || "";
        if (fallbackBlob?.size) droppedStreamText = heardText;
        else finalText = heardText;
      }
    } else {
      finalText =
        (provider.preferStopTranscript && stopResult?.text) || this.streamingFinalText || "";
      if (!finalText && this.streamingPartialText) {
        finalText = this.streamingPartialText;
        logger.debug(
          "Using partial text as fallback",
          { textLength: finalText.length },
          "streaming"
        );
      }
      if (!finalText && stopResult?.text) {
        finalText = stopResult.text;
        logger.debug(
          "Using disconnect result text as fallback",
          { textLength: finalText.length },
          "streaming"
        );
      }
    }
    this.cleanupStreamingListeners(sessionId);
    if (wasCancelled()) return keepFencedTranscript();

    const sessionModel = stopResult?.model || liveCapture?.model || pipelineFinal?.model;
    const streamingSttModel =
      sessionModel || (providerName === "gemini" ? "gemini-3.5-transcribe-live" : "nova-3");
    logger.info(
      "Streaming stop timing",
      {
        ...(sessionModel ? { model: sessionModel } : {}),
        durationSeconds,
        audioCleanupMs: Math.round(tAudioCleanup - t0),
        flushWaitMs: Math.round(tForceEndpoint - tAudioCleanup),
        finalSettleMs: Math.round(tForceEndpoint - tFlush),
        terminateRoundTripMs: Math.round(tTerminate - tForceEndpoint),
        totalStopMs: Math.round(tTerminate - t0),
        textLength: finalText.length,
      },
      "streaming"
    );

    const stSettings = getSettings();
    const meteredByCloud = this._streamingMeteredByCloud;
    const streamingSttProcessingMs = Number.isFinite(pipelineFinal?.asrFinalMs)
      ? Math.round(pipelineFinal.asrFinalMs)
      : Math.round(tTerminate - t0);
    const streamingAudioBytesSent =
      stopResult?.audioBytesSent || pipelineFinal?.audioBytesSent || 0;
    const requestedLanguage =
      this._activeStreamingConfig?.sarvamInputLanguage ?? this.getEffectiveSttLanguage(stSettings);
    const streamingInputLanguage =
      providerName === "sarvam" ? resolveSarvamInputLanguage(requestedLanguage) : requestedLanguage;
    const streamingSttLanguage = getBaseLanguageCode(streamingInputLanguage);
    const transcriptLanguage = sarvamTranscriptLanguage(
      providerName,
      this._activeStreamingConfig?.sarvamMode,
      streamingInputLanguage
    );
    const streamingSttWordCount = countSpokenWords(finalText);
    // Reasoning below reassigns `finalText` to the cleaned-up/agent output, so
    // snapshot the pre-reasoning transcript now to report as `rawText` — matching
    // the batch path, which already keeps raw and processed text separate.
    const rawStreamingText = finalText;

    let usedBatchFallback = false;
    let batchWarning = null;
    let batchFallbackResult = null;
    let failureReport = null;
    const isHostedSttStream = providerName === HOSTED_STT_PROVIDER;
    const detectedLanguageFields = isHostedSttStream
      ? hostedSttDetectedLanguageFields(hostedSttFinal)
      : {};
    const languageRouting = evaluateHostedSttLanguageRouting({
      language: streamingSttLanguage,
      final: hostedSttFinal,
      mode:
        isHostedSttStream && stSettings.cloudTranscriptionMode === "openwhispr"
          ? resolveHostedSttLanguageRoutingMode(this._activeStreamingConfig || this.sttConfig)
          : undefined,
    });
    const hostedSttLanguageRouting = languageRouting.comparison
      ? {
          ...languageRouting.comparison,
          fallbackAvailable:
            fallbackBlob?.size > 0 && resolveStreamingFallbackTarget(stSettings) === "cloud",
        }
      : undefined;
    const hostedSttCleanup = pipelineFinal?.cleanup;
    const hostedSttTelemetry = { hostedSttLanguageRouting, hostedSttCleanup };
    // A request whose text isn't the combined cleanup (a language fallback, a
    // cleanup redone through /api/reason, an agent command) must not report a
    // completed pipeline cleanup as its own.
    const uncombinedTelemetry = {
      hostedSttLanguageRouting,
      hostedSttCleanup: hostedSttCleanup?.status === "complete" ? undefined : hostedSttCleanup,
    };
    if (isHostedSttStream && languageRouting.comparison) {
      logger.info(
        "Hosted STT language routing comparison",
        {
          ...languageRouting.comparison,
          fallbackAvailable:
            fallbackBlob?.size > 0 && resolveStreamingFallbackTarget(stSettings) === "cloud",
        },
        "streaming"
      );
    }

    // Hosted STT renders speech outside its 25 languages as confident nonsense.
    // With a confident final estimate, send the kept recording through Cloud
    // as the same "auto" request the user makes without Hosted STT, before any
    // cleanup spends a call on the discarded text.
    if (
      isHostedSttStream &&
      fallbackBlob?.size > 0 &&
      resolveStreamingFallbackTarget(stSettings) === "cloud" &&
      languageRouting.fallback
    ) {
      logger.info(
        "Hosted STT detected an unsupported language, re-transcribing through Cloud",
        detectedLanguageFields,
        "streaming"
      );
      // Hosted STT's text is the nonsense this path exists to catch, so it is
      // never kept: a failed re-transcription ends as a batch recording's would.
      const failLanguageFallback = (error) => {
        logger.error(
          "Language re-transcription failed, discarding the Hosted STT transcript",
          { error: error.message, code: error.code },
          "streaming"
        );
        finalText = "";
        const outcome = transcriptionFailureOutcome(error);
        failureReport = limitRefusalReport(
          outcome.report,
          outcome.keepAudio && Boolean(this.lastAudioBlob)
        );
        if (outcome.keepAudio) {
          // error.transcript is Cloud's re-transcription, never Hosted STT's text.
          delivery.resultHandled = this.saveFailedTranscription(
            error.message,
            error.code || null,
            { durationSeconds, analyticsOccurredAt: analyticsOccurredAt.toISOString() },
            { transcript: error.transcript, clientTranscriptionId: error.transcriptClientId }
          );
        }
      };
      try {
        await this._settleSttLanguage();
        const batchResult = await this.processWithOpenWhisprCloud(
          fallbackBlob,
          {
            durationSeconds,
            analyticsOccurredAt: analyticsOccurredAt.toISOString(),
            streamingFallbackReason:
              languageRouting.comparison && !languageRouting.comparison.legacyFallback
                ? "language_supported_score_low"
                : "language_detected_unsupported",
            detectedLanguageFields,
            ...uncombinedTelemetry,
          },
          wasCancelled
        );
        if (wasCancelled()) return keepFencedTranscript();
        if (batchResult?.text) {
          finalText = batchResult.text;
          usedBatchFallback = true;
          batchFallbackResult = batchResult;
          batchWarning = batchResult.warning || null;
        } else {
          failLanguageFallback(
            Object.assign(new Error("No speech detected in audio"), { code: "NO_SPEECH_DETECTED" })
          );
        }
      } catch (languageFallbackErr) {
        if (wasCancelled())
          return keepFencedTranscript(
            typeof languageFallbackErr?.transcript === "string"
              ? languageFallbackErr.transcript
              : ""
          );
        failLanguageFallback(languageFallbackErr);
      }
    }

    let usedCloudReasoning = false;
    let combinedCleanup = false;
    let scriptHandled = false;
    let finalizeStSettings = stSettings;
    let finalizeStTranslationRequested = this.translationRequested;
    // The Cloud batch path already ran its own cleanup, agent or translation.
    if (finalText && !usedBatchFallback) {
      const reasoningStart = performance.now();
      const agentName = getAgentName();
      const screenContext = this.voiceAgentRequested ? await this.consumeScreenContext() : null;
      if (wasCancelled()) return keepFencedTranscript();
      const matchedRule = await this.resolveActiveAppRule();
      if (wasCancelled()) return keepFencedTranscript();
      const {
        settings: effectiveStSettings,
        translationRequested: effectiveTranslationRequested,
        skipCleanup,
      } = applyAppRuleOverrides(
        stSettings,
        matchedRule,
        this.translationRequested,
        this.voiceAgentRequested
      );
      finalizeStSettings = effectiveStSettings;
      finalizeStTranslationRequested = effectiveTranslationRequested;
      const route = resolveReasoningRoute(
        finalText,
        effectiveStSettings,
        agentName,
        this.voiceAgentRequested,
        effectiveTranslationRequested,
        screenContext,
        streamingSttLanguage,
        transcriptLanguage
      );
      if (
        effectiveTranslationRequested &&
        !this.voiceAgentRequested &&
        route.kind !== "translation"
      ) {
        this.notifyTranslationFallback("unreachable");
      }
      const hasAppRuleStyle = ["preset", "custom"].includes(matchedRule?.style.mode);
      const geminiSmartStandsIn =
        providerName === "gemini" &&
        this._activeStreamingConfig?.geminiMode === "smart" &&
        !this.voiceAgentRequested &&
        !effectiveTranslationRequested &&
        providerCleanupStandsIn(effectiveStSettings, {
          cleanupReachable: route.cleanupReachable,
          providerLlmAllowed: canUseGeminiSmartCleanup(),
          hasAppRuleStyle,
        });
      const skipForStandaloneSnippet =
        !this.voiceAgentRequested &&
        !effectiveTranslationRequested &&
        this.isStandaloneSnippetDictation(finalText, effectiveStSettings);
      if (!geminiSmartStandsIn && !skipForStandaloneSnippet) {
        this._noteCleanupRoute(effectiveStSettings, route, { skipCleanup });
      }
      const isCloudCleanup = isCloudCleanupMode();
      const toneStyle =
        !geminiSmartStandsIn && !skipForStandaloneSnippet && route.kind === "cleanup"
          ? await this.consumeToneStyle(finalText)
          : null;

      try {
        if (geminiSmartStandsIn) {
          logger.logReasoning("PROVIDER_CLEANUP_USED", { source: "gemini-streaming" });
        } else if (route.kind === "agent") {
          const reasoned = await this.processAgentCommand(
            finalText,
            route.model,
            agentName,
            {
              ...route.config,
              requiresAgent: true,
            },
            wasCancelled
          );
          if (hasTextContent(reasoned)) finalText = reasoned;
          logger.info(
            "Streaming dictation-agent complete",
            { reasoningDurationMs: Math.round(performance.now() - reasoningStart) },
            "streaming"
          );
        } else if (skipForStandaloneSnippet) {
          logger.logReasoning("REASONING_SKIPPED", {
            reason: "Standalone snippet trigger",
          });
        } else if (route.kind === "cleanup" && isCloudCleanup) {
          const context = this.getEffectiveCleanupLanguageContext(
            effectiveStSettings,
            route.config.language
          );
          const { customPrompt, usesSavedPrompt, toneFields } = resolveCloudCleanupTonePayload(
            toneStyle,
            this.getCustomPrompt(),
            effectiveStSettings.uiLanguage || "en",
            context
          );
          // ASR finished but the combined cleanup didn't: paste the raw text, as
          // any other failed cleanup does. Graceful status:"fallback" still falls
          // through to /api/reason below.
          if (pipelineFinal?.cleanupError && pipelineFinal?.cleanupStatus !== "fallback") {
            throw Object.assign(
              new Error(`Combined cleanup did not finish: ${pipelineFinal.cleanupError}`),
              { messageKey: "app.toasts.cleanupFailed.title" }
            );
          }
          const skipCustomCleanupGuards =
            usesSavedPrompt || Boolean(toneStyle?.customStyle?.trim());
          const spokenTriggersInFinal = skipCustomCleanupGuards
            ? []
            : matchedSnippetTriggers(finalText, effectiveStSettings.snippets);
          combinedCleanup =
            matchedRule?.style.mode !== "custom" &&
            pipelineFinal?.cleanupStatus === "complete" &&
            pipelineFinal.cleanupOptions?.cleanupScript === context.cleanupScript &&
            pipelineFinal.cleanupOptions?.cleanupEnglishVariant === context.cleanupEnglishVariant &&
            JSON.stringify(pipelineFinal.cleanupOptions) ===
              JSON.stringify(this._activePipelineOptions) &&
            typeof pipelineFinal.cleanupText === "string" &&
            hasTextContent(pipelineFinal.cleanupText) &&
            (usesSavedPrompt || isPlausibleCombinedCleanup(finalText, pipelineFinal.cleanupText)) &&
            (spokenTriggersInFinal.length === 0 ||
              preservesSnippetExpansions(
                finalText,
                pipelineFinal.cleanupText,
                effectiveStSettings.snippets
              ));
          const cloudDictionary = combinedCleanup
            ? pipelineFinal.cleanupOptions
            : buildCloudCleanupDictionary(effectiveStSettings, finalText);
          const reasonResult = combinedCleanup
            ? { success: true, text: pipelineFinal.cleanupText, model: hostedSttCleanup?.model }
            : await withSessionRefresh(async () => {
                throwIfRecordingCancelled(wasCancelled);
                const res = await window.electronAPI.cloudReason(finalText, {
                  agentName,
                  promptMode: "cleanup",
                  purpose: "cleanup",
                  ...cloudDictionary,
                  customPrompt,
                  ...toneFields,
                  ...context,
                  locale: effectiveStSettings.uiLanguage || "en",
                  sttProvider: providerName,
                  sttModel: streamingSttModel,
                  sttProcessingMs: streamingSttProcessingMs,
                  sttWordCount: streamingSttWordCount,
                  sttLanguage: streamingSttLanguage,
                  ...detectedLanguageFields,
                  ...uncombinedTelemetry,
                  audioDurationMs: durationSeconds ? Math.round(durationSeconds * 1000) : undefined,
                  audioSizeBytes: streamingAudioBytesSent || undefined,
                  audioFormat: "linear16",
                });
                if (!res.success) {
                  throw errorFromIpcResult({
                    ...res,
                    error: res.error || "Cloud reasoning failed",
                  });
                }
                return res;
              });

          usedCloudReasoning = !combinedCleanup;
          if (reasonResult.success && hasTextContent(reasonResult.text)) {
            if (!usesSavedPrompt) {
              assertValidCleanupOutput(finalText, reasonResult.text, {
                dictionaryLists: cloudDictionaryValidationLists(
                  cloudDictionary,
                  skipCustomCleanupGuards || Boolean(context.cleanupScript)
                ),
              });
            }
            const finalized = this.finalizeCleanedTranscript(
              finalText,
              reasonResult.text,
              effectiveStSettings,
              { skipSnippetGuard: skipCustomCleanupGuards }
            );
            scriptHandled =
              !!context.cleanupScript &&
              (combinedCleanup || reasonResult.cleanupApplied === true) &&
              finalized === reasonResult.text;
            finalText = finalized;
          }

          logger.info(
            "Streaming reasoning complete",
            {
              reasoningDurationMs: Math.round(performance.now() - reasoningStart),
              model: reasonResult.model,
            },
            "streaming"
          );
        } else if (route.kind === "cleanup") {
          const effectiveModel = getEffectiveCleanupModel();
          if (effectiveModel) {
            finalText = await this._runModelCleanup(
              finalText,
              effectiveModel,
              agentName,
              { ...route.config, toneStyle },
              effectiveStSettings,
              {
                wasCancelled,
                onScriptHandled: () => {
                  scriptHandled = true;
                },
              }
            );
            logger.info(
              "Streaming BYOK reasoning complete",
              { reasoningDurationMs: Math.round(performance.now() - reasoningStart) },
              "streaming"
            );
          }
        } else if (route.kind === "translation") {
          const chainResult = await this.runTranslationChain({
            text: finalText,
            settings: effectiveStSettings,
            agentName,
            route,
            wasCancelled,
            cleanup: isCloudCleanup
              ? {
                  mode: "cloudReason",
                  meta: {
                    sttProvider: providerName,
                    sttModel: streamingSttModel,
                    sttProcessingMs: streamingSttProcessingMs,
                    sttWordCount: streamingSttWordCount,
                    sttLanguage: streamingSttLanguage,
                    ...detectedLanguageFields,
                    ...uncombinedTelemetry,
                    audioDurationMs: durationSeconds
                      ? Math.round(durationSeconds * 1000)
                      : undefined,
                    audioSizeBytes: streamingAudioBytesSent || undefined,
                    audioFormat: "linear16",
                  },
                  log: { level: "error", channel: "streaming" },
                }
              : {
                  mode: "model",
                  model: getEffectiveCleanupModel(),
                  log: { level: "error", channel: "streaming" },
                },
          });
          finalText = resolveTranslatedText(finalText, chainResult);
          scriptHandled = chainResult.scriptHandled;
          usedCloudReasoning = chainResult.usedCloudReasoning || usedCloudReasoning;
        }
      } catch (reasonError) {
        if (wasCancelled()) return keepFencedTranscript();
        if (reasonError.selectionEditFatal) {
          this.pendingSelectionEdit = null;
          attachTranscript(reasonError, rawStreamingText);
          delivery.resultHandled = this.saveFailedTranscription(
            reasonError.message,
            reasonError.code || null,
            { durationSeconds, analyticsOccurredAt: analyticsOccurredAt.toISOString() },
            { transcript: reasonError.transcript }
          );
          this.onError?.(transcriptionFailureOutcome(reasonError).report);
          this.isProcessing = false;
          this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });
          return false;
        }
        logger.error(
          "Streaming reasoning failed, using raw text",
          { error: reasonError.message },
          "streaming"
        );
        if (route.kind === "cleanup") {
          this.pendingCleanupFailure = cleanupFailureFromError(reasonError);
        }
        if (route.kind === "agent") this._notifyAgentReasoningFailed();
      }
      if (wasCancelled()) return keepFencedTranscript();
    }

    // If streaming produced no text, fall back to batch — routed so BYOK audio
    // and cloud audio never cross over (see resolveStreamingFallbackTarget).
    const failoverReason = this._streamingFailoverReason;
    // No stream will transcribe a failed-over recording, so it uploads at any
    // length, unless it was the silence the batch speech gate skips.
    const failoverSilent =
      Boolean(failoverReason) &&
      !liveHadPreview &&
      !droppedStreamText &&
      getLocalSpeechGateDecision(this._streamingSpeechGateState).reason === "silence";
    if (failoverSilent) {
      logger.info("Speech gate skipped the failed-over upload", { failoverReason }, "streaming");
    }
    // A failed-over recording has no other transcript, so a failure to
    // transcribe it ends as a batch recording's would. A stream that produced
    // no text still ends quietly on a real failure, but keeps a recording that
    // reads as silence for a retry, as batch does.
    const failBatchFallback = (error) => {
      const outcome = transcriptionFailureOutcome(error);
      // A transcript the fallback produced before a later step failed is
      // reported and kept like the batch pipeline's.
      if (!failoverReason && outcome.report && !error.transcript) return;
      const transcript = error.transcript || droppedStreamText;
      failureReport = limitRefusalReport(
        outcome.report && transcript ? { ...outcome.report, transcript } : outcome.report,
        outcome.keepAudio && fallbackBlob?.size > 0
      );
      if (error.code === "AUTH_CONTEXT_CHANGED") this.lastAudioBlob = null;
      else if (outcome.keepAudio && fallbackBlob?.size) {
        delivery.resultHandled = this.saveFailedTranscription(
          error.message,
          error.code || null,
          { durationSeconds, analyticsOccurredAt: analyticsOccurredAt.toISOString() },
          { transcript, clientTranscriptionId: error.transcriptClientId }
        );
      }
    };
    if (this._activeStreamingConfig?.sarvamFailure) {
      failBatchFallback(this._activeStreamingConfig.sarvamFailure);
    } else if (liveCapture && !finalAcknowledged && !fallbackBlob?.size) {
      failBatchFallback(
        new Error("Live transcription ended before receiving the final transcript")
      );
    } else if (
      !finalText &&
      (failoverReason ? !failoverSilent : !finalAcknowledged && durationSeconds > 2) &&
      fallbackBlob?.size > 0
    ) {
      const current = getSettings();
      const target = resolveStreamingFallbackTarget(current);
      const captureRoute = liveCapture
        ? { provider: liveCapture.provider, model: liveCapture.model }
        : providerName === "sarvam"
          ? { provider: "sarvam", model: this._activeStreamingConfig?.sarvamModel }
          : null;
      if (
        captureRoute &&
        (target !== "byok" ||
          (current.cloudTranscriptionProvider || "openai") !== captureRoute.provider ||
          current.cloudTranscriptionModel !== captureRoute.model ||
          current.useLocalWhisper ||
          isSelfHostedTranscription(current) ||
          getManagedTranscriptionResolution())
      ) {
        failBatchFallback(new Error("Transcription settings changed during recording"));
      } else if (target === "skip") {
        logger.warn(
          "Skipping batch fallback: OpenWhispr Cloud session signed out",
          {},
          "streaming"
        );
        failBatchFallback(cloudSignInRequiredError());
      } else {
        logger.info(
          "Streaming produced no text, falling back to batch transcription",
          { durationSeconds, blobSize: fallbackBlob.size, target },
          "streaming"
        );
        try {
          await this._settleSttLanguage();
          // Cloud records usage server-side via /api/transcribe; BYOK has no metering.
          const batchResult =
            target === "cloud"
              ? await this.processWithOpenWhisprCloud(
                  fallbackBlob,
                  {
                    durationSeconds,
                    analyticsOccurredAt: analyticsOccurredAt.toISOString(),
                    // The tag feeds the Hosted STT rollout's fallback rate; other
                    // providers still fall back, just untagged.
                    ...(isHostedSttStream
                      ? { streamingFallbackReason: failoverReason || "stream_no_final" }
                      : {}),
                  },
                  wasCancelled
                )
              : await this.processWithOpenAIAPI(
                  fallbackBlob,
                  {
                    durationSeconds,
                    ...(providerName === "sarvam" && {
                      sarvamMode: this._activeStreamingConfig?.sarvamMode,
                      sarvamInputLanguage: streamingInputLanguage,
                      sarvamCaptureId: this._activeStreamingConfig?.sarvamCaptureId,
                    }),
                    ...(providerName === "gemini" && {
                      geminiMode: this._activeStreamingConfig?.geminiMode,
                    }),
                  },
                  wasCancelled
                );
          if (wasCancelled()) return keepFencedTranscript();
          if (batchResult?.text) {
            finalText = batchResult.text;
            usedBatchFallback = true;
            batchFallbackResult = batchResult;
            batchWarning = batchResult.warning || null;
            logger.info("Batch fallback succeeded", { textLength: finalText.length }, "streaming");
          }
        } catch (fallbackErr) {
          // The cancelled upload's rejection is the expected outcome.
          if (wasCancelled()) return keepFencedTranscript(fallbackErr?.transcript);
          logger.error("Batch fallback failed", { error: fallbackErr.message }, "streaming");
          failBatchFallback(fallbackErr);
        }
      }
    }

    if (finalText) {
      // A batch fallback has already finalized its text before returning here.
      if (!usedBatchFallback) {
        finalText = await this.finalizeChineseScript(finalText, finalizeStSettings, {
          afterCleanup: scriptHandled,
          transcriptLanguage,
          effectiveTranslationRequested: finalizeStTranslationRequested,
        });
        finalText = this.finalizeEnglishSpelling(finalText, finalizeStSettings, {
          transcriptLanguage,
          detectedLanguage: detectedLanguageFields.sttDetectedLanguage,
          effectiveTranslationRequested: finalizeStTranslationRequested,
        });
        if (wasCancelled()) return keepFencedTranscript();
      }
      const tBeforePaste = performance.now();
      const clientTotalMs = Math.round(tBeforePaste - t0);
      const clientTranscriptionId =
        batchFallbackResult?.clientTranscriptionId || crypto.randomUUID();
      const resultAnalyticsOccurredAt =
        batchFallbackResult?.analyticsOccurredAt || analyticsOccurredAt.toISOString();
      this.lastAudioMetadata = {
        durationMs: durationSeconds
          ? Math.round(durationSeconds * 1000)
          : Math.round(tBeforePaste - t0),
        provider: batchFallbackResult?.source || `${providerName}-streaming`,
        model: batchFallbackResult ? null : streamingSttModel || null,
      };
      await this.resolveActiveAppRule();
      if (wasCancelled()) return keepFencedTranscript();
      const completion = {
        success: true,
        rawText: batchFallbackResult?.rawText ?? rawStreamingText,
        assistantConversation: this.pendingAssistantConversation,
        selectionEdit: this.pendingSelectionEdit,
      };
      await this._completeActivationCapture(delivery.activationCapture, completion);
      if (wasCancelled()) return keepFencedTranscript();
      this._recordDictationCompleted({
        ...completion,
        clientTranscriptionId,
        analyticsOccurredAt: resultAnalyticsOccurredAt,
      });
      delivery.resultHandled = this.onTranscriptionComplete?.(
        {
          success: true,
          text: finalText,
          rawText: batchFallbackResult?.rawText || rawStreamingText || finalText,
          source: batchFallbackResult?.source || `${providerName}-streaming`,
          clientTranscriptionId,
          analyticsOccurredAt: resultAnalyticsOccurredAt,
          // The upgrade prompt opens on these, as after a batch recording.
          ...(batchFallbackResult?.limitReached
            ? {
                limitReached: true,
                wordsUsed: batchFallbackResult.wordsUsed,
                wordsRemaining: batchFallbackResult.wordsRemaining,
              }
            : {}),
          ...this._takePendingResultExtras(),
          ...(batchWarning ? { warning: batchWarning } : {}),
        },
        sameOwner
      );

      // Only a stream on OpenWhispr Cloud credentials draws on the account's
      // word allowance; opted-in history and insights sync push the local row
      // of every other stream themselves.
      if (!usedBatchFallback && meteredByCloud) {
        (async () => {
          try {
            await withSessionRefresh(async () => {
              if (!sameOwner()) return;
              const res = await window.electronAPI.cloudStreamingUsage(
                combinedCleanup ? rawStreamingText : finalText,
                durationSeconds ?? 0,
                {
                  sendLogs: !usedCloudReasoning,
                  sttProvider: providerName,
                  sttModel: streamingSttModel,
                  sttProcessingMs: streamingSttProcessingMs,
                  sttLanguage: streamingSttLanguage,
                  ...detectedLanguageFields,
                  ...(combinedCleanup ? hostedSttTelemetry : uncombinedTelemetry),
                  audioSizeBytes: streamingAudioBytesSent || undefined,
                  audioFormat: "linear16",
                  clientTotalMs,
                  // Always sent, like the batch cloud path: this id is what
                  // makes the row the server writes and the local one the same
                  // event. Held back until opt-in, a later sync would push the
                  // local copy under a second id and double every total.
                  clientTranscriptionId,
                  ...(analyticsSyncEnabled()
                    ? {
                        localDate: localDateKey(analyticsOccurredAt),
                        analyticsOccurredAt: analyticsOccurredAt.toISOString(),
                        analyticsWordCount: streamingSttWordCount,
                        analyticsCounterVersion: ANALYTICS_COUNTER_VERSION,
                      }
                    : {}),
                }
              );
              if (!res.success) {
                const err = new Error(res.error || "Streaming usage recording failed");
                err.code = res.code;
                throw err;
              }
            });
          } catch (err) {
            logger.error("Failed to report streaming usage", { error: err.message }, "streaming");
          }
          notifyUsageChanged();
        })();
      } else if (batchFallbackResult?.source === "openwhispr") {
        // /api/transcribe recorded the Cloud upload's words.
        notifyUsageChanged();
      }

      logger.info(
        "Streaming total processing",
        {
          totalProcessingMs: Math.round(tBeforePaste - t0),
          hasReasoning: stSettings.useCleanupModel || stSettings.useDictationAgent,
        },
        "streaming"
      );
    }

    this.isProcessing = false;
    this._clearDictationTargetState();
    this.onStateChange?.({ isRecording: false, isProcessing: false, isStreaming: false });

    if (wasCancelled()) return true;

    if (failureReport) {
      this.onError?.(failureReport);
    } else if (!finalText) {
      // Match the batch pipeline: settle processing first, then publish the
      // empty outcome so the warning cannot interrupt the thinking transition.
      this.onTranscriptionComplete?.({ success: true, text: "" });
    }

    if (this.shouldUseStreaming()) {
      this.warmupStreamingConnection().catch((e) => {
        logger.debug("Background re-warm failed", { error: e.message }, "streaming");
      });
    }

    return true;
  }

  shouldShowPreviewCleanupState() {
    const settings = getSettings();
    return (
      !!settings.useCleanupModel ||
      !!settings.useDictationAgent ||
      (this.translationRequested && !!settings.useDictationTranslation)
    );
  }

  async cleanupPreview(options = {}) {
    const { dismiss = false, showCleanup = false } = options;

    // Claim the session's nodes synchronously so a recording started during the
    // flush await can never have its fresh nodes torn down by this cleanup.
    const processor = this._previewProcessor;
    const source = this._previewSource;
    const audioContext = this._previewAudioContext;
    this._previewProcessor = null;
    this._previewSource = null;
    this._previewAudioContext = null;

    let flushed = true;
    if (processor) {
      // The worklet posts all PCM before "flushed", and the PCM sends share the
      // renderer->main pipe with the stop invoke (FIFO), so the final chunk precedes finish.
      let resolveFlush;
      const flushSentinel = new Promise((resolve) => {
        resolveFlush = () => resolve(true);
      });
      let watchdogTimer;
      const watchdogFired = new Promise((resolve) => {
        watchdogTimer = setTimeout(() => resolve(false), PREVIEW_FLUSH_WATCHDOG_MS);
      });
      this._previewFlushResolve = resolveFlush;
      processor.port.postMessage("stop");
      flushed = await Promise.race([flushSentinel, watchdogFired]);
      clearTimeout(watchdogTimer);
      if (this._previewFlushResolve === resolveFlush) this._previewFlushResolve = null;
      processor.disconnect();
    }
    source?.disconnect();
    audioContext?.close().catch(() => {});
    if (dismiss) {
      window.electronAPI?.dismissDictationPreview?.();
      return null;
    }
    return (await window.electronAPI?.stopDictationPreview?.({ showCleanup, flushed })) || null;
  }

  disconnectStreamingSource() {
    if (this.streamingSource) {
      try {
        this.streamingSource.disconnect();
      } catch (e) {
        // Ignore
      }
      this.streamingSource = null;
    }
  }

  releaseStreamingCaptureStream() {
    if (this.streamingStream) {
      this.streamingStream.getTracks().forEach((track) => track.stop());
      this.streamingStream = null;
      this._markCaptureStreamReleased();
    }
  }

  cleanupStreamingAudio() {
    this._assemblyAiAudioQueue?.cancel();
    this._streamingFlushResolve?.();
    this._streamingFlushResolve = null;
    if (this.streamingFallbackRecorder?.state === "recording") {
      try {
        this.streamingFallbackRecorder.stop();
      } catch {}
    }
    this.streamingFallbackRecorder = null;
    this.streamingFallbackChunks = [];

    if (this.streamingProcessor) {
      try {
        this.streamingProcessor.port.postMessage("stop");
        this.streamingProcessor.disconnect();
      } catch (e) {
        // Ignore
      }
      this.streamingProcessor = null;
    }

    this.disconnectStreamingSource();

    this.streamingAnalyser = null;
    this.streamingAudioContext = null;

    this.releaseStreamingCaptureStream();

    this.isStreaming = false;
  }

  cleanupStreamingListeners(sessionId = null) {
    if (
      sessionId !== null &&
      sessionId !== undefined &&
      this._activeStreamingSessionId !== sessionId
    ) {
      return;
    }
    for (const cleanup of this.streamingCleanupFns) {
      try {
        cleanup?.();
      } catch (e) {
        // Ignore cleanup errors
      }
    }
    this.streamingCleanupFns = [];
    this.streamingFinalText = "";
    this.streamingPartialText = "";
    this.streamingSupportsLivePartials = true;
    this.streamingTextBump = null;
    clearTimeout(this.streamingTextDebounce);
    this.streamingTextDebounce = null;
  }

  async cleanupStreaming() {
    const sessionId = this._activeStreamingSessionId;
    this.micRecovery.stop();
    this._takeRecordingSpool()?.finish();
    this.cleanupStreamingAudio();
    this.cleanupStreamingListeners(sessionId);
    this._endStreamingSession(sessionId);
  }

  cleanup() {
    this._disposed = true;
    this._cancelActivationCapture(this._takeActivationCapture());
    // Read before cleanupStreaming ends the session below.
    const streamingProvider = this.getStreamingProvider(this.getActiveStreamingProviderName());
    this.micRecovery.stop();
    this._unsubscribeSettings?.();
    this.preparedMicCapture.cancel();
    this._closeBatchPcmTap();
    this.micStreamHold.drop();
    this.lastAudioBlob = null;
    this.lastAudioMetadata = null;
    if (this.isStreaming || this.streamingStartInProgress) {
      this.isRecording = false;
      if (this.streamingStartInProgress) this.isProcessing = false;
      this.cleanupStreaming();
      window.electronAPI?.dismissDictationPreview?.()?.catch(() => {});
    }
    const recorder = this.mediaRecorder;
    if (recorder?.state === "recording") {
      this.stopRecording();
    }
    // onstop may run after the owner unmounts and releases its reservation.
    recorder?.stream?.getTracks().forEach((track) => track.stop());
    this._discardPersistentAudioContext();
    // Never revoke the worklet URL: getPcmStreamingWorkletUrl() caches one URL
    // that every manager in this window shares, as do the PCM tap and voice-draft
    // streaming, so revoking it fails each later addModule on a new context.
    this.workletBlobUrl = null;
    try {
      const disconnect = streamingProvider?.abort ?? streamingProvider?.stop;
      disconnect?.()?.catch(() => {});
    } catch (e) {
      // Ignore errors during cleanup (page may be unloading)
    }
    this.onStateChange = null;
    this.onError = null;
    this.onTranscriptionComplete = null;
    this.onPartialTranscript = null;
    this.onStreamingCommit = null;
    if (this._onApiKeyChanged) {
      window.removeEventListener("api-key-changed", this._onApiKeyChanged);
    }
    if (this._onDeviceChange) {
      navigator.mediaDevices?.removeEventListener?.("devicechange", this._onDeviceChange);
    }
  }
}

export { resolveReasoningRoute, REJECTED_MIC_COOLDOWN_MS };
export default AudioManager;
