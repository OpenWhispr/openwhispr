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

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function setupVoiceDraftStreamingFixture(t, { settings, electronAPI }) {
  installBrowserGlobals(t, { window: { electronAPI } });
  installMicCaptureGlobals(t);

  const worklets = [];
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
  return {
    startVoiceDraftStream: mod.startVoiceDraftStream,
    getSettings: () => useSettingsStore.getState(),
    mediaStream,
    worklets,
  };
}

test("connect timeout while awaiting getSttConfig fences late setup and leaks no listeners or sessions", async (t) => {
  const sttConfig = deferred();
  let startCalls = 0;
  let sendCalls = 0;
  let activeListeners = 0;

  const trackListener = () => {
    activeListeners += 1;
    let removed = false;
    return () => {
      if (!removed) {
        removed = true;
        activeListeners -= 1;
      }
    };
  };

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
      getSttConfig: () => sttConfig.promise,
      dictationRealtimeStart: async () => {
        startCalls += 1;
        return { success: true };
      },
      dictationRealtimeSend: () => {
        sendCalls += 1;
      },
      dictationRealtimeStop: async () => ({ success: true, text: "" }),
      onDictationRealtimePartial: trackListener,
      onDictationRealtimeFinal: trackListener,
      onDictationRealtimeError: trackListener,
      onDictationRealtimeSessionEnd: trackListener,
    },
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);

  await flushMicrotasks();
  assert.equal(fixture.worklets.length, 1);
  fixture.worklets[0].port.onmessage({ data: new Int16Array([1000, -1000]).buffer });

  const finishPromise = stream.finish(1.0, { hasFallbackBlob: true });
  await flushMicrotasks();
  t.mock.timers.tick(2500);

  const result = await finishPromise;
  assert.equal(result, null);

  sttConfig.resolve({
    success: true,
    dictation: { mode: "streaming" },
    streamingProvider: "hosted-stt",
  });
  await flushMicrotasks();

  assert.equal(startCalls, 0, "late getSttConfig must not start a live session after timeout");
  assert.equal(sendCalls, 0, "held frames must not be sent after timeout");
  assert.equal(activeListeners, 0, "no realtime IPC listeners may remain attached");
});

test("connect timeout while awaiting adapter.start does not flush held frames and tears down late-started session", async (t) => {
  const startDeferred = deferred();
  const events = [];
  let activeListeners = 0;

  const trackListener = () => {
    activeListeners += 1;
    let removed = false;
    return () => {
      if (!removed) {
        removed = true;
        activeListeners -= 1;
      }
    };
  };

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
      dictationRealtimeStart: () => {
        events.push("start");
        return startDeferred.promise;
      },
      dictationRealtimeSend: () => {
        events.push("send");
      },
      dictationRealtimeStop: async () => {
        events.push("stop");
        return { success: true, text: "" };
      },
      dictationRealtimeAbort: async () => {
        events.push("abort");
        return { success: true };
      },
      onDictationRealtimePartial: trackListener,
      onDictationRealtimeFinal: trackListener,
      onDictationRealtimeError: trackListener,
      onDictationRealtimeSessionEnd: trackListener,
    },
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);

  await flushMicrotasks();
  assert.equal(fixture.worklets.length, 1);
  fixture.worklets[0].port.onmessage({ data: new Int16Array([2000, -2000]).buffer });

  const finishPromise = stream.finish(1.0, { hasFallbackBlob: true });
  await flushMicrotasks();
  t.mock.timers.tick(2500);

  const result = await finishPromise;
  assert.equal(result, null);
  const eventsBeforeLateStart = events.length;

  startDeferred.resolve({ success: true });
  await flushMicrotasks();

  assert.equal(events.includes("send"), false, "held frames must not be sent after timeout");
  assert.equal(activeListeners, 0, "no realtime IPC listeners may remain attached");
  assert.ok(
    events.slice(eventsBeforeLateStart).includes("abort"),
    "late-resolving start must trigger teardown so the session is not orphaned"
  );
});

test("streaming-only provider rejects finish() with a timeout error instead of returning null", async (t) => {
  const startDeferred = deferred();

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
      deepgramStreamingStart: () => startDeferred.promise,
      deepgramStreamingSend: () => {},
      deepgramStreamingStop: async () => ({ success: true, text: "" }),
      onDeepgramPartialTranscript: () => () => {},
      onDeepgramFinalTranscript: () => () => {},
      onDeepgramError: () => () => {},
      onDeepgramSessionEnd: () => () => {},
    },
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);

  await flushMicrotasks();

  const finishPromise = stream.finish(1.0, { hasFallbackBlob: false });
  await flushMicrotasks();
  t.mock.timers.tick(2500);

  await assert.rejects(finishPromise, /timed out/i);

  startDeferred.resolve({ success: false });
  await flushMicrotasks();
});

test("abort() while adapter.start is in flight tears down a late-resolving session without flushing held frames", async (t) => {
  const startDeferred = deferred();
  const events = [];
  let activeListeners = 0;

  const trackListener = () => {
    activeListeners += 1;
    let removed = false;
    return () => {
      if (!removed) {
        removed = true;
        activeListeners -= 1;
      }
    };
  };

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
        events.push("start");
        return startDeferred.promise;
      },
      dictationRealtimeSend: () => events.push("send"),
      dictationRealtimeStop: async () => {
        events.push("stop");
        return { success: true, text: "" };
      },
      onDictationRealtimePartial: trackListener,
      onDictationRealtimeFinal: trackListener,
      onDictationRealtimeError: trackListener,
      onDictationRealtimeSessionEnd: trackListener,
    },
  });

  const stream = fixture.startVoiceDraftStream(fixture.mediaStream, fixture.getSettings());
  assert.ok(stream);

  await flushMicrotasks();
  fixture.worklets[0].port.onmessage({ data: new Int16Array([3000, -3000]).buffer });

  stream.abort();
  const eventsBeforeResolve = events.length;

  startDeferred.resolve({ success: true });
  await flushMicrotasks();

  assert.equal(events.includes("send"), false, "held frames must not flush after abort()");
  assert.equal(activeListeners, 0, "no realtime IPC listeners may remain attached");
  assert.ok(
    events.slice(eventsBeforeResolve).includes("stop"),
    "late-resolving start after abort() must stop the session"
  );
});
