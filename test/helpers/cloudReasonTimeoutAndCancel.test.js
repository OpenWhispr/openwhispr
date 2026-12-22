const { withDevicePolicy } = require("./harness/devicePolicy");
const { disposeIpcServices } = require("./harness/ipcServices");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const AgentStreamRequestRegistry = require("../../src/helpers/agentStreamRequestRegistry");
const { createCloudApiRequestHandler } = require("../../src/helpers/cloudApiRequest");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const originalApiUrl = process.env.OPENWHISPR_API_URL;

const handlers = new Map();
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-reason-timeout-ipc-"));
const tokenState = { token: "test-token", generation: 1 };
let fetchImpl = async () => Response.json({ text: "ok" });
let target;

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "1.12.7",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => handlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: {
    fetch: (url, init) => {
      if (url.endsWith("/api/workspace-policy")) {
        return Promise.resolve(
          Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } })
        );
      }
      return fetchImpl(url, init);
    },
  },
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
  session: {
    fromPartition: () => ({
      webRequest: { onBeforeSendHeaders: () => {} },
      fetch: (url, init) => fetchImpl(url, init),
    }),
  },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

function anything() {
  return new Proxy(function () {}, {
    get: (_t, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function makeEvent(senderId = 1) {
  const sender = new EventEmitter();
  sender.id = senderId;
  sender.send = () => {};
  sender.isDestroyed = () => false;
  return { sender };
}

test.before(async () => {
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") return electronStub;
    if (parent?.filename === handlersModulePath) {
      if (request === "./tokenStore") {
        return {
          get: () => tokenState.token,
          getState: () => ({ ...tokenState }),
          subscribe: () => () => {},
        };
      }
      if (request === "./windowBroadcast") {
        return { broadcastToWindows: () => {} };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  const rawTarget = {
    sessionId: "test-session",
    _cloudReasonRequests: new AgentStreamRequestRegistry(),
  };
  target = withDevicePolicy(
    new Proxy(rawTarget, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
  Ctor.prototype.setupHandlers.call(target);
  await target.refreshEffectivePolicy(makeEvent(1));
});

test.after(() => {
  disposeIpcServices(target);
  Module._load = originalLoad;
  if (originalApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
  else process.env.OPENWHISPR_API_URL = originalApiUrl;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

test("cloud-reason enforces scope deadlines (600s noteFormatting, 30s default) and surfaces PROVIDER_TIMEOUT", async (t) => {
  const recordedTimeouts = [];
  const timeoutControllers = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    recordedTimeouts.push(ms);
    const controller = new AbortController();
    timeoutControllers.push(controller);
    return controller.signal;
  });

  // 1. noteFormatting scope via inferenceScope -> 600s, times out cleanly
  let sentBody = null;
  fetchImpl = (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => reject(init.signal.reason || new DOMException("Timed out", "TimeoutError")),
        { once: true }
      );
      queueMicrotask(() =>
        timeoutControllers.at(-1).abort(new DOMException("Timed out", "TimeoutError"))
      );
    });
  };

  const noteRes = await handlers.get("cloud-reason")(makeEvent(1), "Long meeting transcript", {
    purpose: "noteFormatting",
    inferenceScope: "noteFormatting",
    requestId: "req-timeout",
  });
  assert.equal(recordedTimeouts.at(-1), 600_000);
  assert.equal(noteRes.success, false);
  assert.equal(noteRes.code, "PROVIDER_TIMEOUT");
  assert.equal(noteRes.surface, "llm");
  assert.equal(noteRes.messageKey, "providerErrors.timeout");
  // Internal IPC fields must not leak onto the /api/reason JSON body.
  assert.equal(Object.prototype.hasOwnProperty.call(sentBody, "requestId"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(sentBody, "inferenceScope"), false);

  // 2. purpose === "noteFormatting" without inferenceScope also gets 600s
  fetchImpl = async () => Response.json({ text: "summary", model: "m", provider: "p" });
  const purposeRes = await handlers.get("cloud-reason")(makeEvent(1), "transcript", {
    purpose: "noteFormatting",
  });
  assert.equal(purposeRes.success, true);
  assert.equal(recordedTimeouts.at(-1), 600_000);

  // 3. interactive cleanup scope gets 30s
  const cleanupRes = await handlers.get("cloud-reason")(makeEvent(1), "hello", {
    purpose: "cleanup",
    inferenceScope: "dictationCleanup",
  });
  assert.equal(cleanupRes.success, true);
  assert.equal(recordedTimeouts.at(-1), 30_000);
});

test("cloud-reason classifies 503/504/524 and raw network failures with localized IPC error fields", async () => {
  for (const [status, expectedCode] of [
    [503, "PROVIDER_UNAVAILABLE"],
    [504, "PROVIDER_TIMEOUT"],
    [524, "PROVIDER_TIMEOUT"],
  ]) {
    fetchImpl = async () =>
      new Response("Gateway error", { status, headers: { "cf-ray": `ray-${status}` } });
    const res = await handlers.get("cloud-reason")(makeEvent(1), "transcript", {
      purpose: "noteFormatting",
    });
    assert.equal(res.success, false);
    assert.equal(res.code, expectedCode);
    assert.equal(res.status, status);
    assert.equal(res.surface, "llm");
    assert.equal(typeof res.messageKey, "string");
    assert.equal(res.technicalDetails?.requestId, `ray-${status}`);
  }

  fetchImpl = async () => {
    throw new Error("net::ERR_CONNECTION_RESET");
  };
  const netRes = await handlers.get("cloud-reason")(makeEvent(1), "transcript", {
    purpose: "noteFormatting",
  });
  assert.equal(netRes.success, false);
  assert.equal(netRes.code, "PROVIDER_UNREACHABLE");
  assert.equal(netRes.surface, "llm");
  assert.equal(typeof netRes.messageKey, "string");
});

test("cloud-reason-cancel cancels during policy loading before /api/reason is dispatched", async (t) => {
  let fetchCalled = false;
  fetchImpl = async () => {
    fetchCalled = true;
    return Response.json({ text: "should-not-run" });
  };

  let resolvePolicy;
  const origGetCurrent = target.effectivePolicyManager.getCurrent;
  const origRefresh = target.refreshEffectivePolicy;
  const basePolicy = origGetCurrent.call(target.effectivePolicyManager);
  t.mock.method(target.effectivePolicyManager, "getCurrent", () => ({
    ...basePolicy,
    status: "loading",
  }));
  target.refreshEffectivePolicy = () =>
    new Promise((resolve) => {
      resolvePolicy = resolve;
    });

  try {
    const event = makeEvent(77);
    const pending = handlers.get("cloud-reason")(event, "transcript", {
      purpose: "noteFormatting",
      requestId: "req-during-policy",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    handlers.get("cloud-reason-cancel")(event, "  req-during-policy  ");
    const res = await pending;
    assert.equal(res.success, false);
    assert.equal(res.code, "REASON_CANCELLED");
    assert.equal(fetchCalled, false);
  } finally {
    resolvePolicy?.();
    target.refreshEffectivePolicy = origRefresh;
  }
});

test("cloud-reason-cancel with a requestId cancels only that request, and destroyed sender cancels its request", async () => {
  const resolvers = new Map();
  fetchImpl = (_url, init) => {
    const body = JSON.parse(init.body);
    return new Promise((resolve, reject) => {
      resolvers.set(body.text, resolve);
      init.signal.addEventListener(
        "abort",
        () => reject(init.signal.reason || new DOMException("Aborted", "AbortError")),
        { once: true }
      );
    });
  };

  const event = makeEvent(42);
  const first = handlers.get("cloud-reason")(event, "first-note", {
    purpose: "noteFormatting",
    requestId: "req-a",
  });
  const second = handlers.get("cloud-reason")(event, "second-note", {
    purpose: "noteFormatting",
    requestId: "req-b",
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(resolvers.size, 2);

  handlers.get("cloud-reason-cancel")(event, "req-a");
  const firstResult = await first;
  assert.equal(firstResult.success, false);
  assert.equal(firstResult.code, "REASON_CANCELLED");

  resolvers.get("second-note")(Response.json({ text: "summary-b", model: "m", provider: "p" }));
  const secondResult = await second;
  assert.equal(secondResult.success, true);
  assert.equal(secondResult.text, "summary-b");

  // Sender destruction cancels in-flight request cleanly.
  const closingEvent = makeEvent(43);
  const third = handlers.get("cloud-reason")(closingEvent, "third-note", {
    requestId: "req-c",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  closingEvent.sender.emit("destroyed");
  const thirdResult = await third;
  assert.equal(thirdResult.success, false);
  assert.equal(thirdResult.code, "REASON_CANCELLED");
});

test("cloud-reason-cancel without a requestId cancels all in-flight requests for the sender", async () => {
  fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => reject(init.signal.reason || new DOMException("Aborted", "AbortError")),
        { once: true }
      );
    });

  const event = makeEvent(99);
  const p1 = handlers.get("cloud-reason")(event, "one", { requestId: "r1" });
  const p2 = handlers.get("cloud-reason")(event, "two", { requestId: "r2" });
  await new Promise((resolve) => setTimeout(resolve, 10));

  handlers.get("cloud-reason-cancel")(event);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.code, "REASON_CANCELLED");
  assert.equal(r2.code, "REASON_CANCELLED");
});

test("createCloudApiRequestHandler surfaces mid-body TimeoutError as failure instead of { success: true, data: null }", async () => {
  const handleRequest = createCloudApiRequestHandler({
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.12.7",
    getWorkspaceId: () => "ws-1",
    tokenStore: { getState: () => ({ token: "tok", generation: 1 }) },
    proxyFetch: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    }),
  });

  const res = await handleRequest({ path: "/api/notes/list", expectedAuthGeneration: 1 });
  assert.equal(res.success, false);
  assert.equal(res.code, "SERVER_ERROR");
  assert.equal(res.error, "Request timed out");
});

test("openwhisprProvider forwards requestId/inferenceScope, propagates timeout fields, and aborts on cancelRequest", async (t) => {
  const originalWindow = globalThis.window;
  const cancelledIds = [];
  const sentOptions = [];
  let nextHandler;

  globalThis.window = {
    electronAPI: {
      cloudReason: (_text, options) => {
        sentOptions.push(options);
        return nextHandler(options);
      },
      cancelCloudReason: (requestId) => {
        cancelledIds.push(requestId);
      },
    },
  };

  const { createServer } = await import("vite");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-cancel-test-"));
  const vite = await createServer({
    root: path.resolve(__dirname, "../../src"),
    cacheDir,
    configFile: false,
    appType: "custom",
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
    plugins: [
      {
        name: "openwhispr-cancel-deps",
        enforce: "pre",
        resolveId(source) {
          if (source.endsWith("/lib/auth")) return "\0cancel-auth";
          if (source.endsWith("/stores/settingsStore")) return "\0cancel-settings";
          if (source.endsWith("/utils/logger")) return "\0cancel-logger";
          return null;
        },
        load(id) {
          if (id === "\0cancel-auth") {
            return "export async function withSessionRefresh(callback) { return callback(); }";
          }
          if (id === "\0cancel-settings") {
            return "export function getSettings() { return { customPrompts: { cleanup: '' } }; }";
          }
          if (id === "\0cancel-logger") {
            return "export default { logReasoning() {} };";
          }
          return null;
        },
      },
    ],
    server: { middlewareMode: true },
  });

  t.after(async () => {
    await vite.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });

  const { openwhisprProvider } = await vite.ssrLoadModule(
    "/services/ai/inferenceProviders/openwhispr.ts"
  );
  const { trackRequest, cancelRequest } = await vite.ssrLoadModule(
    "/services/ai/requestCancellation.ts"
  );

  // 1. Timeout metadata propagation
  nextHandler = async () => ({
    success: false,
    error: "OpenWhispr took too long to respond.",
    code: "PROVIDER_TIMEOUT",
    messageKey: "providerErrors.timeout",
    messageParams: { provider: "OpenWhispr" },
    surface: "llm",
    technicalDetails: { provider: "OpenWhispr" },
  });
  await assert.rejects(
    openwhisprProvider.call({
      text: "Meeting transcript",
      model: "",
      agentName: null,
      config: { systemPrompt: "Summarize", inferenceScope: "noteFormatting" },
      ctx: {
        getCustomDictionary: () => [],
        getPreferredLanguage: () => "en",
        getUiLanguage: () => "en",
      },
    }),
    (err) =>
      err.code === "PROVIDER_TIMEOUT" &&
      err.messageKey === "providerErrors.timeout" &&
      err.surface === "llm" &&
      err.technicalDetails?.provider === "OpenWhispr"
  );

  // 2. Per-request cancellation
  let resolveReason;
  nextHandler = () =>
    new Promise((resolve) => {
      resolveReason = resolve;
    });
  globalThis.window.electronAPI.cancelCloudReason = (requestId) => {
    cancelledIds.push(requestId);
    resolveReason?.({ success: false, error: "Cancelled", code: "REASON_CANCELLED" });
  };

  const release = trackRequest("summary-run-1");
  try {
    const callPromise = openwhisprProvider.call({
      text: "Meeting transcript",
      model: "",
      agentName: null,
      config: {
        systemPrompt: "Summarize",
        inferenceScope: "noteFormatting",
        requestId: "summary-run-1",
      },
      ctx: {
        getCustomDictionary: () => [],
        getPreferredLanguage: () => "en",
        getUiLanguage: () => "en",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sentOptions.at(-1).requestId, "summary-run-1");
    assert.equal(sentOptions.at(-1).inferenceScope, "noteFormatting");

    cancelRequest("summary-run-1");
    await assert.rejects(callPromise, (err) => err.status === 499);
    assert.deepEqual(cancelledIds, ["summary-run-1"]);
  } finally {
    release();
  }
});
