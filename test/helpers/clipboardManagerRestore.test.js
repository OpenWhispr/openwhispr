// Wiring tests for ClipboardManager's pending-restore slot (T1c).
//
// Loads src/helpers/clipboard.js under plain `node --test`: `electron` and
// `child_process` are intercepted at load time, `process.platform` is forced per
// test and every setTimeout is driven by `mock.timers`. Assertions go through
// `pasteText` / `_restoreClipboard` and the stub clipboard's content; the slot
// itself is read only where the rule is about the slot.

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

// --- Stubs wired in before clipboard.js is required ---------------------------

let currentClipboard = null;
let currentSpawn = null;

const clipboardProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      const value = currentClipboard[prop];
      return typeof value === "function" ? value.bind(currentClipboard) : value;
    },
  }
);

const electronStub = {
  clipboard: clipboardProxy,
  systemPreferences: { isTrustedAccessibilityClient: () => true },
  app: {
    isReady: () => false,
    getPath: () => require("node:os").tmpdir(),
    getAppPath: () => require("node:os").tmpdir(),
  },
};

const childProcessStub = {
  spawn: (...args) => currentSpawn(...args),
  spawnSync: () => ({ status: 1, stdout: Buffer.from(""), stderr: Buffer.from("") }),
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, ...rest) {
  if (request === "electron") return electronStub;
  if (request === "child_process") return childProcessStub;
  return originalLoad.call(this, request, ...rest);
};
let ClipboardManager;
try {
  ClipboardManager = require("../../src/helpers/clipboard");
} finally {
  Module._load = originalLoad;
}

// Every ClipboardManager registers one process "exit" listener.
process.setMaxListeners(100);

// Already loaded (with the stubbed electron) by clipboard.js; this is the cached instance.
const debugLogger = require("../../src/helpers/debugLogger");

// --- Doubles -----------------------------------------------------------------

const ORIGINAL = "the user's original clipboard";
const T1 = "first transcript ";
const T2 = "second transcript ";
const X = "copied by the user inside the restore window";
const FAILED_MESSAGE =
  "Windows paste failed with code 1. Text is copied to clipboard - please paste manually with Ctrl+V.";

function makeClipboard(initialText) {
  const state = {
    text: initialText,
    formats: null,
    textReads: 0,
    formatReads: 0,
    writes: [],
    dropWrite: null,
    throwFormats: false,
  };
  return {
    state,
    readText() {
      state.textReads += 1;
      return state.text;
    },
    availableFormats() {
      state.formatReads += 1;
      if (state.throwFormats) throw new Error("availableFormats failed");
      if (state.formats) return state.formats;
      return state.text ? ["text/plain"] : [];
    },
    writeText(text) {
      state.writes.push(text);
      if (state.dropWrite && state.dropWrite(text)) return;
      state.text = text;
      state.formats = null;
    },
    readHTML: () => "",
    readImage: () => ({ isEmpty: () => true }),
    write(value) {
      state.text = value.text;
    },
    writeImage() {},
  };
}

/**
 * Fake spawn: each process closes with the next scripted code (default 0) — on
 * the next tick, or after `closeDelayMs` of mocked time when one is given.
 */
function makeSpawn(codes = [], closeDelayMs = 0, stdout = "") {
  const queue = [...codes];
  const calls = [];
  let closed = 0;
  const fn = (command) => {
    calls.push(command);
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 4242;
    proc.exitCode = null;
    proc.kill = () => {};
    const code = queue.length > 0 ? queue.shift() : 0;
    const close = () => {
      closed += 1;
      if (stdout && code === 0) proc.stdout.emit("data", Buffer.from(stdout));
      proc.stderr.emit("data", Buffer.from(`ERROR: C:\\Users\\someone\\${code}`));
      proc.exitCode = code;
      proc.emit("close", code);
    };
    if (closeDelayMs > 0) setTimeout(close, closeDelayMs);
    else process.nextTick(close);
    return proc;
  };
  fn.calls = calls;
  Object.defineProperty(fn, "closed", { get: () => closed });
  fn.script = (more) => queue.push(...more);
  return fn;
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

function setup(
  t,
  {
    platform = "win32",
    initialText = ORIGINAL,
    codes = [],
    closeDelayMs = 0,
    mockDate = false,
    stdout = "",
  } = {}
) {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
  t.after(() => Object.defineProperty(process, "platform", platformDescriptor));
  t.mock.timers.enable({ apis: mockDate ? ["setTimeout", "Date"] : ["setTimeout"] });

  const cb = makeClipboard(initialText);
  currentClipboard = cb;
  currentSpawn = makeSpawn(codes, closeDelayMs, stdout);

  const mgr = new ClipboardManager();
  mgr.resolveWindowsFastPasteBinary = () => "C:\\fake\\windows-fast-paste.exe";
  mgr.getNircmdPath = () => null;
  return { mgr, cb, spawn: currentSpawn };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Advance mocked time in small steps so chained timers and promises interleave. */
async function runFor(t, ms, stepMs = 5) {
  await flush();
  for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
    t.mock.timers.tick(stepMs);
    await flush();
  }
}

const settle = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error })
  );

const writesOf = (cb, text) => cb.state.writes.filter((w) => w === text).length;

// --- Single paste: the restore is armed on all three Windows paths -----------

