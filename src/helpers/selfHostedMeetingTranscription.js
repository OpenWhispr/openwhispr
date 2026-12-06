// ESM like its siblings selfHostedSttHeaders.js and selfHostedTranscription.js:
// the main process loads it through require(esm). Pure on purpose (no electron,
// no logger) so the request and its failure handling are testable on their own.
//
// Note Recording batches its audio into short WAV chunks and posts each one to
// the self-hosted server the Note Recording tab names. The route itself (URL
// checks, endpoint shape, language hint) comes from transcriptionRoute.ts, the
// same resolver dictation, retry and upload use.

import {
  PROVIDER_ERROR_CODES,
  SELF_HOSTED_NAME,
  asProviderError,
  providerError,
  providerHttpError,
} from "./providerHttpErrors.js";

// A chunk is ~5 s of audio, so a server that needs longer than this is hung or
// far slower than real time. Bounds how long a stop waits on the last chunk.
export const SELF_HOSTED_MEETING_TIMEOUT_MS = 30_000;
export const SELF_HOSTED_MEETING_MAX_CHUNK_SECONDS = 30;
const PCM16_16K_BYTES_PER_SECOND = 16_000 * 2;
export const SELF_HOSTED_MEETING_MAX_PCM16K_BYTES =
  SELF_HOSTED_MEETING_MAX_CHUNK_SECONDS * PCM16_16K_BYTES_PER_SECOND;
export const SELF_HOSTED_MEETING_MAX_REQUEUE_BYTES =
  SELF_HOSTED_MEETING_MAX_CHUNK_SECONDS * 24_000 * 2;

export const SELF_HOSTED_MEETING_URL_MISSING = "SELF_HOSTED_MEETING_URL_MISSING";
export const SELF_HOSTED_MEETING_URL_INVALID = "SELF_HOSTED_MEETING_URL_INVALID";

const URL_MISSING_MESSAGE_KEY = "notes.actions.errors.noEndpoint";
const URL_INVALID_MESSAGE_KEY = "hooks.audioRecording.errorDescriptions.customEndpointInvalid";

// Failures a later attempt can get past. Anything else (a refused key, an
// unknown model, a bad request) would fail the same audio again.
const TRANSIENT_CODES = new Set([
  PROVIDER_ERROR_CODES.TIMEOUT,
  PROVIDER_ERROR_CODES.UNAVAILABLE,
  PROVIDER_ERROR_CODES.UNREACHABLE,
  PROVIDER_ERROR_CODES.NO_RESPONSE,
]);

const ERROR_CONTEXT = { provider: SELF_HOSTED_NAME, selfHosted: true, surface: "transcription" };

/**
 * Input for resolveTranscriptionRoute that names only the meeting's own server.
 * No cloud provider rides along, so the route never takes the custom key (only
 * Orukeet's route does) and can never fall through to a hosted provider.
 * @param {{ baseUrl?: string, model?: string, language?: string | null }} [options]
 */
export function selfHostedMeetingRouteInput({ baseUrl, model, language } = {}) {
  return {
    settings: {
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: typeof baseUrl === "string" ? baseUrl : "",
      remoteTranscriptionModel: typeof model === "string" ? model : "",
    },
    request: { effectiveLanguage: language || "auto" },
  };
}

/**
 * Resolves the batch route for a self-hosted meeting, or throws a coded error
 * with a message key the meeting start failure can show.
 * @param {(input: object) => any} resolveTranscriptionRoute transcriptionRoute.ts's resolver
 * @param {{ baseUrl?: string, model?: string, language?: string | null }} options
 */
export function resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, options = {}) {
  if (typeof options.baseUrl !== "string" || !options.baseUrl.trim()) {
    throw Object.assign(new Error("Self-hosted transcription URL is not configured"), {
      code: SELF_HOSTED_MEETING_URL_MISSING,
      messageKey: URL_MISSING_MESSAGE_KEY,
    });
  }
  const route = resolveTranscriptionRoute(selfHostedMeetingRouteInput(options));
  if (route?.transport !== "http-batch" || route.provider !== "self-hosted") {
    throw Object.assign(new Error("Self-hosted transcription URL is invalid or unsupported"), {
      code: SELF_HOSTED_MEETING_URL_INVALID,
      messageKey: URL_INVALID_MESSAGE_KEY,
    });
  }
  return route;
}

