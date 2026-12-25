const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getSystemErrorMap } = require("node:util");
const {
  VULKAN_DEVICE_LOST_STDERR,
  CUDA_OUT_OF_MEMORY_STDERR,
} = require("./harness/whisperServerStderr");

// Drives the real _doStart against a fake whisper-server process: a GPU start
// that fails must hand the fallback its key error line, where the warn log used
// to keep only the first 200 characters of the device banner (#1736, #1340).
const serverModulePath = require.resolve("../../src/helpers/whisperServer");
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-gpu-reason-"));
const modelPath = path.join(userDataDir, "ggml-large-v3-turbo.bin");
fs.writeFileSync(modelPath, "model");
test.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

const BINARY = {
  cpu: "/fake/whisper-server",
  cuda: "/fake/whisper-server-cuda",
  vulkan: "/fake/whisper-server-vulkan",
};
// Binary path -> how its fake process behaves
const behaviours = new Map();
const warnings = [];
// Every spawn's arguments and environment, newest last
const spawns = [];

function fakeWhisperServer({
  stderr = "",
  exit = null,
  launchError = null,
  healthy = false,
  // Like a real crash: "exit" first, then the last stderr and "close" once stdio drains
  closeDelayMs = 0,
  lateStderr = "",
  // Called once, when something first waits for "close" with once()
  onCloseWait = null,
} = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.exitCode = null;
  child.healthy = healthy;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let closed = false;
  const close = (code, signal) => {
    if (closed) return;
    closed = true;
    child.exitCode = code;
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  };
  // Set between "exit" and "close": a kill then makes "close" fire, as stop() does
  let finishClose = null;
  child.kill = (signal = "SIGTERM") => {
    child.killed = true;
    setImmediate(() => (finishClose ? finishClose() : close(null, signal)));
    return true;
  };
  child.once = (event, listener) => {
    if (event === "close" && onCloseWait) {
      const notify = onCloseWait;
      onCloseWait = null;
      setImmediate(notify);
    }
    return EventEmitter.prototype.once.call(child, event, listener);
  };
  if (launchError) {
    // What Node does when spawn fails: no pid, an "error" event, then "close"
    // with the negative error number as the exit code
    const [errno] = [...getSystemErrorMap()].find(([, [name]]) => name === launchError);
    child.pid = undefined;
    setImmediate(() => {
      child.emit("error", Object.assign(new Error(`spawn ${launchError}`), { code: launchError }));
      close(errno, null);
    });
    return child;
  }
  const exitThenClose = (code, signal) => {
    closed = true;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit("exit", code, signal);
    let done = false;
    finishClose = () => {
      if (done) return;
      done = true;
      if (lateStderr) child.stderr.emit("data", Buffer.from(lateStderr));
      child.emit("close", code, signal);
    };
    setTimeout(finishClose, closeDelayMs);
  };
  // Output lands after _doStart attaches its handlers; then the process ends.
  setImmediate(() => {
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    if (!exit) return;
    const end = closeDelayMs ? exitThenClose : close;
    setImmediate(() => end(exit.code ?? null, exit.signal ?? null));
  });
  return child;
}

