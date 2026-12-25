const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const { disposeIpcServices } = require("./harness/ipcServices");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Runs the real GPU-failure handlers from ipcHandlers.js outside Electron. The
// saved reason must follow WHISPER_GPU_FAILED everywhere the flag is set,
// cleared or reported (#1736).
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
// Loaded through the mock hook below, never at the top level, so its server
// manager gets the electron stub
const whisperModulePath = require.resolve("../../src/helpers/whisper");
const originalLoad = Module._load;
const handlers = new Map();
const broadcasts = [];
// A private userData, so nothing (e.g. tokenStore's auth-token.bin) is read from a shared temp dir
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-gpu-ipc-"));
const electronStub = {
  app: {
    getPath: () => userDataDir,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on() {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on() {},
    removeHandler() {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class {
    // The dictation window (fallback pop-up) and the control panel (Settings).
    // Each send records what .env held at that moment.
    static getAllWindows() {
      return ["dictation", "control-panel"].map((window) => ({
        isDestroyed: () => false,
        webContents: {
          send: (channel, data) =>
            channel !== "effective-policy-changed" &&
            broadcasts.push({ window, channel, data, failed: process.env.WHISPER_GPU_FAILED }),
        },
      }));
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  // Never reach the OS keychain (tokenStore and environment.js load secretCrypto)
  if (request === "./secretCrypto") return { isAvailable: () => false };
  if (parent?.filename === handlersModulePath) {
    if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    // The status handlers probe the machine's GPUs; the answer is irrelevant here
    if (request === "../utils/gpuDetection") {
      return { detectNvidiaGpu: async () => ({ hasNvidiaGpu: false }) };
    }
    if (request === "../utils/vulkanDetection") {
      return { detectVulkanGpu: async () => ({ available: true }) };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

const FAILURE_KEYS = [
  "WHISPER_GPU_FAILED",
  "WHISPER_GPU_FAILED_REASON_CUDA",
  "WHISPER_GPU_FAILED_REASON_VULKAN",
];
const ENV_KEYS = [
  ...FAILURE_KEYS,
  "WHISPER_CUDA_ENABLED",
  "WHISPER_VULKAN_ENABLED",
  "WHISPER_VULKAN_DEVICE",
  "WHISPER_VULKAN_DEVICE_NAME",
];
let target;
const savedEnv = {};
test.beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  broadcasts.length = 0;
});
test.afterEach(() => {
  disposeIpcServices(target);
  target = undefined;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const DEVICE_LOST = "vk::PhysicalDevice::createDevice: ErrorDeviceLost";
const KERNEL_IMAGE = "CUDA error: no kernel image is available for execution on the device";

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function createHandlers({
  downloadError = null,
  deleteError = null,
  cudaDeletedCount = 1,
  needsUpdate = false,
  isSupported = true,
} = {}) {
  const IPCHandlers = require(handlersModulePath);
  const WhisperManager = require(whisperModulePath);
  // The real manager, so the status reports the pack main has in use from the
  // same rule every server start uses. No server is ever started here.
  let stopServerCalls = 0;
  const whisperManager = Object.assign(new WhisperManager(), {
    stopServer: async () => {
      stopServerCalls++;
    },
    restartServerWithGpuPreference: async () => ({ success: true, restarted: false }),
  });
  const { serverManager } = whisperManager;
  const download = async () => {
    if (downloadError) throw downloadError;
  };
  const whisperCudaManager = {
    isSupported: () => isSupported,
    isDownloaded: () => true,
    needsUpdate: () => needsUpdate,
    isDownloading: () => false,
    getCudaBinaryPath: () => "/userData/bin/whisper-cuda/whisper-server",
    download,
    delete: async () =>
      deleteError
        ? {
            success: false,
            deleted_count: 0,
            error: deleteError,
            path: "/userData/bin/whisper-cuda",
          }
        : { success: true, deleted_count: cudaDeletedCount },
  };
  const whisperVulkanManager = {
    isSupported: () => isSupported,
    isDownloaded: () => true,
    needsUpdate: () => needsUpdate,
    isDownloading: () => false,
    binDir: "/userData/bin/whisper-vulkan",
    download,
    // The shared pack manager's own result, which the Vulkan handler reads
    delete: async () => ({
      deletedCount: deleteError ? 0 : 1,
      freedBytes: deleteError ? 0 : 1,
      error: deleteError,
    }),
  };
  whisperManager.setGpuBinaryManagers({ cuda: whisperCudaManager, vulkan: whisperVulkanManager });
  // What each .env rewrite would persist, captured at the moment of the write
  const envWrites = [];
  target = Object.assign(Object.create(IPCHandlers.prototype), {
    environmentManager: {
      saveAllKeysToEnvFile: async () => {
        envWrites.push(Object.fromEntries(FAILURE_KEYS.map((key) => [key, process.env[key]])));
        return { success: true };
      },
    },
    whisperManager,
    whisperCudaManager,
    whisperVulkanManager,
  });
  const context = new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
  IPCHandlers.prototype.setupHandlers.call(withDevicePolicy(context));
  context._attachWhisperServerListeners(serverManager);
  const invoke = (channel) => handlers.get(channel)({ sender: { isDestroyed: () => true } });
  return { serverManager, invoke, envWrites, getStopServerCalls: () => stopServerCalls };
}

test("a Vulkan fallback saves its reason with the flag", () => {
  const { serverManager, envWrites } = createHandlers();

  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST, fallbackBackend: "cpu" });

  assert.equal(process.env.WHISPER_GPU_FAILED, "vulkan");
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_VULKAN, DEVICE_LOST);
  assert.deepEqual(envWrites.at(-1), {
    WHISPER_GPU_FAILED: "vulkan",
    WHISPER_GPU_FAILED_REASON_CUDA: undefined,
    WHISPER_GPU_FAILED_REASON_VULKAN: DEVICE_LOST,
  });
  // Announced once per window, by its own notification, after the save
  assert.deepEqual(
    broadcasts.map(({ window, channel, failed }) => [window, channel, failed]),
    [
      ["dictation", "gpu-fallback-notification", "vulkan"],
      ["control-panel", "gpu-fallback-notification", "vulkan"],
    ]
  );
});

test("the status IPC reports each backend's own saved reason", async () => {
  const { serverManager, invoke } = createHandlers();
  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });
  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });

  const vulkan = await invoke("get-vulkan-whisper-status");
  const cuda = await invoke("get-cuda-whisper-status");

  assert.equal(vulkan.gpuFailed, true);
  assert.equal(vulkan.gpuFailReason, DEVICE_LOST);
  assert.equal(cuda.gpuFailed, true);
  assert.equal(cuda.gpuFailReason, KERNEL_IMAGE);
});

test("a failure with no readable reason clears the older one instead of showing it", async () => {
  const { serverManager, invoke } = createHandlers();
  process.env.WHISPER_GPU_FAILED_REASON_CUDA = KERNEL_IMAGE;

  serverManager.emit("cuda-fallback", { reason: null });

  assert.equal(process.env.WHISPER_GPU_FAILED, "cuda");
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_CUDA, undefined);
  assert.equal((await invoke("get-cuda-whisper-status")).gpuFailReason, null);
});

