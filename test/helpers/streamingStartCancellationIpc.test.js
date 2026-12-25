const { withDevicePolicy } = require("./harness/devicePolicy");
const { disposeIpcServices } = require("./harness/ipcServices");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const { deferred } = require("./harness/deferred");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const listeners = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on() {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: (channel, handler) => listeners.set(channel, handler),
    removeHandler() {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class {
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

const calls = {
  instances: [],
  connects: [],
  disconnects: [],
  cleanups: [],
  audio: [],
  tokens: [],
};

let nextInstanceId = 0;
let tokenGateQueue = [];
let connectGateQueue = [];

const nextTokenGate = () => tokenGateQueue.shift() || null;
const nextConnectGate = () => connectGateQueue.shift() || null;

class FakeStreamingClient {
  constructor(kind) {
    this.id = ++nextInstanceId;
    this.kind = kind;
    this.isConnected = false;
    this.currentModel = "test-model";
    this.audioBytesSent = 0;
    this.cachedToken = null;
    this.intentionalClose = false;
    calls.instances.push(this);
  }
  adoptMode() {}
  setTokenRefreshFn() {}
  hasWarmConnection() {
    return false;
  }
  getCachedToken() {
    return this.cachedToken;
  }
  cacheToken(token) {
    this.cachedToken = token;
  }
  beginConnecting() {}
  async connect(options) {
    const entry = { id: this.id, kind: this.kind, options };
    calls.connects.push(entry);
    const gate = nextConnectGate();
    if (gate) {
      gate.started.resolve(this);
      await gate.release.promise;
    }
    this.isConnected = true;
  }
  async disconnect(options = {}) {
    const commit = options.commit ?? true;
    this.isConnected = false;
    this.intentionalClose = true;
    calls.disconnects.push({ id: this.id, kind: this.kind, commit });
    return { text: `transcript-${this.id}` };
  }
  cleanup() {
    this.isConnected = false;
    calls.cleanups.push({ id: this.id, kind: this.kind, type: "cleanup" });
  }
  cleanupWarmConnection() {
    calls.cleanups.push({ id: this.id, kind: this.kind, type: "cleanupWarmConnection" });
  }
  cleanupAll() {
    this.isConnected = false;
    calls.cleanups.push({ id: this.id, kind: this.kind, type: "cleanupAll" });
  }
  sendAudio(buf) {
    if (!this.isConnected) return false;
    this.audioBytesSent += buf.length;
    calls.audio.push({ id: this.id, kind: this.kind, bytes: buf.length });
    return true;
  }
}

class FakeDeepgramStreaming extends FakeStreamingClient {
  constructor() {
    super("deepgram");
  }
}

class FakeAssemblyAiStreaming extends FakeStreamingClient {
  constructor() {
    super("assemblyai");
  }
}

class FakeCortiStreaming extends FakeStreamingClient {
  constructor() {
    super("corti");
  }
}

class FakeOpenAIRealtimeStreaming extends FakeStreamingClient {
  constructor() {
    super("openai-realtime");
  }
}
const realOpenAi = require("../../src/helpers/openaiRealtimeStreaming");
FakeOpenAIRealtimeStreaming.normalizeLanguage = realOpenAi.normalizeLanguage;
FakeOpenAIRealtimeStreaming.isLiveTranscribe = realOpenAi.isLiveTranscribe;

class FakeHostedSttStreaming extends FakeStreamingClient {
  constructor() {
    super("hosted-stt");
  }
}

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    if (request === "./deepgramStreaming") return FakeDeepgramStreaming;
    if (request === "./assemblyAiStreaming") return FakeAssemblyAiStreaming;
    if (request === "./cortiStreaming") return FakeCortiStreaming;
    if (request === "./openaiRealtimeStreaming") return FakeOpenAIRealtimeStreaming;
    if (request === "./hostedSttStreaming") {
      return {
        ...originalLoad.call(this, request, parent, isMain),
        HostedSttStreaming: FakeHostedSttStreaming,
      };
    }
    if (request === "./realtimeTokenProviders") {
      return {
        ...originalLoad.call(this, request, parent, isMain),
        fetchRealtimeTokenForProvider: async (provider, _deps, options) => {
          calls.tokens.push({ provider, options });
          const gate = nextTokenGate();
          if (gate) {
            gate.started.resolve();
            await gate.release.promise;
          }
          return `${provider}-token`;
        },
      };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

test.after(() => {
  Module._load = originalLoad;
});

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

function createScenario(t) {
  for (const list of Object.values(calls)) list.length = 0;
  tokenGateQueue = [];
  connectGateQueue = [];
  nextInstanceId = 0;

  const target = {
    deepgramStreaming: null,
    assemblyAiStreaming: null,
    cortiStreaming: null,
    geminiStreaming: null,
    _dictationStreaming: null,
    _dictationConnectPromise: null,
    _dictationIdleTimer: null,
    _dictationPreviewEnabled: false,
    environmentManager: new Proxy(
      {
        getCustomTranscriptionKey: () => "custom-key",
        getDeepgramKey: () => "dg-key",
        getAssemblyAIKey: () => "aai-key",
      },
      {
        get: (value, property) => value[property] ?? anything(),
      }
    ),
    windowManager: { hideTranscriptionPreview() {}, showTranscriptionPreview() {} },
    _mintStoredCortiToken: async (options) => {
      calls.tokens.push({ provider: "corti", options });
      const gate = nextTokenGate();
      if (gate) {
        gate.started.resolve();
        await gate.release.promise;
      }
      return { token: "corti-token", environment: options.environment, tenant: options.tenant };
    },
  };

  const IPCHandlers = require(handlersModulePath);
  IPCHandlers.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
  t.after(() => disposeIpcServices(target));

  const sender = Object.assign(new EventEmitter(), {
    id: 1,
    send() {},
  });
  const event = { sender };

  return {
    target,
    start: (channel, options) => handlers.get(channel)(event, options),
    send: (channel, bytes = 320) => listeners.get(channel)(event, new Uint8Array(bytes)),
    stop: (channel) => handlers.get(channel)(event),
  };
}

const PROVIDERS = [
  {
    name: "deepgram",
    startChannel: "deepgram-streaming-start",
    sendChannel: "deepgram-streaming-send",
    stopChannel: "deepgram-streaming-stop",
    options: { mode: "byok" },
    property: "deepgramStreaming",
    hasTokenFetch: true,
  },
  {
    name: "assemblyai",
    startChannel: "assemblyai-streaming-start",
    sendChannel: "assemblyai-streaming-send",
    stopChannel: "assemblyai-streaming-stop",
    options: { mode: "byok" },
    property: "assemblyAiStreaming",
    hasTokenFetch: true,
  },
  {
    name: "corti",
    startChannel: "corti-streaming-start",
    sendChannel: "corti-streaming-send",
    stopChannel: "corti-streaming-stop",
    options: { environment: "us", tenant: "acme" },
    property: "cortiStreaming",
    hasTokenFetch: true,
  },
  {
    name: "dictation-realtime (openai-realtime)",
    startChannel: "dictation-realtime-start",
    sendChannel: "dictation-realtime-send",
    stopChannel: "dictation-realtime-stop",
    options: { provider: "openai-realtime", mode: "byok", model: "gpt-4o-mini-transcribe" },
    property: "_dictationStreaming",
    hasTokenFetch: true,
  },
  {
    name: "dictation-realtime (self-hosted hosted-stt)",
    startChannel: "dictation-realtime-start",
    sendChannel: "dictation-realtime-send",
    stopChannel: "dictation-realtime-stop",
    options: { provider: "hosted-stt", mode: "byok", baseUrl: "https://stt.local" },
    property: "_dictationStreaming",
    hasTokenFetch: false,
  },
];

for (const provider of PROVIDERS) {
  if (provider.hasTokenFetch) {
    test(`${provider.name}: stop during token fetch fences stale start and lets Take #2 stream uninterrupted`, async (t) => {
      const s = createScenario(t);
      const tokenGate = { started: deferred(), release: deferred() };
      tokenGateQueue.push(tokenGate);

      const start1 = s.start(provider.startChannel, provider.options);
      await tokenGate.started.promise;

      const stop1 = await s.stop(provider.stopChannel);
      assert.equal(stop1.success, true);

      // Immediate retry Take #2 starts and connects before Take #1's token fetch finishes.
      const start2 = await s.start(provider.startChannel, provider.options);
      assert.equal(start2.success, true, "Take #2 must not be blocked by Take #1's hung token");
      const take2Instance = s.target[provider.property];
      assert.ok(take2Instance && take2Instance.isConnected);

      // Take #1's stale token fetch resolves late.
      tokenGate.release.resolve();
      const res1 = await start1;
      assert.equal(res1.success, false, "cancelled Take #1 start must fail");
      assert.equal(res1.code, "TRANSCRIPTION_CANCELLED");

      // Take #1 never called connect() and never disrupted Take #2.
      assert.equal(calls.connects.length, 1, "only Take #2 may connect");
      assert.equal(calls.connects[0].id, take2Instance.id);
      assert.equal(s.target[provider.property], take2Instance);
      assert.equal(take2Instance.isConnected, true);

      s.send(provider.sendChannel, 640);
      assert.deepEqual(calls.audio, [
        { id: take2Instance.id, kind: take2Instance.kind, bytes: 640 },
      ]);

      const stop2 = await s.stop(provider.stopChannel);
      assert.equal(stop2.success, true);
    });
  }

  test(`${provider.name}: stop during connect() disconnects stale local instance without interrupting Take #2`, async (t) => {
    const s = createScenario(t);
    const connectGate = { started: deferred(), release: deferred() };
    connectGateQueue.push(connectGate);

    const start1 = s.start(provider.startChannel, provider.options);
    const take1Instance = await connectGate.started.promise;

    const stop1 = await s.stop(provider.stopChannel);
    assert.equal(stop1.success, true);

    // Immediate retry Take #2 starts and connects on a fresh instance.
    const start2 = await s.start(provider.startChannel, provider.options);
    assert.equal(start2.success, true, "Take #2 must start cleanly after stop during connect");
    const take2Instance = s.target[provider.property];
    assert.ok(take2Instance && take2Instance !== take1Instance);
    assert.equal(take2Instance.isConnected, true);

    // Take #1's connect() resolves late: must disconnect Take #1's local instance only.
    connectGate.release.resolve();
    const res1 = await start1;
    assert.equal(res1.success, false, "late-resolving cancelled start must fail");
    assert.equal(res1.code, "TRANSCRIPTION_CANCELLED");

    assert.equal(take1Instance.isConnected, false, "stale Take #1 instance must be disconnected");
    assert.equal(
      calls.disconnects.some((d) => d.id === take1Instance.id && d.commit === false),
      true,
      "stale Take #1 instance must be disconnected with commit: false"
    );
    assert.equal(
      calls.disconnects.some((d) => d.id === take2Instance.id),
      false,
      "Take #2 must never be disconnected by Take #1's stale teardown"
    );
    assert.equal(s.target[provider.property], take2Instance);
    assert.equal(take2Instance.isConnected, true);

    s.send(provider.sendChannel, 640);
    assert.deepEqual(calls.audio, [{ id: take2Instance.id, kind: take2Instance.kind, bytes: 640 }]);

    const stop2 = await s.stop(provider.stopChannel);
    assert.equal(stop2.success, true);
  });
}
