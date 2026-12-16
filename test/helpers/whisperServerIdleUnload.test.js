const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const WhisperServerManager = require("../../src/helpers/whisperServer.js");
const WhisperManager = require("../../src/helpers/whisper.js");
const { shouldRewarmOnWake } = require("../../src/helpers/whisper.js");

const MINUTE = 60 * 1000;
const { IDLE_UNLOAD_TIMEOUT_MS } = WhisperServerManager;

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeProcess() {
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  proc.kill = (signal) => {
    proc.killed = true;
    proc.lastSignal = signal;
  };
  return proc;
}

// A manager whose spawn is stubbed at the _doStart boundary, whose inference is
// stubbed below the request tracking, and whose stop is recorded. The policy
// wrapper around start() is covered elsewhere, so the tests start past it.
function makeManager(serverManager = new WhisperServerManager()) {
  const stops = [];
  serverManager._doStart = async (modelPath) => {
    serverManager.process = {};
    serverManager.ready = true;
    serverManager.modelPath = modelPath;
  };
  serverManager._transcribeTracked = async () => serverManager.pendingResult ?? { text: "ok" };
  serverManager.stop = async () => {
    stops.push(Date.now());
    serverManager._stopRequested = true;
    serverManager.ready = false;
    serverManager.clearIdleTimer();
    serverManager.process = null;
  };
  const start = (options = {}) =>
    serverManager._policyAllowedStart("/models/ggml-turbo.bin", options);
  return { manager: serverManager, stops, start };
}

test("the idle unload is fifteen minutes", () => {
  assert.equal(IDLE_UNLOAD_TIMEOUT_MS, 15 * MINUTE);
});

// #766: by default the transcription model stays resident between dictations.
test("by default a pre-warmed server is never unloaded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();

  await start();
  t.mock.timers.tick(60 * MINUTE);

  assert.equal(stops.length, 0);
  assert.equal(manager.idleTimer, null);
});

// The reported case: the app pre-warms the CUDA server at launch and nobody
// dictates, so the timer must already run from the start, not only after a request.
test("with unload on, a server that only pre-warmed stops after fifteen idle minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();
  manager.setUnloadWhenIdle(true);
  let idleStops = 0;
  manager.on("idle-stop", () => {
    idleStops += 1;
  });

  await start();
  t.mock.timers.tick(IDLE_UNLOAD_TIMEOUT_MS - 1);
  assert.equal(stops.length, 0);

  t.mock.timers.tick(1);
  assert.equal(stops.length, 1);
  assert.equal(idleStops, 1);
});

test("each dictation postpones the idle unload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();
  manager.setUnloadWhenIdle(true);

  await start();
  t.mock.timers.tick(14 * MINUTE);
  await start(); // a dictation reuses the running server…
  await manager.transcribe(Buffer.alloc(0)); // …and transcribes on it
  t.mock.timers.tick(14 * MINUTE);
  assert.equal(stops.length, 0, "an active server must not idle out");

  t.mock.timers.tick(1 * MINUTE);
  assert.equal(stops.length, 1, "it still stops once really idle");
});

test("a transcription that outlasts the timeout is not cut off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();
  manager.setUnloadWhenIdle(true);
  let finish;
  manager._transcribeTracked = () =>
    new Promise((resolve) => {
      finish = resolve;
    });

  await start();
  const request = manager.transcribe(Buffer.alloc(0));
  t.mock.timers.tick(20 * MINUTE);
  assert.equal(stops.length, 0);

  finish({ text: "long meeting chunk" });
  await request;
  t.mock.timers.tick(IDLE_UNLOAD_TIMEOUT_MS);
  assert.equal(stops.length, 1, "the timeout counts from the end of the request");
});

