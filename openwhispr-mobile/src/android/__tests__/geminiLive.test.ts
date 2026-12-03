import { Buffer } from 'buffer';
import { FINAL_WAIT_MS, READY_WAIT_MS, openGeminiLiveDictation } from '../providers/geminiLive';

class FakeSocket {
  binaryType = '';
  sent: any[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  /** Gemini sends its JSON as binary frames. */
  reply(message: unknown) {
    const bytes = Buffer.from(JSON.stringify(message), 'utf8');
    this.onmessage?.({
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    });
  }
  get audio() {
    return this.sent.filter((m) => m.realtimeInput?.audio).map((m) => m.realtimeInput.audio);
  }
  get ended() {
    return this.sent.some((m) => m.realtimeInput?.audioStreamEnd === true);
  }
}

/** 100 ms of 16 kHz PCM16: speech (a loud tone) or silence. */
const chunk = (speech = true) => {
  const pcm = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++)
    pcm.writeInt16LE(speech ? Math.round(8000 * Math.sin(i / 3)) : 0, i * 2);
  return pcm.toString('base64');
};

let socket: FakeSocket;
const open = (options: { language?: string; terms?: string[] } = {}) =>
  openGeminiLiveDictation({
    apiKey: 'k/ey',
    ...options,
    createSocket: (url) => (socket = new FakeSocket(url)) as unknown as WebSocket,
  });
const ready = () => {
  socket.onopen?.();
  socket.reply({ setupComplete: {} });
};
const transcript = (content: Record<string, unknown>) => socket.reply({ serverContent: content });

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('connects with the key, sends setup first, and no turn-detection settings', () => {
  const live = open({ language: 'en', terms: ['OpenWhispr'] });
  expect(socket.url).toBe(
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=k%2Fey',
  );
  expect(socket.binaryType).toBe('arraybuffer');
  live.send(chunk(), true);
  expect(socket.sent).toEqual([]);
  socket.onopen?.();
  expect(socket.sent).toEqual([
    {
      setup: {
        model: 'models/gemini-3.5-transcribe-live',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: { languageCodes: ['en'], customVocabulary: ['OpenWhispr'] },
      },
    },
  ]);
});

it('leaves the language out on auto', () => {
  open({ language: 'auto' });
  socket.onopen?.();
  expect(socket.sent[0].setup.inputAudioTranscription).toEqual({});
});

it('holds audio until setupComplete, then sends it in order as 16 kHz PCM', () => {
  const live = open();
  const first = chunk();
  const second = chunk(false);
  live.send(first, true);
  socket.onopen?.();
  live.send(second, false);
  expect(socket.audio).toEqual([]);
  socket.reply({ setupComplete: {} });
  expect(socket.audio).toEqual([
    { data: first, mimeType: 'audio/pcm;rate=16000' },
    { data: second, mimeType: 'audio/pcm;rate=16000' },
  ]);
  live.send(first, true);
  expect(socket.audio).toHaveLength(3);
});

it('joins the finals and waits for the last one after audioStreamEnd', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'Hello there.' } });
  transcript({ generationComplete: true });
  live.send(chunk(), true);
  transcript({ interimInputTranscription: { text: 'how are' } });
  const result = live.finish();
  await Promise.resolve();
  expect(socket.ended).toBe(true);
  transcript({ inputTranscription: { text: 'How are you?' } });
  transcript({ generationComplete: true });
  await expect(result).resolves.toEqual({
    ok: true,
    text: 'Hello there. How are you?',
    partialKept: false,
  });
  expect(socket.closed).toBe(true);
  expect(live.stats()).toMatchObject({ audioMs: 200, turns: 2, ready: true, interims: 1 });
});

it("keeps an open turn's partial when no final comes within 3 s", async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'First.' } });
  live.send(chunk(), true);
  transcript({ interimInputTranscription: { text: 'First.Second part' } });
  const result = live.finish();
  await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
  await expect(result).resolves.toEqual({
    ok: true,
    text: 'First. Second part',
    partialKept: true,
  });
});

it('does not wait when the last turn already ended in silence', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'Done.' } });
  transcript({ generationComplete: true });
  live.send(chunk(false), false);
  await expect(live.finish()).resolves.toMatchObject({ ok: true, text: 'Done.' });
  expect(socket.ended).toBe(false);
});

it.each([1007, 1008])('a close %i before setup is a refused key', async (code) => {
  const live = open();
  socket.onclose?.({ code });
  await expect(live.finish()).resolves.toEqual({ ok: false, why: 'refused' });
});

