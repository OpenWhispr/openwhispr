const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

async function loadManagerClass(t, mockModules) {
  const { AudioManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-streaming-finalization-test-",
    settingsKey: "__streamingFinalizationSettings",
    settings: {
      useLocalWhisper: false,
      transcriptionMode: "providers",
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "openai",
    },
    mockModules,
  });
  return AudioManager;
}

function createFinalizingManager(AudioManager) {
  const states = [];
  let providerStopCalls = 0;
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    isRecording: true,
    preparedMicCapture: { active: false },
    isProcessing: false,
    isStreaming: true,
    streamingStartInProgress: false,
    _streamingStartSettlementWaiters: [],
    stopRequestedDuringStreamingStart: false,
    recordingStartTime: Date.now(),
    _streamingStopPromise: null,
    _streamingStopMode: null,
    _streamingCancellationGeneration: 0,
    _activeTranscriptionAbortController: null,
    _streamingSessionGeneration: 7,
    _activeStreamingSessionId: 7,
    _streamingMicSwapPromise: null,
    streamingFinalText: "",
    streamingPartialText: "",
    streamingTextBump: null,
    streamingTextDebounce: null,
    streamingCleanupFns: [],
    streamingProcessor: null,
    streamingSource: null,
    streamingAnalyser: null,
    streamingAudioContext: null,
    streamingStream: null,
    streamingFallbackRecorder: null,
    streamingFallbackChunks: [],
    _streamingFallbackSegments: [],
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    micRecovery: { stop() {} },
    finishStreamingFallbackSegment: async () => null,
    mergeRecordedSegments: async () => null,
    getLargestRecordedSegment: () => null,
    awaitStreamingTextSettled: async () => {},
    getStreamingProvider: () => ({
      awaitsFinalTranscript: true,
      finalize() {},
      async stop() {
        providerStopCalls += 1;
        return { success: true };
      },
    }),
    getEffectiveSttLanguage: () => "auto",
    getStreamingProviderName: () => "openai",
    shouldUseStreaming: () => false,
    onStateChange: (state) => states.push(state),
    onTranscriptionComplete() {},
  });
  return { manager, states, getProviderStopCalls: () => providerStopCalls };
}

test("streamed selection failures keep local error parameters and recovery details without publishing text", async (t) => {
  const AudioManager = await loadManagerClass(t, {
    "/config/prompts": "export const resolvePrompt = () => 'agent prompt';",
  });
  Object.assign(globalThis.__streamingFinalizationSettings, {
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentModel: "local-model",
  });
  const { manager } = createFinalizingManager(AudioManager);
  const errors = [];
  const published = [];
  manager.streamingFinalText = "replace this";
  manager.voiceAgentRequested = true;
  manager.consumeScreenContext = async () => null;
  const fields = {
    code: "CONTEXT_TOO_LARGE",
    messageKey: "models.errors.contextTooLarge",
    messageParams: { model: "Qwen 3.5 2B", needed: 18000, max: 16384 },
    surface: "llm",
    settingsTarget: "dictationAgent",
    technicalDetails: { model: "local-model" },
  };
  manager.processAgentCommand = async () => {
    throw Object.assign(new Error("too long"), fields, { selectionEditFatal: true });
  };
  const saved = [];
  manager.saveFailedTranscription = async (...args) => {
    saved.push(args);
  };
  manager.onError = (error) => errors.push(error);
  manager.onTranscriptionComplete = (result) => published.push(result);
  assert.equal(await manager.stopStreamingRecording(), false);
  assert.equal(errors.length, 1);
  for (const [key, value] of Object.entries(fields)) assert.deepEqual(errors[0][key], value);
  assert.equal(errors[0].selectionEditFatal, true);
  assert.equal(errors[0].transcript, "replace this");
  assert.deepEqual(published, []);
  assert.equal(manager.pendingSelectionEdit, null);
  // The streamed transcript is kept in a failed history entry, as batch keeps it (#2676).
  assert.equal(saved.length, 1);
  assert.equal(saved[0][1], "CONTEXT_TOO_LARGE");
  assert.deepEqual(saved[0][3], { transcript: "replace this" });
});

test("streaming finalization is immediately processing and cannot start another session", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, states, getProviderStopCalls } = createFinalizingManager(AudioManager);

  const firstStop = manager.stopStreamingRecording();

  assert.equal(manager.isProcessing, true);
  assert.equal(manager.getState().isFinalizingStreaming, true);
  assert.deepEqual(states[0], {
    isRecording: false,
    isProcessing: true,
    isStreaming: false,
  });

  assert.equal(await manager.startStreamingRecording(), false);
  const duplicateStop = manager.stopStreamingRecording();
  assert.deepEqual(await Promise.all([firstStop, duplicateStop]), [true, true]);

  assert.equal(getProviderStopCalls(), 1);
  assert.equal(manager.isProcessing, false);
  assert.equal(manager.getState().isFinalizingStreaming, false);
  assert.equal(states.filter((state) => state.isProcessing).length, 1);
  assert.deepEqual(states.at(-1), {
    isRecording: false,
    isProcessing: false,
    isStreaming: false,
  });
});

test("streaming silence publishes its empty outcome only after processing settles", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  const order = [];
  manager.onStateChange = (state) => {
    order.push(state.isProcessing ? "processing" : "idle");
  };
  manager.onTranscriptionComplete = (result) => {
    order.push(result.text === "" ? "empty" : "transcript");
  };

  await manager.stopStreamingRecording();

  assert.deepEqual(order, ["processing", "idle", "empty"]);
});

test("streaming completion keeps the recording occurrence time", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  globalThis.window.dispatchEvent = () => true;
  const recordingStartedAt = Date.parse("2026-09-02T14:00:00.000Z");
  let completion;
  manager.recordingStartTime = recordingStartedAt;
  manager.streamingFinalText = "same event";
  manager.finalizeChineseScript = async (text) => text;
  manager.onTranscriptionComplete = (result) => {
    completion = result;
  };

  await manager.stopStreamingRecording();

  assert.equal(completion.analyticsOccurredAt, new Date(recordingStartedAt).toISOString());
});

test("only a provider that prefers its stop transcript pastes it over the streamed finals", async (t) => {
  const AudioManager = await loadManagerClass(t);
  globalThis.window.dispatchEvent = () => true;

  for (const [preferStopTranscript, expected] of [
    [true, "Turn one. Turn two is still open"],
    [false, "Turn one."],
  ]) {
    const { manager } = createFinalizingManager(AudioManager);
    let completion;
    manager.streamingFinalText = "Turn one.";
    manager.streamingPartialText = "Turn two is still open";
    manager.getStreamingProvider = () => ({
      awaitsFinalTranscript: true,
      preferStopTranscript,
      finalize() {},
      stop: async () => ({ success: true, text: "Turn one. Turn two is still open" }),
    });
    manager.finalizeChineseScript = async (text) => text;
    manager.onTranscriptionComplete = (result) => {
      completion = result;
    };

    await manager.stopStreamingRecording();

    assert.equal(completion.text, expected);
  }
});

function createLiveDictation(t, AudioManager, overrides = {}) {
  Object.assign(globalThis.__streamingFinalizationSettings, {
    cloudTranscriptionModel: "gpt-live-transcribe",
    useCleanupModel: false,
  });
  installCapture(t);
  const listen = () => () => {};
  let onPartial;
  Object.assign(globalThis.window.electronAPI, {
    dictationRealtimeStart: async () => ({ success: true }),
    dictationRealtimeSend: () => {},
    dictationRealtimeStop: async () => ({ success: true, finalStatus: "completed", text: "" }),
    dictationRealtimeAbort: async () => ({ success: true, finalStatus: "aborted", text: "" }),
    onDictationRealtimePartial: (listener) => {
      onPartial = listener;
      return () => {};
    },
    onDictationRealtimeFinal: listen,
    onDictationRealtimeError: listen,
    onDictationRealtimeSessionEnd: listen,
    ...overrides,
  });
  const fixture = createStartingManager(AudioManager, {});
  delete fixture.manager.getStreamingProviderName;
  fixture.manager.finalizeChineseScript = async (text) => text;
  fixture.manager.cleanupPreview = async () => null;
  return { ...fixture, partial: (text) => onPartial(text) };
}

test("BYOK GPT Live skips settling before commit and delivers the committed text", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const stopped = Promise.withResolvers();
  const final = Promise.withResolvers();
  let startOptions;
  const { manager, completions, partial } = createLiveDictation(t, AudioManager, {
    dictationRealtimeStart: async (options) => {
      startOptions = options;
      return { success: true };
    },
    dictationRealtimeStop: (captureId) => {
      stopped.resolve(captureId);
      return final.promise;
    },
  });
  let settleCalls = 0;
  manager.awaitStreamingTextSettled = async () => {
    settleCalls += 1;
  };

  assert.equal(await manager.startStreamingRecording(), true);
  partial("Leave the last words");
  globalThis.__streamingFinalizationSettings.cloudTranscriptionModel = "gpt-4o-mini-transcribe";

  const stopping = manager.stopStreamingRecording();
  const stopCaptureId = await stopped.promise;
  const beforeFinal = completions.slice();
  final.resolve({ success: true, finalStatus: "completed", text: "Leave the last words intact." });
  assert.equal(await stopping, true);

  assert.deepEqual(beforeFinal, []);
  assert.equal(startOptions.provider, "openai-realtime");
  assert.equal(startOptions.mode, "byok");
  assert.equal(startOptions.model, "gpt-live-transcribe");
  assert.ok(startOptions.liveCaptureId);
  assert.equal(stopCaptureId, startOptions.liveCaptureId);
  assert.equal(settleCalls, 0);
  assert.equal(completions[0].text, "Leave the last words intact.");
  assert.equal(manager.lastAudioMetadata.model, "gpt-live-transcribe");
});

