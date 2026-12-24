const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

// Same stub set as windowManagerMeetingNotification.test.js: WindowManager
// pulls in electron + sibling managers at require time.
// Each WindowManager registers its own before-quit listener here.
const appListeners = [];
const originalLoad = Module._load;
Module._load = function loadWindowManagerWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { on: (event, listener) => appListeners.push({ event, listener }) },
      screen: {
        getPrimaryDisplay: () => ({}),
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        on: () => undefined,
      },
      BrowserWindow: class FakeBrowserWindow {
        constructor(options) {
          this.options = options;
          this.protectionCalls = [];
          this.closeCalls = 0;
          this.setBoundsCalls = 0;
          this.visible = false;
          this.bounds = { x: 0, y: 0, width: 0, height: 0 };
          this.windowListeners = new Map();
          this.sent = [];
          this.webContentsListeners = new Map();
          this.webContents = {
            on: (event, listener) => this.webContentsListeners.set(event, listener),
            send: (channel, payload) => this.sent.push({ channel, payload }),
          };
        }
        on(event, listener) {
          this.windowListeners.set(event, listener);
        }
        setContentProtection(value) {
          this.protectionCalls.push(value);
        }
        setIgnoreMouseEvents() {}
        loadFile() {
          return Promise.resolve();
        }
        loadURL() {
          return Promise.resolve();
        }
        isDestroyed() {
          return false;
        }
        close() {
          this.closeCalls += 1;
          this.windowListeners.get("closed")?.();
        }
        getBounds() {
          return this.bounds;
        }
        setBounds(nextBounds) {
          this.bounds = nextBounds;
          this.setBoundsCalls += 1;
        }
        isVisible() {
          return this.visible;
        }
        showInactive() {
          this.visible = true;
        }
        hide() {
          this.visible = false;
        }
        moveTop() {}
      },
      shell: {},
      dialog: {},
    };
  }
  if (request === "./debugLogger")
    return { warn: () => undefined, debug: () => undefined, log: () => undefined };
  if (request === "./hotkeyManager") {
    const FakeHotkeyManager = class {
      unregisterAll() {}
      isInListeningMode() {
        return false;
      }
      getSlotHotkeys() {
        return [];
      }
    };
    FakeHotkeyManager.isGlobeLikeHotkey = () => false;
    return FakeHotkeyManager;
  }
  if (request === "./dragManager")
    return class {
      cleanup() {}
      async startWindowDrag() {
        return { success: true };
      }
      async stopWindowDrag() {
        return { success: true };
      }
    };
  if (request === "./menuManager") {
    return { setupMainMenu() {}, setupControlPanelMenu() {} };
  }
  if (request === "./devServerManager")
    return {
      DEV_SERVER_PORT: 5173,
      DEV_SERVER_URL: "http://localhost:5173",
      getAppUrl: () => null,
      getAppFilePath: () => ({ path: "/app/index.html", query: {} }),
      waitForDevServer: async () => undefined,
    };
  if (request === "./dockManager") return {};
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  if (request === "./linuxWindowInputRegion") {
    return {
      createLinuxWindowInputRegion: () => ({
        focus: async () => undefined,
        stop: () => undefined,
      }),
    };
  }
  if (request === "./windowConfig") {
    return {
      MAIN_WINDOW_CONFIG: {},
      CONTROL_PANEL_CONFIG: {},
      NOTIFICATION_WINDOW_CONFIG: {},
      WINDOW_SIZES: { BASE: { width: 96, height: 96 } },
      ONBOARDING_WINDOW_SIZES: {
        COMPACT: { width: 480, height: 624 },
        EXPANDED: { width: 1000, height: 740 },
      },
      WindowPositionUtil: {
        setupAlwaysOnTop: () => undefined,
        clampToWorkArea: (b) => b,
        getMainWindowPosition: (_display, size) => ({ x: 0, y: 0, ...size }),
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
Module._load = originalLoad;

function fakeWindow({ visible, focused = false }) {
  const calls = [];
  let isVisible = visible;
  let isFocused = focused;
  return {
    calls,
    window: {
      isDestroyed: () => false,
      isVisible: () => isVisible,
      isMinimized: () => false,
      showInactive: () => {
        isVisible = true;
        calls.push("showInactive");
      },
      show: () => {
        isVisible = true;
        calls.push("show");
      },
      hide: () => {
        isVisible = false;
        calls.push("hide");
      },
      focus: () => calls.push("focus"),
      // Like Electron, blur() clears the flag even where X focus stays put.
      blur: () => {
        isFocused = false;
        calls.push("blur");
      },
      isFocused: () => isFocused,
      setFocusable: (value) => calls.push(`focusable:${value}`),
      setContentProtection: () => undefined,
      getBounds: () => ({ x: 0, y: 0, width: 96, height: 96 }),
    },
  };
}

function makeManager(windowState) {
  const manager = new WindowManager();
  manager.setOnboardingActive(false);
  const fake = fakeWindow(windowState);
  manager.mainWindow = fake.window;
  manager.enforceMainWindowOnTop = () => undefined;
  manager._notifyMainWindowHorizontalDirection = () => undefined;
  return { manager, calls: fake.calls };
}

// Assistant replies can carry links an injected prompt chose, so an overlay
// window hands them to the browser like the control panel instead of opening
// an in-app window, and never passes a local path to the OS.
test("overlay links open in the browser, never an in-app window or a local file", () => {
  const manager = new WindowManager();
  const opened = [];
  manager.openExternalUrl = (url) => opened.push(url);
  const listeners = new Map();
  let openHandler;
  const window = {
    webContents: {
      on: (event, listener) => listeners.set(event, listener),
      setWindowOpenHandler: (handler) => {
        openHandler = handler;
      },
    },
  };

  manager.registerExternalLinkHandlers(window, false);

  for (const url of [
    "https://attacker.example/chart.png",
    "mailto:someone@example.com",
    "file:///C:/Windows/System32/cmd.exe",
    "javascript:alert(1)",
  ]) {
    assert.deepEqual(openHandler({ url }), { action: "deny" });
  }
  assert.deepEqual(opened, ["https://attacker.example/chart.png", "mailto:someone@example.com"]);

  opened.length = 0;
  let prevented = 0;
  const event = { preventDefault: () => (prevented += 1) };
  // The window's own URL, built like the manager builds it: on Windows the
  // stubbed "/app/index.html" gains the current drive letter.
  listeners.get("will-navigate")(event, `${pathToFileURL("/app/index.html").href}?panel=false`);
  listeners.get("will-navigate")(event, "https://attacker.example/");
  listeners.get("will-navigate")(event, "file:///C:/Windows/System32/cmd.exe");
  assert.equal(prevented, 2, "only the app's own reload may navigate the window");
  assert.deepEqual(opened, ["https://attacker.example/"]);
});

test("live transcript updates do not restack an already visible dictation window", async () => {
  const manager = new WindowManager();
  const calls = [];
  manager.setOnboardingActive(false);
  manager.mainWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    showInactive: () => calls.push("showInactive"),
    webContents: { send: () => undefined },
  };
  manager.enforceMainWindowOnTop = () => calls.push("onTop");

  await manager.showTranscriptionPreview("one");
  await manager.showTranscriptionPreview("two");

  assert.deepEqual(calls, []);
});

test("the first live transcript update still surfaces a hidden dictation window", async () => {
  const manager = new WindowManager();
  const calls = [];
  manager.setOnboardingActive(false);
  manager.mainWindow = {
    isDestroyed: () => false,
    isVisible: () => false,
    showInactive: () => calls.push("showInactive"),
    webContents: { send: () => undefined },
  };
  manager.enforceMainWindowOnTop = () => calls.push("onTop");

  await manager.showTranscriptionPreview("hello");

  assert.deepEqual(calls, ["showInactive", "onTop"]);
});

test("compact onboarding exposes the complete window-control contract", () => {
  const manager = new WindowManager();
  const state = {};
  const win = {
    getBounds: () => ({ x: 0, y: 0, width: 480, height: 624 }),
    setResizable: (value) => {
      state.resizable = value;
    },
    setMinimizable: (value) => {
      state.minimizable = value;
    },
    setMaximizable: (value) => {
      state.maximizable = value;
    },
    setClosable: (value) => {
      state.closable = value;
    },
    setFullScreenable: (value) => {
      state.fullScreenable = value;
    },
    setMinimumSize: (width, height) => {
      state.minimumSize = { width, height };
    },
    setWindowButtonVisibility: () => undefined,
  };

  manager._applyOnboardingWindowChrome(win, "compact");

  assert.deepEqual(state, {
    resizable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    fullScreenable: false,
    minimumSize: { width: 480, height: 624 },
  });
});

test("compact macOS onboarding shows the native traffic lights", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });

  try {
    const manager = new WindowManager();
    let buttonsVisible = false;
    const win = {
      getBounds: () => ({ x: 0, y: 0, width: 480, height: 624 }),
      setResizable: () => undefined,
      setMinimizable: () => undefined,
      setMaximizable: () => undefined,
      setClosable: () => undefined,
      setFullScreenable: () => undefined,
      setMinimumSize: () => undefined,
      setWindowButtonVisibility: (visible) => {
        buttonsVisible = visible;
      },
    };

    manager._applyOnboardingWindowChrome(win, "compact");

    assert.equal(buttonsVisible, true);
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
  }
});