for (const { name, fast, nircmd, codes } of [
  { name: "fast-paste", fast: true, nircmd: false, codes: [0] },
  { name: "nircmd (after fast-paste fails)", fast: true, nircmd: true, codes: [1, 0] },
  { name: "PowerShell", fast: false, nircmd: false, codes: [0] },
]) {
  test(`win32 ${name}: the original comes back after the delay and the slot is freed`, async (t) => {
    const { mgr, cb } = setup(t, { codes });
    if (!fast) mgr.resolveWindowsFastPasteBinary = () => null;
    if (nircmd) mgr.getNircmdPath = () => "C:\\fake\\nircmd.exe";

    const result = settle(mgr.pasteText(T1));
    await runFor(t, 100);
    assert.equal((await result).ok, true);
    assert.equal(cb.state.text, T1);

    await runFor(t, 600);
    assert.equal(cb.state.text, ORIGINAL);
    assert.equal(writesOf(cb, ORIGINAL), 1);
    assert.equal(mgr._pendingRestore, null);
  });
}

// --- (1) T1b-A: an intervening copy is never overwritten ----------------------

test("(1) a copy made inside the restore window survives the next dictation", async (t) => {
  const { mgr, cb } = setup(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);

  cb.state.text = X; // the user copies X while the first restore is pending

  const second = settle(mgr.pasteText(T2));
  await runFor(t, 100);
  assert.equal((await second).ok, true);
  assert.equal(cb.state.text, T2);

  await runFor(t, 1000);
  assert.equal(cb.state.text, X);
  assert.equal(writesOf(cb, ORIGINAL), 0);
});

// --- (2) chained `ours`: the carried original is restored exactly once --------

test("(2) chained dictations carry the original forward and restore it once", async (t) => {
  const { mgr, cb } = setup(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);

  const second = settle(mgr.pasteText(T2));
  await runFor(t, 100);
  assert.equal((await second).ok, true);
  assert.equal(cb.state.text, T2);

  await runFor(t, 1500);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, ORIGINAL), 1);
  assert.equal(writesOf(cb, T1), 1, "the first transcript is never written back");
});

// --- (3) T1b-B: a carried snapshot survives a failed paste --------------------

test("(3a) carried snapshot + every keystroke fails: the new text that landed stays", async (t) => {
  const { mgr, cb, spawn } = setup(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);

  spawn.script([1, 1]); // fast-paste fails, then PowerShell fails
  const second = settle(mgr.pasteText(T2));
  await runFor(t, 200);
  const outcome = await second;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.message, FAILED_MESSAGE);

  await runFor(t, 1500);
  assert.equal(cb.state.text, T2, "the transcript stays for a manual paste");
  assert.equal(writesOf(cb, ORIGINAL), 0);
});

test("(3b) carried snapshot + write did not land (keystroke would fail): no keystroke, the original comes back", async (t) => {
  const { mgr, cb, spawn } = setup(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);

  cb.state.dropWrite = (text) => text === T2; // locked clipboard: T2 never lands
  spawn.script([1, 1]);
  const second = settle(mgr.pasteText(T2));
  await runFor(t, 300);
  const outcome = await second;
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.value, { pasted: false, reason: "clipboard_unverified" });
  assert.equal(spawn.calls.length, 1, "only the first paste sent a keystroke");
  assert.equal(cb.state.text, T1);

  await runFor(t, 1500);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, ORIGINAL), 1);
});

test("(3c) no carried snapshot + paste fails: the reservation is released", async (t) => {
  const { mgr, cb } = setup(t, { codes: [1, 1] });

  const outcome = await (async () => {
    const pending = settle(mgr.pasteText(T1));
    await runFor(t, 200);
    return pending;
  })();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.message, FAILED_MESSAGE);
  assert.equal(mgr._pendingRestore, null);

  await runFor(t, 1000);
  assert.equal(cb.state.text, T1);
  assert.equal(writesOf(cb, ORIGINAL), 0);
});

// --- (4) T1b-C: the slot has an owner -----------------------------------------

test("(3d) identical transcripts + verified write + every keystroke fails: the transcript stays", async (t) => {
  const { mgr, cb, spawn } = setup(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);

  spawn.script([1, 1]);
  const second = settle(mgr.pasteText(T1)); // same transcript: the guard would read `ours`
  await runFor(t, 200);
  const outcome = await second;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.message, FAILED_MESSAGE);

  await runFor(t, 1500);
  assert.equal(cb.state.text, T1, "the transcript the user must paste manually stays");
  assert.equal(writesOf(cb, ORIGINAL), 0);
});

test("(3e) the old restore timer is cancelled when the next paste takes it over", async (t) => {
  // Keystrokes take 600ms, so the first paste's restore (armed at ~610ms, due
  // at ~1110ms) would expire while the second keystroke is still running.
  const { mgr, cb, spawn } = setup(t, { closeDelayMs: 600 });

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 700);
  assert.equal((await first).ok, true);

  const second = settle(mgr.pasteText(T1));
  await runFor(t, 550); // ~1250ms: past the old due time, before the second close
  assert.equal(spawn.closed, 1, "the second keystroke is still running");
  assert.equal(writesOf(cb, ORIGINAL), 0, "no restore fires mid-paste");
  assert.equal(cb.state.text, T1);

  await runFor(t, 200);
  assert.equal((await second).ok, true);
  await runFor(t, 600);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, ORIGINAL), 1);
});

