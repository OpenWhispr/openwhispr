const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const origLoad = Module._load;
const createdWindows = [];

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
        getDisplayMatching: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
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

test("a submit that ends the session resets the voice state", async () => {
  const stale = await openSession();
  assert.deepEqual(await stale.manager.submit(stale.event, { sessionId: "other" }), {
    success: false,
    error: "stale_session",
  });
  assert.equal(stale.manager.isRecording(), false);
  assert.equal(stale.manager.isOpen(), false);
  assert.equal(stale.win.isVisible(), false);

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
