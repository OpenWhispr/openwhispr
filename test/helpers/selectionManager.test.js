const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

const selectionManagerPath = require.resolve("../../src/helpers/selectionManager");
// selectionManager requires "./debugLogger" at load.
const debugLoggerStub = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  trace: () => {},
  log: () => {},
  error: () => {},
};

const originalLoad = Module._load;

function loadSelectionManager({ spawn, execFile } = {}) {
  delete require.cache[selectionManagerPath];
  Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === "electron") {
      return { clipboard: { readText: () => "", writeText: () => {} } };
    }
    if (request === "./debugLogger") {
      return debugLoggerStub;
    }
    if (request === "child_process" && (spawn || execFile)) {
      return { ...childProcess, ...(spawn && { spawn }), ...(execFile && { execFile }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require("../../src/helpers/selectionManager");
  } finally {
    Module._load = originalLoad;
  }
}

const SelectionManager = loadSelectionManager();

function makeHarness({
  selections = ["original"],
  now = () => 1000,
  pasteResult = { restoreComplete: Promise.resolve() },
} = {}) {
  const reads = [...selections];
  const pastes = [];
  const textEditMonitor = {
    stopMonitoring() {},
    lastTargetPid: 42,
    activatePid: async (pid) => pid === 42,
    getSelectedText: async () => {
      const value = reads.shift();
      if (value === undefined) return { state: "unavailable" };
      if (value === null) return { state: "none" };
      if (typeof value === "object") return value;
      return { state: "selected", text: value };
    },
  };
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    _pasteText: async (text, options) => {
      pastes.push({ text, options });
      return pasteResult;
    },
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor,
    platform: "darwin",
    now,
  });
  return { manager, pastes };
}

test("captures an exact selection in an opaque session", async () => {
  const { manager } = makeHarness({ selections: ["first\nsecond 😀"] });
  const result = await manager.captureSelectedText();

  assert.equal(result.status, "selected");
  assert.equal(result.text, "first\nsecond 😀");
  assert.equal(result.characterCount, 14);
  assert.ok(result.sessionId);
});

test("macOS selection capture waits for the press-time PID lookup", async () => {
  const { manager } = makeHarness();
  let resolvePid;
  const monitor = manager.textEditMonitor;
  monitor.lastTargetPid = null;
  monitor._captureTargetPromise = new Promise((resolve) => {
    resolvePid = resolve;
  });
  let settled = false;
  const capture = manager.captureSelectedText().then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "a pending target is not reported as unavailable");
  monitor.lastTargetPid = 42;
  monitor._captureTargetPromise = null;
  resolvePid(42);
  const result = await capture;
  assert.equal(result.status, "selected");
  assert.equal(result.text, "original");
  assert.ok(result.sessionId);
});

test("captures a verified writable caret in an opaque delivery session", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  const result = await manager.captureSelectedText({ probeEditable: true });

  assert.equal(result.status, "editable");
  assert.ok(result.sessionId);
});

test("assistant capture declines a writable field with no way to identify it", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  assert.deepEqual(await manager.captureSelectedText({ assistant: true, probeEditable: true }), {
    status: "none",
  });
  assert.equal(manager.sessions.size, 0);
});

test("an assistant selection edit never reads or activates the panel as the target", async () => {
  const { manager, pastes } = makeHarness();
  const capture = await manager.captureSelectedText({ assistant: true });
  let probed = false;
  manager._readCurrentSelection = async () => {
    probed = true;
    return { status: "selected", text: "original" };
  };
  const result = await manager.replaceSelectedText(capture.sessionId, "Replacement", {
    webContents: { isFocused: () => true },
  });
  assert.equal(result.code, "target_changed");
  assert.equal(probed, false);
  assert.deepEqual(pastes, []);
  assert.equal(manager.sessions.size, 0);
});

for (const selected of [false, true]) {
  const kind = selected ? "selection" : "caret";
  const read = (fieldKey) =>
    selected
      ? { state: "selected", text: "same text", fieldKey }
      : { state: "none", editable: true, fieldKey };
  const deliver = (manager, id) =>
    selected
      ? manager.replaceSelectedText(id, "Replacement")
      : manager.pasteAtCapturedTarget(id, "Answer");

  test(`assistant ${kind} refuses another field in the same document`, async () => {
    const { manager, pastes } = makeHarness({ selections: [read("one"), read("two")] });
    manager.textEditMonitor.activatePid = () => assert.fail("must not activate the old app");
    const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
    assert.equal("fieldKey" in capture, false);
    assert.deepEqual(await deliver(manager, capture.sessionId), {
      success: false,
      code: "target_changed",
    });
    assert.deepEqual(pastes, []);
    assert.equal(manager.sessions.size, 0);
  });

  test(`assistant ${kind} expires even during clipboard waits`, async () => {
    let now = 100;
    const { manager } = makeHarness({ selections: [read("one"), read("one")], now: () => now });
    const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
    let cancelled = false;
    manager.clipboardManager._pasteText = async (_text, options) => {
      now += SelectionManager.SESSION_TTL_MS + 1;
      cancelled = options.isCancelled();
      return { pasted: !cancelled };
    };
    const result = await deliver(manager, capture.sessionId);
    assert.equal(cancelled, true);
    assert.equal(result.success, false);
    assert.equal(manager.sessions.size, 0);
  });

  for (const changed of [false, true]) {
    test(`assistant ${kind} rechecks the ${changed ? "changed" : "same"} field at dispatch`, async () => {
      const last = changed ? "two" : "one";
      const { manager } = makeHarness({ selections: [read("one"), read("one"), read(last)] });
      manager.textEditMonitor._readFrontmostPid = async () => 42;
      manager.textEditMonitor.isFocusedEditable = async (_target, onField) => {
        onField(last);
        return "editable";
      };
      let dispatched = false;
      manager.clipboardManager._pasteText = async (_text, options) => {
        assert.equal(options.isCancelled(), false);
        dispatched = await options.validateTarget();
        return { pasted: dispatched, reason: dispatched ? undefined : "target-changed" };
      };
      const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
      const result = await deliver(manager, capture.sessionId);
      assert.equal(dispatched, !changed);
      assert.equal(result.success, !changed);
      if (changed) assert.equal(result.code, "target_changed");
      assert.equal(manager.sessions.size, 0);
    });
  }
}

test("assistant replaceSelectedText preserves selection_changed and modifiers_held codes without probing app context", async () => {
  for (const [revalidation, expectedCode] of [
    [{ status: "none", target: { kind: "mac-pid", pid: 42 } }, "selection_changed"],
    [{ status: "unavailable", code: "modifiers_held" }, "modifiers_held"],
  ]) {
    let contextCalls = 0;
    const { manager } = makeHarness({
      selections: [{ state: "selected", text: "original", fieldKey: "one" }],
    });
    manager.textEditMonitor.getAppContext = async () => {
      contextCalls += 1;
      return { windowTitle: "Doc" };
    };
    const capture = await manager.captureSelectedText({ assistant: true });
    assert.equal(contextCalls, 1);
    manager._readCurrentSelection = async () => revalidation;
    const result = await manager.replaceSelectedText(capture.sessionId, "Replacement");
    assert.deepEqual(result, { success: false, code: expectedCode });
    assert.equal(
      contextCalls,
      1,
      "must not probe app context when selection is missing/unavailable"
    );
    assert.equal(manager.sessions.size, 0);
  }
});

test("pasteAtCapturedTarget handles a webContents destroyed mid-probe cleanly", async () => {
  let destroyed = false;
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true, fieldKey: "one" },
      { state: "none", editable: true, fieldKey: "one" },
    ],
  });
  const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  const originalRead = manager._readCurrentSelection.bind(manager);
  manager._readCurrentSelection = async (...args) => {
    const res = await originalRead(...args);
    destroyed = true;
    return res;
  };
  const webContents = {
    isDestroyed: () => destroyed,
    isFocused: () => {
      if (destroyed) throw new TypeError("Object has been destroyed");
      return false;
    },
  };
  const result = await manager.pasteAtCapturedTarget(capture.sessionId, "Answer", { webContents });
  assert.deepEqual(result, { success: false, code: "target_changed" });
  assert.equal(manager.sessions.size, 0);
});

test("assistant caret tolerates macOS unread badge changes while rejecting real tab/window title switches", async () => {
  const titles = ["(1) Slack - #general", "(2) Slack - #general", "(2) Slack - #general"];
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true, fieldKey: "one" },
      { state: "none", editable: true, fieldKey: "one" },
    ],
  });
  manager.textEditMonitor.getAppContext = async () => ({ windowTitle: titles.shift() });
  const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Answer"), {
    success: true,
  });

  // Real tab/document change must still reject.
  const tabTitles = ["Doc A", "Doc B"];
  const { manager: m2 } = makeHarness({
    selections: [
      { state: "none", editable: true, fieldKey: "one" },
      { state: "none", editable: true, fieldKey: "one" },
    ],
  });
  m2.textEditMonitor.getAppContext = async () => ({ windowTitle: tabTitles.shift() });
  const c2 = await m2.captureSelectedText({ assistant: true, probeEditable: true });
  assert.deepEqual(await m2.pasteAtCapturedTarget(c2.sessionId, "Answer"), {
    success: false,
    code: "target_changed",
  });
});

test("Windows assistant caret rejects tab switches via window title and omits targetWindow restore", async () => {
  const pastes = [];
  const winTarget1 = { kind: "win-hwnd", id: "00001A2B" };
  const winTarget2 = { kind: "win-hwnd", id: "00001A2B" };
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (op) => op(),
      _pasteText: async (text, options) => {
        pastes.push({ text, options });
        return { pasted: true, restoreComplete: Promise.resolve() };
      },
    },
    textEditMonitor: {
      stopMonitoring: () => {},
    },
    platform: "win32",
    now: () => 1000,
  });
  manager.lastTarget = winTarget1;
  manager._targetTitles.set(winTarget1, "fileA.ts - Visual Studio Code");
  manager._targetTitles.set(winTarget2, "fileA.ts - Visual Studio Code");
  manager._readCurrentSelection = async () => ({
    status: "editable",
    fieldKey: "42.100",
    target: winTarget1,
  });
  const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.equal(capture.status, "editable");
  manager._readCurrentSelection = async () => ({
    status: "editable",
    fieldKey: "42.100",
    target: winTarget2,
  });
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Answer"), {
    success: true,
  });
  assert.equal(pastes.length, 1);
  assert.equal(
    "targetWindow" in pastes[0].options,
    false,
    "assistant paste must fail closed, not restore"
  );

  // Now switch VS Code tab on the same HWND + RuntimeId.
  const winTarget3 = { kind: "win-hwnd", id: "00001A2B" };
  manager._targetTitles.set(winTarget3, "fileB.ts - Visual Studio Code");
  manager._readCurrentSelection = async () => ({
    status: "editable",
    fieldKey: "42.100",
    target: winTarget1,
  });
  const c2 = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  manager._readCurrentSelection = async () => ({
    status: "editable",
    fieldKey: "42.100",
    target: winTarget3,
  });
  assert.deepEqual(await manager.pasteAtCapturedTarget(c2.sessionId, "Answer"), {
    success: false,
    code: "target_changed",
  });
});

