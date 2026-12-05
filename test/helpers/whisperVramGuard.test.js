const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { WhisperVramGuard } = require("../../src/helpers/whisperVramGuard");

const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup({ smiPath = "nvidia-smi", gpuCount = 1 } = {}) {
  const calls = [];
  const spawned = [];
  const sessionFailures = new Set();
  const serverManager = {
    isRemote: false,
    process: {},
    ready: true,
    useCuda: true,
    useVulkan: false,
    lastStartOptions: { vadEnabled: true, threads: 4 },
  };
  const manager = {
    serverManager,
    currentServerModel: "turbo",
    _activeTranscriptions: 0,
    lastTranscriptionEndedAt: 0,
    isRewarmingAfterWake: () => false,
    getFailedGpuBackends: () => [...sessionFailures],
    forgetSessionGpuFailures: (backend) => {
      calls.push(["forget", backend]);
      sessionFailures.delete(backend);
    },
    resolveGpuStartOptions: () => ({
      useCuda: !sessionFailures.has("cuda"),
      useVulkan: false,
      fallbackToVulkan: false,
    }),
    stopServer: async () => {
      calls.push(["stop"]);
      serverManager.process = null;
      serverManager.ready = false;
      manager.currentServerModel = null;
    },
    startServer: async (model, options) => {
      calls.push(["start", model, options]);
      serverManager.process = {};
      serverManager.ready = true;
      serverManager.useCuda = options.useCuda;
      manager.currentServerModel = model;
      return { success: true };
    },
  };
  const clock = { now: 1_000_000 };
  const statusChanges = [];
  const guard = new WhisperVramGuard(manager, {
    now: () => clock.now,
    checkIntervalMs: 1e9,
    resolveSmiPath: async () => (smiPath ? { smiPath } : null),
    countGpus: async () => gpuCount,
    onGpuStatusChanged: () => statusChanges.push(clock.now),
    spawn: (command, args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.kill = () => {
        proc.killed = true;
      };
      spawned.push({ command, args, proc });
      return proc;
    },
  });
  const sample = async (freeMb) => {
    spawned.at(-1).proc.stdout.emit("data", Buffer.from(`${freeMb}\n`));
    await flush();
  };
  // A transcription started the server while the GPU was full: CUDA failed and
  // the server came up on the CPU, CUDA off for the session.
  const fallBackToCpu = () => {
    sessionFailures.add("cuda");
    serverManager.process = {};
    serverManager.ready = true;
    serverManager.useCuda = false;
    serverManager.useVulkan = false;
    manager.currentServerModel = "turbo";
  };
  const enable = async () => {
    guard.setEnabled(true);
    await flush();
    await flush();
  };
  return {
    guard,
    manager,
    serverManager,
    calls,
    spawned,
    clock,
    sample,
    enable,
    fallBackToCpu,
    statusChanges,
  };
}

const kinds = (calls) => calls.map(([kind]) => kind);

test("samples free VRAM with one looping nvidia-smi while a GPU server runs", async (t) => {
  const { guard, spawned, enable } = setup();
  t.after(() => guard.stop());
  await enable();

  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, [
    "--query-gpu=memory.free",
    "--format=csv,noheader,nounits",
    "-lms=1000",
    "--id=0",
  ]);
});

