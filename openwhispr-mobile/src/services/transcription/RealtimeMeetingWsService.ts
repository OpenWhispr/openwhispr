/**
 * Realtime meeting transcription over a WebSocket with raw native PCM (Gemini Live 3.5
 * via the OpenWhispr gateway, with automatic fallback to OpenAI GPT-4o Realtime).
 *
 * A session spans one or more legs (one WS + ephemeral token each). The mic,
 * event reducer, PCM ring buffer, and flush timer are session-scoped and outlive any
 * leg; only the active socket (currentWs) is swapped — on reconnect (network drop) or
 * rotation (before upstream ~60-min session caps). Reconnects never give up on their own:
 * only a refused token or a policy close ends the stream early, and a recorded meeting keeps
 * capturing to its file unless the org refused the recording itself. A leg that is retired
 * (rotation, Stop) is committed and kept open until its last turn is transcribed, up to
 * STOP_FLUSH_TIMEOUT_MS, so the final words of a leg are not cut off. One reducer means utterances
 * accumulate across every leg; each leg's messages are rewritten first (item_id
 * namespaced, timings offset onto the capture clock) so a fresh leg's restarted ids/clock
 * don't collide with or rewind the transcript.
 *
 * Auth rides in the WS subprotocol, not a header — RN mangles custom WS headers on iOS.
 */
import { Buffer } from 'buffer';
import * as Network from 'expo-network';
import { api } from '@/lib/apiClient';
import { acquireCaptureLease, releaseCaptureLease } from '@/lib/captureLease';
import { withRetry, createApiRetryStrategy } from '@/lib/retry';
import { isMeetingLimitError } from '@/lib/notes/meetingLimit';
import { randomUUID } from '@/lib/uuid';
import {
  LivePCMStreaming,
  addPcmFrameListener,
  addCaptureStateListener,
  addRecordingFailedListener,
  DEFAULT_SAMPLE_RATE,
  type PcmFrame,
} from '../../../modules/live-pcm-streaming/src';
import { transcriptionPolicyErrorFromApiError } from './policyErrors';
import { createRealtimeEventReducer } from './realtimeEvents';
import type { RealtimeCallbacks, RealtimeSession, RealtimeUtterance } from './realtimeEvents';
import type { AudioWindow } from './realtimeReconnect';
import { meetingRotationMs } from '@/lib/debug/meetingDebug';
import {
  PcmRingBuffer,
  LegCaptureTimeline,
  applyLegTimeline,
  mergeAudioWindows,
  classifyClose,
  legItemPrefix,
  namespaceItemId,
  jitteredDelayMs,
  pcm16Samples,
  pcmBytesToMs,
  pcmFrameMaxBytes,
  pcmTailCapBytes,
  shortLegBackoffMs,
  splitPcm,
  RECONNECT_MAX_RETRIES,
  RECONNECT_INITIAL_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  CONNECT_TIMEOUT_MS,
  STOP_FLUSH_TIMEOUT_MS,
  SHORT_LEG_MS,
} from './realtimeReconnect';

export type { RealtimeCallbacks, RealtimeSession, RealtimeUtterance } from './realtimeEvents';

const OPENAI_REALTIME_WS_URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
const GEMINI_GATEWAY_SUBPROTOCOL = 'openwhispr.gemini.v1';
const GEMINI_DEFAULT_MODEL = 'gemini-3.5-transcribe-live';
const GEMINI_SAMPLE_RATE = 16000;
// Exceeds the gateway's 4 s settle ceiling (Vertex + Azure MAI) so stop drains complete cleanly.
const GEMINI_STOP_FLUSH_TIMEOUT_MS = 5500;
const GEMINI_UNCOMMITTED_AUDIBLE_THRESHOLD_MS = 500;
// An isolated 20 ms click can share a loud batch with a confirmed word.
const GEMINI_MIN_REPLY_MS = 40;
// Matches the companion gateway's mic silence gate (server.mjs) so ambient tail noise in
// [0.002, 0.005) RMS does not ignore a terminal generationComplete on Stop.
const MEETING_MIC_SILENCE_RMS_THRESHOLD = 0.005;
const MAX_GEMINI_COMPLETED_SEGMENTS = 16;
// bufferedAmount is undefined on RN, so batching sends at this cadence is the only
// backpressure control available.
const FLUSH_INTERVAL_MS = 150;
// A token request with no answer by now is given up, so a stalled one can't hold a reconnect
// or a rotation (which ignores its own leg closing meanwhile) for as long as the OS allows.
const CREDENTIALS_TIMEOUT_MS = 12000;
const WS_OPEN = 1; // WebSocket.OPEN, decoupled from the global so tests can inject a fake
const AUDIBLE_COMMIT_RMS_FLOOR = 0.002;
const AUDIBLE_COMMIT_PEAK_FLOOR = 0.006;
// Keep streaming for 2 s after speech ends so server VAD closes the turn cleanly,
// then suppress dead air while keeping a 300 ms pre-roll so word onsets never clip.
const SILENCE_GATE_HANGOVER_MS = 2000;
const SILENCE_GATE_PREROLL_MS = 300;
// Prune old conversation items on long-running legs to prevent autoregressive loops.
const MAX_RETAINED_CONVERSATION_ITEMS = 3;

interface PcmStats {
  sampleCount: number;
  sumSquares: number;
  audible: boolean;
  rms: number;
  peak: number;
}

const isPcmAudible = (rms: number, peak: number): boolean =>
  rms >= AUDIBLE_COMMIT_RMS_FLOOR || peak >= AUDIBLE_COMMIT_PEAK_FLOOR;

function computePcmStats(pcmBuffer: Buffer): PcmStats {
  const samples = pcm16Samples(pcmBuffer);
  const sampleCount = samples.length;
  if (sampleCount === 0) {
    const nonZero = pcmBuffer.some((byte) => byte !== 0);
    return {
      sampleCount: 0,
      sumSquares: 0,
      rms: nonZero ? AUDIBLE_COMMIT_RMS_FLOOR : 0,
      peak: nonZero ? AUDIBLE_COMMIT_PEAK_FLOOR : 0,
      audible: nonZero,
    };
  }
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = Math.abs(samples[i]) / 0x7fff;
    if (sample > peak) peak = sample;
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / sampleCount);
  return {
    sampleCount,
    sumSquares,
    rms,
    peak,
    audible: isPcmAudible(rms, peak),
  };
}

const isPcmLevel = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

// The levels native measured for a frame, on the scale computePcmStats uses. Null when the
// frame carries none (a native build from before it measured them), so the frame is measured here.
function pcmStatsFromFrame(frame: PcmFrame, byteLength: number): PcmStats | null {
  const { rms, peak } = frame;
  const sampleCount = Math.floor(byteLength / 2);
  if (sampleCount === 0 || !isPcmLevel(rms) || !isPcmLevel(peak)) return null;
  return {
    sampleCount,
    sumSquares: rms * rms * sampleCount,
    rms,
    peak,
    audible: isPcmAudible(rms, peak),
  };
}

interface ResampleTo16kState {
  remainder: Buffer;
  prevSample: number | null;
}

function clampPcm16(value: number): number {
  return Math.max(-32768, Math.min(32767, Math.round(value)));
}

function resamplePcm16To16k(
  pcmBuffer: Buffer,
  inputSampleRate: number,
  state: ResampleTo16kState,
): Buffer {
  if (inputSampleRate === GEMINI_SAMPLE_RATE || pcmBuffer.length === 0) {
    return pcmBuffer;
  }
  const combined =
    state.remainder.length > 0 ? Buffer.concat([state.remainder, pcmBuffer]) : pcmBuffer;
  if (inputSampleRate === 24000) {
    // 24 kHz -> 16 kHz is an exact 3:2 ratio (6 input bytes -> 4 output bytes).
    // Place out[0] at t=0.0 (symmetric low-pass around s0) and out[1] at t=1.5 ((s1 + s2) / 2).
    const usableBytes = combined.length - (combined.length % 6);
    state.remainder = Buffer.from(combined.subarray(usableBytes));
    if (usableBytes === 0) return Buffer.alloc(0);
    const groupCount = usableBytes / 6;
    const out = Buffer.allocUnsafe(groupCount * 4);
    for (let g = 0; g < groupCount; g++) {
      const inPos = g * 6;
      const s0 = combined.readInt16LE(inPos);
      const s1 = combined.readInt16LE(inPos + 2);
      const s2 = combined.readInt16LE(inPos + 4);
      const outPos = g * 4;
      const out0 =
        state.prevSample === null ? s0 : clampPcm16((state.prevSample + 2 * s0 + s1) / 4);
      const out1 = clampPcm16((s1 + s2) / 2);
      out.writeInt16LE(out0, outPos);
      out.writeInt16LE(out1, outPos + 2);
      state.prevSample = s2;
    }
    return out;
  }
  const usableBytes = combined.length - (combined.length % 2);
  state.remainder = Buffer.from(combined.subarray(usableBytes));
  const inSamples = usableBytes / 2;
  if (inSamples === 0) return Buffer.alloc(0);
  const outSamples = Math.max(1, Math.round((inSamples * GEMINI_SAMPLE_RATE) / inputSampleRate));
  const out = Buffer.allocUnsafe(outSamples * 2);
  const ratio = inputSampleRate / GEMINI_SAMPLE_RATE;
  for (let i = 0; i < outSamples; i++) {
    const srcIdx = Math.min(inSamples - 1, Math.floor(i * ratio));
    out.writeInt16LE(combined.readInt16LE(srcIdx * 2), i * 2);
  }
  return out;
}

