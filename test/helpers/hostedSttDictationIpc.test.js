const { withHandlerState } = require("./harness/handlerState");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Runs the registered Electron handlers with a real local WebSocket server.
const handlers = new Map();
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "hosted-stt-dictation-ipc-"));
const websocketUrl = "wss://orukeet.gizmovoice.ai/v1/audio/transcriptions/stream";
const { once, EventEmitter } = require("node:events");
const { WebSocket, WebSocketServer } = require("ws");
const hostedSttStreamingModule = require("../../src/helpers/hostedSttStreaming");
const { HostedSttStreaming } = hostedSttStreamingModule;
let server,
  target,
  opened = 0;
let refuseCommit = false;
let commitCount = 0;
const messages = [];
const event = { sender: new EventEmitter() };
event.sender.send = (channel, text) => messages.push([channel, text]);
event.sender.id = 1;
const unexpectedFetch = async (url) => {
  throw new Error(`Unexpected request to ${url}`);
};
const selfHostedOptions = {
  provider: "hosted-stt",
  mode: "byok",
  model: "orukeet-v0.1.0",
  baseUrl: "https://orukeet.gizmovoice.ai",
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
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => handlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: { fetch: unexpectedFetch },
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
      fetch: unexpectedFetch,
    }),
  },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./hostedSttStreaming")
      return {
        ...hostedSttStreamingModule,
        HostedSttStreaming: class extends HostedSttStreaming {
          constructor(options) {
            super({
              ...options,
              createSocket: (url, options, protocols) => {
                assert.equal(url, websocketUrl);
                assert.equal(new Headers(options.headers).get("authorization"), "Bearer test-key");
                opened++;
                return new WebSocket(`ws://127.0.0.1:${server.address().port}`, protocols, options);
              },
            });
          }
        },
      };
    if (request === "./windowBroadcast") {
      return { broadcastToWindows: () => {} };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function buildFakeThis() {
  const target = {
    sessionId: "test-session",
    _dictationStreaming: null,
    _dictationConnectPromise: null,
    _dictationIdleTimer: null,
  };
  return new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
}

function useCustomKey(t) {
  target.environmentManager = { getCustomTranscriptionKey: () => "test-key" };
  t.after(async () => {
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });
}

test.before(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  server.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "ready",
        channels: 1,
        sample_rate: 16000,
        encoding: "pcm_s16le",
        max_seconds: 600,
      })
    );
    let bytes = 0;
    socket.on("message", (data, binary) => {
      if (binary) bytes += data.length;
      else if (JSON.parse(data).type === "commit") {
        commitCount++;
        if (refuseCommit) {
          if (refuseCommit === "once") refuseCommit = false;
          socket.send(JSON.stringify({ type: "error", code: "capacity", retry_after_ms: 100 }));
          return;
        }
        socket.send(
          JSON.stringify({
            type: "language",
            language: "en",
            language_confidence: 0.99,
            language_supported_score: 0.995,
          })
        );
        socket.send(
          JSON.stringify({
            type: "final",
            text: `Recorded ${bytes} bytes`,
            model: "orukeet-v0.1.0",
            language: "en",
            language_confidence: 0.99,
            language_supported_score: 0.995,
            language_audio_seconds: 6,
          })
        );
      }
    });
  });
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = buildFakeThis();
  Ctor.prototype.setupHandlers.call(withHandlerState(target));
});

