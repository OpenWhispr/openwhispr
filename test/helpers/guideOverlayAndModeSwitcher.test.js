const test = require("node:test");
const assert = require("node:assert/strict");

const { hitTestGuideOverlay } = require("../../src/utils/guideHitTest.ts");
const { DesktopObserver } = require("../../src/helpers/desktop/desktopObserver");
const {
  GuideOverlayManager,
  clampCalloutInDisplay,
} = require("../../src/helpers/desktop/guideOverlayManager");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const { KillswitchMonitor } = require("../../src/helpers/desktop/killswitchMonitor");

function createFakeOverlayBrowserWindowClass(createdWindows) {
  return class FakeOverlayBrowserWindow {
    constructor(options) {
      this.options = options;
      this.destroyed = false;
      this.visible = false;
      this.contentProtected = false;
      this.ignoreMouseCalls = [];
      this.alwaysOnTopLevel = null;
      this.visibleOnAllWorkspaces = false;
      this.sentMessages = [];
      this.listeners = new Map();
      this.webContents = {
        isDestroyed: () => this.destroyed,
        send: (channel, payload) => this.sentMessages.push({ channel, payload }),
        on: () => {},
        setWindowOpenHandler: () => {},
      };
      createdWindows.push(this);
    }

    on(ev, fn) {
      this.listeners.set(ev, fn);
    }

    isDestroyed() {
      return this.destroyed;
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

    destroy() {
      this.destroyed = true;
      this.visible = false;
    }

    setContentProtection(flag) {
      this.contentProtected = flag;
    }

    setIgnoreMouseEvents(ignore, opts) {
      this.ignoreMouseCalls.push({ ignore, opts: opts || null });
    }

    setAlwaysOnTop(flag, level) {
      this.alwaysOnTopLevel = flag ? level : null;
    }

    setVisibleOnAllWorkspaces(flag) {
      this.visibleOnAllWorkspaces = flag;
    }
  };
}

function createFakeIpcMain() {
  const handlers = new Map();
  const removed = [];
  return {
    handlers,
    removed,
    handle: (channel, fn) => handlers.set(channel, fn),
    removeHandler: (channel) => {
      removed.push(channel);
      handlers.delete(channel);
    },
    invoke: (channel, payload, senderEvent = {}) => {
      const fn = handlers.get(channel);
      assert.ok(fn, `Missing IPC handler for ${channel}`);
      return fn(senderEvent, payload);
    },
  };
}

test("hitTestGuideOverlay keeps ring and box interiors 100% click-through while capturing callout dismiss and Clear Guide chip", () => {
  const { cardRect, closeRect } = clampCalloutInDisplay(
    1400,
    880,
    "Click Export to download PDF",
    1440,
    900
  );
  assert.ok(cardRect.x + cardRect.width <= 1440 - 12, "callout flips left near right display edge");
  assert.ok(cardRect.y + cardRect.height <= 900 - 12, "callout clamps inside bottom display edge");
  assert.equal(closeRect.x, cardRect.x + 248 - 34, "closeRect matches p-3 right padding");
  assert.equal(closeRect.y, cardRect.y + 12, "closeRect matches p-3 top padding");

  const annotations = [
    {
      kind: "ring",
      id: "r1",
      x: 300,
      y: 250,
      radius: 40,
      label: "Export",
      color: "#2563eb",
    },
    {
      kind: "box",
      id: "b1",
      rect: { x: 500, y: 200, width: 180, height: 60 },
      label: "Settings",
      color: "#2563eb",
    },
    {
      kind: "callout",
      id: "c1",
      anchor: { x: 1400, y: 880 },
      cardRect,
      closeRect,
      text: "Click Export to download PDF",
      color: "#2563eb",
    },
  ];
  const clearChipRect = { x: 1298, y: 16, width: 126, height: 30 };

  // Center of ring -> click-through!
  assert.deepEqual(hitTestGuideOverlay({ x: 300, y: 250 }, annotations, { clearChipRect }), {
    interactive: false,
    hitId: null,
    hitKind: null,
  });

  // Interior of box -> click-through!
  assert.deepEqual(hitTestGuideOverlay({ x: 560, y: 230 }, annotations, { clearChipRect }), {
    interactive: false,
    hitId: null,
    hitKind: null,
  });

  // Callout body text (outside close button) -> click-through!
  assert.deepEqual(
    hitTestGuideOverlay({ x: cardRect.x + 12, y: cardRect.y + 20 }, annotations, { clearChipRect }),
    {
      interactive: false,
      hitId: null,
      hitKind: null,
    }
  );

  // Callout close button -> interactive!
  assert.deepEqual(
    hitTestGuideOverlay({ x: closeRect.x + 8, y: closeRect.y + 8 }, annotations, {
      clearChipRect,
    }),
    {
      interactive: true,
      hitId: "c1",
      hitKind: "callout_close",
    }
  );

  // Clear Guide chip -> interactive!
  assert.deepEqual(hitTestGuideOverlay({ x: 1320, y: 28 }, annotations, { clearChipRect }), {
    interactive: true,
    hitId: null,
    hitKind: "dismiss_all",
  });
});

for (const [platform, x, y] of [
  ["darwin", 430, 115],
  ["linux", 215, 57.5],
  ["win32", 215, 57.5],
]) {
  test(`Guide anchors use ${platform} native coordinate units`, () => {
    const observer = new DesktopObserver({ platform });
    observer._ingestElements({
      elements: [{ id: 1, screenBounds: { x: 400, y: 100, width: 60, height: 30 } }],
    });
    const manager = new GuideOverlayManager({ observer, platform });
    const center = manager._mapTargetPointToDisplay(
      { elementId: 1 },
      { scaleFactor: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
      1440,
      900
    );
    assert.equal(center.x, x);
    assert.equal(center.y, Math.round(y));
    manager.dispose();
  });
}

test("GuideOverlayManager sets contentProtection, tracks moving UI elements live, and hides on password holds or double-Escape", async () => {
  const createdWindows = [];
  const FakeBrowserWindow = createFakeOverlayBrowserWindowClass(createdWindows);
  const observer = new DesktopObserver({ platform: "darwin" });
  const killswitch = new KillswitchMonitor();

  const manager = new GuideOverlayManager({
    platform: "darwin",
    BrowserWindowClass: FakeBrowserWindow,
    screenApi: {
      getPrimaryDisplay: () => ({
        id: 7,
        scaleFactor: 2,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
      }),
    },
    observer,
    killswitch,
    loadOverlayWindow: async () => {},
  });

  observer._ingestElements({
    snapshotId: "e1",
    frontmostApp: "Safari",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "Share",
        enabled: true,
        screenBounds: { x: 400, y: 100, width: 60, height: 30 },
      },
    ],
  });

  const applied = await manager.applyAnnotation({
    type: "ring",
    id: "share-ring",
    elementId: 1,
    label: "Click Share",
    persist: true,
  });
  assert.equal(applied.ok, true);
  assert.equal(createdWindows.length, 1);

  const win = createdWindows[0];
  assert.equal(win.contentProtected, true, "must exclude overlay from screen capture");
  assert.equal(win.options.focusable, false, "must never steal keyboard focus");
  assert.equal(win.options.transparent, true);
  assert.equal(win.alwaysOnTopLevel, "screen-saver");
  assert.equal(win.visibleOnAllWorkspaces, true);
  assert.equal(win.visible, true);
  assert.deepEqual(win.ignoreMouseCalls[0], {
    ignore: true,
    opts: { forward: true },
  });

  let snap = manager.buildSnapshot();
  assert.equal(snap.annotations.length, 1);
  assert.equal(snap.annotations[0].x, 430);
  assert.equal(snap.annotations[0].y, 115);

  // Target window moves -> new element snapshot automatically re-anchors live!
  observer._ingestElements({
    snapshotId: "e2",
    frontmostApp: "Safari",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "Share",
        enabled: true,
        screenBounds: { x: 600, y: 240, width: 60, height: 30 },
      },
    ],
  });
  snap = win.sentMessages.at(-1).payload;
  assert.equal(snap.annotations[0].x, 630);
  assert.equal(snap.annotations[0].y, 255);

  // Interactive toggle flips setIgnoreMouseEvents cleanly, and dismissAnnotation resets interactivity
  manager.setInteractive(true);
  assert.equal(win.ignoreMouseCalls.at(-1).ignore, false);
  await manager.applyAnnotation({
    type: "callout",
    id: "tip-callout",
    elementId: 1,
    text: "Tap Share",
    persist: true,
  });
  manager.dismissAnnotation("tip-callout");
  assert.deepEqual(win.ignoreMouseCalls.at(-1), {
    ignore: true,
    opts: { forward: true },
  });

  // Password field hold immediately clears and hides overlay
  observer._ingestHold({ reason: "secure_input" });
  assert.equal(manager.budget.size, 0);
  assert.equal(win.visible, false);

  // Re-show OpenWhispr Pointer, then verify double-Escape killswitch clears & hides it
  await manager.showPointer({ x: 300, y: 400, label: "Preview: Click Share", mode: "preview" });
  assert.equal(win.visible, true);
  killswitch.onEscape(1000);
  killswitch.onEscape(1200);
  assert.equal(win.visible, false);
  assert.equal(manager.pointer, null);

  manager.destroy();
});

