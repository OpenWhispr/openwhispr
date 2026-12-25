const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const DeepgramStreaming = require("../../src/helpers/deepgramStreaming.js");
const OpenAIRealtimeStreaming = require("../../src/helpers/openaiRealtimeStreaming");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

const {
  fragmentFilterLanguages,
  isWrongScriptFragment,
  createMeetingHallucinationGuard,
} = require("../../src/helpers/meetingFragmentFilter");
const { pickIdentificationForPoint } = require("../../src/helpers/speakerRangeMatch");
const {
  MAX_FRESH_CHUNK_MS,
  bufferEntriesDurationMs,
  localBufferEntry,
  describeLocalChunk,
} = require("../../src/helpers/meetingLocalChunk");
const { isSystemEchoCandidate } = require("../../src/helpers/meetingMicHoldback");
const { createMeetingUsageMeter } = require("../../src/helpers/meetingUsageMeter");

test("a short fragment in a script the meeting language doesn't use is dropped", () => {
  for (const fragment of ["어.", "Да.", "うん。", "是啊。", "음."]) {
    assert.equal(isWrongScriptFragment(fragment, ["en"]), true, fragment);
  }
});

test("a fragment in the meeting language's own script is kept", () => {
  assert.equal(isWrongScriptFragment("Да.", ["ru"]), false);
  assert.equal(isWrongScriptFragment("うん。", ["ja"]), false);
  assert.equal(isWrongScriptFragment("是啊。", ["zh"]), false);
  assert.equal(isWrongScriptFragment("네.", ["ko"]), false);
});

test("Japanese responses with a shared-script vowel mark are kept only in an expected script", () => {
  for (const text of ["えー。", "はーい", "ノー。", "オーケー"]) {
    assert.equal(isWrongScriptFragment(text, ["ja"]), false, text);
    assert.equal(isWrongScriptFragment(text, ["en"]), true, text);
  }
});

test("Latin text is never treated as a wrong script", () => {
  assert.equal(isWrongScriptFragment("Ja.", ["en"]), false);
  assert.equal(isWrongScriptFragment("OK", ["ja"]), false);
});

test("rows longer than four characters are kept whatever their script", () => {
  assert.equal(isWrongScriptFragment("어어어.", ["en"]), true);
  assert.equal(isWrongScriptFragment("어어어어.", ["en"]), false);
  assert.equal(isWrongScriptFragment("Это длинная фраза", ["en"]), false);
});

test("rows without letters are kept", () => {
  assert.equal(isWrongScriptFragment("…", ["en"]), false);
  assert.equal(isWrongScriptFragment("1.", ["en"]), false);
});

test("any of the user's languages makes its script expected", () => {
  assert.equal(isWrongScriptFragment("Да.", ["en", "ru"]), false);
  assert.equal(isWrongScriptFragment("어.", ["en", "ru"]), true);
  assert.equal(isWrongScriptFragment("어.", ["es", "eu"]), true);
});

test("region codes count as their base language", () => {
  assert.equal(isWrongScriptFragment("어.", ["en-GB"]), true);
  assert.equal(isWrongScriptFragment("是啊。", ["zh-TW"]), false);
});

test("nothing is dropped when the expected languages aren't known", () => {
  assert.equal(isWrongScriptFragment("어.", []), false);
  assert.equal(isWrongScriptFragment("어.", ["xx"]), false);
  assert.equal(isWrongScriptFragment("어.", ["en", "xx"]), false);
});