test("BYOK ElevenLabs Scribe v3 Live uses per-capture live lifecycle and delivers committed text", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const stopped = Promise.withResolvers();
  const final = Promise.withResolvers();
  let startOptions;
  const { manager, completions, partial } = createLiveDictation(t, AudioManager, {
    dictationRealtimeStart: async (options) => {
      startOptions = options;
      return { success: true };
    },
    dictationRealtimeStop: (captureId) => {
      stopped.resolve(captureId);
      return final.promise;
    },
  });
  Object.assign(globalThis.__streamingFinalizationSettings, {
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "elevenlabs",
    cloudTranscriptionModel: "scribe_v3_live",
    elevenlabsApiKey: "xi-live-key",
  });
  let settleCalls = 0;
  manager.awaitStreamingTextSettled = async () => {
    settleCalls += 1;
  };

  assert.equal(await manager.startStreamingRecording(), true);
  partial("Scribe live partial");

  const stopping = manager.stopStreamingRecording();
  const stopCaptureId = await stopped.promise;
  final.resolve({
    success: true,
    finalStatus: "completed",
    model: "scribe_v3_live",
    text: "Scribe live final.",
  });
  assert.equal(await stopping, true);

  assert.equal(startOptions.provider, "elevenlabs-realtime");
  assert.equal(startOptions.mode, "byok");
  assert.equal(startOptions.model, "scribe_v3_live");
  assert.ok(startOptions.liveCaptureId);
  assert.equal(stopCaptureId, startOptions.liveCaptureId);
  assert.equal(settleCalls, 0);
  assert.equal(completions[0].text, "Scribe live final.");
  assert.equal(manager.lastAudioMetadata.model, "scribe_v3_live");
});

test("ElevenLabs Scribe v3 Live retries a failed commit on batch unless settings changed mid-capture", async (t) => {
  const AudioManager = await loadManagerClass(t);
  for (const mutateSettings of [false, true]) {
    await t.test(mutateSettings ? "settings changed" : "same route", async (t) => {
      const { manager, completions, partial } = createLiveDictation(t, AudioManager, {
        dictationRealtimeStop: async () => ({
          success: false,
          finalStatus: "failed",
          model: "scribe_v3_live",
          text: "",
        }),
      });
      Object.assign(globalThis.__streamingFinalizationSettings, {
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "elevenlabs",
        cloudTranscriptionModel: "scribe_v3_live",
        elevenlabsApiKey: "xi-live-key",
      });
      const batchCalls = [];
      manager.processWithOpenAIAPI = async (audio) => {
        batchCalls.push(await audio.text());
        return { text: "Recovered via Scribe v3 batch.", source: "elevenlabs" };
      };

      assert.equal(await manager.startStreamingRecording(), true);
      manager.recordingStartTime -= 5000;
      partial("Uncommitted partial");
      if (mutateSettings) {
        globalThis.__streamingFinalizationSettings.cloudTranscriptionProvider = "openai";
        globalThis.__streamingFinalizationSettings.cloudTranscriptionModel = "gpt-transcribe";
      }
      assert.equal(await manager.stopStreamingRecording(), true);

      if (mutateSettings) {
        assert.deepEqual(batchCalls, []);
        assert.deepEqual(completions, []);
      } else {
        assert.deepEqual(batchCalls, ["opening words"]);
        assert.equal(completions.length, 1);
        assert.equal(completions[0].text, "Recovered via Scribe v3 batch.");
      }
    });
  }
});

test("GPT Live retries a failed commit with the full recording, but trusts completed silence", async (t) => {
  const AudioManager = await loadManagerClass(t);
  for (const finalStatus of ["failed", "completed"]) {
    await t.test(finalStatus, async (t) => {
      const { manager, completions, partial } = createLiveDictation(t, AudioManager, {
        dictationRealtimeStop: async () => ({ success: true, finalStatus, text: "" }),
      });
      const batchAudio = [];
      manager.processWithOpenAIAPI = async (audio) => {
        batchAudio.push(await audio.text());
        return { text: "Send the release after legal approves.", source: "openai" };
      };
      assert.equal(await manager.startStreamingRecording(), true);
      manager.recordingStartTime -= 5000;
      partial("Send the release");
      assert.equal(await manager.stopStreamingRecording(), true);

      if (finalStatus === "failed") {
        assert.deepEqual(batchAudio, ["opening words"]);
        assert.equal(completions.length, 1);
        assert.equal(completions[0].text, "Send the release after legal approves.");
      } else {
        assert.deepEqual(batchAudio, []);
        assert.deepEqual(completions, [{ success: true, text: "" }]);
      }
    });
  }
});

test("GPT Live keeps opening PCM until start and commits after the worklet's last PCM", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const events = [];
  const startInvoked = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const flushRequested = Promise.withResolvers();
  const openingPcm = speechPcm();
  const lastPcm = new Int16Array(200).fill(4000).buffer;
  const { manager, completions } = createLiveDictation(t, AudioManager, {
    dictationRealtimeStart: (options) => {
      startInvoked.resolve(options.liveCaptureId);
      return connected.promise;
    },
    dictationRealtimeSend: (data, captureId) => events.push([data, captureId]),
    dictationRealtimeStop: async (captureId) => {
      events.push(["commit", captureId]);
      return { success: true, finalStatus: "completed", text: "Complete dictation." };
    },
  });
  const starting = manager.startStreamingRecording();
  const captureId = await startInvoked.promise;
  const port = manager.streamingProcessor.port;
  port.onmessage({ data: openingPcm });
  const beforeStart = events.slice();
  connected.resolve({ success: true });
  assert.equal(await starting, true);

  port.postMessage = (message) => {
    assert.equal(message, "stop");
    flushRequested.resolve();
  };
  const stopping = manager.stopStreamingRecording();
  await flushRequested.promise;
  // Deliver the sentinel after the old fixed 120 ms wait would have committed.
  await new Promise((resolve) => setTimeout(resolve, 160));
  const beforeFlush = events.slice();
  port.onmessage?.({ data: lastPcm });
  port.onmessage?.({ data: "flushed" });
  assert.equal(await stopping, true);

  assert.deepEqual(beforeStart, []);
  assert.deepEqual(beforeFlush, [[openingPcm, captureId]]);
  assert.ok(captureId);
  assert.deepEqual(events, [
    [openingPcm, captureId],
    [lastPcm, captureId],
    ["commit", captureId],
  ]);
  assert.equal(completions[0].text, "Complete dictation.");
});

test("GPT Live release during startup stops the mic and commits its held PCM once connected", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const startInvoked = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const events = [];
  const openingPcm = speechPcm();
  const lastPcm = new Int16Array(200).fill(4000).buffer;
  const { manager, completions } = createLiveDictation(t, AudioManager, {
    dictationRealtimeStart: ({ liveCaptureId }) => {
      startInvoked.resolve(liveCaptureId);
      return connected.promise;
    },
    dictationRealtimeSend: (data, captureId) => events.push([data, captureId]),
    dictationRealtimeStop: async (captureId) => {
      events.push(["commit", captureId]);
      return { success: true, finalStatus: "completed", text: "Short dictation." };
    },
  });
  manager._acquireCaptureStream = async () => ({
    getAudioTracks: () => [],
    getTracks: () => [{ stop: () => events.push("mic-stopped") }],
  });

  const starting = manager.startStreamingRecording();
  const captureId = await startInvoked.promise;
  const port = manager.streamingProcessor.port;
  port.onmessage({ data: openingPcm });
  port.postMessage = (message) => {
    assert.equal(message, "stop");
    queueMicrotask(() => {
      port.onmessage({ data: lastPcm });
      port.onmessage({ data: "flushed" });
    });
  };
  const released = manager.stopStreamingCaptureDuringStart();
  const recordingAfterRelease = manager.isRecording;
  await new Promise(setImmediate);
  const beforeConnection = events.slice();
  connected.resolve({ success: true });
  assert.equal(await starting, true);
  await manager._streamingStopPromise;

  assert.ok(captureId);
  assert.equal(released, true);
  assert.equal(recordingAfterRelease, false);
  assert.deepEqual(beforeConnection, ["mic-stopped"]);
  assert.deepEqual(events.filter(Array.isArray), [
    [openingPcm, captureId],
    [lastPcm, captureId],
    ["commit", captureId],
  ]);
  assert.equal(completions[0].text, "Short dictation.");
});

test("GPT Live retries from the recording when its last worklet frames are missing", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const events = [];
  const { manager, completions } = createLiveDictation(t, AudioManager, {
    dictationRealtimeStop: async () => {
      events.push("commit");
      return { success: true, finalStatus: "completed", text: "Only the available prefix." };
    },
    dictationRealtimeAbort: async () => {
      events.push("abort");
      return { success: true };
    },
  });
  manager.processWithOpenAIAPI = async (audio) => {
    events.push(["batch", await audio.text()]);
    return { text: "The whole recording.", source: "openai" };
  };
  assert.equal(await manager.startStreamingRecording(), true);
  manager.recordingStartTime -= 5000;
  manager.streamingProcessor.port.postMessage = () => {
    throw new Error("Worklet port closed before flush");
  };

  assert.equal(await manager.stopStreamingRecording(), true);
  assert.deepEqual(events, ["abort", ["batch", "opening words"]]);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].text, "The whole recording.");
});

