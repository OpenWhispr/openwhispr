const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const sourceRoot = process.env.OPENWHISPR_TEST_SOURCE || path.resolve(__dirname, "../..");
const {
  SIGNED_OUT_AUTH_MOCK,
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require(path.join(sourceRoot, "test/lib/rendererTestHarness"));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const drainMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function createListenerTracker() {
  let active = 0;
  const callbacks = new Set();
  const register = (cb) => {
    active += 1;
    if (typeof cb === "function") callbacks.add(cb);
    let removed = false;
    return () => {
      if (!removed) {
        removed = true;
        active -= 1;
        if (typeof cb === "function") callbacks.delete(cb);
      }
    };
  };
  return {
    register,
    get active() {
      return active;
    },
    emit(...args) {
      for (const cb of [...callbacks]) cb(...args);
    },
  };
}

async function setupVoiceDraftStreamingFixture(t, { settings, electronAPI }) {
  installBrowserGlobals(t, { window: { electronAPI } });
  const { audioContexts } = installMicCaptureGlobals(t);

  const worklets = [];
  let onWorkletCreated = null;
  globalThis.AudioWorkletNode = class FakeAudioWorkletNode {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (msg) => {
          if (msg === "stop") {
            this.port.onmessage?.({ data: "flushed" });
          }
        },
      };
      worklets.push(this);
      onWorkletCreated?.(this);
    }
    connect() {}
    disconnect() {}
  };
  t.after(() => {
    delete globalThis.AudioWorkletNode;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-voice-draft-streaming-test-",
    mockModules: {
      ...SIGNED_OUT_AUTH_MOCK,
    },
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState(settings);
  const mod = await vite.ssrLoadModule("/helpers/voiceDraftStreaming.ts");
  mod.resetVoiceDraftSttConfigCache();
  t.after(() => mod.resetVoiceDraftSttConfigCache());

  const mediaStream = await navigator.mediaDevices.getUserMedia();
  const waitForNextWorklet = () =>
    new Promise((resolve) => {
      onWorkletCreated = (node) => {
        onWorkletCreated = null;
        resolve(node);
      };
    });

  const armConnectTimeoutWatcher = () => {
    const armed = deferred();
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function patchedSetTimeout(fn, delay, ...args) {
      if (delay === 2500) {
        globalThis.setTimeout = originalSetTimeout;
        armed.resolve();
      }
      return originalSetTimeout.call(this, fn, delay, ...args);
    };
    t.after(() => {
      if (globalThis.setTimeout !== originalSetTimeout) {
        globalThis.setTimeout = originalSetTimeout;
      }
    });
    return armed.promise;
  };

  return {
    startVoiceDraftStream: mod.startVoiceDraftStream,
    getSettings: () => useSettingsStore.getState(),
    mediaStream,
    audioContexts,
    worklets,
    waitForNextWorklet,
    armConnectTimeoutWatcher,
  };
}

test("a draft stream captures on the silent sink, not the output device", async (t) => {
  const fixture = await setupVoiceDraftStreamingFixture(t, {
    settings: {
      isSignedIn: true,
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-4o-mini-transcribe",
      preferredLanguage: "en",
    },
    electronAPI: { getSttConfig: () => new Promise(() => {}) },
  });

  const workletReady = fixture.waitForNextWorklet();
  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  await workletReady;

  // An output device would stay open under the stream's worklet and keep
  // Windows from sleeping (#2270).
  assert.deepEqual(
    fixture.audioContexts.map((context) => context.options),
    [{ sampleRate: 16000, latencyHint: "playback", sinkId: { type: "none" } }]
  );
  stream.abort();
});

test("connect timeout while awaiting getSttConfig fences late setup and leaks no listeners or sessions", async (t) => {
  const sttConfig = deferred();
  const getSttConfigCalled = deferred();
  let startCalls = 0;
  let sendCalls = 0;
  const listeners = createListenerTracker();

  const fixture = await setupVoiceDraftStreamingFixture(t, {
    settings: {
      isSignedIn: true,
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-4o-mini-transcribe",
      preferredLanguage: "en",
    },
    electronAPI: {
      getSttConfig: () => {
        getSttConfigCalled.resolve();
        return sttConfig.promise;
      },
      dictationRealtimeStart: async () => {
        startCalls += 1;
        return { success: true };
      },
      dictationRealtimeSend: () => {
        sendCalls += 1;
      },
      dictationRealtimeStop: async () => ({ success: true, text: "" }),
      onDictationRealtimePartial: listeners.register,
      onDictationRealtimeFinal: listeners.register,
      onDictationRealtimeError: listeners.register,
      onDictationRealtimeSessionEnd: listeners.register,
    },
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const workletReady = fixture.waitForNextWorklet();
  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);

  const worklet = await workletReady;
  await getSttConfigCalled.promise;
  worklet.port.onmessage({ data: new Int16Array([1000, -1000]).buffer });

  const connectTimerArmed = fixture.armConnectTimeoutWatcher();
  const finishPromise = stream.finish(1.0, { hasFallbackBlob: true });
  await connectTimerArmed;
  t.mock.timers.tick(2500);

  const result = await finishPromise;
  assert.equal(result, null);

  sttConfig.resolve({
    success: true,
    dictation: { mode: "streaming" },
    streamingProvider: "hosted-stt",
  });
  await drainMicrotasks();

  assert.equal(startCalls, 0, "late getSttConfig must not start a live session after timeout");
  assert.equal(sendCalls, 0, "held frames must not be sent after timeout");
  assert.equal(listeners.active, 0, "no realtime IPC listeners may remain attached");
});

test("abort() while awaiting getSttConfig fences late config with zero listeners and zero start calls", async (t) => {
  const sttConfig = deferred();
  const getSttConfigCalled = deferred();
  let startCalls = 0;
  let stopCalls = 0;
  const listeners = createListenerTracker();

  const fixture = await setupVoiceDraftStreamingFixture(t, {
    settings: {
      isSignedIn: true,
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-4o-mini-transcribe",
      preferredLanguage: "en",
    },
    electronAPI: {
      getSttConfig: () => {
        getSttConfigCalled.resolve();
        return sttConfig.promise;
      },
      dictationRealtimeStart: async () => {
        startCalls += 1;
        return { success: true };
      },
      dictationRealtimeSend: () => {},
      dictationRealtimeStop: async () => {
        stopCalls += 1;
        return { success: true, text: "" };
      },
      onDictationRealtimePartial: listeners.register,
      onDictationRealtimeFinal: listeners.register,
      onDictationRealtimeError: listeners.register,
      onDictationRealtimeSessionEnd: listeners.register,
    },
  });

  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);
  await getSttConfigCalled.promise;

  stream.abort();
  sttConfig.resolve({
    success: true,
    dictation: { mode: "streaming" },
    streamingProvider: "hosted-stt",
  });
  await drainMicrotasks();

  assert.equal(startCalls, 0, "late getSttConfig after abort() must not start a session");
  assert.equal(stopCalls, 0, "abort() before adapter creation must not send stop");
  assert.equal(listeners.active, 0, "no realtime IPC listeners may be attached");
});

test("unscoped provider late { success: true } after timeout does not kill an immediate Take #2", async (t) => {
  const take1Start = deferred();
  const take1Started = deferred();
  const take2Started = deferred();
  let startIndex = 0;
  let stopCalls = 0;
  const sentFrames = [];
  const listeners = createListenerTracker();

  const fixture = await setupVoiceDraftStreamingFixture(t, {
    settings: {
      isSignedIn: false,
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "deepgram",
      cloudTranscriptionModel: "nova-3",
      deepgramApiKey: "dg-test",
      preferredLanguage: "en",
    },
    electronAPI: {
      deepgramStreamingStart: () => {
        startIndex += 1;
        if (startIndex === 1) {
          take1Started.resolve();
          return take1Start.promise;
        }
        take2Started.resolve();
        return Promise.resolve({ success: true });
      },
      deepgramStreamingSend: (buf) => {
        sentFrames.push(new Int16Array(buf)[0]);
      },
      deepgramStreamingStop: async () => {
        stopCalls += 1;
        return { success: true, text: "take two transcript" };
      },
      onDeepgramPartialTranscript: listeners.register,
      onDeepgramFinalTranscript: listeners.register,
      onDeepgramError: listeners.register,
      onDeepgramSessionEnd: listeners.register,
    },
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const worklet1Ready = fixture.waitForNextWorklet();
  const take1 = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(take1);
  const worklet1 = await worklet1Ready;
  await take1Started.promise;
  worklet1.port.onmessage({ data: new Int16Array([1111, -1111]).buffer });

  const connectTimerArmed = fixture.armConnectTimeoutWatcher();
  const finish1 = take1.finish(1.0, { hasFallbackBlob: true });
  await connectTimerArmed;
  t.mock.timers.tick(2500);
  assert.equal(await finish1, null);
  assert.equal(stopCalls, 1, "timeout sends initial unscoped stop once");

  // User immediately retries Take #2 before Take #1's start IPC settles.
  const worklet2Ready = fixture.waitForNextWorklet();
  const take2 = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(take2);
  const worklet2 = await worklet2Ready;
  await take2Started.promise;
  await drainMicrotasks();

  // Take #1's start now resolves late: must NOT send a second unscoped stop that kills Take #2.
  take1Start.resolve({ success: true });
  await drainMicrotasks();

  assert.equal(
    stopCalls,
    1,
    "late start resolution on an unscoped provider must not send a second stop"
  );

  // Take #2 continues streaming normally and receives only Take #2's frames.
  worklet2.port.onmessage({ data: new Int16Array([2222, -2222]).buffer });
  assert.deepEqual(sentFrames, [2222], "Take #1 held frames never flush; Take #2 audio flows");

  const finish2 = take2.finish(1.0, { hasFallbackBlob: false });
  await drainMicrotasks();
  t.mock.timers.tick(180);
  assert.deepEqual(await finish2, { text: "take two transcript" });
  assert.equal(stopCalls, 2);
  assert.equal(listeners.active, 0);
});

test("unscoped provider late { success: true } after abort() does not kill an immediate Take #2", async (t) => {
  const take1Start = deferred();
  const take1Started = deferred();
  const take2Started = deferred();
  let startIndex = 0;
  let stopCalls = 0;
  const sentFrames = [];
  const listeners = createListenerTracker();

  const fixture = await setupVoiceDraftStreamingFixture(t, {
    settings: {
      isSignedIn: true,
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-4o-mini-transcribe",
      preferredLanguage: "en",
    },
    electronAPI: {
      getSttConfig: async () => ({
        success: true,
        dictation: { mode: "streaming" },
        streamingProvider: "hosted-stt",
      }),
      dictationRealtimeStart: () => {
        startIndex += 1;
        if (startIndex === 1) {
          take1Started.resolve();
          return take1Start.promise;
        }
        take2Started.resolve();
        return Promise.resolve({ success: true });
      },
      dictationRealtimeSend: (buf) => {
        sentFrames.push(new Int16Array(buf)[0]);
      },
      dictationRealtimeFinalize: async () => ({ success: true, text: "take two hosted" }),
      dictationRealtimeStop: async () => {
        stopCalls += 1;
        return { success: true, text: "take two hosted" };
      },
      onDictationRealtimePartial: listeners.register,
      onDictationRealtimeFinal: listeners.register,
      onDictationRealtimeError: listeners.register,
      onDictationRealtimeSessionEnd: listeners.register,
    },
  });

  const worklet1Ready = fixture.waitForNextWorklet();
  const take1 = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(take1);
  const worklet1 = await worklet1Ready;
  await take1Started.promise;
  worklet1.port.onmessage({ data: new Int16Array([3000, -3000]).buffer });

  take1.abort();
  assert.equal(stopCalls, 1, "abort() sends initial unscoped stop once");
  assert.equal(listeners.active, 0, "Take #1 listeners are detached immediately on abort()");

  // User starts Take #2 immediately.
  const worklet2Ready = fixture.waitForNextWorklet();
  const take2 = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(take2);
  const worklet2 = await worklet2Ready;
  await take2Started.promise;
  await drainMicrotasks();

  // Take #1's start resolves late: must NOT send a second unscoped stop or flush Take #1's frames.
  take1Start.resolve({ success: true });
  await drainMicrotasks();

  assert.equal(stopCalls, 1, "late start after abort() must not send a second unscoped stop");
  worklet2.port.onmessage({ data: new Int16Array([4000, -4000]).buffer });
  assert.deepEqual(sentFrames, [4000], "Take #1 held frames must not flush; Take #2 audio flows");

  assert.deepEqual(await take2.finish(1.0, { hasFallbackBlob: true }), {
    text: "take two hosted",
  });
  assert.equal(stopCalls, 2);
  assert.equal(listeners.active, 0);
});

for (const trigger of ["timeout", "abort"]) {
  test(`capture-scoped provider late { success: true } after ${trigger} aborts Take #1 by captureId without touching Take #2`, async (t) => {
    const take1Start = deferred();
    const take1Started = deferred();
    const take2Started = deferred();
    const captureIds = [];
    const abortedCaptureIds = [];
    const sentByCapture = [];
    const listeners = createListenerTracker();

    const fixture = await setupVoiceDraftStreamingFixture(t, {
      settings: {
        isSignedIn: false,
        useLocalWhisper: false,
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "openai",
        cloudTranscriptionModel: "gpt-live-transcribe",
        openaiApiKey: "sk-test",
        preferredLanguage: "en",
      },
      electronAPI: {
        dictationRealtimeStart: (opts) => {
          captureIds.push(opts.liveCaptureId);
          if (captureIds.length === 1) {
            take1Started.resolve();
            return take1Start.promise;
          }
          take2Started.resolve();
          return Promise.resolve({ success: true });
        },
        dictationRealtimeSend: (buf, captureId) => {
          sentByCapture.push({ captureId, sample: new Int16Array(buf)[0] });
        },
        dictationRealtimeStop: async (_captureId) => ({
          success: true,
          text: "live take two",
          finalStatus: "completed",
        }),
        dictationRealtimeAbort: async (captureId) => {
          abortedCaptureIds.push(captureId);
          return { success: true };
        },
        onDictationRealtimePartial: listeners.register,
        onDictationRealtimeFinal: listeners.register,
        onDictationRealtimeError: listeners.register,
        onDictationRealtimeSessionEnd: listeners.register,
      },
    });

    if (trigger === "timeout") {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      t.after(() => t.mock.timers.reset());
    }

    const worklet1Ready = fixture.waitForNextWorklet();
    const take1 = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
    assert.ok(take1);
    const worklet1 = await worklet1Ready;
    await take1Started.promise;
    worklet1.port.onmessage({ data: new Int16Array([2000, -2000]).buffer });

    if (trigger === "timeout") {
      const connectTimerArmed = fixture.armConnectTimeoutWatcher();
      const finish1 = take1.finish(1.0, { hasFallbackBlob: true });
      await connectTimerArmed;
      t.mock.timers.tick(2500);
      assert.equal(await finish1, null);
    } else {
      take1.abort();
    }

    const [take1Id] = captureIds;
    assert.ok(take1Id);
    assert.deepEqual(abortedCaptureIds, [take1Id]);

    const worklet2Ready = fixture.waitForNextWorklet();
    const take2 = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
    assert.ok(take2);
    const worklet2 = await worklet2Ready;
    await take2Started.promise;
    await drainMicrotasks();
    const take2Id = captureIds[1];
    assert.ok(take2Id && take2Id !== take1Id);

    take1Start.resolve({ success: true });
    await drainMicrotasks();

    assert.deepEqual(
      abortedCaptureIds,
      [take1Id, take1Id],
      "capture-scoped late start triggers scoped abort only for Take #1's captureId"
    );
    worklet2.port.onmessage({ data: new Int16Array([5000, -5000]).buffer });
    assert.deepEqual(sentByCapture, [{ captureId: take2Id, sample: 5000 }]);

    assert.deepEqual(await take2.finish(1.0, { hasFallbackBlob: true }), {
      text: "live take two",
    });
    assert.equal(listeners.active, 0);
  });
}

test("streaming-only timeout with late { success: true } rejects with timeout error and leaks nothing", async (t) => {
  const startDeferred = deferred();
  const startCalled = deferred();
  let stopCalls = 0;
  let sendCalls = 0;
  const listeners = createListenerTracker();

  const fixture = await setupVoiceDraftStreamingFixture(t, {
    settings: {
      isSignedIn: false,
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "deepgram",
      cloudTranscriptionModel: "nova-3",
      deepgramApiKey: "dg-test",
      preferredLanguage: "en",
    },
    electronAPI: {
      deepgramStreamingStart: () => {
        startCalled.resolve();
        return startDeferred.promise;
      },
      deepgramStreamingSend: () => {
        sendCalls += 1;
      },
      deepgramStreamingStop: async () => {
        stopCalls += 1;
        return { success: true, text: "" };
      },
      onDeepgramPartialTranscript: listeners.register,
      onDeepgramFinalTranscript: listeners.register,
      onDeepgramError: listeners.register,
      onDeepgramSessionEnd: listeners.register,
    },
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const workletReady = fixture.waitForNextWorklet();
  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);

  const worklet = await workletReady;
  await startCalled.promise;
  worklet.port.onmessage({ data: new Int16Array([1200, -1200]).buffer });

  const connectTimerArmed = fixture.armConnectTimeoutWatcher();
  const finishPromise = stream.finish(1.0, { hasFallbackBlob: false });
  await connectTimerArmed;
  t.mock.timers.tick(2500);

  await assert.rejects(finishPromise, /timed out/i);

  startDeferred.resolve({ success: true });
  await drainMicrotasks();

  assert.equal(stopCalls, 1, "timeout tears down once without sending a second unscoped stop");
  assert.equal(sendCalls, 0, "held frames must not flush after timeout");
  assert.equal(listeners.active, 0, "no listeners may remain attached");
});

test("adapter.start() rejecting cleans up heldFrames, listeners, and activeAdapter without calling stop", async (t) => {
  const startDeferred = deferred();
  const startCalled = deferred();
  let stopCalls = 0;
  let sendCalls = 0;
  const listeners = createListenerTracker();

  const fixture = await setupVoiceDraftStreamingFixture(t, {
    settings: {
      isSignedIn: false,
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "deepgram",
      cloudTranscriptionModel: "nova-3",
      deepgramApiKey: "dg-test",
      preferredLanguage: "en",
    },
    electronAPI: {
      deepgramStreamingStart: () => {
        startCalled.resolve();
        return startDeferred.promise;
      },
      deepgramStreamingSend: () => {
        sendCalls += 1;
      },
      deepgramStreamingStop: async () => {
        stopCalls += 1;
        return { success: true, text: "" };
      },
      onDeepgramPartialTranscript: listeners.register,
      onDeepgramFinalTranscript: listeners.register,
      onDeepgramError: listeners.register,
      onDeepgramSessionEnd: listeners.register,
    },
  });

  const workletReady = fixture.waitForNextWorklet();
  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);

  const worklet = await workletReady;
  await startCalled.promise;
  assert.ok(listeners.active > 0);
  worklet.port.onmessage({ data: new Int16Array([1500, -1500]).buffer });

  startDeferred.reject(new Error("start boom"));
  await drainMicrotasks();

  assert.equal(listeners.active, 0, "rejecting start must detach all listeners immediately");
  assert.equal(stopCalls, 0, "rejecting start must not call stop");
  assert.equal(sendCalls, 0);

  // Subsequent finish() or abort() sees cleaned-up activeAdapter and sends no stop.
  await assert.rejects(stream.finish(1.0, { hasFallbackBlob: false }), /start boom/);
  stream.abort();
  assert.equal(stopCalls, 0);
});

test("abort() before or during finish(..., { hasFallbackBlob: false }) with failureMessage resolves null", async (t) => {
  for (const mode of ["before-finish", "during-finish"]) {
    await t.test(mode, async (t) => {
      const startDeferred = deferred();
      const startCalled = deferred();
      const errorListeners = createListenerTracker();
      const otherListeners = createListenerTracker();

      const fixture = await setupVoiceDraftStreamingFixture(t, {
        settings: {
          isSignedIn: false,
          useLocalWhisper: false,
          cloudTranscriptionMode: "byok",
          cloudTranscriptionProvider: "deepgram",
          cloudTranscriptionModel: "nova-3",
          deepgramApiKey: "dg-test",
          preferredLanguage: "en",
        },
        electronAPI: {
          deepgramStreamingStart: () => {
            startCalled.resolve();
            return startDeferred.promise;
          },
          deepgramStreamingSend: () => {},
          deepgramStreamingStop: async () => ({ success: true, text: "" }),
          onDeepgramPartialTranscript: otherListeners.register,
          onDeepgramFinalTranscript: otherListeners.register,
          onDeepgramError: errorListeners.register,
          onDeepgramSessionEnd: otherListeners.register,
        },
      });

      const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
      assert.ok(stream);
      await startCalled.promise;

      errorListeners.emit("upstream stream error");

      if (mode === "before-finish") {
        stream.abort();
        assert.equal(await stream.finish(1.0, { hasFallbackBlob: false }), null);
      } else {
        const finishPromise = stream.finish(1.0, { hasFallbackBlob: false });
        await drainMicrotasks();
        stream.abort();
        startDeferred.resolve({ success: false, error: "upstream stream error" });
        assert.equal(await finishPromise, null);
      }

      startDeferred.resolve({ success: false });
      await drainMicrotasks();
      assert.equal(errorListeners.active + otherListeners.active, 0);
    });
  }
});

test("abort() after finish() timed out or succeeded is an idempotent no-op with no extra stop()", async (t) => {
  for (const outcome of ["timed-out", "succeeded"]) {
    await t.test(outcome, async (t) => {
      const startDeferred = deferred();
      const startCalled = deferred();
      let stopCalls = 0;
      const listeners = createListenerTracker();

      const fixture = await setupVoiceDraftStreamingFixture(t, {
        settings: {
          isSignedIn: false,
          useLocalWhisper: false,
          cloudTranscriptionMode: "byok",
          cloudTranscriptionProvider: "deepgram",
          cloudTranscriptionModel: "nova-3",
          deepgramApiKey: "dg-test",
          preferredLanguage: "en",
        },
        electronAPI: {
          deepgramStreamingStart: () => {
            startCalled.resolve();
            return outcome === "timed-out"
              ? startDeferred.promise
              : Promise.resolve({ success: true });
          },
          deepgramStreamingSend: () => {},
          deepgramStreamingStop: async () => {
            stopCalls += 1;
            return { success: true, text: "hello world" };
          },
          onDeepgramPartialTranscript: listeners.register,
          onDeepgramFinalTranscript: listeners.register,
          onDeepgramError: listeners.register,
          onDeepgramSessionEnd: listeners.register,
        },
      });

      t.mock.timers.enable({ apis: ["setTimeout"] });
      t.after(() => t.mock.timers.reset());

      const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
      assert.ok(stream);
      await startCalled.promise;

      if (outcome === "timed-out") {
        const connectTimerArmed = fixture.armConnectTimeoutWatcher();
        const finishPromise = stream.finish(1.0, { hasFallbackBlob: true });
        await connectTimerArmed;
        t.mock.timers.tick(2500);
        assert.equal(await finishPromise, null);
      } else {
        await drainMicrotasks();
        const finishPromise = stream.finish(1.0, { hasFallbackBlob: false });
        await drainMicrotasks();
        t.mock.timers.tick(180);
        assert.deepEqual(await finishPromise, { text: "hello world" });
      }

      assert.equal(stopCalls, 1);
      stream.abort();
      stream.abort();
      await drainMicrotasks();
      assert.equal(stopCalls, 1, `abort() after ${outcome} finish() must not call stop() again`);
      assert.equal(listeners.active, 0);

      startDeferred.resolve({ success: false });
      await drainMicrotasks();
    });
  }
});
