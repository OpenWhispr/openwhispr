const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { isLocalModelPolicyRefusal } = require("../../src/helpers/localModelPolicyGate");
const {
  fragmentFilterLanguages,
  isWrongScriptFragment,
} = require("../../src/helpers/meetingFragmentFilter");
const { localBufferEntry, describeLocalChunk } = require("../../src/helpers/meetingLocalChunk");
const { createMeetingUsageMeter } = require("../../src/helpers/meetingUsageMeter");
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
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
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
    createMeetingUsageMeter,
    require: require("node:module").createRequire(
      path.join(__dirname, "../../src/helpers/ipcHandlers.js")
    ),
    app: { getVersion: () => "1.11.1" },
    effectivePolicyManager: { getCurrent: () => ({ success: true, managed: false }) },
    ...require("../../src/helpers/productPolicy"),
    ...require("../../src/helpers/parakeetModelInfo"),
    ...require("../../src/helpers/policyResponseError"),
    ...require("../../src/helpers/meetingTranscriptionRouting"),
    ...require("../../src/helpers/meetingLocalChunk"),
    _audioFeaturePolicy: { failure: () => null, activeFailure: () => null },
    _activeLocalMeetingLease: null,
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
    BrowserWindow: { fromWebContents: () => win },
    ALLOWED_MEETING_PROVIDERS: new Set(["local"]),
    LOCAL_MEETING_CHUNK_INTERVAL_MS: 5000,
    credentialGeneration: 0,
    getEnterpriseAudioRequest: async () => null,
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
    let meetingLocalChunkQueue = [];
    let meetingLocalBufferAgeMs = { mic: 0, system: 0 };
    let meetingLiveLastSpeakerId = null;
    let meetingLiveSpeakerActive = false;
    let meetingLocalTranscript = "";
    let meetingLocalProvider = null;
    let meetingLocalModel = null;
    let meetingLocalLanguage = null;
    let meetingLocalTranscribePromise = null;
    let decodingSystemAudioStart = null;
    let meetingDiarizationSegments = [];
    let meetingNoteId = null;
    let meetingSpeakerIndexBase = 0;
    let meetingStartedAt = null;
    let meetingConnectionOptions = null;
    let meetingConnectionWin = null;
    let meetingConnectionKey = null;
    let meetingPreparedSessionId = null;
    const isCloudMeteredMeeting = () => false;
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
    let liveSpeakerIdentifier = { getSettledTimeSec: () => null };
    let meetingPendingMicChunks = [];
    let meetingSystemChunkReceivedAt = null;
    let meetingAecEnabled = false;
    let meetingReconnectPromise = null;
    let cancelMeetingReconnect = null;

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
      meetingLocalChunkQueue = [];
      meetingLocalBufferAgeMs = { mic: 0, system: 0 };
      meetingLiveLastSpeakerId = null;
      meetingDiarizationSegments = [];
      meetingLocalTranscript = "";
    };

    ${sliceBetween("const oldestPendingLocalSystemAudio =", "const dropMeetingMicDiarizationCapture =")}
    ${sliceBetween("const rollbackMeetingTranscriptionStart =", "const setupDictationCallbacks =")}
    ${sliceBetween("const assertMeetingAllowed =", "const fetchRealtimeToken =")}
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
      pollBuffers: () => pollLocalMeetingBuffers(),
      sliceSystem: (splitAtMs, speakerId, opts) =>
        sliceAndEnqueueSystemBuffer(splitAtMs, speakerId, opts),
      setLiveSpeakerState({ active, startedAt, settledTimeSec, lastSpeakerId }) {
        meetingLiveSpeakerActive = Boolean(active);
        meetingLiveSpeakerStartedAt = startedAt ?? null;
        meetingLiveLastSpeakerId = lastSpeakerId ?? null;
        liveSpeakerIdentifier = { getSettledTimeSec: () => settledTimeSec ?? null };
      },
      pushSystemPcm(buffer, startAt) {
        meetingLocalBuffers.system.push({ buffer, startAt });
      },
      getBufferedSystemMs: () => bufferedDurationMs(meetingLocalBuffers.system),
      getBufferedSystemStartAt: () => meetingLocalBuffers.system[0]?.startAt ?? null,
      getEnqueuedChunks: () =>
        meetingLocalChunkQueue.map((item) => ({
          source: item.source,
          speakerId: item.speakerId,
          boundarySplit: item.boundarySplit,
          startAt: item.chunk.startAt,
          endAt: item.chunk.endAt,
        })),
      oldestPendingLocalSystemAudio,
      queueSystemAudio(startAt) { meetingLocalBuffers.system.push({ startAt }); },
      stop: (sessionId) => stopMeetingTranscription(sessionId),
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
    policy: context._audioFeaturePolicy,
    events,
    sent,
    diarizations,
    holdChunk,
    lateStreamingFinals,
    systemAudioWarningWindows,
    win,
  };
}

