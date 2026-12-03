import { Buffer } from 'buffer';
import type { WebSocketLike } from '@/android/transcription/createRealtimeMeetingWs';

export interface LiveEmit {
  /** The caption so far for the turn in progress (replaces the last one). */
  partial(text: string): void;
  /**
   * A finished turn, with its start and end in ms from the leg's first audio, and the provider's
   * speaker for it when the provider labels speakers.
   */
  final(text: string, startMs: number | null, endMs: number | null, speaker?: string | null): void;
  error(message: string): void;
  /** The provider has answered the transport's commit: everything said so far is final. */
  committed(): void;
  /** The provider accepted the `setup` message: audio can flow now. */
  ready(): void;
  /** How much audio this socket has sent, in ms, for a provider that sends no timings. */
  audioMs(): number;
}

export interface LiveAdapterOptions {
  url: string;
  protocols?: string[];
  /** Sent while the socket is open, so a quiet meeting isn't closed for inactivity. */
  keepAlive?: { everyMs: number; message: string };
  /** Sent for the transport's commit: finish the turn in progress now. */
  commit?: string;
  /** Sent before closing, so the provider ends the stream cleanly. */
  close?: string;
  /** Sent first; the socket reads as connecting until `translate` calls `emit.ready()`. */
  setup?: string;
  /** The message for one PCM chunk, for a provider that takes JSON rather than binary frames. */
  audio?: (base64: string) => string;
  /** PCM rate, for `emit.audioMs()`. */
  sampleRate?: number;
  /** Close codes that mean the key is refused: reported as 1008, which ends the meeting. */
  refusedCloseCodes?: number[];
  translate(message: unknown, emit: LiveEmit): void;
}

type InnerSocket = {
  readyState: number;
  binaryType?: string;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event: { code?: number }) => void) | null;
};

const CONNECTING = 0;
const OPEN = 1;
// The close code the meeting transport treats as final rather than reconnecting.
const REFUSED = 1008;
// A provider that never answers a commit (nothing left to finish) still lets the meeting stop.
const COMMIT_ANSWER_MS = 3000;

function base64Bytes(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

/**
 * Wraps a provider's live transcription socket (Deepgram, AssemblyAI) as the OpenAI Realtime
 * socket the meeting transport drives: audio appends become binary PCM frames, a commit becomes
 * the provider's "finish this turn", and the provider's results come back as Realtime events.
 * The transport's leg swaps, reconnects and capture all work unchanged.
 */
export function liveAdapter(
  options: LiveAdapterOptions,
  createSocket: (url: string, protocols?: string[]) => InnerSocket = (url, protocols) =>
    new WebSocket(url, protocols) as unknown as InnerSocket,
): WebSocketLike {
  const inner = createSocket(options.url, options.protocols);
  // Gemini sends its JSON in binary frames; read them as bytes rather than a Blob.
  inner.binaryType = 'arraybuffer';
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  let turn = 0;
  let partialId: string | null = null;
  let commitTimer: ReturnType<typeof setTimeout> | null = null;
  let ready = !options.setup;
  let sentBytes = 0;

  const adapter: WebSocketLike = {
    get readyState() {
      return inner.readyState === OPEN && !ready ? CONNECTING : inner.readyState;
    },
    send(data: string) {
      if (inner.readyState !== OPEN || !ready) return;
      const event = JSON.parse(data) as { type?: string; audio?: string; session?: unknown };
      if (event.type === 'input_audio_buffer.append' && event.audio) {
        const bytes = base64Bytes(event.audio);
        sentBytes += bytes.byteLength;
        inner.send(options.audio ? options.audio(event.audio) : bytes);
      } else if (event.type === 'input_audio_buffer.commit') {
        if (options.commit) inner.send(options.commit);
        // Answered when the provider's last words arrive, or after a short wait.
        if (commitTimer) clearTimeout(commitTimer);
        commitTimer = setTimeout(emit.committed, COMMIT_ANSWER_MS);
      } else if (event.type === 'session.update' || event.type === 'transcription_session.update')
        // Before its final commit the transport turns OpenAI's turn detection off and waits to
        // hear it was. These providers have no such setting: say it was, so Stop can finish.
        setTimeout(() => deliver({ type: `${event.type}d`, session: event.session }), 0);
    },
    close(code?: number, reason?: string) {
      if (commitTimer) clearTimeout(commitTimer);
      commitTimer = null;
      if (keepAlive) clearInterval(keepAlive);
      keepAlive = null;
      if (inner.readyState === OPEN && options.close) inner.send(options.close);
      inner.close(code, reason);
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };

  const deliver = (event: object) => adapter.onmessage?.({ data: JSON.stringify(event) });
  // Each caption gets its own item, so the newest replaces the last; the old one is cleared.
  const clearPartial = () => {
    if (!partialId) return;
    deliver({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: partialId,
      transcript: '',
    });
    partialId = null;
  };
  const emit: LiveEmit = {
    partial(text) {
      clearPartial();
      if (!text.trim()) return;
      partialId = `partial_${++turn}`;
      deliver({
        type: 'conversation.item.input_audio_transcription.delta',
        item_id: partialId,
        delta: text,
      });
    },
    final(text, startMs, endMs, speaker) {
      clearPartial();
      if (!text.trim()) return;
      const itemId = `turn_${++turn}`;
      if (startMs !== null)
        deliver({
          type: 'input_audio_buffer.speech_started',
          item_id: itemId,
          audio_start_ms: startMs,
        });
      if (endMs !== null)
        deliver({
          type: 'input_audio_buffer.speech_stopped',
          item_id: itemId,
          audio_end_ms: endMs,
        });
      deliver({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: itemId,
        transcript: text,
        ...(speaker != null ? { speaker } : {}),
      });
    },
    error(message) {
      deliver({ type: 'error', error: { message } });
    },
    committed() {
      if (!commitTimer) return;
      clearTimeout(commitTimer);
      commitTimer = null;
      clearPartial();
      deliver({ type: 'input_audio_buffer.committed' });
    },
    ready() {
      if (ready) return;
      ready = true;
      startKeepAlive();
      adapter.onopen?.();
    },
    audioMs: () => (options.sampleRate ? (sentBytes / 2 / options.sampleRate) * 1000 : 0),
  };

  const startKeepAlive = () => {
    if (!options.keepAlive) return;
    const { everyMs, message } = options.keepAlive;
    keepAlive = setInterval(() => {
      if (inner.readyState === OPEN) inner.send(message);
    }, everyMs);
  };

  inner.onopen = (event) => {
    // A provider with a setup message opens only once it has accepted it (emit.ready).
    if (options.setup) {
      inner.send(options.setup);
      return;
    }
    startKeepAlive();
    adapter.onopen?.(event);
  };
  inner.onmessage = (event) => {
    const text =
      typeof event.data === 'string'
        ? event.data
        : event.data instanceof ArrayBuffer
          ? Buffer.from(event.data).toString('utf8')
          : null;
    if (text === null) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    options.translate(message, emit);
  };
  inner.onerror = (event) => adapter.onerror?.(event);
  inner.onclose = (event) => {
    if (keepAlive) clearInterval(keepAlive);
    keepAlive = null;
    const refused = event.code !== undefined && options.refusedCloseCodes?.includes(event.code);
    adapter.onclose?.(refused ? { ...event, code: REFUSED } : event);
  };
  return adapter;
}
