import { Buffer } from 'buffer';
import { createLineClock, type LineSpan } from '@/android/liveSpeakers/lineClock';
import { startRealtimeMeetingWs, type WebSocketLike } from '../RealtimeMeetingWsService';
import {
  LivePCMStreaming,
  addPcmFrameListener,
} from '../../../modules/live-pcm-streaming/src/index.android';

jest.mock('@/lib/apiClient', () => ({
  api: { post: jest.fn(async () => ({ clientSecret: 'test' })) },
}));
jest.mock('@/android/lib/apiClient', () => jest.requireMock('@/lib/apiClient'));
jest.mock('expo-network', () => ({ getNetworkStateAsync: jest.fn() }));
jest.mock('../../../modules/live-pcm-streaming/src/index.android', () => ({
  DEFAULT_SAMPLE_RATE: 24000,
  LivePCMStreaming: { start: jest.fn(async () => undefined), stop: jest.fn(async () => undefined) },
  addPcmFrameListener: jest.fn(() => ({ remove: jest.fn() })),
}));

const RATE = 24000;
const BYTES_PER_MS = (RATE * 2) / 1000;

const oldSettingsCreated = {
  type: 'session.created',
  session: {
    audio: {
      input: {
        noise_reduction: { type: 'far_field' },
        turn_detection: {
          type: 'server_vad',
          threshold: 0.3,
          prefix_padding_ms: 500,
          silence_duration_ms: 800,
        },
      },
    },
  },
};

const readySettingsCreated = {
  type: 'session.created',
  session: {
    audio: {
      input: {
        noise_reduction: null,
        turn_detection: {
          type: 'server_vad',
          threshold: 0.5,
          prefix_padding_ms: 500,
          silence_duration_ms: 500,
        },
      },
    },
  },
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}
function emitPcmFrame(bytes: Buffer) {
  const calls = jest.mocked(addPcmFrameListener).mock.calls;
  const cb = calls[calls.length - 1]?.[0];
  cb?.({ audio: bytes.toString('base64'), frameNumber: 0, timestampMs: 0 });
}

class Socket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  send = jest.fn();
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  emit(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  openReady() {
    this.open();
    this.emit(readySettingsCreated);
  }
  sentMessages(): { type?: string; audio?: string; session?: unknown }[] {
    return this.send.mock.calls.map(([data]) => JSON.parse(data as string));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
});

it('does not reject cancelled startup until native capture has stopped', async () => {
  const stopped = deferred();
  jest.mocked(LivePCMStreaming.stop).mockReturnValueOnce(stopped.promise);
  const controller = new AbortController();
  const socket = new Socket();
  let settled = false;
  const starting = startRealtimeMeetingWs(
    { signal: controller.signal },
    {},
    { wsFactory: () => socket },
  );
  const observed = starting.catch((error: unknown) => {
    settled = true;
    return error;
  });
  await flush();
  controller.abort();
  await flush();
  expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  expect(settled).toBe(false);
  stopped.resolve();
  expect(await observed).toBeInstanceOf(Error);
});

it('shares native Stop completion across abort and repeated stop calls', async () => {
  const stopped = deferred();
  jest.mocked(LivePCMStreaming.stop).mockReturnValueOnce(stopped.promise);
  const controller = new AbortController();
  const socket = new Socket();
  const starting = startRealtimeMeetingWs(
    { signal: controller.signal },
    {},
    { wsFactory: () => socket },
  );
  await flush();
  socket.openReady();
  const session = await starting;
  controller.abort();
  const first = session.stop();
  const second = session.stop();
  expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
  stopped.resolve();
  await Promise.all([first, second]);
  expect(LivePCMStreaming.stop).toHaveBeenCalledTimes(1);
});

it('closes a first socket that opens immediately before cancellation', async () => {
  const controller = new AbortController();
  const socket = new Socket();
  const starting = startRealtimeMeetingWs(
    { signal: controller.signal },
    {},
    { wsFactory: () => socket },
  );
  await flush();
  socket.openReady();
  controller.abort();
  await expect(starting).rejects.toThrow('cancelled');
  expect(socket.readyState).toBe(3);
  expect(socket.send).not.toHaveBeenCalledWith(
    expect.stringContaining('input_audio_buffer.append'),
  );
});

it('cancels cleanly while a Cloud leg is waiting for session settings', async () => {
  const controller = new AbortController();
  const socket = new Socket();
  const starting = startRealtimeMeetingWs(
    { signal: controller.signal },
    {},
    { wsFactory: () => socket },
  );
  await flush();
  socket.open();
  controller.abort();
  await expect(starting).rejects.toThrow('cancelled');
  expect(socket.readyState).toBe(3);
  expect(socket.send).not.toHaveBeenCalledWith(
    expect.stringContaining('input_audio_buffer.append'),
  );
});

