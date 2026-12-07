/**
 * Finds where a live meeting's lines end, from the PCM the phone sends. OpenAI's server VAD left
 * whole conversations in one line on the A73: two voices answering each other within 0.6 s, heard
 * across a room, never gave it the 500 ms of silence it waits for (1 to 4 lines in a 93 s meeting,
 * one of them 90 s long). A line holding both voices gives the speaker labels nothing to tell them
 * apart by, and a dropped connection loses the whole open line. So the phone ends lines itself:
 * at a short pause after some speech, at an even shorter one once a line runs long, and at a hard
 * cap during speech that never pauses.
 *
 * Levels are relative to the room: a frame is quiet when it sits near the quietest the room has
 * been over the last 20 seconds, compared with the loudest. That holds for a laptop across a room
 * and a phone held close alike, with no fixed decibel figure.
 *
 * Pure: bytes in, decisions out, so the same audio always splits the same way.
 */

const FRAME_MS = 20;
const LEVEL_WINDOW_MS = 100; // levels are tracked on 100 ms averages, so one click isn't a voice
const RANGE_WINDOW_MS = 20000; // the room's quietest and loudest over this long

/**
 * A line ends at a pause this long once it holds this much speech: about every sentence. Turn
 * changes are often quieter than that (people answer within 100 to 200 ms), so lines are kept to
 * a sentence or two and few of them hold two voices.
 */
export const SENTENCE_PAUSE_MS = 180;
export const SENTENCE_MIN_SPEECH_MS = 1500;
/** Any line with this much speech ends at a pause this long ("Yes." and a silence). */
export const TURN_PAUSE_MS = 400;
export const TURN_MIN_SPEECH_MS = 300;
/** Past this length, a line ends at any short pause. */
export const SOFT_CAP_MS = 6000;
export const SOFT_CAP_PAUSE_MS = 100;
/** A line never runs longer than this, pause or not. */
export const HARD_CAP_MS = 15000;
/**
 * Speech shorter than this, followed by this much quiet, in a stretch that never rose this far
 * above the room's floor, held nothing: its audio is dropped. Anything louder stays in the line,
 * whatever the speech count says (A73: a far voice under a loud noise's range counted as 80 ms of
 * speech, and dropping it lost a whole sentence).
 */
export const NOISE_SPEECH_MS = 200;
export const CLEAR_AFTER_QUIET_MS = 1500;
export const SILENT_DB = 6;
/** The room's range below which nothing counts as speech yet (a silent room, a muted mic). */
const MIN_RANGE_DB = 8;
/** Quiet means within this share of the room's range above its floor, and at least 4 dB. */
const QUIET_SHARE = 0.3;
const MIN_QUIET_DB = 4;
/**
 * Also quiet: this far below the loudest of the last moments of speech. A room's echo keeps a
 * pause well above the silence before the meeting (A73 across a room: the first line ran to the
 * hard cap until that silence left the floor window), but a pause still drops this far.
 */
const DIP_DB = 10;
const DIP_WINDOW_MS = 1500;

export interface TurnDecision {
  /** Byte offset in the pushed buffer at which the line ends (whole frames). */
  at: number;
  kind: 'commit' | 'clear';
  why: 'pause' | 'soft_cap' | 'hard_cap' | 'noise' | 'end';
  /** Quiet before the line's first speech, and after its last, inside the line. */
  leadMs: number;
  trailMs: number;
  speechMs: number;
  lineMs: number;
  /** The room's floor and range when the line ended, for the debug log. */
  floorDb: number;
  rangeDb: number;
}

export interface TurnDetector {
  /** Feeds the next PCM (s16le mono); returns the line ends it holds, in order. */
  push(pcm: Uint8Array): TurnDecision[];
  /** What to do with the open line when the meeting stops: send it, drop it, or nothing open. */
  finish(): TurnDecision | null;
  /** Someone else ended the open line (the transport's final commit); start a new one here. */
  reset(): void;
  /** True while the open line holds speech worth sending. */
  hasSpeech(): boolean;
}

