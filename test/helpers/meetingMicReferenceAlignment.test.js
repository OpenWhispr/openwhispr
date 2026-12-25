const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const micGate = require("../../src/helpers/meetingMicGate");

// Runs the real mic alignment and sendMeetingAudio from ipcHandlers.js with
// only the echo detector, the watchdog and the stream dispatch replaced.
const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");

const sliceBetween = (startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return source.slice(start, end);
};

function harness({ aec, options = null, detector = null, realDispatch = false } = {}) {
  let now = 1_000_000;
  const dispatched = [];
  const dispatchedCapturedAt = [];
  const analyzed = [];
  const micWireFrames = [];
  const { sendMeetingStreamingAudio } = require("../../src/helpers/meetingStreamingProviders");
  const context = {
    effectivePolicyManager: { getCurrent: () => ({ success: true, managed: false }) },
    app: { getVersion: () => "1.11.1" },
    productOperationAllowed: require("../../src/helpers/productPolicy").productOperationAllowed,
    meetingConnectionOptions: options,
    meetingClockByPcm: new WeakMap(),
    ...require("../../src/helpers/meetingCaptureClock"),
    Buffer,
    _audioFeaturePolicy: { activeFailure: () => null },
    Date: { now: () => now },
    ...micGate,
    sendMeetingStreamingAudio,
    debugLogger: { debug() {}, error() {}, warn() {}, info() {} },
    meetingPendingMicChunks: [],
    meetingPendingAnalysisMicChunks: [],
    meetingSystemAudioStrategy: null,
    meetingSystemChunkReceivedAt: null,
    meetingAecEnabled: !!aec,
    meetingAecManager: aec,
    meetingLocalMode: false,
    meetingLiveSpeakerActive: false,
    meetingDiarizationStream: { write() {} },
    meetingSystemAudioHeard: true,
    clearMeetingSystemAudioSilenceTimer() {},
    meetingSustainedSystemAudio: { recordChunk: () => false },
    MEETING_PCM_BYTES_PER_MS: 48,
    MEETING_MIC_BLEED_LOOKBACK_MS: 500,
    MEETING_MIC_STATS_LOG_LIMIT: 0,
    meetingMicStatsLogCount: 0,
    meetingSendCounts: { mic: 0, system: 0 },
    meetingReconnectPromise: null,
    meetingReconnectReplaySources: new Set(),
    requeueUnsentMeetingAudio() {},
    queueMeetingReconnectAudio() {},
    _meetingHallucinationGuard: { recordAudioActivity() {} },
    _meetingMicStreaming: {
      isConnected: true,
      ws: { readyState: 1 },
      audioBytesSent: 0,
      sendAudio: (buf) => (micWireFrames.push(Buffer.from(buf)), true),
    },
    _meetingSystemStreaming: {
      isConnected: true,
      ws: { readyState: 1 },
      audioBytesSent: 0,
      sendAudio: () => true,
    },
    meetingSystemAudioWatchdog: { recordChunk() {} },
    meetingEchoLeakDetector: detector ?? {
      recordSystemChunk() {},
      analyzeMicChunk: (_buffer, at) => {
        analyzed.push(at);
        return { shouldMute: false };
      },
    },
    ...(realDispatch
      ? {}
      : {
          dispatchMeetingAudioBuffer: (buffer, source, _synthetic, capturedAt) => {
            if (source === "mic") {
              dispatched.push(String(buffer));
              dispatchedCapturedAt.push(capturedAt);
            }
          },
        }),
  };
  vm.createContext(context);
  vm.runInContext(
    `
    ${sliceBetween("const MEETING_MIC_REFERENCE_ALIGNMENT_MS =", "const MEETING_STARTUP_WARMUP_MS =")}
    ${realDispatch ? sliceBetween("const dispatchMeetingAudioBuffer =", "const stopMeetingAec =") : ""}
    ${sliceBetween("const flushPendingMeetingMicChunks =", "const stopLiveSpeakerIdentification =")}
    ${sliceBetween("const sendMeetingAudio =", "// The Windows helper reports capture_silent")}
    globalThis.api = {
      setStrategy: setMeetingSystemAudioStrategy,
      system: (buf = Buffer.alloc(4)) => sendMeetingAudio(buf, "system"),
      mic: (text, capturedAt = null) =>
        sendMeetingAudio(Buffer.isBuffer(text) ? text : Buffer.from(text), "mic", false, capturedAt),
    };
    `,
    context
  );
  return {
    api: context.api,
    context,
    analyzed,
    dispatched,
    dispatchedCapturedAt,
    micWireFrames,
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
  };
}