test("active idle holds prevent unloading during long dictations or meetings", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();
  manager.setUnloadWhenIdle(true);

  await start();
  t.mock.timers.tick(14 * MINUTE);
  manager.setIdleHold("dictation", true);
  manager.setIdleHold("meeting", true);
  t.mock.timers.tick(20 * MINUTE);
  assert.equal(stops.length, 0, "holds keep the server alive");

  manager.setIdleHold("dictation", false);
  t.mock.timers.tick(20 * MINUTE);
  assert.equal(stops.length, 0, "remaining hold still protects the server");

  manager.setIdleHold("meeting", false);
  t.mock.timers.tick(IDLE_UNLOAD_TIMEOUT_MS - 1);
  assert.equal(stops.length, 0);
  t.mock.timers.tick(1);
  assert.equal(stops.length, 1, "timer resumes once the last hold releases");
});

test("turning unload on arms the timer for a running server, turning it off cancels it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();

  await start();
  manager.setUnloadWhenIdle(true);
  t.mock.timers.tick(3 * MINUTE);
  manager.setUnloadWhenIdle(false);
  t.mock.timers.tick(30 * MINUTE);
  assert.equal(stops.length, 0);

  manager.setUnloadWhenIdle(true);
  t.mock.timers.tick(IDLE_UNLOAD_TIMEOUT_MS);
  assert.equal(stops.length, 1);
});

test("resending the same setting does not restart a pending timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();
  manager.setUnloadWhenIdle(true);

  await start();
  t.mock.timers.tick(14 * MINUTE);
  manager.setUnloadWhenIdle(true); // every window resends its preferences
  t.mock.timers.tick(1 * MINUTE);
  assert.equal(stops.length, 1);
});

test("a remote whisper-server is never idle-stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops } = makeManager();
  manager.setUnloadWhenIdle(true);
  manager.isRemote = true;
  manager.ready = true;
  manager.process = null;

  manager.resetIdleTimer();
  t.mock.timers.tick(60 * MINUTE);
  assert.equal(stops.length, 0);
});

test("real async stop marks server not-ready immediately and serializes concurrent start", async () => {
  const manager = new WhisperServerManager();
  const proc1 = createFakeProcess();
  const proc2 = createFakeProcess();
  let spawns = 0;

  manager._doStart = async (modelPath) => {
    spawns += 1;
    manager.process = spawns === 1 ? proc1 : proc2;
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.port = 8178 + spawns;
  };

  await manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  assert.equal(manager.getStatus().running, true);

  // Start a real async stop whose child has not emitted "close" yet.
  const stopping = manager.stop();
  assert.equal(manager.ready, false, "ready flips false synchronously before close");
  assert.equal(manager.getStatus().running, false, "status reports not running during teardown");
  assert.ok(manager.stopPromise, "stopPromise is exposed while stopping");

  // A concurrent start must wait for stop() to finish rather than hitting the fast-path
  // on the dying process or spawning concurrently.
  const restart = manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  await Promise.resolve();
  assert.equal(spawns, 1, "replacement does not spawn while old process is still exiting");

  proc1.exitCode = 0;
  proc1.emit("close", 0, null);
  await Promise.all([stopping, restart]);

  assert.equal(spawns, 2);
  assert.equal(manager.process, proc2);
  assert.equal(manager.ready, true);
  assert.equal(manager.stopPromise, null);
});

test("aborted transcription during async stop does not leave a zombie idle timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const manager = new WhisperServerManager();
  manager.setUnloadWhenIdle(true);
  const proc = createFakeProcess();
  manager.process = proc;
  manager.ready = true;
  manager.modelPath = "/models/ggml-turbo.bin";

  const requestDeferred = createDeferred();
  manager._transcribeTracked = () => requestDeferred.promise;

  const req = manager.transcribe(Buffer.alloc(0));
  const stopping = manager.stop();

  // Request rejects while stop() is still awaiting child "close".
  requestDeferred.reject(new Error("aborted"));
  await assert.rejects(req, /aborted/);
  assert.equal(manager.idleTimer, null, "finally must not re-arm timer on a stopping process");

  proc.exitCode = 0;
  proc.emit("close", 0, null);
  await stopping;
  assert.equal(manager.idleTimer, null);
});