test("no reason is reported for a backend that is not marked failed", async () => {
  const { invoke } = createHandlers();
  // A leftover reason without its flag, e.g. from a hand-edited .env
  process.env.WHISPER_GPU_FAILED_REASON_VULKAN = DEVICE_LOST;

  const vulkan = await invoke("get-vulkan-whisper-status");

  assert.equal(vulkan.gpuFailed, false);
  assert.equal(vulkan.gpuFailReason, null);
});

test("Retry clears every saved reason with the flag", async () => {
  const { serverManager, invoke } = createHandlers();
  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });
  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_VULKAN, DEVICE_LOST);
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_CUDA, KERNEL_IMAGE);

  await invoke("whisper-gpu-retry");

  for (const key of FAILURE_KEYS) assert.equal(process.env[key], undefined, key);
});

test("deleting or re-downloading one pack clears only that pack's reason", async () => {
  const { serverManager, invoke } = createHandlers();
  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });
  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });

  await invoke("delete-vulkan-whisper-binary");
  assert.equal(process.env.WHISPER_GPU_FAILED, "cuda");
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_VULKAN, undefined);
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_CUDA, KERNEL_IMAGE);

  await invoke("download-cuda-whisper-binary");
  assert.equal(process.env.WHISPER_GPU_FAILED, undefined);
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_CUDA, undefined);
});