test("policy revocation during system decode prevents the microphone decode from starting", async () => {
  const { api, policy, events, holdChunk } = harness();
  api.beginLocalSession();
  const system = holdChunk("system audio");
  const mic = holdChunk("microphone audio", "mic");
  mic.resolve();

  const pending = api.timerTick();
  policy.activeFailure = () => ({ code: "POLICY_MEETING_RECORDING_DISABLED" });
  system.resolve();
  await pending;

  assert.deepEqual(events, ["chunk-done:system"]);
});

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
    _audioFeaturePolicy: { activeFailure: () => null },
    parakeetManager: { transcribeLocalParakeet: () => decode.promise },
    finals,
    finalSegments,
    suppressionWindows,
    entries,
    describeLocalChunk,
    debugLogger: { debug() {}, error() {} },
    Buffer,
    isLocalModelPolicyRefusal: (error) => error?.code?.startsWith("POLICY_"),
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
    const assertMeetingAllowed = () => {
      if (this._activeLocalMeetingLease) this._localModelPolicy.assertCurrent(this._activeLocalMeetingLease);
    };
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

test("local meeting admission authorizes its selected model before capturing or loading", async () => {
  const { api, context, events } = harness();
  context._localModelPolicy = {
    authorize: async () => {
      throw Object.assign(new Error("blocked"), { code: "POLICY_MODEL_BLOCKED" });
    },
  };
  const result = await api.start({ provider: "local", localModel: "base", sessionId: "blocked" });
  assert.equal(result.success, false);
  assert.equal(
    events.some((event) => event.startsWith("strategy:")),
    false
  );
});

test("a typed local chunk refusal stops the meeting and sends its code", async () => {
  const { context, decode, finals } = chunkHarness();
  const stopped = [];
  context.isLocalModelPolicyRefusal = (error) => error?.code === "POLICY_MODEL_BLOCKED";
  context._stopMeetingForPolicy = (code) => stopped.push(code);
  const pending = context.transcribe();
  decode.reject(Object.assign(new Error("blocked"), { code: "POLICY_MODEL_BLOCKED" }));
  await pending;
  assert.deepEqual(stopped, ["POLICY_MODEL_BLOCKED"]);
  assert.deepEqual(plain(finals), [
    { channel: "meeting-transcription-error", payload: "POLICY_MODEL_BLOCKED" },
  ]);
});

test("a chunk cut off by the meeting's revocation adds nothing raw after the stop's own reason", async () => {
  const { context, decode, finals } = chunkHarness();
  context._activeLocalMeetingLease = { signal: { aborted: false } };
  context._localModelPolicy = { assertCurrent() {}, runWithLease: (_lease, run) => run() };
  const pending = context.transcribe();
  context._activeLocalMeetingLease.signal.aborted = true;
  decode.reject(new Error("whisper-server request cancelled"));
  await pending;
  assert.deepEqual(plain(finals), []);
});

