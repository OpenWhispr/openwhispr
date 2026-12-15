const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "local-server-sync-ipc-"));

const MODEL = "qwen3.5-4b-q4_k_m";
const modelManager = {
  currentServerModelId: null,
  stops: 0,
  getServerStatus: () => ({ running: true }),
  stopServerWhenIdle: async () => {
    modelManager.stops += 1;
  },
  serverManager: {
    invalidateBinaryCache() {},
    resetGpuDetection() {},
    cancelledStops: 0,
    cancelDeferredStop: () => {
      modelManager.serverManager.cancelledStops += 1;
    },
    keepResident: null,
    setKeepResident: (keepResident) => {
      modelManager.serverManager.keepResident = keepResident;
    },
  },
};

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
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

Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  if (parent?.filename === handlersModulePath && request === "./modelManagerBridge") {
    return { default: modelManager };
  }
  return originalLoad.call(this, request, parent, isMain);
};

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

let target;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = { signedIn: false, envKeys: [] };
  target._syncStartupEnv = (setVars, clearVars) => {
    target.envKeys = [...Object.keys(setVars), ...clearVars];
  };
  target._hasActiveAccountScope = () => target.signedIn;
  Ctor.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
  assert.ok(handlers.get("sync-startup-preferences"), "sync handler must be registered");
});

