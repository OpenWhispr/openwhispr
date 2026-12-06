const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.sttConfig = { success: true };
    this.callbacks = {};
    this.state = { isRecording: false, isProcessing: false, isStreaming: false };
    globalThis.__mediaDelayManager = this;
  }
  getState() {
    return this.state;
  }
  setCallbacks(callbacks) {
    this.callbacks = callbacks;
  }
  setVoiceAgentRequested(value) {
    this.voiceAgentRequested = value;
  }
  setAssistantSelectionContext() {}
  setTranslationRequested(value) {
    this.translationRequested = value;
  }
  shouldUseStreaming() {
    return globalThis.__mediaDelayRoute.streaming;
  }
  getStreamingProviderName() {
    return globalThis.__mediaDelayRoute.provider;
  }
  getActiveStreamingProviderName() {
    return this.getStreamingProviderName();
  }
  isSttConfigStale() {
    return false;
  }
  prepareMicCapture() {
    globalThis.__mediaDelayEvents.push("prepareMic");
  }
  cancelPreparedMicCapture() {
    globalThis.__mediaDelayEvents.push("cancelPreparedMic");
  }
  cleanup() {}
  warmupStreamingConnection() {}
  getRecordingAudioLevel() {
    return null;
  }
  report(state) {
    this.state = state;
    this.callbacks.onStateChange?.(state);
  }
  startStreamingRecording() {
    globalThis.__mediaDelayEvents.push("startStreamingRecording");
    return new Promise((resolve) => {
      this.finishStart = resolve;
      globalThis.__mediaDelayOnStart?.(this);
    });
  }
  startRecording() {
    globalThis.__mediaDelayEvents.push("startRecording");
    return new Promise((resolve) => {
      this.finishStart = resolve;
      globalThis.__mediaDelayOnStart?.(this);
    });
  }
  stopStreamingRecording() {
    this.report({ isRecording: false, isProcessing: false, isStreaming: false });
    return Promise.resolve(true);
  }
  stopRecording() {
    this.report({ isRecording: false, isProcessing: false, isStreaming: false });
    return true;
  }
  cancelStreamingRecording() {
    this.report({ isRecording: false, isProcessing: false, isStreaming: false });
    return Promise.resolve(true);
  }
  cancelRecording() {
    this.report({ isRecording: false, isProcessing: false, isStreaming: false });
    return true;
  }
}
`;

const FAKE_CUES_SOURCE = `
export const playStartCue = async () => {
  globalThis.__mediaDelayEvents.push("startCue");
};
export const playStopCue = async () => {
  globalThis.__mediaDelayEvents.push("stopCue");
};
export const resumeContextIfNeeded = async () => null;
`;

const BATCH_ROUTE = { streaming: false, provider: null, mode: "local" };
const MANAGED_ORUKEET_ROUTE = { streaming: true, provider: "orukeet", mode: "openwhispr" };
const RECORDING_BATCH = { isRecording: true, isProcessing: false, isStreaming: false };
const RECORDING_STREAM = { isRecording: true, isProcessing: false, isStreaming: true };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await React.act(async () => {
    for (let i = 0; i < 15; i++) await new Promise((resolve) => setImmediate(resolve));
  });
}

async function mountHook(t, { route = BATCH_ROUTE, settings = {}, pauseMediaPlayback } = {}) {
  let root = null;
  let unmounted = false;
  const unmount = async () => {
    if (root && !unmounted) {
      unmounted = true;
      await React.act(async () => root.unmount());
    }
  };
  t.after(unmount);

  const storageListeners = new Set();
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      addEventListener(type, listener) {
        if (type === "storage") storageListeners.add(listener);
      },
      removeEventListener(type, listener) {
        if (type === "storage") storageListeners.delete(listener);
      },
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        dictationLifecycleStateChanged: async () => true,
        captureDictationTarget: async () => {},
        setDictionary: async () => ({ success: true }),
        pauseMediaPlayback:
          pauseMediaPlayback ??
          (async () => {
            globalThis.__mediaDelayEvents.push("pause");
            return true;
          }),
        resumeMediaPlayback: async () => {
          globalThis.__mediaDelayEvents.push("resume");
          return true;
        },
        registerCancelHotkey: () => globalThis.__mediaDelayEvents.push("register"),
        unregisterCancelHotkey: () => globalThis.__mediaDelayEvents.push("unregister"),
      },
    },
  });
  const container = installHookDom(t);
  globalThis.requestAnimationFrame = (callback) => {
    callback();
    return 1;
  };
  globalThis.__mediaDelayEvents = [];
  globalThis.__mediaDelayOnStart = null;
  globalThis.__mediaDelayRoute = route;
  globalThis.__mediaDelayManager = null;
  t.after(() => {
    delete globalThis.__mediaDelayEvents;
    delete globalThis.__mediaDelayOnStart;
    delete globalThis.__mediaDelayRoute;
    delete globalThis.__mediaDelayManager;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-media-delays-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/utils/dictationCues": FAKE_CUES_SOURCE,
    },
  });
  const settingsModule = await vite.ssrLoadModule("/stores/settingsStore.ts");
  settingsModule.useSettingsStore.setState({
    pauseMediaOnDictation: true,
    pauseMediaStartDelayMs: 0,
    pauseMediaResumeDelayMs: 0,
    cloudTranscriptionMode: route.mode,
    ...settings,
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  const hook = {
    unmount,
    settingsModule,
    dispatchStorageEvent: (key, newValue) => {
      for (const listener of storageListeners) {
        listener({ key, newValue, storageArea: localStorage });
      }
    },
  };
  function Harness() {
    const [toast] = React.useState(() => () => {});
    hook.api = useAudioRecording(toast);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });
  return hook;
}

test("settingsStore defaults, clamps, persists, and syncs pause media delay settings", async (t) => {
  const hook = await mountHook(t, { settings: {} });
  const {
    useSettingsStore,
    clampPauseMediaDelayMs,
    PAUSE_MEDIA_START_DELAY_LIMITS,
    PAUSE_MEDIA_RESUME_DELAY_LIMITS,
  } = hook.settingsModule;

  assert.equal(useSettingsStore.getState().pauseMediaStartDelayMs, 0);
  assert.equal(useSettingsStore.getState().pauseMediaResumeDelayMs, 0);

  assert.equal(clampPauseMediaDelayMs(-50, PAUSE_MEDIA_START_DELAY_LIMITS), 0);
  assert.equal(clampPauseMediaDelayMs(9999, PAUSE_MEDIA_START_DELAY_LIMITS), 3000);
  assert.equal(clampPauseMediaDelayMs(249.6, PAUSE_MEDIA_START_DELAY_LIMITS), 250);
  assert.equal(clampPauseMediaDelayMs(Number.NaN, PAUSE_MEDIA_START_DELAY_LIMITS), 0);
  assert.equal(clampPauseMediaDelayMs("", PAUSE_MEDIA_START_DELAY_LIMITS), 0);
  assert.equal(clampPauseMediaDelayMs(9999, PAUSE_MEDIA_RESUME_DELAY_LIMITS), 5000);

  useSettingsStore.getState().setPauseMediaStartDelayMs(350);
  useSettingsStore.getState().setPauseMediaResumeDelayMs(600);
  assert.equal(useSettingsStore.getState().pauseMediaStartDelayMs, 350);
  assert.equal(useSettingsStore.getState().pauseMediaResumeDelayMs, 600);
  assert.equal(localStorage.getItem("pauseMediaStartDelayMs"), "350");
  assert.equal(localStorage.getItem("pauseMediaResumeDelayMs"), "600");

  useSettingsStore.getState().setPauseMediaStartDelayMs(9000);
  useSettingsStore.getState().setPauseMediaResumeDelayMs(-100);
  assert.equal(useSettingsStore.getState().pauseMediaStartDelayMs, 3000);
  assert.equal(useSettingsStore.getState().pauseMediaResumeDelayMs, 0);

  // Cross-window storage sync clamps values using the same bounds.
  await hook.settingsModule.initializeSettings();
  useSettingsStore.getState().setPauseMediaStartDelayMs(0);
  hook.dispatchStorageEvent("pauseMediaStartDelayMs", "4500");
  assert.equal(useSettingsStore.getState().pauseMediaStartDelayMs, 3000);

  hook.dispatchStorageEvent("pauseMediaResumeDelayMs", "750");
  assert.equal(useSettingsStore.getState().pauseMediaResumeDelayMs, 750);
});

test("start delay > 0 with media playing pauses before recording, waits delay, and does not double-pause", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: { pauseMediaOnDictation: true, pauseMediaStartDelayMs: 90 },
  });
  globalThis.__mediaDelayOnStart = (manager) => {
    manager.report(RECORDING_BATCH);
    manager.finishStart(true);
  };

  const startedAt = Date.now();
  let startPromise;
  await React.act(async () => {
    startPromise = hook.api.startRecording();
  });
  await flushMicrotasks();

  // Immediately after pause: pill is still preparing, media paused, recording not started yet.
  assert.equal(hook.api.isPreparing, true);
  assert.equal(hook.api.isRecording, false);
  assert.equal(globalThis.__mediaDelayEvents.includes("pause"), true);
  assert.equal(globalThis.__mediaDelayEvents.includes("startRecording"), false);
  assert.equal(globalThis.__mediaDelayEvents.includes("startCue"), false);

  await React.act(async () => {
    const result = await startPromise;
    assert.equal(result, true);
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 70, `expected start delay to elapse, got ${elapsed}ms`);

  const events = globalThis.__mediaDelayEvents;
  assert.equal(events.filter((e) => e === "pause").length, 1, "must not double-pause");
  assert.ok(
    events.indexOf("pause") < events.indexOf("prepareMic"),
    "must pause media before preparing mic pre-roll"
  );
  assert.ok(
    events.indexOf("pause") < events.indexOf("startRecording"),
    "must pause media before starting recording"
  );
  assert.ok(
    events.indexOf("startRecording") < events.indexOf("startCue"),
    "start cue must play after recording starts"
  );
  assert.equal(events.includes("register"), true);
});

test("start delay > 0 on managed Orukeet streaming does not double-pause in onStateChange", async (t) => {
  const hook = await mountHook(t, {
    route: MANAGED_ORUKEET_ROUTE,
    settings: { pauseMediaOnDictation: true, pauseMediaStartDelayMs: 70 },
  });
  globalThis.__mediaDelayOnStart = (manager) => {
    manager.report(RECORDING_STREAM);
    manager.finishStart(true);
  };

  await React.act(async () => {
    const result = await hook.api.startRecording();
    assert.equal(result, true);
  });

  const events = globalThis.__mediaDelayEvents;
  assert.equal(events.filter((e) => e === "pause").length, 1, "must not double-pause on report");
  assert.ok(events.indexOf("pause") < events.indexOf("startStreamingRecording"));
  assert.ok(events.indexOf("startStreamingRecording") < events.indexOf("register"));
  assert.ok(events.indexOf("startStreamingRecording") < events.indexOf("startCue"));
});

test("start delay > 0 with no media playing skips the delay and starts immediately", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: { pauseMediaOnDictation: true, pauseMediaStartDelayMs: 2500 },
    pauseMediaPlayback: async () => {
      globalThis.__mediaDelayEvents.push("pause");
      return false;
    },
  });
  globalThis.__mediaDelayOnStart = (manager) => {
    manager.report(RECORDING_BATCH);
    manager.finishStart(true);
  };

  const startedAt = Date.now();
  await React.act(async () => {
    const result = await hook.api.startRecording();
    assert.equal(result, true);
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 500, `expected zero-latency skip when nothing is playing, got ${elapsed}ms`);
  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "pause").length,
    1,
    "must not re-check pause after recording starts"
  );
  assert.equal(globalThis.__mediaDelayEvents.includes("startRecording"), true);
  assert.equal(globalThis.__mediaDelayEvents.includes("startCue"), true);
});

test("stopping during start delay aborts immediately, never starts recording, and resumes media", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 2500,
      pauseMediaResumeDelayMs: 2500,
    },
  });
  globalThis.__mediaDelayOnStart = (manager) => {
    manager.report(RECORDING_BATCH);
    manager.finishStart(true);
  };

  const startedAt = Date.now();
  let startPromise;
  await React.act(async () => {
    startPromise = hook.api.startRecording();
  });
  await flushMicrotasks();
  assert.equal(globalThis.__mediaDelayEvents.includes("pause"), true);
  assert.equal(globalThis.__mediaDelayEvents.includes("startRecording"), false);

  await React.act(async () => {
    await hook.api.stopRecording();
    const result = await startPromise;
    assert.equal(result, false);
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 500, `expected immediate abort during start delay, got ${elapsed}ms`);
  assert.equal(globalThis.__mediaDelayEvents.includes("startRecording"), false);
  assert.equal(globalThis.__mediaDelayEvents.includes("startCue"), false);
  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
    1,
    "must resume media immediately without waiting for resume delay"
  );
  assert.equal(hook.api.isPreparing, false);
  assert.equal(hook.api.isStopping, false);
});

test("cancelling during start delay aborts immediately and resumes media once", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 2500,
      pauseMediaResumeDelayMs: 2500,
    },
  });

  const startedAt = Date.now();
  let startPromise;
  await React.act(async () => {
    startPromise = hook.api.startRecording();
  });
  await flushMicrotasks();

  await React.act(async () => {
    await hook.api.cancelRecording();
    const result = await startPromise;
    assert.equal(result, false);
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 500, `expected immediate cancel during start delay, got ${elapsed}ms`);
  assert.equal(globalThis.__mediaDelayEvents.includes("startRecording"), false);
  assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "resume").length, 1);
});

test("stopping while pauseMediaPlayback IPC is in flight aborts cleanly and resumes media", async (t) => {
  const pauseGate = deferred();
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 2500,
      pauseMediaResumeDelayMs: 2500,
    },
    pauseMediaPlayback: async () => {
      globalThis.__mediaDelayEvents.push("pause");
      return pauseGate.promise;
    },
  });

  let startPromise;
  await React.act(async () => {
    startPromise = hook.api.startRecording();
  });
  await flushMicrotasks();
  assert.deepEqual(globalThis.__mediaDelayEvents, ["pause"]);

  await React.act(async () => {
    await hook.api.stopRecording();
    pauseGate.resolve(true);
    const result = await startPromise;
    assert.equal(result, false);
  });

  assert.equal(globalThis.__mediaDelayEvents.includes("startRecording"), false);
  assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "resume").length, 1);
});

test("recording start failure after pre-start pause rolls back and resumes media immediately", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 60,
      pauseMediaResumeDelayMs: 2500,
    },
  });
  globalThis.__mediaDelayOnStart = (manager) => {
    manager.finishStart(false);
  };

  await React.act(async () => {
    const result = await hook.api.startRecording();
    assert.equal(result, false);
  });

  assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "pause").length, 1);
  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
    1,
    "failed start must roll back pre-start pause immediately"
  );
});

test("resume delay > 0 delays resumeMediaPlayback on stop and is not bypassed by onNoAudio", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 0,
      pauseMediaResumeDelayMs: 120,
    },
  });
  globalThis.__mediaDelayOnStart = (manager) => {
    manager.report(RECORDING_BATCH);
    manager.finishStart(true);
  };

  await React.act(async () => {
    assert.equal(await hook.api.startRecording(), true);
  });
  assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "pause").length, 1);

  await React.act(async () => {
    await hook.api.stopRecording();
    // onNoAudio arrives right after stop; it must not bypass the pending resume timer.
    globalThis.__mediaDelayManager.callbacks.onNoAudio?.();
  });

  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
    0,
    "must not resume immediately on stop"
  );

  await React.act(async () => {
    await sleep(160);
  });

  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
    1,
    "must resume once after resume delay"
  );
});

for (const startDelayMs of [0, 2500]) {
  test(`rapid back-to-back dictation during pending resume delay (startDelayMs=${startDelayMs}) cancels resume, avoids re-pausing, skips start delay, and resumes after dictation #2`, async (t) => {
    const hook = await mountHook(t, {
      route: BATCH_ROUTE,
      settings: {
        pauseMediaOnDictation: true,
        pauseMediaStartDelayMs: startDelayMs,
        pauseMediaResumeDelayMs: 150,
      },
    });
    // Use a short initial delay for dictation #1 when testing startDelayMs > 0 so the test stays fast,
    // then raise startDelayMs to 2500ms before dictation #2 to prove dictation #2 skips the start delay.
    if (startDelayMs > 0) {
      hook.settingsModule.useSettingsStore.setState({ pauseMediaStartDelayMs: 40 });
    }
    globalThis.__mediaDelayOnStart = (manager) => {
      manager.report(RECORDING_BATCH);
      manager.finishStart(true);
    };

    // Dictation #1: start & stop -> starts 150ms resume timer.
    await React.act(async () => {
      assert.equal(await hook.api.startRecording(), true);
    });
    await React.act(async () => {
      await hook.api.stopRecording();
    });
    assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "pause").length, 1);
    assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "resume").length, 0);

    // Raise start delay before dictation #2 to verify it is skipped while media is held paused.
    if (startDelayMs > 0) {
      hook.settingsModule.useSettingsStore.setState({ pauseMediaStartDelayMs: startDelayMs });
    }

    // Dictation #2 starts at ~30ms (during dictation #1's 150ms resume delay).
    await sleep(30);
    const secondStartAt = Date.now();
    await React.act(async () => {
      assert.equal(await hook.api.startRecording(), true);
    });
    const secondStartElapsed = Date.now() - secondStartAt;

    assert.ok(
      secondStartElapsed < 500,
      `dictation #2 must skip start delay while media is held paused, got ${secondStartElapsed}ms`
    );
    assert.equal(
      globalThis.__mediaDelayEvents.filter((e) => e === "pause").length,
      1,
      "dictation #2 must NOT re-call pauseMediaPlayback (would reset MediaPlayer._didPause)"
    );
    assert.equal(
      globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
      0,
      "dictation #1 resume timer must have been cancelled"
    );

    // Wait past dictation #1's original resume deadline while dictation #2 is still recording.
    await React.act(async () => {
      await sleep(170);
    });
    assert.equal(
      globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
      0,
      "media must remain paused throughout dictation #2"
    );

    // Stop dictation #2 -> schedules fresh resume delay -> resumes once.
    await React.act(async () => {
      await hook.api.stopRecording();
    });
    assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "resume").length, 0);

    await React.act(async () => {
      await sleep(190);
    });
    assert.equal(
      globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
      1,
      "media paused by dictation #1 must resume after dictation #2 ends"
    );
  });
}

