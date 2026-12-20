const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

const fakeClipboard = {
  text: "",
  html: "",
  rtf: "",
  image: null,
  formats: ["text/plain"],
  buffers: {},
  writes: [],
  availableFormats() {
    return this.formats;
  },
  readText() {
    return this.text;
  },
  readBuffer(format) {
    return Buffer.from(this.buffers[format] ?? "");
  },
  writeText(text, type) {
    this.writes.push(["writeText", text, type]);
    if (type === "selection") return;
    this.buffers = {};
    this.text = text;
    this.html = "";
    this.rtf = "";
    this.image = null;
    this.formats = ["text/plain"];
  },
  readHTML() {
    return this.html;
  },
  readRTF() {
    return this.rtf;
  },
  write(payload) {
    this.buffers = {};
    this.text = payload.text || "";
    this.html = payload.html || "";
    this.rtf = payload.rtf || "";
    this.image = payload.image || null;
    this.formats = [];
    if (Object.hasOwn(payload, "text")) this.formats.push("text/plain");
    if (Object.hasOwn(payload, "html")) this.formats.push("text/html");
    if (Object.hasOwn(payload, "rtf")) this.formats.push("text/rtf");
    if (Object.hasOwn(payload, "image")) this.formats.push("image/png");
    this.writes.push(["write", payload]);
  },
  readImage() {
    return this.image || emptyImage;
  },
  writeImage(image) {
    this.buffers = {};
    this.text = "";
    this.html = "";
    this.rtf = "";
    this.image = image;
    this.formats = image && !image.isEmpty() ? ["image/png"] : [];
    this.writes.push(["writeImage", image]);
  },
};

const emptyImage = { isEmpty: () => true };
const nonEmptyImage = { isEmpty: () => false };

const clipboardModulePath = require.resolve("../../src/helpers/clipboard");

const originalLoad = Module._load;

function loadClipboardManager({ spawn, accessibility = true, postEventAccess } = {}) {
  delete require.cache[clipboardModulePath];

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return {
        clipboard: fakeClipboard,
        systemPreferences: {
          isTrustedAccessibilityClient: () => accessibility,
        },
      };
    }
    if (request === "./settingsWindowState" && postEventAccess) {
      return { queryPostEventAccess: postEventAccess };
    }
    if (request === "child_process" && spawn) {
      return { ...childProcess, spawn };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require("../../src/helpers/clipboard");
  } finally {
    Module._load = originalLoad;
  }
}

const ClipboardManager = loadClipboardManager();

function createSuccessfulSpawn(calls) {
  return function successfulSpawn(command, args = []) {
    calls.push({ command, args });
    const pasteProcess = new EventEmitter();
    pasteProcess.stderr = new EventEmitter();
    pasteProcess.stdout = new EventEmitter();
    pasteProcess.stdin = { on() {}, end() {} };
    process.nextTick(() => pasteProcess.emit("close", 0));
    return pasteProcess;
  };
}

function createSpawn(calls, exitCodes, { stdout = [] } = {}) {
  return function mockedSpawn(command, args = []) {
    calls.push({ command, args });
    const pasteProcess = new EventEmitter();
    pasteProcess.stderr = new EventEmitter();
    pasteProcess.stdout = new EventEmitter();
    pasteProcess.stdin = { on() {}, end() {} };
    const code = exitCodes.shift() ?? 0;
    const output = stdout.shift();
    process.nextTick(() => {
      if (output) pasteProcess.stdout.emit("data", output);
      pasteProcess.emit("close", code);
    });
    return pasteProcess;
  };
}

function resetClipboard({
  text = "",
  html = "",
  rtf = "",
  image = null,
  formats = ["text/plain"],
} = {}) {
  fakeClipboard.text = text;
  fakeClipboard.html = html;
  fakeClipboard.rtf = rtf;
  fakeClipboard.image = image;
  fakeClipboard.formats = formats;
  fakeClipboard.buffers = {};
  fakeClipboard.writes = [];
}