const originalLoad = Module._load;
Module._load = function loadWithFakeProcess(request, parent, isMain) {
  if (request === "electron") {
    return { app: { getPath: () => userDataDir, isReady: () => false } };
  }
  if (parent?.filename === serverModulePath) {
    if (request === "child_process") {
      return {
        ...childProcess,
        spawn: (binary, args, options) => {
          spawns.push({ binary, args, env: options.env });
          // A behaviour can depend on the arguments (e.g. a --device pin)
          const behaviour = behaviours.get(binary);
          const resolved = typeof behaviour === "function" ? behaviour(args) : behaviour;
          // What Node does for a launch error it has no "error" event for:
          // spawn() itself throws. On Windows a binary Smart App Control
          // blocks fails this way, as "spawn UNKNOWN" (#3511).
          if (resolved?.throws) {
            throw Object.assign(new Error(`spawn ${resolved.throws}`), {
              code: resolved.throws,
              syscall: "spawn",
            });
          }
          return fakeWhisperServer(resolved);
        },
      };
    }
    if (request === "./debugLogger") {
      const ignore = () => {};
      return {
        debug: ignore,
        info: ignore,
        error: ignore,
        warn: (message, meta) => warnings.push({ message, meta }),
      };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};
let WhisperServerManager;
try {
  WhisperServerManager = require(serverModulePath);
} finally {
  Module._load = originalLoad;
}

function createManager(t) {
  behaviours.clear();
  warnings.length = 0;
  spawns.length = 0;
  behaviours.set(BINARY.cpu, { healthy: true });
  const manager = new WhisperServerManager();
  manager.getServerBinaryPath = (options = {}) =>
    options.preferCuda ? BINARY.cuda : options.preferVulkan ? BINARY.vulkan : BINARY.cpu;
  manager.findAvailablePort = async () => 8199;
  manager.getFFmpegPath = () => null;
  manager.checkHealth = async () => Boolean(manager.process?.healthy);
  // The fake process has no socket: whoever answers is taken to be the child
  manager.checkPortOwner = async () => (manager.process ? "child" : "none");
  t.after(() => manager.stop());
  return manager;
}

// Like the real server, it answers only once the model (and its log) has loaded
function answerAfterOutput(manager) {
  manager.checkHealth = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return Boolean(manager.process?.healthy);
  };
}

function fallbackWarning() {
  return warnings.find(({ message }) =>
    message.endsWith("whisper-server failed, falling back to CPU")
  );
}

test("a child closing during ownership verification can restart on the next dictation", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cpu, { healthy: true, exit: { code: 1 } });
  manager.checkPortOwner = async () => {
    await new Promise((resolve) => manager.process.once("close", resolve));
    return "child";
  };

  await assert.rejects(manager.start(modelPath, { threads: 4 }), /process died during startup/);
  assert.equal(manager.ready, false);

  behaviours.set(BINARY.cpu, { healthy: true });
  manager.checkPortOwner = async () => "child";
  await manager.start(modelPath, { threads: 4 });
  assert.equal(spawns.length, 2);
  assert.equal(manager.getStatus().running, true);
});

test("stop during the port scan prevents Whisper from spawning after shutdown", async (t) => {
  const manager = createManager(t);
  const scan = Promise.withResolvers();
  manager.findAvailablePort = () => scan.promise;
  const starting = manager.start(modelPath, { useCuda: true });
  await manager.stop();
  scan.resolve(8199);
  await assert.rejects(starting, { isStopped: true });
  assert.equal(spawns.length, 0);
  assert.equal(manager.port, null);
  await manager.start(modelPath);
  assert.equal(manager.getStatus().running, true);
});

test("stop during ownership verification cancels startup without a GPU fallback", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cuda, { healthy: true });
  manager.checkPortOwner = async () => {
    await manager.stop();
    return "child";
  };

  await assert.rejects(manager.start(modelPath, { useCuda: true }), { isStopped: true });
  assert.equal(manager.ready, false);
  assert.equal(spawns.length, 1);
});

// Only the CUDA startup encounters a busy port. An unexpected CPU retry can
// then finish immediately so the tests report it without waiting for a timeout.
function cudaPortConflict(t, behaviour = {}) {
  const manager = createManager(t);
  behaviours.set(BINARY.cuda, { healthy: true, ...behaviour });
  manager.checkPortOwner = async () => (manager.useCuda ? "other" : "child");
  return manager;
}

