import { Buffer } from 'buffer';
import {
  FINAL_WAIT_MS,
  GEMINI_LIVE_URL,
  HELD_PACE_INTERVAL_MS,
  MAX_HELD_MS,
  READY_WAIT_MS,
  REOPENED_CLICK_WAIT_MS,
  STALL_SPEECH_MS,
  openGeminiLiveDictation,
  stripCumulativePrefix,
} from '../providers/geminiLive';
import type { LiveWebSocketLike } from '../providers/liveAudio';

interface WireMessage {
  setup?: {
    model: string;
    generationConfig: { responseModalities: string[] };
    inputAudioTranscription: Record<string, unknown>;
    realtimeInputConfig?: unknown;
  };
  realtimeInput?: {
    audio?: { data: string; mimeType: string };
    audioStreamEnd?: boolean;
  };
}

class FakeGeminiSocket implements LiveWebSocketLike {
  binaryType = '';
  sent: WireMessage[] = [];
  closed = false;
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string) {
    this.sent.push(JSON.parse(data) as WireMessage);
  }

  close() {
    this.closed = true;
  }

  /** Gemini sends BidiGenerateContent frames as binary ArrayBuffer JSON. */
  replyBinary(message: unknown) {
    const bytes = Buffer.from(JSON.stringify(message), 'utf8');
    this.onmessage?.({
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    });
  }

  replyUint8(message: unknown) {
    this.onmessage?.({ data: new Uint8Array(Buffer.from(JSON.stringify(message), 'utf8')) });
  }

  get audioFrames() {
    return this.sent.filter((m) => m.realtimeInput?.audio).map((m) => m.realtimeInput!.audio!);
  }
}

/** 100 ms of 16 kHz PCM16LE: loud speech (`rms > 0.012`) or silence (`rms === 0`). */
const chunk = (speech = true, ms = 100) => {
  const samples = (16_000 * ms) / 1000;
  const pcm = Buffer.alloc(samples * 2);
  if (speech) {
    for (let i = 0; i < samples; i++) {
      pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 3)), i * 2);
    }
  }
  return pcm.toString('base64');
};

let socket: FakeGeminiSocket;
const open = (options: { language?: string; terms?: string[] } = {}) =>
  openGeminiLiveDictation({
    apiKey: 'AIza/key+1',
    ...options,
    createSocket: (url) => {
      socket = new FakeGeminiSocket(url);
      return socket;
    },
  });

const ready = () => {
  socket.onopen?.();
  socket.replyBinary({ setupComplete: {} });
};

