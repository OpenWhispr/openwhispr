const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Every Dock report and window call lands in one sequence, so the tests can
// assert their relative order. app.dock.show() on an active app hands
// activation to the Dock, and macOS does not give it back: a panel shown
// before the report ends up behind the previously frontmost app's window.
let sequence = [];

const originalLoad = Module._load;
Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron")
    return {
      app: { on: () => undefined },
      screen: { on: () => undefined },
      BrowserWindow: class {},
      Tray: class {},
      Menu: {},
      nativeImage: {},
      systemPreferences: {},
    };
  if (request === "./debugLogger")
    return { debug() {}, info() {}, warn() {}, error() {}, log() {} };
  if (request === "./hotkeyManager") {
    return class {
      getSlotHotkeys() {
        return [];
      }
    };
  }
  if (request === "./dragManager") return class {};
  if (request === "./menuManager") return {};
  if (request === "./devServerManager") return {};
  if (request === "./dockManager")
    return {
      setControlPanelVisible: (visible) => sequence.push(visible ? "dock:visible" : "dock:hidden"),
    };
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  if (request === "./windowConfig")
    return {
      MAIN_WINDOW_CONFIG: {},
      CONTROL_PANEL_CONFIG: {},
      NOTIFICATION_WINDOW_CONFIG: {},
      WINDOW_SIZES: { BASE: { width: 96, height: 96 } },
      ONBOARDING_WINDOW_SIZES: { COMPACT: {}, EXPANDED: {} },
      WindowPositionUtil: {},
    };
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require("../../src/helpers/windowManager");
const TrayManager = require("../../src/helpers/tray");
Module._load = originalLoad;

// A control panel that is hidden to the tray, minimized, or open. Restoring a
// minimized window also shows it, as it does in Electron.
function createControlPanel({
  visible: initiallyVisible = false,
  minimized = false,
  destroyed = false,
} = {}) {
  let visible = initiallyVisible;
  let isMinimized = minimized;
  return {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => isMinimized,
    restore() {
      sequence.push("restore");
      isMinimized = false;
      visible = true;
    },
    show() {
      sequence.push("show");
      visible = true;
    },
    focus() {
      sequence.push("focus");
    },
    on: () => undefined,
    webContents: { isCrashed: () => false },
  };
}

function createManagers() {
  sequence = [];
  const windowManager = new WindowManager();
  const trayManager = new TrayManager();
  trayManager.setWindowManager(windowManager);
  return { windowManager, trayManager };
}

test("reopening a hidden control panel reports the Dock before showing the window", async () => {
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel();

  await windowManager.createControlPanelWindow();

  assert.deepEqual(sequence, ["dock:visible", "show", "focus"]);
});

test("restoring a minimized control panel reports the Dock before restoring the window", () => {
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel({ minimized: true });

  windowManager.showControlPanel();

  assert.deepEqual(sequence, ["dock:visible", "restore", "show", "focus"]);
});

test("a control panel open behind another app is shown again, not only focused", () => {
  // On macOS show() activates the app even while another app is active, and
  // focus() does not: a deep link arrives while the browser is frontmost.
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel({ visible: true });

  windowManager.showControlPanel();

  assert.deepEqual(sequence, ["dock:visible", "show", "focus"]);
});

test("the first show of a new control panel reports the Dock before showing the window", () => {
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel();

  windowManager._showControlPanel();

  assert.deepEqual(sequence, ["dock:visible", "show", "focus"]);
});

