const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const origLoad = Module._load;
const createdWindows = [];
let mockDisplayWorkAreaY = undefined;

class FakeBrowserWindow {
  constructor(options) {
    this.options = options;
    this.visible = false;
    this.destroyed = false;
    this.bounds = { x: 0, y: 0, width: 800, height: 600 };
    this.sent = [];
    this.inputHandlers = [];
    this.webContents = {
      mainFrame: { id: "main-frame" },
      send: (channel, payload) => this.sent.push({ channel, payload }),
      on: (name, handler) => {
        if (name === "before-input-event") this.inputHandlers.push(handler);
      },
    };
    createdWindows.push(this);
  }
  setContentProtection() {}
  setVisibleOnAllWorkspaces(visible, options) {
    this.workspaceOptions = options;
  }
  setAlwaysOnTop() {}
  isVisibleOnAllWorkspaces() {
    return true;
  }
  isFullScreenable() {
    return false;
  }
  setResizable() {}
  setBounds(b) {
    this.bounds = b;
  }
  show() {
    this.visible = true;
  }
  focus() {}
  moveTop() {}
  hide() {
    this.visible = false;
  }
  isVisible() {
    return this.visible;
  }
  isDestroyed() {
    return this.destroyed;
  }
  on() {}
  destroy() {
    this.destroyed = true;
  }
}

Module._load = function (request, _parent, _isMain) {
  if (request === "electron") {
    return {
      BrowserWindow: FakeBrowserWindow,
      screen: {
        getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
        getDisplayNearestPoint: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          size: { width: 1440, height: 900 },
          scaleFactor: 2,
        }),
        getDisplayMatching: (rect) => ({
          id: 1,
          bounds: rect || { x: 0, y: 0, width: 1440, height: 900 },
          ...(mockDisplayWorkAreaY !== undefined
            ? {
                workArea: {
                  x: rect?.x ?? 0,
                  y: mockDisplayWorkAreaY,
                  width: rect?.width ?? 1440,
                  height: (rect?.height ?? 900) - mockDisplayWorkAreaY,
                },
              }
            : {}),
          size: { width: 1440, height: 900 },
          scaleFactor: 2,
        }),
        getCursorScreenPoint: () => ({ x: 500, y: 400 }),
      },
      desktopCapturer: {
        getSources: async () => [
          {
            display_id: "1",
            thumbnail: {
              isEmpty: () => false,
              getSize: () => ({ width: 2880, height: 1800 }),
              toDataURL: () => "data:image/png;base64,iVBORw0KGgo=",
            },
          },
        ],
      },
      systemPreferences: {
        getMediaAccessStatus: () => "granted",
      },
      nativeImage: {
        createFromBuffer: (buf) => ({
          isEmpty: () => !buf || buf.length === 0,
          getSize: () => ({ width: 800, height: 600 }),
          resize: () => ({
            toJPEG: () => Buffer.from("jpeg-small"),
          }),
          toJPEG: () => Buffer.from("jpeg-encoded"),
        }),
      },
      shell: { openExternal: async () => {} },
    };
  }
  return origLoad.apply(this, arguments);
};

const { AnnotateWindowManager } = require("../../src/helpers/annotateWindowManager");
const screenContextCapture = require("../../src/helpers/screenContextCapture");
Module._load = origLoad;

const eventFrom = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const PNG_BASE64 = "iVBORw0KGgo=";

// Opens a session with the renderer ready, frame painted, and recording.
async function openSession(options = {}, wmOverrides = {}) {
  createdWindows.length = 0;
  const wm = makeWindowManager(wmOverrides);
  const manager = new AnnotateWindowManager(wm, { platform: "darwin", ...options });
  assert.equal(await manager.handleHotkey(), true);
  const win = createdWindows[0];
  const event = eventFrom(win);
  manager.markReady(event);
  const sessionId = win.sent[0].payload.sessionId;
  manager.markFrameReady(event, sessionId);
  assert.equal(manager.setVoiceState(event, "recording", "a1"), true);
  return { manager, win, event, wm, sessionId };
}

function makeWindowManager(overrides = {}) {
  let syncCalls = 0;
  return {
    _onboardingActive: false,
    isQuitting: false,
    hotkeyManager: { isInListeningMode: () => false },
    isDictationActive: () => false,
    agentWindow: { isRecording: () => false },
    textEditMonitor: {
      captureTargetPid: async () => 123,
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      listRunningWindows: async () => [
        {
          pid: 123,
          appName: "Cursor",
          bundleId: "com.todesktop.230313mzl4w4u92",
          windowTitles: ["Cursor"],
        },
      ],
    },
    selectionManager: {
      captureTarget: async () => {},
      getTargetAppContext: async () => ({ appSignature: "Cursor com.todesktop.230313mzl4w4u92" }),
      getWinTarget: async () => null,
    },
    loadWindowContent: async () => {},
    syncUserRecording: () => {
      syncCalls += 1;
    },
    getSyncCalls: () => syncCalls,
    ...overrides,
  };
}

