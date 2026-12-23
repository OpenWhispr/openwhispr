/**
 * Pure helpers + tuning constants for the realtime transport's reconnect + rotation
 * logic — free of React Native, the WebSocket, and native modules so they unit-test
 * cleanly. The stateful leg-swap machinery lives in `RealtimeMeetingWsService.ts`.
 */
import { Buffer } from 'buffer';

// Roll into a fresh session at ~50 min, well before OpenAI's ~60-min cap.
export const ROTATION_MS = 50 * 60 * 1000;
// A drop past this age must rotate, not reconnect: a plain reconnect would resurrect
// a session the server rejects near the ~60-min cap.
export const ROTATE_ON_RECONNECT_THRESHOLD_MS = 55 * 60 * 1000;

// Reconnects never give up: the mic keeps recording through any outage and the
// backoff is capped, so a long one only costs a retry every RECONNECT_MAX_DELAY_MS.
export const RECONNECT_MAX_RETRIES = Number.POSITIVE_INFINITY;
export const RECONNECT_INITIAL_DELAY_MS = 1000;
export const RECONNECT_MAX_DELAY_MS = 15000;
export const CONNECT_TIMEOUT_MS = 15000;
// How long a closing leg waits for its last turn to be transcribed.
export const STOP_FLUSH_TIMEOUT_MS = 3000;

// A leg the server closes sooner than this after it opened counts as short-lived.
export const SHORT_LEG_MS = 5000;

/**
 * Wait before reconnecting after `consecutiveShortLegs` legs in a row closed right after
 * opening. Each reconnect starts a fresh retry loop whose first attempt is immediate, so
 * without this a server that accepts and then drops every socket gets an unthrottled loop.
 */
export function shortLegBackoffMs(consecutiveShortLegs: number): number {
  if (consecutiveShortLegs <= 0) return 0;
  return Math.min(
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_INITIAL_DELAY_MS * 2 ** (consecutiveShortLegs - 1),
  );
}

/**
 * A backoff delay cut by up to half, so clients cut off together don't all retry together.
 * Never longer than `delayMs`: the capped backoff stays the longest a retry waits.
 */
export function jitteredDelayMs(delayMs: number, random: () => number = Math.random): number {
  return Math.round(delayMs * (0.5 + random() * 0.5));
}

export const PCM_TAIL_SECONDS = 20;

// PCM16 mono is 2 bytes/sample.
export function pcmTailCapBytes(sampleRate: number): number {
  return sampleRate * 2 * PCM_TAIL_SECONDS;
}

/** How long `bytes` of PCM16 mono last, in ms, unrounded; callers pick the rounding. */
export function pcmBytesToMs(bytes: number, sampleRate: number): number {
  return (bytes * 1000) / (sampleRate * 2);
}

/** The most PCM16 mono one socket message carries: one second. */
export function pcmFrameMaxBytes(sampleRate: number): number {
  return sampleRate * 2;
}

/** `pcm` cut into consecutive pieces of at most `maxBytes`, sharing its memory. */
export function splitPcm(pcm: Buffer, maxBytes: number): Buffer[] {
  if (pcm.length <= maxBytes) return [pcm];
  const frames: Buffer[] = [];
  for (let offset = 0; offset < pcm.length; offset += maxBytes) {
    // Hermes returns a plain Uint8Array from subarray(), losing Buffer's PCM and base64 methods.
    const length = Math.min(maxBytes, pcm.length - offset);
    frames.push(Buffer.from(pcm.buffer, pcm.byteOffset + offset, length));
  }
  return frames;
}

const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * The whole little-endian PCM16 samples of `pcm`; a trailing odd byte is left out. A view over
 * the buffer's own memory where the host can read it in place, else a decoded copy: a typed
 * array can't start at an odd byte offset, and reads in the host's byte order.
 */
export function pcm16Samples(pcm: Buffer): Int16Array {
  const sampleCount = Math.floor(pcm.length / 2);
  if (HOST_IS_LITTLE_ENDIAN && pcm.byteOffset % 2 === 0) {
    return new Int16Array(pcm.buffer, pcm.byteOffset, sampleCount);
  }
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) samples[i] = pcm.readInt16LE(i * 2);
  return samples;
}