test("GPT Live cancellation aborts its capture without committing and a restart gets a new capture ID", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const events = [];
  const { manager, completions, partial } = createLiveDictation(t, AudioManager, {
    dictationRealtimeStart: async ({ liveCaptureId }) => {
      events.push(["start", liveCaptureId]);
      return { success: true };
    },
    dictationRealtimeAbort: async (captureId) => {
      events.push(["abort", captureId]);
      return { success: true, finalStatus: "aborted", text: "" };
    },
    dictationRealtimeStop: async (captureId) => {
      events.push(["commit", captureId]);
      return { success: true, finalStatus: "completed", text: "Second dictation." };
    },
  });
  assert.equal(await manager.startStreamingRecording(), true);
  partial("Discard this.");
  assert.equal(await manager.cancelStreamingRecording(), true);
  assert.deepEqual(completions, []);
  assert.equal(manager.isProcessing, false);
  assert.equal(await manager.startStreamingRecording(), true);
  assert.equal(await manager.stopStreamingRecording(), true);

  const firstId = events[0]?.[1];
  const secondId = events[2]?.[1];
  assert.deepEqual(events, [
    ["start", firstId],
    ["abort", firstId],
    ["start", secondId],
    ["commit", secondId],
  ]);
  assert.ok(firstId);
  assert.ok(secondId);
  assert.notEqual(firstId, secondId);
  assert.equal(completions[0].text, "Second dictation.");
});

test("GPT Live cancellation during a stalled commit releases the capture without publishing", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const committing = Promise.withResolvers();
  const waitingForServer = Promise.withResolvers();
  const aborts = [];
  const { manager, completions } = createLiveDictation(t, AudioManager, {
    dictationRealtimeStop: (captureId) => {
      committing.resolve(captureId);
      return waitingForServer.promise;
    },
    dictationRealtimeAbort: async (captureId) => {
      aborts.push(captureId);
      const result = { success: true, finalStatus: "aborted", text: "" };
      waitingForServer.resolve(result);
      return result;
    },
  });
  assert.equal(await manager.startStreamingRecording(), true);
  const stopping = manager.stopStreamingRecording();
  const captureId = await committing.promise;
  assert.equal(manager.cancelProcessing(), true);
  await new Promise(setImmediate);
  const abortsWithoutServerFinal = aborts.slice();
  // Unblock the legacy path too, so a failed assertion never leaves a pending socket mock.
  waitingForServer.resolve({ success: true, finalStatus: "completed", text: "Do not publish." });
  assert.equal(await stopping, true);

  assert.deepEqual(abortsWithoutServerFinal, [captureId]);
  assert.ok(captureId);
  assert.deepEqual(completions, []);
  assert.equal(manager.isProcessing, false);
  assert.equal(manager.getState().isFinalizingStreaming, false);
});

test("cancelling an active streaming recording discards it without publishing text", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager, states, getProviderStopCalls } = createFinalizingManager(AudioManager);
  const completions = [];
  manager.streamingFinalText = "discard me";
  manager.cleanupPreview = async () => null;
  manager.onTranscriptionComplete = (result) => completions.push(result);

  assert.equal(await manager.cancelStreamingRecording(), true);

  assert.equal(getProviderStopCalls(), 1);
  assert.deepEqual(completions, []);
  assert.equal(manager._activeStreamingSessionId, null);
  assert.equal(manager.isRecording, false);
  assert.equal(manager.isProcessing, false);
  assert.equal(manager.isStreaming, false);
  assert.deepEqual(states.at(-1), {
    isRecording: false,
    isProcessing: false,
    isStreaming: false,
  });
});

test("streaming discard blocks restart until the provider disconnects", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  let resolveProviderStop;
  let providerStopStarted = false;
  const providerStop = new Promise((resolve) => {
    resolveProviderStop = resolve;
  });
  manager.cleanupPreview = async () => null;
  manager.getStreamingProvider = () => ({
    stop: async () => {
      providerStopStarted = true;
      await providerStop;
      return { success: true };
    },
  });

  const cancel = manager.cancelStreamingRecording();
  while (!providerStopStarted) await new Promise((resolve) => setImmediate(resolve));

  assert.equal(manager.isProcessing, true);
  assert.equal(manager.getState().isFinalizingStreaming, true);
  assert.equal(await manager.startStreamingRecording(), false);

  resolveProviderStop();
  assert.equal(await cancel, true);
  assert.equal(manager.isProcessing, false);
  assert.equal(manager.getState().isFinalizingStreaming, false);
});

test("streaming discard waits for an in-progress provider start before disconnecting", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  let providerStopCalls = 0;
  manager.streamingStartInProgress = true;
  manager.cleanupPreview = async () => null;
  manager.getStreamingProvider = () => ({
    stop: async () => {
      providerStopCalls += 1;
      return { success: true };
    },
  });

  const cancel = manager.cancelStreamingRecording();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(providerStopCalls, 0);
  assert.equal(manager.isProcessing, true);

  manager._settleStreamingStart();
  assert.equal(await cancel, true);
  assert.equal(providerStopCalls, 1);
  assert.equal(manager.isProcessing, false);
});

test("cancelling while the streaming microphone opens never enters recording", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const states = [];
  let resolveMicOpen;
  let micOpenStarted = false;
  const micOpen = new Promise((resolve) => {
    resolveMicOpen = resolve;
  });
  const previousAudioWorkletNode = globalThis.AudioWorkletNode;
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = { postMessage() {} };
    }

    disconnect() {}
  };
  t.after(() => {
    if (previousAudioWorkletNode === undefined) delete globalThis.AudioWorkletNode;
    else globalThis.AudioWorkletNode = previousAudioWorkletNode;
  });

  const stream = {
    getAudioTracks: () => [{ getSettings: () => ({}) }],
    getTracks: () => [{ stop() {} }],
  };
  const source = { connect() {}, disconnect() {} };
  const provider = {
    onPartial: () => () => {},
    onFinal: () => () => {},
    onError: () => () => {},
    onSessionEnd: () => () => {},
    start: async () => ({ success: true }),
    stop: async () => ({ success: true }),
  };
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    isRecording: false,
    isProcessing: false,
    isStreaming: false,
    streamingStartInProgress: false,
    _streamingStartSettlementWaiters: [],
    stopRequestedDuringStreamingStart: false,
    _streamingStopPromise: null,
    _streamingStopMode: null,
    _streamingCancellationGeneration: 0,
    _activeTranscriptionAbortController: null,
    _streamingSessionGeneration: 0,
    _activeStreamingSessionId: null,
    streamingCleanupFns: [],
    streamingFallbackRecorder: null,
    streamingFallbackChunks: [],
    _streamingFallbackSegments: [],
    streamingTextDebounce: null,
    preparedMicCapture: { take: async () => null },
    micRecovery: { stop() {} },
    getAudioConstraints: async () => ({}),
    _acquireCaptureStream: async () => {
      micOpenStarted = true;
      return micOpen;
    },
    startStreamingFallbackRecorder() {},
    getOrCreateAudioContext: async () => ({
      createMediaStreamSource: () => source,
      createAnalyser: () => ({}),
      audioWorklet: { addModule: async () => {} },
    }),
    getWorkletBlobUrl: () => "",
    getStreamingProvider: () => provider,
    getStreamingProviderName: () => "openai",
    getEffectiveSttLanguage: () => "auto",
    getKeyterms: () => [],
    beginMicRecovery: async () => {},
    cleanupPreview: async () => null,
    _markCaptureStreamReleased() {},
    onStateChange: (state) => states.push(state),
  });

  const start = manager.startStreamingRecording();
  while (!micOpenStarted) await new Promise((resolve) => setImmediate(resolve));
  const cancel = manager.cancelStreamingRecording();
  resolveMicOpen(stream);

  assert.deepEqual(await Promise.all([start, cancel]), [false, true]);
  assert.equal(manager.isRecording, false);
  assert.equal(manager.isStreaming, false);
  assert.equal(manager.streamingStartInProgress, false);
  assert.equal(
    states.some((state) => state.isRecording),
    false,
    "a cancelled start must not publish a recording state"
  );
});

test("cancel overrides a normal streaming stop before it can publish text", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  const completions = [];
  manager.streamingFinalText = "do not paste";
  manager.screenContextPromise = Promise.resolve({ data: "stale-screen" });
  manager.selectionCapturePromise = Promise.resolve({ text: "stale-selection" });
  manager.onTranscriptionComplete = (result) => completions.push(result);

  const stop = manager.stopStreamingRecording();
  const cancel = manager.cancelStreamingRecording();

  assert.equal(await stop, true);
  assert.equal(await cancel, true);
  assert.deepEqual(completions, []);
  assert.equal(manager.screenContextPromise, null);
  assert.equal(manager.selectionCapturePromise, null);
  assert.equal(manager._streamingStopPromise, null);
  assert.equal(manager._streamingStopMode, null);
});

test("streaming cancellation aborts a BYOK fallback transcription request", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  let abortCalls = 0;
  manager._activeTranscriptionAbortController = {
    abort() {
      abortCalls += 1;
    },
  };

  manager._requestStreamingCancellation();

  assert.equal(abortCalls, 1);
  assert.equal(manager._activeTranscriptionAbortController, null);
});

test("cancelling streaming processing stays busy until an awaited transform exits", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  const completions = [];
  let resolveTransform;
  let transformStarted = false;
  const transform = new Promise((resolve) => {
    resolveTransform = resolve;
  });
  manager.streamingFinalText = "raw transcript";
  manager.finalizeChineseScript = async () => {
    transformStarted = true;
    return transform;
  };
  manager.onTranscriptionComplete = (result) => completions.push(result);

  const stop = manager.stopStreamingRecording();
  while (!transformStarted) await new Promise((resolve) => setImmediate(resolve));

  assert.equal(manager.cancelProcessing(), true);
  assert.equal(manager.isProcessing, true);
  assert.equal(manager.getState().isFinalizingStreaming, true);
  resolveTransform("transformed transcript");
  assert.equal(await stop, true);

  assert.deepEqual(completions, []);
  assert.equal(manager.isProcessing, false);
  assert.equal(manager.getState().isFinalizingStreaming, false);
});

test("an older streaming session cannot clean up the active session listeners", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    _activeStreamingSessionId: 12,
    streamingCleanupFns: [() => assert.fail("stale cleanup ran")],
    streamingFinalText: "current transcript",
    streamingPartialText: "current partial",
    streamingTextBump: null,
    streamingTextDebounce: null,
  });

  manager.cleanupStreamingListeners(11);

  assert.equal(manager.streamingCleanupFns.length, 1);
  assert.equal(manager.streamingFinalText, "current transcript");
  assert.equal(manager.streamingPartialText, "current partial");
});