test("the meeting language wins, and spoken languages stand in for auto", () => {
  assert.deepEqual(fragmentFilterLanguages({ language: "en", spokenLanguages: ["ru"] }), ["en"]);
  assert.deepEqual(fragmentFilterLanguages({ spokenLanguages: ["en", "ru"] }), ["en", "ru"]);
  assert.deepEqual(fragmentFilterLanguages({ language: "auto", spokenLanguages: ["de"] }), ["de"]);
  assert.deepEqual(fragmentFilterLanguages({}), []);
  // Sarvam on auto keeps a short Indian-language reply even for an English speaker.
  const sarvam = { provider: "sarvam-realtime", language: "auto", spokenLanguages: ["en"] };
  assert.equal(isWrongScriptFragment("हाँ", fragmentFilterLanguages(sarvam)), false);
  assert.deepEqual(fragmentFilterLanguages({ ...sarvam, language: "hi" }), ["hi"]);
  assert.deepEqual(fragmentFilterLanguages(null), []);
});

test("an unsupported Sarvam language uses auto detection for short replies", () => {
  const options = { provider: "sarvam-realtime", language: "fr", spokenLanguages: ["en"] };
  assert.equal(isWrongScriptFragment("हाँ", fragmentFilterLanguages(options)), false);
});

// Runs the real streaming final handler from ipcHandlers.js with its
// collaborators stubbed, so the wiring is tested and not just the helper.
const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
const sliceBetween = (startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return source.slice(start, end);
};

function streamingHarness({ language, spokenLanguages, onSegment = () => {} }) {
  const accepted = [];
  const streams = { mic: new OpenAIRealtimeStreaming(), system: new OpenAIRealtimeStreaming() };
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (channel, payload) => {
        if (channel === "meeting-transcription-segment") onSegment(payload);
      },
    },
  };
  const noSuppression = { suppress: false, reason: null };
  const context = {
    DeepgramStreaming,
    createMeetingUsageMeter,
    _meetingMicStreaming: streams.mic,
    _meetingSystemStreaming: streams.system,
    windowManager: { controlPanelWindow: win },
    _startOrSkipDiarization() {},
    meetingDiarizationSegments: accepted,
    meetingLiveIdentifications: [],
    pickIdentificationForPoint,
    meetingConnectionOptions: { language, spokenLanguages },
    fragmentFilterLanguages,
    _meetingHallucinationGuard: createMeetingHallucinationGuard({
      languages: fragmentFilterLanguages({ language, spokenLanguages }),
    }),
    debugLogger: { debug() {} },
    meetingEchoLeakDetector: { isMicProbablyRenderBleed: () => false },
    isSystemEchoCandidate,
    shouldSuppressMicTranscriptSegment: () => noSuppression,
    shouldSkipDuplicateMicSegment: () => false,
    hasRiskyMicDuplicateProfile: () => false,
    removePendingMicFinalsFor: () => [],
    removeRacingMicEntriesFor: () => [],
    cancelMeetingReconnect: null,
    meetingReconnectPromise: null,
    gatewayLimitTimer: null,
    clearTimeout,
    meetingTranscriptIncomplete: false,
    drainingMeetingStreams: new Map(),
    clearMeetingSystemAudioSilenceTimer() {},
    stopMeetingSystemAudioWatchdog() {},
    flushPendingMeetingMicChunks() {},
    stopMeetingAec: async () => {},
    stopLiveSpeakerIdentification: async () => null,
    meetingLocalWin: null,
    meetingLocalMode: false,
    meetingNoteId: 11,
    meetingSpeakerIndexBase: 0,
    flushPendingMicFinals() {},
    resetMeetingStreamingState() {},
    captureMeetingDiarizationState: async () => ({ diarizationSegments: accepted }),
  };
  vm.createContext(context);
  vm.runInContext(
    `${sliceBetween("const appendMeetingLocalTranscript = ", "function flushPendingMicFinals(")}
    ${sliceBetween(
      "const attachMeetingStreamingHandlers = ",
      "const resetMeetingReconnectAudio = "
    )}
    ${sliceBetween("const stopMeetingReconnect = ", "const resetMeetingStreamingState = ")}
    ${sliceBetween("const disconnectMeetingStreaming = ", "const clearMeetingSystemAudioSilenceTimer = ")}
    ${sliceBetween("const abandonsLocalBacklog = ", "const dropMeetingMicDiarizationCapture = ")}
    ${sliceBetween("const stopMeetingTranscription = ", "const meetingTranscriptionLifecycle = ")}
    this.attach = attachMeetingStreamingHandlers;
    this.stop = stopMeetingTranscription;`,
    context
  );
  for (const [source, streaming] of Object.entries(streams)) context.attach(streaming, win, source);
  let turn = 0;
  const finish = (source, text) => {
    const streaming = streams[source];
    streaming.handleMessage(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.delta",
        delta: text,
      })
    );
    streaming.handleMessage(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: `turn-${turn++}`,
        transcript: text,
      })
    );
  };
  return {
    get finals() {
      return accepted.map((segment) => segment.text);
    },
    guard: context._meetingHallucinationGuard,
    finish,
    finishOnStop(source, text) {
      const streaming = streams[source];
      streaming.audioBytesSent = 1;
      streaming._audibleThroughBytes = 1;
      streaming.ws = {
        readyState: 1,
        send() {
          queueMicrotask(() => finish(source, text));
        },
        close() {},
      };
    },
    stop: () => context.stop(),
  };
}

