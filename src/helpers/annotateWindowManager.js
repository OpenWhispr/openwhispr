const crypto = require("crypto");
const { BrowserWindow, screen } = require("electron");
const debugLogger = require("./debugLogger");
const { isFromWindow } = require("./ipcSender");
const { ANNOTATE_WINDOW_CONFIG, WindowPositionUtil } = require("./windowConfig");
const screenContextCapture = require("./screenContextCapture");
const { discoverRunningWindows, matchAgentTargets } = require("./annotateTargets");
const { deliverAnnotation } = require("./annotateDelivery");
const { saveCaptureFiles, deleteCaptureFiles } = require("./captureStorage");

const VOICE_STATES = new Set(["idle", "recording", "transcribing"]);
const MAX_SUBMIT_PNG_BYTES = 20 * 1024 * 1024;
const MAX_SUBMIT_BASE64_CHARS = Math.ceil((MAX_SUBMIT_PNG_BYTES * 4) / 3) + 4;

/**
 * Full-screen annotation overlay (`?annotate=true`): freezes the active display
 * at native resolution so the user can circle UI elements while dictating, then
 * routes the flattened PNG + transcript directly to a coding agent or previous app.
 */
class AnnotateWindowManager {
  constructor(
    windowManager,
    {
      clipboardManager = null,
      databaseManager = null,
      isScreenContextBlocked = () => false,
      platform = process.platform,
    } = {}
  ) {
    this.windowManager = windowManager;
    this.clipboardManager = clipboardManager;
    this.databaseManager = databaseManager;
    this.isScreenContextBlocked = isScreenContextBlocked;
    this.platform = platform;
    this.window = null;
    this.ready = false;
    this.pending = null;
    this.voiceState = "idle";
    this.voiceAttempt = null;
    this.activeSession = null;
    this.opening = false;
  }

  isRecording() {
    return this.voiceState === "recording";
  }