test("Orukeet commits only after the worklet flush and skips settling sleeps", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  const order = [];
  const delays = [];
  const originalTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    delays.push(ms);
    return originalTimeout(callback, ms, ...args);
  });
  manager.streamingProcessor = {
    port: {
      postMessage(message) {
        assert.equal(message, "stop");
        queueMicrotask(() => {
          order.push("last-pcm");
          manager._streamingFlushResolve();
        });
      },
    },
    disconnect() {
      order.push("capture-stopped");
    },
  };
  manager.getStreamingProvider = () => ({
    finalizeAcknowledged: true,
    async finalize() {
      order.push("commit");
      return { success: true, text: "" };
    },
    async stop() {
      order.push("socket-stopped");
      return { success: true, text: "" };
    },
  });
  manager.awaitStreamingTextSettled = () => {
    throw new Error("Unexpected settling delay");
  };
  await manager.stopStreamingRecording();
  assert.deepEqual(order, ["last-pcm", "capture-stopped", "commit", "socket-stopped"]);
  assert.equal(delays.includes(120), false);
  assert.equal(delays.includes(300), false);
});

test("acknowledged streaming silence does not trigger another transcription", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  manager.recordingStartTime = Date.now() - 5000;
  manager.streamingFallbackChunks = [new Blob([new Uint8Array(100)])];
  manager.finishStreamingFallbackSegment = async () => new Blob([new Uint8Array(100)]);
  manager.mergeRecordedSegments = async () => new Blob([new Uint8Array(100)]);
  let fallbackCalls = 0;
  manager.processWithOpenAIAPI = async () => {
    fallbackCalls += 1;
    return { text: "unexpected" };
  };
  manager.getStreamingProvider = () => ({
    finalizeAcknowledged: true,
    finalize: async () => ({ success: true, text: "" }),
    stop: async () => ({ success: true, text: "" }),
  });
  const completions = [];
  manager.onTranscriptionComplete = (result) => completions.push(result);
  assert.equal(await manager.stopStreamingRecording(), true);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].text, "");
  assert.equal(fallbackCalls, 0);
});

test("a stream without a final falls back to batch for every provider", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const uploads = [];
  for (const providerName of ["hosted-stt", "openai-realtime", "deepgram"]) {
    const { manager } = createFinalizingManager(AudioManager);
    manager.recordingStartTime = Date.now() - 5000;
    manager.mergeRecordedSegments = async () => new Blob([new Uint8Array(100)]);
    manager.getStreamingProviderName = () => providerName;
    manager.processWithOpenAIAPI = async () => {
      uploads.push(providerName);
      return { text: "" };
    };
    await manager.stopStreamingRecording();
  }

  assert.deepEqual(uploads, ["hosted-stt", "openai-realtime", "deepgram"]);
});

test("a no-final stream whose upload finds no speech keeps the recording quietly", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  manager.recordingStartTime = Date.now() - 5000;
  manager.mergeRecordedSegments = async () => new Blob([new Uint8Array(100)]);
  const saved = [];
  const errors = [];
  const completions = [];
  manager.saveFailedTranscription = (message, code) => saved.push({ message, code });
  manager.onError = (error) => errors.push(error);
  manager.onTranscriptionComplete = (result) => completions.push(result);
  manager.processWithOpenAIAPI = async () => {
    throw Object.assign(new Error("No speech detected in audio"), { code: "NO_SPEECH_DETECTED" });
  };

  await manager.stopStreamingRecording();

  assert.deepEqual(saved, [{ message: "No speech detected in audio", code: "NO_SPEECH_DETECTED" }]);
  assert.deepEqual(errors, []);
  assert.deepEqual(completions, [{ success: true, text: "" }]);
});

test("a no-final stream whose upload transcribed but failed its selection edit keeps the text", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  manager.recordingStartTime = Date.now() - 5000;
  manager.mergeRecordedSegments = async () => new Blob([new Uint8Array(100)]);
  const saved = [];
  const errors = [];
  manager.saveFailedTranscription = (...args) => saved.push(args);
  manager.onError = (error) => errors.push(error);
  manager.processWithOpenAIAPI = async () => {
    const error = Object.assign(new Error("Selection edit failed"), {
      selectionEditFatal: true,
      code: "SELECTION_EDIT_CAPTURE_FAILED",
    });
    Object.defineProperty(error, "transcript", { value: "Fallback text" });
    throw error;
  };

  await manager.stopStreamingRecording();

  // Unlike a real transcription failure here, it is reported and kept as batch's is.
  assert.deepEqual(
    errors.map(({ code, transcript }) => [code, transcript]),
    [["SELECTION_EDIT_CAPTURE_FAILED", "Fallback text"]]
  );
  assert.deepEqual(
    saved.map((args) => [args[1], args[3].transcript]),
    [["SELECTION_EDIT_CAPTURE_FAILED", "Fallback text"]]
  );
});

test("account retirement cancels Sarvam capture without delivering or saving the old audio", async (t) => {
  const AudioManager = await loadManagerClass(t);
  Object.assign(globalThis.__streamingFinalizationSettings, {
    cloudTranscriptionProvider: "sarvam",
    cloudTranscriptionModel: "saaras:v4",
  });
  installCapture(t);
  let errorListener, captureId;
  globalThis.window.electronAPI.onDictationRealtimeError = (fn) => {
    errorListener = fn;
    return () => {};
  };
  const provider = startingHostedSttProvider({
    start: async (options) => {
      captureId = options.sarvamCaptureId;
      return { success: true };
    },
  });
  const { manager, completions } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });
  manager.saveFailedTranscription = () => assert.fail("retired audio reached History");
  manager.processWithOpenAIAPI = () => assert.fail("retired audio reached batch");
  assert.equal(await manager.startStreamingRecording(), true);
  assert.ok(captureId);
  manager.streamingProcessor.port.onmessage({ data: speechPcm() });
  errorListener({ code: "AUTH_CONTEXT_CHANGED", sarvamCaptureId: "previous" });
  assert.equal(manager.isRecording, true);
  errorListener({ code: "AUTH_CONTEXT_CHANGED", sarvamCaptureId: captureId });
  await manager._streamingStopPromise;
  assert.equal(manager.isRecording, false);
  assert.equal(manager.isStreaming, false);
  assert.deepEqual(completions, []);
});

test("retirement while the Sarvam microphone opens discards the take before its socket starts", async (t) => {
  const AudioManager = await loadManagerClass(t);
  installCapture(t);
  const reserved = Promise.withResolvers();
  const mic = Promise.withResolvers();
  let retire, released;
  Object.assign(globalThis.window.electronAPI, {
    reserveSarvamDictation: reserved.resolve,
    releaseSarvamDictation: (id) => {
      released = id;
    },
    onDictationRealtimeError: (listener) => {
      retire = listener;
      return () => {};
    },
  });
  const provider = startingHostedSttProvider({
    start: () => assert.fail("retired capture attempted to connect"),
  });
  const { manager, errors } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });
  manager._acquireCaptureStream = () => mic.promise;
  manager.saveFailedTranscription = () => assert.fail("retired recording reached History");
  const starting = manager.startStreamingRecording();
  const id = await reserved.promise;
  retire({ code: "AUTH_CONTEXT_CHANGED", error: "Account changed", sarvamCaptureId: id });
  mic.resolve({ getAudioTracks: () => [], getTracks: () => [] });
  await Promise.all([starting, manager._streamingStopPromise]);
  assert.equal(released, id);
  assert.equal(manager.isRecording, false);
  assert.equal(errors[0].code, "AUTH_CONTEXT_CHANGED");
});

for (const selectedProvider of ["sarvam", "openai"]) {
  test(`an interrupted Sarvam recording with ${selectedProvider} selected at stop only retries its original route`, async (t) => {
    const AudioManager = await loadManagerClass(t);
    Object.assign(globalThis.__streamingFinalizationSettings, {
      cloudTranscriptionProvider: selectedProvider,
      cloudTranscriptionModel: "saaras:v4",
      sarvamMode: "codemix",
    });
    const { manager } = createFinalizingManager(AudioManager);
    const results = [],
      errors = [];
    let uploads = 0;
    Object.assign(manager, {
      _activeStreamingProviderName: "sarvam",
      _activeStreamingConfig: {
        sarvamModel: "saaras:v4",
        sarvamMode: "translate",
        sarvamCaptureId: "first",
      },
      streamingFinalText: "first utterance",
      streamingPartialText: "incomplete tail",
      getStreamingProvider: () => ({
        finalizeAcknowledged: true,
        finalize: async () => ({ success: false, error: "Connection lost" }),
        stop: async () => ({ success: true, text: "first utterance" }),
      }),
      mergeRecordedSegments: async () => new Blob(["whole recording"]),
      processWithOpenAIAPI: async (blob, metadata) => {
        assert.equal(metadata.sarvamMode, "translate");
        assert.equal(metadata.sarvamCaptureId, "first");
        assert.equal(await blob.text(), "whole recording");
        uploads++;
        return { text: "complete transcript", source: "sarvam" };
      },
      saveFailedTranscription: () => {},
      onError: (error) => errors.push(error),
      onTranscriptionComplete: (result) => results.push(result.text),
    });
    await manager.stopStreamingRecording();
    assert.equal(uploads, selectedProvider === "sarvam" ? 1 : 0);
    assert.deepEqual(results, selectedProvider === "sarvam" ? ["complete transcript"] : []);
    assert.equal(errors.length, selectedProvider === "sarvam" ? 0 : 1);
  });
}

