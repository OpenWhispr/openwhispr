const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const { BYOK_API_KEYS } = require("../../src/config/secretKeys");
const { deferred } = require("./harness/deferred");

const bindings = [
  ...BYOK_API_KEYS.map((key) => ({ ...key, channel: `save-${key.base}-key` })),
  ...[
    ["corti-client-id", "cortiClientId", "saveCortiClientId"],
    ["corti-client-secret", "cortiClientSecret", "saveCortiClientSecret"],
    ["custom-transcription-key", "customTranscriptionApiKey", "saveCustomTranscriptionKey"],
    ["cleanup-custom-key", "cleanupCustomApiKey", "saveCleanupCustomKey"],
    ["bedrock-access-key-id", "bedrockAccessKeyId", "saveBedrockAccessKeyId"],
    ["bedrock-secret-access-key", "bedrockSecretAccessKey", "saveBedrockSecretAccessKey"],
    ["bedrock-session-token", "bedrockSessionToken", "saveBedrockSessionToken"],
    ["azure-api-key", "azureApiKey", "saveAzureApiKey"],
    ["vertex-api-key", "vertexApiKey", "saveVertexApiKey"],
  ].map(([channel, storeKey, save]) => ({
    channel: `save-${channel}`,
    storeKey,
    save,
    get: save.replace(/^save/, "get"),
  })),
];
const handlers = new Map();
const eventHandlers = new Map();
const keys = new Map();
const notifications = [];
const editor = { id: 1 };
const windows = [1, 2, 3].map((id) => ({
  id,
  isDestroyed: () => id === 3,
  webContents: { id, send: (...args) => notifications.push([id, ...args]) },
}));
const mintToken = async (key) => `token-${key}`;
let fetchToken = mintToken;
const environmentManager = Object.fromEntries(
  bindings.flatMap(({ get, save, storeKey }) => [
    [get, () => keys.get(storeKey) || ""],
    [
      save,
      (key) => {
        keys.set(storeKey, key);
        return { success: true };
      },
    ],
  ])
);

// The warm-socket contract the real clients share: a warmup records its options
// only when it opens the socket (one already open or opening wins), cleanup
// forgets both, and connect rides a warm socket when one is there.
class FakeStreaming {
  completedSegments = [];
  warmToken = null;
  warmConnectionOptions = null;
  cachedToken = null;
  isConnected = false;
  rodeWarm = false;
  disconnects = 0;
  adoptMode() {}
  beginConnecting() {}
  setTokenRefreshFn(fn) {
    this.tokenRefreshFn = fn;
  }
  getCachedToken() {
    return this.cachedToken;
  }
  cacheToken(token) {
    this.cachedToken = token;
  }
  hasWarmConnection() {
    return this.warmToken !== null;
  }
  cleanupWarmConnection() {
    this.warmToken = null;
    this.warmConnectionOptions = null;
  }
  cleanupAll() {
    this.cleanupWarmConnection();
  }
  cleanup() {
    this.isConnected = false;
  }
  async warmup(options) {
    if (this.warmToken !== null) return;
    this.warmToken = options.token;
    this.warmConnectionOptions = options;
  }
  async connect({ token, apiKey }) {
    this.rodeWarm = this.warmToken !== null;
    this.token = this.warmToken || token || apiKey;
    this.warmToken = null;
    this.isConnected = true;
  }
  async disconnect() {
    this.disconnects += 1;
    this.isConnected = false;
    this.warmToken = null;
    return { text: "" };
  }
  resetWarmIdleTimer(timeoutMs) {
    this.idleTimerResets = (this.idleTimerResets || 0) + 1;
    this.lastIdleTimeoutMs = timeoutMs;
  }
}
FakeStreaming.normalizeLanguage =
  require("../../src/helpers/openaiRealtimeStreaming").normalizeLanguage;
class FakeHostedStt extends FakeStreaming {}