test("deleting the CUDA pack and re-downloading Vulkan clear their reasons too", async () => {
  const { serverManager, invoke } = createHandlers();

  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_CUDA, KERNEL_IMAGE);
  await invoke("delete-cuda-whisper-binary");
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_CUDA, undefined);

  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_VULKAN, DEVICE_LOST);
  await invoke("download-vulkan-whisper-binary");
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_VULKAN, undefined);
});

test("#3511: a Remove that leaves the CUDA files switches the pack off, and says so", async () => {
  const { serverManager, invoke } = createHandlers({
    deleteError: "EBUSY: resource busy",
    // Partial rm on Windows can delete unlocked DLLs before hitting the locked .exe
    needsUpdate: true,
  });
  process.env.WHISPER_CUDA_ENABLED = "true";
  serverManager.emit("cuda-fallback", { reason: "could not launch (UNKNOWN)" });
  broadcasts.length = 0;

  const result = await invoke("delete-cuda-whisper-binary");

  assert.deepEqual(result, {
    success: false,
    deleted_count: 0,
    error: "EBUSY: resource busy",
    path: "/userData/bin/whisper-cuda",
  });
  // A pack on disk is used unless its flag says "false"
  assert.equal(process.env.WHISPER_CUDA_ENABLED, "false");
  assert.equal(process.env.WHISPER_GPU_FAILED, undefined);
  assert.equal(process.env.WHISPER_GPU_FAILED_REASON_CUDA, undefined);
  const status = await invoke("get-cuda-whisper-status");
  assert.equal(status.downloaded, false, "never shown as ready while switched off");
  assert.equal(status.needsUpdate, false, "never stuck on re-download while switched off");
  assert.equal(status.path, null, "no binary path reported while switched off");
  assert.equal(status.inUse, false);
  assert.deepEqual(toldToReread(), [
    ["dictation", undefined],
    ["control-panel", undefined],
  ]);
});

test("#3511: a Remove that leaves the Vulkan files switches the pack off too", async () => {
  const { invoke } = createHandlers({
    deleteError: "EPERM: operation not permitted",
    needsUpdate: true,
  });
  process.env.WHISPER_VULKAN_ENABLED = "true";
  process.env.WHISPER_VULKAN_DEVICE = "1";
  process.env.WHISPER_VULKAN_DEVICE_NAME = "AMD Radeon RX 7900 XTX";

  const result = await invoke("delete-vulkan-whisper-binary");

  assert.deepEqual(result, {
    success: false,
    deletedCount: 0,
    error: "EPERM: operation not permitted",
    path: "/userData/bin/whisper-vulkan",
  });
  assert.equal(process.env.WHISPER_VULKAN_ENABLED, "false");
  assert.equal(process.env.WHISPER_VULKAN_DEVICE, undefined);
  assert.equal(process.env.WHISPER_VULKAN_DEVICE_NAME, undefined);
  const status = await invoke("get-vulkan-whisper-status");
  assert.equal(status.downloaded, false);
  assert.equal(status.needsUpdate, false);
});