for (const [label, platform, backend, expectedDispatches] of [
  ["macOS permission check", "darwin", "permission", 0],
  ["macOS dispatch delay", "darwin", "osascript", 0],
  ["macOS retry delay", "darwin", "retry", 1],
]) {
  test(`caret cancellation during ${label} stops pending input and restores its clipboard`, async (t) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform });
    t.after(() => Object.defineProperty(process, "platform", originalPlatform));
    const calls = [];
    let cancel;
    const failingFirst = ["retry", "fallback"].includes(backend);
    const spawn = createSpawn(calls, failingFirst ? [platform === "darwin" ? 3 : 1] : []);
    const Manager = loadClipboardManager({
      spawn: (...args) => {
        const child = spawn(...args);
        if (failingFirst && calls.length === 1) setTimeout(() => cancel(), 0);
        return child;
      },
    });
    const clipboardManager = new Manager();
    clipboardManager.resolveFastPasteBinary = () =>
      backend === "retry" ? "/mock/mac-paste" : null;
    let finishWait;
    if (backend === "permission") {
      const wait = new Promise((resolve) => (finishWait = resolve));
      if (backend === "permission") clipboardManager.checkAccessibilityPermissions = () => wait;
    }
    const SelectionManager = require("../../src/helpers/selectionManager");
    const manager = new SelectionManager({ clipboardManager, textEditMonitor: {}, platform });
    manager.sessions.set("pending-dispatch", {
      kind: "caret",
      target: { kind: "mac-pid", pid: 123 },
      expiresAt: Date.now() + 10000,
    });
    manager._readCurrentSelection = async () => ({ status: "editable" });
    manager._isCapturedCaretTarget = async () => true;
    cancel = () => manager.cancelSelectionEdit("pending-dispatch");
    resetClipboard({
      text: "original",
      html: "<b>original</b>",
      formats: ["text/plain", "text/html"],
    });
    const delivery = manager.pasteAtCapturedTarget("pending-dispatch", "Cancelled answer");
    if (!failingFirst) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      cancel();
      finishWait?.(backend === "permission" ? true : { state: "released", waitedMs: 500 });
    }
    const result = await delivery;
    assert.deepEqual(result, { success: false, code: "cancelled" });
    assert.equal(calls.length, expectedDispatches, "no pending or fallback input is dispatched");
    assert.equal(fakeClipboard.text, "original");
    assert.equal(fakeClipboard.html, "<b>original</b>");
  });
}

test("a cancelled caret dispatch preserves clipboard text copied during its permission wait", async (t) => {
  withDarwin(t);
  const calls = [];
  const Manager = loadClipboardManager({ spawn: createSuccessfulSpawn(calls) });
  const manager = new Manager();
  manager.resolveFastPasteBinary = () => null;
  let releasePermissions;
  manager.checkAccessibilityPermissions = () =>
    new Promise((resolve) => (releasePermissions = resolve));
  let cancelled = false;
  resetClipboard({ text: "original" });
  const pending = manager._pasteText("Cancelled answer", { isCancelled: () => cancelled });
  fakeClipboard.writeText("copied meanwhile");
  cancelled = true;
  releasePermissions(true);
  const result = await pending;
  await result.restoreComplete;
  assert.equal(result.reason, "cancelled");
  assert.deepEqual(calls, []);
  assert.equal(fakeClipboard.text, "copied meanwhile");
});

test("restore preserves rich clipboard formats atomically", () => {
  resetClipboard({
    formats: ["text/html", "text/rtf", "text/plain", "image/png"],
    text: "plain before",
    html: "<b>html before</b>",
    rtf: "{\\rtf1 before}",
    image: nonEmptyImage,
  });
  const manager = new ClipboardManager();

  const snapshot = manager._saveClipboard();
  fakeClipboard.writeText("dictated text");
  manager._restoreClipboard(snapshot);

  assert.deepEqual([...fakeClipboard.availableFormats()].sort(), [
    "image/png",
    "text/html",
    "text/plain",
    "text/rtf",
  ]);
  assert.equal(fakeClipboard.text, "plain before");
  assert.equal(fakeClipboard.html, "<b>html before</b>");
  assert.equal(fakeClipboard.rtf, "{\\rtf1 before}");
  assert.equal(fakeClipboard.image, nonEmptyImage);
  assert.equal(fakeClipboard.writes.at(-1)[0], "write");
});

test("restore runs when clipboard still contains the pasted text", async () => {
  resetClipboard();
  fakeClipboard.text = "dictated text";
  const manager = new ClipboardManager();

  await manager._restoreClipboardAfterDelay(
    { type: "text", data: "previous clipboard" },
    { delayMs: 0, expectedText: "dictated text" }
  );

  assert.equal(fakeClipboard.text, "previous clipboard");
});

test("restore is skipped when another clipboard write wins the race", async () => {
  resetClipboard();
  fakeClipboard.text = "user copied something else";
  const manager = new ClipboardManager();

  await manager._restoreClipboardAfterDelay(
    { type: "text", data: "previous clipboard" },
    { delayMs: 0, expectedText: "dictated text" }
  );

  assert.equal(fakeClipboard.text, "user copied something else");
});

