const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const debugLogger = require("./debugLogger");
const { isBrowserSignature } = require("./toneAppCategories");

const SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_SELECTION_EDIT_CODE_POINTS = 6000;
// Ceiling for one synthetic-copy round trip. A no-selection agent command
// pays this in full, and replaceSelectedText spends a second round trip
// re-verifying — the accepted cost of failing closed rather than pasting blind.
const COPY_TIMEOUT_MS = 1200;
const CLIPBOARD_POLL_MS = 20;
const ATSPI_TARGET_TIMEOUT_MS = 2000;
const TARGET_CAPTURE_FRESHNESS_MS = 250;
const ATSPI_COOLDOWN_MS = 2000;

// Editors that copy the whole current line when Ctrl+C (⌘C on macOS) lands with
// an empty selection (VS Code's editor.emptySelectionClipboard, Scintilla,
// JetBrains, Visual Studio), making a bare caret look like a selection to the
// synthetic-copy capture. Matched against exe name and window class on
// Windows/Linux and against the localized app name on macOS, so the JetBrains
// IDEs need both spellings.
const LINE_COPY_EDITOR_SIGNATURES = [
  "code", // VS Code and forks (VSCodium, code-oss)
  "cursor",
  "windsurf",
  "notepad++",
  "sublime",
  "jetbrains",
  "idea64",
  "intellij", // macOS app name for idea64
  "pycharm",
  "webstorm",
  "phpstorm",
  "rider64",
  "rider", // macOS app name for rider64
  "android studio", // macOS app name for studio64
  "clion",
  "goland",
  "rubymine",
  "datagrip",
  "dataspell",
  "studio64", // Android Studio
  "devenv", // Visual Studio
];

function runFile(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: options.timeout || COPY_TIMEOUT_MS },
      (error, stdout, stderr) => {
        resolve({
          success: !error,
          stdout: stdout?.toString?.() || "",
          stderr: stderr?.toString?.() || error?.message || "",
        });
      }
    );
  });
}

function runSpawn(command, args, options = {}) {
  return new Promise((resolve) => {
    const { timeout = COPY_TIMEOUT_MS, ...spawnOptions } = options;
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...spawnOptions,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (success, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ success, timedOut, stdout, stderr });
    };
    child.stdout?.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr?.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      stderr += error.message;
      finish(false);
    });
    child.on("close", (code) => finish(code === 0));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false, true);
    }, timeout);
  });
}

// Keys still held past the modifier wait (#2113) and a Wayland clipboard wl-copy
// didn't write (#2621) get their own code, so the renderer can say so instead of
// blaming permissions or a changed target.
const HELD_BACK_CODES = {
  "modifiers-held": "modifiers_held",
  "wl-copy-missing": "wl_copy_missing",
  "wl-copy-failed": "wl_copy_failed",
  cancelled: "cancelled",
  "target-changed": "target_changed",
};

function heldBackCode(fallback, { code, reason } = {}) {
  return code === "modifiers_held" ? code : HELD_BACK_CODES[reason] || fallback;
}

class SelectionManager {
  constructor({
    clipboardManager,
    textEditMonitor,
    platform = process.platform,
    now = Date.now,
  } = {}) {
    this.clipboardManager = clipboardManager;
    this.textEditMonitor = textEditMonitor;
    this.platform = platform;
    this.now = now;
    this.sessions = new Map();
    this.lastTarget = null;
    // Window titles and page hosts sit beside their target, never on it, so a
    // capture result handed to the renderer can't carry one.
    this._targetTitles = new WeakMap();
    this._targetUrlHosts = new WeakMap();
    this._captureTargetPromise = null;
    this._lastTargetCaptureAt = 0;
    this._atspiCooldownUntil = 0;
    this._atspiProbeGeneration = 0;
  }

  // The dictation target as the Tone & Style classifier reads it: the app's
  // identity, its window title and, for a macOS or Windows browser page, the URL's host.
  // Titles stay in the main process; only the resulting category leaves it.
  async getTargetAppContext() {
    {
      const pid = this.textEditMonitor?.lastTargetPid;
      const context = pid ? await this.textEditMonitor.getAppContext(pid) : null;
      if (!context) return null;
      return {
        appSignature: `${context.appName || ""} ${context.bundleId || ""}`.trim(),
        windowTitle: context.windowTitle,
        urlHost: context.urlHost,
      };
    }
  }