test("(3f) a superseded paste that fails leaves the newer paste's slot entry alone", async (t) => {
  // Spawn order: first fast-paste (fails), second fast-paste (ok), first PowerShell (fails).
  const { mgr } = setup(t, { codes: [1, 0, 1], closeDelayMs: 100 });

  // pasteText serializes win32 pastes (T1e), so this overlap is only reachable
  // through _pasteTextNow; it keeps the ownership defence in depth covered.
  const first = settle(mgr._pasteTextNow(T1));
  await flush();
  const second = settle(mgr._pasteTextNow(T2));
  const secondEntry = mgr._pendingRestore;
  assert.notEqual(secondEntry, null);

  await runFor(t, 300);
  const firstOutcome = await first;
  assert.equal(firstOutcome.ok, false);
  assert.equal(firstOutcome.error.message, FAILED_MESSAGE);
  assert.equal((await second).ok, true);
  assert.equal(mgr._pendingRestore, secondEntry);
});

test("(3g) an image copied inside the restore window is foreign: the original is not carried", async (t) => {
  const { mgr, cb } = setup(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);

  cb.state.text = "";
  cb.state.formats = ["image/png"]; // the user copies an image
  const formatReadsBefore = cb.state.formatReads;

  const second = settle(mgr.pasteText(T2));
  await runFor(t, 100);
  assert.equal((await second).ok, true);
  assert.ok(cb.state.formatReads > formatReadsBefore, "formats were read");

  await runFor(t, 1500);
  assert.equal(writesOf(cb, ORIGINAL), 0);
});

// --- (7) T1d: an unverified write sends no keystroke ---------------------------

test("(7a) win32 unverified write: no keystroke, resolves clipboard_unverified, slot released", async (t) => {
  const { mgr, cb, spawn } = setup(t);
  cb.state.dropWrite = (text) => text === T1;

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 300);
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { pasted: false, reason: "clipboard_unverified" });
  assert.equal(spawn.calls.length, 0);
  assert.equal(mgr._pendingRestore, null);

  await runFor(t, 1000);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, ORIGINAL), 0, "nothing to restore: our text never landed");
});

test("(7b) T1c-A: carried O + write does not land + keystroke would succeed: no keystroke, O comes back", async (t) => {
  const { mgr, cb, spawn } = setup(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);
  assert.equal(spawn.calls.length, 1);

  cb.state.dropWrite = (text) => text === T2; // the clipboard keeps T1
  const second = settle(mgr.pasteText(T2)); // every keystroke path would exit 0
  await runFor(t, 300);
  const outcome = await second;
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.value, { pasted: false, reason: "clipboard_unverified" });
  assert.equal(spawn.calls.length, 1, "the second paste sent no keystroke");
  assert.equal(cb.state.text, T1);

  await runFor(t, 1500);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, ORIGINAL), 1);
});

test("(7c) win32 verified write: the keystroke is sent and pasteText still resolves undefined", async (t) => {
  const { mgr, cb, spawn } = setup(t);

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.equal(result.value, undefined);
  assert.deepEqual(spawn.calls, ["C:\\fake\\windows-fast-paste.exe"]);
  assert.equal(cb.state.text, T1);
});

test("(4a) a superseded entry's timer does not null the newer entry", async (t) => {
  const { mgr, cb } = setup(t);
  cb.state.text = T1;

  const older = { original: { type: "text", data: ORIGINAL }, expectedText: T1, timeoutId: null };
  mgr._pendingRestore = older;
  mgr._armWindowsRestore(older, older.original, T1, 500);

  const newer = { original: { type: "text", data: ORIGINAL }, expectedText: T2, timeoutId: null };
  mgr._pendingRestore = newer;

  await runFor(t, 600);
  assert.equal(mgr._pendingRestore, newer);
});

test("(4b) arming a superseded reservation arms nothing", async (t) => {
  const { mgr, cb } = setup(t);
  cb.state.text = T1;

  const stale = { original: { type: "text", data: ORIGINAL }, expectedText: T1, timeoutId: null };
  const current = { original: { type: "text", data: X }, expectedText: T2, timeoutId: null };
  mgr._pendingRestore = current;
  mgr._armWindowsRestore(stale, stale.original, T1, 500);

  assert.equal(mgr._pendingRestore, current);
  assert.equal(stale.timeoutId, null);
  await runFor(t, 600);
  assert.equal(cb.state.text, T1);
  assert.equal(writesOf(cb, ORIGINAL), 0);
});

test("(4c) a paste starting before the previous one arms takes it over; the original comes back once", async (t) => {
  const { mgr, cb } = setup(t);

  // pasteText serializes win32 pastes (T1e), so this overlap is only reachable
  // through _pasteTextNow; it keeps the ownership defence in depth covered.
  const first = settle(mgr._pasteTextNow(T1));
  // Let the first write verify, but not its keystroke delay elapse: the first
  // paste is still in flight and has not armed its restore yet.
  await flush();
  assert.equal(cb.state.text, T1);
  const second = settle(mgr._pasteTextNow(T2));
  await runFor(t, 200);
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
  assert.equal(cb.state.text, T2);

  await runFor(t, 1500);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, ORIGINAL), 1);
  assert.equal(writesOf(cb, T1), 1, "the first transcript is never written back");
});

// --- (8) T1e: Windows pastes run one at a time --------------------------------

const clipboardTouches = (cb) => cb.state.textReads + cb.state.formatReads + cb.state.writes.length;

