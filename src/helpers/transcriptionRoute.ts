// Single source of truth for batch speech-to-text routing across dictation,
// retry, and upload. Callers resolve their scope's settings into the flat base
// names and handle the OpenWhispr-cloud pipeline upstream; streaming provider
// selection is a live-recorder concern and stays in audioManager.
//
// Loaded by the renderer and the main process alike (main uses dynamic import):
// erasable TypeScript syntax only, explicit import extensions, no store imports.
// Routes never carry secrets — `auth.keyRef` names the key slot the executor
// resolves itself.
import {
  API_ENDPOINTS,
  buildApiUrl,
  normalizeBaseUrl,
  scalewayBaseUrl,
} from "../config/constants.ts";
import {
  getBaseLanguageCode,
  getHostedTranscriptionLanguageHint,
  getProviderLanguageHint,
} from "../utils/languageSupport.ts";
import {
  isSecureHttpEndpoint,
  isAzureOpenAIEndpoint,
  buildAzureTranscriptionUrl,
  matchesHost,
  withHttpsScheme,
} from "../utils/urlUtils.ts";
import {
  isHostedSttEndpoint,
  isSelfHostedTranscription,
  resolveSelfHostedTranscriptionModel,
} from "./selfHostedTranscription.js";
import {
  acceptsUnlistedTranscriptionModel,
  ASSEMBLYAI_DICTATION_MODEL,
  isAssemblyAiRewriteAllowedByPolicy,
  isModeAllowedByPolicy,
  isTranscriptionSelectionAllowed,
  type PolicyDecisionSnapshot,
} from "../stores/policyRules.ts";
import {
  isTinfoilInferenceUrl,
  TINFOIL_PROXY_REQUIRED_ERROR,
  type TranscriptionProviderBaseUrl,
} from "../services/transcriptionBaseUrl.ts";
import type { ManagedEnterpriseRequestContext } from "../types/enterpriseIdentity.ts";
import { getRegistryData } from "../models/registryData.js";
import {
  isOpenAiLiveTranscribeSelection,
  isElevenLabsRealtimeSelection,
} from "../models/appTranscriptionProviders.js";
import { retiredReplacement } from "../models/modelLifecycle.js";
import { ZOOM_SCRIBE_BODY_LIMIT_BYTES, ZOOM_SCRIBE_DEFAULT_MODEL } from "./zoomScribeProtocol.js";
import { COHERE_DEFAULT_MODEL, migrateLegacyCohereModelId } from "./cohereModelId.js";

const BYOK_FILE_SIZE_LIMIT = 25 * 1024 * 1024;

// Gemini's Interactions API takes inline base64 audio inside a 20 MB total
// request cap; base64 inflates 4/3, so cap the raw audio lower.
const GEMINI_FILE_SIZE_LIMIT = 14 * 1024 * 1024;

// Zoom Scribe has no raw-file ceiling of its own: an over-cap recording is
// re-encoded to m4a in the main process, and only refused if the result is still
// over the encoded body cap (ZOOM_SCRIBE_BODY_LIMIT_BYTES). This limit only bounds
// what the renderer and IPC accept as input.
const ZOOM_SCRIBE_INPUT_LIMIT_BYTES = 500 * 1024 * 1024;

export function byokFileSizeLimit(provider: string): number {
  if (provider === "gemini") return GEMINI_FILE_SIZE_LIMIT;
  if (provider === "zoom") return ZOOM_SCRIBE_INPUT_LIMIT_BYTES;
  return BYOK_FILE_SIZE_LIMIT;
}

// BYOK providers that speak OpenAI's own /audio/transcriptions shape and
// differ only in base URL and key slot; OpenAI itself falls through as the
// default. OpenRouter is a broker, so its ids stay vendor-prefixed.
const OPENAI_COMPATIBLE_TRANSCRIPTION_BASES: Record<string, string> = {
  groq: API_ENDPOINTS.GROQ_BASE,
  openrouter: API_ENDPOINTS.OPENROUTER_BASE,
};

// Scaleway serves whisper-large-v3 under the same ID as Groq, and the catalog needs one
// provider per transcription ID, so its entries carry this prefix. It is removed before
// any request reaches Scaleway.
const SCALEWAY_MODEL_PREFIX = "scaleway-";

const CUSTOM_ENDPOINT_INVALID_MESSAGE_KEY =
  "hooks.audioRecording.errorDescriptions.customEndpointInvalid";
