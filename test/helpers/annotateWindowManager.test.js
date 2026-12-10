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
    this.webContents = {
      mainFrame: { id: "main-frame" },
      send: (channel, payload) => this.sent.push({ channel, payload }),
      on: () => {},
    };
    createdWindows.push(this);
  }
  setContentProtection() {}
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
Module._load = origLoad;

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
  assert.equal(win.isVisible(), true);

  // Ready flushes pending open payload.
  const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const bogusEvent = { sender: {}, senderFrame: {} };
  manager.markReady(validEvent);
  assert.equal(win.sent.length, 1);
  assert.equal(win.sent[0].channel, "annotate-window-open");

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
