const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
globalThis.React = React;
const { act } = require("react");
const { Window: HappyWindow } = require("happy-dom");

const {
  float32FramesToPcm16Base64,
  pcm16Base64ToFloat32,
} = require("../../src/services/voice/desktopLiveCallAdapter.ts");

function installHappyDomAndWebAudio(t) {
  const happyWindow = new HappyWindow({ url: "http://localhost:5174/?agent=true" });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    SVGElement: globalThis.SVGElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    PointerEvent: globalThis.PointerEvent,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  const audioStats = {
    createdContexts: 0,
    closedContexts: 0,
    createdInteractiveContexts: 0,
    closedInteractiveContexts: 0,
    startedSources: 0,
    stoppedSources: 0,
    workletPorts: [],
    getUserMediaGate: null,
  };

  class FakeAudioContext {
    constructor(options = {}) {
      const { sampleRate = 24000, latencyHint } = options;
      this.sampleRate = sampleRate;
      this.interactive = latencyHint === "interactive";
      this.state = "running";
      this.currentTime = 0;
      this.destination = {};
      this.closed = false;
      this.audioWorklet = {
        addModule: async () => {},
      };
      audioStats.createdContexts += 1;
      if (this.interactive) audioStats.createdInteractiveContexts += 1;
    }
    resume() {
      this.state = "running";
      return Promise.resolve();
    }
    suspend() {
      this.state = "suspended";
      return Promise.resolve();
    }
    close() {
      if (!this.closed) {
        this.closed = true;
        audioStats.closedContexts += 1;
        if (this.interactive) audioStats.closedInteractiveContexts += 1;
      }
      this.state = "closed";
      return Promise.resolve();
    }
    createAnalyser() {
      return {
        fftSize: 1024,
        frequencyBinCount: 512,
        connect() {},
        getFloatTimeDomainData(buf) {
          buf.fill(0);
        },
      };
    }
    createBuffer(_channels, length, rate) {
      const channel = new Float32Array(length);
      return {
        length,
        sampleRate: rate,
        duration: length / rate,
        copyToChannel(src) {
          channel.set(src);
        },
      };
    }
    createBufferSource() {
      return {
        buffer: null,
        onended: null,
        connect() {},
        start() {
          audioStats.startedSources += 1;
        },
        stop() {
          audioStats.stoppedSources += 1;
        },
      };
    }
    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {},
      };
    }
  }

  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null };
      audioStats.workletPorts.push(this.port);
    }
    disconnect() {}
  }

  globalThis.window = happyWindow;
  globalThis.document = happyWindow.document;
  Object.defineProperty(globalThis, "navigator", {
    value: happyWindow.navigator,
    configurable: true,
    writable: true,
  });
  happyWindow.navigator.mediaDevices = {
    enumerateDevices: async () => [
      { kind: "audioinput", deviceId: "default", label: "Built-in Mic" },
    ],
    getUserMedia: async () => {
      if (audioStats.getUserMediaGate) {
        await audioStats.getUserMediaGate;
      }
      const track = {
        stop() {},
        addEventListener() {},
        removeEventListener() {},
      };
      return {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      };
    },
  };
  globalThis.Element = happyWindow.Element;
  globalThis.HTMLElement = happyWindow.HTMLElement;
  globalThis.SVGElement = happyWindow.SVGElement;
  globalThis.Node = happyWindow.Node;
  globalThis.Event = happyWindow.Event;
  globalThis.CustomEvent = happyWindow.CustomEvent;
  globalThis.MouseEvent = happyWindow.MouseEvent;
  globalThis.KeyboardEvent = happyWindow.KeyboardEvent;
  globalThis.PointerEvent = happyWindow.PointerEvent;
  globalThis.MutationObserver = happyWindow.MutationObserver;
  globalThis.getComputedStyle = happyWindow.getComputedStyle.bind(happyWindow);
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.AudioContext = FakeAudioContext;
  happyWindow.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  happyWindow.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  t.after(() => {
    happyWindow.close();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    Object.defineProperty(globalThis, "navigator", {
      value: prev.navigator,
      configurable: true,
      writable: true,
    });
    globalThis.Element = prev.Element;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.SVGElement = prev.SVGElement;
    globalThis.Node = prev.Node;
    globalThis.Event = prev.Event;
    globalThis.CustomEvent = prev.CustomEvent;
    globalThis.MouseEvent = prev.MouseEvent;
    globalThis.KeyboardEvent = prev.KeyboardEvent;
    globalThis.PointerEvent = prev.PointerEvent;
    globalThis.MutationObserver = prev.MutationObserver;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.AudioContext = prev.AudioContext;
    globalThis.AudioWorkletNode = prev.AudioWorkletNode;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  });

  return { happyWindow, audioStats };
}