test("a CUDA bind failure after another listener answered does not disable the GPU", async (t) => {
  const manager = cudaPortConflict(t, {
    stderr:
      "whisper_backend_init_gpu: using CUDA0 backend\n" +
      "couldn't bind to server socket: hostname=127.0.0.1 port=8199\n",
    exit: { code: 1 },
  });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(payload));

  await assert.rejects(manager.start(modelPath, { useCuda: true }), { portConflict: true });
  assert.equal(manager.ready, false);
  assert.equal(spawns.length, 1);
  assert.deepEqual(events, []);
});

test("a silent CUDA exit after a confirmed port conflict does not disable the GPU", async (t) => {
  const manager = cudaPortConflict(t, { exit: { code: 1 } });

  await assert.rejects(manager.start(modelPath, { useCuda: true }), { portConflict: true });
  assert.equal(manager.process, null);
  assert.equal(spawns.length, 1);
});

test("a port answered by another process fails at once, not as a GPU failure", async (t) => {
  const manager = cudaPortConflict(t);

  await assert.rejects(manager.start(modelPath, { useCuda: true }), { portConflict: true });
  assert.equal(manager.process, null);
  assert.equal(spawns.length, 1);
});

test("#1340: a Vulkan server that dies at startup reports the createDevice error", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.vulkan, { stderr: VULKAN_DEVICE_LOST_STDERR, exit: { code: 3 } });
  const events = [];
  manager.on("gpu-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useVulkan: true });

  assert.equal(manager.useVulkan, false, "the CPU server took over");
  assert.deepEqual(events, [
    {
      reason: "vk::PhysicalDevice::createDevice: ErrorDeviceLost",
      fallbackBackend: "cpu",
      proven: false,
    },
  ]);
  const warning = fallbackWarning();
  assert.equal(warning.meta.reason, "vk::PhysicalDevice::createDevice: ErrorDeviceLost");
});

test("a CUDA server that runs out of memory at startup reports the failed allocation", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cuda, { stderr: CUDA_OUT_OF_MEMORY_STDERR, exit: { code: 3 } });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useCuda: true });

  assert.equal(manager.useCuda, false);
  assert.deepEqual(events, [
    {
      reason:
        "ggml_backend_cuda_buffer_type_alloc_buffer: allocating 1533.14 MiB on device 0: cudaMalloc failed: out of memory",
      fallbackBackend: "cpu",
      proven: false,
    },
  ]);
});

test("a CUDA server that comes up without its GPU reports why, not a startup timeout", async (t) => {
  const cases = [
    [
      "ggml_cuda_init: failed to initialize CUDA: no CUDA-capable device is detected\n" +
        "whisper_backend_init_gpu: no GPU found\n",
      "ggml_cuda_init: failed to initialize CUDA: no CUDA-capable device is detected",
    ],
    [
      "whisper_backend_init_gpu: no GPU found\n",
      "server started without initializing its GPU backend",
    ],
  ];
  for (const [stderr, reason] of cases) {
    const manager = createManager(t);
    behaviours.set(BINARY.cuda, { stderr, healthy: true });
    answerAfterOutput(manager);
    const events = [];
    manager.on("cuda-fallback", (payload) => events.push(payload));

    await manager.start(modelPath, { useCuda: true });

    assert.equal(manager.useCuda, false);
    assert.deepEqual(events, [{ reason, fallbackBackend: "cpu", proven: false }]);
    await manager.stop();
  }
});

test("a bundled whisper-server built for CUDA reports the GPU it runs on (#2168)", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cpu, {
    stderr: "whisper_backend_init_gpu: using CUDA0 backend\n",
    healthy: true,
  });
  answerAfterOutput(manager);
  let bundledGpuEvents = 0;
  manager.on("bundled-gpu", () => bundledGpuEvents++);

  await manager.start(modelPath, {});

  assert.equal(manager.useCuda, false);
  assert.equal(manager.getStatus().gpuBackend, "cuda");
  assert.equal(manager.getStatus().gpuAccelerated, true);
  assert.equal(bundledGpuEvents, 1);
});

