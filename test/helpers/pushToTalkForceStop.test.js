const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// WindowManager pulls in electron and its sibling managers at require time; only
// the pieces the push-to-talk state machine touches need to behave.
const originalLoad = Module._load;
Module._load = function loadWindowManagerWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { on: () => undefined },
      screen: { on: () => undefined, getPrimaryDisplay: () => ({}) },
      BrowserWindow: class {},
      Menu: {},
      shell: {},
      dialog: {},
    };
  }
  if (request === "./debugLogger") {
    return { warn: () => undefined, debug: () => undefined, log: () => undefined };
  }
  if (request === "./hotkeyManager") {
    const FakeHotkeyManager = class {};
    FakeHotkeyManager.isGlobeLikeHotkey = () => false;
    return FakeHotkeyManager;
  }
  if (request === "./dragManager") return class {};
  if (request === "./menuManager") return {};
  if (request === "./devServerManager") {
    return {
      DEV_SERVER_PORT: 5173,
      DEV_SERVER_URL: "http://localhost:5173",
      getAppFilePath: () => ({ path: "/app/index.html", query: {} }),
      waitForDevServer: async () => undefined,
    };
  }
  if (request === "./dockManager") return {};
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  if (request === "./windowConfig") {
    return {
      MAIN_WINDOW_CONFIG: {},
      CONTROL_PANEL_CONFIG: {},
      NOTIFICATION_WINDOW_CONFIG: {},
      WINDOW_SIZES: { BASE: { width: 96, height: 96 } },
      ONBOARDING_WINDOW_SIZES: { COMPACT: {}, EXPANDED: {} },
      WindowPositionUtil: {
        setupAlwaysOnTop: () => undefined,
        clampToWorkArea: (b) => b,
        getMainWindowPosition: () => ({ x: 0, y: 0 }),
        getNotificationPosition: () => ({ x: 0, y: 0 }),
      },
      fitAssistantWindowToWorkArea: (s) => s,
      fitAssistantContentWindowToWorkArea: (h) => ({ width: 466, height: h }),
      fitDictationErrorWindowToWorkArea: (s) => s,
      fitDictationErrorContentWindowToWorkArea: (h) => ({ width: 466, height: h }),
      resolveHorizontalWindowDirection: () => "right",
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require("../../src/helpers/windowManager");
const HotkeyManager = require("../../src/helpers/hotkeyManager");
Module._load = originalLoad;

// Returns the manager plus the channels it pushed to the renderer, in order.
function makeManager() {
  const sent = [];
  const manager = new WindowManager();
  const hotkeyEvents = [];
  manager.hotkeyManager = {
    isInListeningMode: () => false,
    logHotkeyEvent: (...args) => hotkeyEvents.push(args),
  };
  // Before mainWindow is attached, so its own teardown sends stay out of `sent`.
  manager.setOnboardingActive(false);
  manager.mainWindow = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  manager.showDictationPanel = () => undefined;
  manager.isDictationProcessing = () => false;
  const hides = [];
  manager.hideDictationPanel = () => hides.push(true);
  return {
    manager,
    sent,
    hides,
    hotkeyEvents,
    channels: () => sent.map((entry) => entry.channel),
  };
}

function startPush(t) {
  const harness = makeManager();
  harness.manager.startMacCompoundPushToTalk("Control+Space");
  t.mock.timers.tick(150); // MIN_HOLD_DURATION_MS — recording actually begins
  assert.deepEqual(harness.channels(), ["prepare-dictation", "start-dictation"]);
  return harness;
}

test("a physical release stops dictation without reporting a forced stop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, channels } = startPush(t);
  manager.handleMacPushModifierUp("control");

  assert.deepEqual(channels(), ["prepare-dictation", "start-dictation", "stop-dictation"]);
});

// Driven through the real ceiling rather than by calling forceStop directly, so
// the "timeout" argument at the timer itself stays pinned.
test("the macOS compound ceiling reports a forced stop on the same channel", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const harness = makeManager();
  harness.manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(150);
  assert.deepEqual(harness.channels(), ["prepare-dictation", "start-dictation"]);

  t.mock.timers.tick(300_000);

  assert.deepEqual(harness.channels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-force-stopped",
    "stop-dictation",
  ]);
  assert.deepEqual(harness.sent.at(-2).payload, { reason: "timeout" });
});

