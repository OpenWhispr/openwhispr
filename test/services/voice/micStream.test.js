const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../../src/services/voice/micStream.ts");

function installMicGlobals(t, { getUserMedia, addModule } = {}) {
  const saved = {
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    URL: globalThis.URL,
  };
  const workletNodes = [];
  const streams = [];
  const contexts = [];
  let revoked = 0;

  const makeTrack = () => {
    const listeners = new Map();
    return {
      readyState: "live",
      stopped: false,
      stop() {
        this.stopped = true;
      },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type) {
        listeners.delete(type);
      },
      emit(type) {
        listeners.get(type)?.();
      },
    };
  };

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          if (getUserMedia) return getUserMedia(constraints, makeTrack);
          const track = makeTrack();
          const stream = {
            constraints,
            tracks: [track],
            getTracks: () => [track],
            getAudioTracks: () => [track],
          };
          streams.push(stream);
          return stream;
        },
      },
    },
  });

  globalThis.AudioContext = class FakeAudioContext {
    constructor(options) {
      this.options = options;
      this.state = "running";
      this.closed = false;
      this.audioWorklet = {
        addModule: async (url) => {
          if (addModule) return addModule(url);
        },
      };
      contexts.push(this);
    }
    createMediaStreamSource(stream) {
      return {
        stream,
        connected: [],
        connect(target) {
          this.connected.push(target);
        },
        disconnect() {},
      };
    }
    createAnalyser() {
      return { fftSize: 0, getFloatTimeDomainData() {} };
    }
    async close() {
      this.closed = true;
    }
  };

  globalThis.AudioWorkletNode = class FakeAudioWorkletNode {
    constructor(context, name, options) {
      this.context = context;
      this.name = name;
      this.options = options;
      this.port = { onmessage: null };
      workletNodes.push(this);
    }
    disconnect() {}
  };

  const origCreate = globalThis.URL.createObjectURL;
  const origRevoke = globalThis.URL.revokeObjectURL;
  globalThis.URL.createObjectURL = () => "blob:voice-worklet";
  globalThis.URL.revokeObjectURL = () => {
    revoked += 1;
  };

  t.after(() => {
    if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
    else delete globalThis.navigator;
    globalThis.AudioContext = saved.AudioContext;
    globalThis.AudioWorkletNode = saved.AudioWorkletNode;
    globalThis.URL.createObjectURL = origCreate;
    globalThis.URL.revokeObjectURL = origRevoke;
  });

  return { workletNodes, streams, contexts, getRevoked: () => revoked };
}

test("startMicStream downmixes explicitly to mono, keeps AGC off, and cleans up on stop", async (t) => {
  const { startMicStream } = await load();
  const env = installMicGlobals(t);
  const frames = [];
  let ended = 0;

  const mic = await startMicStream({
    deviceId: "usb-2ch",
    onFrame: (frame) => frames.push(frame),
    onEnded: () => {
      ended += 1;
    },
  });

  assert.deepEqual(env.streams[0].constraints.audio, {
    deviceId: { exact: "usb-2ch" },
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: false,
  });
  assert.deepEqual(env.workletNodes[0].options, {
    channelCount: 1,
    channelCountMode: "explicit",
  });
  assert.equal(env.getRevoked(), 1);
  // Capture only, so it never holds the output device (#2270).
  assert.deepEqual(env.contexts[0].options, {
    sampleRate: 16000,
    latencyHint: "interactive",
    sinkId: { type: "none" },
  });

  env.workletNodes[0].port.onmessage({ data: new Float32Array([0.1, 0.2]) });
  assert.equal(frames.length, 1);

  env.streams[0].tracks[0].emit("ended");
  assert.equal(ended, 1);

  await mic.stop();
  assert.equal(env.streams[0].tracks[0].stopped, true);
  assert.equal(env.contexts[0].closed, true);
});

for (const loss of ["ended", "removed"]) {
  test(`startup cleans up when the microphone track is ${loss} during worklet loading`, async (t) => {
    const { startMicStream } = await load();
    const env = installMicGlobals(t, {
      addModule: async () => {
        const stream = env.streams[0];
        if (loss === "removed") {
          stream.getAudioTracks = () => [];
        } else {
          const track = stream.tracks[0];
          track.readyState = "ended";
          track.emit("ended");
        }
      },
    });
    await assert.rejects(startMicStream({ onFrame() {} }), /Microphone unavailable/);
    assert.equal(env.streams[0].tracks[0].stopped, true);
    assert.equal(env.contexts[0].closed, true);
    assert.equal(env.getRevoked(), 1);
  });
}

test("a disconnect error during stop still releases the microphone and audio context", async (t) => {
  const { startMicStream } = await load();
  const env = installMicGlobals(t);
  const mic = await startMicStream({ onFrame() {} });
  env.workletNodes[0].disconnect = () => {
    throw new Error("device lost");
  };
  await assert.rejects(mic.stop(), /device lost/);
  assert.equal(env.streams[0].tracks[0].stopped, true);
  assert.equal(env.contexts[0].closed, true);
});

for (const stage of ["context", "url", "analyser"]) {
  test(`a failed ${stage} during call setup releases the acquired microphone`, async (t) => {
    const { startMicStream } = await load();
    const env = installMicGlobals(t);
    const failure = new Error("audio setup failed");
    if (stage === "context") {
      globalThis.AudioContext = class {
        constructor() {
          throw failure;
        }
      };
    } else if (stage === "url") {
      globalThis.URL.createObjectURL = () => {
        throw failure;
      };
    } else {
      globalThis.AudioContext.prototype.createAnalyser = () => {
        throw failure;
      };
    }
    await assert.rejects(startMicStream({ onFrame() {} }), failure);
    assert.equal(env.streams[0].tracks[0].stopped, true);
    if (stage !== "context") assert.equal(env.contexts[0].closed, true);
    assert.equal(env.getRevoked(), stage === "analyser" ? 1 : 0);
  });
}

test("startMicStream falls back to default mic on OverconstrainedError and releases resources on worklet error", async (t) => {
  const { startMicStream } = await load();
  const seen = [];
  const tracks = [];
  const env = installMicGlobals(t, {
    getUserMedia: async (constraints, makeTrack) => {
      seen.push(constraints.audio);
      if (constraints.audio.deviceId) {
        throw Object.assign(new Error(""), { name: "OverconstrainedError" });
      }
      const track = makeTrack();
      tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    addModule: async () => {
      throw new Error("worklet failed");
    },
  });

  await assert.rejects(
    () => startMicStream({ deviceId: "stale-id", onFrame: () => {} }),
    /worklet failed/
  );
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].deviceId, { exact: "stale-id" });
  assert.equal(seen[1].deviceId, undefined);
  assert.equal(tracks[0].stopped, true);
  assert.equal(env.contexts[0].closed, true);
  assert.equal(env.getRevoked(), 1);
});