test("assistant paste declines when pasteResult.notRead resolves true", async () => {
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true, fieldKey: "one" },
      { state: "none", editable: true, fieldKey: "one" },
    ],
  });
  manager.clipboardManager._pasteText = async () => ({
    pasted: true,
    notRead: Promise.resolve(true),
    restoreComplete: Promise.resolve(),
  });
  const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Answer"), {
    success: false,
    code: "paste_failed",
  });
  assert.equal(manager.sessions.size, 0);
});

test("Windows real _readWindowsSelection preserves press-time window title across object spread and validates at dispatch", async () => {
  let liveTitle = "fileA.ts - Visual Studio Code";
  let validatePassed = null;
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (op) => op(),
      resolveWindowsFastPasteBinary: () => "mock-win-paste",
      isTerminalSignature: () => false,
      _pasteText: async (_text, options) => {
        validatePassed = await options.validateTarget();
        return { pasted: validatePassed, restoreComplete: Promise.resolve() };
      },
    },
    textEditMonitor: {
      isFocusedEditable: async (_target, onField) => {
        onField("42.100");
        return "editable";
      },
      stopMonitoring: () => {},
    },
    platform: "win32",
    now: () => 1000,
  });
  manager._probeTarget = async () => {
    const t = { kind: "win-hwnd", id: "00001A2B", exeName: "Code.exe" };
    manager._targetTitles.set(t, liveTitle);
    return t;
  };
  manager._captureViaClipboard = async () => ({
    status: "none",
    target: { kind: "win-hwnd", id: "00001A2B" },
  });

  await manager.captureTarget();
  const cap = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.equal(cap.status, "editable");
  // Same tab succeeds through real _readWindowsSelection + real _isCapturedCaretTarget.
  assert.deepEqual(await manager.pasteAtCapturedTarget(cap.sessionId, "Answer"), {
    success: true,
  });
  assert.equal(validatePassed, true);

  // Switching tab on the same HWND + RuntimeId declines with target_changed.
  await manager.captureTarget();
  const cap2 = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  liveTitle = "fileB.ts - Visual Studio Code";
  assert.deepEqual(await manager.pasteAtCapturedTarget(cap2.sessionId, "Answer"), {
    success: false,
    code: "target_changed",
  });
});

test("Linux Wayland AT-SPI preserves press-time window title across fresh target construction and validates at dispatch", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX helper script test");
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const scriptPath = path.join(os.tmpdir(), `mock-atspi-${process.pid}-${Date.now()}.sh`);
  fs.writeFileSync(scriptPath, "#!/bin/sh\necho 'ATSPI_NONE 777'\n", { mode: 0o755 });
  t.after(() => fs.rmSync(scriptPath, { force: true }));

  let liveTitle = "fileA.ts - Visual Studio Code";
  let validatePassed = null;
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (op) => op(),
      _isWayland: () => true,
      isLinuxTerminalWindowClass: () => false,
      resolveLinuxFastPasteBinary: () => scriptPath,
      _pasteText: async (_text, options) => {
        validatePassed = await options.validateTarget();
        return { pasted: validatePassed, restoreComplete: Promise.resolve() };
      },
    },
    textEditMonitor: {
      isFocusedEditable: async (_target, onField) => {
        onField("10,20,300,40,0");
        return "editable";
      },
      stopMonitoring: () => {},
    },
    platform: "linux",
    now: () => 1000,
  });
  manager._getLinuxAtspiTarget = async () => {
    const tTarget = { kind: "atspi-pid", id: "777" };
    manager._targetTitles.set(tTarget, liveTitle);
    return tTarget;
  };

  await manager.captureTarget();
  const cap = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.equal(cap.status, "editable");
  assert.deepEqual(await manager.pasteAtCapturedTarget(cap.sessionId, "Answer"), {
    success: true,
  });
  assert.equal(validatePassed, true);

  await manager.captureTarget();
  const cap2 = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  liveTitle = "fileB.ts - Visual Studio Code";
  assert.deepEqual(await manager.pasteAtCapturedTarget(cap2.sessionId, "Answer"), {
    success: false,
    code: "target_changed",
  });
});

test("the editable probe only runs when the capture requests it", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  manager._isTerminalPid = async () => {
    throw new Error("must not resolve terminal identity without probeEditable");
  };

  assert.equal((await manager.captureSelectedText()).status, "none");
});

// Generated text pasted into a shell executes on its embedded newlines, so a
// terminal's empty prompt must never read as a writable caret.
test("a macOS terminal's empty prompt never becomes a caret delivery target", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  manager.clipboardManager.isTerminalSignature = (signature) =>
    signature.toLowerCase().includes("iterm");
  manager._readExecutablePath = async () => "/Applications/iTerm.app/Contents/MacOS/iTerm2";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

test("a terminal-flagged target is refused as a caret destination without probing", async () => {
  const probes = [];
  const manager = new SelectionManager({
    clipboardManager: {
      isTerminalSignature: (signature) => signature.toLowerCase().includes("terminal"),
    },
    textEditMonitor: {
      isFocusedEditable: async (target) => {
        probes.push(target);
        return "editable";
      },
    },
    platform: "win32",
    now: () => 1000,
  });
  const flagged = { kind: "win-hwnd", id: "1A", isTerminal: true };
  const byExeName = { kind: "win-hwnd", id: "2B", exeName: "WindowsTerminal.exe" };
  const editor = { kind: "win-hwnd", id: "3C", exeName: "notepad.exe" };

  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: flagged }, flagged, true)).status,
    "none"
  );
  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: byExeName }, byExeName, true))
      .status,
    "none"
  );
  assert.equal(probes.length, 0);
  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: editor }, editor, true)).status,
    "editable"
  );
  assert.equal(probes.length, 1);
});

// The Windows copy reports only the HWND; the press-time probe's exe name and
// terminal flag must survive onto the target the caret check and session see.
test("a Windows caret read keeps the press-time identity the copy doesn't report", async () => {
  const probes = [];
  const manager = new SelectionManager({
    clipboardManager: {
      resolveWindowsFastPasteBinary: () => "windows-fast-paste.exe",
      isTerminalSignature: (signature) => signature.toLowerCase().includes("terminal"),
    },
    textEditMonitor: {
      isFocusedEditable: async (target) => {
        probes.push(target);
        return "editable";
      },
    },
    platform: "win32",
    now: () => 1000,
  });
  manager._captureViaClipboard = async () => ({
    status: "none",
    target: { kind: "win-hwnd", id: "1A" },
  });
  const read = (expectedTarget) =>
    manager._readWindowsSelection(expectedTarget, { probeEditable: true });

  const terminal = await read({ kind: "win-hwnd", id: "1A", isTerminal: true });
  assert.equal(terminal.status, "none");
  assert.equal(probes.length, 0);

  const editor = await read({ kind: "win-hwnd", id: "1A", exeName: "notepad.exe" });
  assert.equal(editor.status, "editable");
  assert.equal(editor.target.exeName, "notepad.exe");
});

// AT-SPI targets carry only a pid — no window class or exe name for the
// signature check — so the executable name must be resolved before a Wayland
// terminal's empty prompt can read as a writable caret.
test("a Linux AT-SPI terminal pid never becomes a caret delivery target", async () => {
  const probes = [];
  const executableByPid = { 4321: "gnome-terminal-", 8765: "gedit" };
  const manager = new SelectionManager({
    clipboardManager: {
      isTerminalSignature: (signature) => signature.toLowerCase().includes("gnome-terminal"),
    },
    textEditMonitor: {
      isFocusedEditable: async (target) => {
        probes.push(target);
        return "editable";
      },
    },
    platform: "linux",
    now: () => 1000,
  });
  manager._readExecutablePath = async (pid) => executableByPid[pid] ?? "";
  const terminal = { kind: "atspi-pid", id: "4321" };
  const editor = { kind: "atspi-pid", id: "8765" };

  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: terminal }, terminal, true)).status,
    "none"
  );
  assert.equal(probes.length, 0, "a terminal pid must be refused without probing");
  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: editor }, editor, true)).status,
    "editable"
  );
  assert.equal(probes.length, 1);
});

test("a Linux caret probe is bound to the target's process", async () => {
  const probes = [];
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {
      isFocusedEditable: async (target) => {
        probes.push(target);
        return target.pid ? "editable" : "not_editable";
      },
    },
    platform: "linux",
    now: () => 1000,
  });
  const windowPids = { "xdotool 7": "111", "kdotool {kde}": "222" };
  manager._readWindowPid = async (tool, id) => windowPids[`${tool} ${id}`] ?? null;
  const mark = (target) => manager._markEditableCaret({ status: "none", target }, target, true);

  const cases = [
    [{ kind: "atspi-pid", id: "333" }, "333"],
    [{ kind: "x11-window", id: "7", windowClass: "gedit" }, "111"],
    [{ kind: "kde-window", id: "{kde}", windowClass: "kate" }, "222"],
    [{ kind: "hyprland-window", id: "0xabc", windowClass: "gedit", pid: 444 }, 444],
  ];
  for (const [target, pid] of cases) {
    const result = await mark(target);
    assert.equal(result.status, "editable", target.kind);
    assert.deepEqual(result.target, target, "the stored target is unchanged");
    assert.equal(probes.at(-1).pid, pid, target.kind);
  }

  // A window whose process can't be read is never a caret.
  for (const target of [
    { kind: "x11-window", id: "8", windowClass: "gedit" },
    { kind: "hyprland-window", id: "0xdef", windowClass: "gedit", pid: null },
  ]) {
    assert.equal((await mark(target)).status, "none", target.kind);
    assert.ok(!probes.at(-1).pid, target.kind);
  }
});

// Answers keyed by the command line; anything else fails like a missing tool.
function loadWithExecFile(outputs) {
  return loadSelectionManager({
    execFile: (command, args, options, callback) => {
      const stdout = outputs[[command, ...args].join(" ")];
      callback(stdout === undefined ? new Error("failed") : null, stdout ?? "", "");
    },
  });
}

test("a Linux window's pid is read by its window id", async () => {
  const Manager = loadWithExecFile({
    "xdotool getwindowpid 7": "111\n",
    "kdotool getwindowpid {kde}": "222\n",
    "xdotool getwindowpid 9": "0\n",
  });
  const manager = new Manager({ clipboardManager: {}, platform: "linux", now: () => 1000 });

  assert.equal(await manager._readWindowPid("xdotool", "7"), "111");
  assert.equal(await manager._readWindowPid("kdotool", "{kde}"), "222");
  assert.equal(await manager._readWindowPid("xdotool", "9"), null);
  assert.equal(await manager._readWindowPid("xdotool", "8"), null);
});

test("a Hyprland target carries the pid hyprctl reports", async () => {
  const activeWindow = (fields) => ({
    "hyprctl activewindow -j": JSON.stringify({ address: "0xabc", class: "Gedit", ...fields }),
  });
  const read = (outputs) =>
    new (loadWithExecFile(outputs))({
      clipboardManager: { commandExists: (command) => command === "hyprctl" },
      platform: "linux",
      now: () => 1000,
    })._getLinuxTarget();

  assert.deepEqual(await read(activeWindow({ pid: 444 })), {
    kind: "hyprland-window",
    id: "0xabc",
    windowClass: "gedit",
    pid: 444,
  });
  assert.equal((await read(activeWindow({}))).pid, null);
  assert.equal((await read(activeWindow({ pid: -1 }))).pid, null);
});