for (const platform of ["linux", "win32"]) {
  test(`${platform} starts native listeners after registration without a fixed delay`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    t.after(() => Object.defineProperty(process, "platform", originalPlatform));
    const manager = new WindowManager();
    manager.mainWindow = { isDestroyed: () => false };
    let finishRegistration;
    manager.hotkeyManager.registrationReady = new Promise((resolve) => {
      finishRegistration = resolve;
    });
    let keys = ["Control+Space"];
    const calls = [];
    manager.hotkeyManager.getNativeListenerKeys = () => keys;
    manager.hotkeyManager.isUsingNativeShortcut = () => false;
    manager.linuxKeyManager = manager.windowsKeyManager = {
      setKeys: (watched) => calls.push(watched),
    };

    manager.reconcileNativeKeyListeners();
    assert.deepEqual(calls, [], "no listener before its dispatch handlers are installed");
    const startup = manager.initializeNativeKeyListeners();
    assert.deepEqual(calls, [], "wait for the saved dictation key, not the placeholder");
    keys = ["Control+Shift+Space", "RightControl"];
    finishRegistration();
    await startup;
    assert.deepEqual(calls, [keys], "start with the current slots as soon as registration settles");
  });

  for (const blockedBy of ["quit", "capture", "destroyed window"]) {
    test(`${platform} does not start native listeners after ${blockedBy} during registration`, async (t) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      t.after(() => Object.defineProperty(process, "platform", originalPlatform));
      const manager = new WindowManager();
      manager.mainWindow = { isDestroyed: () => blockedBy === "destroyed window" };
      let finishRegistration;
      manager.hotkeyManager.registrationReady = new Promise((resolve) => {
        finishRegistration = resolve;
      });
      const calls = [];
      manager.hotkeyManager.getNativeListenerKeys = () => ["Control+Space"];
      manager.hotkeyManager.isUsingNativeShortcut = () => false;
      manager.linuxKeyManager = manager.windowsKeyManager = { setKeys: (keys) => calls.push(keys) };
      const startup = manager.initializeNativeKeyListeners();
      if (blockedBy === "quit") manager.isQuitting = true;
      if (blockedBy === "capture") manager.hotkeyManager.isInListeningMode = () => true;
      finishRegistration();
      await startup;
      assert.deepEqual(calls, []);
      if (blockedBy === "capture") {
        manager.hotkeyManager.isInListeningMode = () => false;
        manager.reconcileNativeKeyListeners();
        assert.deepEqual(calls, [["Control+Space"]], "capture exit can restore listeners");
      }
    });
  }
}