const modulePath = require.resolve("../../src/helpers/ipcHandlers");
// Meetings resolve their streaming clients through this table instead.
const meetingProvidersPath = require.resolve("../../src/helpers/meetingStreamingProviders");
const streamingModules = [
  "./assemblyAiStreaming",
  "./deepgramStreaming",
  "./cortiStreaming",
  "./elevenLabsStreaming",
  "./openaiRealtimeStreaming",
];
const originalLoad = Module._load;
const electron = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    on() {},
    isPackaged: false,
  },
  ipcMain: {
    handle: (name, fn) => handlers.set(name, fn),
    on: (name, fn) => eventHandlers.set(name, fn),
    removeHandler() {},
  },
  BrowserWindow: {
    getAllWindows: () => windows,
    fromWebContents: () => windows[1],
    fromId: (id) => windows.find((win) => win.id === id),
  },
  net: {
    fetch: async (url, init) => ({
      ok: true,
      json: async () => {
        const token = await fetchToken(init.headers.Authorization);
        return { token, clientSecret: token, clientSecrets: [token, token] };
      },
    }),
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}), defaultSession: { webRequest: { onBeforeRequest() {} } } },
};
Module._load = function (request, parent, isMain) {
  if (request === "electron") return electron;
  if (parent?.filename === meetingProvidersPath) {
    if (streamingModules.includes(request)) return FakeStreaming;
    if (request === "./tinfoilRealtimeStreaming")
      return { TinfoilRealtimeStreaming: FakeStreaming };
  }
  if (parent?.filename === modulePath) {
    if (streamingModules.includes(request)) return FakeStreaming;
    if (request === "./hostedSttStreaming")
      return { HostedSttStreaming: FakeHostedStt, MANAGED_STREAM_OPTIONS: {} };
    if (request === "./geminiLiveStreaming")
      return {
        ...originalLoad.call(this, request, parent, isMain),
        GeminiLiveStreaming: FakeStreaming,
      };
    if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => {
  Module._load = originalLoad;
});

// Loaded after the electron stub above, and shared with ipcHandlers so tests can mock it.
const liveSpeakerIdentifier = require("../../src/helpers/liveSpeakerIdentifier");
const MeetingEchoLeakDetector = require("../../src/helpers/meetingEchoLeakDetector");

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
const target = {
  environmentManager,
  assemblyAiStreaming: null,
  deepgramStreaming: null,
  cortiStreaming: null,
  geminiStreaming: null,
  _dictationStreaming: null,
  _dictationConnectPromise: null,
  _dictationIdleTimer: null,
  _meetingMicStreaming: null,
  _meetingSystemStreaming: null,
  // A system audio tap on every platform, so each meeting opens two streams.
  audioTapManager: { isSupported: () => true, start: async () => {}, stop: async () => {} },
  _mintStoredCortiToken: async () => ({
    token: await fetchToken(environmentManager.getCortiClientSecret()),
    environment: "us",
    tenant: "base",
  }),
};
const handlersThis = new Proxy(target, {
  get: (value, property) => (property in value ? value[property] : anything()),
});

test.before(async () => {
  const IPCHandlers = require(modulePath);
  target.runAudioOperation = IPCHandlers.prototype.runAudioOperation.bind(handlersThis);
  IPCHandlers.prototype.setupHandlers.call(handlersThis);
});
const invoke = (channel, ...args) => handlers.get(channel)({ sender: editor }, ...args);

// Gemini keeps one connection, warm or live, so its start reports the reuse.
const rodeWarm = (provider, property, result) =>
  provider === "gemini" ? result.usedWarmConnection : target[property].rodeWarm;

// Renderers hear about a change from the environment manager's secret-key-changed event.
test("every secret saver saves its key, including removal, without notifying windows itself", () => {
  for (const { channel, storeKey, get } of bindings) {
    for (const value of ["secret-sentinel", ""]) {
      notifications.length = 0;
      assert.deepEqual(invoke(channel, value), { success: true });
      assert.equal(environmentManager[get](), value);
      assert.deepEqual(invoke(channel, value), { success: true });
      assert.deepEqual(notifications, [], storeKey);
    }
  }
  assert.throws(
    () => invoke("save-custom-transcription-key", { key: "secret-sentinel" }),
    TypeError
  );
});

// provider, the instance it keeps, the saver of the key it reads, and the session
// token that key mints.
const STREAMING = [
  ["assemblyai", "assemblyAiStreaming", "save-assemblyai-key", (key) => `token-${key}`],
  ["deepgram", "deepgramStreaming", "save-deepgram-key", (key) => key],
  ["corti", "cortiStreaming", "save-corti-client-secret", (key) => `token-${key}`],
  ["gemini", "geminiStreaming", "save-gemini-key", (key) => key],
];

for (const [provider, property, saveChannel, tokenFor] of STREAMING) {
  test(`${provider}: a BYOK start rides the socket its warmup opened`, async () => {
    target[property] = null;
    invoke(saveChannel, "A");
    assert.deepEqual(await invoke(`${provider}-streaming-warmup`, { mode: "byok" }), {
      success: true,
    });
    const result = await invoke(`${provider}-streaming-start`, { mode: "byok" });
    assert.equal(result.success, true);
    assert.equal(rodeWarm(provider, property, result), true);
    assert.equal(target[property].token, tokenFor("A"));
  });

  test(`${provider}: a key saved after the warmup reaches the next start`, async () => {
    target[property] = null;
    invoke(saveChannel, "A");
    await invoke(`${provider}-streaming-warmup`, { mode: "byok" });
    invoke(saveChannel, "B");
    const result = await invoke(`${provider}-streaming-start`, { mode: "byok" });
    assert.equal(result.success, true);
    assert.equal(rodeWarm(provider, property, result), false);
    assert.equal(target[property].token, tokenFor("B"));
  });

  test(`${provider}: a warmup after a key save does not vouch for the socket it finds`, async () => {
    target[property] = null;
    invoke(saveChannel, "A");
    await invoke(`${provider}-streaming-warmup`, { mode: "byok" });
    invoke(saveChannel, "B");
    const warmup = await invoke(`${provider}-streaming-warmup`, { mode: "byok" });
    const result = await invoke(`${provider}-streaming-start`, { mode: "byok" });
    assert.equal(target[property].token, tokenFor("B"));
    // Gemini's warm connection is also its live one, so only a start replaces it.
    if (provider === "gemini") {
      assert.equal(warmup.alreadyWarm, true);
      assert.equal(rodeWarm(provider, property, result), false);
    } else {
      assert.deepEqual(warmup, { success: true });
      assert.equal(rodeWarm(provider, property, result), true);
    }
  });

  test(`${provider}: re-saving the unchanged key keeps the warm socket`, async () => {
    target[property] = null;
    invoke(saveChannel, "A");
    await invoke(`${provider}-streaming-warmup`, { mode: "byok" });
    invoke(saveChannel, "A");
    const result = await invoke(`${provider}-streaming-start`, { mode: "byok" });
    assert.equal(rodeWarm(provider, property, result), true);
    assert.equal(target[property].token, tokenFor("A"));
  });

  test(`${provider}: a key saved mid-session leaves the live session alone`, async () => {
    target[property] = null;
    invoke(saveChannel, "A");
    await invoke(`${provider}-streaming-warmup`, { mode: "byok" });
    await invoke(`${provider}-streaming-start`, { mode: "byok" });
    const live = target[property];
    invoke(saveChannel, "B");
    assert.equal(target[property], live);
    assert.equal(live.isConnected, true);
    assert.equal(live.disconnects, 0);
  });
}

for (const [provider, property, saveChannel] of STREAMING.filter(([name]) =>
  ["assemblyai", "corti"].includes(name)
)) {
  test(`${provider}: a key saved while the warmup mints is not ridden by the next start`, async (t) => {
    t.after(() => (fetchToken = mintToken));
    target[property] = null;
    invoke(saveChannel, "A");
    const minted = deferred();
    fetchToken = async (key) => {
      await minted.promise;
      return mintToken(key);
    };
    const warming = invoke(`${provider}-streaming-warmup`, { mode: "byok" });
    invoke(saveChannel, "B");
    minted.resolve();
    assert.deepEqual(await warming, { success: true });
    const result = await invoke(`${provider}-streaming-start`, { mode: "byok" });
    assert.equal(result.success, true);
    assert.equal(rodeWarm(provider, property, result), false);
    assert.equal(target[property].token, "token-B");
  });

  test(`${provider}: a start overlapping an old-key warmup does not ride its socket`, async (t) => {
    t.after(() => (fetchToken = mintToken));
    target[property] = null;
    invoke(saveChannel, "A");
    const minted = { A: deferred(), B: deferred() };
    fetchToken = async (key) => {
      await minted[key].promise;
      return mintToken(key);
    };
    const warming = invoke(`${provider}-streaming-warmup`, { mode: "byok" });
    invoke(saveChannel, "B");
    const starting = invoke(`${provider}-streaming-start`, { mode: "byok" });
    minted.A.resolve();
    // The old-key socket opens while the start is still minting with the new key.
    await warming;
    minted.B.resolve();
    const result = await starting;
    assert.equal(result.success, true);
    assert.equal(rodeWarm(provider, property, result), false);
    assert.equal(target[property].token, "token-B");
  });
}

test("assemblyai: a socket opened on the old key loses to the save, even when it wins the race", async (t) => {
  t.after(() => (fetchToken = mintToken));
  target.assemblyAiStreaming = null;
  invoke("save-assemblyai-key", "A");
  const minted = { A: deferred(), B: deferred() };
  fetchToken = async (key) => {
    await minted[key].promise;
    return mintToken(key);
  };
  const first = invoke("assemblyai-streaming-warmup", { mode: "byok" });
  invoke("save-assemblyai-key", "B");
  const second = invoke("assemblyai-streaming-warmup", { mode: "byok" });
  minted.A.resolve();
  await first;
  // The second warmup finds the first one's socket open and keeps it.
  minted.B.resolve();
  await second;
  const result = await invoke("assemblyai-streaming-start", { mode: "byok" });
  assert.equal(result.success, true);
  assert.equal(target.assemblyAiStreaming.rodeWarm, false);
  assert.equal(target.assemblyAiStreaming.token, "token-B");
});

test("gemini: live registry IDs reach the selected connection without a prefix requirement", async (t) => {
  const store = require("../../src/models/registryData.js");
  const old = store.getRegistrySnapshot();
  const next = structuredClone(old.data);
  next.transcriptionProviders
    .find((p) => p.id === "gemini")
    .models.push({
      id: "registry-google-live",
      name: "New Google model",
      description: "Fixture",
      streaming: true,
    });
  store.replaceRegistryData({ data: next, manifestVersion: old.manifestVersion + 1 });
  const originalConnect = FakeStreaming.prototype.connect;
  t.after(() => {
    store.replaceRegistryData({ data: old.data, manifestVersion: old.manifestVersion + 2 });
    FakeStreaming.prototype.connect = originalConnect;
  });
  FakeStreaming.prototype.connect = async function (options) {
    this.currentModel = options.model;
    return originalConnect.call(this, options);
  };
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");
  const result = await invoke("gemini-streaming-start", {
    mode: "byok",
    model: "registry-google-live",
  });
  assert.equal(result.success, true);
  assert.equal(target.geminiStreaming.currentModel, "registry-google-live");
  await invoke("gemini-streaming-stop");
});

test("assemblyai: a warmup while already warm resets the warm idle timer", async () => {
  target.assemblyAiStreaming = null;
  invoke("save-assemblyai-key", "A");
  await invoke("assemblyai-streaming-warmup", { mode: "byok" });
  assert.equal(target.assemblyAiStreaming.hasWarmConnection(), true);
  const result = await invoke("assemblyai-streaming-warmup", {
    mode: "byok",
    idleTimeoutMs: 60000,
  });
  assert.equal(result.alreadyWarm, true);
  assert.equal(target.assemblyAiStreaming.idleTimerResets, 1);
  assert.equal(target.assemblyAiStreaming.lastIdleTimeoutMs, 60000);
});

test("deepgram: a warmup while already warm resets the warm idle timer", async () => {
  target.deepgramStreaming = null;
  invoke("save-deepgram-key", "A");
  await invoke("deepgram-streaming-warmup", { mode: "byok" });
  assert.equal(target.deepgramStreaming.hasWarmConnection(), true);
  const result = await invoke("deepgram-streaming-warmup", {
    mode: "byok",
    idleTimeoutMs: 45000,
  });
  assert.equal(result.alreadyWarm, true);
  assert.equal(target.deepgramStreaming.idleTimerResets, 1);
  assert.equal(target.deepgramStreaming.lastIdleTimeoutMs, 45000);
});

test("corti: a warmup while already warm resets the warm idle timer", async () => {
  target.cortiStreaming = null;
  invoke("save-corti-client-secret", "A");
  await invoke("corti-streaming-warmup", { mode: "byok" });
  assert.equal(target.cortiStreaming.hasWarmConnection(), true);
  const result = await invoke("corti-streaming-warmup", {
    mode: "byok",
    idleTimeoutMs: 30000,
  });
  assert.equal(result.alreadyWarm, true);
  assert.equal(target.cortiStreaming.idleTimerResets, 1);
  assert.equal(target.cortiStreaming.lastIdleTimeoutMs, 30000);
});

test("gemini: idle warm connection closes on timeout and active start cancels the timer", async () => {
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");

  const warmRes = await invoke("gemini-streaming-warmup", { mode: "byok", idleTimeoutMs: 40 });
  assert.equal(warmRes.success, true);
  assert.equal(target.geminiStreaming.isConnected, true);

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(target.geminiStreaming.isConnected, false);

  await invoke("gemini-streaming-warmup", { mode: "byok", idleTimeoutMs: 40 });
  const startRes = await invoke("gemini-streaming-start", { mode: "byok" });
  assert.equal(startRes.success, true);
  assert.equal(startRes.usedWarmConnection, true);

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(target.geminiStreaming.isConnected, true);

  await invoke("gemini-streaming-stop");
  assert.equal(target.geminiStreaming.isConnected, false);
});

const geminiLossEvents = () =>
  notifications.filter(([, channel]) => /^gemini-(error|session-end)$/.test(channel));

test("gemini: repeat warmup clamps the idle timer to the socket's remaining warm life", async () => {
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");

  await invoke("gemini-streaming-warmup", { mode: "byok", idleTimeoutMs: 5000 });
  assert.equal(target.geminiStreaming.isConnected, true);

  // ~35ms of the warm window is left, so a warmup asking for 5s can't extend it.
  const { MAX_WARM_SOCKET_AGE_MS } = require("../../src/helpers/geminiLiveStreaming");
  target.geminiStreaming.connectedAt = Date.now() - (MAX_WARM_SOCKET_AGE_MS - 35);
  const repeat = await invoke("gemini-streaming-warmup", { mode: "byok", idleTimeoutMs: 5000 });
  assert.equal(repeat.alreadyWarm, true);

  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(target.geminiStreaming.isConnected, false);
});

test("gemini: a lost socket reaches the renderer while recording, never while idle", async () => {
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");
  const lose = () => {
    target.geminiStreaming.onSessionEnd({ text: "heard" });
    target.geminiStreaming.onError(new Error("Connection lost (code: 1008)"));
  };

  await invoke("gemini-streaming-warmup", { mode: "byok" });
  notifications.length = 0;
  lose();
  assert.deepEqual(geminiLossEvents(), []);

  await invoke("gemini-streaming-start", { mode: "byok" });
  lose();
  assert.deepEqual(
    geminiLossEvents().map(([, channel, payload]) => [channel, payload]),
    [
      ["gemini-session-end", { text: "heard" }],
      ["gemini-error", "Connection lost (code: 1008)"],
    ]
  );

  await invoke("gemini-streaming-stop");
  notifications.length = 0;
  lose();
  assert.deepEqual(geminiLossEvents(), []);
});

test("gemini: a warmup during a recording leaves its session alone", async (t) => {
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");
  const originalConnect = FakeStreaming.prototype.connect;
  let connects = 0;
  t.after(() => {
    FakeStreaming.prototype.connect = originalConnect;
  });
  FakeStreaming.prototype.connect = async function (options) {
    connects += 1;
    return originalConnect.call(this, options);
  };
  await invoke("gemini-streaming-start", { mode: "byok" });
  assert.equal(connects, 1);

  // Dropped mid-recording: connecting again would discard what it had heard.
  target.geminiStreaming.isConnected = false;
  const warmup = await invoke("gemini-streaming-warmup", { mode: "byok" });
  assert.equal(warmup.success, true);
  assert.equal(connects, 1);

  await invoke("gemini-streaming-stop");
  await invoke("gemini-streaming-warmup", { mode: "byok" });
  assert.equal(connects, 2);
  await target.geminiStreaming.disconnect();
});

test("gemini: finalize fails for a session that lost its socket", async () => {
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");
  await invoke("gemini-streaming-start", { mode: "byok" });
  target.geminiStreaming.finalizeAndWait = async () => ({ text: "only the start" });

  assert.equal((await invoke("gemini-streaming-finalize")).text, "only the start");
  target.geminiStreaming.connectionLost = true;
  assert.deepEqual(await invoke("gemini-streaming-finalize"), {
    success: false,
    error: "Connection lost",
  });
  await invoke("gemini-streaming-stop");
});

test("gemini: BYOK start replaces a warm socket when geminiMode changes between verbatim and smart", async () => {
  target.geminiStreaming = null;
  const verbatimWarm = await invoke("gemini-streaming-warmup", {
    mode: "byok",
    model: "gemini-transcribe-live-1",
    geminiMode: "verbatim",
  });
  assert.equal(verbatimWarm.success, true);

  const smartStart = await invoke("gemini-streaming-start", {
    mode: "byok",
    model: "gemini-transcribe-live-1",
    geminiMode: "smart",
  });
  assert.equal(smartStart.success, true);
  assert.equal(smartStart.usedWarmConnection, false);

  await invoke("gemini-streaming-stop");
  const smartWarm = await invoke("gemini-streaming-warmup", {
    mode: "byok",
    model: "gemini-transcribe-live-1",
    geminiMode: "smart",
  });
  assert.equal(smartWarm.success, true);

  const smartStartWarm = await invoke("gemini-streaming-start", {
    mode: "byok",
    model: "gemini-transcribe-live-1",
    geminiMode: "smart",
  });
  assert.equal(smartStartWarm.success, true);
  assert.equal(smartStartWarm.usedWarmConnection, true);
  await invoke("gemini-streaming-stop");
});

for (const inFlight of [false, true]) {
  test(`gemini: changing the live model replaces a ${inFlight ? "connecting" : "ready"} warm socket`, async (t) => {
    target.geminiStreaming = null;
    invoke("save-gemini-key", "A");
    const originalConnect = FakeStreaming.prototype.connect;
    const entered = deferred();
    const gate = deferred();
    t.after(() => {
      FakeStreaming.prototype.connect = originalConnect;
      gate.resolve();
    });
    FakeStreaming.prototype.connect = async function (options) {
      this.currentModel = options.model;
      if (options.model === "gemini-old-live") {
        entered.resolve();
        if (inFlight) await gate.promise;
      }
      return originalConnect.call(this, options);
    };
    const warmup = invoke("gemini-streaming-warmup", { mode: "byok", model: "gemini-old-live" });
    await entered.promise;
    if (!inFlight) await warmup;
    const start = invoke("gemini-streaming-start", { mode: "byok", model: "gemini-next-live" });
    gate.resolve();
    await warmup;
    const result = await start;
    assert.equal(result.success, true);
    assert.equal(result.usedWarmConnection, false);
    assert.equal(target.geminiStreaming.currentModel, "gemini-next-live");
    await invoke("gemini-streaming-stop");
  });
}

test("gemini: microphone frames during a model switch reach only the requested model", async (t) => {
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");
  const originalConnect = FakeStreaming.prototype.connect;
  const entered = deferred();
  const gate = deferred();
  const received = new Map();
  t.after(() => {
    FakeStreaming.prototype.connect = originalConnect;
    gate.resolve();
  });
  FakeStreaming.prototype.connect = async function (options) {
    this.currentModel = options.model;
    received.set(options.model, []);
    this.sendAudio = (bytes) => {
      received.get(this.currentModel).push(Buffer.from(bytes));
      return true;
    };
    if (options.model === "gemini-old-live") {
      entered.resolve();
      await gate.promise;
    }
    return originalConnect.call(this, options);
  };
  const warmup = invoke("gemini-streaming-warmup", { mode: "byok", model: "gemini-old-live" });
  await entered.promise;
  const starting = invoke("gemini-streaming-start", { mode: "byok", model: "gemini-next-live" });
  const send = (bytes) => eventHandlers.get("gemini-streaming-send")({ sender: editor }, bytes);
  send(Buffer.from([1, 2]));
  gate.resolve();
  await warmup;
  assert.equal((await starting).success, true);
  send(Buffer.from([3, 4]));
  assert.deepEqual(received.get("gemini-old-live"), []);
  assert.deepEqual(Buffer.concat(received.get("gemini-next-live")), Buffer.from([1, 2, 3, 4]));
  await invoke("gemini-streaming-stop");
});

for (const [provider, saveChannel, mode] of [
  ["openai-realtime", "save-openai-key", "byok"],
  ["tinfoil-realtime", "save-tinfoil-key", "byok"],
  ["hosted-stt", "save-custom-transcription-key", "byok"],
]) {
  const options = { mode, provider, baseUrl: "https://example.com/v1" };

  test(`${provider} (${mode}): a start rides the connection its warmup opened`, async (t) => {
    t.after(() => invoke("dictation-realtime-stop"));
    target._dictationStreaming = null;
    invoke(saveChannel, "A");
    assert.deepEqual(await invoke("dictation-realtime-warmup", options), { success: true });
    const warmed = target._dictationStreaming;
    assert.equal((await invoke("dictation-realtime-start", options)).success, true);
    assert.equal(target._dictationStreaming, warmed);
    assert.equal(warmed.token, "A");
  });

  test(`${provider} (${mode}): a key saved after the warmup reaches the next start`, async (t) => {
    t.after(() => invoke("dictation-realtime-stop"));
    target._dictationStreaming = null;
    invoke(saveChannel, "A");
    await invoke("dictation-realtime-warmup", options);
    const warmed = target._dictationStreaming;
    invoke(saveChannel, "B");
    assert.equal((await invoke("dictation-realtime-start", options)).success, true);
    assert.notEqual(target._dictationStreaming, warmed);
    assert.equal(target._dictationStreaming.token, "B");
  });

  test(`${provider} (${mode}): a key saved mid-session leaves the live session alone`, async (t) => {
    t.after(() => invoke("dictation-realtime-stop"));
    target._dictationStreaming = null;
    invoke(saveChannel, "A");
    await invoke("dictation-realtime-warmup", options);
    await invoke("dictation-realtime-start", options);
    const live = target._dictationStreaming;
    invoke(saveChannel, "B");
    assert.equal(target._dictationStreaming, live);
    assert.equal(live.isConnected, true);
    assert.equal(live.disconnects, 0);
  });
}

test("an unknown realtime provider still fails closed", async () => {
  const result = await invoke("dictation-realtime-warmup", { mode: "byok", provider: "unknown" });
  assert.equal(result.success, false);
  assert.match(result.error, /Unsupported realtime token provider/);
});

// provider, the saver of the key both meeting streams authenticate with, the mode,
// and the session token that key mints.
const MEETING = [
  ["openai-realtime", "save-openai-key", "byok", (key) => key],
  ["assemblyai-realtime", "save-assemblyai-key", "byok", (key) => `token-${key}`],
  ["deepgram-realtime", "save-deepgram-key", "byok", (key) => key],
  ["corti-realtime", "save-corti-client-secret", "byok", (key) => `token-${key}`],
  ["tinfoil-realtime", "save-tinfoil-key", "byok", (key) => key],
  ["elevenlabs-realtime", "save-elevenlabs-key", "byok", (key) => key],
];
const meetingStreams = () => [target._meetingMicStreaming, target._meetingSystemStreaming];
const assertMeetingStreams = ([mic, system]) => {
  assert.equal(target._meetingMicStreaming, mic);
  assert.equal(target._meetingSystemStreaming, system);
};
const resetMeeting = (t) => {
  t.after(() => invoke("meeting-transcription-stop"));
  target._meetingMicStreaming = null;
  target._meetingSystemStreaming = null;
};

const waitFor = async (predicate) => {
  for (let i = 0; i < 400 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(predicate(), "condition never held");
};
// Each track's connect waits on its own gate, so a test decides when (and whether) it lands.
const gateMeetingConnects = (t) => {
  const gates = [];
  const tracks = [];
  t.mock.method(FakeStreaming.prototype, "connect", function (credentials) {
    const gate = deferred();
    gates.push(gate);
    tracks.push(this);
    return gate.promise.then(() => {
      this.token = credentials.apiKey;
      this.isConnected = true;
    });
  });
  return { gates, tracks };
};
const progressSender = (onProgress = () => {}) => {
  const progress = [];
  const sender = {
    ...editor,
    send(channel, id, phase) {
      if (channel !== "meeting-transcription-start-progress") return;
      progress.push([id, phase]);
      onProgress(id, phase, sender);
    },
  };
  return { sender, progress };
};

for (const outcome of ["recover", "exhaust", "stop", "refused"]) {
  test(`cold meeting connection after a failed handshake: ${outcome}`, async (t) => {
    resetMeeting(t);
    invoke("save-openai-key", "test");
    const tracks = [];
    const options = { provider: "openai-realtime", mode: "byok", sessionId: "cold-start" };
    let stopped;
    const { sender, progress } = progressSender((id, phase, owner) => {
      if (outcome === "stop" && phase === "retrying")
        stopped = handlers.get("meeting-transcription-stop")({ sender: owner }, id, "user");
    });
    const connect = FakeStreaming.prototype.connect;
    t.mock.method(FakeStreaming.prototype, "connect", async function (credentials) {
      tracks.push(this);
      // The microphone connects; the second track fails before it becomes ready.
      if (tracks.length % 2 === 0 && (outcome !== "recover" || tracks.length === 2)) {
        throw Object.assign(new Error("handshake failed"), {
          code: outcome === "refused" ? "AUTH_REQUIRED" : "ETIMEDOUT",
        });
      }
      return connect.call(this, credentials);
    });
    const result = await handlers.get("meeting-transcription-start")({ sender }, options);
    await stopped;
    assert.equal(result.success, outcome === "recover");
    if (outcome === "exhaust") assert.equal(result.code, "MEETING_CONNECTION_RETRIES_EXHAUSTED");
    if (outcome === "refused") assert.equal(result.code, "AUTH_REQUIRED");
    const expectedRetries = { recover: 1, exhaust: 2, stop: 1, refused: 0 }[outcome];
    assert.deepEqual(progress, [
      [options.sessionId, "accepted"],
      ...Array(expectedRetries).fill([options.sessionId, "retrying"]),
    ]);
    assert.equal(tracks.length, { recover: 4, exhaust: 6, stop: 2, refused: 2 }[outcome]);
    const retired = outcome === "recover" ? tracks.slice(0, -2) : tracks;
    assert.ok(retired.every((stream) => stream.disconnects === 1 && !stream.isConnected));
    if (outcome === "recover") assertMeetingStreams(tracks.slice(-2));
  });
}

test("a stop during the first connect attempt cancels it at once", async (t) => {
  resetMeeting(t);
  invoke("save-openai-key", "test");
  const { gates, tracks } = gateMeetingConnects(t);
  let stopped;
  const { sender, progress } = progressSender((id, phase, owner) => {
    if (phase === "accepted")
      stopped = waitFor(() => gates.length === 2).then(() =>
        handlers.get("meeting-transcription-stop")({ sender: owner }, id, "user")
      );
  });
  const result = await handlers.get("meeting-transcription-start")(
    { sender },
    { provider: "openai-realtime", mode: "byok", sessionId: "stop-first" }
  );
  assert.equal(result.success, false);
  assert.deepEqual(await stopped, { success: true });
  assert.deepEqual(progress, [["stop-first", "accepted"]], "a stop is never retried");
  assert.ok(tracks.every((stream) => stream.disconnects === 1));
  for (const gate of gates) gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(target._meetingMicStreaming, null, "a connect landing after the stop is not used");
});

test("a fatal provider error on a ready track ends the start without retrying", async (t) => {
  resetMeeting(t);
  invoke("save-openai-key", "test");
  const tracks = [];
  const systemReady = deferred();
  t.mock.method(FakeStreaming.prototype, "connect", async function () {
    tracks.push(this);
    if (tracks.length === 2) return systemReady.promise.then(() => (this.isConnected = true));
    this.isConnected = true;
    // Ready, then refused (ElevenLabs reports a used-up quota this way) while system connects.
    setImmediate(() =>
      this.onConnectionLost(
        Object.assign(new Error("Quota exceeded"), {
          code: "PROVIDER_QUOTA_EXHAUSTED",
          fatal: true,
        })
      )
    );
  });
  const { sender, progress } = progressSender();
  const result = await handlers.get("meeting-transcription-start")(
    { sender },
    { provider: "openai-realtime", mode: "byok", sessionId: "fatal-ready" }
  );
  assert.equal(result.code, "PROVIDER_QUOTA_EXHAUSTED");
  assert.equal(result.error, "Quota exceeded");
  assert.deepEqual(progress, [["fatal-ready", "accepted"]]);
  assert.ok(tracks.every((stream) => stream.disconnects === 1));
  systemReady.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(target._meetingMicStreaming, null, "the refused track was never published");
});

for (const [label, emit, expectedError] of [
  [
    "onError before close",
    (track) => {
      track.onError(new Error("Invalid API key"));
      track.onConnectionLost(new Error("Connection lost (code: 1008)"));
    },
    "Invalid API key",
  ],
  [
    "intentional 1008 close",
    (track) => {
      track.onConnectionLost(new Error("Connection lost (code: 1008)"));
    },
    "Connection lost (code: 1008)",
  ],
]) {
  test(`a ready track ${label} ends the start without retrying`, async (t) => {
    resetMeeting(t);
    invoke("save-openai-key", "test");
    const tracks = [];
    const systemReady = deferred();
    t.mock.method(FakeStreaming.prototype, "connect", async function () {
      tracks.push(this);
      if (tracks.length === 2) return systemReady.promise.then(() => (this.isConnected = true));
      this.isConnected = true;
      setImmediate(() => emit(this));
    });
    const { sender, progress } = progressSender();
    const result = await handlers.get("meeting-transcription-start")(
      { sender },
      { provider: "openai-realtime", mode: "byok", sessionId: `refusal-${label}` }
    );
    assert.equal(result.success, false, label);
    assert.equal(result.error, expectedError, label);
    assert.deepEqual(progress, [[`refusal-${label}`, "accepted"]], label);
    systemReady.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  });
}

test("a ready track that drops before its sibling connects is retried", async (t) => {
  resetMeeting(t);
  invoke("save-openai-key", "test");
  const tracks = [];
  const connect = FakeStreaming.prototype.connect;
  t.mock.method(FakeStreaming.prototype, "connect", async function (credentials) {
    const track = tracks.push(this);
    await connect.call(this, credentials);
    if (track === 1) {
      this.isConnected = false;
      this.onConnectionLost(new Error("Connection lost (code: 1006)"));
    }
  });
  const { sender, progress } = progressSender();
  const result = await handlers.get("meeting-transcription-start")(
    { sender },
    { provider: "openai-realtime", mode: "byok", sessionId: "dropped-ready" }
  );
  assert.equal(result.success, true);
  assert.deepEqual(
    progress.map(([, phase]) => phase),
    ["accepted", "retrying"]
  );
  assertMeetingStreams(tracks.slice(-2));
});

test("losing the owning window during a retry ends the start without another attempt", async (t) => {
  resetMeeting(t);
  invoke("save-openai-key", "test");
  const { EventEmitter } = require("node:events");
  const owner = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false });
  const phases = [];
  owner.send = (channel, _id, phase) => {
    if (channel !== "meeting-transcription-start-progress") return;
    phases.push(phase);
    if (phase === "retrying") setImmediate(() => owner.emit("destroyed"));
  };
  const tracks = [];
  t.mock.method(FakeStreaming.prototype, "connect", async function () {
    tracks.push(this);
    throw Object.assign(new Error("handshake timed out"), { networkCode: "ETIMEDOUT" });
  });
  const startedAt = Date.now();
  const result = await handlers.get("meeting-transcription-start")(
    { sender: owner },
    { provider: "openai-realtime", mode: "byok", sessionId: "owner-lost" }
  );
  assert.equal(result.success, false);
  assert.deepEqual(phases, ["accepted", "retrying"]);
  assert.equal(tracks.length, 2, "no attempt after the window went away");
  assert.ok(Date.now() - startedAt < 900, "the 1 s wait was cut short");
});

