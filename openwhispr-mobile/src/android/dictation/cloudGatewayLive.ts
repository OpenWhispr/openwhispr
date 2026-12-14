import { Buffer } from 'buffer';

/**
 * One OpenWhispr Cloud dictation take streamed over the regional WebSocket gateway
 * (`openwhispr.gemini.v1` at `wss://.../v1/gemini/live`): audio goes in while the bubble records,
 * and Stop sends `audioStreamEnd` and collects the final transcript (plus optional inline Gemma
 * cleanup when the gateway advertises it). Any result short of a clean transcript returns
 * `{ ok: false }` so the saved `.wav` recording falls back to `POST /api/transcribe`.
 */

export const GATEWAY_PROTOCOL = 'openwhispr.gemini.v1';
export const DEFAULT_GATEWAY_MODEL = 'gemini-3.5-transcribe-live';
export const LIVE_SAMPLE_RATE = 16000;
const BYTES_PER_MS = (LIVE_SAMPLE_RATE * 2) / 1000;

/** After Stop: how long the gateway socket may still take to finish setupComplete. */
export const READY_WAIT_MS = 5000;
/**
 * After `audioStreamEnd`: matches desktop's `GATEWAY_DISCONNECT_TIMEOUT_MS` (7.5 s) so regional
 * gateways routing a language to micro-batched `MAI-Transcribe-2.5` or `gpt-transcribe` have time
 * to finalize.
 */
export const GATEWAY_FINAL_WAIT_MS = 7500;
/** Budget for optional inline gateway Gemma cleanup after `generationComplete`. */
export const GATEWAY_CLEANUP_WAIT_MS = 6500;
/**
 * When a turn already completed on trailing silence before Stop and 1-2 chunks of tap/breath noise
 * reopened `turnEnded` without producing any new speech partial, stop waiting early instead of
 * stalling for the full 7.5 s ceiling.
 */
export const REOPENED_SILENT_TURN_WAIT_MS = 450;
/** When the meter heard zero voice and no partial arrived on a partial-capable backend, probe briefly instead of stalling 7.5 s. */
export const SILENT_TAKE_WAIT_MS = 600;
/** Mid-stream voice with zero partials back on a partial-capable backend means a stalled session. */
export const STALL_SPEECH_MS = 8000;
/** Unconfirmed speech still left after finalization timeout on a partial-capable backend. */
export const MISSED_SPEECH_MS = 300;
/** Audio buffered before `setupComplete`; a handshake slower than 15 s falls back to batch WAV. */
export const MAX_HELD_MS = 15000;

const GATEWAY_TOKEN_PATTERN = /^(?:z1\.)?[A-Za-z0-9._-]{16,4096}$/;

export type LiveFailure =
  | 'invalid_gateway'
  | 'refused'
  | 'not_ready'
  | 'lost'
  | 'stalled'
  | 'empty';

export type CloudGatewayLiveResult =
  | {
      ok: true;
      rawText: string;
      cleanedText?: string;
      cleanupModel?: string;
      cleanupMs?: number;
      asrFinalMs: number;
      model: string;
      backend?: string;
      partialKept: boolean;
    }
  | { ok: false; why: LiveFailure };

export interface CloudGatewayLiveStats {
  audioMs: number;
  turns: number;
  ready: boolean;
  interims: number;
  unheardMs: number;
  turnEnded: boolean;
  messages: number;
  messagesAfterEnd: number;
  inlineCleanup: 'complete' | 'fallback' | 'skipped' | 'none';
}

export interface CloudGatewayLiveSession {
  /** One chunk of base64 PCM16, 16 kHz mono, and whether the bubble's meter heard a voice in it. */
  send(audio: string, voiced: boolean): void;
  /** Ends the audio stream and waits for the finalized transcript (and inline cleanup if enabled). */
  finish(): Promise<CloudGatewayLiveResult>;
  cancel(): void;
  stats(): CloudGatewayLiveStats;
}