test("(8a) a second win32 paste waits for the first to settle before touching the clipboard", async (t) => {
  const { mgr, cb, spawn } = setup(t, { closeDelayMs: 300 });

  const first = settle(mgr.pasteText(T1));
  await flush();
  const touchesBefore = clipboardTouches(cb);
  const second = settle(mgr.pasteText(T2));

  await runFor(t, 200); // the first keystroke is still running
  assert.equal(clipboardTouches(cb), touchesBefore, "no clipboard read/write by the second paste");
  assert.equal(spawn.calls.length, 1, "only the first paste spawned");
  assert.equal(spawn.closed, 0);

  await runFor(t, 150); // the first settles; the second starts
  assert.equal((await first).ok, true);
  assert.ok(clipboardTouches(cb) > touchesBefore);
  assert.equal(cb.state.text, T2);

  await runFor(t, 400);
  const secondOutcome = await second;
  assert.equal(secondOutcome.ok, true);
  assert.equal(secondOutcome.value, undefined);
  assert.equal(spawn.calls.length, 2);
});

test("(8b) a first paste that rejects does not block the second; each caller gets its own result", async (t) => {
  // Serialized spawn order: first fast-paste (fails), first PowerShell (fails), second fast-paste (ok).
  const { mgr, cb, spawn } = setup(t, { codes: [1, 1, 0], closeDelayMs: 50 });

  const first = settle(mgr.pasteText(T1));
  const second = settle(mgr.pasteText(T2));
  await runFor(t, 600);

  const firstOutcome = await first;
  assert.equal(firstOutcome.ok, false);
  assert.equal(firstOutcome.error.message, FAILED_MESSAGE);
  const secondOutcome = await second;
  assert.equal(secondOutcome.ok, true);
  assert.equal(secondOutcome.value, undefined);
  assert.equal(spawn.calls.length, 3);
  assert.equal(cb.state.text, T2);
});

test("(8c) T1c-B: second paste starts while the first write is still retrying; O is restored once", async (t) => {
  const { mgr, cb } = setup(t, { closeDelayMs: 50 });
  let contended = true;
  cb.state.dropWrite = (text) => {
    if (text === T1 && contended) {
      contended = false; // the first attempt does not land; the retry will
      return true;
    }
    return false;
  };

  const first = settle(mgr.pasteText(T1));
  await flush();
  assert.equal(cb.state.text, ORIGINAL, "the first write is still retrying");
  const second = settle(mgr.pasteText(T2));

  await runFor(t, 400);
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
  assert.equal(cb.state.text, T2);

  await runFor(t, 1500);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, ORIGINAL), 1);
  assert.equal(writesOf(cb, T1), 2, "T1 is written only by its own two write attempts");
  assert.equal(writesOf(cb, T2), 1, "T2 is never handed back as the original");
});

test("(8d) darwin: two overlapping pastes are not queued", async (t) => {
  const { mgr, spawn } = setup(t, { platform: "darwin", closeDelayMs: 300 });
  mgr.resolveFastPasteBinary = () => "/fake/macos-fast-paste";
  mgr.checkAccessibilityPermissions = async () => true;

  const first = settle(mgr.pasteText(T1));
  await flush();
  const second = settle(mgr.pasteText(T2));
  await runFor(t, 200);
  assert.equal(spawn.closed, 0, "the first paste has not settled");
  assert.equal(spawn.calls.length, 2, "the second paste already started");

  await runFor(t, 1000);
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
});

const QUEUE_WARNING = "Windows paste queue: previous paste did not settle";
const queueWarnings = (warn) =>
  warn.mock.calls.filter((call) => call.arguments[0] === QUEUE_WARNING);

test("(8f) a predecessor that never settles delays the next win32 paste by at most 15 s", async (t) => {
  const { mgr, cb, spawn } = setup(t);
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const realPasteNow = mgr._pasteTextNow.bind(mgr);
  let started = 0;
  mgr._pasteTextNow = (text, options) => {
    started += 1;
    return started === 1 ? new Promise(() => {}) : realPasteNow(text, options);
  };

  mgr.pasteText(T1); // hangs forever
  const second = settle(mgr.pasteText(T2));

  await runFor(t, 14900);
  assert.equal(started, 1, "the second paste has not started yet");
  assert.equal(cb.state.writes.length, 0);
  assert.equal(queueWarnings(warn).length, 0);

  await runFor(t, 200); // past 15000 ms: the cap fires and the second paste runs
  assert.equal(started, 2);
  const warnings = queueWarnings(warn);
  assert.equal(warnings.length, 1);
  assert.equal(typeof warnings[0].arguments[1].waitedMs, "number");
  assert.equal(warnings[0].arguments[2], "clipboard");

  await runFor(t, 200);
  const outcome = await second;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.value, undefined);
  assert.equal(cb.state.text, T2);
  assert.equal(spawn.calls.length, 1);

  // Only the paste right after the hang pays the wait: the next one chains on
  // its own (settled) predecessor and starts at once.
  const third = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal(started, 3);
  assert.equal((await third).ok, true);
  assert.equal(spawn.calls.length, 2);
  assert.equal(queueWarnings(warn).length, 1);
});

test("(8g) a predecessor that settles leaves no pending queue timer behind", async (t) => {
  const { mgr, cb, spawn } = setup(t);
  const warn = t.mock.method(debugLogger, "warn", () => {});

  const first = settle(mgr.pasteText(T1));
  const second = settle(mgr.pasteText(T2));
  await runFor(t, 1500); // both settle and every restore fires
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
  assert.equal(cb.state.text, ORIGINAL);

  const touches = clipboardTouches(cb);
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(clipboardTouches(cb), touches, "no clipboard activity after the queue cap");
  assert.equal(spawn.calls.length, 2);
  assert.equal(queueWarnings(warn).length, 0);
});