test("registerDesktopAgentIpc switches modes with policy checks, renders Guide annotations, and shows OpenWhispr Pointer in Preview mode", async () => {
  const createdWindows = [];
  const FakeBrowserWindow = createFakeOverlayBrowserWindowClass(createdWindows);
  const ipcMain = createFakeIpcMain();
  const observer = new DesktopObserver({ platform: "darwin" });
  let policyBlocked = false;

  const desktop = registerDesktopAgentIpc({
    ipcMain,
    BrowserWindowClass: FakeBrowserWindow,
    observer,
    warmCatalogOnStart: false,
    guideOverlayManager: new GuideOverlayManager({
      BrowserWindowClass: FakeBrowserWindow,
      observer,
      loadOverlayWindow: async () => {},
    }),
    getPolicySnapshot: () =>
      policyBlocked
        ? {
            success: true,
            status: "managed",
            managed: true,
            policy: {
              features: {
                agentEnabled: true,
                screenContextEnabled: true,
                desktopControlEnabled: false,
              },
            },
          }
        : { success: true, status: "unmanaged", managed: false, policy: null },
  });

  observer._ingestElements({
    snapshotId: "e1",
    frontmostApp: "Notes",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "Star Note",
        enabled: true,
        screenBounds: { x: 180, y: 90, width: 80, height: 28 },
      },
    ],
  });

  const initialMode = await ipcMain.invoke("desktop-agent:get-mode");
  assert.equal(initialMode.mode, "control", "defaults to Control mode out of the box");

  const switchedGuide = await ipcMain.invoke("desktop-agent:set-mode", { mode: "guide" });
  assert.equal(switchedGuide.ok, true);
  assert.equal(switchedGuide.mode, "guide");

  const guideBox = await ipcMain.invoke("desktop-agent:execute-step", {
    step: { type: "box", elementId: 1, label: "Star Note" },
    mode: "guide",
  });
  assert.equal(guideBox.ok, true);

  const guideClickDenied = await ipcMain.invoke("desktop-agent:execute-step", {
    step: { type: "click", elementId: 1 },
    mode: "guide",
  });
  assert.equal(guideClickDenied.ok, false);
  assert.equal(guideClickDenied.reason, "denied");

  await ipcMain.invoke("desktop-agent:set-mode", { mode: "preview" });
  const previewClick = await ipcMain.invoke("desktop-agent:execute-step", {
    step: { type: "click", elementId: 1 },
    mode: "preview",
  });
  assert.equal(previewClick.ok, true);
  assert.equal(previewClick.preview, true);

  const guideSnap = await ipcMain.invoke("desktop-agent:get-guide-state");
  assert.equal(guideSnap.pointer.visible, true);
  assert.equal(guideSnap.pointer.mode, "preview");
  assert.match(guideSnap.pointer.label, /Star Note/);

  const invalidMode = await ipcMain.invoke("desktop-agent:set-mode", { mode: "bogus" });
  assert.equal(invalidMode.ok, false);
  assert.equal(invalidMode.reason, "invalid_mode");

  // Organization policy disabling desktopControlEnabled blocks switching into control mode
  // and revoking policy mid-session resets active mode back to assist
  policyBlocked = true;
  const blockedControl = await ipcMain.invoke("desktop-agent:set-mode", { mode: "control" });
  assert.equal(blockedControl.ok, false);
  assert.equal(blockedControl.reason, "policy_blocked");

  const revokedExec = await ipcMain.invoke("desktop-agent:execute-step", {
    step: { type: "click", elementId: 1 },
    mode: "preview",
  });
  assert.equal(revokedExec.ok, false);
  assert.equal(revokedExec.reason, "policy_blocked");
  const resetModeState = await ipcMain.invoke("desktop-agent:get-mode");
  assert.equal(resetModeState.mode, "assist");

  policyBlocked = false;
  observer._ingestElements({
    snapshotId: "e2",
    frontmostApp: "Notes",
    elements: [],
  });

  // Guide mode evaluate-instant lets "open" run while passing UI actions ("click") to the LLM for visual annotations
  await ipcMain.invoke("desktop-agent:set-mode", { mode: "guide" });
  const guideClickInstant = await ipcMain.invoke("desktop-agent:evaluate-instant", {
    text: "click",
    mode: "guide",
  });
  assert.equal(guideClickInstant.matched, false);
  assert.equal(guideClickInstant.isStop, false);

  // list-running-apps returns discovered foreground apps
  const appsRes = await ipcMain.invoke("desktop-agent:list-running-apps");
  assert.equal(appsRes.ok, true);
  assert.ok(Array.isArray(appsRes.apps));
  assert.ok(
    appsRes.apps.some((a) => a.name === "Notes"),
    "includes observed frontmostApp"
  );

  // set-window-active toggles active flag cleanly
  const inactiveRes = await ipcMain.invoke("desktop-agent:set-window-active", { active: false });
  assert.equal(inactiveRes.ok, true);
  assert.equal(inactiveRes.active, false);
  const activeRes = await ipcMain.invoke("desktop-agent:set-window-active", { active: true });
  assert.equal(activeRes.ok, true);
  assert.equal(activeRes.active, true);

  desktop.dispose();
  assert.ok(
    ipcMain.removed.includes("desktop-agent:set-mode") &&
      ipcMain.removed.includes("desktop-agent:list-running-apps") &&
      ipcMain.removed.includes("desktop-agent:set-window-active") &&
      ipcMain.removed.includes("desktop-agent:clear-guide"),
    "dispose() unregisters all Guide and mode IPC handlers"
  );
  assert.equal(ipcMain.handlers.size, 0, "zero leaked IPC handlers after dispose()");
});