const MANAGED_TRANSCRIPTION_UNAVAILABLE_MESSAGE_KEY =
  "hooks.audioRecording.errorDescriptions.managedTranscriptionUnavailable";

const STREAMING_ONLY_PROVIDER_MESSAGE_KEY =
  "hooks.audioRecording.errorDescriptions.streamingOnlyProvider";

const PROVIDER_KEY_MISSING_MESSAGE_KEY =
  "hooks.audioRecording.errorDescriptions.providerKeyMissing";

const OPENROUTER_OUT_OF_CREDITS_MESSAGE_KEY =
  "hooks.audioRecording.errorDescriptions.openRouterOutOfCredits";

// OpenRouter is reached from its own tab or from a Custom endpoint typed by
// hand. Both post to this host and share its limits, so every OpenRouter rule
// (credits, dictionary, upload pieces) keys on the host, not the provider id.
export function isOpenRouterEndpoint(endpoint: string | null | undefined): boolean {
  return matchesHost(endpoint, "openrouter.ai");
}

// Audio Uploads to OpenRouter go out in 4-minute pieces (openRouterChunkedUpload.js):
// its upstream providers stop after ~60 s of work per request. Self-hosted
// servers set their own limits and never match.
export function uploadsInChunks(route: TranscriptionRoute): boolean {
  return (
    route.transport === "http-batch" &&
    route.provider !== "self-hosted" &&
    isOpenRouterEndpoint(route.endpoint)
  );
}

// OpenRouter answers 402 once the account's prepaid credit is spent, and its
// JSON body would otherwise become the error text.
export function batchTranscriptionHttpError(
  status: number,
  endpoint: string
): { code: string; messageKey: string } | null {
  if (status === 402 && isOpenRouterEndpoint(endpoint)) {
    return { code: "OPENROUTER_OUT_OF_CREDITS", messageKey: OPENROUTER_OUT_OF_CREDITS_MESSAGE_KEY };
  }
  return null;
}

// Deepgram and AssemblyAI have no OpenAI-compatible /audio/transcriptions, so
// they exist only as realtime providers. A batch/upload/retry request for them
// has to fail closed: the fall-through at the end of resolveTranscriptionRoute
// would otherwise POST the user's audio to api.openai.com with their OpenAI key.
// Hand-maintained rather than derived from the registry: Corti's only model is
// realtime too, yet it batches through the proxy. Audio Upload's list and selector
// read this set; dictation and voice takes ask isStreamingOnlySelection, which
// knows the one exception.
// Zoom streams (Live) and batches (Fast), so it is not realtime-only.
export const STREAMING_ONLY_PROVIDERS = new Set(["deepgram", "assemblyai"]);

// AssemblyAI's Dictation API is the one batch model on a realtime-only provider:
// it transcribes and cleans up a finished recording in one request, through
// main. The upload picker still leaves AssemblyAI out.
export { ASSEMBLYAI_DICTATION_MODEL };

export function isStreamingOnlySelection(provider: string, model?: string | null): boolean {
  if (provider === "assemblyai" && model === ASSEMBLYAI_DICTATION_MODEL) return false;
  return STREAMING_ONLY_PROVIDERS.has(provider);
}

export interface TranscriptionRouteSettings {
  transcriptionMode?: string;
  useLocalWhisper?: boolean;
  remoteTranscriptionUrl?: string;
  remoteTranscriptionModel?: string;
  cloudTranscriptionProvider?: string;
  cloudTranscriptionModel?: string;
  cloudTranscriptionBaseUrl?: string;
  cortiEnvironment?: string;
  cortiTenant?: string;
  scalewayProjectId?: string;
  preferredLanguage?: string;
}

/**
 * Outcome of managed enterprise STT resolution, computed by the caller
 * (renderer: enterpriseIdentityStore; main: enterpriseIdentityManager). The
 * context is identity metadata for main-process re-validation, never a secret.
 */
export type ManagedTranscriptionResolution =
  | {
      kind: "managed";
      provider: "azure" | "openai-compatible";
      deployment: string;
      context: ManagedEnterpriseRequestContext;
    }
  | { kind: "error"; message: string; code: string; messageKey?: string };

