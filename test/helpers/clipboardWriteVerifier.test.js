const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeForCompare,
  classifyMismatch,
  writeTextVerified,
  shouldRestoreClipboard,
  planClipboardSnapshot,
} = require("../../src/helpers/clipboardWriteVerifier");

// Trailing space is load-bearing: applySmartSpacing append mode deliberately
// appends one, so a verifier that trims would be blind to a truncating clipboard.
const MULTILINE_LF = "Line one.\nLine two, with a comma.\nLine three ends here. ";
const MULTILINE_CRLF = "Line one.\r\nLine two, with a comma.\r\nLine three ends here. ";

const FOREIGN_TEXT = "some other app put this on the clipboard";

/**
 * Deterministic clipboard double with no real timers.
 *
 * `script` is a per-attempt behaviour list. The last entry repeats for any
 * further attempt, so a short script degrades the same way the backoff does.
 */
function fakeClipboard(script) {
  const state = { attempts: 0, stored: null, sleeps: [] };

  const behaviourFor = (index) => script[Math.min(index, script.length - 1)];

  return {
    get attempts() {
      return state.attempts;
    },
    sleeps: state.sleeps,
    write(text) {
      state.attempts += 1;
      const behaviour = behaviourFor(state.attempts - 1);
      if (behaviour === "throw-write") {
        throw new Error("clipboard write failed");
      }
      if (behaviour === "empty") {
        state.stored = "";
        return;
      }
      if (behaviour === "crlf") {
        state.stored = String(text).replace(/\n/g, "\r\n");
        return;
      }
      if (behaviour === "foreign") {
        state.stored = FOREIGN_TEXT;
        return;
      }
      state.stored = text;
    },
    read() {
      const behaviour = behaviourFor(Math.max(state.attempts - 1, 0));
      if (behaviour === "throw-read") {
        throw new Error("clipboard read failed");
      }
      return state.stored;
    },
    sleep(ms) {
      state.sleeps.push(ms);
      return Promise.resolve();
    },
  };
}

const runVerified = (fake, overrides = {}) =>
  writeTextVerified({
    text: MULTILINE_LF,
    write: (t) => fake.write(t),
    read: () => fake.read(),
    sleep: (ms) => fake.sleep(ms),
    ...overrides,
  });

// --- normalizeForCompare ----------------------------------------------------

test("normalizeForCompare: leaves LF text untouched", () => {
  assert.equal(normalizeForCompare(MULTILINE_LF), MULTILINE_LF);
});

test("normalizeForCompare: converts CRLF to LF", () => {
  assert.equal(normalizeForCompare(MULTILINE_CRLF), MULTILINE_LF);
});

test("normalizeForCompare: converts a lone CR to LF", () => {
  assert.equal(normalizeForCompare("a\rb"), "a\nb");
});

test("normalizeForCompare: preserves a trailing space", () => {
  assert.equal(normalizeForCompare("trailing space "), "trailing space ");
});

test("normalizeForCompare: strips trailing NUL characters", () => {
  assert.equal(normalizeForCompare("text\u0000"), "text");
  assert.equal(normalizeForCompare("text\u0000\u0000"), "text");
});

test("normalizeForCompare: maps a non-string to the empty string", () => {
  assert.equal(normalizeForCompare(null), "");
  assert.equal(normalizeForCompare(undefined), "");
  assert.equal(normalizeForCompare(42), "");
});

// --- classifyMismatch -------------------------------------------------------

test("classifyMismatch: identical text is none", () => {
  assert.equal(classifyMismatch(MULTILINE_LF, MULTILINE_LF), "none");
});

test("classifyMismatch: CRLF round-trip is eol_only", () => {
  assert.equal(classifyMismatch(MULTILINE_LF, MULTILINE_CRLF), "eol_only");
});

test("classifyMismatch: empty actual is empty", () => {
  assert.equal(classifyMismatch(MULTILINE_LF, ""), "empty");
});