test("each capture holds the mic only as long as its reference lags", () => {
  for (const [strategy, holdMs] of [
    ["native", 320],
    ["wasapi-loopback", 160],
    ["pipewire-loopback", 100],
    ["loopback", 0],
    ["unsupported", 0],
  ]) {
    const { api, dispatched, advance } = harness();
    api.setStrategy(strategy);
    api.system();
    api.mic("a");
    if (holdMs > 0) {
      advance(holdMs - 1);
      api.system();
      assert.deepEqual(dispatched, [], strategy);
      advance(1);
      api.system();
    }
    assert.deepEqual(dispatched, ["a"], strategy);
  }
});

test("a reference that went quiet stops holding the mic, releasing what it held first", () => {
  const { api, dispatched, advance } = harness();
  api.setStrategy("wasapi-loopback");
  api.system();
  api.mic("a");

  advance(1000);
  api.mic("b");

  assert.deepEqual(dispatched, ["a", "b"]);
});

test("a capture that falls back releases the mic it was holding", () => {
  const { api, dispatched } = harness();
  api.setStrategy("wasapi-loopback");
  api.system();
  api.mic("a");
  api.mic("b");
  assert.deepEqual(dispatched, []);

  api.setStrategy("loopback");

  assert.deepEqual(dispatched, ["a", "b"]);
});

test("a fallback releases held mic even after the wall clock steps back", () => {
  const { api, dispatched, advance } = harness();
  api.setStrategy("wasapi-loopback");
  api.system();
  api.mic("a");

  advance(-5000);
  api.setStrategy("loopback");

  assert.deepEqual(dispatched, ["a"]);
});