test("native Linux push-to-talk keeps only the dictation low-level listener", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });

  try {
    const manager = new WindowManager();
    let reconciledKeys = null;
    manager.mainWindow = { isDestroyed: () => false };
    manager.hotkeyManager = {
      setActivationMode: async () => true,
      isInListeningMode: () => false,
      isUsingNativeShortcut: () => true,
      getNativeListenerKeys: () => ["Control+Space", "Control+Shift+Space"],
      slotHasHotkey: (slot, key) => slot === "dictation" && key === "Control+Space",
    };
    await manager.setActivationModeCache("push");
    manager._nativeKeyListenersReady = true;
    manager.linuxKeyManager = {
      setKeys: (keys) => {
        reconciledKeys = keys;
      },
    };

    manager._nativeKeyListenersReady = true;
    manager.reconcileNativeKeyListeners();

    assert.deepEqual(reconciledKeys, ["Control+Space"]);
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
  }
});

test("a zero-movement click does not mark the pill as manually positioned", async () => {
  const { manager } = makeManager({ visible: true });
  await manager.startWindowDrag();
  await manager.stopWindowDrag();
  assert.equal(manager._mainWindowPlacementCoordinator.hasManualPosition(), false);
});

test("stopWindowDrag without a matching startWindowDrag never latches manual positioning", async () => {
  const { manager } = makeManager({ visible: true });
  await manager.stopWindowDrag();
  assert.equal(manager._mainWindowPlacementCoordinator.hasManualPosition(), false);
});

test("sub-threshold click jitter (<= 5px) does not mark the pill as manually positioned", async () => {
  const { manager } = makeManager({ visible: true });
  let bounds = { x: 100, y: 200, width: 96, height: 96 };
  manager.mainWindow.getBounds = () => bounds;
  await manager.startWindowDrag();
  bounds = { x: 104, y: 203, width: 96, height: 96 };
  await manager.stopWindowDrag();
  assert.equal(manager._mainWindowPlacementCoordinator.hasManualPosition(), false);
});

test("a real drag marks the pill as manually positioned", async () => {
  const { manager } = makeManager({ visible: true });
  let bounds = { x: 0, y: 0, width: 96, height: 96 };
  manager.mainWindow.getBounds = () => bounds;
  await manager.startWindowDrag();
  bounds = { x: 120, y: 40, width: 96, height: 96 };
  await manager.stopWindowDrag();
  assert.equal(manager._mainWindowPlacementCoordinator.hasManualPosition(), true);
});