  async captureSelectedText(options = {}) {
    // The caller knows whether a caret capture could ever be used (auto-paste
    // on); without it the probe's binary spawn would be pure waste.
    const probeEditable = options.probeEditable === true;
    return this.clipboardManager.runClipboardOperation(async () => {
      {
        while (this.textEditMonitor?._captureTargetPromise) {
          await this.textEditMonitor._captureTargetPromise;
        }
      }
      this._pruneSessions();
      const expectedTarget = this.textEditMonitor?.lastTargetPid
        ? { kind: "mac-pid", pid: this.textEditMonitor.lastTargetPid }
        : this.lastTarget;
      if (!expectedTarget) {
        return { status: "unavailable", code: "target_unavailable" };
      }
      const capture = await this._readCurrentSelection(expectedTarget, { probeEditable });
      if (capture.status === "editable") {
        const sessionId = crypto.randomUUID();
        this.sessions.set(sessionId, {
          kind: "caret",
          target: capture.target,
          windowTitle: await this._macWindowTitle(capture.target),
          expiresAt: this.now() + SESSION_TTL_MS,
        });
        return { status: "editable", sessionId };
      }
      if (capture.status !== "selected") return capture;

      const characterCount = [...capture.text].length;
      if (characterCount > MAX_SELECTION_EDIT_CODE_POINTS) {
        return {
          status: "too_large",
          characterCount,
          maxCharacters: MAX_SELECTION_EDIT_CODE_POINTS,
        };
      }

      const sessionId = crypto.randomUUID();
      this.sessions.set(sessionId, {
        kind: "selection",
        text: capture.text,
        target: capture.target,
        expiresAt: this.now() + SESSION_TTL_MS,
      });
      return {
        status: "selected",
        sessionId,
        text: capture.text,
        characterCount,
      };
    });
  }

  cancelSelectionEdit(sessionId) {
    this.sessions.get(sessionId)?.deliveryController?.abort();
    this.sessions.delete(sessionId);
  }

  async replaceSelectedText(sessionId, replacement, options = {}) {
    if (typeof replacement !== "string" || replacement.length === 0) {
      return { success: false, code: "invalid_replacement" };
    }

    return this.clipboardManager.runClipboardOperation(async () => {
      this._pruneSessions();
      const session = this.sessions.get(sessionId);
      if (!session || session.kind !== "selection") {
        return { success: false, code: "session_expired" };
      }

      const current = await this._readCurrentSelection(session.target, { activate: true });
      if (this.sessions.get(sessionId) !== session) return { success: false, code: "cancelled" };
      this.sessions.delete(sessionId);
      if (current.status === "target_changed") {
        return { success: false, code: "target_changed" };
      }
      if (current.status === "unavailable") {
        return { success: false, code: heldBackCode("selection_unavailable", current) };
      }
      if (current.status !== "selected" || current.text !== session.text) {
        return { success: false, code: "selection_changed" };
      }

      try {
        const pasteResult = await this.clipboardManager._pasteText(replacement, {
          ...options,
          restoreClipboard: options.restoreClipboard !== false,
        });
        await pasteResult?.restoreComplete;
        if (pasteResult?.pasted === false) {
          return { success: false, code: heldBackCode("paste_failed", pasteResult) };
        }
        return { success: true };
      } catch (error) {
        debugLogger.warn(
          "Selection replacement paste failed",
          { error: error.message },
          "clipboard"
        );
        return { success: false, code: "paste_failed", error: error.message };
      }
    });
  }