test("pasteText waits for prior clipboard restoration before starting the next paste", async () => {
  const manager = new ClipboardManager();
  const events = [];
  let releaseFirstRestore;

  manager._pasteText = async (text) => {
    events.push(`start:${text}`);
    events.push(`end:${text}`);
    if (text === "first") {
      return {
        restoreComplete: new Promise((resolve) => {
          releaseFirstRestore = resolve;
        }),
      };
    }
    return { restoreComplete: Promise.resolve() };
  };

  await manager.pasteText("first");
  const secondPaste = manager.pasteText("second");
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(events, ["start:first", "end:first"]);

  releaseFirstRestore();
  await secondPaste;
  assert.deepEqual(events, ["start:first", "end:first", "start:second", "end:second"]);
});

test("pasteMacOS restores clipboard after the short macOS delay on successful fast paste", async () => {
  const spawnCalls = [];
  const TestClipboardManager = loadClipboardManager({
    spawn: createSuccessfulSpawn(spawnCalls),
  });
  const manager = new TestClipboardManager();
  const originalClipboard = { type: "text", data: "previous clipboard" };
  let restoreCall;

  manager.resolveFastPasteBinary = () => "/tmp/openwhispr-fast-paste";
  manager._restoreClipboardAfterDelay = (original, options) => {
    restoreCall = { original, options };
    return Promise.resolve();
  };

  const result = await manager.pasteMacOS(originalClipboard, {
    expectedClipboardText: "dictated text",
    fromStreaming: true,
  });
  await result.restoreComplete;

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, "/tmp/openwhispr-fast-paste");
  assert.equal(restoreCall.original, originalClipboard);
  assert.deepEqual(restoreCall.options, {
    delayMs: 450,
    expectedText: "dictated text",
  });
});

test("pasteMacOS leaves text on the clipboard when the keyboard layout cannot be resolved", async () => {
  resetClipboard({ text: "dictated text" });
  const spawnCalls = [];
  const TestClipboardManager = loadClipboardManager({
    spawn: createSpawn(spawnCalls, [3]),
  });
  const manager = new TestClipboardManager();
  manager.fastPastePath = "/tmp/openwhispr-fast-paste";
  manager.fastPasteChecked = true;
  let restoreCalls = 0;
  manager._restoreClipboardAfterDelay = () => {
    restoreCalls++;
    return Promise.resolve();
  };

  await assert.rejects(
    manager.pasteMacOS({ type: "text", data: "previous clipboard" }),
    /could not resolve the active keyboard layout/
  );

  assert.deepEqual(spawnCalls, [{ command: "/tmp/openwhispr-fast-paste", args: [] }]);
  assert.equal(fakeClipboard.text, "dictated text");
  assert.deepEqual(fakeClipboard.writes, []);
  assert.equal(restoreCalls, 0);
  assert.equal(manager.fastPastePath, "/tmp/openwhispr-fast-paste");
  assert.equal(manager.fastPasteChecked, true);
});

test("pasteMacOSWithOsascript fallback uses the short macOS restore delay", async () => {
  const spawnCalls = [];
  const TestClipboardManager = loadClipboardManager({
    spawn: createSuccessfulSpawn(spawnCalls),
  });
  const manager = new TestClipboardManager();
  const originalClipboard = { type: "text", data: "previous clipboard" };
  let restoreCall;

  manager._restoreClipboardAfterDelay = (original, options) => {
    restoreCall = { original, options };
    return Promise.resolve();
  };

  const result = await manager.pasteMacOSWithOsascript(originalClipboard, {
    expectedClipboardText: "dictated text",
  });
  await result.restoreComplete;

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, "osascript");
  assert.deepEqual(spawnCalls[0].args, [
    "-e",
    'tell application "System Events" to key code 9 using command down',
  ]);
  assert.equal(restoreCall.original, originalClipboard);
  assert.deepEqual(restoreCall.options, {
    delayMs: 450,
    expectedText: "dictated text",
  });
});

const FAST_PASTE = "/tmp/openwhispr-fast-paste";
const SESSION_ARGS = ["--await-read", "3000", "--session"];

// A fast-paste binary that reports through `--await-read`: `lines` are printed in
// order, then it exits with `codes` (one per spawn, 0 once they run out) unless
// `exits` is false (still waiting, or hung).
function createReadReportingSpawn(calls, { lines = [], codes = [], exits = true } = {}) {
  return function readReportingSpawn(command, args = []) {
    const pasteProcess = new EventEmitter();
    pasteProcess.stderr = new EventEmitter();
    pasteProcess.stdout = new EventEmitter();
    pasteProcess.stdin = {
      on() {},
      end(data) {
        call.stdin = data;
      },
    };
    pasteProcess.exitCode = null;
    pasteProcess.kill = (signal) => {
      call.killedWith = signal;
    };
    pasteProcess.report = (line) => pasteProcess.stdout.emit("data", `${line}\n`);
    pasteProcess.exit = (exitCode) => pasteProcess.emit("close", exitCode);
    const call = { command, args, process: pasteProcess };
    calls.push(call);
    process.nextTick(() => {
      for (const line of lines) pasteProcess.report(line);
      if (exits) pasteProcess.exit(codes.length > 0 ? codes.shift() : 0);
    });
    return pasteProcess;
  };
}

