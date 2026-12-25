/**
 * Deterministic Focus & Paste-Routing Contract Suite (Layer 2).
 *
 * Exercises the cross-layer state machines responsible for preventing
 * "pasted in chat box instead of active app (and vice versa)":
 *   - AgentWindowManager (panel visibility, darwin/win32/linux focus, hotkey external flag, dictation guard)
 *   - SelectionManager + real ClipboardManager._pasteText (caret capture, focus/title/PID drift abort,
 *     clipboard preservation, clipboard fallback refusal, cancelSelectionEdit mid-flight abort)
 *   - Caret disposition, action-claim, and onlyRead routing (readCaretResponse + isUnbackedClaim)
 *   - agentWindowReducer, awaitsTypedAnswer, and movedAway focus ownership transitions
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const originalLoad = Module._load;

function loadMainModules(t, { linuxFocusCalls = [] } = {}) {
  const displays = [{ id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } }];
  let clipboardBuffer = "original-clipboard";

  class FakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.visible = false;
      this.focused = false;
      this.destroyed = false;
      this.focusable = options.focusable ?? false;
      this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
      this.calls = [];
      this.sent = [];
      const mainFrame = {};
      this.webContents = {
        mainFrame,
        on: () => {},
        send: (channel, payload) => this.sent.push({ channel, payload }),
        isFocused: () => this.focused,
        isDestroyed: () => this.destroyed,
      };
    }
    on() {}
    setTitle() {}
    setContentProtection() {}
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return this.focused;
    }
    showInactive() {
      this.visible = true;
      this.calls.push(["showInactive"]);
    }
    hide() {
      this.visible = false;
      this.focused = false;
      this.calls.push(["hide"]);
    }
    moveTop() {}
    getBounds() {
      return this.bounds;
    }
    setBounds(b) {
      this.bounds = b;
    }
    setFocusable(v) {
      this.focusable = v;
      this.calls.push(["setFocusable", v]);
    }
    focus() {
      this.focused = true;
      this.calls.push(["focus"]);
    }
    blur() {
      this.focused = false;
      this.calls.push(["blur"]);
    }
  }

  const electronStub = {
    BrowserWindow: FakeBrowserWindow,
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
    screen: {
      getAllDisplays: () => displays,
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => displays[0],
      getDisplayMatching: () => displays[0],
      on: () => {},
    },
    clipboard: {
      readText: () => clipboardBuffer,
      writeText: (text) => {
        clipboardBuffer = text;
      },
      readHTML: () => "",
      readRTF: () => "",
      readImage: () => ({ isEmpty: () => true }),
      availableFormats: () => ["text/plain"],
    },
    systemPreferences: {
      isTrustedAccessibilityClient: () => true,
    },
  };

  const debugStub = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    trace() {},
    log() {},
  };

  const modulesToIsolate = [
    require.resolve("../../src/helpers/agentWindowManager"),
    require.resolve("../../src/helpers/selectionManager"),
    require.resolve("../../src/helpers/clipboard"),
    require.resolve("../../src/helpers/dragManager"),
    require.resolve("../../src/helpers/linuxWindowInputRegion"),
  ];
  const savedCache = new Map();
  for (const modPath of modulesToIsolate) {
    if (require.cache[modPath]) savedCache.set(modPath, require.cache[modPath]);
    delete require.cache[modPath];
  }

  t.after(() => {
    for (const modPath of modulesToIsolate) {
      if (savedCache.has(modPath)) require.cache[modPath] = savedCache.get(modPath);
      else delete require.cache[modPath];
    }
  });

  Module._load = function stubbedLoad(request, parent, isMain) {
    if (request === "electron") return electronStub;
    if (request === "./debugLogger") return debugStub;
    if (request === "./i18nMain") return { i18nMain: { t: (k) => k } };
    if (request === "./plasmaWorkAreas") {
      return { plasmaWorkAreas: { refresh: async () => {}, resolve: (d) => d } };
    }
    if (request === "./linuxWindowInputRegion") {
      return {
        createLinuxWindowInputRegion: () => ({
          focus: async () => {
            linuxFocusCalls.push("focus");
          },
          stop: () => {
            linuxFocusCalls.push("stop");
          },
        }),
      };
    }
    if (request === "./windowConfig") {
      return {
        AGENT_WINDOW_CONFIG: { show: false, frame: false, transparent: true },
        WindowPositionUtil: { setupAlwaysOnTop() {} },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const { AgentWindowManager } = require("../../src/helpers/agentWindowManager");
    const SelectionManager = require("../../src/helpers/selectionManager");
    const ClipboardManager = require("../../src/helpers/clipboard");
    return {
      AgentWindowManager,
      SelectionManager,
      ClipboardManager,
      getClipboard: () => clipboardBuffer,
      setClipboard: (v) => {
        clipboardBuffer = v;
      },
    };
  } finally {
    Module._load = originalLoad;
  }
}

function makeWindowManagerStub({
  dictationActive = false,
  captureTargetPid = async () => 4242,
  captureTarget = async () => {},
} = {}) {
  const mainSent = [];
  const calls = { captureTargetPid: 0, captureTarget: 0, syncUserRecording: 0 };
  let isDictation = dictationActive;
  return {
    _onboardingActive: false,
    _panelStartPosition: "center",
    isQuitting: false,
    hotkeyManager: { isInListeningMode: () => false },
    mainWindow: {
      isDestroyed: () => false,
      isVisible: () => true,
      getBounds: () => ({ x: 600, y: 840, width: 240, height: 48 }),
      webContents: { send: (channel, payload) => mainSent.push({ channel, payload }) },
    },
    textEditMonitor: {
      captureTargetPid: async () => {
        calls.captureTargetPid++;
        return captureTargetPid();
      },
    },
    selectionManager: {
      captureTarget: async (opts) => {
        calls.captureTarget++;
        return captureTarget(opts);
      },
      getTargetAppContext: async () => null,
    },
    isDictationActive: () => isDictation,
    setDictationActive: (v) => {
      isDictation = v;
    },
    syncUserRecording: () => {
      calls.syncUserRecording++;
    },
    registerExternalLinkHandlers() {},
    loadWindowContent: async () => {},
    _resolveActiveDisplay: async () => ({
      id: 1,
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
    calls,
    mainSent,
  };
}

function senderEventFor(win) {
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
}

test("Contract 1: agent hotkey external flag & target capture across closed, unfocused-pill, focused-chat, and recording states", async (t) => {
  const { AgentWindowManager } = loadMainModules(t);
  const wm = makeWindowManagerStub();
  const agent = new AgentWindowManager(wm, { platform: "darwin" });

  // 1a. Panel closed -> external: true, captures external target PID & selection, opens inactive
  agent.handleHotkey();
  const win = agent.window;
  agent.markReady(senderEventFor(win));
  await new Promise((r) => setImmediate(r));
  assert.equal(win.isVisible(), true);
  assert.equal(win.isFocused(), false);
  assert.ok(win.calls.some(([name]) => name === "showInactive"));
  assert.ok(!win.calls.some(([name]) => name === "focus"));
  assert.equal(win.sent.at(-1).channel, "agent-window-hotkey");
  assert.deepEqual(win.sent.at(-1).payload, { external: true });
  assert.equal(wm.calls.captureTargetPid, 1);
  assert.equal(wm.calls.captureTarget, 1);
  assert.equal(agent.blocksSelectionTransforms(), false);

  // 1b. Panel visible as unfocused pill -> external: true, still captures external app
  agent.handleHotkey();
  assert.deepEqual(win.sent.at(-1).payload, { external: true });
  assert.equal(wm.calls.captureTargetPid, 2);
  assert.equal(wm.calls.captureTarget, 2);

  // 1c. Panel visible AND focused (cursor in assistant composer textarea) ->
  // external: false, MUST NOT recapture external target or allow external selection transforms
  win.focused = true;
  assert.equal(agent.blocksSelectionTransforms(), true);
  agent.handleHotkey();
  assert.deepEqual(win.sent.at(-1).payload, { external: false });
  assert.equal(wm.calls.captureTargetPid, 2);
  assert.equal(wm.calls.captureTarget, 2);

  // 1d. Panel recording (second press to submit) -> MUST NOT overwrite external target
  win.focused = false;
  assert.equal(agent.setVoiceState(senderEventFor(win), "recording", "take-1"), true);
  agent.handleHotkey();
  assert.equal(wm.calls.captureTargetPid, 2);
  assert.equal(wm.calls.captureTarget, 2);
});

test("Contract 2: bidirectional dictation <-> Voice Assistant mutual exclusion", (t) => {
  const { AgentWindowManager } = loadMainModules(t);
  const wm = makeWindowManagerStub({ dictationActive: true });
  const agent = new AgentWindowManager(wm, { platform: "darwin" });

  // While dictation is active: agent hotkey & typing open are refused so dictation paste isn't stolen
  agent.handleHotkey();
  assert.equal(agent.window, null);
  agent.open({ layout: "typing" });
  assert.equal(agent.window, null);

  // Prewarm while dictation is idle, then confirm setVoiceState refuses when dictation resumes
  wm.setDictationActive(false);
  agent.prewarm();
  const win = agent.window;
  const ev = senderEventFor(win);

  wm.setDictationActive(true);
  assert.equal(agent.setVoiceState(ev, "recording", "attempt-1"), false);
  assert.equal(agent.isRecording(), false);

  // Reverse direction: agent open & idle does NOT hold mic or block transforms
  wm.setDictationActive(false);
  win.visible = true;
  win.focused = false;
  assert.equal(agent.isRecording(), false);
  assert.equal(agent.blocksSelectionTransforms(), false);

  // Agent recording claims mic, notifies mainWindow, and blocks selection transforms until idle
  assert.equal(agent.setVoiceState(ev, "recording", "attempt-2"), true);
  assert.equal(agent.isRecording(), true);
  assert.equal(agent.blocksSelectionTransforms(), true);
  assert.deepEqual(wm.mainSent.at(-1), { channel: "agent-recording-changed", payload: true });

  // Transcribing releases recording flag while still blocking selection transforms until idle
  assert.equal(agent.setVoiceState(ev, "transcribing", "attempt-2"), true);
  assert.equal(agent.isRecording(), false);
  assert.equal(agent.blocksSelectionTransforms(), true);
  assert.deepEqual(wm.mainSent.at(-1), { channel: "agent-recording-changed", payload: false });

  assert.equal(agent.setVoiceState(ev, "idle", "attempt-2"), true);
  assert.equal(agent.blocksSelectionTransforms(), false);
});

test("Contract 3: cross-platform focus handoff (darwin non-activating, win32 safe blur, linux remap)", async (t) => {
  const linuxFocusCalls = [];
  const { AgentWindowManager } = loadMainModules(t, { linuxFocusCalls });

  // 3a. macOS: focusable from creation, never calls win.focus()/blur()/setFocusable()
  const macAgent = new AgentWindowManager(makeWindowManagerStub(), { platform: "darwin" });
  macAgent.prewarm();
  const macWin = macAgent.window;
  assert.equal(macWin.options.focusable, true);
  macAgent.setLayout(senderEventFor(macWin), { layout: "typing", focus: true });
  macAgent.setLayout(senderEventFor(macWin), { layout: "pill", focus: false });
  assert.ok(!macWin.calls.some(([c]) => c === "focus" || c === "blur" || c === "setFocusable"));

  // 3b. Win32: blurs when focused on return to pill, never blurs if user already clicked away
  const winAgent = new AgentWindowManager(makeWindowManagerStub(), { platform: "win32" });
  winAgent.prewarm();
  const winWin = winAgent.window;
  winWin.visible = true;
  const winEv = senderEventFor(winWin);

  assert.equal(winAgent.setLayout(winEv, { layout: "typing", focus: true }), true);
  assert.equal(winWin.focusable, true);
  assert.equal(winWin.focused, true);

  // Returning while focused blurs cleanly
  assert.equal(winAgent.setLayout(winEv, { layout: "pill", focus: false }), true);
  assert.ok(winWin.calls.some(([c]) => c === "blur"));
  assert.equal(winWin.focusable, false);

  // Returning after user already clicked into external app must NOT call blur()
  assert.equal(winAgent.setLayout(winEv, { layout: "typing", focus: true }), true);
  winWin.focused = false;
  winWin.calls.length = 0;
  assert.equal(winAgent.setLayout(winEv, { layout: "pill", focus: false }), true);
  assert.ok(!winWin.calls.some(([c]) => c === "blur"));
  assert.equal(winWin.focusable, false);

  // 3c. Linux: uses input-region focus helper, and unmaps/remaps inactive on focus release
  const linAgent = new AgentWindowManager(makeWindowManagerStub(), { platform: "linux" });
  linAgent.prewarm();
  const linWin = linAgent.window;
  linWin.visible = true;
  const linEv = senderEventFor(linWin);

  assert.equal(linAgent.setLayout(linEv, { layout: "typing", focus: true }), true);
  assert.equal(linWin.focusable, true);
  assert.ok(linuxFocusCalls.includes("focus"));
  linWin.calls.length = 0;
  assert.equal(linAgent.setLayout(linEv, { layout: "pill", focus: false }), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(linWin.focusable, false);
  assert.ok(linWin.calls.some(([c]) => c === "hide"));
  assert.ok(linWin.calls.some(([c]) => c === "showInactive"));
});

test("Contract 4: real SelectionManager + real ClipboardManager._pasteText prevent chat-box pastes, abort on true mid-flight drift, and preserve clipboard", async (t) => {
  const { SelectionManager, ClipboardManager, getClipboard, setClipboard } = loadMainModules(t);
  let currentWindowTitle = "Draft - Mail";
  let frontmostPid = 9001;
  let currentSelectionState = { state: "none", editable: true };
  let accessibilityGranted = true;
  const postedPastes = [];
  let validateInvocations = 0;

  const textEditMonitor = {
    lastTargetPid: 9001,
    stopMonitoring() {},
    getSelectedText: async () => currentSelectionState,
    isFocusedEditable: async () => "editable",
    getAppContext: async () => ({ windowTitle: currentWindowTitle }),
    _readFrontmostPid: async () => frontmostPid,
  };

  // Real ClipboardManager wired with stubbed OS dispatch only, so real _pasteText +
  // _validatePasteTarget + error-to-reason mapping + clipboard restore execute end-to-end.
  let beforeMidFlightValidate = null;
  const cm = new ClipboardManager();
  cm.resolveFastPasteBinary = () => null;
  cm.checkAccessibilityPermissions = async () => accessibilityGranted;
  cm.pasteMacOS = async (originalClipboard, options) => {
    validateInvocations++;
    if (beforeMidFlightValidate) {
      const hook = beforeMidFlightValidate;
      beforeMidFlightValidate = null;
      hook();
    }
    await cm._validatePasteTarget(options);
    postedPastes.push(options.expectedClipboardText);
    if (originalClipboard) cm._restoreClipboard(originalClipboard);
    return { method: "stub", restoreComplete: Promise.resolve() };
  };

  const sm = new SelectionManager({ clipboardManager: cm, textEditMonitor, platform: "darwin" });
  sm._isTerminalPid = async () => false;

  // 4a. Happy path: external app editable, assistant webContents unfocused -> pastes & restores clipboard
  setClipboard("keep-me");
  const cap1 = await sm.captureSelectedText({ probeEditable: true });
  assert.equal(cap1.status, "editable");
  const res1 = await sm.pasteAtCapturedTarget(
    cap1.sessionId,
    "Thanks Maya, reviewing before 3 PM.",
    {
      webContents: { isFocused: () => false, isDestroyed: () => false },
    }
  );
  assert.deepEqual(res1, { success: true });
  assert.deepEqual(postedPastes, ["Thanks Maya, reviewing before 3 PM."]);
  assert.equal(getClipboard(), "keep-me");

  // 4b. CRITICAL macOS BUG: external app stays frontmost & editable, BUT assistant panel took
  // keyboard focus (`webContents.isFocused() === true`) -> MUST decline with `target_changed`.
  const cap2 = await sm.captureSelectedText({ probeEditable: true });
  const res2 = await sm.pasteAtCapturedTarget(cap2.sessionId, "Should stay in chat", {
    webContents: { isFocused: () => true, isDestroyed: () => false },
  });
  assert.deepEqual(res2, { success: false, code: "target_changed" });
  assert.equal(postedPastes.length, 1);

  // 4c. Same app PID & still editable, but user switched tabs/documents (windowTitle changed) -> refuse
  const cap3 = await sm.captureSelectedText({ probeEditable: true });
  currentWindowTitle = "Other Tab - Mail";
  const res3 = await sm.pasteAtCapturedTarget(cap3.sessionId, "Wrong tab text", {
    webContents: { isFocused: () => false, isDestroyed: () => false },
  });
  assert.deepEqual(res3, { success: false, code: "target_changed" });
  assert.equal(postedPastes.length, 1);

  // 4d. TRUE mid-flight focus drift right before synthetic paste: pre-checks pass, then
  // webContents flips focused right before _validatePasteTarget -> aborts with `target_changed`,
  // never posts Cmd+V, and restores original clipboard!
  currentWindowTitle = "Draft - Mail";
  setClipboard("user-clipboard-4d");
  const cap4 = await sm.captureSelectedText({ probeEditable: true });
  let webContentsFocused = false;
  beforeMidFlightValidate = () => {
    webContentsFocused = true;
  };
  const beforeCount4d = validateInvocations;
  const res4 = await sm.pasteAtCapturedTarget(cap4.sessionId, "Late focus drift", {
    webContents: {
      isDestroyed: () => false,
      isFocused: () => webContentsFocused,
    },
  });
  assert.equal(validateInvocations, beforeCount4d + 1, "must reach mid-flight validateTarget");
  assert.deepEqual(res4, { success: false, code: "target_changed" });
  assert.equal(postedPastes.length, 1);
  assert.equal(getClipboard(), "user-clipboard-4d");

  // 4e. TRUE mid-flight app PID switch: pre-checks pass (PID 9001), then frontmostPid flips
  // to 7777 right before _validatePasteTarget -> aborts with `target_changed` and preserves clipboard!
  setClipboard("user-clipboard-4e");
  const cap5 = await sm.captureSelectedText({ probeEditable: true });
  beforeMidFlightValidate = () => {
    frontmostPid = 7777;
  };
  const beforeCount4e = validateInvocations;
  const res5 = await sm.pasteAtCapturedTarget(cap5.sessionId, "Late PID drift", {
    webContents: { isFocused: () => false, isDestroyed: () => false },
  });
  assert.equal(validateInvocations, beforeCount4e + 1, "must reach mid-flight PID check");
  assert.deepEqual(res5, { success: false, code: "target_changed" });
  assert.equal(postedPastes.length, 1);
  assert.equal(getClipboard(), "user-clipboard-4e");

  // 4f. Clipboard fallback when Accessibility is missing: pasteAtCapturedTarget treats
  // clipboard-only fallback (`pasted: false`) as unsuccessful so reply stays visible in chat.
  frontmostPid = 9001;
  accessibilityGranted = false;
  const cap6 = await sm.captureSelectedText({ probeEditable: true });
  const res6 = await sm.pasteAtCapturedTarget(cap6.sessionId, "Fallback text", {
    allowClipboardFallback: true,
    webContents: { isFocused: () => false, isDestroyed: () => false },
  });
  assert.equal(res6.success, false);
  assert.equal(postedPastes.length, 1);
  assert.equal(getClipboard(), "Fallback text");

  // 4g. Mid-flight cancelSelectionEdit aborts delivery cleanly with `cancelled`
  accessibilityGranted = true;
  setClipboard("user-clipboard-4g");
  const cap7 = await sm.captureSelectedText({ probeEditable: true });
  const origValidate = cm._validatePasteTarget.bind(cm);
  cm._validatePasteTarget = async (options) => {
    sm.cancelSelectionEdit(cap7.sessionId);
    return origValidate(options);
  };
  const res7 = await sm.pasteAtCapturedTarget(cap7.sessionId, "Cancelled mid-flight", {
    webContents: { isFocused: () => false, isDestroyed: () => false },
  });
  assert.deepEqual(res7, { success: false, code: "cancelled" });
  assert.equal(postedPastes.length, 1);
  assert.equal(getClipboard(), "user-clipboard-4g");
});

test("Contract 5: Selection replacement refuses changed selection and never falls back to blind paste", async (t) => {
  const { SelectionManager } = loadMainModules(t);
  let selection = { state: "selected", text: "original draft" };
  let pasted = 0;
  const sm = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (op) => op(),
      _pasteText: async () => {
        pasted++;
        return { pasted: true, restoreComplete: Promise.resolve() };
      },
    },
    textEditMonitor: {
      lastTargetPid: 55,
      stopMonitoring() {},
      activatePid: async () => true,
      getSelectedText: async () => selection,
    },
    platform: "darwin",
  });

  const cap = await sm.captureSelectedText();
  assert.equal(cap.status, "selected");

  selection = { state: "selected", text: "different text" };
  const result = await sm.replaceSelectedText(cap.sessionId, "improved draft", {
    restoreClipboard: true,
    allowClipboardFallback: false,
  });
  assert.deepEqual(result, { success: false, code: "selection_changed" });
  assert.equal(pasted, 0);
});

test("Contract 6: Caret disposition, action-claim honesty, and onlyRead routing keep questions/mutations in chat", async () => {
  const { readCaretResponse } = await import("../../src/components/chat/caretResponse.ts");
  const { CARET_RESPONSE_PREFIXES } = await import("../../src/config/prompts/registry.ts");
  const { isUnbackedClaim } = await import("../../src/components/chat/actionClaims.ts");

  // Mirrors chatTurnEngine.ts:1684-1695 onlyRead gate.
  const evaluateOnlyRead = ({
    rawContent,
    requireCaretDisposition,
    calls = [],
    offeredReadOnly = new Set(["search_notes", "get_calendar_events"]),
    unbackedClaim = false,
    finishReason = "stop",
    hasRenderedAnswer = false,
  }) =>
    !hasRenderedAnswer &&
    !unbackedClaim &&
    finishReason === "stop" &&
    (!requireCaretDisposition || readCaretResponse(rawContent).disposition === "answer") &&
    calls.every((call) => !call.interaction && offeredReadOnly.has(call.name));

  // Read-only answer with answer prefix -> pastes at caret
  const ans = readCaretResponse(`${CARET_RESPONSE_PREFIXES.answer}\nSounds good, see you at 3 PM.`);
  assert.equal(ans.disposition, "answer");
  assert.equal(ans.content, "Sounds good, see you at 3 PM.");
  assert.equal(
    evaluateOnlyRead({
      rawContent: `${CARET_RESPONSE_PREFIXES.answer}\nSounds good, see you at 3 PM.`,
      requireCaretDisposition: true,
      calls: [{ name: "get_calendar_events" }],
    }),
    true
  );

  // Question prefix -> stays in chat
  const q = readCaretResponse(`${CARET_RESPONSE_PREFIXES.question}\nWhich Friday did you mean?`);
  assert.equal(q.disposition, "question");
  assert.equal(
    evaluateOnlyRead({
      rawContent: `${CARET_RESPONSE_PREFIXES.question}\nWhich Friday did you mean?`,
      requireCaretDisposition: true,
    }),
    false
  );

  // Missing or repeated prefix -> ambiguous, stays in chat
  assert.equal(readCaretResponse("Plain text with no prefix").disposition, null);
  assert.equal(
    readCaretResponse(
      `${CARET_RESPONSE_PREFIXES.answer}\nWait ${CARET_RESPONSE_PREFIXES.question} maybe?`
    ).disposition,
    null
  );

  // Mutating tool (`create_note`, `copy_to_clipboard`) or pending interaction -> stays in chat
  assert.equal(
    evaluateOnlyRead({
      rawContent: "Saved your note.",
      requireCaretDisposition: false,
      calls: [{ name: "create_note" }],
    }),
    false
  );
  assert.equal(
    evaluateOnlyRead({
      rawContent: "Waiting for answer.",
      requireCaretDisposition: false,
      calls: [{ name: "search_notes", interaction: { state: "pending" } }],
    }),
    false
  );

  // Unbacked action claim blocks caret delivery
  const unbacked = isUnbackedClaim("I've sent the email to Maya.", {
    turnCalls: [],
    earlierCalls: [],
    isOffered: (name) => name === "email_draft",
    request: { text: "Email Maya the launch checklist" },
  });
  assert.equal(unbacked, true);
  assert.equal(
    evaluateOnlyRead({
      rawContent: "I've sent the email to Maya.",
      requireCaretDisposition: false,
      unbackedClaim: unbacked,
    }),
    false
  );
});

test("Contract 7: AgentWindowState transitions & movedAway guard preserve focus ownership", async () => {
  const { agentWindowReducer, INITIAL_AGENT_WINDOW_STATE, awaitsTypedAnswer } =
    await import("../../src/components/agent/agentWindowState.ts");

  // Mirrors AgentWindow.tsx:379-383 keyboardWanted / surfaceFocus calculation.
  const computeSurfaceFocus = (
    state,
    { cardClicked = false, movedAway = false, messages = [] } = {}
  ) => {
    const standalone = state.layout === "standalone";
    const keyboardWanted =
      state.layout !== "pill" &&
      (state.input === "keyboard" ||
        ((state.layout === "modal" || standalone) && (cardClicked || awaitsTypedAnswer(messages))));
    return keyboardWanted && !movedAway;
  };

  // Voice press -> pill, does NOT request keyboard focus
  let s = agentWindowReducer(INITIAL_AGENT_WINDOW_STATE, {
    type: "show",
    layout: "pill",
    input: "voice",
  });
  assert.equal(computeSurfaceFocus(s), false);

  // Spoken submit stays in pill so caret delivery never steals focus
  s = agentWindowReducer(s, {
    type: "submitted",
    typed: false,
    draft: "",
    selectedContext: null,
    attachment: null,
  });
  assert.equal(s.layout, "pill");
  assert.equal(computeSurfaceFocus(s), false);

  // Card asking a text question arrives while compact -> standalone card, requests keyboard when present
  s = agentWindowReducer(s, { type: "showCard", asks: true });
  assert.equal(s.layout, "standalone");
  const textQuestionMsg = [
    {
      toolCalls: [
        {
          id: "q1",
          name: "ask_user",
          arguments: "{}",
          status: "executing",
          interaction: {
            state: "pending",
            payload: {
              kind: "questions",
              questions: [{ id: "who", kind: "text", prompt: "Who?" }],
            },
          },
        },
      ],
    },
  ];
  assert.equal(awaitsTypedAnswer(textQuestionMsg), true);
  assert.equal(computeSurfaceFocus(s, { messages: textQuestionMsg, movedAway: false }), true);
  // Autonomous move while user is in another app (`movedAway: true`) MUST NOT steal focus!
  assert.equal(computeSurfaceFocus(s, { messages: textQuestionMsg, movedAway: true }), false);

  // Once card settles, returns to compact pill
  s = agentWindowReducer(s, { type: "cardSettled" });
  assert.equal(s.layout, "pill");

  // Typed request in keyboard mode moves to modal and clears draft on submit
  let k = agentWindowReducer(INITIAL_AGENT_WINDOW_STATE, {
    type: "show",
    layout: "typing",
    input: "keyboard",
  });
  k = agentWindowReducer(k, { type: "setDraft", draft: "Summarize my notes" });
  k = agentWindowReducer(k, {
    type: "submitted",
    typed: true,
    draft: "Summarize my notes",
    selectedContext: null,
    attachment: null,
  });
  assert.equal(k.layout, "modal");
  assert.equal(k.draft, "");
});
