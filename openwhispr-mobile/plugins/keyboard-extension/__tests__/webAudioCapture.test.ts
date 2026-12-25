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
  late?: boolean;
}

interface FakeTrack {
  readyState: 'live' | 'ended';
  muted: boolean;
  stopped: boolean;
  onended: (() => void) | null;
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

function createCaptureHarness(options?: {
  initialMuted?: boolean;
  sampleRate?: number;
  deferGetUserMedia?: boolean;
}) {
  let nowMs = 1_000;
  const messages: CaptureMessage[] = [];
  const intervals = new Map<number, { fn: () => void; periodMs: number; nextAtMs: number }>();
  let nextTimerId = 1;
  let resolveGetUserMedia: (() => void) | null = null;

  const track: FakeTrack = {
    readyState: 'live',
    muted: options?.initialMuted ?? false,
    stopped: false,
    onended: null,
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
    startCapture?: (opts?: {
      id?: number;
      processing?: boolean;
      bluetooth?: boolean;
    }) => Promise<void>;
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
        getUserMedia: () => {
          const stream = {
            getTracks: () => [track],
            getAudioTracks: () => [track],
          };
          if (!options?.deferGetUserMedia) {
            return Promise.resolve(stream);
          }
          return new Promise<typeof stream>((resolve) => {
            resolveGetUserMedia = () => resolve(stream);
          });
        },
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
    const freqHz = 220;
    for (let i = 0; i < frameCount; i++) {
      samples[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / ctx.sampleRate);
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
    startCapture: async (id = 1, opts?: { processing?: boolean; bluetooth?: boolean }) => {
      await windowObj.startCapture?.({
        id,
        processing: opts?.processing ?? false,
        bluetooth: opts?.bluetooth ?? false,
      });
    },
    stopCapture: () => windowObj.stopCapture?.(),
    resolveGetUserMedia: () => resolveGetUserMedia?.(),
    heartbeat: () => windowObj.captureHeartbeat?.(),
    pushSamples,
    advanceMs,
  };
}

function decodePcm(base64: string): Int16Array {
  const buf = Buffer.from(base64, 'base64');
  return new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
}

describe('WebAudioCapture embedded script', () => {
  it('stays unstarted while WebKit delivers all-zero or muted buffers, then emits started + audio together', async () => {
    const h = createCaptureHarness({ initialMuted: true });
    expect(h.messages).toEqual([{ type: 'ready' }]);

    await h.startCapture(7);
    expect(h.getContext()?.requestedBufferSize).toBe(1024);

    // Muted frames with non-zero samples and unmuted frames with 0.0 samples both stay unstarted.
    for (let i = 0; i < 10; i++) h.pushSamples(0.02);
    h.track.muted = false;
    for (let i = 0; i < 10; i++) h.pushSamples(0);

    expect(h.messages.filter((m) => m.type !== 'ready')).toEqual([]);

    // First unmuted non-zero mic buffer transitions to started and emits live PCM in the same callback.
    h.pushSamples(0.03);
    const nonReady = h.messages.filter((m) => m.type !== 'ready');
    expect(nonReady).toHaveLength(2);
    expect(nonReady[0]).toEqual({ type: 'started', id: 7, sampleRate: 48_000 });
    expect(nonReady[1].type).toBe('audio');
    expect(nonReady[1].id).toBe(7);
    expect(nonReady[1].rms).toBeCloseTo(0.03 / Math.SQRT2, 3);
    const pcm = decodePcm(nonReady[1].data ?? '');
    expect(pcm.length).toBeGreaterThanOrEqual(341);
    expect(pcm.some((s) => Math.abs(s) > 200)).toBe(true);
  });

  it('fails fast before started on a wedged built-in mic past 1.5s while letting Bluetooth HFP wait', async () => {
    const builtIn = createCaptureHarness({ initialMuted: true });
    await builtIn.startCapture(11, { bluetooth: false });
    for (let step = 0; step < 7; step++) {
      builtIn.pushSamples(0);
      builtIn.advanceMs(250);
      builtIn.heartbeat();
    }
    expect(builtIn.messages.find((m) => m.type === 'failed')).toEqual({
      type: 'failed',
      id: 11,
      reason: 'track-muted',
    });
    expect(builtIn.track.stopped).toBe(true);

    // Bluetooth HFP link bring-up takes ~1.5-2s; do not fail prematurely before Swift's 8s startTimer.
    const bt = createCaptureHarness({ initialMuted: true });
    await bt.startCapture(12, { bluetooth: true });
    for (let step = 0; step < 10; step++) {
      bt.pushSamples(0);
      bt.advanceMs(250);
      bt.heartbeat();
    }
    expect(bt.messages.filter((m) => m.type !== 'ready')).toEqual([]);
    expect(bt.track.stopped).toBe(false);
  });

  it('tolerates brief Bluetooth route mute glitches (<1.5s) and zeroes muted PCM alongside rms', async () => {
    const h = createCaptureHarness();
    await h.startCapture(3, { bluetooth: true });
    h.pushSamples(0.02);

    h.track.muted = true;
    h.advanceMs(600);
    h.heartbeat();
    h.pushSamples(0.05);
    const mutedAudio = h.messages.filter((m) => m.type === 'audio').at(-1);
    expect(mutedAudio?.rms).toBe(0);
    // Sample 0 may carry a 1-sample downsampling tail from the prior unmuted block; the rest are digital zero.
    expect(
      Array.from(decodePcm(mutedAudio?.data ?? ''))
        .slice(1)
        .every((s) => s === 0),
    ).toBe(true);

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

  it('interrupts with zero-audio on built-in mic and audio-stalled when callbacks stop firing', async () => {
    const zeroFeed = createCaptureHarness();
    await zeroFeed.startCapture(5, { bluetooth: false });
    zeroFeed.pushSamples(0.02);

    for (let step = 0; step < 7; step++) {
      zeroFeed.pushSamples(0);
      zeroFeed.advanceMs(250);
      zeroFeed.heartbeat();
    }

    expect(zeroFeed.messages.find((m) => m.type === 'interrupted')).toEqual({
      type: 'interrupted',
      id: 5,
      reason: 'zero-audio',
    });
    expect(zeroFeed.track.stopped).toBe(true);
    expect(zeroFeed.getContext()?.closed).toBe(true);

    // Complete onaudioprocess stall (no buffers delivered at all past 1.5s) interrupts on any route.
    const stalled = createCaptureHarness();
    await stalled.startCapture(6, { bluetooth: true });
    stalled.pushSamples(0.02);
    for (let step = 0; step < 7; step++) {
      stalled.advanceMs(250);
      stalled.heartbeat();
    }
    expect(stalled.messages.find((m) => m.type === 'interrupted')).toEqual({
      type: 'interrupted',
      id: 6,
      reason: 'audio-stalled',
    });
    expect(stalled.track.stopped).toBe(true);
  });

  it('tolerates multi-second DTX digital-zero pauses on Bluetooth HFP once live audio has flowed', async () => {
    const h = createCaptureHarness({ sampleRate: 16_000 });
    await h.startCapture(9, { bluetooth: true });
    h.pushSamples(0.04);

    // 3 seconds of headset DTX digital zeros while callbacks continue arriving.
    for (let step = 0; step < 12; step++) {
      h.pushSamples(0);
      h.advanceMs(250);
      h.heartbeat();
    }

    expect(h.messages.some((m) => m.type === 'interrupted' || m.type === 'failed')).toBe(false);
    expect(h.track.stopped).toBe(false);

    // Resuming speech continues streaming cleanly with accurate 16 kHz PCM and RMS.
    h.pushSamples(0.04);
    const latest = h.messages.filter((m) => m.type === 'audio').at(-1);
    expect(latest?.rms).toBeCloseTo(0.04 / Math.SQRT2, 3);
    expect(decodePcm(latest?.data ?? '').length).toBe(1024);
  });

  it('tolerates a brief (<1.5s) mute glitch after a >1.5s Bluetooth DTX silence pause', async () => {
    const h = createCaptureHarness({ sampleRate: 16_000 });
    await h.startCapture(10, { bluetooth: true });
    h.pushSamples(0.04);

    // 2 seconds of Bluetooth DTX digital zeros (> 1.5s mutedLimitMs, < 8s zeroAudioLimitMs).
    for (let step = 0; step < 8; step++) {
      h.pushSamples(0);
      h.advanceMs(250);
      h.heartbeat();
    }

    // Brief 500ms mute glitch after the silence pause must measure mute duration, not silence duration.
    h.track.muted = true;
    for (let step = 0; step < 2; step++) {
      h.pushSamples(0);
      h.advanceMs(250);
      h.heartbeat();
    }
    h.track.muted = false;
    h.pushSamples(0.04);

    expect(h.messages.some((m) => m.type === 'interrupted' || m.type === 'failed')).toBe(false);
    expect(h.track.stopped).toBe(false);

    // A sustained (>=1.5s) mute after a DTX pause still interrupts cleanly with track-muted.
    h.track.muted = true;
    for (let step = 0; step < 6; step++) {
      h.pushSamples(0);
      h.advanceMs(250);
      h.heartbeat();
    }
    expect(h.messages.find((m) => m.type === 'interrupted')).toEqual({
      type: 'interrupted',
      id: 10,
      reason: 'track-muted',
    });
    expect(h.track.stopped).toBe(true);
  });
  it('counts a tolerated mute and the digital zeros around it separately on a built-in mic', async () => {
    const h = createCaptureHarness();
    await h.startCapture(13, { bluetooth: false });
    h.pushSamples(0.02);

    const run = (steps: number, muted: boolean) => {
      h.track.muted = muted;
      for (let step = 0; step < steps; step++) {
        h.pushSamples(0);
        h.advanceMs(250);
        h.heartbeat();
      }
    };

    // 0.5s of zeros, a 1.25s mute, then 0.75s of zeros: each is under its own 1.5s limit.
    run(2, false);
    run(5, true);
    run(3, false);
    expect(h.messages.some((m) => m.type === 'interrupted' || m.type === 'failed')).toBe(false);
    expect(h.track.stopped).toBe(false);

    // The zeros either side of the mute still add up: 0.5s more of them passes 1.5s.
    run(2, false);
    expect(h.messages.find((m) => m.type === 'interrupted')).toEqual({
      type: 'interrupted',
      id: 13,
      reason: 'zero-audio',
    });
    expect(h.track.stopped).toBe(true);
  });

  it('emits released with session id on normal stop and late getUserMedia resolution', async () => {
    const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

    const normal = createCaptureHarness();
    await normal.startCapture(21);
    normal.pushSamples(0.02);
    normal.stopCapture();
    await flushMicrotasks();
    expect(normal.messages.find((m) => m.type === 'released')).toEqual({
      type: 'released',
      id: 21,
      late: false,
    });

    const late = createCaptureHarness({ deferGetUserMedia: true });
    const pending = late.startCapture(22);
    late.stopCapture();
    await flushMicrotasks();
    expect(late.messages.some((m) => m.type === 'released')).toBe(false);
    late.resolveGetUserMedia();
    await pending;
    expect(late.track.stopped).toBe(true);
    expect(late.messages.find((m) => m.type === 'released')).toEqual({
      type: 'released',
      id: 22,
      late: true,
    });
  });
});
