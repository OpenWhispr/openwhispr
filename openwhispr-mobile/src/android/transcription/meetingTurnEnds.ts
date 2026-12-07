import { Buffer } from 'buffer';
import { dlog } from '@/android/lib/debugLog';
import type { WebSocketLike } from './createRealtimeMeetingWs';
import { createTurnDetector, type TurnDecision } from './meetingTurnDetector';

/**
 * Ends an OpenAI meeting's lines on the phone. The leg's session runs with no server turn
 * detection (`meetingSessionSettings`), and this wrapper splits the transport's audio where
 * `meetingTurnDetector` finds a line's end, sending `input_audio_buffer.commit` there (or `clear`
 * for a stretch that held only noise).
 *
 * Each commit carries its line's speech span (leg ms) in its `event_id`, which `lineClock` reads
 * for the speaker labels; when OpenAI confirms the commit, the same span reaches the transport as
 * the `speech_started` / `speech_stopped` pair the server VAD used to send, so saved lines keep
 * their times.
 *
 * Lines are kept until OpenAI has transcribed them. When a leg drops before that, the next leg
 * opens with their audio again, split the same way, so a network drop loses no line (on the A73,
 * an 8 s drop during a 38 s line lost all of it).
 *
 * Deepgram and AssemblyAI sockets never send `session.created`; their audio passes through as is.
 */

type Factory = (url: string, protocols: string[]) => WebSocketLike;

export const TURN_EVENT_PREFIX = 'ow_turn_';
/** Time kept around a line's speech, so a voiceprint gets its first and last syllables. */
const SPAN_PAD_MS = 100;
/** Unfinished lines kept for a replay; beyond this the oldest are let go (and logged). */
const MAX_REPLAY_MS = 120_000;

type Op =
  | { kind: 'audio'; bytes: Buffer; turn: number }
  | { kind: 'end'; decision: TurnDecision; turn: number };

/**
 * A Buffer over part of another, copying nothing. Not `subarray`: React Native's Buffer polyfill
 * returns a plain Uint8Array from it, whose `toString('base64')` OpenAI refuses as audio.
 */
const view = (bytes: Buffer, start: number, end: number): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start);

/** The speech span a turn commit carries, or null for any other event id. */
export function parseTurnEventId(eventId: unknown): { startMs: number; endMs: number } | null {
  if (typeof eventId !== 'string' || !eventId.startsWith(TURN_EVENT_PREFIX)) return null;
  const [, startMs, endMs] = eventId.slice(TURN_EVENT_PREFIX.length).split('_');
  const start = Number(startMs);
  const end = Number(endMs);
  return Number.isFinite(start) && Number.isFinite(end) && end > start
    ? { startMs: start, endMs: end }
    : null;
}

