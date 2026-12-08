import fs from 'fs';
import path from 'path';
import vm from 'vm';

interface CaptureMessage {
  type: string;
  id?: number;
  sampleRate?: number;
  data?: string;
  rms?: number;
  reason?: string;
}

interface FakeTrack {
  readyState: 'live' | 'ended';
  muted: boolean;
  stopped: boolean;
  onended: (() => void) | null;
  onmute: (() => void) | null;
  onunmute: (() => void) | null;
  stop: () => void;
}

interface AudioProcessEvent {
  inputBuffer: {
    getChannelData: (channel: number) => Float32Array;
  };
}

interface FakeProcessor {
  onaudioprocess: ((event: AudioProcessEvent) => void) | null;
  connect: () => void;
  disconnect: () => void;
}

interface FakeAudioContext {
  state: 'suspended' | 'running' | 'closed' | 'interrupted';
  sampleRate: number;
  destination: Record<string, never>;
  onstatechange: (() => void) | null;
  processor: FakeProcessor | null;
  requestedBufferSize: number | null;
  closed: boolean;
  resume: () => Promise<void>;
  close: () => Promise<void>;
  createScriptProcessor: (bufferSize: number) => FakeProcessor;
  createGain: () => { gain: { value: number }; connect: () => void; disconnect: () => void };
  createMediaStreamSource: () => { connect: () => void; disconnect: () => void };
}

function extractCaptureScript(): string {
  const swiftPath = path.join(__dirname, '../ios/WebAudioCapture.swift');
  const swiftSource = fs.readFileSync(swiftPath, 'utf8');
  const openMarker = '<!doctype html><html><body><script>';
  const closeMarker = '</script></body></html>';
  const start = swiftSource.indexOf(openMarker);
  const end = start === -1 ? -1 : swiftSource.indexOf(closeMarker, start + openMarker.length);
  if (start === -1 || end === -1) {
    throw new Error('Could not find embedded script in WebAudioCapture.swift');
  }
  return swiftSource.slice(start + openMarker.length, end).replace('\\(Int(sampleRate))', '16000');
}

function createCaptureHarness(options?: { initialMuted?: boolean; sampleRate?: number }) {
  let nowMs = 1_000;
  const messages: CaptureMessage[] = [];
  const intervals = new Map<number, { fn: () => void; periodMs: number; nextAtMs: number }>();
  let nextTimerId = 1;

  const track: FakeTrack = {
    readyState: 'live',
    muted: options?.initialMuted ?? false,
    stopped: false,
    onended: null,
    onmute: null,
    onunmute: null,
    stop() {
      track.stopped = true;
      track.readyState = 'ended';
    },
  };

  let createdContext: FakeAudioContext | null = null;

  function makeAudioContext(): FakeAudioContext {
    const context: FakeAudioContext = {
      state: 'suspended',
      sampleRate: options?.sampleRate ?? 48_000,
      destination: {},
      onstatechange: null,
      processor: null,
      requestedBufferSize: null,
      closed: false,
      async resume(): Promise<void> {
        if (context.state === 'suspended') {
          context.state = 'running';
        }
      },
      async close(): Promise<void> {
        context.closed = true;
        context.state = 'closed';
      },
      createScriptProcessor(bufferSize: number): FakeProcessor {
        const proc: FakeProcessor = {
          onaudioprocess: null,
          connect: () => {},
          disconnect: () => {},
        };
        context.requestedBufferSize = bufferSize;
        context.processor = proc;
        return proc;
      },
      createGain() {
        return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
      },
      createMediaStreamSource() {
        return { connect: () => {}, disconnect: () => {} };
      },
    };
    createdContext = context;
    return context;
  }

  const windowObj: {
    webkit: { messageHandlers: { capture: { postMessage: (msg: CaptureMessage) => void } } };
    startCapture?: (opts?: { id?: number; processing?: boolean }) => Promise<void>;
    stopCapture?: () => void;
    captureHeartbeat?: () => void;
  } = {
    webkit: {
      messageHandlers: {
        capture: {
          postMessage: (msg: CaptureMessage) => messages.push(msg),
        },
      },
    },
  };

  const sandbox = {
    window: windowObj,
    navigator: {
      audioSession: { type: 'auto' },
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }),
      },
    },
    AudioContext: function AudioContextConstructor() {
      return makeAudioContext();
    },
    performance: { now: () => nowMs },
    setInterval: (fn: () => void, periodMs: number) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, periodMs, nextAtMs: nowMs + periodMs });
      return id;
    },
    clearInterval: (id: number) => {
      intervals.delete(id);
    },
    btoa: (binary: string) => Buffer.from(binary, 'binary').toString('base64'),
    Int16Array,
    Uint8Array,
    Math,
    String,
  };

  vm.runInNewContext(extractCaptureScript(), sandbox);

  function pushSamples(amplitude: number, frameCount = 1024): void {
    const ctx = createdContext;
    if (!ctx?.processor?.onaudioprocess) {
      throw new Error('ScriptProcessorNode is not connected');
    }
    const samples = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
      samples[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
    ctx.processor.onaudioprocess({
      inputBuffer: { getChannelData: () => samples },
    });
  }

  function advanceMs(deltaMs: number): void {
    const endMs = nowMs + deltaMs;
    while (nowMs < endMs) {
      let earliest: { id: number; nextAtMs: number; fn: () => void; periodMs: number } | null =
        null;
      for (const [id, entry] of intervals.entries()) {
        if (entry.nextAtMs <= endMs && (!earliest || entry.nextAtMs < earliest.nextAtMs)) {
          earliest = { id, ...entry };
        }
      }
      if (!earliest) {
        nowMs = endMs;
        break;
      }
      nowMs = earliest.nextAtMs;
      const current = intervals.get(earliest.id);
      if (current) {
        current.nextAtMs = nowMs + current.periodMs;
        current.fn();
      }
    }
  }

  return {
    messages,
    track,
    getContext: () => createdContext,
    startCapture: async (id = 1) => {
      await windowObj.startCapture?.({ id, processing: false });
    },
    stopCapture: () => windowObj.stopCapture?.(),
    heartbeat: () => windowObj.captureHeartbeat?.(),
    pushSamples,
    advanceMs,
  };
}