test("unloads under pressure and reloads with the last start options once there is room", async (t) => {
  const { guard, calls, clock, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();

  await sample(800);
  assert.deepEqual(calls, [["stop"]]);
  assert.equal(guard.isHoldingGpuBack(), true);

  // The unload gave back 1,500 MB; the game still holds the rest.
  await sample(2300);
  await sample(2300);
  assert.equal(calls.length, 1);

  // The game quits: room for a full minute, then the model comes back.
  await sample(9000);
  clock.now += 59_000;
  await sample(9000);
  assert.equal(calls.length, 1);
  clock.now += 1_000;
  await sample(9000);
  assert.deepEqual(calls[1], [
    "start",
    "turbo",
    { vadEnabled: true, threads: 4, useCuda: true, useVulkan: false, fallbackToVulkan: false },
  ]);
  assert.equal(guard.isHoldingGpuBack(), false);
});

test("a dictation that starts reloads the unloaded model at once when there is room", async (t) => {
  const { guard, calls, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);
  await sample(2000);
  await sample(6000);

  guard.setDictationState("preparing");
  await flush();

  assert.deepEqual(kinds(calls), ["stop", "start"]);
});

test("a dictation on a full GPU leaves the start to the transcription", async (t) => {
  const { guard, calls, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);
  await sample(2000);

  guard.setDictationState("preparing");
  await flush();

  assert.deepEqual(kinds(calls), ["stop"]);
  assert.equal(guard.isHoldingGpuBack(), true);
});

test("a dictation that starts while the server is stopping still gets its reload", async (t) => {
  const { guard, manager, calls, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(6000);
  // The game grows past the line while the reading shows room for a reload.
  const stop = manager.stopServer;
  manager.stopServer = async () => {
    guard.setDictationState("recording");
    guard.lastFreeMb = 6000;
    await stop();
  };
  guard.holdUntil = 0;
  guard._onSample(900);
  guard.lastFreeMb = 6000;
  await flush();
  await flush();

  assert.deepEqual(kinds(calls), ["stop", "start"]);
});

test("a dictation in progress, and the minute after it, keep the model loaded", async (t) => {
  const { guard, calls, clock, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();

  guard.setDictationState("recording");
  await sample(300);
  guard.setDictationState("idle");
  clock.now += 59_000;
  await sample(300);
  assert.deepEqual(calls, []);

  clock.now += 1_000;
  await sample(300);
  assert.deepEqual(calls, [["stop"]]);
});

test("a transcription in flight keeps the model loaded", async (t) => {
  const { guard, manager, calls, sample, enable } = setup();
  t.after(() => guard.stop());
  manager._activeTranscriptions = 1;
  await enable();

  await sample(300);
  assert.deepEqual(calls, []);
});

test("a meeting's transcriptions hold the model like a dictation does", async (t) => {
  const { guard, manager, calls, clock, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();

  manager.lastTranscriptionEndedAt = clock.now - 30_000;
  await sample(300);
  assert.deepEqual(calls, []);

  clock.now += 30_000;
  await sample(300);
  assert.deepEqual(calls, [["stop"]]);
});

test("no reload while a transcription is starting the server itself", async (t) => {
  const { guard, manager, serverManager, calls, clock, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);
  await sample(2000);

  manager._activeTranscriptions = 1;
  await sample(9000);
  clock.now += 61_000;
  await sample(9000);
  assert.deepEqual(kinds(calls), ["stop"]);

  // Still starting: judged once it is up.
  serverManager.process = {};
  serverManager.ready = false;
  clock.now += 61_000;
  await sample(9000);
  assert.deepEqual(kinds(calls), ["stop"]);
});

test("a CPU fallback during the game gets its GPU back once there is room and nothing uses it", async (t) => {
  const { guard, manager, calls, clock, sample, enable, fallBackToCpu, statusChanges } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);
  await sample(2000);

  // A dictation during the game: the transcription's own start fell back.
  guard.setDictationState("recording");
  fallBackToCpu();
  await sample(1800);
  guard.setDictationState("idle");
  assert.equal(guard.isHoldingGpuBack(), true);

  // Room again, but a transcription is running on the fallback server.
  manager._activeTranscriptions = 1;
  await sample(9000);
  clock.now += 61_000;
  await sample(9000);
  assert.deepEqual(kinds(calls), ["stop"]);

  manager._activeTranscriptions = 0;
  await sample(9000);
  clock.now += 60_000;
  await sample(9000);
  assert.deepEqual(kinds(calls), ["stop", "forget", "stop", "start"]);
  assert.deepEqual(calls[1], ["forget", "cuda"]);
  assert.equal(calls[3][2].useCuda, true);
  assert.equal(statusChanges.length, 1);
});

test("a GPU failure from before the unload is left alone", async (t) => {
  const { guard, manager, serverManager, calls, sample, enable } = setup();
  t.after(() => guard.stop());
  // CUDA failed earlier this session; the server runs on Vulkan.
  manager.getFailedGpuBackends = () => ["cuda"];
  serverManager.useCuda = false;
  serverManager.useVulkan = true;
  await enable();
  await sample(500);

  // Vulkan comes back on the CPU by choice (pack removed): nothing is owed.
  serverManager.process = {};
  serverManager.ready = true;
  serverManager.useVulkan = false;
  manager.currentServerModel = "turbo";
  await sample(9000);
  assert.deepEqual(kinds(calls), ["stop"]);
  assert.equal(guard.isHoldingGpuBack(), false);
});

test("turning the guard off reloads what it unloaded and stops sampling", async (t) => {
  const { guard, calls, spawned, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);
  await sample(2000);
  await sample(6000);

  guard.setEnabled(false);
  await flush();

  assert.deepEqual(kinds(calls), ["stop", "start"]);
  assert.equal(spawned[0].proc.killed, true);
});

test("turning the guard off on a full GPU drops the reload", async (t) => {
  const { guard, calls, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);

  guard.setEnabled(false);
  await flush();

  assert.deepEqual(kinds(calls), ["stop"]);
  assert.equal(guard.getStatus().unloaded, false);
});

test("a server started by something else owes no reload", async (t) => {
  const { guard, serverManager, manager, calls, clock, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);

  serverManager.process = {};
  serverManager.ready = true;
  manager.currentServerModel = "turbo";
  await sample(9000);
  clock.now += 61_000;
  await sample(9000);

  assert.deepEqual(calls, [["stop"]]);
  assert.equal(guard.getStatus().unloaded, false);
});

test("a reload owed for a model dictation no longer uses lapses", async (t) => {
  const { guard, calls, clock, sample, enable } = setup();
  t.after(() => guard.stop());
  await enable();
  await sample(500);

  guard.setDictationModel("turbo");
  assert.equal(guard.getStatus().unloaded, true);
  guard.setDictationModel("large-v3");
  assert.equal(guard.getStatus().unloaded, false);

  clock.now += 61_000;
  await sample(9000);
  guard.setDictationState("recording");
  await flush();
  assert.deepEqual(calls, [["stop"]]);
});

test("a CPU or remote server is never watched", async (t) => {
  const { guard, serverManager, spawned, enable } = setup();
  t.after(() => guard.stop());
  serverManager.useCuda = false;
  await enable();
  assert.equal(spawned.length, 0);

  serverManager.useVulkan = true;
  serverManager.isRemote = true;
  await guard._check();
  assert.equal(spawned.length, 0);
});

test("with several NVIDIA GPUs only a CUDA server pinned by UUID is watched", async (t) => {
  const { guard, serverManager, spawned, enable } = setup({ gpuCount: 2 });
  const saved = process.env.TRANSCRIPTION_GPU_UUID;
  t.after(() => {
    guard.stop();
    if (saved === undefined) delete process.env.TRANSCRIPTION_GPU_UUID;
    else process.env.TRANSCRIPTION_GPU_UUID = saved;
  });
  delete process.env.TRANSCRIPTION_GPU_UUID;
  await enable();
  assert.equal(spawned.length, 0);

  process.env.TRANSCRIPTION_GPU_UUID = "GPU-1234";
  serverManager.useCuda = false;
  serverManager.useVulkan = true;
  await guard._check();
  assert.equal(spawned.length, 0);

  serverManager.useCuda = true;
  serverManager.useVulkan = false;
  await guard._check();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].args.at(-1), "--id=GPU-1234");
});

test("without nvidia-smi nothing is spawned", async (t) => {
  const { guard, spawned, enable } = setup({ smiPath: null });
  t.after(() => guard.stop());
  await enable();
  assert.equal(spawned.length, 0);
});

test("the guard stays off until enabled", async (t) => {
  const { guard, spawned, calls } = setup();
  t.after(() => guard.stop());
  await guard._check();
  guard.setDictationState("recording");
  assert.equal(spawned.length, 0);
  assert.deepEqual(calls, []);
});