test("Orukeet uses the acknowledged final even if the transcript event is delayed", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  manager.getStreamingProviderName = () => "hosted-stt";
  manager.getStreamingProvider = () => ({
    finalizeAcknowledged: true,
    finalize: async () => ({ success: true, text: "Acknowledged final" }),
    stop: async () => ({ success: true, text: "" }),
  });
  const results = [];
  manager.onTranscriptionComplete = (result) => results.push(result);
  await manager.stopStreamingRecording();
  assert.equal(results[0].text, "Acknowledged final");
});

test("missing Orukeet capture flush never commits a partial recording", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  const originalTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    originalTimeout(callback, Math.min(ms, 10), ...args)
  );
  let stopped = false;
  manager.streamingProcessor = { port: { postMessage() {} }, disconnect() {} };
  manager.getStreamingProvider = () => ({
    finalizeAcknowledged: true,
    finalize: async () => assert.fail("incomplete PCM must not be committed"),
    stop: async () => {
      stopped = true;
      return { success: true, text: "" };
    },
  });
  await manager.stopStreamingRecording();
  assert.equal(stopped, true);
  assert.equal(manager.streamingProcessor, null);
});

function useSarvamSettings() {
  globalThis.__streamingFinalizationSettings = {
    ...globalThis.__streamingFinalizationSettings,
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "sarvam",
    cloudTranscriptionModel: "saaras:v4",
  };
}

// A capture pipeline whose fallback recorder holds "opening words" from the
// moment it starts, before any streaming session exists, and whose worklet
// answers "stop" with the flush sentinel like the real one.
function installCapture(t) {
  const previous = {
    AudioWorkletNode: globalThis.AudioWorkletNode,
    MediaRecorder: globalThis.MediaRecorder,
  };
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = {
        postMessage: (message) => {
          if (message === "stop") queueMicrotask(() => this.port.onmessage?.({ data: "flushed" }));
        },
      };
    }

    connect() {}
    disconnect() {}
  };
  globalThis.MediaRecorder = class {
    constructor() {
      this.state = "inactive";
      this.mimeType = "audio/webm";
    }

    start() {
      this.state = "recording";
      this.ondataavailable({ data: new Blob(["opening words"]) });
    }

    stop() {
      this.state = "inactive";
      queueMicrotask(() => this.onstop?.());
    }
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
}

function createStartingManager(AudioManager, { providerName, provider }) {
  const errors = [];
  const uploads = [];
  const completions = [];
  const stream = { getAudioTracks: () => [], getTracks: () => [{ stop() {} }] };
  const source = { connect() {}, disconnect() {} };
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    isRecording: false,
    isProcessing: false,
    isStreaming: false,
    streamingStartInProgress: false,
    _streamingStartSettlementWaiters: [],
    stopRequestedDuringStreamingStart: false,
    _streamingStopPromise: null,
    _streamingStopMode: null,
    _streamingCancellationGeneration: 0,
    _activeTranscriptionAbortController: null,
    _streamingSessionGeneration: 0,
    _activeStreamingSessionId: null,
    _streamingMicSwapPromise: null,
    streamingCleanupFns: [],
    streamingFallbackRecorder: null,
    streamingFallbackChunks: [],
    _streamingFallbackSegments: [],
    streamingTextDebounce: null,
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    preparedMicCapture: { take: async () => null },
    micRecovery: { stop() {} },
    getAudioConstraints: async () => ({}),
    _acquireCaptureStream: async () => stream,
    getOrCreateAudioContext: async () => ({
      createMediaStreamSource: () => source,
      createAnalyser: () => ({}),
      audioWorklet: { addModule: async () => {} },
    }),
    getWorkletBlobUrl: () => "",
    ...(provider && { getStreamingProvider: () => provider }),
    getStreamingProviderName: () => providerName,
    getEffectiveSttLanguage: () => "auto",
    getKeyterms: () => [],
    beginMicRecovery: async () => {},
    mergeRecordedSegments: async (segments) => segments[0] ?? null,
    getLargestRecordedSegment: () => null,
    awaitStreamingTextSettled: async () => {},
    shouldUseStreaming: () => false,
    _markCaptureStreamReleased() {},
    onStateChange() {},
    startRecording: async () => assert.fail("the microphone must not be reopened"),
    async processWithOpenAIAPI(blob) {
      uploads.push({ audio: await blob.text(), reason: this._streamingFailoverReason });
      return { text: "" };
    },
    onError: (error) => errors.push(error),
    onTranscriptionComplete: (result) => completions.push(result),
  });
  return { manager, errors, uploads, completions };
}

function startingHostedSttProvider(overrides = {}) {
  const sent = [];
  return {
    sent,
    onPartial: () => () => {},
    onFinal: () => () => {},
    onError: () => () => {},
    onSessionEnd: () => () => {},
    send: (pcm) => sent.push(pcm),
    start: async () => ({ success: true }),
    finalizeAcknowledged: true,
    // What main answers once the adapter is gone or failed.
    finalize: async () => ({ success: false, error: "No Orukeet recording is active" }),
    stop: async () => ({ success: true, text: "" }),
    ...overrides,
  };
}

// One 50 ms worklet chunk (800 PCM16 samples at 16 kHz).
const speechPcm = () => new Int16Array(800).fill(8000).buffer;
const silentPcm = () => new Int16Array(800).buffer;

test("Sarvam sends buffered and live microphone frames with the reserved capture ID", async (t) => {
  const AudioManager = await loadManagerClass(t);
  installCapture(t);
  const { manager } = createStartingManager(AudioManager, { providerName: "sarvam" });
  const handshake = Promise.withResolvers();
  const started = Promise.withResolvers();
  const api = globalThis.window.electronAPI;
  const reserve = t.mock.fn();
  const send = t.mock.fn();
  Object.assign(api, {
    reserveSarvamDictation: reserve,
    dictationRealtimeStart: (options) => {
      started.resolve(options.sarvamCaptureId);
      return handshake.promise;
    },
    dictationRealtimeSend: send,
    onDictationRealtimePartial: () => () => {},
    onDictationRealtimeFinal: () => () => {},
    onDictationRealtimeError: () => () => {},
    onDictationRealtimeSessionEnd: () => () => {},
  });

  const starting = manager.startStreamingRecording();
  const captureId = await started.promise;
  assert.ok(captureId);
  assert.deepEqual(reserve.mock.calls[0].arguments, [captureId]);
  const buffered = speechPcm();
  const live = speechPcm();
  manager.streamingProcessor.port.onmessage({ data: buffered });
  assert.equal(send.mock.callCount(), 0);
  handshake.resolve({ success: true });
  assert.equal(await starting, true);
  manager.streamingProcessor.port.onmessage({ data: live });
  assert.deepEqual(
    send.mock.calls.map((call) => call.arguments),
    [
      [buffered, captureId],
      [live, captureId],
    ]
  );
});

for (const connected of [true, false]) {
  test(`releasing Sarvam cuts off both captures before its handshake ${connected ? "succeeds" : "fails"}`, async (t) => {
    const AudioManager = await loadManagerClass(t);
    Object.assign(globalThis.__streamingFinalizationSettings, {
      cloudTranscriptionProvider: "sarvam",
      cloudTranscriptionModel: "saaras:v4",
    });
    installCapture(t);
    const connecting = Promise.withResolvers();
    const began = Promise.withResolvers();
    const provider = startingHostedSttProvider({
      start: () => {
        began.resolve();
        return connecting.promise;
      },
      finalize: async () => ({ success: true, text: "" }),
    });
    const { manager } = createStartingManager(AudioManager, { providerName: "sarvam", provider });
    const uploads = [];
    manager.processWithOpenAIAPI = async (blob) => {
      uploads.push(await blob.text());
      return { text: "opening words", source: "sarvam" };
    };
    let trackStopped = false;
    manager._acquireCaptureStream = async () => ({
      getAudioTracks: () => [],
      getTracks: () => [{ stop: () => (trackStopped = true) }],
    });
    const starting = manager.startStreamingRecording();
    await began.promise;
    const first = speechPcm();
    manager.streamingProcessor.port.onmessage({ data: first });
    const port = manager.streamingProcessor.port;
    const tail = new Int16Array([100, 200]).buffer;
    const postMessage = port.postMessage;
    port.postMessage = (message) => {
      if (message === "stop") queueMicrotask(() => port.onmessage({ data: tail }));
      postMessage(message);
    };
    const recorder = manager.streamingFallbackRecorder;
    await manager.stopStreamingRecording();
    port.onmessage({ data: speechPcm() });
    assert.equal(trackStopped, true);
    assert.equal(recorder.state, "inactive");
    assert.equal(manager.isRecording, false);
    connecting.resolve({
      success: connected,
      error: connected ? undefined : "Handshake timed out",
    });
    await starting;
    await manager.stopStreamingRecording();
    assert.deepEqual(provider.sent, connected ? [first, tail] : []);
    assert.deepEqual(uploads, connected ? [] : ["opening words"]);
  });
}

test("Sarvam retries the capture's original input language after the setting changes", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const settings = globalThis.__streamingFinalizationSettings;
  Object.assign(settings, {
    cloudTranscriptionProvider: "sarvam",
    cloudTranscriptionModel: "saaras:v4",
  });
  installCapture(t);
  const uploads = [];
  globalThis.window.electronAPI.proxySarvamTranscription = async ({ language }) => {
    uploads.push(language);
    return { text: "opening words" };
  };
  for (const language of ["hi", "auto", "ja"]) {
    settings.preferredLanguage = language;
    const began = Promise.withResolvers();
    const connecting = Promise.withResolvers();
    const provider = startingHostedSttProvider({
      start: (options) => {
        began.resolve(options.language);
        return connecting.promise;
      },
    });
    const { manager } = createStartingManager(AudioManager, { providerName: "sarvam", provider });
    delete manager.processWithOpenAIAPI;
    manager.getEffectiveSttLanguage = AudioManager.prototype.getEffectiveSttLanguage;
    manager.isReasoningAvailable = async () => false;
    const starting = manager.startStreamingRecording();
    assert.equal(await began.promise, language === "hi" ? language : undefined);
    settings.preferredLanguage = "bn";
    manager.streamingProcessor.port.onmessage({ data: speechPcm() });
    await manager.stopStreamingRecording();
    connecting.resolve({ success: false, error: "Handshake timed out" });
    await starting;
    await manager.stopStreamingRecording();
  }
  assert.deepEqual(uploads, ["hi", undefined, undefined]);
});

