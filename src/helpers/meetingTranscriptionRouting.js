import { normalizeBaseUrl } from "../config/constants.ts";
import { resolveSarvamMode, sarvamKeyterms } from "../utils/sarvam.js";
import { getProviderLanguageHint } from "../utils/languageSupport.ts";
import { isSecureHttpEndpoint, withHttpsScheme } from "../utils/urlUtils.ts";

// Note recording only offers providers the main process will actually run:
// meeting prepare/start check ALLOWED_MEETING_PROVIDERS (derived from the
// streaming client table in meetingStreamingProviders.js) and reject anything
// else with no user-visible message. The closure is pinned by
// test/helpers/meetingStreamingProviders.test.js.
export const MEETING_STREAMING_PROVIDER_IDS = [
  "openai",
  "assemblyai",
  "deepgram",
  "gemini",
  "corti",
  "tinfoil",
  "zoom",
  "fonadalabs",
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

export function mergeMeetingKeyterms(
  keyterms,
  attendeeNames,
  { personalCount = null, cap = Infinity } = {}
) {
  const baseList = Array.isArray(keyterms) ? keyterms : [];
  const validAttendees = Array.isArray(attendeeNames)
    ? attendeeNames
        .map((raw) => (typeof raw === "string" ? raw.trim() : ""))
        .filter((name) => name.length > 0 && !name.includes("@"))
    : [];

  if (cap <= 0) return [];

  if (personalCount === null) {
    const seen = new Set();
    const merged = [];
    for (const list of [baseList, validAttendees]) {
      for (const raw of list) {
        const term = typeof raw === "string" ? raw.trim() : "";
        if (!term) continue;
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(term);
        if (merged.length >= cap) return merged;
      }
    }
    return merged;
  }

  const dedupeTerms = (list) => {
    const seenLocal = new Set();
    const out = [];
    for (const raw of list) {
      const word = typeof raw === "string" ? raw.trim() : "";
      if (!word) continue;
      const key = word.toLowerCase();
      if (seenLocal.has(key)) continue;
      seenLocal.add(key);
      out.push(word);
    }
    return out;
  };

  const splitAt = Math.max(0, personalCount);
  const personal = dedupeTerms(baseList.slice(0, splitAt));
  const uniqueAttendees = dedupeTerms(validAttendees);
  const attendees = Number.isFinite(cap) ? uniqueAttendees.slice(0, cap) : uniqueAttendees;

  const attendeeKeys = new Set(attendees.map((name) => name.toLowerCase()));
  let nonAttendeePersonalSlots = Number.isFinite(cap)
    ? Math.max(0, cap - attendees.length)
    : Infinity;
  const keptPersonal = [];
  for (let i = personal.length - 1; i >= 0; i--) {
    const word = personal[i];
    if (attendeeKeys.has(word.toLowerCase())) {
      keptPersonal.push(word);
    } else if (nonAttendeePersonalSlots > 0) {
      keptPersonal.push(word);
      nonAttendeePersonalSlots -= 1;
    }
  }
  keptPersonal.reverse();

  const seen = new Set();
  const result = [];
  const pushUnique = (raw) => {
    const word = typeof raw === "string" ? raw.trim() : "";
    if (!word) return;
    const key = word.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(word);
  };
  for (const word of keptPersonal) pushUnique(word);
  for (const name of attendees) pushUnique(name);
  for (const word of baseList.slice(splitAt)) {
    if (result.length >= cap) break;
    pushUnique(word);
  }
  return result.length > cap ? result.slice(0, cap) : result;
}

const resolveModel = (provider, selectedModel) => {
  const models = Array.isArray(provider.models) ? provider.models : [];
  return (
    models.find((model) => model.id === selectedModel)?.id ??
    models.find((model) => model.default || model.id === provider.defaultModel)?.id ??
    models[0]?.id ??
    provider.model ??
    provider.defaultModel
  );
};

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

const BYOK_KEYTERM_PROVIDER_IDS = new Set(["deepgram", "assemblyai", "zoom", "openai", "gemini"]);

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
  attendeeNames = undefined,
}) {
  const mergedKeyterms = attendeeNames?.length
    ? mergeMeetingKeyterms(keyterms, attendeeNames)
    : keyterms;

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
    const model = resolveModel(provider, selectedModel);
    const managedKeyterms =
      provider.id === "sarvam"
        ? model === "saaras:v4"
          ? sarvamKeyterms(mergedKeyterms)
          : undefined
        : mergedKeyterms;
    return {
      provider: `${provider.id}-realtime`,
      model,
      mode: "openwhispr",
      language: getProviderLanguageHint(provider.id, language),
      ...(managedKeyterms?.length ? { keyterms: managedKeyterms } : {}),
    };
  }

  if (transcriptionMode === "self-hosted") {
    const rawUrl = typeof remoteTranscriptionUrl === "string" ? remoteTranscriptionUrl.trim() : "";
    if (!rawUrl) {
      throw new Error("missingSelfHostedUrl");
    }
    const baseUrl = withHttpsScheme(rawUrl);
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
      keyterms: mergedKeyterms,
    };
  }

  if (provider.id === "sarvam")
    return {
      ...options,
      sarvamMode: resolveSarvamMode(sarvamMode),
      ...(options.model === "saaras:v4" && { keyterms: sarvamKeyterms(mergedKeyterms) }),
    };
  // ElevenLabs takes the dictionary as keyterms on the socket it opens.
  if (provider.id === "elevenlabs") return { ...options, keyterms: mergedKeyterms };

  if (BYOK_KEYTERM_PROVIDER_IDS.has(provider.id) && mergedKeyterms?.length) {
    return { ...options, keyterms: mergedKeyterms };
  }

  return options;
}