export interface WebSocketLike {
  binaryType?: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface CloudGatewayLiveOptions {
  gatewayUrl: string;
  token: string;
  model?: string;
  routedBackend?: string;
  /** False when the gateway routes the spoken language to a micro-batch backend (`MAI-2.5`, `gpt-transcribe`). */
  supportsLivePartials?: boolean;
  language?: string;
  targetLanguage?: string | null;
  omitLanguage?: boolean;
  terms?: string[];
  expectCleanup?: boolean;
  createSocket?: (url: string, protocols: string[]) => WebSocketLike;
}

interface GatewayCleanupPayload {
  status?: 'complete' | 'fallback' | 'skipped';
  text?: string;
  model?: string;
  processingMs?: number;
}

interface ServerMessage {
  setupComplete?: unknown;
  error?: { message?: string; code?: string };
  serverContent?: {
    interimInputTranscription?: { text?: string };
    inputTranscription?: { text?: string; finished?: boolean };
    generationComplete?: boolean;
    turnComplete?: boolean;
    asrMetadata?: { backend?: string; model?: string };
    cleanup?: GatewayCleanupPayload;
  };
}

export function isAllowedGatewayUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  if (isLoopback) {
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
  }
  if (parsed.protocol !== 'wss:') return false;
  return (
    host.endsWith('.gizmovoice.ai') ||
    host.endsWith('.openwhispr.com') ||
    (host.startsWith('openwhispr-gemini-stt-') && host.endsWith('.run.app'))
  );
}

export function resolveGatewaySetupModel(candidate?: string): string {
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed.startsWith('gemini-') && /-live(?:-\d+)?$/i.test(trimmed)) {
      return trimmed;
    }
  }
  return DEFAULT_GATEWAY_MODEL;
}

function decodeFrame(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8');
  return '';
}

/** Strips already-finalized segments when the gateway partial repeats earlier turns as a prefix. */
export function stripConfirmedPrefix(partial: string, finals: readonly string[]): string {
  let text = partial;
  for (const segment of finals) {
    const rest = text.trimStart();
    if (!rest.startsWith(segment)) break;
    const after = rest.slice(segment.length);
    if (after.length > 0 && /^[\p{L}\p{N}]/u.test(after) && /[\p{L}\p{N}]$/u.test(segment)) {
      break;
    }
    text = after;
  }
  return text.trim();
}

