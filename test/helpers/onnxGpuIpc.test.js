const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Exercises the real ONNX GPU IPC handlers and CohereOnnxServer listeners in
// src/helpers/ipcHandlers.js outside Electron.
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const parakeetModulePath = require.resolve("../../src/helpers/parakeet");
const originalLoad = Module._load;
const handlers = new Map();
const broadcasts = [];
let mockGpuInfo = {
  hasNvidiaGpu: true,
  gpuName: "NVIDIA GeForce RTX 2070",
  driverVersion: "620.73.04",
  computeCap: 7.5,
  cudaSupported: true,
  onnxCudaSupported: true,
};
let mockDirectMlInfo = { available: false };

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "onnx-gpu-ipc-"));
const electronStub = {
  app: {
    getPath: () => userDataDir,
    getName: () => "test",
    getVersion: () => "1.12.6",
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
    static getAllWindows() {
      return ["dictation", "control-panel"].map((window) => ({
        isDestroyed: () => false,
        webContents: {
          send: (channel, data) =>
            channel !== "effective-policy-changed" &&
            broadcasts.push({
              window,
              channel,
              data,
              failed: process.env.ONNX_GPU_FAILED,
            }),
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
  if (request === "./secretCrypto") return { isAvailable: () => false };
  if (parent?.filename === handlersModulePath) {
    if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    if (request === "../utils/gpuDetection") {
      return {
        detectNvidiaGpu: async () => mockGpuInfo,
        detectDirectMlGpu: async () => mockDirectMlInfo,
        listNvidiaGpus: async () => [],
      };
    }
    if (request === "../utils/vulkanDetection") {
      return { detectVulkanGpu: async () => ({ available: false }) };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

const FAILURE_KEYS = [
  "ONNX_GPU_FAILED",
  "ONNX_GPU_FAILED_REASON_CUDA",
  "ONNX_GPU_FAILED_REASON_DML",
];
const ENV_KEYS = [
  ...FAILURE_KEYS,
  "ONNX_CUDA_ENABLED",
  "ONNX_DML_ENABLED",
  "TRANSCRIPTION_GPU_UUID",
];
const savedEnv = {};

test.beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  broadcasts.length = 0;
  mockGpuInfo = {
    hasNvidiaGpu: true,
    gpuName: "NVIDIA GeForce RTX 2070",
    driverVersion: "620.73.04",
    computeCap: 7.5,
    cudaSupported: true,
    onnxCudaSupported: true,
  };
  mockDirectMlInfo = { available: false };
});

test.afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const CUDA_MISSING = "libcudnn.so.9: cannot open shared object file";
const DML_REMOVED = "DmlExecutionProvider failed: DXGI_ERROR_DEVICE_REMOVED (0x887A0005)";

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
  cudaSupported = true,
  cudaDownloaded = true,
  cudaNeedsUpdate = false,
  cudaBundled = false,
  dmlBundled = false,
  downloadError = null,
  deleteError = null,
  activeModelName = null,
  activeProvider = "cpu",
} = {}) {
  const IPCHandlers = require(handlersModulePath);
  const ParakeetManager = require(parakeetModulePath);

  const restarts = [];
  let stopCalls = 0;
  let cancelCalls = 0;
  let downloadedState = cudaDownloaded;
  let needsUpdateState = cudaNeedsUpdate;

  const parakeetManager = new ParakeetManager();
  const cohereServer = parakeetManager.serverManager.cohereOnnxServer;
  if (activeModelName) {
    cohereServer.modelName = activeModelName;
    cohereServer.ready = true;
    cohereServer.child = {};
    cohereServer.provider = activeProvider;
  }
  cohereServer.stop = async () => {
    stopCalls++;
    cohereServer.ready = false;
    cohereServer.child = null;
    cohereServer.modelName = null;
    cohereServer.provider = "cpu";
  };
  parakeetManager.restartCohereOnnxWithGpuPreference = async (modelName) => {
    restarts.push(modelName ?? null);
    return { success: true, restarted: Boolean(modelName) };
  };

  const onnxCudaManager = {
    isSupported: () => cudaSupported,
    isDownloaded: () => downloadedState,
    needsUpdate: () => needsUpdateState,
    isDownloading: () => false,
    isBundledGpu: () => cudaBundled,
    isDirectMlBundled: () => dmlBundled,
    getCudaLibDir: () => (downloadedState || cudaBundled ? "/userData/bin/onnx-cuda" : null),
    getTotalDownloadBytes: () => 1_137_793_439,
    download: async (onProgress) => {
      if (downloadError) throw downloadError;
      onProgress?.(500, 1000);
      onProgress?.(1000, 1000);
      downloadedState = true;
      needsUpdateState = false;
      return { version: "cu13.0-cudnn9.13-v1" };
    },
    cancelDownload: () => {
      cancelCalls++;
      return { success: true, message: "Download cancelled" };
    },
    delete: async () => {
      if (deleteError) {
        return {
          success: false,
          deleted_count: 0,
          error: deleteError,
          path: "/userData/bin/onnx-cuda",
        };
      }
      downloadedState = false;
      needsUpdateState = false;
      return { success: true, deleted_count: 22, freed_bytes: 1_600_000_000, freed_mb: 1526 };
    },
  };
  parakeetManager.setOnnxGpuManager(onnxCudaManager);

  const envWrites = [];
  const target = Object.assign(Object.create(IPCHandlers.prototype), {
    environmentManager: {
      saveAllKeysToEnvFile: async () => {
        envWrites.push(Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])));
        return { success: true };
      },
    },
    parakeetManager,
    onnxCudaManager,
    whisperManager: { serverManager: {} },
  });
  const context = new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
  IPCHandlers.prototype.setupHandlers.call(withDevicePolicy(context));
  test.after(() => target.metaActivation?.dispose());
  context._attachCohereOnnxServerListeners(cohereServer);

  const senderEvents = [];
  const invoke = (channel, ...args) =>
    handlers.get(channel)(
      {
        sender: {
          isDestroyed: () => false,
          send: (evChannel, payload) => senderEvents.push({ channel: evChannel, payload }),
        },
      },
      ...args
    );

  return {
    parakeetManager,
    cohereServer,
    invoke,
    envWrites,
    restarts,
    senderEvents,
    getStopCalls: () => stopCalls,
    getCancelCalls: () => cancelCalls,
  };
}

test("unproven ONNX GPU fallback persists ONNX_GPU_FAILED + reason and notifies all windows", async () => {
  const { cohereServer, invoke, envWrites } = createHandlers();

  cohereServer.emit("onnx-gpu-fallback", {
    backend: "cuda",
    fallbackBackend: "cpu",
    reason: CUDA_MISSING,
    proven: false,
  });

  assert.equal(process.env.ONNX_GPU_FAILED, "cuda");
  assert.equal(process.env.ONNX_GPU_FAILED_REASON_CUDA, CUDA_MISSING);
  assert.equal(envWrites.at(-1).ONNX_GPU_FAILED, "cuda");
  assert.equal(envWrites.at(-1).ONNX_GPU_FAILED_REASON_CUDA, CUDA_MISSING);

  const statusChanged = broadcasts.filter((b) => b.channel === "onnx-gpu-status-changed");
  const fallbackToasts = broadcasts.filter((b) => b.channel === "onnx-gpu-fallback-notification");
  assert.equal(statusChanged.length, 2);
  assert.deepEqual(
    fallbackToasts.map((b) => [b.window, b.data]),
    [
      ["dictation", { backend: "cuda" }],
      ["control-panel", { backend: "cuda" }],
    ]
  );

  const status = await invoke("get-onnx-gpu-status");
  assert.equal(status.cuda.gpuFailed, true);
  assert.equal(status.cuda.gpuFailReason, CUDA_MISSING);
  assert.equal(status.cuda.inUse, true);
});

test("proven ONNX GPU fallback stays session-only, does not write .env, and overrides stale saved reason", async () => {
  const { cohereServer, invoke, envWrites } = createHandlers();
  process.env.ONNX_GPU_FAILED_REASON_CUDA = "stale reason from earlier version";

  cohereServer.emit("onnx-gpu-fallback", {
    backend: "cuda",
    fallbackBackend: "cpu",
    reason: "CUDA error: out of memory",
    proven: true,
  });

  assert.equal(process.env.ONNX_GPU_FAILED, undefined);
  assert.equal(envWrites.length, 0);

  const status = await invoke("get-onnx-gpu-status");
  assert.equal(status.cuda.gpuFailed, true);
  assert.equal(status.cuda.gpuFailReason, "CUDA error: out of memory");
  assert.equal(broadcasts.filter((b) => b.channel === "onnx-gpu-fallback-notification").length, 2);
});

test("download-onnx-cuda-pack emits progress, clears cuda failure only, and restarts active Cohere model", async () => {
  const { invoke, restarts, senderEvents, getStopCalls } = createHandlers({
    cudaDownloaded: false,
    activeModelName: "cohere-transcribe-2.0",
    activeProvider: "cpu",
  });
  process.env.ONNX_GPU_FAILED = "cuda,dml";
  process.env.ONNX_GPU_FAILED_REASON_CUDA = CUDA_MISSING;
  process.env.ONNX_GPU_FAILED_REASON_DML = DML_REMOVED;

  const result = await invoke("download-onnx-cuda-pack");

  assert.deepEqual(result, { success: true, willRestart: true });
  assert.equal(getStopCalls(), 1);
  assert.equal(process.env.ONNX_CUDA_ENABLED, "true");
  assert.equal(process.env.ONNX_GPU_FAILED, "dml");
  assert.equal(process.env.ONNX_GPU_FAILED_REASON_CUDA, undefined);
  assert.equal(process.env.ONNX_GPU_FAILED_REASON_DML, DML_REMOVED);
  assert.deepEqual(restarts, ["cohere-transcribe-2.0"]);
  assert.deepEqual(
    senderEvents.map((e) => e.payload.percentage),
    [50, 100]
  );
});

test("download-onnx-cuda-pack handles failure and unsupported platform without mutating env", async () => {
  const failing = createHandlers({
    cudaDownloaded: false,
    downloadError: new Error("network down"),
  });
  assert.deepEqual(await failing.invoke("download-onnx-cuda-pack"), {
    success: false,
    error: "network down",
  });
  assert.equal(process.env.ONNX_CUDA_ENABLED, undefined);

  const unsupported = createHandlers({ cudaSupported: false });
  const res = await unsupported.invoke("download-onnx-cuda-pack");
  assert.equal(res.success, false);
  assert.match(res.error, /not supported/i);
});

test("cancel-onnx-cuda-download delegates to OnnxCudaManager", async () => {
  const { invoke, getCancelCalls } = createHandlers();
  const res = await invoke("cancel-onnx-cuda-download");
  assert.equal(res.success, true);
  assert.equal(getCancelCalls(), 1);
});

test("delete-onnx-cuda-pack stops worker, clears env & cuda failure, and reloads model on CPU", async () => {
  const { invoke, restarts, getStopCalls } = createHandlers({
    cudaDownloaded: true,
    activeModelName: "cohere-transcribe-2.0-nano",
    activeProvider: "cuda",
  });
  process.env.ONNX_CUDA_ENABLED = "true";
  process.env.ONNX_GPU_FAILED = "cuda";
  process.env.ONNX_GPU_FAILED_REASON_CUDA = CUDA_MISSING;

  const res = await invoke("delete-onnx-cuda-pack");
  assert.equal(res.success, true);
  assert.equal(getStopCalls(), 1);
  assert.equal(process.env.ONNX_CUDA_ENABLED, undefined);
  assert.equal(process.env.ONNX_GPU_FAILED, undefined);
  assert.equal(process.env.ONNX_GPU_FAILED_REASON_CUDA, undefined);
  assert.deepEqual(restarts, ["cohere-transcribe-2.0-nano"]);
});

test("locked delete-onnx-cuda-pack switches pack off via ONNX_CUDA_ENABLED=false", async () => {
  const { invoke } = createHandlers({
    cudaDownloaded: true,
    cudaNeedsUpdate: true,
    deleteError: "EBUSY: resource busy",
  });
  process.env.ONNX_CUDA_ENABLED = "true";
  process.env.ONNX_GPU_FAILED = "cuda";

  const res = await invoke("delete-onnx-cuda-pack");
  assert.equal(res.success, false);
  assert.equal(res.error, "EBUSY: resource busy");
  assert.equal(process.env.ONNX_CUDA_ENABLED, "false");
  assert.equal(process.env.ONNX_GPU_FAILED, undefined);

  const status = await invoke("get-onnx-gpu-status");
  assert.equal(status.cuda.downloaded, false);
  assert.equal(status.cuda.needsUpdate, false);
  assert.equal(status.cuda.inUse, false);
  assert.equal(status.cuda.path, null);
});

test("delete-onnx-cuda-pack on unsupported platform does not stop server or opt out", async () => {
  const { invoke, getStopCalls } = createHandlers({ cudaSupported: false });
  process.env.ONNX_CUDA_ENABLED = "true";

  const res = await invoke("delete-onnx-cuda-pack");
  assert.deepEqual(res, { success: false, error: "Not supported on this platform" });
  assert.equal(getStopCalls(), 0);
  assert.equal(process.env.ONNX_CUDA_ENABLED, "true");
});

test("set-onnx-dml-enabled toggles DirectML on Windows, reports status, and restarts Cohere worker", async () => {
  mockDirectMlInfo = { available: true, deviceName: "AMD Radeon RX 7800 XT" };
  const { invoke, restarts } = createHandlers({
    cudaSupported: false,
    cudaDownloaded: false,
    dmlBundled: true,
    activeModelName: "cohere-transcribe-2.0-nano",
  });
  process.env.ONNX_GPU_FAILED = "dml";
  process.env.ONNX_GPU_FAILED_REASON_DML = DML_REMOVED;

  const enableRes = await invoke("set-onnx-dml-enabled", true);
  assert.deepEqual(enableRes, { success: true, willRestart: true });
  assert.equal(process.env.ONNX_DML_ENABLED, "true");
  assert.equal(process.env.ONNX_GPU_FAILED, undefined);
  assert.equal(process.env.ONNX_GPU_FAILED_REASON_DML, undefined);
  assert.deepEqual(restarts, ["cohere-transcribe-2.0-nano"]);

  const enabledStatus = await invoke("get-onnx-gpu-status");
  assert.equal(enabledStatus.directml.supported, true);
  assert.equal(enabledStatus.directml.available, true);
  assert.equal(enabledStatus.directml.enabled, true);
  assert.equal(enabledStatus.directml.inUse, true);
  assert.equal(enabledStatus.directml.deviceName, "AMD Radeon RX 7800 XT");

  const disableRes = await invoke("set-onnx-dml-enabled", false);
  assert.equal(disableRes.success, true);
  assert.equal(process.env.ONNX_DML_ENABLED, undefined);

  const notBundled = createHandlers({ dmlBundled: false });
  const refuse = await notBundled.invoke("set-onnx-dml-enabled", true);
  assert.equal(refuse.success, false);
  assert.match(refuse.error, /not available/i);
});

test("onnx-gpu-retry clears both persisted and session failures, resets proofs, and reloads Cohere model", async () => {
  const { cohereServer, invoke, restarts } = createHandlers({
    activeModelName: "cohere-transcribe-2.0",
    activeProvider: "cpu",
  });
  cohereServer._startedGpuKeys.add("cuda|GPU-1|/models/2b");
  cohereServer._transcribedGpuKeys.add("cuda|GPU-1|/models/2b");
  cohereServer.emit("onnx-gpu-fallback", {
    backend: "cuda",
    fallbackBackend: "cpu",
    reason: "CUDA error: out of memory",
    proven: true,
  });
  process.env.ONNX_GPU_FAILED = "cuda,dml";
  process.env.ONNX_GPU_FAILED_REASON_CUDA = CUDA_MISSING;
  process.env.ONNX_GPU_FAILED_REASON_DML = DML_REMOVED;
  broadcasts.length = 0;

  const res = await invoke("onnx-gpu-retry");
  assert.deepEqual(res, { success: true, willRestart: true });
  for (const key of FAILURE_KEYS) assert.equal(process.env[key], undefined, key);
  assert.equal(cohereServer._startedGpuKeys.size, 0);
  assert.equal(cohereServer._transcribedGpuKeys.size, 0);
  assert.deepEqual(restarts, ["cohere-transcribe-2.0"]);
  assert.equal(broadcasts.filter((b) => b.channel === "onnx-gpu-status-changed").length, 2);
  const status = await invoke("get-onnx-gpu-status");
  assert.equal(status.cuda.gpuFailed, false);
  assert.equal(status.cuda.gpuFailReason, null);
});

test("set-gpu-device-index for transcription restarts an active Cohere ONNX worker", async () => {
  const { invoke, restarts } = createHandlers({
    activeModelName: "cohere-transcribe-2.0-nano",
    activeProvider: "cuda",
  });

  const res = await invoke("set-gpu-device-index", "transcription", "GPU-new-uuid");
  assert.deepEqual(res, { success: true });
  assert.equal(process.env.TRANSCRIPTION_GPU_UUID, "GPU-new-uuid");
  assert.deepEqual(restarts, [null]);
});