test("refuses to open when org policy blocks screen context or dictation is active", async () => {
  const { isScreenContextBlocked } = require("../../src/helpers/workspacePolicyManager");
  const blocked = new AnnotateWindowManager(makeWindowManager(), {
    isScreenContextBlocked: () =>
      isScreenContextBlocked({
        managed: true,
        status: "managed",
        policy: { features: { screenContextEnabled: false } },
      }),
    platform: "darwin",
  });
  assert.equal(await blocked.handleHotkey(), false);

  const busy = new AnnotateWindowManager(makeWindowManager({ isDictationActive: () => true }), {
    platform: "darwin",
  });
  assert.equal(await busy.handleHotkey(), false);
});

test("second hotkey press before ready never clobbers pending open payload", async () => {
  createdWindows.length = 0;
  const wm = makeWindowManager();
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });

  assert.equal(await manager.handleHotkey(), true);
  const win = createdWindows[0];
  // Second press while renderer is still loading (ready === false):
  assert.equal(await manager.handleHotkey(), true);

  const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  manager.markReady(validEvent);
  assert.equal(win.sent.length, 1);
  assert.equal(win.sent[0].channel, "annotate-window-open");
});

test("opens overlay, sends confirm on second hotkey press, and enforces sender checks", async () => {
  createdWindows.length = 0;
  const wm = makeWindowManager();
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });

  assert.equal(await manager.handleHotkey(), true);
  assert.equal(createdWindows.length, 1);
  const win = createdWindows[0];
  assert.equal(win.isVisible(), false);

  // Ready flushes the open payload first while staying hidden until frame-ready
  // (preventing black or stale-frame flashes).
  const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const bogusEvent = { sender: {}, senderFrame: {} };
  manager.markReady(validEvent);
  assert.equal(win.isVisible(), false);
  assert.equal(win.sent.length, 1);
  assert.equal(win.sent[0].channel, "annotate-window-open");
  manager.markFrameReady(validEvent, win.sent[0].payload.sessionId);
  assert.equal(win.isVisible(), true);

  // Second hotkey press while open confirms & submits instead of reopening.
  assert.equal(await manager.handleHotkey(), true);
  assert.equal(win.sent[1].channel, "annotate-window-confirm");

  // Sender check rejects voice-state and cancel from other windows.
  assert.equal(manager.setVoiceState(bogusEvent, "recording", "a1"), false);
  assert.equal(manager.cancel(bogusEvent), false);

  // Valid sender updates voice state and syncs recording state.
  assert.equal(manager.setVoiceState(validEvent, "recording", "a1"), true);
  assert.equal(manager.isRecording(), true);
  assert.ok(wm.getSyncCalls() >= 1);

  assert.equal(manager.cancel(validEvent), true);
  assert.equal(manager.isRecording(), false);
  assert.equal(win.isVisible(), false);
});

test("a renderer that never reports ready is destroyed, never shown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  createdWindows.length = 0;
  const manager = new AnnotateWindowManager(makeWindowManager(), { platform: "darwin" });

  assert.equal(await manager.handleHotkey(), true);
  const win = createdWindows[0];
  assert.equal(win.isVisible(), false);
  assert.equal(manager.isOpen(), true);

  t.mock.timers.tick(5000);
  assert.equal(win.isVisible(), false);
  assert.equal(win.destroyed, true);
  assert.equal(manager.isOpen(), false);
  assert.equal(manager.window, null);
});

test("Esc closes the overlay from main, notifies renderer to stop mic, and keeps cancel harmless", async () => {
  const { manager, win, event } = await openSession();

  win.inputHandlers[0]({}, { type: "keyDown", key: "Escape" });
  assert.equal(win.isVisible(), false);
  assert.equal(manager.isRecording(), false);
  assert.equal(manager.isOpen(), false);
  assert.equal(
    win.sent.some((msg) => msg.channel === "annotate-window-dismiss"),
    true
  );

  assert.equal(manager.cancel(event), true);
  assert.equal(manager.isOpen(), false);
});