const VULKAN_DEVICE =
  "ggml_vulkan: 0 = NVIDIA GeForce RTX 3060 (NVIDIA) | uma: 0 | fp16: 1 | warp size: 32\n";
const USING_VULKAN = "whisper_backend_init_gpu: using Vulkan0 backend\n";
const LOADER_ERROR =
  "whisper-server-cuda: error while loading shared libraries: libcudart.so.12: cannot open shared object file: No such file or directory\n";

test("a CUDA server that fails at startup moves to an installed Vulkan pack", async (t) => {
  const manager = createManager(t);
  answerAfterOutput(manager);
  behaviours.set(BINARY.cuda, { stderr: LOADER_ERROR, exit: { code: 127 } });
  behaviours.set(BINARY.vulkan, { stderr: VULKAN_DEVICE + USING_VULKAN, healthy: true });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(["cuda", payload]));
  manager.on("gpu-fallback", (payload) => events.push(["vulkan", payload]));

  await manager.start(modelPath, { useCuda: true, fallbackToVulkan: true });

  assert.equal(manager.useVulkan, true);
  assert.equal(manager.getStatus().gpuBackend, "vulkan");
  assert.equal(manager.gpuFallbackActive, false);
  assert.deepEqual(events, [
    ["cuda", { reason: LOADER_ERROR.trim(), fallbackBackend: "vulkan", proven: false }],
  ]);
});

test("a CUDA pack that fails lands on a bundled CUDA build: the GPU stays on (#2168)", async (t) => {
  const manager = createManager(t);
  answerAfterOutput(manager);
  behaviours.set(BINARY.cuda, { stderr: LOADER_ERROR, exit: { code: 127 } });
  behaviours.set(BINARY.cpu, {
    stderr: "whisper_backend_init_gpu: using CUDA0 backend\n",
    healthy: true,
  });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useCuda: true });

  assert.equal(manager.useCuda, false);
  assert.deepEqual(events, [
    { reason: LOADER_ERROR.trim(), fallbackBackend: "cuda", proven: false },
  ]);
});

test("a Vulkan pin to a device that is gone is cleared, not saved as a GPU failure (#1606)", async (t) => {
  const manager = createManager(t);
  answerAfterOutput(manager);
  // ggml finds no device 1, so whisper.cpp runs on the CPU
  behaviours.set(BINARY.vulkan, (args) => ({
    stderr:
      VULKAN_DEVICE +
      (args.includes("--device") ? "whisper_backend_init_gpu: no GPU found\n" : USING_VULKAN),
    healthy: true,
  }));
  const events = [];
  manager.on("gpu-fallback", (payload) => events.push(["gpu-fallback", payload]));
  manager.on("vulkan-device-pin-cleared", () => events.push(["pin-cleared"]));

  await manager.start(modelPath, { useVulkan: true, vulkanDeviceIndex: 1 });

  assert.deepEqual(events, [["pin-cleared"]]);
  assert.equal(manager.useVulkan, true);
  assert.equal(manager.getStatus().gpuBackend, "vulkan");
  assert.equal(spawns.at(-1).args.includes("--device"), false);
});

test("a swapped Vulkan device order clears a pin that now points to an iGPU and restarts once", async (t) => {
  const manager = createManager(t);
  answerAfterOutput(manager);
  const swappedBanner = [
    "ggml_vulkan: Found 2 Vulkan devices:",
    "ggml_vulkan: 0 = AMD Radeon RX 7900 XTX (AMD) | uma: 0 | fp16: 1 |",
    "ggml_vulkan: 1 = Intel(R) UHD Graphics 770 (Intel) | uma: 1 | fp16: 1 |",
    "",
  ].join("\n");
  const spawnsBefore = spawns.length;
  behaviours.set(BINARY.vulkan, (args) => ({
    stderr:
      swappedBanner +
      (args.includes("--device")
        ? "whisper_backend_init_gpu: using Vulkan1 backend\n"
        : "whisper_backend_init_gpu: using Vulkan0 backend\n"),
    healthy: true,
  }));
  const events = [];
  manager.on("vulkan-device-pinned", (payload) => events.push(["pinned", payload]));
  manager.on("vulkan-device-pin-cleared", () => events.push(["pin-cleared"]));

  await manager.start(modelPath, { useVulkan: true, vulkanDeviceIndex: 1 });

  assert.deepEqual(events, [["pin-cleared"]]);
  assert.equal(spawns.length - spawnsBefore, 2, "initial start plus one unpinned restart");
  assert.equal(spawns.at(-1).args.includes("--device"), false);
  assert.equal(manager.getStatus().gpuBackend, "vulkan");
});