function loadMacPasteManager(spawn) {
  const TestClipboardManager = loadClipboardManager({ spawn });
  const manager = new TestClipboardManager();
  manager.resolveFastPasteBinary = () => FAST_PASTE;
  const restores = [];
  manager._restoreClipboardAfterDelay = (original, options) => {
    restores.push({ original, options });
    return Promise.resolve();
  };
  return { manager, restores };
}

const ORIGINAL = { type: "text", data: "previous clipboard" };

const sessionRestore = (delayMs, call) => ({
  delayMs,
  expectedSession: call.args[3],
  expectedText: "dictated text",
});

test("pasteMacOS hands the transcript to the binary and restores just after the target reads it", async () => {
  const calls = [];
  const { manager, restores } = loadMacPasteManager(
    createReadReportingSpawn(calls, { lines: ["PASTE_POSTED", "PASTE_READ 900"] })
  );

  const result = await manager.pasteMacOS(ORIGINAL, {
    expectedClipboardText: "dictated text",
    fromStreaming: true,
  });
  await result.restoreComplete;

  const [call] = calls;
  assert.equal(call.command, FAST_PASTE);
  assert.deepEqual(call.args.slice(0, 3), SESSION_ARGS);
  const session = call.args[3];
  assert.match(session, /^[0-9a-f-]{36}$/);
  assert.equal(call.stdin, "dictated text", "the transcript goes over stdin, never argv");
  assert.deepEqual(restores, [{ original: ORIGINAL, options: sessionRestore(50, call) }]);
});

// An early reader (a clipboard manager ignoring the transient marker) must not
// restore the clipboard before a slower target pastes, so a read never restores
// sooner than the plain delay after ⌘V. Without a read to go by, the plain delay.
for (const [label, lines, delayMs] of [
  ["an early read", ["PASTE_POSTED", "PASTE_READ 120"], 330],
  ["nothing read in the budget", ["PASTE_POSTED", "PASTE_NOT_READ"], 0],
  ["another copy before the read", ["PASTE_POSTED", "PASTE_REPLACED"], 0],
  ["no verdict", ["PASTE_POSTED"], 450],
  ["an unknown verdict", ["PASTE_POSTED", "PASTE_READ_LATER"], 450],
]) {
  test(`pasteMacOS restores after ${delayMs} ms on ${label}`, async () => {
    const calls = [];
    const { manager, restores } = loadMacPasteManager(createReadReportingSpawn(calls, { lines }));

    const result = await manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" });
    await result.restoreComplete;

    assert.deepEqual(restores[0].options, sessionRestore(delayMs, calls[0]));
  });
}

test("pasteMacOS reads the binary's report across split chunks", async () => {
  const calls = [];
  const { manager, restores } = loadMacPasteManager(
    createReadReportingSpawn(calls, { exits: false })
  );

  const pasting = manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" });
  await new Promise((resolve) => setTimeout(resolve, 150));
  for (const chunk of ["PASTE_POS", "TED\nPASTE_REA", "D 100\n"]) {
    calls[0].process.stdout.emit("data", chunk);
  }
  calls[0].process.exit(0);
  await (
    await pasting
  ).restoreComplete;

  assert.deepEqual(restores[0].options, sessionRestore(350, calls[0]));
});

// A Chromium browser gets the transcript typed from stdin: the pasteboard still holds
// the user's clipboard, so nothing writes to it and nothing restores it.
test("a typed dictation never touches the user's clipboard", async (t) => {
  withDarwin(t);
  resetClipboard({ text: "previous clipboard" });
  const calls = [];
  const { manager, restores } = loadMacPasteManager(
    createReadReportingSpawn(calls, { lines: ["PASTE_POSTED typed", "PASTE_TYPED"] })
  );

  const result = await manager._pasteText("dictated text");
  await result.restoreComplete;

  assert.equal(calls[0].stdin, "dictated text");
  assert.equal(result.method, "typed");
  assert.equal(calls.length, 1);
  assert.deepEqual(restores, []);
  assert.deepEqual(fakeClipboard.writes, []);
  assert.equal(fakeClipboard.text, "previous clipboard");
});