test("a stale submit leaves a newer active session intact while policy-blocked ends it and resets voice", async () => {
  const stale = await openSession();
  assert.deepEqual(await stale.manager.submit(stale.event, { sessionId: "other" }), {
    success: false,
    error: "stale_session",
  });
  assert.equal(stale.manager.isRecording(), true);
  assert.equal(stale.manager.isOpen(), true);
  assert.equal(stale.win.isVisible(), true);
  stale.manager.cancel(stale.event);
  assert.equal(stale.manager.isRecording(), false);

  let blockedNow = false;
  const blocked = await openSession({ isScreenContextBlocked: () => blockedNow });
  blockedNow = true;
  assert.deepEqual(
    await blocked.manager.submit(blocked.event, {
      sessionId: blocked.sessionId,
      pngBase64: PNG_BASE64,
    }),
    { success: false, error: "policy_blocked" }
  );
  assert.equal(blocked.manager.isRecording(), false);
  assert.equal(blocked.win.isVisible(), false);
});

test("a bad image keeps the overlay and its session open for another try", async () => {
  const { manager, win, event, sessionId } = await openSession();

  assert.deepEqual(await manager.submit(event, { sessionId, pngBase64: "" }), {
    success: false,
    error: "empty_image",
  });
  assert.deepEqual(
    await manager.submit(event, { sessionId, pngBase64: "A".repeat(28 * 1024 * 1024) }),
    { success: false, error: "invalid_image_size" }
  );
  assert.equal(win.isVisible(), true);
  assert.equal(manager.isOpen(), true);
  assert.equal(manager.isRecording(), true);
});

test("the open payload carries a context key and never the page host", async () => {
  const { win } = await openSession(
    {},
    {
      selectionManager: {
        captureTarget: async () => {},
        getTargetAppContext: async () => ({
          appSignature: "Google Chrome com.google.Chrome",
          urlHost: "Internal.Example.com",
        }),
        getWinTarget: async () => null,
      },
    }
  );

  const { payload } = win.sent[0];
  assert.deepEqual(Object.keys(payload.sourceContext).sort(), [
    "appName",
    "bundleId",
    "contextKey",
  ]);
  assert.match(payload.sourceContext.contextKey, /^host:[0-9a-f]{16}$/);
  assert.doesNotMatch(JSON.stringify(payload), /example\.com/i);
});

test("a press where capture is unsupported does nothing", async (t) => {
  t.mock.method(screenContextCapture, "getAccessResult", () => ({
    granted: false,
    status: "unsupported",
    supported: false,
    needsRelaunch: false,
  }));
  createdWindows.length = 0;
  let settingsOpened = false;
  const manager = new AnnotateWindowManager(
    makeWindowManager({ openSettings: () => (settingsOpened = true) }),
    { platform: "linux" }
  );

  assert.equal(await manager.handleHotkey(), false);
  assert.equal(settingsOpened, false);
  assert.equal(createdWindows.length, 0);
});

test("handleHotkey aborts if dictation starts or dismiss runs while capture is in flight", async () => {
  createdWindows.length = 0;
  let dictationNow = false;
  let releaseCapture;
  const captureWait = new Promise((resolve) => {
    releaseCapture = resolve;
  });
  const wm = makeWindowManager({
    isDictationActive: () => dictationNow,
    textEditMonitor: {
      captureTargetPid: async () => {
        await captureWait;
        return 123;
      },
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      listRunningWindows: async () => [],
    },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });
  const pending = manager.handleHotkey();
  dictationNow = true;
  releaseCapture();

  assert.equal(await pending, false);
  assert.equal(manager.isOpen(), false);
  assert.equal(createdWindows.length, 0);
});

test("Windows _buildPreviousTarget matches winTarget against runningWindows to avoid duplicate terminals", () => {
  const manager = new AnnotateWindowManager(makeWindowManager(), { platform: "win32" });
  const prev = manager._buildPreviousTarget({
    targetPid: null,
    appContext: null,
    winTarget: { id: "0x1A2B", exeName: "WindowsTerminal.exe", isTerminal: true },
    linuxTarget: null,
    runningWindows: [
      {
        pid: 4242,
        windowId: "0x1a2b",
        appName: "WindowsTerminal",
        exeName: "WindowsTerminal.exe",
        isTerminal: true,
        windowTitles: ["✳ Claude Code"],
        windowEntries: [{ windowId: "0x1a2b", title: "✳ Claude Code" }],
      },
    ],
  });
  assert.equal(prev.pid, 4242);
  assert.deepEqual(prev.windowTitles, ["✳ Claude Code"]);
  assert.equal(prev.activeWindowTitle, "✳ Claude Code");
});