test("a zombie timer cannot disconnect a remote server after a local server disappears", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const manager = new WhisperServerManager();
  manager.setUnloadWhenIdle(true);
  const proc = createFakeProcess();
  manager.process = proc;
  manager.ready = true;
  manager.modelPath = "/models/ggml-turbo.bin";
  manager.resetIdleTimer();
  assert.notEqual(manager.idleTimer, null);

  // Local process crashes without clearIdleTimer, then user switches to a remote server.
  manager.process = null;
  manager.ready = false;
  manager.isRemote = true;
  manager.ready = true;
  manager.hostname = "10.0.0.5";
  manager.port = 8178;

  t.mock.timers.tick(IDLE_UNLOAD_TIMEOUT_MS * 2);
  assert.equal(manager.isRemote, true, "remote server must stay connected");
  assert.equal(manager.ready, true);
});

test("_policyAllowedStart does not join an in-flight startup with a different VAD signature", async () => {
  const manager = new WhisperServerManager();
  const firstStart = createDeferred();
  const starts = [];

  manager._doStart = async (modelPath, options) => {
    starts.push({ modelPath, vadEnabled: Boolean(options.vadEnabled) });
    if (starts.length === 1) {
      await firstStart.promise;
    }
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.gpuSignature = WhisperServerManager.getGpuSignature(options);
  };
  manager.stop = async () => {
    manager._stopRequested = true;
    manager.ready = false;
    manager.process = null;
  };

  // First caller starts with VAD enabled (e.g., meeting); matching caller shares it.
  const p1 = manager._policyAllowedStart("/models/ggml-turbo.bin", {
    vadEnabled: true,
    vadModelPath: "/vad.bin",
  });
  const p1Same = manager._policyAllowedStart("/models/ggml-turbo.bin", {
    vadEnabled: true,
    vadModelPath: "/vad.bin",
  });
  // Dictation caller wants VAD disabled while first start is still booting.
  const p2 = manager._policyAllowedStart("/models/ggml-turbo.bin", { vadEnabled: false });

  firstStart.resolve();
  await Promise.all([p1, p1Same, p2]);

  assert.equal(starts.length, 2, "mismatched VAD caller restarts once first start finishes");
  assert.equal(starts[0].vadEnabled, true);
  assert.equal(starts[1].vadEnabled, false);
  assert.equal(manager.vadSignature, "vad:off");
});

test("a concurrent GPU caller waiting on a CPU fallback startup reuses the pinned CPU server", async () => {
  const manager = new WhisperServerManager();
  const cpuStart = createDeferred();
  const starts = [];

  manager._doStart = async (modelPath, options) => {
    starts.push({ modelPath, useCuda: Boolean(options.useCuda) });
    if (starts.length === 1) {
      await cpuStart.promise;
    }
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.useCuda = Boolean(options.useCuda);
    manager.useVulkan = Boolean(options.useVulkan);
    manager.gpuSignature = WhisperServerManager.getGpuSignature(options);
  };

  // Fallback starts CPU with pinGpuFallback while a second caller requests CUDA.
  const fallbackStart = manager._policyAllowedStart("/models/ggml-turbo.bin", {
    useCuda: false,
    useVulkan: false,
    pinGpuFallback: true,
  });
  const concurrentCudaCaller = manager._policyAllowedStart("/models/ggml-turbo.bin", {
    useCuda: true,
    useVulkan: false,
  });

  cpuStart.resolve();
  await Promise.all([fallbackStart, concurrentCudaCaller]);

  assert.equal(starts.length, 1, "concurrent caller must reuse pinned CPU fallback");
  assert.equal(manager.gpuFallbackActive, true);
  assert.equal(manager.useCuda, false);
});

