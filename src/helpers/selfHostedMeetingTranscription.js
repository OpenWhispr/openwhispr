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
import { SCRIBE_SILENCE_MARKER } from "../utils/scribeSilence.js";
import parakeetSegmentation from "./parakeetSegmentation.js";

const { findQuietestEnergyWindow } = parakeetSegmentation;

// A chunk is ~5 s of audio, so a server that needs longer than this is hung or
// far slower than real time. Bounds how long a stop waits on the last chunk.
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CHUNK_SECONDS = 30;
const PCM16_16K_BYTES_PER_SECOND = 16_000 * 2;
export const SELF_HOSTED_MEETING_MAX_PCM16K_BYTES = MAX_CHUNK_SECONDS * PCM16_16K_BYTES_PER_SECOND;
const MAX_REQUEUE_BYTES = MAX_CHUNK_SECONDS * 24_000 * 2;
const PAUSE_FRAME_BYTES = 160 * 2; // 10 ms at 16 kHz s16le
const PAUSE_WINDOW_FRAMES = 10; // 100 ms stretch
const PAUSE_SEARCH_BYTES = 4 * PCM16_16K_BYTES_PER_SECOND;
const PAUSE_ENERGY_RATIO = 0.5;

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

const SILENCE_MARKERS = new Set([SCRIBE_SILENCE_MARKER, "[blank_audio]", "[ blank_audio ]"]);

const ERROR_CONTEXT = { provider: SELF_HOSTED_NAME, selfHosted: true, surface: "transcription" };

/**
 * Resolves the batch route for a self-hosted meeting, or throws a coded error
 * with a message key the meeting start failure can show. Passes only the
 * meeting's own server settings so the route never takes the custom key (only
 * Hosted STT's route does) and never falls through to a hosted provider.
 * @param {(input: object) => any} resolveTranscriptionRoute transcriptionRoute.ts's resolver
 * @param {{ baseUrl?: string, model?: string, language?: string | null }} [options]
 */