test("useVoiceCall streams batched live multimodal PCM, handles barge-in, falls back to local voiceConversation, and closes PcmPlayer on stale start", async (t) => {
  let latestHook = null;
  let root = null;
  t.after(async () => {
    if (root) {
      act(() => root.unmount());
      await new Promise((r) => setTimeout(r, 15));
    }
  });
  const { happyWindow, audioStats } = installHappyDomAndWebAudio(t);
  const { createRoot } = require("react-dom/client");
  const { useVoiceCall } = require("../../src/components/agent/useVoiceCall.ts");

  const sentLiveChunks = [];
  const stoppedSessions = [];
  const liveListeners = new Set();
  const ended = [];
  let replyDroppedCount = 0;
  let liveSessionResult = { ok: true, sessionId: 41, connected: true, mode: "control" };
  let localVoiceStarted = 0;

  happyWindow.electronAPI = {
    agentWindowSetVoiceState: async () => true,
    voiceConversation: {
      isHarness: async () => false,
      onEvent: () => () => {},
      getReadiness: async () => ({ ready: true }),
      start: async () => {
        localVoiceStarted += 1;
        return { sessionId: 77, sampleRate: 44100 };
      },
      prepareSpeech: async () => {},
      keepModelWarm: async () => {},
      stop: async () => {},
    },
    desktopAgent: {
      startLiveSession: async () => liveSessionResult,
      stopLiveSession: async ({ sessionId }) => {
        stoppedSessions.push(sessionId);
        return { ok: true };
      },
      sendLiveAudio: async (payload) => {
        sentLiveChunks.push(payload);
        return { ok: true, rotationDue: false };
      },
      onLiveEvent: (cb) => {
        liveListeners.add(cb);
        return () => liveListeners.delete(cb);
      },
    },
  };

  function Harness() {
    latestHook = useVoiceCall({
      answersCard: () => false,
      onSpeechStart: () => {},
      onUserTurn: () => {},
      onReplyDropped: () => {
        replyDroppedCount += 1;
      },
      onEnded: (reason) => ended.push(reason),
      onTranscriptionFailed: () => {},
      isBusy: () => false,
    });
    return null;
  }

  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(Harness));
  });

  // 1. Live multimodal call batches 2 mic frames (1024 samples), plays audio, and flushes on barge-in
  let started = false;
  await act(async () => {
    started = await latestHook.start({ liveMultimodal: { mode: "control" } });
  });
  assert.equal(started, true);
  assert.equal(latestHook.session, "active");

  assert.deepEqual(latestHook.liveRequest, { mode: "control" });
  const port = audioStats.workletPorts[audioStats.workletPorts.length - 1];
  const frameA = new Float32Array(512).fill(0.25);
  const frameB = new Float32Array(512).fill(-0.25);
  await act(async () => {
    port.onmessage({ data: frameA });
  });
  assert.equal(sentLiveChunks.length, 0);
  await act(async () => {
    port.onmessage({ data: frameB });
  });
  assert.equal(sentLiveChunks.length, 1);
  assert.equal(pcm16Base64ToFloat32(sentLiveChunks[0].pcmBase64).length, 1024);

  // Muting drops a half packet. A queued callback from the old microphone
  // must never complete a packet on the new one.
  const staleFrame = port.onmessage;
  await act(async () => {
    staleFrame({ data: frameA });
    await latestHook.setMicMuted(true);
    staleFrame({ data: frameB });
    await latestHook.setMicMuted(false);
    staleFrame({ data: frameB });
  });
  const newPort = audioStats.workletPorts.at(-1);
  assert.notEqual(newPort, port);
  newPort.onmessage({ data: frameB });
  assert.equal(sentLiveChunks.length, 1);
  newPort.onmessage({ data: frameB });
  assert.equal(sentLiveChunks.length, 2);
  latestHook.setInputHeld(true);
  newPort.onmessage({ data: frameA });
  newPort.onmessage({ data: frameB });
  assert.equal(sentLiveChunks.length, 2);
  latestHook.setInputHeld(false);

  const serverPcm = float32FramesToPcm16Base64([new Float32Array(480).fill(0.2)]);
  await act(async () => {
    for (const cb of liveListeners) {
      cb({ type: "audio", mimeType: "audio/pcm;rate=24000", pcmBase64: serverPcm });
    }
  });
  assert.equal(latestHook.speaking, true);
  assert.equal(audioStats.startedSources, 1);

  await act(async () => {
    for (const cb of liveListeners) {
      cb({ type: "interrupted" });
    }
  });
  assert.equal(latestHook.speaking, false);
  assert.equal(replyDroppedCount, 1);
  assert.equal(audioStats.stoppedSources, 1);

  // Calling stopReply/stopSpeech when no server turn is open (e.g. New Chat or post-turn_complete)
  // must NOT latch mute onto the next server turn's incoming audio.
  await act(async () => {
    latestHook.stopReply();
    latestHook.stopSpeech();
  });
  await act(async () => {
    for (const cb of liveListeners) {
      cb({ type: "audio", mimeType: "audio/pcm;rate=24000", pcmBase64: serverPcm });
    }
  });
  assert.equal(audioStats.startedSources, 2, "next live server turn plays unmuted");
  await act(async () => {
    for (const cb of liveListeners) {
      cb({ type: "turn_complete" });
    }
    latestHook.stopReply();
  });
  await act(async () => {
    for (const cb of liveListeners) {
      cb({ type: "audio", mimeType: "audio/pcm;rate=24000", pcmBase64: serverPcm });
    }
  });
  assert.equal(
    audioStats.startedSources,
    3,
    "stopReply after turn_complete does not mute next turn"
  );

  await act(async () => {
    await latestHook.end();
  });
  assert.equal(latestHook.session, "off");
  assert.ok(audioStats.createdInteractiveContexts >= 2);
  assert.equal(audioStats.closedInteractiveContexts, audioStats.createdInteractiveContexts);

  // 2. Seamless fallback to local voiceConversation when startLiveSession fails
  liveSessionResult = { ok: false, reason: "live_connect_failed" };
  await act(async () => {
    started = await latestHook.start({ liveMultimodal: { mode: "control" } });
  });
  assert.equal(started, true);
  assert.equal(localVoiceStarted, 1);
  assert.equal(latestHook.liveRequest, null);
  assert.equal(latestHook.session, "active");
  await act(async () => {
    await latestHook.end();
  });
  assert.equal(audioStats.closedInteractiveContexts, audioStats.createdInteractiveContexts);

  // 3. Stale-start cancellation during openMic() closes created PcmPlayer AudioContext without leak
  liveSessionResult = { ok: true, sessionId: 88, connected: true, mode: "control" };
  let releaseGate;
  audioStats.getUserMediaGate = new Promise((resolve) => {
    releaseGate = resolve;
  });

  let startPromise;
  await act(async () => {
    startPromise = latestHook.start({ liveMultimodal: { mode: "control" } });
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await latestHook.end();
    releaseGate();
    const res = await startPromise;
    assert.equal(res, false);
  });
  assert.equal(audioStats.closedInteractiveContexts, audioStats.createdInteractiveContexts);

  // Cancel a pending handshake immediately. A late success cleans up by ID,
  // without starting a microphone or falling back to an ordinary call.
  let connected;
  liveSessionResult = new Promise((resolve) => {
    connected = resolve;
  });
  await act(async () => {
    startPromise = latestHook.start({ liveMultimodal: { mode: "control" } });
  });
  assert.ok(latestHook.liveRequest);
  await act(async () => latestHook.end());
  assert.equal(stoppedSessions.at(-1), null);
  assert.equal(latestHook.liveRequest, null);
  await act(async () => {
    connected({ ok: true, sessionId: 91 });
    assert.equal(await startPromise, false);
  });
  assert.equal(stoppedSessions.at(-1), 91);
  assert.equal(localVoiceStarted, 1);
  assert.equal(latestHook.session, "off");

  liveSessionResult = { ok: true, sessionId: 94, connected: true, mode: "control" };
  await act(async () => {
    assert.equal(await latestHook.start({ liveMultimodal: { mode: "control" } }), true);
  });
  await act(async () => {
    for (const cb of liveListeners) cb({ type: "close", code: 1000, reason: "meeting" });
  });
  assert.deepEqual(ended, ["meeting"]);
  assert.equal(latestHook.session, "off");
  assert.equal(liveListeners.size, 0);
  assert.equal(stoppedSessions.at(-1), 94);
  assert.equal(audioStats.closedInteractiveContexts, audioStats.createdInteractiveContexts);

  let lateFailure;
  happyWindow.electronAPI.desktopAgent.sendLiveAudio = () =>
    new Promise((resolve) => {
      lateFailure = resolve;
    });
  await act(async () => {
    await latestHook.start({ liveMultimodal: { mode: "control" } });
  });
  const stalePort = audioStats.workletPorts.at(-1);
  await act(async () => {
    stalePort.onmessage({ data: frameA });
    stalePort.onmessage({ data: frameB });
    await latestHook.setMicMuted(true);
    await latestHook.setMicMuted(false);
    lateFailure({ ok: false });
  });
  assert.equal(latestHook.session, "active");
  await act(async () => latestHook.end());

  for (const failure of ["refused", "rejected"]) {
    happyWindow.electronAPI.desktopAgent.sendLiveAudio = async () => {
      if (failure === "rejected") throw new Error("connection lost");
      return { ok: false, reason: "not_connected" };
    };
    await act(async () => {
      assert.equal(await latestHook.start({ liveMultimodal: { mode: "control" } }), true);
    });
    const failingPort = audioStats.workletPorts.at(-1);
    await act(async () => {
      failingPort.onmessage({ data: frameA });
      failingPort.onmessage({ data: frameB });
    });
    assert.equal(ended.at(-1), "worker");
    assert.equal(latestHook.session, "off");
    assert.equal(liveListeners.size, 0);
    assert.equal(audioStats.closedInteractiveContexts, audioStats.createdInteractiveContexts);
  }

  for (const reason of [
    "live_disabled",
    "session_cancelled",
    "mode_changed",
    "meeting-recording",
  ]) {
    liveSessionResult = { ok: false, reason };
    await act(async () => {
      assert.equal(await latestHook.start({ liveMultimodal: { mode: "control" } }), false);
    });
    assert.equal(latestHook.liveRequest, null);
    assert.equal(localVoiceStarted, 1, reason);
    if (reason === "meeting-recording") assert.equal(latestHook.failure.reason, reason);
  }
});