export function isTransientSelfHostedMeetingError(error) {
  return TRANSIENT_CODES.has(error?.code);
}

/**
 * Splits a 16 kHz mono s16le PCM buffer into <=30 s slices so backpressure or
 * retries cannot produce a single oversized WAV upload.
 * @param {Buffer | Uint8Array} pcm16k
 * @param {number} [maxBytes]
 */
export function slicePcm16kBuffers(pcm16k, maxBytes = SELF_HOSTED_MEETING_MAX_PCM16K_BYTES) {
  const alignedMax = Math.max(2, maxBytes - (maxBytes % 2));
  if (pcm16k.length <= alignedMax) return [pcm16k];
  const slices = [];
  for (let offset = 0; offset < pcm16k.length; offset += alignedMax) {
    slices.push(pcm16k.subarray(offset, Math.min(pcm16k.length, offset + alignedMax)));
  }
  return slices;
}

/**
 * Requeues each failed buffer entry at most once within a bounded byte budget,
 * keeping chronological order ahead of newly captured entries.
 * @template {{ buffer: Buffer | Uint8Array }} T
 * @param {T[]} entries
 * @param {T[]} pending
 * @param {WeakSet<T>} retried
 * @param {number} [maxBytes]
 * @returns {T[]}
 */
export function requeueSelfHostedEntries(
  entries,
  pending,
  retried,
  maxBytes = SELF_HOSTED_MEETING_MAX_REQUEUE_BYTES
) {
  let pendingBytes = 0;
  for (const entry of pending) pendingBytes += entry.buffer.length;
  const budget = Math.max(0, maxBytes - pendingBytes);
  if (budget === 0) return pending;

  const kept = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (retried.has(entry)) continue;
    if (used + entry.buffer.length > budget) break;
    used += entry.buffer.length;
    kept.push(entry);
  }
  if (!kept.length) return pending;
  kept.reverse();
  for (const entry of kept) retried.add(entry);
  return [...kept, ...pending];
}

// Keeps only meaningful text: a server answering silence with "." or "..." would
// otherwise add a line to the transcript.
function transcriptText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

function textFromBody(raw, contentType) {
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? transcriptText(data.text) : "";
  } catch {
    // A JSON server that sent something unreadable produced no transcript; a
    // `response_format=text` server's body is the transcript itself.
    return contentType.toLowerCase().includes("json") ? "" : transcriptText(raw);
  }
}

/**
 * POSTs one 16 kHz mono WAV meeting chunk to the route's endpoint.
 * @param {{
 *   wavBuffer: Buffer | Uint8Array,
 *   route: { endpoint: string, model: string | null, language?: string },
 *   request: { headers: Record<string, string>, redirect: "error" | "follow" },
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<{ success: true, text: string }>}
 */
export async function transcribeSelfHostedMeetingChunk({
  wavBuffer,
  route,
  request,
  fetchImpl = fetch,
  signal,
  timeoutMs = SELF_HOSTED_MEETING_TIMEOUT_MS,
}) {
  const formData = new FormData();
  formData.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "audio.wav");
  if (route.model) formData.append("model", route.model);
  if (route.language) formData.append("language", route.language);

  const timeout = AbortSignal.timeout(timeoutMs);
  const context = { ...ERROR_CONTEXT, model: route.model || undefined };
  let response;
  try {
    response = await fetchImpl(route.endpoint, {
      method: "POST",
      headers: request.headers,
      redirect: request.redirect,
      body: formData,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    // Some fetch implementations reject a timed-out signal with a plain AbortError.
    if (timeout.aborted && !signal?.aborted) {
      throw Object.assign(providerError(PROVIDER_ERROR_CODES.TIMEOUT, context), { cause: error });
    }
    // A stop's own abort is a cancellation, which asProviderError passes through.
    throw asProviderError(error, context);
  }

  if (!response.ok) {
    // The body stays in technicalDetails (redacted); the message is a sentence.
    const body = await response.text().catch(() => "");
    throw providerHttpError({
      ...context,
      status: response.status,
      body,
      headers: response.headers,
    });
  }

  const raw = await response.text().catch(() => "");
  const contentType = response.headers?.get?.("content-type") || "";
  return { success: true, text: textFromBody(raw, contentType) };
}
