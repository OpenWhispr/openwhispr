const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createLocalSpeechPrewarm } = require("../../src/helpers/localSpeechPrewarm");
const CohereOnnxServer = require("../../src/helpers/cohereOnnxServer");
const ParakeetManager = require("../../src/helpers/parakeet");

test("localSpeechPrewarm starts a cold downloaded server when recording begins without disrupting active servers", () => {
  const starts = [];
  let parakeetStatus = { running: false, starting: false };
  let whisperStatus = { running: false };
  let rewarmingAfterWake = false;
  const downloaded = new Set(["cohere-transcribe-2.0", "small"]);

  const prewarm = createLocalSpeechPrewarm({
    parakeetManager: {
      isModelDownloaded: (id) => downloaded.has(id),
      getServerStatus: () => parakeetStatus,
      startServer: async (model, language) => starts.push({ engine: "parakeet", model, language }),
    },
    whisperManager: {
      isModelDownloaded: (id) => downloaded.has(id),
      isRewarmingAfterWake: () => rewarmingAfterWake,
      getServerStatus: () => whisperStatus,
      startServer: async (model) => starts.push({ engine: "whisper-fallback", model }),
    },
    startWhisper: async (model) => starts.push({ engine: "whisper", model, gpuVad: true }),
  });

  prewarm.setRoute({ engine: "parakeet", model: "cohere-transcribe-2.0", language: "auto" });
  prewarm.setLifecycleState("preparing");
  assert.deepEqual(starts, []);

  prewarm.setLifecycleState("recording");
  assert.deepEqual(starts, [
    { engine: "parakeet", model: "cohere-transcribe-2.0", language: "auto" },
  ]);

  // Repeated recording state or busy server (e.g. active meeting) never restarts.
  parakeetStatus = { running: true, starting: false };
  prewarm.setLifecycleState("idle");
  prewarm.setLifecycleState("recording");
  assert.equal(starts.length, 1);

  // Wake rewarm suppresses overlapping Whisper prewarm.
  rewarmingAfterWake = true;
  prewarm.setRoute({ engine: "whisper", model: "small" });
  assert.equal(starts.length, 1);

  // Once wake rewarm clears, recording start uses the GPU/VAD startWhisper callback.
  rewarmingAfterWake = false;
  prewarm.setLifecycleState("idle");
  prewarm.setLifecycleState("recording");
  assert.deepEqual(starts[1], { engine: "whisper", model: "small", gpuVad: true });

  // Undownloaded models are skipped cleanly.
  prewarm.setLifecycleState("idle");
  prewarm.setRoute({ engine: "parakeet", model: "missing-model" });
  prewarm.setLifecycleState("recording");
  assert.equal(starts.length, 2);
});

// The holds a server has at the moment, as whisperServer.js tracks them
function trackHolds() {
  const active = new Set();
  const setIdleHold = (key, isActive) => {
    if (isActive) active.add(key);
    else active.delete(key);
  };
  return { setIdleHold, holds: () => [...active].sort() };
}

test("localSpeechPrewarm holds whisper idle-unload across recording and processing until idle", () => {
  const { setIdleHold, holds } = trackHolds();
  const starts = [];
  let whisperStatus = { running: false };

  const prewarm = createLocalSpeechPrewarm({
    parakeetManager: {},
    whisperManager: {
      isModelDownloaded: () => true,
      isRewarmingAfterWake: () => false,
      getServerStatus: () => whisperStatus,
      serverManager: { setIdleHold },
    },
    startWhisper: async (model) => {
      starts.push(model);
      whisperStatus = { running: true };
    },
  });

  prewarm.setRoute({ engine: "whisper", model: "turbo" });
  prewarm.setLifecycleState("recording");
  assert.deepEqual(holds(), ["dictation"]);
  assert.deepEqual(starts, ["turbo"]);

  // Processing keeps the hold active without releasing or restarting.
  prewarm.setLifecycleState("processing");
  assert.deepEqual(holds(), ["dictation"]);
  assert.deepEqual(starts, ["turbo"]);

  // Returning to idle releases the hold so the 15-minute timer can arm again.
  prewarm.setLifecycleState("idle");
  assert.deepEqual(holds(), []);
});

