const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveObjectURL } = require("node:buffer");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");
const { installMicCaptureGlobals } = require("../lib/rendererTestHarness");

async function load(t) {
  const { AudioManager, window } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-worklet-url-test-",
    settingsKey: "__workletUrlSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
      preferredLanguage: "en",
      showTranscriptionPreview: true,
    },
  });
  installMicCaptureGlobals(t);
  const events = [];
  const subscribe = () => () => {};
  Object.assign(window.electronAPI, {
    geminiStreamingWarmup: async () => ({ success: true, supportsLivePartials: true }),
    geminiStreamingStart: async () => {
      events.push("start");
      return { success: true };
    },
    geminiStreamingSend: () => events.push("send"),
    geminiStreamingStop: async () => ({ success: true }),
    onGeminiPartialTranscript: subscribe,
    onGeminiFinalTranscript: subscribe,
    onGeminiError: subscribe,
    onGeminiSessionEnd: subscribe,
    updateDictationPreview: async () => events.push("preview"),
  });
  const create = () => {
    const manager = new AudioManager();
    manager.setSttConfig({ dictation: { mode: "streaming" }, streamingProvider: "gemini" });
    manager.getAudioConstraints = async () => ({ audio: true });
    manager.beginMicRecovery = async () => {};
    manager.startStreamingFallbackRecorder = () => {};
    return manager;
  };
  return { create, events, api: window.electronAPI };
}

test("cleanup during mic preparation lets only the replacement manager stream", async (t) => {
  const { create, events } = await load(t);
  const first = create();
  assert.equal(await first.warmupStreamingConnection({ warmMic: false }), true);
  const url = first.getWorkletBlobUrl();
  assert.ok(resolveObjectURL(url));

  const mic = deferred();
  const taking = deferred();
  const take = first.preparedMicCapture.take.bind(first.preparedMicCapture);
  first.preparedMicCapture.take = () => {
    taking.resolve();
    return take();
  };
  const stream = await navigator.mediaDevices.getUserMedia();
  const stop = t.mock.method(stream.getTracks()[0], "stop");
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia", () => mic.promise);
  const preparing = first.prepareMicCapture();
  const starting = first.startStreamingRecording();
  await taking.promise;
  first.cleanup();
  mic.resolve(stream);
  await preparing;
  assert.equal(await starting, false);
  assert.equal(open.mock.callCount(), 1, "a cancelled preparation must not reopen the mic");
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(first.persistentAudioContext, null);
  assert.deepEqual(events, []);

  open.mock.restore();
  const second = create();
  try {
    assert.equal(second.getWorkletBlobUrl(), url);
    assert.ok(resolveObjectURL(url), "a revoked URL fails every later addModule");
    assert.equal(await second.startStreamingRecording(), true);
    second.streamingProcessor.port.onmessage({ data: new Int16Array(800).buffer });
    assert.deepEqual(events, ["start", "preview", "send"]);
  } finally {
    second.cleanup();
  }
});

test("cleanup releases a late microphone without keeping a warm master or starting a provider", async (t) => {
  const { create, events } = await load(t);
  const manager = create();
  manager.micStreamHold.setHoldSeconds(30);
  const stream = await navigator.mediaDevices.getUserMedia();
  const stop = t.mock.method(stream.getTracks()[0], "stop");
  const opening = deferred();
  const mic = deferred();
  navigator.mediaDevices.getUserMedia = () => {
    opening.resolve();
    return mic.promise;
  };
  const starting = manager.startStreamingRecording();
  await opening.promise;
  manager.cleanup();
  mic.resolve(stream);
  assert.equal(await starting, false);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(manager.micStreamHold.active, false);
  assert.deepEqual(events, []);
});

