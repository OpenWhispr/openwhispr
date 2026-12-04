import { Buffer } from 'buffer';
import {
  createTurnDetector,
  HARD_CAP_MS,
  SOFT_CAP_MS,
  type TurnDecision,
} from '@/android/transcription/meetingTurnDetector';
import { meetingTurnEnds, parseTurnEventId } from '@/android/transcription/meetingTurnEnds';
import { createLineClock, type LineSpan } from '@/android/liveSpeakers/lineClock';
import type { WebSocketLike } from '@/android/transcription/createRealtimeMeetingWs';

const RATE = 24000;
const BYTES_PER_MS = (RATE * 2) / 1000;

/** PCM: a 200 Hz tone for speech (at `level` of full speech), faint noise for a quiet room. */
function pcm(parts: [kind: 'speech' | 'quiet', ms: number, level?: number][]): Buffer {
  const total = parts.reduce((sum, [, ms]) => sum + ms, 0) * BYTES_PER_MS;
  const out = Buffer.alloc(total);
  let sample = 0;
  let seed = 7;
  for (const [kind, ms, level = 1] of parts) {
    for (let i = 0; i < (ms * RATE) / 1000; i++, sample++) {
      seed = (seed * 16807) % 2147483647;
      const noise = ((seed / 2147483647) * 2 - 1) * 30;
      const value =
        kind === 'speech' ? Math.sin((2 * Math.PI * 200 * sample) / RATE) * 8000 * level : 0;
      out.writeInt16LE(Math.round(value + noise), sample * 2);
    }
  }
  return out;
}

function decide(audio: Buffer, chunkBytes = audio.length) {
  const detector = createTurnDetector({ sampleRate: RATE });
  const ends: (TurnDecision & { atMs: number })[] = [];
  for (let offset = 0; offset < audio.length; offset += chunkBytes) {
    const chunk = audio.subarray(offset, offset + chunkBytes);
    for (const decision of detector.push(chunk))
      ends.push({ ...decision, atMs: (offset + decision.at) / BYTES_PER_MS });
  }
  return { ends, detector };
}