test("localSpeechPrewarm warms cold whisper with noteRecording VAD and holds idle-unload for voice assistant", () => {
  const { setIdleHold, holds } = trackHolds();
  const starts = [];
  let whisperStatus = { running: false };

  const prewarm = createLocalSpeechPrewarm({
    parakeetManager: {},
    whisperManager: {
      isModelDownloaded: () => true,
      isRewarmingAfterWake: () => false,
      getServerStatus: () => whisperStatus,
      serverManager: { setIdleHold },
    },
    startWhisper: async (model, vadContext) => {
      starts.push({ model, vadContext });
      whisperStatus = { running: true };
    },
  });

  prewarm.setRoute({ engine: "whisper", model: "turbo" });
  prewarm.setAgentVoiceState("recording");
  assert.deepEqual(holds(), ["agent-voice"]);
  assert.deepEqual(starts, [{ model: "turbo", vadContext: "noteRecording" }]);

  // Transcribing keeps the hold active without re-warming.
  prewarm.setAgentVoiceState("transcribing");
  assert.deepEqual(holds(), ["agent-voice"]);
  assert.equal(starts.length, 1);

  // Returning to idle releases the hold.
  prewarm.setAgentVoiceState("idle");
  assert.deepEqual(holds(), []);
});

test("localSpeechPrewarm keeps Whisper loaded only while the speech uses Whisper", () => {
  const { setIdleHold, holds } = trackHolds();
  const prewarm = createLocalSpeechPrewarm({
    parakeetManager: { serverManager: { isModelDownloaded: () => false } },
    whisperManager: {
      isModelDownloaded: () => true,
      isRewarmingAfterWake: () => false,
      getServerStatus: () => ({ running: true }),
      serverManager: { setIdleHold },
    },
    startWhisper: async () => {},
  });

  // No local route (cloud), then Parakeet
  prewarm.setLifecycleState("recording");
  prewarm.setAgentVoiceState("recording");
  assert.deepEqual(holds(), []);
  prewarm.setRoute({ engine: "parakeet", model: "parakeet-tdt-0.6b-v3" });
  assert.deepEqual(holds(), []);

  // A switch while recording takes effect at once
  prewarm.setRoute({ engine: "whisper", model: "turbo" });
  assert.deepEqual(holds(), ["agent-voice", "dictation"]);
  prewarm.setRoute(null);
  assert.deepEqual(holds(), []);
});

test("CohereOnnxServer.setKeepResident suppresses and restores the idle unload timer without resetting on no-ops", () => {
  const server = new CohereOnnxServer({ availabilityCheck: () => true });
  server.ready = true;
  server._resetIdleTimer();
  const initialTimer = server.idleTimer;
  assert.notEqual(initialTimer, null);

  // Repeated false resyncs must not reset an existing idle timer.
  server.setKeepResident(false);
  assert.equal(server.idleTimer, initialTimer);

  server.setKeepResident(true);
  assert.equal(server.idleTimer, null);

  server.setKeepResident(false);
  assert.notEqual(server.idleTimer, null);
  server._clearIdleTimer();
});

test("deleteParakeetModel stops a loaded Cohere ONNX server before unlinking weights", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "parakeet-delete-loaded-"));
  try {
    const manager = new ParakeetManager();
    manager.getModelsDir = () => root;
    const modelDir = path.join(root, "cohere-transcribe-2.0");
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, "manifest.json"), "{}");

    let stopped = 0;
    manager.serverManager.cohereOnnxServer.modelName = "cohere-transcribe-2.0";
    manager.serverManager.cohereOnnxServer.stop = async () => {
      stopped += 1;
      manager.serverManager.cohereOnnxServer.modelName = null;
    };

    const res = await manager.deleteParakeetModel("cohere-transcribe-2.0");
    assert.equal(res.success, true);
    assert.equal(res.deleted, true);
    assert.equal(stopped, 1);
    assert.equal(fs.existsSync(modelDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("localSpeechPrewarm pulses ANE keep-warm while recording on CoreML and stops immediately on processing or idle", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const warmUps = [];
  const prewarm = createLocalSpeechPrewarm({
    parakeetManager: {
      isModelDownloaded: () => true,
      getServerStatus: () => ({ running: true, starting: false, backend: "coreml-ane" }),
      warmUpForDictation: async (model) => warmUps.push(model),
    },
    whisperManager: {},
  });

  prewarm.setRoute({ engine: "parakeet", model: "openwhispr-ribbon-1" });
  prewarm.setLifecycleState("recording");
  assert.deepEqual(warmUps, ["openwhispr-ribbon-1"]);

  t.mock.timers.tick(2500);
  assert.equal(warmUps.length, 3);

  prewarm.setLifecycleState("processing");
  t.mock.timers.tick(5000);
  assert.equal(warmUps.length, 3, "keep-warm stops as soon as recording enters processing");

  prewarm.setLifecycleState("idle");
  t.mock.timers.tick(5000);
  assert.equal(warmUps.length, 3);
});