/**
 * Replace `_pasteTextNow` with a double that logs `start<n>` / `end<n>` and
 * settles 9000 ms after it starts (about today's worst keystroke-fallback
 * chain). Ids listed in `hang` never settle.
 */
function slowPasteDouble(mgr, { hang = [] } = {}) {
  const log = [];
  let count = 0;
  mgr._pasteTextNow = () => {
    count += 1;
    const id = count;
    log.push(`start${id}`);
    if (hang.includes(id)) return new Promise(() => {});
    return new Promise((resolve) => {
      setTimeout(() => {
        log.push(`end${id}`);
        resolve();
      }, 9000);
    });
  };
  return log;
}

test("(8h) three slow pastes queued together run strictly one after another", async (t) => {
  const { mgr } = setup(t);
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const log = slowPasteDouble(mgr);

  const outcomes = [mgr.pasteText(T1), mgr.pasteText(T2), mgr.pasteText(T1)].map(settle);
  await runFor(t, 30000, 100);

  assert.deepEqual(log, ["start1", "end1", "start2", "end2", "start3", "end3"]);
  for (const outcome of await Promise.all(outcomes)) assert.equal(outcome.ok, true);
  assert.equal(queueWarnings(warn).length, 0);
});

test("(8i) after a hang, the cap counts from the predecessor's start, not from enqueue", async (t) => {
  const { mgr } = setup(t);
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const log = slowPasteDouble(mgr, { hang: [1] });

  mgr.pasteText(T1); // A: never settles
  const b = settle(mgr.pasteText(T2)); // B: queued at t0
  await runFor(t, 1000, 100);
  const c = settle(mgr.pasteText(T1)); // C: queued at t=1 s

  await runFor(t, 13900, 100); // t = 14.9 s
  assert.deepEqual(log, ["start1"]);

  await runFor(t, 200, 100); // t = 15.1 s: the cap fires for B only
  assert.deepEqual(log, ["start1", "start2"]);
  assert.equal(queueWarnings(warn).length, 1);

  await runFor(t, 8800, 100); // t = 23.9 s: B is still running, C must wait
  assert.deepEqual(log, ["start1", "start2"]);

  await runFor(t, 10000, 100); // B settles at ~24 s, then C runs to completion
  assert.deepEqual(log, ["start1", "start2", "end2", "start3", "end3"]);
  assert.equal((await b).ok, true);
  assert.equal((await c).ok, true);
  assert.equal(queueWarnings(warn).length, 1, "C never hit the cap");
});

const assertAbout = (actual, expected, label) =>
  assert.ok(
    actual >= expected && actual <= expected + 200,
    `${label}: expected ~${expected}, got ${actual}`
  );

test("(8j) queued 10 s into a hang, the next paste starts at ~15 s, not ~25 s", async (t) => {
  const { mgr } = setup(t, { mockDate: true });
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const log = slowPasteDouble(mgr, { hang: [1] });

  mgr.pasteText(T1); // A: hangs from t=0
  await runFor(t, 10000, 100);
  const b = settle(mgr.pasteText(T2)); // B: queued at t=10 s

  await runFor(t, 4800, 100); // t = 14.8 s
  assert.deepEqual(log, ["start1"]);

  await runFor(t, 300, 100); // t = 15.1 s
  assert.deepEqual(log, ["start1", "start2"]);
  const warnings = queueWarnings(warn);
  assert.equal(warnings.length, 1);
  assertAbout(warnings[0].arguments[1].waitedMs, 15000, "waitedMs");

  await runFor(t, 9100, 100);
  assert.equal((await b).ok, true);
});

test("(8k) queued 60 s into a hang, the next paste starts at once with waitedMs ~60 s", async (t) => {
  const { mgr } = setup(t, { mockDate: true });
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const log = slowPasteDouble(mgr, { hang: [1] });

  mgr.pasteText(T1); // A: hangs from t=0
  await runFor(t, 60000, 1000);
  const b = settle(mgr.pasteText(T2)); // B: queued at t=60 s, cap long elapsed

  await runFor(t, 5);
  assert.deepEqual(log, ["start1", "start2"]);
  const warnings = queueWarnings(warn);
  assert.equal(warnings.length, 1);
  assertAbout(warnings[0].arguments[1].waitedMs, 60000, "waitedMs");

  await runFor(t, 9100, 100);
  assert.equal((await b).ok, true);
});

test("(8l) a paste queued long after its predecessor settled starts at once with no warn", async (t) => {
  const { mgr } = setup(t, { mockDate: true });
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const log = slowPasteDouble(mgr);

  const a = settle(mgr.pasteText(T1)); // first paste ever: no cap can apply
  await runFor(t, 70000, 1000); // A settles at 9 s, then 61 s idle
  assert.equal((await a).ok, true);
  const b = settle(mgr.pasteText(T2));

  await runFor(t, 5);
  assert.deepEqual(log, ["start1", "end1", "start2"]);
  await runFor(t, 9100, 100);
  assert.equal((await b).ok, true);
  assert.equal(queueWarnings(warn).length, 0);
});