test("an external stop() during an internal restart teardown aborts the restart", async () => {
  const manager = new WhisperServerManager();
  const proc1 = createFakeProcess();
  let spawns = 0;

  manager._doStart = async (modelPath) => {
    spawns += 1;
    manager.process = spawns === 1 ? proc1 : createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
  };

  await manager._policyAllowedStart("/models/ggml-base.bin", {});
  assert.equal(spawns, 1);

  // Switch model: _policyAllowedStart begins awaiting internal stop of proc1.
  const restart = manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  await Promise.resolve();
  assert.ok(manager.stopPromise, "internal teardown is in progress");

  // External stop() arrives while proc1 is still closing.
  const externalStop = manager.stop();
  proc1.exitCode = 0;
  proc1.emit("close", 0, null);

  await externalStop;
  await assert.rejects(restart, (err) => err.isStopped === true);
  assert.equal(spawns, 1, "must not spawn replacement after external stop()");
  assert.equal(manager.process, null);
});

test("a live server whose health check failed still unloads when idle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, stops, start } = makeManager();
  manager.setUnloadWhenIdle(true);

  await start();
  // Simulate a failed health probe leaving process alive with ready === false.
  manager.ready = false;

  t.mock.timers.tick(IDLE_UNLOAD_TIMEOUT_MS);
  assert.equal(stops.length, 1, "wedged live process must still be idle-stopped");
});

// Without this, a wake from sleep would load the unloaded model back onto the GPU.
test("an idle unload stops the wake re-warm until the next dictation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const whisper = new WhisperManager();
  const { manager, start } = makeManager(whisper.serverManager);
  manager.useCuda = true;
  manager.setUnloadWhenIdle(true);

  await start();
  whisper.currentServerModel = "turbo-q5";
  t.mock.timers.tick(IDLE_UNLOAD_TIMEOUT_MS);

  assert.equal(whisper.currentServerModel, null);
  assert.equal(
    shouldRewarmOnWake({
      isRemote: manager.isRemote,
      useCuda: manager.useCuda,
      useVulkan: manager.useVulkan,
      wantsGpu: true,
      modelName: whisper.currentServerModel,
      transcribing: false,
      rewarmInFlight: false,
    }),
    false
  );
});

// On Linux and macOS, setTimeout pauses during suspend. Wall-clock idle time
// must still unload the server on wake instead of reloading it onto the GPU.
test("onWakeFromSleep unloads instead of re-warming when wall-clock idle elapsed during sleep", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const whisper = new WhisperManager();
  const { manager, stops, start } = makeManager(whisper.serverManager);
  manager.useCuda = true;
  manager.setUnloadWhenIdle(true);
  whisper.resolveGpuStartOptions = () => ({ useCuda: true, useVulkan: false });
  let rewarmAttempts = 0;
  whisper._retrySessionGpu = async () => {
    rewarmAttempts += 1;
    return true;
  };

  await start();
  whisper.currentServerModel = "turbo-q5";
  // Simulate 4 hours of system suspend where setTimeout stayed paused.
  manager.idleSince = Date.now() - 4 * 60 * MINUTE;

  const rewarmed = await whisper.onWakeFromSleep();
  assert.equal(rewarmed, false);
  assert.equal(rewarmAttempts, 0, "must not reload onto GPU after sleeping past timeout");
  assert.equal(stops.length, 1);
  assert.equal(whisper.currentServerModel, null);
});

test("startup pre-warm is skipped when unloadWhenIdle is already enabled from env", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-prewarm-skip-"));
  const modelFile = path.join(dir, "ggml-turbo.bin");
  fs.writeFileSync(modelFile, "");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const whisper = new WhisperManager();
  const starts = [];
  whisper.serverManager.isAvailable = () => true;
  whisper.serverManager.start = async (modelPath, options) => {
    starts.push({ modelPath, options });
  };
  whisper.getModelPath = () => modelFile;
  whisper.resolveGpuStartOptions = () => ({ useCuda: true, useVulkan: false });

  whisper.serverManager.setUnloadWhenIdle(true);
  await whisper._preWarmServer({
    localTranscriptionProvider: "whisper",
    whisperModel: "turbo",
  });
  assert.equal(starts.length, 0, "must not wake the dGPU at startup when unload-when-idle is on");

  whisper.serverManager.setUnloadWhenIdle(false);
  await whisper._preWarmServer({
    localTranscriptionProvider: "whisper",
    whisperModel: "turbo",
  });
  assert.equal(starts.length, 1, "default off still pre-warms at startup");
});