for (const code of ["PROVIDER_AUTH_FAILED", "PROVIDER_CREDENTIAL_CHANGED"]) {
  test(`a Sarvam start refusal (${code}) keeps already captured speech for History retry`, async (t) => {
    const AudioManager = await loadManagerClass(t);
    installCapture(t);
    const refusal = {
      success: false,
      error: "Invalid key",
      code,
      messageKey: "providerErrors.authFailed",
      messageParams: { provider: "Sarvam AI" },
      settingsTarget: "transcription",
    };
    const provider = startingHostedSttProvider({ start: async () => refusal });
    const { manager, errors } = createStartingManager(AudioManager, {
      providerName: "sarvam",
      provider,
    });
    const saved = [];
    manager.saveFailedTranscription = async (message, code) => {
      saved.push([message, code, await manager.lastAudioBlob.text()]);
    };
    assert.equal(await manager.startStreamingRecording(), false);
    assert.deepEqual(saved, [["Invalid key", code, "opening words"]]);
    assert.deepEqual(errors[0].messageParams, refusal.messageParams);
    assert.equal(errors[0].settingsTarget, refusal.settingsTarget);
  });
}

for (const refusalAt of ["recording", "finalization", "fallback"]) {
  test(`an actionable Sarvam refusal during ${refusalAt} keeps the audio for a manual retry`, async (t) => {
    const AudioManager = await loadManagerClass(t);
    installCapture(t);
    Object.assign(globalThis.__streamingFinalizationSettings, {
      cloudTranscriptionProvider: "sarvam",
      cloudTranscriptionModel: "saaras:v4",
      dataRetentionEnabled: true,
    });
    const code =
      refusalAt === "fallback" ? "PROVIDER_CREDENTIAL_CHANGED" : "PROVIDER_QUOTA_EXHAUSTED";
    const refusal = {
      error: "Provider refused the recording",
      code,
      messageParams: { provider: "Sarvam AI" },
    };
    let onError, captureId;
    const provider = startingHostedSttProvider({
      start: async (options) => {
        captureId = options.sarvamCaptureId;
        return { success: true };
      },
      onError: (callback) => {
        onError = callback;
        return () => {};
      },
      finalize: async () =>
        refusalAt === "finalization"
          ? { success: false, ...refusal }
          : { success: false, error: "Socket closed" },
    });
    const { manager, errors } = createStartingManager(AudioManager, {
      providerName: "sarvam",
      provider,
    });
    const saved = [];
    manager.saveFailedTranscription = async (message, errorCode) =>
      saved.push({ message, errorCode, audio: manager.lastAudioBlob });
    let fallbacks = 0;
    manager.processWithOpenAIAPI = async () => {
      fallbacks++;
      throw Object.assign(new Error(refusal.error), refusal);
    };
    assert.equal(await manager.startStreamingRecording(), true);
    manager.streamingProcessor.port.onmessage({ data: speechPcm() });
    if (refusalAt === "recording") {
      onError({ ...refusal, sarvamCaptureId: "older" });
      assert.equal(manager._activeStreamingConfig.sarvamFailure, undefined);
      onError({ ...refusal, sarvamCaptureId: captureId });
      // The recording's own final IPC can fail to reach the provider.
      manager.flushStreamingWorklet = async () => {
        throw new Error("Worklet unavailable");
      };
    }
    await manager.stopStreamingRecording();
    assert.equal(fallbacks, refusalAt === "fallback" ? 1 : 0);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].message, refusal.error);
    assert.equal(saved[0].errorCode, code);
    assert.equal(await saved[0].audio.text(), "opening words");
    assert.deepEqual(
      errors.map((error) => error.code),
      [code]
    );
  });
}

test("cancelling a released Sarvam capture discards the fallback recorder's late stop event", async (t) => {
  const AudioManager = await loadManagerClass(t);
  installCapture(t);
  const connecting = Promise.withResolvers();
  const began = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const provider = startingHostedSttProvider({
    start: () => {
      began.resolve();
      return connecting.promise;
    },
    stop: async () => {
      connecting.resolve({ success: false, error: "cancelled" });
      stopped.resolve();
      return { success: true };
    },
  });
  const { manager } = createStartingManager(AudioManager, { providerName: "sarvam", provider });
  const starting = manager.startStreamingRecording();
  await began.promise;
  const recorder = manager.streamingFallbackRecorder;
  recorder.stop = () => {
    recorder.state = "inactive";
  };
  await manager.stopStreamingRecording();
  assert.equal(manager.cancelProcessing(), true);
  const cancellation = manager._streamingStopPromise;
  await stopped.promise;
  await starting;
  await new Promise((resolve) => setImmediate(resolve));
  recorder.onstop();
  await cancellation;
  assert.deepEqual(manager._streamingFallbackSegments, []);
  assert.deepEqual(provider.sent, []);
});

test("cancel processing interrupts a pending Sarvam final and releases the next hotkey", async (t) => {
  const AudioManager = await loadManagerClass(t);
  const { manager } = createFinalizingManager(AudioManager);
  const final = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  let stops = 0;
  manager._activeStreamingProviderName = "sarvam";
  manager.getStreamingProvider = () => ({
    finalizeAcknowledged: true,
    finalize() {
      waiting.resolve();
      return final.promise;
    },
    async stop() {
      stops++;
      final.resolve({ success: false, error: "cancelled" });
      return { success: true };
    },
  });
  const stopping = manager.stopStreamingRecording();
  await waiting.promise;
  assert.equal(manager.cancelProcessing(), true);
  assert.equal(stops, 1);
  await stopping;
  assert.equal(manager.getState().isFinalizingStreaming, false);
  assert.equal(manager.getState().isProcessing, false);
});

function refusedStartProvider() {
  return startingHostedSttProvider({
    start: async () => ({ success: false, error: "Sarvam connection closed" }),
  });
}

test("a refused Sarvam start keeps its capture and uploads the opening words", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  const provider = startingHostedSttProvider({
    start: async () => ({ success: false, error: "Sarvam connection closed" }),
  });
  const { manager, errors, uploads } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });

  assert.equal(await manager.startStreamingRecording(), true);
  assert.equal(manager.isRecording, true);
  manager.streamingProcessor.port.onmessage({ data: speechPcm() });
  assert.deepEqual(provider.sent, [], "a failed-over recording feeds no socket");

  // Stopped well under the 2 s floor a streamed recording needs to fall back.
  await manager.stopStreamingRecording();

  assert.deepEqual(uploads, [{ audio: "opening words", reason: "session_unavailable" }]);
  assert.deepEqual(errors, []);
});

test("a Sarvam stream refused mid-recording keeps recording and uploads it", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let raise;
  const provider = startingHostedSttProvider({
    onError: (listener) => {
      raise = listener;
      return () => {};
    },
  });
  const { manager, errors, uploads } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });

  assert.equal(await manager.startStreamingRecording(), true);
  raise("Account already has an active recording");

  assert.equal(manager.isStreaming, true, "the recording is not cut off");
  assert.equal(manager._streamingStopPromise, null);
  await manager.stopStreamingRecording();
  assert.deepEqual(uploads, [{ audio: "opening words", reason: "stream_no_final" }]);
  assert.deepEqual(errors, []);
});

test("a Sarvam error while stop awaits the final still uploads a short capture", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let raise;
  const provider = startingHostedSttProvider({
    onError: (listener) => {
      raise = listener;
      return () => {};
    },
    // The refusal (commit capacity, a dropped socket or a final timeout)
    // lands a round trip after the commit, once stop has finished the
    // fallback recorder.
    finalize: async () => {
      while (manager.streamingFallbackRecorder) await new Promise(setImmediate);
      raise("Sarvam transcription failed: capacity");
      return { success: false, error: "Sarvam transcription failed: capacity" };
    },
  });
  const { manager, errors, uploads } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });

  assert.equal(await manager.startStreamingRecording(), true);
  await manager.stopStreamingRecording();

  assert.deepEqual(uploads, [{ audio: "opening words", reason: "stream_no_final" }]);
  assert.deepEqual(errors, []);
});

test("a Sarvam drop without a fallback recorder surfaces and auto-stops", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  globalThis.MediaRecorder = class {
    constructor() {
      throw new Error("MediaRecorder unavailable");
    }
  };
  let raise;
  const provider = startingHostedSttProvider({
    onError: (listener) => {
      raise = listener;
      return () => {};
    },
  });
  const { manager, errors } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });

  assert.equal(await manager.startStreamingRecording(), true);
  raise("Account already has an active recording");

  // Nothing holds the capture, so there is nothing to fail over to.
  assert.equal(errors[0]?.title, "Streaming Error");
  assert.ok(manager._streamingStopPromise, "the recording auto-stops");
  await manager._streamingStopPromise;
});

test("a refused Sarvam start without a fallback recorder records in batch instead", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  globalThis.MediaRecorder = class {
    constructor() {
      throw new Error("MediaRecorder unavailable");
    }
  };
  const { manager, uploads } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider: refusedStartProvider(),
  });
  let batchStarts = 0;
  manager.startRecording = async () => {
    batchStarts += 1;
    return true;
  };
  manager.cleanupStreaming = async () => {};

  assert.equal(await manager.startStreamingRecording(), true);

  // Nothing captured the opening words, so only a fresh recording can.
  assert.equal(batchStarts, 1);
  assert.equal(manager._streamingFailoverReason, null);
  assert.deepEqual(uploads, []);
});