test("replaces only when target and exact selection still match", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original", "original"] });
  const capture = await manager.captureSelectedText();
  const result = await manager.replaceSelectedText(capture.sessionId, "improved", {
    restoreClipboard: true,
  });

  assert.deepEqual(result, { success: true });
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].text, "improved");
  assert.equal(pastes[0].options.restoreClipboard, true);
});

test("a replacement ends AutoLearn's watch on the last dictation before it pastes", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original", "original"] });
  const capture = await manager.captureSelectedText();
  const pastesWhenStopped = [];
  manager.textEditMonitor.stopMonitoring = () => pastesWhenStopped.push(pastes.length);
  await manager.replaceSelectedText(capture.sessionId, "improved");
  assert.deepEqual(pastesWhenStopped, [0]);
});

test("does not paste when the selection changed", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original", "different"] });
  const capture = await manager.captureSelectedText();
  const result = await manager.replaceSelectedText(capture.sessionId, "improved");

  assert.deepEqual(result, { success: false, code: "selection_changed" });
  assert.equal(pastes.length, 0);
});

// macOS reports whether the target took the text. A PDF or a web page never does.
test("an edit the target never read is reported as not pasted", async () => {
  for (const [notRead, expected] of [
    [true, { success: false, code: "paste_failed" }],
    [false, { success: true }],
  ]) {
    const { manager } = makeHarness({
      selections: ["original", "original"],
      pasteResult: { restoreComplete: Promise.resolve(), notRead: Promise.resolve(notRead) },
    });
    const capture = await manager.captureSelectedText();
    assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), expected);
  }
});

// A shell runs pasted text at each line break. The selection itself can still be read.
test("text selected in a macOS terminal is captured but never replaced", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original", "original"] });
  manager.clipboardManager.isTerminalSignature = (signature) =>
    signature.toLowerCase().includes("terminal");
  manager._readExecutablePath = async () =>
    "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal";
  const capture = await manager.captureSelectedText();

  assert.equal(capture.status, "selected");
  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "line one\nline two"), {
    success: false,
    code: "paste_failed",
  });
  assert.deepEqual(pastes, []);
});

test("text selected in a Windows terminal is never replaced", async () => {
  for (const [identity, replaced] of [
    [{ isTerminal: true }, false],
    [{ exeName: "WindowsTerminal.exe" }, false],
    [{ exeName: "notepad.exe" }, true],
  ]) {
    const pastes = [];
    const manager = new SelectionManager({
      clipboardManager: {
        runClipboardOperation: (operation) => operation(),
        resolveWindowsFastPasteBinary: () => "windows-fast-paste.exe",
        isTerminalSignature: (signature) => signature.toLowerCase().includes("terminal"),
        _pasteText: async (text) => pastes.push(text),
      },
      platform: "win32",
      now: () => 1000,
    });
    manager.lastTarget = { kind: "win-hwnd", id: "1A", ...identity };
    // The copy reports only the window.
    manager._captureViaClipboard = async () => ({
      status: "selected",
      text: "original",
      target: { kind: "win-hwnd", id: "1A" },
    });
    const capture = await manager.captureSelectedText();
    const result = await manager.replaceSelectedText(capture.sessionId, "improved");

    assert.equal(result.success, replaced, JSON.stringify(identity));
    assert.deepEqual(pastes, replaced ? ["improved"] : []);
  }
});

test("cancelling a selection edit while native revalidation waits prevents its paste", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original"] });
  const capture = await manager.captureSelectedText();
  let finishRead;
  manager._readCurrentSelection = () => new Promise((resolve) => (finishRead = resolve));
  const replacement = manager.replaceSelectedText(capture.sessionId, "Late edit");
  manager.cancelSelectionEdit(capture.sessionId);
  finishRead({ status: "selected", text: "original", target: { kind: "mac-pid", pid: 42 } });
  assert.deepEqual(await replacement, { success: false, code: "cancelled" });
  assert.deepEqual(pastes, []);
});

// Keys still held past the modifier wait (#2113) block the edit at two points.
// Both must say so: "selection_unavailable" sends the user to permissions
// settings and "paste_failed" hides that the edit is on the clipboard.
test("a replacement blocked by held modifiers at revalidation reports modifiers_held", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original"] });
  const capture = await manager.captureSelectedText();
  manager._readCurrentSelection = async () => ({ status: "unavailable", code: "modifiers_held" });

  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(pastes.length, 0);
});

test("a replacement whose paste was held back for modifiers reports modifiers_held", async () => {
  const { manager, pastes } = makeHarness({
    selections: ["original", "original"],
    pasteResult: { restoreComplete: Promise.resolve(), pasted: false, reason: "modifiers-held" },
  });
  const capture = await manager.captureSelectedText();

  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(pastes.length, 1);
});

// No Wayland clipboard written on wlroots, Hyprland or niri (#2621): the edit says
// why rather than "could not replace".
for (const [reason, code] of [
  ["wl-copy-missing", "wl_copy_missing"],
  ["wl-copy-failed", "wl_copy_failed"],
]) {
  test(`a replacement held back for ${reason} reports ${code}`, async () => {
    const { manager, pastes } = makeHarness({
      selections: ["original", "original"],
      pasteResult: { restoreComplete: Promise.resolve(), pasted: false, reason },
    });
    const capture = await manager.captureSelectedText();

    assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
      success: false,
      code,
    });
    assert.equal(pastes.length, 1);
  });
}

test("selection sessions are single-use", async () => {
  const { manager } = makeHarness({ selections: ["original", "original", "original"] });
  const capture = await manager.captureSelectedText();
  assert.equal((await manager.replaceSelectedText(capture.sessionId, "first")).success, true);
  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "second"), {
    success: false,
    code: "session_expired",
  });
});

test("expired sessions fail without reading or replacing the selection", async () => {
  let currentTime = 1000;
  const { manager, pastes } = makeHarness({
    selections: ["original", "original"],
    now: () => currentTime,
  });
  const capture = await manager.captureSelectedText();
  currentTime += 5 * 60 * 1000 + 1;

  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "improved"), {
    success: false,
    code: "session_expired",
  });
  assert.equal(pastes.length, 0);
});

test("oversized selections are rejected before creating a session", async () => {
  const { manager } = makeHarness({ selections: ["x".repeat(6001)] });
  assert.deepEqual(await manager.captureSelectedText(), {
    status: "too_large",
    characterCount: 6001,
    maxCharacters: 6000,
  });
  assert.equal(manager.sessions.size, 0);
});

// Exercises the clipboard-sentinel path (Windows/Linux) with injected
// clipboard reads, covering the KDE desync guard: a clipboard side the
// sentinel write never reached must not be mistaken for the copied selection.
function makeCaptureHarness({ readClipboard, platform = "linux" }) {
  const writes = [];
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    _saveClipboard: () => ({ type: "text", data: "user clipboard" }),
    _restoreClipboard: () => {},
    _writeClipboardTextAll: (text) => writes.push(text),
    _readClipboardTextAll: () => readClipboard(writes),
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: {},
    platform,
    now: () => 1000,
  });
  return { manager, writes };
}

const CAPTURE_TARGET = { kind: "x11-window", id: "7" };

test("stale text on a desynced clipboard side is never treated as the selection", async () => {
  const { manager, writes } = makeCaptureHarness({
    readClipboard: (written) => ["stale text", written[0]],
  });
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: CAPTURE_TARGET }),
    null
  );

  assert.equal(result.status, "none");
  assert.equal(writes.at(-1), "user clipboard");
});

test("a copy that replaces the sentinel is captured and the clipboard restored", async () => {
  let polled = false;
  const { manager, writes } = makeCaptureHarness({
    readClipboard: (written) => {
      if (written.length === 0) return ["user clipboard"];
      if (!polled) {
        polled = true;
        return [written[0]];
      }
      return ["copied selection", written[0]];
    },
  });
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: CAPTURE_TARGET }),
    null
  );

  assert.equal(result.status, "selected");
  assert.equal(result.text, "copied selection");
  assert.equal(writes.at(-1), "user clipboard");
});

for (const platform of ["darwin", "win32"]) {
  test(`${platform}: a selection already on the clipboard is captured after the sentinel`, async () => {
    let copySent = false;
    const { manager, writes } = makeCaptureHarness({
      platform,
      readClipboard: (written) =>
        written.length === 0 || copySent ? ["user clipboard"] : [written[0]],
    });
    const result = await manager._captureViaClipboard(async () => {
      copySent = true;
      return { success: true, target: CAPTURE_TARGET };
    }, null);

    assert.equal(result.status, "selected");
    assert.equal(result.text, "user clipboard");
    assert.equal(writes.at(-1), "user clipboard");
  });

  test(`${platform}: an unobserved sentinel does not turn old clipboard text into a selection`, async () => {
    const { manager } = makeCaptureHarness({
      platform,
      readClipboard: () => ["user clipboard"],
    });
    const result = await manager._captureViaClipboard(
      async () => ({ success: true, target: CAPTURE_TARGET }),
      null
    );

    assert.equal(result.status, "none");
  });
}

test("a Linux clipboard side that reappears after the sentinel remains stale", async () => {
  let copySent = false;
  const { manager } = makeCaptureHarness({
    readClipboard: (written) => {
      if (written.length === 0 || copySent) return ["user clipboard"];
      return [written[0]];
    },
  });
  const result = await manager._captureViaClipboard(async () => {
    copySent = true;
    return { success: true, target: CAPTURE_TARGET };
  }, null);

  assert.equal(result.status, "none");
});

// A line copy (one line + trailing terminator) from an empty-selection Ctrl+C
// in editors like VS Code must never be mistaken for a real selection.
const VSCODE_TARGET = { kind: "x11-window", id: "7", windowClass: "code" };

function makeLineCopyHarness(copiedText) {
  let polled = false;
  return makeCaptureHarness({
    readClipboard: (written) => {
      if (written.length === 0) return ["user clipboard"];
      if (!polled) {
        polled = true;
        return [written[0]];
      }
      return [copiedText, written[0]];
    },
  });
}

test("a line copy from an empty selection in a line-copy editor reads as no selection", async () => {
  const { manager, writes } = makeLineCopyHarness("const x = 1;\r\n");
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: VSCODE_TARGET }),
    VSCODE_TARGET
  );

  assert.equal(result.status, "none");
  assert.equal(writes.at(-1), "user clipboard");
});

test("a multi-line selection in a line-copy editor is still captured", async () => {
  const { manager } = makeLineCopyHarness("first line\nsecond line\n");
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: VSCODE_TARGET }),
    VSCODE_TARGET
  );

  assert.equal(result.status, "selected");
  assert.equal(result.text, "first line\nsecond line\n");
});

test("a trailing-newline selection outside line-copy editors is still captured", async () => {
  const { manager } = makeLineCopyHarness("whole line\n");
  const firefoxTarget = { kind: "x11-window", id: "7", windowClass: "org.mozilla.firefox" };
  const result = await manager._captureViaClipboard(
    async () => ({ success: true, target: firefoxTarget }),
    firefoxTarget
  );

  assert.equal(result.status, "selected");
  assert.equal(result.text, "whole line\n");
});