test("openForAssistantAttach returns encoded attachment, stashes lossless PNG, and cancels cleanly on Esc", async () => {
  createdWindows.length = 0;
  const agentWin = new FakeBrowserWindow({});
  agentWin.show();
  let focusCount = 0;
  agentWin.focus = () => {
    focusCount += 1;
  };
  const wm = makeWindowManager({
    agentWindow: { window: agentWin, isRecording: () => false, keyboardFocus: true },
  });
  const manager = new AnnotateWindowManager(wm, {
    databaseManager: { activeAccountId: "acct-1" },
    platform: "darwin",
  });

  // Rejects requests from windows other than agentWindow.
  assert.deepEqual(await manager.openForAssistantAttach({ sender: {}, senderFrame: {} }), {
    success: false,
    error: "unauthorized",
  });

  const pendingAttach = manager.openForAssistantAttach(eventFrom(agentWin));
  await new Promise((r) => setImmediate(r));
  const overlayWin = createdWindows[1];
  const overlayEvent = eventFrom(overlayWin);
  manager.markReady(overlayEvent);
  const openMsg = overlayWin.sent.find((m) => m.channel === "annotate-window-open");
  assert.equal(openMsg.payload.mode, "assistant-attach");

  const submitRes = await manager.submit(overlayEvent, {
    sessionId: openMsg.payload.sessionId,
    pngBase64: PNG_BASE64,
    width: 640,
    height: 360,
    cropMode: "region",
    annotated: false,
    transcript: "",
    targetId: "assistant",
    autoSubmit: false,
  });
  assert.equal(submitRes.success, true);
  assert.equal(submitRes.mode, "assistant-attach");

  const attachResult = await pendingAttach;
  assert.equal(attachResult.success, true);
  assert.equal(attachResult.attachment.mediaType, "image/jpeg");
  assert.equal(attachResult.attachment.width, 640);
  assert.equal(attachResult.attachment.height, 360);
  assert.equal(attachResult.attachment.manual, true);
  assert.equal(attachResult.attachment.annotated, false);
  assert.ok(attachResult.attachment.captureId);
  assert.equal(focusCount, 1);

  // Second attach cancelled via Esc resolves cleanly with cancelled: true.
  const pendingCancel = manager.openForAssistantAttach(eventFrom(agentWin));
  await new Promise((r) => setImmediate(r));
  manager.cancel(overlayEvent);
  assert.deepEqual(await pendingCancel, { success: false, cancelled: true });
});

test("assistant-direct target delivers directly via agentWindow.deliverCommand without clipboard", async () => {
  const deliveredCommands = [];
  const { manager, event, sessionId } = await openSession(
    { databaseManager: { activeAccountId: "acct-1" } },
    {
      agentWindow: {
        isRecording: () => false,
        deliverCommand: async (cmd) => {
          deliveredCommands.push(cmd);
          return true;
        },
      },
    }
  );

  const res = await manager.submit(event, {
    sessionId,
    pngBase64: PNG_BASE64,
    width: 800,
    height: 600,
    cropMode: "region",
    transcript: "Explain this error",
    targetId: "assistant",
    autoSubmit: false,
  });

  assert.equal(res.success, true);
  assert.equal(res.mode, "assistant-direct");
  assert.equal(deliveredCommands.length, 1);
  assert.equal(deliveredCommands[0].text, "Explain this error");
  assert.equal(deliveredCommands[0].attachment.mediaType, "image/jpeg");
  assert.equal(deliveredCommands[0].attachment.manual, true);
  assert.ok(deliveredCommands[0].attachment.captureId);
});

test("deliverAttachedCapture opens pre-targeted overlay when no capture is stashed or after account change", async () => {
  createdWindows.length = 0;
  const agentWin = new FakeBrowserWindow({});
  const db = { activeAccountId: "acct-1" };
  const wm = makeWindowManager({
    agentWindow: { window: agentWin, isRecording: () => false },
    textEditMonitor: {
      captureTargetPid: async () => 123,
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      listRunningWindows: async () => [
        {
          pid: 555,
          appName: "Claude",
          bundleId: "com.anthropic.claudefordesktop",
          windowTitles: ["Claude"],
        },
      ],
    },
  });
  const manager = new AnnotateWindowManager(wm, { databaseManager: db, platform: "darwin" });

  // No captureId -> opens AnnotateOverlay pre-targeted to Claude with note pre-filled.
  const openRes = await manager.deliverAttachedCapture(eventFrom(agentWin), {
    target: "Claude",
    prompt: "Fix the padding here",
  });
  assert.equal(openRes.success, true);
  assert.equal(openRes.awaitingSelection, true);
  assert.equal(openRes.targetId, "claude");

  const overlayWin = createdWindows[1];
  manager.markReady(eventFrom(overlayWin));
  const openMsg = overlayWin.sent.find((m) => m.channel === "annotate-window-open");
  assert.equal(openMsg.payload.mode, "deliver");
  assert.equal(openMsg.payload.initialTargetId, "claude");
  assert.equal(openMsg.payload.initialNote, "Fix the padding here");
  manager.cancel(eventFrom(overlayWin));

  // Stash under acct-1, then switch to acct-2 -> stale stash must NOT be delivered.
  manager._attachedCapture = {
    id: "cap-1",
    pngBuffer: Buffer.from("png"),
    width: 400,
    height: 300,
    annotated: false,
    cropMode: "region",
    accountId: "acct-1",
    createdAt: Date.now(),
  };
  db.activeAccountId = "acct-2";
  const switchedRes = await manager.deliverAttachedCapture(eventFrom(agentWin), {
    captureId: "cap-1",
    target: "Claude",
    prompt: "Check this",
  });
  assert.equal(switchedRes.success, true);
  assert.equal(switchedRes.awaitingSelection, true);
  manager.cancel(eventFrom(overlayWin));
});