test("prepare-dictation goes out only for a press the onboarding demo allows", () => {
  const manager = new WindowManager();
  manager.hotkeyManager = { isInListeningMode: () => false };
  const sent = [];
  manager.mainWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    showInactive: () => undefined,
    hide: () => undefined,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  manager.beginOnboardingDemo("assistant");
  sent.length = 0;

  manager.sendPrepareDictation();
  manager.sendPrepareDictation({ inputKind: "assistant" });

  assert.deepEqual(sent, [{ channel: "prepare-dictation", payload: undefined }]);
});

// The normal app: onboarding is over.
function normalWindowManager() {
  const manager = new WindowManager();
  manager.setOnboardingActive(false);
  return manager;
}

// The tray's (and the pill menu's) Ask assistant opens the agent window to its
// composer; the dictation pill is neither shown nor focused for it.
test("Ask assistant opens the agent window, never the dictation pill", () => {
  const events = [];
  const manager = normalWindowManager();
  manager.mainWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    focus: () => events.push("focus"),
    show: () => events.push("show"),
    showInactive: () => events.push("show"),
    webContents: { send: (channel) => events.push(channel) },
  };
  manager.agentWindow = { open: (options) => events.push(["agent", options]) };
  manager.openAgentWindow();
  assert.deepEqual(events, [["agent", { layout: "typing" }]]);
});

// Every voice-assistant press ends in sendToggleVoiceAgent: during onboarding
// it records in the dictation window for the assistant demo, and otherwise it
// is the agent window's.
test("agent hotkey presses reach the agent window, except onboarding's demo", () => {
  const events = [];
  const fakeMainWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    showInactive: () => undefined,
    hide: () => undefined,
    webContents: { send: (channel) => events.push(["main", channel]) },
  };
  const agentWindow = {
    handleHotkey: () => events.push(["agent", "hotkey"]),
    isRecording: () => false,
  };

  const onboarding = new WindowManager();
  onboarding.mainWindow = fakeMainWindow;
  onboarding.agentWindow = agentWindow;
  onboarding.beginOnboardingDemo("assistant");
  events.length = 0;
  onboarding.sendToggleVoiceAgent();
  assert.deepEqual(events, [
    ["main", "prepare-dictation"],
    ["main", "toggle-voice-agent"],
  ]);

  events.length = 0;
  const manager = normalWindowManager();
  manager.mainWindow = fakeMainWindow;
  manager.agentWindow = agentWindow;
  manager.sendToggleVoiceAgent();
  assert.deepEqual(events, [["agent", "hotkey"]]);
});

test("while the agent window records, every dictation press is held off", () => {
  const sent = [];
  const userRecording = [];
  const manager = normalWindowManager();
  manager.mainWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    showInactive: () => undefined,
    webContents: { send: (channel) => sent.push(channel) },
  };
  manager.meetingDetectionEngine = { setUserRecording: (value) => userRecording.push(value) };
  manager.showDictationPanel = () => undefined;
  let agentRecording = true;
  manager.agentWindow = { isRecording: () => agentRecording };

  manager.sendToggleDictation();
  manager.sendToggleTranslation();
  manager.sendStartDictation();
  assert.deepEqual(sent, []);

  manager.syncUserRecording();
  agentRecording = false;
  manager.syncUserRecording();
  assert.deepEqual(userRecording, [true, false]);
  manager.sendToggleDictation();
  assert.ok(sent.includes("toggle-dictation"));
});

test("idle-only hide refuses to hide the dictation pill while a dictation is active", () => {
  const manager = normalWindowManager();
  const fake = fakeWindow({ visible: true });
  manager.mainWindow = fake.window;

  manager.setDictationLifecycleState("preparing", "attempt-1");
  manager.hideDictationPanel({ onlyIfIdle: true });
  assert.equal(fake.window.isVisible(), true);

  manager.setDictationLifecycleState("recording", "attempt-1");
  manager.hideDictationPanel({ onlyIfIdle: true });
  assert.equal(fake.window.isVisible(), true);

  manager.setDictationLifecycleState("idle", "attempt-1");
  manager.hideDictationPanel({ onlyIfIdle: true });
  assert.equal(fake.window.isVisible(), false);
});

// A tap-mode stop press must paste back into the app the dictation started in,
// even when the user switched apps while speaking.
const EDITOR_PID = 1111;
const BROWSER_PID = 2222;

// TextEditMonitor as the dictation sees it: every capture reads the app in front.
function fakeTargetMonitor(frontmostPid) {
  return {
    frontmostPid,
    lastTargetPid: null,
    captures: 0,
    captureTargetPid() {
      this.captures += 1;
      this.lastTargetPid = this.frontmostPid;
      return Promise.resolve(this.lastTargetPid);
    },
  };
}

