import { Buffer } from 'buffer';
import {
  COMMIT_ACK_TIMEOUT_MS,
  COMMIT_SILENCE_MS,
  MAX_HELD_MS,
  READY_TIMEOUT_MS,
  SEND_INTERVAL_MS,
  STOP_COMMITS,
  buildElevenLabsRealtimeUrl,
  openElevenLabsLiveDictation,
  stripScribeSilence,
} from '../providers/elevenLabsLive';
import type { LiveWebSocketLike } from '../providers/liveAudio';

interface SentAudioMessage {
  message_type: string;
  audio_base_64: string;
  commit: boolean;
  sample_rate: number;
}

class FakeSocket implements LiveWebSocketLike {
  readyState = 1;
  sent: SentAudioMessage[] = [];
  closed = false;
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string) {
    this.sent.push(JSON.parse(data) as SentAudioMessage);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  reply(message: unknown, asBinary = false) {
    if (asBinary) {
      const bytes = Buffer.from(JSON.stringify(message), 'utf8');
      this.onmessage?.({
        data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
      });
      return;
    }
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

/** 100 ms of 16 kHz PCM16LE (3,200 bytes): speech tone (`rms > 0.006`) or silence (`rms === 0`). */
const pcmChunk = (speech = true, ms = 100) => {
  const samples = (16_000 * ms) / 1000;
  const pcm = Buffer.alloc(samples * 2);
  if (speech) {
    for (let i = 0; i < samples; i++) {
      pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 3)), i * 2);
    }
  }
  return pcm.toString('base64');
};

const bytesOf = (msg: SentAudioMessage) => Buffer.byteLength(msg.audio_base_64, 'base64');

let socket: FakeSocket | null = null;
let socketHeaders: Record<string, string> | undefined;

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const openSession = (options: { language?: string; terms?: string[] } = {}) =>
  openElevenLabsLiveDictation({
    apiKey: 'xi-secret-key',
    ...options,
    createSocket: (url, headers) => {
      socket = new FakeSocket(url);
      socketHeaders = headers;
      return socket;
    },
  });

