/**
 * Verified clipboard write + restore guard.
 *
 * Deliberately dependency-free: this module requires NOTHING — not `electron`,
 * not `child_process`, not `./debugLogger`. Every I/O primitive is injected by
 * the caller, which keeps the module loadable under plain `node --test` and
 * keeps its logic testable without an Electron runtime.
 */

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = [15, 30];

/**
 * Normalize clipboard text for comparison.
 *
 * Only two transformations are applied, and both are round-trip artifacts of
 * the Windows clipboard rather than real content differences:
 *   - CRLF / lone CR are folded to LF (CF_UNICODETEXT uses CRLF line endings).
 *   - Trailing NUL padding is stripped (CF_UNICODETEXT is NUL-terminated).
 *
 * There is deliberately NO trimming, case folding or whitespace collapsing:
 * `applySmartSpacing` append mode intentionally emits a trailing space, so a
 * trimming verifier would be blind to a clipboard that truncates our text.
 *
 * @param {unknown} value
 * @returns {string}
 */
function normalizeForCompare(value) {
  if (typeof value !== "string") {
    return "";
  }
  return value.replace(/\r\n?/g, "\n").replace(/\u0000+$/, "");
}

/**
 * Classify how a clipboard read-back differs from what we wrote.
 *
 * First match wins. This never returns "io_error": that kind is assigned only
 * by `writeTextVerified` when an injected primitive throws or is missing.
 *
 * @param {unknown} expected
 * @param {unknown} actual
 * @returns {"none"|"eol_only"|"empty"|"content"}
 */