export function resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, options = {}) {
  if (typeof options.baseUrl !== "string" || !options.baseUrl.trim()) {
    throw Object.assign(new Error("Self-hosted transcription URL is not configured"), {
      code: SELF_HOSTED_MEETING_URL_MISSING,
      messageKey: URL_MISSING_MESSAGE_KEY,
    });
  }
  const route = resolveTranscriptionRoute({
    settings: {
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: options.baseUrl,
      remoteTranscriptionModel: typeof options.model === "string" ? options.model : "",
    },
    request: { effectiveLanguage: options.language || "auto" },
  });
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

function findPcm16PauseCut(pcm, from, to) {
  const frameCount = Math.floor((to - from) / PAUSE_FRAME_BYTES);
  if (frameCount < PAUSE_WINDOW_FRAMES) return to;
  const energies = new Float64Array(frameCount);
  for (let f = 0; f < frameCount; f += 1) {
    const start = from + f * PAUSE_FRAME_BYTES;
    let sum = 0;
    for (let i = start; i < start + PAUSE_FRAME_BYTES; i += 2) {
      const sample = ((pcm[i] | (pcm[i + 1] << 8)) << 16) >> 16;
      sum += sample * sample;
    }
    energies[f] = sum;
  }
  const found = findQuietestEnergyWindow(energies, PAUSE_WINDOW_FRAMES);
  if (!found || found.quietestEnergy >= found.limitEnergy * PAUSE_ENERGY_RATIO) return to;
  return from + found.midFrame * PAUSE_FRAME_BYTES;
}

/**
 * Splits a 16 kHz mono s16le PCM buffer into <=30 s slices, snapping cuts to
 * the quietest 100 ms pause before the limit when speech crosses a boundary.
 * @param {Buffer | Uint8Array} pcm16k
 * @param {number} [maxBytes]
 */
export function slicePcm16kBuffers(pcm16k, maxBytes = SELF_HOSTED_MEETING_MAX_PCM16K_BYTES) {
  const alignedMax = Math.max(2, maxBytes - (maxBytes % 2));
  if (pcm16k.length <= alignedMax) return [pcm16k];
  const slices = [];
  let offset = 0;
  const canSearchPause = alignedMax >= PAUSE_SEARCH_BYTES;
  while (offset < pcm16k.length) {
    const remaining = pcm16k.length - offset;
    if (remaining <= alignedMax) {
      slices.push(pcm16k.subarray(offset));
      break;
    }
    const limit = offset + alignedMax;
    const cut = canSearchPause
      ? findPcm16PauseCut(
          pcm16k,
          Math.max(offset + PAUSE_FRAME_BYTES, limit - PAUSE_SEARCH_BYTES),
          limit
        )
      : limit;
    slices.push(pcm16k.subarray(offset, cut));
    offset = cut;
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
export function requeueSelfHostedEntries(entries, pending, retried, maxBytes = MAX_REQUEUE_BYTES) {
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

// Keeps only meaningful text: servers answering silence with ".", "...",
// "[BLANK_AUDIO]" (whisper.cpp) or "[pause]" (Scribe) would otherwise add lines.
function transcriptText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || SILENCE_MARKERS.has(text.toLowerCase())) return "";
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

let capModulePromise = null;
let echoModulePromise = null;
const getCapModule = () => (capModulePromise ??= import("../utils/dictionaryPromptCap.js"));
const getEchoModule = () => (echoModulePromise ??= import("../utils/dictionaryEchoFilter.js"));

function buildChunkFormData(wavBuffer, route, prompt) {
  const formData = new FormData();
  formData.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "audio.wav");
  if (route.model) formData.append("model", route.model);
  if (route.language) formData.append("language", route.language);
  if (prompt) formData.append("prompt", prompt);
  return formData;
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
 *   prompt?: string | null,
 *   dictionaryWords?: string[],
 *   promptUnsupportedRoutes?: Set<string>,
 * }} options
 * @returns {Promise<{ success: true, text: string }>}
 */
export async function transcribeSelfHostedMeetingChunk({
  wavBuffer,
  route,
  request,
  fetchImpl = fetch,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  prompt,
  dictionaryWords,
  promptUnsupportedRoutes,
}) {
  const trimmedPrompt = typeof prompt === "string" ? prompt.trim() : "";
  const routeKey = `${route.endpoint}\0${route.model ?? ""}`;
  let sentPrompt = null;
  if (trimmedPrompt && !promptUnsupportedRoutes?.has(routeKey)) {
    const {
      dictionaryPromptLength,
      dictionaryPromptLimit,
      dictionaryReachesTranscriptionModel,
      formatDictionaryPrompt,
    } = await getCapModule();
    if (dictionaryReachesTranscriptionModel(route.endpoint, { model: route.model || "" })) {
      const limit = dictionaryPromptLimit({ endpoint: route.endpoint, model: route.model || "" });
      const measure = dictionaryPromptLength({ endpoint: route.endpoint });
      if (measure(trimmedPrompt) <= limit) {
        sentPrompt = trimmedPrompt;
      } else {
        const terms = trimmedPrompt
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        sentPrompt = formatDictionaryPrompt([terms], limit, { measure }) || null;
      }
    }
  }

  const context = { ...ERROR_CONTEXT, model: route.model || undefined };
  const postOnce = async (activePrompt) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      return await fetchImpl(route.endpoint, {
        method: "POST",
        headers: request.headers,
        redirect: request.redirect,
        body: buildChunkFormData(wavBuffer, route, activePrompt),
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
  };

  let response = await postOnce(sentPrompt);
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    if (sentPrompt) {
      const { isUnsupportedPromptError } = await getCapModule();
      if (isUnsupportedPromptError(response.status, body)) {
        promptUnsupportedRoutes?.add(routeKey);
        sentPrompt = null;
        response = await postOnce(null);
        if (!response.ok) {
          const retryBody = await response.text().catch(() => "");
          throw providerHttpError({
            ...context,
            status: response.status,
            body: retryBody,
            headers: response.headers,
          });
        }
      } else {
        throw providerHttpError({
          ...context,
          status: response.status,
          body,
          headers: response.headers,
        });
      }
    } else {
      // The body stays in technicalDetails (redacted); the message is a sentence.
      throw providerHttpError({
        ...context,
        status: response.status,
        body,
        headers: response.headers,
      });
    }
  }

  const raw = await response.text().catch(() => "");
  const contentType = response.headers?.get?.("content-type") || "";
  let text = textFromBody(raw, contentType);
  if (sentPrompt && text) {
    const { isSingleKeytermUtterance, matchesDictionaryPrompt, stripTrailingDictionaryEcho } =
      await getEchoModule();
    const words = Array.isArray(dictionaryWords) ? dictionaryWords : [];
    if (matchesDictionaryPrompt(text, sentPrompt) && !isSingleKeytermUtterance(text, words)) {
      return { success: true, text: "" };
    }
    text = stripTrailingDictionaryEcho(text, sentPrompt, words);
  }
  return { success: true, text };
}
