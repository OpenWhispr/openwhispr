const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const { disposeIpcServices } = require("./harness/ipcServices");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Runs the registered Electron handlers with a real local WebSocket server.
// Only Electron, account state and the remote authorization response are stubbed.
const handlers = new Map();
const broadcasts = [];
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "hosted-stt-dictation-ipc-"));
let tokenState = { token: "account-a", generation: 1 };
const tokenListeners = new Set();
let backendResponse = async () => Response.json(cloudSession);
const cloudSession = {
  baseUrl: "https://orukeet.gizmovoice.ai",
  websocketUrl: "wss://orukeet.gizmovoice.ai/v1/audio/transcriptions/stream",
  clientToken: "test.token.signature",
  protocol: "orukeet.pcm.v1",
  model: "orukeet-v0.1.0",
  expiresIn: 60,
  singleUse: true,
};
const { once, EventEmitter } = require("node:events");
const { WebSocket, WebSocketServer } = require("ws");
const hostedSttStreamingModule = require("../../src/helpers/hostedSttStreaming");
const { HostedSttStreaming, MANAGED_STREAM_OPTIONS } = hostedSttStreamingModule;
const AgentStreamRequestRegistry = require("../../src/helpers/agentStreamRequestRegistry");
let server,
  target,
  opened = 0;
let refuseCommit = false;
let commitCount = 0;
const messages = [];
const event = { sender: new EventEmitter() };
event.sender.send = (channel, text) => messages.push([channel, text]);
event.sender.id = 1;
const backendFetch = async (url, options) => {
  if (url.endsWith("/api/workspace-policy"))
    return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
  assert.ok(
    [
      "https://api.openwhispr.test/api/stt/orukeet/session",
      "https://api.openwhispr.test/api/stt/orukeet/pipeline-session",
      "https://api.openwhispr.test/api/stt-config",
      "https://api.openwhispr.test/api/reason",
      "https://api.openwhispr.test/api/streaming-usage",
      "https://api.openwhispr.test/api/transcribe",
    ].includes(url)
  );
  assert.equal(options.headers.Authorization, "Bearer account-a");
  return backendResponse(url, options);
};
const managedOptions = {
  provider: "hosted-stt",
  mode: "openwhispr",
  model: "orukeet-v0.1.0",
  baseUrl: "https://untrusted-renderer.test",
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
  net: { fetch: backendFetch },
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
  // Cloud uploads go through a dedicated session partition.
  session: {
    fromPartition: () => ({
      webRequest: { onBeforeSendHeaders: () => {} },
      fetch: backendFetch,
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
                assert.equal(
                  url,
                  protocols?.[0] === "orukeet.pipeline.v2"
                    ? "wss://orukeet.gizmovoice.ai/preview/gemma12/v1/pipeline/stream"
                    : cloudSession.websocketUrl
                );
                assert.equal(
                  new Headers(options.headers).get("authorization"),
                  protocols ? null : "Bearer test-key"
                );
                opened++;
                return new WebSocket(`ws://127.0.0.1:${server.address().port}`, protocols, options);
              },
            });
          }
        },
      };
    if (request === "./tokenStore") {
      return {
        get: () => tokenState.token,
        getState: () => ({ ...tokenState }),
        subscribe: (fn) => {
          tokenListeners.add(fn);
          return () => tokenListeners.delete(fn);
        },
      };
    }
    if (request === "./windowBroadcast") {
      return { broadcastToWindows: (channel, data) => broadcasts.push([channel, data]) };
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
    _cloudTranscriptionRequests: new AgentStreamRequestRegistry(),
  };
  return new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
}