// With "Keep transcription in clipboard" the binary types what the caller left on
// the clipboard. It still reports the typing, so a slow or killed run isn't retried.
test("a typed dictation kept on the clipboard is never typed twice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const { manager } = loadMacPasteManager(
    createReadReportingSpawn(calls, { lines: ["PASTE_POSTED typed"], exits: false })
  );

  const pasting = manager.pasteMacOS(null, { expectedClipboardText: "dictated text" });
  t.mock.timers.tick(120);
  await new Promise((resolve) => process.nextTick(resolve));
  t.mock.timers.tick(3000);
  const result = await pasting;
  await result.restoreComplete;

  assert.equal(result.method, "typed");
  assert.equal(calls[0].stdin, undefined, "no paste session without a restore");
  assert.equal(calls[0].killedWith, "SIGKILL");
  assert.equal(calls.length, 1);
});

test("pasteMacOS settles the paste once ⌘V is out, without waiting for the read", async () => {
  const calls = [];
  const { manager, restores } = loadMacPasteManager(
    createReadReportingSpawn(calls, { lines: ["PASTE_POSTED"], exits: false })
  );

  const result = await manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" });
  assert.equal(restores.length, 0, "the restore waits for the target");

  calls[0].process.report("PASTE_READ 1400");
  calls[0].process.exit(0);
  await result.restoreComplete;
  assert.equal(restores[0].options.delayMs, 50);
});

test("a binary that dies after posting ⌘V is never retried or replaced by osascript", async () => {
  const calls = [];
  const { manager, restores } = loadMacPasteManager(
    createReadReportingSpawn(calls, { lines: ["PASTE_POSTED"], codes: [null] })
  );

  const result = await manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" });
  await result.restoreComplete;

  assert.deepEqual(
    calls.map((call) => call.command),
    [FAST_PASTE]
  );
  assert.equal(manager.fastPasteChecked, false, "the fast path stays in use");
  assert.deepEqual(restores[0].options, sessionRestore(450, calls[0]));
});

test("a binary still running past its budget is killed without pasting again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const { manager, restores } = loadMacPasteManager(
    createReadReportingSpawn(calls, { lines: ["PASTE_POSTED"], exits: false })
  );

  const pasting = manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" });
  t.mock.timers.tick(120);
  await new Promise((resolve) => process.nextTick(resolve));
  const result = await pasting;

  t.mock.timers.tick(5999);
  assert.equal(calls[0].killedWith, undefined, "the budget and the binary's own work fit");
  t.mock.timers.tick(1);
  assert.equal(calls[0].killedWith, "SIGKILL");
  await result.restoreComplete;

  assert.equal(calls.length, 1);
  assert.deepEqual(restores[0].options, sessionRestore(450, calls[0]));
});

// The binary clears the pasteboard for its promise right before ⌘V, and Electron no
// longer writes the transcript first, so any failure before ⌘V must put it back.
for (const [label, codes, commands] of [
  ["exits with an error", [1], [FAST_PASTE, "osascript"]],
  ["cannot resolve the layout", [3], [FAST_PASTE]],
]) {
  test(`a binary that ${label} before posting ⌘V leaves the transcript on the clipboard`, async () => {
    resetClipboard({ text: "previous clipboard" });
    const calls = [];
    const { manager } = loadMacPasteManager(createReadReportingSpawn(calls, { codes }));

    await manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" }).catch(() => {});

    assert.deepEqual(
      calls.map((call) => call.command),
      commands
    );
    assert.equal(fakeClipboard.text, "dictated text");
  });
}

function onMacOS(t, systemVersion) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const version = process.getSystemVersion;
  Object.defineProperty(process, "platform", { value: "darwin" });
  process.getSystemVersion = () => systemVersion;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (version) process.getSystemVersion = version;
    else delete process.getSystemVersion;
  });
}

test("macOS 27.3 accepts input-posting access for pasting and keeps the last verdict when the helper cannot answer", async (t) => {
  onMacOS(t, "27.3");
  const answers = [true, null, false];
  const requests = [];
  const TestClipboardManager = loadClipboardManager({
    accessibility: false,
    postEventAccess: async (request) => {
      requests.push(request);
      return answers.shift();
    },
  });
  const manager = new TestClipboardManager();

  assert.equal(await manager.checkAccessibilityPermissions(true), true);
  assert.equal(await manager.checkAccessibilityPermissions(true), true);
  assert.equal(await manager.checkAccessibilityPermissions(true), false);
  assert.deepEqual(requests, [false, false, false]);
});