  // Types an answer at the caret a capture found. The field must still be
  // writable, with nothing selected, and in front, or nothing is pasted.
  async pasteAtCapturedTarget(sessionId, text, options = {}) {
    if (typeof text !== "string" || text.length === 0) {
      return this._declineAssistantPaste("invalid_replacement", {
        sessionFound: this.sessions.has(sessionId),
      });
    }

    return this.clipboardManager.runClipboardOperation(async () => {
      this._pruneSessions();
      const session = this.sessions.get(sessionId);
      if (!session || session.kind !== "caret" || session.delivering) {
        return this._declineAssistantPaste("session_expired", {
          sessionFound: Boolean(session),
          sessionKind: session?.kind ?? null,
        });
      }

      const current = await this._readCurrentSelection(session.target, { probeEditable: true });
      const windowTitle =
        current.status === "editable" ? await this._macWindowTitle(session.target) : undefined;
      if (this.sessions.get(sessionId) !== session || session.delivering) {
        return this._declineAssistantPaste("cancelled");
      }
      if (current.status !== "editable") {
        this.sessions.delete(sessionId);
        return this._declineAssistantPaste(heldBackCode("target_changed", current), {
          probeStatus: current.status,
          probeCode: current.code ?? null,
        });
      }
      // A macOS target is the app, so another of its windows (a document, a
      // tab) would pass the probe; and the agent window, a non-activating
      // panel, can hold the keys while the app stays in front, so ⌘V would
      // land there.
      if (windowTitle !== session.windowTitle || options.webContents?.isFocused()) {
        this.sessions.delete(sessionId);
        return this._declineAssistantPaste("target_changed");
      }

      // Keep cancellation live through the clipboard dispatcher's waits and
      // retries, while preventing another request from reusing this session.
      session.delivering = true;
      session.deliveryController = new AbortController();
      try {
        const pasteResult = await this.clipboardManager._pasteText(text, {
          ...options,
          isCancelled: () => this.sessions.get(sessionId) !== session,
          signal: session.deliveryController.signal,
          validateTarget: () => this._isCapturedCaretTarget(session, options.webContents),
          ...(session.target?.kind === "win-hwnd" ? { targetWindow: session.target.id } : {}),
        });
        await pasteResult?.restoreComplete;
        if (pasteResult?.pasted === false) {
          return this._declineAssistantPaste(heldBackCode("paste_failed", pasteResult));
        }
        return { success: true };
      } catch (error) {
        debugLogger.warn("Assistant response paste failed", { error: error.message }, "clipboard");
        return { success: false, code: "paste_failed", error: error.message };
      } finally {
        if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
      }
    });
  }

  // Dispatch runs after the answer is on the clipboard. Use read-only probes:
  // another synthetic copy here would replace the answer about to be pasted.
  async _isCapturedCaretTarget(session, webContents) {
    try {
      if (webContents?.isDestroyed?.() || webContents?.isFocused()) return false;
      const target = session.target;
      const pid = target.pid;
      if (
        (await this.textEditMonitor?.isFocusedEditable?.(pid ? { ...target, pid } : target)) !==
        "editable"
      ) {
        return false;
      }
      if ((await this._macWindowTitle(target)) !== session.windowTitle) return false;
      const current = { kind: "mac-pid", pid: await this.textEditMonitor._readFrontmostPid() };
      return (
        this._sameTarget(current, target) &&
        !webContents?.isDestroyed?.() &&
        !webContents?.isFocused()
      );
    } catch {
      return false;
    }
  }

  // The focused window's title for a macOS target; undefined for other targets.
  async _macWindowTitle(target) {
    if (target?.kind !== "mac-pid") return undefined;
    return (await this.textEditMonitor.getAppContext?.(target.pid))?.windowTitle;
  }

  // One line per refusal: the renderer keeps the answer in the window either
  // way, so the debug log is where a declined paste is diagnosed.
  _declineAssistantPaste(code, details = {}) {
    debugLogger.info(
      "Assistant response paste declined",
      { code, platform: this.platform, ...details },
      "clipboard"
    );
    return { success: false, code };
  }