beforeEach(() => {
  jest.useFakeTimers();
  socket = null;
  socketHeaders = undefined;
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('ElevenLabs Live URL, xi-api-key header & keyterm sanitization', () => {
  it('opens the WebSocket immediately with xi-api-key header (no token query param) and 50x20 keyterms', () => {
    const terms = [
      'OpenWhispr',
      'openwhispr',
      '  Gizmo   Labs ',
      'x'.repeat(21),
      'one two three four five six',
      'bad<char',
      'bad[bracket]',
      'ctrl\u0007char',
      ...Array.from({ length: 60 }, (_, idx) => `term${idx}`),
    ];
    const session = openSession({ language: 'tl', terms });

    expect(socket).not.toBeNull();
    expect(socketHeaders).toEqual({ 'xi-api-key': 'xi-secret-key' });
    const parsed = new URL(socket!.url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(
      'wss://api.elevenlabs.io/v1/speech-to-text/realtime',
    );
    expect(parsed.searchParams.get('model_id')).toBe('scribe_v3_live');
    expect(parsed.searchParams.get('audio_format')).toBe('pcm_16000');
    expect(parsed.searchParams.get('commit_strategy')).toBe('vad');
    expect(parsed.searchParams.get('vad_silence_threshold_secs')).toBe('0.8');
    expect(parsed.searchParams.get('include_timestamps')).toBe('false');
    expect(parsed.searchParams.get('language_code')).toBe('fil');
    expect(parsed.searchParams.has('token')).toBe(false);

    const sentTerms = parsed.searchParams.getAll('keyterms');
    expect(sentTerms).toHaveLength(50);
    expect(sentTerms.slice(0, 2)).toEqual(['OpenWhispr', 'Gizmo Labs']);
    expect(sentTerms.every((t) => [...t].length <= 20)).toBe(true);

    expect(buildElevenLabsRealtimeUrl({ language: 'auto' })).not.toContain('language_code=');
    session.cancel();
  });

  it('passes (url, null, { headers }) to React Native WebSocket by default and classifies HTTP 401/403/402/429 upgrade refusals', async () => {
    const originalWebSocket = globalThis.WebSocket;
    const ctorCalls: unknown[][] = [];
    class MockRNWebSocket extends FakeSocket {
      constructor(url: string, protocols?: unknown, options?: unknown) {
        super(url);
        ctorCalls.push([url, protocols, options]);
        socket = this;
      }
    }
    globalThis.WebSocket = MockRNWebSocket as unknown as typeof WebSocket;
    try {
      const rnSession = openElevenLabsLiveDictation({ apiKey: 'xi-rn-key' });
      expect(ctorCalls).toHaveLength(1);
      expect(ctorCalls[0][1]).toBeNull();
      expect(ctorCalls[0][2]).toEqual({ headers: { 'xi-api-key': 'xi-rn-key' } });
      // Simulate RN WebSocket.js `websocketFailed`: dispatches `Event('error')` then `CloseEvent(1006, reason)`
      socket!.readyState = 3;
      socket!.onerror?.({});
      socket!.onclose?.({
        code: 1006,
        reason: "Expected HTTP 101 response but was '401 Unauthorized'",
      });
      await expect(rnSession.finish()).resolves.toEqual({ ok: false, why: 'refused' });
      expect(rnSession.stats()).toMatchObject({ errorCode: 'http_401', closeCode: 1006 });
    } finally {
      globalThis.WebSocket = originalWebSocket;
    }

    // Also classify upgrade status surfaced directly on `onerror` or `1008` close code
    const forbidden = openSession();
    socket!.onerror?.({ message: 'Unexpected server response: 403' });
    await expect(forbidden.finish()).resolves.toEqual({ ok: false, why: 'refused' });
    expect(forbidden.stats()).toMatchObject({ errorCode: 'http_403' });

    const quota = openSession();
    socket!.onerror?.(new Error("Expected HTTP 101 response but was '402 Payment Required'"));
    await expect(quota.finish()).resolves.toEqual({ ok: false, why: 'quota' });
    expect(quota.stats()).toMatchObject({ errorCode: 'http_402' });

    const rateLimited = openSession();
    socket!.onerror?.({ message: 'HTTP/1.1 429 Too Many Requests' });
    await expect(rateLimited.finish()).resolves.toEqual({ ok: false, why: 'rate_limited' });
    expect(rateLimited.stats()).toMatchObject({ errorCode: 'http_429' });

    const policyClose = openSession();
    socket!.onclose?.({ code: 1008, reason: 'Invalid API key' });
    await expect(policyClose.finish()).resolves.toEqual({ ok: false, why: 'refused' });
    expect(policyClose.stats()).toMatchObject({ closeCode: 1008 });
  });

  it('encodes valid base64 (never comma-separated Uint8Array decimals) on Hermes where Buffer.prototype.subarray returns Uint8Array', async () => {
    jest.spyOn(Buffer.prototype, 'subarray').mockImplementation(function (
      this: Buffer,
      startRaw?: unknown,
      endRaw?: unknown,
    ) {
      const start = typeof startRaw === 'number' ? startRaw : 0;
      const end = typeof endRaw === 'number' ? endRaw : this.length;
      const s = Math.max(0, Math.min(this.length, start));
      const e = Math.max(s, Math.min(this.length, end));
      return new Uint8Array(this.buffer, this.byteOffset + s, e - s) as unknown as Buffer;
    });

    const session = openSession();
    socket!.reply({ message_type: 'session_started' });

    // 1) Single-chunk queue entry (100ms, `entry.chunks.length === 1` — exact A73 Hermes bug path)
    const singleRaw = Buffer.from(pcmChunk(true, 100), 'base64');
    session.send(singleRaw.toString('base64'), true);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);

    // 2) >1000ms chunk (1,350ms -> split into 1000ms + 350ms single-chunk entries)
    const splitRaw = Buffer.from(pcmChunk(true, 1350), 'base64');
    session.send(splitRaw.toString('base64'), true);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS * 2);

    expect(socket!.sent).toHaveLength(3);
    for (const msg of socket!.sent) {
      expect(msg.audio_base_64).not.toMatch(/^\d+(,\d+)+$/);
      expect(msg.audio_base_64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    }
    expect(Buffer.from(socket!.sent[0].audio_base_64, 'base64').equals(singleRaw)).toBe(true);
    const reassembled = Buffer.concat([
      Buffer.from(socket!.sent[1].audio_base_64, 'base64'),
      Buffer.from(socket!.sent[2].audio_base_64, 'base64'),
    ]);
    expect(reassembled.equals(splitRaw)).toBe(true);
    session.cancel();
  });
});

describe('Readiness, 100ms pacing, commit-ack gate, and 20s pause commit', () => {
  it('holds pre-session audio until session_started, coalesces up to 1000ms, and sends at most 1 message per 100ms tick', async () => {
    const session = openSession();
    // 15 chunks (1,500ms) arrive before session_started -> coalesced into 1000ms + 500ms messages.
    for (let i = 0; i < 15; i++) session.send(pcmChunk(), true);
    await flushMicrotasks();
    expect(socket!.sent).toHaveLength(0);

    socket!.reply({ message_type: 'session_started' });
    // Nothing blasted synchronously on session_started.
    expect(socket!.sent).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    expect(socket!.sent).toHaveLength(1);
    expect(bytesOf(socket!.sent[0])).toBe(32_000); // 1000ms
    expect(socket!.sent[0]).toMatchObject({
      message_type: 'input_audio_chunk',
      commit: false,
      sample_rate: 16_000,
    });

    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    expect(socket!.sent).toHaveLength(2);
    expect(bytesOf(socket!.sent[1])).toBe(16_000); // 500ms
    session.cancel();
  });

  it('fails early when pre-session held audio exceeds 5000ms or session_started times out at 6000ms', async () => {
    const heldTooLong = openSession();
    for (let i = 0; i < MAX_HELD_MS / 100 + 1; i++) {
      heldTooLong.send(pcmChunk(), true);
    }
    await expect(heldTooLong.finish()).resolves.toEqual({ ok: false, why: 'not_ready' });

    const timedOut = openSession();
    await flushMicrotasks();
    timedOut.send(pcmChunk(), true);
    const pending = timedOut.finish();
    await jest.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ ok: false, why: 'not_ready' });
  });

  it('queues a 350ms silent commit after 20s uncommitted speech + 200ms pause, and pauses subsequent sends until ACK', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });

    // Stream 20s of speech (200 x 100ms chunks), draining on 100ms ticks.
    for (let i = 0; i < 200; i++) {
      session.send(pcmChunk(true), true);
      await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    }
    expect(socket!.sent.some((m) => m.commit)).toBe(false);

    // 100ms quiet isn't enough yet; 200ms quiet triggers the 20s pause commit!
    session.send(pcmChunk(false), false);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    expect(socket!.sent.some((m) => m.commit)).toBe(false);

    session.send(pcmChunk(false), false);
    // Also queue post-commit speech right behind the commit!
    session.send(pcmChunk(true), true);

    // Tick 1 sends the 100ms quiet chunk; Tick 2 sends the queued commit (350ms zero PCM).
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    const commitIdx = socket!.sent.findIndex((m) => m.commit);
    expect(commitIdx).toBeGreaterThan(-1);
    expect(bytesOf(socket!.sent[commitIdx])).toBe((COMMIT_SILENCE_MS * 16_000 * 2) / 1000);

    const countAtCommit = socket!.sent.length;
    // Post-commit speech stays paused while awaiting the commit ACK (< 2000ms).
    await jest.advanceTimersByTimeAsync(500);
    expect(socket!.sent).toHaveLength(countAtCommit);

    // Once `committed_transcript` arrives, the gate opens and the post-commit speech leaves on the next tick.
    socket!.reply({ message_type: 'committed_transcript', text: 'Twenty seconds of speech.' });
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    expect(socket!.sent).toHaveLength(countAtCommit + 1);
    expect(socket!.sent[countAtCommit].commit).toBe(false);

    // Also verify the ACK gate opens after COMMIT_ACK_TIMEOUT_MS if no commit frame arrives.
    const session2 = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    for (let i = 0; i < 200; i++) {
      session2.send(pcmChunk(true), true);
      await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    }
    session2.send(pcmChunk(false), false);
    session2.send(pcmChunk(false), false);
    session2.send(pcmChunk(true), true);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS * 2);
    const beforeTimeout = socket!.sent.length;
    await jest.advanceTimersByTimeAsync(COMMIT_ACK_TIMEOUT_MS + SEND_INTERVAL_MS);
    expect(socket!.sent.length).toBeGreaterThan(beforeTimeout);

    session.cancel();
    session2.cancel();
  });
});