export function meetingTurnEnds(
  factory: Factory,
  { sampleRate, run }: { sampleRate: number; run?: string },
): Factory {
  const bytesPerMs = (sampleRate * 2) / 1000;
  const detector = createTurnDetector({ sampleRate });
  // Session-wide: the audio is one stream across legs, and so are its lines.
  let mode: 'unknown' | 'openai' | 'passthrough' = 'unknown';
  let turn = 0;
  let ledger: Op[] = [];
  let ledgerBytes = 0;
  const done = new Set<number>();
  let replay: Op[] = [];
  let leg = 0;

  const trim = () => {
    while (ledger.length && done.has(ledger[0].turn)) {
      const op = ledger.shift()!;
      if (op.kind === 'audio') ledgerBytes -= op.bytes.length;
    }
    while (ledgerBytes / bytesPerMs > MAX_REPLAY_MS && ledger.length) {
      const op = ledger.shift()!;
      if (op.kind === 'audio') ledgerBytes -= op.bytes.length;
      dlog.warn('meet', 'turn.replay_dropped', { run, turn: op.turn });
    }
  };

  return (url, protocols) => {
    const n = ++leg;
    const inner = factory(url, protocols);
    let legBytes = 0;
    let lineStart = 0;
    let closedByUs = false;
    let replayed = false;
    // Commits sent and not yet confirmed, in order; OpenAI confirms them in the same order.
    const awaiting: { turn: number; startMs: number; endMs: number; eventId: string }[] = [];
    const itemTurns = new Map<string, number>();

    const sendAudio = (bytes: Buffer, record = true) => {
      if (!bytes.length) return;
      inner.send(
        JSON.stringify({ type: 'input_audio_buffer.append', audio: bytes.toString('base64') }),
      );
      legBytes += bytes.length;
      if (record) {
        ledger.push({ kind: 'audio', bytes, turn });
        ledgerBytes += bytes.length;
      }
    };

    /** Ends the open line on this leg as `decision` says; `eventId` tags the transport's own commit. */
    const sendEnd = (decision: TurnDecision, lineTurn: number, record = true) => {
      const endBytes = legBytes;
      if (decision.kind === 'clear') {
        inner.send(JSON.stringify({ type: 'input_audio_buffer.clear' }));
        done.add(lineTurn);
      } else {
        const from = lineStart / bytesPerMs;
        const to = endBytes / bytesPerMs;
        const startMs = Math.round(Math.max(from, from + decision.leadMs - SPAN_PAD_MS));
        const endMs = Math.round(Math.min(to, to - decision.trailMs + SPAN_PAD_MS));
        const eventId = `${TURN_EVENT_PREFIX}${lineTurn}_${startMs}_${Math.max(endMs, startMs + 1)}`;
        awaiting.push({ turn: lineTurn, startMs, endMs: Math.max(endMs, startMs + 1), eventId });
        inner.send(JSON.stringify({ type: 'input_audio_buffer.commit', event_id: eventId }));
      }
      lineStart = endBytes;
      if (record) ledger.push({ kind: 'end', decision, turn: lineTurn });
      if (record && decision.why !== 'end')
        dlog.info('meet', 'turn.end', {
          run,
          n,
          turn: lineTurn,
          kind: decision.kind,
          why: decision.why,
          line_ms: decision.lineMs,
          speech_ms: decision.speechMs,
          lead_ms: decision.leadMs,
          trail_ms: decision.trailMs,
          floor_db: decision.floorDb,
          range_db: decision.rangeDb,
        });
      trim();
    };

    /** The lines an earlier leg lost, sent again before this leg's own audio. */
    const sendReplay = () => {
      if (replayed) return;
      replayed = true;
      if (!replay.length) return;
      const ops = replay;
      replay = [];
      let seconds = 0;
      let pending: Buffer[] = [];
      const sendPending = () => {
        // Consecutive appends go as one.
        if (pending.length) sendAudio(Buffer.concat(pending), false);
        pending = [];
      };
      for (const op of ops) {
        ledger.push(op);
        if (op.kind === 'audio') {
          ledgerBytes += op.bytes.length;
          seconds += op.bytes.length / bytesPerMs / 1000;
          pending.push(op.bytes);
        } else {
          sendPending();
          sendEnd(op.decision, op.turn, false);
        }
      }
      sendPending();
      dlog.info('meet', 'turn.replay', { run, n, seconds: Math.round(seconds) });
    };

    const append = (audio: string) => {
      sendReplay();
      const bytes = Buffer.from(audio, 'base64');
      if (mode === 'passthrough') return sendAudio(bytes, false);
      let from = 0;
      for (const decision of detector.push(bytes)) {
        sendAudio(view(bytes, from, decision.at));
        from = decision.at;
        if (mode !== 'openai') {
          // Too early to know the provider: the line runs on.
          continue;
        }
        sendEnd(decision, turn);
        turn += 1;
      }
      sendAudio(view(bytes, from, bytes.length));
    };

    /** The transport's own commit (the end of a leg): sends the open line, or drops it if it was noise. */
    const finalCommit = () => {
      sendReplay();
      const decision = detector.finish();
      if (decision && mode === 'openai') {
        if (decision.kind === 'clear') sendEnd(decision, turn);
        else {
          sendEnd(decision, turn);
          turn += 1;
          return;
        }
        turn += 1;
      }
      // Nothing open (or only noise): the commit finds an empty buffer, which the transport
      // already takes as the leg's last line.
      inner.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    };

    const socket: WebSocketLike = {
      get readyState() {
        return inner.readyState;
      },
      send(data) {
        if (mode !== 'passthrough' && data.includes('"input_audio_buffer.')) {
          let message: { type?: string; audio?: string; event_id?: string } | null = null;
          try {
            message = JSON.parse(data);
          } catch {
            message = null;
          }
          if (message?.type === 'input_audio_buffer.append' && typeof message.audio === 'string')
            return append(message.audio);
          if (message?.type === 'input_audio_buffer.commit' && !message.event_id)
            return finalCommit();
        }
        inner.send(data);
      },
      close(code, reason) {
        closedByUs = true;
        inner.close(code, reason);
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };

    inner.onopen = (event) => socket.onopen?.(event);
    inner.onerror = (event) => socket.onerror?.(event);
    inner.onclose = (event) => {
      // A leg that dropped takes its unfinished lines with it; the next leg sends them again.
      if (!closedByUs && mode === 'openai' && ledger.length) {
        // Everything from the oldest unfinished line on, so the audio stays one unbroken stream
        // (the line clock depends on it); a line already transcribed is sent again as a clear.
        replay = ledger.map((op) =>
          op.kind === 'end' && done.has(op.turn) && op.decision.kind === 'commit'
            ? { ...op, decision: { ...op.decision, kind: 'clear' as const } }
            : op,
        );
        ledger = [];
        ledgerBytes = 0;
      }
      socket.onclose?.(event);
    };
    inner.onmessage = (event) => {
      let message: {
        type?: string;
        item_id?: string;
        error?: { event_id?: string };
      } | null = null;
      try {
        message = typeof event.data === 'string' ? JSON.parse(event.data) : null;
      } catch {
        message = null;
      }
      const type = message?.type;
      if (mode === 'unknown' && type) {
        mode =
          type === 'session.created' || type === 'transcription_session.created'
            ? 'openai'
            : 'passthrough';
      }
      if (mode !== 'openai' || !message) {
        socket.onmessage?.(event);
        return;
      }
      if (type === 'error' && message.error?.event_id?.startsWith(TURN_EVENT_PREFIX)) {
        // Our commit found nothing to send (OpenAI saw no audio in it): the line is over.
        const index = awaiting.findIndex((entry) => entry.eventId === message!.error!.event_id);
        if (index >= 0) {
          done.add(awaiting[index].turn);
          awaiting.splice(index, 1);
          trim();
        }
        return;
      }
      socket.onmessage?.(event);
      const item = message.item_id;
      if (type === 'input_audio_buffer.committed' && item) {
        const entry = awaiting.shift();
        if (!entry) return;
        itemTurns.set(item, entry.turn);
        // The times the server VAD used to send, so the transcript keeps them.
        socket.onmessage?.({
          data: JSON.stringify({
            type: 'input_audio_buffer.speech_started',
            item_id: item,
            audio_start_ms: entry.startMs,
          }),
        });
        socket.onmessage?.({
          data: JSON.stringify({
            type: 'input_audio_buffer.speech_stopped',
            item_id: item,
            audio_end_ms: entry.endMs,
          }),
        });
      } else if (
        item &&
        (type === 'conversation.item.input_audio_transcription.completed' ||
          type === 'conversation.item.input_audio_transcription.failed')
      ) {
        const lineTurn = itemTurns.get(item);
        if (lineTurn !== undefined) {
          done.add(lineTurn);
          trim();
        }
      }
    };
    return socket;
  };
}