  _pruneSessions() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.cancelSelectionEdit(id);
    }
  }

  async _readCurrentSelection(expectedTarget = null, options = {}) {
    {
      return this._readMacSelection(expectedTarget, options);
    }
  }

  async _readMacSelection(expectedTarget, { activate = false, probeEditable = false } = {}) {
    const pid = expectedTarget?.pid || this.textEditMonitor?.lastTargetPid;
    if (!pid || !this.textEditMonitor?.getSelectedText) {
      return { status: "unavailable", code: "target_unavailable" };
    }
    const frontmostPid = await this.textEditMonitor._readFrontmostPid?.();
    if (frontmostPid && frontmostPid !== pid) {
      return { status: "target_changed" };
    }
    if (activate && !(await this.textEditMonitor.activatePid(pid))) {
      return { status: "unavailable", code: "activation_failed" };
    }

    const result = await this.textEditMonitor.getSelectedText(pid);
    if (result.state === "selected") {
      return { status: "selected", text: result.text, target: { kind: "mac-pid", pid } };
    }
    if (result.state === "none") {
      const editable = probeEditable && result.editable && !(await this._isTerminalPid(pid));
      return {
        status: editable ? "editable" : "none",
        target: { kind: "mac-pid", pid },
      };
    }
    // Chromium browsers (and any app whose accessibility tree stays dormant)
    // never resolve a focused element — or resolve only the bare window (the
    // native read's "unknown" state) — so the read above cannot tell a
    // selection from an empty field. A synthetic copy still can — the same
    // route Windows and Linux take by default.
    return this._readMacSelectionViaClipboard(pid, expectedTarget, probeEditable);
  }

  async _readMacSelectionViaClipboard(pid, expectedTarget, probeEditable) {
    const binary = this.clipboardManager.resolveFastPasteBinary?.();
    if (!binary) return { status: "unavailable", code: "accessibility_unavailable" };

    const capture = await this._captureViaClipboard(
      async () => {
        const result = await this._runCopyHelper(binary, ["--copy"]);
        const match = result.stdout.match(/COPY_OK\s+(\d+)\s*(.*)/);
        if (!result.success || !match) return { success: false };
        return {
          success: true,
          target: { kind: "mac-pid", pid: Number(match[1]), appName: match[2].trim() || null },
        };
      },
      expectedTarget || { kind: "mac-pid", pid }
    );

    // A copy that never landed leaves the selection as unknown as the
    // accessibility read did, so it gets the same non-fatal treatment.
    if (capture.status === "unavailable" && capture.code === "copy_failed") {
      return { status: "unavailable", code: "accessibility_unavailable" };
    }
    // Replacement text typed into a shell executes on its embedded newlines, so
    // terminal selections are declined exactly as on Linux. GPU-rendered
    // terminals (Ghostty, Alacritty, kitty) have no accessibility tree, so this
    // path is the only way they reach selection editing at all.
    if (
      capture.status === "selected" &&
      this.clipboardManager.isTerminalSignature?.(capture.target?.appName)
    ) {
      return { status: "none", target: capture.target };
    }
    return this._markEditableCaret(capture, capture.target || expectedTarget, probeEditable);
  }

  _runCopyHelper(binary, args) {
    return runSpawn(binary, args, { timeout: COPY_TIMEOUT_MS });
  }

  async _markEditableCaret(capture, target, probeEditable) {
    if (!probeEditable || capture.status !== "none" || !target) return capture;
    // Generated text pasted into a shell executes on its embedded newlines, so
    // a terminal target never becomes a caret destination — the same rule the
    // selection paths apply.
    if (
      target.isTerminal === true ||
      this.clipboardManager.isTerminalSignature?.(this._targetSignature(target))
    ) {
      return capture;
    }
    // macOS targets normally carry the copier's NSWorkspace app name, already
    // matched above; only an unnamed target needs its executable resolved so a
    // terminal cannot become a caret destination.
    if (
      target.kind === "mac-pid" &&
      !this._targetSignature(target) &&
      (await this._isTerminalPid(target.pid))
    ) {
      return capture;
    }
    const pid = target.pid;
    const verdict = await this.textEditMonitor?.isFocusedEditable?.(
      pid ? { ...target, pid } : target
    );
    debugLogger.debug(
      "Editable caret probe",
      { kind: target.kind, pid: target.pid ?? pid, verdict },
      "clipboard"
    );
    if (verdict === "editable") return { status: "editable", target };
    // An empty copy cannot distinguish a caret from an integrated terminal or
    // a page without an input; it can also hide a selection matching the clipboard.
    // Unknown accessibility must keep the panel fallback, including on revalidation.
    return capture;
  }

  // macOS AX and Linux AT-SPI targets carry only a pid; resolve the executable
  // so terminal apps can be recognized before their empty prompt reads as a
  // writable caret. macOS `ps` reports a full path, Linux the bare comm name —
  // the parsing below degrades to the bare name unchanged.
  async _isTerminalPid(pid) {
    if (!this.clipboardManager.isTerminalSignature) return false;
    const names = await this._readTargetNames(pid);
    return names ? this.clipboardManager.isTerminalSignature(names) : false;
  }

  // "<bundle name> <executable name>" for a pid — "Visual Studio Code Code" on
  // macOS, the bare comm name on Linux — or "" when the pid cannot be read.
  async _readTargetNames(pid) {
    const executablePath = await this._readExecutablePath(pid);
    if (!executablePath) return "";
    // Match the bundle and executable names, not the whole path, so a directory
    // name can't read as a terminal signature.
    const bundleName = executablePath.match(/\/([^/]+)\.app\//)?.[1] ?? "";
    const executableName = executablePath.split("/").pop() ?? "";
    return `${bundleName} ${executableName}`.trim();
  }

  async _readExecutablePath(pid) {
    const result = await runSpawn("ps", ["-p", String(pid), "-o", "comm="], { timeout: 500 });
    return result.success ? result.stdout.trim() : "";
  }

  async _captureViaClipboard(sendCopy, expectedTarget) {
    const original = this.clipboardManager._saveClipboard();
    const beforeWrite = this.clipboardManager._readClipboardTextAll();
    const sentinel = `__OPENWHISPR_SELECTION_${crypto.randomUUID()}__`;
    this.clipboardManager._writeClipboardTextAll(sentinel);
    const afterWrite = this.clipboardManager._readClipboardTextAll();
    // macOS and Windows have one clipboard backend: observing the sentinel
    // proves that a later copy of the original text is a fresh selection.
    // Linux can expose a stale X11/Wayland side again after this snapshot.
    const baseline = new Set(
      afterWrite.includes(sentinel) ? afterWrite : [...beforeWrite, ...afterWrite]
    );

    const copyResult = await sendCopy();
    if (!copyResult?.success || !copyResult.target) {
      this._restoreClipboardIfOurs(original, [sentinel], baseline);
      return { status: "unavailable", code: "copy_failed" };
    }
    if (expectedTarget && !this._sameTarget(copyResult.target, expectedTarget)) {
      this._restoreClipboardIfOurs(original, [sentinel], baseline);
      return { status: "target_changed" };
    }

    const deadline = Date.now() + COPY_TIMEOUT_MS;
    let copiedText = null;
    while (Date.now() < deadline) {
      copiedText =
        this.clipboardManager
          ._readClipboardTextAll()
          .find((text) => text.length > 0 && text !== sentinel && !baseline.has(text)) ?? null;
      if (copiedText !== null) break;
      await new Promise((resolve) => setTimeout(resolve, CLIPBOARD_POLL_MS));
    }

    this._restoreClipboardIfOurs(original, [sentinel, copiedText], baseline);
    if (copiedText === null) {
      return { status: "none", target: copyResult.target };
    }
    // A line copy from an empty-selection Ctrl+C is exactly one line with a
    // trailing terminator; treat that shape from a known line-copy editor as
    // "no selection" so a bare caret never gets its line rewritten. Proper
    // fix: a real selection read (UIA TextPattern), like --atspi-selection.
    if (
      /^[^\n]*\r?\n$/.test(copiedText) &&
      this._isLineCopyEditor(expectedTarget, copyResult.target)
    ) {
      return { status: "none", target: copyResult.target };
    }
    return { status: "selected", text: copiedText, target: copyResult.target };
  }

  _targetSignature(target) {
    return `${target?.exeName || ""} ${target?.windowClass || ""} ${target?.appName || ""}`.trim();
  }

  // Windows and Linux name the app in the target captured before the copy;
  // macOS learns it from the copy helper's own report, so both are checked.
  _isLineCopyEditor(...targets) {
    const signature = targets
      .map((target) => this._targetSignature(target))
      .join(" ")
      .toLowerCase();
    if (!signature.trim()) return false;
    return LINE_COPY_EDITOR_SIGNATURES.some((editor) => signature.includes(editor));
  }

  _restoreClipboardIfOurs(original, writtenTexts, baseline = new Set()) {
    const written = writtenTexts.filter((text) => typeof text === "string" && text.length > 0);
    try {
      const current = this.clipboardManager._readClipboardTextAll();
      const userClipboardText = current.find(
        (text) => text.length > 0 && !written.includes(text) && !baseline.has(text)
      );
      if (userClipboardText) {
        // The user copied something while capture was in flight. Prefer their
        // new clipboard over restoring our snapshot, and clear our sentinel
        // from any desynchronised X11/Wayland side.
        this.clipboardManager._writeClipboardTextAll(userClipboardText);
        return;
      }
      if (!current.some((text) => written.includes(text))) return;
      if (original?.type === "text") {
        // Text restores go through the all-sides writer so a desynced side
        // isn't left holding the sentinel or the copied selection.
        this.clipboardManager._writeClipboardTextAll(original.data);
      } else {
        this.clipboardManager._restoreClipboard(original);
      }
    } catch {}
  }

  _sameTarget(a, b) {
    return !!a && !!b && a.kind === b.kind && String(a.id ?? a.pid) === String(b.id ?? b.pid);
  }
}

module.exports = SelectionManager;
module.exports.SESSION_TTL_MS = SESSION_TTL_MS;