it('any other close before setup means it never became ready', async () => {
  const live = open();
  socket.onclose?.({ code: 1006 });
  await expect(live.finish()).resolves.toEqual({ ok: false, why: 'not_ready' });
});

it('a 1008 after setup is a lost connection, not a key error', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'Partly.' } });
  socket.onclose?.({ code: 1008 });
  await expect(live.finish()).resolves.toEqual({ ok: false, why: 'lost' });
});

it('a close right after the last final keeps the transcript', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  const result = live.finish();
  await Promise.resolve();
  transcript({ inputTranscription: { text: 'All here.' } });
  transcript({ generationComplete: true });
  socket.onclose?.({ code: 1000 });
  await expect(result).resolves.toMatchObject({ ok: true, text: 'All here.' });
});

it('gives up when the session is not ready shortly after Stop', async () => {
  const live = open();
  socket.onopen?.();
  live.send(chunk(), true);
  const result = live.finish();
  await jest.advanceTimersByTimeAsync(READY_WAIT_MS);
  await expect(result).resolves.toEqual({ ok: false, why: 'not_ready' });
  expect(socket.audio).toEqual([]);
});

it('a session that stops transcribing while speech flows is stalled', async () => {
  const live = open();
  ready();
  transcript({ interimInputTranscription: { text: 'Start' } });
  for (let i = 0; i < 60; i++) live.send(chunk(), true);
  // Later transcripts can't bring back the words it missed.
  transcript({ inputTranscription: { text: 'Start and the end.' } });
  await expect(live.finish()).resolves.toEqual({ ok: false, why: 'stalled' });
});

it('long silence with no transcript is not a stall mid-take', () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'Short.' } });
  for (let i = 0; i < 80; i++) live.send(chunk(false), false);
  live.send(chunk(), true);
  expect(socket.audio).toHaveLength(82);
});

it('pads the stream with a second of silence before audioStreamEnd', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  const result = live.finish();
  await Promise.resolve();
  const sent = socket.sent.slice(-11);
  expect(
    sent.slice(0, 10).every((m) => !/[^A]/.test(m.realtimeInput.audio.data.replace(/=+$/, ''))),
  ).toBe(true);
  expect(sent[10]).toEqual({ realtimeInput: { audioStreamEnd: true } });
  transcript({ inputTranscription: { text: 'Padded.' } });
  transcript({ generationComplete: true });
  await expect(result).resolves.toMatchObject({ ok: true, text: 'Padded.' });
  // The padding is not the user's audio.
  expect(live.stats().audioMs).toBe(100);
});

it('silence after the last final keeps the transcript', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'First part.' } });
  for (let i = 0; i < 12; i++) live.send(chunk(false), false);
  const result = live.finish();
  await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
  await expect(result).resolves.toMatchObject({ ok: true, text: 'First part.' });
});

it('voice after a turn Gemini closed early is waited for, and missed words go to batch', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'Bring the updated' } });
  transcript({ generationComplete: true });
  for (let i = 0; i < 5; i++) live.send(chunk(), true);
  const result = live.finish();
  await Promise.resolve();
  expect(socket.ended).toBe(true);
  await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
  await expect(result).resolves.toEqual({ ok: false, why: 'stalled' });
});

it('voice after a closed turn that does come back is used', async () => {
  const live = open();
  ready();
  live.send(chunk(), true);
  transcript({ inputTranscription: { text: 'Bring the updated' } });
  transcript({ generationComplete: true });
  live.send(chunk(), true);
  const result = live.finish();
  await Promise.resolve();
  transcript({ inputTranscription: { text: 'mockups.' } });
  transcript({ generationComplete: true });
  await expect(result).resolves.toMatchObject({ ok: true, text: 'Bring the updated mockups.' });
});

it('untranscribed speech at Stop with no final is missing words', async () => {
  const live = open();
  ready();
  for (let i = 0; i < 20; i++) live.send(chunk(), true);
  const result = live.finish();
  await jest.advanceTimersByTimeAsync(FINAL_WAIT_MS);
  await expect(result).resolves.toEqual({ ok: false, why: 'stalled' });
});

it('an empty transcript is reported, not returned', async () => {
  const live = open();
  ready();
  live.send(chunk(false), false);
  const result = live.finish();
  await Promise.resolve();
  transcript({ generationComplete: true });
  await expect(result).resolves.toEqual({ ok: false, why: 'empty' });
});

it('cancel closes the socket and sends nothing more', () => {
  const live = open();
  ready();
  live.cancel();
  live.send(chunk(), true);
  expect(socket.closed).toBe(true);
  expect(socket.audio).toEqual([]);
});
