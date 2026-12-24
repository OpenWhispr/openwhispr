const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const sourceRoot = process.env.OPENWHISPR_TEST_SOURCE || path.resolve(__dirname, "../..");

// #1110's desk as Electron reports it under KDE: the 1080p (left) keeps
// workArea == bounds and the primary 4K (right) lost 236 DIP to the other
// monitor's panel. Plasma's answer gives each monitor its own 46 DIP panel.
const DISPLAYS = [
  {
    id: 33,
    bounds: { x: -1, y: 0, width: 1918, height: 1079 },
    workArea: { x: -1, y: 0, width: 1918, height: 1079 },
  },
  {
    id: 35,
    bounds: { x: 1916, y: 0, width: 2256, height: 1269 },
    workArea: { x: 1916, y: 0, width: 2256, height: 1033 },
  },
];
const PLASMA_WORK_AREAS = {
  33: { x: -1, y: 0, width: 1918, height: 1033 },
  35: { x: 1916, y: 0, width: 2256, height: 1223 },
};
const PILL = { width: 211, height: 123 };

let cursor = { x: 0, y: 0 };
let activeDisplays = DISPLAYS;
let plasmaAnswered = true;
let refreshes = 0;
let workAreasChanged = null;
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
  if (request === "./plasmaWorkAreas") {
    return {
      plasmaWorkAreas: {
        start: async (onChange) => {
          workAreasChanged = onChange;
        },
        refresh: async () => {
          refreshes += 1;
        },
        resolve: (display) =>
          plasmaAnswered ? { ...display, workArea: PLASMA_WORK_AREAS[display.id] } : display,
      },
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

test("showing the pill on another monitor anchors it above that monitor's panel", async () => {
  plasmaAnswered = true;
  refreshes = 0;
  const { manager, window } = makeManager(anchoredOn(DISPLAYS[0].workArea));
  cursor = { x: 3000, y: 600 };

  await manager._repositionToActiveDisplay();

  assert.deepEqual(window.bounds, anchoredOn(PLASMA_WORK_AREAS[35]));
  assert.equal(refreshes, 1, "each show asks Plasma again");
});

test("creating the pill starts watching Plasma, and a change re-anchors it", async () => {
  plasmaAnswered = false;
  cursor = { x: 3000, y: 600 };
  const manager = new WindowManager();
  for (const step of [
    "setMainWindowInteractivity",
    "registerMainWindowEvents",
    "registerAssistantSelectionContextMenu",
    "registerExternalLinkHandlers",
    "loadMainWindow",
    "initializeHotkey",
  ]) {
    manager[step] = async () => undefined;
  }
  manager._notifyMainWindowHorizontalDirection = () => undefined;
  const bottomOf = (bounds) => bounds.y + bounds.height;

  await manager.createMainWindow();
  assert.equal(bottomOf(manager.mainWindow.bounds), DISPLAYS[1].workArea.height - 4);

  let agentRefits = 0;
  manager.agentWindow = { refit: () => (agentRefits += 1) };
  plasmaAnswered = true;
  await workAreasChanged();
  assert.equal(bottomOf(manager.mainWindow.bounds), PLASMA_WORK_AREAS[35].height - 4);
  assert.equal(agentRefits, 1, "the agent window re-anchors too");
});

test("work areas that arrive after placement re-anchor an auto-placed pill", async () => {
  plasmaAnswered = false;
  const placed = WindowPositionUtil.getMainWindowPosition(DISPLAYS[1], PILL, "bottom-right");
  const { manager, window } = makeManager(placed);

  plasmaAnswered = true;
  await manager._reanchorMainWindow();

  assert.deepEqual(window.bounds, anchoredOn(PLASMA_WORK_AREAS[35]));
  await manager._reanchorMainWindow();
  assert.equal(window.setBoundsCalls, 1, "a pill already at its anchor isn't moved again");
});

test("a pill the user dragged keeps its spot when work areas change", async () => {
  plasmaAnswered = true;
  const dragged = { x: 2400, y: 500, ...PILL };
  const { manager, window } = makeManager(dragged);
  manager._mainWindowPlacementCoordinator.markManuallyPositioned(35, dragged);

  await manager._reanchorMainWindow();

  assert.deepEqual(window.bounds, dragged);
  assert.equal(window.setBoundsCalls, 0);
});

test("a pill the user dragged past a shrunken work area is clamped back on screen", async () => {
  plasmaAnswered = true;
  const dragged = { x: 2400, y: 1140, ...PILL };
  const { manager, window } = makeManager(dragged);
  manager._mainWindowPlacementCoordinator.markManuallyPositioned(35, dragged);

  await manager._reanchorMainWindow();

  assert.deepEqual(window.bounds, { x: 2400, y: 1223 - PILL.height, ...PILL });
  assert.equal(window.setBoundsCalls, 1);
});

test("dragging on one monitor still lets the pill follow to another monitor and return to its dragged spot", async () => {
  plasmaAnswered = true;
  const draggedOnLeft = { x: 300, y: 400, ...PILL };
  const { manager, window } = makeManager(draggedOnLeft);
  manager._mainWindowPlacementCoordinator.markManuallyPositioned(33, draggedOnLeft);

  cursor = { x: 3000, y: 600 };
  await manager._repositionToActiveDisplay();
  assert.deepEqual(window.bounds, anchoredOn(PLASMA_WORK_AREAS[35]));

  cursor = { x: 500, y: 500 };
  await manager._repositionToActiveDisplay();
  assert.deepEqual(window.bounds, draggedOnLeft);
});

test("DragManager waits for cursor travel past startThresholdPx before moving the window", async () => {
  plasmaAnswered = true;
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

test("dragging stops at the monitor's own panel, not at the root work area", () => {
  plasmaAnswered = true;
  const drag = new DragManager();
  const positions = [];
  drag.activeWindow = {
    getBounds: () => anchoredOn(PLASMA_WORK_AREAS[35]),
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

// #2555: startup explains a failed first load itself (main.js
// reportStartupFailure), so the generic load-failure dialog stays out of the
// way until that load has settled. Other callers keep it.
function managerWithFailingLoad() {
  const manager = new WindowManager();
  for (const step of [
    "setMainWindowInteractivity",
    "registerMainWindowEvents",
    "registerExternalLinkHandlers",
    "initializeHotkey",
  ])
    manager[step] = async () => undefined;
  const dialogs = [];
  manager.showLoadFailureDialog = (...args) => dialogs.push(args);
  const failLoad = () =>
    manager.mainWindow.contentsListeners.get("did-fail-load")(
      {},
      -2,
      "ERR_FAILED",
      "file:///C:/app/index.html",
      true
    );
  manager.loadMainWindow = async () => {
    failLoad();
    throw Object.assign(new Error("ERR_FAILED (-2) loading 'file:///C:\\app\\index.html'"), {
      errno: -2,
    });
  };
  return { manager, dialogs, failLoad };
}

test("startup's own failure report replaces the load-failure dialog for the first load", async () => {
  const { manager, dialogs, failLoad } = managerWithFailingLoad();

  await assert.rejects(manager.createMainWindow({ reportInitialLoadFailure: false }), (error) => {
    assert.equal(error.startupStage, "main-window-load");
    assert.equal(error.errno, -2);
    return true;
  });
  assert.equal(dialogs.length, 0);

  failLoad();
  assert.equal(dialogs.length, 1, "a later failed load is reported as before");
});

test("a window created after startup reports its first failed load", async () => {
  const { manager, dialogs } = managerWithFailingLoad();

  await assert.rejects(manager.createMainWindow(), { startupStage: "main-window-load" });
  assert.equal(dialogs.length, 1);
});

test("an always-visible idle pill follows the cursor across monitors, and ignores a parked cursor after a keyboard-focused dictation until the mouse moves", async () => {
  plasmaAnswered = true;
  activeDisplays = DISPLAYS;
  const baseOnLeft = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[0], workArea: PLASMA_WORK_AREAS[33] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );
  const baseOnRight = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] },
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
  plasmaAnswered = true;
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
      { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] },
      WINDOW_SIZES.BASE,
      "bottom-left"
    )
  );
});

test("unplugging a monitor re-anchors a pill left on the removed display onto the remaining display", async (t) => {
  plasmaAnswered = true;
  activeDisplays = DISPLAYS;
  t.after(() => {
    activeDisplays = DISPLAYS;
  });

  const manager = new WindowManager();
  const windowListeners = new Map();
  const win = {
    bounds: anchoredOn(PLASMA_WORK_AREAS[33]),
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

  assert.deepEqual(win.bounds, anchoredOn(PLASMA_WORK_AREAS[35]));
});

test("fractional-DPI rounded bounds still idle-follow across monitors without progressive size drift", async () => {
  plasmaAnswered = true;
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
      { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] },
      WINDOW_SIZES.BASE,
      "bottom-right"
    )
  );
});