test("does not overwrite a clipboard value copied while capture is in flight", async () => {
  let userCopied = false;
  const { manager, writes } = makeCaptureHarness({
    readClipboard: (written) => {
      if (written.length === 0) return ["user clipboard"];
      return userCopied ? ["new user clipboard", written[0]] : ["user clipboard", written[0]];
    },
  });

  const result = await manager._captureViaClipboard(async () => {
    userCopied = true;
    return { success: false };
  }, null);

  assert.deepEqual(result, { status: "unavailable", code: "copy_failed" });
  assert.equal(writes.at(-1), "new user clipboard");
});

// captureTarget() fires on every toggle press, including stop, and the AT-SPI
// probe can outlive fast cloud transcription. Reading lastTarget before the
// stop-press probe lands must wait for it instead of failing closed.
test("captureSelectedText awaits an in-flight target probe before reading lastTarget", async () => {
  const clipboardManager = { runClipboardOperation: (operation) => operation() };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  let resolveProbe;
  manager._getLinuxTarget = () => new Promise((resolve) => (resolveProbe = resolve));
  manager._readCurrentSelection = async (expectedTarget) =>
    expectedTarget
      ? { status: "selected", text: "picked", target: expectedTarget }
      : { status: "unavailable", code: "target_unavailable" };

  const probe = manager.captureTarget();
  const read = manager.captureSelectedText();
  resolveProbe({ kind: "atspi-pid", id: "2524568" });
  await probe;

  const result = await read;
  assert.equal(result.status, "selected");
  assert.equal(result.text, "picked");
});

test("start target captures share in-flight and recent work", async () => {
  let now = 1000;
  let calls = 0;
  const resolvers = [];
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "linux",
    now: () => now,
  });
  manager._probeTarget = () => {
    calls += 1;
    return new Promise((resolve) => resolvers.push(resolve));
  };

  const first = manager.captureTarget();
  const joined = manager.captureTarget();
  assert.equal(calls, 1);
  resolvers[0]({ kind: "atspi-pid", id: "1" });
  await Promise.all([first, joined]);

  const reused = manager.captureTarget();
  assert.equal(calls, 1);
  await reused;

  now += 250;
  const refreshed = manager.captureTarget();
  assert.equal(calls, 2);
  resolvers[1]({ kind: "atspi-pid", id: "2" });
  await refreshed;
});

test("a failed target probe is retried rather than reused", async () => {
  let calls = 0;
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  manager._probeTarget = async () => {
    calls += 1;
    return null;
  };

  await manager.captureTarget();
  await manager.captureTarget();
  assert.equal(calls, 2);
});

test("a forced probe stays fresh and older work cannot overwrite it", async () => {
  const clipboardManager = { runClipboardOperation: (operation) => operation() };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  const resolvers = [];
  manager._getLinuxTarget = () => new Promise((resolve) => resolvers.push(resolve));

  const first = manager.captureTarget();
  const second = manager.captureTarget({ force: true });
  resolvers[1]({ kind: "atspi-pid", id: "2" });
  await second;
  resolvers[0]({ kind: "atspi-pid", id: "1" });
  await first;

  assert.deepEqual(manager.lastTarget, { kind: "atspi-pid", id: "2" });
});

test("Wayland target lookup attempts AT-SPI once", async () => {
  const spawnCalls = [];
  const SpawningSelectionManager = loadSelectionManager({
    spawn: (command, args) => {
      spawnCalls.push({ command, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      process.nextTick(() => child.emit("close", 1));
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: {
      _isWayland: () => true,
      commandExists: () => false,
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
    },
    platform: "linux",
    now: () => 1000,
  });

  assert.equal(await manager._getLinuxTarget(), null);
  assert.equal(await manager._getLinuxTarget(), null);
  assert.deepEqual(spawnCalls, [
    { command: "/tmp/linux-fast-paste", args: ["--atspi-target"] },
    { command: "/tmp/linux-fast-paste", args: ["--atspi-target"] },
  ]);
});

test("an AT-SPI timeout opens a cooldown and retries after it expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000;
  let spawns = 0;
  let kills = 0;
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      spawns += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        kills += 1;
      };
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: {
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
    },
    platform: "linux",
    now: () => now,
  });

  const first = manager._getLinuxAtspiTarget();
  t.mock.timers.tick(2000);
  assert.equal(await first, null);
  assert.equal(spawns, 1);
  assert.equal(kills, 1);

  const cooledTarget = manager._getLinuxAtspiTarget();
  assert.equal(spawns, 1, "a target probe must not spawn during the cooldown");
  assert.equal(await cooledTarget, null);
  const cooledSelection = manager._readLinuxAtspiSelection("/tmp/linux-fast-paste", {
    kind: "atspi-pid",
    id: "42",
  });
  assert.equal(spawns, 1, "a selection read must not spawn during the cooldown");
  assert.equal((await cooledSelection).code, "accessibility_unavailable");

  now += 2000;
  const retry = manager._getLinuxAtspiTarget();
  t.mock.timers.tick(2000);
  assert.equal(await retry, null);
  assert.equal(spawns, 2);
  assert.equal(kills, 2);

  now += 2000;
  const selection = manager._readLinuxAtspiSelection("/tmp/linux-fast-paste", {
    kind: "atspi-pid",
    id: "42",
  });
  t.mock.timers.tick(1200);
  assert.equal((await selection).status, "unavailable");
  assert.equal(spawns, 3);
  assert.equal(kills, 3);
  const cooledBySelection = manager._getLinuxAtspiTarget();
  assert.equal(spawns, 3, "a selection timeout must cool down target probes too");
  assert.equal(await cooledBySelection, null);
});

test("older AT-SPI timeouts cannot cool down a newer successful probe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let spawns = 0;
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      spawns += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      if (spawns >= 3) {
        process.nextTick(() => {
          child.stdout.emit("data", "TARGET ATSPI 42\n");
          child.emit("close", 0);
        });
      }
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: {
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
    },
    platform: "linux",
    now: () => 1000,
  });

  const olderTarget = manager._getLinuxAtspiTarget();
  const olderSelection = manager._readLinuxAtspiSelection("/tmp/linux-fast-paste", {
    kind: "atspi-pid",
    id: "42",
  });
  const newer = manager._getLinuxAtspiTarget();
  assert.deepEqual(await newer, { kind: "atspi-pid", id: "42" });
  t.mock.timers.tick(2000);
  assert.equal(await olderTarget, null);
  assert.equal((await olderSelection).status, "unavailable");

  const next = manager._getLinuxAtspiTarget();
  assert.equal(spawns, 4, "neither older timeout may open a cooldown");
  assert.deepEqual(await next, { kind: "atspi-pid", id: "42" });
});

// The Windows paste path restores the window captured at record start (#859).
// getWinTarget hands the paste that HWND exactly as --detect-only printed
// it ("TARGET %p", hex) so the binary's base-16 --restore-window parse round-trips.
test("getWinTarget returns the hex HWND a win32 probe captured (#859)", async () => {
  const spawnCalls = [];
  const SpawningSelectionManager = loadSelectionManager({
    spawn: (command, args) => {
      spawnCalls.push({ command, args });
      const probe = new EventEmitter();
      probe.stdout = new EventEmitter();
      probe.stderr = new EventEmitter();
      process.nextTick(() => {
        probe.stdout.emit(
          "data",
          "TARGET 00001A2B\nWINDOW_CLASS Chrome_WidgetWin_1\nIS_TERMINAL false\n"
        );
        probe.emit("close", 0);
      });
      return probe;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: { resolveWindowsFastPasteBinary: () => "/tmp/windows-fast-paste.exe" },
    textEditMonitor: {},
    platform: "win32",
    now: () => 1000,
  });

  await manager.captureTarget();

  assert.deepEqual(spawnCalls, [
    { command: "/tmp/windows-fast-paste.exe", args: ["--detect-only"] },
  ]);
  assert.equal((await manager.getWinTarget())?.id, "00001A2B");
});

// The paste helper pastes into whatever is in front when its restore fails, so a paste
// that may only land in one window asks first whether that window came forward.
test("restoreWinTarget is true only when the captured window is in front afterwards", async () => {
  const spawnCalls = [];
  let front = "00001A2B";
  let exitCode = 0;
  const SpawningSelectionManager = loadSelectionManager({
    spawn: (command, args) => {
      spawnCalls.push(args);
      const probe = new EventEmitter();
      probe.stdout = new EventEmitter();
      probe.stderr = new EventEmitter();
      process.nextTick(() => {
        probe.stdout.emit("data", `TARGET ${front}\nIS_TERMINAL false\n`);
        probe.emit("close", exitCode);
      });
      return probe;
    },
  });
  let binary = "/tmp/windows-fast-paste.exe";
  const manager = new SpawningSelectionManager({
    clipboardManager: { resolveWindowsFastPasteBinary: () => binary },
    textEditMonitor: {},
    platform: "win32",
  });
  const terminal = { kind: "win-hwnd", id: "0x1a2b" };

  assert.equal(await manager.restoreWinTarget(terminal), true, "same handle, other spelling");
  assert.deepEqual(spawnCalls[0], ["--restore-window", "0x1a2b", "--detect-only"]);

  front = "00009999";
  assert.equal(await manager.restoreWinTarget(terminal), false, "another window came forward");

  front = "00001A2B";
  exitCode = 2;
  assert.equal(await manager.restoreWinTarget(terminal), false, "the helper failed");

  exitCode = 0;
  assert.equal(await manager.restoreWinTarget({ kind: "win-hwnd", id: "junk" }), false);
  assert.equal(await manager.restoreWinTarget({ kind: "x11-window", id: "7" }), false);

  binary = null;
  assert.equal(await manager.restoreWinTarget(terminal), false, "no helper, no paste");
});

test("a win32 target's app context has its exe, class and title, and a browser's page host", async () => {
  let exeName = "chrome.exe";
  let windowClass = "Chrome_WidgetWin_1";
  let returnedHost = "mail.google.com";
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      const probe = new EventEmitter();
      probe.stdout = new EventEmitter();
      probe.stderr = new EventEmitter();
      process.nextTick(() => {
        probe.stdout.emit(
          "data",
          `TARGET 00001A2B\nWINDOW_CLASS ${windowClass}\nEXE_NAME ${exeName}\n` +
            "WINDOW_TITLE Inbox - Gmail - Google Chrome\nIS_TERMINAL false\n"
        );
        probe.emit("close", 0);
      });
      return probe;
    },
  });
  const hostReads = [];
  const manager = new SpawningSelectionManager({
    clipboardManager: { resolveWindowsFastPasteBinary: () => "/tmp/windows-fast-paste.exe" },
    textEditMonitor: {
      getWindowUrlHost: async (windowId) => {
        hostReads.push(windowId);
        return returnedHost;
      },
    },
    platform: "win32",
    now: () => 1000,
  });

  await manager.captureTarget();
  assert.deepEqual(hostReads, [], "a capture, which also runs before a paste, never reads it");

  const capture = manager.captureTarget({ force: true });
  const [contextA, contextB] = await Promise.all([
    manager.getTargetAppContext(),
    manager.getTargetAppContext(),
    capture,
  ]);

  const expected = {
    appSignature: "chrome.exe Chrome_WidgetWin_1",
    windowTitle: "Inbox - Gmail - Google Chrome",
    urlHost: "mail.google.com",
  };
  assert.deepEqual(contextA, expected);
  assert.deepEqual(contextB, expected);
  assert.deepEqual(hostReads, ["00001A2B"], "concurrent context reads coalesce into one spawn");
  // The title stays in the main process: the target itself never carries it.
  assert.equal(JSON.stringify(manager.lastTarget).includes("Inbox"), false);

  // When no host is returned, urlHost is omitted so title fallback applies.
  returnedHost = null;
  await manager.captureTarget({ force: true });
  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "chrome.exe Chrome_WidgetWin_1",
    windowTitle: "Inbox - Gmail - Google Chrome",
  });
  assert.equal(hostReads.length, 2);

  // Other browsers (Firefox, Edge, uppercase exe names) also query the page host.
  returnedHost = "github.com";
  for (const [nextExe, nextClass] of [
    ["firefox.exe", "MozillaWindowClass"],
    ["msedge.exe", "Chrome_WidgetWin_1"],
    ["CHROME.EXE", "Chrome_WidgetWin_1"],
  ]) {
    exeName = nextExe;
    windowClass = nextClass;
    await manager.captureTarget({ force: true });
    assert.equal((await manager.getTargetAppContext()).urlHost, "github.com", nextExe);
  }
  assert.equal(hostReads.length, 5);

  // Electron apps and UWP frames share window classes or titles but have no page address.
  for (const [nextExe, nextClass] of [
    ["slack.exe", "Chrome_WidgetWin_1"],
    ["ApplicationFrameHost.exe", "ApplicationFrameWindow"],
  ]) {
    exeName = nextExe;
    windowClass = nextClass;
    await manager.captureTarget({ force: true });
    const ctx = await manager.getTargetAppContext();
    assert.equal(ctx.appSignature, `${nextExe} ${nextClass}`);
    assert.equal("urlHost" in ctx, false, nextExe);
  }
  assert.equal(hostReads.length, 5);

  // Missing or partial textEditMonitor degrades cleanly without throwing.
  exeName = "chrome.exe";
  windowClass = "Chrome_WidgetWin_1";
  const withoutMonitor = new SpawningSelectionManager({
    clipboardManager: { resolveWindowsFastPasteBinary: () => "/tmp/windows-fast-paste.exe" },
    textEditMonitor: {},
    platform: "win32",
    now: () => 1000,
  });
  await withoutMonitor.captureTarget({ force: true });
  assert.deepEqual(await withoutMonitor.getTargetAppContext(), {
    appSignature: "chrome.exe Chrome_WidgetWin_1",
    windowTitle: "Inbox - Gmail - Google Chrome",
  });
});

