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
  errorCode?: string;
  closeCode?: number;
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

/**
 * Zero-copy PCM `Buffer` slice safe on Hermes: `feross/buffer` inherits `Uint8Array.prototype.subarray`,
 * which returns a plain `Uint8Array` (where `.toString('base64')` emits `"0,0,..."`) because Hermes
 * lacks `Symbol.species`.
 */
export function slicePcm(pcm: Buffer, start: number, end: number): Buffer {
  const clampedStart = Math.max(0, Math.min(pcm.length, start));
  const clampedEnd = Math.max(clampedStart, Math.min(pcm.length, end));
  return Buffer.from(pcm.buffer, pcm.byteOffset + clampedStart, clampedEnd - clampedStart);
}

/** Encodes PCM bytes as base64 even when `pcm` is a plain `Uint8Array` rather than a `Buffer`. */
export function pcmToBase64(pcm: Uint8Array): string {
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
}

const SAFE_DIAGNOSTIC_CODE = /^[a-z0-9_.-]{1,48}$/i;

/** Accepts only short identifier enum/status tokens — never free-form error messages or user text. */
export function sanitizeDiagnosticCode(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const str = String(value);
    return SAFE_DIAGNOSTIC_CODE.test(str) ? str : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_DIAGNOSTIC_CODE.test(trimmed) ? trimmed : undefined;
}

/** Classifies OkHttp / WebSocket HTTP upgrade status errors (401/402/403/429) without leaking raw text. */
export function classifyWsUpgradeError(
  rawError: unknown,
): { why: LiveFailure; code: string } | null {
  const text =
    typeof rawError === 'string'
      ? rawError
      : rawError instanceof Error
        ? rawError.message
        : typeof (rawError as { message?: unknown })?.message === 'string'
          ? (rawError as { message: string }).message
          : '';
  if (!text) return null;
  const statusMatch =
    /(?:HTTP(?:\/\d(?:\.\d)?)?\s+|response[:\s]+|status[:\s]+|\bwas\s+['"]?)(401|402|403|429)\b/i.exec(
      text,
    ) ?? /\b(401|402|403|429)\s+(?:unauthorized|payment|forbidden|too\s+many)/i.exec(text);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  if (status === 401 || status === 403) return { why: 'refused', code: `http_${status}` };
  if (status === 402) return { why: 'quota', code: 'http_402' };
  if (status === 429) return { why: 'rate_limited', code: 'http_429' };
  if (/\b(?:unauthorized|forbidden)\b/i.test(text)) return { why: 'refused', code: 'http_auth' };
  return null;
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