test("vulkan-device-pinned persists index and device name and vulkan-device-pin-cleared removes both", () => {
  const { serverManager } = createHandlers();

  serverManager.emit("vulkan-device-pinned", { index: 2, name: "AMD Radeon RX 7900 XTX" });
  assert.equal(process.env.WHISPER_VULKAN_DEVICE, "2");
  assert.equal(process.env.WHISPER_VULKAN_DEVICE_NAME, "AMD Radeon RX 7900 XTX");

  serverManager.emit("vulkan-device-pin-cleared");
  assert.equal(process.env.WHISPER_VULKAN_DEVICE, undefined);
  assert.equal(process.env.WHISPER_VULKAN_DEVICE_NAME, undefined);
});

test("opting out via WHISPER_*_ENABLED=false keeps a failed pack out of inUse", async () => {
  const { serverManager, invoke } = createHandlers();
  process.env.WHISPER_CUDA_ENABLED = "false";
  process.env.WHISPER_VULKAN_ENABLED = "false";
  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });
  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });

  assert.equal((await invoke("get-cuda-whisper-status")).inUse, false);
  assert.equal((await invoke("get-vulkan-whisper-status")).inUse, false);
});

test("deleting on an unsupported platform does not stop the server or opt out the pack", async () => {
  const { invoke, getStopServerCalls } = createHandlers({ isSupported: false });
  process.env.WHISPER_CUDA_ENABLED = "true";
  process.env.WHISPER_VULKAN_ENABLED = "true";

  const cudaResult = await invoke("delete-cuda-whisper-binary");
  const vulkanResult = await invoke("delete-vulkan-whisper-binary");

  assert.deepEqual(cudaResult, { success: false, error: "Not supported on this platform" });
  assert.deepEqual(vulkanResult, { success: false, error: "Not supported on this platform" });
  assert.equal(getStopServerCalls(), 0);
  assert.equal(process.env.WHISPER_CUDA_ENABLED, "true");
  assert.equal(process.env.WHISPER_VULKAN_ENABLED, "true");
});

test("deleting an already-empty CUDA folder still clears env and saved failure", async () => {
  const { serverManager, invoke } = createHandlers({ cudaDeletedCount: 0 });
  process.env.WHISPER_CUDA_ENABLED = "true";
  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });
  broadcasts.length = 0;

  const result = await invoke("delete-cuda-whisper-binary");

  assert.equal(result.success, true);
  assert.equal(process.env.WHISPER_CUDA_ENABLED, undefined);
  assert.equal(process.env.WHISPER_GPU_FAILED, undefined);
  assert.equal(toldToReread().length, 2);
});

test("a Remove that deletes the files clears the flag, so a re-download turns it back on", async () => {
  const { invoke } = createHandlers();
  process.env.WHISPER_CUDA_ENABLED = "true";
  process.env.WHISPER_VULKAN_ENABLED = "true";

  assert.equal((await invoke("delete-cuda-whisper-binary")).success, true);
  assert.deepEqual(await invoke("delete-vulkan-whisper-binary"), {
    success: true,
    deletedCount: 1,
  });

  assert.equal(process.env.WHISPER_CUDA_ENABLED, undefined);
  assert.equal(process.env.WHISPER_VULKAN_ENABLED, undefined);

  // Re-downloading after a failed Remove flips the opt-out back to enabled
  process.env.WHISPER_CUDA_ENABLED = "false";
  assert.equal((await invoke("download-cuda-whisper-binary")).success, true);
  assert.equal(process.env.WHISPER_CUDA_ENABLED, "true");
  assert.equal((await invoke("get-cuda-whisper-status")).downloaded, true);
});

test("each pack's status says whether it is the pack main has in use", async () => {
  // Both packs installed
  const { serverManager, invoke } = createHandlers();
  const inUse = async () => [
    (await invoke("get-cuda-whisper-status")).inUse,
    (await invoke("get-vulkan-whisper-status")).inUse,
  ];
  assert.deepEqual(await inUse(), [true, false], "CUDA, as every server start picks");

  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });
  assert.deepEqual(await inUse(), [false, true], "the next start runs Vulkan");

  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });
  assert.deepEqual(await inUse(), [true, false], "both failed: CUDA first, with its reason");
});