export function openCloudGatewayDictation(
  options: CloudGatewayLiveOptions,
): CloudGatewayLiveSession {
  const supportsPartials = options.supportsLivePartials !== false;
  const expectCleanup = options.expectCleanup === true;
  const create =
    options.createSocket ??
    ((url: string, protocols: string[]) =>
      new WebSocket(url, protocols) as unknown as WebSocketLike);

  if (!isAllowedGatewayUrl(options.gatewayUrl) || !GATEWAY_TOKEN_PATTERN.test(options.token)) {
    return {
      send: () => undefined,
      finish: async () => ({ ok: false, why: 'invalid_gateway' }),
      cancel: () => undefined,
      stats: () => ({
        audioMs: 0,
        turns: 0,
        ready: false,
        interims: 0,
        unheardMs: 0,
        turnEnded: false,
        messages: 0,
        messagesAfterEnd: 0,
        inlineCleanup: 'none',
      }),
    };
  }

  const socket = create(options.gatewayUrl, [GATEWAY_PROTOCOL, `auth.${options.token}`]);
  socket.binaryType = 'arraybuffer';

  const held: { audio: string; voiced: boolean }[] = [];
  let heldMs = 0;
  let ready = false;
  let failure: LiveFailure | null = null;
  let finishing = false;
  let hasCompletedTurn = false;
  let turnEnded = false;
  let reopenedWithoutPartial = false;
  let reopenedLoudChunks = 0;
  let untranscribedSpeechMs = 0;
  let voicedAudioMs = 0;
  let audioMs = 0;
  const finals: string[] = [];
  let partial = '';
  let interims = 0;
  let messages = 0;
  let messagesAfterEnd = 0;
  let audioStreamEndSentAt: number | null = null;
  let asrFinalMs: number | null = null;
  let asrModel = options.model?.trim() || DEFAULT_GATEWAY_MODEL;
  let asrBackend = options.routedBackend;
  let cleanupPayload: GatewayCleanupPayload | null = null;
  let sawPartialSinceProbe = false;
  let wake: (() => void) | null = null;
  const notify = () => wake?.();

  const close = () => {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close(1000);
    } catch {
      // Already closed.
    }
  };

  const fail = (why: LiveFailure) => {
    failure ??= why;
    notify();
  };

  const sendAudio = (audio: string) =>
    socket.send(
      JSON.stringify({
        realtimeInput: { audio: { data: audio, mimeType: `audio/pcm;rate=${LIVE_SAMPLE_RATE}` } },
      }),
    );

  const transmit = ({ audio, voiced }: { audio: string; voiced: boolean }) => {
    const ms = Buffer.byteLength(audio, 'base64') / BYTES_PER_MS;
    if (ms <= 0) return;
    sendAudio(audio);
    audioMs += ms;
    if (!voiced) return;
    voicedAudioMs += ms;
    if (turnEnded) {
      turnEnded = false;
      reopenedLoudChunks = 1;
      reopenedWithoutPartial = hasCompletedTurn && !partial;
    } else if (reopenedWithoutPartial) {
      reopenedLoudChunks += 1;
      if (reopenedLoudChunks >= 3) {
        reopenedWithoutPartial = false;
      }
    }
    untranscribedSpeechMs += ms;
    if (supportsPartials && untranscribedSpeechMs >= STALL_SPEECH_MS) {
      fail('stalled');
    }
  };

  socket.onopen = () => {
    const transcription: Record<string, unknown> = { mode: 'VERBATIM' };
    const effectiveLanguage = options.omitLanguage
      ? null
      : (options.targetLanguage ??
        (options.language && options.language !== 'auto' ? options.language : null));
    if (effectiveLanguage) {
      transcription.languageCodes = [effectiveLanguage];
    }
    if (options.terms?.length) {
      transcription.customVocabulary = options.terms.slice(0, 100);
    }
    socket.send(
      JSON.stringify({
        setup: {
          model: `models/${resolveGatewaySetupModel(options.model)}`,
          generationConfig: { responseModalities: ['TEXT'] },
          inputAudioTranscription: transcription,
        },
      }),
    );
  };

  socket.onmessage = (event) => {
    let message: ServerMessage;
    try {
      message = JSON.parse(decodeFrame(event.data)) as ServerMessage;
    } catch {
      return;
    }
    messages += 1;
    if (audioStreamEndSentAt !== null) messagesAfterEnd += 1;

    if (message.error) {
      fail(ready ? 'lost' : 'refused');
      return;
    }

    if (message.setupComplete && !ready && !failure) {
      ready = true;
      held.splice(0).forEach(transmit);
      heldMs = 0;
      notify();
    }

    const content = message.serverContent;
    if (!content) return;

    if (content.asrMetadata?.model?.trim()) {
      asrModel = content.asrMetadata.model.trim();
    }
    if (content.asrMetadata?.backend?.trim()) {
      asrBackend = content.asrMetadata.backend.trim();
    }

    const interim = content.interimInputTranscription?.text;
    if (interim) {
      interims += 1;
      partial = interim;
      turnEnded = false;
      reopenedWithoutPartial = false;
      reopenedLoudChunks = 0;
      untranscribedSpeechMs = 0;
      sawPartialSinceProbe = true;
      notify();
    }

    if (content.inputTranscription) {
      const text = content.inputTranscription.text;
      if (content.inputTranscription.finished === false) {
        if (text) {
          interims += 1;
          partial += text;
          turnEnded = false;
          reopenedWithoutPartial = false;
          reopenedLoudChunks = 0;
          untranscribedSpeechMs = 0;
          sawPartialSinceProbe = true;
          notify();
        }
      } else if (text?.trim()) {
        finals.push(text.trim());
        partial = '';
        reopenedWithoutPartial = false;
        reopenedLoudChunks = 0;
        untranscribedSpeechMs = 0;
        notify();
      }
    }

    if (content.cleanup && typeof content.cleanup === 'object') {
      if (audioStreamEndSentAt !== null && asrFinalMs === null) {
        const cleanupMs = Number.isFinite(content.cleanup.processingMs)
          ? Math.max(0, content.cleanup.processingMs!)
          : 0;
        asrFinalMs = Math.max(0, Date.now() - audioStreamEndSentAt - cleanupMs);
      }
      cleanupPayload = content.cleanup;
      hasCompletedTurn = true;
      turnEnded = true;
      reopenedWithoutPartial = false;
      reopenedLoudChunks = 0;
      untranscribedSpeechMs = 0;
      notify();
    }

    if (content.generationComplete || content.turnComplete) {
      if (audioStreamEndSentAt !== null && asrFinalMs === null) {
        asrFinalMs = Math.max(0, Date.now() - audioStreamEndSentAt);
      }
      hasCompletedTurn = true;
      turnEnded = true;
      reopenedWithoutPartial = false;
      reopenedLoudChunks = 0;
      untranscribedSpeechMs = 0;
      notify();
    }
  };

  socket.onerror = () => fail(ready ? 'lost' : 'not_ready');
  socket.onclose = (event) => {
    const code = event?.code;
    if (!ready) {
      fail(code === 1007 || code === 1008 ? 'refused' : 'not_ready');
      return;
    }
    if (finishing && turnEnded) {
      notify();
      return;
    }
    fail('lost');
  };

  const waitFor = async (done: () => boolean, budgetMs: number) => {
    const deadline = Date.now() + budgetMs;
    while (!done() && !failure && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(resolve, remaining);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
    }
  };

  return {
    send(audio, voiced) {
      if (failure || finishing) return;
      if (ready) {
        transmit({ audio, voiced });
        return;
      }
      held.push({ audio, voiced });
      heldMs += Buffer.byteLength(audio, 'base64') / BYTES_PER_MS;
      if (heldMs > MAX_HELD_MS) fail('not_ready');
    },
    async finish() {
      finishing = true;
      try {
        await waitFor(() => ready, READY_WAIT_MS);
        if (!failure && !ready) failure = 'not_ready';
        if (failure) return { ok: false, why: failure };
        if (audioMs <= 0) return { ok: false, why: 'empty' };

        const alreadySettled = turnEnded && !partial;
        audioStreamEndSentAt = Date.now();
        if (alreadySettled) {
          asrFinalMs = 0;
        }
        socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));

        if (!turnEnded) {
          if (supportsPartials && voicedAudioMs === 0 && !partial && finals.length === 0) {
            sawPartialSinceProbe = false;
            await waitFor(
              () => turnEnded || sawPartialSinceProbe || finals.length > 0,
              Math.min(SILENT_TAKE_WAIT_MS, GATEWAY_FINAL_WAIT_MS),
            );
            if (!turnEnded && (sawPartialSinceProbe || finals.length > 0)) {
              const elapsed = Date.now() - audioStreamEndSentAt;
              await waitFor(() => turnEnded, Math.max(0, GATEWAY_FINAL_WAIT_MS - elapsed));
            }
          } else if (reopenedWithoutPartial && !partial && reopenedLoudChunks < 3) {
            sawPartialSinceProbe = false;
            await waitFor(
              () => turnEnded || sawPartialSinceProbe,
              Math.min(REOPENED_SILENT_TURN_WAIT_MS, GATEWAY_FINAL_WAIT_MS),
            );
            if (!turnEnded && sawPartialSinceProbe) {
              const elapsed = Date.now() - audioStreamEndSentAt;
              await waitFor(() => turnEnded, Math.max(0, GATEWAY_FINAL_WAIT_MS - elapsed));
            } else if (!turnEnded && !sawPartialSinceProbe) {
              turnEnded = true;
              untranscribedSpeechMs = 0;
            }
          } else {
            await waitFor(() => turnEnded, GATEWAY_FINAL_WAIT_MS);
          }
        }

        if (failure) return { ok: false, why: failure };
        if (!turnEnded && supportsPartials && untranscribedSpeechMs >= MISSED_SPEECH_MS) {
          return { ok: false, why: 'stalled' };
        }
        if (!turnEnded && !supportsPartials && finals.length === 0) {
          return { ok: false, why: 'stalled' };
        }

        const openTail = stripConfirmedPrefix(partial, finals);
        const rawText = [...finals, openTail].filter(Boolean).join(' ').trim();
        if (!rawText) return { ok: false, why: 'empty' };

        if (expectCleanup && !cleanupPayload) {
          await waitFor(() => cleanupPayload !== null, GATEWAY_CLEANUP_WAIT_MS);
        }

        const finalWaitMs =
          asrFinalMs ??
          (audioStreamEndSentAt !== null ? Math.max(0, Date.now() - audioStreamEndSentAt) : 0);

        const inlineCleaned =
          cleanupPayload?.status === 'complete' && typeof cleanupPayload.text === 'string'
            ? cleanupPayload.text.trim() || rawText
            : undefined;

        return {
          ok: true,
          rawText,
          ...(inlineCleaned !== undefined
            ? {
                cleanedText: inlineCleaned,
                cleanupModel: cleanupPayload?.model,
                cleanupMs: cleanupPayload?.processingMs,
              }
            : {}),
          asrFinalMs: finalWaitMs,
          model: asrModel,
          backend: asrBackend,
          partialKept: Boolean(openTail),
        };
      } finally {
        close();
      }
    },
    cancel() {
      finishing = true;
      fail('lost');
      close();
    },
    stats: () => ({
      audioMs: Math.round(audioMs),
      turns: finals.length,
      ready,
      interims,
      unheardMs: Math.round(untranscribedSpeechMs),
      turnEnded,
      messages,
      messagesAfterEnd,
      inlineCleanup: cleanupPayload?.status ?? 'none',
    }),
  };
}