const serverContent = (content: Record<string, unknown>) =>
  socket.replyBinary({ serverContent: content });

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('Gemini Live setup, binary frame decoding, and pre-setup audio hold', () => {
  it('connects with encoded API key, sets binaryType=arraybuffer, and sends gemini-transcribe-live-1 + VERBATIM setup without realtimeInputConfig', () => {
    const terms = Array.from({ length: 120 }, (_, i) => `term${i}`);
    const live = open({ language: 'en', terms });
    expect(socket.url).toBe(`${GEMINI_LIVE_URL}?key=AIza%2Fkey%2B1`);
    expect(socket.binaryType).toBe('arraybuffer');

    live.send(chunk(), true);
    expect(socket.sent).toEqual([]);

    socket.onopen?.();
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toEqual({
      setup: {
        model: 'models/gemini-transcribe-live-1',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {
          mode: 'VERBATIM',
          languageCodes: ['en'],
          customVocabulary: terms.slice(0, 100),
        },
      },
    });
    expect(socket.sent[0].setup?.realtimeInputConfig).toBeUndefined();

    open({ language: 'auto' });
    socket.onopen?.();
    expect(socket.sent[0].setup?.inputAudioTranscription).toEqual({ mode: 'VERBATIM' });
  });

  it('holds up to 4000ms before setupComplete, slices >100ms chunks, paces >500ms flushes, and fails if held >4000ms', async () => {
    const live = open();
    // 800ms held (one 200ms chunk split into two 100ms frames + six 100ms chunks = 8 frames).
    live.send(chunk(true, 200), true);
    for (let i = 0; i < 6; i++) live.send(chunk(), true);

    socket.onopen?.();
    expect(socket.audioFrames).toHaveLength(0);

    socket.replyUint8({ setupComplete: {} });
    // First 500ms (5 frames) leave immediately; remaining 3 frames are paced.
    expect(socket.audioFrames).toHaveLength(5);
    expect(socket.audioFrames.every((f) => Buffer.byteLength(f.data, 'base64') <= 3200)).toBe(true);

    await jest.advanceTimersByTimeAsync(HELD_PACE_INTERVAL_MS * 3);
    expect(socket.audioFrames).toHaveLength(8);
    live.cancel();

    // Exceeding MAX_HELD_MS (4000ms) before setupComplete fails early as not_ready.
    const stalledHandshake = open();
    for (let i = 0; i < MAX_HELD_MS / 100 + 1; i++) {
      stalledHandshake.send(chunk(), true);
    }
    await expect(stalledHandshake.finish()).resolves.toEqual({ ok: false, why: 'not_ready' });
  });

  it('returns not_ready after 1500ms if setupComplete never arrives after Stop', async () => {
    const live = open();
    socket.onopen?.();
    live.send(chunk(), true);
    const done = live.finish();
    await jest.advanceTimersByTimeAsync(READY_WAIT_MS);
    await expect(done).resolves.toEqual({ ok: false, why: 'not_ready' });
  });

  it('encodes valid base64 across single and >500ms split chunks on Hermes where Buffer.prototype.subarray returns Uint8Array', async () => {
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

    const live = open();
    const singleRaw = Buffer.from(chunk(true, 100), 'base64');
    const splitRaw = Buffer.from(chunk(true, 550), 'base64');
    live.send(singleRaw.toString('base64'), true);
    live.send(splitRaw.toString('base64'), true);

    ready();
    await jest.advanceTimersByTimeAsync(HELD_PACE_INTERVAL_MS * 3);

    expect(socket.audioFrames).toHaveLength(7); // 1 x 100ms + 5 x 100ms + 1 x 50ms
    for (const frame of socket.audioFrames) {
      expect(frame.data).not.toMatch(/^\d+(,\d+)+$/);
      expect(frame.data).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    }
    const sentBytes = Buffer.concat(socket.audioFrames.map((f) => Buffer.from(f.data, 'base64')));
    expect(sentBytes.equals(Buffer.concat([singleRaw, splitRaw]))).toBe(true);
    live.cancel();
  });
});