test("a stop pressed while a refused Sarvam start settles uploads once", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let refuse;
  const provider = startingHostedSttProvider({
    start: () =>
      new Promise((resolve) => {
        refuse = () => resolve({ success: false, error: "Sarvam connection closed" });
      }),
  });
  const { manager, errors, uploads } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });

  const starting = manager.startStreamingRecording();
  while (!refuse) await new Promise((resolve) => setImmediate(resolve));
  await manager.stopStreamingRecording();
  refuse();
  await starting;
  await manager.stopStreamingRecording();

  assert.equal(manager.isRecording, false, "the deferred stop ends the recording");
  assert.deepEqual(uploads, [{ audio: "opening words", reason: "session_unavailable" }]);
  assert.deepEqual(errors, []);
});

test("a deferred stop reports its failure after the start has resolved", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let refuse;
  const provider = startingHostedSttProvider({
    start: () =>
      new Promise((resolve) => {
        refuse = () => resolve({ success: false, error: "Sarvam connection closed" });
      }),
  });
  const { manager } = createStartingManager(AudioManager, { providerName: "sarvam", provider });
  const events = [];
  manager.processWithOpenAIAPI = async () => {
    throw Object.assign(new Error("Upload failed"), { code: "NETWORK_ERROR" });
  };
  manager.onError = () => events.push("error");

  const starting = manager.startStreamingRecording();
  while (!refuse) await new Promise((resolve) => setImmediate(resolve));
  await manager.stopStreamingRecording();
  refuse();
  assert.equal(await starting, true);
  events.push("started");
  await manager.stopStreamingRecording();

  // The dictation hook clears earlier error pills when a start resolves, so the
  // stop's own pill must arrive after it.
  assert.deepEqual(events, ["started", "error"]);
});

test("the recording after a failed-over one streams to its socket again", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let starts = 0;
  const provider = startingHostedSttProvider({
    start: async () => {
      starts += 1;
      return starts === 1
        ? { success: false, error: "Sarvam connection closed" }
        : { success: true };
    },
  });
  const { manager } = createStartingManager(AudioManager, { providerName: "sarvam", provider });

  assert.equal(await manager.startStreamingRecording(), true);
  await manager.stopStreamingRecording();
  assert.equal(await manager.startStreamingRecording(), true);
  const pcm = speechPcm();
  manager.streamingProcessor.port.onmessage({ data: pcm });

  assert.deepEqual(provider.sent, [pcm]);
});

test("opening words streamed before a mid-recording drop still count as speech", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let raise;
  const provider = startingHostedSttProvider({
    onError: (listener) => {
      raise = listener;
      return () => {};
    },
  });
  const { manager, uploads } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });

  assert.equal(await manager.startStreamingRecording(), true);
  manager.streamingProcessor.port.onmessage({ data: speechPcm() });
  raise("Sarvam connection closed");
  manager.streamingProcessor.port.onmessage({ data: silentPcm() });
  await manager.stopStreamingRecording();

  assert.deepEqual(uploads, [{ audio: "opening words", reason: "stream_no_final" }]);
});

test("other streaming providers still surface a dropped stream and auto-stop", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let raise;
  const provider = startingHostedSttProvider({
    onError: (listener) => {
      raise = listener;
      return () => {};
    },
    finalizeAcknowledged: false,
  });
  const { manager, errors } = createStartingManager(AudioManager, {
    providerName: "openai-realtime",
    provider,
  });

  assert.equal(await manager.startStreamingRecording(), true);
  raise("Connection lost");

  assert.equal(errors[0].title, "Streaming Error");
  assert.equal(errors[0].description, "Connection lost");
  assert.ok(manager._streamingStopPromise, "the recording auto-stops");
  await manager._streamingStopPromise;
});

test("a stream error sent as IPC fields shows its message and translation", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let raise;
  const provider = startingHostedSttProvider({
    onError: (listener) => {
      raise = listener;
      return () => {};
    },
    finalizeAcknowledged: false,
  });
  const { manager, errors } = createStartingManager(AudioManager, {
    providerName: "openai-realtime",
    provider,
  });

  assert.equal(await manager.startStreamingRecording(), true);
  raise({
    error: "Sarvam AI took too long to respond.",
    code: "PROVIDER_TIMEOUT",
    messageKey: "providerErrors.timeout",
    messageParams: { provider: "Sarvam AI" },
  });

  assert.equal(errors[0].description, "Sarvam AI took too long to respond.");
  assert.equal(errors[0].code, "PROVIDER_TIMEOUT");
  assert.equal(errors[0].messageKey, "providerErrors.timeout");
  assert.deepEqual(errors[0].messageParams, { provider: "Sarvam AI" });
  await manager._streamingStopPromise;
});

test("a failed-over upload error is reported and kept for retry, not shown as silence", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  const provider = startingHostedSttProvider({
    start: async () => ({ success: false, error: "Sarvam connection closed" }),
  });
  const { manager, errors, completions } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider,
  });
  const saved = [];
  manager.saveFailedTranscription = async (message, code) => saved.push([message, code]);
  manager.processWithOpenAIAPI = async () => {
    const error = new Error("You're offline.");
    error.code = "OFFLINE";
    throw error;
  };

  await manager.startStreamingRecording();
  await manager.stopStreamingRecording();

  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "OFFLINE");
  assert.deepEqual(saved, [["You're offline.", "OFFLINE"]]);
  assert.deepEqual(completions, []);
});

test("cancelling a failed-over upload does not keep it as a failed transcription", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  const { manager, errors } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider: refusedStartProvider(),
  });
  const saved = [];
  manager.saveFailedTranscription = async (message, code) => saved.push([message, code]);
  let cancelUpload;
  let uploadStarted;
  const uploading = new Promise((resolve) => {
    uploadStarted = resolve;
  });
  manager.processWithOpenAIAPI = () =>
    new Promise((_resolve, reject) => {
      cancelUpload = () => reject(new DOMException("Aborted", "AbortError"));
      uploadStarted();
    });

  await manager.startStreamingRecording();
  const stopping = manager.stopStreamingRecording();
  await uploading;
  const cancelling = manager.cancelStreamingRecording();
  cancelUpload();
  await Promise.all([cancelling, stopping]);

  assert.deepEqual(saved, []);
  assert.deepEqual(errors, []);
});

test("a failed-over upload that echoes the dictionary reads as silence and keeps the audio", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  const { manager, errors, completions } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider: refusedStartProvider(),
  });
  const saved = [];
  manager.saveFailedTranscription = async (message, code) => saved.push([message, code]);
  manager.processWithOpenAIAPI = async () => {
    throw Object.assign(new Error("No audio detected"), { code: "DICTIONARY_ECHO" });
  };

  await manager.startStreamingRecording();
  await manager.stopStreamingRecording();

  assert.deepEqual(saved, [["No audio detected", "DICTIONARY_ECHO"]]);
  assert.deepEqual(errors, []);
  assert.deepEqual(completions, [{ success: true, text: "" }]);
});

test("a silent failed-over tap is not uploaded", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  const { manager, errors, uploads, completions } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider: refusedStartProvider(),
  });

  await manager.startStreamingRecording();
  manager.streamingProcessor.port.onmessage({ data: silentPcm() });
  await manager.stopStreamingRecording();

  assert.deepEqual(uploads, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(completions, [{ success: true, text: "" }]);
});

test("a failed-over selection edit that fails is reported as a selection edit failure", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  const { manager, errors } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider: refusedStartProvider(),
  });
  manager.saveFailedTranscription = async () => {};
  manager.processWithOpenAIAPI = async () => {
    throw Object.assign(new Error("Selection edit could not safely read the selection: gone"), {
      code: "SELECTION_EDIT_CAPTURE_FAILED",
      messageKey: "hooks.audioRecording.selectionEditing.unavailable",
      selectionEditFatal: true,
    });
  };

  await manager.startStreamingRecording();
  await manager.stopStreamingRecording();

  assert.deepEqual(errors, [
    {
      title: "Selection Edit Failed",
      description: "Selection edit could not safely read the selection: gone",
      selectionEditFatal: true,
      code: "SELECTION_EDIT_CAPTURE_FAILED",
      messageKey: "hooks.audioRecording.selectionEditing.unavailable",
    },
  ]);
});

test("a Sarvam session fails over even if its route changes mid-recording", async (t) => {
  const AudioManager = await loadManagerClass(t);
  useSarvamSettings();
  installCapture(t);
  let raise;
  const { manager, errors } = createStartingManager(AudioManager, {
    providerName: "sarvam",
    provider: startingHostedSttProvider({
      onError: (listener) => {
        raise = listener;
        return () => {};
      },
    }),
  });

  assert.equal(await manager.startStreamingRecording(), true);
  manager.getStreamingProviderName = () => "deepgram";
  raise("Account already has an active recording");

  assert.deepEqual(errors, []);
  assert.equal(manager._streamingStopPromise, null, "the recording is not cut off");
  await manager.stopStreamingRecording();
});

function acknowledgedProvider(final) {
  return {
    finalizeAcknowledged: true,
    finalize: async () => final,
    stop: async () => ({ success: true, text: "" }),
  };
}

async function stopStreamedDictation(
  AudioManager,
  { final, providerName = "hosted-stt", language = "auto", settings = {}, overrides = {} }
) {
  globalThis.__streamingFinalizationSettings = {
    ...globalThis.__streamingFinalizationSettings,
    ...settings,
  };
  const { manager } = createFinalizingManager(AudioManager);
  manager.recordingStartTime = Date.now() - 8000;
  manager.mergeRecordedSegments = async () => new Blob([new Uint8Array(100)]);
  manager.getStreamingProvider = () => acknowledgedProvider(final);
  manager.getStreamingProviderName = () => providerName;
  manager.getEffectiveSttLanguage = () => language;
  manager.processWithOpenAIAPI = async () => assert.fail("must not re-transcribe");
  Object.assign(manager, overrides);
  globalThis.window.dispatchEvent = () => true;
  const published = [];
  manager.onTranscriptionComplete = (result) => published.push(result);
  await manager.stopStreamingRecording();
  return { published };
}