test("cleanup stops the microphone while the worklet is still loading", async (t) => {
  const { create, events } = await load(t);
  const manager = create();
  const context = await manager.getOrCreateAudioContext();
  const loading = deferred();
  const loaded = deferred();
  context.audioWorklet.addModule = () => {
    loading.resolve();
    return loaded.promise;
  };
  const starting = manager.startStreamingRecording();
  await loading.promise;
  const stop = t.mock.method(manager.streamingStream.getTracks()[0], "stop");
  manager.cleanup();
  assert.equal(stop.mock.callCount(), 1);
  loaded.resolve();
  assert.equal(await starting, false);
  assert.deepEqual(events, []);
});

test("a warmup that finishes after cleanup cannot reopen the audio context or mic", async (t) => {
  const { create, api } = await load(t);
  const manager = create();
  const warm = deferred();
  api.geminiStreamingWarmup = () => warm.promise;
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
  const warming = manager.warmupStreamingConnection();
  manager.cleanup();
  warm.resolve({ success: true });
  assert.equal(await warming, false);
  assert.equal(manager.persistentAudioContext, null);
  assert.equal(open.mock.callCount(), 0);
});

test("losing the workspace during failed setup releases the mic and fallback recorder", async (t) => {
  const { create, events } = await load(t);
  const manager = create();
  const stream = await navigator.mediaDevices.getUserMedia();
  const stop = t.mock.method(stream.getTracks()[0], "stop");
  const recorder = { state: "recording", stop: t.mock.fn() };
  manager.startStreamingFallbackRecorder = () => {
    manager.streamingFallbackRecorder = recorder;
  };
  let sameWorkspace = true;
  manager.getOrCreateAudioContext = async () => {
    sameWorkspace = false;
    throw new DOMException("Device unavailable", "NotSupportedError");
  };

  assert.equal(await manager.startStreamingRecording(false, () => sameWorkspace), false);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(recorder.stop.mock.callCount(), 1);
  assert.equal(manager.streamingStream, null);
  assert.deepEqual(events, []);
  manager.cleanup();
});

test("cleanup after release during a pending connection clears the processing state", async (t) => {
  const { create, api } = await load(t);
  const manager = create();
  const connecting = deferred();
  const connected = deferred();
  api.geminiStreamingStart = () => {
    connecting.resolve();
    return connected.promise;
  };
  const starting = manager.startStreamingRecording();
  await connecting.promise;
  await manager.stopStreamingRecording();
  assert.equal(manager.getState().isProcessing, true);
  manager.cleanup();
  connected.resolve({ success: false, error: "cancelled" });
  assert.equal(await starting, false);
  assert.equal(manager.getState().isProcessing, false);
});

test("a muted track ending after cleanup cannot reopen the microphone", async (t) => {
  const { create, events } = await load(t);
  const manager = create();
  const track = Object.assign(new EventTarget(), {
    muted: true,
    readyState: "live",
    stop: t.mock.fn(),
  });
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia", async () => stream);
  const starting = manager.startStreamingRecording();
  await new Promise((resolve) => setImmediate(resolve));
  manager.cleanup();
  track.dispatchEvent(new Event("ended"));
  assert.equal(await starting, false);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(track.stop.mock.callCount(), 1);
  assert.deepEqual(events, []);
});

for (const device of ["preferred", "fallback"]) {
  test(`cleanup during a ${device} mic lookup prevents recovery from reopening it`, async (t) => {
    const { create } = await load(t);
    const manager = create();
    await manager.micRecovery.start(await navigator.mediaDevices.getUserMedia());
    const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
    const lookup = deferred();
    const constraints = deferred();
    manager.getAudioConstraints = async (forceDefault) => {
      if (device === "fallback" && !forceDefault) throw new Error("Device removed");
      lookup.resolve();
      return constraints.promise;
    };
    const recovery = manager.micRecovery.recover("devicechange");
    await lookup.promise;
    manager.cleanup();
    constraints.resolve({ audio: true });
    await recovery;
    assert.equal(open.mock.callCount(), 0);
  });
}
