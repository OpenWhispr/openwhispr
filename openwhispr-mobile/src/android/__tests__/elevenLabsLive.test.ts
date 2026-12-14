import { Buffer } from 'buffer';
import {
  COMMIT_ACK_TIMEOUT_MS,
  COMMIT_SILENCE_MS,
  ELEVENLABS_TOKEN_URL,
  MAX_HELD_MS,
  READY_TIMEOUT_MS,
  SEND_INTERVAL_MS,
  STOP_COMMITS,
  TOKEN_TIMEOUT_MS,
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

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

let socket: FakeSocket | null = null;
let fetchMock: jest.Mock;

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const openSession = (options: { language?: string; terms?: string[] } = {}) =>
  openElevenLabsLiveDictation({
    apiKey: 'xi-secret-key',
    ...options,
    fetchImpl: fetchMock as unknown as typeof fetch,
    createSocket: (url) => {
      socket = new FakeSocket(url);
      return socket;
    },
  });

beforeEach(() => {
  jest.useFakeTimers();
  socket = null;
  fetchMock = jest.fn(async () => jsonResponse({ token: 'tok/1+2' }));
});

afterEach(() => {
  jest.useRealTimers();
});

describe('ElevenLabs Live URL & keyterm sanitization', () => {
  it('mints a single-use token with xi-api-key and builds the 16 kHz WSS URL with 50x20 keyterms', async () => {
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
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [tokenUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe(ELEVENLABS_TOKEN_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'xi-api-key': 'xi-secret-key' });
    expect(init.signal).toBeInstanceOf(AbortSignal);

    expect(socket).not.toBeNull();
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
    expect(parsed.searchParams.get('token')).toBe('tok/1+2');

    const sentTerms = parsed.searchParams.getAll('keyterms');
    expect(sentTerms).toHaveLength(50);
    expect(sentTerms.slice(0, 2)).toEqual(['OpenWhispr', 'Gizmo Labs']);
    expect(sentTerms.every((t) => [...t].length <= 20)).toBe(true);

    expect(buildElevenLabsRealtimeUrl('abc', { language: 'auto' })).not.toContain('language_code=');
    session.cancel();
  });

  it('aborts a hung token request after 5s and falls back cleanly', async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        }),
    );
    const session = openSession();
    session.send(pcmChunk(), true);
    const pending = session.finish();
    await jest.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ ok: false, why: 'not_ready' });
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
  ] as const)('fails immediately on server %s -> %s', async (errorType, expectedWhy) => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    session.send(pcmChunk(true), true);
    socket!.reply({ message_type: errorType, error: errorType });
    await expect(session.finish()).resolves.toEqual({ ok: false, why: expectedWhy });
  });

  it('rejects on mid-take socket close so batch takes over', async () => {
    const session = openSession();
    await flushMicrotasks();
    socket!.reply({ message_type: 'session_started' });
    session.send(pcmChunk(true), true);
    socket!.reply({ message_type: 'committed_transcript', text: 'Half of it.' });
    socket!.onclose?.({ code: 1006 });
    await expect(session.finish()).resolves.toEqual({ ok: false, why: 'lost' });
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