test.after(() => {
  target.metaActivation?.dispose();
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

function sync({ loaded, signedIn = false, policySettled = true, ...scopes }) {
  modelManager.currentServerModelId = loaded;
  modelManager.stops = 0;
  target.signedIn = signedIn;
  return handlers.get("sync-startup-preferences")(
    {},
    {
      useLocalWhisper: false,
      useCleanupModel: true,
      cleanupMode: "openwhispr",
      useDictationAgent: true,
      dictationAgentMode: "openwhispr",
      noteFormattingMode: "openwhispr",
      chatAgentMode: "openwhispr",
      useDictationTranslation: false,
      translationMode: "openwhispr",
      policySettled,
      ...scopes,
    }
  );
}

test("only a dictation speech engine change stops servers shared with local meetings", async (t) => {
  const stopped = [];
  target.whisperManager = { stopServer: async () => stopped.push("whisper") };
  target.parakeetManager = { stopServer: async () => stopped.push("parakeet") };
  t.after(() => {
    delete target.whisperManager;
    delete target.parakeetManager;
  });

  await sync({ cleanupMode: "local", cleanupModel: MODEL });
  assert.deepEqual(stopped.splice(0), ["whisper", "parakeet"], "apply the initial cloud route");
  await sync({ cleanupMode: "enterprise", cleanupModel: "managed-model" });
  assert.deepEqual(stopped, [], "a managed cleanup update must leave the meeting decode alone");

  const local = { useLocalWhisper: true, localTranscriptionProvider: "nvidia", model: "parakeet" };
  await sync(local);
  assert.deepEqual(stopped.splice(0), ["whisper"]);
  await sync({ ...local, language: "de" });
  assert.deepEqual(stopped, [], "the same engine can be reported by another window");
  await sync({ ...local, localTranscriptionProvider: "whisper", model: "tiny" });
  assert.deepEqual(stopped.splice(0), ["parakeet"]);
  await sync({});
  assert.deepEqual(stopped, ["whisper", "parakeet"], "an actual cloud switch still retires both");
});

test("a window sync keeps the server while another scope still needs its model", async () => {
  const cancelled = modelManager.serverManager.cancelledStops;
  await sync({ loaded: MODEL, chatAgentMode: "local", chatAgentModel: MODEL });
  assert.equal(modelManager.stops, 0);
  assert.equal(
    modelManager.serverManager.cancelledStops,
    cancelled + 1,
    "a stop deferred by an earlier sync no longer applies"
  );
});

test("a window sync stops the server once no scope needs its model", async () => {
  await sync({ loaded: MODEL, chatAgentMode: "local", chatAgentModel: "gemma-4-e2b" });
  assert.equal(modelManager.stops, 1);
});

test("a signed-in window waits for its workspace policy before touching the server", async () => {
  await sync({ loaded: MODEL, signedIn: true, policySettled: false });
  assert.equal(modelManager.stops, 0);
  assert.equal(target.envKeys.includes("CLEANUP_PROVIDER"), false, "no pre-warm change either");

  await sync({ loaded: MODEL, signedIn: true, policySettled: true });
  assert.equal(modelManager.stops, 1);
});

test("signed out, the policy never loads, so an unresolved policy does not block the stop", async () => {
  await sync({ loaded: MODEL, signedIn: false, policySettled: false });
  assert.equal(modelManager.stops, 1);
});

test("Keep model loaded applies before the workspace policy settles", async () => {
  await sync({ loaded: MODEL, signedIn: true, policySettled: false, keepLocalModelLoaded: true });
  assert.equal(modelManager.serverManager.keepResident, true);

  await sync({ loaded: MODEL, signedIn: true, policySettled: false });
  assert.equal(modelManager.serverManager.keepResident, false, "missing means off");
});

test("GPU retry waits for active inference before resetting and warming the model", async (t) => {
  const idle = Promise.withResolvers();
  const stop = t.mock.method(modelManager, "stopServerWhenIdle", () => idle.promise);
  const reset = t.mock.method(modelManager.serverManager, "resetGpuDetection");
  const startup = Promise.withResolvers();
  const warm = t.mock.fn(() => startup.promise);
  modelManager.prewarmServer = warm;
  modelManager.currentServerModelId = MODEL;
  t.after(() => {
    delete modelManager.prewarmServer;
    modelManager.currentServerModelId = null;
  });

  let finished = false;
  const retry = handlers
    .get("llama-gpu-reset")()
    .finally(() => {
      finished = true;
    });
  assert.equal(reset.mock.callCount(), 0);
  assert.equal(warm.mock.callCount(), 0);
  assert.deepEqual(stop.mock.calls[0].arguments, [{ cancelOnReuse: false }]);
  modelManager.currentServerModelId = null;
  idle.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reset.mock.callCount(), 1);
  assert.deepEqual(warm.mock.calls[0].arguments, [MODEL]);
  assert.equal(finished, false, "Settings must not show ready while the server is starting");
  startup.resolve(true);
  assert.deepEqual(await retry, { success: true });
});

test("GPU retry leaves a replacement server alone", async (t) => {
  t.mock.method(modelManager, "stopServerWhenIdle", async () => false);
  const reset = t.mock.method(modelManager.serverManager, "resetGpuDetection");
  await handlers.get("llama-gpu-reset")();
  assert.equal(reset.mock.callCount(), 0);
});

test("a downloaded GPU binary requests an idle stop that preferences cannot cancel", async (t) => {
  const previousEnabled = process.env.LLAMA_VULKAN_ENABLED;
  const previousBackend = process.env.LLAMA_GPU_BACKEND;
  t.after(() => {
    if (previousEnabled === undefined) delete process.env.LLAMA_VULKAN_ENABLED;
    else process.env.LLAMA_VULKAN_ENABLED = previousEnabled;
    if (previousBackend === undefined) delete process.env.LLAMA_GPU_BACKEND;
    else process.env.LLAMA_GPU_BACKEND = previousBackend;
    delete target._llamaVulkanManager;
    delete target.environmentManager;
  });
  target._llamaVulkanManager = { download: async () => ({ success: true }) };
  target.environmentManager = { saveAllKeysToEnvFile: async () => {} };
  const stop = t.mock.method(modelManager, "stopServerWhenIdle", async () => {});

  const result = await handlers.get("download-llama-vulkan-binary")({
    sender: { isDestroyed: () => true },
  });

  assert.equal(result.success, true);
  assert.equal(stop.mock.callCount(), 1);
  assert.deepEqual(stop.mock.calls[0].arguments, [{ cancelOnReuse: false }]);
});

test("a settled cleanup route configures recording prewarm and a managed route clears it", async () => {
  const calls = [];
  target.dictationCleanupPrewarm = {
    setModel: (modelId, prompt) => calls.push({ modelId, prompt }),
  };
  await sync({
    signedIn: true,
    policySettled: false,
    cleanupMode: "local",
    cleanupModel: MODEL,
    localCleanupPrompt: "Cleanup prompt",
  });
  await sync({
    signedIn: true,
    cleanupMode: "local",
    cleanupModel: MODEL,
    localCleanupPrompt: "Cleanup prompt",
  });
  await sync({
    signedIn: true,
    cleanupMode: "enterprise",
    cleanupModel: "managed-model",
    localCleanupPrompt: "Cleanup prompt",
  });
  assert.deepEqual(calls, [
    { modelId: MODEL, prompt: "Cleanup prompt" },
    { modelId: "", prompt: undefined },
  ]);
});
