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

test("warmup and recording share one worklet load, with retry after a failed load", async (t) => {
  const { create } = await load(t);
  const manager = create();
  const context = await manager.getOrCreateAudioContext();
  const pending = deferred();
  const add = t.mock.method(context.audioWorklet, "addModule", () => pending.promise);
  const one = manager._loadStreamingWorklet(context);
  const two = manager._loadStreamingWorklet(context);
  assert.equal(add.mock.callCount(), 1);
  pending.reject(new Error("module unavailable"));
  await Promise.all([assert.rejects(one), assert.rejects(two)]);
  assert.equal(manager.workletModuleLoaded, false);
  add.mock.mockImplementation(async () => {});
  await manager._loadStreamingWorklet(context);
  assert.equal(add.mock.callCount(), 2);
  assert.equal(manager.workletModuleLoaded, true);
  manager.cleanup();
});

test("a late worklet load cannot mark a replacement context as ready", async (t) => {
  const { create } = await load(t);
  const manager = create();
  const first = await manager.getOrCreateAudioContext();
  const pending = deferred();
  first.audioWorklet.addModule = () => pending.promise;
  const loading = manager._loadStreamingWorklet(first);
  manager._discardPersistentAudioContext();
  const replacement = await manager.getOrCreateAudioContext();
  pending.resolve();
  await loading;
  assert.equal(manager.workletModuleLoaded, false);
  await manager._loadStreamingWorklet(replacement);
  assert.equal(manager.workletModuleLoaded, true);
  manager.cleanup();
});

async function setupStreamingPreRoll(t, warm = true) {
  let manager;
  t.after(() => manager?.cleanup());
  const { create, api } = await load(t);
  manager = create();
  delete manager.startStreamingFallbackRecorder;
  const previous = globalThis.MediaRecorder;
  globalThis.MediaRecorder = class {
    state = "inactive";
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.onstop?.();
    }
  };
  t.after(() => {
    if (previous) globalThis.MediaRecorder = previous;
    else delete globalThis.MediaRecorder;
  });
  if (warm) assert.equal(await manager.warmupStreamingConnection({ warmMic: false }), true);
  const sent = [];
  api.geminiStreamingSend = (frame) => sent.push(frame);
  return { manager, api, sent };
}

test("a warm streaming start keeps the first words and matching fallback without a second mic open", async (t) => {
  const { manager, api, sent } = await setupStreamingPreRoll(t);
  const open = t.mock.method(navigator.mediaDevices, "getUserMedia");
  const connecting = deferred();
  const connected = deferred();
  api.geminiStreamingStart = () => {
    connecting.resolve();
    return connected.promise;
  };
  const prepared = await manager.prepareMicCapture();
  const { processor } = prepared.streaming;
  const first = new Int16Array(800).fill(1).buffer;
  const second = new Int16Array(800).fill(2).buffer;
  processor.port.onmessage({ data: first });
  const webm = new Blob(["opening"]);
  prepared.recorder.ondataavailable({ data: webm });
  assert.deepEqual(sent, []);
  const starting = manager.startStreamingRecording();
  await connecting.promise;
  assert.equal(manager.streamingProcessor, processor);
  assert.equal(manager.streamingFallbackRecorder, prepared.recorder);
  assert.deepEqual(manager.streamingFallbackChunks, [webm]);
  assert.equal(manager.recordingStartTime, prepared.startedAt);
  processor.port.onmessage({ data: second });
  assert.deepEqual(sent, []);
  connected.resolve({ success: true });
  assert.equal(await starting, true);
  assert.deepEqual(sent, [first, second]);
  assert.equal(open.mock.callCount(), 1);
});

for (const reason of ["cancelled", "expired", "changed model", "overflow"]) {
  test(`streaming pre-roll drops PCM and fallback together (${reason})`, async (t) => {
    const { manager, sent } = await setupStreamingPreRoll(t);
    const prepared = await manager.prepareMicCapture();
    const { processor, frames } = prepared.streaming;
    const recorder = prepared.recorder;
    const frame = new Int16Array(800).buffer;
    processor.port.onmessage({ data: frame });
    recorder.ondataavailable({ data: new Blob(["opening"]) });
    if (reason === "cancelled") manager.cancelPreparedMicCapture();
    if (reason === "expired") prepared.startedAt -= 2001;
    if (reason === "changed model")
      globalThis.__workletUrlSettings.cloudTranscriptionModel = "other";
    if (reason === "overflow") {
      for (let i = 0; i < 40; i++) processor.port.onmessage({ data: frame });
    }
    if (reason !== "cancelled") {
      assert.equal(await manager.startStreamingRecording(), true);
      assert.notEqual(manager.streamingProcessor, processor);
      assert.notEqual(manager.streamingFallbackRecorder, recorder);
    }
    assert.equal(processor.port.onmessage, null);
    assert.equal(recorder.state, "inactive");
    assert.deepEqual(prepared.chunks, []);
    assert.deepEqual(frames, []);
    assert.deepEqual(sent, []);
  });
}

test("streaming preparation cannot create an AudioContext or buffer an ungated provider", async (t) => {
  const { manager } = await setupStreamingPreRoll(t, false);
  const cold = await manager.prepareMicCapture();
  assert.equal(cold.recorder, null);
  assert.equal(manager.persistentAudioContext, null);
  manager.cancelPreparedMicCapture();
  await manager.warmupStreamingConnection({ warmMic: false });
  manager.getStreamingProviderName = () => "deepgram";
  const ungated = await manager.prepareMicCapture();
  assert.equal(ungated.recorder, null);
  assert.equal(ungated.streaming, undefined);
});
