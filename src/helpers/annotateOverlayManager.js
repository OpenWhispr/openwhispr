const path = require("path");
const { randomUUID } = require("crypto");
const { app, BrowserWindow, screen } = require("electron");
const debugLogger = require("./debugLogger");
const { isFromWindow } = require("./ipcSender");
const { createLinuxWindowInputRegion } = require("./linuxWindowInputRegion");
const { ANNOTATE_OVERLAY_WINDOW_CONFIG, WindowPositionUtil } = require("./windowConfig");
const {
  captureDisplayForAnnotation,
  getAccessResult,
  isWaylandSession,
  requestAccess,
} = require("./screenContextCapture");
const { isRestorablePasteTarget } = require("./windowsPasteTarget");
const { planAnnotateDelivery, normalizeAnnotateDeliveryMode } = require("./annotateDeliveryPlan");
const {
  MAX_ANNOTATION_BYTES,
  DEFAULT_ANNOTATE_RETENTION_DAYS,
  ANNOTATE_MAX_OUTPUT_EDGE_PX,
  isPngBuffer,
  readPngDimensions,
  resolveAnnotateFolder,
  normalizeAnnotateStorageSettings,
  cleanupExpiredAnnotations,
} = require("./annotateStorage");
const { deliverAnnotation } = require("./annotateDelivery");
const { isScreenContextBlocked } = require("./workspacePolicyManager");

const VOICE_STATES = new Set(["idle", "recording", "transcribing"]);
// The overlay is shown only once its renderer has drawn the screenshot; one
// that has not by then is given up, so a stuck load never holds the screen.
// The paint budget starts once the renderer is ready (it then gets the image to
// decode); the load guard covers a page that never reports ready at all.
const PAINT_TIMEOUT_MS = 3000;
const LOAD_TIMEOUT_MS = 10_000;
// A normal Linux window usually takes focus(); if it has not by then, the
// input-region helper moves X focus to it.
const LINUX_FOCUS_RETRY_MS = 250;
// Linux has no restore call: the target gets focus back once the overlay unmaps.
const LINUX_FOCUS_RETURN_MS = 80;
const MAX_TRANSCRIPT_CHARS = 20_000;

const sameBounds = (a, b) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * main.js's policy gate, the verdict capture-screen-context needs: a missing,
 * failed or blocking snapshot refuses at once, and one still loading is
 * refreshed (bounded by timeoutMs) and refused unless it settles allowed.
 * Resolves true when the capture is blocked.
 */
