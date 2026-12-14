import { Buffer } from 'buffer';

export const LIVE_SAMPLE_RATE = 16_000;
export const BYTES_PER_MS = (LIVE_SAMPLE_RATE * 2) / 1000;

export type LiveFailure =
  | 'refused'
  | 'quota'
  | 'rate_limited'
  | 'not_ready'
  | 'lost'
  | 'stalled'
  | 'empty';

export type LiveDictationResult =
  | { ok: true; text: string; partialKept?: boolean }
  | { ok: false; why: LiveFailure };

export interface LiveDictationStats {
  audioMs: number;
  turns: number;
  ready: boolean;
  interims: number;
  unheardMs: number;
  turnEnded: boolean;
  messages: number;
  messagesAfterEnd: number;
}

export interface ByokLiveSession {
  /** One chunk of base64 PCM16LE, 16 kHz mono, and whether the bubble's VoiceMeter heard speech. */
  send(audio: string, voiced: boolean): void;
  /** Ends the stream and resolves the complete transcript, or `{ ok: false }` to fall back to batch. */
  finish(): Promise<LiveDictationResult>;
  /** Closes the socket and settles any pending wait immediately. */
  cancel(): void;
  stats(): LiveDictationStats;
}

export interface LiveWebSocketLike {
  binaryType?: string;
  readyState?: number;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export function decodeSocketText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return '';
}

export function computePcm16Rms(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples; i++) {
    const sample = pcm.readInt16LE(i * 2) / 32768;
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / samples);
}

// Unspaced scripts (Han, kana) and CJK punctuation; Hangul uses word spaces and stays excluded.
const UNSPACED_CJK_CHAR = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uff65\ufe10-\ufe1f\ufe30-\ufe4f`;
const SHARED_CJK_PUNCTUATION = String.raw`\u2014\u2015\u2018\u2019\u201c\u201d\u2025\u2026`;

export const ENDS_WITH_UNSPACED_CJK = new RegExp(
  `[${UNSPACED_CJK_CHAR}][${SHARED_CJK_PUNCTUATION}]*$`,
  'u',
);
const STARTS_WITH_UNSPACED_CJK = new RegExp(
  `^[${SHARED_CJK_PUNCTUATION}]*[${UNSPACED_CJK_CHAR}]`,
  'u',
);
const ONLY_SHARED_CJK_PUNCTUATION = new RegExp(`^[${SHARED_CJK_PUNCTUATION}]+$`, 'u');

function needsSpaceBetween(left: string, right: string): boolean {
  if (/\s$/u.test(left) || /^\s/u.test(right)) return false;
  const leftIsCjk = ENDS_WITH_UNSPACED_CJK.test(left);
  const rightIsCjk = STARTS_WITH_UNSPACED_CJK.test(right);
  if (leftIsCjk && rightIsCjk) return false;
  if (leftIsCjk && ONLY_SHARED_CJK_PUNCTUATION.test(right)) return false;
  if (rightIsCjk && ONLY_SHARED_CJK_PUNCTUATION.test(left)) return false;
  return true;
}

/** Joins finalized turns without inserting spaces between adjacent Chinese/Japanese characters. */
export function joinTranscriptSegments(segments: readonly (string | null | undefined)[]): string {
  let text = '';
  for (const segment of segments) {
    if (typeof segment !== 'string' || !segment.trim()) continue;
    const trimmed = segment.trim();
    if (!text) {
      text = trimmed;
      continue;
    }
    text += needsSpaceBetween(text, trimmed) ? ` ${trimmed}` : trimmed;
  }
  return text;
}