test("opening a hidden control panel from the tray reports the Dock before showing the window", async () => {
  const { windowManager, trayManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel();

  await trayManager.toggleControlPanelFromTray();

  assert.deepEqual(sequence, ["dock:visible", "show", "focus"]);
});

test("opening a minimized control panel from the tray reports the Dock before restoring the window", async () => {
  const { windowManager, trayManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel({ minimized: true });

  await trayManager.toggleControlPanelFromTray();

  assert.deepEqual(sequence, ["dock:visible", "restore", "show", "focus"]);
});

test("opening the tray after the control panel was destroyed reports the Dock before showing the new window", async () => {
  const { windowManager, trayManager } = createManagers();
  trayManager.setCreateControlPanelCallback(async () => {
    windowManager.controlPanelWindow = createControlPanel();
  });

  await trayManager.toggleControlPanelFromTray();

  assert.deepEqual(sequence, ["dock:visible", "show", "focus"]);
});

test("an open control panel stays behind the frontmost app when the opener does not activate", () => {
  // Joining a meeting or the meeting hotkey mid-call: focus() leaves the
  // meeting app in front, show() would pull the panel over it.
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel({ visible: true });

  windowManager.showControlPanel({ activate: false });

  assert.deepEqual(sequence, ["dock:visible", "focus"]);
});

test("a hidden control panel is still shown when the opener does not activate", async () => {
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel();

  await windowManager.createControlPanelWindow({ activate: false });

  assert.deepEqual(sequence, ["dock:visible", "show", "focus"]);
});

test("a minimized control panel is restored without show() when the opener does not activate", () => {
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel({ minimized: true });

  windowManager.showControlPanel({ activate: false });

  assert.deepEqual(sequence, ["dock:visible", "restore", "focus"]);
});

test("showing the control panel without a live window touches neither the Dock nor a window", async () => {
  // open-url and the tray's create path rely on this instead of their own checks.
  const { windowManager, trayManager } = createManagers();

  windowManager.showControlPanel();
  windowManager.controlPanelWindow = createControlPanel({ destroyed: true });
  windowManager.showControlPanel();
  windowManager.controlPanelWindow = null;
  trayManager.setCreateControlPanelCallback(async () => {});
  await trayManager.toggleControlPanelFromTray();

  assert.deepEqual(sequence, []);
});

test("the first show leaves an already visible control panel where it is", () => {
  // A failed load runs it on an open panel too; showing again would pull the
  // panel over the app the user is working in.
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel({ visible: true });

  windowManager._showControlPanel();

  assert.deepEqual(sequence, []);
});

test("showing the control panel cancels the visibility backstop", () => {
  // A backstop left armed would restore the panel after the user minimized it.
  const { windowManager } = createManagers();
  windowManager.controlPanelWindow = createControlPanel();
  windowManager._controlPanelVisibilityTimer = setTimeout(() => {
    sequence.push("backstop");
  }, 0);

  windowManager.showControlPanel();

  assert.equal(windowManager._controlPanelVisibilityTimer, null);
});

test("GNOME's cancel approval is asked only from a visible control panel after onboarding", async () => {
  const { windowManager } = createManagers();
  let approvals = 0;
  windowManager.hotkeyManager.requestGnomeCancelShortcutApproval = async () => {
    approvals += 1;
  };
  windowManager.hotkeyManager.setActivationMode = async () => true;
  windowManager.hotkeyManager.isInListeningMode = () => false;
  windowManager.controlPanelWindow = createControlPanel();

  windowManager.showControlPanel();
  assert.equal(approvals, 0, "not during onboarding");

  windowManager.setOnboardingActive(false);
  assert.equal(approvals, 1, "when onboarding ends with the panel open");

  windowManager.showControlPanel();
  assert.equal(approvals, 2, "when the panel is opened");

  await windowManager.setActivationModeCache("push");
  assert.equal(approvals, 2, "not when switching to Hold");
  await windowManager.setActivationModeCache("tap");
  assert.equal(approvals, 3, "when switching back to Tap");

  windowManager.showControlPanel({ activate: false });
  assert.equal(approvals, 3, "not for an opener that leaves the user in another app");

  for (const state of ["preparing", "recording", "processing"]) {
    windowManager._dictationLifecycleState = state;
    windowManager.showControlPanel();
    assert.equal(approvals, 3, `not while dictation is ${state}`);
  }
  windowManager._dictationLifecycleState = "idle";

  windowManager.controlPanelWindow = createControlPanel();
  await windowManager.setActivationModeCache("tap");
  assert.equal(approvals, 3, "not while the panel is hidden");

  windowManager.controlPanelWindow = createControlPanel({ destroyed: true });
  windowManager.controlPanelWindow.isVisible = () => {
    throw new Error("Object has been destroyed");
  };
  assert.equal(await windowManager.setActivationModeCache("tap"), true);
  assert.equal(approvals, 3, "not once the panel is destroyed");
});
