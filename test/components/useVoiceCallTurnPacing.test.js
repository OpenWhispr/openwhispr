const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
globalThis.React = React;
const { act } = require("react");
const { Window: HappyWindow } = require("happy-dom");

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
    suspends: 0,
    resumes: 0,
    activeContextState: "running",
  };

  class FakeAudioContext {
    constructor(options = {}) {
      this.sampleRate = options.sampleRate || 44100;
      this.state = "running";
      this.currentTime = 0;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
      audioStats.activeContextState = "running";
    }
    resume() {
      this.state = "running";
      audioStats.resumes += 1;
      audioStats.activeContextState = "running";
      return Promise.resolve();
    }
    suspend() {
      this.state = "suspended";
      audioStats.suspends += 1;
      audioStats.activeContextState = "suspended";
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      audioStats.activeContextState = "closed";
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
      return {
        length,
        sampleRate: rate,
        duration: length / rate,
        copyToChannel() {},
      };
    }
    createBufferSource() {
      const ctx = this;
      return {
        buffer: null,
        onended: null,
        connect() {},
        start() {
          setTimeout(() => {
            if (ctx.state === "running") this.onended?.();
          }, 5);
        },
        stop() {},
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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const actWait = (ms) => act(async () => wait(ms));

test("useVoiceCall enforces post-tool filler grace, recovers cleanly from coughs on dangling clauses, completes 1-word dangling objects/buttons, guards ranWrites, and speaks progress on single slow tools", async (t) => {
  let latestHook = null;
  let root = null;
  t.after(async () => {
    if (root) {
      act(() => root.unmount());
      await wait(15);
    }
  });

  const { happyWindow, audioStats } = installHappyDomAndWebAudio(t);
  const { createRoot } = require("react-dom/client");
  const { useVoiceCall } = require("../../src/components/agent/useVoiceCall.ts");
  const turnTimings = [];
  t.mock.method(require("../../src/utils/logger").default, "info", (message, data) => {
    if (message === "Voice call turn") turnTimings.push(data);
  });

  const listeners = new Set();
  const emitVoiceEvent = (event) => {
    for (const cb of listeners) cb(event);
  };
  const spokenTexts = [];
  const turns = [];
  const TEST_FILLER_GRACE_MS = 120;
  const TEST_STILL_WORKING_MS = 180;

  happyWindow.electronAPI = {
    agentWindowSetVoiceState: async () => true,
    voiceConversation: {
      isHarness: async () => false,
      onEvent: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      getReadiness: async () => ({ ready: true }),
      start: async () => ({ sessionId: 88, sampleRate: 44100 }),
      prepareSpeech: async () => {},
      keepModelWarm: async () => {},
      sendMic: () => {},
      pauseInput: async () => {},
      holdReply: () => {},
      cancelSpeech: async () => {},
      speak: async ({ utteranceId, text }) => {
        spokenTexts.push(text);
        emitVoiceEvent({
          type: "tts-audio",
          sessionId: 88,
          utteranceId,
          samples: new Float32Array(128),
        });
        return { queueWaitMs: 0, firstAudioMs: 0 };
      },
      stop: async () => {},
    },
  };

  function Harness() {
    latestHook = useVoiceCall({
      answersCard: () => false,
      onSpeechStart: () => {},
      onUserTurn: (turn) => {
        turns.push(turn);
      },
      onReplyDropped: () => {},
      onEnded: () => {},
      onTranscriptionFailed: () => {},
      isBusy: () => false,
      fillerGraceMs: TEST_FILLER_GRACE_MS,
      stillWorkingMs: TEST_STILL_WORKING_MS,
      isSilentTool: (name) => name === "ask_user",
    });
    return null;
  }

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(React.createElement(Harness)));

  let started = false;
  await act(async () => {
    started = await latestHook.start();
  });
  assert.equal(started, true);

  // 1. Instant action that recorded a write (`onWriteRun`) is NEVER re-joined onto follow-up speech
  //    even if follow-up speech arrives before TTS audio finishes.
  act(() => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Scroll down.",
      endedAt: 1000,
      speechMs: 500,
      sttMs: 45,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 1);
  act(() => {
    turns[0].speech.onWriteRun("desktop_action", true);
  });
  act(() => {
    emitVoiceEvent({ type: "speech-start", sessionId: 88, at: 1100 });
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Click Save.",
      endedAt: 1600,
      speechMs: 450,
      sttMs: 40,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 2);
  assert.equal(turns[1].joinedRequest, null, "executed instant write is never asked again");
  act(() => {
    turns[1].speech.onText("Saved.");
    turns[1].speech.onEnd("complete");
  });
  await actWait(30);
  assert.deepEqual(spokenTexts, ["Saved."]);
  spokenTexts.length = 0;

  // 2. Dangling clause + cough (speech-start -> empty transcript "") recovers via waitForSpeechIdle()
  //    without leaving AudioContext suspended or deadlocking playback.
  act(() => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Open System Settings and",
      endedAt: 2000,
      speechMs: 900,
      sttMs: 55,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 3);
  act(() => {
    emitVoiceEvent({ type: "speech-start", sessionId: 88, at: 2120 });
  });
  let speechIdleResolved = false;
  void turns[2].waitForSpeechIdle().then(() => {
    speechIdleResolved = true;
  });
  await actWait(20);
  assert.equal(speechIdleResolved, false, "waiting while cough audio is active");
  act(() => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "",
      endedAt: 2300,
      speechMs: 120,
      sttMs: 25,
      endpoint: { reason: "silence", endpointMs: 200 },
    });
  });
  await actWait(20);
  assert.equal(speechIdleResolved, true, "cough releaseHold unblocks waitForSpeechIdle");
  assert.equal(audioStats.activeContextState, "running", "AudioContext is running, not wedged");
  act(() => {
    turns[2].speech.onText("Opened settings.");
    turns[2].speech.onEnd("complete");
  });
  await actWait(30);
  assert.deepEqual(spokenTexts, ["Opened settings."]);
  spokenTexts.length = 0;

  // 3. Single-word button/object continuation after a dangling clause ("Click on." -> "Cancel.")
  //    strips Parakeet's trailing period, records replacesTurnId, and completes via joinedRequest,
  //    while a pure vocalization ("Ha.") is ignored.
  act(() => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Click on.",
      endedAt: 3000,
      speechMs: 500,
      sttMs: 40,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 4);
  assert.equal(turns[3].isDangling, true);
  assert.ok(turns[3].id);
  act(() => {
    emitVoiceEvent({ type: "speech-start", sessionId: 88, at: 3100 });
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Ha.",
      endedAt: 3200,
      speechMs: 90,
      sttMs: 20,
      endpoint: { reason: "silence", endpointMs: 200 },
    });
  });
  assert.equal(turns.length, 4, "vocal laugh does not replace dangling clause");
  act(() => {
    emitVoiceEvent({ type: "speech-start", sessionId: 88, at: 3250 });
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Cancel.",
      endedAt: 3600,
      speechMs: 320,
      sttMs: 35,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 5);
  assert.equal(turns[4].joinedRequest, "Click on Cancel.");
  assert.equal(turns[4].replacesTurnId, turns[3].id);
  assert.equal(turns[4].isDangling, false);
  act(() => latestHook.stopReply());

  // 4. Filler grace is measured from onToolCalls (not transcriptAt), so even after a 400 ms
  //    LLM prefill wait, fast tools cancel the filler and silent interaction tools skip it.
  act(() => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Open Calculator and multiply 23 by 2.",
      endedAt: 5000,
      speechMs: 1400,
      sttMs: 60,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 6);
  // Simulate realistic 350 ms cloud LLM TTFT (> 300 ms since transcriptAt).
  await actWait(350);
  act(() => {
    turns[5].speech.onToolCalls(["ask_user"]);
  });
  await actWait(TEST_FILLER_GRACE_MS + 30);
  assert.deepEqual(spokenTexts, [], "silent interaction tools never play a tool-wait filler");

  act(() => {
    turns[5].speech.onToolCalls(["desktop_action"]);
  });
  assert.deepEqual(spokenTexts, [], "grace still holds filler after 350 ms LLM TTFT");
  await actWait(40);
  act(() => {
    turns[5].speech.onText("46.");
    turns[5].speech.onEnd("complete");
  });
  await actWait(TEST_FILLER_GRACE_MS + 30);
  assert.deepEqual(spokenTexts, ["46."], "fast tool answer skipped filler");
  const fast = turnTimings.at(-1);
  assert.ok(Number.isFinite(fast.userStopToFirstTextMs));
  assert.ok(fast.userStopToFirstTextMs <= fast.userStopToFirstAudioMs);
  spokenTexts.length = 0;

  // 5. A single long-running tool call speaks the initial filler after grace, and then
  //    automatically speaks stillWorkingLine ("Almost there.") via timer without needing a 2nd tool call.
  act(() => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Run the quarterly report routine.",
      endedAt: 7000,
      speechMs: 1300,
      sttMs: 55,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 7);
  act(() => {
    turns[6].speech.onToolCalls(["desktop_action"]);
  });
  await actWait(TEST_FILLER_GRACE_MS + 30);
  assert.deepEqual(spokenTexts, ["On it."]);
  await actWait(TEST_STILL_WORKING_MS + 40);
  assert.deepEqual(spokenTexts, ["On it.", "Almost there."]);
  act(() => {
    turns[6].speech.onText("Report finished.");
    turns[6].speech.onEnd("complete");
  });
  await actWait(40);
  assert.deepEqual(spokenTexts, ["On it.", "Almost there.", "Report finished."]);
  const slow = turnTimings.at(-1);
  assert.ok(Number.isFinite(slow.firstTextToFirstChunkMs) && slow.firstTextToFirstChunkMs >= 0);
  assert.ok(slow.userStopToFirstTextMs > slow.userStopToFirstAudioMs, "filler preceded model text");

  // 6. Streaming answer tokens before sentence completion immediately cancels stillWorkingTimer
  //    so "Almost there." never cuts in front of an already-streaming first sentence.
  spokenTexts.length = 0;
  act(() => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 88,
      text: "Summarize the deployment logs.",
      endedAt: 9000,
      speechMs: 1100,
      sttMs: 50,
      endpoint: { reason: "smart-turn", endpointMs: 250 },
    });
  });
  assert.equal(turns.length, 8);
  act(() => {
    turns[7].speech.onToolCalls(["web_search"]);
  });
  await actWait(TEST_FILLER_GRACE_MS + 30);
  assert.deepEqual(spokenTexts, ["Let me look that up."]);
  await actWait(80);
  act(() => {
    // Partial sentence (no period yet -> replyChunksRef === 0) arrives before stillWorking timer expires
    turns[7].speech.onText("All three services deployed cleanly ");
  });
  await actWait(TEST_STILL_WORKING_MS);
  assert.deepEqual(
    spokenTexts,
    ["Let me look that up."],
    "streaming partial text cancelled progress line"
  );
  act(() => {
    turns[7].speech.onText("with zero errors.");
    turns[7].speech.onEnd("complete");
  });
  await actWait(40);
  assert.deepEqual(spokenTexts, [
    "Let me look that up.",
    "All three services deployed cleanly with zero errors.",
  ]);

  for (const command of ["Type hello and.", "Type hello."]) {
    for (const stop of ["Stop.", "Please stop!", "Arrête !", "बंद करो"]) {
      act(() => latestHook.stopReply());
      const before = turns.length;
      for (const text of [command, stop]) {
        act(() => {
          emitVoiceEvent({
            type: "transcript",
            sessionId: 88,
            text,
            endedAt: Date.now(),
            speechMs: 600,
            sttMs: 50,
            endpoint: { reason: "smart-turn", endpointMs: 250 },
          });
        });
      }
      assert.equal(turns.length, before + 1, stop);
      assert.equal(turns[before].isCurrent(), false, stop);
    }
  }

  await act(async () => {
    await latestHook.end();
  });
});
