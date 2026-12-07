const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

// The annotate overlay's main-process side (#3634) with Electron stubbed: the
// press gates, the target snapshot taken before any window exists, show only
// after paint, focus per platform, sender checks, submit validation and order,
// teardown, and that no image or transcript reaches the log.
const created = [];
// One event list per test for ordering checks (capture, hide, restore, deliver...).
const timeline = [];
const logs = [];
const screenListeners = new Map();
let cursor = { x: 100, y: 100 };

class FakeBrowserWindow {
  static getAllWindows() {
    return created;
  }

  constructor(options) {
    this.options = options;
    this.calls = [];
    this.visible = false;
    this.focused = false;
    this.destroyed = false;
    this.handle = BigInt(1000 + created.length);
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width,
      height: options.height,
    };
    this.listeners = new Map();
    this.sent = [];
    this.contentsListeners = new Map();
    const mainFrame = {};
    this.webContents = {
      mainFrame,
      on: (event, listener) => this.contentsListeners.set(event, listener),
      send: (channel, payload) => this.sent.push({ channel, payload }),
    };
    created.push(this);
  }
  on(event, listener) {
    this.listeners.set(event, listener);
  }
  setContentProtection(value) {
    this.calls.push(["setContentProtection", value]);
  }
  isDestroyed() {
    return this.destroyed;
  }
  destroy() {
    this.destroyed = true;
    timeline.push("destroy");
  }
  isVisible() {
    return this.visible;
  }
  isFocused() {
    return this.focused;
  }
  show() {
    this.visible = true;
    this.calls.push(["show"]);
  }
  showInactive() {
    this.visible = true;
    this.calls.push(["showInactive"]);
  }
  hide() {
    this.visible = false;
    this.focused = false;
    this.calls.push(["hide"]);
    timeline.push("hide");
  }
  moveTop() {}
  getBounds() {
    return this.bounds;
  }
  setBounds(bounds) {
    this.bounds = bounds;
    this.calls.push(["setBounds", bounds]);
  }
  setFocusable(value) {
    this.calls.push(["setFocusable", value]);
  }
  focus() {
    this.focused = true;
    this.calls.push(["focus"]);
  }
  blur() {
    this.focused = false;
    this.calls.push(["blur"]);
  }
  getNativeWindowHandle() {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(this.handle);
    return buffer;
  }
}

// What the stubbed screenContextCapture reports, reset per test.
// A PNG signature and an IHDR chunk declaring its size; main reads only that.
function pngDeclaring(width, height) {
  const png = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}
const IMAGE = pngDeclaring(2560, 1663);
const DISPLAY_BOUNDS = { x: -1512, y: 0, width: 1512, height: 982 };
const capture = {
  wayland: false,
  access: { granted: true, supported: true, needsRelaunch: false, status: "granted" },
  calls: [],
  requestAccessCalls: 0,
  next: null,
};
function defaultCapture() {
  return {
    png: IMAGE,
    size: { width: 3024, height: 1964 },
    displayId: 7,
    bounds: { ...DISPLAY_BOUNDS },
    scaleFactor: 2,
  };
}

// What the stubbed delivery reports.
const delivery = { calls: [], result: null, throws: false, gate: null };
const onTopCalls = [];