test("the first input-posting check after launch is retried once when the helper cannot answer", async (t) => {
  onMacOS(t, "27.3");
  const answers = [null, true, null, null];
  let requests = 0;
  const TestClipboardManager = loadClipboardManager({
    accessibility: false,
    postEventAccess: async () => {
      requests += 1;
      return answers.shift();
    },
  });
  const manager = new TestClipboardManager();

  assert.equal(await manager.checkAccessibilityPermissions(true), true);
  assert.equal(requests, 2);
  // With a verdict on record a silent helper costs one spawn, not two.
  assert.equal(await manager.checkAccessibilityPermissions(true), true);
  assert.equal(requests, 3);

  const unanswered = new TestClipboardManager();
  assert.equal(await unanswered.checkAccessibilityPermissions(true), false);
});

test("before macOS 27.3 the paste permission is assistive access alone, with no helper spawned", async (t) => {
  onMacOS(t, "27.2");
  let queried = false;
  const TestClipboardManager = loadClipboardManager({
    accessibility: false,
    postEventAccess: async () => (queried = true),
  });

  assert.equal(await new TestClipboardManager().checkAccessibilityPermissions(true), false);
  assert.equal(queried, false);
});

test("a failed paste under a macOS 27.3 picker grant is not handed to osascript, which that grant does not cover", async (t) => {
  onMacOS(t, "27.3");
  resetClipboard({ text: "previous clipboard" });
  const calls = [];
  const TestClipboardManager = loadClipboardManager({
    accessibility: false,
    spawn: createReadReportingSpawn(calls, { codes: [1] }),
  });
  const manager = new TestClipboardManager();
  manager.resolveFastPasteBinary = () => FAST_PASTE;
  manager.fastPastePath = FAST_PASTE;

  await assert.rejects(manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" }));

  assert.deepEqual(
    calls.map((call) => call.command),
    [FAST_PASTE]
  );
  assert.equal(manager.fastPastePath, FAST_PASTE);
  assert.equal(fakeClipboard.text, "dictated text");
});

test("a binary that never reports ⌘V is not retried, since its report may be unread", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetClipboard({ text: "previous clipboard" });
  const calls = [];
  const { manager } = loadMacPasteManager(createReadReportingSpawn(calls, { exits: false }));

  const pasting = manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" });
  t.mock.timers.tick(120);
  t.mock.timers.tick(6000);

  await assert.rejects(pasting, (error) => error.pasteMayHavePosted === true);
  assert.equal(calls[0].killedWith, "SIGKILL");
  assert.equal(fakeClipboard.text, "dictated text");
});

test("an older binary that prints nothing keeps the text-checked restore", async () => {
  const calls = [];
  const { manager, restores } = loadMacPasteManager(createReadReportingSpawn(calls));

  const result = await manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "dictated text" });
  await result.restoreComplete;

  assert.deepEqual(restores[0].options, { delayMs: 450, expectedText: "dictated text" });
});

function withDarwin(t) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => Object.defineProperty(process, "platform", platform));
}

test("cancellation after successful macOS input preserves its normal clipboard restore delay", async (t) => {
  withDarwin(t);
  resetClipboard({ text: "previous clipboard" });
  const calls = [];
  let cancelled = false;
  const spawn = createSuccessfulSpawn(calls);
  const { manager, restores } = loadMacPasteManager((...args) => {
    const child = spawn(...args);
    cancelled = true;
    return child;
  });
  manager.resolveFastPasteBinary = () => null;
  const result = await manager._pasteText("dictated text", { isCancelled: () => cancelled });
  await result.restoreComplete;
  assert.notEqual(
    result.pasted,
    false,
    "already dispatched input cannot be cancelled retroactively"
  );
  assert.equal(calls.length, 1);
  assert.equal(restores[0].options.delayMs, 450);
});

test("a restored macOS paste leaves the transcript to the binary alone", async (t) => {
  withDarwin(t);
  resetClipboard({ text: "previous clipboard" });
  const calls = [];
  const { manager } = loadMacPasteManager(
    createReadReportingSpawn(calls, { lines: ["PASTE_POSTED", "PASTE_READ 40"] })
  );

  const result = await manager._pasteText("dictated text");

  assert.deepEqual(fakeClipboard.writes, [], "no plain write for managers or Handoff to see");
  assert.equal(calls[0].stdin, "dictated text");
  assert.notEqual(result.pasted, false);
});

