const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const sourceRoot = process.env.LOCALWHISPR_TEST_SOURCE || path.resolve(__dirname, "../..");

// Two monitors side by side, each with its own 46 DIP of Dock or menu bar
// taken out of its work area.
const DISPLAYS = [
  {
    id: 33,
    bounds: { x: -1, y: 0, width: 1918, height: 1079 },
    workArea: { x: -1, y: 0, width: 1918, height: 1033 },
  },
  {
    id: 35,
    bounds: { x: 1916, y: 0, width: 2256, height: 1269 },
    workArea: { x: 1916, y: 0, width: 2256, height: 1223 },
  },
];
const WORK_AREAS = { 33: DISPLAYS[0].workArea, 35: DISPLAYS[1].workArea };
const PILL = { width: 211, height: 123 };

let cursor = { x: 0, y: 0 };
let activeDisplays = DISPLAYS;
const screenListeners = new Map();

function distanceTo(rect, point) {
  const dx = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.width));
  const dy = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

function nearestDisplay(point) {
  return activeDisplays.reduce((best, display) =>
    distanceTo(display.bounds, point) < distanceTo(best.bounds, point) ? display : best
  );
}

const originalLoad = Module._load;
Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { on: () => undefined },
      screen: {
        getAllDisplays: () => activeDisplays,
        getCursorScreenPoint: () => cursor,
        getDisplayNearestPoint: nearestDisplay,
        getDisplayMatching: (rect) =>
          nearestDisplay({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }),
        getPrimaryDisplay: () => activeDisplays[activeDisplays.length - 1],
        on: (event, listener) => {
          const set = screenListeners.get(event) || new Set();
          set.add(listener);
          screenListeners.set(event, set);
        },
        removeListener: (event, listener) => {
          screenListeners.get(event)?.delete(listener);
        },
      },
      BrowserWindow: class {
        constructor({ x, y, width, height }) {
          this.bounds = { x, y, width, height };
          this.contentsListeners = new Map();
          this.webContents = {
            on: (event, listener) => this.contentsListeners.set(event, listener),
            send: () => undefined,
          };
        }
        isDestroyed() {
          return false;
        }
        getBounds() {
          return this.bounds;
        }
        setBounds(next) {
          this.bounds = next;
        }
      },
      Menu: {},
      shell: {},
      dialog: {},
    };
  }
  if (request === "./debugLogger")
    return {
      info: () => undefined,
      warn: () => undefined,
      debug: () => undefined,
      log: () => undefined,
    };
  if (request === "./hotkeyManager") {
    const FakeHotkeyManager = class {
      unregisterAll() {}
    };
    FakeHotkeyManager.isGlobeLikeHotkey = () => false;
    return FakeHotkeyManager;
  }
  if (request === "./menuManager") return { setupMainMenu: () => undefined };
  if (request === "./devServerManager") return {};
  if (request === "./dockManager") return {};
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require(path.join(sourceRoot, "src/helpers/windowManager"));
const DragManager = require("../../src/helpers/dragManager");
const { WINDOW_SIZES, WindowPositionUtil } = require("../../src/helpers/windowConfig");
Module._load = originalLoad;

function makeManager(bounds) {
  const manager = new WindowManager();
  const window = {
    bounds,
    setBoundsCalls: 0,
    isDestroyed: () => false,
    getBounds() {
      return this.bounds;
    },
    setBounds(next) {
      this.bounds = next;
      this.setBoundsCalls += 1;
    },
    webContents: { send: () => undefined },
  };
  manager.mainWindow = window;
  manager._notifyMainWindowHorizontalDirection = () => undefined;
  return { manager, window };
}

// Bottom-right anchor: 4 DIP inside the work area's right and bottom edges.
function anchoredOn(workArea) {
  return {
    x: workArea.x + workArea.width - PILL.width - 4,
    y: workArea.y + workArea.height - PILL.height - 4,
    ...PILL,
  };
}

test("showing the pill on another monitor anchors it inside that monitor's work area", async () => {
  const { manager, window } = makeManager(anchoredOn(DISPLAYS[0].workArea));
  cursor = { x: 3000, y: 600 };

  await manager._repositionToActiveDisplay();

  assert.deepEqual(window.bounds, anchoredOn(WORK_AREAS[35]));
});

