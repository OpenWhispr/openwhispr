const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const vm = require("node:vm");
const {
  SELF_HOSTED_MEETING_MAX_PCM16K_BYTES,
  SELF_HOSTED_MEETING_URL_INVALID,
  SELF_HOSTED_MEETING_URL_MISSING,
  isTransientSelfHostedMeetingError,
  requeueSelfHostedEntries,
  resolveSelfHostedMeetingRoute,
  slicePcm16kBuffers,
  transcribeSelfHostedMeetingChunk,
} = require("../../src/helpers/selfHostedMeetingTranscription.js");
const {
  parseSelfHostedSttHeaders,
  selfHostedSttRequest,
} = require("../../src/helpers/selfHostedSttHeaders.js");
const { PROVIDER_ERROR_CODES } = require("../../src/helpers/providerHttpErrors.js");
const { pcm16ToWav } = require("../../src/utils/audioUtils");
const { joinTranscriptSegments } = require("../../src/utils/transcriptJoiner.js");
const { computeChunkStats, resolveMicChunkAction } = require("../../src/helpers/meetingMicGate");
const {
  bufferEntriesDurationMs,
  MAX_FRESH_CHUNK_MS,
  silenceEchoWindows,
  localBufferEntry,
  describeLocalChunk,
} = require("../../src/helpers/meetingLocalChunk");
const {
  fragmentFilterLanguages,
  isWrongScriptFragment,
} = require("../../src/helpers/meetingFragmentFilter");
const { defaultDevicePolicy } = require("../../src/helpers/managedDevicePolicy");
const { productOperationAllowed, realtimeSelection } = require("../../src/helpers/productPolicy");
const { makeSine, toInt16Buffer } = require("./harness/pcmFixtures");

const loadRouteResolver = () => import("../../src/helpers/transcriptionRoute.ts");

const ipcSource = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
const sliceBetween = (startMarker, endMarker) => {
  const start = ipcSource.indexOf(startMarker);
  const end = ipcSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return ipcSource.slice(start, end);
};

test("resolveSelfHostedMeetingRoute normalizes private/Tailscale/HTTPS URLs and rejects public HTTP", async () => {
  const { resolveTranscriptionRoute } = await loadRouteResolver();

  const cases = [
    ["http://127.0.0.1:8104", "http://127.0.0.1:8104/audio/transcriptions"],
    ["http://192.168.1.50:4000/v1/", "http://192.168.1.50:4000/v1/audio/transcriptions"],
    [
      "http://100.64.0.10:4000/v1/audio/transcriptions",
      "http://100.64.0.10:4000/v1/audio/transcriptions",
    ],
    ["http://stt.tailnet.ts.net:4000/v1", "http://stt.tailnet.ts.net:4000/v1/audio/transcriptions"],
    ["http://whisper.local:8080/v1", "http://whisper.local:8080/v1/audio/transcriptions"],
    [
      "https://stt.example.com/v1/models?api-version=1",
      "https://stt.example.com/v1/audio/transcriptions?api-version=1",
    ],
  ];
  for (const [baseUrl, expected] of cases) {
    const route = resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, {
      baseUrl,
      model: "self-hosted-asr",
      language: "en",
    });
    assert.equal(route.endpoint, expected, baseUrl);
    assert.equal(route.model, "self-hosted-asr");
    assert.equal(route.language, "en");
    assert.deepEqual(route.auth, { scheme: "none", keyRef: null });
  }

  // Azure resource URL routes through transcriptionRoute's deployment builder.
  const azure = resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, {
    baseUrl: "https://myresource.openai.azure.com",
    model: "whisper-deploy",
    language: "auto",
  });
  assert.match(
    azure.endpoint,
    /^https:\/\/myresource\.openai\.azure\.com\/openai\/deployments\/whisper-deploy\/audio\/transcriptions\?api-version=/
  );
  assert.equal(azure.language, undefined);

  // Empty model stays null (never defaults to whisper-1), and Orukeet model never
  // opts Note Recording into sending the custom API key.
  const emptyModel = resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, {
    baseUrl: "http://127.0.0.1:8104/v1",
    model: "   ",
  });
  assert.equal(emptyModel.model, null);
  const orukeetModel = resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, {
    baseUrl: "http://127.0.0.1:8104/v1",
    model: "orukeet-v0.1.0",
  });
  assert.deepEqual(orukeetModel.auth, { scheme: "none", keyRef: null });

  // Negative controls: missing URL, public cleartext HTTP, non-HTTP schemes.
  assert.throws(
    () => resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, { baseUrl: "   " }),
    (err) =>
      err.code === SELF_HOSTED_MEETING_URL_MISSING &&
      err.messageKey === "notes.actions.errors.noEndpoint"
  );
  for (const invalid of [
    "http://stt.example.com/v1",
    "http://8.8.8.8:8080/v1",
    "ftp://127.0.0.1:8080/v1",
    "not-a-url",
  ]) {
    assert.throws(
      () => resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, { baseUrl: invalid }),
      (err) =>
        err.code === SELF_HOSTED_MEETING_URL_INVALID &&
        err.messageKey === "hooks.audioRecording.errorDescriptions.customEndpointInvalid",
      invalid
    );
  }
});