test("openForAssistantAttach elevates the live recording pill above the overlay and restores it on exit", async () => {
  createdWindows.length = 0;
  const { WindowPositionUtil } = require("../../src/helpers/windowConfig");
  const origSetupAlwaysOnTop = WindowPositionUtil.setupAlwaysOnTop;
  const agentWin = new FakeBrowserWindow({});
  const agentLevels = [];
  const overlayLevels = [];
  agentWin.show();
  const wm = makeWindowManager({
    agentWindow: {
      window: agentWin,
      layout: "pill",
      isRecording: () => true,
      keyboardFocus: false,
    },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });

  let overlayWin = null;
  WindowPositionUtil.setupAlwaysOnTop = (win, opts = {}) => {
    const level = opts.level ?? "floating";
    if (win === agentWin) agentLevels.push(level);
    else if (win === overlayWin) overlayLevels.push(level);
  };

  try {
    const pendingAttach = manager.openForAssistantAttach(eventFrom(agentWin));
    await new Promise((r) => setImmediate(r));
    overlayWin = createdWindows[1];

    const overlayEvent = eventFrom(overlayWin);
    manager.markReady(overlayEvent);
    const openMsg = overlayWin.sent.find((m) => m.channel === "annotate-window-open");
    assert.equal(openMsg.payload.agentRecording, true);
    assert.equal(openMsg.payload.agentPillElevated, true);

    manager.markFrameReady(overlayEvent, openMsg.payload.sessionId);
    assert.equal(overlayLevels.at(-1), "pop-up-menu");
    assert.equal(agentLevels.at(-1), "screen-saver");

    manager.cancel(overlayEvent);
    await pendingAttach;
    assert.equal(agentLevels.at(-1), "floating");
  } finally {
    WindowPositionUtil.setupAlwaysOnTop = origSetupAlwaysOnTop;
  }
});

test("confirmAssistantAttachAndSubmit confirms active crop and flags submitVoice for AgentWindow", async () => {
  createdWindows.length = 0;
  const agentWin = new FakeBrowserWindow({});
  agentWin.show();
  const wm = makeWindowManager({
    agentWindow: {
      window: agentWin,
      layout: "pill",
      isRecording: () => true,
      keyboardFocus: false,
    },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });

  const pendingAttach = manager.openForAssistantAttach(eventFrom(agentWin));
  await new Promise((r) => setImmediate(r));
  const overlayWin = createdWindows[1];
  const overlayEvent = eventFrom(overlayWin);
  manager.markReady(overlayEvent);
  const openMsg = overlayWin.sent.find((m) => m.channel === "annotate-window-open");

  assert.equal(manager.confirmAssistantAttachAndSubmit(), true);
  assert.equal(
    overlayWin.sent.some((m) => m.channel === "annotate-window-confirm"),
    true
  );

  await manager.submit(overlayEvent, {
    sessionId: openMsg.payload.sessionId,
    pngBase64: PNG_BASE64,
    width: 500,
    height: 300,
    cropMode: "region",
    annotated: false,
    transcript: "",
    targetId: "assistant",
    autoSubmit: false,
  });

  const attachResult = await pendingAttach;
  assert.equal(attachResult.success, true);
  assert.equal(attachResult.submitVoice, true);
  assert.equal(attachResult.attachment.width, 500);
});