test("Sarvam's English translation reaches cleanup with its output language", async (t) => {
  const AudioManager = await loadManagerClass(t, {
    "/config/prompts": "export const resolvePrompt = () => 'translate';",
    "/stores/settingsStore": `
      export const getSettings = () => globalThis.__streamingFinalizationSettings;
      export const getEffectiveCleanupModel = () => "cleanup-model";
      export const selectResolvedLLMConfig = () => ({ model: "cleanup-model", provider: "openai" });
    `,
  });
  const calls = [];
  const japanese = "私の名前はラージです。";
  const processWithReasoningModel = async (text, _model, _agent, config) => {
    calls.push([text, config.language]);
    return config.inferenceScope === "dictationCleanup" ? `${text}。` : japanese;
  };
  await stopStreamedDictation(AudioManager, {
    final: { success: true, text: "Good morning.", model: "saaras:v4" },
    language: "hi",
    providerName: "sarvam",
    settings: { useCleanupModel: true, customPrompts: {} },
    overrides: { _activeStreamingConfig: { sarvamMode: "translate" }, processWithReasoningModel },
  });
  assert.deepEqual(calls, [["Good morning.", "en"]]);
  const english = "I work at 字节跳动.";
  const { published } = await stopStreamedDictation(AudioManager, {
    final: { success: true, text: english, model: "saaras:v4" },
    language: "zh-TW",
    providerName: "sarvam",
    settings: { useCleanupModel: false },
    overrides: { _activeStreamingConfig: { sarvamMode: "translate" } },
  });
  assert.equal(published[0].text, english);
  calls.length = 0;
  const hindi = "मेरा नाम राज है।";
  const autoDetected = await stopStreamedDictation(AudioManager, {
    final: { success: true, text: hindi, model: "saaras:v4" },
    language: "ja",
    providerName: "sarvam",
    settings: {
      useCleanupModel: true,
      useDictationTranslation: true,
      translationSourceLanguage: "ja",
      translationTargetLanguage: "ja",
      translationMode: "local",
      translationModel: "translation-model",
    },
    overrides: {
      _activeStreamingConfig: { sarvamMode: "transcribe", sarvamInputLanguage: "ja" },
      translationRequested: true,
      processWithReasoningModel,
    },
  });
  assert.deepEqual(calls, [
    [hindi, "auto"],
    [hindi + "。", "ja"],
  ]);
  assert.equal(autoDetected.published[0].text, japanese);
});

const CLEANUP_ROUTING_STORE = `
  export const getSettings = () => globalThis.__streamingFinalizationSettings;
  export const selectResolvedLLMConfig = (s) => ({
    model: s.cleanupModel,
    provider: "qwen",
    mode: s.cleanupMode,
  });
  export const getEffectiveCleanupModel = () => selectResolvedLLMConfig(getSettings()).model;
`;

const LOCAL_CLEANUP_MODEL = "qwen3.5-4b-q4_k_m";

// `expected` is where cleanup runs: "model" (the scope's own model) or "raw" (no
// reachable cleanup, so the transcript is kept as is).
const CLEANUP_ROUTING_CASES = [
  {
    label: "local, cloud field left at default",
    cleanupMode: "local",
    cleanupCloudMode: "openwhispr",
    expected: "model",
  },
  {
    label: "local, cloud field byok",
    cleanupMode: "local",
    cleanupCloudMode: "byok",
    expected: "model",
  },
  {
    label: "local, model not downloaded",
    cleanupMode: "local",
    cleanupCloudMode: "openwhispr",
    cleanupModel: "",
    expected: "raw",
  },
  {
    label: "self-hosted, cloud field left at default",
    cleanupMode: "self-hosted",
    cleanupCloudMode: "openwhispr",
    expected: "model",
  },
  {
    label: "providers (BYOK)",
    cleanupMode: "providers",
    cleanupCloudMode: "byok",
    expected: "model",
  },
  {
    label: "providers, cloud field left at default",
    cleanupMode: "providers",
    cleanupCloudMode: "openwhispr",
    expected: "model",
  },
];

function cleanupRoutingSettings({
  cleanupMode,
  cleanupCloudMode,
  cleanupModel = LOCAL_CLEANUP_MODEL,
}) {
  return {
    useCleanupModel: true,
    cleanupMode,
    cleanupCloudMode,
    cleanupModel,
    customPrompts: {},
  };
}

function cleanedText(text, { expected }) {
  return expected === "model" ? `${text} (local)` : text;
}

const CLEANUP_TRANSLATION_MODULES = {
  "/stores/settingsStore": CLEANUP_ROUTING_STORE,
  "/config/prompts": `
    export const resolvePrompt = () => "translation prompt";
    export const appendScreenContextSuffix = (prompt) => prompt;
  `,
  "/dictationAgentInference": `
    export const resolveDictationAgentInference = () => ({ reachable: false, config: {} });
    export const resolveDictationAgentVisionInference = () => ({ active: false, config: {} });
  `,
  "/dictationTranslationInference": `
    export const resolveDictationTranslationInference = () => ({
      reachable: true, model: "translation-model", config: { provider: "qwen" }
    });
  `,
};

function assertChainCleanup(cleanup, routing) {
  assert.equal(cleanup.mode, "model");
  assert.equal(cleanup.model, cleanupRoutingSettings(routing).cleanupModel);
  assert.equal(cleanup.meta, undefined);
}

function countingReasoningModel(localCalls) {
  // Reports every reply accepted, as ReasoningService does for a script-instructed one.
  return async (text, model, _agentName, _config, { onScriptHandled } = {}) => {
    localCalls.push([text, model]);
    onScriptHandled?.();
    return `${text} (local)`;
  };
}

test("streaming cleanup runs on the cleanup scope's own model", async (t) => {
  const AudioManager = await loadManagerClass(t, {
    "/stores/settingsStore": CLEANUP_ROUTING_STORE,
  });
  for (const routing of CLEANUP_ROUTING_CASES) {
    await t.test(routing.label, async () => {
      const localCalls = [];
      const finalizations = [];
      const { published } = await stopStreamedDictation(AudioManager, {
        final: { success: true, text: "hello there", model: "orukeet-v0.1.0" },
        language: "en",
        settings: cleanupRoutingSettings(routing),
        overrides: {
          processWithReasoningModel: countingReasoningModel(localCalls),
          finalizeChineseScript: async (text, _settings, options) => {
            finalizations.push(options?.afterCleanup);
            return text;
          },
        },
      });
      assert.deepEqual(finalizations, [routing.expected === "model"]);
      assert.deepEqual(
        localCalls.map(([, model]) => model),
        routing.expected === "model" ? [LOCAL_CLEANUP_MODEL] : []
      );
      assert.equal(published[0].text, cleanedText("hello there", routing));
    });
  }
});

test("streaming translation cleans up with the cleanup scope's own model", async (t) => {
  const AudioManager = await loadManagerClass(t, CLEANUP_TRANSLATION_MODULES);
  for (const routing of CLEANUP_ROUTING_CASES) {
    await t.test(routing.label, async () => {
      const chainCleanups = [];
      await stopStreamedDictation(AudioManager, {
        final: { success: true, text: "hello there", model: "orukeet-v0.1.0" },
        language: "en",
        settings: {
          ...cleanupRoutingSettings(routing),
          translationSourceLanguage: "en",
          translationTargetLanguage: "es",
        },
        overrides: {
          translationRequested: true,
          runTranslationChain: async ({ cleanup }) => {
            chainCleanups.push(cleanup);
            return { text: "hola" };
          },
          finalizeChineseScript: async (text) => text,
        },
      });
      assert.equal(chainCleanups.length, 1);
      assertChainCleanup(chainCleanups[0], routing);
    });
  }
});

test("a streamed dictation applies the English spelling preference to the language it detected", async (t) => {
  const AudioManager = await loadManagerClass(t);
  // "Color" alone doesn't show which language it is, so only the detector can tell.
  for (const [language, expected] of [
    ["en", "Colour"],
    ["es", "Color"],
  ]) {
    const { published } = await stopStreamedDictation(AudioManager, {
      final: { success: true, text: "Color", language },
      settings: { englishVariantPreference: "en-GB" },
    });
    assert.equal(published[0].text, expected, language);
    assert.equal(published[0].rawText, "Color", language);
  }
});

test("streaming onFinal notifies onStreamingCommit when Smart mode trims a filler-only partial or rewrites text", async (t) => {
  const AudioManager = await loadManagerClass(t);
  installCapture(t);
  let onPartial;
  let onFinal;
  const provider = startingHostedSttProvider({
    onPartial: (listener) => {
      onPartial = listener;
      return () => {};
    },
    onFinal: (listener) => {
      onFinal = listener;
      return () => {};
    },
  });
  const commits = [];
  const { manager } = createStartingManager(AudioManager, {
    providerName: "gemini",
    provider,
  });
  manager.onStreamingCommit = (segment) => commits.push(segment);

  assert.equal(await manager.startStreamingRecording(), true);
  onFinal("Hello.");
  assert.deepEqual(commits, ["Hello."]);

  // Filler-only turn trimmed by Smart mode leaves committed text unchanged,
  // but must still notify onStreamingCommit to clear the stale live partial.
  onPartial("um");
  assert.equal(manager.streamingPartialText, "um");
  onFinal("Hello.");
  assert.equal(manager.streamingPartialText, "");
  assert.deepEqual(commits, ["Hello.", ""]);

  // Duplicate identical final with no open partial stays quiet.
  onFinal("Hello.");
  assert.deepEqual(commits, ["Hello.", ""]);

  // Non-prefix rewrite and clear-all both notify onStreamingCommit.
  onFinal("Hi there.");
  onFinal("");
  assert.deepEqual(commits, ["Hello.", "", "Hi there.", ""]);

  await manager.stopStreamingRecording();
});
