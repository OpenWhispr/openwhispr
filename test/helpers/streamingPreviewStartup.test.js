const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");

function installFakeStreamingAudioGraph(window, { onFrameRef } = {}) {
  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 16000;
      this.audioWorklet = {
        addModule: async () => {},
      };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createAnalyser() {
      return { fftSize: 2048 };
    }
    async resume() {}
    async close() {
      this.state = "closed";
    }
  }

  class FakeAudioWorkletNode {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (msg) => {
          if (msg === "stop") this.port.onmessage?.({ data: "flushed" });
        },
      };
      if (onFrameRef) onFrameRef.current = (pcm) => this.port.onmessage?.({ data: pcm });
    }
    disconnect() {}
  }

  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  window.AudioContext = FakeAudioContext;
  window.AudioWorkletNode = FakeAudioWorkletNode;
}

function createFakeStream() {
  return {
    getTracks: () => [{ stop() {} }],
    getAudioTracks: () => [
      {
        label: "Test Mic",
        readyState: "live",
        muted: false,
        getSettings: () => ({ deviceId: "mic-1", sampleRate: 48000, channelCount: 1 }),
        stop() {},
      },
    ],
  };
}

function stubStreamingManager(createManager, overrides = {}) {
  const stream = createFakeStream();
  return createManager({
    sttConfig: { dictation: { mode: "streaming" }, streamingProvider: "gemini" },
    sttConfigGeneration: 0,
    voiceAgentRequested: false,
    translationRequested: false,
    isRecording: false,
    isStreaming: false,
    isProcessing: false,
    streamingStartInProgress: false,
    _streamingStartSettlementWaiters: [],
    _streamingCancellationGeneration: 0,
    _streamingSessionGeneration: 0,
    _activationCaptureGeneration: 0,
    warmupFailureStreak: 0,
    workletModuleLoaded: false,
    cachedMicDeviceId: "mic-1",
    preparedMicCapture: {
      active: false,
      take: async () => ({ stream, constraints: { audio: true }, chunks: [] }),
    },
    micRecovery: { stop() {} },
    isRecordingAllowedByPolicy: () => true,
    _beginActivationCapture: async () => true,
    _takeActivationCapture: () => null,
    _cancelActivationCapture() {},
    _startRecordingSpool: () => ({ addSegment: () => () => {}, finish() {} }),
    _takeRecordingSpool: () => null,
    startStreamingFallbackRecorder() {
      this.streamingFallbackRecorder = { state: "recording", stop() {} };
      return this.streamingFallbackRecorder;
    },
    finishStreamingFallbackSegment: async () => null,
    collectStreamingFallbackAudio: async () => null,
    beginMicRecovery: async () => {},
    getWorkletBlobUrl: () => "blob:worklet",
    cacheMicrophoneDeviceId: async () => {},
    _warmMicDriverIfCold: async () => {},
    _markCaptureStreamReleased() {},
    ...overrides,
  });
}

test("warmed OpenWhispr Cloud Gemini opens Live Transcript immediately on recording start before WebSocket connect resolves, and buffers opening PCM frames", async (t) => {
  const frameSender = { current: null };
  const { window, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-streaming-preview-startup-warm-",
    settingsKey: "__streamingPreviewWarmSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
      preferredLanguage: "en",
      showTranscriptionPreview: true,
      toneStyleEnabled: false,
      customPrompts: {},
    },
  });
  installFakeStreamingAudioGraph(window, { onFrameRef: frameSender });

  const events = [];
  const sentFrames = [];
  const connectGate = deferred();
  const noopDispose = () => () => {};

  Object.assign(window.electronAPI, {
    geminiStreamingWarmup: async () => ({
      success: true,
      supportsLivePartials: true,
    }),
    geminiStreamingStart: async () => {
      events.push("ws-start-called");
      await connectGate.promise;
      events.push("ws-start-resolved");
      return { success: true, usedWarmConnection: false, supportsLivePartials: true };
    },
    geminiStreamingSend: (buf) => sentFrames.push(buf),
    geminiStreamingStop: async () => ({ success: true, text: "" }),
    onGeminiPartialTranscript: noopDispose,
    onGeminiFinalTranscript: noopDispose,
    onGeminiError: noopDispose,
    onGeminiSessionEnd: noopDispose,
    updateDictationPreview: async (text, opts) => {
      events.push({ type: "preview-update", text, opts });
      return { success: true };
    },
    hideDictationPreview: async () => {
      events.push({ type: "preview-hide" });
      return { success: true };
    },
  });

  const manager = stubStreamingManager(createManager, {
    onStateChange: (state) => events.push({ type: "state", isRecording: state.isRecording }),
  });

  assert.equal(await manager.warmupStreamingConnection({ warmMic: false }), true);

  const startPromise = manager.startStreamingRecording();
  for (let i = 0; i < 10 && !events.includes("ws-start-called"); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  // Before the cold WebSocket handshake finishes, both recording state AND the
  // "Listening..." preview session must already be active, and early audio must
  // wait safely in renderer heldFrames instead of hitting a stale socket.
  assert.deepEqual(events, [
    { type: "state", isRecording: true },
    { type: "preview-update", text: "", opts: { openSession: true } },
    "ws-start-called",
  ]);

  const openingFrame = new Int16Array([100, -100, 200, -200]).buffer;
  frameSender.current(openingFrame);
  assert.equal(sentFrames.length, 0, "opening audio waits until the session starts");

  connectGate.resolve();
  assert.equal(await startPromise, true);
  assert.equal(sentFrames.length, 1, "held opening audio flushes into the started session");
  assert.strictEqual(sentFrames[0], openingFrame);
  assert.equal(
    events.filter((e) => e?.type === "preview-update").length,
    1,
    "preview session opens exactly once"
  );
});