function dictationManager(monitor, activationMode = "tap") {
  const { manager } = makeManager({ visible: true });
  const sent = [];
  manager.mainWindow.webContents = { send: (channel) => sent.push(channel) };
  manager.hotkeyManager = { isInListeningMode: () => false };
  manager.textEditMonitor = monitor;
  manager._cachedActivationMode = activationMode;
  manager._repositionToActiveDisplay = async () => undefined;
  return { manager, sent };
}

function startRecording(manager, attempt) {
  manager.setDictationLifecycleState("preparing", attempt);
  manager.setDictationLifecycleState("recording", attempt);
}

function finishDictation(manager, attempt) {
  manager.setDictationLifecycleState("processing", attempt);
  manager.setDictationLifecycleState("idle", attempt);
}

test("a tap stop press keeps the app the dictation started in", () => {
  const monitor = fakeTargetMonitor(EDITOR_PID);
  const { manager, sent } = dictationManager(monitor);

  manager.sendToggleDictation();
  startRecording(manager, "attempt-1");
  monitor.frontmostPid = BROWSER_PID;
  manager.sendToggleDictation();

  assert.equal(monitor.lastTargetPid, EDITOR_PID);
  assert.equal(monitor.captures, 1);
  assert.equal(sent.filter((channel) => channel === "toggle-dictation").length, 2);
});

test("a tap start after a dictation ends captures the app in front now", () => {
  const monitor = fakeTargetMonitor(EDITOR_PID);
  const { manager } = dictationManager(monitor);

  manager.sendToggleDictation();
  startRecording(manager, "attempt-1");
  manager.sendToggleDictation();
  finishDictation(manager, "attempt-1");
  monitor.frontmostPid = BROWSER_PID;
  manager.sendToggleDictation();

  assert.equal(monitor.lastTargetPid, BROWSER_PID);
});

test("a tap stop press captures the app in front when none was captured", () => {
  const monitor = fakeTargetMonitor(BROWSER_PID);
  const { manager } = dictationManager(monitor);

  startRecording(manager, "attempt-1");
  manager.sendToggleDictation();

  assert.equal(monitor.lastTargetPid, BROWSER_PID);
  assert.equal(monitor.captures, 1);
});

function transformManager() {
  const monitor = fakeTargetMonitor(EDITOR_PID);
  const { manager } = dictationManager(monitor);
  const sent = [];
  manager.mainWindow.webContents = { send: (...args) => sent.push(args) };
  manager.agentWindow = { blocksSelectionTransforms: () => false, isRecording: () => false };
  return { manager, monitor, sent };
}

test("a transform press names its transform once the app in front is captured", async () => {
  const { manager, monitor, sent } = transformManager();
  monitor.captureTargetPid = async () => {
    assert.deepEqual(sent, [], "the renderer reads the selection of the captured app");
    monitor.lastTargetPid = EDITOR_PID;
  };

  await manager.sendRunTransform("polish");

  assert.equal(monitor.lastTargetPid, EDITOR_PID);
  assert.deepEqual(sent, [["run-transform", { transformId: "polish" }]]);
});

for (const [when, block] of [
  ["during onboarding", (manager) => (manager._onboardingActive = true)],
  ["while a hotkey is being recorded", (m) => (m.hotkeyManager.isInListeningMode = () => true)],
  ["during a dictation", (manager) => startRecording(manager, "attempt-1")],
  [
    "while the agent window needs the selection or the keyboard",
    (manager) => (manager.agentWindow.blocksSelectionTransforms = () => true),
  ],
]) {
  test(`a transform press does nothing ${when}`, async () => {
    const { manager, monitor, sent } = transformManager();
    block(manager);

    await manager.sendRunTransform("polish");

    assert.equal(monitor.captures, 0);
    assert.deepEqual(
      sent.filter(([channel]) => channel === "run-transform"),
      []
    );
  });
}

for (const visible of [false, true]) {
  test(`a transform dropped while the app is captured leaves a ${visible ? "visible" : "hidden"} pill as it was`, async () => {
    const { manager, monitor, sent } = transformManager();
    if (!visible) manager.mainWindow.hide();
    let shownDuringCapture;
    monitor.captureTargetPid = async () => {
      await Promise.resolve();
      shownDuringCapture = manager.mainWindow.isVisible();
      manager.hotkeyManager.isInListeningMode = () => true;
    };

    await manager.sendRunTransform("polish");

    assert.deepEqual(sent, []);
    assert.equal(shownDuringCapture, true);
    assert.equal(manager.mainWindow.isVisible(), visible);
  });
}