test("a Vulkan pin pointing to an iGPU re-pins to the discrete device at another index without looping", async (t) => {
  const manager = createManager(t);
  answerAfterOutput(manager);
  const shiftedBanner = [
    "ggml_vulkan: Found 3 Vulkan devices:",
    "ggml_vulkan: 0 = Intel(R) UHD Graphics 770 (Intel) | uma: 1 | fp16: 1 |",
    "ggml_vulkan: 1 = AMD Radeon Graphics (AMD) | uma: 1 | fp16: 1 |",
    "ggml_vulkan: 2 = AMD Radeon RX 7900 XTX (AMD) | uma: 0 | fp16: 1 |",
    "",
  ].join("\n");
  const spawnsBefore = spawns.length;
  behaviours.set(BINARY.vulkan, () => ({
    stderr: shiftedBanner + "whisper_backend_init_gpu: using Vulkan2 backend\n",
    healthy: true,
  }));
  const events = [];
  manager.on("vulkan-device-pinned", (payload) => events.push(["pinned", payload]));
  manager.on("vulkan-device-pin-cleared", () => events.push(["pin-cleared"]));

  await manager.start(modelPath, { useVulkan: true, vulkanDeviceIndex: 1 });

  assert.deepEqual(events, [["pinned", { index: 2, name: "AMD Radeon RX 7900 XTX" }]]);
  assert.equal(spawns.length - spawnsBefore, 2, "initial start plus one re-pinned restart");
  const deviceFlagIdx = spawns.at(-1).args.indexOf("--device");
  assert.equal(spawns.at(-1).args[deviceFlagIdx + 1], "2");
  assert.equal(manager.getStatus().gpuBackend, "vulkan");
});

test("an all-iGPU Vulkan system never restart-loops when a pin is set", async (t) => {
  const manager = createManager(t);
  answerAfterOutput(manager);
  const allIgpuBanner = [
    "ggml_vulkan: Found 2 Vulkan devices:",
    "ggml_vulkan: 0 = Intel(R) UHD Graphics 770 (Intel) | uma: 1 | fp16: 1 |",
    "ggml_vulkan: 1 = AMD Radeon 780M (AMD) | uma: 1 | fp16: 1 |",
    "whisper_backend_init_gpu: using Vulkan1 backend",
    "",
  ].join("\n");
  const spawnsBefore = spawns.length;
  behaviours.set(BINARY.vulkan, { stderr: allIgpuBanner, healthy: true });
  const events = [];
  manager.on("vulkan-device-pinned", (payload) => events.push(["pinned", payload]));
  manager.on("vulkan-device-pin-cleared", () => events.push(["pin-cleared"]));

  await manager.start(modelPath, { useVulkan: true, vulkanDeviceIndex: 1 });

  assert.deepEqual(events, []);
  assert.equal(spawns.length - spawnsBefore, 1);
  assert.equal(manager.getStatus().gpuBackend, "vulkan");
});