test("headphone auto-detection skips alignment once system audio is probed with no bleed, and re-enables if bleed appears", () => {
  let probed = false;
  let bleed = false;
  let now = 1_000_000;
  const dispatched = [];
  const analyzed = [];
  const context = {
    effectivePolicyManager: { getCurrent: () => ({ success: true, managed: false }) },
    app: { getVersion: () => "1.11.1" },
    productOperationAllowed: require("../../src/helpers/productPolicy").productOperationAllowed,
    meetingConnectionOptions: null,
    Buffer,
    _audioFeaturePolicy: { activeFailure: () => null },
    Date: { now: () => now },
    ...micGate,
    meetingPendingMicChunks: [],
    meetingPendingAnalysisMicChunks: [],
    meetingSystemAudioStrategy: null,
    meetingSystemChunkReceivedAt: null,
    meetingAecEnabled: false,
    meetingLocalMode: false,
    meetingLiveSpeakerActive: false,
    meetingDiarizationStream: { write() {} },
    meetingClockByPcm: new WeakMap(),
    ...require("../../src/helpers/meetingCaptureClock"),
    meetingSystemAudioHeard: true,
    clearMeetingSystemAudioSilenceTimer() {},
    meetingSustainedSystemAudio: { recordChunk: () => false },
    MEETING_PCM_BYTES_PER_MS: 48,
    meetingSystemAudioWatchdog: { recordChunk() {} },
    meetingEchoLeakDetector: {
      recordSystemChunk() {},
      analyzeMicChunk: (buf) => {
        analyzed.push(String(buf));
        return { shouldMute: false };
      },
      hasProbedSystemAudio: () => probed,
      hasRecentBleed: () => bleed,
    },
    dispatchMeetingAudioBuffer: (buffer, source) => {
      if (source === "mic") dispatched.push(String(buffer));
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `
    ${sliceBetween("const MEETING_MIC_REFERENCE_ALIGNMENT_MS =", "const MEETING_STARTUP_WARMUP_MS =")}
    ${sliceBetween("const flushPendingMeetingMicChunks =", "const stopLiveSpeakerIdentification =")}
    ${sliceBetween("const sendMeetingAudio =", "// The Windows helper reports capture_silent")}
    globalThis.api = {
      setStrategy: setMeetingSystemAudioStrategy,
      system: () => sendMeetingAudio(Buffer.alloc(4), "system"),
      mic: (text) => sendMeetingAudio(Buffer.from(text), "mic"),
    };
    `,
    context
  );

  context.api.setStrategy("native");
  context.api.system();

  // Once probed with no bleed (headphones), mic dispatches immediately with 0 ms delay
  // while still queueing analysisOnly so a later unplug is caught.
  probed = true;
  context.api.mic("headphone");
  assert.deepEqual(dispatched, ["headphone"]);
  assert.deepEqual(analyzed, []);

  now += 320;
  context.api.system();
  assert.deepEqual(analyzed, ["headphone"]);

  // If bleed appears later (user switched to speakers), alignment automatically re-enables.
  bleed = true;
  context.api.mic("speaker");
  assert.deepEqual(dispatched, ["headphone"]);
  now += 320;
  context.api.system();
  assert.deepEqual(dispatched, ["headphone", "speaker"]);
});

test("echo cancellation gets the mic only once its reference could have arrived", () => {
  const fed = [];
  const { api, dispatched, advance } = harness({
    aec: {
      processSystemBuffer: () => true,
      processMicBuffer: (buffer) => fed.push(String(buffer)) > 0,
    },
  });
  api.setStrategy("wasapi-loopback");
  api.system();
  api.mic("a");

  advance(159);
  api.system();
  assert.deepEqual(fed, []);

  advance(1);
  api.system();
  assert.deepEqual(fed, ["a"]);
  // The cleaned audio comes back from the helper; the raw chunk never goes out.
  assert.deepEqual(dispatched, []);
});

test("a mic chunk the AEC helper can't take goes out unprocessed", () => {
  const { api, context, dispatched, advance } = harness({
    aec: { processSystemBuffer: () => true, processMicBuffer: () => false },
  });
  api.setStrategy("wasapi-loopback");
  api.system();
  api.mic("a");
  advance(160);
  api.system();

  assert.deepEqual(dispatched, ["a"]);
  assert.equal(context.meetingAecEnabled, false);
});

test("buffered startup mic audio releases at once under AEC and preserves capture time", () => {
  const fed = [];
  const { api, analyzed, dispatched, now } = harness({
    aec: {
      processSystemBuffer: () => true,
      processMicBuffer: (buffer) => fed.push(String(buffer)) > 0,
    },
  });
  api.setStrategy("wasapi-loopback");
  api.system();

  const startupCapturedAt = now() - 3000;
  api.mic("startup", startupCapturedAt);
  assert.deepEqual(fed, ["startup"]);
  assert.deepEqual(analyzed, []);
  assert.deepEqual(dispatched, []);

  // If the AEC helper refuses a buffered startup chunk, fallback keeps capturedAt.
  const fallback = harness({
    aec: { processSystemBuffer: () => true, processMicBuffer: () => false },
  });
  fallback.api.setStrategy("wasapi-loopback");
  fallback.api.system();
  fallback.api.mic("fallback", startupCapturedAt);
  assert.deepEqual(fallback.dispatched, ["fallback"]);
  assert.deepEqual(fallback.dispatchedCapturedAt, [startupCapturedAt]);
  assert.deepEqual(fallback.analyzed, [startupCapturedAt]);
});

test("Sarvam live mic chunks wait the full reference hold despite first-sample backdating", () => {
  const { api, dispatched, dispatchedCapturedAt, advance, now } = harness({
    options: { provider: "sarvam-realtime" },
  });
  api.setStrategy("wasapi-loopback");
  api.system();

  // 4800 bytes = 100 ms of 24 kHz mono PCM16; Sarvam stamps first-sample at now - 100 ms.
  const expectedFirstSampleAt = now() - 100;
  api.mic(Buffer.alloc(4800));

  advance(159);
  api.system();
  assert.deepEqual(dispatched, []);

  advance(1);
  api.system();
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatchedCapturedAt, [expectedFirstSampleAt]);
});