const originalLoad = Module._load;
Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { getPath: () => "/unused" },
      BrowserWindow: FakeBrowserWindow,
      screen: {
        getCursorScreenPoint: () => cursor,
        on: (event, listener) => screenListeners.set(event, listener),
        removeListener: (event, listener) => {
          if (screenListeners.get(event) === listener) screenListeners.delete(event);
        },
      },
    };
  }
  if (request === "./debugLogger") {
    const log = (level) => (message, meta, category) =>
      logs.push({ level, message, meta, category });
    return { warn: log("warn"), debug: log("debug"), info: log("info"), error: log("error") };
  }
  if (request === "./linuxWindowInputRegion") {
    return {
      createLinuxWindowInputRegion: () => ({
        focus: async () => timeline.push("inputRegion.focus"),
        stop: () => {},
      }),
    };
  }
  if (request === "./windowConfig") {
    return {
      ANNOTATE_OVERLAY_WINDOW_CONFIG: { show: false, transparent: false, focusable: true },
      WindowPositionUtil: {
        setupAlwaysOnTop: (win, options) => onTopCalls.push({ win, options }),
      },
    };
  }
  if (request === "./screenContextCapture") {
    return {
      isWaylandSession: () => capture.wayland,
      getAccessResult: () => capture.access,
      requestAccess: async () => {
        capture.requestAccessCalls += 1;
      },
      captureDisplayForAnnotation: (options) => {
        capture.calls.push({ options, windowsAtCall: created.length });
        timeline.push("capture");
        return capture.next ? capture.next(options) : Promise.resolve(defaultCapture());
      },
    };
  }
  if (request === "./annotateDelivery") {
    return {
      deliverAnnotation: async (args) => {
        timeline.push("deliver");
        delivery.calls.push(args);
        if (delivery.gate) await delivery.gate;
        if (delivery.throws) throw new Error("boom");
        return delivery.result ?? { success: true, outcome: args.plan.outcome };
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { AnnotateOverlayManager } = require("../../src/helpers/annotateOverlayManager");
Module._load = originalLoad;

const USER_DATA = path.join(os.tmpdir(), "ow-annotate-overlay-test-user-data");
const OWN_EXE = path.basename(process.execPath);

function reset() {
  created.length = 0;
  timeline.length = 0;
  logs.length = 0;
  onTopCalls.length = 0;
  screenListeners.clear();
  cursor = { x: -700, y: 400 };
  capture.wayland = false;
  capture.access = { granted: true, supported: true, needsRelaunch: false, status: "granted" };
  capture.calls = [];
  capture.requestAccessCalls = 0;
  capture.next = null;
  delivery.calls = [];
  delivery.result = null;
  delivery.throws = false;
  delivery.gate = null;
}

function createWindowManager(platform, overrides = {}) {
  const events = [];
  const notifications = [];
  const selectionManager = {
    lastTarget: null,
    captureTarget: async (options) => {
      timeline.push("captureTarget");
      events.push(["captureTarget", options, created.length]);
      if (platform === "win32") {
        selectionManager.lastTarget = {
          kind: "win-hwnd",
          id: "0x99",
          exeName: "notepad.exe",
          isTerminal: false,
        };
      } else if (platform === "linux") {
        selectionManager.lastTarget = { kind: "xdotool", id: "123", windowClass: "gedit" };
      }
    },
    _isTerminalPid: async () => false,
    restoreWinTarget: async (target) => {
      timeline.push("restore");
      events.push(["restoreWinTarget", target.id]);
      return true;
    },
  };
  const windowManager = {
    events,
    notifications,
    _onboardingActive: false,
    isQuitting: false,
    hotkeyManager: { isInListeningMode: () => false },
    agentWindow: { isRecording: () => false },
    mainWindow: {
      isDestroyed: () => false,
      webContents: {
        send: (channel, payload) => {
          timeline.push("notify");
          notifications.push({ channel, payload });
        },
      },
    },
    textEditMonitor: {
      captureTargetPid: async () => {
        timeline.push("captureTargetPid");
        events.push(["captureTargetPid", created.length]);
        return 42;
      },
      activatePid: async (pid) => {
        timeline.push("restore");
        events.push(["activatePid", pid]);
        return true;
      },
    },
    selectionManager,
    isDictationActive: () => false,
    syncUserRecording: () => events.push("syncUserRecording"),
    _notifyExternalRecordingChanged: () => events.push("notifyExternalRecording"),
    registerExternalLinkHandlers: () => undefined,
    loadWindowContent: async (_win, _isControlPanel, query) => events.push(["load", query]),
    ...overrides,
  };
  return windowManager;
}

const clipboardManager = {
  isLinuxTerminalWindowClass: (windowClass) => /terminal|konsole/i.test(windowClass),
};

function createManager(platform, { windowManager, ...options } = {}) {
  const wm = windowManager ?? createWindowManager(platform);
  const manager = new AnnotateOverlayManager(wm, {
    platform,
    clipboardManager,
    getUserDataDir: () => USER_DATA,
    paintTimeoutMs: 1000,
    loadTimeoutMs: 1000,
    ...options,
  });
  return { manager, windowManager: wm };
}

const fromWin = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function openOverlay(t, platform, options = {}) {
  const { manager, windowManager } = createManager(platform, options);
  t.after(() => manager.cancel());
  await manager.handleHotkey();
  const win = manager.window;
  manager.markReady(fromWin(win));
  manager.markPainted(fromWin(win));
  return { manager, windowManager, win };
}

const submitPayload = (manager, overrides = {}) => ({
  sessionId: manager.sessionId,
  png: Buffer.from(IMAGE),
  transcript: "circle this button",
  deliveryMode: "auto",
  ...overrides,
});

for (const platform of ["darwin", "win32", "linux"]) {
  for (const [label, override] of [
    ["onboarding", { _onboardingActive: true }],
    ["hotkey listening mode", { hotkeyManager: { isInListeningMode: () => true } }],
    ["active dictation", { isDictationActive: () => true }],
    ["an assistant recording", { agentWindow: { isRecording: () => true } }],
  ]) {
    test(`a press during ${label} does nothing at all on ${platform}`, async () => {
      reset();
      const { manager, windowManager } = createManager(platform, {
        windowManager: createWindowManager(platform, override),
      });
      await manager.handleHotkey();
      assert.equal(capture.calls.length, 0);
      assert.equal(created.length, 0);
      assert.equal(manager.isOpen(), false);
      assert.deepEqual(windowManager.notifications, []);
    });
  }

  for (const [label, setup, reason] of [
    ["Wayland", () => (capture.wayland = true), "wayland"],
    [
      "an unsupported capture",
      () => (capture.access = { granted: false, supported: false, status: "unsupported" }),
      "wayland",
    ],
    [
      "no screen recording access",
      () => (capture.access = { granted: false, supported: true, status: "denied" }),
      "permission",
    ],
    [
      "a grant that needs a relaunch",
      () => (capture.access = { granted: true, supported: true, needsRelaunch: true }),
      "relaunch",
    ],
  ]) {
    test(`${label} reports ${reason} and opens no window on ${platform}`, async () => {
      reset();
      setup();
      const { manager, windowManager } = createManager(platform);
      await manager.handleHotkey();
      assert.equal(capture.calls.length, 0);
      assert.equal(created.length, 0);
      assert.equal(manager.isOpen(), false);
      assert.deepEqual(windowManager.notifications, [
        { channel: "annotate-result", payload: { outcome: "unavailable", reason } },
      ]);
      if (reason === "permission") {
        // Only macOS has a prompt to register the app in.
        assert.equal(capture.requestAccessCalls, platform === "darwin" ? 1 : 0);
      }
    });
  }

  test(`the press snapshots the target before any window exists on ${platform}`, async (t) => {
    reset();
    const { manager, windowManager, win } = await openOverlay(t, platform);
    if (platform === "darwin") {
      assert.deepEqual(windowManager.events[0], ["captureTargetPid", 0]);
    } else {
      assert.deepEqual(windowManager.events[0], ["captureTarget", { force: true }, 0]);
    }
    assert.equal(capture.calls[0].windowsAtCall, 0, "the screenshot is taken before the overlay");
    assert.deepEqual(capture.calls[0].options, { point: { x: -700, y: 400 } });
    assert.equal(created.length, 1);
    assert.ok(manager.target);
    assert.deepEqual(
      windowManager.events.find((event) => event[0] === "load"),
      ["load", { annotate: "true" }]
    );
    assert.deepEqual(win.calls[0], ["setContentProtection", true]);
  });

  test(`the window is shown only after the renderer paints on ${platform}`, async (t) => {
    reset();
    const { manager } = createManager(platform);
    t.after(() => manager.cancel());
    await manager.handleHotkey();
    const win = manager.window;
    assert.equal(win.options.show, false);
    assert.deepEqual(win.sent, [], "nothing is sent before the renderer is ready");

    manager.markReady(fromWin(win));
    assert.equal(win.sent.length, 1);
    const [open] = win.sent;
    assert.equal(open.channel, "annotate-overlay-open");
    assert.equal(open.payload.sessionId, manager.sessionId);
    assert.equal(open.payload.image, IMAGE);
    assert.deepEqual(open.payload.imagePx, { width: 3024, height: 1964 });
    assert.deepEqual(open.payload.bounds, DISPLAY_BOUNDS);
    assert.equal(open.payload.scaleFactor, 2);
    assert.equal(win.isVisible(), false, "ready alone does not show the window");

    // Another window or a subframe cannot show it.
    const other = new FakeBrowserWindow({ width: 10, height: 10 });
    manager.markPainted(fromWin(other));
    manager.markPainted({ sender: win.webContents, senderFrame: {} });
    assert.equal(win.isVisible(), false);

    manager.markPainted(fromWin(win));
    assert.equal(win.isVisible(), true);
    assert.deepEqual(win.bounds, DISPLAY_BOUNDS);
    assert.deepEqual(onTopCalls.at(-1).options, { level: "screen-saver" });
    assert.equal(onTopCalls.at(-1).win, win);
    const shownWith = platform === "linux" ? "show" : "showInactive";
    assert.ok(win.calls.some(([name]) => name === shownWith));
    assert.equal(win.isFocused(), true, "the overlay takes the keyboard");
    if (platform === "win32") {
      const focusable = win.calls.findIndex(
        ([name, value]) => name === "setFocusable" && value === true
      );
      assert.ok(focusable >= 0 && focusable < win.calls.findIndex(([name]) => name === "focus"));
    }
  });

  test(`a renderer that never paints is torn down and reported on ${platform}`, async () => {
    reset();
    const { manager, windowManager } = createManager(platform, { paintTimeoutMs: 20 });
    await manager.handleHotkey();
    const win = manager.window;
    manager.markReady(fromWin(win));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(win.isDestroyed(), true);
    assert.equal(
      win.calls.some(([name]) => name === "show" || name === "showInactive"),
      false
    );
    assert.equal(manager.isOpen(), false);
    assert.deepEqual(windowManager.notifications, [
      { channel: "annotate-result", payload: { outcome: "failed", reason: "capture-failed" } },
    ]);
  });

  test(`a second press finishes through the renderer without capturing again on ${platform}`, async (t) => {
    reset();
    const { manager, win } = await openOverlay(t, platform);
    const sessionId = manager.sessionId;
    await manager.handleHotkey();
    assert.equal(capture.calls.length, 1);
    assert.equal(created.length, 1);
    assert.deepEqual(win.sent.at(-1), {
      channel: "annotate-overlay-hotkey",
      payload: { sessionId },
    });
  });

  test(`a cancel while the screenshot is taken never shows a window on ${platform}`, async () => {
    reset();
    let finishCapture;
    capture.next = () =>
      new Promise((resolve) => {
        finishCapture = resolve;
      });
    const { manager, windowManager } = createManager(platform);
    const press = manager.handleHotkey();
    await flush();
    assert.equal(manager.isOpen(), true);
    // A press meanwhile neither captures again nor sends anything.
    await manager.handleHotkey();
    assert.equal(capture.calls.length, 1);

    assert.equal(manager.cancel(), true);
    finishCapture(defaultCapture());
    await press;
    assert.equal(created.length, 0);
    assert.equal(manager.isOpen(), false);
    assert.deepEqual(windowManager.notifications, []);
  });

  test(`a failed capture reports capture-failed and opens nothing on ${platform}`, async () => {
    reset();
    capture.next = async () => null;
    const { manager, windowManager } = createManager(platform);
    await manager.handleHotkey();
    assert.equal(created.length, 0);
    assert.equal(manager.isOpen(), false);
    assert.deepEqual(windowManager.notifications, [
      { channel: "annotate-result", payload: { outcome: "failed", reason: "capture-failed" } },
    ]);
  });

  test(`foreign senders and subframes are refused on ${platform}`, async (t) => {
    reset();
    const { manager, win } = await openOverlay(t, platform);
    const other = new FakeBrowserWindow({ width: 10, height: 10 });
    for (const event of [fromWin(other), { sender: win.webContents, senderFrame: {} }]) {
      assert.equal(manager.cancel(event), false);
      assert.equal(manager.setVoiceState(event, "recording", "a1"), false);
      assert.equal(await manager.submit(event, submitPayload(manager)), false);
    }
    assert.equal(manager.isOpen(), true);
    assert.equal(manager.isRecording(), false);
    assert.equal(delivery.calls.length, 0);
    assert.equal(win.isDestroyed(), false);
  });

  test(`Esc or the cancel button tears the overlay down on ${platform}`, async (t) => {
    reset();
    const { manager, win, windowManager } = await openOverlay(t, platform);
    assert.equal(manager.cancel(fromWin(win)), true);
    assert.deepEqual(win.sent.at(-1), { channel: "annotate-overlay-dismiss", payload: undefined });
    assert.equal(win.isDestroyed(), true);
    assert.equal(win.isVisible(), false);
    assert.equal(manager.isOpen(), false);
    assert.equal(manager.target, null);
    assert.equal(screenListeners.has("display-removed"), false);
    assert.deepEqual(windowManager.notifications, []);
  });

  test(`Esc after paint gives the keyboard back to the press's app on ${platform}`, async (t) => {
    reset();
    const { manager, win, windowManager } = await openOverlay(t, platform);
    windowManager.events.length = 0;
    assert.equal(manager.cancel(fromWin(win)), true);
    await flush();
    const restores = windowManager.events.filter(
      (event) => event[0] === "activatePid" || event[0] === "restoreWinTarget"
    );
    const expected = {
      darwin: [["activatePid", 42]],
      win32: [["restoreWinTarget", "0x99"]],
      // The target gets focus back by itself once the overlay unmaps.
      linux: [],
    }[platform];
    assert.deepEqual(restores, expected);
  });

  test(`main taking the screen cancels without restoring the target on ${platform}`, async (t) => {
    reset();
    const { manager, windowManager } = await openOverlay(t, platform);
    windowManager.events.length = 0;
    assert.equal(manager.cancel(undefined, { restoreFocus: false }), true);
    await flush();
    assert.equal(manager.isOpen(), false);
    assert.equal(
      windowManager.events.some(
        (event) => event[0] === "activatePid" || event[0] === "restoreWinTarget"
      ),
      false
    );
  });

  test(`a press that throws while opening leaves nothing open on ${platform}`, async () => {
    reset();
    const { manager, windowManager } = createManager(platform, {
      windowManager: createWindowManager(platform, {
        registerExternalLinkHandlers: () => {
          throw new Error("window setup failed");
        },
      }),
    });
    await manager.handleHotkey();
    assert.equal(manager.isOpen(), false, "dictation and the assistant are not blocked");
    assert.equal(manager.window, null);
    assert.equal(created.length, 1);
    assert.equal(created[0].isDestroyed(), true);
    assert.deepEqual(windowManager.notifications, [
      { channel: "annotate-result", payload: { outcome: "failed", reason: "capture-failed" } },
    ]);
    // The next press opens normally.
    windowManager.registerExternalLinkHandlers = () => undefined;
    await manager.handleHotkey();
    assert.equal(manager.isOpen(), true);
    manager.cancel();
  });

  test(`a slow load still gets the full paint budget once ready on ${platform}`, async () => {
    reset();
    const { manager, windowManager } = createManager(platform, {
      paintTimeoutMs: 60,
      loadTimeoutMs: 1000,
    });
    await manager.handleHotkey();
    const win = manager.window;
    // Longer than the paint budget, but the page has not reported ready yet.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(win.isDestroyed(), false);
    manager.markReady(fromWin(win));
    await new Promise((resolve) => setTimeout(resolve, 30));
    manager.markPainted(fromWin(win));
    assert.equal(win.isVisible(), true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(win.isDestroyed(), false);
    assert.deepEqual(windowManager.notifications, []);
    manager.cancel();
  });

  test(`a page that never reports ready is given up on ${platform}`, async () => {
    reset();
    const { manager, windowManager } = createManager(platform, { loadTimeoutMs: 30 });
    await manager.handleHotkey();
    const win = manager.window;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(win.isDestroyed(), true);
    assert.equal(manager.isOpen(), false);
    assert.deepEqual(windowManager.notifications.at(-1).payload, {
      outcome: "failed",
      reason: "capture-failed",
    });
  });

  test(`a policy that turns blocking while open delivers nothing on ${platform}`, async (t) => {
    reset();
    let blocked = false;
    const { manager, win, windowManager } = await openOverlay(t, platform, {
      isCaptureBlocked: () => blocked,
    });
    blocked = true;
    assert.equal(await manager.submit(fromWin(win), submitPayload(manager)), false);
    assert.equal(delivery.calls.length, 0);
    assert.equal(win.isDestroyed(), true);
    assert.equal(manager.isOpen(), false);
    assert.deepEqual(windowManager.notifications.at(-1).payload, {
      outcome: "unavailable",
      reason: "policy",
    });
  });

  test(`bad submits are refused and deliver nothing on ${platform}`, async (t) => {
    reset();
    const { manager, win } = await openOverlay(t, platform);
    const event = fromWin(win);
    const oversized = new Uint8Array(64 * 1024 * 1024 + 1);
    oversized.set(IMAGE);
    for (const overrides of [
      { sessionId: "another-session" },
      { sessionId: undefined },
      { png: Buffer.from("not a png at all") },
      { png: Array.from(IMAGE) },
      { png: IMAGE.toString("base64") },
      { png: oversized },
      // A small file declaring a huge bitmap, a zero edge, or no IHDR at all.
      { png: pngDeclaring(60000, 60000) },
      { png: pngDeclaring(2561, 100) },
      { png: pngDeclaring(0, 100) },
      { png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0xaa, 0xbb, 0xcc]) },
      { transcript: 42 },
      { transcript: "x".repeat(20_001) },
    ]) {
      assert.equal(await manager.submit(event, submitPayload(manager, overrides)), false);
    }
    assert.equal(await manager.submit(event, null), false);
    assert.equal(delivery.calls.length, 0);
    assert.equal(win.isVisible(), true, "a refused submit leaves the overlay up");
  });

  test(`a submit before paint is refused on ${platform}`, async (t) => {
    reset();
    const { manager } = createManager(platform);
    t.after(() => manager.cancel());
    await manager.handleHotkey();
    const win = manager.window;
    manager.markReady(fromWin(win));
    assert.equal(await manager.submit(fromWin(win), submitPayload(manager)), false);
    assert.equal(delivery.calls.length, 0);
  });

  test(`submit hides, restores the target, delivers, then destroys on ${platform}`, async (t) => {
    reset();
    const { manager, win, windowManager } = await openOverlay(t, platform);
    timeline.length = 0;
    const result = await manager.submit(fromWin(win), submitPayload(manager));

    const expected =
      platform === "linux"
        ? ["hide", "deliver", "notify", "destroy"]
        : ["hide", "restore", "deliver", "notify", "destroy"];
    assert.deepEqual(timeline, expected);

    const [call] = delivery.calls;
    assert.ok(Buffer.isBuffer(call.png));
    assert.equal(call.folder, path.join(USER_DATA, "annotations"));
    assert.equal(call.clipboardManager, clipboardManager);
    assert.equal(call.plan.transcript, "circle this button");
    if (platform === "linux") {
      // v1 has no Linux image paste: auto saves a file and pastes its path.
      assert.equal(call.plan.saveFile, true);
      assert.equal(call.plan.fellBackToFile, true);
    } else {
      assert.equal(call.plan.pasteImage, true);
    }
    if (platform === "win32") {
      assert.deepEqual(windowManager.events.at(-1), ["restoreWinTarget", "0x99"]);
      assert.equal(call.targetWindow, "0x99");
      const calls = win.calls.map(([name, value]) =>
        value === undefined ? name : `${name}:${value}`
      );
      assert.ok(calls.indexOf("setFocusable:false") > calls.lastIndexOf("hide"));
    } else {
      assert.equal(call.targetWindow, null);
    }
    if (platform === "darwin") {
      assert.deepEqual(windowManager.events.at(-1), ["activatePid", 42]);
    }

    assert.equal(result.success, true);
    assert.deepEqual(windowManager.notifications.at(-1), {
      channel: "annotate-result",
      payload: { outcome: platform === "linux" ? "saved" : "pasted" },
    });
    assert.equal(win.isDestroyed(), true);
    assert.equal(manager.isOpen(), false);
    assert.equal(manager.target, null);
  });

  test(`a second submit while one is delivering is refused on ${platform}`, async (t) => {
    reset();
    const { manager, win } = await openOverlay(t, platform);
    let release;
    delivery.gate = new Promise((resolve) => {
      release = resolve;
    });
    const first = manager.submit(fromWin(win), submitPayload(manager));
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await manager.submit(fromWin(win), submitPayload(manager)), false);
    // A press while it delivers does nothing either.
    const sentBefore = win.sent.length;
    await manager.handleHotkey();
    assert.equal(win.sent.length, sentBefore);
    assert.equal(manager.isOpen(), true, "dictation stays blocked until delivery ends");
    release();
    await first;
    assert.equal(delivery.calls.length, 1);
    assert.equal(manager.isOpen(), false);
  });

  test(`a delivery that throws reports paste-failed and still tears down on ${platform}`, async (t) => {
    reset();
    delivery.throws = true;
    const { manager, win, windowManager } = await openOverlay(t, platform);
    const result = await manager.submit(fromWin(win), submitPayload(manager));
    assert.deepEqual(result, { success: false, outcome: "failed", reason: "paste-failed" });
    assert.deepEqual(windowManager.notifications.at(-1).payload, {
      outcome: "failed",
      reason: "paste-failed",
    });
    assert.equal(win.isDestroyed(), true);
  });

  test(`a renderer crash ends the session and frees the mic on ${platform}`, async (t) => {
    reset();
    const { manager, win, windowManager } = await openOverlay(t, platform);
    assert.equal(manager.setVoiceState(fromWin(win), "recording", "take-1"), true);
    assert.equal(manager.isRecording(), true);
    windowManager.events.length = 0;

    win.contentsListeners.get("render-process-gone")({}, { reason: "crashed", exitCode: 1 });
    assert.equal(manager.isRecording(), false);
    assert.equal(manager.isOpen(), false);
    assert.equal(win.isDestroyed(), true);
    // The mic is freed (the press's app may also get focus back, checked above).
    assert.deepEqual(
      windowManager.events.filter((event) => typeof event === "string"),
      ["syncUserRecording", "notifyExternalRecording"]
    );
  });

  test(`a reload after ready ends the session on ${platform}`, async (t) => {
    reset();
    const { manager, win } = await openOverlay(t, platform);
    win.contentsListeners.get("did-navigate")();
    assert.equal(manager.isOpen(), false);
    assert.equal(win.isDestroyed(), true);
  });
}

test("Windows targets of our own process that are not our windows are dropped", async (t) => {
  reset();
  // A tray-menu press leaves the menu's owner window (ours, but no
  // BrowserWindow) in front; restoring it would steal the paste (#859).
  const windowManager = createWindowManager("win32");
  windowManager.selectionManager.captureTarget = async () => {
    windowManager.selectionManager.lastTarget = {
      kind: "win-hwnd",
      id: "0xdead",
      exeName: OWN_EXE,
      isTerminal: false,
    };
  };
  const { manager, win } = await openOverlay(t, "win32", { windowManager });
  assert.equal(manager.target.winTarget, null);
  await manager.submit(fromWin(win), submitPayload(manager));
  assert.equal(delivery.calls[0].targetWindow, null);
  assert.equal(
    windowManager.events.some((event) => event[0] === "restoreWinTarget"),
    false,
    "no restore is attempted for our own window"
  );
});

test("a Windows target in one of our real windows stays restorable, as for paste-text", async (t) => {
  reset();
  // The control panel's note editor is a legitimate paste target.
  const editor = new FakeBrowserWindow({ width: 800, height: 600 });
  const windowManager = createWindowManager("win32");
  windowManager.selectionManager.captureTarget = async () => {
    windowManager.selectionManager.lastTarget = {
      kind: "win-hwnd",
      id: `0x${editor.handle.toString(16)}`,
      exeName: OWN_EXE,
      isTerminal: false,
    };
  };
  const { manager } = await openOverlay(t, "win32", { windowManager });
  assert.equal(manager.target.winTarget?.id, `0x${editor.handle.toString(16)}`);
});

test("a Windows terminal target makes auto fall back to a saved file", async (t) => {
  reset();
  const windowManager = createWindowManager("win32");
  windowManager.selectionManager.captureTarget = async () => {
    windowManager.selectionManager.lastTarget = {
      kind: "win-hwnd",
      id: "0x77",
      exeName: "WindowsTerminal.exe",
      isTerminal: true,
    };
  };
  const { manager, win } = await openOverlay(t, "win32", { windowManager });
  await manager.submit(fromWin(win), submitPayload(manager));
  assert.equal(delivery.calls[0].plan.saveFile, true);
  assert.equal(delivery.calls[0].plan.fellBackToFile, true);
  assert.equal(delivery.calls[0].targetWindow, "0x77");
});

test("a macOS terminal target is detected from its pid", async (t) => {
  reset();
  const windowManager = createWindowManager("darwin");
  windowManager.selectionManager._isTerminalPid = async (pid) => pid === 42;
  const { manager } = await openOverlay(t, "darwin", { windowManager });
  assert.deepEqual(manager.target, { pid: 42, isTerminal: true });
});

test("a Linux terminal window class is detected", async (t) => {
  reset();
  const windowManager = createWindowManager("linux");
  windowManager.selectionManager.captureTarget = async () => {
    windowManager.selectionManager.lastTarget = { kind: "xdotool", windowClass: "gnome-terminal" };
  };
  const { manager } = await openOverlay(t, "linux", { windowManager });
  assert.equal(manager.target.isTerminal, true);
});

test("a plain Uint8Array from IPC is accepted as the PNG", async (t) => {
  reset();
  const { manager, win } = await openOverlay(t, "darwin");
  const bytes = new Uint8Array(IMAGE.length + 4);
  bytes.set(IMAGE, 4);
  const view = bytes.subarray(4);
  const result = await manager.submit(fromWin(win), submitPayload(manager, { png: view }));
  assert.equal(result.success, true);
  assert.ok(Buffer.isBuffer(delivery.calls[0].png));
  assert.ok(delivery.calls[0].png.equals(IMAGE));
});

test("an unknown delivery mode falls back to auto", async (t) => {
  reset();
  const { manager, win } = await openOverlay(t, "darwin");
  await manager.submit(fromWin(win), submitPayload(manager, { deliveryMode: "../../etc" }));
  assert.equal(delivery.calls[0].plan.mode, "auto");
});

for (const [label, isCaptureBlocked] of [
  ["a blocked policy", () => true],
  [
    "a policy check that throws",
    () => {
      throw new Error("no policy yet");
    },
  ],
]) {
  test(`${label} reports policy and captures nothing`, async () => {
    reset();
    const { manager, windowManager } = createManager("win32", { isCaptureBlocked });
    await manager.handleHotkey();
    assert.equal(capture.calls.length, 0);
    assert.equal(created.length, 0);
    assert.deepEqual(windowManager.notifications.at(-1).payload, {
      outcome: "unavailable",
      reason: "policy",
    });
  });
}

// main.js's gate (createAnnotateCaptureGate): a missing, failed or blocking
// snapshot refuses at once; one still loading is refreshed and refused unless
// it settles allowed, as capture-screen-context does.
const { createAnnotateCaptureGate } = require("../../src/helpers/annotateOverlayManager");
const DENIED = { features: { screenContextEnabled: false } };
const LOADING = { success: false, status: "loading", managed: false, code: "POLICY_LOADING" };
for (const [label, snapshot, refreshed, blocked] of [
  ["an undefined policy snapshot", undefined, undefined, true],
  ["an error policy snapshot", { success: false, status: "error" }, undefined, true],
  [
    "a managed denial",
    { success: true, status: "managed", managed: true, policy: DENIED },
    undefined,
    true,
  ],
  ["an unmanaged user", { success: true, status: "unmanaged", managed: false }, undefined, false],
  ["a loading policy that never settles", LOADING, null, true],
  [
    "a loading policy that settles to a denial",
    LOADING,
    { success: true, status: "managed", managed: true, policy: DENIED },
    true,
  ],
  [
    "a loading policy that settles allowed",
    LOADING,
    { success: true, status: "unmanaged", managed: false },
    false,
  ],
]) {
  test(`main's capture gate with ${label} ${blocked ? "refuses" : "allows"} the capture`, async (t) => {
    reset();
    const refreshes = [];
    const gate = createAnnotateCaptureGate({
      getCurrent: () => snapshot,
      refresh: () => {
        refreshes.push(true);
        // null: the refresh hangs, and the timeout reads the held verdict.
        return refreshed === null ? new Promise(() => {}) : refreshed;
      },
      timeoutMs: 20,
    });
    const { manager, windowManager } = createManager("darwin", { isCaptureBlocked: gate });
    t.after(() => manager.cancel());
    await manager.handleHotkey();
    assert.equal(refreshes.length, snapshot?.status === "loading" ? 1 : 0);
    if (blocked) {
      assert.equal(capture.calls.length, 0);
      assert.equal(created.length, 0);
      assert.equal(manager.isOpen(), false);
      assert.deepEqual(windowManager.notifications.at(-1).payload, {
        outcome: "unavailable",
        reason: "policy",
      });
    } else {
      assert.equal(capture.calls.length, 1);
      assert.equal(manager.isOpen(), true);
    }
  });
}

test("voice state: dictation or the assistant on the mic refuses a recording", async (t) => {
  reset();
  let dictating = true;
  let assistantRecording = false;
  const windowManager = createWindowManager("darwin", {
    isDictationActive: () => dictating,
    agentWindow: { isRecording: () => assistantRecording },
  });
  // The press itself is made while nothing records.
  dictating = false;
  const { manager, win } = await openOverlay(t, "darwin", { windowManager });
  dictating = true;
  assert.equal(manager.setVoiceState(fromWin(win), "recording", "a1"), false);
  dictating = false;
  assistantRecording = true;
  assert.equal(manager.setVoiceState(fromWin(win), "recording", "a1"), false);
  assistantRecording = false;
  assert.equal(manager.isRecording(), false);

  windowManager.events.length = 0;
  assert.equal(manager.setVoiceState(fromWin(win), "recording", "a1"), true);
  assert.equal(manager.isRecording(), true);
  assert.deepEqual(windowManager.events, ["syncUserRecording", "notifyExternalRecording"]);
  // Another take cannot hijack the state; an unknown state is refused.
  assert.equal(manager.setVoiceState(fromWin(win), "idle", "a2"), false);
  assert.equal(manager.setVoiceState(fromWin(win), "paused", "a1"), false);
  assert.equal(manager.setVoiceState(fromWin(win), "transcribing", "a1"), true);
  assert.equal(manager.isRecording(), false);
  assert.equal(manager.setVoiceState(fromWin(win), "idle", "a1"), true);
  assert.equal(manager.setVoiceState(fromWin(win), "recording", "a2"), true);
});

test("closing the window cancels it, unless the app is quitting", async (t) => {
  reset();
  const { manager, win, windowManager } = await openOverlay(t, "win32");
  let prevented = false;
  windowManager.isQuitting = true;
  win.listeners.get("close")({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, false);
  assert.equal(manager.isOpen(), true);

  windowManager.isQuitting = false;
  win.listeners.get("close")({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  assert.equal(manager.isOpen(), false);
  assert.equal(win.isDestroyed(), true);
});

test("removing the covered display cancels; another display does not", async (t) => {
  reset();
  const { manager } = await openOverlay(t, "darwin");
  const onRemoved = screenListeners.get("display-removed");
  onRemoved({}, { id: 99 });
  assert.equal(manager.isOpen(), true);
  onRemoved({}, { id: 7 });
  assert.equal(manager.isOpen(), false);
});

test("a press after a finished session opens a fresh window", async (t) => {
  reset();
  const { manager, win } = await openOverlay(t, "darwin");
  const firstSession = manager.sessionId;
  manager.cancel(fromWin(win));
  await manager.handleHotkey();
  assert.equal(created.length, 2);
  assert.notEqual(manager.window, win);
  assert.notEqual(manager.sessionId, firstSession);
});

test("storage: the default folder until synced, and no sweep before the first sync", () => {
  reset();
  const { manager } = createManager("darwin");
  assert.equal(manager.resolvedFolder(), path.join(USER_DATA, "annotations"));
  assert.equal(manager.runRetentionCleanup(), null);

  manager.setStorageSettings({ saveFolder: "relative/folder", retentionDays: 13 });
  assert.equal(manager.resolvedFolder(), path.join(USER_DATA, "annotations"));
  assert.equal(manager.storage.retentionDays, 7);

  const folder = path.join(os.tmpdir(), "ow-annotate-overlay-test-missing-folder");
  manager.setStorageSettings({ saveFolder: folder, retentionDays: 30 });
  assert.equal(manager.resolvedFolder(), folder);
  assert.deepEqual(manager.runRetentionCleanup(), { deleted: 0, kept: 0, failed: 0 });
});

test("no image data or transcript reaches the log", async (t) => {
  reset();
  const secret = "my secret transcript words";
  const { manager, win } = await openOverlay(t, "win32");
  manager.setVoiceState(fromWin(win), "recording", "a1");
  await manager.submit(fromWin(win), submitPayload(manager, { transcript: secret }));
  delivery.throws = true;
  const second = await openOverlay(t, "win32");
  await second.manager.submit(fromWin(second.win), submitPayload(second.manager));

  assert.ok(logs.length > 0, "the flow logs something");
  const isBytes = (value) =>
    Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer;
  for (const entry of logs) {
    assert.equal(entry.category, "annotate");
    for (const value of Object.values(entry.meta ?? {})) {
      assert.equal(isBytes(value), false, `"${entry.message}" logs raw bytes`);
    }
    const text = JSON.stringify(entry);
    assert.equal(text.includes(secret), false, `"${entry.message}" logs the transcript`);
    assert.equal(text.includes(IMAGE.toString("base64")), false);
    assert.equal(text.includes(USER_DATA), false, `"${entry.message}" logs a path`);
    assert.equal(text.includes("0x99"), false, `"${entry.message}" logs the target window`);
  }
});