test("(8e) linux: two overlapping pastes are not queued", async (t) => {
  const { mgr } = setup(t, { platform: "linux" });
  mgr._isWayland = () => false;
  mgr._readPrimarySelection = () => null;
  mgr._writePrimarySelection = () => {};
  const pending = [];
  mgr.pasteLinux = () => new Promise((resolve) => pending.push(resolve));

  const first = settle(mgr.pasteText(T1));
  const second = settle(mgr.pasteText(T2));
  await flush();
  assert.equal(pending.length, 2, "both pastes reached pasteLinux before either settled");

  pending.forEach((resolve) => resolve("xdotool"));
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true);
});

// --- (5) NR-1: macOS and Linux never touch the slot ---------------------------

test("(5a) darwin: the slot is never touched and the restore stays unguarded", async (t) => {
  const { mgr, cb } = setup(t, { platform: "darwin" });
  mgr.resolveFastPasteBinary = () => "/fake/macos-fast-paste";
  mgr.checkAccessibilityPermissions = async () => true;
  const sentinel = { original: { type: "text", data: X }, expectedText: T1, timeoutId: null };
  mgr._pendingRestore = sentinel;

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 1000);
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.equal(result.value, undefined);
  assert.equal(mgr._pendingRestore, sentinel);
  assert.equal(cb.state.text, ORIGINAL);
  assert.equal(writesOf(cb, X), 0);
});

test("(5b) linux: the slot is never touched", async (t) => {
  const { mgr, cb } = setup(t, { platform: "linux" });
  mgr._isWayland = () => false;
  mgr._readPrimarySelection = () => null;
  mgr._writePrimarySelection = () => {};
  mgr.pasteLinux = async () => "xdotool";
  const sentinel = { original: { type: "text", data: X }, expectedText: T1, timeoutId: null };
  mgr._pendingRestore = sentinel;

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 1000);
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.equal(result.value, undefined);
  assert.equal(mgr._pendingRestore, sentinel);
  assert.equal(writesOf(cb, X), 0);
});

test("(5c) darwin: a write that does not land still sends the keystroke and resolves undefined", async (t) => {
  const { mgr, cb, spawn } = setup(t, { platform: "darwin" });
  mgr.resolveFastPasteBinary = () => "/fake/macos-fast-paste";
  mgr.checkAccessibilityPermissions = async () => true;
  cb.state.dropWrite = (text) => text === T1;

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 1000);
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.equal(result.value, undefined);
  assert.deepEqual(spawn.calls, ["/fake/macos-fast-paste"]);
});

test("(5d) linux: a write that does not land still pastes and resolves undefined", async (t) => {
  const { mgr, cb } = setup(t, { platform: "linux" });
  mgr._isWayland = () => false;
  mgr._readPrimarySelection = () => null;
  mgr._writePrimarySelection = () => {};
  let pasted = 0;
  mgr.pasteLinux = async () => {
    pasted += 1;
    return "xdotool";
  };
  cb.state.dropWrite = (text) => text === T1;

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 1000);
  const result = await outcome;
  assert.equal(result.ok, true);
  assert.equal(result.value, undefined);
  assert.equal(pasted, 1);
});

// --- (6) _restoreClipboard read cost and fail-open ----------------------------

test("(6a) a 1-arg _restoreClipboard performs zero clipboard reads", (t) => {
  const { mgr, cb } = setup(t, { initialText: X });

  const result = mgr._restoreClipboard({ type: "text", data: ORIGINAL });
  assert.deepEqual(result, { restored: true, reason: "unguarded" });
  assert.equal(cb.state.textReads, 0);
  assert.equal(cb.state.formatReads, 0);
  assert.equal(cb.state.text, ORIGINAL);
});

test("(6b) a throwing availableFormats() fails open", (t) => {
  const { mgr, cb } = setup(t, { initialText: "" });
  cb.state.throwFormats = true;

  const result = mgr._restoreClipboard({ type: "text", data: ORIGINAL }, T1);
  assert.deepEqual(result, { restored: true, reason: "cleared" });
  assert.equal(cb.state.text, ORIGINAL);
});

test("(6c) the guarded restore skips over a foreign image", (t) => {
  const { mgr, cb } = setup(t, { initialText: "" });
  cb.state.formats = ["image/png"];

  const result = mgr._restoreClipboard({ type: "text", data: ORIGINAL }, T1);
  assert.deepEqual(result, { restored: false, reason: "foreign" });
  assert.equal(writesOf(cb, ORIGINAL), 0);
});

// --- (9) T2: Windows paste telemetry wiring -------------------------------------

const { PASTE_RECORD_KEYS, RESTORE_RECORD_KEYS } = require("../../src/helpers/windowsPasteTelemetry");

const PASTE_OK_STDOUT = "PASTE_OK Chrome_WidgetWin_1 ctrl+v\r\n";

function spyTelemetry(t) {
  const debug = t.mock.method(debugLogger, "debug", () => {});
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const byMessage = (spy, message) =>
    spy.mock.calls.filter((call) => call.arguments[0] === message).map((call) => call.arguments);
  return {
    debug,
    warn,
    main: () => byMessage(debug, "Windows paste"),
    restore: () => byMessage(debug, "Windows paste restore"),
    warns: (message) => byMessage(warn, message),
    allWindowsCalls: () =>
      [...debug.mock.calls, ...warn.mock.calls].filter((call) =>
        String(call.arguments[0]).startsWith("Windows paste")
      ),
  };
}

