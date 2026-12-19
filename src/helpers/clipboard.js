const { clipboard, systemPreferences } = require("electron");
const { spawn, spawnSync } = require("child_process");
const { randomUUID } = require("crypto");
const { killProcess } = require("../utils/process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const debugLogger = require("./debugLogger");
const { getUserTempDir } = require("./safeTempDir");
const { PRIVACY_SETTINGS_URL, usesAppControlPicker } = require("./macAppControl");
const { queryPostEventAccess } = require("./settingsWindowState");

const CACHE_TTL_MS = 30000;

// isTrustedAccessibilityClient() is a cheap synchronous syscall (the macOS 27.3
// input-posting check behind it spawns a short-lived helper), so the cache only
// exists to debounce the dialog shown on denial.
const ACCESSIBILITY_CHECK_TTL_MS = 5000;

function pasteCancelledError() {
  return Object.assign(new Error("Paste cancelled"), { code: "PASTE_CANCELLED" });
}

const PASTE_DELAYS = {
  darwin: 120,
  win32_fast: 10,
  win32_pwsh: 40,
  linux: 50,
};

// How long a Linux paste or copy waits for the user to let go of held modifiers
// before giving up and leaving the text on the clipboard. Covers someone still
// resting on the rest of a push-to-talk chord; a key held on purpose past this
// surfaces as an unpasted transcript instead of an indefinite wait.
const MODIFIER_RELEASE_WAIT_MS = 1500;

// How long the macOS fast-paste binary keeps the transcript as a pasteboard
// promise, waiting for the target to read it (`--await-read` in
// resources/macos-fast-paste.swift), on top of the time its own work may take.
const PASTE_READ_BUDGET_MS = 3000;
const FAST_PASTE_TIMEOUT_MS = 3000;

// Tags the fast-paste binary's transcript item; keep in sync with
// pasteSessionType in resources/macos-fast-paste.swift.
const PASTE_SESSION_TYPE = "com.localwhispr.paste-session";
const PASTE_POSTED = /^PASTE_POSTED( typed)?$/m;
const PASTE_READ_VERDICT = /^PASTE_(?:READ \d+|NOT_READ|REPLACED|TYPED)$/m;

const RESTORE_DELAYS = {
  // macOS restores just after the target reads the transcript, but never sooner
  // than `darwin` after ⌘V, so an early reader (a clipboard manager ignoring the
  // transient marker) can't trigger a restore before the target pastes.
  darwin_after_read: 50,
  darwin: 450,
  win32_pwsh: 500,
  linux: 800,
  linux_kde_wayland: 1200,
};

// VS Code can expose its class on Wayland without an X11 PID. In that case
// the process-based Electron check cannot recognize its integrated terminal.
// Match complete identities so unrelated apps containing "code" are unaffected.
const LINUX_VSCODE_CLASSES = new Set([
  "code",
  "code-insiders",
  "code - insiders",
  "code-oss",
  "code - oss",
  "com.microsoft.vscode",
]);

// Window classes that identify terminal emulators, which expect
// Ctrl+Shift+V/C instead of Ctrl+V/C. Mirrors terminal_classes in
// resources/linux-fast-paste.c — keep the two lists in sync.
const LINUX_TERMINAL_CLASSES = [
  "konsole",
  "gnome-terminal",
  "terminal",
  "kitty",
  "alacritty",
  "terminator",
  "xterm",
  "urxvt",
  "rxvt",
  "tilix",
  "terminology",
  "wezterm",
  "foot",
  "st",
  "yakuake",
  "ghostty",
  "guake",
  "tilda",
  "hyper",
  "tabby",
  "sakura",
  "warp",
  "termius",
  "waveterm",
  "ptyxis",
  "kgx",
  "org.gnome.console",
  "cosmicterm",
  "xst",
  "stterm",
];

// macOS reports localized app names rather than window classes, and iTerm2 has
// no entry above because it has no Linux window class. Matching it on Linux too
// is harmless — no such window class exists there.
const TERMINAL_SIGNATURES = [...LINUX_TERMINAL_CLASSES, "iterm"];

// Omarchy gives terminal-launched apps their own IDs instead of the emulator's
// class. Keep these prefixes in sync with resources/linux-fast-paste.c.
const OMARCHY_TERMINAL_PREFIXES = ["org.omarchy.", "tui."];

function isOmarchyTerminalSignature(signature) {
  const normalized = String(signature || "").toLowerCase();
  return OMARCHY_TERMINAL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function writeClipboardInRenderer(webContents, text) {
  if (!webContents || !webContents.executeJavaScript) {
    return Promise.reject(new Error("Invalid webContents for clipboard write"));
  }
  const escaped = JSON.stringify(text);
  return webContents.executeJavaScript(`navigator.clipboard.writeText(${escaped})`);
}
class ClipboardManager {
  constructor() {
    this.accessibilityCache = { value: null, expiresAt: 0 };
    this.postEventAccess = null;
    this.commandAvailabilityCache = new Map();
    this.fastPastePath = null;
    this.fastPasteChecked = false;
    this.pasteQueue = Promise.resolve();
  }

  // Accepts a Linux window class or a macOS app name. A short name like "st" would
  // match inside unrelated names ("com.system76.CosmicEdit"), so it must be a whole word.
  isTerminalSignature(signature) {
    if (!signature) return false;
    if (isOmarchyTerminalSignature(signature)) return true;
    const normalized = String(signature).toLowerCase();
    const words = normalized.split(/[^a-z0-9]+/);
    return TERMINAL_SIGNATURES.some((term) =>
      term.length > 2 ? normalized.includes(term) : words.includes(term)
    );
  }

  _writeClipboardTextAll(text) {
    clipboard.writeText(text);
  }

  _readClipboardTextAll() {
    const texts = [];
    try {
      texts.push(clipboard.readText());
    } catch {}
    return [...new Set(texts.filter((text) => typeof text === "string"))];
  }

  _resolveNativeBinary(binaryName, platform, cacheKeyChecked, cacheKeyPath) {
    if (this[cacheKeyChecked]) {
      return this[cacheKeyPath];
    }
    this[cacheKeyChecked] = true;

    if (process.platform !== platform) {
      return null;
    }

    const candidates = new Set([
      path.join(__dirname, "..", "..", "resources", "bin", binaryName),
      path.join(__dirname, "..", "..", "resources", binaryName),
    ]);

    if (process.resourcesPath) {
      [
        path.join(process.resourcesPath, binaryName),
        path.join(process.resourcesPath, "bin", binaryName),
        path.join(process.resourcesPath, "resources", binaryName),
        path.join(process.resourcesPath, "resources", "bin", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", "bin", binaryName),
      ].forEach((candidate) => candidates.add(candidate));
    }

    for (const candidate of candidates) {
      try {
        const stats = fs.statSync(candidate);
        if (stats.isFile()) {
          try {
            fs.accessSync(candidate, fs.constants.X_OK);
          } catch {
            fs.chmodSync(candidate, 0o755);
          }
          this[cacheKeyPath] = candidate;
          return candidate;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  resolveFastPasteBinary() {
    return this._resolveNativeBinary(
      "macos-fast-paste",
      "darwin",
      "fastPasteChecked",
      "fastPastePath"
    );
  }

  _saveClipboard() {
    const formats = clipboard.availableFormats();
    const data = {};

    const text = clipboard.readText();
    if (text) data.text = text;

    if (formats.includes("text/html")) {
      const html = clipboard.readHTML();
      if (html) data.html = html;
    }

    if (formats.includes("text/rtf") || formats.includes("public.rtf")) {
      const rtf = clipboard.readRTF();
      if (rtf) data.rtf = rtf;
    }

    if (formats.some((f) => f.startsWith("image/"))) {
      const image = clipboard.readImage();
      if (image && !image.isEmpty()) data.image = image;
    }

    const keys = Object.keys(data);
    if (keys.length === 1 && keys[0] === "image") {
      return { type: "image", data: data.image };
    }
    if (keys.length === 1 && keys[0] === "text") {
      return { type: "text", data: data.text };
    }
    if (keys.length > 0) return { type: "formats", data };

    return { type: "text", data: text };
  }

  _restoreClipboard(original) {
    if (!original) return;
    if (original.type === "formats") {
      clipboard.write(original.data);
    } else if (original.type === "image") {
      clipboard.writeImage(original.data);
    } else {
      clipboard.writeText(original.data);
    }
    this.safeLog("🔄 Clipboard restored");
  }

  async _restoreClipboardAfterDelay(
    original,
    { delayMs, expectedText, expectedSession, restore } = {}
  ) {
    if (!original) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));

    const holdsSession =
      typeof expectedSession === "string" && this._holdsPasteSession(expectedSession);
    // An app that rewrote the transcript (a format stripper) drops the session tag,
    // so the text check still applies.
    if (!holdsSession && typeof expectedText === "string") {
      let currentText = null;
      try {
        currentText = clipboard.readText();
      } catch {}

      if (currentText !== expectedText) {
        debugLogger.debug(
          "Skipping clipboard restore because clipboard changed",
          {
            expectedLength: expectedText.length,
            currentLength: typeof currentText === "string" ? currentText.length : null,
          },
          "clipboard"
        );
        return;
      }
    }

    if (restore) {
      restore();
      return;
    }

    this._restoreClipboard(original);
  }

  // Reading the tag never requests the transcript itself, which would count as the
  // target's read, and it still holds when the binary died before handing it over.
  _holdsPasteSession(session) {
    try {
      return clipboard.readBuffer(PASTE_SESSION_TYPE).toString("utf8") === session;
    } catch {
      return false;
    }
  }

  safeLog(...args) {
    if (process.env.NODE_ENV === "development") {
      try {
        console.log(...args);
      } catch (error) {
        // Silently ignore EPIPE errors in logging
        if (error.code !== "EPIPE") {
          process.stderr.write(`Log error: ${error.message}\n`);
        }
      }
    }
  }

  commandExists(cmd) {
    const now = Date.now();
    const cached = this.commandAvailabilityCache.get(cmd);
    if (cached && now < cached.expiresAt) {
      return cached.exists;
    }
    try {
      const res = spawnSync("sh", ["-c", `command -v ${cmd}`], {
        stdio: "ignore",
      });
      const exists = res.status === 0;
      this.commandAvailabilityCache.set(cmd, {
        exists,
        expiresAt: now + CACHE_TTL_MS,
      });
      return exists;
    } catch {
      this.commandAvailabilityCache.set(cmd, {
        exists: false,
        expiresAt: now + CACHE_TTL_MS,
      });
      return false;
    }
  }

  async pasteText(text, options = {}) {
    return this._runClipboardOperation(
      () => this._pasteText(text, options),
      (result) => result?.restoreComplete
    );
  }

  async runClipboardOperation(operation) {
    return this._runClipboardOperation(operation);
  }

  async _runClipboardOperation(operation, completionForResult = null) {
    const previousPaste = this.pasteQueue.catch(() => {});
    let markRestoreComplete;
    const restoreGate = new Promise((resolve) => {
      markRestoreComplete = resolve;
    });

    this.pasteQueue = previousPaste.then(() => restoreGate).catch(() => {});
    await previousPaste;

    try {
      const result = await operation();
      const completion = completionForResult ? completionForResult(result) : null;
      Promise.resolve(completion).then(markRestoreComplete, markRestoreComplete);
      return result;
    } catch (error) {
      markRestoreComplete();
      throw error;
    }
  }

  async _validatePasteTarget(options) {
    if (options.isCancelled?.()) throw pasteCancelledError();
    if (options.validateTarget && !(await options.validateTarget())) {
      if (options.isCancelled?.()) throw pasteCancelledError();
      throw Object.assign(new Error("Paste target changed"), { code: "PASTE_TARGET_CHANGED" });
    }
    if (options.isCancelled?.()) throw pasteCancelledError();
  }

  async _pasteText(text, options = {}) {
    const startTime = Date.now();
    const platform = process.platform;
    let method = "unknown";
    const webContents = options.webContents;
    const allowClipboardFallback = options.allowClipboardFallback === true;
    let originalClipboard = null;
    let originalPrimary = null;

    try {
      if (options.isCancelled?.()) throw pasteCancelledError();
      const shouldRestore = options.restoreClipboard !== false;
      originalClipboard = shouldRestore ? this._saveClipboard() : null;
      originalPrimary = null;
      if (shouldRestore) {
        this.safeLog("💾 Saved original clipboard:", originalClipboard.type);
      }

      // A restored macOS paste hands the transcript to the fast-paste binary, which
      // puts it on the pasteboard as a transient, this-Mac-only promise; a plain write
      // here would let clipboard managers and Universal Clipboard pick it up.
      const fastPasteHoldsTranscript = shouldRestore && !!this.resolveFastPasteBinary();

      // Apps paste the clipboard; terminals given Shift+Insert (niri always sends it)
      // paste the primary selection.
      const waylandWrites = { clipboard: false, primary: false };
      if (!fastPasteHoldsTranscript) {
        clipboard.writeText(text);
      }
      this.safeLog("📋 Text copied to clipboard:", text.substring(0, 50) + "...");

      let pasteResult = { restoreComplete: Promise.resolve() };

      {
        method = this.resolveFastPasteBinary() ? "cgevent" : "applescript";
        this.safeLog("🔍 Checking accessibility permissions for paste operation...");
        const hasPermissions = await this.checkAccessibilityPermissions(
          allowClipboardFallback || options.silentAccessibilityCheck === true
        );
        if (options.isCancelled?.()) throw pasteCancelledError();

        if (!hasPermissions) {
          if (fastPasteHoldsTranscript) clipboard.writeText(text);
          this.safeLog("⚠️ No accessibility permissions - text copied to clipboard only");
          if (allowClipboardFallback) {
            this.safeLog("✅ Clipboard fallback used (manual paste required)");
            return {
              restoreComplete: Promise.resolve(),
              pasted: false,
              reason: "accessibility-missing",
            };
          }
          const errorMsg =
            "Accessibility permissions required for automatic pasting. Text has been copied to clipboard - please paste manually with Cmd+V.";
          throw Object.assign(new Error(errorMsg), {
            code: "ACCESSIBILITY_PERMISSION_REQUIRED",
            clipboardCopied: true,
          });
        }

        this.safeLog("✅ Permissions granted, attempting to paste...");
        try {
          pasteResult = await this.pasteMacOS(originalClipboard, {
            ...options,
            expectedClipboardText: text,
          });
          method = pasteResult?.method || method;
        } catch (firstError) {
          if (firstError?.code === "PASTE_TARGET_CHANGED") throw firstError;
          if (firstError?.code === "PASTE_CANCELLED" || options.isCancelled?.()) {
            throw pasteCancelledError();
          }
          if (firstError?.pasteMayHavePosted) throw firstError;
          this.safeLog("⚠️ First paste attempt failed, retrying...", firstError?.message);
          clipboard.writeText(text);
          await new Promise((r) => setTimeout(r, 200));
          pasteResult = await this.pasteMacOS(originalClipboard, {
            ...options,
            expectedClipboardText: text,
          });
          method = pasteResult?.method || method;
        }
      }

      this.safeLog("✅ Paste operation complete", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        textLength: text.length,
      });
      return pasteResult || { restoreComplete: Promise.resolve() };
    } catch (error) {
      if (
        error?.code === "PASTE_TARGET_CHANGED" ||
        error?.code === "PASTE_CANCELLED" ||
        options.isCancelled?.()
      ) {
        const restoreComplete = (async () => {
          await this._restoreClipboardAfterDelay(originalClipboard, {
            delayMs: 0,
            expectedText: text,
            restore: () => {
              this._restoreClipboard(originalClipboard);
            },
          });
        })();
        return {
          pasted: false,
          reason: error?.code === "PASTE_TARGET_CHANGED" ? "target-changed" : "cancelled",
          restoreComplete,
        };
      }
      this.safeLog("❌ Paste operation failed", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }
  }

  async pasteMacOS(originalClipboard, options = {}) {
    const fastPasteBinary = this.resolveFastPasteBinary();
    const useFastPaste = !!fastPasteBinary;
    const pasteDelay = options.fromStreaming ? (useFastPaste ? 15 : 50) : PASTE_DELAYS.darwin;
    const text = options.expectedClipboardText;
    // Only a restore needs to know when the target read the transcript.
    const session =
      useFastPaste && originalClipboard != null && typeof text === "string" ? randomUUID() : null;

    return new Promise((resolve, reject) => {
      setTimeout(async () => {
        try {
          if (options.validateTarget) await this._validatePasteTarget(options);
          if (options.isCancelled?.()) throw pasteCancelledError();
        } catch (error) {
          return reject(error);
        }
        const pasteProcess = useFastPaste
          ? spawn(
              fastPasteBinary,
              session ? ["--await-read", String(PASTE_READ_BUDGET_MS), "--session", session] : []
            )
          : spawn("osascript", [
              "-e",
              'tell application "System Events" to key code 9 using command down',
            ]);

        let output = "";
        let errorOutput = "";
        let hasTimedOut = false;
        // Set once the binary reports the transcript going out (⌘V posted, or typing
        // begun). From then on it is never retried or handed to osascript, either of
        // which would paste it twice.
        let settleRead = null;
        // Before that, a failed binary leaves the transcript for the fallback or the user.
        const keepTranscript = () => {
          if (session && !options.isCancelled?.()) clipboard.writeText(text);
        };

        if (session) {
          // An older binary exits without reading the transcript.
          pasteProcess.stdin.on("error", () => {});
          pasteProcess.stdin.end(text);
        }

        pasteProcess.stdout.on("data", (data) => {
          output += data.toString();
          const posted = !settleRead && PASTE_POSTED.exec(output);
          if (!posted) return;
          const method = posted[1] ? "typed" : "cgevent";
          const read = new Promise((resolveRead) => {
            settleRead = resolveRead;
          });
          resolve({
            method,
            restoreComplete: read.then((verdict) => {
              debugLogger.debug(
                "Fast paste finished",
                { method, verdict: verdict ?? "none" },
                "clipboard"
              );
              return session
                ? this._restoreAfterPasteRead(
                    originalClipboard,
                    { session, expectedText: text },
                    verdict
                  )
                : undefined;
            }),
          });
        });

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();

          if (settleRead) {
            settleRead(code === 0 ? (output.match(PASTE_READ_VERDICT)?.[0] ?? null) : null);
            return;
          }

          if (code !== 0 && options.isCancelled?.()) return reject(pasteCancelledError());

          if (code === 0) {
            this.safeLog(`Text pasted successfully via ${useFastPaste ? "CGEvent" : "osascript"}`);
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: RESTORE_DELAYS.darwin,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
          } else if (useFastPaste && code === 3) {
            keepTranscript();
            this.safeLog("CGEvent paste could not resolve the active keyboard layout", {
              stderr: errorOutput.trim(),
            });
            reject(
              new Error(
                "Paste could not resolve the active keyboard layout. Text is copied to clipboard - please paste manually with Cmd+V."
              )
            );
          } else if (useFastPaste && this.canPasteWithOsascript()) {
            this.safeLog(
              code === 2
                ? "CGEvent binary lacks permission to post input, falling back to osascript"
                : `CGEvent paste failed (code ${code}), falling back to osascript`,
              { stderr: errorOutput.trim() }
            );
            keepTranscript();
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard, options).then(resolve).catch(reject);
          } else {
            if (useFastPaste) keepTranscript();
            this.accessibilityCache = { value: null, expiresAt: 0 };
            const stderr = errorOutput.trim();
            const errorMsg = `Paste failed (code ${code}${stderr ? `: ${stderr}` : ""}). Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();

          if (settleRead) {
            settleRead(null);
            return;
          }
          if (options.isCancelled?.()) return reject(pasteCancelledError());
          if (useFastPaste && this.canPasteWithOsascript()) {
            keepTranscript();
            this.safeLog("CGEvent paste error, falling back to osascript");
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard, options).then(resolve).catch(reject);
          } else {
            if (useFastPaste) keepTranscript();
            const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        const timeoutId = setTimeout(
          () => {
            hasTimedOut = true;
            killProcess(pasteProcess, "SIGKILL");
            pasteProcess.removeAllListeners();
            if (settleRead) {
              settleRead(null);
              return;
            }
            keepTranscript();
            const errorMsg =
              "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V.";
            // PASTE_POSTED may be waiting unread in the pipe, so retrying could paste twice.
            reject(Object.assign(new Error(errorMsg), { pasteMayHavePosted: useFastPaste }));
          },
          session ? PASTE_READ_BUDGET_MS + FAST_PASTE_TIMEOUT_MS : FAST_PASTE_TIMEOUT_MS
        );
      }, pasteDelay);
    });
  }

  // `PASTE_READ <ms>`: shortly after the read, but no sooner than the plain delay after
  // ⌘V. Nothing read in the budget, or replaced: at once. No verdict: the plain delay.
  // Typed (a Chromium browser): the pasteboard never left the user's clipboard.
  _restoreAfterPasteRead(originalClipboard, { session, expectedText }, verdict) {
    if (verdict === "PASTE_TYPED") return Promise.resolve();
    const readMs = /^PASTE_READ (\d+)$/.exec(verdict ?? "")?.[1];
    let delayMs = RESTORE_DELAYS.darwin;
    if (readMs != null) {
      delayMs = Math.max(RESTORE_DELAYS.darwin_after_read, RESTORE_DELAYS.darwin - Number(readMs));
    } else if (verdict) {
      delayMs = 0;
    }
    debugLogger.debug("Clipboard restore scheduled", { restoreDelayMs: delayMs }, "clipboard");
    return this._restoreClipboardAfterDelay(originalClipboard, {
      delayMs,
      expectedSession: session,
      expectedText,
    });
  }

  async pasteMacOSWithOsascript(originalClipboard, options = {}) {
    if (options.validateTarget) await this._validatePasteTarget(options);
    if (options.isCancelled?.()) throw pasteCancelledError();
    return new Promise((resolve, reject) => {
      const pasteProcess = spawn("osascript", [
        "-e",
        'tell application "System Events" to key code 9 using command down',
      ]);

      let hasTimedOut = false;

      pasteProcess.on("close", (code) => {
        if (hasTimedOut) return;
        clearTimeout(timeoutId);
        pasteProcess.removeAllListeners();

        if (code === 0) {
          this.safeLog("Text pasted successfully via osascript fallback");
          if (originalClipboard != null) {
            resolve({
              restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                delayMs: RESTORE_DELAYS.darwin,
                expectedText: options.expectedClipboardText,
              }),
            });
          } else {
            resolve({ restoreComplete: Promise.resolve() });
          }
        } else {
          this.accessibilityCache = { value: null, expiresAt: 0 };
          const errorMsg = `Paste failed (code ${code}). Text is copied to clipboard - please paste manually with Cmd+V.`;
          reject(new Error(errorMsg));
        }
      });

      pasteProcess.on("error", (error) => {
        if (hasTimedOut) return;
        clearTimeout(timeoutId);
        pasteProcess.removeAllListeners();
        const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
        reject(new Error(errorMsg));
      });

      const timeoutId = setTimeout(() => {
        hasTimedOut = true;
        killProcess(pasteProcess, "SIGKILL");
        pasteProcess.removeAllListeners();
        reject(
          new Error(
            "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V."
          )
        );
      }, 3000);
    });
  }

  requestPostEventAccess() {
    return queryPostEventAccess(true);
  }

  async hasPostEventAccess() {
    let access = await queryPostEventAccess(false);
    // The first spawn after launch is the slow one and has no earlier verdict
    // to fall back on, so it gets a second try before reading as "not granted".
    if (access === null && this.postEventAccess === null) {
      access = await queryPostEventAccess(false);
    }
    // A helper that could not answer keeps the last known verdict, so a slow
    // spawn does not turn a granted paste into a clipboard-only one.
    if (access !== null) this.postEventAccess = access;
    return this.postEventAccess === true;
  }

  // System Events keystrokes need assistive access; on macOS 27.3 a grant made
  // through the app picker covers input posting only.
  canPasteWithOsascript() {
    return !usesAppControlPicker() || systemPreferences.isTrustedAccessibilityClient(false);
  }

  async checkAccessibilityPermissions(silent = false) {
    if (!silent) {
      const now = Date.now();
      if (now < this.accessibilityCache.expiresAt && this.accessibilityCache.value !== null) {
        return this.accessibilityCache.value;
      }
    }

    const allowed =
      systemPreferences.isTrustedAccessibilityClient(false) ||
      (usesAppControlPicker() && (await this.hasPostEventAccess()));

    if (!silent) {
      this.accessibilityCache = {
        value: allowed,
        expiresAt: Date.now() + ACCESSIBILITY_CHECK_TTL_MS,
      };

      if (!allowed) {
        this.showAccessibilityDialog("not allowed assistive access");
      }
    }

    return allowed;
  }

  showAccessibilityDialog(testError) {
    const isStuckPermission =
      testError.includes("not allowed assistive access") ||
      testError.includes("(-1719)") ||
      testError.includes("(-25006)");

    let dialogMessage;
    if (usesAppControlPicker()) {
      dialogMessage = `To enable automatic pasting, select OpenWhispr in Privacy & Security → System & App Protection Override. Without permission, you can paste the copied text with Command-V.

Would you like to open System Settings now?`;
    } else if (isStuckPermission) {
      dialogMessage = `🔒 OpenWhispr needs Accessibility permissions, but it looks like you may have OLD PERMISSIONS from a previous version.

❗ COMMON ISSUE: If you've rebuilt/reinstalled OpenWhispr, the old permissions may be "stuck" and preventing new ones.

🔧 To fix this:
1. Open System Settings → Privacy & Security → Accessibility
2. Look for ANY old "OpenWhispr" entries and REMOVE them (click the - button)
3. Also remove any entries that say "Electron" or have unclear names
4. Click the + button and manually add the NEW OpenWhispr app
5. Make sure the checkbox is enabled
6. Restart OpenWhispr

⚠️ This is especially common during development when rebuilding the app.

📝 Without this permission, text will only copy to clipboard (no automatic pasting).

Would you like to open System Settings now?`;
    } else {
      dialogMessage = `🔒 OpenWhispr needs Accessibility permissions to paste text into other applications.

📋 Current status: Clipboard copy works, but pasting (Cmd+V simulation) fails.

🔧 To fix this:
1. Open System Settings (or System Preferences on older macOS)
2. Go to Privacy & Security → Accessibility
3. Click the lock icon and enter your password
4. Add OpenWhispr to the list and check the box
5. Restart OpenWhispr

⚠️ Without this permission, dictated text will only be copied to clipboard but won't paste automatically.

💡 In production builds, this permission is required for full functionality.

Would you like to open System Settings now?`;
    }

    const permissionDialog = spawn("osascript", [
      "-e",
      `display dialog "${dialogMessage}" buttons {"Cancel", "Open System Settings"} default button "Open System Settings"`,
    ]);

    permissionDialog.on("close", (dialogCode) => {
      if (dialogCode === 0) {
        this.openSystemSettings();
      }
    });

    permissionDialog.on("error", () => {});
  }

  openSystemSettings() {
    const useAppPicker = usesAppControlPicker();
    const settingsCommands = [
      [
        "open",
        [
          useAppPicker
            ? PRIVACY_SETTINGS_URL
            : "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        ],
      ],
      ["open", ["-b", "com.apple.systempreferences"]],
      ["open", ["/System/Library/PreferencePanes/Security.prefPane"]],
    ];

    let commandIndex = 0;
    const tryNextCommand = () => {
      if (commandIndex < settingsCommands.length) {
        const [cmd, args] = settingsCommands[commandIndex];
        const settingsProcess = spawn(cmd, args);

        settingsProcess.on("error", (error) => {
          commandIndex++;
          tryNextCommand();
        });

        settingsProcess.on("close", (settingsCode) => {
          if (settingsCode !== 0) {
            commandIndex++;
            tryNextCommand();
          } else if (useAppPicker) {
            void this.requestPostEventAccess();
          }
        });
      } else {
        spawn("open", ["-a", "System Preferences"]).on("error", () => {
          spawn("open", ["-a", "System Settings"]).on("error", () => {});
        });
      }
    };

    tryNextCommand();
  }

  preWarmAccessibility() {
    this.checkAccessibilityPermissions(true).catch(() => {});
    this.resolveFastPasteBinary();
  }

  async readClipboard() {
    return clipboard.readText();
  }

  // `xwaylandOnly`: where wl-copy is required (#2621), a write it didn't make reaches
  // native Wayland apps only while an OpenWhispr window has focus.
  async writeClipboard(text, webContents = null) {
    clipboard.writeText(text);
    return { success: true };
  }

  checkPasteTools() {
    const platform = process.platform;

    {
      const fastPaste = this.resolveFastPasteBinary();
      return {
        platform: "darwin",
        available: true,
        method: fastPaste ? "cgevent" : "applescript",
        requiresPermission: true,
        tools: [],
      };
    }
  }
}

module.exports = ClipboardManager;