test("dragging on one monitor still lets the pill follow to another monitor and return to its dragged spot", async () => {
  const draggedOnLeft = { x: 300, y: 400, ...PILL };
  const { manager, window } = makeManager(draggedOnLeft);
  manager._mainWindowPlacementCoordinator.markManuallyPositioned(33, draggedOnLeft);

  cursor = { x: 3000, y: 600 };
  await manager._repositionToActiveDisplay();
  assert.deepEqual(window.bounds, anchoredOn(WORK_AREAS[35]));

  cursor = { x: 500, y: 500 };
  await manager._repositionToActiveDisplay();
  assert.deepEqual(window.bounds, draggedOnLeft);
});

test("DragManager waits for cursor travel past startThresholdPx before moving the window", async () => {
  cursor = { x: 500, y: 500 };
  const drag = new DragManager({ startThresholdPx: 5 });
  const positions = [];
  const win = {
    isDestroyed: () => false,
    getPosition: () => [400, 440],
    getBounds: () => ({ x: 400, y: 440, ...PILL }),
    setPosition: (x, y) => positions.push({ x, y }),
  };
  drag.setTargetWindow(win);

  await drag.startWindowDrag();
  try {
    cursor = { x: 503, y: 500 };
    drag.updateWindowPosition();
    assert.deepEqual(positions, []);

    cursor = { x: 510, y: 506 };
    drag.updateWindowPosition();
    assert.deepEqual(positions, [{ x: 410, y: 446 }]);
  } finally {
    await drag.stopWindowDrag();
  }
});

test("dragging stops at the monitor's own work area", () => {
  const drag = new DragManager();
  const positions = [];
  drag.activeWindow = {
    getBounds: () => anchoredOn(WORK_AREAS[35]),
    setPosition: (x, y) => positions.push({ x, y }),
  };
  drag.dragOffset = { x: 100, y: 60 };
  cursor = { x: 4050, y: 1260 };

  drag.updateWindowPosition();

  assert.deepEqual(positions, [{ x: 3950, y: 1223 - PILL.height }]);
});

test("a lost dictation document releases its reservation without clearing another window's", async () => {
  const manager = new WindowManager();
  for (const step of [
    "setMainWindowInteractivity",
    "registerMainWindowEvents",
    "registerExternalLinkHandlers",
    "loadMainWindow",
    "initializeHotkey",
  ])
    manager[step] = async () => undefined;
  await manager.createMainWindow();
  const old = manager.mainWindow;
  for (const event of ["did-navigate", "render-process-gone", "destroyed"]) {
    manager.setDictationLifecycleState("preparing", event);
    old.contentsListeners.get(event)?.();
    assert.equal(manager.isDictationActive(), false, event);
  }
  manager.mainWindow = { webContents: {} };
  manager.setDictationLifecycleState("preparing", "new-document");
  old.contentsListeners.get("destroyed")?.();
  assert.equal(manager.isDictationActive(), true);
});

test("an always-visible idle pill follows the cursor across monitors, and ignores a parked cursor after a keyboard-focused dictation until the mouse moves", async () => {
  activeDisplays = DISPLAYS;
  const baseOnLeft = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[0], workArea: WORK_AREAS[33] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );
  const baseOnRight = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[1], workArea: WORK_AREAS[35] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );

  const { manager, window } = makeManager(baseOnLeft);
  window.isVisible = () => true;
  window.isMinimized = () => false;
  manager._onboardingActive = false;
  manager._floatingIconAutoHide = false;

  try {
    cursor = { x: 3000, y: 600 };
    await manager._tickIdleScreenFollow();
    assert.deepEqual(window.bounds, baseOnRight);

    manager._mainWindowInteractive = true;
    cursor = { x: 400, y: 400 };
    await manager._tickIdleScreenFollow();
    assert.deepEqual(window.bounds, baseOnRight);
    manager._mainWindowInteractive = false;

    cursor = { x: 400, y: 400 };
    manager.textEditMonitor = {
      lastTargetPid: 99,
      getTargetWindowBounds: async () => ({ x: 2200, y: 100, width: 1200, height: 800 }),
    };
    await manager._repositionToActiveDisplay();
    assert.deepEqual(window.bounds, baseOnRight);

    cursor = { x: 403, y: 404 };
    await manager._tickIdleScreenFollow();
    assert.deepEqual(window.bounds, baseOnRight);

    cursor = { x: 450, y: 450 };
    await manager._tickIdleScreenFollow();
    assert.deepEqual(window.bounds, baseOnLeft);
  } finally {
    manager._stopIdleScreenFollow();
  }
});

