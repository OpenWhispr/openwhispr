const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { deferred } = require("./harness/deferred");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// startStreamingRecording() reports recording as soon as frames flow, then
// stays pending on the provider connect. A test releases it with finishStart().
const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.sttConfig = { success: true };
    this.callbacks = {};
    this.state = {};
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
    return globalThis.__startRoute.streaming;
  }
  getStreamingProviderName() {
    return globalThis.__startRoute.provider;
  }
  getActiveStreamingProviderName() {
    return this.getStreamingProviderName();
  }
  isSttConfigStale() {
    return false;
  }
  prepareMicCapture() {}
  cancelPreparedMicCapture() {}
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
    return new Promise((resolve) => {
      this.finishStart = resolve;
      globalThis.__startOnStart?.(this);
    });
  }
  startRecording() {
    return new Promise((resolve) => {
      this.finishStart = resolve;
      globalThis.__startOnStart?.(this);
    });
  }
  stopStreamingCaptureDuringStart() {
    const isGptLive =
      globalThis.__startRoute.provider === "openai-realtime" &&
      globalThis.__startRoute.mode === "byok" &&
      globalThis.__startRoute.model === "gpt-live-transcribe";
    if (
      (globalThis.__startRoute.provider !== "assemblyai" && !isGptLive) ||
      !this.state.isRecording
    )
      return false;
    globalThis.__startEvents.push("mic-stopped");
    this.report({ isRecording: false, isProcessing: true, isStreaming: false });
    return true;
  }
  stopStreamingRecording() {
    this.report({ isRecording: false, isProcessing: false, isStreaming: false });
    return Promise.resolve(true);
  }
  cancelStreamingRecording() {
    this.report({ isRecording: false, isProcessing: true, isStreaming: false });
    return Promise.resolve(true);
  }
  // As the real one with no batch recording to stop.
  cancelRecording() {
    return false;
  }
}
`;

const FAKE_CUES_SOURCE = `
export const playStartCue = async () => {
  globalThis.__startEvents.push("start");
};
export const playStopCue = async () => {
  globalThis.__startEvents.push("stop");
};
export const resumeContextIfNeeded = async () => null;
`;

const RECORDING = { isRecording: true, isProcessing: false, isStreaming: true };
const IDLE = { isRecording: false, isProcessing: false, isStreaming: false };

const MANAGED_HOSTED_STT = { streaming: true, provider: "hosted-stt", mode: "openwhispr" };
const MANAGED_GEMINI = { streaming: true, provider: "gemini", mode: "openwhispr" };
const BYOK_GEMINI = {
  streaming: true,
  provider: "gemini",
  mode: "byok",
  model: "gemini-3.5-transcribe-live",
};
const SARVAM = { streaming: true, provider: "sarvam", mode: "byok" };
const BYOK_GPT_LIVE = {
  streaming: true,
  provider: "openai-realtime",
  mode: "byok",
  model: "gpt-live-transcribe",
};

async function mountHook(t, route = MANAGED_HOSTED_STT, options) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const noopDispose = () => () => {};
  let mediaSessionId;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        // Main grants the microphone, as it does when nothing else holds it.
        dictationLifecycleStateChanged: async () => true,
        pauseMediaPlayback: (sessionId) => {
          assert.ok(sessionId, "pause must identify the media session");
          assert.equal(mediaSessionId, undefined, "the previous session must end before pausing");
          mediaSessionId = sessionId;
          globalThis.__startEvents.push("pause");
        },
        resumeMediaPlayback: (sessionId, restore) => {
          assert.ok(sessionId, "resume must identify the media session");
          assert.equal(sessionId, mediaSessionId);
          assert.equal(restore, true);
          mediaSessionId = undefined;
          globalThis.__startEvents.push("resume");
        },
        registerCancelHotkey: () => globalThis.__startEvents.push("register"),
        unregisterCancelHotkey: () => globalThis.__startEvents.push("unregister"),
        updateDictationPreview: async (text) => {
          globalThis.__previewUpdates?.push(text);
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  globalThis.requestAnimationFrame = (callback) => {
    callback();
    return 1;
  };
  globalThis.__startEvents = [];
  globalThis.__startOnStart = null;
  globalThis.__startRoute = route;
  t.after(() => {
    delete globalThis.__startEvents;
    delete globalThis.__startOnStart;
    delete globalThis.__startRoute;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-start-effects-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/utils/dictationCues": FAKE_CUES_SOURCE,
    },
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    pauseMediaOnDictation: true,
    cloudTranscriptionMode: route.mode,
    ...(route.model ? { cloudTranscriptionModel: route.model } : {}),
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  const hook = { useSettingsStore, i18n };
  function Harness() {
    // A stable identity: the hook rebuilds its AudioManager when the toast changes.
    const [toast, setToast] = React.useState(() => () => {});
    hook.rebuildManager = () => setToast(() => () => {});
    hook.api = useAudioRecording(toast, options);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });
  return hook;
}

async function settle() {
  await React.act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  });
}

const STARTED = ["pause", "register", "start"];

for (const completed of [false, true]) {
  test(`demo waveform sampling is ${completed ? "off after setup" : "on during setup"}`, async (t) => {
    const levels = [];
    const hook = await mountHook(t, MANAGED_HOSTED_STT, {
      onDemoEvent(event) {
        if (event.status === "level") levels.push(event.level);
      },
    });
    localStorage.setItem("onboardingCompleted", String(completed));
    globalThis.__startOnStart = (manager) => {
      manager.getRecordingAudioLevel = () => 0.75;
      manager.report(RECORDING);
      manager.finishStart(true);
    };
    await React.act(async () => {
      await hook.api.startRecording();
    });
    assert.equal(levels[0], completed ? undefined : 0.75);
  });
}

for (const [name, route] of [
  ["managed Hosted STT", MANAGED_HOSTED_STT],
  ["managed Gemini Live", MANAGED_GEMINI],
  ["BYOK Gemini Live", BYOK_GEMINI],
  ["Sarvam", SARVAM],
  ["BYOK GPT-Live-Transcribe", BYOK_GPT_LIVE],
]) {
  test(`${name}: cue, media pause and Escape act when recording begins, not when the connect finishes`, async (t) => {
    const hook = await mountHook(t, route);
    let activeManager;
    globalThis.__startOnStart = (manager) => {
      activeManager = manager;
      manager.report(RECORDING);
      // Mic status reports repeat the recording state while the connect is pending.
      manager.report({ ...RECORDING, micCaptureStatus: "active" });
    };

    let started;
    await React.act(async () => {
      started = hook.api.startRecording();
      await new Promise((resolve) => setImmediate(resolve));
    });
    await settle();
    assert.deepEqual(globalThis.__startEvents, STARTED, "must not wait for the connect");

    await React.act(async () => {
      activeManager.finishStart(true);
      await started;
    });
    assert.deepEqual(globalThis.__startEvents, STARTED, "must act once");
  });
}

test("AssemblyAI cues once when capture begins while the provider is connecting", async (t) => {
  const hook = await mountHook(t, { streaming: true, provider: "assemblyai", mode: "byok" });
  let activeManager;
  globalThis.__startOnStart = (manager) => {
    activeManager = manager;
    manager.report(RECORDING);
    manager.report({ ...RECORDING, micCaptureStatus: "active" });
  };

  let started;
  await React.act(async () => {
    started = hook.api.startRecording();
    await new Promise((resolve) => setImmediate(resolve));
  });
  await settle();
  const eventsBeforeConnect = [...globalThis.__startEvents];

  await React.act(async () => {
    activeManager.finishStart(true);
    await started;
  });
  assert.deepEqual(eventsBeforeConnect, STARTED);
  assert.deepEqual(globalThis.__startEvents, STARTED);
});

test("AssemblyAI stops capture and releases the start effects before connecting", async (t) => {
  const hook = await mountHook(t, { streaming: true, provider: "assemblyai", mode: "byok" });
  let activeManager;
  globalThis.__startOnStart = (manager) => {
    activeManager = manager;
    manager.report(RECORDING);
  };

  let started;
  await React.act(async () => {
    started = hook.api.startRecording();
  });
  await settle();
  await React.act(async () => {
    await hook.api.stopRecording();
  });
  const beforeConnect = [...globalThis.__startEvents];
  await React.act(async () => {
    activeManager.report(IDLE);
    activeManager.finishStart(true);
    await started;
  });

  assert.equal(beforeConnect.includes("mic-stopped"), true);
  assert.equal(beforeConnect.includes("unregister"), true);
  assert.equal(beforeConnect.includes("resume"), true);
  assert.equal(beforeConnect.includes("stop"), true);
  assert.equal(globalThis.__startEvents.filter((event) => event === "stop").length, 1);
});

test("a dictation that a stop during the AssemblyAI connect finishes keeps its result pill", async (t) => {
  const pills = [];
  const hook = await mountHook(
    t,
    { streaming: true, provider: "assemblyai", mode: "byok" },
    {
      onDictationError: () => pills.push("pill"),
      dismissDictationError: () => pills.push("dismiss"),
    }
  );
  let activeManager;
  globalThis.__startOnStart = (manager) => {
    activeManager = manager;
    manager.report(RECORDING);
  };

  let started;
  await React.act(async () => {
    started = hook.api.startRecording();
  });
  await settle();
  await React.act(async () => {
    await hook.api.stopRecording();
  });
  // The start finalizes the stopped capture, with no speech, before it resolves.
  await React.act(async () => {
    await activeManager.callbacks.onTranscriptionComplete({ success: true, text: "" });
    activeManager.report(IDLE);
    activeManager.finishStart(true);
    await started;
  });

  assert.deepEqual(pills, ["dismiss", "pill"]);
});

test("a streaming start that falls back to batch cues once and stays paused with Escape held", async (t) => {
  const hook = await mountHook(t);
  globalThis.__startOnStart = (manager) => {
    manager.report(RECORDING);
    manager.report(IDLE);
    manager.report({ isRecording: true, isProcessing: false, isStreaming: false });
    manager.finishStart(true);
  };

  await React.act(async () => {
    await hook.api.startRecording();
  });
  assert.deepEqual(globalThis.__startEvents, [
    ...STARTED,
    "unregister",
    "resume",
    "pause",
    "register",
  ]);
});

test("a start that never begins recording touches nothing", async (t) => {
  const hook = await mountHook(t);
  globalThis.__startOnStart = (manager) => manager.finishStart(false);

  await React.act(async () => {
    await hook.api.startRecording();
  });
  assert.deepEqual(globalThis.__startEvents, []);
});

test("a connect that fails after recording began resumes media and releases Escape", async (t) => {
  const hook = await mountHook(t);
  globalThis.__startOnStart = (manager) => {
    manager.report(RECORDING);
    manager.report(IDLE);
    manager.finishStart(false);
  };

  await React.act(async () => {
    await hook.api.startRecording();
  });
  assert.deepEqual(globalThis.__startEvents, [...STARTED, "unregister", "resume"]);
});

test("a stop pressed before recording begins never pauses media or holds Escape", async (t) => {
  const hook = await mountHook(t);
  globalThis.__startOnStart = (manager) => {
    hook.api.stopRecording();
    manager.report(RECORDING);
    manager.finishStart(true);
  };

  await React.act(async () => {
    await hook.api.startRecording();
  });
  await settle();
  const events = globalThis.__startEvents;
  for (const unwanted of STARTED) assert.equal(events.includes(unwanted), false, unwanted);
  assert.equal(events.includes("stop"), true);
});

test("a stop during the connect resumes media and releases Escape", async (t) => {
  const hook = await mountHook(t);
  globalThis.__startOnStart = (manager) => {
    manager.report(RECORDING);
    hook.api.stopRecording();
    manager.finishStart(true);
  };

  await React.act(async () => {
    await hook.api.startRecording();
  });
  await settle();
  const events = globalThis.__startEvents;
  assert.deepEqual(events.slice(0, 3), STARTED);
  assert.equal(events.includes("stop"), true);
  assert.equal(events.filter((event) => event === "resume").length, 1);
  assert.ok(events.indexOf("unregister") < events.indexOf("resume"));
});

for (const [name, route] of [
  ["Sarvam", SARVAM],
  ["managed Gemini Live", MANAGED_GEMINI],
  ["BYOK Gemini Live", BYOK_GEMINI],
]) {
  test(`${name} push-to-talk release reaches capture before the handshake completes`, async (t) => {
    const hook = await mountHook(t, route);
    let released;
    globalThis.__startOnStart = (manager) => {
      manager.report({ ...RECORDING, isStreamingStartInProgress: true });
      void hook.api.stopRecording();
      released = !manager.getState().isRecording;
      manager.finishStart(true);
    };
    await React.act(async () => {
      await hook.api.startRecording();
    });
    assert.equal(released, true);
    assert.equal(globalThis.__startEvents.filter((event) => event === "stop").length, 1);
  });
}

test("Escape during the connect cancels, resumes media and releases the hotkey", async (t) => {
  const hook = await mountHook(t);
  let activeManager;
  globalThis.__startOnStart = (manager) => {
    activeManager = manager;
    manager.report(RECORDING);
  };

  let started;
  await React.act(async () => {
    started = hook.api.startRecording();
    await new Promise((resolve) => setImmediate(resolve));
  });
  await settle();
  await React.act(async () => {
    await hook.api.cancelRecording();
    activeManager.finishStart(false);
    await started;
  });
  const events = globalThis.__startEvents;
  assert.deepEqual(events.slice(0, 3), STARTED);
  assert.ok(events.indexOf("unregister") >= 0);
  assert.ok(events.indexOf("unregister") < events.indexOf("resume"));
  assert.equal(events.filter((event) => event === "resume").length, 1);
  assert.equal(events.filter((event) => event === "register").length, 1);
});

test("recording state outside a start, such as mic recovery, changes nothing", async (t) => {
  const hook = await mountHook(t);
  let activeManager;
  globalThis.__startOnStart = (manager) => {
    activeManager = manager;
    manager.report(RECORDING);
    manager.finishStart(true);
  };
  await React.act(async () => {
    await hook.api.startRecording();
  });
  globalThis.__startEvents.length = 0;

  await React.act(async () => {
    activeManager.report(RECORDING);
    activeManager.report(IDLE);
    activeManager.report(RECORDING);
  });
  assert.deepEqual(globalThis.__startEvents, ["unregister", "resume"]);
});

for (const [name, route] of [
  ["another streaming provider", { streaming: true, provider: "deepgram", mode: "openwhispr" }],
  ["Hosted STT with the user's own key", { streaming: true, provider: "hosted-stt", mode: "byok" }],
  ["batch recording", { streaming: false, provider: "deepgram", mode: "openwhispr" }],
]) {
  test(`${name} keeps acting when the start resolves`, async (t) => {
    const hook = await mountHook(t, route);
    let activeManager;
    globalThis.__startOnStart = (manager) => {
      activeManager = manager;
      manager.report({ ...RECORDING, isStreaming: route.streaming });
    };

    let started;
    await React.act(async () => {
      started = hook.api.startRecording();
      await new Promise((resolve) => setImmediate(resolve));
    });
    await settle();
    assert.deepEqual(globalThis.__startEvents, [], "must still wait for the start");

    await React.act(async () => {
      activeManager.finishStart(true);
      await started;
    });
    assert.deepEqual(globalThis.__startEvents, STARTED);
  });
}

for (const [name, route] of [
  ["batch", { streaming: false, mode: "openwhispr" }],
  ["streaming", MANAGED_GEMINI],
]) {
  test(`a UI language change preserves ${name} capture and its pending transcript`, async (t) => {
    const hook = await mountHook(t, route);
    hook.useSettingsStore.setState({ autoPasteEnabled: true });
    const saved = [];
    const pasted = [];
    let manager;
    globalThis.__startOnStart = (active) => {
      manager = active;
      active.report({ ...RECORDING, isStreaming: route.streaming });
      active.finishStart(true);
    };
    await React.act(async () => hook.api.startRecording());
    manager.saveTranscription = async (text) => {
      saved.push(text);
      return true;
    };
    manager.safePaste = async (text) => {
      pasted.push(text);
      return { pasted: true };
    };
    manager[route.streaming ? "stopStreamingRecording" : "stopRecording"] = () => {
      manager.report({ ...IDLE, isProcessing: true });
      return true;
    };

    await React.act(async () => hook.i18n.changeLanguage("fr"));
    assert.equal(hook.api.isRecording, true);
    assert.equal(hook.api.isStreaming, route.streaming);
    assert.deepEqual(globalThis.__startEvents, STARTED);

    await React.act(async () => hook.api.stopRecording());
    await React.act(async () => hook.i18n.changeLanguage("en"));
    assert.equal(hook.api.isProcessing, true);
    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete({ success: true, text: "Both halves" });
      manager.report(IDLE);
    });
    assert.deepEqual(saved, ["Both halves"]);
    assert.deepEqual(pasted, saved);
    assert.equal(hook.api.isProcessing, false);
  });
}

test("a manager rebuilt mid-recording releases Escape and media, and the next start acts again", async (t) => {
  const hook = await mountHook(t);
  globalThis.__startOnStart = (manager) => {
    manager.report(RECORDING);
    manager.finishStart(true);
  };
  await React.act(async () => {
    await hook.api.startRecording();
  });
  globalThis.__startEvents.length = 0;

  // cleanup() ends the recording without a report.
  await React.act(async () => hook.rebuildManager());
  assert.equal(hook.api.isRecording, false);
  assert.equal(hook.api.isStreaming, false);
  assert.deepEqual(globalThis.__startEvents, ["unregister", "resume"]);
  globalThis.__startEvents.length = 0;

  await React.act(async () => {
    await hook.api.toggleListening();
  });
  assert.deepEqual(globalThis.__startEvents, STARTED);
});

test("streaming commits update the live preview immediately when a turn finalizes", async (t) => {
  globalThis.__previewUpdates = [];
  t.after(() => {
    delete globalThis.__previewUpdates;
  });
  const hook = await mountHook(t, MANAGED_GEMINI);
  hook.useSettingsStore.setState({
    showTranscriptionPreview: true,
    cloudTranscriptionMode: "openwhispr",
  });

  let activeManager;
  globalThis.__startOnStart = (manager) => {
    activeManager = manager;
    manager.streamingSupportsLivePartials = true;
    manager.report(RECORDING);
    manager.finishStart(true);
  };
  await React.act(async () => {
    await hook.api.startRecording();
  });
  await React.act(async () => {
    activeManager.streamingFinalText = "First turn settled.";
    activeManager.callbacks.onStreamingCommit?.("First turn settled.");
  });
  assert.deepEqual(globalThis.__previewUpdates, ["First turn settled."]);
});

for (const mode of ["direct", "deferred"]) {
  test(`a rebuilt manager waits for a ${mode} stop before accepting a new dictation`, async (t) => {
    const hook = await mountHook(t, MANAGED_GEMINI);
    let activeManager;
    globalThis.__startOnStart = (manager) => {
      activeManager = manager;
      manager.report(RECORDING);
      manager.finishStart(true);
    };
    await React.act(async () => hook.api.toggleListening());
    const first = activeManager;
    const finished = deferred();
    let stopping;
    await React.act(async () => {
      if (mode === "direct") {
        first.stopStreamingRecording = () => finished.promise;
        stopping = hook.api.stopRecording();
      } else {
        // A release during connection is finalized by the manager after start returns.
        first._streamingStopPromise = finished.promise;
        stopping = finished.promise;
      }
      first.report({ ...IDLE, isProcessing: true });
      hook.rebuildManager();
    });

    assert.equal(hook.api.isStopping, true);
    await React.act(async () => {
      assert.equal(await hook.api.startRecording(), false);
    });
    assert.equal(activeManager, first);
    await React.act(async () => {
      finished.resolve(true);
      await stopping;
    });
    assert.equal(hook.api.isStopping, false);
    await React.act(async () => hook.api.toggleListening());
    assert.notEqual(activeManager, first);
    assert.equal(hook.api.isRecording, true);
    await React.act(async () => hook.api.toggleListening());
    assert.equal(hook.api.isRecording, false);
  });
}