test("quitting ends a meeting start that is still connecting", async (t) => {
  resetMeeting(t);
  invoke("save-openai-key", "test");
  const { gates, tracks } = gateMeetingConnects(t);
  const started = handlers.get("meeting-transcription-start")(
    { sender: progressSender().sender },
    { provider: "openai-realtime", mode: "byok", sessionId: "quitting" }
  );
  await waitFor(() => gates.length === 2);
  await target.stopMeetingStartsForQuit();
  const result = await started;
  assert.equal(result.success, false);
  assert.ok(tracks.every((stream) => stream.disconnects === 1));
  for (const gate of gates) gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(target._meetingMicStreaming, null);
});

for (const [provider, saveChannel, mode, tokenFor] of MEETING) {
  const options = { provider, mode };

  test(`${provider} (${mode}): a meeting start rides the connections its prepare opened`, async (t) => {
    resetMeeting(t);
    invoke(saveChannel, "A");
    assert.deepEqual(await invoke("meeting-transcription-prepare", options), { success: true });
    const prepared = meetingStreams();
    assert.equal((await invoke("meeting-transcription-start", options)).success, true);
    assertMeetingStreams(prepared);
    for (const streaming of prepared) assert.equal(streaming.token, tokenFor("A"));
  });

  test(`${provider} (${mode}): a key saved between meeting prepare and start reaches the meeting`, async (t) => {
    resetMeeting(t);
    invoke(saveChannel, "A");
    await invoke("meeting-transcription-prepare", options);
    invoke(saveChannel, "B");
    assert.equal((await invoke("meeting-transcription-start", options)).success, true);
    for (const streaming of meetingStreams()) assert.equal(streaming.token, tokenFor("B"));
  });
}