test("the app context of a macOS target names the app from its pid", async () => {
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {
      lastTargetPid: 42,
      getAppContext: async (pid) =>
        pid === 42
          ? { appName: "Google Chrome", bundleId: "com.google.Chrome", urlHost: "mail.google.com" }
          : null,
    },
    platform: "darwin",
    now: () => 1000,
  });

  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "Google Chrome com.google.Chrome",
    windowTitle: undefined,
    urlHost: "mail.google.com",
  });
});

test("an X11 target's window title is read only when the app context is asked for", async () => {
  const calls = [];
  const ExecSelectionManager = loadSelectionManager({
    execFile: (command, args, _options, callback) => {
      calls.push([command, ...args]);
      callback(null, "Inbox - Gmail - Mozilla Firefox\n", "");
    },
  });
  const manager = new ExecSelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  manager.lastTarget = { kind: "x11-window", id: "7", windowClass: "firefox" };

  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "firefox",
    windowTitle: "Inbox - Gmail - Mozilla Firefox",
  });
  assert.deepEqual(calls, [["xdotool", "getwindowname", "7"]]);
});

test("an AT-SPI target is named from its pid and titled from its window", async () => {
  let stdout = "";
  const SpawningSelectionManager = loadSelectionManager({
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      process.nextTick(() => {
        child.stdout.emit("data", stdout);
        child.emit("close", 0);
      });
      return child;
    },
  });
  const manager = new SpawningSelectionManager({
    clipboardManager: { resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste" },
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  manager._readTargetNames = async (pid) => (pid === "42" ? "chrome" : "");
  const title = "Inbox - Gmail - Google Chrome";

  stdout = `TARGET ATSPI 42\nWINDOW_TITLE_B64 ${Buffer.from(title).toString("base64")}\n`;
  manager.lastTarget = await manager._getLinuxAtspiTarget();
  assert.deepEqual(manager.lastTarget, { kind: "atspi-pid", id: "42" });
  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "chrome",
    windowTitle: title,
  });

  // An older helper prints no title.
  stdout = "TARGET ATSPI 42\n";
  manager.lastTarget = await manager._getLinuxAtspiTarget();
  assert.deepEqual(await manager.getTargetAppContext(), {
    appSignature: "chrome",
    windowTitle: null,
  });
  assert.equal(
    await new SelectionManager({ platform: "linux", textEditMonitor: {} }).getTargetAppContext(),
    null
  );
});

// captureTarget() nulls lastTarget while its probe runs; a paste racing the
// stop-press probe must wait for the answer instead of restoring nothing.
test("getWinTarget waits for an in-flight probe before answering", async () => {
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "win32",
    now: () => 1000,
  });
  let resolveProbe;
  manager._probeTarget = () => new Promise((resolve) => (resolveProbe = resolve));

  const probe = manager.captureTarget();
  const pending = manager.getWinTarget();
  resolveProbe({ kind: "win-hwnd", id: "0000F00D" });
  await probe;

  assert.equal((await pending)?.id, "0000F00D");
});

test("getWinTarget is null without a capture or with a non-Windows target", async () => {
  const manager = new SelectionManager({
    clipboardManager: {},
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  assert.equal(await manager.getWinTarget(), null);

  manager.lastTarget = { kind: "x11-window", id: "7" };
  assert.equal(await manager.getWinTarget(), null);
});

// Replacement text typed into a shell executes on its embedded newlines, so a
// terminal target must read as no selection (standalone dictation), not as an
// editable selection.
test("a terminal target reads as no selection", async () => {
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    isLinuxTerminalWindowClass: (windowClass) => windowClass === "konsole",
  };
  const manager = new SelectionManager({
    clipboardManager,
    platform: "linux",
    now: () => 1000,
  });
  const terminalTarget = { kind: "kde-window", id: "9", windowClass: "konsole" };
  manager._getLinuxTarget = async () => terminalTarget;

  const result = await manager._readLinuxSelection(null);
  assert.equal(result.status, "none");
  assert.deepEqual(result.target, terminalTarget);
});

// Capture runs right after the voice assistant hotkey press, while its keys are
// often still down. A Ctrl+C sent into them copies nothing, so capture waits for
// the release and fails closed when the keys stay held.
for (const [modifiers, expectCopy] of [
  ["held", false],
  ["released", true],
  ["unknown", true],
]) {
  test(`Linux selection capture ${expectCopy ? "copies" : "sends no copy"} when modifiers are ${modifiers}`, async () => {
    let copyAttempts = 0;
    const manager = new SelectionManager({
      clipboardManager: {
        runClipboardOperation: (operation) => operation(),
        isLinuxTerminalWindowClass: () => false,
        resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
        _awaitModifierRelease: async () => ({ state: modifiers, waitedMs: 0 }),
      },
      textEditMonitor: {},
      platform: "linux",
      now: () => 1000,
    });
    const target = { kind: "x11-window", id: "7", windowClass: "org.gnome.texteditor" };
    manager._getLinuxTarget = async () => target;
    manager._captureViaClipboard = async () => {
      copyAttempts += 1;
      return { status: "none", target };
    };

    const result = await manager._readLinuxSelection(null);

    assert.equal(copyAttempts, expectCopy ? 1 : 0);
    assert.deepEqual(
      result,
      expectCopy ? { status: "none", target } : { status: "unavailable", code: "modifiers_held" }
    );
  });
}

// The target was classified before the wait. If focus moved while the keys were
// held (say, to a terminal), a copy chord would reach a window nobody checked:
// a plain Ctrl+C there interrupts whatever is running.
for (const [waitedMs, focusMoved, expectCopy] of [
  [400, true, false],
  [400, false, true],
  [0, true, true],
]) {
  test(`Linux selection capture ${expectCopy ? "copies" : "sends no copy"} after a ${waitedMs} ms wait when focus ${focusMoved ? "moved" : "stayed"}`, async () => {
    let copyAttempts = 0;
    let targetReads = 0;
    const manager = new SelectionManager({
      clipboardManager: {
        runClipboardOperation: (operation) => operation(),
        isLinuxTerminalWindowClass: (windowClass) => windowClass === "konsole",
        resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
        _awaitModifierRelease: async () => ({ state: "released", waitedMs }),
      },
      textEditMonitor: {},
      platform: "linux",
      now: () => 1000,
    });
    const target = { kind: "kde-window", id: "7", windowClass: "kate" };
    const terminal = { kind: "kde-window", id: "9", windowClass: "konsole" };
    manager._getLinuxTarget = async () => {
      targetReads += 1;
      return targetReads > 1 && focusMoved ? terminal : target;
    };
    manager._captureViaClipboard = async () => {
      copyAttempts += 1;
      return { status: "none", target };
    };

    const result = await manager._readLinuxSelection(null);

    assert.equal(copyAttempts, expectCopy ? 1 : 0);
    assert.equal(targetReads, waitedMs > 0 ? 2 : 1, "only a real wait pays for a second lookup");
    if (!expectCopy) assert.deepEqual(result, { status: "target_changed", code: "focus_moved" });
  });
}

test("a Linux session revalidation declines when focus moved during the modifier wait", async () => {
  let targetReads = 0;
  let pastes = 0;
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      isLinuxTerminalWindowClass: () => false,
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
      _awaitModifierRelease: async () => ({ state: "released", waitedMs: 400 }),
      _pasteText: async () => {
        pastes += 1;
        return { pasted: true };
      },
    },
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  const target = { kind: "kde-window", id: "7", windowClass: "kate" };
  const other = { kind: "kde-window", id: "9", windowClass: "konsole" };
  manager._getLinuxTarget = async () => (++targetReads % 2 === 0 ? other : target);
  manager.sessions.set("edit", { kind: "selection", text: "old", target, expiresAt: 2000 });

  assert.deepEqual(await manager.replaceSelectedText("edit", "new"), {
    success: false,
    code: "target_changed",
  });
  assert.equal(pastes, 0);
});