test("deliverAttachedCapture returns target_not_found when targetQuery matches nothing without a stashed capture", async () => {
  createdWindows.length = 0;
  const agentWin = new FakeBrowserWindow({});
  const wm = makeWindowManager({
    agentWindow: { window: agentWin, isRecording: () => false },
    textEditMonitor: {
      captureTargetPid: async () => 123,
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      listRunningWindows: async () => [
        {
          pid: 555,
          appName: "Cursor",
          bundleId: "com.todesktop.230313mzl4w4u92",
          windowTitles: ["Cursor"],
        },
      ],
    },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });

  const res = await manager.deliverAttachedCapture(eventFrom(agentWin), {
    target: "NonexistentApp",
    prompt: "Check this",
  });
  assert.equal(res.success, false);
  assert.equal(res.error, "target_not_found");
  assert.deepEqual(res.availableTargets, ["Cursor"]);
  assert.equal(manager.isOpen(), false);
});

test("confirmAssistantAttachAndSubmit requires ready and dismissAssistantAttach settles without re-showing hidden agentWindow", async () => {
  createdWindows.length = 0;
  const agentWin = new FakeBrowserWindow({});
  agentWin.show();
  let showCallsAfterHide = 0;
  const wm = makeWindowManager({
    agentWindow: { window: agentWin, layout: "pill", isRecording: () => true, keyboardFocus: true },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "linux" });

  const pendingAttach = manager.openForAssistantAttach(eventFrom(agentWin));
  await new Promise((r) => setTimeout(r, 80));
  // Before renderer signals ready, confirmAssistantAttachAndSubmit must not leak _submitVoiceAfterAttach.
  assert.equal(manager.confirmAssistantAttachAndSubmit(), false);
  assert.equal(manager._submitVoiceAfterAttach, false);

  agentWin.show = () => {
    showCallsAfterHide += 1;
  };
  agentWin.showInactive = () => {
    showCallsAfterHide += 1;
  };
  manager.dismissAssistantAttach();
  const result = await pendingAttach;
  assert.deepEqual(result, { success: false, cancelled: true });
  assert.equal(showCallsAfterHide, 0);
});

test("deliverAttachedCapture with includeScreenshot: false sends text-only without opening the crop overlay", async () => {
  createdWindows.length = 0;
  const agentWin = new FakeBrowserWindow({});
  const pastedTexts = [];
  const wm = makeWindowManager({
    agentWindow: { window: agentWin, isRecording: () => false },
    textEditMonitor: {
      captureTargetPid: async () => 123,
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      activatePid: async () => true,
      _readFrontmostPid: async () => 777,
      listRunningWindows: async () => [
        {
          pid: 777,
          appName: "Google Chrome",
          bundleId: "com.google.Chrome",
          windowTitles: ["Google Gemini - Google Chrome"],
        },
      ],
    },
  });
  const manager = new AnnotateWindowManager(wm, {
    platform: "darwin",
    clipboardManager: {
      pasteText: async (text) => {
        pastedTexts.push(text);
        return { pasted: true, restoreComplete: Promise.resolve() };
      },
      pressEnter: async () => true,
    },
  });

  const res = await manager.deliverAttachedCapture(eventFrom(agentWin), {
    target: "Gemini",
    prompt: "Explore file access security",
    includeScreenshot: false,
    autoSubmit: false,
  });

  assert.equal(res.success, true);
  assert.equal(res.delivered, true);
  assert.equal(res.deliveredVia, "text_only");
  assert.equal(res.mode, "text-only");
  assert.equal(res.awaitingSelection, undefined);
  assert.equal(manager.isOpen(), false);
  assert.deepEqual(pastedTexts, ["Explore file access security"]);
});