// Runs main.js's macOS native hotkey handlers (Globe, right-side modifiers,
// mouse buttons) against a real WindowManager.
function loadMacHotkeyHandlers({ manager, monitor, hotkey }) {
  const main = fs
    .readFileSync(path.join(__dirname, "../../main.js"), "utf8")
    .replace(/\r\n/g, "\n");
  const start = main.indexOf(
    '  if (process.platform === "darwin") {\n    const { isGlobeLikeHotkey, isMouseButtonHotkey }'
  );
  assert.notEqual(start, -1);
  const block = main.slice(start, main.indexOf("\n  }\n", start) + "\n  }\n".length);
  const globeKeyManager = new EventEmitter();
  globeKeyManager.start = () => undefined;
  globeKeyManager.setConfiguration = () => undefined;
  const timers = [];
  const clock = { now: 1_000_000 };
  vm.runInNewContext(block, {
    process: { platform: "darwin" },
    require: (request) => {
      assert.equal(request, "./src/helpers/hotkeyManager");
      return {
        isGlobeLikeHotkey: (key) => key === "GLOBE" || key === "Fn",
        isMouseButtonHotkey: (key) => /^MouseButton[45]$/i.test(key || ""),
      };
    },
    Date: { now: () => clock.now },
    setTimeout: (callback) => timers.push(callback),
    globeKeyManager,
    hotkeyManager: {
      getCurrentHotkey: () => hotkey,
      getSlotHotkeys: (slot) => (slot === "dictation" ? [hotkey] : []),
      slotHasHotkey: (slot, key) => slot === "dictation" && key === hotkey,
      logHotkeyEvent: () => undefined,
      isInListeningMode: () => false,
      on: () => undefined,
    },
    windowManager: manager,
    textEditMonitor: monitor,
    isLiveWindow: (candidate) => Boolean(candidate) && !candidate.isDestroyed(),
    debugLogger: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    clipboardManager: {},
    ipcMain: { on: () => undefined, handle: () => undefined },
    macAccessibilityFeaturesReady: false,
    startMacAccessibilityFeatures: null,
    syncMacNativeHotkeyConfiguration: () => undefined,
  });
  return {
    globeKeyManager,
    clock,
    runTimers: () => timers.splice(0).forEach((callback) => callback()),
  };
}

const MAC_NATIVE_HOTKEYS = [
  { hotkey: "RightOption", down: "right-modifier-down", up: "right-modifier-up" },
  { hotkey: "GLOBE", down: "globe-down", up: "globe-up" },
  { hotkey: "MouseButton4", down: "mouse-button-down", up: "mouse-button-up" },
];

for (const { hotkey, down } of MAC_NATIVE_HOTKEYS) {
  test(`a ${hotkey} tap stop pastes back into the app the dictation started in`, () => {
    const monitor = fakeTargetMonitor(EDITOR_PID);
    const { manager, sent } = dictationManager(monitor);
    const { globeKeyManager } = loadMacHotkeyHandlers({ manager, monitor, hotkey });

    globeKeyManager.emit(down, hotkey);
    startRecording(manager, "attempt-1");
    monitor.frontmostPid = BROWSER_PID;
    globeKeyManager.emit(down, hotkey);

    assert.equal(monitor.lastTargetPid, EDITOR_PID);
    assert.equal(monitor.captures, 1);
    assert.equal(sent.filter((channel) => channel === "toggle-dictation").length, 2);
  });
}

for (const { hotkey, down, up } of MAC_NATIVE_HOTKEYS) {
  test(`${hotkey} push-to-talk captures the app in front at each press, never at release`, () => {
    const monitor = fakeTargetMonitor(EDITOR_PID);
    const { manager, sent } = dictationManager(monitor, "push");
    const { globeKeyManager, clock, runTimers } = loadMacHotkeyHandlers({
      manager,
      monitor,
      hotkey,
    });

    globeKeyManager.emit(down, hotkey);
    runTimers();
    startRecording(manager, "attempt-1");
    const capturesWhileHeld = monitor.captures;
    monitor.frontmostPid = BROWSER_PID;
    globeKeyManager.emit(up, hotkey);

    assert.ok(sent.includes("start-dictation"));
    assert.ok(sent.includes("stop-dictation"));
    assert.equal(monitor.lastTargetPid, EDITOR_PID);
    assert.equal(monitor.captures, capturesWhileHeld);

    finishDictation(manager, "attempt-1");
    clock.now += 1000;
    globeKeyManager.emit(down, hotkey);
    assert.equal(monitor.lastTargetPid, BROWSER_PID);
  });
}