test("delayed analysisOnly chunks stay isolated and never block or reorder undispatched mic chunks", () => {
  let probed = true;
  let bleed = false;
  let now = 1_000_000;
  const dispatched = [];
  const analyzed = [];
  const context = {
    effectivePolicyManager: { getCurrent: () => ({ success: true, managed: false }) },
    app: { getVersion: () => "1.11.1" },
    productOperationAllowed: require("../../src/helpers/productPolicy").productOperationAllowed,
    meetingConnectionOptions: null,
    Buffer,
    _audioFeaturePolicy: { activeFailure: () => null },
    Date: { now: () => now },
    ...micGate,
    meetingPendingMicChunks: [],
    meetingPendingAnalysisMicChunks: [],
    meetingSystemAudioStrategy: null,
    meetingSystemChunkReceivedAt: null,
    meetingAecEnabled: false,
    meetingLocalMode: false,
    meetingLiveSpeakerActive: false,
    meetingDiarizationStream: { write() {} },
    meetingClockByPcm: new WeakMap(),
    ...require("../../src/helpers/meetingCaptureClock"),
    meetingSystemAudioHeard: true,
    clearMeetingSystemAudioSilenceTimer() {},
    meetingSustainedSystemAudio: { recordChunk: () => false },
    MEETING_PCM_BYTES_PER_MS: 48,
    meetingSystemAudioWatchdog: { recordChunk() {} },
    meetingEchoLeakDetector: {
      recordSystemChunk() {},
      analyzeMicChunk: (buf) => {
        analyzed.push(String(buf));
        return { shouldMute: false };
      },
      hasProbedSystemAudio: () => probed,
      hasRecentBleed: () => bleed,
    },
    dispatchMeetingAudioBuffer: (buffer, source) => {
      if (source === "mic") dispatched.push(String(buffer));
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `
    ${sliceBetween("const MEETING_MIC_REFERENCE_ALIGNMENT_MS =", "const MEETING_STARTUP_WARMUP_MS =")}
    ${sliceBetween("const flushPendingMeetingMicChunks =", "const stopLiveSpeakerIdentification =")}
    ${sliceBetween("const sendMeetingAudio =", "// The Windows helper reports capture_silent")}
    globalThis.api = {
      setStrategy: setMeetingSystemAudioStrategy,
      system: () => sendMeetingAudio(Buffer.alloc(4), "system"),
      mic: (text) => sendMeetingAudio(Buffer.from(text), "mic"),
    };
    `,
    context
  );

  context.api.setStrategy("native");
  context.api.system();

  // 1. Headphone mode: "hp" dispatches immediately and waits in analysis queue for 320 ms.
  context.api.mic("hp");
  assert.deepEqual(dispatched, ["hp"]);
  assert.deepEqual(analyzed, []);

  // 2. Bleed appears briefly at t+100: "held" enters the real undispatched queue.
  now += 100;
  bleed = true;
  context.api.mic("held");
  assert.deepEqual(dispatched, ["hp"]);

  // 3. Bleed clears at t+150 (before "hp" reaches 320 ms hold): "held" MUST flush BEFORE "after".
  now += 50;
  bleed = false;
  context.api.mic("after");
  assert.deepEqual(dispatched, ["hp", "held", "after"]);
  // "hp" is still held for echo analysis until its 320 ms elapses, while "held" was analyzed on dispatch.
  assert.deepEqual(analyzed, ["held"]);

  now += 170;
  context.api.system();
  assert.deepEqual(analyzed, ["held", "hp"]);
});

test("end-to-end IPC dispatch streams un-AGC'd overlapping speech (< 0.018 RMS) while zeroing pure loudspeaker bleed", () => {
  const MeetingEchoLeakDetector = require("../../src/helpers/meetingEchoLeakDetector");
  const fx = require("./harness/pcmFixtures");

  const detector = new MeetingEchoLeakDetector();
  const { api, micWireFrames, advance, now } = harness({ detector, realDispatch: true });
  api.setStrategy("native");

  const chunkSamples = 800;
  const delaySamples = Math.round(0.09 * 24000);
  const advanceWithLiveSystem = (durationMs, seed) => {
    const seg = fx.makeSeededNoise({ durationMs, amplitude: 0.14, seed });
    for (const refChunk of fx.chunkBuffer(fx.toInt16Buffer(seg), chunkSamples)) {
      api.system(refChunk);
      advance(33);
    }
    return seg;
  };
  const delayedTail = (track, gain) =>
    fx.scale(
      track.subarray(track.length - delaySamples - chunkSamples, track.length - delaySamples),
      gain
    );

  const initialRef = advanceWithLiveSystem(2000, 901);

  // After 2 s of clean system audio (headphone fast-path), the first bleed chunk triggers
  // delayed analysis to latch bleedObserved; subsequent pure bleed is held and zeroed.
  api.mic(fx.toInt16Buffer(delayedTail(initialRef, 0.11)));
  const bleedRef = advanceWithLiveSystem(400, 904);
  assert.equal(detector.hasRecentBleed(now()), true);

  micWireFrames.length = 0;
  api.mic(fx.toInt16Buffer(delayedTail(bleedRef, 0.11)));
  const overlapRef = advanceWithLiveSystem(400, 902);
  assert.equal(micWireFrames.length, 1);
  assert.equal(
    micWireFrames[0].every((b) => b === 0),
    true
  );

  const nearEndSpeech = fx.makeSeededNoise({
    durationMs: (chunkSamples * 1000) / 24000,
    amplitude: 0.019,
    seed: 903,
  });
  const overlapBuf = fx.toInt16Buffer(fx.mix(delayedTail(overlapRef, 0.03), nearEndSpeech));
  const overlapStats = micGate.computeChunkStats(overlapBuf);
  assert.ok(overlapStats.rms >= 0.008 && overlapStats.rms < 0.018);

  api.mic(overlapBuf);
  advanceWithLiveSystem(400, 905);
  assert.equal(micWireFrames.length, 2);
  assert.equal(
    micWireFrames[1].some((b) => b !== 0),
    true
  );
});
