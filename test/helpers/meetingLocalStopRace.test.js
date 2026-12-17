const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {
  fragmentFilterLanguages,
  isWrongScriptFragment,
} = require("../../src/helpers/meetingFragmentFilter");
const {
  MAX_BACKLOG_CHUNK_MS,
  MAX_FRESH_CHUNK_MS,
  OVERLAP_PREFIX_MS,
  bufferDurationMs,
  bufferEntriesDurationMs,
  localBufferEntry,
  describeLocalChunk,
  silenceEchoWindows,
  takeReadyLocalChunk,
  deduplicateChunkSeam,
} = require("../../src/helpers/meetingLocalChunk");
const {
  computeChunkStats: realComputeChunkStats,
  resolveMicChunkAction: realResolveMicChunkAction,
} = require("../../src/helpers/meetingMicGate");
const { makeSine, toInt16Buffer } = require("./harness/pcmFixtures");

const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");

const sliceBetween = (startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return source.slice(start, end);
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

// Arrays made inside the vm context have another realm's prototype.
const plain = (value) => JSON.parse(JSON.stringify(value));

const settle = () => new Promise((resolve) => setImmediate(resolve));

// Runs the real local-meeting stop, rollback and start paths over stubbed
// capture, transcription and diarization so the closure state is observable.
function harness({
  plannedSystemAudio = { mode: "unsupported", strategy: "unsupported" },
  startedStrategy = plannedSystemAudio.strategy,
} = {}) {
  const events = [];
  const sent = [];
  const diarizations = [];
  const chunkGates = [];
  const lateStreamingFinals = [];
  const systemAudioWarningWindows = [];
  const win = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel, payload) => sent.push({ channel, payload }),
    },
  };
  const engine = {
    endRecordingSession: () => undefined,
    setUserRecording(recording) {
      if (recording) events.push("recording");
    },
    beginRecordingSession: async () => {},
  };
  const context = {
    events,
    require: require("node:module").createRequire(
      path.join(__dirname, "../../src/helpers/ipcHandlers.js")
    ),
    ...require("../../src/helpers/parakeetModelInfo"),
    ...require("../../src/helpers/policyResponseError"),
    ...require("../../src/helpers/meetingTranscriptionRouting"),
    whisperManager: { isModelDownloaded: () => true },
    chunkGates,
    lateStreamingFinals,
    systemAudioWarningWindows,
    win,
    plannedSystemAudio,
    startedStrategy,
    debugLogger: { debug() {}, error() {} },
    meetingDetectionEngine: engine,
    windowManager: { controlPanelWindow: null },
    activeMeetingSpeakerConfig: null,
    _startOrSkipDiarization: (...args) => diarizations.push(args),
    _resolveMeetingSpeakerIndexBase: () => 0,
    _resolveInitialMeetingSpeakerConfig: () => null,
    _applyGatewaySpeakerLimit: () => {},
    clearTimeout,
    BrowserWindow: { fromWebContents: () => win },
    ALLOWED_MEETING_PROVIDERS: new Set(["local"]),
    LOCAL_MEETING_CHUNK_INTERVAL_MS: 5000,
    LOCAL_MEETING_STOP_DRAIN_ERROR_LIMIT: 2,
    credentialGeneration: 0,
    setInterval: () => {
      events.push("chunk-timer");
      return "local-timer";
    },
    clearInterval: () => {},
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
    let meetingLocalTranscribePromise = null;
    const decodingLocalAudioStart = { mic: null, system: null };
    let meetingDiarizationSegments = [];
    let meetingNoteId = null;
    let meetingSpeakerIndexBase = 0;
    let meetingStartedAt = null;
    let meetingConnectionOptions = null;
    let meetingConnectionWin = null;
    let meetingConnectionKey = null;
    let meetingPreparedSessionId = null;
    let meetingReconnectCount = 0;
    let meetingFatalErrorSent = false;
    let meetingTranscriptionPreparePromise = null;
    let meetingTranscriptionPrepareInProgress = false;
    let meetingTranscriptionStartInProgress = false;
    let meetingOneOnOneAttendee = null;
    let meetingOneOnOneProfileBound = false;
    let meetingSendCounts = { mic: 0, system: 0 };
    let meetingMicStatsLogCount = 0;
    let meetingLiveSpeakerStartedAt = null;
    let meetingPendingMicChunks = [];
    let meetingSystemChunkReceivedAt = null;
    let meetingAecEnabled = false;
    let meetingReconnectPromise = null;
    let cancelMeetingReconnect = null;
    let gatewayLimitTimer = null;
    let meetingOneOnOneLink = null;

    const noop = () => {};
    const asyncNoop = async () => {};
    const clearMeetingSystemAudioSilenceTimer = noop;
    const stopMeetingSystemAudioWatchdog = noop;
    const armMeetingSystemAudioSilenceTimer = (target) => systemAudioWarningWindows.push(target);
    const startMeetingSystemAudioWatchdog = (target) => systemAudioWarningWindows.push(target);
    const resetPendingMicFinals = noop;
    const resetMeetingReconnectAudio = noop;
    const flushPendingMeetingMicChunks = noop;
    const setMeetingSystemAudioStrategy = (strategy) => events.push("strategy:" + strategy);
    const flushPendingMicFinals = () => events.push("flush");
    const stopMeetingAec = asyncNoop;
    const startMeetingAec = asyncNoop;
    const stopLiveSpeakerIdentification = async () => null;
    const startLiveSpeakerIdentification = asyncNoop;
    const meetingEchoLeakDetector = { reset: noop };
    const resolveOneOnOneAttendeeForNote = () => null;
    const isMeetingStreamingConnected = () => false;
    const getMeetingConnectionKey = () => "local";
    const getMeetingSystemAudioPlan = async () => plannedSystemAudio;
    const startMeetingSystemAudio = async (_event, systemAudioMode) => {
      events.push("system-audio");
      return { systemAudioMode, systemAudioStrategy: startedStrategy };
    };
    const buildOrderedTranscriptText = (segments) =>
      segments.map((segment) => segment.text).join(" ").trim();

    // Mirrors the real chunk: a final lands in the segment list and goes to
    // the meeting window, whichever session those belong to by then.
    const transcribeLocalMeetingChunk = async (source) => {
      const index = chunkGates.findIndex((gate) => gate.source === source);
      if (index < 0) return;
      const [gate] = chunkGates.splice(index, 1);
      meetingLocalBuffers[source] = [];
      await gate.promise;
      events.push("chunk-done:" + source);
      meetingDiarizationSegments.push({ text: gate.text, source, timestamp: 1 });
      if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
        meetingLocalWin.webContents.send("meeting-transcription-segment", {
          text: gate.text,
          source,
          type: "final",
        });
      }
    };

    ${sliceBetween("const stopMeetingReconnect =", "const disconnectMeetingStreaming =")}

    const disconnectMeetingStreaming = async () => {
      events.push("disconnect");
      for (const text of lateStreamingFinals) {
        meetingDiarizationSegments.push({ text, source: "system", timestamp: 2 });
      }
      resetMeetingStreamingState();
      return [{ text: "" }, { text: "" }];
    };

    const captureMeetingDiarizationState = async () => {
      events.push("capture");
      const diarizationSegments = meetingDiarizationSegments;
      meetingDiarizationSegments = [];
      return {
        diarizationPcmPath: null,
        diarizationSegments,
        diarizationStartedAt: null,
        diarizedSource: null,
      };
    };

    const resetMeetingLocalState = () => {
      events.push("reset");
      meetingLocalTimer = null;
      meetingLocalMode = false;
      meetingLocalWin = null;
      meetingDiarizationSegments = [];
      meetingLocalTranscript = "";
    };

    ${sliceBetween("const oldestPendingLocalSystemAudio =", "const dropMeetingMicDiarizationCapture =")}
    ${sliceBetween("const rollbackMeetingTranscriptionStart =", "const setupDictationCallbacks =")}
    ${sliceBetween("const assertMeetingCredential =", "const fetchRealtimeToken =")}
    ${sliceBetween("const prepareMeetingTranscription =", 'handleAudioFeature("meeting-transcription-prepare"')}
    ${sliceBetween("const startMeetingTranscription =", "const sendMeetingAudio =")}
    ${sliceBetween("const stopMeetingTranscription =", "const meetingTranscriptionLifecycle =")}

    globalThis.api = {
      beginLocalSession() {
        meetingLocalMode = true;
        meetingLocalTimer = "local-timer";
        meetingLocalWin = win;
      },
      timerTick: () => transcribeAllLocalBuffers(),
      oldestPendingLocalSystemAudio,
      queueSystemAudio(startAt) { meetingLocalBuffers.system.push({ startAt }); },
      stop: (sessionId, reason) => stopMeetingTranscription(sessionId, reason),
      rollback: () => rollbackMeetingTranscriptionStart(),
      prepare: (options) => prepareMeetingTranscription({ sender: {} }, options).catch(toPolicyFailure),
      start: (options) => startMeetingTranscription({ sender: {} }, options),
      get startedAt() { return meetingStartedAt; },
      get segments() {
        return meetingDiarizationSegments;
      },
      set segments(value) {
        meetingDiarizationSegments = value;
      },
    };
    `,
    context
  );

  const holdChunk = (text, source = "system") => {
    const gate = { ...deferred(), text, source };
    chunkGates.push(gate);
    return gate;
  };

  return {
    api: context.api,
    context,
    events,
    sent,
    diarizations,
    holdChunk,
    lateStreamingFinals,
    systemAudioWarningWindows,
    win,
  };
}

test("stop waits for a timer pass still transcribing before it captures the session", async () => {
  const { api, events, sent, diarizations, holdChunk } = harness();
  api.beginLocalSession();
  const gate = holdChunk("said just before stop");

  void api.timerTick();
  const stopping = api.stop("session-1");
  await settle();

  assert.deepEqual(events, [], "stop must not capture while the pass is in flight");

  gate.resolve();
  const result = await stopping;

  assert.deepEqual(events, ["chunk-done:system", "flush", "capture", "reset"]);
  assert.equal(result.success, true);
  assert.equal(result.transcript, "said just before stop");
  assert.deepEqual(plain(diarizations[0][3].map((segment) => segment.text)), [
    "said just before stop",
  ]);
  assert.equal(sent.length, 1, "the final is sent before the reset clears the window");
  assert.deepEqual(plain(api.segments), [], "nothing is left for the next session");
});

test("stop still transcribes what was buffered after the in-flight pass", async () => {
  const { api, events, holdChunk } = harness();
  api.beginLocalSession();
  const inFlight = holdChunk("timer pass");

  void api.timerTick();
  const stopping = api.stop("session-1");
  await settle();
  // The final pass, queued behind the in-flight one.
  const finalPass = holdChunk("final pass");
  inFlight.resolve();
  await settle();
  finalPass.resolve();
  const result = await stopping;

  assert.deepEqual(events, ["chunk-done:system", "chunk-done:system", "flush", "capture", "reset"]);
  assert.equal(result.transcript, "timer pass final pass");
});

test("rollback lets late finals land before it resets the session", async () => {
  const { api, events, holdChunk, lateStreamingFinals } = harness();
  api.beginLocalSession();
  const gate = holdChunk("local final");
  lateStreamingFinals.push("streaming final");

  void api.timerTick();
  const rollingBack = api.rollback();
  await settle();
  gate.resolve();
  await rollingBack;

  assert.deepEqual(events, ["chunk-done:system", "disconnect", "reset"]);
  assert.deepEqual(plain(api.segments), []);
});

test("a new session starts with no segments from an earlier one", async () => {
  const { api } = harness();
  api.segments = [{ text: "stale final", source: "mic", timestamp: 1 }];

  const result = await api.start({ provider: "local", sessionId: "session-2" });

  assert.equal(result.success, true);
  assert.deepEqual(plain(api.segments), []);
});

test("start sets the mic alignment strategy from the plan, then from the start result", async () => {
  const { api, events } = harness({
    plannedSystemAudio: { mode: "loopback", strategy: "wasapi-loopback" },
    startedStrategy: "loopback",
  });

  const result = await api.start({ provider: "local", sessionId: "session-1" });

  assert.equal(result.success, true);
  assert.deepEqual(
    events.filter((event) => event.startsWith("strategy:")),
    ["strategy:wasapi-loopback", "strategy:loopback"]
  );
});

// Runs the real local chunk decode over a stubbed engine whose result the
// test releases, to see what reaches the meeting window afterwards.
function chunkHarness({ entries = [localBufferEntry(Buffer.alloc(4), { capturedAt: 0 })] } = {}) {
  const decode = deferred();
  const finals = [];
  const finalSegments = [];
  const suppressionWindows = [];
  const context = {
    parakeetManager: { transcribeLocalParakeet: () => decode.promise },
    finals,
    finalSegments,
    suppressionWindows,
    entries,
    bufferEntriesDurationMs,
    MAX_FRESH_CHUNK_MS,
    silenceEchoWindows,
    describeLocalChunk,
    debugLogger: { debug() {}, error() {} },
    Buffer,
    fragmentFilterLanguages,
    isWrongScriptFragment,
  };
  vm.createContext(context);
  vm.runInContext(
    `
    const meetingConnectionOptions = { language: "en" };
    const meetingLocalBuffers = { mic: [], system: [] };
    const meetingLocalWin = { isDestroyed: () => false, webContents: { send: (channel, payload) => finals.push({ channel, payload }) } };
    const meetingLocalProvider = "nvidia";
    const meetingLocalModel = "parakeet";
    const meetingLocalLanguage = "en";
    const LOCAL_MEETING_CHUNK_INTERVAL_MS = 5000;
    const meetingEchoLeakDetector = { isSystemSpeaking: () => false };
    const downsample24kTo16k = (pcm) => pcm;
    const computeChunkStats = () => ({ rms: 1, peak: 1, sampleCount: 2 });
    const resolveMicChunkAction = () => ({ action: "send" });
    const pcm16ToWav = (pcm) => pcm;
    const isSherpaLocalProvider = () => true;
    const removePendingMicFinalsFor = () => [];
    const removeRacingMicEntriesFor = () => [];
    const hasRiskyMicDuplicateProfile = () => false;
    const sendMeetingFinalSegment = (segment) => {
      finals.push(segment.text);
      finalSegments.push(segment);
    };
    const shouldSuppressMicTranscriptSegment = (startAt, endAt) => {
      suppressionWindows.push([startAt, endAt]);
      return { suppress: false };
    };
    const shouldSkipDuplicateMicSegment = () => false;

    ${sliceBetween("const transcribeLocalMeetingChunk =", "const transcribeAllLocalBuffers =")}

    globalThis.transcribe = (source = "system") => {
      meetingLocalBuffers[source] = entries;
      return transcribeLocalMeetingChunk(source);
    };
    `,
    context
  );
  return { context, decode, finals, finalSegments, suppressionWindows };
}

const T = 1_700_000_000_000;
const silence = (durationMs) => new Float32Array(Math.round((durationMs / 1000) * 24000));
const tone = (durationMs) => makeSine({ durationMs, amplitude: 0.5 });
const concatTracks = (...tracks) => {
  const out = new Float32Array(tracks.reduce((sum, track) => sum + track.length, 0));
  let offset = 0;
  for (const track of tracks) {
    out.set(track, offset);
    offset += track.length;
  }
  return out;
};

test("a local row is stamped with its audio's range, not the decode time", async () => {
  const buffer = toInt16Buffer(concatTracks(silence(2000), tone(1000), silence(2000)));
  const { context, decode, finalSegments } = chunkHarness({
    entries: [localBufferEntry(buffer, { capturedAt: T })],
  });
  const pending = context.transcribe("system");
  await new Promise((resolve) => setTimeout(resolve, 50)); // decode time must not move the stamp
  decode.resolve({ success: true, text: "hello there" });
  await pending;
  assert.equal(finalSegments[0].timestamp, T + 2000);
  assert.equal(finalSegments[0].endTimestamp, T + 3000);
  assert.equal(finalSegments[0].timestampIsSpeechStart, undefined);
});

test("the mic echo check looks at the chunk's capture window", async () => {
  const buffer = toInt16Buffer(tone(5000));
  const { context, decode, suppressionWindows } = chunkHarness({
    entries: [localBufferEntry(buffer, { capturedAt: T })],
  });
  const pending = context.transcribe("mic");
  decode.resolve({ success: true, text: "my own words" });
  await pending;
  assert.deepEqual(plain(suppressionWindows), [[T, T + 5000]]);
});

test("a local start warns about silent system audio in the meeting window", async () => {
  const { api, systemAudioWarningWindows, win } = harness({
    plannedSystemAudio: { mode: "loopback", strategy: "wasapi-loopback" },
  });

  const result = await api.start({ provider: "local", sessionId: "session-1" });

  assert.equal(result.success, true);
  assert.deepEqual(systemAudioWarningWindows, [win, win]);
});

for (const [localProvider, localModel, expectedModel, manager] of [
  ["whisper", undefined, "base", "whisperManager"],
  ["nvidia", "orukeet-v0.1.0", "orukeet-v0.1.0", "parakeetManager"],
  ["cohere", undefined, "cohere-transcribe-03-2026", "parakeetManager"],
]) {
  test(`local ${localProvider} prepare and start check the effective model before capture`, async () => {
    const { api, context, events } = harness();
    const options = { provider: "local", localProvider, localModel, sessionId: "missing" };
    let installed = false;
    context[manager] = { isModelDownloaded: (model) => installed && model === expectedModel };
    assert.equal((await api.prepare(options)).code, "MEETING_LOCAL_MODEL_MISSING");
    installed = true;
    assert.equal((await api.prepare(options)).success, true);
    installed = false;
    assert.equal((await api.start(options)).code, "MEETING_LOCAL_MODEL_MISSING");
    assert.equal(api.startedAt, null);
    assert.deepEqual(events, [], "the failed start must never reach capture setup");
    installed = true;
    assert.equal((await api.start(options)).success, true, "a failed check must permit a retry");
  });
}

test("an unreadable local model returns a distinct retryable failure before capture", async () => {
  const { api, context, events } = harness();
  context.whisperManager.isModelDownloaded = () => {
    throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
  };
  const options = { provider: "local", localModel: "base", sessionId: "unreadable" };
  for (const run of [api.prepare, api.start]) {
    const result = await run(options);
    assert.equal(result.success, false);
    assert.equal(result.code, "MEETING_LOCAL_MODEL_CHECK_FAILED");
  }
  assert.deepEqual(events, []);
});

test("model removal respects the running meeting and waits for its final chunk", async () => {
  const { api, context, holdChunk } = harness();
  const handlers = new Map();
  const deletions = [];
  const recordDelete = (family, model) => {
    deletions.push([family, model]);
    return { success: true };
  };
  context.ipcMain = { handle: (channel, handle) => handlers.set(channel, handle) };
  context.i18nMain = { t: (key) => key };
  Object.assign(context.whisperManager, {
    getModelPath: (id) => (id === "alias-for-base" ? "base" : id),
    deleteWhisperModel: (id) => recordDelete("whisper", id),
    deleteAllWhisperModels: () => recordDelete("whisper", "all"),
  });
  context.parakeetManager = {
    isModelDownloaded: () => true,
    deleteParakeetModel: (id) => recordDelete("parakeet", id),
    deleteAllParakeetModels: () => recordDelete("parakeet", "all"),
  };
  context.meetingTranscriptionLifecycle =
    require("../../src/helpers/meetingTranscriptionLifecycle")({
      start: ({ options }) => api.start(options),
      stop: api.stop,
    });
  const loadModule = context.require;
  context.require = (name) =>
    name === "./modelManagerBridge"
      ? { default: { deleteAllModels: async () => recordDelete("llm", "all") } }
      : loadModule(name);
  vm.runInContext(
    sliceBetween(
      'ipcMain.handle("list-whisper-models"',
      'ipcMain.handle("cancel-whisper-download"'
    ) +
      sliceBetween(
        'ipcMain.handle("list-parakeet-models"',
        'ipcMain.handle("cancel-parakeet-download"'
      ) +
      sliceBetween('ipcMain.handle("model-delete-all"', 'ipcMain.handle("model-cancel-download"'),
    context
  );
  const invoke = (channel, ...args) => handlers.get(channel)({}, ...args);
  const lifecycle = context.meetingTranscriptionLifecycle;
  for (const [provider, family, model] of [
    ["whisper", "whisper", "base"],
    ["cohere", "parakeet", "cohere-transcribe-03-2026"],
  ]) {
    const sessionId = "record-" + provider;
    const started = lifecycle.startSession({
      sessionId,
      options: { sessionId, provider: "local", localProvider: provider, localModel: model },
    });
    const pendingDelete = invoke("delete-" + family + "-model", model);
    assert.equal((await started).success, true);
    assert.equal((await pendingDelete).code, "MEETING_MODEL_IN_USE");
    const beforeBulk = deletions.length;
    assert.equal(
      (await invoke("model-delete-all", { includeSpeech: true })).code,
      "MEETING_MODEL_IN_USE"
    );
    assert.equal(
      deletions.length,
      beforeBulk,
      "a refused Remove All must leave every family intact"
    );
    assert.equal(await invoke("is-meeting-speech-model-in-use", family, model), true);
    assert.equal((await invoke("delete-all-" + family + "-models")).code, "MEETING_MODEL_IN_USE");
    if (family === "whisper") {
      assert.equal(
        (await invoke("delete-whisper-model", "alias-for-base")).code,
        "MEETING_MODEL_IN_USE"
      );
    }
    assert.ok(!deletions.some(([engine, id]) => engine === family && id === model));
    assert.equal((await invoke("delete-" + family + "-model", "other")).success, true);
    const final = holdChunk("final words");
    const stopping = lifecycle.stopSession(sessionId, "user");
    const afterStop = invoke("delete-" + family + "-model", model);
    await settle();
    assert.ok(!deletions.some(([engine, id]) => engine === family && id === model));
    final.resolve();
    assert.equal((await stopping).transcript, "final words");
    assert.equal((await afterStop).success, true);
  }

  const beforeLanguageOnly = deletions.length;
  assert.equal((await invoke("model-delete-all")).success, true);
  assert.deepEqual(deletions.slice(beforeLanguageOnly), [["llm", "all"]]);
  const beforeAll = deletions.length;
  assert.equal((await invoke("model-delete-all", { includeSpeech: true })).success, true);
  assert.deepEqual(deletions.slice(beforeAll).sort(), [
    ["llm", "all"],
    ["parakeet", "all"],
    ["whisper", "all"],
  ]);

  const removal = deferred();
  let installed = true;
  let diskChecks = 0;
  context.whisperManager.isModelDownloaded = () => {
    diskChecks++;
    return installed;
  };
  context.whisperManager.deleteWhisperModel = async () => {
    await removal.promise;
    installed = false;
    return { success: true };
  };
  const deleting = invoke("delete-whisper-model", "base");
  const sessionId = "start-during-removal";
  const starting = lifecycle.startSession({
    sessionId,
    options: { sessionId, provider: "local", localProvider: "whisper", localModel: "base" },
  });
  await settle();
  assert.equal(diskChecks, 0, "startup must wait for the pending removal");
  removal.resolve();
  assert.equal((await deleting).success, true);
  assert.equal((await starting).code, "MEETING_LOCAL_MODEL_MISSING");
  assert.equal(diskChecks, 1);
});

test("speaker evidence follows the oldest decoding or queued system audio", async () => {
  const { api, holdChunk } = harness();
  api.beginLocalSession();
  api.queueSystemAudio(T);
  const system = holdChunk("first", "system");
  const mic = holdChunk("mic", "mic");
  const decoding = api.timerTick();
  api.queueSystemAudio(T + 5000);
  assert.equal(api.oldestPendingLocalSystemAudio(), T);
  system.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(api.oldestPendingLocalSystemAudio(), T + 5000);
  mic.resolve();
  await decoding;
  assert.equal(api.oldestPendingLocalSystemAudio(), T + 5000);
});

// Runs the real transcribeLocalMeetingChunk + transcribeAllLocalBuffers +
// takeReadyLocalChunk pipeline to verify bounded backlog draining, stop-drain
// interleaving, echo-suppression continuation, and the falling-behind warning.
function backlogDrainHarness({
  provider = "whisper",
  onDecode,
  suppressMic = () => false,
  duplicateMic = () => false,
  isSystemSpeaking = () => false,
  useRealMicGate = false,
} = {}) {
  const sent = [];
  const finals = [];
  const decodedCalls = [];
  const win = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  const context = {
    _resolveWhisperVadOptions: () => ({}),
    whisperManager: {
      transcribeLocalWhisper: async (wav) => {
        const pcmBytes = wav.length;
        decodedCalls.push({ pcmBytes });
        if (onDecode) return onDecode(wav, decodedCalls.length);
        return { success: true, text: `chunk ${decodedCalls.length}` };
      },
    },
    parakeetManager: {
      transcribeLocalParakeet: async (wav) => {
        const pcmBytes = wav.length;
        decodedCalls.push({ pcmBytes });
        if (onDecode) return onDecode(wav, decodedCalls.length);
        return { success: true, text: `chunk ${decodedCalls.length}` };
      },
    },
    Buffer,
    bufferEntriesDurationMs,
    MAX_FRESH_CHUNK_MS,
    silenceEchoWindows,
    localBufferEntry,
    describeLocalChunk,
    takeReadyLocalChunk,
    deduplicateChunkSeam,
    debugLogger: { debug() {}, warn() {}, error() {} },
    fragmentFilterLanguages,
    isWrongScriptFragment,
    LOCAL_MEETING_CHUNK_INTERVAL_MS: 5000,
    LOCAL_MEETING_CHUNK_POLL_MS: 500,
    LOCAL_MEETING_BACKLOG_WARNING_MS: 45_000,
    LOCAL_MEETING_CAUGHT_UP_MS: 10_000,
    LOCAL_MEETING_STOP_DRAIN_ERROR_LIMIT: 2,
    sent,
    finals,
    decodedCalls,
    win,
    suppressMic,
    duplicateMic,
    isSystemSpeaking,
    computeChunkStats: useRealMicGate
      ? realComputeChunkStats
      : () => ({ rms: 0.2, peak: 0.5, sampleCount: 1600 }),
    resolveMicChunkAction: useRealMicGate ? realResolveMicChunkAction : () => ({ action: "send" }),
  };
  vm.createContext(context);
  vm.runInContext(
    `
    const meetingConnectionOptions = { language: "en" };
    let meetingLocalBuffers = { mic: [], system: [] };
    const meetingLocalWin = win;
    const meetingLocalProvider = ${JSON.stringify(provider)};
    const meetingLocalModel = "turbo";
    const meetingLocalLanguage = "en";
    const meetingSelfHostedConfig =
      meetingLocalProvider === "self-hosted"
        ? { abort: { signal: { aborted: false } }, retried: new WeakSet(), reportedCode: null }
        : null;
    let meetingLocalTranscribePromise = null;
    const decodingLocalAudioStart = { mic: null, system: null };
    const meetingEchoLeakDetector = {
      isSystemSpeaking: (startAt, endAt) => Boolean(isSystemSpeaking(startAt, endAt)),
      hasRecentBleed: () => true,
      hasRecentLocalSpeech: () => false,
    };
    const downsample24kTo16k = (pcm) => pcm;
    const pcm16ToWav = (pcm) => pcm;
    const assertMeetingAllowed = () => {};
    const isSherpaLocalProvider = () => false;
    const removePendingMicFinalsFor = () => [];
    const removeRacingMicEntriesFor = () => [];
    const hasRiskyMicDuplicateProfile = () => false;
    const sendMeetingFinalSegment = (segment) => finals.push(segment);
    const shouldSuppressMicTranscriptSegment = (startAt, endAt) => ({
      suppress: Boolean(suppressMic(startAt, endAt)),
      reason: "bleed",
    });
    const shouldSkipDuplicateMicSegment = (text, startAt, suppression, endAt) =>
      Boolean(duplicateMic(text, startAt, suppression, endAt));

    ${sliceBetween("const transcribeLocalMeetingChunk =", "const settleLocalMeetingTranscription =")}

    globalThis.api = {
      push(source, pcm, capturedAt) {
        meetingLocalBuffers[source].push(localBufferEntry(pcm, { capturedAt }));
      },
      tick: () => transcribeAllLocalBuffers({ periodic: true }),
      stopFlush: () => transcribeAllLocalBuffers(),
      abortDrain() {
        meetingLocalBuffers.drainAborted = true;
      },
      pendingCount: (source) => meetingLocalBuffers[source].length,
      markDecoded() {
        meetingLocalBuffers.startupBacklogMs = 0;
      },
      oldestPendingLocalAudio,
      resetBuffers() {
        meetingLocalBuffers = { mic: [], system: [] };
      },
    };
    `,
    context
  );
  return { api: context.api, context, sent, finals, decodedCalls };
}

test("periodic drain splits a 60s backlog into bounded interleaved chunks", async () => {
  const firstGate = deferred();
  let callIndex = 0;
  const maxBytes = ((MAX_BACKLOG_CHUNK_MS + OVERLAP_PREFIX_MS) / 1000) * 24000 * 2;
  const { api, finals, decodedCalls } = backlogDrainHarness({
    onDecode: async (_wav, n) => {
      callIndex = n;
      if (n === 1) await firstGate.promise;
      return { success: true, text: `segment ${n}` };
    },
  });

  // Start a first normal chunk (3.5s speech + 0.5s pause) and stall its decode.
  api.push("system", toInt16Buffer(concatTracks(tone(3500), silence(500))), T);
  const firstPass = api.tick();
  await settle();
  assert.equal(callIndex, 1);

  // While the first decode is stalled, 60s of audio arrives on both channels.
  api.push("system", toInt16Buffer(tone(60_000)), T + 4000);
  api.push("mic", toInt16Buffer(tone(60_000)), T + 4000);

  // Release the stalled call and let the periodic loop drain the backlog.
  firstGate.resolve();
  await firstPass;

  assert.ok(
    decodedCalls.length >= 7,
    `expected bounded multi-chunk drain, got ${decodedCalls.length}`
  );
  for (const call of decodedCalls) {
    assert.ok(
      call.pcmBytes <= maxBytes,
      `chunk exceeded the cap plus overlap: ${bufferDurationMs(Buffer.alloc(call.pcmBytes))}ms`
    );
  }
  // System and mic chunks should interleave rather than draining all of one channel first.
  const sources = finals.map((f) => f.source);
  assert.equal(sources[0], "system");
  assert.equal(sources[1], "mic");
  assert.equal(sources[2], "system");
  assert.equal(sources[3], "mic");
});

test("stop flush drains a 60s backlog in bounded chunks", async () => {
  const maxBytes = ((MAX_BACKLOG_CHUNK_MS + OVERLAP_PREFIX_MS) / 1000) * 24000 * 2;
  const { api, decodedCalls } = backlogDrainHarness();
  api.push("system", toInt16Buffer(tone(60_000)), T);
  api.push("mic", toInt16Buffer(tone(30_000)), T);

  await api.stopFlush();

  assert.equal(api.pendingCount("system"), 0);
  assert.equal(api.pendingCount("mic"), 0);
  assert.ok(decodedCalls.length >= 5, `expected bounded stop chunks, got ${decodedCalls.length}`);
  for (const call of decodedCalls) {
    assert.ok(call.pcmBytes <= maxBytes);
  }
});

test("suppressed echo on an earlier mic chunk does not abort draining remaining mic chunks on stop", async () => {
  let micSeen = 0;
  const { api, finals } = backlogDrainHarness({
    suppressMic: () => {
      micSeen += 1;
      return micSeen === 1;
    },
  });
  api.push("mic", toInt16Buffer(tone(60_000)), T);

  await api.stopFlush();

  assert.equal(api.pendingCount("mic"), 0);
  assert.ok(micSeen >= 3, `expected all mic chunks to be evaluated, got ${micSeen}`);
  assert.equal(finals.length, micSeen - 1);
});

test("a backlog mic chunk loses only its echo and keeps the reply inside it", async () => {
  const decoded = [];
  const { api, finals } = backlogDrainHarness({
    onDecode: async (pcm) => {
      decoded.push(pcm);
      return { success: true, text: "my reply" };
    },
    // Everything is echo but the user's reply from 10 s to 14 s.
    suppressMic: (startAt, endAt) => endAt <= T + 10_000 || startAt >= T + 14_000,
  });
  for (let at = 0; at < 24_000; at += 1000) api.push("mic", toInt16Buffer(tone(1000)), T + at);

  await api.stopFlush();

  assert.equal(finals.length, 1);
  assert.equal(finals[0].text, "my reply");
  assert.ok(finals[0].timestamp >= T + 8000 && finals[0].timestamp <= T + 10_000);
  const audible = (ms) => decoded[0].readInt16LE(ms * 48 + 10) !== 0;
  assert.equal(audible(2000), false);
  assert.equal(audible(12_000), true);
  assert.equal(audible(22_000), false);
});

test("a backlog mic chunk that is all echo adds no row", async () => {
  const { api, finals } = backlogDrainHarness({ suppressMic: () => true });
  for (let at = 0; at < 24_000; at += 1000) api.push("mic", toInt16Buffer(tone(1000)), T + at);
  await api.stopFlush();
  assert.equal(api.pendingCount("mic"), 0);
  assert.equal(finals.length, 0);
});

test("duplicate mic skip on an earlier chunk does not abort draining remaining mic chunks", async () => {
  let dupChecks = 0;
  const { api, finals } = backlogDrainHarness({
    duplicateMic: () => {
      dupChecks += 1;
      return dupChecks === 1;
    },
  });
  api.push("mic", toInt16Buffer(tone(60_000)), T);

  await api.stopFlush();

  assert.equal(api.pendingCount("mic"), 0);
  assert.ok(dupChecks >= 3, `expected all mic chunks to be checked, got ${dupChecks}`);
  assert.equal(finals.length, dupChecks - 1);
});

test("normal < 45s buffers never emit the local lag warning", async () => {
  const { api, sent } = backlogDrainHarness();
  api.push("system", toInt16Buffer(tone(5000)), T);
  await api.tick();
  assert.equal(
    sent.some((e) => e.channel === "meeting-local-transcription-lagging"),
    false
  );
});

const lagEvents = (sent) =>
  sent
    .filter((e) => /lagging|caught-up/.test(e.channel))
    .map((e) => e.channel.replace("meeting-local-transcription-", ""));

test("self-hosted provider never emits the local lag warning", () => {
  const { api, context, sent } = backlogDrainHarness({ provider: "self-hosted" });
  context.isTransientSelfHostedMeetingError = () => false;
  api.markDecoded();
  api.push("system", toInt16Buffer(tone(60_000)), T);
  void api.tick();
  assert.deepEqual(lagEvents(sent), []);
});

test("lag is reported once past 45s, cleared once caught up, and reported again if it returns", async () => {
  const gates = [];
  const { api, sent } = backlogDrainHarness({
    onDecode: async (_wav, n) => {
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      return { success: true, text: `segment ${n}` };
    },
  });
  const releaseAll = async (pass) => {
    let done = false;
    void pass.then(() => (done = true));
    while (!done) {
      gates.splice(0).forEach((gate) => gate.resolve());
      await settle();
    }
  };
  api.markDecoded();
  for (const startAt of [T, T + 100_000]) {
    api.push("system", toInt16Buffer(tone(90_000)), startAt);
    const pass = api.tick();
    await settle();
    // Checked while a decode is in flight, so a stuck one still reports.
    void api.tick();
    void api.tick();
    assert.equal(lagEvents(sent).at(-1), "lagging");
    await releaseAll(pass);
    await api.tick();
    assert.equal(lagEvents(sent).at(-1), "caught-up");
  }
  assert.deepEqual(lagEvents(sent), ["lagging", "caught-up", "lagging", "caught-up"]);
  assert.ok(sent[0].payload.backlogSeconds >= 60);
});

test("audio queued while the model loads only counts as lag once it keeps growing", async () => {
  const load = deferred();
  const second = deferred();
  const { api, sent, decodedCalls } = backlogDrainHarness({
    onDecode: async (_wav, n) => {
      if (n === 1) await load.promise;
      if (n === 2) await second.promise;
      return { success: true, text: `segment ${n}` };
    },
  });
  api.push("system", toInt16Buffer(concatTracks(tone(3500), silence(500))), T);
  const pass = api.tick();
  await settle();
  api.push("system", toInt16Buffer(tone(80_000)), T + 4000);
  void api.tick();
  assert.deepEqual(lagEvents(sent), [], "the model is still loading");

  load.resolve();
  await settle();
  assert.equal(decodedCalls.length, 2);
  void api.tick();
  assert.deepEqual(lagEvents(sent), [], "the backlog left by the load is being worked through");

  api.push("system", toInt16Buffer(tone(60_000)), T + 84_000);
  void api.tick();
  assert.deepEqual(lagEvents(sent), ["lagging"]);
  second.resolve();
  await pass;
});

test("setting drainAborted halts an active multi-chunk backlog drain after the in-flight chunk", async () => {
  const firstGate = deferred();
  const h = backlogDrainHarness({
    onDecode: async (_wav, n) => {
      if (n === 1) await firstGate.promise;
      return { success: true, text: `chunk ${n}` };
    },
  });
  h.api.push("system", toInt16Buffer(tone(60_000)), T);
  h.api.push("mic", toInt16Buffer(tone(60_000)), T);

  const draining = h.api.stopFlush();
  await settle();
  assert.equal(h.decodedCalls.length, 1);

  h.api.abortDrain();
  firstGate.resolve();
  await draining;

  assert.equal(h.decodedCalls.length, 1, "must not start chunk 2 after drainAborted is set");
  assert.ok(h.api.pendingCount("system") > 0);
  assert.ok(h.api.pendingCount("mic") > 0);
});

for (const [reason, closeWindow, kept] of [
  ["user", false, true],
  ["auto-end", false, true],
  ["window-lost", false, true],
  ["window-lost", true, false],
  ["error", false, false],
]) {
  test(`a ${reason} stop ${kept ? "keeps" : "drops"} queued local audio${closeWindow ? " once its window is closed" : ""}`, async () => {
    const { api, win, holdChunk } = harness();
    api.beginLocalSession();
    const inFlight = holdChunk("in flight");
    void api.timerTick();
    if (closeWindow) win.isDestroyed = () => true;
    const stopping = api.stop("session-1", reason);
    await settle();
    holdChunk("said last").resolve();
    inFlight.resolve();
    const result = await stopping;

    assert.equal(result.success, true);
    assert.equal(result.transcript, kept ? "in flight said last" : "in flight");
  });
}

test("a failed chunk does not keep its channel out of a long periodic drain", async () => {
  const { api, finals } = backlogDrainHarness({
    onDecode: async (_wav, n) => {
      if (n === 1) throw new Error("transient failure");
      return { success: true, text: `segment ${n}` };
    },
  });
  api.push("system", toInt16Buffer(tone(60_000)), T);
  api.push("mic", toInt16Buffer(tone(60_000)), T);

  await api.tick();

  const heard = (channel) => finals.filter((final) => final.source === channel).length;
  assert.ok(heard("mic") >= 2);
  assert.equal(heard("system"), heard("mic") - 1, "only the failed chunk is missing");
});

test("the stop flush survives one failed chunk and gives up on a channel after two in a row", async () => {
  const recovered = backlogDrainHarness({
    onDecode: async (_wav, n) => {
      if (n === 1) throw new Error("server restarting");
      return { success: true, text: `segment ${n}` };
    },
  });
  recovered.api.push("system", toInt16Buffer(tone(120_000)), T);
  await recovered.api.stopFlush();
  assert.equal(recovered.api.pendingCount("system"), 0);
  assert.equal(recovered.finals.length, recovered.decodedCalls.length - 1);

  const dead = backlogDrainHarness({
    onDecode: async () => {
      throw new Error("server down");
    },
  });
  dead.api.push("system", toInt16Buffer(tone(600_000)), T);
  dead.api.push("mic", toInt16Buffer(tone(600_000)), T);
  await dead.api.stopFlush();
  assert.equal(dead.decodedCalls.length, 4);
});

test("echo evidence is kept from the oldest audio queued or decoding on either channel", async () => {
  const gate = deferred();
  const { api } = backlogDrainHarness({
    onDecode: async () => {
      await gate.promise;
      return { success: true, text: "hello" };
    },
  });
  assert.equal(api.oldestPendingLocalAudio(), Infinity);
  api.push("mic", toInt16Buffer(tone(5600)), T);
  const pass = api.tick();
  await settle();
  api.push("system", toInt16Buffer(tone(1000)), T + 9000);
  assert.equal(api.oldestPendingLocalAudio(), T);
  gate.resolve();
  await pass;
  assert.ok(api.oldestPendingLocalAudio() > T);
});

test("suppressed mic chunk clears lastText so a later overlapped chunk does not strip opening words", async () => {
  let call = 0;
  const phrases = [
    "We should ship the release",
    "remote echo from speaker",
    "release notes look great today",
  ];
  const { api, finals } = backlogDrainHarness({
    onDecode: async () => {
      const text = phrases[call] ?? "extra";
      call += 1;
      return { success: true, text };
    },
    suppressMic: (startAt) => startAt > T && startAt < T + 40_000,
  });
  api.push("mic", toInt16Buffer(tone(60_000)), T);

  await api.stopFlush();

  assert.equal(finals.length, 2);
  assert.equal(finals[0].text, "We should ship the release");
  assert.equal(finals[1].text, "release notes look great today");
});

test("idleForce does not cut fresh mic speech that arrived during an in-flight system decode", async () => {
  const sysGate = deferred();
  let call = 0;
  const { api, decodedCalls } = backlogDrainHarness({
    onDecode: async (_wav, n) => {
      call = n;
      if (n === 1) await sysGate.promise;
      return { success: true, text: `seg ${n}` };
    },
  });
  // Queue a small 1s mic tail, advance idleState to 5s via periodic ticks, then queue system.
  api.push("mic", toInt16Buffer(tone(1000)), T);
  for (let i = 0; i < 9; i += 1) {
    await api.tick();
  }
  assert.equal(decodedCalls.length, 0);
  // Queue system ready chunk so the 10th tick starts system decode while mic hits idleLimitMs.
  api.push("system", toInt16Buffer(concatTracks(tone(3500), silence(500))), T);
  const pending = api.tick();
  await settle();
  assert.equal(call, 1);

  // User starts speaking on mic while system is still decoding (+1s fresh audio = 2s total, < 3.2s).
  api.push("mic", toInt16Buffer(tone(1000)), T + 1000);
  sysGate.resolve();
  await pending;

  // Mic must NOT have been force-cut mid-utterance since its tail changed during system decode.
  assert.equal(decodedCalls.length, 1);
  assert.equal(api.pendingCount("mic"), 2);
});

test("empty seam dedup and decode errors clear lastText so later overlapped chunks keep opening words", async () => {
  // Case 1: chunk 2 decodes only the overlap words -> deduped.text === "" -> clears lastText.
  let call = 0;
  const dedupPhrases = [
    "We should ship the release",
    "the release",
    "release notes look great today",
  ];
  const dedupHarness = backlogDrainHarness({
    onDecode: async () => {
      const text = dedupPhrases[call] ?? "extra";
      call += 1;
      return { success: true, text };
    },
  });
  dedupHarness.api.push("system", toInt16Buffer(tone(60_000)), T);
  await dedupHarness.api.stopFlush();
  assert.equal(dedupHarness.finals.length, 2);
  assert.equal(dedupHarness.finals[0].text, "We should ship the release");
  assert.equal(dedupHarness.finals[1].text, "release notes look great today");

  // Case 2: chunk 2 throws a decode error -> clears lastText before chunk 3 runs on next tick.
  let errCall = 0;
  const errHarness = backlogDrainHarness({
    onDecode: async () => {
      errCall += 1;
      if (errCall === 1) return { success: true, text: "We should ship the release" };
      if (errCall === 2) throw new Error("decode failed");
      return { success: true, text: "release notes look great today" };
    },
  });
  errHarness.api.push("system", toInt16Buffer(tone(60_000)), T);
  await errHarness.api.tick();
  await errHarness.api.stopFlush();
  assert.equal(errHarness.finals.length, 2);
  assert.equal(errHarness.finals[1].text, "release notes look great today");
});

test("all-echo mic backlog chunk drops its leading overlap prefix instead of keeping stale speech", async () => {
  const decodedBuffers = [];
  const h = backlogDrainHarness({
    onDecode: async (wav) => {
      decodedBuffers.push(Buffer.from(wav));
      return { success: true, text: "line" };
    },
    // Keep chunk 1 (~0..29s) so chunk 2 carries a 480ms overlap prefix, then suppress all of chunk 2.
    suppressMic: (startAt) => startAt >= T + 25_000,
  });
  for (let i = 0; i < 600; i += 1) {
    h.api.push("mic", toInt16Buffer(tone(100)), T + i * 100);
  }
  await h.api.stopFlush();

  assert.ok(decodedBuffers.length >= 2);
  assert.equal(
    decodedBuffers[1].every((byte) => byte === 0),
    true,
    "all-echo backlog chunk must not retain non-zero overlap audio"
  );
});

test("quiet user reply rescued by silenceEchoWindows is checked against its speech bounds, not zeroed echo windows", async () => {
  const checkedWindows = [];
  const quietReply = toInt16Buffer(makeSine({ durationMs: 100, amplitude: 0.014 }));
  const loudEcho = toInt16Buffer(makeSine({ durationMs: 100, amplitude: 0.4 }));
  const h = backlogDrainHarness({
    useRealMicGate: true,
    suppressMic: (startAt) => startAt < T + 6400 || startAt >= T + 12_800,
    isSystemSpeaking: (startAt, endAt) => {
      checkedWindows.push([startAt, endAt]);
      // System only spoke during the echo stretches before 6.4s and from 12.8s onward.
      return startAt < T + 6400 || endAt > T + 12_800;
    },
    onDecode: async () => ({ success: true, text: "quiet user reply" }),
  });
  for (let i = 0; i < 200; i += 1) {
    const t = T + i * 100;
    const isReply = t >= T + 6400 && t < T + 12_800;
    h.api.push("mic", isReply ? quietReply : loudEcho, t);
  }
  await h.api.stopFlush();

  assert.deepEqual(checkedWindows, [[T + 6400, T + 12_800]]);
  assert.deepEqual(
    h.finals.map((f) => f.text),
    ["quiet user reply"]
  );
});

test("preload exposes main's lag and caught-up channels", () => {
  const preloadSource = fs.readFileSync(path.join(__dirname, "../../preload.js"), "utf8");
  assert.match(
    preloadSource,
    /onMeetingLocalTranscriptionLagging:\s*registerListener\(\s*"meeting-local-transcription-lagging"/
  );
  assert.match(
    preloadSource,
    /onMeetingLocalTranscriptionCaughtUp:\s*registerListener\(\s*"meeting-local-transcription-caught-up"/
  );
});