// macOS accessibility never resolves a focused element in Chromium browsers, so
// a synthetic ⌘C is the only way to tell a real selection from an empty field.
function makeMacClipboardHarness({ copyOutput = "COPY_OK 42 Dia", copied = null } = {}) {
  const writes = [];
  // The copied text only becomes visible after the helper runs; anything on the
  // clipboard beforehand is baselined as stale.
  let copySent = false;
  let currentCopied = copied;
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    resolveFastPasteBinary: () => "/bin/macos-fast-paste",
    isTerminalSignature: (signature) => /ghostty|iterm|terminal/i.test(signature || ""),
    _saveClipboard: () => ({ type: "text", data: "user clipboard" }),
    _restoreClipboard: () => {},
    _writeClipboardTextAll: (text) => {
      writes.push(text);
      if (text.startsWith("__OPENWHISPR_SELECTION_")) copySent = false;
    },
    _readClipboardTextAll: () => {
      if (writes.length === 0) return ["user clipboard"];
      const latest = writes.at(-1);
      return copySent && currentCopied !== null ? [currentCopied, latest] : [latest];
    },
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor: { lastTargetPid: 42, getSelectedText: async () => ({ state: "unavailable" }) },
    platform: "darwin",
    now: () => 1000,
  });
  manager._runCopyHelper = async () => {
    copySent = true;
    return { success: true, stdout: copyOutput, stderr: "" };
  };
  return {
    manager,
    writes,
    setCopied: (next) => {
      currentCopied = next;
    },
  };
}

test("an inaccessible macOS target falls back to a synthetic copy", async () => {
  const { manager, writes } = makeMacClipboardHarness({ copied: "the selected paragraph" });
  const result = await manager.captureSelectedText();

  assert.equal(result.status, "selected");
  assert.equal(result.text, "the selected paragraph");
  assert.equal(writes.at(-1), "user clipboard");
});

test("nothing selected in an inaccessible macOS target reads as no selection", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  assert.equal((await manager.captureSelectedText()).status, "none");
});

test("a copy landing in a different app than expected reports the target changed", async () => {
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 99 Some Other App",
    copied: "text from the wrong app",
  });
  assert.equal((await manager.captureSelectedText()).status, "target_changed");
});

// Replacement text typed into a shell executes on its embedded newlines, and
// terminals without an accessibility tree reach editing only via this path.
test("a macOS terminal selection reads as no selection", async () => {
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Ghostty",
    copied: "rm -rf important",
  });
  assert.equal((await manager.captureSelectedText()).status, "none");
});

// A bare caret in VS Code copies the whole line, which must never be mistaken
// for a selection and silently rewritten.
test("a macOS line copy in a line-copy editor reads as no selection", async () => {
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Code",
    copied: "const x = 1;\n",
  });
  assert.equal((await manager.captureSelectedText()).status, "none");
});

test("an unverifiable macOS field with no selection stays on the panel route", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "unknown";

  const result = await manager.captureSelectedText({ probeEditable: true });
  assert.equal(result.status, "none");
  assert.equal(result.sessionId, undefined);
});

test("a confirmed non-editable macOS focus stays on the panel route", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "not_editable";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

test("an unknown verdict in a terminal is still refused as a caret", async () => {
  const { manager } = makeMacClipboardHarness({ copyOutput: "COPY_OK 42 Ghostty", copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "unknown";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

// COPY_OK reports the app name best-effort; when it is missing, the executable
// must be resolved before an unnamed terminal can be trusted as a caret.
test("an unnamed macOS target resolves the executable before trusting a caret", async () => {
  const { manager } = makeMacClipboardHarness({ copyOutput: "COPY_OK 42", copied: null });
  manager.textEditMonitor.isFocusedEditable = async () => "editable";
  manager._readExecutablePath = async () => "/Applications/Ghostty.app/Contents/MacOS/ghostty";

  assert.equal((await manager.captureSelectedText({ probeEditable: true })).status, "none");
});

test("a failed macOS copy stays non-fatal so the command still runs", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  manager._runCopyHelper = async () => ({ success: false, stdout: "", stderr: "" });

  assert.deepEqual(await manager.captureSelectedText(), {
    status: "unavailable",
    code: "accessibility_unavailable",
  });
});

test("a missing copy helper stays non-fatal so the command still runs", async () => {
  const { manager } = makeMacClipboardHarness();
  manager.clipboardManager.resolveFastPasteBinary = () => null;

  assert.deepEqual(await manager.captureSelectedText(), {
    status: "unavailable",
    code: "accessibility_unavailable",
  });
});

// The clipboard fallback is macOS-only; Windows and Linux keep their own capture
// paths untouched.
test("a win32 read never reaches the macOS clipboard fallback", async () => {
  let macCalled = false;
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      resolveWindowsFastPasteBinary: () => null,
    },
    textEditMonitor: { lastTargetPid: 42 },
    platform: "win32",
    now: () => 1000,
  });
  manager._readMacSelectionViaClipboard = async () => {
    macCalled = true;
    return { status: "selected", text: "wrong platform" };
  };

  const result = await manager._readCurrentSelection({ kind: "win-hwnd", id: "7" });

  assert.equal(macCalled, false);
  assert.deepEqual(result, { status: "unavailable", code: "copy_helper_unavailable" });
});

test("empty replacement output is rejected without consuming a paste", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original"] });
  const capture = await manager.captureSelectedText();
  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, ""), {
    success: false,
    code: "invalid_replacement",
  });
  assert.equal(pastes.length, 0);
});

test("pastes an assistant response only while the captured caret target is still editable", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  const result = await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response");

  assert.deepEqual(result, { success: true });
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].text, "Agent response");
});

for (const pendingCheck of ["selection", "window title"]) {
  test(`cancelling caret delivery during the ${pendingCheck} check prevents its paste`, async () => {
    const { manager, pastes } = makeHarness({
      selections: [
        { state: "none", editable: true },
        { state: "none", editable: true },
      ],
    });
    const capture = await manager.captureSelectedText({ probeEditable: true });
    let finishCheck;
    const pending = new Promise((resolve) => (finishCheck = resolve));
    if (pendingCheck === "selection") manager._readCurrentSelection = () => pending;
    else manager.textEditMonitor.getAppContext = () => pending;

    const delivery = manager.pasteAtCapturedTarget(capture.sessionId, "Late answer");
    await new Promise((resolve) => setImmediate(resolve));
    manager.cancelSelectionEdit(capture.sessionId);
    finishCheck(pendingCheck === "selection" ? { status: "editable" } : null);

    assert.deepEqual(await delivery, { success: false, code: "cancelled" });
    assert.deepEqual(pastes, []);
  });
}

test("concurrent delivery requests consume a caret session only once", async () => {
  const { manager, pastes } = makeHarness({ selections: [{ state: "none", editable: true }] });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  let finishRead;
  const pending = new Promise((resolve) => (finishRead = resolve));
  manager._readCurrentSelection = () => pending;
  const first = manager.pasteAtCapturedTarget(capture.sessionId, "First answer");
  const duplicate = manager.pasteAtCapturedTarget(capture.sessionId, "Duplicate answer");
  finishRead({ status: "editable" });

  assert.deepEqual(await first, { success: true });
  assert.equal((await duplicate).success, false);
  assert.deepEqual(
    pastes.map(({ text }) => text),
    ["First answer"]
  );
});

test("a second caret delivery cannot invalidate the first while clipboard dispatch waits", async () => {
  const { manager } = makeHarness({ selections: [{ state: "none", editable: true }] });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  manager._readCurrentSelection = async () => ({ status: "editable" });
  let finishDispatch;
  let isCancelled;
  manager.clipboardManager._pasteText = async (_text, options) => {
    isCancelled = options.isCancelled;
    await new Promise((resolve) => (finishDispatch = resolve));
    return { pasted: !isCancelled(), reason: "cancelled" };
  };
  const first = manager.pasteAtCapturedTarget(capture.sessionId, "First answer");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    (await manager.pasteAtCapturedTarget(capture.sessionId, "Duplicate")).success,
    false
  );
  assert.equal(isCancelled(), false, "declining a duplicate leaves the active session intact");
  manager.cancelSelectionEdit(capture.sessionId);
  assert.equal(isCancelled(), true);
  finishDispatch();
  assert.deepEqual(await first, { success: false, code: "cancelled" });
});

test("does not paste an assistant response after the captured caret target changes", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "selected", text: "new selection" },
    ],
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "target_changed",
  });
  assert.equal(pastes.length, 0);
});

test("expiring a caret session aborts a portal delivery still waiting to dispatch", async () => {
  let now = 1000;
  const { manager } = makeHarness({
    selections: [{ state: "none", editable: true }],
    now: () => now,
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  manager._readCurrentSelection = async () => ({ status: "editable" });
  manager.clipboardManager._pasteText = (_text, { signal }) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ pasted: false, reason: "cancelled" }), {
        once: true,
      });
    });
  const pending = manager.pasteAtCapturedTarget(capture.sessionId, "Expired answer");
  await new Promise((resolve) => setImmediate(resolve));
  now += require("../../src/helpers/selectionManager").SESSION_TTL_MS;
  manager._pruneSessions();
  assert.deepEqual(await pending, { success: false, code: "cancelled" });
});

test("an answer is not pasted into another window of the same macOS app", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
  });
  const titles = ["a.txt", "b.txt"];
  manager.textEditMonitor.getAppContext = async () => ({ windowTitle: titles.shift() });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "target_changed",
  });
  assert.equal(pastes.length, 0);
});

test("an answer is not pasted while the agent window holds the keys", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(
    await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response", {
      webContents: { isFocused: () => true },
    }),
    { success: false, code: "target_changed" }
  );
  assert.equal(pastes.length, 0);
});

test("treats a clipboard-only fallback as a failed targeted paste", async () => {
  const { manager, pastes } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
    pasteResult: { restoreComplete: Promise.resolve(), pasted: false },
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "paste_failed",
  });
  assert.equal(pastes.length, 1);
});

// The assistant's caret paste is blocked the same two ways. The renderer only
// reads `success`, so this code is for logs and support rather than UI.
test("an assistant caret paste held back by modifier keys reports modifiers_held", async () => {
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
    pasteResult: { restoreComplete: Promise.resolve(), pasted: false, reason: "modifiers-held" },
  });
  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "modifiers_held",
  });
});

test("a caret re-read blocked by held modifier keys reports modifiers_held", async () => {
  const { manager, pastes } = makeHarness({ selections: [{ state: "none", editable: true }] });
  const capture = await manager.captureSelectedText({ probeEditable: true });
  manager._readCurrentSelection = async () => ({ status: "unavailable", code: "modifiers_held" });

  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(pastes.length, 0);
});

test("caret delivery pins the captured Windows HWND into the paste helper", async () => {
  const pastes = [];
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      _pasteText: async (text, options) => {
        pastes.push({ text, options });
        return { restoreComplete: Promise.resolve() };
      },
    },
    textEditMonitor: {},
    platform: "win32",
    now: () => 1000,
  });
  manager.sessions.set("caret-session", {
    kind: "caret",
    target: { kind: "win-hwnd", id: "00001A2B" },
    expiresAt: 2000,
  });
  manager._readCurrentSelection = async () => ({ status: "editable" });

  assert.deepEqual(await manager.pasteAtCapturedTarget("caret-session", "Agent response"), {
    success: true,
  });
  assert.equal(pastes[0].options.targetWindow, "00001A2B");
});