test("a local meeting lease invalidated during admission is released before returning", async () => {
  const { api, context } = harness();
  let released = 0;
  context._localModelPolicy = {
    authorize: async () => ({ modelId: "base" }),
    assertCurrent: () => {
      throw Object.assign(new Error("account changed"), { code: "POLICY_UNRESOLVABLE" });
    },
    release: () => {
      released++;
    },
  };
  assert.equal(
    (await api.start({ provider: "local", localModel: "base", sessionId: "invalid" })).success,
    false
  );
  assert.equal(released, 1);
  assert.equal(context._activeLocalMeetingLease, null);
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
    const leases = new Set();
    context._localModelPolicy = {
      authorize: async (_scope, modelId) => {
        const lease = { modelId };
        leases.add(lease);
        return lease;
      },
      assertCurrent(lease) {
        assert.equal(lease.modelId, expectedModel);
      },
      release: (lease) => leases.delete(lease),
    };
    context[manager] = { isModelDownloaded: (model) => installed && model === expectedModel };
    assert.equal((await api.prepare(options)).code, "MEETING_LOCAL_MODEL_MISSING");
    installed = true;
    assert.equal((await api.prepare(options)).success, true);
    assert.equal(leases.size, 0, "preparing must not keep a lease");
    installed = false;
    assert.equal((await api.start(options)).code, "MEETING_LOCAL_MODEL_MISSING");
    assert.equal(leases.size, 0, "a late removal must release the start's lease");
    assert.equal(context._activeLocalMeetingLease, null);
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

test("a policy-blocked blank model is refused before checking any fallback on disk", async () => {
  const { api, context, events } = harness();
  context._localModelPolicy = {
    authorize: async (_scope, modelId) => {
      if (modelId === "")
        throw Object.assign(new Error("Model blocked"), { code: "POLICY_MODEL_BLOCKED" });
    },
  };
  context.whisperManager.isModelDownloaded = () => assert.fail("unexpected storage check");
  const options = { provider: "local", localModel: "", sessionId: "denied" };
  for (const run of [api.prepare, api.start]) {
    assert.equal((await run(options)).code, "POLICY_MODEL_BLOCKED");
  }
  assert.deepEqual(events, []);
});

test("model policy refresh stops only the active local meeting selection before its first native load", () => {
  const callback = sliceBetween("onChange: () => {", "    for (const manager of [");
  for (const activeModel of [null, "base"]) {
    const stopped = [];
    const context = {
      localServers: activeModel
        ? []
        : [["transcription", { stop: async () => {}, isRemote: false }, () => "small"]],
      _activeLocalMeetingLease: activeModel ? { modelId: activeModel } : null,
      _localModelPolicy: {
        activeFailure: () => ({ code: "POLICY_MODEL_BLOCKED" }),
        assertCurrent: () => {
          throw Object.assign(new Error("blocked"), { code: "POLICY_MODEL_BLOCKED" });
        },
      },
      _stopMeetingForPolicy: (code) => stopped.push(code),
      debugLogger: { warn() {} },
      isLocalModelPolicyRefusal,
    };
    vm.createContext(context);
    vm.runInContext(
      `const config = capture({ ${callback}`,
      Object.assign(context, { capture: (value) => value })
    );
    vm.runInContext("config.onChange()", context);
    assert.deepEqual(stopped, activeModel ? ["POLICY_MODEL_BLOCKED"] : []);
  }
});

test("a local decode that finishes after revocation delivers no text", async () => {
  for (const revoked of [false, true]) {
    const { context, decode, finals } = chunkHarness();
    const pending = context.transcribe();
    if (revoked) {
      context._audioFeaturePolicy.activeFailure = () => ({
        code: "POLICY_MEETING_RECORDING_DISABLED",
      });
    }
    decode.resolve({ success: true, text: "said as the policy changed" });
    await pending;
    assert.deepEqual(plain(finals), revoked ? [] : ["said as the policy changed"]);
  }
});

test("an outside guest stops new local decodes and suppresses an in-flight result or error", async () => {
  for (const outcome of ["already-stopped", "result", "error"]) {
    const { context, decode, finals } = chunkHarness();
    let refused = outcome === "already-stopped";
    let decodes = 0;
    context._meetingAdmission = {
      activeRefusal: () => (refused ? "POLICY_EXTERNAL_ATTENDEES" : null),
    };
    context.parakeetManager.transcribeLocalParakeet = () => {
      decodes++;
      return decode.promise;
    };
    const pending = context.transcribe();
    refused = true;
    if (outcome === "error") decode.reject(new Error("Disconnected"));
    else decode.resolve({ success: true, text: "late" });
    await pending;
    assert.equal(decodes, outcome === "already-stopped" ? 0 : 1);
    assert.deepEqual(plain(finals), []);
  }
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

test("pollLocalMeetingBuffers holds unsettled tail behind Pyannote horizon and slices short speaker-change tails cleanly", () => {
  const { api } = harness();
  api.beginLocalSession();
  // Keep drainLocalChunkQueue idle so we inspect the exact queued chunks before decode.
  const pcmMs = (ms, amp = 0.2) =>
    toInt16Buffer(makeSine({ frequencyHz: 220, durationMs: ms, amplitude: amp }));

  // Capture started at T. Speaker 0 speaks T..T+5800ms, then Speaker 1 starts at T+5800..T+6600ms.
  // Pyannote has settled up to T+5100ms (0.5s right context + step lag).
  api.setLiveSpeakerState({
    active: true,
    startedAt: T,
    settledTimeSec: 5.1,
    lastSpeakerId: "speaker_0",
  });
  api.pushSystemPcm(pcmMs(4200, 0.25), T);
  api.pushSystemPcm(pcmMs(200, 0.001), T + 4200); // quiet dip inside settled audio
  api.pushSystemPcm(pcmMs(1400, 0.25), T + 4400); // Speaker 0 continues until T+5800
  api.pushSystemPcm(pcmMs(800, 0.25), T + 5800); // Speaker 1 opening words (unsettled!)

  // Settle a pending chunk so enqueueLocalChunk keeps subsequent items observable in queue.
  const blocker = api.getEnqueuedChunks();
  assert.equal(blocker.length, 0);

  // Trigger pollLocalMeetingBuffers — it MUST slice inside [T .. T+5100] and leave Speaker 1's
  // opening words (T+5800..T+6600) buffered for Pyannote's speaker-change split!
  api.pollBuffers();
  assert.ok(
    api.getBufferedSystemStartAt() <= T + 5100,
    `buffer start ${api.getBufferedSystemStartAt() - T}ms must stay at or before settled horizon 5100ms`
  );
  assert.ok(
    api.getBufferedSystemMs() >= 1500,
    "Speaker 0 tail + unsettled Speaker 1 opening must remain buffered"
  );

  // Now Pyannote settles up to T+6300 and detects Speaker 1 starting at T+5800.
  // Suppose only 800ms of Speaker 0 remained after the previous quiet split (~T+4300..T+5800 is 1500ms,
  // test an even shorter 600ms tail explicitly too!).
  const sliced = api.sliceSystem(T + 5800, "speaker_0", { boundarySplit: true });
  assert.equal(sliced, true, "speaker-change boundary must slice Speaker 0 tail cleanly");
  assert.equal(
    api.getBufferedSystemStartAt(),
    T + 5800,
    "Speaker 1's chunk must begin at the exact speaker boundary (T+5800)"
  );
  assert.equal(api.getBufferedSystemMs(), 800);

  // Verify a short 500ms tail (well below 1500ms MIN_BOUNDARY_CHUNK_MS, above 350ms MIN_SPEAKER_CHANGE_CHUNK_MS)
  // still slices cleanly on speaker_change instead of being clubbed into the next speaker.
  api.pushSystemPcm(pcmMs(500, 0.25), T + 6600);
  const shortSplit = api.sliceSystem(T + 6300, "speaker_1", { boundarySplit: true });
  assert.equal(
    shortSplit,
    true,
    "500ms speaker_change tail must split rather than club into next speaker"
  );
  assert.equal(api.getBufferedSystemStartAt(), T + 6300);
});
