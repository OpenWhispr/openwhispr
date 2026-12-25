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

test("overlapping same-model requests with different VAD share the load so neither fails", async () => {
  const manager = new WhisperServerManager();
  const firstStart = createDeferred();
  const starts = [];

  manager._doStart = async (modelPath, options) => {
    starts.push({ modelPath, vadEnabled: Boolean(options.vadEnabled) });
    await firstStart.promise;
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.gpuSignature = WhisperServerManager.getGpuSignature(options);
  };
  manager._transcribeTracked = async () => {
    assert.equal(manager.ready, true, "server must stay ready for both overlapping callers");
    return { text: "ok" };
  };

  // Upload/meeting starts loading with VAD on; dictation arrives mid-load with VAD off.
  const uploadFlow = (async () => {
    await manager._policyAllowedStart("/models/ggml-turbo.bin", {
      vadEnabled: true,
      vadModelPath: "/vad.bin",
    });
    return manager.transcribe(Buffer.alloc(0));
  })();
  const dictationFlow = (async () => {
    await manager._policyAllowedStart("/models/ggml-turbo.bin", { vadEnabled: false });
    return manager.transcribe(Buffer.alloc(0));
  })();

  firstStart.resolve();
  const [uploadResult, dictationResult] = await Promise.all([uploadFlow, dictationFlow]);

  assert.equal(starts.length, 1, "same-model callers share the in-flight load");
  assert.deepEqual(uploadResult, { text: "ok" });
  assert.deepEqual(dictationResult, { text: "ok" });
});

const BASE = "/models/ggml-base.bin";
const TURBO = "/models/ggml-turbo.bin";

// A manager that really stops and swaps servers, over stubbed child processes
// and requests the test finishes one by one.
function makeModelSwapManager() {
  const manager = new WhisperServerManager();
  const loads = [];
  const requests = [];
  manager._doStart = async (modelPath) => {
    loads.push(path.basename(modelPath));
    const proc = createFakeProcess();
    proc.kill = () => {
      setImmediate(() => {
        proc.exitCode = 0;
        proc.emit("close", 0);
      });
    };
    manager.process = proc;
    manager.ready = true;
    manager.modelPath = modelPath;
  };
  manager._transcribeTracked = async () => {
    const request = { proc: manager.process, model: manager.modelPath, ...createDeferred() };
    requests.push(request);
    assert.ok(request.proc, "the server was replaced before this request was sent");
    await request.promise;
    assert.equal(manager.process, request.proc, "the server was replaced under this request");
    return { text: path.basename(request.model) };
  };
  const transcribe = async (modelPath) => {
    await manager._policyAllowedStart(modelPath);
    // The policy gate puts a few async steps between the load and its request
    for (let i = 0; i < 5; i++) await null;
    return manager.transcribe(Buffer.alloc(0));
  };
  return { manager, loads, requests, transcribe };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a different model waits for the request that loaded the current one", async () => {
  const { loads, requests, transcribe } = makeModelSwapManager();
  const upload = transcribe(BASE);
  const dictation = transcribe(TURBO);
  await settle();
  assert.deepEqual(loads, ["ggml-base.bin"], "the dictation's model waits");

  requests[0].resolve();
  assert.deepEqual(await upload, { text: "ggml-base.bin" });
  await settle();
  requests[1].resolve();
  assert.deepEqual(await dictation, { text: "ggml-turbo.bin" });
  assert.deepEqual(loads, ["ggml-base.bin", "ggml-turbo.bin"]);
});

test("a different model gets its turn between back-to-back requests on the current one", async () => {
  const { loads, requests, transcribe } = makeModelSwapManager();
  const firstChunk = transcribe(BASE);
  await settle();
  const dictation = transcribe(TURBO);
  // A meeting sends its next chunk as soon as one ends
  const nextChunk = firstChunk.then(() => transcribe(BASE));
  await settle();

  requests[0].resolve();
  await settle();
  assert.deepEqual(loads, ["ggml-base.bin", "ggml-turbo.bin"]);
  requests[1].resolve();
  assert.deepEqual(await dictation, { text: "ggml-turbo.bin" });
  await settle();
  requests[2].resolve();
  assert.deepEqual(await nextChunk, { text: "ggml-base.bin" });
});

test("an external stop() cancels a caller waiting for another model's request", async () => {
  const { manager, loads, requests, transcribe } = makeModelSwapManager();
  const upload = transcribe(BASE);
  await settle();
  const dictation = transcribe(TURBO);
  await settle();

  await manager.stop();
  requests[0].reject(new Error("socket hang up"));
  await assert.rejects(upload, /socket hang up/);
  await assert.rejects(dictation, (err) => err.isStopped === true);
  assert.deepEqual(loads, ["ggml-base.bin"], "a stopped server stays stopped");
});

test("a GPU fallback restarts from inside its own request without waiting for it", async () => {
  const { manager, loads } = makeModelSwapManager();
  await manager._policyAllowedStart(TURBO, { useCuda: true });
  manager._transcribeTracked = async () => {
    // The crashed server's model is gone by the time the fallback starts
    manager.process = null;
    manager.ready = false;
    manager.modelPath = null;
    await manager._policyAllowedStart(TURBO, { pinGpuFallback: true });
    return { text: "ok" };
  };
  assert.deepEqual(await manager.transcribe(Buffer.alloc(0)), { text: "ok" });
  assert.deepEqual(loads, ["ggml-turbo.bin", "ggml-turbo.bin"]);
});