test("failed back-to-back dictation during pending resume delay rolls back and resumes media", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 0,
      pauseMediaResumeDelayMs: 300,
    },
  });
  let shouldSucceed = true;
  globalThis.__mediaDelayOnStart = (manager) => {
    if (shouldSucceed) {
      manager.report(RECORDING_BATCH);
      manager.finishStart(true);
    } else {
      manager.finishStart(false);
    }
  };

  await React.act(async () => {
    assert.equal(await hook.api.startRecording(), true);
  });
  await React.act(async () => {
    await hook.api.stopRecording();
  });
  assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "resume").length, 0);

  // Dictation #2 cancels the pending resume timer, then fails to start.
  shouldSucceed = false;
  await React.act(async () => {
    assert.equal(await hook.api.startRecording(), false);
  });

  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
    1,
    "must resume media immediately when takeover dictation fails to start"
  );
});

test("unmounting while resume timer is pending flushes resumeMediaPlayback immediately once", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 0,
      pauseMediaResumeDelayMs: 120,
    },
  });
  globalThis.__mediaDelayOnStart = (manager) => {
    manager.report(RECORDING_BATCH);
    manager.finishStart(true);
  };

  await React.act(async () => {
    assert.equal(await hook.api.startRecording(), true);
  });
  await React.act(async () => {
    await hook.api.stopRecording();
  });
  assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "resume").length, 0);

  await hook.unmount();
  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
    1,
    "unmount must flush pending resume immediately"
  );

  await sleep(160);
  assert.equal(
    globalThis.__mediaDelayEvents.filter((e) => e === "resume").length,
    1,
    "cleared resume timer must not fire a second time after unmount"
  );
});

test("unmounting during start delay aborts delay, never starts recording, and resumes media once", async (t) => {
  const hook = await mountHook(t, {
    route: BATCH_ROUTE,
    settings: {
      pauseMediaOnDictation: true,
      pauseMediaStartDelayMs: 2500,
      pauseMediaResumeDelayMs: 2500,
    },
  });

  let startPromise;
  await React.act(async () => {
    startPromise = hook.api.startRecording();
  });
  await flushMicrotasks();
  assert.equal(globalThis.__mediaDelayEvents.includes("pause"), true);

  const unmountAt = Date.now();
  await hook.unmount();
  const result = await startPromise;
  const elapsed = Date.now() - unmountAt;

  assert.equal(result, false);
  assert.ok(elapsed < 500, `unmount must abort start delay immediately, got ${elapsed}ms`);
  assert.equal(globalThis.__mediaDelayEvents.includes("startRecording"), false);
  assert.equal(globalThis.__mediaDelayEvents.filter((e) => e === "resume").length, 1);
});