describe('WebAudioCapture embedded script', () => {
  it('stays unstarted while WebKit delivers all-zero or muted buffers so startTimer can trip fallback', async () => {
    const h = createCaptureHarness({ initialMuted: true });
    expect(h.messages).toEqual([{ type: 'ready' }]);

    await h.startCapture(7);

    // Muted frames with non-zero samples and unmuted frames with 0.0 samples both stay unstarted.
    for (let i = 0; i < 10; i++) h.pushSamples(0.02);
    h.track.muted = false;
    for (let i = 0; i < 10; i++) h.pushSamples(0);

    expect(h.messages.filter((m) => m.type !== 'ready')).toEqual([]);

    // First unmuted non-zero mic buffer transitions to started and emits live PCM.
    h.pushSamples(0.03);
    const nonReady = h.messages.filter((m) => m.type !== 'ready');
    expect(nonReady).toHaveLength(2);
    expect(nonReady[0]).toEqual({ type: 'started', id: 7, sampleRate: 48_000 });
    expect(nonReady[1].type).toBe('audio');
    expect(nonReady[1].id).toBe(7);
    expect(nonReady[1].rms).toBeCloseTo(0.03, 4);
  });

  it('tolerates brief Bluetooth route mute glitches (<1.5s) without dropping the take', async () => {
    const h = createCaptureHarness();
    await h.startCapture(3);
    h.pushSamples(0.02);

    h.track.muted = true;
    h.advanceMs(600);
    h.heartbeat();
    h.pushSamples(0);
    h.advanceMs(600);
    h.heartbeat();

    // Unmutes at 1.2s (< 1.5s limit): capture continues without interruption.
    h.track.muted = false;
    h.pushSamples(0.02);
    h.advanceMs(1000);
    h.heartbeat();

    expect(h.messages.some((m) => m.type === 'interrupted' || m.type === 'failed')).toBe(false);
    expect(h.track.stopped).toBe(false);
  });

  it('interrupts with track-muted when WebKit mutes the track mid-take past 1.5s', async () => {
    const h = createCaptureHarness();
    await h.startCapture(4);
    h.pushSamples(0.02);

    h.track.muted = true;
    for (let step = 0; step < 7; step++) {
      h.advanceMs(250);
      h.heartbeat();
    }

    const terminal = h.messages.find((m) => m.type === 'interrupted');
    expect(terminal).toEqual({ type: 'interrupted', id: 4, reason: 'track-muted' });
    expect(h.track.stopped).toBe(true);
    expect(h.getContext()?.closed).toBe(true);
  });

  it('interrupts with zero-audio when WebKit stalls or feeds digital zeros mid-take past 1.5s', async () => {
    const h = createCaptureHarness();
    await h.startCapture(5);
    h.pushSamples(0.02);

    // WebKit keeps track.muted === false and context.state === 'running' while feeding 0.0.
    for (let step = 0; step < 7; step++) {
      h.pushSamples(0);
      h.advanceMs(250);
      h.heartbeat();
    }

    const terminal = h.messages.find((m) => m.type === 'interrupted');
    expect(terminal).toEqual({ type: 'interrupted', id: 5, reason: 'zero-audio' });
    expect(h.track.stopped).toBe(true);
    expect(h.getContext()?.closed).toBe(true);
  });

  it('uses a 256-sample processor block so started fires on the first ~5ms buffer and batches audio to 20ms', async () => {
    const h = createCaptureHarness({ sampleRate: 48_000 });
    await h.startCapture(9);
    expect(h.getContext()?.requestedBufferSize).toBe(256);

    // First 256-sample (~5.3ms) live block immediately posts started without waiting for 20ms.
    h.pushSamples(0.04, 256);
    expect(h.messages.filter((m) => m.type !== 'ready')).toEqual([
      { type: 'started', id: 9, sampleRate: 48_000 },
    ]);

    // Three more 256-sample blocks reach >= 320 downsampled samples (20ms) and flush one audio chunk.
    h.pushSamples(0.04, 256);
    h.pushSamples(0.04, 256);
    h.pushSamples(0.04, 256);
    const audioMsgs = h.messages.filter((m) => m.type === 'audio');
    expect(audioMsgs).toHaveLength(1);
    expect(audioMsgs[0].rms).toBeCloseTo(0.04, 4);
  });
});