/** A stretch of captured audio, `[startMs, endMs)` on the capture clock. */
export interface AudioWindow {
  startMs: number;
  endMs: number;
  /** Persisted recovery flag for audible losses, including audio that never reached replay. */
  replayTail?: true;
}

// Windows this close are re-transcribed as one stretch; a sliver of audio that did reach
// the socket between two drops is cheaper to transcribe twice than to cut around.
const AUDIO_WINDOW_JOIN_MS = 1000;

/** Keep confirmed words between distinct audible losses out of the recovery upload. */
export function mergeAudioWindows(windows: AudioWindow[]): AudioWindow[] {
  const sorted = [...windows].sort((a, b) => a.startMs - b.startMs);
  const merged: AudioWindow[] = [];
  for (const window of sorted) {
    const last = merged[merged.length - 1];
    const joinMs = window.replayTail || last?.replayTail ? 0 : AUDIO_WINDOW_JOIN_MS;
    if (last && (window.startMs <= last.endMs || window.startMs - last.endMs < joinMs)) {
      last.endMs = Math.max(last.endMs, window.endMs);
      if (window.replayTail) last.replayTail = true;
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

/**
 * Byte-bounded FIFO of raw PCM chunks: `push` drops the oldest chunks once the total
 * exceeds `maxBytes` (a long outage becomes a bounded gap) and records where each dropped
 * chunk sat on the capture clock; `drain` empties it.
 */
export class PcmRingBuffer {
  private chunks: { chunk: Buffer; startMs: number; audible: boolean }[] = [];
  private bytes = 0;
  private dropped = 0;
  private windows: AudioWindow[] = [];

  /** `sampleRate` (PCM16 mono) gives a dropped chunk its length in ms. */
  constructor(
    private readonly maxBytes: number,
    private readonly sampleRate: number,
  ) {}

  /** `startMs` is where the chunk begins on the capture clock. */
  push(chunk: Buffer, startMs: number, audible = false): void {
    this.chunks.push({ chunk, startMs, audible });
    this.bytes += chunk.length;
    // Keep the most recent chunk so a single oversized frame can't empty the buffer.
    while (this.bytes > this.maxBytes && this.chunks.length > 1) {
      const evicted = this.chunks.shift()!;
      this.bytes -= evicted.chunk.length;
      this.dropped += evicted.chunk.length;
      this.recordDrop(evicted.startMs, evicted.chunk.length, evicted.audible);
    }
  }

  drain(): Buffer[] {
    const out = this.chunks.map((entry) => entry.chunk);
    this.chunks = [];
    this.bytes = 0;
    return out;
  }

  get byteLength(): number {
    return this.bytes;
  }

  get hasAudibleAudio(): boolean {
    return this.chunks.some((entry) => entry.audible);
  }

  /** Bytes pushed out past the cap over the buffer's life; drains don't count. */
  get droppedBytes(): number {
    return this.dropped;
  }

  /** Where the evicted chunks sat on the capture clock, oldest first. */
  get droppedWindows(): AudioWindow[] {
    return this.windows.map((window) => ({ ...window }));
  }

  private recordDrop(startMs: number, length: number, audible: boolean): void {
    // Rounded up so a window never stops short of the audio it lost.
    const endMs = startMs + Math.ceil(pcmBytesToMs(length, this.sampleRate));
    const last = this.windows[this.windows.length - 1];
    // Evictions run oldest first and back to back, so a long outage stays one window.
    if (last && startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, endMs);
      if (audible) last.replayTail = true;
      return;
    }
    this.windows.push({ startMs, endMs, ...(audible ? { replayTail: true } : {}) });
  }
}

export type CloseDecision = 'reconnect' | 'rotate' | 'terminal';

// Non-recoverable close codes (policy/auth/quota) — a fresh token won't fix a
// rejected account, so give up rather than hammer.
export const TERMINAL_CLOSE_CODES = new Set<number>([1008]);

export function shouldRotate(ageMs: number, thresholdMs: number): boolean {
  return ageMs >= thresholdMs;
}

/** `sessionAgeMs` is the whole session's age; `isConnected` is sampled at close time. */
export function classifyClose(
  code: number | undefined,
  isConnected: boolean,
  sessionAgeMs: number,
): CloseDecision {
  if (shouldRotate(sessionAgeMs, ROTATE_ON_RECONNECT_THRESHOLD_MS)) return 'rotate';
  // Offline close codes (e.g. 1006) are unreliable — reconnect and let the loop wait.
  if (!isConnected) return 'reconnect';
  if (code !== undefined && TERMINAL_CLOSE_CODES.has(code)) return 'terminal';
  return 'reconnect';
}

/**
 * Namespace a server `item_id` with its leg index — the server restarts ids on every
 * fresh leg, so without this two legs could overwrite each other (and collide as keys).
 */
export function namespaceItemId(legIndex: number, itemId: string): string {
  return `${legItemPrefix(legIndex)}${itemId}`;
}

/** The prefix every namespaced item id of one leg starts with. */
export function legItemPrefix(legIndex: number): string {
  return `L${legIndex}:`;
}

interface LegOffsetEvent {
  audio_start_ms?: number;
  audio_end_ms?: number;
  [key: string]: unknown;
}

/**
 * Shift a server event's audio timings by the leg's offset on the capture clock. Returned
 * untouched when the offset is zero or the event carries no timings (so null timings
 * still reach the reducer's fallback). Never mutates the input.
 */
export function applyLegOffset<T extends object>(event: T, offsetMs: number): T {
  if (offsetMs === 0) return event;
  const next = { ...(event as LegOffsetEvent) };
  if (typeof next.audio_start_ms === 'number') next.audio_start_ms += offsetMs;
  if (typeof next.audio_end_ms === 'number') next.audio_end_ms += offsetMs;
  return next as unknown as T;
}

/**
 * Piecewise linear map from a leg's sent-audio clock (`audio_start_ms` / `audio_end_ms`)
 * back onto the monotonic recording capture clock. Degenerates to a single constant
 * offset when no silence stretches are suppressed, and stays 0 ms drift across
 * silence-gated stretches so offline FluidAudio alignment remains exact.
 */
export class LegCaptureTimeline {
  private anchors: Array<{ legAudioMs: number; captureMs: number }> = [];

  constructor(initialCaptureMs = 0) {
    this.anchors.push({ legAudioMs: 0, captureMs: initialCaptureMs });
  }

  reset(initialCaptureMs: number): void {
    this.anchors = [{ legAudioMs: 0, captureMs: initialCaptureMs }];
  }

  record(legAudioMs: number, captureMs: number): void {
    const last = this.anchors[this.anchors.length - 1];
    if (last && Math.abs(captureMs - legAudioMs - (last.captureMs - last.legAudioMs)) < 1) {
      return;
    }
    if (last && legAudioMs <= last.legAudioMs) {
      last.captureMs = captureMs;
      return;
    }
    this.anchors.push({ legAudioMs, captureMs });
  }

  // At a cut the preceding interval ends before the gap and the next starts after it.
  private anchorAt(legAudioMs: number, boundary: 'start' | 'end') {
    for (let i = this.anchors.length - 1; i > 0; i--) {
      const anchor = this.anchors[i];
      if (
        anchor.legAudioMs < legAudioMs ||
        (anchor.legAudioMs === legAudioMs && boundary === 'start')
      ) {
        return anchor;
      }
    }
    return this.anchors[0];
  }

  segmentStartMs(legEndMs: number): number {
    return this.anchorAt(legEndMs, 'end').captureMs;
  }

  toCaptureMs(legAudioMs: number, boundary: 'start' | 'end' = 'start'): number {
    const chosen = this.anchorAt(legAudioMs, boundary);
    return chosen.captureMs + (legAudioMs - chosen.legAudioMs);
  }
}

export function applyLegTimeline<T extends object>(event: T, timeline: LegCaptureTimeline): T {
  const src = event as LegOffsetEvent;
  if (typeof src.audio_start_ms !== 'number' && typeof src.audio_end_ms !== 'number') {
    return event;
  }
  const next = { ...src };
  if (typeof next.audio_start_ms === 'number') {
    next.audio_start_ms = Math.round(timeline.toCaptureMs(next.audio_start_ms));
  }
  if (typeof next.audio_end_ms === 'number') {
    next.audio_end_ms = Math.round(timeline.toCaptureMs(next.audio_end_ms, 'end'));
  }
  return next as unknown as T;
}