const STATUS_CHANGED = "whisper-gpu-status-changed";
// Which windows were told to re-read the GPU status, and what .env held then
const toldToReread = () =>
  broadcasts.filter((b) => b.channel === STATUS_CHANGED).map((b) => [b.window, b.failed]);

test("Retry on the fallback pop-up tells every open window, once it is cleared", async () => {
  const { serverManager, invoke } = createHandlers();
  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });
  broadcasts.length = 0;

  await invoke("whisper-gpu-retry");

  // Settings is another window, still showing the failure until it re-reads
  assert.deepEqual(toldToReread(), [
    ["dictation", undefined],
    ["control-panel", undefined],
  ]);
});

test("downloading or deleting either pack tells every open window, once saved", async () => {
  const { serverManager, invoke } = createHandlers();
  for (const [channel, stillFailed] of [
    ["download-cuda-whisper-binary", "vulkan"],
    ["delete-cuda-whisper-binary", "vulkan"],
    ["download-vulkan-whisper-binary", "cuda"],
    ["delete-vulkan-whisper-binary", "cuda"],
  ]) {
    serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE });
    serverManager.emit("gpu-fallback", { reason: DEVICE_LOST });
    broadcasts.length = 0;

    await invoke(channel);

    const told = [
      ["dictation", stillFailed],
      ["control-panel", stillFailed],
    ];
    assert.deepEqual(toldToReread(), told, channel);
  }
});

test("a pack download that fails changes nothing and announces nothing", async () => {
  const { invoke } = createHandlers({ downloadError: new Error("network down") });

  assert.equal((await invoke("download-vulkan-whisper-binary")).success, false);
  assert.deepEqual(toldToReread(), []);
});

test("a bundled whisper-server running on the GPU is reported and tells every window (#2168)", async () => {
  const { serverManager, invoke } = createHandlers();
  const bundled = async () => [
    (await invoke("get-cuda-whisper-status")).bundledGpu,
    (await invoke("get-vulkan-whisper-status")).bundledGpu,
  ];
  assert.deepEqual(await bundled(), [false, false], "no server running");

  // A start with no pack flags whose log says it initialized CUDA
  Object.assign(serverManager, { ready: true, process: {}, activeGpuBackend: "cuda" });
  serverManager.emit("bundled-gpu");

  assert.deepEqual(await bundled(), [true, true]);
  assert.deepEqual(toldToReread(), [
    ["dictation", undefined],
    ["control-panel", undefined],
  ]);

  serverManager.useCuda = true;
  assert.deepEqual(await bundled(), [false, false], "a pack's GPU is not the bundled server's");
});

test("a CUDA failure that lands on Vulkan is saved, with no CPU pop-up, and every window re-reads", () => {
  const { serverManager, envWrites } = createHandlers();

  serverManager.emit("cuda-fallback", { reason: KERNEL_IMAGE, fallbackBackend: "vulkan" });

  assert.equal(process.env.WHISPER_GPU_FAILED, "cuda");
  assert.equal(envWrites.at(-1).WHISPER_GPU_FAILED_REASON_CUDA, KERNEL_IMAGE);
  assert.deepEqual(
    broadcasts.map(({ window, channel, failed }) => [window, channel, failed]),
    [
      ["dictation", STATUS_CHANGED, "cuda"],
      ["control-panel", STATUS_CHANGED, "cuda"],
    ]
  );
});

test("a Vulkan failure that lands on a bundled GPU build is saved, with no CPU pop-up (#2168)", () => {
  const { serverManager } = createHandlers();

  serverManager.emit("gpu-fallback", { reason: DEVICE_LOST, fallbackBackend: "cuda" });

  assert.equal(process.env.WHISPER_GPU_FAILED, "vulkan");
  assert.deepEqual(
    broadcasts.map(({ window, channel }) => [window, channel]),
    [
      ["dictation", STATUS_CHANGED],
      ["control-panel", STATUS_CHANGED],
    ]
  );
});