test("classifyMismatch: unrelated actual is content", () => {
  assert.equal(classifyMismatch(MULTILINE_LF, FOREIGN_TEXT), "content");
});

// --- writeTextVerified ------------------------------------------------------

test("writeTextVerified: happy path verifies on the first attempt", async () => {
  const fake = fakeClipboard(["ok"]);
  const result = await runVerified(fake);

  assert.equal(result.verified, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.mismatchKind, "none");
  assert.deepEqual(fake.sleeps, []);
});

test("writeTextVerified: CRLF read-back verifies without a wasted retry", async () => {
  const fake = fakeClipboard(["crlf"]);
  const result = await runVerified(fake);

  assert.equal(result.verified, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.mismatchKind, "eol_only");
  assert.deepEqual(fake.sleeps, []);
});

test("writeTextVerified: a locked clipboard exhausts the attempts", async () => {
  const fake = fakeClipboard(["empty"]);
  const result = await runVerified(fake);

  assert.equal(result.verified, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.mismatchKind, "empty");
  assert.deepEqual(fake.sleeps, [15, 30]);
});

test("writeTextVerified: a transient lock recovers on the second attempt", async () => {
  const fake = fakeClipboard(["empty", "ok"]);
  const result = await runVerified(fake);

  assert.equal(result.verified, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.mismatchKind, "none");
  assert.deepEqual(fake.sleeps, [15]);
});

test("writeTextVerified: persistent foreign content never verifies", async () => {
  const fake = fakeClipboard(["foreign"]);
  const result = await runVerified(fake);

  assert.equal(result.verified, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.mismatchKind, "content");
});

test("writeTextVerified: transient foreign content recovers", async () => {
  const fake = fakeClipboard(["foreign", "ok"]);
  const result = await runVerified(fake);

  assert.equal(result.verified, true);
  assert.equal(result.attempts, 2);
});

test("writeTextVerified: a throwing write resolves as io_error", async () => {
  const fake = fakeClipboard(["throw-write"]);
  await assert.doesNotReject(async () => {
    const result = await runVerified(fake);
    assert.equal(result.verified, false);
    assert.equal(result.mismatchKind, "io_error");
  });
});

test("writeTextVerified: a throwing read resolves as io_error", async () => {
  const fake = fakeClipboard(["throw-read"]);
  const result = await runVerified(fake);

  assert.equal(result.verified, false);
  assert.equal(result.mismatchKind, "io_error");
});

test("writeTextVerified: missing write/read resolves as io_error", async () => {
  const sleeps = [];
  const result = await writeTextVerified({
    text: MULTILINE_LF,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });

  assert.equal(result.verified, false);
  assert.equal(result.mismatchKind, "io_error");
  assert.equal(typeof result.elapsedMs, "number");
});

test("writeTextVerified: maxAttempts 1 tries once and never sleeps", async () => {
  const fake = fakeClipboard(["empty"]);
  const result = await runVerified(fake, { maxAttempts: 1 });

  assert.equal(result.verified, false);
  assert.equal(result.attempts, 1);
  assert.deepEqual(fake.sleeps, []);
});

// --- shouldRestoreClipboard -------------------------------------------------

test("shouldRestoreClipboard: no expectedText stays unguarded (macOS/Linux)", () => {
  assert.deepEqual(shouldRestoreClipboard({ currentText: FOREIGN_TEXT }), {
    restore: true,
    reason: "unguarded",
  });
});

test("shouldRestoreClipboard: our own text restores", () => {
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: MULTILINE_LF }),
    { restore: true, reason: "ours" }
  );
});

test("shouldRestoreClipboard: a CRLF round-trip is still our text", () => {
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: MULTILINE_CRLF }),
    { restore: true, reason: "ours" }
  );
});

test("shouldRestoreClipboard: foreign content is the only skip", () => {
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: FOREIGN_TEXT }),
    { restore: false, reason: "foreign" }
  );
});

test("shouldRestoreClipboard: a cleared clipboard restores", () => {
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: "" }),
    { restore: true, reason: "cleared" }
  );
});

