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

// Runs `call` with every AbortSignal.timeout recorded and under the test's control.
function mockTimeouts(t) {
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    timeouts.push({ ms, expire: () => controller.abort(new DOMException("", "TimeoutError")) });
    return controller.signal;
  });
  return timeouts;
}

// Electron's net.fetch names every abort during the body AbortError, a timeout included.
const stalledBody = (init) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: () => rejectOnAbort(init),
});
const rejectOnAbort = (init) =>
  new Promise((_resolve, reject) => {
    const fail = () => reject(new DOMException("The operation was aborted", "AbortError"));
    if (init.signal.aborted) fail();
    else init.signal.addEventListener("abort", fail, { once: true });
  });

test("cloud reasoning checks screen consent and only sends the selected image", async () => {
  const bodies = [];
  fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ text: "ok" });
  };
  const image = { mediaType: "image/png", data: "pixels" };
  const request = (manual) =>
    handlers.get("cloud-reason")(makeEvent(1), "hello", {
      purpose: "assistant",
      screenContext: { ...image, manual, label: "local window" },
    });
  const blocked = await request(false);
  assert.equal(blocked.success, false);
  assert.equal(blocked.code, "SCREEN_CONTEXT_REVOKED");
  assert.equal(bodies.length, 0);
  assert.equal((await request(true)).success, true);
  assert.deepEqual(bodies[0].screenContext, image);
});

test("each purpose waits as long as its Cloud model chain needs", async (t) => {
  const timeouts = mockTimeouts(t);
  let sent;
  fetchImpl = async (_url, init) => {
    sent = init;
    return Response.json({ text: "ok", model: "m", provider: "p" });
  };
  for (const [opts, seconds, header] of [
    [{ purpose: "cleanup" }, 30, "30000"],
    [{ purpose: "cleanup", timeoutSeconds: 100 }, 100, "100000"],
    [{ purpose: "assistant" }, 100, "100000"],
    [{ purpose: "translation" }, 100, "100000"],
    [{ purpose: "noteFormatting" }, 250, undefined],
    [{ purpose: "noteFormatting", timeoutSeconds: 30 }, 30, "30000"],
  ]) {
    const result = await handlers.get("cloud-reason")(makeEvent(1), "hello", {
      ...opts,
      requestId: "r",
    });
    assert.equal(result.success, true);
    assert.equal(timeouts.at(-1).ms, seconds * 1000, JSON.stringify(opts));
    assert.equal(sent.headers["X-OpenWhispr-Client-Timeout-Ms"], header);
    const body = JSON.parse(sent.body);
    assert.equal("requestId" in body || "timeoutSeconds" in body, false);
  }
});

test("a Cloud request that runs out of time reports a timeout, before or during the reply", async (t) => {
  const timeouts = mockTimeouts(t);
  for (const reply of [rejectOnAbort, async (init) => stalledBody(init)]) {
    fetchImpl = (_url, init) => {
      setImmediate(() => timeouts.at(-1).expire());
      return reply(init);
    };
    const result = await handlers.get("cloud-reason")(makeEvent(1), "transcript", {
      purpose: "noteFormatting",
    });
    assert.equal(result.success, false);
    assert.equal(result.code, "PROVIDER_TIMEOUT");
    assert.equal(result.surface, "llm");
    assert.equal(result.messageKey, "providerErrors.timeout");
  }
});

test("gateway and network failures are worded for the user", async () => {
  const reason = () =>
    handlers.get("cloud-reason")(makeEvent(1), "transcript", { purpose: "noteFormatting" });
  for (const [status, code] of [
    [502, "PROVIDER_UNAVAILABLE"],
    [503, "PROVIDER_UNAVAILABLE"],
    [504, "PROVIDER_TIMEOUT"],
    [522, "PROVIDER_UNAVAILABLE"],
    [524, "PROVIDER_TIMEOUT"],
  ]) {
    fetchImpl = async () =>
      new Response("<html>Bad gateway</html>", { status, headers: { "cf-ray": `ray-${status}` } });
    const result = await reason();
    assert.equal(result.success, false);
    assert.equal(result.code, code);
    assert.equal(result.status, status);
    assert.equal(result.surface, "llm");
    assert.match(result.messageKey, /^providerErrors\./);
    assert.deepEqual(result.technicalDetails, {
      provider: "OpenWhispr",
      status,
      requestId: `ray-${status}`,
    });
  }

  fetchImpl = async () => {
    throw new Error("net::ERR_CONNECTION_RESET");
  };
  const network = await reason();
  assert.equal(network.code, "PROVIDER_UNREACHABLE");
  assert.equal(network.messageKey, "providerErrors.unreachable");
});