export function createTurnDetector({ sampleRate }: { sampleRate: number }): TurnDetector {
  const frameBytes = Math.round((sampleRate * FRAME_MS) / 1000) * 2;
  const levelFrames = LEVEL_WINDOW_MS / FRAME_MS;
  const rangeLevels = RANGE_WINDOW_MS / LEVEL_WINDOW_MS;
  let carry = new Uint8Array(0);

  // Room levels: dB of each recent 100 ms window.
  const levels: number[] = [];
  let levelSum = 0;
  let levelCount = 0;
  let floorDb = Infinity;
  let peakDb = -Infinity;
  let recentPeakDb = -Infinity;

  // The open line.
  let lineMs = 0;
  let speechMs = 0;
  let leadMs = 0;
  let quietMs = 0;
  let heardSpeech = false;
  let loudestDb = -Infinity;

  const startLine = () => {
    loudestDb = -Infinity;
    lineMs = 0;
    speechMs = 0;
    leadMs = 0;
    quietMs = 0;
    heardSpeech = false;
  };

  const frameDb = (bytes: Uint8Array, offset: number): number => {
    let sum = 0;
    const samples = frameBytes / 2;
    for (let i = 0; i < samples; i++) {
      const lo = bytes[offset + i * 2];
      const hi = bytes[offset + i * 2 + 1];
      let value = (hi << 8) | lo;
      if (value >= 0x8000) value -= 0x10000;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / samples);
    return 20 * Math.log10(Math.max(rms, 1) / 32768);
  };

  const track = (db: number) => {
    // Mean power over 100 ms, then the range over the last 20 seconds of those.
    levelSum += 10 ** (db / 10);
    if (++levelCount < levelFrames) return;
    levels.push(10 * Math.log10(levelSum / levelCount));
    levelSum = 0;
    levelCount = 0;
    if (levels.length > rangeLevels) levels.shift();
    floorDb = Math.min(...levels);
    // The room's loud level, not its loudest: one bang would otherwise make speech look quiet
    // for the next 20 seconds.
    const sorted = [...levels].sort((a, b) => a - b);
    peakDb = sorted[Math.floor((sorted.length - 1) * 0.9)];
    recentPeakDb = Math.max(...levels.slice(-DIP_WINDOW_MS / LEVEL_WINDOW_MS));
  };

  const decision = (
    at: number,
    kind: TurnDecision['kind'],
    why: TurnDecision['why'],
  ): TurnDecision => ({
    at,
    kind,
    why,
    leadMs: heardSpeech ? leadMs : lineMs,
    trailMs: heardSpeech ? quietMs : 0,
    speechMs,
    lineMs,
    floorDb: Number.isFinite(floorDb) ? Math.round(floorDb) : 0,
    rangeDb: Number.isFinite(floorDb) ? Math.round(peakDb - floorDb) : 0,
  });

  /** True while nothing in the open line rose clearly above the room's floor. */
  const silent = () => !Number.isFinite(floorDb) || loudestDb < floorDb + SILENT_DB;

  const step = (db: number, at: number): TurnDecision | null => {
    track(db);
    // The frame itself counts as loud as it is, so speech counts from its first frame.
    const floor = Math.min(floorDb, db);
    const range = Math.max(peakDb, db) - floor;
    const quiet =
      range < MIN_RANGE_DB ||
      db < floor + Math.max(MIN_QUIET_DB, range * QUIET_SHARE) ||
      db < recentPeakDb - DIP_DB;
    lineMs += FRAME_MS;
    loudestDb = Math.max(loudestDb, db);
    if (quiet) {
      quietMs += FRAME_MS;
      if (!heardSpeech) leadMs += FRAME_MS;
    } else {
      quietMs = 0;
      speechMs += FRAME_MS;
      heardSpeech = true;
    }
    let ended: TurnDecision | null = null;
    if (
      (speechMs >= SENTENCE_MIN_SPEECH_MS && quietMs >= SENTENCE_PAUSE_MS) ||
      (speechMs >= TURN_MIN_SPEECH_MS && quietMs >= TURN_PAUSE_MS)
    )
      ended = decision(at, 'commit', 'pause');
    else if (
      lineMs >= SOFT_CAP_MS &&
      speechMs >= TURN_MIN_SPEECH_MS &&
      quietMs >= SOFT_CAP_PAUSE_MS
    )
      ended = decision(at, 'commit', 'soft_cap');
    else if (speechMs >= NOISE_SPEECH_MS && quietMs >= CLEAR_AFTER_QUIET_MS)
      // A word too short for a pause to end it ("Yes."), with nobody answering.
      ended = decision(at, 'commit', 'pause');
    else if (speechMs < NOISE_SPEECH_MS && quietMs >= CLEAR_AFTER_QUIET_MS && silent())
      ended = decision(at, 'clear', 'noise');
    else if (lineMs >= HARD_CAP_MS)
      ended =
        speechMs < TURN_MIN_SPEECH_MS && silent()
          ? decision(at, 'clear', 'noise')
          : decision(at, 'commit', 'hard_cap');
    if (ended) startLine();
    return ended;
  };

  return {
    push(pcm) {
      const bytes = carry.length ? concat(carry, pcm) : pcm;
      const decisions: TurnDecision[] = [];
      // `at` is in the caller's buffer, so bytes carried over from last time count back from it.
      const carried = carry.length;
      let offset = 0;
      for (; offset + frameBytes <= bytes.length; offset += frameBytes) {
        const ended = step(frameDb(bytes, offset), offset + frameBytes - carried);
        if (ended) decisions.push(ended);
      }
      carry = bytes.slice(offset);
      return decisions;
    },
    finish() {
      if (lineMs === 0 && carry.length === 0) return null;
      const ended = decision(
        0,
        speechMs >= NOISE_SPEECH_MS || !silent() ? 'commit' : 'clear',
        'end',
      );
      startLine();
      carry = new Uint8Array(0);
      return ended;
    },
    reset() {
      startLine();
    },
    hasSpeech: () => speechMs >= NOISE_SPEECH_MS || !silent(),
  };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