test("different-model request waits for the first load, and an external stop() cancels waiting callers", async () => {
  const manager = new WhisperServerManager();
  const firstStart = createDeferred();
  const starts = [];

  manager._doStart = async (modelPath) => {
    starts.push(modelPath);
    if (starts.length === 1) {
      await firstStart.promise;
      if (manager._stopRequested) {
        const err = new Error("whisper-server stopped during startup");
        err.isStopped = true;
        throw err;
      }
    }
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
  };

  // First load (base) is in progress while a second caller asks for turbo.
  const baseLoad = manager._policyAllowedStart("/models/ggml-base.bin", {});
  const turboWaiter = manager._policyAllowedStart("/models/ggml-turbo.bin", {});

  // External stop() arrives while turboWaiter is waiting in the loop.
  const stopping = manager.stop();
  firstStart.resolve();

  await stopping;
  await assert.rejects(baseLoad, (err) => err.isStopped === true);
  await assert.rejects(turboWaiter, (err) => err.isStopped === true);
  assert.deepEqual(
    starts,
    ["/models/ggml-base.bin"],
    "waiting caller must not resurrect a stopped server"
  );
  assert.equal(manager.process, null);
});

test("a caller waiting on stopPromise aborts if another external stop() lands before it starts", async () => {
  const manager = new WhisperServerManager();
  const proc = createFakeProcess();
  let spawns = 0;

  manager._doStart = async (modelPath) => {
    spawns += 1;
    manager.process = createFakeProcess();
    manager.ready = true;
    manager.modelPath = modelPath;
  };

  manager.process = proc;
  manager.ready = true;
  manager.modelPath = "/models/ggml-base.bin";

  const firstStop = manager.stop();
  const waitingStart = manager._policyAllowedStart("/models/ggml-turbo.bin", {});
  await Promise.resolve();

  // Second external stop() lands while waitingStart is suspended on stopPromise.
  const secondStop = manager.stop();
  proc.exitCode = 0;
  proc.emit("close", 0, null);

  await Promise.all([firstStop, secondStop]);
  await assert.rejects(waitingStart, (err) => err.isStopped === true);
  assert.equal(spawns, 0, "waiting caller must not start after an external stop()");
});

test("_stopForRestart aborts whenever stopGeneration advances during teardown", async () => {
  const manager = new WhisperServerManager();
  const proc = createFakeProcess();
  manager.process = proc;
  manager.ready = true;

  const stopGen = manager.stopGeneration;
  const internalTeardown = manager._stopForRestart(stopGen);
  const externalStop = manager.stop();
  proc.exitCode = 0;
  proc.emit("close", 0, null);

  await externalStop;
  await assert.rejects(internalTeardown, (err) => err.isStopped === true);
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

// With unload-when-idle on, waking from sleep never reloads onto the GPU with
// nobody dictating — even if idle for less than 15 minutes or if the child died during sleep.
test("onWakeFromSleep always unloads when unloadWhenIdle is on unless an active hold exists", async (t) => {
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

  // Case 1: idle for only 1 minute before sleep — still unloads on wake.
  await start();
  whisper.currentServerModel = "turbo-q5";
  t.mock.timers.tick(1 * MINUTE);
  assert.equal(await whisper.onWakeFromSleep(), false);
  assert.equal(rewarmAttempts, 0);
  assert.equal(stops.length, 1);
  assert.equal(whisper.currentServerModel, null);

  // Case 2: child process died during sleep leaving currentServerModel set — still clears instead of re-warming.
  await start();
  whisper.currentServerModel = "turbo-q5";
  manager.process = null;
  manager.ready = false;
  assert.equal(await whisper.onWakeFromSleep(), false);
  assert.equal(rewarmAttempts, 0);
  assert.equal(whisper.currentServerModel, null);

  // Case 3: an active hold prevents wake from tearing down the live session.
  await start();
  whisper.currentServerModel = "turbo-q5";
  manager.setIdleHold("dictation", true);
  assert.equal(await whisper.onWakeFromSleep(), true);
  assert.equal(rewarmAttempts, 1);
  manager.setIdleHold("dictation", false);
});

test("main.js wires the startup env and the agent-voice prewarm", () => {
  const root = path.resolve(__dirname, "..", "..");
  const mainSrc = fs.readFileSync(path.join(root, "main.js"), "utf8");
  const serverSrc = fs.readFileSync(path.join(root, "src/helpers/whisperServer.js"), "utf8");

  const envInitIdx = mainSrc.indexOf(
    'whisperManager.serverManager.setUnloadWhenIdle(process.env.WHISPER_UNLOAD_WHEN_IDLE === "true")'
  );
  const prewarmInitIdx = mainSrc.indexOf("whisperManager.initializeAtStartup(");
  assert.ok(
    envInitIdx > 0 && prewarmInitIdx > envInitIdx,
    "boot env flag applies before startup init"
  );

  assert.ok(
    mainSrc.includes("ipcHandlers.dictationSpeechPrewarm.setAgentVoiceState(state)"),
    "agent voice state drives prewarm and idle hold"
  );

  // Every internal restart teardown in WhisperServerManager routes through _stopForRestart(stopGen).
  const restartStops = serverSrc.match(/await this\._stopForRestart\(stopGen\)/g) || [];
  assert.equal(restartStops.length, 5, "all 5 internal restart sites guard stopGeneration");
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