// globalShortcut reports the press but never the release, so the modifier release
// that ends the hold is what tells the debug log the key came up.
test("releasing a macOS compound hold logs the hotkey's release", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const harness = makeManager();
  harness.manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(150);
  harness.manager.handleMacPushModifierUp("shift");
  harness.manager.handleMacPushModifierUp("control");

  assert.deepEqual(harness.hotkeyEvents, [["macos-native", "up", "Control+Option"]]);
  assert.equal(harness.channels().at(-1), "stop-dictation");
});

// The transcript arrives seconds after the stop and is surfaced by a toast inside
// this window, so hiding it here would render the recovery pill invisibly.
test("a forced stop leaves the window up for the transcript still being processed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const mac = makeManager();
  mac.manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(150);
  t.mock.timers.tick(300_000);
  assert.deepEqual(mac.hides, [], "macOS compound");
});

// The complementary half: with nothing being transcribed there is no pill to
// keep the window open for, so it still goes away.
test("a forced stop before recording began still hides the window", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const mac = makeManager();
  mac.manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(100); // still inside MIN_HOLD_DURATION_MS
  mac.manager.forceStopMacCompoundPush("timeout");

  assert.deepEqual(mac.channels(), [
    "prepare-dictation",
    "dictation-force-stopped",
    "cancel-dictation-preparation",
  ]);
  assert.deepEqual(mac.hides, [true]);
});

function installCaptureHandler(manager, globalShortcut = {}) {
  manager.hotkeyManager = new HotkeyManager();
  manager.hotkeyManager.currentHotkey = "RightControl";
  manager._cachedActivationMode = "push";
  const owner = {
    windowManager: manager,
  };
  const handlers = new Map();
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const start = source.indexOf('    ipcMain.handle("set-hotkey-listening-mode"');
  const end = source.indexOf('    ipcMain.handle("get-hotkey-mode-info"', start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(`(function () { ${source.slice(start, end)} }).call(owner)`, {
    owner,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), emit() {} },
    BrowserWindow: { fromWebContents: () => ({}) },
    debugLogger: { log() {}, warn() {} },
    require(name) {
      if (name === "./hotkeyManager") return HotkeyManager;
      if (name === "electron") return { globalShortcut };
      throw new Error(`Unexpected capture dependency: ${name}`);
    },
  });
  const handler = handlers.get("set-hotkey-listening-mode");
  return (enabled) => handler({ sender: {} }, enabled);
}

test("capture leaves a macOS compound hold intact", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const { manager, channels } = makeManager();
  const setCapture = installCaptureHandler(manager);
  manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(150);
  const activePush = manager.macCompoundPushState;
  await setCapture(true);
  await setCapture(false);
  assert.equal(manager.macCompoundPushState, activePush);
  assert.deepEqual(channels(), ["prepare-dictation", "start-dictation"]);
});

test("capture restores modifier-only accelerators and leaves native slots alone", async () => {
  const { manager } = makeManager();
  const active = new Set(["Control+Alt"]);
  const setCapture = installCaptureHandler(manager, {
    isRegistered: (key) => active.has(key),
    unregister: (key) => active.delete(key),
  });
  const hotkeys = manager.hotkeyManager;
  hotkeys.slots.set("dictation", {
    hotkeys: ["Control+Alt", "RightOption", "GLOBE"],
    accelerators: ["Control+Alt", null, null],
  });
  hotkeys.registerGlobalShortcut = (accelerator) => {
    active.add(accelerator);
    return true;
  };
  await setCapture(true);
  assert.deepEqual([...active], []);
  await setCapture(false);
  assert.deepEqual([...active], ["Control+Alt"]);
});