for (const [provider, saveChannel, mode] of MEETING.filter(([name]) =>
  ["assemblyai-realtime", "corti-realtime"].includes(name)
)) {
  test(`${provider} (${mode}): a key saved while the meeting prepare mints is not ridden by the start`, async (t) => {
    t.after(() => (fetchToken = mintToken));
    resetMeeting(t);
    const options = { provider, mode };
    invoke(saveChannel, "A");
    const minting = deferred();
    const minted = deferred();
    fetchToken = async (key) => {
      minting.resolve();
      await minted.promise;
      return mintToken(key);
    };
    const preparing = invoke("meeting-transcription-prepare", options);
    // The prepare has read the old key and is waiting on its session token.
    await minting.promise;
    invoke(saveChannel, "B");
    minted.resolve();
    assert.deepEqual(await preparing, { success: true });
    assert.equal((await invoke("meeting-transcription-start", options)).success, true);
    for (const streaming of meetingStreams()) assert.equal(streaming.token, "token-B");
  });
}

test("a key saved mid-meeting leaves the live meeting alone", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "A");
  const options = { provider: "deepgram-realtime", mode: "byok" };
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  const live = meetingStreams();
  invoke("save-deepgram-key", "B");
  assertMeetingStreams(live);
  for (const streaming of live) {
    assert.equal(streaming.isConnected, true);
    assert.equal(streaming.disconnects, 0);
  }
});

