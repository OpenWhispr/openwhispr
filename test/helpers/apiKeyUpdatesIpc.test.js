const { createSessionOwners } = require("./harness/sessionOwners");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const { once } = require("node:events");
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
const sessionOwners = createSessionOwners();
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
let authGeneration = 1;
// The org's current verdict, as the policy manager would answer it: each
// change carries a newer revision, so a lookup answered earlier can't undo it.
const UNMANAGED_POLICY = { success: true, managed: false, accountId: "personal-account" };
let policyRevision = 0;
let workspacePolicy = { ...UNMANAGED_POLICY, authGeneration, revision: policyRevision };
const {
  normalizeDeviceValues,
  defaultDevicePolicy,
} = require("../../src/helpers/managedDevicePolicy");
let deviceSnapshot = normalizeDeviceValues({});
const deviceListeners = new Set();
function setDeviceValues(values) {
  deviceSnapshot = normalizeDeviceValues(values);
  for (const listener of deviceListeners) listener(deviceSnapshot);
}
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
    handle: (name, fn) =>
      handlers.set(
        name,
        sessionOwners.trusting(name, fn, () => "account")
      ),
    on: (name, fn) => eventHandlers.set(name, fn),
    removeHandler() {},
  },
  BrowserWindow: {
    getAllWindows: () => windows,
    fromWebContents: () => windows[1],
    fromId: (id) => windows.find((win) => win.id === id),
  },
  net: {
    // BYOK mints present the saved key; managed ones present the account session.
    fetch: async (url, init) =>
      sessionOwners.answer(url, init) ?? {
        ok: true,
        json: async () => {
          if (url.endsWith("/api/workspaces")) return { data: [] };
          const token = await fetchToken(init.headers.Authorization);
          return { token, clientSecret: token, clientSecrets: [token, token] };
        },
      },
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
    if (request === "./workspacePolicyManager")
      return {
        ...originalLoad.call(this, request, parent, isMain),
        createWorkspacePolicyManager: () => ({
          getPolicy: async () => workspacePolicy,
          heldPolicy: () => workspacePolicy,
        }),
      };
    if (request === "./tokenStore")
      return {
        get: () => "account",
        getState: () => ({ token: "account", generation: authGeneration }),
        subscribe: () => () => {},
      };
    if (request === "./accountScopeBinding")
      return {
        ...originalLoad.call(this, request, parent, isMain),
        read: () => null,
        resolveActiveAccountScope: ({ generation }) => ({
          accountId: "personal-account",
          authGeneration: generation,
        }),
      };
  }
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => {
  Module._load = originalLoad;
});

// Loaded after the electron stub above, and shared with ipcHandlers so tests can mock it.
const liveSpeakerIdentifier = require("../../src/helpers/liveSpeakerIdentifier");
const { i18nMain } = require("../../src/helpers/i18nMain");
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
  _remoteProductRetirement: new AbortController(),
  _remoteCalendarsReady: false,
  _remoteCalendarsStarted: false,
  managedDevicePolicy: {
    getSnapshot: () => deviceSnapshot,
    subscribe: (listener) => {
      deviceListeners.add(listener);
      return () => deviceListeners.delete(listener);
    },
  },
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
  managedMeetingPolicy: { isMeetingRecordingDisabled: () => false },
  _enterpriseAudioBinding: null,
  _enterpriseAudioScope: null,
  _enterpriseAudioScopeRevision: 0,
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
test.beforeEach(() => {
  setDeviceValues({});
  setWorkspacePolicy(UNMANAGED_POLICY);
});

test.before(async () => {
  const IPCHandlers = require(modulePath);
  target._agentStreamRequests = new (require("../../src/helpers/agentStreamRequestRegistry"))();
  target._stopRemoteProductWork = IPCHandlers.prototype._stopRemoteProductWork.bind(handlersThis);
  target._startRemoteProductWork = IPCHandlers.prototype._startRemoteProductWork.bind(handlersThis);
  target._retireDisallowedProductWork =
    IPCHandlers.prototype._retireDisallowedProductWork.bind(handlersThis);
  IPCHandlers.prototype.setupHandlers.call(handlersThis);
  await target.refreshEffectivePolicy();
});
const invoke = (channel, ...args) => handlers.get(channel)({ sender: editor }, ...args);

function revokeTranscription(restriction) {
  if (restriction === "local-only") setDeviceValues({ RequireSignIn: false });
  else {
    const policy = defaultDevicePolicy();
    policy.transcription.allowedByokProviders = ["openai"];
    setDeviceValues({ Policy: JSON.stringify(policy) });
  }
}

for (const restriction of ["local-only", "provider"]) {
  test(`native ${restriction} retirement closes realtime without committing buffered audio`, async (t) => {
    const { WebSocket, WebSocketServer } = require("ws");
    const Streaming = require("../../src/helpers/openaiRealtimeStreaming");
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const frames = [];
    const audio = deferred();
    const closed = deferred();
    t.after(() => {
      for (const client of server.clients) client.terminate();
      server.close();
    });
    server.on("connection", (socket) => {
      socket.on("close", () => closed.resolve());
      socket.on("message", (message) => {
        const frame = JSON.parse(message);
        frames.push(frame.type);
        if (frame.type === "session.update")
          socket.send(JSON.stringify({ type: "session.updated" }));
        if (frame.type === "input_audio_buffer.append") audio.resolve();
        if (frame.type === "input_audio_buffer.commit") socket.close();
      });
      socket.send(JSON.stringify({ type: "session.created" }));
    });
    const streaming = new Streaming();
    t.after(() => streaming.cleanup());
    await streaming.connect({
      model: "test-model",
      createSocket: () => new WebSocket(`ws://127.0.0.1:${server.address().port}`),
    });
    streaming.sendAudio(Buffer.alloc(960));
    await audio.promise;
    target._dictationStreaming = streaming;
    target._remoteStreamPolicies.set("_dictationStreaming", {
      channel: "dictation-realtime-start",
      args: [{ mode: "byok", provider: "tinfoil-realtime" }],
    });
    revokeTranscription(restriction);
    await closed.promise;
    assert.ok(frames.includes("input_audio_buffer.append"));
    assert.equal(frames.includes("input_audio_buffer.commit"), false);
  });

  test(`native ${restriction} retirement closes Gemini Live without ending the turn`, async (t) => {
    const { WebSocketServer } = require("ws");
    const { GeminiLiveStreaming } = require("../../src/helpers/geminiLiveStreaming");
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const received = [];
    const audio = deferred();
    const closed = deferred();
    t.after(() => server.close());
    server.on("connection", (socket) => {
      socket.on("close", () => closed.resolve());
      socket.on("message", (data) => {
        const message = JSON.parse(data);
        received.push(Object.keys(message.realtimeInput ?? message)[0]);
        if (message.setup) socket.send(JSON.stringify({ setupComplete: {} }));
        if (message.realtimeInput?.audio) audio.resolve();
        if (message.realtimeInput?.audioStreamEnd)
          socket.send(
            JSON.stringify({
              serverContent: { inputTranscription: { text: "revoked" }, generationComplete: true },
            })
          );
      });
    });
    const streaming = new GeminiLiveStreaming();
    t.after(() => streaming.cleanup());
    streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}`;
    const finals = [];
    streaming.onFinalTranscript = (text) => finals.push(text);
    await streaming.connect({ token: "saved-provider-key", mode: "byok" });
    streaming.sendAudio(Buffer.alloc(1600));
    await audio.promise;
    target.geminiStreaming = streaming;
    target._remoteStreamPolicies.set("geminiStreaming", {
      channel: "gemini-streaming-start",
      args: [{ mode: "byok" }],
    });
    revokeTranscription(restriction);
    await closed.promise;
    assert.deepEqual(received, ["setup", "audio"]);
    assert.deepEqual(finals, []);
  });

  test(`native ${restriction} retirement closes Corti without flushing`, async (t) => {
    const { WebSocketServer } = require("ws");
    const CortiStreaming = require("../../src/helpers/cortiStreaming");
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const received = [];
    const audio = deferred();
    const closed = deferred();
    t.after(() => server.close());
    server.on("connection", (socket) => {
      socket.on("close", () => closed.resolve());
      socket.on("message", (data, isBinary) => {
        if (isBinary) return audio.resolve();
        const { type } = JSON.parse(data);
        received.push(type);
        if (type === "config") socket.send(JSON.stringify({ type: "CONFIG_ACCEPTED" }));
        if (type === "flush") socket.send(JSON.stringify({ type: "flushed" }));
      });
    });
    const streaming = new CortiStreaming();
    t.after(() => streaming.cleanup());
    streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}`;
    const sessionEnds = [];
    streaming.onSessionEnd = (result) => sessionEnds.push(result);
    await streaming.connect({ token: "saved-provider-key", environment: "us", tenant: "base" });
    streaming.sendAudio(Buffer.alloc(1600));
    await audio.promise;
    target.cortiStreaming = streaming;
    target._remoteStreamPolicies.set("cortiStreaming", {
      channel: "corti-streaming-start",
      args: [{}],
    });
    revokeTranscription(restriction);
    await closed.promise;
    assert.deepEqual(received, ["config"]);
    assert.deepEqual(sessionEnds, []);
  });

  test(`native ${restriction} retirement tells the realtime dictation renderer and hides its preview`, async (t) => {
    const errors = [];
    const sender = {
      id: 1,
      send: (channel, message) => channel === "dictation-realtime-error" && errors.push(message),
    };
    let hidden = 0;
    target.windowManager = new Proxy(
      { hideTranscriptionPreview: () => hidden++ },
      { get: (value, property) => (property in value ? value[property] : anything()) }
    );
    t.after(() => {
      delete target.windowManager;
      return invoke("dictation-realtime-stop");
    });
    invoke("save-tinfoil-key", "saved-provider-key");
    const started = await handlers.get("dictation-realtime-start")(
      { sender },
      { mode: "byok", provider: "tinfoil-realtime", preview: true }
    );
    assert.equal(started.success, true);
    revokeTranscription(restriction);
    assert.equal(target._dictationStreaming, null);
    assert.deepEqual(errors, [i18nMain.t("common.policyTranscriptionRestricted")]);
    assert.equal(hidden, 1);
  });

  test(`native ${restriction} retirement still closes a dictation stream whose renderer is gone`, async (t) => {
    let destroyed = false;
    const sender = {
      id: 1,
      isDestroyed: () => destroyed,
      send() {
        if (destroyed) throw new TypeError("Object has been destroyed");
      },
    };
    t.after(() => invoke("dictation-realtime-stop"));
    invoke("save-tinfoil-key", "saved-provider-key");
    const started = await handlers.get("dictation-realtime-start")(
      { sender },
      { mode: "byok", provider: "tinfoil-realtime" }
    );
    assert.equal(started.success, true);
    const stream = target._dictationStreaming;
    destroyed = true;
    revokeTranscription(restriction);
    assert.equal(target._dictationStreaming, null);
    assert.equal(stream.disconnects, 1);
  });
}