test("shouldRestoreClipboard: an unreadable clipboard fails open", () => {
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: null }),
    { restore: true, reason: "unknown" }
  );
});

// --- shouldRestoreClipboard: non-text formats --------------------------------

test("shouldRestoreClipboard: an empty read-back with an image on the clipboard is foreign", () => {
  assert.deepEqual(
    shouldRestoreClipboard({
      expectedText: MULTILINE_LF,
      currentText: "",
      currentFormats: ["image/png"],
    }),
    { restore: false, reason: "foreign" }
  );
});

test("shouldRestoreClipboard: an empty read-back with files on the clipboard is foreign", () => {
  assert.deepEqual(
    shouldRestoreClipboard({
      expectedText: MULTILINE_LF,
      currentText: "",
      currentFormats: ["Files", "text/uri-list"],
    }),
    { restore: false, reason: "foreign" }
  );
});

test("shouldRestoreClipboard: an empty read-back with HTML present is foreign", () => {
  assert.deepEqual(
    shouldRestoreClipboard({
      expectedText: MULTILINE_LF,
      currentText: "",
      currentFormats: ["text/html"],
    }),
    { restore: false, reason: "foreign" }
  );
});

test("shouldRestoreClipboard: an empty read-back with only text/plain stays cleared", () => {
  assert.deepEqual(
    shouldRestoreClipboard({
      expectedText: MULTILINE_LF,
      currentText: "",
      currentFormats: ["text/plain"],
    }),
    { restore: true, reason: "cleared" }
  );
});

test("shouldRestoreClipboard: a text/plain format with a charset parameter is still text", () => {
  assert.deepEqual(
    shouldRestoreClipboard({
      expectedText: MULTILINE_LF,
      currentText: "",
      currentFormats: ["text/plain;charset=utf-8"],
    }),
    { restore: true, reason: "cleared" }
  );
});

test("shouldRestoreClipboard: an empty formats array stays cleared (fail open)", () => {
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: "", currentFormats: [] }),
    { restore: true, reason: "cleared" }
  );
});

test("shouldRestoreClipboard: a missing formats array stays cleared (fail open)", () => {
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: "" }),
    { restore: true, reason: "cleared" }
  );
});

test("shouldRestoreClipboard: a non-array formats value stays cleared (fail open)", () => {
  assert.deepEqual(
    shouldRestoreClipboard({
      expectedText: MULTILINE_LF,
      currentText: "",
      currentFormats: "image/png",
    }),
    { restore: true, reason: "cleared" }
  );
  assert.deepEqual(
    shouldRestoreClipboard({ expectedText: MULTILINE_LF, currentText: "", currentFormats: null }),
    { restore: true, reason: "cleared" }
  );
});

test("shouldRestoreClipboard: non-empty foreign text is foreign whatever the formats say", () => {
  for (const currentFormats of [undefined, [], ["text/plain"], ["image/png"]]) {
    assert.deepEqual(
      shouldRestoreClipboard({
        expectedText: MULTILINE_LF,
        currentText: FOREIGN_TEXT,
        currentFormats,
      }),
      { restore: false, reason: "foreign" }
    );
  }
});

test("shouldRestoreClipboard: ours and unguarded ignore currentFormats entirely", () => {
  for (const currentFormats of [undefined, [], ["image/png"], ["text/html"]]) {
    assert.deepEqual(
      shouldRestoreClipboard({
        expectedText: MULTILINE_LF,
        currentText: MULTILINE_CRLF,
        currentFormats,
      }),
      { restore: true, reason: "ours" }
    );
    assert.deepEqual(shouldRestoreClipboard({ currentText: "", currentFormats }), {
      restore: true,
      reason: "unguarded",
    });
  }
});

// --- planClipboardSnapshot --------------------------------------------------