describe('meetingTurnDetector', () => {
  it('ends a line at a sentence pause once it holds 1.5 s of speech', () => {
    const { ends } = decide(
      pcm([
        ['quiet', 500],
        ['speech', 2000],
        ['quiet', 200],
        ['speech', 1000],
      ]),
    );
    expect(ends).toEqual([
      expect.objectContaining({
        kind: 'commit',
        why: 'pause',
        atMs: 2680,
        speechMs: 2000,
        leadMs: 500,
        trailMs: 180,
      }),
    ]);
  });

  it('runs a short line on past a sentence pause, and ends it at a longer one', () => {
    const { ends } = decide(
      pcm([
        ['quiet', 500],
        ['speech', 800],
        ['quiet', 200],
        ['speech', 300],
        ['quiet', 500],
      ]),
    );
    expect(ends).toEqual([
      expect.objectContaining({ kind: 'commit', why: 'pause', atMs: 2200, speechMs: 1100 }),
    ]);
  });

  it('ends a long line at any short pause past the soft cap', () => {
    const parts: ['speech' | 'quiet', number][] = [['quiet', 500]];
    // Speech with 100 ms breaths every second: no sentence pause.
    for (let i = 0; i < 9; i++) parts.push(['speech', 900], ['quiet', 100]);
    const { ends } = decide(pcm(parts));
    expect(ends[0]).toEqual(expect.objectContaining({ kind: 'commit', why: 'soft_cap' }));
    expect(ends[0].lineMs).toBeGreaterThanOrEqual(SOFT_CAP_MS);
    expect(ends[0].lineMs).toBeLessThan(SOFT_CAP_MS + 1000);
  });

  it('never lets a line run past the hard cap', () => {
    const { ends } = decide(
      pcm([
        ['quiet', 500],
        ['speech', HARD_CAP_MS + 2000],
      ]),
    );
    expect(ends[0]).toEqual(
      expect.objectContaining({ kind: 'commit', why: 'hard_cap', lineMs: HARD_CAP_MS }),
    );
  });

  it('drops a stretch that held nothing above the room', () => {
    const { ends } = decide(
      pcm([
        ['quiet', 500],
        ['speech', 400],
        ['quiet', 500],
        ['speech', 100, 0.005], // a rustle barely above the floor
        ['quiet', 1600],
      ]),
    );
    expect(ends.map((end) => [end.kind, end.why])).toEqual([
      ['commit', 'pause'],
      ['clear', 'noise'],
    ]);
  });

  it('keeps a short sound that rose above the room in the next line', () => {
    const { ends } = decide(
      pcm([
        ['quiet', 500],
        ['speech', 100],
        ['quiet', 1600],
        ['speech', 1600],
        ['quiet', 200],
      ]),
    );
    expect(ends).toEqual([expect.objectContaining({ kind: 'commit', why: 'pause' })]);
    expect(ends[0].lineMs).toBeGreaterThan(3000);
  });

  it('never drops a quieter voice after a loud noise (A73: a whole sentence was lost)', () => {
    const parts: ['speech' | 'quiet', number, number?][] = [['quiet', 500]];
    for (let i = 0; i < 6; i++) parts.push(['speech', 1500], ['quiet', 300]);
    // A bang, then the far voice for 2.7 s, 20 dB under the near one, then a pause.
    parts.push(['speech', 100, 3.9], ['quiet', 300], ['speech', 2700, 0.1], ['quiet', 1700]);
    const { ends } = decide(pcm(parts));
    const voice = ends.find((end) => end.atMs > 14400 && end.atMs < 15000);
    expect(voice).toEqual(expect.objectContaining({ kind: 'commit' }));
    // Nothing before the voice's line end was dropped.
    expect(ends.filter((end) => end.kind === 'clear' && end.atMs <= voice!.atMs)).toEqual([]);
  });

  it('splits the same audio the same way however it arrives', () => {
    const audio = pcm([
      ['quiet', 400],
      ['speech', 1700],
      ['quiet', 250],
      ['speech', 2200],
      ['quiet', 500],
      ['speech', 400],
      ['quiet', 700],
    ]);
    const whole = decide(audio).ends.map((end) => [end.atMs, end.kind, end.why]);
    expect(whole.length).toBe(3);
    // The transport's 150 ms flushes, and sizes that cut frames apart.
    expect(
      decide(audio, 150 * BYTES_PER_MS).ends.map((end) => [end.atMs, end.kind, end.why]),
    ).toEqual(whole);
    expect(decide(audio, 1001).ends.map((end) => [end.atMs, end.kind, end.why])).toEqual(whole);
  });

  it('tells the end of the meeting to send the open line, drop it, or do nothing', () => {
    const speaking = decide(
      pcm([
        ['quiet', 400],
        ['speech', 600],
      ]),
    ).detector;
    expect(speaking.finish()).toEqual(expect.objectContaining({ kind: 'commit', why: 'end' }));
    expect(speaking.finish()).toBeNull();
    const quiet = decide(pcm([['quiet', 600]])).detector;
    expect(quiet.finish()).toEqual(expect.objectContaining({ kind: 'clear', why: 'end' }));
  });
});

/** A leg's socket as OpenAI's server would be on the other end. */
function fakeSocket() {
  const sent: { type: string; [key: string]: unknown }[] = [];
  const socket: WebSocketLike & { deliver(message: object): void; drop(): void } = {
    readyState: 1,
    send: (data) => sent.push(JSON.parse(data)),
    close: jest.fn(),
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    deliver(message) {
      socket.onmessage?.({ data: JSON.stringify(message) });
    },
    drop() {
      socket.readyState = 3;
      socket.onclose?.({ code: 1006 });
    },
  };
  return { socket, sent };
}

function harness() {
  const legs: ReturnType<typeof fakeSocket>[] = [];
  const factory = meetingTurnEnds(
    () => {
      const leg = fakeSocket();
      legs.push(leg);
      return leg.socket;
    },
    { sampleRate: RATE },
  );
  const open = () => {
    const wrapped = factory('wss://x', []);
    const received: { type: string; [key: string]: unknown }[] = [];
    wrapped.onmessage = (event) => received.push(JSON.parse(event.data));
    const leg = legs[legs.length - 1];
    return {
      leg,
      wrapped,
      received,
      append: (audio: Buffer) =>
        wrapped.send(
          JSON.stringify({ type: 'input_audio_buffer.append', audio: audio.toString('base64') }),
        ),
      types: () => leg.sent.map((message) => message.type),
      audioMs: () =>
        leg.sent
          .filter((message) => message.type === 'input_audio_buffer.append')
          .reduce(
            (sum, message) => sum + Buffer.from(message.audio as string, 'base64').length,
            0,
          ) / BYTES_PER_MS,
    };
  };
  return { open, legs };
}