test("a prepare after a mid-meeting renewal leaves the live meeting alone", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "A");
  const options = { provider: "deepgram-realtime", mode: "byok" };
  await invoke("meeting-transcription-start", options);
  const [mic] = meetingStreams();
  mic.onSessionExpired({ proactive: true });
  await new Promise(setImmediate);
  const renewed = meetingStreams();
  assert.notEqual(renewed[0], mic);
  assert.deepEqual(await invoke("meeting-transcription-prepare", options), {
    success: true,
    alreadyPrepared: true,
  });
  assertMeetingStreams(renewed);
});

test("a fatal provider error ends the meeting once without reconnecting", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "A");
  const options = { provider: "deepgram-realtime", mode: "byok" };
  await invoke("meeting-transcription-start", options);
  const live = meetingStreams();
  const notified = notifications.length;
  // A used-up quota sits behind both sockets.
  const error = Object.assign(new Error("Quota used up"), { fatal: true });
  for (const streaming of live) streaming.onConnectionLost(error);
  await new Promise(setImmediate);
  assertMeetingStreams(live);
  assert.deepEqual(
    notifications
      .slice(notified)
      .filter(([, channel]) => channel === "meeting-transcription-fatal-error"),
    [[2, "meeting-transcription-fatal-error", "Quota used up"]]
  );
});