test("micro-batched Cloud Gemini language and Hosted STT suppress preview at start without flashing open", async (t) => {
  const { window, createManager, setSettings } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-streaming-preview-startup-batched-",
    settingsKey: "__streamingPreviewBatchedSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
      preferredLanguage: "ru",
      showTranscriptionPreview: true,
      toneStyleEnabled: false,
      customPrompts: {},
    },
  });
  installFakeStreamingAudioGraph(window);

  const previewCalls = [];
  const noopDispose = () => () => {};
  Object.assign(window.electronAPI, {
    geminiStreamingWarmup: async () => ({
      success: true,
      supportsLivePartials: false,
    }),
    geminiStreamingStart: async () => ({
      success: true,
      usedWarmConnection: true,
      supportsLivePartials: false,
    }),
    geminiStreamingSend: () => {},
    geminiStreamingStop: async () => ({ success: true, text: "" }),
    onGeminiPartialTranscript: noopDispose,
    onGeminiFinalTranscript: noopDispose,
    onGeminiError: noopDispose,
    onGeminiSessionEnd: noopDispose,
    dictationRealtimeStart: async () => ({ success: true }),
    dictationRealtimeSend: () => {},
    dictationRealtimeStop: async () => ({ success: true, text: "" }),
    onDictationRealtimePartial: noopDispose,
    onDictationRealtimeFinal: noopDispose,
    onDictationRealtimeError: noopDispose,
    onDictationRealtimeSessionEnd: noopDispose,
    updateDictationPreview: async (text, opts) => {
      previewCalls.push({ kind: "update", text, opts });
      return { success: true };
    },
    hideDictationPreview: async () => {
      previewCalls.push({ kind: "hide" });
      return { success: true };
    },
  });

  const manager = stubStreamingManager(createManager);
  assert.equal(await manager.warmupStreamingConnection({ warmMic: false }), true);
  assert.equal(await manager.startStreamingRecording(), true);
  assert.equal(
    previewCalls.some((c) => c.kind === "update"),
    false,
    "micro-batched route must never open the preview panel"
  );
  assert.equal(
    previewCalls.some((c) => c.kind === "hide"),
    true
  );

  // Account switch clears cached language capabilities.
  manager.invalidateSttConfig();
  assert.equal(manager._geminiLivePartialsByLanguage.size, 0);

  // Hosted STT (commit-on-stop) also stays on the compact waveform pill.
  previewCalls.length = 0;
  setSettings({
    useLocalWhisper: false,
    cloudTranscriptionMode: "openwhispr",
    isSignedIn: true,
    preferredLanguage: "en",
    showTranscriptionPreview: true,
    toneStyleEnabled: false,
    customPrompts: {},
  });
  const hostedManager = stubStreamingManager(createManager, {
    sttConfig: { dictation: { mode: "streaming" }, streamingProvider: "hosted-stt" },
  });
  assert.equal(await hostedManager.startStreamingRecording(), true);
  assert.equal(
    previewCalls.some((c) => c.kind === "update"),
    false,
    "Hosted STT must not open an empty live-transcript panel"
  );
});