const sentence = () =>
  pcm([
    ['quiet', 300],
    ['speech', 1600],
    ['quiet', 200],
  ]);

describe('meetingTurnEnds', () => {
  it('commits each line with its speech span, and gives the transport the times', () => {
    const { open } = harness();
    const leg = open();
    leg.leg.socket.deliver({ type: 'session.created', session: {} });
    leg.append(sentence());
    // The line ends 180 ms into the pause; the pause's last 20 ms start the next line.
    expect(leg.types()).toEqual([
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'input_audio_buffer.append',
    ]);
    const commit = leg.leg.sent[1];
    // Speech ran 300–1,900 ms; the line keeps 100 ms either side.
    expect(parseTurnEventId(commit.event_id)).toEqual({ startMs: 200, endMs: 2000 });
    expect(leg.audioMs()).toBe(2100);

    leg.leg.socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'item_1' });
    expect(leg.received.slice(1)).toEqual([
      { type: 'input_audio_buffer.committed', item_id: 'item_1' },
      { type: 'input_audio_buffer.speech_started', item_id: 'item_1', audio_start_ms: 200 },
      { type: 'input_audio_buffer.speech_stopped', item_id: 'item_1', audio_end_ms: 2000 },
    ]);
  });

  it('sends each piece as real base64 audio, even where subarray gives a plain Uint8Array (React Native)', () => {
    const original = Buffer.prototype.subarray;
    Buffer.prototype.subarray = function (start?: number, end?: number) {
      return Uint8Array.prototype.subarray.call(this, start, end) as Buffer;
    };
    try {
      const { open } = harness();
      const leg = open();
      leg.leg.socket.deliver({ type: 'session.created', session: {} });
      const audio = sentence();
      leg.append(audio);
      const sent = Buffer.concat(
        leg.leg.sent
          .filter((message) => message.type === 'input_audio_buffer.append')
          .map((message) => Buffer.from(message.audio as string, 'base64')),
      );
      expect(sent.equals(audio)).toBe(true);
    } finally {
      Buffer.prototype.subarray = original;
    }
  });

  it('leaves a Deepgram or AssemblyAI socket’s audio as the transport sent it', () => {
    const { open } = harness();
    const leg = open();
    leg.leg.socket.deliver({ type: 'conversation.item.input_audio_transcription.delta' });
    leg.append(sentence());
    leg.wrapped.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    expect(leg.types()).toEqual(['input_audio_buffer.append', 'input_audio_buffer.commit']);
    expect(leg.leg.sent[1].event_id).toBeUndefined();
  });

  it('sends the open line at the end of a leg, and drops it when it held only quiet', () => {
    const speaking = harness().open();
    speaking.leg.socket.deliver({ type: 'session.created', session: {} });
    speaking.append(
      pcm([
        ['quiet', 300],
        ['speech', 700],
      ]),
    );
    speaking.wrapped.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    expect(speaking.types()).toEqual(['input_audio_buffer.append', 'input_audio_buffer.commit']);
    expect(parseTurnEventId(speaking.leg.sent[1].event_id)).not.toBeNull();

    const quiet = harness().open();
    quiet.leg.socket.deliver({ type: 'session.created', session: {} });
    quiet.append(pcm([['quiet', 700]]));
    quiet.wrapped.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    // Nothing to transcribe: the commit finds an empty buffer, which ends the leg.
    expect(quiet.types()).toEqual([
      'input_audio_buffer.append',
      'input_audio_buffer.clear',
      'input_audio_buffer.commit',
    ]);
    expect(quiet.leg.sent[2].event_id).toBeUndefined();
  });

  it('sends a dropped leg’s untranscribed lines again on the next leg (A73: an 8 s drop lost a 38 s line)', () => {
    const { open } = harness();
    const first = open();
    first.leg.socket.deliver({ type: 'session.created', session: {} });
    first.append(sentence()); // line 0, transcribed before the drop
    first.leg.socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'a' });
    first.leg.socket.deliver({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'a',
      transcript: 'One.',
    });
    first.append(sentence()); // line 1, committed but never transcribed
    first.leg.socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'b' });
    first.append(
      pcm([
        ['quiet', 100],
        ['speech', 500],
      ]),
    ); // line 2, still open
    first.leg.socket.drop();

    const second = open();
    second.leg.socket.deliver({ type: 'session.created', session: {} });
    second.append(pcm([['speech', 900]]));
    // Line 1 and the open line 2 again, then the new audio; line 0 is not sent twice.
    expect(second.types()).toEqual([
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'input_audio_buffer.append',
      'input_audio_buffer.append',
    ]);
    // Line 1 (with the 20 ms line 0 left after its end), line 2 so far, then the new audio.
    expect(second.audioMs()).toBe(20 + 2080 + 20 + 600 + 900);
    second.leg.socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'c' });
    expect(second.received).toContainEqual({
      type: 'input_audio_buffer.speech_started',
      item_id: 'c',
      // On the new leg's clock: line 1 starts after the 20 ms line 0 left behind.
      audio_start_ms: 220,
    });
  });

  it('keeps a line transcribed out of order out of the replay', () => {
    const { open } = harness();
    const first = open();
    first.leg.socket.deliver({ type: 'session.created', session: {} });
    first.append(sentence());
    first.append(sentence());
    first.leg.socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'a' });
    first.leg.socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'b' });
    first.leg.socket.deliver({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'b',
      transcript: 'Two.',
    });
    first.leg.socket.drop();

    const second = open();
    second.leg.socket.deliver({ type: 'session.created', session: {} });
    second.append(pcm([['quiet', 40]]));
    // Line a again; line b's audio still goes (the stream stays unbroken) but is cleared.
    expect(second.types()).toEqual([
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'input_audio_buffer.append',
      'input_audio_buffer.clear',
      'input_audio_buffer.append',
      'input_audio_buffer.append',
    ]);
  });

  it('sends nothing again after a leg it closed itself', () => {
    const { open } = harness();
    const first = open();
    first.leg.socket.deliver({ type: 'session.created', session: {} });
    first.append(sentence());
    first.wrapped.close();
    first.leg.socket.drop();
    const second = open();
    second.leg.socket.deliver({ type: 'session.created', session: {} });
    second.append(pcm([['quiet', 40]]));
    expect(second.types()).toEqual(['input_audio_buffer.append']);
  });
});