// A capture that saw focus move runs the command on its own (nothing was
// checked), but a session being revalidated has a real target to protect: the
// selection edit or caret delivery is declined as a changed target.
test("a Linux session revalidation declines when focus moved during the modifier wait", async () => {
  let targetReads = 0;
  let pastes = 0;
  const manager = new SelectionManager({
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      isLinuxTerminalWindowClass: () => false,
      resolveLinuxFastPasteBinary: () => "/tmp/linux-fast-paste",
      _awaitModifierRelease: async () => ({ state: "released", waitedMs: 400 }),
      _pasteText: async () => {
        pastes += 1;
        return { pasted: true };
      },
    },
    textEditMonitor: {},
    platform: "linux",
    now: () => 1000,
  });
  const target = { kind: "kde-window", id: "7", windowClass: "kate" };
  const other = { kind: "kde-window", id: "9", windowClass: "konsole" };
  manager._getLinuxTarget = async () => (++targetReads % 2 === 0 ? other : target);
  manager.sessions.set("edit", { kind: "selection", text: "old", target, expiresAt: 2000 });
  manager.sessions.set("caret", { kind: "caret", target, expiresAt: 2000 });

  assert.deepEqual(await manager.replaceSelectedText("edit", "new"), {
    success: false,
    code: "target_changed",
  });
  assert.deepEqual(await manager.pasteAtCapturedTarget("caret", "answer"), {
    success: false,
    code: "target_changed",
  });
  assert.equal(pastes, 0);
});

test("a caret verified after clipboard capture delivers the assistant response", async () => {
  const { manager } = makeMacClipboardHarness({ copied: null });
  const pastes = [];
  manager.textEditMonitor.isFocusedEditable = async () => "editable";
  manager.clipboardManager._pasteText = async (text, options) => {
    pastes.push({ text, options });
    return { restoreComplete: Promise.resolve() };
  };

  const capture = await manager.captureSelectedText({ probeEditable: true });
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: true,
  });
  assert.equal(pastes[0].text, "Agent response");
});

test("a dormant browser with no readable input is never a caret, so nothing is pasted", async () => {
  const { manager } = makeMacClipboardHarness({ copyOutput: "COPY_OK 42 Chrome" });
  const pastes = [];
  manager.textEditMonitor.getSelectedText = async () => ({ state: "unknown" });
  manager.textEditMonitor.isFocusedEditable = async () => "unknown";
  // Posting Cmd+V succeeds even when there is no field to receive it.
  manager.clipboardManager._pasteText = async (text) => {
    pastes.push(text);
    return { restoreComplete: Promise.resolve() };
  };

  const capture = await manager.captureSelectedText({ probeEditable: true });

  assert.notEqual(capture.status, "editable");
  assert.equal(capture.sessionId, undefined);
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Agent response"), {
    success: false,
    code: "session_expired",
  });
  assert.deepEqual(pastes, []);
});

test("missing fieldKey on assistant caret capture logs a one-time warning", async (t) => {
  const warnings = [];
  t.mock.method(debugLoggerStub, "warn", (...args) => warnings.push(args));
  const { manager } = makeHarness({
    selections: [
      { state: "none", editable: true },
      { state: "none", editable: true },
    ],
  });

  assert.deepEqual(await manager.captureSelectedText({ assistant: true, probeEditable: true }), {
    status: "none",
  });
  assert.deepEqual(await manager.captureSelectedText({ assistant: true, probeEditable: true }), {
    status: "none",
  });
  assert.equal(warnings.length, 1, "missing fieldKey warning must log once");
  assert.match(warnings[0][0], /field identity key/i);
});

test("normalizeWindowTitle strips leading dirty/unread markers and trailing unread counters while keeping core titles", () => {
  const { normalizeWindowTitle } = SelectionManager;
  assert.equal(normalizeWindowTitle("(2) Slack"), "Slack");
  assert.equal(normalizeWindowTitle("• app.ts - Visual Studio Code"), "app.ts - Visual Studio Code");
  assert.equal(normalizeWindowTitle("* Notes.txt - Notepad"), "Notes.txt - Notepad");
  assert.equal(normalizeWindowTitle("● draft.md - Editor"), "draft.md - Editor");
  assert.equal(normalizeWindowTitle("Slack - 2 new items"), "Slack");
  assert.equal(normalizeWindowTitle("Slack - 1 new item"), "Slack");
  assert.equal(normalizeWindowTitle("Slack (3)"), "Slack");
  assert.equal(normalizeWindowTitle("#general - Slack (99+)"), "#general - Slack");
  assert.equal(normalizeWindowTitle("(2) • #general - Slack - 2 new items"), "#general - Slack");
  assert.notEqual(
    normalizeWindowTitle("fileA.ts - Visual Studio Code"),
    normalizeWindowTitle("fileB.ts - Visual Studio Code")
  );
  assert.equal(normalizeWindowTitle(undefined), undefined);
  assert.equal(normalizeWindowTitle(null), null);
});

test("transient modifiers_held preserves an unexpired caret session for retry (both re-read and dispatch)", async () => {
  // Path 1: _pasteText held back by modifiers-held, then succeeds on retry.
  let now = 1000;
  let pasteAttempt = 0;
  const { manager } = makeHarness({
    now: () => now,
    selections: [
      { state: "none", editable: true, fieldKey: "k1" },
      { state: "none", editable: true, fieldKey: "k1" },
      { state: "none", editable: true, fieldKey: "k1" },
    ],
  });
  manager.textEditMonitor.isFocusedEditable = async (_target, onField) => {
    onField?.("k1");
    return "editable";
  };
  manager.clipboardManager._pasteText = async () => {
    pasteAttempt += 1;
    return pasteAttempt === 1
      ? { restoreComplete: Promise.resolve(), pasted: false, reason: "modifiers-held" }
      : { restoreComplete: Promise.resolve(), pasted: true };
  };
  const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.equal(capture.status, "editable");
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Hello"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(manager.hasCaretSession(capture.sessionId), true, "session survives modifiers_held");
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Hello"), {
    success: true,
  });
  assert.equal(manager.hasCaretSession(capture.sessionId), false, "session consumed on success");

  // Path 2: _readCurrentSelection held back by modifiers_held, then succeeds on retry.
  const { manager: m2 } = makeHarness({
    now: () => now,
    selections: [{ state: "none", editable: true, fieldKey: "k2" }],
  });
  m2.textEditMonitor.isFocusedEditable = async (_target, onField) => {
    onField?.("k2");
    return "editable";
  };
  const cap2 = await m2.captureSelectedText({ assistant: true, probeEditable: true });
  let readAttempt = 0;
  m2._readCurrentSelection = async () => {
    readAttempt += 1;
    return readAttempt === 1
      ? { status: "unavailable", code: "modifiers_held" }
      : { status: "editable", fieldKey: "k2", target: { kind: "mac-pid", pid: 42 } };
  };
  assert.deepEqual(await m2.pasteAtCapturedTarget(cap2.sessionId, "Hello"), {
    success: false,
    code: "modifiers_held",
  });
  assert.equal(m2.hasCaretSession(cap2.sessionId), true);
  assert.deepEqual(await m2.pasteAtCapturedTarget(cap2.sessionId, "Hello"), {
    success: true,
  });
});

test("assistant capture on a dormant macOS Chromium/Electron app delivers explicit pastes while preserving window, terminal, password, omnibox, selection, typed-browser, and notRead guards", async () => {
  // 1. Happy path: Slack/Antigravity/Chrome with dormant AX ("unknown") captures
  // an assistant caret session and pastes when app + window title still match.
  const { manager, setCopied } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Slack",
    copied: null,
  });
  const pastes = [];
  let title = "#general - Slack";
  let verdict = "unknown";
  let dispatchVerdict = null;
  let dispatchFieldKey = null;
  let frontmostPid = 42;
  let pasteMethod = "cgevent";
  manager.textEditMonitor._readFrontmostPid = async () => frontmostPid;
  manager.textEditMonitor.getAppContext = async () => (title == null ? {} : { windowTitle: title });
  manager.textEditMonitor.isFocusedEditable = async (_target, onField) => {
    const active = dispatchVerdict ?? verdict;
    if (active === "editable" && dispatchFieldKey) onField?.(dispatchFieldKey);
    return active;
  };
  manager.clipboardManager._pasteText = async (text, options) => {
    const valid = await options.validateTarget();
    if (!valid) return { pasted: false, reason: "target-changed" };
    pastes.push(text);
    return { restoreComplete: Promise.resolve(), pasted: true, method: pasteMethod };
  };

  const capture = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.equal(capture.status, "editable");
  assert.ok(capture.sessionId);
  assert.equal("unverifiedEditable" in capture, false);
  assert.deepEqual(await manager.pasteAtCapturedTarget(capture.sessionId, "Hello Slack"), {
    success: true,
  });
  assert.deepEqual(pastes, ["Hello Slack"]);

  // 2. Chromium typedBrowsers single-line typing returns unconfirmed so the panel stays visible.
  pasteMethod = "typed";
  const capTyped = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.deepEqual(await manager.pasteAtCapturedTarget(capTyped.sessionId, "Hello Chrome"), {
    success: true,
    unconfirmed: true,
  });
  pasteMethod = "cgevent";

  // 3. Missing/empty windowTitle fails closed at capture (no cross-tab guard).
  title = null;
  assert.deepEqual(await manager.captureSelectedText({ assistant: true, probeEditable: true }), {
    status: "none",
  });
  title = "";
  assert.deepEqual(await manager.captureSelectedText({ assistant: true, probeEditable: true }), {
    status: "none",
  });
  title = "#general - Slack";

  // 4. Switching channels/tabs (windowTitle change or disappearing title) declines the paste.
  const capTab = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  title = "#random - Slack";
  assert.deepEqual(await manager.pasteAtCapturedTarget(capTab.sessionId, "Wrong channel"), {
    success: false,
    code: "target_changed",
  });
  title = "#general - Slack";

  // 5. Mid-turn selection in the same dormant-AX window declines (never overwrites highlighted text).
  const capSelect = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  setCopied("newly highlighted text");
  assert.deepEqual(await manager.pasteAtCapturedTarget(capSelect.sessionId, "Overwrite"), {
    success: false,
    code: "target_changed",
  });
  setCopied(null);

  // 6. Focusing a password field or non-editable element ("not_editable") declines at re-read AND dispatch.
  const capSecure = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  verdict = "not_editable";
  assert.deepEqual(await manager.pasteAtCapturedTarget(capSecure.sessionId, "Secret"), {
    success: false,
    code: "target_changed",
  });
  verdict = "unknown";

  const capDispatchSecure = await manager.captureSelectedText({
    assistant: true,
    probeEditable: true,
  });
  const basePaste = manager.clipboardManager._pasteText;
  manager.clipboardManager._pasteText = async (text, options) => {
    dispatchVerdict = "not_editable";
    try {
      return await basePaste(text, options);
    } finally {
      dispatchVerdict = null;
    }
  };
  assert.deepEqual(await manager.pasteAtCapturedTarget(capDispatchSecure.sessionId, "Late secret"), {
    success: false,
    code: "target_changed",
  });

  // 7. Moving from dormant web DOM to a native toolbar control (e.g. Chrome URL omnibox
  // exposing a concrete fieldKey) declines at both re-read and dispatch.
  manager.clipboardManager._pasteText = basePaste;
  const capOmnibox = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  verdict = "editable";
  dispatchFieldKey = "omnibox-key";
  assert.deepEqual(await manager.pasteAtCapturedTarget(capOmnibox.sessionId, "Into URL bar"), {
    success: false,
    code: "target_changed",
  });
  verdict = "unknown";
  dispatchFieldKey = null;

  const capDispatchOmnibox = await manager.captureSelectedText({
    assistant: true,
    probeEditable: true,
  });
  manager.clipboardManager._pasteText = async (text, options) => {
    dispatchVerdict = "editable";
    dispatchFieldKey = "omnibox-key";
    try {
      return await basePaste(text, options);
    } finally {
      dispatchVerdict = null;
      dispatchFieldKey = null;
    }
  };
  assert.deepEqual(await manager.pasteAtCapturedTarget(capDispatchOmnibox.sessionId, "Late URL"), {
    success: false,
    code: "target_changed",
  });
  manager.clipboardManager._pasteText = basePaste;

  // 8. Switching apps declines.
  const capApp = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  frontmostPid = 99;
  assert.deepEqual(await manager.pasteAtCapturedTarget(capApp.sessionId, "Wrong app"), {
    success: false,
    code: "target_changed",
  });
  frontmostPid = 42;

  // 9. Focused assistant panel declines.
  const capPanel = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  assert.deepEqual(
    await manager.pasteAtCapturedTarget(capPanel.sessionId, "Into panel", {
      webContents: { isDestroyed: () => false, isFocused: () => true },
    }),
    { success: false, code: "target_changed" }
  );

  // 10. Blank page with no cursor (PASTE_NOT_READ) reports paste_failed so panel keeps answer.
  const capBlank = await manager.captureSelectedText({ assistant: true, probeEditable: true });
  manager.clipboardManager._pasteText = async () => ({
    restoreComplete: Promise.resolve(),
    notRead: Promise.resolve(true),
  });
  assert.deepEqual(await manager.pasteAtCapturedTarget(capBlank.sessionId, "No input"), {
    success: false,
    code: "paste_failed",
  });

  // 11. Standalone terminals are still refused even for assistant captures.
  const { manager: termManager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Ghostty",
    copied: null,
  });
  termManager.textEditMonitor.getAppContext = async () => ({ windowTitle: "zsh" });
  termManager.textEditMonitor.isFocusedEditable = async () => "unknown";
  assert.equal(
    (await termManager.captureSelectedText({ assistant: true, probeEditable: true })).status,
    "none"
  );
  assert.deepEqual(pastes, ["Hello Slack", "Hello Chrome"]);
});