export interface TranscriptionRouteInput {
  /** Policy-EFFECTIVE, scope-resolved snapshot — the resolver never re-maps selections. */
  settings: TranscriptionRouteSettings;
  /** Optional fail-closed floor; renderer callers pass the policy store state, main-process callers omit it. */
  policy?: PolicyDecisionSnapshot | null;
  /** Provider registry, for the Tinfoil-host guard. Renderer passes ModelRegistry, main the raw JSON. */
  providers?: readonly TranscriptionProviderBaseUrl[];
  /** Managed enterprise STT outcome; when present it outranks every personal setting. */
  managed?: ManagedTranscriptionResolution | null;
  /**
   * Whether the selected provider's BYOK key is present — a presence flag, never
   * the key. Consulted only for realtime-only providers: the recorder skips
   * streaming when their key is missing, and the batch guard below would then
   * blame the transport instead of the key. Omit when unknown (retry, upload).
   */
  hasProviderKey?: boolean;
  request?: {
    /** Explicit model override; doubles as the Azure deployment name. */
    model?: string;
    /** Translation-aware language (dictation's getEffectiveSttLanguage) — wins over preferredLanguage. */
    effectiveLanguage?: string;
  };
}

export type TranscriptionRoute =
  | { transport: "error"; message: string; code?: string; messageKey?: string }
  | { transport: "local" }
  | {
      transport: "proxied";
      provider:
        | "tinfoil"
        | "mistral"
        | "sarvam"
        | "xai"
        | "corti"
        | "gemini"
        | "assemblyai"
        | "elevenlabs"
        | "cohere"
        | "zoom";
      model: string | null;
      language?: string;
      sizeCapBytes: number | null;
      cortiEnvironment?: string;
      cortiTenant?: string;
    }
  | {
      transport: "http-batch";
      provider: "self-hosted" | "custom" | "openai" | "groq" | "openrouter" | "scaleway";
      endpoint: string;
      model: string | null;
      auth: { scheme: "bearer" | "azure-api-key" | "none"; keyRef: string | null };
      sizeCapBytes: number | null;
      language?: string;
    }
  | {
      // Workspace-managed Azure STT. Executed only in the main process, which
      // re-validates the context and holds the Entra token.
      transport: "managed";
      provider: "azure" | "openai-compatible";
      deployment: string;
      context: ManagedEnterpriseRequestContext;
      sizeCapBytes: number;
      language?: string;
    };

// Cohere Transcribe 2 supports 14 languages plus "auto" detection.
export const COHERE_STT_LANGUAGES = new Set([
  "ar",
  "de",
  "el",
  "en",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt",
  "vi",
  "zh",
]);

// xAI STT supports 25 languages; language must be in this set to enable ITN via format=true
export const XAI_STT_LANGUAGES = new Set([
  "ar",
  "cs",
  "da",
  "de",
  "en",
  "es",
  "fa",
  "fil",
  "fr",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "mk",
  "ms",
  "nl",
  "pl",
  "pt",
  "ro",
  "ru",
  "sv",
  "th",
  "tr",
  "vi",
]);

// Languages the Dictation API accepts in language_codes; it rejects any other code.
export const ASSEMBLYAI_DICTATION_LANGUAGES = new Set([
  "af",
  "ar",
  "ca",
  "da",
  "de",
  "en",
  "es",
  "et",
  "fa",
  "fi",
  "fr",
  "gl",
  "he",
  "hi",
  "it",
  "ja",
  "ko",
  "mr",
  "nl",
  "nn",
  "no",
  "pt",
  "ro",
  "ru",
  "sv",
  "tr",
  "ur",
  "vi",
  "xh",
  "yue",
  "zh",
  "zu",
]);