// Without a restore there is no paste session, but the binary still posts ⌘V or
// starts typing before it reports it, so a kill before the report is not retried.
test("a binary killed before reporting is not retried when nothing is restored", async (t) => {
  withDarwin(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const { manager } = loadMacPasteManager(createReadReportingSpawn(calls, { exits: false }));

  const pasting = manager._pasteText("dictated text", { restoreClipboard: false });
  const rejected = assert.rejects(pasting, /timed out/);
  // Long enough for a retry to time out as well, so a retry fails the test.
  for (let tick = 0; tick < 10; tick++) {
    await new Promise((resolve) => process.nextTick(resolve));
    t.mock.timers.tick(1000);
  }
  await rejected;

  assert.equal(calls.length, 1);
  assert.equal(calls[0].stdin, undefined);
});

test("_pasteText does not retry a paste that may already have been posted", async (t) => {
  withDarwin(t);
  const calls = [];
  const { manager } = loadMacPasteManager(createReadReportingSpawn(calls));
  manager.pasteMacOS = async () => {
    calls.push("paste");
    throw Object.assign(new Error("Paste operation timed out."), { pasteMayHavePosted: true });
  };

  await assert.rejects(manager._pasteText("dictated text"), /timed out/);
  assert.deepEqual(calls, ["paste"]);
});

test("without Accessibility a restored macOS paste still leaves the transcript", async (t) => {
  withDarwin(t);
  const Manager = loadClipboardManager({ accessibility: false });
  const manager = new Manager();
  manager.resolveFastPasteBinary = () => FAST_PASTE;
  manager.showAccessibilityDialog = () => {};
  resetClipboard({ text: "previous clipboard" });

  const result = await manager._pasteText("dictated text", { allowClipboardFallback: true });

  assert.equal(result.pasted, false);
  assert.equal(fakeClipboard.text, "dictated text");
});

test("pasteMacOS hands nothing to the binary when the clipboard is not restored", async () => {
  const calls = [];
  const { manager, restores } = loadMacPasteManager(createReadReportingSpawn(calls));

  const result = await manager.pasteMacOS(null, { expectedClipboardText: "dictated text" });
  await result.restoreComplete;

  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].stdin, undefined);
  assert.equal(restores.length, 0);
});

test("a restore bound to a paste session checks the tag first, then the text", async () => {
  const manager = new ClipboardManager();
  const original = { type: "text", data: "previous clipboard" };
  const restoreWith = (text, tag) => {
    resetClipboard({ text });
    if (tag) fakeClipboard.buffers = { "com.localwhispr.paste-session": tag };
    return manager._restoreClipboardAfterDelay(original, {
      delayMs: 0,
      expectedSession: "session-1",
      expectedText: "dictated text",
    });
  };

  // A binary killed before handing the transcript over leaves its item, but no text.
  await restoreWith("", "session-1");
  assert.equal(fakeClipboard.text, "previous clipboard");

  // An app that rewrote the transcript as plain text dropped the tag.
  await restoreWith("dictated text", null);
  assert.equal(fakeClipboard.text, "previous clipboard");

  await restoreWith("copied since", null);
  assert.equal(fakeClipboard.text, "copied since");
});

test("terminal detection matches macOS app names", () => {
  const manager = new ClipboardManager();

  for (const signature of ["Alacritty", "Warp", "Ghostty", "kitty", "WezTerm"]) {
    assert.equal(manager.isTerminalSignature(signature), true, signature);
  }
  assert.equal(manager.isTerminalSignature("iTerm2"), true);
  assert.equal(manager.isTerminalSignature("Terminal"), true);

  for (const signature of ["Dia", "Google Chrome", "Mail", "", null, undefined]) {
    assert.equal(manager.isTerminalSignature(signature), false, String(signature));
  }
});

for (const silent of [true, false]) {
  test(`macOS denial preserves text and owns the dialog only when silent=${silent}`, async (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin" });
    t.after(() => Object.defineProperty(process, "platform", platform));
    const Manager = loadClipboardManager({ accessibility: false });
    const manager = new Manager();
    manager.resolveFastPasteBinary = () => null;
    let dialogs = 0;
    manager.showAccessibilityDialog = () => {
      dialogs += 1;
    };
    resetClipboard({ text: "previous" });
    await assert.rejects(
      manager._pasteText("  final text\n", { silentAccessibilityCheck: silent }),
      (error) => {
        assert.equal(error.code, "ACCESSIBILITY_PERMISSION_REQUIRED");
        assert.equal(error.clipboardCopied, true);
        return true;
      }
    );
    assert.equal(fakeClipboard.text, "  final text\n");
    assert.equal(dialogs, silent ? 0 : 1);
  });
}

test("intentional macOS clipboard fallback stays silent and does not throw", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const Manager = loadClipboardManager({ accessibility: false });
  const manager = new Manager();
  manager.resolveFastPasteBinary = () => null;
  manager.showAccessibilityDialog = () => assert.fail("unexpected dialog");
  resetClipboard();
  const result = await manager._pasteText("manual text", { allowClipboardFallback: true });
  assert.equal(result.pasted, false);
  assert.equal(result.reason, "accessibility-missing");
  assert.equal(fakeClipboard.text, "manual text");
});

