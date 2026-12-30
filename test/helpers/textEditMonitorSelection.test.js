const test = require("node:test");
const assert = require("node:assert/strict");

const TextEditMonitor = require("../../src/helpers/textEditMonitor");

test.beforeEach((t) => {
  t.mock.method(TextEditMonitor.prototype, "resolveBinary", () => ({
    command: "/bin/sh",
    args: ["-c", 'echo "NO_ELEMENT"'],
  }));
  t.mock.method(
    TextEditMonitor.prototype,
    "_getSelectedTextViaAppleScript",
    (_pid, _timeoutMs, resolve) => resolve({ state: "unavailable" })
  );
  t.mock.method(TextEditMonitor.prototype, "_queryMacOSValue", async () => null);
});

test("activateTargetPid resolves false when no target PID was captured", async () => {
  const m = new TextEditMonitor();
  m.lastTargetPid = null;
  assert.equal(await m.activateTargetPid(), false);
});

test("activateTargetPid resolves false for an unmapped PID", async () => {
  const m = new TextEditMonitor();
  // Non-darwin short-circuits; darwin can't make a non-existent PID frontmost,
  // so the confirm poll times out. Both resolve quickly to false rather than
  // reporting a target that was never frontmost as active.
  m.lastTargetPid = 99999999;
  const start = Date.now();
  const result = await m.activateTargetPid();
  assert.equal(result, false);
  assert.ok(Date.now() - start < 3000);
});

test("getSelectedText fails closed for a missing target", async () => {
  const m = new TextEditMonitor();
  assert.deepEqual(await m.getSelectedText(null), { state: "unavailable" });
});

test("getSelectedText returns unavailable for an inaccessible target", async () => {
  const m = new TextEditMonitor();
  const start = Date.now();
  assert.deepEqual(await m.getSelectedText(99999999, 1500), { state: "unavailable" });
  assert.ok(Date.now() - start < 3000);
});

const darwinOnly = { skip: process.platform !== "darwin" };

test("startMonitoring stops immediately without a target PID", darwinOnly, () => {
  const m = new TextEditMonitor();
  m.startMonitoring("pasted text", 5000, { targetPid: null });
  assert.equal(m.currentOriginalText, null);
  assert.equal(m.process, null);
});