describe('lineClock with the phone’s line ends', () => {
  it('places each committed line exactly where its speech was in the WAV', () => {
    const lines: LineSpan[] = [];
    const clock = createLineClock({ sampleRate: RATE, onLine: (line) => lines.push(line) });
    const sockets: ReturnType<typeof fakeSocket>[] = [];
    const factory = meetingTurnEnds(
      clock.wrapFactory(() => {
        const leg = fakeSocket();
        sockets.push(leg);
        return leg.socket;
      }),
      { sampleRate: RATE },
    );
    const leg = factory('wss://x', []);
    leg.onmessage = () => {};
    // 1 s captured before the leg could send, then the sentence; all in one flush.
    const before = pcm([['quiet', 1000]]);
    const audio = Buffer.concat([before, sentence()]);
    clock.captured(audio.length);
    sockets[0].socket.deliver({ type: 'session.created', session: {} });
    leg.send(
      JSON.stringify({ type: 'input_audio_buffer.append', audio: audio.toString('base64') }),
    );
    sockets[0].socket.deliver({ type: 'input_audio_buffer.committed', item_id: 'item_1' });
    sockets[0].socket.deliver({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: 'Good morning, Daniel.',
    });
    // Speech ran 1,300–2,900 ms of the WAV; the line keeps 100 ms either side.
    expect(lines).toEqual([
      { itemId: 'L1:item_1', startMs: 1200, endMs: 3000, estimated: false, providerSpeaker: null },
    ]);
  });
});