test("unwarmed Cloud Gemini opens preview as soon as start confirms live partials, and hides preview on batch fallback", async (t) => {
  const { window, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-streaming-preview-startup-pending-",
    settingsKey: "__streamingPreviewPendingSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
      preferredLanguage: "nl",
      showTranscriptionPreview: true,
      toneStyleEnabled: false,
      customPrompts: {},
    },
  });
  installFakeStreamingAudioGraph(window);

  const previewCalls = [];
  const noopDispose = () => () => {};
  let nextStartResult = {
    success: true,
    usedWarmConnection: false,
    supportsLivePartials: true,
  };

  Object.assign(window.electronAPI, {
    geminiStreamingStart: async () => nextStartResult,
    geminiStreamingSend: () => {},
    geminiStreamingStop: async () => ({ success: true, text: "" }),
    onGeminiPartialTranscript: noopDispose,
    onGeminiFinalTranscript: noopDispose,
    onGeminiError: noopDispose,
    onGeminiSessionEnd: noopDispose,
    updateDictationPreview: async (text, opts) => {
      previewCalls.push({ kind: "update", text, opts });
      return { success: true };
    },
    hideDictationPreview: async () => {
      previewCalls.push({ kind: "hide" });
      return { success: true };
    },
  });

  // First cold press without warmup opens preview right when start resolves — no speech partial needed.
  const manager = stubStreamingManager(createManager);
  assert.equal(await manager.startStreamingRecording(), true);
  assert.deepEqual(previewCalls, [{ kind: "update", text: "", opts: { openSession: true } }]);

  // Next recording for the same language now knows supportsLivePartials=true at t=0; if the
  // gateway fails over to batch (503), the opened preview is hidden cleanly.
  previewCalls.length = 0;
  nextStartResult = { success: false, status: 503, error: "Gateway busy" };
  const failoverManager = stubStreamingManager(createManager, {
    _geminiLivePartialsByLanguage: manager._geminiLivePartialsByLanguage,
  });
  assert.equal(await failoverManager.startStreamingRecording(), true);
  assert.equal(failoverManager._streamingFailoverReason, "session_unavailable");
  assert.deepEqual(previewCalls, [
    { kind: "update", text: "", opts: { openSession: true } },
    { kind: "hide" },
  ]);
});

test("mid-recording Cloud Gemini socket drop discards partial pre-drop text and uploads full fallback recording without Hosted STT tags", async (t) => {
  const frameSender = { current: null };
  const { window, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-streaming-preview-startup-mid-drop-",
    settingsKey: "__streamingPreviewMidDropSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
      preferredLanguage: "en",
      showTranscriptionPreview: true,
      toneStyleEnabled: false,
      customPrompts: {},
    },
  });
  installFakeStreamingAudioGraph(window, { onFrameRef: frameSender });

  let onFinalListener = null;
  let onErrorListener = null;
  let onSessionEndListener = null;
  let finalizeCalled = false;
  const cloudUploads = [];

  Object.assign(window.electronAPI, {
    geminiStreamingStart: async () => ({
      success: true,
      usedWarmConnection: true,
      supportsLivePartials: true,
    }),
    geminiStreamingSend: () => {},
    geminiStreamingFinalize: async () => {
      finalizeCalled = true;
      return { success: true, text: "First sentence only." };
    },
    geminiStreamingStop: async () => ({ success: true, text: "First sentence only." }),
    onGeminiPartialTranscript: () => () => {},
    onGeminiFinalTranscript: (cb) => {
      onFinalListener = cb;
      return () => {};
    },
    onGeminiError: (cb) => {
      onErrorListener = cb;
      return () => {};
    },
    onGeminiSessionEnd: (cb) => {
      onSessionEndListener = cb;
      return () => {};
    },
    updateDictationPreview: async () => ({ success: true }),
    hideDictationPreview: async () => ({ success: true }),
    completeDictationPreview: async () => ({ success: true }),
    dismissDictationPreview: async () => ({ success: true }),
  });

  const fallbackAudio = new Blob(["full recording including post-drop speech"], {
    type: "audio/webm",
  });
  const completions = [];
  const manager = stubStreamingManager(createManager, {
    collectStreamingFallbackAudio: async () => fallbackAudio,
    processWithOpenWhisprCloud: async (blob, metadata) => {
      cloudUploads.push({ text: await blob.text(), metadata });
      return { text: "First sentence only. Plus everything spoken after drop." };
    },
    onTranscriptionComplete: (res) => completions.push(res),
  });

  assert.equal(await manager.startStreamingRecording(), true);
  // Feed speech energy so the local speech gate treats the capture as non-silent.
  const loudFrame = new Int16Array(1600).fill(6000).buffer;
  for (let i = 0; i < 6; i += 1) frameSender.current(loudFrame);

  // Turn 1 finalizes before the socket drops mid-dictation.
  onFinalListener("First sentence only.");
  onSessionEndListener({ text: "First sentence only." });
  onErrorListener("Gemini WebSocket closed unexpectedly");
  assert.equal(manager._streamingFailoverReason, "stream_no_final");

  assert.equal(await manager.stopStreamingRecording(), true);
  assert.equal(finalizeCalled, false, "failed-over session skips provider finalize");
  assert.equal(cloudUploads.length, 1);
  assert.equal(cloudUploads[0].text, "full recording including post-drop speech");
  assert.equal(
    Object.hasOwn(cloudUploads[0].metadata, "streamingFallbackReason"),
    false,
    "Gemini failover must not attach Hosted STT rollout telemetry tags"
  );
  assert.equal(completions.at(-1)?.text, "First sentence only. Plus everything spoken after drop.");
});

