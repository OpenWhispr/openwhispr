const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseFastPasteStdout,
  buildPasteRecord,
  buildRestoreRecord,
  PASTE_RECORD_KEYS,
  RESTORE_RECORD_KEYS,
} = require("../../src/helpers/windowsPasteTelemetry");

const TRANSCRIPT = "please wire the money to account 12345 today";

const EXPECTED_PASTE_KEYS = [
  "pasteId",
  "method",
  "fallbackFrom",
  "fallbackReason",
  "textLength",
  "writeVerified",
  "writeAttempts",
  "writeMismatchKind",
  "spawnMs",
  "exitCode",
  "stdoutToken",
  "windowClass",
  "keystroke",
  "restoreDelayMs",
  "totalMs",
  "outcome",
  "writeElapsedMs",
  "snapshotPlan",
  "restoreState",
  "queueWaitMs",
];

// --- parseFastPasteStdout -----------------------------------------------------

test("parseFastPasteStdout: a complete PASTE_OK line", () => {
  assert.deepEqual(parseFastPasteStdout("PASTE_OK Chrome_WidgetWin_1 ctrl+v\n"), {
    token: "PASTE_OK",
    windowClass: "Chrome_WidgetWin_1",
    keystroke: "ctrl+v",
  });
});

test("parseFastPasteStdout: the terminal keystroke", () => {
  assert.deepEqual(parseFastPasteStdout("PASTE_OK CASCADIA_HOSTING_WINDOW_CLASS ctrl+shift+v"), {
    token: "PASTE_OK",
    windowClass: "CASCADIA_HOSTING_WINDOW_CLASS",
    keystroke: "ctrl+shift+v",
  });
});

test("parseFastPasteStdout: CRLF output parses like LF", () => {
  assert.deepEqual(parseFastPasteStdout("PASTE_OK Notepad ctrl+v\r\n"), {
    token: "PASTE_OK",
    windowClass: "Notepad",
    keystroke: "ctrl+v",
  });
});

test("parseFastPasteStdout: a class name with spaces keeps everything between token and keystroke", () => {
  // Documented choice: the keystroke is the LAST field, the class is the rest.
  assert.deepEqual(parseFastPasteStdout("PASTE_OK My Window Class ctrl+v"), {
    token: "PASTE_OK",
    windowClass: "My Window Class",
    keystroke: "ctrl+v",
  });
});

test("parseFastPasteStdout: empty and whitespace-only output is empty", () => {
  for (const stdout of ["", "   ", "\r\n\t "]) {
    assert.deepEqual(parseFastPasteStdout(stdout), {
      token: "empty",
      windowClass: null,
      keystroke: null,
    });
  }
});

test("parseFastPasteStdout: non-string input is unknown and never throws", () => {
  for (const stdout of [undefined, null, 42, {}, [], Symbol("x")]) {
    assert.deepEqual(parseFastPasteStdout(stdout), {
      token: "unknown",
      windowClass: null,
      keystroke: null,
    });
  }
});

test("parseFastPasteStdout: garbage is unknown", () => {
  for (const stdout of [
    "garbage",
    "PASTE_OK",
    "PASTE_OK ctrl+v",
    "PASTE_OK Notepad alt+f4",
    "ERROR: SendInput failed",
  ]) {
    assert.deepEqual(parseFastPasteStdout(stdout), {
      token: "unknown",
      windowClass: null,
      keystroke: null,
    });
  }
});

test("parseFastPasteStdout: never reads the foreground exe name", () => {
  const parsed = parseFastPasteStdout("EXE_NAME secret-app.exe\nPASTE_OK Notepad ctrl+v\n");
  assert.equal(parsed.token, "PASTE_OK");
  assert.equal(parsed.windowClass, "Notepad");
  assert.ok(!JSON.stringify(parsed).includes("secret-app"));
});

// --- buildPasteRecord ---------------------------------------------------------

test("PASTE_RECORD_KEYS is the frozen TM-1 MAIN allow-list plus the additive keys", () => {
  assert.deepEqual([...PASTE_RECORD_KEYS], EXPECTED_PASTE_KEYS);
  assert.ok(Object.isFrozen(PASTE_RECORD_KEYS));
});

test("buildPasteRecord: no input yields every key as null", () => {
  for (const input of [undefined, null, 42, "text", []]) {
    const record = buildPasteRecord(input);
    assert.deepEqual(Object.keys(record), EXPECTED_PASTE_KEYS);
    assert.ok(Object.values(record).every((value) => value === null));
  }
});

test("buildPasteRecord: a full valid input is kept as is", () => {
  const input = {
    pasteId: "3f0c7a52-6a2e-4d1b-9a56-0d6a4f1b2c3d",
    method: "nircmd",
    fallbackFrom: "sendinput",
    fallbackReason: "exit_nonzero",
    textLength: 44,
    writeVerified: true,
    writeAttempts: 1,
    writeMismatchKind: "none",
    spawnMs: 35,
    exitCode: 0,
    stdoutToken: "PASTE_OK",
    windowClass: "Chrome_WidgetWin_1",
    keystroke: "ctrl+v",
    restoreDelayMs: 500,
    totalMs: 120,
    outcome: "pasted",
    writeElapsedMs: 3,
    snapshotPlan: "carry_forward",
    restoreState: "armed",
    queueWaitMs: 0,
  };
  const record = buildPasteRecord(input);
  assert.deepEqual(Object.keys(record), EXPECTED_PASTE_KEYS);
  assert.deepEqual(record, input);
});