/** No spied debug/warn call may carry any of these strings in any argument. */
function assertNothingLeaks(spies, ...forbidden) {
  const json = JSON.stringify(
    [...spies.debug.mock.calls, ...spies.warn.mock.calls].map((call) => call.arguments)
  );
  for (const value of forbidden) {
    assert.ok(!json.includes(value), `telemetry leaked ${JSON.stringify(value)}`);
  }
  assert.ok(!json.includes("someone"), "telemetry leaked stderr");
}

test("(9a) scenario 9: a successful fast-paste emits a MAIN record and a correlated RESTORE record", async (t) => {
  const { mgr } = setup(t, { stdout: PASTE_OK_STDOUT });
  const spies = spyTelemetry(t);

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await outcome).ok, true);

  const main = spies.main();
  assert.equal(main.length, 1);
  const [, record, scope] = main[0];
  assert.equal(scope, "clipboard");
  assert.deepEqual(Object.keys(record), [...PASTE_RECORD_KEYS]);
  assert.match(record.pasteId, /^[0-9a-f-]{36}$/);
  assert.equal(record.method, "sendinput");
  assert.equal(record.outcome, "pasted");
  assert.equal(record.fallbackFrom, null);
  assert.equal(record.fallbackReason, null);
  assert.equal(record.exitCode, 0);
  assert.equal(typeof record.spawnMs, "number");
  assert.equal(record.stdoutToken, "PASTE_OK");
  assert.equal(record.windowClass, "Chrome_WidgetWin_1");
  assert.equal(record.keystroke, "ctrl+v");
  assert.equal(record.textLength, T1.length);
  assert.equal(record.writeVerified, true);
  assert.equal(record.writeAttempts, 1);
  assert.equal(record.writeMismatchKind, "none");
  assert.equal(record.restoreDelayMs, 500);
  assert.equal(record.snapshotPlan, "fresh");
  assert.equal(record.restoreState, "armed");
  assert.equal(typeof record.queueWaitMs, "number");
  assert.equal(spies.restore().length, 0, "no follow-up before the restore fires");

  await runFor(t, 600);
  const restore = spies.restore();
  assert.equal(restore.length, 1);
  assert.deepEqual(Object.keys(restore[0][1]), [...RESTORE_RECORD_KEYS]);
  assert.deepEqual(restore[0][1], {
    pasteId: record.pasteId,
    restoreSkipped: false,
    restoreSkipReason: null,
    restoreType: "text",
  });
  assert.equal(restore[0][2], "clipboard");
  assert.equal(spies.warn.mock.calls.length, 0);
  assertNothingLeaks(spies, T1, ORIGINAL);
});

test("(9b) a sendinput -> nircmd fallback is attributed to nircmd and warned", async (t) => {
  const { mgr } = setup(t, { codes: [1, 0] });
  mgr.getNircmdPath = () => "C:\\fake\\nircmd.exe";
  const spies = spyTelemetry(t);

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 200);
  assert.equal((await outcome).ok, true);

  const [[, record]] = spies.main();
  assert.equal(record.method, "nircmd");
  assert.equal(record.fallbackFrom, "sendinput");
  assert.equal(record.fallbackReason, "exit_nonzero");
  assert.equal(record.exitCode, 0, "the exit code of the method that ran last");
  assert.equal(record.outcome, "pasted");
  assert.equal(record.stdoutToken, "empty", "the failed fast-paste printed nothing");

  const fallback = spies.warns("Windows paste: fallback taken");
  assert.equal(fallback.length, 1);
  assert.deepEqual(fallback[0][1], {
    pasteId: record.pasteId,
    method: "nircmd",
    fallbackFrom: "sendinput",
    fallbackReason: "exit_nonzero",
  });
  assert.equal(fallback[0][2], "clipboard");
  const nonZero = spies.warns("Windows paste: non-zero exit");
  assert.equal(nonZero.length, 1);
  assert.deepEqual(nonZero[0][1], { pasteId: record.pasteId, method: "sendinput", exitCode: 1 });
  assertNothingLeaks(spies, T1, ORIGINAL);
});

test("(9c) every keystroke path failing still emits a MAIN record with outcome failed", async (t) => {
  const { mgr } = setup(t, { codes: [1, 1] });
  const spies = spyTelemetry(t);

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 200);
  const result = await outcome;
  assert.equal(result.ok, false);
  assert.equal(result.error.message, FAILED_MESSAGE);

  const main = spies.main();
  assert.equal(main.length, 1);
  const record = main[0][1];
  assert.equal(record.outcome, "failed");
  assert.equal(record.method, "powershell");
  assert.equal(record.fallbackFrom, "sendinput");
  assert.equal(record.fallbackReason, "exit_nonzero");
  assert.equal(record.exitCode, 1);
  assert.equal(record.restoreState, "released");
  assert.equal(record.restoreDelayMs, null);
  const nonZero = spies.warns("Windows paste: non-zero exit");
  assert.equal(nonZero.length, 1);
  assert.deepEqual(nonZero[0][1], { pasteId: record.pasteId, method: "powershell", exitCode: 1 });
  assertNothingLeaks(spies, T1, ORIGINAL, FAILED_MESSAGE);
});