test("openForAssistantAttach clears opening lock on mid-capture dismiss or error and hides overlay before settling attach", async () => {
  const agentWin = new FakeBrowserWindow({});
  agentWin.show();
  const order = [];
  agentWin.focus = () => order.push("agent-focus");
  const wm = makeWindowManager({
    agentWindow: { window: agentWin, isRecording: () => false, keyboardFocus: true },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });

  // 1. Mid-capture dismissAssistantAttach bumps openGeneration; opening must still reset to false.
  const origCapture = screenContextCapture.captureDisplayForAnnotation;
  screenContextCapture.captureDisplayForAnnotation = async () => {
    manager.dismissAssistantAttach();
    return {
      success: true,
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      width: 1440,
      height: 900,
      scaleFactor: 2,
      displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
    };
  };
  try {
    const cancelled = await manager.openForAssistantAttach(eventFrom(agentWin));
    assert.equal(cancelled.success, false);
    assert.equal(cancelled.cancelled, true);
    assert.equal(manager.opening, false);
  } finally {
    screenContextCapture.captureDisplayForAnnotation = origCapture;
  }

  // 2. Mid-capture exception must also reset opening to false.
  screenContextCapture.captureDisplayForAnnotation = async () => {
    throw new Error("boom");
  };
  try {
    const failed = await manager.openForAssistantAttach(eventFrom(agentWin));
    assert.equal(failed.success, false);
    assert.equal(manager.opening, false);
  } finally {
    screenContextCapture.captureDisplayForAnnotation = origCapture;
  }

  // 3. Successful attach hides the overlay BEFORE focusing AgentWindow.
  const attachPromise = manager.openForAssistantAttach(eventFrom(agentWin));
  await new Promise((r) => setImmediate(r));
  const overlayWin = manager.window;
  const origHide = overlayWin.hide.bind(overlayWin);
  overlayWin.hide = () => {
    order.push("overlay-hide");
    origHide();
  };
  manager.markReady(eventFrom(overlayWin));
  const openMsg = overlayWin.sent.at(-1).payload;
  manager.markFrameReady(eventFrom(overlayWin), openMsg.sessionId);

  await manager.submit(eventFrom(overlayWin), {
    sessionId: openMsg.sessionId,
    pngBase64: "iVBORw0KGgo=",
    width: 200,
    height: 100,
  });
  const attached = await attachPromise;
  assert.equal(attached.success, true);
  assert.ok(order.indexOf("overlay-hide") !== -1);
  assert.ok(order.indexOf("overlay-hide") < order.indexOf("agent-focus"));
});

test("deliverAttachedCapture forwards newChat to _openForTarget as initialNewChat", async () => {
  const agentWin = new FakeBrowserWindow({});
  const wm = makeWindowManager({
    agentWindow: { window: agentWin, isRecording: () => false },
    textEditMonitor: {
      captureTargetPid: async () => 123,
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      listRunningWindows: async () => [
        {
          pid: 555,
          appName: "Claude",
          bundleId: "com.anthropic.claudefordesktop",
          windowTitles: ["Claude"],
        },
      ],
    },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });

  const res = await manager.deliverAttachedCapture(eventFrom(agentWin), {
    target: "Claude",
    prompt: "Fix bug",
    includeScreenshot: true,
    newChat: true,
  });
  assert.equal(res.success, true);
  assert.equal(res.awaitingSelection, true);
  assert.equal(manager.pendingOpen?.initialNewChat, true);
});

test("open payload computes notch-safe topInsetPx on macOS and top-bar clearance on other platforms", async () => {
  try {
    // macOS with auto-hidden menu bar (workArea.y === 0): still clears the ~40px camera notch.
    mockDisplayWorkAreaY = 0;
    let opened = await openSession({ platform: "darwin" });
    assert.equal(opened.win.sent[0].payload.topInsetPx, 56);

    // macOS with a taller menu bar (44px): clears the full menu bar + 16px margin.
    mockDisplayWorkAreaY = 44;
    opened = await openSession({ platform: "darwin" });
    assert.equal(opened.win.sent[0].payload.topInsetPx, 60);

    // Windows/Linux without a top bar keeps the default 20px inset.
    mockDisplayWorkAreaY = 0;
    opened = await openSession({ platform: "win32" });
    assert.equal(opened.win.sent[0].payload.topInsetPx, 20);

    // Linux with a 32px top panel clears it with 16px margin.
    mockDisplayWorkAreaY = 32;
    opened = await openSession({ platform: "linux" });
    assert.equal(opened.win.sent[0].payload.topInsetPx, 48);
  } finally {
    mockDisplayWorkAreaY = undefined;
  }
});

test("open payload strips raw window titles, ignores pre-reveal confirm, and rejects recording outside deliver mode", async () => {
  createdWindows.length = 0;
  const wm = makeWindowManager({
    textEditMonitor: {
      captureTargetPid: async () => 123,
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      listRunningWindows: async () => [
        {
          pid: 123,
          appName: "Google Chrome",
          bundleId: "com.google.Chrome",
          windowTitles: ["Secret Salary Sheet - Claude - Google Chrome"],
        },
      ],
    },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });
  assert.equal(await manager.handleHotkey(), true);
  const win = createdWindows[0];
  const event = eventFrom(win);
  manager.markReady(event);

  const openPayload = win.sent[0].payload;
  // Raw window titles never cross main -> renderer IPC, while renderer fields (including sublabel)
  // are preserved and activeSession retains full metadata for main delivery.
  assert.ok(openPayload.targets.length > 0);
  for (const target of openPayload.targets) {
    assert.equal(typeof target.sublabel, "string");
    assert.ok(target.sublabel.length > 0);
    assert.equal("matchedTitle" in target, false);
    assert.equal("autoSubmitSafe" in target, false);
    assert.equal("pid" in target, false);
  }
  assert.ok(manager.activeSession.targets.some((t) => t.matchedTitle));

  // Second hotkey press before frame-ready reveal is ignored (no blind confirm).
  assert.equal(await manager.handleHotkey(), true);
  assert.equal(
    win.sent.some((msg) => msg.channel === "annotate-window-confirm"),
    false
  );

  // After reveal, second press confirms normally.
  manager.markFrameReady(event, openPayload.sessionId);
  assert.equal(await manager.handleHotkey(), true);
  assert.equal(
    win.sent.some((msg) => msg.channel === "annotate-window-confirm"),
    true
  );

  // After dismiss, late recording state is rejected.
  manager.dismiss();
  assert.equal(manager.setVoiceState(event, "recording", "late-attempt"), false);
  assert.equal(manager.isRecording(), false);
});