test("setPanelStartPosition resets manual spots and moves the pill onto the open Control Panel's display", () => {
  activeDisplays = DISPLAYS;
  const draggedOnLeft = { x: 250, y: 350, ...WINDOW_SIZES.BASE };
  const { manager, window } = makeManager(draggedOnLeft);
  manager._mainWindowPlacementCoordinator.markManuallyPositioned(33, draggedOnLeft);
  manager.controlPanelWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    getBounds: () => ({ x: 2200, y: 120, width: 1200, height: 800 }),
  };

  manager.setPanelStartPosition("bottom-left");

  assert.equal(manager._mainWindowPlacementCoordinator.hasManualPosition(), false);
  assert.deepEqual(
    window.bounds,
    WindowPositionUtil.getMainWindowPosition(
      { ...DISPLAYS[1], workArea: WORK_AREAS[35] },
      WINDOW_SIZES.BASE,
      "bottom-left"
    )
  );
});

test("unplugging a monitor re-anchors a pill left on the removed display onto the remaining display", async (t) => {
  activeDisplays = DISPLAYS;
  t.after(() => {
    activeDisplays = DISPLAYS;
  });

  const manager = new WindowManager();
  const windowListeners = new Map();
  const win = {
    bounds: anchoredOn(WORK_AREAS[33]),
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    getBounds() {
      return this.bounds;
    },
    setBounds(next) {
      this.bounds = next;
    },
    on: (event, cb) => windowListeners.set(event, cb),
    once: (event, cb) => windowListeners.set(event, cb),
    webContents: { send: () => undefined, on: () => undefined },
  };
  manager.mainWindow = win;
  manager.enforceMainWindowOnTop = () => undefined;
  manager._notifyMainWindowHorizontalDirection = () => undefined;
  manager.registerMainWindowEvents();
  t.after(() => {
    windowListeners.get("closed")?.();
  });

  activeDisplays = [DISPLAYS[1]];
  for (const listener of screenListeners.get("display-removed") || []) {
    listener();
  }
  await manager._mainWindowResizeQueue;

  assert.deepEqual(win.bounds, anchoredOn(WORK_AREAS[35]));
});

test("fractional-DPI rounded bounds still idle-follow across monitors without progressive size drift", async () => {
  activeDisplays = DISPLAYS;
  const roundedOnLeft = {
    x: 1705,
    y: 909,
    width: WINDOW_SIZES.BASE.width + 1,
    height: WINDOW_SIZES.BASE.height + 1,
  };
  const { manager, window } = makeManager(roundedOnLeft);
  window.isVisible = () => true;
  window.isMinimized = () => false;
  manager._onboardingActive = false;
  manager._floatingIconAutoHide = false;

  cursor = { x: 3000, y: 600 };
  await manager._tickIdleScreenFollow();

  assert.deepEqual(
    window.bounds,
    WindowPositionUtil.getMainWindowPosition(
      { ...DISPLAYS[1], workArea: WORK_AREAS[35] },
      WINDOW_SIZES.BASE,
      "bottom-right"
    )
  );
});

test("idle screen-follow never supersedes an in-flight active-display lookup, and generic showDictationPanel ignores stale lastTargetPid", async () => {
  activeDisplays = DISPLAYS;
  const baseOnLeft = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[0], workArea: WORK_AREAS[33] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );
  const baseOnRight = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[1], workArea: WORK_AREAS[35] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );
  const { manager, window } = makeManager(baseOnLeft);
  window.isVisible = () => true;
  window.isMinimized = () => false;
  manager._onboardingActive = false;
  manager._floatingIconAutoHide = false;

  let resolveTargetPid;
  const targetPidPromise = new Promise((resolve) => {
    resolveTargetPid = resolve;
  });
  manager.textEditMonitor = {
    lastTargetPid: 42,
    getTargetWindowBounds: async (pid) =>
      pid === 77
        ? { x: 2200, y: 100, width: 1200, height: 800 }
        : { x: 100, y: 100, width: 800, height: 600 },
  };

  cursor = { x: 400, y: 400 };
  const inFlight = manager._repositionToActiveDisplay(targetPidPromise);

  const idleResult = await manager._tickIdleScreenFollow();
  assert.equal(idleResult.applied, false);

  resolveTargetPid(77);
  await inFlight;
  assert.deepEqual(window.bounds, baseOnRight);

  cursor = { x: 400, y: 400 };
  manager.textEditMonitor.lastTargetPid = 77;
  manager.showDictationPanel({ reposition: true });
  await new Promise((resolve) => setImmediate(resolve));
  await manager._mainWindowResizeQueue;
  assert.deepEqual(window.bounds, baseOnLeft);
});