test("a Linux CUDA start puts the pack's own folder first on the library path", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  const libraryPath = process.env.LD_LIBRARY_PATH;
  process.env.LD_LIBRARY_PATH = "/opt/cuda/lib64";
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (libraryPath === undefined) delete process.env.LD_LIBRARY_PATH;
    else process.env.LD_LIBRARY_PATH = libraryPath;
  });
  const manager = createManager(t);
  answerAfterOutput(manager);
  behaviours.set(BINARY.cuda, {
    stderr: "whisper_backend_init_gpu: using CUDA0 backend\n",
    healthy: true,
  });

  await manager.start(modelPath, { useCuda: true });

  assert.equal(spawns.at(-1).env.LD_LIBRARY_PATH, `${path.dirname(BINARY.cuda)}:/opt/cuda/lib64`);
  assert.equal(manager.getStatus().gpuBackend, "cuda");
});

test("a final startup timeout stops a whisper CPU child that never answered", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cpu, { healthy: false });
  const wait = manager.waitForReady.bind(manager);
  manager.waitForReady = (info) => wait(info, 1);
  await assert.rejects(manager.start(modelPath, { threads: 4 }), /failed to start within/);
  assert.equal(manager.process, null);
  assert.equal(manager.ready, false);
});

test("a GPU server that never answers is reported as a startup timeout", async (t) => {
  const manager = createManager(t);
  // Prints its banner and hangs
  behaviours.set(BINARY.vulkan, { stderr: "ggml_vulkan: Found 1 Vulkan devices:\n" });
  // Stands in for the real 120 s wait, which throws exactly this at its deadline
  const waitForReady = manager.waitForReady.bind(manager);
  manager.waitForReady = async (getProcessInfo, timeoutMs) => {
    if (manager.useVulkan) {
      throw new Error(`whisper-server failed to start within ${timeoutMs}ms`);
    }
    return waitForReady(getProcessInfo, timeoutMs);
  };
  const events = [];
  manager.on("gpu-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useVulkan: true });

  assert.deepEqual(events, [
    { reason: "startup timed out after 120 s", fallbackBackend: "cpu", proven: false },
  ]);
});

test("a GPU binary that cannot be launched reports its error, not exit code -2", async (t) => {
  const manager = createManager(t);
  // A pack whose binary went missing: Node saved this as "exit code -2"
  behaviours.set(BINARY.cuda, { launchError: "ENOENT" });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useCuda: true });

  assert.equal(manager.useCuda, false, "the CPU server took over");
  assert.deepEqual(events, [
    { reason: "could not launch (ENOENT)", fallbackBackend: "cpu", proven: false },
  ]);
});

test("#3511: a GPU pack Windows refuses to launch falls back to CPU instead of failing the start", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cuda, { throws: "UNKNOWN" });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useCuda: true });

  assert.equal(manager.useCuda, false, "the CPU server took over");
  assert.equal(manager.ready, true);
  assert.equal(manager.gpuFallbackActive, true);
  assert.deepEqual(
    spawns.map(({ binary }) => binary),
    [BINARY.cuda, BINARY.cpu]
  );
  // Unproven, so main saves it and later dictations skip CUDA
  assert.deepEqual(events, [
    { reason: "could not launch (UNKNOWN)", fallbackBackend: "cpu", proven: false },
  ]);
});

test("#3511: a blocked CUDA pack tries Vulkan, then CPU when Vulkan is blocked too", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cuda, { throws: "UNKNOWN" });
  behaviours.set(BINARY.vulkan, { throws: "EPERM" });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(["cuda", payload]));
  manager.on("gpu-fallback", (payload) => events.push(["vulkan", payload]));

  await manager.start(modelPath, { useCuda: true, fallbackToVulkan: true });

  assert.equal(manager.useCuda, false);
  assert.equal(manager.useVulkan, false);
  assert.equal(manager.ready, true);
  assert.deepEqual(
    spawns.map(({ binary }) => binary),
    [BINARY.cuda, BINARY.vulkan, BINARY.cpu]
  );
  assert.deepEqual(events, [
    ["cuda", { reason: "could not launch (UNKNOWN)", fallbackBackend: "vulkan", proven: false }],
    ["vulkan", { reason: "could not launch (EPERM)", fallbackBackend: "cpu", proven: false }],
  ]);
});