test("submit with includeScreenshot: false delivers text-only without PNG, skips saved capture, and rejects empty prompt", async () => {
  createdWindows.length = 0;
  let pastedText = null;
  let pastedImage = false;
  let pressedEnter = false;
  let savedCaptureCalled = false;
  const wm = makeWindowManager({
    textEditMonitor: {
      captureTargetPid: async () => 123,
      getTargetWindowBounds: async () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      listRunningWindows: async () => [
        {
          pid: 123,
          appName: "Cursor",
          bundleId: "com.todesktop.230313mzl4w4u92",
          windowTitles: ["Cursor"],
        },
      ],
      _readFrontmostPid: async () => 123,
      activateAppByPid: async () => true,
      raiseWindowByTitle: async () => true,
    },
  });
  const manager = new AnnotateWindowManager(wm, {
    platform: "darwin",
    clipboardManager: {
      pasteText: async (text) => {
        pastedText = text;
        return { pasted: true };
      },
      pasteImageAndText: async () => {
        pastedImage = true;
        return { pasted: true };
      },
      pressEnter: async () => {
        pressedEnter = true;
        return true;
      },
      writeText: async () => {},
    },
    databaseManager: {
      saveCapture: () => {
        savedCaptureCalled = true;
        return { id: 1 };
      },
    },
  });
  assert.equal(await manager.handleHotkey(), true);
  const win = createdWindows[0];
  const event = eventFrom(win);
  manager.markReady(event);
  const sessionId = win.sent[0].payload.sessionId;
  manager.markFrameReady(event, sessionId);

  // Empty transcript with includeScreenshot: false fails cleanly and leaves session open.
  const emptyRes = await manager.submit(event, {
    sessionId,
    includeScreenshot: false,
    transcript: "   ",
    targetId: "clipboard",
    autoSubmit: false,
  });
  assert.equal(emptyRes.success, false);
  assert.equal(emptyRes.error, "empty_prompt");
  assert.equal(manager.isOpen(), true);

  // Non-empty transcript delivers text-only via deliverTextToApp and skips image/capture save.
  const res = await manager.submit(event, {
    sessionId,
    includeScreenshot: false,
    transcript: "Summarize the deployment logs",
    targetId: "previous",
    autoSubmit: true,
    saveCapture: true,
  });
  assert.equal(res.success, true);
  assert.equal(res.delivered, true);
  assert.equal(res.deliveredVia, "text_only");
  assert.equal(res.autoSubmitted, true);
  assert.equal(pastedText, "Summarize the deployment logs");
  assert.equal(pastedImage, false);
  assert.equal(pressedEnter, true);
  assert.equal(savedCaptureCalled, false);
  assert.equal(manager.isOpen(), false);
});

test("submit with includeScreenshot: false targeting assistant-direct sends text without image attachment", async () => {
  createdWindows.length = 0;
  let deliveredCommand = null;
  const wm = makeWindowManager({
    agentWindow: {
      deliverCommand: async (cmd) => {
        deliveredCommand = cmd;
        return true;
      },
    },
  });
  const manager = new AnnotateWindowManager(wm, { platform: "darwin" });
  assert.equal(await manager.handleHotkey(), true);
  const win = createdWindows[0];
  const event = eventFrom(win);
  manager.markReady(event);
  const sessionId = win.sent[0].payload.sessionId;
  manager.markFrameReady(event, sessionId);

  const res = await manager.submit(event, {
    sessionId,
    includeScreenshot: false,
    transcript: "Draft a short reply",
    targetId: "assistant",
    autoSubmit: false,
  });
  assert.equal(res.success, true);
  assert.equal(res.delivered, true);
  assert.equal(res.mode, "assistant-direct");
  assert.equal(res.deliveredVia, "text_only");
  assert.deepEqual(deliveredCommand, { text: "Draft a short reply" });
});
