// Single source of truth for dictation/notes realtime STT routing: which
// streaming provider a settings state resolves to, and the exact session
// options every provider receives over IPC. Provider facts scattered across
// call sites is what broke default dictation in 1.8.2 (#1624: the
// openai-realtime entry never sent `provider`, and the hardened main-process
// allowlist rejected undefined). Pure module, mirrors meetingTranscriptionRouting.
import { getEffectiveDictionaryWords } from "../utils/snippets.ts";
import { resolveSarvamMode, sarvamKeyterms } from "../utils/sarvam.js";
import { resolveEffectiveGeminiMode } from "../utils/gemini.js";
import { getProviderLanguageHint } from "../utils/languageSupport.ts";
import { isHostedSttStreaming, isSelfHostedTranscription } from "./selfHostedTranscription.js";
import { isStreamingOnlySelection, resolveByokModel } from "./transcriptionRoute.ts";
import { withHttpsScheme } from "../utils/urlUtils.ts";
import { isElevenLabsRealtimeSelection } from "../models/appTranscriptionProviders.js";
import { customRealtimeSocketUrl } from "./customRealtimeEndpoint.ts";
import { registryData as modelRegistryData, subscribeRegistry } from "../models/registryData.js";
import bundledRegistryData from "../models/modelRegistryData.json" with { type: "json" };

export const HOSTED_STT_PROVIDER = "hosted-stt";
export const HOSTED_STT_MODEL = "orukeet-v0.1.0";
// The languages OpenWhispr Cloud's Hosted STT serves, which this build pins. Read from the
// bundle, not the live catalog: a publication retiring the local download must not change
// the cloud route.
const HOSTED_STT_LANGUAGES = new Set(
  bundledRegistryData.parakeetModels[HOSTED_STT_MODEL]?.supportedLanguages ?? []
);

// Existing default retained during the opt-in group-score rollout. Scores are
// not calibrated probabilities; see docs/hosted-stt-streaming-language.md for
// the expanded evaluation and the separate three/six-second behavior.
const HOSTED_STT_LANGUAGE_FALLBACK_MIN_CONFIDENCE = 0.9;
const HOSTED_STT_LANGUAGE_FALLBACK_MIN_AUDIO_SECONDS = 3;

export function isHostedSttLanguage(code) {
  if (typeof code !== "string" || !code) return false;
  return HOSTED_STT_LANGUAGES.has(code.split("-")[0].toLowerCase());
}

// Auto mode only: an explicit language outside the 25 never reaches Hosted STT
// (resolveManagedHostedSttRoute), and an explicit supported one is the user's
// statement of what they speak. Only the final estimate counts; early
// `language` events are provisional.
export function shouldRetranscribeHostedSttLanguage({ language, final }) {
  if (language && language !== "auto") return false;
  if (!final || typeof final.language !== "string" || isHostedSttLanguage(final.language)) {
    return false;
  }
  return (
    Number.isFinite(final.languageConfidence) &&
    final.languageConfidence >= HOSTED_STT_LANGUAGE_FALLBACK_MIN_CONFIDENCE &&
    Number.isFinite(final.languageAudioSeconds) &&
    final.languageAudioSeconds >= HOSTED_STT_LANGUAGE_FALLBACK_MIN_AUDIO_SECONDS
  );
}

// Opt-in, server-controlled rollout. Missing/unknown modes retain the existing
// rule; shadow records the comparison without changing the user's result.
const HOSTED_STT_LANGUAGE_ROUTING_MODES = new Set(["shadow", "supported-0.30", "supported-0.10"]);
export const STT_EXPERIMENT_CONFIG_TTL_MS = 30000;
export function resolveHostedSttLanguageRoutingMode(config) {
  return config?.hostedSttLanguageRouting ?? config?.orukeetLanguageRouting;
}
export function resolveHostedSttPipelineVariant(config) {
  return config?.hostedSttPipeline ?? config?.orukeetPipeline;
}
export function isHostedSttProviderValue(provider) {
  return provider === HOSTED_STT_PROVIDER || provider === "orukeet";
}
export function hasHostedSttExperiment(config) {
  return (
    HOSTED_STT_LANGUAGE_ROUTING_MODES.has(resolveHostedSttLanguageRoutingMode(config)) ||
    resolveHostedSttPipelineVariant(config) === "gemma12" ||
    config?.geminiPipeline === "gemma12" ||
    config?.geminiPipeline === "gemma31"
  );
}
const validScore = (value) => Number.isFinite(value) && value >= 0 && value <= 1;