test("startStreamingRecording hides opened Live Transcript preview when start fails with TRANSCRIPTION_CANCELLED", async (t) => {
  const { window, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-streaming-preview-startup-cancelled-",
    settingsKey: "__streamingPreviewCancelledSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-4o-transcribe",
      isSignedIn: false,
      preferredLanguage: "en",
      showTranscriptionPreview: true,
      toneStyleEnabled: false,
      customPrompts: {},
    },
  });
  installFakeStreamingAudioGraph(window);

  const previewEvents = [];
  const noopDispose = () => () => {};
  Object.assign(window.electronAPI, {
    dictationRealtimeStart: async () => ({
      success: false,
      code: "TRANSCRIPTION_CANCELLED",
      error: "Another recording is active",
    }),
    dictationRealtimeSend: () => {},
    dictationRealtimeStop: async () => ({ success: true, text: "" }),
    onDictationRealtimePartial: noopDispose,
    onDictationRealtimeFinal: noopDispose,
    onDictationRealtimeError: noopDispose,
    onDictationRealtimeSessionEnd: noopDispose,
    updateDictationPreview: async (text, opts) => {
      previewEvents.push({ kind: "update", text, opts });
      return { success: true };
    },
    hideDictationPreview: async () => {
      previewEvents.push({ kind: "hide" });
      return { success: true };
    },
  });

  const manager = stubStreamingManager(createManager, {
    getStreamingProviderName: () => "openai-realtime",
  });
  assert.equal(await manager.startStreamingRecording(), false);
  assert.deepEqual(previewEvents, [
    { kind: "update", text: "", opts: { openSession: true } },
    { kind: "hide" },
  ]);
});

// A Gemini dictation with its socket and uploads under the test's control.
async function startGeminiDictation(
  t,
  { mode, finalize, stopText = "", recording = true, loudness = 6000, upload }
) {
  const frameSender = { current: null };
  const { window, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-gemini-drop-",
    settingsKey: "__geminiDropSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: mode,
      cloudTranscriptionProvider: "gemini",
      cloudTranscriptionModel: "gemini-3.5-transcribe-live",
      isSignedIn: mode === "openwhispr",
      preferredLanguage: "en",
      toneStyleEnabled: false,
      customPrompts: {},
    },
  });
  installFakeStreamingAudioGraph(window, { onFrameRef: frameSender });

  const emit = {};
  const listen = (name) => (callback) => {
    emit[name] = callback;
    return () => {};
  };
  const seen = { sent: 0, finalizes: 0, uploads: [], errors: [], completions: [], failed: [] };
  Object.assign(window.electronAPI, {
    geminiStreamingStart: async () => ({ success: true, usedWarmConnection: true }),
    geminiStreamingSend: () => (seen.sent += 1),
    geminiStreamingFinalize: async () => {
      seen.finalizes += 1;
      return finalize();
    },
    geminiStreamingStop: async () => ({ success: true, text: stopText }),
    onGeminiPartialTranscript: listen("partial"),
    onGeminiFinalTranscript: listen("final"),
    onGeminiError: listen("error"),
    onGeminiSessionEnd: listen("sessionEnd"),
    updateDictationPreview: async () => ({ success: true }),
    hideDictationPreview: async () => ({ success: true }),
    completeDictationPreview: async () => ({ success: true }),
    dismissDictationPreview: async () => ({ success: true }),
  });

  const uploadVia = (route) => async (blob) => {
    seen.uploads.push({ route, audio: await blob.text() });
    return upload();
  };
  const manager = stubStreamingManager(createManager, {
    collectStreamingFallbackAudio: async () =>
      recording ? new Blob(["the whole recording"], { type: "audio/webm" }) : null,
    processWithOpenWhisprCloud: uploadVia("cloud"),
    processWithOpenAIAPI: uploadVia("byok"),
    saveFailedTranscription: async (message, _code, _metadata, kept) => {
      seen.failed.push({ message, transcript: kept.transcript });
      return true;
    },
    onTranscriptionComplete: (result) => seen.completions.push(result.text),
    onError: (error) => seen.errors.push(error),
  });

  assert.equal(await manager.startStreamingRecording(), true);
  const speak = () => {
    const frame = new Int16Array(1600).fill(loudness).buffer;
    for (let i = 0; i < 6; i += 1) frameSender.current(frame);
  };
  const drop = (text) => {
    emit.sessionEnd({ text });
    emit.error("Connection lost (code: 1006)");
  };
  speak();
  return { manager, emit, seen, speak, drop };
}