test("transcribeSelfHostedMeetingChunk sends WAV + meeting headers only and never leaks custom key or dictation headers", async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "  Hello meeting  " }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const { resolveTranscriptionRoute } = await loadRouteResolver();
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const wav = pcm16ToWav(toInt16Buffer(makeSine({ durationMs: 250, sampleRate: 16000 })));
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);

  // Stored headers include a dictation secret that must never reach the meeting server.
  const stored = JSON.stringify({
    dictation: [{ name: "X-Dictation-Secret", value: "dictation-only" }],
    meeting: [{ name: "X-Meeting-Gateway", value: "meeting-ok" }],
  });
  const meetingRows = parseSelfHostedSttHeaders(stored).meeting;

  const route = resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, {
    baseUrl,
    model: "self-hosted-asr",
    language: "it",
  });
  const result = await transcribeSelfHostedMeetingChunk({
    wavBuffer: wav,
    route,
    request: selfHostedSttRequest(meetingRows),
  });

  assert.deepEqual(result, { success: true, text: "Hello meeting" });
  assert.equal(received.length, 1);
  assert.equal(received[0].method, "POST");
  assert.equal(received[0].url, "/v1/audio/transcriptions");
  assert.equal(received[0].headers["x-meeting-gateway"], "meeting-ok");
  assert.equal(received[0].headers["x-dictation-secret"], undefined);
  assert.equal(received[0].headers.authorization, undefined);
  const bodyStr = received[0].body.toString("latin1");
  assert.ok(bodyStr.includes('name="model"'));
  assert.ok(bodyStr.includes("self-hosted-asr"));
  assert.ok(bodyStr.includes('name="language"'));
  assert.ok(bodyStr.includes("\r\n\r\nit\r\n"));
  assert.ok(bodyStr.includes("RIFF") && bodyStr.includes("WAVE"));

  // Empty model & auto language omit both multipart fields (never sends whisper-1).
  const minimalRoute = resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, {
    baseUrl,
    model: "",
    language: "auto",
  });
  await transcribeSelfHostedMeetingChunk({
    wavBuffer: wav,
    route: minimalRoute,
    request: selfHostedSttRequest([]),
  });
  const secondBody = received[1].body.toString("latin1");
  assert.equal(secondBody.includes('name="model"'), false);
  assert.equal(secondBody.includes("whisper-1"), false);
  assert.equal(secondBody.includes('name="language"'), false);
});