test("(9d) scenario 10: an unverified write emits outcome skipped and the unverified warn", async (t) => {
  const { mgr, cb, spawn } = setup(t);
  cb.state.dropWrite = (text) => text === T1;
  const spies = spyTelemetry(t);

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 300);
  assert.deepEqual((await outcome).value, { pasted: false, reason: "clipboard_unverified" });
  assert.equal(spawn.calls.length, 0);

  const [[, record]] = spies.main();
  assert.equal(record.outcome, "skipped");
  assert.equal(record.method, "skipped");
  assert.equal(record.writeVerified, false);
  assert.equal(record.writeAttempts, 3);
  assert.equal(record.writeMismatchKind, "content");
  assert.equal(record.exitCode, null);
  assert.equal(record.spawnMs, null);
  assert.equal(record.restoreState, "released");

  const unverified = spies.warns("Windows paste: write unverified");
  assert.equal(unverified.length, 1);
  assert.deepEqual(unverified[0][1], {
    pasteId: record.pasteId,
    writeMismatchKind: "content",
    writeAttempts: 3,
  });
  assertNothingLeaks(spies, T1, ORIGINAL);
});

test("(9e) a foreign clipboard at restore time emits a skipped RESTORE record and a warn", async (t) => {
  const { mgr, cb } = setup(t);
  const spies = spyTelemetry(t);

  const outcome = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await outcome).ok, true);
  cb.state.text = X; // a third party takes the clipboard inside the restore window

  await runFor(t, 600);
  const [[, record]] = spies.main();
  const restore = spies.restore();
  assert.equal(restore.length, 1);
  assert.deepEqual(restore[0][1], {
    pasteId: record.pasteId,
    restoreSkipped: true,
    restoreSkipReason: "foreign",
    restoreType: "text",
  });
  const skipped = spies.warns("Windows paste: restore skipped");
  assert.equal(skipped.length, 1);
  assert.deepEqual(skipped[0][1], {
    pasteId: record.pasteId,
    restoreSkipReason: "foreign",
    restoreType: "text",
  });
  assert.equal(cb.state.text, X);
  assertNothingLeaks(spies, T1, ORIGINAL, X);
});

test("(9f) chained pastes report snapshotPlan and restoreState; no transcript in any call", async (t) => {
  const { mgr, cb } = setup(t, { stdout: PASTE_OK_STDOUT });
  const spies = spyTelemetry(t);

  const first = settle(mgr.pasteText(T1));
  await runFor(t, 100);
  assert.equal((await first).ok, true);
  const second = settle(mgr.pasteText(T2)); // carries O forward
  await runFor(t, 100);
  assert.equal((await second).ok, true);
  cb.state.dropWrite = (text) => text === T1; // the third write does not land
  const third = settle(mgr.pasteText(T1)); // carries O, unverified -> re-armed
  await runFor(t, 1500);
  assert.equal((await third).ok, true);

  const records = spies.main().map(([, record]) => record);
  assert.deepEqual(
    records.map((record) => [record.snapshotPlan, record.restoreState, record.outcome]),
    [
      ["fresh", "armed", "pasted"],
      ["carry_forward", "armed", "pasted"],
      ["carry_forward", "rearmed_carried", "skipped"],
    ]
  );
  assert.equal(new Set(records.map((record) => record.pasteId)).size, 3);
  const restores = spies.restore();
  assert.equal(restores.length, 1, "only the last restore fires");
  assert.equal(restores[0][1].pasteId, records[2].pasteId);
  assert.equal(cb.state.text, ORIGINAL);
  assertNothingLeaks(spies, T1, T2, ORIGINAL);
});

test("(9g) the queue-cap warn carries the waiting paste's pasteId; totalMs excludes the wait", async (t) => {
  const { mgr } = setup(t, { mockDate: true });
  const spies = spyTelemetry(t);
  const realPasteNow = mgr._pasteTextNow.bind(mgr);
  let started = 0;
  const metas = [];
  mgr._pasteTextNow = (text, options, meta) => {
    started += 1;
    metas.push(meta);
    return started === 1 ? new Promise(() => {}) : realPasteNow(text, options, meta);
  };

  mgr.pasteText(T1); // hangs
  const second = settle(mgr.pasteText(T2));
  await runFor(t, 15100, 100);
  await runFor(t, 200);
  assert.equal((await second).ok, true);

  const cap = spies.warns(QUEUE_WARNING);
  assert.equal(cap.length, 1);
  assert.equal(cap[0][1].pasteId, metas[1].pasteId);
  assert.notEqual(metas[0].pasteId, metas[1].pasteId);
  const [[, record]] = spies.main();
  assert.equal(record.pasteId, metas[1].pasteId);
  assert.ok(record.queueWaitMs >= 15000, `queueWaitMs ${record.queueWaitMs}`);
  assert.ok(record.totalMs < 15000, "totalMs excludes the queue wait");
});

for (const platform of ["darwin", "linux"]) {
  test(`(9h) ${platform}: no Windows paste record or warn is emitted`, async (t) => {
    const { mgr } = setup(t, { platform });
    mgr.resolveFastPasteBinary = () => "/fake/macos-fast-paste";
    mgr.checkAccessibilityPermissions = async () => true;
    mgr._isWayland = () => false;
    mgr._readPrimarySelection = () => null;
    mgr._writePrimarySelection = () => {};
    mgr.pasteLinux = async () => "xdotool";
    const spies = spyTelemetry(t);

    const outcome = settle(mgr.pasteText(T1));
    await runFor(t, 1000);
    assert.equal((await outcome).ok, true);
    assert.deepEqual(spies.allWindowsCalls(), []);
  });
}