function classifyMismatch(expected, actual) {
  if (expected === actual) {
    return "none";
  }
  const normalizedExpected = normalizeForCompare(expected);
  const normalizedActual = normalizeForCompare(actual);
  if (normalizedExpected === normalizedActual) {
    return "eol_only";
  }
  if (normalizedActual === "") {
    return "empty";
  }
  return "content";
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffFor(backoffMs, attemptIndex) {
  if (!Array.isArray(backoffMs) || backoffMs.length === 0) {
    return 0;
  }
  const value = backoffMs[attemptIndex];
  return value === undefined ? backoffMs[backoffMs.length - 1] : value;
}

/**
 * Write text to the clipboard and verify it landed, retrying a bounded number
 * of times on a contended or locked clipboard.
 *
 * Always resolves, never rejects: callers are on the dictation hot path and a
 * clipboard failure must degrade, not throw. Error messages are deliberately
 * kept out of the result so the shape stays fixed, loggable and PII-free.
 *
 * @param {object} options
 * @param {string} options.text Text to write.
 * @param {(text: string) => unknown} options.write Clipboard write primitive.
 * @param {() => unknown} options.read Clipboard read primitive.
 * @param {(ms: number) => Promise<void>} [options.sleep] Backoff primitive.
 * @param {number} [options.maxAttempts]
 * @param {number[]} [options.backoffMs]
 * @returns {Promise<{verified: boolean, attempts: number, mismatchKind: string, elapsedMs: number}>}
 */
async function writeTextVerified({
  text,
  write,
  read,
  sleep,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  backoffMs = DEFAULT_BACKOFF_MS,
} = {}) {
  const startedAt = Date.now();
  const attemptLimit = Number.isFinite(maxAttempts) && maxAttempts > 0 ? maxAttempts : 1;
  const doSleep = typeof sleep === "function" ? sleep : defaultSleep;

  let attempts = 0;
  let mismatchKind = "io_error";

  for (let index = 0; index < attemptLimit; index += 1) {
    if (index > 0) {
      try {
        await doSleep(backoffFor(backoffMs, index - 1));
      } catch (_error) {
        // A failing backoff must not abort the retry loop.
      }
    }

    attempts += 1;

    if (typeof write !== "function" || typeof read !== "function") {
      mismatchKind = "io_error";
      continue;
    }

    try {
      await write(text);
      const actual = await read();
      mismatchKind = classifyMismatch(text, actual);
    } catch (_error) {
      mismatchKind = "io_error";
    }

    // An end-of-line-only difference is a faithful round-trip, not a failure:
    // retrying it would only waste the backoff budget.
    if (mismatchKind === "none" || mismatchKind === "eol_only") {
      return {
        verified: true,
        attempts,
        mismatchKind,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  return {
    verified: false,
    attempts,
    mismatchKind,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Clipboard formats that a plain-text read-back fully accounts for.
 *
 * `text/html` is deliberately NOT in this set. When `readText()` comes back
 * empty but HTML is on the clipboard, the HTML is not ours — our own write is
 * plain text, so an empty text read with HTML present means a third party (a
 * browser, Word, a clipboard manager) owns the clipboard now. Restoring over
 * it would destroy exactly the content this guard exists to protect.
 */
const PLAIN_TEXT_FORMATS = ["text/plain"];

/**
 * True only on positive evidence that the clipboard carries content a plain
 * text read-back cannot see (an image, files, HTML, …).
 *
 * Deliberately fail-open: a missing, empty or non-array format list, and any
 * non-string entry inside it, is absence of evidence, never evidence of
 * foreign content.
 *
 * @param {unknown} formats
 * @returns {boolean}
 */
function hasNonTextFormat(formats) {
  if (!Array.isArray(formats) || formats.length === 0) {
    return false;
  }
  return formats.some((format) => {
    if (typeof format !== "string") {
      return false;
    }
    // Electron reports bare media types, but a `text/plain;charset=utf-8`
    // variant must not read as a foreign format.
    const mediaType = format.split(";")[0].trim().toLowerCase();
    if (mediaType === "") {
      return false;
    }
    return !PLAIN_TEXT_FORMATS.includes(mediaType);
  });
}

/**
 * Decide whether the pre-paste clipboard snapshot may be restored.
 *
 * The guard removes a restore ONLY on positive evidence that a third party
 * owns the clipboard now. Every other outcome — including an unreadable
 * clipboard — fails open and restores, so non-Windows callers that pass no
 * `expectedText` keep today's unconditional behaviour.
 *
 * @param {object} options
 * @param {string} [options.expectedText] What we wrote before pasting.
 * @param {unknown} [options.currentText] What the clipboard holds now.
 * @param {unknown} [options.currentFormats] `clipboard.availableFormats()` now.
 * @returns {{restore: boolean, reason: "unguarded"|"ours"|"cleared"|"foreign"|"unknown"}}
 */
function shouldRestoreClipboard({ expectedText, currentText, currentFormats } = {}) {
  if (typeof expectedText !== "string") {
    return { restore: true, reason: "unguarded" };
  }
  if (typeof currentText !== "string") {
    return { restore: true, reason: "unknown" };
  }
  const normalizedCurrent = normalizeForCompare(currentText);
  if (normalizedCurrent === normalizeForCompare(expectedText)) {
    return { restore: true, reason: "ours" };
  }
  if (normalizedCurrent === "") {
    // An empty text read-back is normally our own text being cleared, which is
    // safe to restore over. It is NOT safe when a non-text payload is present:
    // that payload is third-party content `readText()` simply cannot see.
    if (hasNonTextFormat(currentFormats)) {
      return { restore: false, reason: "foreign" };
    }
    return { restore: true, reason: "cleared" };
  }
  return { restore: false, reason: "foreign" };
}

/**
 * Decide which clipboard snapshot a starting paste should treat as "the
 * user's original".
 *
 * Two dictations inside one restore window used to lose the user's clipboard
 * permanently: the second paste snapshotted while the first restore was still
 * pending, so its "original" was the FIRST transcript, and that transcript was
 * later written back as if it were the user's content. Carrying the pending
 * snapshot forward keeps the real pre-dictation clipboard across the whole
 * chain of overlapping pastes.
 *
 * Carrying forward is NOT correct when a third party (usually the user) put
 * something on the clipboard inside the restore window: the pending restore
 * would have seen that content, called it `foreign` and left it alone, so the
 * next paste must snapshot it fresh and give THAT back, not the older original.
 * The snapshot is therefore carried forward exactly when the pending restore
 * itself would still have restored (`ours`, `cleared`, `unknown`,
 * `unguarded`), judged by the same `shouldRestoreClipboard` guard.
 *
 * Total by construction — any malformed input resolves to a fresh snapshot,
 * because taking a redundant snapshot is harmless while throwing here would
 * abort a paste.
 *
 * @param {unknown} options `{ pendingRestore, currentText, currentFormats }`
 * @returns {{reuse: boolean, original: unknown, reason: "fresh"|"carry_forward"|"foreign"}}
 */
function planClipboardSnapshot(options) {
  const fresh = { reuse: false, original: null, reason: "fresh" };

  if (!options || typeof options !== "object") {
    return fresh;
  }
  const pendingRestore = options.pendingRestore;
  if (!pendingRestore || typeof pendingRestore !== "object") {
    return fresh;
  }
  const original = pendingRestore.original;
  if (original === null || original === undefined) {
    return fresh;
  }
  const { restore } = shouldRestoreClipboard({
    expectedText: pendingRestore.expectedText,
    currentText: options.currentText,
    currentFormats: options.currentFormats,
  });
  if (!restore) {
    return { reuse: false, original: null, reason: "foreign" };
  }
  return { reuse: true, original, reason: "carry_forward" };
}

module.exports = {
  normalizeForCompare,
  classifyMismatch,
  writeTextVerified,
  shouldRestoreClipboard,
  planClipboardSnapshot,
};
