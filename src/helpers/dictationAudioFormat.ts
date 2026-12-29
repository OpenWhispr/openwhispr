// Shared by the dictation renderer and the main-process History retry.
import {
  needsWavConversion,
  shouldConvertRouteToWav,
  type WavConversionSettings,
} from "../utils/audioContainer.ts";
import { normalizeBaseUrl } from "../config/constants.ts";
import { withHttpsScheme } from "../utils/urlUtils.ts";
import { providerError, PROVIDER_ERROR_CODES } from "./providerHttpErrors.js";

type Format = "webm" | "wav";

// The two renderers share localStorage. Only save a preference when a fallback
// actually worked. A different Custom URL or WAV setting starts afresh.
export function dictationFormatPreference(settings: {
  cloudTranscriptionProvider?: string;
  cloudTranscriptionModel?: string;
  cloudTranscriptionBaseUrl?: string;
  customTranscriptionConvertToWav?: boolean;
}) {
  const provider = settings.cloudTranscriptionProvider;
  const model = settings.cloudTranscriptionModel?.trim();
  if (!model || (provider !== "openrouter" && provider !== "custom")) return;
  try {
    const initial = shouldConvertRouteToWav(provider, settings) ? "wav" : "webm";
    const target = [provider, model];
    if (provider === "custom") {
      const url = new URL(
        normalizeBaseUrl(withHttpsScheme(settings.cloudTranscriptionBaseUrl ?? ""))
      );
      target.push(url.origin + url.pathname, initial);
    }
    const key = "dictationFormat:" + JSON.stringify(target);
    const saved = localStorage.getItem(key);
    const preferred: Format = saved === "wav" || saved === "webm" ? saved : initial;
    return {
      preferred,
      remember(format?: Format) {
        if (!format || format === preferred) return;
        try {
          if (format === initial) localStorage.removeItem(key);
          else localStorage.setItem(key, format);
        } catch {
          // A storage failure must not lose the transcript.
        }
      },
    };
  } catch {
    // URL validation belongs to the route resolver. Storage can be unavailable.
    return;
  }
}

function rejectsAudio(status: number, body: string) {
  if (status === 415) return true;
  if (status !== 400 && status !== 422) return false;
  const detail = body.replace(/[_-]/g, " ");
  return (
    /\b(?:unsupported|invalid|unrecognized) (?:audio|file) (?:format|type)\b/i.test(detail) ||
    /\b(?:audio format|webm|opus|wav) (?:is )?(?:not supported|unsupported)\b/i.test(detail) ||
    /\b(?:unsupported media type|requires WAV audio|unsupported or malformed audio)\b/i.test(
      detail
    ) ||
    /\b(?:unsupported|invalid) sample rate\b|\bsample rate (?:is )?(?:not supported|must be)\b/i.test(
      detail
    ) ||
    /\brequires (?:a )?\d+ ?(?:k?hz)\b.{0,40}\bsample rate\b/i.test(detail)
  );
}

type Attempt = { response: Response; errorText?: string; learned?: Format };

// Only an explicit rejection makes a second POST safe. Never resubmit on a
// timeout, a generic bad request, or a successful response with empty text.
export async function postDictationAudio({
  route,
  original,
  preferred,
  settings,
  toWav,
  post,
}: {
  route: { provider: string; model: string; sizeCapBytes?: number };
  original: Blob;
  preferred?: Format;
  settings: WavConversionSettings;
  toWav: () => Promise<Blob>;
  post: (audio: Blob) => Promise<Attempt>;
}): Promise<Attempt> {
  const adaptive =
    (route.provider === "openrouter" || route.provider === "custom") &&
    /^audio\/webm(?:;|$)/i.test(original.type || "audio/webm") &&
    original.size > 0;
  const preferWav =
    adaptive && preferred
      ? preferred === "wav"
      : needsWavConversion(route.provider, original.type || "audio/webm", original.size, settings);
  if (!adaptive && !preferWav) return post(original);

  const source =
    adaptive && original.type !== "audio/webm"
      ? original.slice(0, original.size, "audio/webm")
      : original;
  let conversionError: Error | undefined;
  for (const wav of [preferWav, !preferWav]) {
    let audio = source;
    if (wav) {
      try {
        audio = await toWav();
      } catch (cause) {
        if ((cause as Error)?.name === "AbortError") throw cause;
        conversionError = Object.assign(
          new Error("Could not convert the recording to WAV.", { cause }),
          {
            code: "AUDIO_CONVERSION_FAILED",
            messageKey: "transcription.audioFormat.conversionFailed",
          }
        );
      }
      if (!conversionError && route.sizeCapBytes != null && audio.size > route.sizeCapBytes) {
        conversionError = providerError(PROVIDER_ERROR_CODES.PAYLOAD_TOO_LARGE, {
          provider: "OpenRouter",
          selfHosted: route.provider === "custom",
          surface: "transcription",
        });
      }
      // Preserve best-effort conversion on Custom and Self-Hosted endpoints.
      if (conversionError) {
        if (!preferWav) throw conversionError;
        continue;
      }
    }
    const result = await post(audio);
    if (!adaptive) return result;
    if (result.response.ok) {
      return wav !== preferWav && !conversionError
        ? { ...result, learned: wav ? "wav" : "webm" }
        : result;
    }
    if (!rejectsAudio(result.response.status, result.errorText ?? "")) return result;
    if (conversionError) throw conversionError;
  }
  throw Object.assign(
    new Error(
      `${route.model} rejected both WebM/Opus and 16 kHz mono WAV. Choose a different model and retry.`
    ),
    {
      code: "UNSUPPORTED_AUDIO_FORMAT",
      messageKey: "transcription.audioFormat.rejected",
      messageParams: { model: route.model },
      settingsTarget: "speechToText",
    }
  );
}