test("refreshing the UI language refreshes dictation, control panel, and assistant windows", () => {
  const manager = new WindowManager();
  let refreshes = 0;
  const titles = { main: null, controlPanel: null };
  manager.agentWindow = { refreshLocalizedUi: () => refreshes++ };
  manager.mainWindow = {
    isDestroyed: () => false,
    setTitle: (title) => {
      titles.main = title;
    },
  };
  manager.controlPanelWindow = {
    isDestroyed: () => false,
    setTitle: (title) => {
      titles.controlPanel = title;
    },
  };
  manager.refreshLocalizedUi();
  assert.equal(refreshes, 1);
  assert.equal(titles.main, "window.voiceRecorderTitle");
  assert.equal(titles.controlPanel, "window.controlPanelTitle");
});

test("unavailable dictation and control panel windows return a localized message", async () => {
  const manager = new WindowManager();
  manager.mainWindow = null;
  manager.controlPanelWindow = null;
  const expected = { success: false, message: "window.unavailable" };
  assert.deepEqual(manager.resizeMainWindow("BASE"), expected);
  assert.deepEqual(manager.resizeAssistantWindowToContent(100), expected);
  assert.deepEqual(manager.resizeDictationErrorWindowToContent(100), expected);
  assert.deepEqual(await manager.startControlPanelDrag(), expected);
});

test("sendRunTransform skips during active push-to-talk hold and re-checks guards after awaiting targetPid", async () => {
  const { manager } = makeManager({ visible: false, focused: false });
  const sent = [];
  manager.mainWindow.webContents = { send: (channel, payload) => sent.push([channel, payload]) };
  manager.showDictationPanel = () => undefined;

  manager.macCompoundPushState = { active: true };
  await manager.sendRunTransform("polish");
  assert.deepEqual(sent, []);
  manager.macCompoundPushState = { active: false };

  let resolveTargetPid;
  manager.textEditMonitor = {
    captureTargetPid: () =>
      new Promise((resolve) => {
        resolveTargetPid = resolve;
      }),
  };

  const pending = manager.sendRunTransform("polish");
  manager.setOnboardingActive(true);
  resolveTargetPid(1234);
  await pending;

  assert.deepEqual(
    sent.filter(([channel]) => channel === "run-transform"),
    [],
    "onboarding starting during target capture blocks run-transform"
  );
});

function meetingPillManager({ visible }) {
  const { manager, calls } = makeManager({ visible });
  const sent = [];
  manager.mainWindow.webContents = { send: (channel, payload) => sent.push({ channel, payload }) };
  manager._repositionToActiveDisplay = async () => undefined;
  return { manager, calls, sent };
}

const MEETING = { active: true, generation: 1, micMuted: false };
const MEETING_OVER = { active: false, generation: 1, micMuted: false };

// While a meeting records, the pill is its only indicator outside the control
// panel: dictation's own hides (a short push-to-talk tap, auto-hide) leave it
// up, and only the user's explicit hide takes it down for the session.
test("a recording meeting shows the pill and keeps it through every hide but the user's", () => {
  const { manager, sent } = meetingPillManager({ visible: false });

  manager.setMeetingIndicatorState(MEETING);
  assert.equal(manager.mainWindow.isVisible(), true);
  const shown = { ...MEETING, hiddenByUser: false };
  assert.deepEqual(sent[0], { channel: "meeting-indicator-changed", payload: shown });
  assert.deepEqual(manager.getMeetingIndicatorState(), shown);

  manager.macCompoundPushState = { active: true, isRecording: false };
  manager.forceStopMacCompoundPush("manual");
  assert.equal(manager.mainWindow.isVisible(), true);
  manager.hideDictationPanel({ onlyIfIdle: true });
  manager.hideDictationPanel();
  assert.equal(manager.mainWindow.isVisible(), true);

  manager.hideDictationPanel({ reason: "user" });
  assert.equal(manager.mainWindow.isVisible(), false);

  // A dictation still brings the pill back, and its hides work as before.
  manager.showDictationPanel();
  manager.hideDictationPanel({ onlyIfIdle: true });
  assert.equal(manager.mainWindow.isVisible(), false);

  manager.setMeetingIndicatorState(MEETING_OVER);
  assert.deepEqual(sent.at(-1), {
    channel: "meeting-indicator-changed",
    payload: { ...MEETING_OVER, hiddenByUser: false },
  });
  manager.setMeetingIndicatorState({ ...MEETING, generation: 2 });
  assert.equal(manager.mainWindow.isVisible(), true);
  manager.hideDictationPanel();
  assert.equal(manager.mainWindow.isVisible(), true);

  manager.setMeetingIndicatorState({ ...MEETING_OVER, generation: 2 });
  manager.hideDictationPanel();
  assert.equal(manager.mainWindow.isVisible(), false);
});

test("a hidden pill comes back for the next recording after a switch", () => {
  const { manager } = meetingPillManager({ visible: true });

  manager.setMeetingIndicatorState(MEETING);
  manager.hideDictationPanel({ reason: "user" });
  manager.setMeetingIndicatorState({ ...MEETING, generation: 2 });
  assert.equal(manager.mainWindow.isVisible(), true);
  manager.setMeetingIndicatorState({ ...MEETING_OVER, generation: 2 });
});