describe('Cumulative prefix stripping & CJK segment joining', () => {
  it('anchors prefix stripping at completed[0], preserves repeated single-turn utterances, and respects word boundaries', () => {
    expect(stripCumulativePrefix('First.Second part', ['First.'])).toBe('Second part');
    expect(stripCumulativePrefix('First. Second. Third', ['First.', 'Second.'])).toBe('Third');
    expect(stripCumulativePrefix('First. Second.', ['First.', 'Second.'])).toBe('');
    // Repeated single-turn utterance ("Yeah." then "Yeah.") is preserved, not stripped to empty.
    expect(stripCumulativePrefix('Yeah.', ['Yeah.'])).toBe('Yeah.');
    // Unanchored suffix match (completed[1] === "yes") must NOT strip "yes" from "yes please".
    expect(stripCumulativePrefix('yes please', ["Let's check", 'yes'])).toBe('yes please');
    expect(stripCumulativePrefix('catalog', ['cat'])).toBe('catalog');
    expect(stripCumulativePrefix('你好世界', ['你好'])).toBe('世界');
  });

  it('preserves a second "Yeah." turn and "yes please" after ["Let\'s check", "yes"] on finish timeout', async () => {
    const repeated = open({ language: 'en' });
    ready();
    repeated.send(chunk(), true);
    serverContent({ inputTranscription: { text: 'Yeah.' } });
    serverContent({ generationComplete: true });
    repeated.send(chunk(), true);
    serverContent({ interimInputTranscription: { text: 'Yeah.' } });
    const repeatedDone = repeated.finish();
    await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
    await expect(repeatedDone).resolves.toEqual({
      ok: true,
      text: 'Yeah. Yeah.',
      partialKept: true,
    });

    const unanchored = open({ language: 'en' });
    ready();
    unanchored.send(chunk(), true);
    serverContent({ inputTranscription: { text: "Let's check" } });
    serverContent({ inputTranscription: { text: 'yes' } });
    serverContent({ interimInputTranscription: { text: 'yes please' } });
    const unanchoredDone = unanchored.finish();
    await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
    await expect(unanchoredDone).resolves.toEqual({
      ok: true,
      text: "Let's check yes yes please",
      partialKept: true,
    });
  });

  it('joins CJK turns without spaces and strips cumulative open-turn partials at finish timeout', async () => {
    const cjk = open({ language: 'zh' });
    ready();
    cjk.send(chunk(), true);
    serverContent({ inputTranscription: { text: '今天' } });
    serverContent({ generationComplete: true });
    cjk.send(chunk(), true);
    serverContent({ interimInputTranscription: { text: '今天天氣很好' } });

    const done = cjk.finish();
    await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
    await expect(done).resolves.toEqual({
      ok: true,
      text: '今天天氣很好',
      partialKept: true,
    });
  });
});