test("idle screen-follow never supersedes an in-flight active-display lookup, and generic showDictationPanel ignores stale lastTargetPid", async () => {
  plasmaAnswered = true;
  activeDisplays = DISPLAYS;
  const baseOnLeft = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[0], workArea: PLASMA_WORK_AREAS[33] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );
  const baseOnRight = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] },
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

// Auto-hide normally leaves a visible pill where its dictation put it, but a
// recording meeting keeps the pill up for hours, so it follows the cursor.
test("with auto-hide on, the pill follows the cursor across monitors only while a meeting records", async () => {
  plasmaAnswered = true;
  activeDisplays = DISPLAYS;
  const baseOnLeft = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[0], workArea: PLASMA_WORK_AREAS[33] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );
  const baseOnRight = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );

  const { manager, window } = makeManager(baseOnLeft);
  window.isVisible = () => true;
  window.isMinimized = () => false;
  manager._onboardingActive = false;
  manager.setFloatingIconAutoHide(true);

  try {
    cursor = { x: 3000, y: 600 };
    assert.equal((await manager._tickIdleScreenFollow()).applied, false);
    assert.deepEqual(window.bounds, baseOnLeft);

    manager.setMeetingIndicatorState({ active: true, generation: 1, micMuted: false });
    assert.notEqual(manager._idleScreenFollowTimer, null);
    await manager._tickIdleScreenFollow();
    assert.deepEqual(window.bounds, baseOnRight);

    manager.setMeetingIndicatorState({ active: false, generation: 1, micMuted: false });
    assert.equal(manager._idleScreenFollowTimer, null);
    cursor = { x: 400, y: 400 };
    assert.equal((await manager._tickIdleScreenFollow()).applied, false);
    assert.deepEqual(window.bounds, baseOnRight);
  } finally {
    manager._stopIdleScreenFollow();
  }
});