test("a macOS line copy in Antigravity reads as no selection", async () => {
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Antigravity",
    copied: "const x = 1;\n",
  });
  assert.equal((await manager.captureSelectedText()).status, "none");
});

test("macOS fallbackToClipboard captures and revalidates when AX reports empty selection", async () => {
  const { manager, setCopied } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Microsoft Word",
    copied: "Highlighted paragraph",
  });
  const pastes = [];
  manager.textEditMonitor.getSelectedText = async () => ({ state: "none" });
  manager.textEditMonitor.activatePid = async (pid) => pid === 42;
  manager.textEditMonitor.stopMonitoring = () => {};
  manager._readExecutablePath = async () =>
    "/Applications/Microsoft Word.app/Contents/MacOS/Microsoft Word";
  manager.clipboardManager._pasteText = async (text, options) => {
    pastes.push({ text, options });
    return { restoreComplete: Promise.resolve() };
  };

  // Without fallbackToClipboard, AX none stays none without sending a copy.
  let copyCalls = 0;
  const runCopy = manager._runCopyHelper.bind(manager);
  manager._runCopyHelper = async (...args) => {
    copyCalls += 1;
    return runCopy(...args);
  };
  assert.equal((await manager.captureSelectedText()).status, "none");
  assert.equal(copyCalls, 0);

  // With fallbackToClipboard, capture and replaceSelectedText both use synthetic copy.
  const capture = await manager.captureSelectedText({ fallbackToClipboard: true });
  assert.equal(capture.status, "selected");
  assert.equal(capture.text, "Highlighted paragraph");
  assert.equal("usedClipboardFallback" in capture, false);
  assert.equal(copyCalls, 1);

  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "Polished paragraph"), {
    success: true,
  });
  assert.equal(copyCalls, 2);
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].text, "Polished paragraph");

  // Deselecting before replacement declines as selection_changed.
  const capture2 = await manager.captureSelectedText({ fallbackToClipboard: true });
  assert.equal(capture2.status, "selected");
  setCopied(null);
  assert.deepEqual(await manager.replaceSelectedText(capture2.sessionId, "Another edit"), {
    success: false,
    code: "selection_changed",
  });
  assert.equal(pastes.length, 1);
});

test("macOS fallbackToClipboard skips confirmed EDITABLE_NONE, probeEditable, secure fields, Finder, terminals, and unknown PIDs", async () => {
  for (const [label, options, setup, expectedStatus] of [
    [
      "confirmed native editable field",
      { fallbackToClipboard: true },
      (manager) => {
        manager.textEditMonitor.getSelectedText = async () => ({
          state: "none",
          editable: true,
          fieldKey: "notes-field",
        });
        manager._readExecutablePath = async () =>
          "/System/Applications/Notes.app/Contents/MacOS/Notes";
      },
      "none",
    ],
    [
      "probeEditable caret capture",
      { fallbackToClipboard: true, probeEditable: true },
      (manager) => {
        manager.textEditMonitor.getSelectedText = async () => ({
          state: "none",
          editable: true,
          fieldKey: "notes-field",
        });
        manager._readExecutablePath = async () =>
          "/System/Applications/Notes.app/Contents/MacOS/Notes";
      },
      "editable",
    ],
    [
      "secure field",
      { fallbackToClipboard: true },
      (manager) => {
        manager.textEditMonitor.getSelectedText = async () => ({ state: "none", secure: true });
        manager._readExecutablePath = async () =>
          "/Applications/Microsoft Word.app/Contents/MacOS/Microsoft Word";
      },
      "none",
    ],
    [
      "Finder",
      { fallbackToClipboard: true },
      (manager) => {
        manager.textEditMonitor.getSelectedText = async () => ({ state: "none" });
        manager._readExecutablePath = async () =>
          "/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder";
      },
      "none",
    ],
    [
      "terminal",
      { fallbackToClipboard: true },
      (manager) => {
        manager.textEditMonitor.getSelectedText = async () => ({ state: "none" });
        manager._readExecutablePath = async () =>
          "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal";
      },
      "none",
    ],
    [
      "unidentified process (fail closed)",
      { fallbackToClipboard: true },
      (manager) => {
        manager.textEditMonitor.getSelectedText = async () => ({ state: "none" });
        manager._readExecutablePath = async () => "";
      },
      "none",
    ],
  ]) {
    const { manager } = makeMacClipboardHarness({
      copyOutput: "COPY_OK 42 App",
      copied: "should never be copied",
    });
    setup(manager);
    let copyCalls = 0;
    manager._runCopyHelper = async () => {
      copyCalls += 1;
      return { success: true, stdout: "COPY_OK 42 App", stderr: "" };
    };

    const result = await manager.captureSelectedText(options);
    assert.equal(result.status, expectedStatus, label);
    assert.equal(copyCalls, 0, `${label} must not send synthetic Cmd+C`);
  }
});

test("macOS fallbackToClipboard preserves none on unavailable copy helper, propagates target_changed, and blocks line-copy editors", async () => {
  const { manager: noBin } = makeMacClipboardHarness({ copied: null });
  noBin.textEditMonitor.getSelectedText = async () => ({ state: "none" });
  noBin._readExecutablePath = async () =>
    "/Applications/Microsoft PowerPoint.app/Contents/MacOS/Microsoft PowerPoint";
  noBin.clipboardManager.resolveFastPasteBinary = () => null;
  assert.equal((await noBin.captureSelectedText({ fallbackToClipboard: true })).status, "none");

  const { manager: switched } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 99 Other App",
    copied: "wrong app text",
  });
  switched.textEditMonitor.getSelectedText = async () => ({ state: "none" });
  switched._readExecutablePath = async () =>
    "/Applications/Microsoft Word.app/Contents/MacOS/Microsoft Word";
  assert.equal(
    (await switched.captureSelectedText({ fallbackToClipboard: true })).status,
    "target_changed"
  );

  // VSCodium bare-caret line copy is rejected even when COPY_OK reports generic "Electron".
  const { manager: vscodium } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Electron",
    copied: "const x = 1;\n",
  });
  vscodium.textEditMonitor.getSelectedText = async () => ({ state: "none" });
  vscodium._readExecutablePath = async () => "/Applications/VSCodium.app/Contents/MacOS/Electron";
  assert.equal((await vscodium.captureSelectedText({ fallbackToClipboard: true })).status, "none");
});

test("macOS UNKNOWN capture with fallbackToClipboard revalidates symmetrically if AX later reports NONE", async () => {
  const reads = [{ state: "unknown" }, { state: "none", editable: true }, { state: "none" }];
  const { manager } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Microsoft Word",
    copied: "Draft sentence",
  });
  const pastes = [];
  manager.textEditMonitor.getSelectedText = async () => reads.shift() ?? { state: "none" };
  manager.textEditMonitor.activatePid = async (pid) => pid === 42;
  manager.textEditMonitor.stopMonitoring = () => {};
  manager._readExecutablePath = async () =>
    "/Applications/Microsoft Word.app/Contents/MacOS/Microsoft Word";
  manager.clipboardManager._pasteText = async (text) => {
    pastes.push(text);
    return { restoreComplete: Promise.resolve() };
  };

  const capture = await manager.captureSelectedText({ fallbackToClipboard: true });
  assert.equal(capture.status, "selected");
  assert.deepEqual(await manager.replaceSelectedText(capture.sessionId, "Improved sentence"), {
    success: true,
  });
  assert.deepEqual(pastes, ["Improved sentence"]);

  // A copy failure during revalidation reports selection_unavailable rather than selection_changed.
  reads.push({ state: "unknown" }, { state: "none" });
  const capture2 = await manager.captureSelectedText({ fallbackToClipboard: true });
  assert.equal(capture2.status, "selected");
  manager.clipboardManager.resolveFastPasteBinary = () => null;
  assert.deepEqual(await manager.replaceSelectedText(capture2.sessionId, "Second edit"), {
    success: false,
    code: "selection_unavailable",
  });
});

test("macOS COPY_SECURE and Finder on UNAVAILABLE path fail closed to none", async () => {
  const { manager: secureMgr } = makeMacClipboardHarness({
    copyOutput: "COPY_SECURE\n",
    copied: "secret",
  });
  secureMgr.textEditMonitor.getSelectedText = async () => ({ state: "unavailable" });
  assert.equal((await secureMgr.captureSelectedText({ fallbackToClipboard: true })).status, "none");

  const { manager: finderMgr } = makeMacClipboardHarness({
    copyOutput: "COPY_OK 42 Finder",
    copied: "quarterly-report.pdf",
  });
  finderMgr.textEditMonitor.getSelectedText = async () => ({ state: "unavailable" });
  assert.equal((await finderMgr.captureSelectedText()).status, "none");
});