test("onboarding neither shows the meeting pill nor is blocked from hiding it", () => {
  const { manager } = meetingPillManager({ visible: false });
  manager._onboardingActive = true;

  manager.setMeetingIndicatorState(MEETING);
  assert.equal(manager.mainWindow.isVisible(), false);

  manager.mainWindow.showInactive();
  manager.hideDictationPanel();
  assert.equal(manager.mainWindow.isVisible(), false);
  manager.setMeetingIndicatorState(MEETING_OVER);
});

test("the meeting level reaches the visible pill only while a meeting records", () => {
  const { manager, sent } = meetingPillManager({ visible: true });
  const levels = [0.2, null];
  manager.meetingDetectionEngine = { takeRecordingIndicatorLevel: () => levels.shift() };

  manager._sendMeetingIndicatorLevel();
  assert.deepEqual(sent, []);

  manager.setMeetingIndicatorState(MEETING);
  sent.length = 0;
  manager._sendMeetingIndicatorLevel();
  manager._sendMeetingIndicatorLevel();
  assert.deepEqual(sent, [{ channel: "meeting-indicator-level", payload: 0.2 }]);

  levels.push(0.3, null);
  manager.hideDictationPanel({ reason: "user" });
  sent.length = 0;
  manager._sendMeetingIndicatorLevel();
  assert.deepEqual(sent, []);
  assert.deepEqual(levels, [null]);

  // Back on screen in silence, the pill hears silence rather than a stale level.
  manager.showDictationPanel();
  manager._sendMeetingIndicatorLevel();
  assert.deepEqual(sent.at(-1), { channel: "meeting-indicator-level", payload: 0 });

  manager.setMeetingIndicatorState(MEETING_OVER);
  assert.equal(manager._meetingIndicatorLevelTimer, null);
});

test("quitting during a meeting stops the pill's level timer", () => {
  const registered = appListeners.length;
  const { manager } = meetingPillManager({ visible: true });
  const [beforeQuit] = appListeners
    .slice(registered)
    .filter(({ event }) => event === "before-quit");

  manager.setMeetingIndicatorState(MEETING);
  assert.notEqual(manager._meetingIndicatorLevelTimer, null);
  beforeQuit.listener();
  assert.equal(manager._meetingIndicatorLevelTimer, null);
});

// After the user hides it, the pill behaves as without a meeting: the renderer
// learns that from the published state, so its own auto-hide applies again.
test("the user's hide and show reach the pill as part of the meeting state", () => {
  const { manager, sent } = meetingPillManager({ visible: true });
  const published = () =>
    sent.filter(({ channel }) => channel === "meeting-indicator-changed").map((m) => m.payload);

  manager.setMeetingIndicatorState(MEETING);
  manager.hideDictationPanel({ reason: "user" });
  assert.deepEqual(published().at(-1), { ...MEETING, hiddenByUser: true });
  assert.equal(manager.getMeetingIndicatorState().hiddenByUser, true);

  // A dictation's show leaves the user's choice alone.
  manager.showDictationPanel();
  assert.equal(manager.getMeetingIndicatorState().hiddenByUser, true);
  manager.hideDictationPanel({ onlyIfIdle: true });
  assert.equal(manager.mainWindow.isVisible(), false);

  // Tray → Show gives the meeting its pill back: a short push-to-talk tap no
  // longer takes it down.
  manager.showDictationPanel({ reason: "user" });
  assert.deepEqual(published().at(-1), { ...MEETING, hiddenByUser: false });
  manager.macCompoundPushState = { active: true, isRecording: false };
  manager.forceStopMacCompoundPush("manual");
  assert.equal(manager.mainWindow.isVisible(), true);

  manager.setMeetingIndicatorState(MEETING_OVER);
});

test("a pill reloaded mid-meeting comes back after onboarding's gate even with auto-hide on", () => {
  const { manager } = meetingPillManager({ visible: false });
  manager.setFloatingIconAutoHide(true);
  manager.setMeetingIndicatorState(MEETING);

  manager.setOnboardingActive(true);
  assert.equal(manager.mainWindow.isVisible(), false);
  manager.setOnboardingActive(false);
  assert.equal(manager.mainWindow.isVisible(), true);

  manager.hideDictationPanel({ reason: "user" });
  manager.setOnboardingActive(true);
  manager.setOnboardingActive(false);
  assert.equal(manager.mainWindow.isVisible(), false);

  manager.setMeetingIndicatorState(MEETING_OVER);
  manager.setOnboardingActive(true);
  manager.setOnboardingActive(false);
  assert.equal(manager.mainWindow.isVisible(), false);
});