test("Linux Wayland skips passive idle cursor-following because XWayland pointer queries freeze over native Wayland windows", async (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalSessionType = process.env.XDG_SESSION_TYPE;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  process.env.XDG_SESSION_TYPE = "wayland";
  t.after(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    if (originalSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
    else process.env.XDG_SESSION_TYPE = originalSessionType;
  });

  plasmaAnswered = true;
  activeDisplays = DISPLAYS;
  const baseOnRight = WindowPositionUtil.getMainWindowPosition(
    { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] },
    WINDOW_SIZES.BASE,
    "bottom-right"
  );
  const { manager, window } = makeManager(baseOnRight);
  window.isVisible = () => true;
  window.isMinimized = () => false;
  manager._onboardingActive = false;

  cursor = { x: 400, y: 400 };
  const result = await manager._tickIdleScreenFollow();
  assert.equal(result.applied, false);
  assert.deepEqual(window.bounds, baseOnRight);
});

test("Windows cross-DPI display moves apply setBounds twice so WM_DPICHANGED settles at the destination scale", async (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  activeDisplays = [
    { ...DISPLAYS[0], scaleFactor: 1 },
    { ...DISPLAYS[1], scaleFactor: 1.5 },
  ];
  t.after(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    activeDisplays = DISPLAYS;
  });

  plasmaAnswered = false;
  const start = WindowPositionUtil.getMainWindowPosition(activeDisplays[0], WINDOW_SIZES.BASE);
  const { manager, window } = makeManager(start);
  cursor = { x: 3000, y: 600 };

  await manager._repositionToActiveDisplay();

  assert.equal(window.setBoundsCalls, 2);
  assert.deepEqual(
    window.bounds,
    WindowPositionUtil.getMainWindowPosition(activeDisplays[1], WINDOW_SIZES.BASE)
  );
});