export function evaluateHostedSttLanguageRouting({ language, final, mode }) {
  const legacyFallback = shouldRetranscribeHostedSttLanguage({ language, final });
  if (!HOSTED_STT_LANGUAGE_ROUTING_MODES.has(mode)) {
    return { fallback: legacyFallback, comparison: null };
  }
  const auto = !language || language === "auto";
  const seconds =
    Number.isFinite(final?.languageAudioSeconds) && final.languageAudioSeconds > 0
      ? final.languageAudioSeconds
      : null;
  const score = validScore(final?.languageSupportedScore) ? final.languageSupportedScore : null;
  const topLanguage =
    typeof final?.language === "string" && /^[a-z]{2}$/.test(final.language)
      ? final.language
      : null;
  const topScore = validScore(final?.languageConfidence) ? final.languageConfidence : null;
  const eligible = auto && final?.success !== false && seconds >= 6 && score !== null;
  const candidate030 = eligible ? score <= 0.3 : null;
  const candidate010 = eligible ? score <= 0.1 : null;
  const candidate = mode === "supported-0.30" ? candidate030 : candidate010;
  const fallback =
    mode === "shadow" || candidate === null ? legacyFallback : legacyFallback || candidate;

  // Explicit allowlist: never spread a final result, settings, transcript,
  // recording, token, account identifier or arbitrary server fields into logs.
  return {
    fallback,
    comparison: {
      version: 1,
      mode,
      auto,
      eligible,
      analyzedSeconds: seconds,
      topLanguage,
      topScore,
      supportedScore: score,
      legacyFallback,
      top05Fallback:
        auto &&
        final?.success !== false &&
        seconds >= 6 &&
        topLanguage !== null &&
        !isHostedSttLanguage(topLanguage) &&
        topScore !== null &&
        topScore >= 0.5,
      candidate030,
      candidate010,
      selectedFallback: fallback,
    },
  };
}

// Reported for every Hosted STT dictation so the backend's per-user gate sees
// what was spoken. No `language` key means an older gateway or no final:
// nothing is reported, since "unknown" would misstate the detector.
export function hostedSttDetectedLanguageFields(final) {
  if (!final || !("language" in final)) return {};
  if (typeof final.language !== "string") return { sttDetectedLanguageStatus: "unknown" };
  return {
    sttDetectedLanguage: final.language,
    sttDetectedLanguageConfidence: final.languageConfidence,
    ...(Number.isFinite(final.languageAudioSeconds)
      ? { sttDetectedLanguageAudioSeconds: final.languageAudioSeconds }
      : {}),
    sttDetectedLanguageStatus: "detected",
  };
}

export function isRegistryStreamingModel(providerId, modelId) {
  return (
    modelRegistryData.transcriptionProviders
      .find((provider) => provider.id === providerId)
      ?.models.some((model) => model.id === modelId && model.streaming) ?? false
  );
}
const MANAGED_REALTIME_MODELS = new Set(["gpt-4o-mini-transcribe", "gpt-4o-transcribe"]);
export const REALTIME_MODELS = new Set();
export function isOpenAiRealtimeSelection(settings) {
  // Cloud onboarding keeps the previous model, but the server chooses its streaming provider.
  if (settings.cloudTranscriptionProvider === "openwhispr") return false;
  return settings.cloudTranscriptionMode === "byok"
    ? (settings.cloudTranscriptionProvider || "openai") === "openai" &&
        REALTIME_MODELS.has(settings.cloudTranscriptionModel)
    : MANAGED_REALTIME_MODELS.has(settings.cloudTranscriptionModel);
}
function refreshRealtimeModels() {
  REALTIME_MODELS.clear();
  for (const model of modelRegistryData.transcriptionProviders.find(
    (provider) => provider.id === "openai"
  )?.models || []) {
    if (model.streaming) REALTIME_MODELS.add(model.id);
  }
}
refreshRealtimeModels();
subscribeRegistry(refreshRealtimeModels);

// REALTIME_MODELS is the OpenAI-only shortcut (it forces "openai-realtime"), so
// Gemini's live model routes on its own. Keying on the model id and not the
// provider is required: the batch model on the same provider is HTTP-only.
export const GEMINI_LIVE_MODEL = "gemini-3.5-transcribe-live";
export const GEMINI_LIVE_MODELS = new Set([GEMINI_LIVE_MODEL, "gemini-transcribe-live-1"]);