test.before(async () => {
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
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
        ...(socket.protocol === "orukeet.pipeline.v2"
          ? { pipeline_protocol: 2, cleanup: true, account_limits: true }
          : {}),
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
        const pipeline = socket.protocol === "orukeet.pipeline.v2";
        if (pipeline) {
          socket.send(JSON.stringify({ type: "transcript", text: "raw words" }));
        }
        socket.send(
          JSON.stringify({
            type: "final",
            text: `Recorded ${bytes} bytes`,
            ...(pipeline ? { raw_text: "raw words", cleanup_status: "complete" } : {}),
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
  Ctor.prototype.setupHandlers.call(withDevicePolicy(target));
  await target.refreshEffectivePolicy(event);
});

test.after(async () => {
  await handlers.get("dictation-realtime-stop")();
  for (const client of server.clients) client.terminate();
  await new Promise((resolve) => server.close(resolve));
  disposeIpcServices(target);
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

test("registered managed IPC streams startup audio and returns exactly one complete final", async () => {
  const start = handlers.get("dictation-realtime-start")(event, managedOptions);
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
  assert.equal(tokenListeners.size, 0);
});

test(
  "managed IPC closes a capacity-refused commit without retrying",
  { timeout: 1000 },
  async (t) => {
    refuseCommit = true;
    const before = commitCount;
    const messagesBefore = messages.length;
    t.after(async () => {
      refuseCommit = false;
      await handlers.get("dictation-realtime-stop")();
    });

    assert.equal(
      (await handlers.get("dictation-realtime-start")(event, managedOptions)).success,
      true
    );
    const streaming = target._dictationStreaming;
    assert.equal(streaming.livenessMs, MANAGED_STREAM_OPTIONS.livenessMs);
    assert.equal(streaming.finalTimeoutMs, MANAGED_STREAM_OPTIONS.finalTimeoutMs);
    const closed = once(streaming.ws, "close");
    handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
    const final = await handlers.get("dictation-realtime-finalize")();

    assert.deepEqual(final, { success: false, error: "Hosted STT transcription failed: capacity" });
    assert.equal(streaming.intentionalClose, true, "the refused attempt is closed before fallback");
    assert.equal(streaming.retryTimer, undefined, "no delayed commit can outlive fallback");
    assert.equal(streaming.finalResolve, null);
    assert.deepEqual(messages.slice(messagesBefore), [
      ["dictation-realtime-error", "Hosted STT transcription failed: capacity"],
    ]);
    await closed;
    assert.equal(commitCount - before, 1);
  }
);

test("self-hosted IPC still retries a capacity-refused commit without re-uploading", async (t) => {
  refuseCommit = "once";
  const before = commitCount;
  target.environmentManager = { getCustomTranscriptionKey: () => "test-key" };
  t.after(async () => {
    refuseCommit = false;
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });

  const start = await handlers.get("dictation-realtime-start")(event, {
    ...managedOptions,
    mode: "byok",
    baseUrl: cloudSession.baseUrl,
  });
  assert.equal(start.success, true);
  assert.equal(target._dictationStreaming.livenessMs, null, "self-hosted servers are never pinged");
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const final = await handlers.get("dictation-realtime-finalize")();

  assert.equal(final.success, true);
  assert.equal(final.text, "Recorded 640 bytes");
  assert.equal(commitCount - before, 2);
});

test("stop during token fetch cancels the real main-process connection", async () => {
  let resolve;
  backendResponse = () =>
    new Promise((r) => {
      resolve = r;
    });
  const before = opened;
  const start = handlers.get("dictation-realtime-start")(event, managedOptions);
  await handlers.get("dictation-realtime-stop")();
  resolve(Response.json(cloudSession));
  assert.equal((await start).success, false);
  assert.equal(opened, before);
  assert.equal(target._dictationStreaming, null);
});

test("main-process quota denial retains metadata and opens no socket", async () => {
  backendResponse = async () =>
    Response.json({ error: "Allowance exhausted", code: "LIMIT_EXCEEDED" }, { status: 402 });
  const before = opened;
  const result = await handlers.get("dictation-realtime-start")(event, managedOptions);
  assert.equal(result.code, "LIMIT_EXCEEDED");
  assert.equal(result.status, 402);
  assert.equal(opened, before);
});

test("closing the owning window releases the managed socket and auth subscription", async () => {
  backendResponse = async () => Response.json(cloudSession);
  await handlers.get("dictation-realtime-start")(event, managedOptions);
  const streaming = target._dictationStreaming;
  event.sender.emit("destroyed");
  assert.equal(streaming.isConnected, false);
  assert.equal(target._dictationStreaming, null);
  assert.equal(tokenListeners.size, 0);
  assert.equal(event.sender.listenerCount("destroyed"), 0);
});

test("cloud cleanup forwards fallback telemetry to its combined log request", async () => {
  const requests = [];
  backendResponse = async (url, options) => {
    assert.equal(url, "https://api.openwhispr.test/api/reason");
    requests.push(JSON.parse(options.body));
    return Response.json({ text: "clean transcript" });
  };
  for (const reason of ["rate_limited", undefined]) {
    const result = await handlers.get("cloud-reason")(event, "raw transcript", {
      purpose: "cleanup",
      sttProvider: "groq",
      streamingFallbackReason: reason,
    });
    assert.equal(result.success, true);
    assert.equal(requests.at(-1).streamingFallbackReason, reason);
    assert.equal(requests.at(-1).sttProvider, "groq");
  }
  assert.equal(requests.length, 2);
  assert.equal(Object.hasOwn(requests[1], "streamingFallbackReason"), false);
});

test("cloud reason carries a cleanup script and distinguishes raw fallback from accepted output", async () => {
  for (const cleanupApplied of [true, false, undefined]) {
    let body;
    backendResponse = async (_url, options) => {
      body = JSON.parse(options.body);
      return Response.json({ text: "这是为什么？", cleanupApplied });
    };
    const result = await handlers.get("cloud-reason")(event, "这是为什么？", {
      purpose: "cleanup",
      promptMode: "cleanup",
      language: "auto",
      cleanupScript: "simplified",
    });
    assert.equal(body.language, "auto");
    assert.equal(body.cleanupScript, "simplified");
    assert.equal(result.cleanupApplied, cleanupApplied);
    assert.equal(result.text, "这是为什么？");
  }
});

test("cloud reason sends shared words in sharedDictionary, and omits it when there are none", async () => {
  const bodies = [];
  backendResponse = async (_url, options) => {
    bodies.push(options.body);
    return Response.json({ text: "clean transcript" });
  };
  await handlers.get("cloud-reason")(event, "raw", {
    purpose: "cleanup",
    customDictionary: ["Piha"],
    sharedDictionary: ["Acme"],
  });
  await handlers.get("cloud-reason")(event, "raw", {
    purpose: "cleanup",
    customDictionary: ["Piha"],
  });

  const [shared, personal] = bodies.map((body) => JSON.parse(body));
  assert.deepEqual(shared.customDictionary, ["Piha"]);
  assert.deepEqual(shared.sharedDictionary, ["Acme"]);
  assert.equal(Object.hasOwn(personal, "sharedDictionary"), false);
  assert.doesNotMatch(bodies[1], /sharedDictionary/);
});

test("the pipeline forwards shared words and signals cleanup before the single final", async () => {
  await handlers.get("dictation-realtime-stop")();
  const calls = [];
  backendResponse = async (url, request) => {
    calls.push(JSON.parse(request.body));
    return Response.json({
      ...cloudSession,
      baseUrl: "https://orukeet.gizmovoice.ai/preview/gemma12",
      websocketUrl: "wss://orukeet.gizmovoice.ai/preview/gemma12/v1/pipeline/stream",
      protocol: "orukeet.pipeline.v2",
      cleanup: true,
      cleanupModel: "gemma-4-12b",
      requireAccountLimits: true,
    });
  };
  const pipelineOptions = { customDictionary: ["Piha"], sharedDictionary: ["Acme"] };
  await handlers.get("dictation-realtime-start")(event, { ...managedOptions, pipelineOptions });
  assert.deepEqual(calls[0].cleanupOptions, pipelineOptions);
  const start = messages.length;
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const final = await handlers.get("dictation-realtime-finalize")();
  assert.equal(final.cleanupText, "Recorded 640 bytes");
  assert.deepEqual(
    messages.slice(start).filter(([channel]) => channel !== "dictation-realtime-language"),
    [
      ["dictation-realtime-cleanup-start", undefined],
      ["dictation-realtime-final", "raw words"],
    ]
  );
  await handlers.get("dictation-realtime-stop")();
});

const DETECTED = {
  sttDetectedLanguage: "ja",
  sttDetectedLanguageConfidence: 0.97,
  sttDetectedLanguageAudioSeconds: 6,
  sttDetectedLanguageStatus: "detected",
};

test("cloud cleanup forwards the detected language to its combined log request", async () => {
  const requests = [];
  backendResponse = async (url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({ text: "clean transcript" });
  };
  await handlers.get("cloud-reason")(event, "raw", {
    purpose: "cleanup",
    sttProvider: "hosted-stt",
    ...DETECTED,
  });
  await handlers.get("cloud-reason")(event, "raw", {
    purpose: "cleanup",
    sttProvider: "hosted-stt",
  });
  assert.equal(requests[0].sttProvider, "orukeet");
  assert.equal(requests[1].sttProvider, "orukeet");
  assert.deepEqual(
    Object.fromEntries(Object.keys(DETECTED).map((key) => [key, requests[0][key]])),
    DETECTED
  );
  for (const key of Object.keys(DETECTED)) {
    assert.equal(Object.hasOwn(requests[1], key), false, key);
  }
});

test("streaming usage forwards the detected language", async () => {
  const requests = [];
  backendResponse = async (url, options) => {
    assert.match(url, /\/api\/streaming-usage$/);
    requests.push(JSON.parse(options.body));
    return Response.json({
      recorded: true,
      wordCount: 1,
      wordsUsed: 1,
      wordsRemaining: 10,
      limitReached: false,
    });
  };
  await handlers.get("cloud-streaming-usage")(event, "hello", 4, {
    sttProvider: "hosted-stt",
    ...DETECTED,
  });
  await handlers.get("cloud-streaming-usage")(event, "hello", 4, {
    sttProvider: "hosted-stt",
    sttDetectedLanguageStatus: "unknown",
  });
  assert.equal(requests[0].sttProvider, "orukeet");
  assert.equal(requests[1].sttProvider, "orukeet");
  assert.deepEqual(
    Object.fromEntries(Object.keys(DETECTED).map((key) => [key, requests[0][key]])),
    DETECTED
  );
  assert.equal(requests[1].sttDetectedLanguageStatus, "unknown");
  assert.equal(Object.hasOwn(requests[1], "sttDetectedLanguage"), false);
});

test("the language fallback upload carries the fallback reason and detection, and no language", async () => {
  const bodies = [];
  backendResponse = async (url, options) => {
    assert.match(url, /\/api\/transcribe$/);
    bodies.push(Buffer.from(options.body).toString("latin1"));
    return Response.json({ text: "日本語", wordsUsed: 1, wordsRemaining: 10 });
  };
  const result = await handlers.get("cloud-transcribe")(event, new Uint8Array(64).buffer, {
    streamingFallbackReason: "language_detected_unsupported",
    ...DETECTED,
  });
  assert.equal(result.success, true);
  const body = bodies[0];
  assert.match(body, /name="streamingFallbackReason"\r\n\r\nlanguage_detected_unsupported\r\n/);
  assert.match(body, /name="sttDetectedLanguage"\r\n\r\nja\r\n/);
  assert.match(body, /name="sttDetectedLanguageConfidence"\r\n\r\n0\.97\r\n/);
  assert.match(body, /name="sttDetectedLanguageAudioSeconds"\r\n\r\n6\r\n/);
  assert.match(body, /name="sttDetectedLanguageStatus"\r\n\r\ndetected\r\n/);
  assert.doesNotMatch(body, /name="language"/);
});

test("a cloud upload that never reaches the server comes back worded, not as net::ERR_*", async (t) => {
  const original = backendResponse;
  t.after(() => {
    backendResponse = original;
  });
  backendResponse = async () => {
    throw new Error("net::ERR_NAME_NOT_RESOLVED");
  };
  const unreachable = await handlers.get("cloud-transcribe")(event, new Uint8Array(64).buffer, {});
  assert.equal(unreachable.success, false);
  assert.equal(unreachable.code, "PROVIDER_UNREACHABLE");
  assert.equal(unreachable.messageKey, "providerErrors.unreachable");
  assert.deepEqual(unreachable.messageParams, { provider: "OpenWhispr" });

  // An answer from the server keeps its own message and status.
  backendResponse = async () =>
    Response.json({ error: "Upstream getaddrinfo ENOTFOUND stt.test" }, { status: 502 });
  const answered = await handlers.get("cloud-transcribe")(event, new Uint8Array(64).buffer, {});
  assert.equal(answered.success, false);
  assert.equal(answered.messageKey, undefined);
  assert.equal(answered.status, 502);
});

test("warmups landing together mint one session and share its unused socket", async () => {
  await handlers.get("dictation-realtime-stop")();
  let mints = 0;
  backendResponse = async () => {
    mints += 1;
    return Response.json(cloudSession);
  };
  const socketsBefore = opened;

  // Both post-dictation re-warm paths fire at once.
  const [first, second] = await Promise.all([
    handlers.get("dictation-realtime-warmup")(event, managedOptions),
    handlers.get("dictation-realtime-warmup")(event, managedOptions),
  ]);
  assert.equal(first.success, true);
  assert.deepEqual(second, { success: true, alreadyWarm: true });
  assert.equal(mints, 1);
  assert.equal(opened, socketsBefore + 1);

  // The dictation itself rides the warm socket.
  assert.equal(
    (await handlers.get("dictation-realtime-start")(event, managedOptions)).success,
    true
  );
  assert.equal(mints, 1);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  assert.equal((await handlers.get("dictation-realtime-finalize")()).success, true);
  await handlers.get("dictation-realtime-stop")();
});

test("a start in another language still rides the warm socket", async () => {
  await handlers.get("dictation-realtime-stop")();
  let mints = 0;
  backendResponse = async () => {
    mints += 1;
    return Response.json(cloudSession);
  };

  // Orukeet detects the language itself, so a translation dictation or an
  // Auto setting must not spend a second single-use GPU token.
  await handlers.get("dictation-realtime-warmup")(event, { ...managedOptions, language: "en" });
  const warm = target._dictationStreaming;
  await handlers.get("dictation-realtime-start")(event, { ...managedOptions, language: "de" });

  assert.equal(mints, 1);
  assert.equal(target._dictationStreaming, warm);
  await handlers.get("dictation-realtime-stop")();
});

test("after a renderer reload, a warmup never reuses a socket that has already carried audio", async () => {
  await handlers.get("dictation-realtime-stop")();
  let mints = 0;
  backendResponse = async () => {
    mints += 1;
    return Response.json(cloudSession);
  };

  await handlers.get("dictation-realtime-start")(event, managedOptions);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const used = target._dictationStreaming;
  // Only a renderer reloaded mid-recording leaves a used socket with no stop.
  event.sender.emit("did-start-loading");
  const warmup = await handlers.get("dictation-realtime-warmup")(event, managedOptions);

  assert.equal(warmup.success, true);
  assert.equal(warmup.alreadyWarm, undefined);
  assert.equal(mints, 2);
  assert.notEqual(target._dictationStreaming, used);
  await handlers.get("dictation-realtime-stop")();
});

test("an idle Hosted STT warm socket closes after 60 seconds and start cancels expiry", async () => {
  await handlers.get("dictation-realtime-stop")();
  backendResponse = async () => Response.json(cloudSession);
  await handlers.get("dictation-realtime-warmup")(event, managedOptions);
  const first = target._dictationStreaming;
  assert.equal(target._dictationIdleTimer._idleTimeout, 60000);

  // Exercise the registered expiry callback without advancing WebSocket timers.
  const expire = target._dictationIdleTimer._onTimeout;
  clearTimeout(target._dictationIdleTimer);
  expire();
  assert.equal(first.isConnected, false);
  assert.equal(target._dictationStreaming, null);
  await handlers.get("dictation-realtime-warmup")(event, managedOptions);
  assert.ok(target._dictationIdleTimer);
  await handlers.get("dictation-realtime-start")(event, managedOptions);
  assert.equal(target._dictationIdleTimer, null);
  assert.equal(target._dictationStreaming.isConnected, true);
  await handlers.get("dictation-realtime-stop")();
});

test("pipeline options reach minting through IPC warmup and changed options replace the cached connection", async () => {
  await handlers.get("dictation-realtime-stop")();
  const calls = [];
  backendResponse = async (url, request) => {
    assert.ok(url.endsWith("pipeline-session"));
    const body = JSON.parse(request.body);
    calls.push(body);
    return Response.json({
      ...cloudSession,
      baseUrl: "https://orukeet.gizmovoice.ai/preview/gemma12",
      websocketUrl: "wss://orukeet.gizmovoice.ai/preview/gemma12/v1/pipeline/stream",
      protocol: "orukeet.pipeline.v2",
      cleanup: true,
      cleanupModel: "gemma-4-12b",
      requireAccountLimits: true,
    });
  };
  const first = { customDictionary: ["Orukeet"], customPrompt: "Keep names." };
  assert.equal(
    (
      await handlers.get("dictation-realtime-warmup")(event, {
        ...managedOptions,
        pipelineOptions: first,
      })
    ).success,
    true
  );
  assert.equal(
    (
      await handlers.get("dictation-realtime-start")(event, {
        ...managedOptions,
        pipelineOptions: first,
      })
    ).success,
    true
  );
  assert.equal(calls.length, 1);
  const second = { ...first, customDictionary: ["Chad"] };
  assert.equal(
    (
      await handlers.get("dictation-realtime-start")(event, {
        ...managedOptions,
        pipelineOptions: second,
      })
    ).success,
    true
  );
  assert.deepEqual(
    calls.map((entry) => entry.cleanupOptions),
    [first, second]
  );
  await handlers.get("dictation-realtime-stop")();
});

test("get-stt-config normalizes wire provider and experiment keys to hostedStt fields", async () => {
  backendResponse = async () =>
    Response.json({
      success: true,
      dictation: { mode: "streaming" },
      streamingProvider: "orukeet",
      orukeetPipeline: "gemma12",
      orukeetLanguageRouting: "shadow",
    });
  const config = await handlers.get("get-stt-config")(event);
  assert.deepEqual(config, {
    success: true,
    dictation: { mode: "streaming" },
    streamingProvider: "hosted-stt",
    hostedSttPipeline: "gemma12",
    hostedSttLanguageRouting: "shadow",
  });
});

test("server telemetry survives streaming usage, fallback upload and cloud cleanup IPC", async () => {
  const metadata = {
    hostedSttLanguageRouting: {
      version: 1,
      mode: "shadow",
      supportedScore: 0.02,
      selectedFallback: false,
    },
    hostedSttCleanup: {
      status: "complete",
      model: "gemma-4-12b",
      inputTokens: 40,
      outputTokens: 8,
      processingMs: 220,
    },
  };
  const bodies = [];
  backendResponse = async (url, request) => {
    bodies.push([url, request.body]);
    return Response.json({ text: "result", recorded: true });
  };
  await handlers.get("cloud-streaming-usage")(event, "raw", 6, metadata);
  await handlers.get("cloud-reason")(event, "raw", { purpose: "cleanup", ...metadata });
  await handlers.get("cloud-transcribe")(event, new Uint8Array(64).buffer, {
    streamingFallbackReason: "language_supported_score_low",
    ...metadata,
  });
  for (const [, body] of bodies.slice(0, 2)) {
    const parsed = JSON.parse(body);
    assert.deepEqual(parsed.orukeetLanguageRouting, metadata.hostedSttLanguageRouting);
    assert.deepEqual(parsed.orukeetCleanup, metadata.hostedSttCleanup);
  }
  const multipart = Buffer.from(bodies[2][1]).toString("latin1");
  assert.ok(multipart.includes(JSON.stringify(metadata.hostedSttLanguageRouting)));
  assert.ok(multipart.includes(JSON.stringify(metadata.hostedSttCleanup)));
  assert.match(multipart, /language_supported_score_low/);
  assert.doesNotMatch(multipart, /\[object Object\]/);
});

const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const until = async (condition) => {
  for (let attempt = 0; attempt < 2000 && !condition(); attempt++) await nextTick();
  assert.ok(condition());
};
// Each mint waits until the test answers it, so a warmup can be held mid-connect.
const holdMints = () => {
  const mints = [];
  backendResponse = () => new Promise((resolve) => mints.push(resolve));
  return { mints, answered: 0 };
};
const answerNext = (held) => {
  held.answered += 1;
  held.mints.shift()(Response.json(cloudSession));
};

test("a start during a warmup rides that connection", async () => {
  await handlers.get("dictation-realtime-stop")();
  const held = holdMints();
  const warmup = handlers.get("dictation-realtime-warmup")(event, managedOptions);
  await until(() => held.mints.length === 1);

  const start = handlers.get("dictation-realtime-start")(event, managedOptions);
  answerNext(held);
  await warmup;
  assert.equal((await start).success, true);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));

  const final = await handlers.get("dictation-realtime-finalize")();
  assert.equal(final.text, "Recorded 640 bytes");
  assert.equal(held.answered, 1);
  await handlers.get("dictation-realtime-stop")();
});

test("a start redials when the warmup it waited for was opened for another route", async () => {
  await handlers.get("dictation-realtime-stop")();
  const held = holdMints();
  const warmup = handlers.get("dictation-realtime-warmup")(event, managedOptions);
  await until(() => held.mints.length === 1);

  const start = handlers.get("dictation-realtime-start")(event, {
    ...managedOptions,
    baseUrl: "https://another-route.test",
  });
  answerNext(held);
  await warmup;
  await until(() => held.mints.length === 1);
  answerNext(held);
  assert.equal((await start).success, true);
  assert.equal(held.answered, 2);
  await handlers.get("dictation-realtime-stop")();
});

test("a start redials when the warmup it waited for failed", async () => {
  await handlers.get("dictation-realtime-stop")();
  const held = holdMints();
  const warmup = handlers.get("dictation-realtime-warmup")(event, managedOptions);
  await until(() => held.mints.length === 1);

  const start = handlers.get("dictation-realtime-start")(event, managedOptions);
  held.mints.shift()(Response.json({ error: "outage" }, { status: 503 }));
  assert.equal((await warmup).success, false);
  await until(() => held.mints.length === 1);
  answerNext(held);
  assert.equal((await start).success, true);
  await handlers.get("dictation-realtime-stop")();
});

test("re-warms queued behind a start leave its recording alone", async () => {
  await handlers.get("dictation-realtime-stop")();
  const held = holdMints();
  const firstWarmup = handlers.get("dictation-realtime-warmup")(event, managedOptions);
  const secondWarmup = handlers.get("dictation-realtime-warmup")(event, managedOptions);
  await until(() => held.mints.length === 1);

  const start = handlers.get("dictation-realtime-start")(event, managedOptions);
  answerNext(held);
  await firstWarmup;
  assert.equal((await start).success, true);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(32000));
  const recording = target._dictationStreaming;

  assert.equal((await secondWarmup).success, true);
  assert.equal(target._dictationStreaming, recording);
  assert.equal(held.answered, 1);
  assert.equal(target._dictationIdleTimer, null, "a recording must not expire as idle");

  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  assert.equal((await handlers.get("dictation-realtime-finalize")()).text, "Recorded 32640 bytes");
  await handlers.get("dictation-realtime-stop")();
});

test("a warmup during a recording changes nothing, and warmups resume after its stop", async () => {
  await handlers.get("dictation-realtime-stop")();
  let mints = 0;
  backendResponse = async () => {
    mints += 1;
    return Response.json(cloudSession);
  };
  assert.equal(
    (await handlers.get("dictation-realtime-start")(event, managedOptions)).success,
    true
  );
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const recording = target._dictationStreaming;

  await handlers.get("dictation-realtime-warmup")(event, {
    ...managedOptions,
    baseUrl: "https://another-route.test",
  });
  assert.equal(target._dictationStreaming, recording);
  assert.equal(target._dictationIdleTimer, null);
  assert.equal(mints, 1);

  await handlers.get("dictation-realtime-stop")();
  await handlers.get("dictation-realtime-warmup")(event, managedOptions);
  assert.equal(mints, 2);
  assert.notEqual(target._dictationIdleTimer, null);
  await handlers.get("dictation-realtime-stop")();
});

test("a failed start hands the connection back to warmups", async () => {
  await handlers.get("dictation-realtime-stop")();
  backendResponse = async () => Response.json({ error: "outage" }, { status: 503 });
  assert.equal(
    (await handlers.get("dictation-realtime-start")(event, managedOptions)).success,
    false
  );

  let mints = 0;
  backendResponse = async () => {
    mints += 1;
    return Response.json(cloudSession);
  };
  await handlers.get("dictation-realtime-warmup")(event, managedOptions);
  assert.equal(mints, 1);
  await handlers.get("dictation-realtime-stop")();
});

test("a stop during a start waiting on a warmup opens no new session", async () => {
  await handlers.get("dictation-realtime-stop")();
  const held = holdMints();
  const socketsBefore = opened;
  const warmup = handlers.get("dictation-realtime-warmup")(event, managedOptions);
  await until(() => held.mints.length === 1);

  const start = handlers.get("dictation-realtime-start")(event, managedOptions);
  await nextTick();
  await handlers.get("dictation-realtime-stop")();
  answerNext(held);
  await warmup;

  assert.equal((await start).success, false);
  assert.equal(held.mints.length, 0);
  assert.equal(opened, socketsBefore);
  assert.equal(target._dictationStreaming, null);
});

const selfHostedOptions = { ...managedOptions, mode: "byok", baseUrl: cloudSession.baseUrl };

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
      ...managedOptions,
      mode: "byok",
      baseUrl: cloudSession.baseUrl,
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
      ...managedOptions,
      mode: "byok",
      baseUrl: cloudSession.baseUrl,
      transcriptionMode,
    });
  assert.equal((await start("providers")).success, true);
  assert.equal((await start("self-hosted")).success, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers["x-api-key"], "self-hosted-only");
});