test("the server's own refusals keep their words", async () => {
  for (const [status, body, expected] of [
    [500, { error: "Model output was cut off" }, { error: "Model output was cut off" }],
    [
      429,
      { error: "Slow down", code: "RATE_LIMITED" },
      { error: "Slow down", code: "RATE_LIMITED" },
    ],
    [400, {}, { error: "API error: 400" }],
  ]) {
    fetchImpl = async () => Response.json(body, { status });
    const result = await handlers.get("cloud-reason")(makeEvent(1), "text", { purpose: "cleanup" });
    assert.deepEqual(result, { success: false, ...expected, status });
  }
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

test("a reused request id cancels the request it replaces", async () => {
  const replies = [];
  fetchImpl = (_url, init) =>
    new Promise((resolve, reject) => {
      replies.push(resolve);
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  const event = makeEvent(101);
  const start = () => handlers.get("cloud-reason")(event, "text", { requestId: "same" });
  const first = start();
  while (replies.length < 1) await new Promise(setImmediate);
  const second = start();
  assert.equal((await first).code, "REASON_CANCELLED");
  while (replies.length < 2) await new Promise(setImmediate);
  replies[1](Response.json({ text: "second" }));
  assert.equal((await second).text, "second");
});

test("a request from a window that is already gone is never sent", async () => {
  let sent = false;
  fetchImpl = async () => {
    sent = true;
    return Response.json({ text: "unused" });
  };
  const event = makeEvent(102);
  event.sender.isDestroyed = () => true;
  const result = await handlers.get("cloud-reason")(event, "text", { requestId: "gone" });
  assert.equal(result.code, "REASON_CANCELLED");
  assert.equal(sent, false);
});

test("cloud-api-request waits longer for a larger upload", async (t) => {
  const timeouts = mockTimeouts(t);
  fetchImpl = async () => Response.json({ data: [] });
  const request = (opts) =>
    handlers.get("cloud-api-request")(makeEvent(1), { expectedAuthGeneration: 1, ...opts });

  assert.equal((await request({ path: "/api/notes/list" })).success, true);
  assert.equal(timeouts.at(-1).ms, 60_000);

  const body = { notes: "x".repeat(3_200_000) };
  await request({ path: "/api/notes/batch-create", method: "POST", body });
  assert.ok(timeouts.at(-1).ms >= 160_000 && timeouts.at(-1).ms < 161_000);
});

test("a cloud API reply cut short is a failure, never an empty success", async (t) => {
  const timeouts = mockTimeouts(t);
  const request = (proxyFetch, options) =>
    createCloudApiRequestHandler({
      getApiUrl: () => "https://api.openwhispr.test",
      getAppVersion: () => "1.12.7",
      tokenStore: { getState: () => ({ token: "tok", generation: 1 }) },
      proxyFetch,
    })({ path: "/api/notes/list", expectedAuthGeneration: 1 }, options);

  const timedOut = await request(async (_url, init) => {
    setImmediate(() => timeouts.at(-1).expire());
    return stalledBody(init);
  });
  assert.deepEqual(timedOut, {
    success: false,
    error: "Request timed out",
    code: "SERVER_ERROR",
    messageKey: "providerErrors.timeout",
    messageParams: { provider: "OpenWhispr" },
  });

  const cutShort = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => {
      throw new Error("net::ERR_INCOMPLETE_CHUNKED_ENCODING");
    },
  });
  assert.equal((await request(cutShort)).success, false);
  assert.deepEqual(await request(cutShort, { statusOnly: true }), { success: true, data: null });

  const empty = await request(async () => new Response(""));
  assert.deepEqual(empty, { success: true, data: null });
});

test("openwhisprProvider forwards requestId/timeoutSeconds, propagates timeout fields, and aborts on cancelRequest", async (t) => {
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
        timeoutSeconds: 30,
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
    assert.equal(sentOptions.at(-1).purpose, "noteFormatting");
    assert.equal(sentOptions.at(-1).timeoutSeconds, 30);

    cancelRequest("summary-run-1");
    await assert.rejects(callPromise, (err) => err.status === 499);
    assert.deepEqual(cancelledIds, ["summary-run-1"]);
  } finally {
    release();
  }
});
