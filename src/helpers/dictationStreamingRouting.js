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
import { registryData as modelRegistryData, subscribeRegistry } from "../models/registryData.js";

export const HOSTED_STT_PROVIDER = "hosted-stt";
export const HOSTED_STT_MODEL = "orukeet-v0.1.0";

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

export function defaultStreamingProviderName(context) {
  return context === "notes" ? "deepgram" : "openai-realtime";
}

export function resolveStreamingProviderName({ settings, context }) {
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
  if (isOpenAiRealtimeSelection(settings)) {
    return "openai-realtime";
  }
  return defaultStreamingProviderName(context);
}

export function buildStreamingSessionOptions({
  providerName,
  settings,
  language,
  keyterms,
  voiceAgentRequested = false,
  translationRequested = false,
  cleanupReachable = false,
}) {
  const options = {
    provider: providerName,
    sampleRate: 16000,
    language:
      language && language !== "auto" ? getProviderLanguageHint(providerName, language) : undefined,
    keyterms,
    model: settings.cloudTranscriptionModel,
    mode: "byok",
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
    options.geminiMode = resolveEffectiveGeminiMode(settings, {
      voiceAgentRequested,
      translationRequested,
      cleanupReachable,
    });
  }
  if (providerName === HOSTED_STT_PROVIDER) {
    options.model = HOSTED_STT_MODEL;
    const rawBaseUrl = settings.remoteTranscriptionUrl || settings.cloudTranscriptionBaseUrl || "";
    options.baseUrl = rawBaseUrl ? withHttpsScheme(rawBaseUrl) : rawBaseUrl;
    options.transcriptionMode = isSelfHostedTranscription(settings) ? "self-hosted" : undefined;
  }
  return options;
}