describe('0ms settle, #3608 450ms click-reopen probe, and VoiceMeter stall fallback', () => {
  it('settles in 0ms when turnEnded && untranscribedSpeechMs < 200, sending audioStreamEnd without silence padding', async () => {
    const live = open();
    ready();
    live.send(chunk(), true);
    serverContent({ inputTranscription: { text: 'Already finished.' } });
    serverContent({ generationComplete: true });
    live.send(chunk(false), false);

    // Resolves without advancing timers at all (0ms wait) and sends only the 2 real chunks + audioStreamEnd!
    await expect(live.finish()).resolves.toEqual({
      ok: true,
      text: 'Already finished.',
      partialKept: false,
    });
    expect(socket.audioFrames).toHaveLength(2);
    expect(socket.sent[socket.sent.length - 1]).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });
  });

  it('probes at most 450ms when 1-2 loud Stop-tap chunks reopen a completed turn without a partial (#3608)', async () => {
    const live = open();
    ready();
    live.send(chunk(), true);
    serverContent({ inputTranscription: { text: 'Send the report.' } });
    serverContent({ generationComplete: true });

    // Single loud Stop-tap chunk reopens turnEnded with no partial.
    live.send(chunk(true), true);
    const done = live.finish();
    await Promise.resolve();

    let settled = false;
    void done.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(REOPENED_CLICK_WAIT_MS - 50);
    expect(settled).toBe(false);

    // Settles right at 450ms (well before 2000ms FINAL_WAIT_MS) and does NOT treat the single tap as missed speech!
    await jest.advanceTimersByTimeAsync(50);
    await expect(done).resolves.toEqual({
      ok: true,
      text: 'Send the report.',
      partialKept: false,
    });
  });

  it('extends to the full 2000ms wait if a real partial arrives during the 450ms click-reopen probe', async () => {
    const live = open();
    ready();
    live.send(chunk(), true);
    serverContent({ inputTranscription: { text: 'Bring the updated' } });
    serverContent({ generationComplete: true });

    live.send(chunk(true), true);
    const done = live.finish();
    await Promise.resolve();

    await jest.advanceTimersByTimeAsync(200);
    serverContent({ interimInputTranscription: { text: 'mock' } });

    await jest.advanceTimersByTimeAsync(500);
    serverContent({ inputTranscription: { text: 'mockups.' } });
    serverContent({ generationComplete: true });

    await expect(done).resolves.toEqual({
      ok: true,
      text: 'Bring the updated mockups.',
      partialKept: false,
    });
  });

  it('waits full 2000ms and rejects as stalled when >=3 sustained voiced chunks (>=300ms) go untranscribed after a closed turn', async () => {
    const live = open();
    ready();
    live.send(chunk(), true);
    serverContent({ inputTranscription: { text: 'Bring the updated' } });
    serverContent({ generationComplete: true });

    // 300ms (3 consecutive loud voiced chunks) -> sustained speech, not a tap click.
    for (let i = 0; i < 3; i++) live.send(chunk(true), true);

    const done = live.finish();
    await Promise.resolve();

    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await jest.advanceTimersByTimeAsync(REOPENED_CLICK_WAIT_MS + 100);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
    await expect(done).resolves.toEqual({ ok: false, why: 'stalled' });
  });

  it('aborts mid-take with stalled after 6000ms of voiced speech without any transcript, while ignoring long silence', async () => {
    const quiet = open();
    ready();
    quiet.send(chunk(), true);
    serverContent({ inputTranscription: { text: 'Okay.' } });
    for (let i = 0; i < 80; i++) quiet.send(chunk(false), false);
    expect(socket.audioFrames).toHaveLength(81);
    quiet.cancel();

    const stalled = open();
    const closeSpy = jest.spyOn(socket, 'close');
    ready();
    for (let i = 0; i < STALL_SPEECH_MS / 100; i++) {
      stalled.send(chunk(true), true);
    }
    // Dead socket is closed immediately when the 6s mid-take stall fires, before Stop (`finish()`).
    expect(socket.closed).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    // Subsequent late transcript cannot recover dropped mid-take speech.
    serverContent({ inputTranscription: { text: 'Too late.' } });
    await expect(stalled.finish()).resolves.toEqual({ ok: false, why: 'stalled' });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('maps pre-setup 1007/1008 & HTTP 401 to refused, records safe errorCode/closeCode, and settles immediately on cancel()', async () => {
    const refused = open();
    socket.onclose?.({ code: 1008 });
    await expect(refused.finish()).resolves.toEqual({ ok: false, why: 'refused' });
    expect(refused.stats()).toMatchObject({ closeCode: 1008 });

    const upgradeRefused = open();
    socket.onerror?.({});
    socket.onclose?.({
      code: 1006,
      reason: "Expected HTTP 101 response but was '401 Unauthorized'",
    });
    await expect(upgradeRefused.finish()).resolves.toEqual({ ok: false, why: 'refused' });
    expect(upgradeRefused.stats()).toMatchObject({ errorCode: 'http_401', closeCode: 1006 });

    const serverErr = open();
    socket.onopen?.();
    socket.replyBinary({
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'Raw message text that must never enter errorCode!',
      },
    });
    await expect(serverErr.finish()).resolves.toEqual({ ok: false, why: 'refused' });
    expect(serverErr.stats()).toMatchObject({ errorCode: 'INVALID_ARGUMENT' });

    const dropped = open();
    ready();
    dropped.send(chunk(), true);
    serverContent({ inputTranscription: { text: 'Partial take.' } });
    socket.onclose?.({ code: 1006 });
    await expect(dropped.finish()).resolves.toEqual({ ok: false, why: 'lost' });
    expect(dropped.stats()).toMatchObject({ closeCode: 1006 });

    const silent = open();
    ready();
    silent.send(chunk(false), false);
    const silentDone = silent.finish();
    await Promise.resolve();
    serverContent({ generationComplete: true });
    await expect(silentDone).resolves.toEqual({ ok: false, why: 'empty' });

    const cancelled = open();
    ready();
    cancelled.send(chunk(), true);
    const pending = cancelled.finish();
    await Promise.resolve();
    cancelled.cancel();
    expect(socket.closed).toBe(true);
    expect(socket.onmessage).toBeNull();
    await expect(pending).resolves.toEqual({ ok: false, why: 'lost' });
  });
});