describe('Stop finalization, [pause] stripping, error/drop rejection, and cancel()', () => {
  it('drains audio, sends 3 stop commits, strips [pause], ignores timestamp twins & advisories, and resolves on 2 empty commits', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' }, true);

    session.send(pcmChunk(true), true);
    socket!.reply({ message_type: 'partial_transcript', text: '[pause]' });
    socket!.reply({ message_type: 'partial_transcript', text: 'Hello [pause] world' });
    socket!.reply({ message_type: 'commit_throttled', error: 'throttled' });
    socket!.reply({ message_type: 'insufficient_audio_activity', error: 'quiet' });

    const done = session.finish();
    await flushMicrotasks();

    const commits = socket!.sent.filter((m) => m.commit);
    expect(commits).toHaveLength(STOP_COMMITS);
    expect(commits.every((m) => bytesOf(m) === (COMMIT_SILENCE_MS * 16_000 * 2) / 1000)).toBe(true);

    socket!.reply({ message_type: 'committed_transcript', text: 'Hello [pause] world.' });
    // Any stray timestamped twin is ignored rather than duplicating or resetting emptyCommits.
    socket!.reply({
      message_type: 'committed_transcript_with_timestamps',
      text: 'Hello [pause] world.',
    });
    socket!.reply({ message_type: 'committed_transcript', text: '[pause]' });
    socket!.reply({ message_type: 'committed_transcript', text: '' });

    await expect(done).resolves.toEqual({
      ok: true,
      text: 'Hello world.',
      partialKept: false,
    });
    expect(socket!.closed).toBe(true);
    expect(stripScribeSilence('  [pause] [pause]  ')).toBe('');
    expect(stripScribeSilence('你好[pause]世界')).toBe('你好世界');
  });

  it('joins CJK turns without spaces while keeping spaces between Latin words', async () => {
    const session = openSession({ language: 'zh' });
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    session.send(pcmChunk(true), true);

    const done = session.finish();
    await flushMicrotasks();
    socket!.reply({ message_type: 'committed_transcript', text: '現在' });
    socket!.reply({ message_type: 'committed_transcript', text: '語音識別' });
    socket!.reply({ message_type: 'committed_transcript', text: '' });
    socket!.reply({ message_type: 'committed_transcript', text: '' });

    await expect(done).resolves.toMatchObject({ ok: true, text: '現在語音識別' });
  });

  it('rejects when an uncommitted partial remains at timeout so batch transcribes the full WAV', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    session.send(pcmChunk(true), true);
    socket!.reply({ message_type: 'committed_transcript', text: 'First sentence.' });
    session.send(pcmChunk(true), true);
    socket!.reply({ message_type: 'partial_transcript', text: 'unfinished tail' });

    const done = session.finish();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(3_000);

    await expect(done).resolves.toEqual({ ok: false, why: 'stalled' });
  });

  it('rejects when uncommitted voiced speech times out without any commit, and succeeds when VAD already committed everything', async () => {
    // 1) Uncommitted voiced speech with zero server response -> stalled.
    const missed = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    missed.send(pcmChunk(true), true);
    const missedDone = missed.finish();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(missedDone).resolves.toEqual({ ok: false, why: 'stalled' });

    // 2) VAD already committed the speech before Stop, only silence followed, server throttles stop commits -> ok!
    const settled = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    settled.send(pcmChunk(true), true);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    socket!.reply({ message_type: 'committed_transcript', text: 'Already committed.' });
    settled.send(pcmChunk(false), false);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    const settledDone = settled.finish();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(settledDone).resolves.toEqual({
      ok: true,
      text: 'Already committed.',
      partialKept: false,
    });
  });

  it('rejects when Sentence 1 VAD commit arrives after Sentence 2 speech was sent across a 0.85s pause and Sentence 2 stalls', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });

    // Sentence 1 (500ms voiced)
    for (let i = 0; i < 5; i++) {
      session.send(pcmChunk(true), true);
      await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    }
    // 0.9s (>= 0.8s VAD threshold) quiet pause
    for (let i = 0; i < 9; i++) {
      session.send(pcmChunk(false), false);
      await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    }
    // Sentence 2 (400ms voiced) transmitted BEFORE Sentence 1's delayed VAD commit arrives
    for (let i = 0; i < 4; i++) {
      session.send(pcmChunk(true), true);
      await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    }

    // Delayed server VAD commit for Sentence 1 arrives, plus an unsolicited [pause] commit
    socket!.reply({ message_type: 'committed_transcript', text: 'Sentence one.' });
    socket!.reply({ message_type: 'committed_transcript', text: '[pause]' });

    // User stops, and Sentence 2 stalls at Stop (no commit for Sentence 2) -> must NOT return truncated Sentence 1!
    const done = session.finish();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(done).resolves.toEqual({ ok: false, why: 'stalled' });
  });

  it('preserves post-commit voiced speech queued behind a 20s pause commit ACK gate if Stop later stalls', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });

    for (let i = 0; i < 200; i++) {
      session.send(pcmChunk(true), true);
      await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
    }
    // Trigger 20s pause commit (200ms quiet) and transmit the commit chunk
    session.send(pcmChunk(false), false);
    session.send(pcmChunk(false), false);
    await jest.advanceTimersByTimeAsync(SEND_INTERVAL_MS * 2);

    // Queue post-commit speech while blocked behind `isAwaitingCommitAck`
    session.send(pcmChunk(true), true);
    session.send(pcmChunk(true), true);

    // Server answers the 20s pause commit while post-commit speech is still unsent in `sendQueue`
    socket!.reply({ message_type: 'committed_transcript', text: 'First twenty seconds.' });

    // User stops immediately; `finish()` flushes the post-commit speech, then server stalls on it
    const done = session.finish();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(done).resolves.toEqual({ ok: false, why: 'stalled' });
  });

  it('rejects when flushed backlog exceeds 3000ms (endsOnEmptyCommits === false) and stop commits go unanswered', async () => {
    const stalledBacklog = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });

    // Queue 3500ms (> 3000ms LIVE_QUEUE_MAX_MS) without ticking `sendQueued`, even with voiced=false
    for (let i = 0; i < 35; i++) {
      stalledBacklog.send(pcmChunk(false), false);
    }
    const stalledDone = stalledBacklog.finish();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(4_000);
    await expect(stalledDone).resolves.toEqual({ ok: false, why: 'stalled' });

    // When the server DOES answer the stop commit (`commitSentAt === null`) over a >3000ms backlog, it succeeds after deadline.
    const answeredBacklog = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    for (let i = 0; i < 35; i++) {
      answeredBacklog.send(pcmChunk(true), true);
    }
    const answeredDone = answeredBacklog.finish();
    await flushMicrotasks();
    socket!.reply({ message_type: 'committed_transcript', text: 'Backlog flushed.' });
    await jest.advanceTimersByTimeAsync(4_000);
    await expect(answeredDone).resolves.toEqual({
      ok: true,
      text: 'Backlog flushed.',
      partialKept: false,
    });
  });

  it.each([
    ['auth_error', 'refused'],
    ['quota_exceeded', 'quota'],
    ['unaccepted_terms', 'refused'],
    ['invalid_request', 'refused'],
    ['rate_limited', 'rate_limited'],
    ['queue_overflow', 'lost'],
    ['session_time_limit_exceeded', 'lost'],
    ['input_error', 'lost'],
  ] as const)(
    'fails immediately on server %s -> %s with safe errorCode',
    async (errorType, expectedWhy) => {
      const session = openSession();
      await flushMicrotasks();
      socket!.reply({ message_type: 'session_started' });
      session.send(pcmChunk(true), true);
      socket!.reply({
        message_type: errorType,
        error: 'Sensitive raw error text must never leak!',
      });
      await expect(session.finish()).resolves.toEqual({ ok: false, why: expectedWhy });
      expect(session.stats().errorCode).toBe(errorType);
    },
  );

  it('rejects on mid-take socket close and records closeCode so batch takes over', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    session.send(pcmChunk(true), true);
    socket!.reply({ message_type: 'committed_transcript', text: 'Half of it.' });
    socket!.onclose?.({ code: 1006 });
    await expect(session.finish()).resolves.toEqual({ ok: false, why: 'lost' });
    expect(session.stats().closeCode).toBe(1006);
  });

  it('cancel() closes the socket and settles a pending finish() immediately without waiting for onclose', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    session.send(pcmChunk(true), true);

    const pending = session.finish();
    await flushMicrotasks();
    session.cancel();

    expect(socket!.closed).toBe(true);
    expect(socket!.onmessage).toBeNull();
    expect(socket!.onclose).toBeNull();
    await expect(pending).resolves.toEqual({ ok: false, why: 'lost' });
  });
});