export function isGeminiLiveSelection(settings) {
  return (
    settings.cloudTranscriptionProvider === "gemini" &&
    (settings.cloudTranscriptionMode === "byok"
      ? GEMINI_LIVE_MODELS.has(settings.cloudTranscriptionModel) ||
        isRegistryStreamingModel("gemini", settings.cloudTranscriptionModel)
      : GEMINI_LIVE_MODELS.has(settings.cloudTranscriptionModel))
  );
}

export function isElevenLabsRealtimeDictationSelection(settings) {
  return (
    settings.cloudTranscriptionMode === "byok" &&
    (isElevenLabsRealtimeSelection(
      settings.cloudTranscriptionProvider,
      settings.cloudTranscriptionModel
    ) ||
      (settings.cloudTranscriptionProvider === "elevenlabs" &&
        isRegistryStreamingModel("elevenlabs", settings.cloudTranscriptionModel)))
  );
}

// A Custom endpoint streams when the user opts in with the realtime toggle or
// picks a model id ending in -realtime, and only with a URL that converts to a
// WebSocket endpoint. Everything else on the Custom tab stays on today's
// batch HTTP path, which transcriptionRoute.ts keeps serving untouched.
export const CUSTOM_REALTIME_MODEL_SUFFIX = "-realtime";
export const CUSTOM_REALTIME_PROVIDER = "custom-realtime";

export function isCustomRealtimeSelection(settings) {
  if (settings?.cloudTranscriptionProvider !== "custom") return false;
  if (!customRealtimeSocketUrl(settings?.cloudTranscriptionBaseUrl)) return false;
  if (settings.cloudTranscriptionCustomRealtime) return true;
  const model = settings.cloudTranscriptionModel;
  return typeof model === "string" && model.endsWith(CUSTOM_REALTIME_MODEL_SUFFIX);
}

export function defaultStreamingProviderName(context) {
  return context === "notes" ? "deepgram" : "openai-realtime";
}

// The managed Hosted STT route carries no language on the wire and the model
// covers a fixed list, so an explicitly selected language outside it stays on
// the batch path, the one route that honors the user's language end to end.
// "auto" (the default) uses the model's own detection, as every other
// streaming provider does.
export function resolveManagedHostedSttRoute({ settings, sttConfig, language }) {
  if (
    settings.cloudTranscriptionMode !== "openwhispr" ||
    sttConfig?.dictation?.mode !== "streaming" ||
    !isHostedSttProviderValue(sttConfig?.streamingProvider)
  ) {
    return null;
  }
  if (!language || language === "auto") return HOSTED_STT_PROVIDER;
  return isHostedSttLanguage(language) ? HOSTED_STT_PROVIDER : "language_unsupported";
}

export function resolveManagedGeminiRoute({ settings, sttConfig }) {
  if (
    settings.cloudTranscriptionMode !== "openwhispr" ||
    sttConfig?.dictation?.mode !== "streaming" ||
    sttConfig?.streamingProvider !== "gemini"
  ) {
    return null;
  }
  return "gemini";
}

export function resolveStreamingProviderName({ settings, context, sttConfig, language }) {
  // The managed rollout must outrank a stale personal model selection. Notes
  // keep their separate provider contract; this endpoint is for dictation.
  if (context === "dictation") {
    const managedHostedStt = resolveManagedHostedSttRoute({ settings, sttConfig, language });
    if (managedHostedStt === HOSTED_STT_PROVIDER) return HOSTED_STT_PROVIDER;
    if (managedHostedStt === "language_unsupported") return defaultStreamingProviderName(context);
    if (resolveManagedGeminiRoute({ settings, sttConfig }) === "gemini") return "gemini";
  }
  if (isHostedSttStreaming(settings)) return HOSTED_STT_PROVIDER;
  if (settings.cloudTranscriptionProvider === "tinfoil") {
    return "tinfoil-realtime";
  }
  if (
    settings.cloudTranscriptionProvider === "corti" &&
    settings.cloudTranscriptionMode === "byok"
  ) {
    return "corti";
  }
  if (
    context === "dictation" &&
    settings.cloudTranscriptionMode === "byok" &&
    settings.cloudTranscriptionProvider === "sarvam"
  )
    return "sarvam";
  if (isGeminiLiveSelection(settings)) {
    return "gemini";
  }
  if (context === "dictation" && isElevenLabsRealtimeDictationSelection(settings)) {
    return "elevenlabs-realtime";
  }
  // Realtime-only providers have no batch endpoint (AssemblyAI's Dictation model
  // aside), so BYOK selection of a realtime model alone routes them, and their
  // renderer channel name is the bare provider id. Ahead
  // of the REALTIME_MODELS check so a stale OpenAI model id in settings can't
  // hijack the provider, matching the tinfoil/corti precedent above.
  if (
    settings.cloudTranscriptionMode === "byok" &&
    isStreamingOnlySelection(settings.cloudTranscriptionProvider, settings.cloudTranscriptionModel)
  ) {
    return settings.cloudTranscriptionProvider;
  }
  // Zoom Scribe streams on its BYOK key (Live); its batch route is Fast.
  if (
    settings.cloudTranscriptionMode === "byok" &&
    settings.cloudTranscriptionProvider === "zoom"
  ) {
    return "zoom-realtime";
  }
  if (isCustomRealtimeSelection(settings)) {
    return CUSTOM_REALTIME_PROVIDER;
  }
  if (isOpenAiRealtimeSelection(settings)) {
    return "openai-realtime";
  }
  if (isHostedSttProviderValue(sttConfig?.streamingProvider)) return HOSTED_STT_PROVIDER;
  return sttConfig?.streamingProvider || defaultStreamingProviderName(context);
}