function createAnnotateCaptureGate({ getCurrent, refresh, timeoutMs }) {
  return async () => {
    const held = getCurrent();
    if (!held || held.status === "error" || isScreenContextBlocked(held)) return true;
    if (held.success) return false;
    let timer;
    try {
      const snapshot = await Promise.race([
        Promise.resolve(refresh()),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(getCurrent()), timeoutMs);
        }),
      ]);
      return !snapshot?.success || isScreenContextBlocked(snapshot);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The experimental annotate overlay (`?annotate=true`, #3634). A press
 * photographs the display under the cursor while nothing of ours covers it,
 * then lays an opaque window over that display showing the screenshot to draw
 * on. The renderer records its own voice take; Enter or a second press submits
 * the flattened PNG and the transcript, which main delivers to the app the
 * press was made in. One window per press, destroyed afterwards, so the
 * screenshot never outlives its use. Images and transcripts are never logged.
 */
class AnnotateOverlayManager {
  constructor(
    windowManager,
    {
      platform = process.platform,
      isCaptureBlocked = () => false,
      clipboardManager = null,
      getUserDataDir = () => app.getPath("userData"),
      paintTimeoutMs = PAINT_TIMEOUT_MS,
      loadTimeoutMs = LOAD_TIMEOUT_MS,
    } = {}
  ) {
    this.windowManager = windowManager;
    this.platform = platform;
    // May return a boolean or a promise of one; a throw or rejection blocks.
    this.isCaptureBlocked = isCaptureBlocked;
    this.clipboardManager = clipboardManager;
    this.getUserDataDir = getUserDataDir;
    this.paintTimeoutMs = paintTimeoutMs;
    this.loadTimeoutMs = loadTimeoutMs;
    this.window = null;
    this.ready = false;
    // The one message a renderer that is still loading gets once it is ready.
    this.pending = null;
    this.painted = false;
    // Set from the press until the overlay is gone; a press in between finishes.
    this.sessionId = null;
    // Bumped by every teardown, so a capture still running can't show a window.
    this.showGeneration = 0;
    // The app the press was made in, snapshotted before any window of ours
    // exists; the shared lastTarget/lastTargetPid are later overwritten.
    this.target = null;
    // The captured display's geometry. The image itself goes to the renderer.
    this.capture = null;
    this.voiceState = "idle";
    this.voiceAttempt = null;
    this.submitting = false;
    this.paintTimer = null;
    this.linuxFocusTimer = null;
    this.inputRegion = null;
    this.displayRemoved = null;
    this.storage = {
      saveFolder: "",
      retentionDays: DEFAULT_ANNOTATE_RETENTION_DAYS,
      synced: false,
    };
  }

  isOpen() {
    return this.sessionId !== null;
  }

  isRecording() {
    return this.voiceState === "recording";
  }

  // Where file deliveries go: the synced folder, or userData/annotations.
  resolvedFolder() {
    return resolveAnnotateFolder(this.storage.saveFolder, this.getUserDataDir());
  }

  async handleHotkey() {
    if (this.sessionId) {
      // A second press finishes; the renderer decides, as for Enter. A press
      // while the screenshot is still being taken or delivered does nothing.
      if (this.painted && !this.submitting) {
        this._send("annotate-overlay-hotkey", { sessionId: this.sessionId });
      }
      return;
    }

    const windowManager = this.windowManager;
    if (windowManager._onboardingActive || windowManager.hotkeyManager?.isInListeningMode?.()) {
      return;
    }
    if (windowManager.isDictationActive?.() || windowManager.agentWindow?.isRecording?.()) return;

    const access = getAccessResult();
    if (isWaylandSession() || !access.supported) return this._notifyUnavailable("wayland");
    if (!access.granted) {
      if (this.platform === "darwin") void requestAccess().catch(() => {});
      return this._notifyUnavailable("permission");
    }
    if (access.needsRelaunch) return this._notifyUnavailable("relaunch");

    // Held from here, so a press while the policy is checked does nothing.
    const sessionId = randomUUID();
    this.sessionId = sessionId;
    const generation = this.showGeneration;
    try {
      await this._openSession(sessionId, generation);
    } catch (error) {
      // Nothing may stay half-open: an open session blocks dictation and the assistant.
      debugLogger.warn("Annotate press failed", { error: error?.message ?? null }, "annotate");
      if (this.sessionId !== sessionId) return;
      this._teardown();
      this._notify({ outcome: "failed", reason: "capture-failed" });
    }
  }

  async _openSession(sessionId, generation) {
    // Read now: the photographed display is the one the cursor was on at the press.
    const point = screen.getCursorScreenPoint();
    const startedAt = Date.now();
    if (await this._isCaptureBlocked()) {
      if (this.sessionId !== sessionId) return;
      this.sessionId = null;
      this._notifyUnavailable("policy");
      return;
    }
    if (this.sessionId !== sessionId || generation !== this.showGeneration) return;

    const [target, capture] = await Promise.all([
      this._snapshotTarget(),
      captureDisplayForAnnotation({ point }),
    ]);
    if (this.sessionId !== sessionId || generation !== this.showGeneration) return;
    if (!capture) {
      this.sessionId = null;
      this._notify({ outcome: "failed", reason: "capture-failed" });
      return;
    }

    this.target = target;
    this.capture = {
      displayId: capture.displayId,
      bounds: capture.bounds,
      scaleFactor: capture.scaleFactor,
    };
    debugLogger.debug(
      "Annotate capture ready",
      {
        bytes: capture.png.length,
        width: capture.size.width,
        height: capture.size.height,
        scaleFactor: capture.scaleFactor,
        hasTarget: Boolean(target?.pid || target?.winTarget || target?.linuxTarget),
        isTerminal: Boolean(target?.isTerminal),
        elapsedMs: Date.now() - startedAt,
      },
      "annotate"
    );

    this._ensureWindow(capture.bounds);
    this._send("annotate-overlay-open", {
      sessionId,
      image: capture.png,
      imagePx: { width: capture.size.width, height: capture.size.height },
      bounds: capture.bounds,
      scaleFactor: capture.scaleFactor,
    });
  }

  markReady(event) {
    if (!isFromWindow(event, this.window)) return;
    this.ready = true;
    // The screenshot goes out now; its decode and draw get the paint budget.
    if (this.sessionId && !this.painted) this._armPaintTimer(this.window, this.paintTimeoutMs);
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    this.window.webContents.send(pending.channel, pending.payload);
    pending.resolve?.(true);
  }

  // The renderer drew the screenshot: only now is the window shown, so it never
  // flashes black over the display.
  markPainted(event) {
    if (!isFromWindow(event, this.window) || !this.sessionId || this.painted) return;
    const win = this.window;
    this.painted = true;
    clearTimeout(this.paintTimer);
    this.paintTimer = null;
    this._place();
    // A normal Linux window takes focus as it maps; elsewhere it is shown
    // without activating and focused on its own (agentWindowManager pattern).
    if (this.platform === "linux") win.show();
    else win.showInactive();
    win.moveTop?.();
    this._takeFocus();
  }

  // False refuses a recording while dictation or the assistant owns the mic.
  setVoiceState(event, state, attempt) {
    if (
      !isFromWindow(event, this.window) ||
      !VOICE_STATES.has(state) ||
      typeof attempt !== "string" ||
      !attempt
    )
      return false;
    if (
      state === "recording" &&
      (this.windowManager.isDictationActive?.() || this.windowManager.agentWindow?.isRecording?.())
    ) {
      return false;
    }
    if (state === "recording" && !this.voiceAttempt) this.voiceAttempt = attempt;
    if (this.voiceAttempt !== attempt) return false;
    this._applyVoiceState(state);
    return true;
  }

  _applyVoiceState(state) {
    if (state === "idle") this.voiceAttempt = null;
    if (state === this.voiceState) return;
    this.voiceState = state;
    this.windowManager.syncUserRecording?.();
    this.windowManager._notifyExternalRecordingChanged?.();
  }

  // Esc, the cancel button, or main taking the screen (no event). A cancel
  // while the screenshot is still being taken drops it unseen. A shown overlay
  // hands the keyboard back to the press's app, unless main is about to show a
  // window of its own (restoreFocus: false).
  cancel(event, { restoreFocus = true } = {}) {
    if (event !== undefined && !isFromWindow(event, this.window)) return false;
    if (!this.sessionId && !this.window) return false;
    this._teardown({ restoreFocus });
    return true;
  }

  async submit(event, payload) {
    if (!isFromWindow(event, this.window) || this.submitting || !this.painted) return false;
    if (!this.sessionId || payload?.sessionId !== this.sessionId) return false;
    const png = this._readPng(payload.png);
    if (!png) return false;
    const transcript = payload.transcript ?? "";
    if (typeof transcript !== "string" || transcript.length > MAX_TRANSCRIPT_CHARS) return false;
    const mode = normalizeAnnotateDeliveryMode(payload.deliveryMode);

    this.submitting = true;
    const sessionId = this.sessionId;
    // The policy may have changed while the overlay was open.
    if (await this._isCaptureBlocked()) {
      if (this.sessionId === sessionId) {
        this._teardown();
        this._notifyUnavailable("policy");
      }
      return false;
    }
    if (this.sessionId !== sessionId) return false;
    const target = this.target;
    this._hideAndReleaseFocus();
    const targetWindow = await this._restoreTarget(target);
    const plan = planAnnotateDelivery({
      mode,
      isTerminal: target?.isTerminal === true,
      transcript,
      platform: this.platform,
    });

    let result;
    try {
      result = await deliverAnnotation({
        plan,
        png,
        folder: this.resolvedFolder(),
        targetWindow,
        clipboardManager: this.clipboardManager,
        platform: this.platform,
      });
    } catch (error) {
      debugLogger.warn("Annotation delivery threw", { error: error?.code ?? null }, "annotate");
      result = { success: false, outcome: "failed", reason: "paste-failed" };
    }
    debugLogger.info(
      "Annotation delivered",
      {
        mode: plan.mode,
        outcome: result.outcome,
        reason: result.reason ?? null,
        bytes: png.length,
        transcriptChars: plan.transcript.length,
        fellBackToFile: Boolean(result.fellBackToFile),
      },
      "annotate"
    );

    const { success: _success, ...report } = result;
    this._notify(report);
    if (this.sessionId === sessionId) this._teardown();
    return result;
  }

  // From the dictation window's settings, validated again here.
  setStorageSettings(settings) {
    const { saveFolder, retentionDays } = normalizeAnnotateStorageSettings(settings);
    this.storage = { saveFolder, retentionDays, synced: true };
  }

  // Only once the real setting is known: a default of 7 days must not delete
  // files a user keeps forever.
  runRetentionCleanup() {
    if (!this.storage.synced) return null;
    try {
      const result = cleanupExpiredAnnotations({
        folder: this.resolvedFolder(),
        retentionDays: this.storage.retentionDays,
      });
      if (result.deleted || result.failed) {
        debugLogger.debug("Annotation retention sweep", result, "annotate");
      }
      return result;
    } catch (error) {
      debugLogger.warn(
        "Annotation retention sweep failed",
        { code: error?.code ?? null },
        "annotate"
      );
      return null;
    }
  }

  // Main decodes this image (nativeImage), so its declared size is checked
  // first: a small file claiming a huge bitmap never reaches the decoder.
  _readPng(value) {
    if (!(value instanceof Uint8Array)) return null;
    if (value.byteLength > MAX_ANNOTATION_BYTES) return null;
    const png = Buffer.isBuffer(value)
      ? value
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (!isPngBuffer(png)) return null;
    const size = readPngDimensions(png);
    if (
      !size ||
      size.width > ANNOTATE_MAX_OUTPUT_EDGE_PX ||
      size.height > ANNOTATE_MAX_OUTPUT_EDGE_PX
    ) {
      return null;
    }
    return png;
  }

  // Fails closed: a gate that throws or rejects blocks the capture.
  async _isCaptureBlocked() {
    try {
      return Boolean(await this.isCaptureBlocked());
    } catch (error) {
      debugLogger.warn(
        "Annotate policy check failed",
        { error: error?.message ?? null },
        "annotate"
      );
      return true;
    }
  }

  // The app the press was made in, kept by this manager alone.
  async _snapshotTarget() {
    const windowManager = this.windowManager;
    try {
      if (this.platform === "darwin") {
        const pid = (await windowManager.textEditMonitor?.captureTargetPid?.()) ?? null;
        const isTerminal = pid
          ? Boolean(await windowManager.selectionManager?._isTerminalPid?.(pid))
          : false;
        return { pid, isTerminal };
      }
      await windowManager.selectionManager?.captureTarget?.({ force: true });
      const target = windowManager.selectionManager?.lastTarget ?? null;
      if (this.platform === "win32") {
        const winTarget =
          target?.kind === "win-hwnd" &&
          isRestorablePasteTarget({
            target,
            ownExeName: path.basename(process.execPath),
            ownWindowHandles: BrowserWindow.getAllWindows()
              .filter((win) => !win.isDestroyed())
              .map((win) => win.getNativeWindowHandle()),
          })
            ? target
            : null;
        return { winTarget, isTerminal: Boolean(winTarget?.isTerminal) };
      }
      const isTerminal = Boolean(
        target?.windowClass &&
        this.clipboardManager?.isLinuxTerminalWindowClass?.(target.windowClass)
      );
      return { linuxTarget: target, isTerminal };
    } catch (error) {
      debugLogger.warn("Annotate target capture failed", { error: error.message }, "annotate");
      return { isTerminal: false };
    }
  }

  // Brings the press's app back to the front. Returns the Windows handle the
  // paste helper restores again before its keystroke, or null.
  async _restoreTarget(target) {
    const windowManager = this.windowManager;
    try {
      if (this.platform === "darwin") {
        if (target?.pid) await windowManager.textEditMonitor?.activatePid?.(target.pid);
        return null;
      }
      if (this.platform === "win32") {
        const winTarget = target?.winTarget;
        if (!winTarget) return null;
        const restored = await windowManager.selectionManager?.restoreWinTarget?.(winTarget);
        if (!restored) debugLogger.debug("Annotate target not restored", {}, "annotate");
        return winTarget.id;
      }
      await new Promise((resolve) => setTimeout(resolve, LINUX_FOCUS_RETURN_MS));
      return null;
    } catch (error) {
      debugLogger.warn("Annotate target restore failed", { error: error.message }, "annotate");
      return null;
    }
  }

  _ensureWindow(bounds) {
    if (this.window) return this.window;
    const win = new BrowserWindow({
      ...ANNOTATE_OVERLAY_WINDOW_CONFIG,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    });
    this.window = win;
    this.ready = false;
    this.painted = false;
    // Never in a later capture or a screen share.
    win.setContentProtection(true);
    this.windowManager.registerExternalLinkHandlers(win, false);
    win.on("close", (event) => {
      if (this.windowManager.isQuitting) return;
      event.preventDefault();
      if (this.window === win) this.cancel();
    });
    win.on("closed", () => {
      if (this.window === win) this._forget();
    });
    // A reload is a new renderer without the screenshot: the session ends.
    win.webContents.on("did-navigate", () => {
      if (this.window === win && this.ready) this.cancel();
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.window !== win || details?.reason === "clean-exit") return;
      debugLogger.warn(
        "Annotate overlay renderer gone",
        { reason: details?.reason, exitCode: details?.exitCode },
        "annotate"
      );
      this._teardown();
    });
    if (this.platform === "linux") {
      win.on("focus", () => {
        if (this.window === win) clearTimeout(this.linuxFocusTimer);
      });
    }
    // The display it covers went away: there is nothing left to draw on.
    this.displayRemoved = (_event, display) => {
      if (this.window === win && display?.id === this.capture?.displayId) this.cancel();
    };
    screen.on("display-removed", this.displayRemoved);
    // Until ready; markReady then gives the paint its own budget.
    this._armPaintTimer(win, this.loadTimeoutMs);
    this.windowManager.loadWindowContent(win, false, { annotate: "true" }).catch((error) => {
      debugLogger.warn("Failed to load the annotate overlay", { error: error.message }, "annotate");
      if (this.window !== win) return;
      this._teardown();
      this._notify({ outcome: "failed", reason: "capture-failed" });
    });
    return win;
  }

  _armPaintTimer(win, ms) {
    clearTimeout(this.paintTimer);
    this.paintTimer = setTimeout(() => {
      if (this.window !== win || this.painted) return;
      debugLogger.warn("Annotate overlay did not paint in time", { ready: this.ready }, "annotate");
      this._teardown();
      this._notify({ outcome: "failed", reason: "capture-failed" });
    }, ms);
  }

  _send(channel, payload) {
    if (!this.window) return false;
    if (this.ready) {
      this.window.webContents.send(channel, payload);
      return true;
    }
    this.pending?.resolve?.(false);
    return new Promise((resolve) => {
      this.pending = { channel, payload, resolve };
    });
  }

  // The whole display, taskbar, dock and menu bar included. Mixed-DPI Windows
  // desks can land a window off by a pixel, so the bounds are read back once.
  _place() {
    const win = this.window;
    const bounds = this.capture?.bounds;
    if (!win || !bounds) return;
    win.setBounds(bounds);
    WindowPositionUtil.setupAlwaysOnTop(win, { level: "screen-saver" });
    if (!sameBounds(win.getBounds(), bounds)) win.setBounds(bounds);
  }

  _takeFocus() {
    const win = this.window;
    if (!win) return;
    if (this.platform === "win32") {
      win.setFocusable(true);
      win.focus();
      return;
    }
    win.focus();
    if (this.platform !== "linux") return;
    clearTimeout(this.linuxFocusTimer);
    this.linuxFocusTimer = setTimeout(() => {
      if (this.window !== win || !win.isVisible() || win.isFocused()) return;
      if (this.inputRegion?.window !== win) {
        this.inputRegion?.stop();
        this.inputRegion = { window: win, ...createLinuxWindowInputRegion(win) };
      }
      void this.inputRegion.focus().catch(() => {});
    }, LINUX_FOCUS_RETRY_MS);
  }

  // Hidden before the keyboard is released: hiding hands focus back by itself,
  // and a release first could raise another window (agentWindowManager._hide).
  _hideAndReleaseFocus() {
    const win = this.window;
    this.showGeneration += 1;
    clearTimeout(this.linuxFocusTimer);
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) win.hide();
    if (this.platform === "win32") {
      if (win.isFocused()) win.blur();
      win.setFocusable(false);
    }
    this.inputRegion?.stop();
    this.inputRegion = null;
  }

  _teardown({ restoreFocus = true } = {}) {
    const win = this.window;
    const live = Boolean(win && !win.isDestroyed());
    if (live && this.ready) win.webContents.send("annotate-overlay-dismiss");
    // A shown overlay that ends without a submit (a submit restores before it
    // delivers and has hidden the window by then) gives the keyboard back to
    // the press's app, or OpenWhispr could stay in front. Linux needs no call:
    // the target gets focus back once the overlay unmaps.
    const shown = live && win.isVisible();
    const target = shown && restoreFocus && this.platform !== "linux" ? this.target : null;
    if (shown) this._hideAndReleaseFocus();
    this._forget();
    if (live) win.destroy();
    if (target) void this._restoreTarget(target);
  }

  // The window is gone or going: nothing it held may block dictation, and the
  // screenshot and target go with it.
  _forget() {
    this.showGeneration += 1;
    clearTimeout(this.paintTimer);
    clearTimeout(this.linuxFocusTimer);
    this.paintTimer = null;
    this.linuxFocusTimer = null;
    if (this.displayRemoved) {
      screen.removeListener?.("display-removed", this.displayRemoved);
      this.displayRemoved = null;
    }
    this.inputRegion?.stop();
    this.inputRegion = null;
    this.window = null;
    this.ready = false;
    this.painted = false;
    this.pending?.resolve?.(false);
    this.pending = null;
    this.sessionId = null;
    this.target = null;
    this.capture = null;
    this.submitting = false;
    this._applyVoiceState("idle");
  }

  _notifyUnavailable(reason) {
    debugLogger.debug("Annotate unavailable", { reason }, "annotate");
    this._notify({ outcome: "unavailable", reason });
  }

  _notify(result) {
    const main = this.windowManager.mainWindow;
    if (!main || main.isDestroyed()) return;
    main.webContents.send("annotate-result", result);
  }
}

module.exports = { AnnotateOverlayManager, createAnnotateCaptureGate };