test("the picked mode comes back after a restart and an account reset, unless policy blocks it", async () => {
  let savedMode;
  let policyBlocked = false;
  const launch = () => {
    const ipcMain = createFakeIpcMain();
    const observer = new DesktopObserver({ platform: "darwin" });
    const BrowserWindowClass = createFakeOverlayBrowserWindowClass([]);
    const desktop = registerDesktopAgentIpc({
      ipcMain,
      BrowserWindowClass,
      observer,
      warmCatalogOnStart: false,
      getSavedMode: () => savedMode,
      saveMode: (mode) => {
        savedMode = mode;
      },
      getPolicySnapshot: () => ({
        success: true,
        status: "managed",
        managed: true,
        policy: {
          features: {
            agentEnabled: true,
            screenContextEnabled: true,
            desktopControlEnabled: !policyBlocked,
          },
        },
      }),
    });
    return {
      desktop,
      mode: async () => (await ipcMain.invoke("desktop-agent:get-mode")).mode,
      pick: (request) => ipcMain.invoke("desktop-agent:set-mode", request),
    };
  };

  let app = launch();
  assert.equal(await app.mode(), "control");
  for (const mode of ["assist", "guide", "preview", "background", "control"]) {
    await app.pick({ mode });
    app.desktop.resetSession();
    assert.equal(await app.mode(), mode, `${mode} after an account reset`);
    app.desktop.dispose();
    app = launch();
    assert.equal(await app.mode(), mode, `${mode} after a restart`);
  }

  await app.pick({ mode: "preview", scopedApp: "Notes" });
  await app.pick({ mode: "bogus" });
  assert.equal(savedMode, "preview");

  policyBlocked = true;
  assert.equal((await app.pick({ mode: "control" })).ok, false);
  assert.equal(await app.mode(), "assist");
  app.desktop.dispose();
  app = launch();
  assert.equal(await app.mode(), "assist");
  assert.equal(savedMode, "preview", "a policy block doesn't replace the user's choice");

  policyBlocked = false;
  app.desktop.dispose();
  app = launch();
  assert.equal(await app.mode(), "preview");
  assert.equal(app.desktop.guideOverlay.scopedApp, null);

  savedMode = "not-a-mode";
  app.desktop.resetSession();
  assert.equal(await app.mode(), "control");
  app.desktop.dispose();
});