// The live catalog decides first: resolve retirements before deciding whether the selected
// model needs the provider's batch fallback.
// The prefix rules then keep a model the catalog does not know yet (a remote addition before
// its catalog loads) instead of resetting it; transcriptionRouteModelAgreement.test.js pins
// them to every shipping model.
export function resolveByokModel(provider: string, configuredModel?: string): string {
  const trimmed =
    provider === "cohere"
      ? migrateLegacyCohereModelId(configuredModel)
      : (configuredModel || "").trim();
  if (provider === "custom") return trimmed || "whisper-1";
  if (trimmed) {
    const catalogProvider = getRegistryData().transcriptionProviders.find((p) => p.id === provider);
    const replacement = retiredReplacement("transcriptionProviders", provider, trimmed);
    const selectedId = replacement ?? trimmed;
    const listed = catalogProvider?.models.find((model) => model.id === selectedId);
    const batchModel = isOpenAiLiveTranscribeSelection(provider, selectedId)
      ? "gpt-transcribe"
      : isElevenLabsRealtimeSelection(provider, selectedId)
        ? catalogProvider?.batchModel || "scribe_v3"
        : listed?.streaming && catalogProvider?.batchModel;
    if (batchModel) {
      // A catalog update can retire the bundled batch ID while leaving the alias intact.
      const batchProviders = catalogProvider && [
        { ...catalogProvider, models: catalogProvider.models.filter((model) => !model.streaming) },
      ];
      return (
        retiredReplacement("transcriptionProviders", provider, batchModel, batchProviders) ??
        batchModel
      );
    }
    if (replacement || listed) {
      return provider === "scaleway" && selectedId.startsWith(SCALEWAY_MODEL_PREFIX)
        ? selectedId.slice(SCALEWAY_MODEL_PREFIX.length)
        : selectedId;
    }
    const matchesProvider =
      (provider === "groq" && trimmed.startsWith("whisper-large-v3")) ||
      (provider === "openai" &&
        (trimmed.startsWith("gpt-transcribe") ||
          trimmed.startsWith("gpt-4o") ||
          trimmed === "whisper-1")) ||
      // Every OpenRouter id is vendor-prefixed, so the slash is what tells a
      // real selection apart from one left behind by another provider. Models
      // outside our curated list pass through deliberately.
      acceptsUnlistedTranscriptionModel(provider, trimmed) ||
      (provider === "mistral" && trimmed.startsWith("voxtral-")) ||
      (provider === "corti" && trimmed.startsWith("corti-")) ||
      (provider === "gemini" &&
        trimmed.startsWith("gemini-") &&
        !/-live(?:-\d+)?$/i.test(trimmed)) ||
      (provider === "elevenlabs" && trimmed.startsWith("scribe_")) ||
      (provider === "cohere" && trimmed.startsWith("cohere-transcribe-")) ||
      (provider === "deepgram" && (trimmed.startsWith("nova-") || trimmed.startsWith("flux-"))) ||
      (provider === "assemblyai" &&
        (trimmed.startsWith("universal-") ||
          trimmed.startsWith("assemblyai-stt-") ||
          trimmed.startsWith("slam-") ||
          trimmed === ASSEMBLYAI_DICTATION_MODEL)) ||
      (provider === "zoom" && trimmed.startsWith("zoom-scribe-")) ||
      (provider === "scaleway" && trimmed.startsWith(SCALEWAY_MODEL_PREFIX));
    if (matchesProvider) {
      return provider === "scaleway" ? trimmed.slice(SCALEWAY_MODEL_PREFIX.length) : trimmed;
    }
  }
  if (provider === "groq") return "whisper-large-v3-turbo";
  if (provider === "xai") return "grok-stt";
  if (provider === "sarvam") return "saaras:v4";
  if (provider === "mistral") return "voxtral-mini-latest";
  if (provider === "corti") return "corti-transcribe";
  if (provider === "gemini") return "gemini-transcribe-1";
  if (provider === "elevenlabs") return "scribe_v3";
  if (provider === "cohere") return COHERE_DEFAULT_MODEL;
  if (provider === "deepgram") return "nova-3";
  if (provider === "assemblyai") return "universal-3-6-pro";
  if (provider === "openrouter") return "mistralai/voxtral-mini-transcribe-3-0";
  if (provider === "zoom") return ZOOM_SCRIBE_DEFAULT_MODEL;
  if (provider === "scaleway") return "whisper-large-v3";
  return "gpt-transcribe";
}

function error(message: string, code?: string, messageKey?: string): TranscriptionRoute {
  return { transport: "error", message, code, messageKey };
}

// Azure routes by deployment in the path and needs an api-version query, so the
// plain {base}/audio/transcriptions shape returns DeploymentNotFound. Takes the
// raw URL because normalization strips the suffix that marks a pinned deployment.
// Shared by self-hosted and Custom — deriveTranscriptionMode files Azure
// endpoints under either, depending on when the user configured them.
function buildBatchEndpoint(rawUrl: string, base: string, model: string | null): string {
  const fallback = buildApiUrl(base, "/audio/transcriptions");
  if (!isAzureOpenAIEndpoint(base)) return fallback;
  return buildAzureTranscriptionUrl(rawUrl, model || "") || fallback;
}

function customEndpointError(managed: boolean): TranscriptionRoute {
  if (managed) {
    return error(
      "Transcription is restricted by your organization.",
      "POLICY_RESTRICTED",
      "common.policyTranscriptionRestricted"
    );
  }
  return error(
    "Custom transcription endpoint is invalid or unsupported",
    "CUSTOM_ENDPOINT_INVALID",
    CUSTOM_ENDPOINT_INVALID_MESSAGE_KEY
  );
}