test("local-only device policy refuses direct remote IPC despite saved keys and closes warm streams", async () => {
  invoke("save-assemblyai-key", "saved-provider-key");
  assert.equal((await invoke("assemblyai-streaming-warmup", { mode: "byok" })).success, true);
  const warmed = target.assemblyAiStreaming;
  const enterprise = new AbortController();
  const download = new AbortController();
  target.enterpriseStreamAborts.set("policy-probe", enterprise);
  target.activeUrlDownloads.set("policy-probe", download);
  setDeviceValues({ RequireSignIn: false });
  assert.equal(enterprise.signal.aborted, true);
  assert.equal(download.signal.aborted, true);
  target.enterpriseStreamAborts.delete("policy-probe");
  target.activeUrlDownloads.delete("policy-probe");
  assert.ok(warmed.disconnects > 0);
  assert.equal(target.assemblyAiStreaming, null);
  for (const channel of [
    "assemblyai-streaming-start",
    "cloud-health-check",
    "agent-web-search",
    "process-anthropic-reasoning",
    "process-enterprise-reasoning",
    "gcal-start-oauth",
    "proxy-tinfoil-transcription",
    "proxy-corti-transcription",
    "proxy-gemini-transcription",
    "proxy-xai-transcription",
    "proxy-mistral-transcription",
    "proxy-assemblyai-transcription",
    "proxy-elevenlabs-transcription",
  ]) {
    assert.equal((await invoke(channel, {})).code, "DEVICE_POLICY_BLOCKED", channel);
  }
  assert.equal(
    (await invoke("meeting-transcription-prepare", { provider: "deepgram-realtime", mode: "byok" }))
      .success,
    false
  );
  assert.equal(
    (await invoke("meeting-transcription-prepare", { provider: "local" })).success,
    true
  );
  const effective = await invoke("get-effective-policy");
  assert.equal(effective.localOnly, true);
  assert.deepEqual(effective.policy.transcription.allowedModes, ["local"]);
});

test("calendar background sync resumes after removing local-only device policy", (t) => {
  const originalGoogle = target.googleCalendarManager;
  const originalMicrosoft = target.microsoftCalendarManager;
  let starts = 0;
  let stops = 0;
  const manager = {
    start() {
      starts++;
    },
    stop() {
      stops++;
    },
  };
  target.googleCalendarManager = manager;
  target.microsoftCalendarManager = manager;
  t.after(() => {
    target.googleCalendarManager = originalGoogle;
    target.microsoftCalendarManager = originalMicrosoft;
    target._remoteCalendarsReady = false;
    target._remoteCalendarsStarted = false;
  });
  require(modulePath).prototype.startPolicyCalendars.call(handlersThis);
  assert.equal(starts, 2);
  setDeviceValues({ RequireSignIn: false });
  assert.equal(stops, 2);
  setDeviceValues({});
  assert.equal(starts, 4);
});

test("device backup restrictions stop backup-only uploads while note sharing preparation and team work remain allowed", async (t) => {
  withManagedApi(t);
  const policy = defaultDevicePolicy();
  policy.dataRetention.cloudBackupAllowed = false;
  policy.sharing.externalLinkSharing = "disabled";
  setDeviceValues({ Policy: JSON.stringify(policy) });
  const sent = [];
  t.mock.method(electron.net, "fetch", async (url) => {
    sent.push(url);
    return new Response(JSON.stringify({ data: {} }));
  });
  const request = (path, body, method = "POST") =>
    invoke(
      "cloud-api-request",
      {
        path,
        method,
        body,
        expectedAuthGeneration: 1,
      },
      { sharedContent: true }
    );
  assert.equal(
    (await request("/api/transcriptions/batch-create", { transcriptions: [{ text: "private" }] }))
      .code,
    "DEVICE_POLICY_BLOCKED"
  );
  assert.equal(
    (await request("/api/notes/note/share", { visibility: "link" }, "PATCH")).code,
    "DEVICE_POLICY_BLOCKED"
  );
  assert.equal(sent.length, 0);
  // A user may prepare a private cloud copy before choosing its audience.
  assert.equal(
    (
      await request("/api/notes/create", {
        client_note_id: "new-share",
        content: "share preparation",
      })
    ).success,
    true
  );
  assert.equal(
    (await request("/api/notes/update", { id: "private-note", content: "private" }, "PATCH"))
      .success,
    true
  );
  for (const id of ["shared-note", "team-note", "retracted-note"])
    assert.equal(
      (
        await request(
          "/api/notes/update",
          { id, content: "shared", ...(id === "retracted-note" ? { space_id: null } : {}) },
          "PATCH"
        )
      ).success,
      true,
      id
    );
  assert.equal(
    (await request("/api/notes/create", { space_id: "team", content: "team" })).success,
    true
  );
  assert.equal(
    (await request("/api/folders/update", { id: "team-folder", name: "team" }, "PATCH")).success,
    true
  );
  assert.equal(
    (await request("/api/notes/delete", { id: "private-note" }, "DELETE")).success,
    true
  );
  assert.equal(sent.length, 8);
});

test("a policy revocation reaches calendar OAuth before credentials can be saved", async (t) => {
  const previousManagers = [target.googleCalendarManager, target.microsoftCalendarManager];
  const previousRegistry = target._calendarAuthorizationRequests;
  t.after(() => {
    [target.googleCalendarManager, target.microsoftCalendarManager] = previousManagers;
    target._calendarAuthorizationRequests = previousRegistry;
  });
  for (const [channel, property] of [
    ["gcal-start-oauth", "googleCalendarManager"],
    ["mcal-start-oauth", "microsoftCalendarManager"],
  ]) {
    setDeviceValues({ RequireSignIn: true });
    const previous = target[property];
    const previousRegistry = target._calendarAuthorizationRequests;
    target._calendarAuthorizationRequests =
      new (require("../../src/helpers/agentStreamRequestRegistry"))();
    const entered = deferred(),
      finish = deferred();
    let oauthSignal,
      saved = false;
    target[property] = {
      stop() {},
      startOAuth: async ({ signal }) => {
        oauthSignal = signal;
        entered.resolve();
        await finish.promise;
        if (!signal.aborted) saved = true;
        return { success: true };
      },
    };
    const sender = { id: 1, once() {}, removeListener() {} };
    const pending = handlers.get(channel)({ sender }, "revoked-calendar");
    await entered.promise;
    const policy = defaultDevicePolicy();
    policy.minAppVersion = "99.0.0";
    setDeviceValues({ Policy: JSON.stringify(policy) });
    finish.resolve();
    const result = await pending;
    assert.equal(oauthSignal.aborted, true, channel);
    assert.equal(saved, false, channel);
    assert.equal(result.success, false, channel);
    target[property] = previous;
    target._calendarAuthorizationRequests = previousRegistry;
  }
});

test("backup revocation aborts a private upload while allowing an in-flight shared note update", async (t) => {
  withManagedApi(t);
  setDeviceValues({ RequireSignIn: true });
  const requests = new Map();
  t.mock.method(
    electron.net,
    "fetch",
    (url, init) =>
      new Promise((resolve, reject) => {
        requests.set(new URL(url).pathname, { signal: init.signal, resolve });
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      })
  );
  const upload = invoke("cloud-api-request", {
    path: "/api/transcriptions/batch-create",
    method: "POST",
    expectedAuthGeneration: 1,
    body: { transcriptions: [{ text: "private" }] },
  });
  const shared = invoke("cloud-api-request", {
    path: "/api/notes/update",
    method: "PATCH",
    expectedAuthGeneration: 1,
    body: { id: "shared-note", content: "shared" },
  });
  for (let turn = 0; turn < 100 && requests.size < 2; turn++) await new Promise(setImmediate);
  assert.equal(requests.size, 2);
  const policy = defaultDevicePolicy();
  policy.dataRetention.cloudBackupAllowed = false;
  setDeviceValues({ Policy: JSON.stringify(policy) });
  assert.equal(requests.get("/api/transcriptions/batch-create").signal.aborted, true);
  assert.equal(requests.get("/api/notes/update").signal.aborted, false);
  requests.get("/api/notes/update").resolve(new Response(JSON.stringify({ data: {} })));
  assert.equal((await upload).code, "DEVICE_POLICY_BLOCKED");
  assert.equal((await shared).success, true);
});