test("buildPasteRecord: scenario 13 drops text and keeps only textLength", () => {
  const record = buildPasteRecord({ text: TRANSCRIPT, textLength: 12 });
  assert.equal(record.textLength, 12);
  assert.ok(!Object.prototype.hasOwnProperty.call(record, "text"));
  assert.ok(!JSON.stringify(record).includes(TRANSCRIPT));
  assert.ok(!JSON.stringify(record).includes("money"));
});

test("buildPasteRecord: unknown keys are dropped", () => {
  const record = buildPasteRecord({
    transcript: TRANSCRIPT,
    error: `failed: ${TRANSCRIPT}`,
    stderr: "C:\\Users\\someone\\secret",
    exeName: "secret-app.exe",
    method: "sendinput",
  });
  assert.deepEqual(Object.keys(record), EXPECTED_PASTE_KEYS);
  assert.equal(record.method, "sendinput");
  const json = JSON.stringify(record);
  for (const leaked of [TRANSCRIPT, "secret", "someone"]) {
    assert.ok(!json.includes(leaked), `record must not contain ${leaked}`);
  }
});

test("buildPasteRecord: unknown enum values normalize to null", () => {
  const record = buildPasteRecord({
    method: "carrier-pigeon",
    fallbackFrom: TRANSCRIPT,
    fallbackReason: "bored",
    writeMismatchKind: "weird",
    stdoutToken: "PASTE_MAYBE",
    keystroke: "alt+f4",
    outcome: "maybe",
    snapshotPlan: "guess",
    restoreState: "lost",
  });
  for (const key of [
    "method",
    "fallbackFrom",
    "fallbackReason",
    "writeMismatchKind",
    "stdoutToken",
    "keystroke",
    "outcome",
    "snapshotPlan",
    "restoreState",
  ]) {
    assert.equal(record[key], null, key);
  }
});

test("buildPasteRecord: every enum domain value is accepted", () => {
  const domains = {
    method: ["sendinput", "nircmd", "powershell", "skipped"],
    fallbackFrom: ["sendinput", "nircmd", "powershell"],
    fallbackReason: ["exit_nonzero", "spawn_error", "timeout"],
    writeMismatchKind: ["none", "eol_only", "empty", "content", "io_error"],
    stdoutToken: ["PASTE_OK", "empty", "unknown"],
    keystroke: ["ctrl+v", "ctrl+shift+v"],
    outcome: ["pasted", "skipped", "failed"],
    snapshotPlan: ["fresh", "carry_forward", "foreign"],
    restoreState: ["armed", "superseded", "released", "rearmed_carried", "none"],
  };
  for (const [key, values] of Object.entries(domains)) {
    for (const value of values) {
      assert.equal(buildPasteRecord({ [key]: value })[key], value, `${key}=${value}`);
    }
  }
});

test("buildPasteRecord: textLength must be a non-negative integer", () => {
  for (const textLength of [12.5, -1, "12", NaN, Infinity, TRANSCRIPT]) {
    assert.equal(buildPasteRecord({ textLength }).textLength, null, String(textLength));
  }
  assert.equal(buildPasteRecord({ textLength: 0 }).textLength, 0);
});

test("buildPasteRecord: numbers, booleans and strings are type-checked", () => {
  const record = buildPasteRecord({
    pasteId: TRANSCRIPT, // not an id: spaces
    writeVerified: "yes",
    writeAttempts: "3",
    spawnMs: -5,
    exitCode: 1.5,
    windowClass: 42,
    totalMs: Number.NaN,
  });
  for (const key of [
    "pasteId",
    "writeVerified",
    "writeAttempts",
    "spawnMs",
    "exitCode",
    "windowClass",
    "totalMs",
  ]) {
    assert.equal(record[key], null, key);
  }
  assert.equal(buildPasteRecord({ exitCode: -1 }).exitCode, -1, "negative exit codes are real");
  assert.equal(buildPasteRecord({ spawnMs: 12.7 }).spawnMs, 13, "durations are rounded");
});

// --- buildRestoreRecord -------------------------------------------------------

test("RESTORE_RECORD_KEYS is the frozen TM-1 follow-up allow-list", () => {
  assert.deepEqual([...RESTORE_RECORD_KEYS], [
    "pasteId",
    "restoreSkipped",
    "restoreSkipReason",
    "restoreType",
  ]);
  assert.ok(Object.isFrozen(RESTORE_RECORD_KEYS));
});

test("buildRestoreRecord: exact keys with or without input", () => {
  for (const input of [undefined, null, {}]) {
    assert.deepEqual(buildRestoreRecord(input), {
      pasteId: null,
      restoreSkipped: null,
      restoreSkipReason: null,
      restoreType: null,
    });
  }
  assert.deepEqual(
    buildRestoreRecord({
      pasteId: "abc-123",
      restoreSkipped: true,
      restoreSkipReason: "foreign",
      restoreType: "html",
      text: TRANSCRIPT,
      original: { data: TRANSCRIPT },
    }),
    { pasteId: "abc-123", restoreSkipped: true, restoreSkipReason: "foreign", restoreType: "html" }
  );
});

test("buildRestoreRecord: unknown enum values normalize to null", () => {
  assert.deepEqual(
    buildRestoreRecord({ restoreSkipped: "no", restoreSkipReason: "whim", restoreType: "pdf" }),
    { pasteId: null, restoreSkipped: null, restoreSkipReason: null, restoreType: null }
  );
  for (const restoreType of ["text", "html", "image"]) {
    assert.equal(buildRestoreRecord({ restoreType }).restoreType, restoreType);
  }
  for (const restoreSkipReason of ["foreign", "no_original"]) {
    assert.equal(buildRestoreRecord({ restoreSkipReason }).restoreSkipReason, restoreSkipReason);
  }
});