test.after(async () => {
  await handlers.get("dictation-realtime-stop")();
  for (const client of server.clients) client.terminate();
  await new Promise((resolve) => server.close(resolve));
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

test("registered Hosted STT IPC streams startup audio and returns exactly one complete final", async (t) => {
  useCustomKey(t);
  const start = handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  assert.equal((await start).success, true);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const final = await handlers.get("dictation-realtime-finalize")();
  assert.equal(final.success, true);
  assert.equal(final.text, "Recorded 1280 bytes");
  assert.equal(final.language, "en");
  assert.equal(final.languageConfidence, 0.99);
  assert.equal(final.languageSupportedScore, 0.995);
  assert.equal(final.languageAudioSeconds, 6);
  assert.deepEqual(messages.find(([channel]) => channel === "dictation-realtime-language")?.[1], {
    language: "en",
    languageConfidence: 0.99,
    languageSupportedScore: 0.995,
  });
  assert.equal(messages.filter(([channel]) => channel === "dictation-realtime-final").length, 1);
  assert.equal((await handlers.get("dictation-realtime-stop")()).text, final.text);
});

test("self-hosted IPC still retries a capacity-refused commit without re-uploading", async (t) => {
  refuseCommit = "once";
  const before = commitCount;
  useCustomKey(t);
  t.after(() => {
    refuseCommit = false;
  });

  const start = await handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  assert.equal(start.success, true);
  assert.equal(target._dictationStreaming.livenessMs, null, "self-hosted servers are never pinged");
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const final = await handlers.get("dictation-realtime-finalize")();

  assert.equal(final.success, true);
  assert.equal(final.text, "Recorded 640 bytes");
  assert.equal(commitCount - before, 2);
});

test("closing the owning window releases the Hosted STT socket", async (t) => {
  useCustomKey(t);
  await handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  const streaming = target._dictationStreaming;
  event.sender.emit("destroyed");
  assert.equal(streaming.isConnected, false);
  assert.equal(target._dictationStreaming, null);
  assert.equal(event.sender.listenerCount("destroyed"), 0);
});

test("warmups landing together share one unused socket", async (t) => {
  await handlers.get("dictation-realtime-stop")();
  useCustomKey(t);
  const socketsBefore = opened;

  // Both post-dictation re-warm paths fire at once.
  const [first, second] = await Promise.all([
    handlers.get("dictation-realtime-warmup")(event, selfHostedOptions),
    handlers.get("dictation-realtime-warmup")(event, selfHostedOptions),
  ]);
  assert.equal(first.success, true);
  assert.deepEqual(second, { success: true, alreadyWarm: true });
  assert.equal(opened, socketsBefore + 1);

  // The dictation itself rides the warm socket.
  assert.equal(
    (await handlers.get("dictation-realtime-start")(event, selfHostedOptions)).success,
    true
  );
  assert.equal(opened, socketsBefore + 1);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  assert.equal((await handlers.get("dictation-realtime-finalize")()).success, true);
});

test("a start in another language still rides the warm socket", async (t) => {
  await handlers.get("dictation-realtime-stop")();
  useCustomKey(t);
  const socketsBefore = opened;

  await handlers.get("dictation-realtime-warmup")(event, { ...selfHostedOptions, language: "en" });
  const warm = target._dictationStreaming;
  await handlers.get("dictation-realtime-start")(event, { ...selfHostedOptions, language: "de" });

  assert.equal(opened, socketsBefore + 1);
  assert.equal(target._dictationStreaming, warm);
});

test("an idle Hosted STT warm socket closes after 60 seconds and start cancels expiry", async (t) => {
  await handlers.get("dictation-realtime-stop")();
  useCustomKey(t);
  await handlers.get("dictation-realtime-warmup")(event, selfHostedOptions);
  const first = target._dictationStreaming;
  assert.equal(target._dictationIdleTimer._idleTimeout, 60000);

  // Exercise the registered expiry callback without advancing WebSocket timers.
  const expire = target._dictationIdleTimer._onTimeout;
  clearTimeout(target._dictationIdleTimer);
  expire();
  assert.equal(first.isConnected, false);
  assert.equal(target._dictationStreaming, null);
  await handlers.get("dictation-realtime-warmup")(event, selfHostedOptions);
  assert.ok(target._dictationIdleTimer);
  await handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  assert.equal(target._dictationIdleTimer, null);
  assert.equal(target._dictationStreaming.isConnected, true);
});

const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const until = async (condition) => {
  for (let attempt = 0; attempt < 2000 && !condition(); attempt++) await nextTick();
  assert.ok(condition());
};

test("self-hosted Orukeet: a start during a warmup still replaces that warmup", async (t) => {
  await handlers.get("dictation-realtime-stop")();
  target.environmentManager = { getCustomTranscriptionKey: () => "test-key" };
  t.after(async () => {
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });
  const socketsBefore = opened;

  const warmup = handlers.get("dictation-realtime-warmup")(event, selfHostedOptions);
  await until(() => target._dictationConnectPromise);
  const warming = target._dictationStreaming;
  const start = await handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  await warmup;

  assert.equal(start.success, true);
  assert.notEqual(target._dictationStreaming, warming);
  assert.equal(opened, socketsBefore + 2);
});

test("self-hosted Orukeet: a warmup still replaces a socket that carried audio", async (t) => {
  await handlers.get("dictation-realtime-stop")();
  target.environmentManager = { getCustomTranscriptionKey: () => "test-key" };
  t.after(async () => {
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });

  await handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const used = target._dictationStreaming;
  const warmup = await handlers.get("dictation-realtime-warmup")(event, selfHostedOptions);

  assert.equal(warmup.alreadyWarm, undefined);
  assert.notEqual(target._dictationStreaming, used);
});

test("custom Orukeet excludes self-hosted headers; self-hosted mode includes them with one Bearer auth", async (t) => {
  const requests = [];
  const capture = (_socket, request) => requests.push(request);
  server.on("connection", capture);
  target.environmentManager = {
    getCustomTranscriptionKey: () => "test-key",
    getSelfHostedSttHeaders: () =>
      JSON.stringify({
        dictation: [
          { name: "X-API-Key", value: "self-hosted-only" },
          { name: "authorization", value: "must-not-override" },
        ],
        upload: [{ name: "X-Upload-Key", value: "upload-only" }],
      }),
  };
  t.after(async () => {
    server.off("connection", capture);
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });
  for (const transcriptionMode of ["providers", "self-hosted"]) {
    await handlers.get("dictation-realtime-stop")();
    const result = await handlers.get("dictation-realtime-start")(event, {
      ...selfHostedOptions,
      transcriptionMode,
    });
    assert.equal(result.success, true);
    const request = requests.at(-1);
    assert.equal(
      request.headers["x-api-key"],
      transcriptionMode === "self-hosted" ? "self-hosted-only" : undefined
    );
    assert.equal(request.headers["x-upload-key"], undefined);
    assert.equal(request.headers.authorization, "Bearer test-key");
    assert.equal(
      request.rawHeaders.filter((value) => value.toLowerCase() === "authorization").length,
      1
    );
  }
});

test("self-hosted Orukeet: a warm custom socket is not reused once headers apply", async (t) => {
  const requests = [];
  const capture = (_socket, request) => requests.push(request);
  server.on("connection", capture);
  target.environmentManager = {
    getCustomTranscriptionKey: () => "test-key",
    getSelfHostedSttHeaders: () =>
      JSON.stringify({ dictation: [{ name: "X-API-Key", value: "self-hosted-only" }] }),
  };
  t.after(async () => {
    server.off("connection", capture);
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });
  await handlers.get("dictation-realtime-stop")();
  const start = (transcriptionMode) =>
    handlers.get("dictation-realtime-start")(event, {
      ...selfHostedOptions,
      transcriptionMode,
    });
  assert.equal((await start("providers")).success, true);
  assert.equal((await start("self-hosted")).success, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers["x-api-key"], "self-hosted-only");
});
