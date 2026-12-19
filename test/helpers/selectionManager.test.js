const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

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

function loadSelectionManager() {
  delete require.cache[selectionManagerPath];
  Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === "electron") {
      return { clipboard: { readText: () => "", writeText: () => {} } };
    }
    if (request === "./debugLogger") {
      return debugLoggerStub;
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
    platform: "darwin",
    now: () => 1000,
  });
  const flagged = { kind: "mac-pid", pid: 12, isTerminal: true };
  const byAppName = { kind: "mac-pid", pid: 13, appName: "Terminal" };
  const editor = { kind: "mac-pid", pid: 14, appName: "TextEdit" };

  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: flagged }, flagged, true)).status,
    "none"
  );
  assert.equal(
    (await manager._markEditableCaret({ status: "none", target: byAppName }, byAppName, true))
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

test("does not paste when the selection changed", async () => {
  const { manager, pastes } = makeHarness({ selections: ["original", "different"] });
  const capture = await manager.captureSelectedText();
  const result = await manager.replaceSelectedText(capture.sessionId, "improved");

  assert.deepEqual(result, { success: false, code: "selection_changed" });
  assert.equal(pastes.length, 0);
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

function makeCaptureHarness({ readClipboard, platform = "darwin" }) {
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

const CAPTURE_TARGET = { kind: "mac-pid", pid: 7 };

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

for (const platform of ["darwin"]) {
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

// A line copy (one line + trailing terminator) from an empty-selection Ctrl+C
// in editors like VS Code must never be mistaken for a real selection.
const VSCODE_TARGET = { kind: "mac-pid", pid: 7, appName: "Visual Studio Code" };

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
  const firefoxTarget = { kind: "mac-pid", pid: 7, windowClass: "org.mozilla.firefox" };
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

// macOS accessibility never resolves a focused element in Chromium browsers, so
// a synthetic ⌘C is the only way to tell a real selection from an empty field.
function makeMacClipboardHarness({ copyOutput = "COPY_OK 42 Dia", copied = null } = {}) {
  const writes = [];
  // The copied text only becomes visible after the helper runs; anything on the
  // clipboard beforehand is baselined as stale.
  let copySent = false;
  const clipboardManager = {
    runClipboardOperation: (operation) => operation(),
    resolveFastPasteBinary: () => "/bin/macos-fast-paste",
    isTerminalSignature: (signature) => /ghostty|iterm|terminal/i.test(signature || ""),
    _saveClipboard: () => ({ type: "text", data: "user clipboard" }),
    _restoreClipboard: () => {},
    _writeClipboardTextAll: (text) => writes.push(text),
    _readClipboardTextAll: () => {
      if (writes.length === 0) return ["user clipboard"];
      return copySent && copied !== null ? [copied, writes[0]] : [writes[0]];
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
  return { manager, writes };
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