for (const mode of ["byok", "openwhispr"]) {
  test(`${mode} Gemini: a drop mid-recording pastes everything that was said`, async (t) => {
    const { manager, emit, seen, speak, drop } = await startGeminiDictation(t, {
      mode,
      finalize: () => ({ success: true, text: "Before the drop." }),
      stopText: "Before the drop.",
      upload: () => ({ text: "Before the drop. And after it." }),
    });
    emit.final("Before the drop.");
    drop("Before the drop.");
    const sentBeforeDrop = seen.sent;
    assert.equal(manager.isStreaming, true, "the recording carries on");
    assert.deepEqual(seen.errors, []);
    speak();
    assert.equal(seen.sent, sentBeforeDrop);

    assert.equal(await manager.stopStreamingRecording(), true);
    assert.equal(seen.finalizes, 0);
    assert.deepEqual(seen.uploads, [
      { route: mode === "byok" ? "byok" : "cloud", audio: "the whole recording" },
    ]);
    assert.deepEqual(seen.completions, ["Before the drop. And after it."]);
    assert.deepEqual(seen.errors, []);
  });

  test(`${mode} Gemini: a socket lost while stopping uploads the recording`, async (t) => {
    const { manager, emit, seen } = await startGeminiDictation(t, {
      mode,
      finalize: () => ({ success: false, error: "Connection lost" }),
      stopText: "Only the start",
      upload: () => ({ text: "Only the start, then the end." }),
    });
    emit.partial("Only the start");

    assert.equal(await manager.stopStreamingRecording(), true);
    assert.equal(seen.finalizes, 1);
    assert.equal(seen.uploads.length, 1);
    assert.deepEqual(seen.completions, ["Only the start, then the end."]);
  });

  test(`${mode} Gemini: what was heard before a drop outlives a failed upload`, async (t) => {
    const { manager, emit, seen, drop } = await startGeminiDictation(t, {
      mode,
      finalize: () => ({ success: true, text: "" }),
      stopText: "Before the drop, and a half",
      upload: () => {
        throw new Error("fetch failed");
      },
    });
    emit.partial("Before the drop, and a half");
    drop("Before the drop, and a half");

    assert.equal(await manager.stopStreamingRecording(), true);
    assert.equal(seen.uploads.length, 1);
    assert.equal(seen.errors.length, 1);
    assert.equal(seen.errors[0].transcript, "Before the drop, and a half");
    assert.deepEqual(seen.failed, [
      { message: "fetch failed", transcript: "Before the drop, and a half" },
    ]);
  });
}

test("byok Gemini: speech too quiet for the speech gate still uploads once it was heard", async (t) => {
  for (const heard of ["Barely audible", ""]) {
    const { manager, seen, drop } = await startGeminiDictation(t, {
      mode: "byok",
      finalize: () => ({ success: true, text: "" }),
      stopText: heard,
      loudness: 5,
      upload: () => ({ text: "Barely audible speech." }),
    });
    drop(heard);
    assert.equal(await manager.stopStreamingRecording(), true);
    assert.equal(seen.uploads.length, heard ? 1 : 0, "only silence is skipped");
    assert.deepEqual(seen.completions, [heard ? "Barely audible speech." : ""]);
  }
});

test("byok Gemini: with no recording to upload, a dropped session pastes what it heard", async (t) => {
  const { manager, seen, drop } = await startGeminiDictation(t, {
    mode: "byok",
    finalize: () => ({ success: true, text: "" }),
    stopText: "Before the drop.",
    recording: false,
    upload: () => assert.fail("nothing to upload"),
  });
  drop("Before the drop.");

  assert.equal(await manager.stopStreamingRecording(), true);
  assert.deepEqual(seen.completions, ["Before the drop."]);
});