// The shared API strategy treats every 4xx as final. A 408 is the token endpoint timing
// out, which a retry can fix; a 429 stays final (here it means the plan's word limit).
const apiRetryStrategy = createApiRetryStrategy();
const shouldRetryReconnect = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 408) return true;
  return apiRetryStrategy.shouldRetry?.(error) ?? true;
};

interface TokenResponse {
  clientSecret: string;
  model: string;
}

interface GeminiTokenResponse {
  gatewayUrl?: string;
  websocketUrl?: string;
  token?: string;
  clientSecret?: string;
  gatewayToken?: string;
  model?: string;
  targetLanguage?: string | null;
  omitLanguage?: boolean;
}

interface NoteRecordingConfigResponse {
  providers?: Array<{
    id: string;
    default?: boolean;
    model?: string;
    defaultModel?: string;
    models?: Array<{ id: string; default?: boolean }>;
  }>;
}

type LegCredentials =
  | { transport: 'openai'; clientSecret: string }
  | {
      transport: 'gemini';
      gatewayUrl: string;
      gatewayToken: string;
      model: string;
      targetLanguage?: string | null;
      omitLanguage?: boolean;
    };

/** Minimal WebSocket surface the leg-swap plumbing depends on (injectable for tests). */
export interface WebSocketLike {
  readyState: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event: { code?: number }) => void) | null;
}

export interface RealtimeMeetingDeps {
  wsFactory?: (url: string, protocols: string[]) => WebSocketLike;
}

const defaultWsFactory = (url: string, protocols: string[]): WebSocketLike =>
  new WebSocket(url, protocols) as unknown as WebSocketLike;

function stripGeminiConfirmedPrefix(
  rawPartial: string,
  completedSegments: readonly string[],
): string {
  const text = rawPartial.trim();
  if (!text || completedSegments.length === 0) return text;
  for (let start = 0; start < completedSegments.length; start++) {
    let rest = text;
    let matched = true;
    for (let i = start; i < completedSegments.length; i++) {
      const seg = completedSegments[i];
      const trimmed = rest.trimStart();
      if (!trimmed.startsWith(seg)) {
        matched = false;
        break;
      }
      const after = trimmed.slice(seg.length);
      // Avoid mid-word stripping when a prior segment has no trailing punctuation (e.g. "Yes" in "Yesterday").
      if (after.length > 0 && /[\p{L}\p{N}_]$/u.test(seg) && /^[\p{L}\p{N}_]/u.test(after)) {
        matched = false;
        break;
      }
      rest = after;
    }
    if (matched) {
      const remainder = rest.trim();
      // Preserve a single-segment exact repeat (e.g. a second "Yeah." turn).
      if (!remainder && start === completedSegments.length - 1) {
        return text;
      }
      return remainder;
    }
  }
  return text;
}

function isPermanentGeminiUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; permanentGeminiUnavailable?: unknown };
  if (err.permanentGeminiUnavailable === true) return true;
  if (err.code === 'MEETING_GEMINI_DISABLED' || err.code === 'MEETING_GEMINI_UNAVAILABLE') {
    return true;
  }
  if (typeof err.status === 'number') {
    return (
      err.status === 403 ||
      err.status === 404 ||
      err.status === 501 ||
      (err.status >= 400 &&
        err.status < 500 &&
        err.status !== 401 &&
        err.status !== 408 &&
        err.status !== 429)
    );
  }
  return false;
}

function createMeetingSessionId(): string {
  return randomUUID();
}