// Main's base (past the note's stored ids), not the renderer's, numbers the live
// identifier, reaches the renderer, and is what each stop path hands diarization
// beside the meeting's retracts (none here).
for (const options of [{ provider: "local" }, { provider: "deepgram-realtime", mode: "byok" }]) {
  test(`${options.provider}: a meeting's speaker index base reaches live identification, the renderer and diarization`, async (t) => {
    resetMeeting(t);
    invoke("save-deepgram-key", "A");
    const requestedBases = [];
    const diarized = [];
    target._resolveMeetingSpeakerIndexBase = (_noteId, requestedBase) => {
      requestedBases.push(requestedBase);
      return 6;
    };
    target._startOrSkipDiarization = (...args) => diarized.push(args.slice(9));
    t.after(() => {
      delete target._resolveMeetingSpeakerIndexBase;
      delete target._startOrSkipDiarization;
    });
    t.mock.method(liveSpeakerIdentifier, "isAvailable", () => true);
    const liveStart = t.mock.method(liveSpeakerIdentifier, "start", async () => false);

    const result = await invoke("meeting-transcription-start", { ...options, speakerIndexBase: 3 });
    assert.equal(result.success, true);
    assert.equal((await invoke("meeting-transcription-stop")).success, true);
    assert.deepEqual(requestedBases, [3]);
    assert.equal(liveStart.mock.calls[0].arguments[1].speakerIndexBase, 6);
    assert.equal(result.speakerIndexBase, 6);
    assert.deepEqual(diarized, [[6, []]]);
  });
}