test("clipboard write failure is never classified as an Accessibility denial", async (t) => {
  const write = fakeClipboard.writeText;
  fakeClipboard.writeText = () => {
    throw new Error("clipboard unavailable");
  };
  t.after(() => {
    fakeClipboard.writeText = write;
  });
  const manager = new ClipboardManager();
  manager.resolveFastPasteBinary = () => null;
  await assert.rejects(manager._pasteText("final text"), (error) => {
    assert.equal(error.message, "clipboard unavailable");
    assert.equal(error.code, undefined);
    assert.equal(error.clipboardCopied, undefined);
    return true;
  });
});

for (const [label, platform, backend] of [
  ["macOS dispatch delay", "darwin", "osascript"],
  ["macOS retry", "darwin", "retry"],
]) {
  test(`caret delivery refuses focus drift during ${label}`, async (t) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform });
    t.after(() => Object.defineProperty(process, "platform", originalPlatform));
    const calls = [];
    let active = true;
    const failsFirst = ["retry", "fallback"].includes(backend);
    const spawn = createSpawn(calls, failsFirst ? [platform === "darwin" ? 3 : 1] : []);
    const Manager = loadClipboardManager({
      spawn: (...args) => {
        const child = spawn(...args);
        if (failsFirst && calls.length === 1) setTimeout(() => (active = false), 0);
        return child;
      },
    });
    const clipboardManager = new Manager();
    clipboardManager.resolveFastPasteBinary = () =>
      backend === "retry" ? "/mock/mac-paste" : null;
    const target = { kind: "mac-pid", pid: 42 };
    const SelectionManager = require("../../src/helpers/selectionManager");
    const manager = new SelectionManager({
      clipboardManager,
      textEditMonitor: {
        isFocusedEditable: async () => "editable",
        _readFrontmostPid: async () => (active ? 42 : 99),
      },
      platform,
    });
    manager._readCurrentSelection = async () => ({ status: "editable" });
    manager.sessions.set("caret", { kind: "caret", target, expiresAt: Date.now() + 10000 });
    resetClipboard({
      text: "original",
      html: "<b>original</b>",
      formats: ["text/plain", "text/html"],
    });
    const pending = manager.pasteAtCapturedTarget("caret", "Generated answer");
    if (!failsFirst) setTimeout(() => (active = false), 0);
    assert.deepEqual(await pending, { success: false, code: "target_changed" });
    assert.equal(
      calls.length,
      failsFirst ? 1 : 0,
      "no delayed or fallback input is injected after focus moves"
    );
    assert.equal(fakeClipboard.text, "original");
    assert.equal(fakeClipboard.html, "<b>original</b>");
  });
}

for (const cancel of [false, true]) {
  test(`caret revalidation ${cancel ? "cancellation" : "refusal"} preserves a newer clipboard`, async (t) => {
    withDarwin(t);
    const calls = [];
    const Manager = loadClipboardManager({ spawn: createSuccessfulSpawn(calls) });
    const clipboardManager = new Manager();
    clipboardManager.resolveFastPasteBinary = () => null;
    let finishProbe;
    let beginProbe;
    const probing = new Promise((resolve) => (beginProbe = resolve));
    const SelectionManager = require("../../src/helpers/selectionManager");
    const manager = new SelectionManager({
      clipboardManager,
      textEditMonitor: {
        isFocusedEditable: () => {
          beginProbe();
          return new Promise((resolve) => (finishProbe = resolve));
        },
        _readFrontmostPid: async () => 42,
      },
      platform: "darwin",
    });
    manager.sessions.set("caret", {
      kind: "caret",
      target: { kind: "mac-pid", pid: 42 },
      expiresAt: Date.now() + 10000,
    });
    manager._readCurrentSelection = async () => ({ status: "editable" });
    resetClipboard({ text: "original" });
    const pending = manager.pasteAtCapturedTarget("caret", "Generated answer");
    await probing;
    fakeClipboard.writeText("copied meanwhile");
    if (cancel) manager.cancelSelectionEdit("caret");
    finishProbe(cancel ? "editable" : "not_editable");
    assert.deepEqual(await pending, {
      success: false,
      code: cancel ? "cancelled" : "target_changed",
    });
    assert.deepEqual(calls, []);
    assert.equal(fakeClipboard.text, "copied meanwhile");
  });
}

test("failure to keep the transcript after a native error stops fallback input", async (t) => {
  const calls = [];
  const { manager } = loadMacPasteManager(createReadReportingSpawn(calls, { codes: [2] }));
  t.mock.method(fakeClipboard, "writeText", () => {
    throw new Error("clipboard unavailable");
  });
  await assert.rejects(
    manager.pasteMacOS(ORIGINAL, { expectedClipboardText: "final text" }),
    /clipboard unavailable/
  );
  assert.equal(calls.length, 1);
});