test("planClipboardSnapshot: nothing pending takes a fresh snapshot", () => {
  assert.deepEqual(planClipboardSnapshot({ pendingRestore: null }), {
    reuse: false,
    original: null,
    reason: "fresh",
  });
  assert.deepEqual(planClipboardSnapshot({ pendingRestore: undefined }), {
    reuse: false,
    original: null,
    reason: "fresh",
  });
});

test("planClipboardSnapshot: a pending restore carries its original forward", () => {
  const original = { type: "text", data: "the user's own clipboard" };
  assert.deepEqual(
    planClipboardSnapshot({ pendingRestore: { timeoutId: 7, original, expectedText: "ours" } }),
    { reuse: true, original, reason: "carry_forward" }
  );
});

test("planClipboardSnapshot: the carried original is the same object, not a copy", () => {
  const original = { type: "image", data: { marker: Symbol("native image") } };
  const plan = planClipboardSnapshot({ pendingRestore: { original } });

  assert.equal(plan.original, original);
});

test("planClipboardSnapshot: a pending restore without an original falls back to fresh", () => {
  assert.deepEqual(planClipboardSnapshot({ pendingRestore: { timeoutId: 7, original: null } }), {
    reuse: false,
    original: null,
    reason: "fresh",
  });
  assert.deepEqual(planClipboardSnapshot({ pendingRestore: { timeoutId: 7 } }), {
    reuse: false,
    original: null,
    reason: "fresh",
  });
});

// --- planClipboardSnapshot: carry forward only what is still ours (T1c-A) ---

const CARRIED = { type: "text", data: "the user's own clipboard" };
const carryForward = { reuse: true, original: CARRIED, reason: "carry_forward" };
const foreignPlan = { reuse: false, original: null, reason: "foreign" };

test("planClipboardSnapshot: carries forward while the clipboard still holds our text", () => {
  assert.deepEqual(
    planClipboardSnapshot({
      pendingRestore: { original: CARRIED, expectedText: MULTILINE_LF },
      currentText: MULTILINE_CRLF,
      currentFormats: ["text/plain"],
    }),
    carryForward
  );
});

test("planClipboardSnapshot: carries forward over a cleared clipboard", () => {
  assert.deepEqual(
    planClipboardSnapshot({
      pendingRestore: { original: CARRIED, expectedText: MULTILINE_LF },
      currentText: "",
      currentFormats: [],
    }),
    carryForward
  );
});

test("planClipboardSnapshot: carries forward over an unreadable clipboard (fail open)", () => {
  assert.deepEqual(
    planClipboardSnapshot({
      pendingRestore: { original: CARRIED, expectedText: MULTILINE_LF },
      currentText: null,
      currentFormats: null,
    }),
    carryForward
  );
});

test("planClipboardSnapshot: an unguarded pending restore carries forward", () => {
  assert.deepEqual(
    planClipboardSnapshot({
      pendingRestore: { original: CARRIED },
      currentText: FOREIGN_TEXT,
      currentFormats: ["text/plain"],
    }),
    carryForward
  );
});

test("planClipboardSnapshot: an intervening foreign copy is not carried over", () => {
  assert.deepEqual(
    planClipboardSnapshot({
      pendingRestore: { original: CARRIED, expectedText: MULTILINE_LF },
      currentText: FOREIGN_TEXT,
      currentFormats: ["text/plain"],
    }),
    foreignPlan
  );
});

test("planClipboardSnapshot: an intervening image copy is not carried over", () => {
  assert.deepEqual(
    planClipboardSnapshot({
      pendingRestore: { original: CARRIED, expectedText: MULTILINE_LF },
      currentText: "",
      currentFormats: ["image/png"],
    }),
    foreignPlan
  );
});

test("planClipboardSnapshot: malformed input resolves to fresh and never throws", () => {
  for (const input of [undefined, null, 42, "pending", {}, [], { pendingRestore: 42 }]) {
    assert.deepEqual(
      planClipboardSnapshot(input),
      { reuse: false, original: null, reason: "fresh" },
      `input ${JSON.stringify(input)} should be fresh`
    );
  }
});