test("#3511: a CPU binary that can't be launched fails with its error, without a thread retry", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cpu, { throws: "UNKNOWN" });

  // An auto-tuned thread count would otherwise be retried at the default
  await assert.rejects(
    manager._doStart(modelPath, {
      threadResolution: { threads: 8, source: "auto", availableParallelism: 16 },
    }),
    { message: "spawn UNKNOWN", code: "UNKNOWN" }
  );
  assert.equal(spawns.length, 1);
  assert.equal(manager.process, null);
  assert.equal(manager.ready, false);
});

test("a CPU binary with an async spawn error (ENOENT) also skips the thread retry", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cpu, { launchError: "ENOENT" });

  await assert.rejects(
    manager._doStart(modelPath, {
      threadResolution: { threads: 8, source: "auto", availableParallelism: 16 },
    })
  );
  assert.equal(spawns.length, 1);
});

test("a Vulkan server that crashes on Windows reports the status code in hex", async (t) => {
  const manager = createManager(t);
  // A driver access violation prints nothing and exits with STATUS_ACCESS_VIOLATION
  behaviours.set(BINARY.vulkan, {
    stderr: "ggml_vulkan: Found 1 Vulkan devices:\n",
    exit: { code: 0xc0000005 },
  });
  const events = [];
  manager.on("gpu-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useVulkan: true });

  assert.deepEqual(events, [
    { reason: "exit code 0xC0000005", fallbackBackend: "cpu", proven: false },
  ]);
});

// The startup poll can see the child exited (Node's "exit") before "close" has
// delivered its status and last stderr; the reason must not read as a timeout.
test("a GPU crash seen before its close event is reported by its signal", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.vulkan, {
    stderr: "ggml_vulkan: Found 1 Vulkan devices:\n",
    exit: { signal: "SIGSEGV" },
    closeDelayMs: 300,
  });
  const events = [];
  manager.on("gpu-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useVulkan: true });

  assert.deepEqual(events, [
    { reason: "terminated by SIGSEGV", fallbackBackend: "cpu", proven: false },
  ]);
});

test("a GPU crash keeps the cause line stderr delivers before close", async (t) => {
  const manager = createManager(t);
  behaviours.set(BINARY.cuda, {
    stderr: "ggml_cuda_init: found 1 CUDA devices:\n",
    lateStderr: CUDA_OUT_OF_MEMORY_STDERR,
    exit: { code: 1 },
    closeDelayMs: 300,
  });
  const events = [];
  manager.on("cuda-fallback", (payload) => events.push(payload));

  await manager.start(modelPath, { useCuda: true });

  assert.equal(events.length, 1);
  assert.match(events[0].reason, /out of memory/i);
});

// stop() during the wait for a crashed child's "close" (its kill is what brings
// "close") must end startup as a stop: no GPU fallback, no CPU server after it.
test("stop while a crashed GPU child drains its close cancels startup", async (t) => {
  const manager = createManager(t);
  let stopping = null;
  behaviours.set(BINARY.vulkan, {
    stderr: "ggml_vulkan: Found 1 Vulkan devices:\n",
    exit: { signal: "SIGSEGV" },
    closeDelayMs: 900,
    onCloseWait: () => {
      stopping = manager.stop();
    },
  });
  const fallbacks = [];
  manager.on("gpu-fallback", (payload) => fallbacks.push(payload));

  await assert.rejects(manager.start(modelPath, { useVulkan: true }), { isStopped: true });
  await stopping;
  assert.ok(stopping, "stop() ran while startup waited for close");
  assert.deepEqual(
    spawns.map((spawn) => spawn.binary),
    [BINARY.vulkan]
  );
  assert.deepEqual(fallbacks, []);
  assert.equal(manager.getStatus().running, false);
});