test("a streamed fragment in the meeting's own script is kept", () => {
  const run = streamingHarness({ language: "ko" });
  run.finish("system", "네.");
  assert.deepEqual(run.finals, ["네."]);
});

async function recordingHarness(t, { language = "en", spokenLanguages } = {}) {
  const writes = [];
  let segmentListener;
  let store;
  t.after(() => store?.stopRecording());
  const streaming = streamingHarness({
    language,
    spokenLanguages,
    onSegment: (segment) => segmentListener?.(segment),
  });
  const noopListener = () => () => {};
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        checkSystemAudioAccess: async () => ({
          granted: true,
          status: "granted",
          mode: "native",
          strategy: "native",
        }),
        meetingTranscriptionStart: async () => ({
          success: true,
          systemAudioMode: "native",
          systemAudioStrategy: "native",
        }),
        meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
        meetingTranscriptionStop: streaming.stop,
        updateNote: async (id, patch) => {
          writes.push({ id, patch });
          return { success: true };
        },
        onMeetingTranscriptionSegment: (callback) => {
          segmentListener = callback;
          return () => {
            segmentListener = null;
          };
        },
        onMeetingSpeakerIdentified: noopListener,
        onMeetingSpeakersMerged: noopListener,
        onMeetingSessionSpeakerConfigUpdated: noopListener,
        onMeetingTranscriptionError: noopListener,
        onMeetingTranscriptionFatalError: noopListener,
        onMeetingSystemAudioSilent: noopListener,
        onMeetingDiarizationComplete: noopListener,
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-fragment-stop-test-",
  });
  store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  assert.equal(
    await store.startRecording({ noteId: 11, noteTitle: "Meeting", folderId: null }),
    true
  );
  return { streaming, store, writes };
}

for (const source of ["mic", "system"]) {
  test(`rejected-only ${source} fragments stay absent after stop and never reach note persistence`, async (t) => {
    const { streaming, store, writes } = await recordingHarness(t);
    streaming.finish(source, "어.");
    streaming.finish(source, "Да.");
    assert.equal(store.useMeetingRecordingStore.getState().transcript, "");
    assert.equal(store.useMeetingRecordingStore.getState()[`${source}Partial`], "");

    await store.stopRecording();

    assert.equal(store.useMeetingRecordingStore.getState().transcript, "");
    assert.deepEqual(store.useMeetingRecordingStore.getState().segments, []);
    assert.deepEqual(writes, []);
  });
}