  isOpen() {
    return Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible());
  }

  prewarm() {
    this._ensureWindow();
  }

  async handleHotkey() {
    const wm = this.windowManager;
    if (wm._onboardingActive || wm.hotkeyManager?.isInListeningMode?.()) return false;

    // Second hotkey press while open confirms & submits once the renderer is
    // ready; ignore while still loading so it never clobbers pending open state.
    if (this.isOpen()) {
      if (this.ready) this._send("annotate-window-confirm");
      return true;
    }

    if (this.opening) return false;
    if (wm.isDictationActive?.() || wm.agentWindow?.isRecording?.()) return false;
    if (this.isScreenContextBlocked()) {
      debugLogger.warn("Annotate blocked by organization screen-context policy", {}, "annotate");
      return false;
    }

    this.opening = true;
    try {
      const access = screenContextCapture.getAccessResult();
      if (!access.granted || access.needsRelaunch) {
        if (this.platform === "darwin" && access.supported && !access.granted) {
          await screenContextCapture.requestAccess();
        }
        wm.openSettings?.("hotkeys");
        return false;
      }

      // Capture the previously focused app and running coding agents BEFORE
      // showing the full-screen overlay so focus/context belong to the user's workspace.
      const targetPidPromise = wm.textEditMonitor?.captureTargetPid?.();
      const winCapturePromise = wm.selectionManager?.captureTarget?.({ force: true });
      const [targetPid] = await Promise.all([
        Promise.resolve(targetPidPromise).catch(() => null),
        Promise.resolve(winCapturePromise).catch(() => null),
      ]);

      const [appContext, targetBounds, winTarget, linuxTarget, runningWindows] = await Promise.all([
        Promise.resolve(wm.selectionManager?.getTargetAppContext?.()).catch(() => null),
        Promise.resolve(
          targetPid ? wm.textEditMonitor?.getTargetWindowBounds?.(targetPid) : null
        ).catch(() => null),
        Promise.resolve(wm.selectionManager?.getWinTarget?.()).catch(() => null),
        Promise.resolve(wm.selectionManager?.getLinuxTarget?.()).catch(() => null),
        discoverRunningWindows({
          textEditMonitor: wm.textEditMonitor,
          clipboardManager: this.clipboardManager,
          platform: this.platform,
        }),
      ]);

      const capture = await screenContextCapture.captureDisplayForAnnotation(targetBounds);
      if (!capture?.success) {
        debugLogger.warn("Annotate capture failed", { capture }, "annotate");
        return false;
      }

      const previousTarget = this._buildPreviousTarget({
        targetPid,
        appContext,
        winTarget,
        linuxTarget,
        runningWindows,
      });
      const targets = matchAgentTargets(runningWindows, { previousTarget });

      const sessionId = crypto.randomUUID();
      this.activeSession = {
        id: sessionId,
        targets,
        previousTarget,
        rawDataUrl: capture.dataUrl,
        sourceContext: {
          appName: previousTarget?.appName || null,
          bundleId: previousTarget?.bundleId || null,
          urlHost: previousTarget?.urlHost || null,
          displayId: capture.displayId,
        },
        createdAt: Date.now(),
      };

      const win = this._ensureWindow();
      const bounds = capture.displayBounds || screen.getPrimaryDisplay().bounds;
      const targetRect = {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      };
      // Temporarily allow resizing so GTK/X11 does not clamp setBounds to the
      // initial 800x600 size; call twice on Windows for mixed-DPI convergence.
      win.setResizable?.(true);
      win.setBounds(targetRect);
      if (this.platform === "win32") win.setBounds(targetRect);
      win.setResizable?.(false);
      WindowPositionUtil.setupAlwaysOnTop(win, { level: "screen-saver" });
      win.show();
      win.focus();
      win.moveTop?.();

      this._send("annotate-window-open", {
        sessionId,
        screenshot: {
          dataUrl: capture.dataUrl,
          width: capture.width,
          height: capture.height,
          scaleFactor: capture.scaleFactor,
          displayBounds: bounds,
        },
        targets,
        sourceContext: this.activeSession.sourceContext,
      });
      return true;
    } catch (error) {
      debugLogger.error("Annotate open failed", { error: error.message }, "annotate");
      this._hide();
      return false;
    } finally {
      this.opening = false;
    }
  }

  markReady(event) {
    if (!isFromWindow(event, this.window)) return;
    this.ready = true;
    const pending = this.pending;
    this.pending = null;
    if (pending && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(pending.channel, pending.payload);
    }
  }

  setVoiceState(event, state, attempt) {
    if (
      !isFromWindow(event, this.window) ||
      !VOICE_STATES.has(state) ||
      typeof attempt !== "string" ||
      !attempt
    ) {
      return false;
    }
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

  cancel(event) {
    if (!isFromWindow(event, this.window)) return false;
    this._applyVoiceState("idle");
    this.activeSession = null;
    this._hide();
    return true;
  }

  async submit(event, payload) {
    if (!isFromWindow(event, this.window)) return { success: false, error: "unauthorized" };

    const session = this.activeSession;
    if (!session || payload?.sessionId !== session.id) {
      this._hide();
      return { success: false, error: "stale_session" };
    }

    if (this.isScreenContextBlocked()) {
      this._applyVoiceState("idle");
      this.activeSession = null;
      this._hide();
      return { success: false, error: "policy_blocked" };
    }

    const rawBase64 = typeof payload?.pngBase64 === "string" ? payload.pngBase64 : "";
    if (!rawBase64 || rawBase64.length > MAX_SUBMIT_BASE64_CHARS) {
      this._hide();
      return { success: false, error: rawBase64 ? "invalid_image_size" : "empty_image" };
    }
    const pngBuffer = Buffer.from(rawBase64, "base64");
    if (pngBuffer.length === 0 || pngBuffer.length > MAX_SUBMIT_PNG_BYTES) {
      this._hide();
      return { success: false, error: "invalid_image_size" };
    }

    const targetId = typeof payload?.targetId === "string" ? payload.targetId : "previous";
    const resolvedTarget =
      session.targets.find((t) => t.id === targetId) ||
      session.targets.find((t) => t.id === "previous") ||
      session.targets.find((t) => t.id === "clipboard");

    const transcript = typeof payload?.transcript === "string" ? payload.transcript : "";
    const autoSubmit = payload?.autoSubmit === true;
    const shouldSaveCapture = payload?.saveCapture === true;
    const retentionDays = Number(payload?.retentionDays) || 0;

    // Hide the full-screen overlay BEFORE activating the target app and pasting,
    // so focus returns cleanly and keystrokes never hit our own window.
    this._applyVoiceState("idle");
    this.activeSession = null;
    this._hide();

    let savedCapture = null;
    if (shouldSaveCapture && this.databaseManager) {
      let writtenFiles = null;
      try {
        const rawComma =
          typeof session.rawDataUrl === "string" ? session.rawDataUrl.indexOf(",") : -1;
        const rawPngBuffer =
          rawComma >= 0 ? Buffer.from(session.rawDataUrl.slice(rawComma + 1), "base64") : null;
        writtenFiles = saveCaptureFiles({ pngBuffer, rawPngBuffer });
        savedCapture = this.databaseManager.saveCapture({
          imagePath: writtenFiles.imagePath,
          rawImagePath: writtenFiles.rawImagePath,
          width: payload?.width || 0,
          height: payload?.height || 0,
          annotations: Array.isArray(payload?.annotations) ? payload.annotations : [],
          transcript,
          sourceAppName: session.sourceContext?.appName || null,
          sourceBundleId: session.sourceContext?.bundleId || null,
          sourceUrlHost: session.sourceContext?.urlHost || null,
          targetAgent: resolvedTarget?.id || null,
        });
        if (retentionDays > 0) {
          setImmediate(() => {
            try {
              const pruned = this.databaseManager.pruneExpiredCaptures(retentionDays);
              if (pruned.files.length > 0) deleteCaptureFiles(pruned.files);
            } catch {}
          });
        }
      } catch (error) {
        if (writtenFiles) {
          deleteCaptureFiles([writtenFiles.imagePath, writtenFiles.rawImagePath]);
        }
        debugLogger.warn("Failed to persist saved capture", { error: error.message }, "annotate");
      }
    }

    const result = await deliverAnnotation({
      pngBuffer,
      existingFilePath: savedCapture?.image_path || null,
      transcript,
      target: resolvedTarget,
      autoSubmit,
      clipboardManager: this.clipboardManager,
      textEditMonitor: this.windowManager.textEditMonitor,
      selectionManager: this.windowManager.selectionManager,
      platform: this.platform,
    });
    return savedCapture ? { ...result, captureId: savedCapture.id } : result;
  }

  dismiss() {
    if (!this.window) return;
    this._send("annotate-window-dismiss");
    this._applyVoiceState("idle");
    this.activeSession = null;
    this._hide();
  }

  _buildPreviousTarget({ targetPid, appContext, winTarget, linuxTarget, runningWindows }) {
    const matchedRunning =
      Number.isInteger(targetPid) && targetPid > 0
        ? runningWindows.find((w) => w.pid === targetPid)
        : linuxTarget?.id
          ? runningWindows.find((w) => String(w.windowId) === String(linuxTarget.id))
          : null;
    const rawSig = appContext?.appSignature?.trim() || "";
    const sigAppName = rawSig
      ? rawSig.replace(/\s+[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/i, "").trim()
      : "";
    const appName =
      matchedRunning?.appName ||
      sigAppName ||
      winTarget?.exeName?.replace(/\.exe$/i, "") ||
      linuxTarget?.windowClass ||
      null;
    const bundleId = matchedRunning?.bundleId || null;
    const windowId =
      winTarget?.id ||
      (linuxTarget?.kind === "x11-window" || linuxTarget?.kind === "kde-window"
        ? linuxTarget.id
        : null) ||
      matchedRunning?.windowId ||
      null;
    const pid =
      targetPid ||
      (linuxTarget?.kind === "atspi-pid" ? Number(linuxTarget.id) || null : null) ||
      matchedRunning?.pid ||
      null;

    if (!pid && !windowId && !appName) return null;
    return {
      pid,
      windowId,
      bundleId,
      appName,
      exeName: winTarget?.exeName || matchedRunning?.exeName || null,
      windowClass:
        winTarget?.windowClass || linuxTarget?.windowClass || matchedRunning?.windowClass || null,
      isTerminal: Boolean(winTarget?.isTerminal || matchedRunning?.isTerminal),
      urlHost: appContext?.urlHost || null,
      windowTitles: matchedRunning?.windowTitles || [],
      childCommands: matchedRunning?.childCommands || [],
    };
  }

  _applyVoiceState(state) {
    if (state === "idle") this.voiceAttempt = null;
    if (state === this.voiceState) return;
    const wasRecording = this.isRecording();
    this.voiceState = state;
    this.windowManager.syncUserRecording?.();
    const main = this.windowManager.mainWindow;
    if (wasRecording !== this.isRecording() && main && !main.isDestroyed()) {
      const anyAuxRecording =
        this.isRecording() || Boolean(this.windowManager.agentWindow?.isRecording?.());
      main.webContents.send("agent-recording-changed", anyAuxRecording);
    }
  }

  _ensureWindow() {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = new BrowserWindow({
      ...ANNOTATE_WINDOW_CONFIG,
      width: 800,
      height: 600,
    });
    this.window = win;
    this.ready = false;
    win.setContentProtection(true);
    this.windowManager.registerExternalLinkHandlers?.(win, false);

    win.on("close", (event) => {
      if (this.windowManager.isQuitting) return;
      event.preventDefault();
      this.dismiss();
    });
    win.on("closed", () => {
      if (this.window === win) this._forget();
    });
    win.webContents.on("did-navigate", () => {
      if (this.window !== win) return;
      if (this.ready) {
        this._applyVoiceState("idle");
        this._hide();
      }
      this.ready = false;
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.window !== win || details?.reason === "clean-exit") return;
      debugLogger.warn(
        "Annotate window renderer gone; next press recreates it",
        { reason: details?.reason },
        "annotate"
      );
      this._forget();
      if (!win.isDestroyed()) win.destroy();
    });

    this.windowManager.loadWindowContent(win, false, { annotate: "true" }).catch((error) => {
      debugLogger.warn("Failed to load annotate window", { error: error.message }, "annotate");
      if (this.window !== win) return;
      this._forget();
      if (!win.isDestroyed()) win.destroy();
    });
    return win;
  }

  _forget() {
    this.window = null;
    this.ready = false;
    this.pending = null;
    this.activeSession = null;
    this._applyVoiceState("idle");
  }

  _send(channel, payload) {
    if (!this.window || this.window.isDestroyed()) return;
    if (this.ready) {
      this.window.webContents.send(channel, payload);
      return;
    }
    this.pending = { channel, payload };
  }

  _hide() {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) win.hide();
  }
}

module.exports = { AnnotateWindowManager };