export function resolveTranscriptionRoute({
  settings,
  policy,
  providers = [],
  managed: managedResolution,
  hasProviderKey,
  request,
}: TranscriptionRouteInput): TranscriptionRoute {
  const s = settings || {};
  const managed = policy?.status === "managed";
  const requestedLanguage =
    request?.effectiveLanguage === "auto"
      ? undefined
      : (request?.effectiveLanguage ?? getBaseLanguageCode(s.preferredLanguage));

  // Managed enterprise STT outranks every personal setting; the resolution is
  // already policy-checked where it was computed (enterpriseIdentityStore /
  // enterpriseIdentityManager), so the selection floor below does not apply.
  if (managedResolution) {
    if (managedResolution.kind === "error") {
      return error(managedResolution.message, managedResolution.code, managedResolution.messageKey);
    }
    return {
      transport: "managed",
      provider: managedResolution.provider,
      deployment: managedResolution.deployment,
      context: managedResolution.context,
      sizeCapBytes: BYOK_FILE_SIZE_LIMIT,
      language: getProviderLanguageHint(managedResolution.provider, requestedLanguage),
    };
  }

  // A policy-effective "enterprise" selection with no managed resolution means
  // the managed config has not resolved (loading, evicted, or absent). Never
  // fall through to a personal lane in that state.
  if (s.transcriptionMode === "enterprise") {
    return error(
      "Managed transcription is not available right now. Try again in a moment.",
      "MANAGED_CONFIG_UNAVAILABLE",
      MANAGED_TRANSCRIPTION_UNAVAILABLE_MESSAGE_KEY
    );
  }

  // Fail-closed floor only: callers pass policy-effective settings, so a
  // disallowed selection here means the policy layer was bypassed upstream.
  // A local selection names no model here; the local managers check it.
  const mode = s.transcriptionMode || (s.useLocalWhisper ? "local" : "providers");
  if (
    managed &&
    !(mode === "local"
      ? isModeAllowedByPolicy(policy!, "transcription", "local")
      : isTranscriptionSelectionAllowed(policy!, {
          mode: mode as never,
          provider: s.cloudTranscriptionProvider || "",
        }))
  ) {
    return error(
      "Transcription is restricted by your organization.",
      "POLICY_RESTRICTED",
      "common.policyTranscriptionRestricted"
    );
  }

  // Self-hosted wins over everything, including stale useLocalWhisper flags.
  // The route needs a configured URL: `byok + custom` also persists
  // transcriptionMode="self-hosted" (deriveTranscriptionMode), so
  // mode-without-URL falls through to the custom branch (fail-closed there)
  // instead of breaking that population, and everything else fails closed.
  if (s.transcriptionMode === "self-hosted") {
    if (isSelfHostedTranscription(s)) {
      const rawUrl = withHttpsScheme(s.remoteTranscriptionUrl || "");
      const base = normalizeBaseUrl(rawUrl);
      if (!base || !isSecureHttpEndpoint(base)) {
        return error("Self-hosted transcription URL is invalid or unsupported");
      }
      const selfHostedModel = resolveSelfHostedTranscriptionModel(s);
      return {
        transport: "http-batch",
        provider: "self-hosted",
        endpoint: buildBatchEndpoint(rawUrl, base, selfHostedModel),
        model: selfHostedModel,
        auth: isHostedSttEndpoint(s)
          ? { scheme: "bearer", keyRef: "custom" }
          : { scheme: "none", keyRef: null },
        sizeCapBytes: null,
        language: getProviderLanguageHint("self-hosted", requestedLanguage),
      };
    }
    if (s.cloudTranscriptionProvider !== "custom") {
      return error("Self-hosted transcription URL is not configured");
    }
  }

  // Engine and model selection stay with the local managers.
  if (s.useLocalWhisper) {
    return { transport: "local" };
  }

  const provider = s.cloudTranscriptionProvider || "openai";
  const model = resolveByokModel(provider, request?.model ?? s.cloudTranscriptionModel);
  const language = getProviderLanguageHint(provider, requestedLanguage);

  if (provider === "tinfoil" || provider === "mistral" || provider === "xai") {
    return {
      transport: "proxied",
      provider,
      // Tinfoil's attested client resolves its own model; xAI's API takes none.
      model: provider === "mistral" ? model : provider === "xai" ? "grok-stt" : null,
      language:
        provider === "xai" && language && !XAI_STT_LANGUAGES.has(language) ? undefined : language,
      sizeCapBytes: BYOK_FILE_SIZE_LIMIT,
    };
  }
  // Sarvam audio is converted locally and sent in 30-second pieces, so no file cap applies.
  if (provider === "sarvam")
    return { transport: "proxied", provider, model, language, sizeCapBytes: null };
  if (provider === "gemini" || provider === "elevenlabs" || provider === "cohere") {
    return {
      transport: "proxied",
      provider,
      model,
      language:
        provider === "cohere" && language && !COHERE_STT_LANGUAGES.has(language)
          ? undefined
          : language,
      sizeCapBytes: byokFileSizeLimit(provider),
    };
  }
  if (provider === "zoom") {
    // Live and Fast share one key. The encoded-body cap and the m4a fallback are
    // applied in the main process, where the request is built.
    return {
      transport: "proxied",
      provider,
      model,
      language,
      sizeCapBytes: ZOOM_SCRIBE_BODY_LIMIT_BYTES,
    };
  }
  if (provider === "corti") {
    return {
      transport: "proxied",
      provider,
      model,
      // Corti requires a concrete primaryLanguage; default to English when auto-detecting
      language: language || "en",
      sizeCapBytes: BYOK_FILE_SIZE_LIMIT,
      cortiEnvironment: s.cortiEnvironment || "us",
      cortiTenant: (s.cortiTenant || "").trim() || "base",
    };
  }

  if (provider === "custom") {
    const configuredUrl = (s.cloudTranscriptionBaseUrl || "").trim();
    const rawUrl = withHttpsScheme(configuredUrl);
    const base = normalizeBaseUrl(rawUrl);
    if (
      !configuredUrl ||
      // The untouched store default — Custom was selected but never configured;
      // passing it through would route the custom key + audio to OpenAI.
      rawUrl === API_ENDPOINTS.TRANSCRIPTION_BASE ||
      !base ||
      !isSecureHttpEndpoint(base)
    ) {
      return customEndpointError(managed);
    }
    if (isTinfoilInferenceUrl(base, providers)) {
      return error(TINFOIL_PROXY_REQUIRED_ERROR);
    }
    // Azure authenticates with the `api-key` header; Bearer is reserved for Entra ID.
    return {
      transport: "http-batch",
      provider: "custom",
      endpoint: buildBatchEndpoint(rawUrl, base, model),
      model,
      auth: {
        scheme: isAzureOpenAIEndpoint(base) ? "azure-api-key" : "bearer",
        keyRef: "custom",
      },
      sizeCapBytes: BYOK_FILE_SIZE_LIMIT,
      language,
    };
  }

  if (STREAMING_ONLY_PROVIDERS.has(provider)) {
    if (hasProviderKey === false) {
      return error(
        `No ${provider} API key configured. Add your key in Settings.`,
        "API_KEY_MISSING",
        PROVIDER_KEY_MISSING_MESSAGE_KEY
      );
    }
    if (!isStreamingOnlySelection(provider, model)) {
      if (managed && !isAssemblyAiRewriteAllowedByPolicy(policy)) {
        return error(
          "Transcription is restricted by your organization.",
          "POLICY_RESTRICTED",
          "common.policyTranscriptionRestricted"
        );
      }
      return {
        transport: "proxied",
        provider: "assemblyai",
        model,
        language: language && ASSEMBLYAI_DICTATION_LANGUAGES.has(language) ? language : undefined,
        sizeCapBytes: BYOK_FILE_SIZE_LIMIT,
      };
    }
    return error(
      "This provider only supports live transcription. Choose another provider for file uploads and retries.",
      "STREAMING_ONLY_PROVIDER",
      STREAMING_ONLY_PROVIDER_MESSAGE_KEY
    );
  }

  // Scaleway's base names the optional project the request is billed to.
  const compatibleBase =
    provider === "scaleway"
      ? scalewayBaseUrl(s.scalewayProjectId)
      : OPENAI_COMPATIBLE_TRANSCRIPTION_BASES[provider];
  const resolvedProvider = compatibleBase
    ? (provider as "groq" | "openrouter" | "scaleway")
    : "openai";
  return {
    transport: "http-batch",
    provider: resolvedProvider,
    endpoint: buildApiUrl(
      compatibleBase ?? API_ENDPOINTS.TRANSCRIPTION_BASE,
      "/audio/transcriptions"
    ),
    model,
    auth: { scheme: "bearer", keyRef: resolvedProvider },
    sizeCapBytes: BYOK_FILE_SIZE_LIMIT,
    language: getHostedTranscriptionLanguageHint(model, language),
  };
}