// Tinfoil and Corti stream on the user's own credentials in either mode (see
// realtimeTokenProviders.js), so only the other providers' managed sessions
// draw on the OpenWhispr Cloud word allowance.
const OWN_CREDENTIAL_STREAMING_PROVIDERS = new Set(["tinfoil-realtime", "corti"]);

export function isCloudMeteredStream({ provider, mode }) {
  return mode === "openwhispr" && !OWN_CREDENTIAL_STREAMING_PROVIDERS.has(provider);
}

export function buildStreamingSessionOptions({
  providerName,
  settings,
  language,
  keyterms,
  voiceAgentRequested = false,
  translationRequested = false,
  geminiSmartAllowed = true,
  cleanupReachable = false,
  pipelineOptions,
}) {
  const options = {
    provider: providerName,
    sampleRate: 16000,
    language:
      language && language !== "auto" ? getProviderLanguageHint(providerName, language) : undefined,
    keyterms,
    model: settings.cloudTranscriptionModel,
    mode: settings.cloudTranscriptionMode === "byok" ? "byok" : "openwhispr",
    environment: settings.cortiEnvironment,
    tenant: settings.cortiTenant,
  };
  if (providerName === "sarvam") {
    // A model left over from another provider resolves as the batch fallback's does.
    options.model = resolveByokModel("sarvam", options.model);
    options.sarvamMode = resolveSarvamMode(settings.sarvamMode);
    options.keyterms =
      options.model === "saaras:v4"
        ? sarvamKeyterms(getEffectiveDictionaryWords(settings))
        : undefined;
  }
  // Tinfoil realtime shows the live preview for normal dictation (#1120), but
  // assistant voice skips it because the agent window owns that surface.
  if (providerName === "tinfoil-realtime" && !voiceAgentRequested) {
    options.preview = true;
  }
  if (providerName === "gemini") {
    if (options.mode === "byok") {
      options.geminiMode = resolveEffectiveGeminiMode(settings, {
        voiceAgentRequested,
        translationRequested,
        providerLlmAllowed: geminiSmartAllowed,
        cleanupReachable,
      });
    } else if (pipelineOptions) {
      options.pipelineOptions = pipelineOptions;
    }
  }
  if (providerName === HOSTED_STT_PROVIDER) {
    options.model = HOSTED_STT_MODEL;
    if (options.mode !== "byok" && pipelineOptions) options.pipelineOptions = pipelineOptions;
    if (options.mode === "byok") {
      const rawBaseUrl =
        settings.remoteTranscriptionUrl || settings.cloudTranscriptionBaseUrl || "";
      options.baseUrl = rawBaseUrl ? withHttpsScheme(rawBaseUrl) : rawBaseUrl;
      options.transcriptionMode = isSelfHostedTranscription(settings) ? "self-hosted" : undefined;
    }
  }
  if (providerName === "custom-realtime") {
    // The main process converts this http(s) base into the WS endpoint; it is
    // also part of dictationConnectionKey, so a URL edit redials.
    options.baseUrl = settings.cloudTranscriptionBaseUrl;
    // Respect the user's Live Transcription Preview toggle: the floating
    // preview window (with interim words) opens only when the toggle is ON
    // (bug found live 2026-12-21: words appeared with Preview OFF).
    if (!voiceAgentRequested && settings.showTranscriptionPreview) options.preview = true;
  }
  return options;
}