test("share token rotation uses server visibility and ignores renderer provenance", async (t) => {
  withManagedApi(t);
  const policy = defaultDevicePolicy();
  policy.sharing.externalLinkSharing = "domain_only";
  setDeviceValues({ Policy: JSON.stringify(policy) });
  const methods = [];
  let visibility = "link";
  const fetch = t.mock.method(electron.net, "fetch", async (_url, init) => {
    methods.push(init.method);
    return new Response(JSON.stringify({ share: { visibility } }));
  });
  const rotate = () =>
    invoke(
      "cloud-api-request",
      {
        path: "/api/notes/note/share/rotate-token",
        method: "POST",
        expectedAuthGeneration: 1,
      },
      { shareVisibility: "domain" }
    );
  assert.equal((await rotate()).code, "DEVICE_POLICY_BLOCKED");
  assert.deepEqual(methods, ["GET"]);
  visibility = "domain";
  assert.equal((await rotate()).success, true);
  assert.deepEqual(methods, ["GET", "GET", "POST"]);
  visibility = undefined;
  assert.equal((await rotate()).code, "DEVICE_POLICY_BLOCKED");
  assert.deepEqual(methods, ["GET", "GET", "POST", "GET"]);
  const entered = deferred(),
    finish = deferred();
  let signal;
  fetch.mock.mockImplementation(async (_url, init) => {
    methods.push(init.method);
    signal = init.signal;
    entered.resolve();
    await finish.promise;
    return new Response(JSON.stringify({ share: { visibility: "domain" } }));
  });
  const pending = rotate();
  await entered.promise;
  policy.sharing.externalLinkSharing = "disabled";
  setDeviceValues({ Policy: JSON.stringify(policy) });
  assert.equal(signal.aborted, true);
  finish.resolve();
  assert.equal((await pending).code, "DEVICE_POLICY_BLOCKED");
  assert.deepEqual(methods, ["GET", "GET", "POST", "GET", "GET"]);
});

test("an invalid trusted device policy blocks remote work", async () => {
  deviceSnapshot = {
    status: "invalid",
    managed: true,
    policy: null,
    code: "DEVICE_POLICY_INVALID",
  };
  for (const listener of deviceListeners) listener(deviceSnapshot);
  assert.equal(target.effectivePolicyManager.getCurrent().code, "DEVICE_POLICY_INVALID");
  assert.equal((await invoke("cloud-health-check")).code, "DEVICE_POLICY_BLOCKED");
});

// Managed starts mint from the account, which needs an API URL.
function withManagedApi(t) {
  const previous = process.env.OPENWHISPR_API_URL;
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  t.after(() => {
    if (previous === undefined) delete process.env.OPENWHISPR_API_URL;
    else process.env.OPENWHISPR_API_URL = previous;
  });
}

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

for (const [provider, property, saveChannel] of STREAMING.filter(([name]) => name !== "corti")) {
  test(`${provider}: a key save leaves a managed warm socket in place`, async (t) => {
    withManagedApi(t);
    target[property] = null;
    assert.deepEqual(await invoke(`${provider}-streaming-warmup`, { mode: "openwhispr" }), {
      success: true,
    });
    invoke(saveChannel, "B");
    const result = await invoke(`${provider}-streaming-start`, { mode: "openwhispr" });
    assert.equal(result.success, true);
    assert.equal(rodeWarm(provider, property, result), true);
  });
}

test("managed AssemblyAI and Deepgram dictation identify their purpose for start, warmup and refresh", async (t) => {
  withManagedApi(t);
  const requests = [];
  t.mock.method(electron.net, "fetch", async (url, init) => {
    assert.equal(init.headers["Content-Type"], "application/json");
    const purpose = init.body ? JSON.parse(init.body).purpose : undefined;
    requests.push({ url, purpose });
    const allowed = purpose === "dictation";
    return {
      ok: allowed,
      status: allowed ? 200 : 403,
      json: async () =>
        allowed
          ? { token: "dictation-token" }
          : { code: "AUDIO_PURPOSE_REQUIRED", error: "An audio purpose is required." },
    };
  });
  for (const [provider, property] of [
    ["assemblyai", "assemblyAiStreaming"],
    ["deepgram", "deepgramStreaming"],
  ]) {
    target[property] = null;
    assert.equal(
      (await invoke(`${provider}-streaming-warmup`, { mode: "openwhispr" })).success,
      true
    );
    target[property] = null;
    assert.equal(
      (await invoke(`${provider}-streaming-start`, { mode: "openwhispr" })).success,
      true
    );
  }
  assert.equal(await target.deepgramStreaming.tokenRefreshFn(), "dictation-token");
  assert.deepEqual(
    requests.map(({ url }) => new URL(url).pathname),
    [
      "/api/streaming-token",
      "/api/streaming-token",
      "/api/deepgram-streaming-token",
      "/api/deepgram-streaming-token",
      "/api/deepgram-streaming-token",
    ]
  );
  assert.ok(requests.every(({ purpose }) => purpose === "dictation"));
});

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

test("gemini: a warm socket never crosses between managed and BYOK", async (t) => {
  withManagedApi(t);
  target.geminiStreaming = null;
  invoke("save-gemini-key", "A");
  await invoke("gemini-streaming-warmup", { mode: "openwhispr" });
  let result = await invoke("gemini-streaming-start", { mode: "byok" });
  assert.equal(result.usedWarmConnection, false);
  assert.equal(target.geminiStreaming.token, "A");
  await invoke("gemini-streaming-stop");
  await invoke("gemini-streaming-warmup", { mode: "byok" });
  result = await invoke("gemini-streaming-start", { mode: "openwhispr" });
  assert.equal(result.usedWarmConnection, false);
  assert.equal(target.geminiStreaming.token, "token-Bearer account");
  await invoke("gemini-streaming-stop");
});