test(
  "startMonitoring self-terminates when the target has no accessible focused element",
  darwinOnly,
  async () => {
    const m = new TextEditMonitor();
    // Auto-learn must degrade by giving up (NO_ELEMENT → stopMonitoring), never by
    // writing AX attributes like AXEnhancedUserInterface onto the target app —
    // that flag blurs the focused editor in some Chromium apps (see module comment).
    m.startMonitoring("pasted text", 4000, { targetPid: 99999999 });
    const deadline = Date.now() + 6000;
    while (m.currentOriginalText !== null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(m.currentOriginalText, null);
    assert.equal(m.process, null);
    assert.equal(m._pollInterval, null);
  }
);

// AXError -25212 (kAXErrorNoValue) marks apps whose AX tree never yields a
// focused element to us (Chromium/Electron); the native binary's retry loop is
// deterministic dead time there, so one failure routes the PID to AppleScript
// for the rest of the session.
test("getSelectedText caches a -25212 native failure per PID", darwinOnly, async () => {
  const m = new TextEditMonitor();
  m.resolveBinary = () => ({
    command: "/bin/sh",
    args: [
      "-c",
      'echo "Attempt 1/5: Cannot get focused element for PID 42 (error: -25212)" >&2; echo "UNAVAILABLE:"; exit 1',
    ],
  });
  m._getSelectedTextViaAppleScript = (pid, timeoutMs, resolve) => resolve({ state: "none" });

  assert.deepEqual(await m.getSelectedText(42), { state: "none" });
  assert.ok(m._nativeSelectionUnsupportedPids.has(42));
});

test("getSelectedText skips the native binary for a cached PID", darwinOnly, async () => {
  const m = new TextEditMonitor();
  // The trailing --selected-text args land in the -c script's $0/$1.
  m.resolveBinary = () => ({ command: "/bin/sh", args: ["-c", 'echo "SELECTED:native"'] });
  m._getSelectedTextViaAppleScript = (pid, timeoutMs, resolve) => resolve({ state: "none" });

  assert.deepEqual(await m.getSelectedText(42), { state: "selected", text: "native" });

  m._nativeSelectionUnsupportedPids.add(42);
  assert.deepEqual(await m.getSelectedText(42), { state: "none" });
});

test("getSelectedText identifies an empty writable field", darwinOnly, async () => {
  const m = new TextEditMonitor();
  m.resolveBinary = () => ({ command: "/bin/sh", args: ["-c", 'echo "EDITABLE_NONE:"'] });

  assert.deepEqual(await m.getSelectedText(42), { state: "none", editable: true });
});

test(
  "the same field key survives capture, selection decoding and dispatch",
  darwinOnly,
  async () => {
    const m = new TextEditMonitor();
    const output = (line) => {
      m.resolveBinary = () => ({ command: "/bin/sh", args: ["-c", `echo "${line}"`] });
    };
    output("FIELD:YWJj\nEDITABLE_NONE:");
    assert.deepEqual(await m.getSelectedText(42), {
      state: "none",
      editable: true,
      fieldKey: "YWJj",
    });
    output("FIELD:YWJj\nSELECTED_B64:aGk=");
    assert.deepEqual(await m.getSelectedText(42), {
      state: "selected",
      text: "hi",
      fieldKey: "YWJj",
    });
    output("EDITABLE:YWJj");
    const keys = [];
    assert.equal(await m.isFocusedEditable({ pid: 42 }, (key) => keys.push(key)), "editable");
    assert.deepEqual(keys, ["YWJj"]);
  }
);

test("cross-platform field-key parsing handles Linux/Windows formats, empty keys, legacy bare EDITABLE, and plain SELECTED", async () => {
  const m = new TextEditMonitor();
  const withStdout = (text) => {
    m.resolveBinary = () => ({
      command: process.execPath,
      args: ["-e", `process.stdout.write(${JSON.stringify(text)})`, "--"],
    });
  };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  try {
    // Linux AT-SPI geometry + caret format
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    withStdout("EDITABLE:10,20,300,40,5\n");
    const linuxKeys = [];
    assert.equal(
      await m.isFocusedEditable({ kind: "x11-window", pid: 42 }, (k) => linuxKeys.push(k)),
      "editable"
    );
    assert.deepEqual(linuxKeys, ["10,20,300,40,5"]);

    // Linux AT-SPI accessible-identity fallback format when AtspiComponent extents are absent
    withStdout("EDITABLE:id:MjU6MDpNZXNzYWdl\n");
    const linuxFallbackKeys = [];
    assert.equal(
      await m.isFocusedEditable({ kind: "x11-window", pid: 42 }, (k) => linuxFallbackKeys.push(k)),
      "editable"
    );
    assert.deepEqual(linuxFallbackKeys, ["id:MjU6MDpNZXNzYWdl"]);

    // Windows UIA runtime-id format
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    withStdout("EDITABLE:42.1234.567\n");
    const winKeys = [];
    assert.equal(
      await m.isFocusedEditable({ kind: "win-hwnd", id: "0x100" }, (k) => winKeys.push(k)),
      "editable"
    );
    assert.deepEqual(winKeys, ["42.1234.567"]);
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
  }

  // Empty EDITABLE: must not emit a field key and must fail closed
  withStdout("EDITABLE:\n");
  const emptyKeys = [];
  assert.equal(
    await m.isFocusedEditable({ kind: "mac-pid", pid: 42 }, (k) => emptyKeys.push(k)),
    "not_editable"
  );
  assert.deepEqual(emptyKeys, []);

  // Legacy bare EDITABLE returns editable with no field key
  withStdout("EDITABLE\n");
  const legacyKeys = [];
  assert.equal(
    await m.isFocusedEditable({ kind: "mac-pid", pid: 42 }, (k) => legacyKeys.push(k)),
    "editable"
  );
  assert.deepEqual(legacyKeys, []);

  // Unencoded SELECTED fallback preserves FIELD key
  if (process.platform === "darwin") {
    withStdout("FIELD:YWJj\nSELECTED:plain selection\n");
    assert.deepEqual(await m.getSelectedText(42), {
      state: "selected",
      fieldKey: "YWJj",
      text: "plain selection",
    });
  }
});

test(
  "isFocusedEditable maps the native verdicts, including the dormant-tree UNKNOWN",
  darwinOnly,
  async () => {
    const withOutput = (line) => {
      const m = new TextEditMonitor();
      m.resolveBinary = () => ({ command: "/bin/sh", args: ["-c", `echo "${line}"`] });
      return m;
    };

    assert.equal(
      await withOutput("EDITABLE").isFocusedEditable({ kind: "mac-pid", pid: 42 }),
      "editable"
    );
    assert.equal(
      await withOutput("NOT_EDITABLE").isFocusedEditable({ kind: "mac-pid", pid: 42 }),
      "not_editable"
    );
    assert.equal(
      await withOutput("UNKNOWN").isFocusedEditable({ kind: "mac-pid", pid: 42 }),
      "unknown"
    );
  }
);

test("isFocusedEditable answers from a stale binary's first monitor line", darwinOnly, async () => {
  const m = new TextEditMonitor();
  // A binary that predates the probe flag falls into monitor mode: one
  // initial-value line, then it keeps running. The probe must settle on that
  // first line instead of hanging until the timeout.
  m.resolveBinary = () => ({
    command: "/bin/sh",
    args: ["-c", 'echo "INITIAL_VALUE:stale"; sleep 2'],
  });

  const startedAt = Date.now();
  assert.equal(await m.isFocusedEditable({ kind: "mac-pid", pid: 42 }), "not_editable");
  assert.ok(Date.now() - startedAt < 900, "must resolve on the first output line");
});

async function withLinuxPlatform(run) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

// The -c script sees the appended --probe-editable as $0 and the pid as $1.
const linuxProbe = (script) => {
  const m = new TextEditMonitor();
  m.resolveBinary = () => ({ command: "/bin/sh", args: ["-c", script] });
  return m;
};
const posixOnly = { skip: process.platform === "win32" && "the probe stand-in is a shell script" };

const LINUX_TARGET = { kind: "x11-window", id: "7", pid: "4242" };

test("isFocusedEditable passes the target pid to the Linux probe", posixOnly, async () => {
  const m = linuxProbe(
    '[ "$0" = "--probe-editable" ] && [ "$1" = "4242" ] && echo EDITABLE || echo NOT_EDITABLE'
  );
  assert.equal(await withLinuxPlatform(() => m.isFocusedEditable(LINUX_TARGET)), "editable");
});

// The probe answers only for the target process's active window; without a
// pid it would have nothing to tie the focused field to.
test("isFocusedEditable never probes a Linux target without a pid", posixOnly, async () => {
  const m = linuxProbe("echo EDITABLE");
  const withoutPid = { kind: "x11-window", id: "7" };
  assert.equal(await withLinuxPlatform(() => m.isFocusedEditable(withoutPid)), "not_editable");
  assert.equal(await withLinuxPlatform(() => m.isFocusedEditable(null)), "not_editable");
});

// linux-text-monitor-v1.0.0 predates --probe-editable and shipped in every
// Linux build until the probe compiled. It ignores its arguments and runs
// monitor mode, so a field whose text is literally "EDITABLE" must still not
// read as a writable caret.
test("isFocusedEditable fails closed on a pre-probe Linux binary", posixOnly, async () => {
  const m = linuxProbe('echo "INITIAL_VALUE:EDITABLE"; sleep 2');
  const startedAt = Date.now();
  assert.equal(await withLinuxPlatform(() => m.isFocusedEditable(LINUX_TARGET)), "not_editable");
  assert.ok(Date.now() - startedAt < 900, "must resolve on the first output line");

  for (const line of ["NO_ELEMENT", "NO_VALUE"]) {
    const exiting = linuxProbe(`echo ${line}; exit 1`);
    assert.equal(
      await withLinuxPlatform(() => exiting.isFocusedEditable(LINUX_TARGET)),
      "not_editable"
    );
  }
});

// The bare window as the focused element is the dormant-Chromium signature —
// the selection state is unreadable, not empty, so the caller must fall to the
// synthetic-copy read instead of treating it as "no selection".
test("getSelectedText surfaces the native UNKNOWN verdict", darwinOnly, async () => {
  const m = new TextEditMonitor();
  m.resolveBinary = () => ({ command: "/bin/sh", args: ["-c", 'echo "UNKNOWN:"'] });

  assert.deepEqual(await m.getSelectedText(42), { state: "unknown" });
});

test("getSelectedText marks native SECURE_NONE as secure", darwinOnly, async () => {
  const m = new TextEditMonitor();
  m.resolveBinary = () => ({ command: "/bin/sh", args: ["-c", 'echo "SECURE_NONE:"'] });

  assert.deepEqual(await m.getSelectedText(42), { state: "none", secure: true });
});

test("a non--25212 native failure is not cached", darwinOnly, async () => {
  const m = new TextEditMonitor();
  m.resolveBinary = () => ({
    command: "/bin/sh",
    args: [
      "-c",
      'echo "Attempt 1/5: Cannot get focused element for PID 42 (error: -25204)" >&2; echo "UNAVAILABLE:"; exit 1',
    ],
  });
  m._getSelectedTextViaAppleScript = (pid, timeoutMs, resolve) => resolve({ state: "none" });

  assert.deepEqual(await m.getSelectedText(42), { state: "none" });
  assert.equal(m._nativeSelectionUnsupportedPids.has(42), false);
});

test("a run where the AX tree woke mid-retry is not cached", darwinOnly, async () => {
  const m = new TextEditMonitor();
  // -25212 on attempt 1 was transient: the element resolved later, so the app
  // must stay eligible for native reads even though this read failed.
  m.resolveBinary = () => ({
    command: "/bin/sh",
    args: [
      "-c",
      'echo "Attempt 1/5: Cannot get focused element for PID 42 (error: -25212)" >&2; echo "Got focused element on attempt 3" >&2; echo "UNAVAILABLE:"; exit 1',
    ],
  });
  m._getSelectedTextViaAppleScript = (pid, timeoutMs, resolve) => resolve({ state: "none" });

  assert.deepEqual(await m.getSelectedText(42), { state: "none" });
  assert.equal(m._nativeSelectionUnsupportedPids.has(42), false);
});

test(
  "a monitor run ending in NO_ELEMENT with uniform -25212 teaches the cache",
  darwinOnly,
  async () => {
    const m = new TextEditMonitor();
    m.resolveBinary = () => ({
      command: "/bin/sh",
      args: [
        "-c",
        'echo "Attempt 5/5: Cannot get focused element for PID 4242 (error: -25212)" >&2; echo "NO_ELEMENT"',
      ],
    });

    m.startMonitoring("pasted text", 4000, { targetPid: 4242 });
    // The verdict lands on the child's "close" event, after monitoring stops.
    const deadline = Date.now() + 6000;
    while (!m._nativeSelectionUnsupportedPids.has(4242) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.equal(m.currentOriginalText, null);
    assert.ok(m._nativeSelectionUnsupportedPids.has(4242));
  }
);

test("a timeout-killed selection read is not cached", darwinOnly, async () => {
  const m = new TextEditMonitor();
  // The child hangs after a -25212 line, so execFile kills it at the deadline
  // — the ladder never completed and a later attempt might have succeeded.
  m.resolveBinary = () => ({
    command: "/bin/sh",
    args: [
      "-c",
      'echo "Attempt 1/5: Cannot get focused element for PID 42 (error: -25212)" >&2; sleep 5',
    ],
  });
  m._getSelectedTextViaAppleScript = (pid, timeoutMs, resolve) => resolve({ state: "none" });

  assert.deepEqual(await m.getSelectedText(42, 400), { state: "none" });
  assert.equal(m._nativeSelectionUnsupportedPids.has(42), false);
});

test("startMonitoring skips the native monitor for a cached PID", darwinOnly, () => {
  const m = new TextEditMonitor();
  m.resolveBinary = () => ({ command: "/bin/echo", args: [] });
  m._nativeSelectionUnsupportedPids.add(42);
  m.startMonitoring("pasted text", 4000, { targetPid: 42 });
  // The cache check runs before the initial settle delay, so monitoring ends
  // synchronously — no doomed child process is ever spawned.
  assert.equal(m.currentOriginalText, null);
  assert.equal(m.process, null);
});

test(
  "isFocusedEditable appends --once for a PID already cached as dormant AX on macOS",
  darwinOnly,
  async () => {
    const m = new TextEditMonitor();
    m.resolveBinary = () => ({
      command: "/bin/sh",
      args: [
        "-c",
        'if [ "$0" = "--editable-target" ] && [ "$1" = "42" ] && [ "$2" = "--once" ]; then echo UNKNOWN; else echo NOT_EDITABLE; fi',
      ],
    });

    assert.equal(await m.isFocusedEditable({ kind: "mac-pid", pid: 42 }), "not_editable");
    m._nativeSelectionUnsupportedPids.add(42);
    assert.equal(await m.isFocusedEditable({ kind: "mac-pid", pid: 42 }), "unknown");
  }
);