it('sets every OpenAI leg up for a meeting before flushing audio (A73, 4 Dec)', async () => {
  const socket = new Socket();
  let resolved = false;
  const starting = startRealtimeMeetingWs({}, {}, { wsFactory: () => socket }).then((session) => {
    resolved = true;
    return session;
  });
  await flush();
  emitPcmFrame(Buffer.from([1, 2, 3, 4]));
  socket.open();
  await flush();
  expect(resolved).toBe(false);
  expect(socket.sentMessages()).toEqual([]);

  socket.emit(oldSettingsCreated);
  await flush();
  expect(resolved).toBe(false);
  expect(socket.sentMessages()).toEqual([
    expect.objectContaining({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            noise_reduction: null,
            turn_detection: null,
          },
        },
      },
    }),
  ]);

  socket.emit({ type: 'session.updated', session: {} });
  const session = await starting;
  expect(socket.sentMessages().map((m) => m.type)).toEqual([
    'session.update',
    'input_audio_buffer.append',
  ]);
  await session.stop();
});

it('keeps lineClock WAV timestamps at 0 ms drift when Cloud settings settle 1,000 ms after open', async () => {
  jest.useFakeTimers();
  try {
    const lines: LineSpan[] = [];
    const clock = createLineClock({ sampleRate: RATE, onLine: (line) => lines.push(line) });
    const socket = new Socket();
    const starting = startRealtimeMeetingWs(
      { sampleRate: RATE },
      {},
      { wsFactory: clock.wrapFactory(() => socket) },
    );
    await flush();

    const captureMs = (ms: number) => {
      const buf = Buffer.alloc(ms * BYTES_PER_MS);
      clock.captured(buf.length);
      emitPcmFrame(buf);
    };

    // Capture 500 ms before TCP open.
    captureMs(500);
    socket.open();

    // Capture 1,000 ms across multiple 150 ms flush intervals while waiting for OpenAI settings.
    for (let i = 0; i < 5; i += 1) {
      captureMs(200);
      jest.advanceTimersByTime(200);
    }
    expect(
      socket.sentMessages().filter((m) => m.type === 'input_audio_buffer.append'),
    ).toHaveLength(0);

    socket.emit(oldSettingsCreated);
    captureMs(200);
    expect(socket.sentMessages().map((m) => m.type)).toEqual(['session.update']);

    socket.emit({ type: 'session.updated', session: {} });
    const session = await starting;

    const appends = socket.sentMessages().filter((m) => m.type === 'input_audio_buffer.append');
    const sentBytes = appends.reduce((n, m) => n + Buffer.from(m.audio!, 'base64').length, 0);
    expect(sentBytes).toBe(1700 * BYTES_PER_MS);

    socket.emit({
      type: 'input_audio_buffer.speech_started',
      item_id: 'item_1',
      audio_start_ms: 200,
    });
    socket.emit({
      type: 'input_audio_buffer.speech_stopped',
      item_id: 'item_1',
      audio_end_ms: 900,
    });
    socket.emit({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: 'Good morning, Daniel.',
    });

    expect(lines).toEqual([
      { itemId: 'L1:item_1', startMs: 200, endMs: 900, estimated: false, providerSpeaker: null },
    ]);
    await session.stop();
  } finally {
    jest.useRealTimers();
  }
});

it('keeps flushing PCM frames across 30s of screen-off Choreographer timer freeze with zero backlog drop', async () => {
  jest.useFakeTimers();
  let nowMs = 1_000_000;
  const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
  try {
    const socket = new Socket();
    const starting = startRealtimeMeetingWs({ sampleRate: RATE }, {}, { wsFactory: () => socket });
    await flush();
    socket.openReady();
    socket.emit({ type: 'session.updated', session: {} });
    const session = await starting;

    // Simulate 30 seconds (300 x 100 ms PCM frames = 1.44 MB > 20s ring cap) WITHOUT advancing JS setInterval!
    const frameBytes = Buffer.alloc(100 * BYTES_PER_MS, 7);
    for (let i = 0; i < 300; i += 1) {
      nowMs += 100;
      emitPcmFrame(frameBytes);
    }

    const appends = socket.sentMessages().filter((m) => m.type === 'input_audio_buffer.append');
    expect(appends.length).toBeGreaterThanOrEqual(140);
    const totalSentBytes = appends.reduce(
      (sum, m) => sum + Buffer.from(m.audio!, 'base64').length,
      0,
    );
    // At most the final <150 ms frame remains buffered before stop(); zero bytes were dropped!
    expect(totalSentBytes).toBeGreaterThanOrEqual(29_900 * BYTES_PER_MS);

    await session.stop();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});
