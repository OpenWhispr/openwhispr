import { normalizeBaseUrl } from "../config/constants.ts";
import { resolveSarvamMode, sarvamKeyterms } from "../utils/sarvam.js";
import { getProviderLanguageHint } from "../utils/languageSupport.ts";
import { isSecureHttpEndpoint } from "../utils/urlUtils.ts";

// Note recording only offers providers the main process will actually run:
// meeting prepare/start check ALLOWED_MEETING_PROVIDERS (derived from the
// streaming client table in meetingStreamingProviders.js) and reject anything
// else with no user-visible message. Without this intersection, every registry
// model marked `streaming: true` reaches the notes picker — including
// dictation-only ones like Gemini Live — and fails silently there. The closure
// is pinned by test/helpers/meetingStreamingProviders.test.js.
export const MEETING_STREAMING_PROVIDER_IDS = [
  "openai",
  "assemblyai",
  "deepgram",
  "corti",
  "tinfoil",
  "zoom",
  "sarvam",
  "elevenlabs",
];

export function filterMeetingStreamingProviders(providers) {
  return providers.filter((provider) => MEETING_STREAMING_PROVIDER_IDS.includes(provider.id));
}

const DEFAULT_MANAGED_PROVIDER = {
  id: "openai",
  models: [{ id: "gpt-4o-mini-transcribe", default: true }],
};

const resolveModel = (provider, selectedModel) =>
  provider.models.find((model) => model.id === selectedModel)?.id ??
  provider.models.find((model) => model.default || model.id === provider.defaultModel)?.id ??
  provider.models[0]?.id;

export function resolveMeetingLocalModel({
  localProvider,
  whisperModel,
  parakeetModel,
  cohereModel,
}) {
  if (localProvider === "nvidia") return parakeetModel || "parakeet-tdt-0.6b-v3";
  if (localProvider === "cohere") return cohereModel || "cohere-transcribe-03-2026";
  return whisperModel || "base";
}

export function resolveMeetingTranscriptionOptions({
  transcriptionMode,
  language,
  localProvider,
  whisperModel,
  parakeetModel,
  cohereModel,
  selectedProvider,
  selectedModel,
  remoteTranscriptionUrl,
  remoteTranscriptionModel,
  byokProviders,
  managedProviders,
  sarvamMode,
  cortiEnvironment,
  cortiTenant,
  keyterms,
}) {
  if (transcriptionMode === "local") {
    return {
      provider: "local",
      localProvider,
      localModel: resolveMeetingLocalModel({
        localProvider,
        whisperModel,
        parakeetModel,
        cohereModel,
      }),
      language,
    };
  }

  if (transcriptionMode === "openwhispr") {
    const provider = managedProviders?.[0] ?? DEFAULT_MANAGED_PROVIDER;
    return {
      provider: `${provider.id}-realtime`,
      model: resolveModel(provider, selectedModel),
      mode: "openwhispr",
      language: getProviderLanguageHint(provider.id, language),
    };
  }

  if (transcriptionMode === "self-hosted") {
    const baseUrl = typeof remoteTranscriptionUrl === "string" ? remoteTranscriptionUrl.trim() : "";
    if (!baseUrl) {
      throw new Error("missingSelfHostedUrl");
    }
    const normalized = normalizeBaseUrl(baseUrl);
    if (!normalized || !isSecureHttpEndpoint(normalized)) {
      throw new Error("invalidSelfHostedUrl");
    }
    const model =
      typeof remoteTranscriptionModel === "string" ? remoteTranscriptionModel.trim() : "";
    return {
      provider: "self-hosted",
      mode: "self-hosted",
      baseUrl,
      model,
      language: getProviderLanguageHint("self-hosted", language),
    };
  }

  if (transcriptionMode !== "providers") {
    throw new Error(`Unsupported Note Recording transcription mode: ${transcriptionMode}`);
  }

  const provider = byokProviders.find((candidate) => candidate.id === selectedProvider);
  if (!provider) {
    throw new Error(
      selectedProvider ? `unsupportedProvider:${selectedProvider}` : "noProviderSelected"
    );
  }

  const options = {
    provider: `${provider.id}-realtime`,
    model: resolveModel(provider, selectedModel),
    mode: "byok",
    language: getProviderLanguageHint(provider.id, language),
  };

  if (provider.id === "corti") {
    return {
      ...options,
      environment: cortiEnvironment,
      tenant: cortiTenant,
      keyterms,
    };
  }

  if (provider.id === "sarvam")
    return {
      ...options,
      sarvamMode: resolveSarvamMode(sarvamMode),
      ...(options.model === "saaras:v4" && { keyterms: sarvamKeyterms(keyterms) }),
    };
  // ElevenLabs takes the dictionary as keyterms on the socket it opens.
  if (provider.id === "elevenlabs") return { ...options, keyterms };

  return options;
}