// Only a meeting Whisper itself transcribes keeps its model loaded, so a quiet
// stretch can't unload it, and only until the meeting stops.
for (const [name, options, held] of [
  ["a local Whisper", { provider: "local", localProvider: "whisper", localModel: "turbo" }, true],
  ["a local Parakeet", { provider: "local", localProvider: "nvidia" }, false],
  ["a cloud", { provider: "deepgram-realtime", mode: "byok" }, false],
]) {
  test(`${name} meeting ${held ? "holds" : "doesn't hold"} the Whisper model until it stops`, async (t) => {
    resetMeeting(t);
    invoke("save-deepgram-key", "A");
    const holds = new Set();
    target.whisperManager = {
      isModelDownloaded: () => true,
      serverManager: {
        setIdleHold: (key, active) => (active ? holds.add(key) : holds.delete(key)),
      },
    };
    target.parakeetManager = { isModelDownloaded: () => true };
    target._startOrSkipDiarization = () => {};
    t.after(() => {
      delete target.whisperManager;
      delete target.parakeetManager;
      delete target._startOrSkipDiarization;
    });

    assert.equal((await invoke("meeting-transcription-start", options)).success, true);
    assert.deepEqual([...holds], held ? ["meeting"] : []);
    assert.equal((await invoke("meeting-transcription-stop")).success, true);
    assert.deepEqual([...holds], []);
  });
}

// Session start is what turns automatic mode on: a note with no speaker count
// uses the full remote-speaker limit. A known count limits the available slots.
// A promoted voice replays its earlier windows as retroactive identifications.
const useNoteSpeakerConfig = (t, note) => {
  const IPCHandlers = require(modulePath);
  const methods = [
    "_resolveInitialMeetingSpeakerConfig",
    "_noteExpectedSpeakerCountOrNull",
    "_parseNonSelfParticipants",
    "_resolveOneOnOneOtherParticipant",
  ];
  for (const method of methods) target[method] = IPCHandlers.prototype[method];
  target.activeMeetingSpeakerConfig = null;
  target.speakerDiarizationEnabled = true;
  target.databaseManager = { getNote: () => note, getGoogleAccounts: () => [] };
  t.after(() => {
    for (const method of methods) delete target[method];
    delete target.activeMeetingSpeakerConfig;
    delete target.speakerDiarizationEnabled;
    delete target.databaseManager;
  });
};

for (const [label, note, limit] of [
  ["no speaker count", {}, { maxSpeakers: 7, gated: true }],
  ["a speaker count", { expected_speaker_count: 3 }, { maxSpeakers: 2, gated: true }],
]) {
  test(`a meeting on a note with ${label} starts live identification with its limit`, async (t) => {
    resetMeeting(t);
    invoke("save-deepgram-key", "A");
    useNoteSpeakerConfig(t, note);
    t.mock.method(liveSpeakerIdentifier, "isAvailable", () => true);
    const liveStart = t.mock.method(liveSpeakerIdentifier, "start", async () => false);

    const options = { provider: "deepgram-realtime", mode: "byok", noteId: 41 };
    assert.equal((await invoke("meeting-transcription-start", options)).success, true);
    const startOptions = liveStart.mock.calls[0].arguments[1];
    assert.deepEqual({ maxSpeakers: startOptions.maxSpeakers, gated: startOptions.gated }, limit);
  });
}

test("a retroactive identification reaches the renderer marked retroactive", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "A");
  useNoteSpeakerConfig(t, {});
  t.mock.method(liveSpeakerIdentifier, "isAvailable", () => true);
  t.mock.method(liveSpeakerIdentifier, "feedAudio", async () => {});
  t.mock.method(liveSpeakerIdentifier, "stop", async () => null);
  let onIdentified = null;
  t.mock.method(liveSpeakerIdentifier, "start", async (callback) => {
    onIdentified = callback;
    return true;
  });

  const options = { provider: "deepgram-realtime", mode: "byok", noteId: 41 };
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  // The first system chunk anchors identification times; nothing is sent before it.
  for (const streaming of meetingStreams()) streaming.sendAudio = () => true;
  eventHandlers.get("meeting-transcription-send")(
    { sender: editor },
    new Uint8Array(4800).buffer,
    "system"
  );
  notifications.length = 0;
  onIdentified({ speakerId: "speaker_1", startTime: 1, endTime: 4, retroactive: true });
  const identified = notifications.filter(
    ([, channel]) => channel === "meeting-speaker-identified"
  );
  assert.equal(identified.length, 1);
  assert.equal(identified[0][2].speakerId, "speaker_1");
  assert.equal(identified[0][2].retroactive, true);
  // Converted to wall-clock times like any other identification.
  assert.equal(identified[0][2].endTime - identified[0][2].startTime, 3000);
});

// Binding the attendee would rename the voice from its next window on.
test("a one-on-one voice a stored profile names keeps that name", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "A");
  useNoteSpeakerConfig(t, {
    participants: JSON.stringify([{ displayName: "Bob", email: "bob@example.com" }]),
  });
  target.databaseManager.upsertSpeakerProfile = () => ({ id: 7 });
  target._resolveMeetingSpeakerIndexBase = () => 0;
  t.after(() => delete target._resolveMeetingSpeakerIndexBase);
  t.mock.method(liveSpeakerIdentifier, "isAvailable", () => true);
  t.mock.method(liveSpeakerIdentifier, "feedAudio", async () => {});
  t.mock.method(liveSpeakerIdentifier, "stop", async () => null);
  t.mock.method(liveSpeakerIdentifier, "getSpeakerEmbedding", () => new Float32Array(4));
  const mapSpeaker = t.mock.method(liveSpeakerIdentifier, "mapSpeaker", () => true);
  let onIdentified = null;
  t.mock.method(liveSpeakerIdentifier, "start", async (callback) => {
    onIdentified = callback;
    return true;
  });

  const options = { provider: "deepgram-realtime", mode: "byok", noteId: 41 };
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  for (const streaming of meetingStreams()) streaming.sendAudio = () => true;
  eventHandlers.get("meeting-transcription-send")(
    { sender: editor },
    new Uint8Array(4800).buffer,
    "system"
  );
  notifications.length = 0;
  onIdentified({ speakerId: "speaker_0", displayName: "Robert", startTime: 1, endTime: 4 });
  const identified = notifications.filter(
    ([, channel]) => channel === "meeting-speaker-identified"
  );
  assert.equal(identified[0][2].displayName, "Robert");
  assert.equal(mapSpeaker.mock.callCount(), 0);
});

// The renderer stops applying retracts once a stop begins, so main hands each
// meeting's retracted mic rows to its diarization and starts the next one empty.
test("a mic row retracted during a meeting reaches that meeting's diarization only", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "A");
  const retracted = [];
  target._startOrSkipDiarization = (...args) => retracted.push(args[10]);
  t.after(() => delete target._startOrSkipDiarization);
  t.mock.method(MeetingEchoLeakDetector.prototype, "shouldSuppressMicSegment", () => ({
    suppress: false,
    hasBleedEvidence: true,
  }));
  const options = { provider: "deepgram-realtime", mode: "byok" };
  const text = "sounds good to me";

  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  const [mic, system] = meetingStreams();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const timestamp = Date.now();
  mic.onFinalTranscript(text, timestamp);
  // A bleed-flagged mic row commits only after the risky-mic holdback.
  t.mock.timers.tick(3000);
  system.onFinalTranscript(text, timestamp + 500);
  t.mock.timers.reset();
  assert.equal((await invoke("meeting-transcription-stop")).success, true);

  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  assert.equal((await invoke("meeting-transcription-stop")).success, true);

  assert.deepEqual(
    retracted.map((segments) =>
      segments.map((segment) => [segment.source, segment.text, segment.timestamp])
    ),
    [[["mic", text, timestamp]], []]
  );
});