test("DesktopModeSelector renders Saved routines with 1-click Run and Delete actions", async (t) => {
  const {
    setDesktopControlReleaseOverrideForTests,
  } = require("../../src/config/desktopControlRelease");
  setDesktopControlReleaseOverrideForTests(true);
  let root = null;
  let useDesktopModeStore = null;
  t.after(async () => {
    if (root) {
      act(() => root.unmount());
      await new Promise((r) => setTimeout(r, 15));
    }
    setDesktopControlReleaseOverrideForTests(null);
    useDesktopModeStore?.setState({ mode: "assist", scopedApp: null, hydrated: false });
  });
  const { happyWindow } = installHappyDomAndWebAudio(t);
  const { createRoot } = require("react-dom/client");
  const i18n = require("../../src/i18n").default;
  await i18n.changeLanguage("en");
  ({ useDesktopModeStore } = require("../../src/stores/desktopModeStore.ts"));
  const { DesktopModeSelector } = require("../../src/components/agent/DesktopModeSelector.tsx");
  useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: true });

  const replayed = [];
  const deleted = [];
  happyWindow.electronAPI = {
    getPlatform: () => "darwin",
    checkAccessibilityTrusted: async () => true,
    checkScreenRecordingAccess: async () => ({ granted: true }),
    desktopAgent: {
      getMode: async () => ({ mode: "control", scopedApp: null }),
      setMode: async (req) => ({ ok: true, mode: req.mode, scopedApp: req.scopedApp ?? null }),
      onModeChanged: () => () => {},
      resetKillswitch: async () => ({ stopped: false }),
      listRoutines: async () => ({
        ok: true,
        routines: [
          {
            id: "rtn_1",
            accountId: null,
            name: "Format Weekly Notes",
            description: "",
            scopedApp: "Notes",
            platform: "macos",
            parameters: [],
            steps: [{ type: "open", target: "Notes" }],
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: "rtn_2",
            accountId: null,
            name: "Search Query",
            description: "",
            scopedApp: null,
            platform: "macos",
            parameters: ["query"],
            steps: [{ type: "type", text: "{{query}}" }],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
      replayRoutine: async (req) => {
        replayed.push(req);
        return { ok: true, status: "completed", executedSteps: [] };
      },
      deleteRoutine: async (req) => {
        deleted.push(req.id);
        return { ok: true, deleted: true };
      },
    },
  };

  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(DesktopModeSelector));
  });

  const trigger = host.querySelector('[data-desktop-mode-trigger="control"]');
  assert.ok(trigger);
  await act(async () => {
    trigger.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    await new Promise((r) => setTimeout(r, 20));
  });

  const section = happyWindow.document.body.querySelector('[data-desktop-saved-routines="true"]');
  assert.ok(section, "Expected Saved routines section in mode selector dropdown");
  assert.match(section.textContent, /Format Weekly Notes/);
  assert.match(section.textContent, /\{\{query\}\}/);

  // Parameterized routine omits blind 1-click Play button; parameterless routine renders Play
  assert.equal(happyWindow.document.body.querySelector('[data-run-routine="rtn_2"]'), null);
  const deleteBtn = happyWindow.document.body.querySelector('[data-delete-routine="rtn_2"]');
  assert.ok(deleteBtn);
  await act(async () => {
    deleteBtn.click();
    await new Promise((r) => setTimeout(r, 10));
  });
  assert.deepEqual(deleted, ["rtn_2"]);
  assert.equal(
    happyWindow.document.body.querySelector('[data-desktop-routine-item="rtn_2"]'),
    null
  );

  const runBtn = happyWindow.document.body.querySelector('[data-run-routine="rtn_1"]');
  assert.ok(runBtn);
  await act(async () => {
    runBtn.click();
    await new Promise((r) => setTimeout(r, 10));
  });
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].idOrName, "rtn_1");
});