test("transcribeSelfHostedMeetingChunk handles plain text, malformed JSON, and punctuation-only replies", async () => {
  const route = { endpoint: "http://127.0.0.1:8104/v1/audio/transcriptions", model: null };
  const request = { headers: {}, redirect: "follow" };
  const wav = Buffer.from("RIFF");

  const plain = await transcribeSelfHostedMeetingChunk({
    wavBuffer: wav,
    route,
    request,
    fetchImpl: async () =>
      new Response("Plain transcript line\n", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
  });
  assert.deepEqual(plain, { success: true, text: "Plain transcript line" });

  // Malformed JSON on a 2xx JSON response degrades to empty text, not a SyntaxError toast.
  const brokenJson = await transcribeSelfHostedMeetingChunk({
    wavBuffer: wav,
    route,
    request,
    fetchImpl: async () =>
      new Response("{not-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.deepEqual(brokenJson, { success: true, text: "" });

  // Punctuation-only and engine silence markers from quiet audio are dropped.
  for (const filler of [".", "...", " , ! ? ", "[BLANK_AUDIO]", " [ blank_audio ] ", "[pause]"]) {
    const res = await transcribeSelfHostedMeetingChunk({
      wavBuffer: wav,
      route,
      request,
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: filler }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    assert.deepEqual(res, { success: true, text: "" }, filler);
  }
});

test("transcribeSelfHostedMeetingChunk classifies HTTP/network/redirect/timeout failures without leaking raw bodies", async (t) => {
  const route = { endpoint: "http://127.0.0.1:8104/v1/audio/transcriptions", model: "my-asr" };
  const request = { headers: {}, redirect: "follow" };
  const wav = Buffer.from("RIFF");

  // 500 with sensitive raw server body: message is clean provider copy, secret redacted in details.
  await assert.rejects(
    () =>
      transcribeSelfHostedMeetingChunk({
        wavBuffer: wav,
        route,
        request,
        fetchImpl: async () =>
          new Response("Traceback: Bearer super-secret-token internal-db-crash", { status: 500 }),
      }),
    (err) => {
      assert.equal(err.code, PROVIDER_ERROR_CODES.UNAVAILABLE);
      assert.equal(err.messageKey, "providerErrors.selfHosted.unavailable");
      assert.doesNotMatch(err.message, /Traceback|internal-db-crash|super-secret-token/);
      assert.doesNotMatch(err.technicalDetails.underlyingError, /super-secret-token/);
      assert.equal(isTransientSelfHostedMeetingError(err), true);
      return true;
    }
  );

  // 401 is non-transient auth failure.
  await assert.rejects(
    () =>
      transcribeSelfHostedMeetingChunk({
        wavBuffer: wav,
        route,
        request,
        fetchImpl: async () => new Response('{"error":"unauthorized"}', { status: 401 }),
      }),
    (err) => {
      assert.equal(err.code, PROVIDER_ERROR_CODES.AUTH_FAILED);
      assert.equal(isTransientSelfHostedMeetingError(err), false);
      return true;
    }
  );

  // 404 without model signal is generic PROVIDER_ERROR on self-hosted (wrong URL); with model signal is MODEL_NOT_FOUND.
  await assert.rejects(
    () =>
      transcribeSelfHostedMeetingChunk({
        wavBuffer: wav,
        route,
        request,
        fetchImpl: async () => new Response("not found", { status: 404 }),
      }),
    (err) => err.code === PROVIDER_ERROR_CODES.ERROR && !isTransientSelfHostedMeetingError(err)
  );
  await assert.rejects(
    () =>
      transcribeSelfHostedMeetingChunk({
        wavBuffer: wav,
        route,
        request,
        fetchImpl: async () => new Response('{"error":"model not found"}', { status: 404 }),
      }),
    (err) => err.code === PROVIDER_ERROR_CODES.MODEL_NOT_FOUND
  );

  // Redirect with custom headers is refused via redirect: "error" -> PROVIDER_REDIRECTED.
  let destinationCalls = 0;
  const destination = http.createServer((_req, res) => {
    destinationCalls += 1;
    res.end('{"text":"never"}');
  });
  await new Promise((resolve) => destination.listen(0, "127.0.0.1", resolve));
  const redirector = http.createServer((_req, res) => {
    res.writeHead(302, {
      Location: `http://127.0.0.1:${destination.address().port}/v1/audio/transcriptions`,
    });
    res.end();
  });
  await new Promise((resolve) => redirector.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of [redirector, destination]) {
      s.closeAllConnections();
      s.close();
    }
  });
  await assert.rejects(
    () =>
      transcribeSelfHostedMeetingChunk({
        wavBuffer: wav,
        route: {
          endpoint: `http://127.0.0.1:${redirector.address().port}/v1/audio/transcriptions`,
          model: "my-asr",
        },
        request: selfHostedSttRequest([{ name: "X-API-Key", value: "header-secret" }]),
      }),
    (err) =>
      err.code === PROVIDER_ERROR_CODES.REDIRECTED &&
      err.messageKey === "providerErrors.selfHosted.redirected"
  );
  assert.equal(destinationCalls, 0);

  // Hung server times out cleanly into PROVIDER_TIMEOUT (transient).
  const hung = http.createServer(() => {});
  await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    hung.closeAllConnections();
    hung.close();
  });
  await assert.rejects(
    () =>
      transcribeSelfHostedMeetingChunk({
        wavBuffer: wav,
        route: {
          endpoint: `http://127.0.0.1:${hung.address().port}/v1/audio/transcriptions`,
          model: null,
        },
        request,
        timeoutMs: 80,
      }),
    (err) =>
      err.code === PROVIDER_ERROR_CODES.TIMEOUT &&
      err.messageKey === "providerErrors.selfHosted.timeout" &&
      isTransientSelfHostedMeetingError(err)
  );

  // Session abort cancels a hung request immediately as AbortError (not a provider failure toast).
  const abort = new AbortController();
  const pending = transcribeSelfHostedMeetingChunk({
    wavBuffer: wav,
    route: {
      endpoint: `http://127.0.0.1:${hung.address().port}/v1/audio/transcriptions`,
      model: null,
    },
    request,
    signal: abort.signal,
    timeoutMs: 30_000,
  });
  abort.abort();
  await assert.rejects(pending, (err) => err.name === "AbortError");
});

test("slicePcm16kBuffers splits oversized buffers into <=30 s sample-aligned slices", () => {
  const short = Buffer.alloc(16_000 * 2 * 5);
  assert.deepEqual(slicePcm16kBuffers(short), [short]);

  const sixtyFiveSeconds = Buffer.alloc(16_000 * 2 * 65);
  const slices = slicePcm16kBuffers(sixtyFiveSeconds);
  assert.equal(slices.length, 3);
  assert.equal(slices[0].length, SELF_HOSTED_MEETING_MAX_PCM16K_BYTES);
  assert.equal(slices[1].length, SELF_HOSTED_MEETING_MAX_PCM16K_BYTES);
  assert.equal(slices[2].length, 16_000 * 2 * 5);
  assert.equal(
    slices.reduce((sum, buf) => sum + buf.length, 0),
    sixtyFiveSeconds.length
  );

  // When speech crosses the 30 s limit after a clean pause at ~28 s, the cut snaps to the pause.
  const speechBefore = toInt16Buffer(
    makeSine({ durationMs: 27_800, sampleRate: 16000, amplitude: 0.35 })
  );
  const pause = Buffer.alloc(16_000 * 2 * 0.4); // 400 ms silence at 27.8–28.2 s
  const speechAcross30s = toInt16Buffer(
    makeSine({ durationMs: 6_000, sampleRate: 16000, amplitude: 0.35 })
  );
  const withPause = Buffer.concat([speechBefore, pause, speechAcross30s]);
  const pauseSlices = slicePcm16kBuffers(withPause);
  assert.equal(pauseSlices.length, 2);
  const firstSliceSec = pauseSlices[0].length / (16_000 * 2);
  assert.ok(
    firstSliceSec >= 27.8 && firstSliceSec <= 28.2,
    `expected cut inside 27.8–28.2s pause, got ${firstSliceSec}s`
  );
  assert.equal(pauseSlices[0].length + pauseSlices[1].length, withPause.length);
});

test("requeueSelfHostedEntries retries each entry at most once within a bounded byte budget", () => {
  const retried = new WeakSet();
  const a = { buffer: Buffer.alloc(100) };
  const b = { buffer: Buffer.alloc(100) };
  const newer = { buffer: Buffer.alloc(100) };

  // First transient failure keeps chronological order ahead of newly buffered audio.
  const first = requeueSelfHostedEntries([a, b], [newer], retried, 300);
  assert.deepEqual(first, [a, b, newer]);

  // Second transient failure drops already-retried entries and retries only the newer one.
  const second = requeueSelfHostedEntries(first, [], retried, 300);
  assert.deepEqual(second, [newer]);

  // Byte budget keeps the newest unretried entries that fit.
  const freshRetried = new WeakSet();
  const old = { buffer: Buffer.alloc(120) };
  const recent = { buffer: Buffer.alloc(120) };
  const capped = requeueSelfHostedEntries(
    [old, recent],
    [{ buffer: Buffer.alloc(100) }],
    freshRetried,
    250
  );
  assert.equal(capped.length, 2);
  assert.equal(capped[0], recent);
});

test("product policy classifies self-hosted meetings under self-hosted mode", () => {
  assert.deepEqual(realtimeSelection({ provider: "self-hosted" }), {
    mode: "self-hosted",
    provider: "self-hosted",
  });

  const allowSelfHosted = {
    ...defaultDevicePolicy(),
    success: true,
    managed: true,
    policy: {
      transcription: {
        allowedModes: ["self-hosted", "local"],
        allowedProviders: [],
        allowLocal: true,
      },
    },
  };
  const disallowSelfHosted = {
    ...allowSelfHosted,
    policy: {
      transcription: {
        allowedModes: ["local"],
        allowedProviders: [],
        allowLocal: true,
      },
    },
  };

  assert.equal(
    productOperationAllowed(allowSelfHosted, "1.12.2", "meeting-transcription", [
      { provider: "self-hosted" },
    ]),
    true
  );
  assert.equal(
    productOperationAllowed(disallowSelfHosted, "1.12.2", "meeting-transcription", [
      { provider: "self-hosted" },
    ]),
    false
  );
});

// Exercises the real self-hosted meeting path sliced from ipcHandlers.js:
// dual-channel speaker attribution, silence gating, toast dedup, transient retry
// vs 4xx drop, localOnly stop with zero post-stop POSTs, and abort on stop.
function createSelfHostedMeetingHarness({ fetchImpl, localOnly = false, storedHeaders = "" } = {}) {
  const sent = [];
  const finalSegments = [];
  const broadcasts = [];
  const policyStops = [];
  let effectivePolicy = {
    ...defaultDevicePolicy(),
    success: true,
    managed: true,
    localOnly,
    policy: {
      transcription: {
        allowedModes: ["self-hosted", "local"],
        allowedProviders: [],
        allowLocal: true,
      },
    },
  };

  const win = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  const context = {
    Buffer,
    AbortController,
    AbortSignal,
    WeakSet,
    Set,
    Promise,
    Date,
    setImmediate,
    setTimeout,
    clearTimeout,
    setInterval: () => "timer",
    clearInterval: () => {},
    app: { getVersion: () => "1.12.2" },
    effectivePolicyManager: { getCurrent: () => effectivePolicy },
    productOperationAllowed,
    policyBlockedMessage: () => "Blocked by device policy",
    _audioFeaturePolicy: { activeFailure: () => null },
    _meetingAdmission: { activeRefusal: () => null },
    _activeLocalMeetingLease: null,
    _meetingMicStreaming: null,
    _meetingSystemStreaming: null,
    _remoteProductRetirement: new AbortController(),
    enterpriseStreamAborts: new Map(),
    activeUrlDownloads: new Map(),
    _enterpriseReasoningRequests: new Map(),
    abortDisallowedRequests: () => {},
    cancelWindowRequests: () => {},
    retireProductStream: () => {},
    retireStreaming: () => {},
    debugLogger: { debug() {}, warn() {}, error() {} },
    meetingDetectionEngine: {
      endRecordingSession: () => undefined,
      setUserRecording: () => {},
      beginRecordingSession: async () => {},
    },
    windowManager: { controlPanelWindow: null },
    activeMeetingSpeakerConfig: null,
    _startOrSkipDiarization: () => {},
    _resolveMeetingSpeakerIndexBase: () => 0,
    _resolveInitialMeetingSpeakerConfig: () => null,
    BrowserWindow: { fromWebContents: () => win },
    win,
    ALLOWED_MEETING_PROVIDERS: new Set(["local", "self-hosted"]),
    LOCAL_MEETING_CHUNK_INTERVAL_MS: 5000,
    LOCAL_MEETING_STOP_DRAIN_ERROR_LIMIT: 2,
    bufferEntriesDurationMs,
    MAX_FRESH_CHUNK_MS,
    silenceEchoWindows,
    localBufferEntry,
    describeLocalChunk,
    pcm16ToWav,
    joinTranscriptSegments,
    computeChunkStats,
    resolveMicChunkAction,
    isLocalModelPolicyRefusal: () => false,
    fragmentFilterLanguages,
    isWrongScriptFragment,
    isTransientSelfHostedMeetingError,
    requeueSelfHostedEntries,
    resolveSelfHostedMeetingRoute,
    slicePcm16kBuffers,
    transcribeSelfHostedMeetingChunk,
    selfHostedRequest: (surface) =>
      selfHostedSttRequest(parseSelfHostedSttHeaders(storedHeaders)[surface]),
    proxyFetch: fetchImpl,
    broadcastToWindows: (channel, payload) => broadcasts.push({ channel, payload }),
    policyMeetingStop: null,
    drainingMeetingStreams: new Map(),
    sent,
    finalSegments,
    policyStops,
  };

  vm.createContext(context);
  vm.runInContext(
    `
    let meetingLocalMode = false;
    let meetingLocalTimer = null;
    let meetingLocalWin = null;
    let meetingLocalBuffers = { mic: [], system: [] };
    let meetingLocalTranscript = "";
    let meetingLocalProvider = null;
    let meetingLocalModel = null;
    let meetingLocalLanguage = null;
    let meetingSelfHostedConfig = null;
    let meetingLocalTranscribePromise = null;
    const decodingLocalAudioStart = { mic: null, system: null };
    let meetingDiarizationSegments = [];
    let meetingLiveIdentifications = [];
    let meetingRetractedMicSegments = [];
    let meetingLiveSpeakerState = null;
    let meetingLiveSpeakerStartedAt = null;
    let meetingReclusterTimer = null;
    let meetingOneOnOneAttendee = null;
    let meetingOneOnOneProfileBound = false;
    let meetingOneOnOneConfirmedTurns = 0;
    let meetingOneOnOneConfirmedSeconds = 0;
    let meetingNoteId = null;
    let meetingSpeakerIndexBase = 0;
    let meetingStartedAt = null;
    let meetingConnectionOptions = null;
    let meetingConnectionWin = null;
    let meetingConnectionKey = null;
    let meetingReconnectCount = 0;
    let meetingReconnectedAt = 0;
    let meetingFatalErrorSent = false;
    let meetingTranscriptionPreparePromise = null;
    let meetingTranscriptionPrepareInProgress = false;
    let meetingTranscriptionStartInProgress = false;
    let meetingRemoteConnectInProgress = false;
    let meetingDiarizationStream = null;
    let meetingDiarizationStartedAt = null;
    let meetingMicDiarizationStream = null;
    let meetingMicDiarizationStartedAt = null;
    let meetingSystemAudioHeard = false;
    let meetingAnySystemAudioHeard = false;
    let meetingPendingMicChunks = [];
    let meetingSystemChunkReceivedAt = null;
    let meetingAecEnabled = false;

    const noop = () => {};
    const asyncNoop = async () => {};
    const clearMeetingSystemAudioSilenceTimer = noop;
    const stopMeetingSystemAudioWatchdog = noop;
    const armMeetingSystemAudioSilenceTimer = noop;
    const startMeetingSystemAudioWatchdog = noop;
    const resetPendingMicFinals = noop;
    const flushPendingMeetingMicChunks = noop;
    const flushPendingMicFinals = noop;
    const setMeetingSystemAudioStrategy = noop;
    const stopMeetingAec = asyncNoop;
    const startMeetingAec = asyncNoop;
    const stopLiveSpeakerIdentification = async () => null;
    const startLiveSpeakerIdentification = asyncNoop;
    const disconnectMeetingStreaming = asyncNoop;
    const stopMeetingReconnect = noop;
    const discardMeetingPcm = asyncNoop;
    const meetingSystemAudioHandover = { reset: noop };
    const meetingSustainedSystemAudio = { reset: noop };
    const meetingEchoLeakDetector = { reset: noop, isSystemSpeaking: () => false };
    const resolveOneOnOneAttendeeForNote = () => null;
    const isMeetingStreamingConnected = () => false;
    const getMeetingConnectionKey = () => "self-hosted";
    const getMeetingSystemAudioPlan = async () => ({ mode: "loopback", strategy: "loopback" });
    const startMeetingSystemAudio = async (_e, mode, strategy) => ({
      systemAudioMode: mode,
      systemAudioStrategy: strategy,
    });
    const assertMeetingCredential = noop;
    const assertMeetingAllowed = noop;
    const resolveEnterpriseMeetingOptions = async (_e, options) => options;
    const downsample24kTo16k = (pcm) => pcm;
    const removePendingMicFinalsFor = () => [];
    const removeRacingMicEntriesFor = () => [];
    const hasRiskyMicDuplicateProfile = () => false;
    const shouldSuppressMicTranscriptSegment = () => ({ suppress: false });
    const shouldSkipDuplicateMicSegment = () => false;
    const sendMeetingFinalSegment = (segment) => {
      finalSegments.push(segment);
      meetingLocalTranscript = meetingLocalTranscript
        ? meetingLocalTranscript + "\\n" + segment.text
        : segment.text;
    };
    const captureMeetingDiarizationState = async () => ({
      diarizationPcmPath: null,
      diarizationSegments: [],
      retractedSegments: [],
      diarizationStartedAt: null,
      diarizedSource: "system",
    });
    const buildOrderedTranscriptText = () => "";
    const toPolicyFailure = (error) => ({
      success: false,
      error: error.message,
      code: error.code,
      messageKey: error.messageKey,
    });

    const assertMeetingProductAllowed = ${sliceBetween(
      "const assertMeetingProductAllowed = (options) => {",
      "const getMeetingSystemAudioCapabilityMode"
    ).replace(/^const assertMeetingProductAllowed = /, "")}

    ${sliceBetween("const transcribeLocalMeetingChunk =", "let dictationPreviewMode =")}

    const meetingTranscriptionLifecycle = {
      stopSession: (_id, reason) => {
        policyStops.push(reason);
        return stopMeetingTranscription(undefined, reason);
      },
    };

    ${sliceBetween("this._stopMeetingForPolicy =", "const meetingUsageMeter =")}

    this._isRemoteMeetingStartInProgress = () => meetingRemoteConnectInProgress;
    this._isSelfHostedMeetingActive = () =>
      meetingLocalMode && meetingLocalProvider === "self-hosted";

    const stopRemoteProductWork = function () {
      ${sliceBetween("_stopRemoteProductWork() {", "_retireDisallowedProductWork(snapshot)")
        .replace(/^_stopRemoteProductWork\(\)\s*\{/, "")
        .replace(/\}\s*$/, "")}
    };

    globalThis.api = {
      startSelfHosted(route, options) {
        meetingConnectionOptions = options;
        meetingConnectionWin = win;
        meetingLocalMode = true;
        meetingLocalProvider = "self-hosted";
        meetingLocalModel = null;
        meetingLocalLanguage = options.language || null;
        meetingSelfHostedConfig = {
          route,
          options,
          abort: new AbortController(),
          retried: new WeakSet(),
          reportedCode: null,
        };
        meetingLocalWin = win;
        meetingLocalBuffers = { mic: [], system: [] };
        meetingLocalTranscript = "";
      },
      pushAudio(source, pcm) {
        meetingLocalBuffers[source].push(localBufferEntry(pcm, { capturedAt: 1000 }));
      },
      flush: () => transcribeAllLocalBuffers(),
      stop: (reason = "user") => stopMeetingTranscription(undefined, reason),
      stopRemote: () => stopRemoteProductWork.call(globalThis),
      state: () => ({
        meetingLocalMode,
        meetingLocalModel,
        meetingConnectionOptions,
        pendingSystem: meetingLocalBuffers.system.length,
        pendingMic: meetingLocalBuffers.mic.length,
      }),
    };
    `,
    context
  );

  return {
    api: context.api,
    sent,
    finalSegments,
    broadcasts,
    policyStops,
    setLocalOnly(value) {
      effectivePolicy = { ...effectivePolicy, localOnly: value };
    },
  };
}

test("live self-hosted meeting loop attributes dual channels, skips silence, deduplicates errors, retries transient failures, and stops cleanly on localOnly", async () => {
  const audible = toInt16Buffer(makeSine({ durationMs: 500, sampleRate: 16000, amplitude: 0.4 }));
  const silent = Buffer.alloc(audible.length);
  const route = {
    endpoint: "http://127.0.0.1:8104/v1/audio/transcriptions",
    model: "self-hosted-asr",
    language: "en",
  };
  const options = { provider: "self-hosted", baseUrl: "http://127.0.0.1:8104/v1" };

  let responses = [
    async () => new Response(JSON.stringify({ text: "Remote speaker" }), { status: 200 }),
    async () => new Response(JSON.stringify({ text: "Local mic" }), { status: 200 }),
    async () => new Response(JSON.stringify({ text: "Final sentence" }), { status: 200 }),
  ];
  let fetchCalls = 0;
  const h = createSelfHostedMeetingHarness({
    fetchImpl: async (...args) => {
      fetchCalls += 1;
      return responses.shift()(...args);
    },
  });

  h.api.startSelfHosted(route, options);
  assert.equal(
    h.api.state().meetingLocalModel,
    null,
    "never puts server model in meetingLocalModel"
  );

  // Pure silence on both channels makes zero POSTs.
  h.api.pushAudio("system", silent);
  h.api.pushAudio("mic", silent);
  await h.api.flush();
  assert.equal(fetchCalls, 0);

  // Dual-channel audible chunks transcribe system first, then mic, preserving attribution.
  h.api.pushAudio("system", audible);
  h.api.pushAudio("mic", audible);
  await h.api.flush();
  assert.equal(fetchCalls, 2);
  assert.deepEqual(
    h.finalSegments.map((s) => ({ source: s.source, text: s.text })),
    [
      { source: "system", text: "Remote speaker" },
      { source: "mic", text: "Local mic" },
    ]
  );

  // User stop flushes buffered audio and clears connection options so later policy
  // updates never mistake the finished session for an active recording.
  h.api.pushAudio("system", audible);
  const stopResult = await h.api.stop("user");
  assert.equal(stopResult.success, true);
  assert.equal(fetchCalls, 3);
  assert.equal(h.finalSegments[2].text, "Final sentence");
  assert.equal(h.api.state().meetingLocalMode, false);
  assert.equal(h.api.state().meetingConnectionOptions, null);

  // The flush retries a transient 503 once, then drops it, with one toast for both; 401 never retries.
  fetchCalls = 0;
  responses = [
    async () => new Response("server restarting", { status: 503 }),
    async () => new Response("still restarting", { status: 503 }),
    async () => new Response(JSON.stringify({ text: "Recovered" }), { status: 200 }),
    async () => new Response('{"error":"unauthorized"}', { status: 401 }),
  ];
  h.sent.length = 0;
  h.finalSegments.length = 0;
  h.api.startSelfHosted(route, options);
  h.api.pushAudio("system", audible);
  await h.api.flush();
  assert.equal(fetchCalls, 2, "retried once on transient 503");
  assert.equal(h.api.state().pendingSystem, 0, "dropped after single retry");
  assert.equal(h.sent.length, 1, "same error code suppressed while server stays down");
  assert.doesNotMatch(h.sent[0].payload, /server restarting/);

  // Once a chunk succeeds, a subsequent error is reported again; 401 never requeues.
  h.api.pushAudio("system", audible);
  await h.api.flush();
  assert.equal(h.finalSegments[0].text, "Recovered");
  h.api.pushAudio("system", audible);
  await h.api.flush();
  assert.equal(h.api.state().pendingSystem, 0, "401 never requeues");
  assert.equal(h.sent.length, 2, "new error reported after recovery");
  await h.api.stop("user");

  // Turning localOnly on aborts an in-flight POST immediately and makes zero further POSTs on stop.
  let inFlightAborted = false;
  let postCount = 0;
  const policyHarness = createSelfHostedMeetingHarness({
    fetchImpl: (_url, init) => {
      postCount += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          inFlightAborted = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    },
  });
  policyHarness.api.startSelfHosted(route, options);
  policyHarness.api.pushAudio("system", audible);
  const inFlight = policyHarness.api.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(postCount, 1);

  // Queue another chunk so we prove the policy stop does NOT flush it.
  policyHarness.api.pushAudio("mic", audible);
  policyHarness.setLocalOnly(true);
  policyHarness.api.stopRemote();
  await inFlight;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(inFlightAborted, true, "in-flight self-hosted POST aborted on localOnly flip");
  assert.equal(postCount, 1, "zero further POSTs after localOnly flip (no final flush)");
  assert.deepEqual(policyHarness.policyStops, ["policy"]);
  assert.equal(policyHarness.api.state().meetingLocalMode, false);
});

test("transcribeSelfHostedMeetingChunk sends dictionary prompt, caches unsupported-prompt routes on 422, and strips prompt echoes", async () => {
  const wav = pcm16ToWav(toInt16Buffer(makeSine({ durationMs: 300, sampleRate: 16000 })));
  const route = {
    endpoint: "http://127.0.0.1:8104/v1/audio/transcriptions",
    model: "whisper-large-v3",
    language: "en",
  };
  const request = { headers: {}, redirect: "error" };

  // 1) Prompt sent in multipart form, pure prompt echo discarded, single spoken term kept, trailing echo stripped
  const seenPrompts = [];
  const echoTexts = [
    "OpenWhispr, Note Generation, Qdrant",
    "OpenWhispr",
    "We shipped the fix today. OpenWhispr, Note Generation, Qdrant",
  ];
  for (const responseText of echoTexts) {
    const res = await transcribeSelfHostedMeetingChunk({
      wavBuffer: wav,
      route,
      request,
      prompt: "OpenWhispr, Note Generation, Qdrant",
      dictionaryWords: ["OpenWhispr", "Note Generation", "Qdrant"],
      fetchImpl: async (_url, init) => {
        seenPrompts.push(init.body.get("prompt"));
        return new Response(JSON.stringify({ text: responseText }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    if (responseText === echoTexts[0]) assert.equal(res.text, "");
    if (responseText === echoTexts[1]) assert.equal(res.text, "OpenWhispr");
    if (responseText === echoTexts[2]) assert.equal(res.text, "We shipped the fix today.");
  }
  assert.deepEqual(seenPrompts, [
    "OpenWhispr, Note Generation, Qdrant",
    "OpenWhispr, Note Generation, Qdrant",
    "OpenWhispr, Note Generation, Qdrant",
  ]);

  // 2) Strict server rejecting `prompt` with 422 retries once without `prompt` and memoizes the route
  const promptUnsupportedRoutes = new Set();
  const attemptPrompts = [];
  const firstFallback = await transcribeSelfHostedMeetingChunk({
    wavBuffer: wav,
    route,
    request,
    prompt: "OpenWhispr, Note Generation",
    dictionaryWords: ["OpenWhispr", "Note Generation"],
    promptUnsupportedRoutes,
    fetchImpl: async (_url, init) => {
      const p = init.body.get("prompt");
      attemptPrompts.push(p);
      if (p !== null) {
        return new Response(
          JSON.stringify({
            detail: [{ loc: ["body", "prompt"], msg: "Extra inputs not permitted" }],
          }),
          { status: 422, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ text: "Clean fallback transcript" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(firstFallback.text, "Clean fallback transcript");
  assert.deepEqual(attemptPrompts, ["OpenWhispr, Note Generation", null]);

  // Next chunk on the memoized route skips `prompt` immediately on the first request
  await transcribeSelfHostedMeetingChunk({
    wavBuffer: wav,
    route,
    request,
    prompt: "OpenWhispr, Note Generation",
    dictionaryWords: ["OpenWhispr", "Note Generation"],
    promptUnsupportedRoutes,
    fetchImpl: async (_url, init) => {
      attemptPrompts.push(init.body.get("prompt"));
      return new Response(JSON.stringify({ text: "Second chunk" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(attemptPrompts, ["OpenWhispr, Note Generation", null, null]);
});