test("a local decode retains its speaker through a later identification and meeting stop", async (t) => {
  resetMeeting(t);
  useNoteSpeakerConfig(t, {});
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(liveSpeakerIdentifier, "isAvailable", () => true);
  t.mock.method(liveSpeakerIdentifier, "feedAudio", async () => {});
  t.mock.method(liveSpeakerIdentifier, "stop", async () => null);
  let identify;
  t.mock.method(liveSpeakerIdentifier, "start", async (callback) => {
    identify = callback;
    return true;
  });

  const decode = deferred();
  let decoding = false;
  target.parakeetManager = {
    isModelDownloaded: () => true,
    transcribeLocalParakeet: () => {
      decoding = true;
      return decode.promise;
    },
  };
  let saved;
  target._startOrSkipDiarization = (_id, _pcm, _start, segments) => {
    saved = segments;
  };
  t.after(() => {
    delete target.parakeetManager;
    delete target._startOrSkipDiarization;
  });

  const started = await invoke("meeting-transcription-start", {
    provider: "local",
    localProvider: "nvidia",
    noteId: 41,
  });
  assert.equal(started.success, true);
  const capturedAt = Date.now();
  const audio = new Int16Array(24_000).fill(2000);
  eventHandlers.get("meeting-transcription-send")(
    { sender: editor },
    audio.buffer,
    "system",
    capturedAt
  );
  identify({ speakerId: "speaker_0", displayName: "Ana", startTime: 0, endTime: 1 });
  t.mock.timers.tick(5000);
  try {
    await new Promise(setImmediate);
    assert.equal(decoding, true);
    identify({ speakerId: "speaker_1", startTime: 125, endTime: 130 });
    const sent = notifications.findLast(([, channel]) => channel === "meeting-speaker-identified");
    assert.equal(sent[2].retainFromTime, capturedAt);
  } finally {
    decode.resolve({ success: true, text: "Delayed audio" });
  }
  assert.equal((await invoke("meeting-transcription-stop")).success, true);
  assert.equal(saved[0].text, "Delayed audio");
  assert.equal(saved[0].speaker, "speaker_0");
});

// The call is confirmed at 2 s of system audio, when the microphone's recording
// is dropped unless Shared mic needs it for the people in the room.
for (const { label, atStart, midCall, micChunks } of [
  { label: "on from the start", atStart: true, micChunks: 40 },
  { label: "off", atStart: false, micChunks: null },
  { label: "turned on mid-call", atStart: false, midCall: true, micChunks: 10 },
  { label: "turned off mid-call", atStart: true, midCall: false, micChunks: null },
]) {
  test(`Shared mic ${label} decides which microphone audio reaches diarization`, async (t) => {
    resetMeeting(t);
    invoke("save-deepgram-key", "A");
    useNoteSpeakerConfig(t, {});
    t.mock.method(liveSpeakerIdentifier, "isAvailable", () => false);
    const diarized = [];
    const stubs = {
      _setSessionSpeakerConfig: require(modulePath).prototype._setSessionSpeakerConfig,
      _applyLiveSpeakerLimit: () => {},
      _ensureLiveSpeakerIdentificationRunning: () => {},
      _setGatewayLiveSpeakerEnabled: () => {},
      _resolveMeetingSpeakerIndexBase: () => 0,
      diarizationManager: { isAvailable: () => true },
      windowManager: { controlPanelWindow: null },
      _startOrSkipDiarization: (...args) => diarized.push(args),
    };
    Object.assign(target, stubs);
    t.after(() => {
      for (const [, systemPath, , , , , , , , , , , , mic] of diarized) {
        for (const file of [systemPath, mic?.pcmPath]) if (file) fs.rmSync(file, { force: true });
      }
      for (const name of Object.keys(stubs)) delete target[name];
    });

    const chunk = new Int16Array(2400).fill(6000).buffer;
    const speak = (count) => {
      const now = Date.now();
      for (let i = 0; i < count; i++) {
        for (const source of ["system", "mic"]) {
          eventHandlers.get("meeting-transcription-send")(
            { sender: editor },
            chunk,
            source,
            now - (count - i) * 100
          );
        }
      }
    };
    const started = await invoke("meeting-transcription-start", {
      provider: "deepgram-realtime",
      mode: "byok",
      noteId: 41,
      sharedMic: atStart,
    });
    assert.equal(started.success, true);
    for (const stream of meetingStreams()) stream.sendAudio = () => true;
    speak(30);
    if (midCall !== undefined) {
      await invoke("meeting-set-session-speaker-config", {
        enabled: true,
        expectedCount: 2,
        countIsExplicit: false,
        sharedMic: midCall,
      });
    }
    speak(10);
    assert.equal((await invoke("meeting-transcription-stop")).success, true);

    const [, systemPath, , , , , , , source, , , , , mic] = diarized[0];
    assert.equal(source, "system");
    assert.equal(fs.statSync(systemPath).size, 40 * chunk.byteLength);
    assert.equal(mic ? fs.statSync(mic.pcmPath).size / chunk.byteLength : null, micChunks);
  });
}

// A press while connecting reaches main before the recording starts, or after it
// was cancelled, when no recording is left to clear it.
for (const { label, pushedBy, expected } of [
  {
    label: "a cancelled recording is dropped",
    pushedBy: "cancelled",
    expected: { enabled: true, expectedCount: 2, auto: true },
  },
  {
    label: "the connecting recording is kept",
    pushedBy: "next",
    expected: { enabled: true, expectedCount: 4, explicit: true, sharedMic: true },
  },
]) {
  test(`a speaker count and Shared mic set for ${label}`, async (t) => {
    resetMeeting(t);
    invoke("save-deepgram-key", "A");
    useNoteSpeakerConfig(t, {});
    t.mock.method(liveSpeakerIdentifier, "isAvailable", () => false);
    target._setSessionSpeakerConfig = require(modulePath).prototype._setSessionSpeakerConfig;
    target._applyLiveSpeakerLimit = () => {};
    t.after(() => {
      delete target._setSessionSpeakerConfig;
      delete target._applyLiveSpeakerLimit;
      delete target._meetingSpeakerConfigSessionId;
    });

    await invoke("meeting-set-session-speaker-config", {
      enabled: true,
      expectedCount: 4,
      countIsExplicit: true,
      sharedMic: true,
      sessionId: pushedBy,
    });
    const started = await invoke("meeting-transcription-start", {
      provider: "deepgram-realtime",
      mode: "byok",
      noteId: 41,
      sessionId: "next",
    });
    assert.equal(started.success, true);
    assert.deepEqual(target.activeMeetingSpeakerConfig, expected);
    assert.equal((await invoke("meeting-transcription-stop", "next")).success, true);
  });
}