export async function startRealtimeMeetingWs(
  opts: {
    language?: string;
    model?: string;
    provider?: 'auto' | 'gemini' | 'openai-realtime';
    sampleRate?: number;
    recordingUri?: string;
    keyterms?: string[];
  } = {},
  callbacks: RealtimeCallbacks = {},
  deps: RealtimeMeetingDeps = {},
): Promise<RealtimeSession> {
  const sampleRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const wsFactory = deps.wsFactory ?? defaultWsFactory;
  let effectiveKeyterms = opts.keyterms;
  if (effectiveKeyterms === undefined) {
    try {
      /* eslint-disable @typescript-eslint/no-var-requires */
      const { buildEffectiveDictionaryWords } =
        require('@/lib/dictationHints') as typeof import('@/lib/dictationHints');
      /* eslint-enable @typescript-eslint/no-var-requires */
      effectiveKeyterms = buildEffectiveDictionaryWords();
    } catch {
      effectiveKeyterms = undefined;
    }
  }
  const meetingSessionId = createMeetingSessionId();
  let geminiFallbackActive = opts.provider === 'openai-realtime';
  let resolvedConfig: { useGemini: boolean; model?: string } | null =
    opts.provider === 'gemini'
      ? { useGemini: true, model: opts.model || GEMINI_DEFAULT_MODEL }
      : opts.provider === 'openai-realtime'
        ? { useGemini: false }
        : null;

  const tokenBody = (): Record<string, unknown> => ({
    purpose: 'meeting',
    streams: 1,
    includeLogprobs: true,
    meetingSessionId,
    ...(opts.model && opts.provider !== 'gemini' ? { model: opts.model } : {}),
    ...(opts.language ? { language: opts.language } : {}),
    ...(Array.isArray(effectiveKeyterms) && effectiveKeyterms.length > 0
      ? { keyterms: effectiveKeyterms.slice(0, 100) }
      : {}),
  });

  // Requests run one at a time. Stop and each request's own deadline end the wait even
  // if the native fetch ignores its abort signal.
  let cancelCredentials: ((error: Error) => void) | null = null;
  const withCredentialsTimeout = async <T>(
    request: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancelled = new Promise<never>((_resolve, reject) => {
      const cancel = (error: Error): void => {
        reject(error);
        controller.abort();
      };
      cancelCredentials = cancel;
      timer = setTimeout(
        () => cancel(new Error('Realtime token request timed out')),
        CREDENTIALS_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([request(controller.signal), cancelled]);
    } finally {
      cancelCredentials = null;
      if (timer !== null) clearTimeout(timer);
    }
  };

  const fetchOpenAiCredentials = async (): Promise<LegCredentials> => {
    try {
      const { clientSecret } = await withCredentialsTimeout((signal) =>
        api.post<TokenResponse>('/api/openai-realtime-token', tokenBody(), { signal }),
      );
      return { transport: 'openai', clientSecret };
    } catch (error) {
      // Org refusals show the same copy as /api/transcribe, not the raw server text.
      throw transcriptionPolicyErrorFromApiError(error) ?? error;
    }
  };

  const shouldPropagateGeminiTokenError = (error: unknown): boolean => {
    if (opts.provider === 'gemini') return true;
    if (transcriptionPolicyErrorFromApiError(error)) return true;
    // The plan's hours are spent whichever provider is asked, and a second token request would
    // answer with another provider's wording.
    if (isMeetingLimitError(error)) return true;
    const status = (error as { status?: unknown } | null)?.status;
    return status === 401 || status === 429;
  };

  // 4xx-shaped status makes withRetry's strategy give up immediately when stop() races a connect.
  const createStoppedError = (): Error & { status: number } =>
    Object.assign(new Error('session stopped'), { status: 499 });

  const fetchLegCredentials = async (): Promise<LegCredentials> => {
    if (terminated) throw createStoppedError();
    if (!geminiFallbackActive && (opts.provider === 'gemini' || typeof api.get === 'function')) {
      if (!resolvedConfig) {
        try {
          const cfg = await withCredentialsTimeout((signal) =>
            api.get<NoteRecordingConfigResponse>('/api/note-recording-config', { signal }),
          );
          if (terminated) throw createStoppedError();
          const providers = Array.isArray(cfg?.providers) ? cfg.providers : [];
          const preferred = providers[0];
          if (preferred?.id === 'gemini') {
            const directModel =
              (typeof preferred.model === 'string' && preferred.model.trim()) ||
              (typeof preferred.defaultModel === 'string' && preferred.defaultModel.trim()) ||
              '';
            const preferredModel =
              preferred.models?.find((m) => m.default)?.id ??
              preferred.models?.[0]?.id ??
              (directModel || GEMINI_DEFAULT_MODEL);
            resolvedConfig = { useGemini: true, model: opts.model || preferredModel };
          } else {
            resolvedConfig = { useGemini: false };
            geminiFallbackActive = true;
          }
        } catch (error) {
          if (terminated) throw createStoppedError();
          const policyError = transcriptionPolicyErrorFromApiError(error);
          if (policyError) throw policyError;
          if (isPermanentGeminiUnavailableError(error)) {
            resolvedConfig = { useGemini: false };
            geminiFallbackActive = true;
          }
          // Transient config fetch failures fall back for this attempt without permanently
          // latching Gemini off for later reconnects/rotations.
        }
      }

      if (terminated) throw createStoppedError();
      if (resolvedConfig?.useGemini && !geminiFallbackActive) {
        try {
          const geminiModel = resolvedConfig.model || GEMINI_DEFAULT_MODEL;
          const geminiToken = await withCredentialsTimeout((signal) =>
            api.post<GeminiTokenResponse>(
              '/api/gemini-live-token',
              {
                purpose: 'meeting',
                gatewayVersion: 1,
                streams: 1,
                meetingSessionId,
                model: geminiModel,
                ...(opts.language && opts.language !== 'auto' ? { language: opts.language } : {}),
              },
              { signal },
            ),
          );
          if (terminated) throw createStoppedError();
          const gatewayUrl = geminiToken?.gatewayUrl ?? geminiToken?.websocketUrl;
          const gatewayToken =
            geminiToken?.token ?? geminiToken?.clientSecret ?? geminiToken?.gatewayToken;
          if (gatewayUrl && gatewayToken) {
            return {
              transport: 'gemini',
              gatewayUrl,
              gatewayToken,
              model: geminiToken.model || resolvedConfig.model || GEMINI_DEFAULT_MODEL,
              targetLanguage: geminiToken.targetLanguage ?? null,
              omitLanguage: Boolean(geminiToken.omitLanguage),
            };
          }
          if (opts.provider === 'gemini') {
            throw new Error('Gemini Live gateway token response incomplete');
          }
          geminiFallbackActive = true;
        } catch (error) {
          if (terminated) throw createStoppedError();
          if (shouldPropagateGeminiTokenError(error)) {
            throw transcriptionPolicyErrorFromApiError(error) ?? error;
          }
          if (isPermanentGeminiUnavailableError(error)) {
            geminiFallbackActive = true;
          }
        }
      }
    }
    if (terminated) throw createStoppedError();
    return fetchOpenAiCredentials();
  };

  // The leg whose message the reducer is handling, so a completed turn credits that leg.
  let eventLeg: WebSocketLike | null = null;
  // Our commits' turns as the meeting gets them, timed; the reducer keeps them untimed.
  const commitTurnTimings = new Map<string, RealtimeUtterance>();
  // Gemini turns the provider sent no speech offsets for, timed from the bytes sent instead.
  const estimatedTimingItemIds = new Set<string>();
  // One reducer per session — this is why utterances survive every leg swap.
  const reducer = createRealtimeEventReducer({
    ...callbacks,
    onUtterance: (utterance) => {
      const meta = eventLeg ? legMeta.get(eventLeg) : undefined;
      // Read before the accounting below moves the leg's transcribed mark past this turn.
      const timed = meta ? withCommitTurnTiming(utterance, meta) : utterance;
      const delivered = estimatedTimingItemIds.has(utterance.itemId)
        ? { ...timed, timingEstimated: true }
        : timed;
      if (meta) {
        // endMs is already on the capture clock: the leg offset was applied before the reducer.
        if (utterance.endMs !== null) {
          meta.transcribedUpToMs = Math.max(meta.transcribedUpToMs, utterance.endMs);
        } else if (meta.commitSentUpToMs !== null) {
          // Our own commit's turn has no VAD end; its text covers what the leg was sent first.
          meta.commitTurnDone = true;
        }
        applyCommitCredit(meta);
      }
      callbacks.onUtterance?.(delivered);
    },
    onTranscriptionFailed: (failure) => {
      const meta = eventLeg ? legMeta.get(eventLeg) : undefined;
      // A failed turn's audio never comes back as text. From its start when known (to its end,
      // else to what the leg was sent); otherwise everything past the last completed turn.
      if (failure.startMs !== null) {
        const endMs = failure.endMs ?? meta?.sentUpToMs ?? null;
        if (endMs !== null) addLegLoss(meta, failure.startMs, endMs);
      } else if (meta) {
        addLegLoss(meta, meta.transcribedUpToMs, meta.sentUpToMs);
      }
      if (meta) applyCommitCredit(meta);
      callbacks.onTranscriptionFailed?.(failure);
    },
  });

  // The commit turn's credit never reaches past a turn of the leg still pending, so a VAD turn
  // that never comes back keeps its audio uncredited.
  const applyCommitCredit = (meta: LegMeta): void => {
    if (!meta.commitTurnDone || meta.commitSentUpToMs === null) return;
    let creditMs = meta.commitSentUpToMs;
    for (const item of reducer.pendingItemTimings(legItemPrefix(meta.legIndex))) {
      if (item.startMs !== null) creditMs = Math.min(creditMs, item.startMs);
    }
    meta.transcribedUpToMs = Math.max(meta.transcribedUpToMs, creditMs);
  };

  // If the previous word ended before a gap, the next untimed turn can only start
  // where sending resumed. Use the turn's end to locate its segment even for late replies.
  const inferTurnStartMs = (meta: LegMeta, legEndMs: number): number =>
    Math.max(meta.transcribedUpToMs, meta.timeline.segmentStartMs(legEndMs));

  // Our own commit's turn has no VAD end and usually no start, and a turn without timing can't
  // be matched to the diarizer's speakers, so one Stop mid-speech left a whole meeting
  // unlabelled. Its audio is known all the same: what the leg was sent after its earlier turns,
  // up to the commit. Only the meeting's copy is timed; the accounting reads the reducer's.
  const withCommitTurnTiming = (utterance: RealtimeUtterance, meta: LegMeta): RealtimeUtterance => {
    if (utterance.endMs !== null || meta.commitSentUpToMs === null) return utterance;
    // The commit's mark rounds up; the turn never claims audio past what was captured.
    const endMs = Math.min(meta.commitSentUpToMs, bytesToMs(capturedBytes));
    // A turn our commit cut short keeps the start VAD gave it.
    let startMs = utterance.startMs;
    if (startMs === null) {
      startMs = inferTurnStartMs(meta, pcmBytesToMs(meta.sentBytes, sampleRate));
      // A VAD turn committed before ours may still be transcribing; its audio came first.
      for (const item of reducer.pendingItemTimings(legItemPrefix(meta.legIndex))) {
        if (item.endMs !== null) startMs = Math.max(startMs, item.endMs);
      }
    }
    const timed = {
      ...utterance,
      startMs: Math.min(startMs, endMs),
      endMs,
      timingEstimated: true,
    };
    commitTurnTimings.set(utterance.itemId, timed);
    return timed;
  };
  const pcmRing = new PcmRingBuffer(pcmTailCapBytes(sampleRate), sampleRate);
  const bytesToMs = (bytes: number): number => Math.floor(pcmBytesToMs(bytes, sampleRate));
  // Window ends round up, so a window never stops short of the audio it lost.
  const bytesToMsCeil = (bytes: number): number => Math.ceil(pcmBytesToMs(bytes, sampleRate));
  let capturedBytes = 0;
  // Bytes a failed send threw away; the ring counts its own evictions.
  let sendDroppedBytes = 0;
  // Capture-clock stretches lost outside the ring: failed sends, audio still buffered when the
  // session ended with no socket to take it, and audio a leg was sent but died before
  // transcribing. The ring records its own evictions. Only failed sends also count toward
  // droppedMs; the abandoned and dead-leg stretches don't, since that figure drives the
  // partial-recording alert and this audio is recovered from the file.
  let lostWindows: AudioWindow[] = [];
  // Merged as it grows, so a flaky stretch can't add an entry per flush tick.
  const addLostWindow = (startMs: number, endMs: number, audible: boolean): void => {
    if (endMs <= startMs) return;
    const window: AudioWindow = { startMs, endMs };
    if (audible) window.replayTail = true;
    lostWindows = mergeAudioWindows([...lostWindows, window]);
  };
  // The ring always holds the newest audio captured, back to back, so this is where it starts.
  const ringStartMs = (): number => bytesToMs(capturedBytes - pcmRing.byteLength);
  // Per-leg index + offset, keyed by socket so a replaced leg's late messages keep
  // their own leg's namespace/offset during a swap. `sentUpToMs` is the end of the last audio
  // handed to the socket, `transcribedUpToMs` the end of its latest completed turn (both on
  // the capture clock); `commitSentUpToMs` is `sentUpToMs` when our commit went out (null
  // before); `commitTurnDone` is set once that commit's turn came back; `ended` makes a leg's
  // loss count once.
  interface LegMeta {
    transport: 'openai' | 'gemini';
    legIndex: number;
    offsetMs: number;
    timeline: LegCaptureTimeline;
    sentUpToMs: number;
    transcribedUpToMs: number;
    recoverableThroughMs: number;
    commitSentUpToMs: number | null;
    commitTurnDone: boolean;
    ended: boolean;
    // Positions in the leg's own audio, in bytes: what was sent, the end of the last
    // audible chunk, the last gateway-threshold speech chunk, the server's
    // last known cut, and the end VAD gave for the open turn.
    sentBytes: number;
    audibleThroughBytes: number;
    gatewaySpeechFrameStartBytes: number;
    gatewaySpeechThroughBytes: number;
    gatewaySpeechRunBytes: number;
    committedThroughBytes: number;
    speechStoppedAtBytes: number | null;
    // Client-side silence suppression state (hangover + 300 ms onset pre-roll).
    silentRunMs: number;
    preRollChunks: Array<{ buf: Buffer; startMs: number }>;
    preRollBytes: number;
    // Raw (un-namespaced) completed server item_ids on this leg for context pruning.
    completedRawItemIds: string[];
    // Gemini gateway per-leg streaming & resampling state.
    resampleState: ResampleTo16kState;
    geminiTurnSeq: number;
    geminiOpenTurn: boolean;
    geminiTurnText: string;
    geminiInterimText: string;
    geminiSpeechStartMs: number | null;
    geminiSpeechEndMs: number | null;
    geminiCompletedSegments: string[];
    geminiStreamEndSent: boolean;
  }
  const legMeta = new WeakMap<WebSocketLike, LegMeta>();

  // Native sends can fail after send() returns, on either side of a reconnect.
  // Protect unconfirmed speech even when the next leg confirms a word close by.
  const addLegLoss = (meta: LegMeta | undefined, startMs: number, endMs: number): void => {
    const audible = !!meta && startMs < meta.recoverableThroughMs && endMs > meta.offsetMs;
    addLostWindow(startMs, endMs, audible);
  };

  // A leg that ends without a clean drain loses whatever it was sent past its last completed
  // turn: the server may have heard it, but no text for it will ever arrive.
  const recordLegLoss = (ws: WebSocketLike): void => {
    const meta = legMeta.get(ws);
    if (!meta || meta.ended) return;
    meta.ended = true;
    addLegLoss(meta, meta.transcribedUpToMs, meta.sentUpToMs);
    // Its pending turns are about to be forgotten; keep the audio of those whose timing is known.
    for (const item of reducer.pendingItemTimings(legItemPrefix(meta.legIndex))) {
      if (item.startMs === null) continue;
      addLegLoss(meta, item.startMs, item.endMs ?? meta.sentUpToMs);
    }
  };

  // A clean drain means every turn the leg was sent came back, so it lost nothing.
  const markLegDrained = (ws: WebSocketLike): void => {
    const meta = legMeta.get(ws);
    if (meta) meta.ended = true;
  };

  let currentWs: WebSocketLike | null = null;
  let cancelConnect: (() => void) | null = null;
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let rotationTimer: ReturnType<typeof setTimeout> | null = null;
  // At most one network poll or backoff is waiting for an update at a time.
  let onNetworkChange: ((returned: boolean) => void) | null = null;
  let networkWasOffline = false;
  // A retry notification or credential deadline alone says nothing about retention.
  // Keep audio after recording offline or obtaining a token, even if setup then fails.
  let onlineStartPending = !!opts.recordingUri;
  let networkSub: ReturnType<typeof Network.addNetworkStateListener> | null = null;
  // Legs in a row the server closed within SHORT_LEG_MS of opening.
  let consecutiveShortLegs = 0;
  let frameSub: { remove(): void } | null = null;
  let captureSub: { remove(): void } | null = null;
  let recordingFailedSub: { remove(): void } | null = null;
  // The native writer gave up on the meeting's file (`recording-failed`).
  let recordingFailed = false;
  let micStopPromise: Promise<void> | null = null;
  // Flips false on the first release so every exit path can call releaseLease safely.
  let leaseHeld = false;
  // Legs committed and waiting for their last turn; `sawReply` is set once the server
  // answered our commit (committed or commit_empty) on that leg. `openAtCommit` holds the
  // turns still being spoken when the commit went out.
  const drains = new Set<{
    ws: WebSocketLike;
    sawReply: boolean;
    openAtCommit: ReadonlySet<string>;
    finish: (clean: boolean) => void;
  }>();
  const drainPromises = new Set<Promise<void>>();
  let stopPromise: Promise<void> | null = null;

  let legIndex = 0;
  let legStartedAt = 0;
  let sessionStartedAt = 0; // drives the rotate-vs-reconnect age

  // terminated makes stop()/goTerminal idempotent and cancels in-flight swaps (stop sets it
  // before the last turn drains, so nothing reconnects or rotates meanwhile);
  // rotating/reconnecting serialize swaps.
  let terminated = false;
  let rotating = false;
  let reconnecting = false;
  let closeNotified = false;
  // The live stream gave up for good while the recording goes on to Stop.
  let streamEnded = false;

  const notifyClose = (): void => {
    if (closeNotified) return;
    closeNotified = true;
    callbacks.onClose?.();
  };

  // Per-frame audibility and energy sums computed once at enqueue so flush() avoids rescanning PCM bytes.
  const pendingChunkAudibility = new WeakMap<Buffer, PcmStats>();

  const enqueuePcm = (buf: Buffer, stats: PcmStats): void => {
    const startMs = bytesToMs(capturedBytes);
    capturedBytes += buf.length;
    const endMs = bytesToMsCeil(capturedBytes);
    if (callbacks.onAudioActivity && buf.length >= 2) {
      callbacks.onAudioActivity({ startMs, endMs, rms: stats.rms, peak: stats.peak });
    }
    pendingChunkAudibility.set(buf, stats);
    pcmRing.push(buf, startMs, !!opts.recordingUri && stats.audible);
  };

  // Audio left in the ring when the session ends never reaches a socket.
  const abandonRing = (): void => {
    if (pcmRing.byteLength === 0) return;
    addLostWindow(ringStartMs(), bytesToMsCeil(capturedBytes), pcmRing.hasAudibleAudio);
    pcmRing.drain();
  };

  const preRollMaxBytes = Math.ceil((SILENCE_GATE_PREROLL_MS * sampleRate * 2) / 1000);
  const frameMaxBytes = pcmFrameMaxBytes(sampleRate);
  const minReplyBytes = Math.ceil((GEMINI_MIN_REPLY_MS * sampleRate * 2) / 1000);

  const flush = (isReplay = false): void => {
    const ws = currentWs;
    if (!ws || ws.readyState !== WS_OPEN) return; // during an outage this no-ops; PCM keeps buffering
    const startMs = ringStartMs();
    const chunks = pcmRing.drain();
    if (chunks.length === 0) return;
    // Merge by bytes; base64 concatenation is only valid on 3-byte-aligned chunks.
    const merged = Buffer.concat(chunks);
    const meta = legMeta.get(ws);
    // Offsets count input bytes, including any silent pre-roll. A microphone frame can
    // straddle two sends, so remember the last speech position in each successful prefix.
    let chunkEnd = meta?.preRollBytes ?? 0;
    const splitReplay = chunkEnd + merged.length > frameMaxBytes;
    const gemini = meta?.transport === 'gemini';
    const useLiveRms = gemini && !isReplay && !splitReplay;
    const prefixes:
      | { audibleEnd: number; gatewayStart: number | null; gatewayEnd: number }[]
      | null = splitReplay ? [] : null;
    let lastAudibleEnd = 0;
    let lastGatewayStart: number | null = null;
    let lastGatewayEnd = 0;
    // Short adjacent frames can span two flushes. Silent pre-roll breaks the run.
    let gatewayRunStart = chunkEnd > 0 ? chunkEnd : -(meta?.gatewaySpeechRunBytes ?? 0);
    let totalSamples = 0;
    let totalSumSquares = 0;
    for (const chunk of chunks) {
      const stats = pendingChunkAudibility.get(chunk) ?? computePcmStats(chunk);
      const gatewaySpeech = gemini && stats.rms >= MEETING_MIC_SILENCE_RMS_THRESHOLD;
      const chunkStart = chunkEnd;
      chunkEnd += chunk.length;
      if (!gatewaySpeech) gatewayRunStart = chunkEnd;
      // A speech frame shorter than the click filter needs adjacent speech to qualify.
      while (prefixes && (prefixes.length + 1) * frameMaxBytes < chunkEnd) {
        const cut = (prefixes.length + 1) * frameMaxBytes;
        const gatewayStart = Math.min(chunkStart, cut - minReplyBytes);
        prefixes.push({
          audibleEnd: chunkStart < cut && stats.audible ? cut : lastAudibleEnd,
          gatewayStart:
            chunkStart < cut && gatewayStart >= gatewayRunStart ? gatewayStart : lastGatewayStart,
          gatewayEnd: chunkStart < cut && gatewaySpeech ? cut : lastGatewayEnd,
        });
      }
      if (stats.audible) lastAudibleEnd = chunkEnd;
      if (gatewaySpeech) {
        const gatewayStart = Math.min(chunkStart, chunkEnd - minReplyBytes);
        if (gatewayStart >= gatewayRunStart) lastGatewayStart = gatewayStart;
        lastGatewayEnd = chunkEnd;
      }
      if (useLiveRms) {
        totalSamples += stats.sampleCount;
        totalSumSquares += stats.sumSquares;
      }
    }
    // A live batch's RMS rejects clicks. Silent pre-roll and a reconnect backlog can
    // dilute genuine speech, so only the newly captured live frames contribute here.
    if (
      totalSamples > 0 &&
      Math.sqrt(totalSumSquares / totalSamples) < MEETING_MIC_SILENCE_RMS_THRESHOLD
    ) {
      lastGatewayEnd = 0;
    }
    if (meta) {
      if (lastAudibleEnd > 0) {
        meta.silentRunMs = 0;
      } else {
        meta.silentRunMs += pcmBytesToMs(merged.length, sampleRate);
        const hasOpenSpeech = gemini
          ? meta.geminiOpenTurn
          : reducer.openSpeechItemIds(legItemPrefix(meta.legIndex)).length > 0;
        if (!hasOpenSpeech && meta.silentRunMs > SILENCE_GATE_HANGOVER_MS) {
          // Retain a short rolling pre-roll so the next word's onset is never clipped.
          meta.preRollChunks.push({ buf: merged, startMs });
          meta.preRollBytes += merged.length;
          while (meta.preRollBytes > preRollMaxBytes && meta.preRollChunks.length > 1) {
            const dropped = meta.preRollChunks.shift();
            if (dropped) meta.preRollBytes -= dropped.buf.length;
          }
          return;
        }
      }
    }

    let payload = merged;
    let payloadStartMs = startMs;
    if (meta && meta.preRollChunks.length > 0) {
      payloadStartMs = meta.preRollChunks[0].startMs;
      payload = Buffer.concat([...meta.preRollChunks.map((entry) => entry.buf), merged]);
      meta.preRollChunks = [];
      meta.preRollBytes = 0;
    }

    const payloadStartBytes = meta?.sentBytes ?? 0;
    let frameIndex = 0;
    let remainingBytes = payload.length;
    try {
      // A reconnect's replay can be the whole ring, far more than one message should carry.
      for (const frame of splitPcm(payload, frameMaxBytes)) {
        if (gemini) {
          const outgoing = resamplePcm16To16k(frame, sampleRate, meta.resampleState);
          if (outgoing.length > 0) {
            ws.send(
              JSON.stringify({
                realtimeInput: {
                  audio: {
                    data: outgoing.toString('base64'),
                    mimeType: `audio/pcm;rate=${GEMINI_SAMPLE_RATE}`,
                  },
                },
              }),
            );
          }
        } else {
          ws.send(
            JSON.stringify({ type: 'input_audio_buffer.append', audio: frame.toString('base64') }),
          );
        }
        remainingBytes -= frame.length;
        if (meta) {
          if (meta.sentBytes === payloadStartBytes) {
            meta.timeline.record(pcmBytesToMs(payloadStartBytes, sampleRate), payloadStartMs);
          }
          meta.sentBytes += frame.length;
          meta.sentUpToMs = bytesToMsCeil(capturedBytes - remainingBytes);
          const prefix = prefixes?.[frameIndex++];
          const audibleEnd = prefix?.audibleEnd ?? lastAudibleEnd;
          const gatewayEnd = prefix?.gatewayEnd ?? lastGatewayEnd;
          if (audibleEnd) meta.audibleThroughBytes = payloadStartBytes + audibleEnd;
          if (audibleEnd && (opts.recordingUri || isReplay)) {
            meta.recoverableThroughMs = bytesToMsCeil(capturedBytes - payload.length + audibleEnd);
          }
          if (gemini && gatewayEnd) {
            const gatewayStart = prefix ? prefix.gatewayStart : lastGatewayStart;
            if (gatewayStart !== null) {
              meta.gatewaySpeechFrameStartBytes = payloadStartBytes + gatewayStart;
            }
            meta.gatewaySpeechThroughBytes = payloadStartBytes + gatewayEnd;
          }
        }
      }
      if (gemini) {
        meta.gatewaySpeechRunBytes =
          lastGatewayEnd === payload.length ? lastGatewayEnd - gatewayRunStart : 0;
      }
    } catch {
      // A sent prefix may still be transcribed. Only the unsent suffix needs backfill.
      const lostBytes = Math.min(remainingBytes, merged.length); // exclude silent pre-roll
      sendDroppedBytes += lostBytes;
      const lostSpeech = lastAudibleEnd > payload.length - remainingBytes;
      addLostWindow(
        bytesToMs(capturedBytes - lostBytes),
        bytesToMsCeil(capturedBytes),
        lostSpeech && (!!opts.recordingUri || isReplay || splitReplay),
      );
      if (gemini) {
        meta.gatewaySpeechRunBytes = 0;
        meta.resampleState = { remainder: Buffer.alloc(0), prevSample: null };
      }
    }
  };

  const closeWs = (ws: WebSocketLike | null): void => {
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // best-effort teardown
    }
  };

  // A reply alone isn't enough: a turn the server's VAD committed before ours may still be
  // mid-transcription when our commit comes back empty.
  const settleDrains = (): void => {
    if (reducer.pendingItemCount() > 0) return;
    for (const drain of drains) {
      if (drain.sawReply) drain.finish(true);
    }
  };

  const markDrainReply = (ws: WebSocketLike): void => {
    for (const drain of drains) {
      if (drain.ws === ws) drain.sawReply = true;
    }
  };

  // Server VAD commits a turn only after its speech_stopped. So a `committed` answers our
  // commit when VAD never started the item, or when the item was still being spoken as the
  // commit went out: the server may cut that turn short under the id it already announced.
  // A turn VAD had already stopped is its own commit, and ours is still to come.
  const markDrainReplyForCommitted = (ws: WebSocketLike, itemId: string | null): void => {
    const vadStarted = itemId !== null && reducer.isSpeechStarted(itemId);
    for (const drain of drains) {
      if (drain.ws !== ws) continue;
      if (!vadStarted || (itemId !== null && drain.openAtCommit.has(itemId))) {
        drain.sawReply = true;
      }
    }
  };

  // A closed leg never finishes its pending turns; left in place they would hold every
  // later drain to its full timeout.
  const forgetLegTurns = (ws: WebSocketLike): void => {
    const meta = legMeta.get(ws);
    if (meta) reducer.dropPendingItems(legItemPrefix(meta.legIndex));
  };

  // Settling still waits on every leg's turns (unchanged timing), but whether a retired leg
  // lost audio depends only on its own: another leg's turn in flight says nothing about it.
  const drainIsClean = (drain: { ws: WebSocketLike; sawReply: boolean }): boolean => {
    const meta = legMeta.get(drain.ws);
    if (!meta || !drain.sawReply) return false;
    return reducer.pendingItemCountWithPrefix(legItemPrefix(meta.legIndex)) === 0;
  };

  // Judged before the leg's turns are forgotten, or every closed leg would look clean.
  const finishDrainsFor = (ws: WebSocketLike): void => {
    for (const drain of drains) {
      if (drain.ws === ws) drain.finish(drainIsClean(drain));
    }
  };

  // Commit a leg's buffer and close it once its last turn is transcribed, the server closes
  // it, or STOP_FLUSH_TIMEOUT_MS passes. A leg that isn't open just closes.
  const finishLeg = (ws: WebSocketLike): Promise<void> => {
    if (ws.readyState !== WS_OPEN) {
      recordLegLoss(ws);
      closeWs(ws);
      return Promise.resolve();
    }
    const commitMeta = legMeta.get(ws);
    // Read before the send: replies can only arrive after it.
    const openAtCommit = new Set(
      commitMeta
        ? commitMeta.transport === 'gemini'
          ? commitMeta.geminiOpenTurn
            ? [namespaceItemId(commitMeta.legIndex, `g${commitMeta.geminiTurnSeq + 1}`)]
            : []
          : reducer.openSpeechItemIds(legItemPrefix(commitMeta.legIndex))
        : [],
    );
    const silentTailOnly =
      !!commitMeta &&
      (commitMeta.transport === 'gemini'
        ? !commitMeta.geminiOpenTurn &&
          !commitMeta.geminiTurnText.trim() &&
          !commitMeta.geminiInterimText.trim() &&
          commitMeta.audibleThroughBytes <= commitMeta.committedThroughBytes
        : commitMeta.sentBytes > commitMeta.committedThroughBytes &&
          commitMeta.audibleThroughBytes <= commitMeta.committedThroughBytes &&
          openAtCommit.size === 0);
    if (silentTailOnly && commitMeta) {
      commitMeta.commitSentUpToMs = commitMeta.sentUpToMs;
      commitMeta.commitTurnDone = true;
      applyCommitCredit(commitMeta);
      if (reducer.pendingItemCount() === 0) {
        markLegDrained(ws);
        closeWs(ws);
        forgetLegTurns(ws);
        return Promise.resolve();
      }
    } else {
      try {
        if (commitMeta?.transport === 'gemini') {
          commitMeta.geminiStreamEndSent = true;
          ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        } else {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        }
        if (commitMeta) commitMeta.commitSentUpToMs = commitMeta.sentUpToMs;
      } catch {
        recordLegLoss(ws);
        closeWs(ws);
        return Promise.resolve();
      }
    }
    const flushTimeoutMs =
      commitMeta?.transport === 'gemini' ? GEMINI_STOP_FLUSH_TIMEOUT_MS : STOP_FLUSH_TIMEOUT_MS;
    const promise = new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const drain = {
        ws,
        sawReply: silentTailOnly,
        openAtCommit,
        // `clean`: the reply came and none of this leg's own turns are still pending.
        finish: (clean: boolean): void => {
          if (!drains.delete(drain)) return;
          if (timer) clearTimeout(timer);
          if (clean) markLegDrained(ws);
          else recordLegLoss(ws);
          closeWs(ws);
          forgetLegTurns(ws);
          resolve();
          settleDrains();
        },
      };
      drains.add(drain);
      timer = setTimeout(() => drain.finish(drainIsClean(drain)), flushTimeoutMs);
    });
    drainPromises.add(promise);
    void promise.then(() => drainPromises.delete(promise));
    return promise;
  };

  const releaseLease = (): void => {
    if (!leaseHeld) return;
    leaseHeld = false;
    releaseCaptureLease('meeting-cloud');
  };

  const stopMic = (): void => {
    if (micStopPromise) return;
    frameSub?.remove();
    frameSub = null;
    captureSub?.remove();
    captureSub = null;
    recordingFailedSub?.remove();
    recordingFailedSub = null;
    // Release only once the native stop has settled: re-arming the keyboard's warm mic while
    // this teardown is still deactivating the audio session is the bug the lease prevents.
    let nativeStop: Promise<void>;
    try {
      nativeStop = Promise.resolve(LivePCMStreaming.stop()).then(() => undefined);
    } catch {
      nativeStop = Promise.resolve();
    }
    micStopPromise = nativeStop.catch(() => undefined).finally(releaseLease);
  };

  const clearTimers = (): void => {
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    if (rotationTimer) {
      clearTimeout(rotationTimer);
      rotationTimer = null;
    }
    stopWatchingNetwork();
    onNetworkChange?.(false);
    cancelCredentials?.(createStoppedError());
    cancelConnect?.();
  };

  // Mic + timers only, never the socket — a reconnectable close must not stop capture.
  const teardownCapture = (): void => {
    stopMic();
    clearTimers();
  };

  const emitGeminiFinalTurn = (ws: WebSocketLike, meta: LegMeta, text: string): void => {
    const trimmed = text.trim();
    const startOffset = meta.geminiSpeechStartMs;
    const endOffset = meta.geminiSpeechEndMs;
    meta.geminiTurnText = '';
    meta.geminiInterimText = '';
    meta.geminiSpeechStartMs = null;
    meta.geminiSpeechEndMs = null;
    meta.geminiOpenTurn = false;
    if (!trimmed) return;

    meta.geminiTurnSeq += 1;
    meta.geminiCompletedSegments.push(trimmed);
    if (meta.geminiCompletedSegments.length > MAX_GEMINI_COMPLETED_SEGMENTS) {
      meta.geminiCompletedSegments.shift();
    }
    const itemId = namespaceItemId(meta.legIndex, `g${meta.geminiTurnSeq}`);
    const hasEndOffset = typeof endOffset === 'number' && Number.isFinite(endOffset);
    const hasStartOffset = typeof startOffset === 'number' && Number.isFinite(startOffset);
    const resolvedEndOffset = hasEndOffset ? endOffset : pcmBytesToMs(meta.sentBytes, sampleRate);
    if (!hasStartOffset || !hasEndOffset) estimatedTimingItemIds.add(itemId);

    const captureStartMs = hasStartOffset
      ? Math.round(meta.timeline.toCaptureMs(Math.min(startOffset, resolvedEndOffset)))
      : inferTurnStartMs(meta, resolvedEndOffset);
    const captureEndMs = Math.max(
      captureStartMs,
      Math.round(meta.timeline.toCaptureMs(resolvedEndOffset, 'end')),
    );
    meta.committedThroughBytes = Math.max(
      meta.committedThroughBytes,
      Math.round((resolvedEndOffset * sampleRate * 2) / 1000),
    );

    eventLeg = ws;
    try {
      reducer.handleEvent({
        type: 'input_audio_buffer.speech_started',
        item_id: itemId,
        audio_start_ms: captureStartMs,
      });
      reducer.handleEvent({
        type: 'input_audio_buffer.speech_stopped',
        item_id: itemId,
        audio_end_ms: captureEndMs,
      });
      reducer.handleEvent({ type: 'input_audio_buffer.committed', item_id: itemId });
      reducer.handleEvent({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: itemId,
        transcript: trimmed,
      });
    } finally {
      eventLeg = null;
    }
  };

  const handleGeminiMessage = (ws: WebSocketLike, meta: LegMeta, raw: unknown): void => {
    callbacks.onDebug?.(raw);
    const msg = raw as {
      error?: { message?: string; code?: string };
      goAway?: unknown;
      serverContent?: {
        interimInputTranscription?: { text?: string };
        inputTranscription?: {
          text?: string;
          finished?: boolean;
          speechStartOffsetMs?: number;
          speechEndOffsetMs?: number;
        };
        turnComplete?: boolean;
        generationComplete?: boolean;
      };
    };
    if (msg.error) {
      callbacks.onError?.({ error: msg.error });
      return;
    }
    if (msg.goAway && ws === currentWs && !terminated && !rotating && !reconnecting) {
      rollLeg().catch(() => undefined);
      return;
    }
    const sc = msg.serverContent;
    if (!sc) return;

    if (typeof sc.interimInputTranscription?.text === 'string') {
      const interim = stripGeminiConfirmedPrefix(
        sc.interimInputTranscription.text,
        meta.geminiCompletedSegments,
      );
      if (interim) {
        meta.geminiOpenTurn = true;
        meta.geminiInterimText = interim;
        callbacks.onPartial?.(
          interim,
          namespaceItemId(meta.legIndex, `g${meta.geminiTurnSeq + 1}`),
        );
      } else {
        meta.geminiInterimText = '';
        if (!meta.geminiTurnText) {
          meta.geminiOpenTurn = false;
          callbacks.onPartial?.('', '');
        }
      }
    }

    if (sc.inputTranscription) {
      const { text, finished, speechStartOffsetMs, speechEndOffsetMs } = sc.inputTranscription;
      if (typeof speechStartOffsetMs === 'number' && Number.isFinite(speechStartOffsetMs)) {
        meta.geminiSpeechStartMs =
          meta.geminiSpeechStartMs === null
            ? speechStartOffsetMs
            : Math.min(meta.geminiSpeechStartMs, speechStartOffsetMs);
      }
      if (typeof speechEndOffsetMs === 'number' && Number.isFinite(speechEndOffsetMs)) {
        meta.geminiSpeechEndMs =
          meta.geminiSpeechEndMs === null
            ? speechEndOffsetMs
            : Math.max(meta.geminiSpeechEndMs, speechEndOffsetMs);
      }
      if (typeof text === 'string' && text) {
        meta.geminiOpenTurn = true;
        if (finished === false) {
          meta.geminiTurnText += text;
          meta.geminiInterimText = '';
          callbacks.onPartial?.(
            meta.geminiTurnText.trim(),
            namespaceItemId(meta.legIndex, `g${meta.geminiTurnSeq + 1}`),
          );
        } else {
          // Gateway emits finalized inputTranscription segments without a `finished` flag.
          const finalText = meta.geminiTurnText ? `${meta.geminiTurnText}${text}` : text;
          emitGeminiFinalTurn(ws, meta, finalText);
          callbacks.onPartial?.('', '');
        }
      } else if (finished && meta.geminiTurnText.trim()) {
        emitGeminiFinalTurn(ws, meta, meta.geminiTurnText);
        callbacks.onPartial?.('', '');
      }
    }

    if (sc.turnComplete || sc.generationComplete) {
      if (meta.geminiTurnText.trim()) {
        emitGeminiFinalTurn(ws, meta, meta.geminiTurnText);
        callbacks.onPartial?.('', '');
      }
      const hasDrainForWs = Array.from(drains).some((drain) => drain.ws === ws);
      const uncommittedGraceBytes = Math.round(
        (GEMINI_UNCOMMITTED_AUDIBLE_THRESHOLD_MS * sampleRate * 2) / 1000,
      );
      // Allow for a word ending partway through a mic frame. A whole speech frame
      // after a confirmed turn can be another reply, even inside the 500 ms grace.
      const hasUncommittedSpeech =
        (meta.committedThroughBytes > 0 &&
          meta.gatewaySpeechFrameStartBytes >= meta.committedThroughBytes) ||
        meta.gatewaySpeechThroughBytes > meta.committedThroughBytes + uncommittedGraceBytes;
      // Only promote interim text on terminal Stop/rotation, never a mid-meeting cutover.
      const settlingDrain = meta.geminiStreamEndSent && hasDrainForWs && !hasUncommittedSpeech;
      if (settlingDrain) {
        if (meta.geminiInterimText.trim()) {
          emitGeminiFinalTurn(ws, meta, meta.geminiInterimText);
        } else {
          meta.geminiOpenTurn = false;
          meta.geminiInterimText = '';
        }
        callbacks.onPartial?.('', '');
        markDrainReply(ws);
        settleDrains();
      } else if (!meta.geminiInterimText.trim()) {
        meta.geminiOpenTurn = false;
        callbacks.onPartial?.('', '');
      }
    }
  };

  const handleMessage = (ws: WebSocketLike, event: { data: string }): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    const realMeta = legMeta.get(ws);
    if (realMeta?.transport === 'gemini') {
      handleGeminiMessage(ws, realMeta, parsed);
      return;
    }
    const evt = parsed as {
      type?: string;
      item_id?: unknown;
      error?: { code?: string };
      audio_end_ms?: unknown;
    };
    if (evt.type === 'error' && evt.error?.code === 'item_delete_invalid_item_id') {
      return;
    }
    if (evt.type === 'error' && evt.error?.code === 'input_audio_buffer_commit_empty') {
      // Benign: our commit hit an already-drained buffer.
      markDrainReply(ws);
      settleDrains();
      return;
    }
    const rawItemId = typeof evt.item_id === 'string' ? evt.item_id : null;
    const legIdx = realMeta?.legIndex ?? 0;
    const rewritten = (
      realMeta ? applyLegTimeline(parsed as object, realMeta.timeline) : { ...(parsed as object) }
    ) as { item_id?: unknown };
    if (typeof rewritten.item_id === 'string') {
      rewritten.item_id = namespaceItemId(legIdx, rewritten.item_id);
    }
    eventLeg = ws;
    try {
      reducer.handleEvent(rewritten);
    } finally {
      eventLeg = null;
    }
    if (
      evt.type === 'conversation.item.input_audio_transcription.completed' &&
      rawItemId &&
      realMeta
    ) {
      realMeta.completedRawItemIds.push(rawItemId);
      while (realMeta.completedRawItemIds.length > MAX_RETAINED_CONVERSATION_ITEMS) {
        const oldId = realMeta.completedRawItemIds.shift();
        if (!oldId || ws.readyState !== WS_OPEN) continue;
        try {
          ws.send(JSON.stringify({ type: 'conversation.item.delete', item_id: oldId }));
        } catch {
          break;
        }
      }
    }
    if (
      evt.type === 'input_audio_buffer.speech_stopped' &&
      typeof evt.audio_end_ms === 'number' &&
      Number.isFinite(evt.audio_end_ms)
    ) {
      if (realMeta) {
        realMeta.speechStoppedAtBytes = Math.round((evt.audio_end_ms * sampleRate * 2) / 1000);
      }
    }
    // A VAD turn landing just after our commit must not settle the leg before our own turn
    // is transcribed.
    if (evt.type === 'input_audio_buffer.committed') {
      // The cut is where VAD ended the turn, not where the reply arrived: audio sent in
      // between is still uncommitted. A commit with no known end moves nothing.
      if (realMeta && realMeta.speechStoppedAtBytes !== null) {
        realMeta.committedThroughBytes = realMeta.speechStoppedAtBytes;
        realMeta.speechStoppedAtBytes = null;
      }
      markDrainReplyForCommitted(
        ws,
        typeof rewritten.item_id === 'string' ? rewritten.item_id : null,
      );
    }
    if (drains.size > 0) settleDrains();
  };

  // Opens one leg; resolves on open (or setupComplete for Gemini), rejects on pre-open close/error/timeout.
  // Does NOT tear down capture on close — a post-open close routes to handleLegClosed.
  const connectLeg = (creds: LegCredentials, meta: LegMeta): Promise<WebSocketLike> =>
    new Promise<WebSocketLike>((resolve, reject) => {
      const ws =
        creds.transport === 'gemini'
          ? wsFactory(creds.gatewayUrl, [GEMINI_GATEWAY_SUBPROTOCOL, `auth.${creds.gatewayToken}`])
          : wsFactory(OPENAI_REALTIME_WS_URL, [
              'realtime',
              `openai-insecure-api-key.${creds.clientSecret}`,
            ]);
      legMeta.set(ws, meta);
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const settle = (): void => {
        settled = true;
        clearTimeout(timer);
        cancelConnect = null;
      };
      cancelConnect = () => {
        settle();
        closeWs(ws);
        reject(createStoppedError());
      };
      timer = setTimeout(() => {
        if (settled) return;
        settle();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('Realtime WebSocket connect timeout'));
      }, CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        if (settled) return;
        if (creds.transport === 'gemini') {
          try {
            const customVocabulary = Array.isArray(effectiveKeyterms)
              ? effectiveKeyterms
                  .map((term) => String(term).trim())
                  .filter(Boolean)
                  .slice(0, 100)
              : [];
            const effectiveLanguage = creds.omitLanguage
              ? null
              : creds.targetLanguage ||
                (opts.language && opts.language !== 'auto' ? opts.language : null);
            const inputAudioTranscription: Record<string, unknown> = { mode: 'VERBATIM' };
            if (effectiveLanguage) inputAudioTranscription.languageCodes = [effectiveLanguage];
            if (customVocabulary.length > 0) {
              inputAudioTranscription.customVocabulary = customVocabulary;
            }
            const modelName = creds.model.startsWith('models/')
              ? creds.model
              : `models/${creds.model}`;
            ws.send(
              JSON.stringify({
                setup: {
                  model: modelName,
                  generationConfig: { responseModalities: ['TEXT'] },
                  inputAudioTranscription,
                },
              }),
            );
          } catch {
            settle();
            closeWs(ws);
            reject(new Error('Gemini gateway setup send failed'));
          }
          return;
        }
        settle();
        resolve(ws);
      };
      ws.onmessage = (e) => {
        // Ignore queued native messages after a drain or an abandoned connection attempt.
        if (meta.ended || ws.readyState !== WS_OPEN) return;
        if (!settled && creds.transport === 'gemini') {
          try {
            const msg = JSON.parse(e.data) as {
              setupComplete?: unknown;
              error?: { message?: string };
            };
            if (msg.error) {
              settle();
              closeWs(ws);
              reject(
                Object.assign(new Error(msg.error.message || 'Gemini gateway setup error'), {
                  permanentGeminiUnavailable: true,
                }),
              );
              return;
            }
            if (msg.setupComplete !== undefined) {
              settle();
              resolve(ws);
              return;
            }
          } catch {
            return;
          }
        }
        handleMessage(ws, e);
      };
      ws.onerror = () => {
        // A post-open error is always followed by onclose (which drives the reconnect/
        // terminal decision), so we don't surface it here as onError.
        if (settled) return;
        settle();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('Realtime WebSocket connection error'));
      };
      ws.onclose = (e) => {
        const code = (e as { code?: number } | undefined)?.code;
        if (!settled) {
          settle();
          reject(new Error(`Realtime WebSocket closed before open (code ${code ?? 'unknown'})`));
          return;
        }
        // The current leg dying ends it without a clean drain; a leg closing mid-drain is
        // judged by its own turns before they are forgotten.
        if (ws === currentWs) recordLegLoss(ws);
        finishDrainsFor(ws);
        // A leg the server closed has nothing more to deliver.
        forgetLegTurns(ws);
        settleDrains();
        void handleLegClosed(ws, code);
      };
    });

  // The offset is set when the leg is swapped in, once it is known which audio it gets first.
  const openLeg = async (creds: LegCredentials): Promise<WebSocketLike> => {
    if (terminated) throw createStoppedError();
    legIndex += 1;
    const createMeta = (transport: 'openai' | 'gemini', idx: number): LegMeta => ({
      transport,
      legIndex: idx,
      offsetMs: 0,
      timeline: new LegCaptureTimeline(0),
      sentUpToMs: 0,
      transcribedUpToMs: 0,
      recoverableThroughMs: 0,
      commitSentUpToMs: null,
      commitTurnDone: false,
      ended: false,
      sentBytes: 0,
      audibleThroughBytes: 0,
      gatewaySpeechFrameStartBytes: 0,
      gatewaySpeechThroughBytes: 0,
      gatewaySpeechRunBytes: 0,
      committedThroughBytes: 0,
      speechStoppedAtBytes: null,
      silentRunMs: 0,
      preRollChunks: [],
      preRollBytes: 0,
      completedRawItemIds: [],
      resampleState: { remainder: Buffer.alloc(0), prevSample: null },
      geminiTurnSeq: 0,
      geminiOpenTurn: false,
      geminiTurnText: '',
      geminiInterimText: '',
      geminiSpeechStartMs: null,
      geminiSpeechEndMs: null,
      geminiCompletedSegments: [],
      geminiStreamEndSent: false,
    });

    try {
      return await connectLeg(creds, createMeta(creds.transport, legIndex));
    } catch (error) {
      if (terminated) throw createStoppedError();
      if (creds.transport === 'gemini' && opts.provider !== 'gemini' && !geminiFallbackActive) {
        if (isPermanentGeminiUnavailableError(error)) {
          geminiFallbackActive = true;
        }
        const fallbackCreds = await fetchOpenAiCredentials();
        if (terminated) throw createStoppedError();
        legIndex += 1;
        return connectLeg(fallbackCreds, createMeta('openai', legIndex));
      }
      throw error;
    }
  };

  const scheduleRotation = (): void => {
    if (rotationTimer) clearTimeout(rotationTimer);
    rotationTimer = setTimeout(() => {
      void rollLeg();
    }, meetingRotationMs());
  };

  // Point the flush loop at a fresh, open leg and retire the previous one. On a
  // reconnect the previous leg is already dead so finishLeg just closes it; on a rotation
  // (or a rotation that fell back to reconnect while the old leg was live) it commits it
  // and closes it once its last turn is in. Always re-arm the rotation clock onto the new leg.
  const swapCurrentLeg = (ws: WebSocketLike): void => {
    const previous = currentWs;
    // The server's clock restarts at 0 with the first audio this leg receives: whatever the
    // ring still holds, which is the newest audio captured. Its offset is therefore that
    // audio's position in the capture, so timings stay on one clock across every leg.
    const meta = legMeta.get(ws);
    if (meta) {
      meta.offsetMs = bytesToMs(capturedBytes - pcmRing.byteLength);
      meta.timeline.reset(meta.offsetMs);
      // Nothing sent or transcribed yet: the leg's lost stretch, if any, starts at its offset.
      meta.sentUpToMs = meta.offsetMs;
      meta.transcribedUpToMs = meta.offsetMs;
    }
    currentWs = ws;
    legStartedAt = Date.now();
    flush(true);
    if (previous && previous !== ws) {
      void finishLeg(previous);
    }
    scheduleRotation();
    // Clear the pre-swap caption only after Stop can see both legs and the new timer.
    callbacks.onPartial?.('', '');
  };

  let connectedOnce = false;
  const markConnected = (): void => {
    if (connectedOnce) return;
    connectedOnce = true;
    callbacks.onConnected?.();
  };

  // A policy refusal ends capture. Only a refused online start discards the recording.
  const goTerminal = (error: unknown): void => {
    if (terminated) return;
    const endError = error instanceof Error ? error : new Error('Realtime session ended');
    // An org or app-version refusal forbids the recording itself. Any other refusal only ends the
    // live stream: the recording is the meeting, and what the stream misses is read from it. A
    // recording that has failed keeps nothing more, so capture then stops as well.
    const refusedByPolicy = transcriptionPolicyErrorFromApiError(error) !== undefined;
    if (!streamEnded && opts.recordingUri && !recordingFailed && !refusedByPolicy) {
      streamEnded = true;
      clearTimers();
      // A leg still live (a rotation that fell back to reconnecting) gets what it was owed and
      // finishes its last turn. From then on it is an outage that never ends: the ring records
      // what it evicts and Stop records what it still holds, so no captured second is missed.
      flush();
      const ws = currentWs;
      currentWs = null;
      if (ws) void finishLeg(ws);
      callbacks.onStreamEnded?.({ error: endError, capturing: true, refusedStart: false });
      return;
    }
    terminated = true;
    teardownCapture();
    const ws = currentWs;
    currentWs = null;
    // Rotation can be refused while the old leg is still streaming. Close without
    // sending more audio and account for any turn that will no longer come back.
    if (ws) {
      recordLegLoss(ws);
      forgetLegTurns(ws);
      ws.onmessage = null;
      closeWs(ws);
      settleDrains();
    }
    abandonRing();
    callbacks.onStreamEnded?.({
      error: endError,
      capturing: false,
      refusedStart: refusedByPolicy && onlineStartPending,
    });
    callbacks.onError?.({ error: { message: endError.message } });
    notifyClose();
  };

  const isOffline = (state: Network.NetworkState): boolean =>
    state.isConnected === false || state.isInternetReachable === false;

  // A path update can arrive while the same connection is still up. Only a return from
  // offline can interrupt the backoff, so server errors still get throttled.
  const watchNetworkReturn = (): void => {
    let sub: typeof networkSub;
    if (networkSub) return;
    try {
      sub = Network.addNetworkStateListener((state) => {
        if (networkSub !== sub) return;
        const offline = isOffline(state);
        if (!offline && !(state.isConnected && state.isInternetReachable)) return;
        const returned = networkWasOffline && !offline;
        networkWasOffline = offline;
        if (offline) onlineStartPending = false;
        onNetworkChange?.(returned);
      });
      networkSub = sub;
    } catch {
      // Native observation is optional. The timer still retries and polls connectivity.
    }
  };

  const stopWatchingNetwork = (): void => {
    const sub = networkSub;
    networkSub = null;
    try {
      sub?.remove();
    } catch {
      // A stale listener is ignored even if native cleanup fails.
    }
  };

  // Expo uses independent path monitors for events and reads. A newer event supersedes
  // a pending read, even if the latter takes seconds to report the old path.
  const pollNetwork = async (): Promise<void> => {
    const changed = new Promise<void>((resolve) => {
      onNetworkChange = () => {
        onNetworkChange = null;
        resolve();
      };
    });
    try {
      const state = await Promise.race([Network.getNetworkStateAsync(), changed]);
      if (state && onNetworkChange) networkWasOffline = isOffline(state);
    } finally {
      onNetworkChange = null;
    }
  };

  // An early wake only replaces the scheduled poll when the new path checks out.
  // Leave the original jittered deadline running if that read stalls or disagrees.
  const waitForReconnectBackoff = (delayMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      const finish = (confirmed: boolean): void => {
        clearTimeout(timer);
        onNetworkChange = null;
        resolve(confirmed);
      };
      const timer = setTimeout(() => finish(false), jitteredDelayMs(delayMs));
      let check = 0;
      const checkReturn = async (returned: boolean): Promise<void> => {
        if (terminated) return finish(false);
        if (!returned) return;
        const current = ++check;
        try {
          const state = await Network.getNetworkStateAsync();
          if (onNetworkChange !== checkReturn || current !== check || networkWasOffline) return;
          if (!isOffline(state)) finish(true);
        } catch {
          // The scheduled poll still runs.
        }
      };
      onNetworkChange = checkReturn;
    });

  // `first` is the session's first connect (a recorded meeting starts capture before any
  // socket): it only becomes an outage, for the callbacks, once an attempt has failed.
  const runReconnect = async (
    first = false,
    delayMs = 0,
    networkChecked = false,
  ): Promise<void> => {
    if (terminated || reconnecting || rotating) return;
    reconnecting = true;
    let announced = !first;
    const wait = async (ms: number): Promise<void> => {
      if (!terminated) networkChecked = await waitForReconnectBackoff(ms);
    };
    try {
      watchNetworkReturn();
      if (announced) callbacks.onReconnecting?.();
      if (delayMs > 0) await wait(delayMs);
      const ws = await withRetry(
        async () => {
          // Bail once stopped so a stop() mid-backoff can't keep opening sockets / fetching
          // tokens; a 4xx-shaped status makes the strategy give up immediately.
          if (terminated) throw createStoppedError();
          if (!networkChecked) await pollNetwork();
          networkChecked = false;
          if (terminated) throw createStoppedError();
          // Status-less error → retryable, so the loop waits for connectivity to return.
          if (networkWasOffline) {
            onlineStartPending = false;
            throw new Error('offline');
          }
          const creds = await fetchLegCredentials();
          onlineStartPending = false;
          if (terminated) throw createStoppedError();
          return openLeg(creds);
        },
        {
          maxRetries: RECONNECT_MAX_RETRIES,
          initialDelay: RECONNECT_INITIAL_DELAY_MS,
          maxDelay: RECONNECT_MAX_DELAY_MS,
          shouldRetry: (error) => !terminated && shouldRetryReconnect(error),
          wait,
          onRetry: () => {
            if (announced || terminated) return;
            announced = true;
            callbacks.onReconnecting?.();
          },
        },
      );
      stopWatchingNetwork();
      reconnecting = false;
      if (terminated) {
        closeWs(ws); // resolved after stop() — abandon it
        return;
      }
      swapCurrentLeg(ws);
      markConnected();
      if (announced) callbacks.onReconnected?.();
    } catch (error) {
      stopWatchingNetwork();
      reconnecting = false;
      if (terminated) return;
      goTerminal(error);
    }
  };

  const rollLeg = async (delayMs = 0): Promise<void> => {
    if (terminated || reconnecting || rotating) return;
    rotating = true;
    if (delayMs > 0) {
      watchNetworkReturn();
      await waitForReconnectBackoff(delayMs);
      if (terminated || networkWasOffline) {
        rotating = false;
        return runReconnect();
      }
    }
    stopWatchingNetwork();
    try {
      const creds = await fetchLegCredentials();
      const newWs = await openLeg(creds);
      rotating = false;
      if (terminated) {
        closeWs(newWs);
        return;
      }
      swapCurrentLeg(newWs);
    } catch (error) {
      rotating = false;
      if (terminated) return;
      if (transcriptionPolicyErrorFromApiError(error) || isMeetingLimitError(error)) {
        return goTerminal(error);
      }
      // Keep using the old leg, if still live, while a reconnect tries again.
      return runReconnect();
    }
  };

  const handleLegClosed = async (ws: WebSocketLike, code: number | undefined): Promise<void> => {
    if (ws !== currentWs || terminated || rotating || reconnecting) return;
    const sessionAgeMs = Date.now() - sessionStartedAt;
    const legAgeMs = Date.now() - legStartedAt;
    // Observe before sampling, and serialize this poll with any scheduled rotation.
    reconnecting = true;
    watchNetworkReturn();
    let networkChecked = false;
    try {
      await pollNetwork();
      networkChecked = true;
    } catch {
      // Can't sample the network — assume connected; runReconnect re-gates.
      networkWasOffline = false;
    }
    reconnecting = false;
    if (ws !== currentWs || terminated) return;
    consecutiveShortLegs = legAgeMs < SHORT_LEG_MS ? consecutiveShortLegs + 1 : 0;
    const decision = classifyClose(code, !networkWasOffline, sessionAgeMs);
    const delayMs = shortLegBackoffMs(consecutiveShortLegs);
    if (decision === 'terminal') {
      goTerminal(new Error(`Realtime WebSocket closed (code ${code ?? 'unknown'})`));
    } else if (decision === 'rotate' && !networkWasOffline) {
      return rollLeg(delayMs);
    } else {
      return runReconnect(false, delayMs, networkChecked);
    }
  };

  const finishSession = async (): Promise<void> => {
    if (!terminated) {
      terminated = true;
      // Stop capture first, then commit the last audio or account for it if disconnected.
      teardownCapture();
      flush();
      abandonRing();
      const ws = currentWs;
      currentWs = null;
      if (ws) void finishLeg(ws);
    }
    // After a terminal failure, older legs can still return text or time out and report loss.
    await Promise.all([micStopPromise, ...drainPromises]);
  };

  const stop = (): Promise<void> => {
    if (!stopPromise) stopPromise = finishSession();
    return stopPromise;
  };

  const startCapture = async (): Promise<void> => {
    frameSub = addPcmFrameListener((frame: PcmFrame) => {
      const buf = Buffer.from(frame.audio, 'base64');
      enqueuePcm(buf, pcmStatsFromFrame(frame, buf.length) ?? computePcmStats(buf));
    });
    captureSub = addCaptureStateListener((event) => {
      callbacks.onCaptureState?.({ capturing: event.state === 'capturing', reason: event.reason });
    });
    // Before start: a file that can't be opened is reported before start resolves.
    recordingFailedSub = addRecordingFailedListener(() => {
      recordingFailed = true;
      // With the live stream already gone, nothing more of the meeting would be kept.
      if (streamEnded) goTerminal(new Error('The recording could not be saved'));
    });
    await acquireCaptureLease('meeting-cloud');
    leaseHeld = true;
    try {
      await LivePCMStreaming.start(
        sampleRate,
        opts.recordingUri ? { recordingUri: opts.recordingUri } : undefined,
      );
    } catch (error) {
      frameSub?.remove();
      frameSub = null;
      captureSub?.remove();
      captureSub = null;
      recordingFailedSub?.remove();
      recordingFailedSub = null;
      releaseLease();
      throw error;
    }
    sessionStartedAt = Date.now();
    flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
  };

  if (opts.recordingUri) {
    // A recorded meeting must not depend on the network to start: the file takes the audio
    // from the first frame, and a token or socket that can't be had yet is the first outage.
    // The session is returned at once so a Stop before any socket still finds it; whatever
    // was captured by then is a dropped window the recording covers.
    await startCapture();
    runReconnect(true);
  } else {
    const firstCreds = await fetchLegCredentials();

    // Start capture before opening the socket so speech during connect is buffered and
    // flushed on open. If the mic fails, abort before any socket exists.
    await startCapture();

    try {
      currentWs = await openLeg(firstCreds);
    } catch (error) {
      teardownCapture();
      throw error;
    }

    legStartedAt = Date.now();
    flush(true); // drain the cold-start buffer
    scheduleRotation();
    markConnected();
  }

  return {
    stop,
    utterances: () =>
      reducer.utterances().map((u) => {
        const timed = commitTurnTimings.get(u.itemId) ?? u;
        return estimatedTimingItemIds.has(u.itemId) ? { ...timed, timingEstimated: true } : timed;
      }),
    capturedMs: () => bytesToMs(capturedBytes),
    droppedMs: () => bytesToMs(pcmRing.droppedBytes + sendDroppedBytes),
    droppedWindows: () => mergeAudioWindows([...pcmRing.droppedWindows, ...lostWindows]),
  };
}