test("gemini: warmup only vouches for live-partial capability when the warm socket matches the requested language", async (t) => {
  withManagedApi(t);
  target.geminiStreaming = null;
  const originalFetch = electron.net.fetch;
  t.after(async () => {
    electron.net.fetch = originalFetch;
    await invoke("gemini-streaming-stop");
  });
  electron.net.fetch = async (url, init) => {
    if (url.endsWith("/api/gemini-live-token")) {
      const body = JSON.parse(init.body || "{}");
      const batched = body.language === "ru";
      return {
        ok: true,
        json: async () => ({
          token: `tok-${body.language || "auto"}`,
          websocketUrl: "wss://gateway.openwhispr.test/v1/live",
          supportsLivePartials: !batched,
        }),
      };
    }
    return originalFetch(url, init);
  };

  const enWarm = await invoke("gemini-streaming-warmup", { mode: "openwhispr", language: "en" });
  assert.equal(enWarm.success, true);
  assert.equal(enWarm.supportsLivePartials, true);

  const enRepeat = await invoke("gemini-streaming-warmup", { mode: "openwhispr", language: "en" });
  assert.equal(enRepeat.alreadyWarm, true);
  assert.equal(enRepeat.supportsLivePartials, true);

  const ruWarm = await invoke("gemini-streaming-warmup", { mode: "openwhispr", language: "ru" });
  assert.equal(ruWarm.alreadyWarm, true);
  assert.equal(ruWarm.supportsLivePartials, undefined);

  const ruStart = await invoke("gemini-streaming-start", { mode: "openwhispr", language: "ru" });
  assert.equal(ruStart.usedWarmConnection, false);
  assert.equal(ruStart.supportsLivePartials, false);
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

test("gemini: stopping during a cold token mint aborts the start immediately without dialing a socket", async (t) => {
  withManagedApi(t);
  target.geminiStreaming = null;
  const originalFetch = electron.net.fetch;
  const mintEntered = deferred();
  const mintGate = deferred();
  let connected = false;
  const originalConnect = FakeStreaming.prototype.connect;
  t.after(() => {
    electron.net.fetch = originalFetch;
    FakeStreaming.prototype.connect = originalConnect;
    mintGate.resolve();
  });
  FakeStreaming.prototype.connect = async function (options) {
    connected = true;
    return originalConnect.call(this, options);
  };
  electron.net.fetch = async (url, init) => {
    if (url.endsWith("/api/gemini-live-token")) {
      mintEntered.resolve();
      await mintGate.promise;
      return {
        ok: true,
        json: async () => ({
          token: "late-token",
          websocketUrl: "wss://gateway.openwhispr.test/v1/live",
        }),
      };
    }
    return originalFetch(url, init);
  };

  const starting = invoke("gemini-streaming-start", { mode: "openwhispr", language: "en" });
  await mintEntered.promise;
  await invoke("gemini-streaming-stop");
  const startRes = await starting;
  mintGate.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(startRes.success, false);
  assert.equal(startRes.code, "TRANSCRIPTION_CANCELLED");
  assert.equal(connected, false);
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

test("Sarvam mic-only warmup preserves the existing socket's policy owner", async (t) => {
  t.after(() => invoke("dictation-realtime-stop"));
  invoke("save-openai-key", "A");
  await invoke("dictation-realtime-warmup", { mode: "byok", provider: "openai-realtime" });
  const owner = target._remoteStreamPolicies.get("_dictationStreaming");
  assert.equal(owner.streaming, target._dictationStreaming);
  await invoke("dictation-realtime-warmup", { mode: "byok", provider: "sarvam" });
  assert.equal(target._remoteStreamPolicies.get("_dictationStreaming"), owner);
});

// Tinfoil reads the saved key whatever the transcription mode says.
for (const [provider, saveChannel, mode] of [
  ["openai-realtime", "save-openai-key", "byok"],
  ["tinfoil-realtime", "save-tinfoil-key", "byok"],
  ["tinfoil-realtime", "save-tinfoil-key", "openwhispr"],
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

test("openai-realtime: a key save leaves a managed warm connection in place", async (t) => {
  withManagedApi(t);
  t.after(() => invoke("dictation-realtime-stop"));
  const options = { mode: "openwhispr", provider: "openai-realtime" };
  target._dictationStreaming = null;
  assert.deepEqual(await invoke("dictation-realtime-warmup", options), { success: true });
  const warmed = target._dictationStreaming;
  invoke("save-openai-key", "B");
  assert.equal((await invoke("dictation-realtime-start", options)).success, true);
  assert.equal(target._dictationStreaming, warmed);
});

test("an unknown realtime provider still fails closed", async () => {
  const result = await invoke("dictation-realtime-warmup", { mode: "byok", provider: "unknown" });
  assert.equal(result.success, false);
  assert.match(result.error, /Unsupported realtime token provider/);
});

// provider, the saver of the key both meeting streams authenticate with, the mode,
// and the session token that key mints. Corti, Tinfoil and ElevenLabs read their
// saved credentials whatever the mode says.
const MEETING = [
  ["openai-realtime", "save-openai-key", "byok", (key) => key],
  ["assemblyai-realtime", "save-assemblyai-key", "byok", (key) => `token-${key}`],
  ["deepgram-realtime", "save-deepgram-key", "byok", (key) => key],
  ["corti-realtime", "save-corti-client-secret", "byok", (key) => `token-${key}`],
  ["tinfoil-realtime", "save-tinfoil-key", "byok", (key) => key],
  ["elevenlabs-realtime", "save-elevenlabs-key", "byok", (key) => key],
  ["corti-realtime", "save-corti-client-secret", "openwhispr", (key) => `token-${key}`],
  ["tinfoil-realtime", "save-tinfoil-key", "openwhispr", (key) => key],
  ["elevenlabs-realtime", "save-elevenlabs-key", "openwhispr", (key) => key],
];
const meetingStreams = () => [target._meetingMicStreaming, target._meetingSystemStreaming];
const assertMeetingStreams = ([mic, system]) => {
  assert.equal(target._meetingMicStreaming, mic);
  assert.equal(target._meetingSystemStreaming, system);
};
const setWorkspacePolicy = (snapshot) => {
  workspacePolicy = {
    ...snapshot,
    accountId: "personal-account",
    authGeneration,
    revision: ++policyRevision,
  };
  target.effectivePolicyManager.updateWorkspace(workspacePolicy);
};

test("a pending workspace decision applies new device denials selectively to main requests and sockets", (t) => {
  const previousWorkspace = workspacePolicy;
  const denied = new AbortController();
  const allowed = new AbortController();
  const blockedStream = new FakeStreaming();
  const allowedStream = new FakeStreaming();
  blockedStream.isConnected = true;
  allowedStream.isConnected = true;
  t.after(() => {
    target._productRequests.delete(denied);
    target._productRequests.delete(allowed);
    target.assemblyAiStreaming = null;
    target.deepgramStreaming = null;
    target._remoteStreamPolicies.delete("assemblyAiStreaming");
    target._remoteStreamPolicies.delete("deepgramStreaming");
    workspacePolicy = previousWorkspace;
    target.effectivePolicyManager.updateWorkspace(previousWorkspace);
  });
  target._productRequests.set(denied, {
    channel: "cloud-reason",
    args: [],
    accountId: "personal-account",
    remote: true,
  });
  target._productRequests.set(allowed, {
    channel: "cloud-transcribe",
    args: [],
    accountId: "personal-account",
    remote: true,
  });
  for (const [property, streaming, channel] of [
    ["assemblyAiStreaming", blockedStream, "assemblyai-streaming-start"],
    ["deepgramStreaming", allowedStream, "deepgram-streaming-start"],
  ]) {
    target[property] = streaming;
    target._remoteStreamPolicies.set(property, {
      channel,
      args: [{ mode: "byok" }],
      accountId: "personal-account",
    });
  }
  workspacePolicy = null;
  target.effectivePolicyManager.invalidate();
  assert.equal(denied.signal.aborted, false);
  assert.equal(allowed.signal.aborted, false);
  const policy = defaultDevicePolicy();
  policy.llm.allowedModes = ["local"];
  policy.transcription.allowedByokProviders = ["deepgram"];
  setDeviceValues({ Policy: JSON.stringify(policy) });
  assert.equal(target.effectivePolicyManager.getCurrent().status, "loading");
  assert.equal(denied.signal.aborted, true);
  assert.equal(allowed.signal.aborted, false);
  assert.equal(blockedStream.isConnected, false);
  assert.equal(target.assemblyAiStreaming, null);
  assert.equal(allowedStream.isConnected, true);
  assert.equal(target.deepgramStreaming, allowedStream);
});
const REVOKED_MEETINGS = {
  success: true,
  managed: true,
  policy: {
    ...defaultDevicePolicy(),
    features: {
      ...defaultDevicePolicy().features,
      meetingRecordingEnabled: false,
      audioUploadEnabled: true,
    },
  },
};

const resetMeeting = (t) => {
  t.after(() => {
    setWorkspacePolicy(UNMANAGED_POLICY);
    return invoke("meeting-transcription-stop");
  });
  target._meetingMicStreaming = null;
  target._meetingSystemStreaming = null;
};

const waitFor = async (predicate) => {
  for (let i = 0; i < 400 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(predicate(), "condition never held");
};
const recordMeetingAudit = (t) => {
  const audit = [];
  const previous = target.meetingAuditLog;
  target.meetingAuditLog = {
    recordingStarted: (entry) => audit.push(["started", entry]),
    recordingStopped: (entry) => audit.push(["stopped", entry]),
    recordingRefused: (entry) => audit.push(["refused", entry]),
  };
  t.after(() => {
    target.meetingAuditLog = previous;
  });
  return audit;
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

test("the device turning local-only during a cold handshake refuses the start", async (t) => {
  resetMeeting(t);
  t.after(() => setDeviceValues({}));
  invoke("save-openai-key", "test");
  const audit = recordMeetingAudit(t);
  const { gates, tracks } = gateMeetingConnects(t);
  const started = handlers.get("meeting-transcription-start")(
    { sender: progressSender().sender },
    { provider: "openai-realtime", mode: "byok", sessionId: "local-only", startSource: "manual" }
  );
  await waitFor(() => gates.length === 2);
  assert.equal(target._isRemoteMeetingStartInProgress(), true);
  setDeviceValues({ RequireSignIn: false });
  assert.equal(target.effectivePolicyManager.getCurrent().localOnly, true);
  for (const gate of gates) gate.resolve();
  const result = await started;
  assert.equal(result.success, false);
  assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
  assert.equal(target._meetingMicStreaming, null);
  assert.equal(target._meetingSystemStreaming, null);
  // A failed remote start leaves nothing that would later stop a local-model start.
  assert.equal(target._isRemoteMeetingStartInProgress(), false);
  assert.ok(tracks.every((stream) => !stream.isConnected));
  assert.deepEqual(
    audit.map(([kind, entry]) => [kind, entry.reason]),
    [["refused", "DEVICE_POLICY_BLOCKED"]]
  );
});

test("a policy refusal during a start's token mint keeps its own reason", async (t) => {
  resetMeeting(t);
  withManagedApi(t);
  t.after(() => {
    setDeviceValues({});
    fetchToken = mintToken;
  });
  const audit = recordMeetingAudit(t);
  const mint = deferred();
  let minted = 0;
  fetchToken = async (key) => {
    minted++;
    await mint.promise;
    return mintToken(key);
  };
  const started = handlers.get("meeting-transcription-start")(
    { sender: progressSender().sender },
    { provider: "openai-realtime", mode: "openwhispr", sessionId: "mint-refused" }
  );
  await waitFor(() => minted > 0);
  const policy = defaultDevicePolicy();
  policy.transcription.allowedModes = ["local"];
  setDeviceValues({ Policy: JSON.stringify(policy) });
  mint.resolve();
  const result = await started;
  assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
  assert.deepEqual(
    audit.map(([kind, entry]) => [kind, entry.reason]),
    [["refused", "DEVICE_POLICY_BLOCKED"]]
  );
});

test("the device turning local-only during a start's token request refuses the start", async (t) => {
  resetMeeting(t);
  withManagedApi(t);
  t.after(() => {
    setDeviceValues({});
    fetchToken = mintToken;
  });
  const audit = recordMeetingAudit(t);
  const mint = deferred();
  let minted = 0;
  // Retiring remote work aborts the request in flight, which net.fetch rejects.
  fetchToken = async () => {
    minted++;
    await mint.promise;
    throw new DOMException("This operation was aborted", "AbortError");
  };
  const started = handlers.get("meeting-transcription-start")(
    { sender: progressSender().sender },
    { provider: "openai-realtime", mode: "openwhispr", sessionId: "mint-local-only" }
  );
  await waitFor(() => minted > 0);
  setDeviceValues({ RequireSignIn: false });
  mint.resolve();
  const result = await started;
  assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
  assert.deepEqual(
    audit.map(([kind, entry]) => [kind, entry.reason]),
    [["refused", "DEVICE_POLICY_BLOCKED"]]
  );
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
  const audit = recordMeetingAudit(t);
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
  assert.deepEqual(audit, [], "nothing went live, so nothing is logged");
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

// Corti, Tinfoil and ElevenLabs never open a managed connection.
for (const [provider, saveChannel] of MEETING.filter(
  ([name]) => !["corti-realtime", "tinfoil-realtime", "elevenlabs-realtime"].includes(name)
)) {
  test(`${provider}: a key save leaves a managed prepared meeting in place`, async (t) => {
    withManagedApi(t);
    resetMeeting(t);
    const options = { provider, mode: "openwhispr" };
    assert.deepEqual(await invoke("meeting-transcription-prepare", options), { success: true });
    const prepared = meetingStreams();
    invoke(saveChannel, "B");
    assert.equal((await invoke("meeting-transcription-start", options)).success, true);
    assertMeetingStreams(prepared);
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

test("meeting policy revocation closes live streams and prevents a late warmup from opening sockets", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "A");
  const options = { provider: "deepgram-realtime", mode: "byok" };
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  const streams = meetingStreams();
  setWorkspacePolicy(REVOKED_MEETINGS);
  for (const stream of streams) assert.equal(stream.isConnected, false);
  assert.equal(target._audioFeaturePolicy.failure("upload"), null);
  await invoke("meeting-transcription-stop");
  setWorkspacePolicy(UNMANAGED_POLICY);

  const mintStarted = deferred();
  const minted = deferred();
  const previousFetch = fetchToken;
  fetchToken = async () => {
    mintStarted.resolve();
    return minted.promise;
  };
  t.after(() => {
    fetchToken = previousFetch;
  });
  invoke("save-assemblyai-key", "A");
  const preparing = invoke("meeting-transcription-prepare", {
    provider: "assemblyai-realtime",
    mode: "byok",
  });
  await mintStarted.promise;
  setWorkspacePolicy(REVOKED_MEETINGS);
  minted.resolve("late-token");
  const result = await preparing;
  assert.equal(result.success, false);
  assert.equal(result.code, "POLICY_MEETING_RECORDING_DISABLED");
  assert.ok(meetingStreams().every((stream) => !stream?.isConnected));
});

test("a completed policy stop preserves its result for only its renderer, session and auth generation", async (t) => {
  resetMeeting(t);
  const stopped = deferred();
  target._startOrSkipDiarization = (sessionId) => stopped.resolve(sessionId);
  t.after(() => {
    delete target._startOrSkipDiarization;
    authGeneration = 1;
  });
  invoke("save-deepgram-key", "A");
  const options = { provider: "deepgram-realtime", mode: "byok", sessionId: "policy-stopped" };
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  meetingStreams()[1].onFinalTranscript("Already recorded.", Date.now());
  setWorkspacePolicy(REVOKED_MEETINGS);
  const diarizationSessionId = await stopped.promise;
  await new Promise(setImmediate);

  assert.deepEqual(await invoke("meeting-transcription-stop", "other-session"), {
    success: false,
    reason: "stale-session",
  });
  assert.deepEqual(
    await handlers.get("meeting-transcription-stop")({ sender: {} }, options.sessionId),
    { success: false, reason: "stale-session" }
  );
  assert.deepEqual(await invoke("meeting-transcription-stop", options.sessionId), {
    success: true,
    transcript: "Already recorded.",
    diarizationSessionId,
  });

  authGeneration++;
  assert.deepEqual(await invoke("meeting-transcription-stop", options.sessionId), {
    success: false,
    reason: "stale-session",
  });
  setWorkspacePolicy(UNMANAGED_POLICY);
  assert.equal(
    (await invoke("meeting-transcription-start", { ...options, sessionId: "next-session" }))
      .success,
    true
  );
  assert.deepEqual(await invoke("meeting-transcription-stop", options.sessionId), {
    success: false,
    reason: "stale-session",
  });
  assert.ok(meetingStreams().every((stream) => stream.isConnected));
});

test("an in-flight policy stop rejects another renderer and an auth change before delivery", async (t) => {
  const finishStop = deferred();
  t.after(() => {
    finishStop.resolve();
    authGeneration = 1;
  });
  resetMeeting(t);
  t.mock.method(target.audioTapManager, "stop", () => finishStop.promise);
  invoke("save-deepgram-key", "A");
  const options = { provider: "deepgram-realtime", mode: "byok", sessionId: "pending-policy-stop" };
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  setWorkspacePolicy(REVOKED_MEETINGS);
  const foreign = handlers.get("meeting-transcription-stop")({ sender: {} }, options.sessionId);
  const pending = invoke("meeting-transcription-stop", options.sessionId);
  authGeneration++;
  const changed = invoke("meeting-transcription-stop", options.sessionId);
  finishStop.resolve();
  for (const result of await Promise.all([foreign, pending, changed])) {
    assert.deepEqual(result, { success: false, reason: "stale-session" });
  }
});

test("a sign-out or account switch during a meeting prepare leaves no warm connection behind", async (t) => {
  const IPCHandlers = require(modulePath);
  const accountScopeBinding = require("../../src/helpers/accountScopeBinding");
  for (const method of ["read", "persist", "clear"])
    t.mock.method(accountScopeBinding, method, () => null);
  const previousFetch = fetchToken;
  t.after(() => {
    fetchToken = previousFetch;
  });

  for (const leave of [
    () =>
      IPCHandlers.prototype._handleAuthTokenChange.call(handlersThis, {
        token: null,
        generation: authGeneration,
      }),
    async () => {
      // A switch leaves a real account; a guest signing in keeps its work.
      target.databaseManager = {
        activeAccountId: "personal-account",
        setActiveAccountId() {},
        claimSignedOutLocalRows() {},
        claimLegacyRowsOfOnlyAccount() {},
        ensureAccountDefaultFolders() {},
      };
      await handlers.get("set-active-account-scope")({}, "another-account", authGeneration);
      delete target.databaseManager;
    },
  ]) {
    resetMeeting(t);
    setWorkspacePolicy(UNMANAGED_POLICY);
    const mintStarted = deferred();
    const minted = deferred();
    fetchToken = async () => {
      mintStarted.resolve();
      return minted.promise;
    };
    invoke("save-assemblyai-key", "A");
    const preparing = invoke("meeting-transcription-prepare", {
      provider: "assemblyai-realtime",
      mode: "byok",
    });
    await mintStarted.promise;
    await leave();
    minted.resolve("token-for-the-previous-account");

    const result = await preparing;
    assert.equal(result.code, "AUDIO_OPERATION_CANCELLED");
    assert.ok(meetingStreams().every((stream) => !stream?.isConnected));
  }
});

test("valid inference restrictions retire active provider streams without disabling independent remote features", async () => {
  invoke("save-assemblyai-key", "saved-provider-key");
  assert.equal((await invoke("assemblyai-streaming-start", { mode: "byok" })).success, true);
  const streaming = target.assemblyAiStreaming;
  const policy = defaultDevicePolicy();
  policy.transcription.allowedModes = ["local"];
  policy.llm.allowedModes = ["local"];
  setDeviceValues({ Policy: JSON.stringify(policy) });
  assert.ok(streaming.disconnects > 0);
  assert.equal(target.assemblyAiStreaming, null);
  const current = target.effectivePolicyManager.getCurrent();
  assert.equal(current.success, true);
  assert.equal(current.localOnly, false);
  assert.equal(current.policy.features.webSearchEnabled, true);
  assert.equal(current.policy.features.connectorsEnabled, true);
  assert.equal(current.policy.dataRetention.cloudBackupAllowed, true);
  // Read from the registered handlers, so a provider added without its policy rule fails here.
  const proxyChannels = [...handlers.keys()].filter((channel) =>
    /^proxy-.+-transcription$/.test(channel)
  );
  assert.ok(proxyChannels.includes("proxy-elevenlabs-transcription"));
  assert.ok(proxyChannels.includes("proxy-assemblyai-transcription"));
  assert.ok(proxyChannels.includes("proxy-zoom-scribe-transcription"));
  for (const channel of proxyChannels)
    assert.equal((await invoke(channel, {})).code, "DEVICE_POLICY_BLOCKED", channel);
  for (const path of [
    "/api/reason",
    "/api/transcribe",
    "/api/agent/stream",
    "/api/agent/screen-context",
    "/api/stt/orukeet/session",
  ])
    assert.equal(
      (
        await invoke("cloud-api-request", {
          path,
          method: "POST",
          expectedAuthGeneration: 1,
          body: { text: "private" },
        })
      ).code,
      "DEVICE_POLICY_BLOCKED"
    );
  const messages = [];
  const sender = {
    id: 1,
    isDestroyed: () => false,
    send: (...args) => messages.push(args),
    once() {},
    removeListener() {},
  };
  await eventHandlers.get("cloud-agent-stream-start")({ sender }, "blocked-agent", [
    { role: "user", content: "private" },
  ]);
  assert.equal(messages[0][0], "cloud-agent-stream-error");
  assert.equal(messages[0][1].code, "DEVICE_POLICY_BLOCKED");
});

// A token rotation leaves the verdict loading, and with a device policy the
// verdict on its way is managed: work it allowed must still finish.
test("a token rotation on a managed device lets a request already in flight finish", async (t) => {
  withManagedApi(t);
  t.after(() => {
    authGeneration = 1;
  });
  setDeviceValues({ RequireSignIn: true });
  const sent = deferred();
  const answer = deferred();
  t.mock.method(electron.net, "fetch", () => {
    sent.resolve();
    return answer.promise;
  });
  const pending = invoke("cloud-health-check");
  await sent.promise;
  authGeneration++;
  assert.equal(target.effectivePolicyManager.getCurrent().status, "loading");
  assert.equal(target.effectivePolicyManager.getCurrent().managed, true);
  answer.resolve({ ok: true, status: 200 });
  assert.deepEqual(await pending, { ok: true, status: 200 });
});

test("a token rotation on a managed device doesn't cut off an agent answer", async (t) => {
  withManagedApi(t);
  t.after(() => {
    authGeneration = 1;
  });
  setDeviceValues({ RequireSignIn: true });
  const sent = deferred();
  let body;
  t.mock.method(electron.net, "fetch", async () => {
    sent.resolve();
    return new Response(
      new ReadableStream({
        start(controller) {
          body = controller;
        },
      })
    );
  });
  const messages = [];
  const sender = {
    id: 1,
    isDestroyed: () => false,
    send: (channel) => messages.push(channel),
    once() {},
    removeListener() {},
  };
  const streaming = eventHandlers.get("cloud-agent-stream-start")({ sender }, "rotating-agent", [
    { role: "user", content: "hello" },
  ]);
  await sent.promise;
  authGeneration++;
  body.enqueue(new TextEncoder().encode('{"type":"text","text":"answer"}\n'));
  body.close();
  await streaming;
  assert.deepEqual(messages, ["cloud-agent-stream-chunk", "cloud-agent-stream-end"]);
});

test("a local prepare cannot replace the policy identity of an active remote meeting", async (t) => {
  resetMeeting(t);
  invoke("save-deepgram-key", "saved-provider-key");
  assert.equal(
    (await invoke("meeting-transcription-start", { provider: "deepgram-realtime", mode: "byok" }))
      .success,
    true
  );
  const streams = meetingStreams();
  assert.equal(
    (await invoke("meeting-transcription-prepare", { provider: "local" })).success,
    true
  );
  const policy = defaultDevicePolicy();
  policy.transcription.allowedModes = ["local"];
  setDeviceValues({ Policy: JSON.stringify(policy) });
  await new Promise(setImmediate);
  assert.ok(streams.every((stream) => !stream.isConnected));
});

// The end-of-stream frame makes the server finalize what it holds; it answers
// with that final the way the provider does.
for (const [provider, saveChannel, clientModule, endFrame, finalFrames] of [
  [
    "assemblyai-realtime",
    "save-assemblyai-key",
    "assemblyAiStreaming",
    "Terminate",
    [
      { type: "Turn", transcript: "revoked audio", end_of_turn: true, turn_is_formatted: true },
      { type: "Termination" },
    ],
  ],
  [
    "deepgram-realtime",
    "save-deepgram-key",
    "deepgramStreaming",
    "CloseStream",
    [
      {
        type: "Results",
        is_final: true,
        channel: { alternatives: [{ transcript: "revoked audio" }] },
      },
    ],
  ],
]) {
  for (const restriction of ["local-only", "provider"]) {
    test(`${restriction} revocation closes a real ${provider} meeting without finalizing its audio`, async (t) => {
      const { WebSocketServer } = require("ws");
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(server, "listening");
      t.after(() => server.close());
      const received = [];
      const audio = deferred();
      const closed = deferred();
      let open = 0;
      server.on("connection", (socket) => {
        open++;
        socket.on("close", () => --open === 0 && closed.resolve());
        socket.on("message", (data, isBinary) => {
          if (isBinary) return audio.resolve();
          const { type } = JSON.parse(data);
          received.push(type);
          if (type !== endFrame) return;
          for (const frame of finalFrames) socket.send(JSON.stringify(frame));
          socket.close();
        });
        if (provider === "assemblyai-realtime")
          socket.send(JSON.stringify({ type: "Begin", id: "session" }));
      });
      const clients = require(meetingProvidersPath).STREAMING_CLIENT_BY_PROVIDER;
      const original = clients[provider];
      clients[provider] = class extends require(`../../src/helpers/${clientModule}`) {
        buildWebSocketUrl() {
          return `ws://127.0.0.1:${server.address().port}`;
        }
      };
      t.after(() => (clients[provider] = original));
      resetMeeting(t);
      invoke(saveChannel, "saved-provider-key");
      assert.equal(
        (await invoke("meeting-transcription-start", { provider, mode: "byok" })).success,
        true
      );
      const notified = notifications.length;
      target._meetingMicStreaming.sendAudio(Buffer.alloc(9600));
      await audio.promise;
      revokeTranscription(restriction);
      await closed.promise;
      assert.equal(received.includes(endFrame), false);
      assert.deepEqual(
        notifications
          .slice(notified)
          .filter(
            ([, channel, segment]) => channel === "meeting-transcription-segment" && segment.text
          ),
        []
      );
    });
  }
}

test("valid local-only policy refreshes retain permitted local work", () => {
  setDeviceValues({ RequireSignIn: false });
  const local = new AbortController();
  const remote = new AbortController();
  target._productRequests.set(local, { channel: "transcribe-audio-file", args: [], remote: false });
  target._productRequests.set(remote, { channel: "cloud-transcribe", args: [], remote: true });
  const policy = defaultDevicePolicy();
  policy.dataRetention.audioRetentionMaxDays = 7;
  setDeviceValues({ RequireSignIn: false, Policy: JSON.stringify(policy) });
  assert.equal(local.signal.aborted, false);
  assert.equal(remote.signal.aborted, true);
  target._productRequests.delete(local);
  target._productRequests.delete(remote);
});

for (const [provider, property] of [
  ["AssemblyAI", "assemblyAiStreaming"],
  ["Deepgram", "deepgramStreaming"],
  ["Corti", "cortiStreaming"],
]) {
  for (const restriction of ["mode", "local-only"]) {
    test(`policy retirement closes real warm ${provider} clients under ${restriction}`, (t) => {
      const Streaming = require(`../../src/helpers/${property}`);
      const streaming = new Streaming();
      const close = t.mock.fn();
      streaming.warmConnection = { readyState: 1, close, ping() {}, send() {} };
      streaming.warmConnectionReady = true;
      streaming.warmConnectionOptions = { mode: "byok" };
      streaming.cacheToken?.("test-token");
      streaming.startKeepAlive();
      streaming.scheduleRewarm?.();
      streaming.scheduleProactiveRefresh?.();
      t.after(() => {
        if (streaming.cleanupAll) streaming.cleanupAll();
        else streaming.cleanupWarmConnection();
      });
      target[property] = streaming;
      target._remoteStreamPolicies.set(property, {
        channel: `${provider.toLowerCase()}-streaming-warmup`,
        args: [{ mode: "byok" }],
      });
      const policy = defaultDevicePolicy();
      policy.transcription.allowedModes = ["local"];
      setDeviceValues({
        Policy: JSON.stringify(policy),
        ...(restriction === "local-only" ? { RequireSignIn: false } : {}),
      });
      assert.equal(target[property], null);
      assert.equal(close.mock.callCount(), 1);
      assert.equal(streaming.warmConnection, null);
      assert.equal(streaming.keepAliveInterval, null);
      assert.equal(streaming.rewarmTimer ?? null, null);
      assert.equal(streaming.proactiveRefreshTimer ?? null, null);
    });
  }
}

test("provider connection revocation aborts its probe and prevents fallback transmission", async (t) => {
  const requests = [];
  const probe = async (url, init) => {
    requests.push({ url, signal: init.signal });
    setDeviceValues({ RequireSignIn: false });
    return Response.json({}, { status: 404 });
  };
  t.mock.method(globalThis, "fetch", probe);
  t.mock.method(electron.net, "fetch", probe);
  const result = await invoke("test-provider-connection", {
    scope: "transcription",
    provider: "custom",
    baseUrl: "https://revoked-speech.example.test",
    apiKey: "saved-key",
  });
  assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, true);
});

// #3029: main writes each meeting start, stop and refusal to the local audit log.
test("meeting starts, stops and refusals reach the audit log with their source and reason", async (t) => {
  resetMeeting(t);
  const audit = [];
  target.meetingAuditLog = {
    recordingStarted: (entry) => audit.push(["started", entry]),
    recordingStopped: (entry) => audit.push(["stopped", entry]),
    recordingRefused: (entry) => audit.push(["refused", entry]),
  };
  t.after(() => {
    delete target.meetingAuditLog;
  });
  invoke("save-deepgram-key", "A");
  const options = {
    provider: "deepgram-realtime",
    mode: "byok",
    noteId: 12,
    startSource: "record-button",
  };

  const start = (sessionId) => invoke("meeting-transcription-start", { ...options, sessionId });
  assert.equal((await start("audit-1")).success, true);
  await invoke("meeting-transcription-stop", "audit-1", "auto-end");
  assert.equal((await start("audit-1b")).success, true);
  await invoke("meeting-transcription-stop", "audit-1b", "app-quit");
  assert.equal((await start("audit-1c")).success, true);
  await invoke("meeting-transcription-stop", "audit-1c", "window-lost");
  assert.equal((await start("audit-1d")).success, true);
  target._stopMeetingForPolicy("accountChanged");
  await invoke("meeting-transcription-stop", "audit-1d");
  assert.equal((await start("audit-1e")).success, true);
  target._stopMeetingForPolicy("workspaceChanged");
  await invoke("meeting-transcription-stop", "audit-1e");
  assert.equal((await start("audit-2")).success, true);
  setWorkspacePolicy(REVOKED_MEETINGS);
  await invoke("meeting-transcription-stop", "audit-2");
  assert.equal((await start("audit-3")).code, "POLICY_MEETING_RECORDING_DISABLED");
  await invoke("start-manual-meeting");
  await invoke("meeting-recording-refused", {
    noteId: 3,
    startSource: "new-note",
    reason: "policyRestricted",
  });

  const disabled = "POLICY_MEETING_RECORDING_DISABLED";
  assert.deepEqual(audit, [
    ["started", { sessionId: "audit-1", noteId: 12, trigger: "record-button" }],
    ["stopped", { sessionId: "audit-1", reason: "auto-end" }],
    ["started", { sessionId: "audit-1b", noteId: 12, trigger: "record-button" }],
    ["stopped", { sessionId: "audit-1b", reason: null }],
    ["started", { sessionId: "audit-1c", noteId: 12, trigger: "record-button" }],
    ["stopped", { sessionId: "audit-1c", reason: null }],
    ["started", { sessionId: "audit-1d", noteId: 12, trigger: "record-button" }],
    ["stopped", { sessionId: "audit-1d", reason: "account-change" }],
    ["started", { sessionId: "audit-1e", noteId: 12, trigger: "record-button" }],
    ["stopped", { sessionId: "audit-1e", reason: "account-change" }],
    ["started", { sessionId: "audit-2", noteId: 12, trigger: "record-button" }],
    ["stopped", { sessionId: "audit-2", reason: "policy" }],
    ["refused", { noteId: 12, trigger: "record-button", reason: disabled }],
    ["refused", { noteId: undefined, trigger: "pill", reason: disabled }],
    ["refused", { noteId: 3, trigger: "new-note", reason: "policyRestricted" }],
  ]);
});

// #3029: a start main refuses for a provider the policy doesn't allow is a
// policy block too, so it reaches the audit log with its code.
test("a meeting start the policy blocks for its provider reaches the audit log", async (t) => {
  resetMeeting(t);
  const audit = [];
  target.meetingAuditLog = {
    recordingStarted: (entry) => audit.push(["started", entry]),
    recordingStopped: (entry) => audit.push(["stopped", entry]),
    recordingRefused: (entry) => audit.push(["refused", entry]),
  };
  t.after(() => {
    delete target.meetingAuditLog;
  });
  invoke("save-deepgram-key", "A");
  const policy = defaultDevicePolicy();
  policy.transcription.allowedByokProviders = ["openai"];
  setWorkspacePolicy({ success: true, managed: true, policy });

  const result = await invoke("meeting-transcription-start", {
    provider: "deepgram-realtime",
    mode: "byok",
    noteId: 5,
    startSource: "hotkey",
    sessionId: "audit-blocked",
  });

  assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
  assert.deepEqual(audit, [
    ["refused", { noteId: 5, trigger: "hotkey", reason: "DEVICE_POLICY_BLOCKED" }],
  ]);
});

test("a calendar guest revokes the admitted recording and the backend refuses a direct restart", async (t) => {
  resetMeeting(t);
  const invite = { attendees: '[{"email":"member@internal.test"}]', attendees_count: 1 };
  const policy = defaultDevicePolicy();
  policy.meetings = { externalAttendees: "blocked", internalDomains: ["internal.test"] };
  setWorkspacePolicy({ success: true, managed: true, policy });
  // Only note/event lookups are real inputs to this policy. Other meeting
  // setup calls use the same stand-ins as the provider lifecycle tests.
  target.databaseManager = new Proxy(
    {
      getNote: () => ({ calendar_event_id: "invite" }),
      getCalendarEventById: () => invite,
    },
    { get: (value, property) => (property in value ? value[property] : anything()) }
  );
  const notices = [];
  editor.send = (channel, payload) => notices.push([channel, payload]);
  t.after(() => {
    delete target.databaseManager;
    delete editor.send;
  });
  invoke("save-deepgram-key", "A");
  const options = {
    provider: "deepgram-realtime",
    mode: "byok",
    sessionId: "guest-check",
    noteId: 37,
  };
  assert.deepEqual(await invoke("check-meeting-recording-start", options), { success: true });
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  const streams = meetingStreams();
  invite.attendees = '[{"email":"guest@other.test"}]';
  target._meetingAdmission.recheck();
  target._meetingAdmission.recheck();
  assert.ok(streams.every((stream) => !stream.isConnected));
  assert.deepEqual(
    notices.filter(([channel]) => channel === "meeting-recording-admission-revoked"),
    [
      [
        "meeting-recording-admission-revoked",
        { sessionId: "guest-check", code: "POLICY_EXTERNAL_ATTENDEES" },
      ],
    ]
  );
  await invoke("meeting-transcription-stop", options.sessionId, "policy");
  assert.equal(
    (await invoke("check-meeting-recording-start", options)).code,
    "POLICY_EXTERNAL_ATTENDEES"
  );
  assert.equal((await invoke("meeting-transcription-start", options)).success, false);
});

test("an in-person confirmation surfaces the control panel before asking", async (t) => {
  const policy = defaultDevicePolicy();
  policy.meetings = { externalAttendees: "blocked", internalDomains: ["internal.test"] };
  setWorkspacePolicy({ success: true, managed: true, policy });
  const calls = [];
  target.databaseManager = { getNote: () => ({ calendar_event_id: null }) };
  // The meeting hotkey leaves the panel behind the call it was pressed in.
  target.windowManager = {
    controlPanelWindow: windows[1],
    showControlPanel: (options) => calls.push(["panel", options]),
  };
  electron.dialog.showMessageBox = async (parent) => {
    calls.push(["sheet", parent.id]);
    return { response: 1 };
  };
  t.after(() => {
    delete target.databaseManager;
    delete target.windowManager;
    delete electron.dialog.showMessageBox;
  });
  assert.equal(
    (await invoke("check-meeting-recording-start", { sessionId: "in-person", noteId: 41 })).code,
    "AUDIO_OPERATION_CANCELLED"
  );
  assert.deepEqual(calls, [
    ["panel", undefined],
    ["sheet", 2],
  ]);
});

test("the in-person question answers yes, and says continue when a notice follows", async (t) => {
  const policy = defaultDevicePolicy();
  target.databaseManager = { getNote: () => ({ calendar_event_id: null }) };
  target.windowManager = { controlPanelWindow: windows[1], showControlPanel() {} };
  const dialogs = [];
  electron.dialog.showMessageBox = async (_parent, dialog) => {
    dialogs.push(dialog);
    return { response: 1 };
  };
  t.after(() => {
    delete target.databaseManager;
    delete target.windowManager;
    delete electron.dialog.showMessageBox;
  });
  for (const participantNotification of ["off", "required"]) {
    policy.meetings = { externalAttendees: "blocked", participantNotification };
    setWorkspacePolicy({ success: true, managed: true, policy });
    await invoke("check-meeting-recording-start", {
      sessionId: participantNotification,
      noteId: 41,
    });
  }
  assert.deepEqual(
    dialogs.map(({ buttons, noLink }) => [buttons[0], noLink]),
    [
      [i18nMain.t("notes.meeting.internalAttendeesConfirm"), true],
      [i18nMain.t("notes.meeting.internalAttendeesContinue"), true],
    ]
  );
});

test("in-app participant notice keeps the gate closed until automatic post or member confirmation, and only main supplies audit proof", async (t) => {
  resetMeeting(t);
  const policy = defaultDevicePolicy();
  policy.meetings = { participantNotification: "required" };
  setWorkspacePolicy({ success: true, managed: true, policy });
  invoke("save-deepgram-key", "A");
  const options = {
    provider: "deepgram-realtime",
    mode: "byok",
    sessionId: "manual-notice",
    noteId: 23,
  };
  const started = [];
  const prompts = [];
  const answers = ["cancel", "retry", "confirm"];
  const autoAttempts = [];
  const originalWindowManager = target.windowManager;
  const originalNotifier = target._meetingParticipantNotifier;
  target.windowManager = { controlPanelWindow: windows[1], showControlPanel() {} };
  target._meetingParticipantNotifier = {
    attemptAutomaticNotice: async ({ noticeText }) => {
      autoAttempts.push(noticeText);
      return { status: "fallback", reason: "no_active_meeting", client: "zoom" };
    },
  };
  editor.send = (channel, payload) => {
    if (channel === "meeting-participant-notice-prompt") {
      assert.equal(target._meetingAdmission.checkStart(editor, options).success, false);
      prompts.push(payload);
      const action = answers.shift();
      queueMicrotask(() => {
        eventHandlers.get("answer-meeting-participant-notice")(
          { sender: editor },
          { sessionId: payload.sessionId, action }
        );
      });
    }
  };
  target.meetingAuditLog = {
    recordingStarted: (entry) => started.push(entry),
    recordingStopped() {},
    recordingRefused() {},
  };
  t.after(() => {
    target.windowManager = originalWindowManager;
    target._meetingParticipantNotifier = originalNotifier;
    delete editor.send;
    delete target.meetingAuditLog;
  });
  assert.equal(
    (await invoke("check-meeting-recording-start", options)).code,
    "AUDIO_OPERATION_CANCELLED"
  );
  assert.equal(
    (
      await invoke("meeting-transcription-start", {
        ...options,
        notificationMethod: "told-by-member",
      })
    ).code,
    "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED"
  );
  assert.deepEqual(started, []);
  assert.deepEqual(await invoke("check-meeting-recording-start", options), {
    success: true,
    notificationMethod: "told-by-member",
  });
  assert.equal((await invoke("meeting-transcription-start", options)).success, true);
  assert.deepEqual(started, [
    {
      sessionId: options.sessionId,
      noteId: 23,
      trigger: undefined,
      notificationMethod: "told-by-member",
    },
  ]);
  const notice = i18nMain.t("notes.meeting.participantNotice");
  assert.equal(prompts.length, 3);
  assert.ok(
    prompts.every((prompt) => prompt.notice === notice && prompt.reason === "no_active_meeting")
  );
  assert.deepEqual(autoAttempts, [notice, notice, notice]);
  await invoke("meeting-transcription-stop", options.sessionId);

  // Automatic chat post admits directly without prompting and audits posted-by-openwhispr.
  const autoEvents = [];
  editor.send = (channel, payload) => autoEvents.push([channel, payload]);
  target._meetingParticipantNotifier = {
    attemptAutomaticNotice: async () => ({ status: "posted", client: "zoom" }),
  };
  const autoOptions = { ...options, sessionId: "auto-notice", noteId: 24 };
  assert.deepEqual(await invoke("check-meeting-recording-start", autoOptions), {
    success: true,
    notificationMethod: "posted-by-openwhispr",
  });
  assert.equal((await invoke("meeting-transcription-start", autoOptions)).success, true);
  assert.deepEqual(started.at(-1), {
    sessionId: autoOptions.sessionId,
    noteId: 24,
    trigger: undefined,
    notificationMethod: "posted-by-openwhispr",
  });
  assert.ok(
    autoEvents.some(
      ([channel, payload]) =>
        channel === "meeting-participant-notice-posted" &&
        payload.sessionId === "auto-notice" &&
        payload.client === "zoom"
    )
  );
  await invoke("meeting-transcription-stop", autoOptions.sessionId);
});

test("meeting-transcription-send drops audio without an admitted start and main-revoked starts audit refusals", async (t) => {
  resetMeeting(t);
  const policy = defaultDevicePolicy();
  policy.meetings = { participantNotification: "required" };
  setWorkspacePolicy({ success: true, managed: true, policy });
  invoke("save-deepgram-key", "A");
  const refused = [];
  target.meetingAuditLog = {
    recordingStarted() {},
    recordingStopped() {},
    recordingRefused: (entry) => refused.push(entry),
  };
  t.after(() => {
    delete target.meetingAuditLog;
  });

  // Pre-warming streaming without meeting-transcription-start cannot forward audio.
  await invoke("meeting-transcription-prepare", {
    provider: "deepgram-realtime",
    mode: "byok",
  });
  const sentChunks = [];
  for (const streaming of meetingStreams()) {
    streaming.sendAudio = (buf) => {
      sentChunks.push(buf);
      return true;
    };
  }
  eventHandlers.get("meeting-transcription-send")(
    { sender: editor },
    new Uint8Array(4800).buffer,
    "mic"
  );
  assert.deepEqual(sentChunks, [], "unadmitted prepared streams must drop audio");

  // Pending start revoked when participantNotification flips on writes a refusal audit entry.
  policy.meetings = { participantNotification: "off" };
  setWorkspacePolicy({ success: true, managed: true, policy });
  const pending = { sessionId: "revoked-pending", noteId: 91 };
  assert.equal((await invoke("check-meeting-recording-start", pending)).success, true);
  policy.meetings = { participantNotification: "required" };
  setWorkspacePolicy({ success: true, managed: true, policy });
  target._meetingAdmission.recheck();
  assert.deepEqual(refused, [
    {
      reason: "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED",
      trigger: undefined,
      noteId: 91,
    },
  ]);

  // Aborting an active participant notice prompt dismisses the dialog and resolves as cancelled.
  const opened = Promise.withResolvers();
  const dismissed = [];
  const originalWindowManager = target.windowManager;
  const originalNotifier = target._meetingParticipantNotifier;
  target.windowManager = { controlPanelWindow: windows[1], showControlPanel() {} };
  target._meetingParticipantNotifier = {
    attemptAutomaticNotice: async () => ({
      status: "fallback",
      reason: "unsupported_client",
      client: null,
    }),
  };
  editor.send = (channel, payload) => {
    if (channel === "meeting-participant-notice-prompt") {
      opened.resolve(payload);
    } else if (channel === "meeting-participant-notice-dismiss") {
      dismissed.push(payload);
    }
  };
  t.after(() => {
    target.windowManager = originalWindowManager;
    target._meetingParticipantNotifier = originalNotifier;
    delete editor.send;
  });
  const pendingNotice = invoke("check-meeting-recording-start", {
    sessionId: "aborted-notice",
    noteId: 92,
  });
  await opened.promise;
  target._meetingAdmission.cancelPending();
  assert.equal((await pendingNotice).code, "AUDIO_OPERATION_CANCELLED");
  assert.deepEqual(dismissed, [{ sessionId: "aborted-notice" }]);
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

  target._localModelPolicy = null;
  target._activeLocalMeetingLease = null;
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
    delete target._localModelPolicy;
    delete target._activeLocalMeetingLease;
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

test("screen context pre-uploads in parallel, sends screenContextId, and falls back inline on 409", async (t) => {
  const previousApiUrl = process.env.OPENWHISPR_API_URL;
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  const screenContextCapture = require("../../src/helpers/screenContextCapture");
  const targetReady = deferred();
  const capturedBounds = [];
  target.windowManager = { controlPanelWindow: null };
  target.textEditMonitor = {
    lastTargetPid: null,
    _captureTargetPromise: targetReady.promise.then(() => {
      target.textEditMonitor.lastTargetPid = 777;
      target.textEditMonitor._captureTargetPromise = null;
    }),
    getTargetWindowBounds: async (pid) => ({ x: pid, y: 20, width: 1200, height: 800 }),
    getAppContext: async (pid) => ({
      appName: `Cursor\n(${pid})`,
      windowTitle: 'chatTurnEngine.ts — "OpenWhispr"',
      urlHost: "github.com",
    }),
  };
  t.after(() => {
    process.env.OPENWHISPR_API_URL = previousApiUrl;
    delete target.windowManager;
    delete target.textEditMonitor;
  });

  t.mock.method(screenContextCapture, "captureActiveDisplay", async (bounds) => {
    capturedBounds.push(bounds);
    return { mediaType: "image/jpeg", data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2w==" };
  });

  const requests = [];
  let streamCalls = 0;
  t.mock.method(electron.net, "fetch", async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : null;
    requests.push({ url: String(url), body: parsedBody });
    if (String(url).endsWith("/api/agent/screen-context")) {
      return new Response(
        JSON.stringify({
          screenContextId: "11111111-2222-4333-8444-555555555555",
          expiresInSeconds: 180,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (String(url).endsWith("/api/agent/stream")) {
      streamCalls += 1;
      if (streamCalls === 1) {
        return new Response('{"type":"text","text":"First reply"}\n', { status: 200 });
      }
      if (streamCalls === 2) {
        return new Response(JSON.stringify({ error: "Expired", code: "SCREEN_CONTEXT_EXPIRED" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response('{"type":"text","text":"Fallback reply"}\n', { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });

  target.windowManager.setScreenContextProtection = () => {};
  t.mock.method(screenContextCapture, "getAccessResult", () => ({ supported: true }));
  await invoke("screen-context-set-enabled", true);
  const capturing = invoke("capture-screen-context", { preuploadCloud: true });
  targetReady.resolve();
  const captured = await capturing;

  assert.deepEqual(capturedBounds, [{ x: 777, y: 20, width: 1200, height: 800 }]);
  assert.deepEqual(captured.activeWindow, {
    appName: "Cursor (777)",
    windowTitle: 'chatTurnEngine.ts — "OpenWhispr"',
    urlHost: "github.com",
  });

  // Let the background pre-upload settle.
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  const chunks = [];
  const sender = {
    id: 1,
    isDestroyed: () => false,
    send: (channel, payload) => chunks.push([channel, payload]),
    once() {},
    removeListener() {},
  };

  await eventHandlers.get("cloud-agent-stream-start")(
    { sender },
    "req-fast",
    [{ role: "user", content: "What is on screen?" }],
    { screenContext: { mediaType: captured.mediaType, data: captured.data } }
  );
  const firstStreamReq = requests.find((r) => r.url.endsWith("/api/agent/stream"));
  assert.equal(firstStreamReq.body.screenContextId, "11111111-2222-4333-8444-555555555555");
  assert.equal(firstStreamReq.body.screenContext, undefined);

  // Simulate cache expiry on the server (409) -> transparent inline retry.
  chunks.length = 0;
  await eventHandlers.get("cloud-agent-stream-start")(
    { sender },
    "req-expired",
    [{ role: "user", content: "Try again" }],
    { screenContext: { mediaType: captured.mediaType, data: captured.data } }
  );
  const streamReqs = requests.filter((r) => r.url.endsWith("/api/agent/stream"));
  assert.equal(streamReqs.length, 3);
  assert.equal(streamReqs[1].body.screenContextId, "11111111-2222-4333-8444-555555555555");
  assert.equal(streamReqs[2].body.screenContextId, undefined);
  assert.equal(streamReqs[2].body.screenContext.data, captured.data);
  assert.equal(chunks[0][0], "cloud-agent-stream-chunk");
  assert.equal(chunks[0][1].chunk.text, "Fallback reply");

  for (const change of ["provider", "consent"]) {
    const count = requests.length;
    const pending = invoke("capture-screen-context", { preuploadCloud: true });
    if (change === "provider") eventHandlers.get("screen-context-invalidate")({ sender });
    else await invoke("screen-context-set-enabled", false);
    assert.equal(await pending, null);
    await new Promise(setImmediate);
    assert.equal(requests.length, count);
  }
  const count = requests.length;
  await eventHandlers.get("cloud-agent-stream-start")({ sender }, "revoked", [], {
    screenContext: captured,
  });
  assert.equal(requests.length, count);
  await eventHandlers.get("cloud-agent-stream-start")({ sender }, "manual", [], {
    screenContext: { ...captured, manual: true },
  });
  assert.deepEqual(requests.at(-1).body.screenContext, {
    mediaType: captured.mediaType,
    data: captured.data,
  });
});