test("valid speech finalized during disconnect still reaches the saved note", async (t) => {
  const { streaming, store, writes } = await recordingHarness(t);
  streaming.finishOnStop("mic", "One last thing.");
  await store.stopRecording();
  assert.equal(store.useMeetingRecordingStore.getState().transcript, "One last thing.");
  assert.deepEqual(
    JSON.parse(writes.at(-1).patch.transcript).map(({ text, source }) => ({ text, source })),
    [{ text: "One last thing.", source: "mic" }]
  );
});

test("a wrong-script final arriving during disconnect is not saved", async (t) => {
  const { streaming, store, writes } = await recordingHarness(t, {
    language: "auto",
    spokenLanguages: ["en"],
  });
  streaming.finishOnStop("mic", "어.");
  await store.stopRecording();
  assert.equal(store.useMeetingRecordingStore.getState().transcript, "");
  assert.deepEqual(writes, []);
});

// Runs the real local chunk transcriber with a stubbed engine returning `text`.
function localHarness({ language, text }) {
  const finals = [];
  const context = {
    self: {
      _audioFeaturePolicy: { activeFailure: () => null },
      _resolveWhisperVadOptions: () => ({}),
      whisperManager: { transcribeLocalWhisper: async () => ({ success: true, text }) },
      _meetingHallucinationGuard: createMeetingHallucinationGuard({
        languages: fragmentFilterLanguages({ language }),
      }),
    },
    meetingConnectionOptions: { language },
    fragmentFilterLanguages,
    Buffer,
    MAX_FRESH_CHUNK_MS,
    bufferEntriesDurationMs,
    describeLocalChunk,
    meetingLocalBuffers: {
      mic: [localBufferEntry(Buffer.alloc(4800), { capturedAt: 0 })],
      system: [localBufferEntry(Buffer.alloc(4800), { capturedAt: 0 })],
    },
    isSystemEchoCandidate,
    shouldSuppressMicTranscriptSegment: () => ({ suppress: false }),
    shouldSkipDuplicateMicSegment: () => false,
    hasRiskyMicDuplicateProfile: () => false,
    meetingLocalProvider: "whisper",
    meetingLocalModel: "base",
    meetingLocalLanguage: language,
    downsample24kTo16k: (pcm) => pcm,
    computeChunkStats: () => ({ rms: 0.1, peak: 0.5, sampleCount: 1600 }),
    resolveMicChunkAction: () => ({ action: "send", reason: null }),
    pcm16ToWav: (pcm) => pcm,
    isSherpaLocalProvider: () => false,
    assertMeetingAllowed: () => {},
    debugLogger: { debug() {} },
    removePendingMicFinalsFor: () => [],
    removeRacingMicEntriesFor: () => [],
    sendMeetingFinalSegment: (segment) => finals.push(segment.text),
  };
  vm.createContext(context);
  vm.runInContext(
    `(function () {
      ${sliceBetween("const transcribeLocalMeetingChunk = ", "const transcribeAllLocalBuffers =")}
      this.transcribe = transcribeLocalMeetingChunk;
    }).call(self);`,
    context
  );
  return { finals, transcribe: (source) => context.self.transcribe(source) };
}

test("a locally transcribed wrong-script fragment never reaches the transcript", async () => {
  for (const source of ["mic", "system"]) {
    const run = localHarness({ language: "en", text: " 어. " });
    await run.transcribe(source);
    assert.deepEqual(run.finals, [], source);
  }
});

test("a locally transcribed row in an expected script is kept", async () => {
  const run = localHarness({ language: "en", text: "OK." });
  await run.transcribe("system");
  assert.deepEqual(run.finals, ["OK."]);
});

test("streamed finals without end timestamps are not dropped by local-silence cross-check", () => {
  const run = streamingHarness({ language: "en" });
  const now = Date.now();
  for (let t = now - 2000; t < now + 2000; t += 100) {
    run.guard.recordAudioActivity("system", t, t + 100, 0.0004, 0.002);
  }
  run.finish("system", "Let's finalize the schedule today.");
  assert.deepEqual(run.finals, ["Let's finalize the schedule today."]);
});
