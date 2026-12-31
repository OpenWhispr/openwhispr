const crypto = require("crypto");
const { BrowserWindow, screen } = require("electron");
const debugLogger = require("./debugLogger");
const { isFromWindow } = require("./ipcSender");
const { ANNOTATE_WINDOW_CONFIG, WindowPositionUtil } = require("./windowConfig");
const screenContextCapture = require("./screenContextCapture");
const {
  discoverRunningWindows,
  matchAgentTargets,
  resolveTargetForAppQuery,
} = require("./annotateTargets");
const { deliverAnnotation, deliverTextToApp } = require("./annotateDelivery");
const { saveCaptureFiles, deleteCaptureFiles } = require("./captureStorage");
const { i18nMain } = require("./i18nMain");

const VOICE_STATES = new Set(["idle", "recording", "transcribing"]);
const MAX_SUBMIT_PNG_BYTES = 20 * 1024 * 1024;
const MAX_SUBMIT_BASE64_CHARS = Math.ceil((MAX_SUBMIT_PNG_BYTES * 4) / 3) + 4;
const READY_TIMEOUT_MS = 5000;
const FRAME_READY_TIMEOUT_MS = 180;
const MAX_ANNOTATIONS = 200;
const ANNOTATION_TOOLS = new Set(["circle", "box", "arrow"]);

// Window titles and page hosts never leave the main process, so the renderer
// keys its per-site target memory on a digest of the host instead.
function hostContextKey(urlHost) {
  const host = typeof urlHost === "string" ? urlHost.trim().toLowerCase() : "";
  if (!host) return null;
  return `host:${crypto.createHash("sha256").update(host).digest("hex").slice(0, 16)}`;
}

function toDimension(value, max) {
  return Number.isInteger(value) && value > 0 && value <= max ? value : 0;
}

function toRendererTarget(target) {
  if (!target || typeof target !== "object") return target;
  return {
    id: target.id,
    label: target.label,
    shortLabel: target.shortLabel,
    sublabel: typeof target.sublabel === "string" ? target.sublabel : "",
    variant: target.variant,
    running: Boolean(target.running),
    deliveryMode: target.deliveryMode,
  };
}

function sanitizeAnnotations(annotations) {
  if (!Array.isArray(annotations)) return [];
  const clean = [];
  for (const annotation of annotations.slice(0, MAX_ANNOTATIONS)) {
    const { tool, color, bounds } = annotation || {};
    const box = [bounds?.x, bounds?.y, bounds?.width, bounds?.height];
    if (!ANNOTATION_TOOLS.has(tool) || typeof color !== "string" || color.length > 32) continue;
    if (!box.every(Number.isFinite)) continue;
    clean.push({ tool, color, bounds: { x: box[0], y: box[1], width: box[2], height: box[3] } });
  }
  return clean;
}

/**
 * Full-screen annotation overlay (`?annotate=true`): freezes the active display
 * at native resolution so the user can circle UI elements while dictating, then
 * routes the flattened PNG + transcript directly to an AI agent or previous app.
 */
class AnnotateWindowManager {
  constructor(
    windowManager,
    {
      clipboardManager = null,
      databaseManager = null,
      isScreenContextBlocked = () => false,
      isAgentBlocked = () => false,
      platform = process.platform,
    } = {}
  ) {
    this.windowManager = windowManager;
    this.clipboardManager = clipboardManager;
    this.databaseManager = databaseManager;
    this.isScreenContextBlocked = isScreenContextBlocked;
    this.isAgentBlocked = isAgentBlocked;
    this.platform = platform;
    this.window = null;
    this.ready = false;
    this.pendingOpen = null;
    this.readyTimer = null;
    this.frameReadyTimer = null;
    this.pendingShowSessionId = null;
    this.voiceState = "idle";
    this.voiceAttempt = null;
    this.activeSession = null;
    this.opening = false;
    this._openingMode = null;
    this.delivering = false;
    this.openGeneration = 0;
    this._attachedCapture = null;
    this._pendingAttach = null;
    this._elevatedAgentWindow = false;
    this._submitVoiceAfterAttach = false;
  }

  confirmAssistantAttachAndSubmit() {
    if (!this.ready || this.activeSession?.mode !== "assistant-attach") return false;
    this._submitVoiceAfterAttach = true;
    this._send("annotate-window-confirm");
    return true;
  }

  // Called when AgentWindow hides/forgets itself: cancel any active or in-flight
  // assistant-attach session without re-showing or focusing the closing window.
  dismissAssistantAttach() {
    if (this.activeSession?.mode === "assistant-attach") {
      this.dismiss({ restoreAgent: false });
    } else if (this.opening && this._openingMode === "assistant-attach") {
      this.openGeneration += 1;
    }
  }

  clearAttachedCapture(captureId = null) {
    if (!captureId || this._attachedCapture?.id === captureId) {
      this._attachedCapture = null;
    }
  }

  clearAttachedCaptureFromRenderer(event, captureId = null) {
    if (!isFromWindow(event, this.windowManager.agentWindow?.window)) return false;
    this.clearAttachedCapture(typeof captureId === "string" ? captureId : null);
    return true;
  }

  isRecording() {
    return this.voiceState === "recording";
  }

  // True from the press that starts a session, before the overlay is on screen.
  isOpen() {
    return Boolean(this.activeSession);
  }

  prewarm() {
    if (this.windowManager._onboardingActive || this.isScreenContextBlocked()) return;
    this._ensureWindow();
  }

  // Clearing the hotkey: the prewarmed renderer would otherwise live until quit.
  destroy() {
    this.clearAttachedCapture();
    this._destroy(this.window);
  }

  async handleHotkey() {
    const wm = this.windowManager;
    if (wm._onboardingActive || wm.hotkeyManager?.isInListeningMode?.()) return false;

    // A second press confirms & submits once visible; while the renderer is
    // still loading or decoding its first frame it is ignored so it never
    // blindly submits before the user sees the overlay.
    if (this.isOpen()) {
      if (!this.pendingShowSessionId) {
        this._send("annotate-window-confirm");
      }
      return true;
    }

    if (this.opening || this.delivering) return false;
    if (wm.isDictationActive?.() || wm.agentWindow?.isRecording?.()) return false;
    if (this.isScreenContextBlocked()) {
      debugLogger.warn("Annotate blocked by organization screen-context policy", {}, "annotate");
      return false;
    }

    this.opening = true;
    this._openingMode = "deliver";
    const myGen = ++this.openGeneration;
    try {
      const access = screenContextCapture.getAccessResult();
      if (!access.supported) {
        debugLogger.debug("Annotate unsupported on this platform", {}, "annotate");
        return false;
      }
      if (!access.granted || access.needsRelaunch) {
        if (this.platform === "darwin" && !access.granted) {
          await screenContextCapture.requestAccess();
        }
        wm.openSettings?.("hotkeys");
        return false;
      }

      // Capture the previously focused app and running agents BEFORE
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

      const capture = await this._captureDisplayExcludingOwnChrome(targetBounds);
      if (!capture?.success) {
        debugLogger.warn(
          "Annotate capture failed",
          { error: capture?.error, status: capture?.access?.status },
          "annotate"
        );
        return false;
      }

      // Re-check all entry guards and generation after async capture/discovery
      // so a state change mid-capture cannot raise the screen-saver overlay.
      if (
        myGen !== this.openGeneration ||
        wm.isQuitting ||
        wm._onboardingActive ||
        wm.hotkeyManager?.isInListeningMode?.() ||
        wm.isDictationActive?.() ||
        wm.agentWindow?.isRecording?.() ||
        this.isScreenContextBlocked()
      ) {
        return false;
      }

      const previousTarget = this._buildPreviousTarget({
        targetPid,
        appContext,
        winTarget,
        linuxTarget,
        runningWindows,
      });
      const targets = matchAgentTargets(runningWindows, {
        previousTarget,
        includeAssistant: !this.isAgentBlocked(),
      });

      this._openOverlayWindow({
        mode: "deliver",
        capture,
        targets,
        sourceContext: {
          appName: previousTarget?.appName || null,
          bundleId: previousTarget?.bundleId || null,
          contextKey: hostContextKey(appContext?.urlHost),
        },
        sourceUrlHost: appContext?.urlHost || null,
      });
      return true;
    } catch (error) {
      debugLogger.error("Annotate open failed", { error: error.message }, "annotate");
      this._endSession();
      return false;
    } finally {
      this.opening = false;
      this._openingMode = null;
    }
  }

  /**
   * Launch the Annotate overlay in clean-crop `assistant-attach` mode from the
   * Voice Assistant window. Resolves with the cropped/annotated JPEG attachment
   * + `captureId` (for lossless PNG handoff), or `{ success: false, cancelled }`.
   */
  async openForAssistantAttach(event) {
    if (!isFromWindow(event, this.windowManager.agentWindow?.window)) {
      return { success: false, error: "unauthorized" };
    }
    const wm = this.windowManager;
    if (
      wm._onboardingActive ||
      wm.hotkeyManager?.isInListeningMode?.() ||
      this.opening ||
      this.delivering ||
      this.isOpen() ||
      wm.isDictationActive?.()
    ) {
      return { success: false, error: "busy" };
    }
    if (this.isScreenContextBlocked() || this.isAgentBlocked()) {
      debugLogger.warn("Assistant screen attach blocked by org policy", {}, "annotate");
      return { success: false, error: "policy_blocked" };
    }

    this.opening = true;
    this._openingMode = "assistant-attach";
    const myGen = ++this.openGeneration;
    let hidAgentForLinux = false;
    let agentShowGen = null;
    let sessionId = null;
    try {
      const access = screenContextCapture.getAccessResult();
      if (!access.supported) return { success: false, error: "unsupported" };
      if (!access.granted || access.needsRelaunch) {
        if (this.platform === "darwin" && !access.granted) {
          await screenContextCapture.requestAccess();
        }
        wm.openSettings?.("hotkeys");
        return {
          success: false,
          error: access.needsRelaunch ? "needs_relaunch" : "permission_required",
        };
      }

      const agentBounds = wm.agentWindow?.window?.getBounds?.() || null;
      agentShowGen = wm.agentWindow?.showGeneration ?? null;
      hidAgentForLinux = await this._hideAgentWindowIfLinux();
      const capture = await this._captureDisplayExcludingOwnChrome(agentBounds);
      if (!capture?.success) {
        this._restoreLinuxAgentIfUnchanged(hidAgentForLinux, agentShowGen);
        return { success: false, error: capture?.error || "capture_failed" };
      }

      const agentStillVisible = Boolean(
        (hidAgentForLinux &&
          (agentShowGen === null || wm.agentWindow?.showGeneration === agentShowGen)) ||
        wm.agentWindow?.window?.isVisible?.()
      );
      if (
        myGen !== this.openGeneration ||
        !agentStillVisible ||
        wm.isQuitting ||
        wm._onboardingActive ||
        wm.hotkeyManager?.isInListeningMode?.() ||
        wm.isDictationActive?.() ||
        this.isScreenContextBlocked() ||
        this.isAgentBlocked()
      ) {
        this._restoreLinuxAgentIfUnchanged(hidAgentForLinux, agentShowGen);
        return { success: false, cancelled: true };
      }

      const agentRecording = Boolean(wm.agentWindow?.isRecording?.());
      const keepAgentPillAbove = agentRecording && wm.agentWindow?.layout === "pill";
      let agentPillClearancePx = null;
      if (keepAgentPillAbove && agentBounds && capture.displayBounds) {
        const displayBottom = capture.displayBounds.y + capture.displayBounds.height;
        const needed = Math.ceil(displayBottom - agentBounds.y + 16);
        if (Number.isFinite(needed) && needed > 0) {
          agentPillClearancePx = Math.max(
            76,
            Math.min(Math.round(capture.displayBounds.height * 0.45), needed)
          );
        }
      }
      sessionId = this._openOverlayWindow({
        mode: "assistant-attach",
        capture,
        targets: [],
        sourceContext: { appName: null, bundleId: null, contextKey: null },
        sourceUrlHost: null,
        agentRecording,
        keepAgentPillAbove,
        agentPillClearancePx,
      });
    } catch (error) {
      debugLogger.error("Assistant screen attach failed", { error: error.message }, "annotate");
      this._restoreLinuxAgentIfUnchanged(hidAgentForLinux, agentShowGen);
      this._endSession();
      return { success: false, error: "attach_failed" };
    } finally {
      this.opening = false;
      this._openingMode = null;
    }

    if (!sessionId || this.activeSession?.id !== sessionId) {
      this._restoreLinuxAgentIfUnchanged(hidAgentForLinux, agentShowGen);
      return { success: false, cancelled: true };
    }

    return await new Promise((resolve) => {
      this._pendingAttach = {
        sessionId,
        resolve,
        restoreLinuxHidden: hidAgentForLinux,
        focusAgentOnExit: true,
      };
    });
  }

  /**
   * Voice handoff ("Send this to Claude" / "Send a message to Gemini"):
   * - If `includeScreenshot === false`, sends the text prompt directly to the
   *   target app without capturing the screen or opening the crop overlay.
   * - If an attached region captureId is stashed for the current account,
   *   delivers the native lossless PNG directly via `deliverAnnotation()`.
   * - Otherwise opens `AnnotateOverlay` in standard `deliver` mode pre-targeted
   *   to that app with the spoken prompt pre-filled.
   */
  async deliverAttachedCapture(event, payload) {
    if (!isFromWindow(event, this.windowManager.agentWindow?.window)) {
      return { success: false, error: "unauthorized" };
    }
    if (this.isAgentBlocked()) {
      return { success: false, error: "policy_blocked" };
    }

    const wm = this.windowManager;
    const targetQuery = typeof payload?.target === "string" ? payload.target.trim() : "";
    const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
    const captureId = typeof payload?.captureId === "string" ? payload.captureId.trim() : "";
    const autoSubmit = payload?.autoSubmit === true;
    const newChat = payload?.newChat === true;
    const includeScreenshot = payload?.includeScreenshot !== false;
    const currentAccountId = this._getActiveAccountId();

    if (!includeScreenshot) {
      if (!prompt) {
        return { success: false, error: "empty_prompt" };
      }
      if (this.delivering || this.opening || this.isOpen()) {
        return { success: false, error: "busy" };
      }
      this.delivering = true;
      try {
        const runningWindows = await discoverRunningWindows({
          textEditMonitor: wm.textEditMonitor,
          clipboardManager: this.clipboardManager,
          platform: this.platform,
        });
        if (this.isAgentBlocked()) {
          return { success: false, error: "policy_blocked" };
        }
        const targets = matchAgentTargets(runningWindows, {
          previousTarget: null,
          includeAssistant: false,
        });
        const resolvedTarget =
          resolveTargetForAppQuery(targets, targetQuery) ||
          (targetQuery ? null : targets.find((t) => t.running && t.id !== "clipboard") || null);
        if (!resolvedTarget) {
          return {
            success: false,
            error: "target_not_found",
            availableTargets: targets
              .filter((t) => t.running && t.id !== "clipboard")
              .map((t) => t.label),
          };
        }

        const result = await deliverTextToApp({
          transcript: prompt,
          target: resolvedTarget,
          autoSubmit,
          newChat,
          clipboardManager: this.clipboardManager,
          textEditMonitor: wm.textEditMonitor,
          selectionManager: wm.selectionManager,
          platform: this.platform,
        });
        return {
          ...result,
          deliveredVia: "text_only",
          targetId: resolvedTarget.id,
          targetLabel: resolvedTarget.label,
        };
      } finally {
        this.delivering = false;
      }
    }

    if (this.isScreenContextBlocked()) {
      return { success: false, error: "policy_blocked" };
    }
    const access = screenContextCapture.getAccessResult();
    if (!access.supported) {
      return { success: false, error: "unsupported" };
    }

    const stashed =
      captureId &&
      this._attachedCapture &&
      this._attachedCapture.id === captureId &&
      this._attachedCapture.accountId === currentAccountId
        ? this._attachedCapture
        : null;

    if (stashed) {
      if (this.delivering || this.opening || this.isOpen()) {
        return { success: false, error: "busy" };
      }
      this.delivering = true;
      try {
        const runningWindows = await discoverRunningWindows({
          textEditMonitor: wm.textEditMonitor,
          clipboardManager: this.clipboardManager,
          platform: this.platform,
        });
        if (this.isScreenContextBlocked() || this.isAgentBlocked()) {
          return { success: false, error: "policy_blocked" };
        }
        if (
          this._getActiveAccountId() !== currentAccountId ||
          this._attachedCapture?.id !== stashed.id
        ) {
          return { success: false, error: "capture_unavailable" };
        }
        const targets = matchAgentTargets(runningWindows, {
          previousTarget: null,
          includeAssistant: false,
        });
        const resolvedTarget =
          resolveTargetForAppQuery(targets, targetQuery) ||
          (targetQuery ? null : targets.find((t) => t.running && t.id !== "clipboard") || null);
        if (!resolvedTarget) {
          return {
            success: false,
            error: "target_not_found",
            availableTargets: targets
              .filter((t) => t.running && t.id !== "clipboard")
              .map((t) => t.label),
          };
        }

        const result = await deliverAnnotation({
          pngBuffer: stashed.pngBuffer,
          existingFilePath: null,
          transcript: prompt,
          target: resolvedTarget,
          autoSubmit,
          newChat,
          clipboardManager: this.clipboardManager,
          textEditMonitor: wm.textEditMonitor,
          selectionManager: wm.selectionManager,
          platform: this.platform,
        });
        return {
          ...result,
          deliveredVia: "attached_capture",
          targetId: resolvedTarget.id,
          targetLabel: resolvedTarget.label,
        };
      } finally {
        this.delivering = false;
      }
    }

    return this._openForTarget({ targetQuery, initialNote: prompt, initialNewChat: newChat });
  }

  async _openForTarget({ targetQuery = "", initialNote = "", initialNewChat = null } = {}) {
    const wm = this.windowManager;
    if (
      wm._onboardingActive ||
      wm.hotkeyManager?.isInListeningMode?.() ||
      this.opening ||
      this.delivering ||
      this.isOpen() ||
      wm.isDictationActive?.()
    ) {
      return { success: false, error: "busy" };
    }
    if (this.isScreenContextBlocked() || this.isAgentBlocked()) {
      return { success: false, error: "policy_blocked" };
    }

    this.opening = true;
    this._openingMode = "deliver";
    const myGen = ++this.openGeneration;
    let hidAgentForLinux = false;
    let agentShowGen = null;
    try {
      const access = screenContextCapture.getAccessResult();
      if (!access.supported) return { success: false, error: "unsupported" };
      if (!access.granted || access.needsRelaunch) {
        if (this.platform === "darwin" && !access.granted) {
          await screenContextCapture.requestAccess();
        }
        wm.openSettings?.("hotkeys");
        return {
          success: false,
          error: access.needsRelaunch ? "needs_relaunch" : "permission_required",
        };
      }

      const agentBounds = wm.agentWindow?.window?.getBounds?.() || null;
      agentShowGen = wm.agentWindow?.showGeneration ?? null;
      hidAgentForLinux = await this._hideAgentWindowIfLinux();
      const [runningWindows, capture] = await Promise.all([
        discoverRunningWindows({
          textEditMonitor: wm.textEditMonitor,
          clipboardManager: this.clipboardManager,
          platform: this.platform,
        }),
        this._captureDisplayExcludingOwnChrome(agentBounds),
      ]);

      if (
        myGen !== this.openGeneration ||
        wm.isQuitting ||
        wm._onboardingActive ||
        wm.hotkeyManager?.isInListeningMode?.() ||
        wm.isDictationActive?.() ||
        this.isScreenContextBlocked() ||
        this.isAgentBlocked()
      ) {
        this._restoreLinuxAgentIfUnchanged(hidAgentForLinux, agentShowGen);
        hidAgentForLinux = false;
        return { success: false, error: "cancelled" };
      }

      // Restore Linux window inactive right after capture so renderer visibility stays in sync.
      if (hidAgentForLinux) {
        this._restoreLinuxAgentIfUnchanged(true, agentShowGen);
        hidAgentForLinux = false;
      }

      if (!capture?.success) {
        return { success: false, error: capture?.error || "capture_failed" };
      }

      const targets = matchAgentTargets(runningWindows, {
        previousTarget: null,
        includeAssistant: !this.isAgentBlocked(),
      });
      const matched = targetQuery ? resolveTargetForAppQuery(targets, targetQuery) : null;
      if (targetQuery && !matched) {
        return {
          success: false,
          error: "target_not_found",
          availableTargets: targets
            .filter((t) => t.running && t.id !== "clipboard" && t.id !== "assistant")
            .map((t) => t.label),
        };
      }

      this._openOverlayWindow({
        mode: "deliver",
        capture,
        targets,
        sourceContext: { appName: null, bundleId: null, contextKey: null },
        sourceUrlHost: null,
        initialTargetId: matched?.id || null,
        initialNote: initialNote || null,
        ...(typeof initialNewChat === "boolean" ? { initialNewChat } : {}),
      });

      return {
        success: true,
        awaitingSelection: true,
        targetId: matched?.id || null,
        targetLabel: matched?.label || targetQuery || null,
      };
    } catch (error) {
      debugLogger.error("Annotate open for target failed", { error: error.message }, "annotate");
      this._restoreLinuxAgentIfUnchanged(hidAgentForLinux, agentShowGen);
      this._endSession();
      return { success: false, error: "open_failed" };
    } finally {
      this.opening = false;
      this._openingMode = null;
    }
  }

  markReady(event) {
    if (!isFromWindow(event, this.window)) return;
    this.ready = true;
    if (this.pendingOpen) this._showPendingOpen();
  }

  markFrameReady(event, sessionId) {
    if (!isFromWindow(event, this.window)) return;
    if (!sessionId || sessionId !== this.pendingShowSessionId) return;
    this._revealWindow(sessionId);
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
      (this.activeSession?.mode !== "deliver" ||
        this.windowManager.isDictationActive?.() ||
        this.windowManager.agentWindow?.isRecording?.())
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
    if (!this.activeSession) return true;
    this._endSession();
    return true;
  }

  async submit(event, payload) {
    if (!isFromWindow(event, this.window)) return { success: false, error: "unauthorized" };

    const session = this.activeSession;
    if (!session || payload?.sessionId !== session.id) {
      if (!session && !this.opening) this._hide();
      return { success: false, error: "stale_session" };
    }

    if (this.isScreenContextBlocked()) {
      this._endSession();
      return { success: false, error: "policy_blocked" };
    }

    const includeScreenshot =
      session.mode === "assistant-attach" ? true : payload?.includeScreenshot !== false;

    if (!includeScreenshot) {
      const transcript = typeof payload?.transcript === "string" ? payload.transcript : "";
      if (!transcript.trim()) {
        return { success: false, error: "empty_prompt" };
      }

      const targetId = typeof payload?.targetId === "string" ? payload.targetId : "previous";
      const resolvedTarget =
        session.targets.find((t) => t.id === targetId) ||
        session.targets.find((t) => t.id === "previous") ||
        session.targets.find((t) => t.id === "clipboard");
      const autoSubmit = payload?.autoSubmit === true;
      const newChat = payload?.newChat === true;

      this._endSession();

      if (resolvedTarget?.deliveryMode === "assistant-direct") {
        if (this.isAgentBlocked()) {
          return { success: false, error: "policy_blocked", sessionEnded: true };
        }
        const accountId = this._getActiveAccountId();
        const delivered = Boolean(
          await this.windowManager.agentWindow?.deliverCommand(
            { text: transcript.trim() },
            {
              isCurrent: () => this._getActiveAccountId() === accountId && !this.isAgentBlocked(),
            }
          )
        );
        return {
          success: delivered,
          delivered,
          mode: "assistant-direct",
          deliveredVia: "text_only",
          targetLabel: resolvedTarget.label,
          ...(delivered ? {} : { error: "assistant_unavailable", sessionEnded: true }),
        };
      }

      this.delivering = true;
      try {
        const result = await deliverTextToApp({
          transcript,
          target: resolvedTarget,
          autoSubmit,
          newChat,
          clipboardManager: this.clipboardManager,
          textEditMonitor: this.windowManager.textEditMonitor,
          selectionManager: this.windowManager.selectionManager,
          platform: this.platform,
        });
        return result?.success
          ? { ...result, deliveredVia: "text_only" }
          : { ...result, sessionEnded: true };
      } finally {
        this.delivering = false;
      }
    }

    // A bad image leaves the session open: the renderer shows the error and
    // the user can submit again.
    const rawBase64 = typeof payload?.pngBase64 === "string" ? payload.pngBase64 : "";
    if (!rawBase64 || rawBase64.length > MAX_SUBMIT_BASE64_CHARS) {
      this._submitVoiceAfterAttach = false;
      return { success: false, error: rawBase64 ? "invalid_image_size" : "empty_image" };
    }
    const pngBuffer = Buffer.from(rawBase64, "base64");
    if (pngBuffer.length === 0 || pngBuffer.length > MAX_SUBMIT_PNG_BYTES) {
      this._submitVoiceAfterAttach = false;
      return { success: false, error: "invalid_image_size" };
    }

    // Streamlined Voice Assistant clean-crop attach mode: encode within vision
    // budget, stash native lossless PNG for coding-agent voice handoff, and
    // resolve the pending attach promise back to AgentWindow without touching
    // the clipboard or external apps.
    if (session.mode === "assistant-attach") {
      if (this.isAgentBlocked()) {
        this._endSession();
        return { success: false, error: "policy_blocked" };
      }
      const encoded = screenContextCapture.encodePngBufferWithinBudget(pngBuffer);
      if (!encoded) {
        this._submitVoiceAfterAttach = false;
        return { success: false, error: "encode_failed" };
      }
      const captureId = crypto.randomUUID();
      const width = toDimension(payload?.width, session.width) || session.width;
      const height = toDimension(payload?.height, session.height) || session.height;
      const annotated = payload?.annotated === true;
      const cropMode = payload?.cropMode === "full" ? "full" : "region";
      this._attachedCapture = {
        id: captureId,
        pngBuffer,
        width,
        height,
        annotated,
        cropMode,
        accountId: this._getActiveAccountId(),
        createdAt: Date.now(),
      };
      const submitVoice = this._submitVoiceAfterAttach;
      this._submitVoiceAfterAttach = false;
      this._endSession({
        attachResult: {
          success: true,
          ...(submitVoice ? { submitVoice: true } : {}),
          attachment: {
            captureId,
            image: encoded.data,
            mediaType: encoded.mediaType,
            width,
            height,
            annotated,
            cropMode,
            manual: true,
          },
        },
      });
      return { success: true, mode: "assistant-attach" };
    }

    const targetId = typeof payload?.targetId === "string" ? payload.targetId : "previous";
    const resolvedTarget =
      session.targets.find((t) => t.id === targetId) ||
      session.targets.find((t) => t.id === "previous") ||
      session.targets.find((t) => t.id === "clipboard");

    const transcript = typeof payload?.transcript === "string" ? payload.transcript : "";
    const autoSubmit = payload?.autoSubmit === true;
    const newChat = payload?.newChat === true;
    const shouldSaveCapture = payload?.saveCapture === true;
    const retentionDays = Number.isInteger(payload?.retentionDays) ? payload.retentionDays : 0;
    const isRegionCrop = payload?.cropMode === "region";

    // Optional full-resolution annotated PNG for Saved Captures when delivery is
    // region-cropped, so image_path, raw_image_path, width/height, and normalized
    // annotations all share the same full-screen coordinate space.
    let capturePngBuffer = pngBuffer;
    if (shouldSaveCapture && typeof payload?.fullPngBase64 === "string" && payload.fullPngBase64) {
      if (payload.fullPngBase64.length <= MAX_SUBMIT_BASE64_CHARS) {
        const decodedFull = Buffer.from(payload.fullPngBase64, "base64");
        if (decodedFull.length > 0 && decodedFull.length <= MAX_SUBMIT_PNG_BYTES) {
          capturePngBuffer = decodedFull;
        }
      }
    }

    // Hide the full-screen overlay BEFORE activating the target app and pasting,
    // so focus returns cleanly and keystrokes never hit our own window.
    this._endSession();

    let savedCapture = null;
    if (shouldSaveCapture && this.databaseManager) {
      let writtenFiles = null;
      try {
        const rawComma =
          typeof session.rawDataUrl === "string" ? session.rawDataUrl.indexOf(",") : -1;
        const rawPngBuffer =
          rawComma >= 0 ? Buffer.from(session.rawDataUrl.slice(rawComma + 1), "base64") : null;
        writtenFiles = saveCaptureFiles({ pngBuffer: capturePngBuffer, rawPngBuffer });
        const savedWidth =
          toDimension(
            isRegionCrop ? (payload?.fullWidth ?? session.width) : payload?.width,
            session.width
          ) || session.width;
        const savedHeight =
          toDimension(
            isRegionCrop ? (payload?.fullHeight ?? session.height) : payload?.height,
            session.height
          ) || session.height;
        savedCapture = this.databaseManager.saveCapture({
          imagePath: writtenFiles.imagePath,
          rawImagePath: writtenFiles.rawImagePath,
          width: savedWidth,
          height: savedHeight,
          annotations: sanitizeAnnotations(payload?.annotations),
          transcript,
          sourceAppName: session.sourceContext.appName,
          sourceBundleId: session.sourceContext.bundleId,
          sourceUrlHost: session.sourceUrlHost,
          targetAgent: resolvedTarget?.id || null,
        });
        const cpWin = this.windowManager.controlPanelWindow;
        if (cpWin && !cpWin.isDestroyed()) {
          cpWin.webContents?.send?.("saved-captures-changed");
        }
        if (retentionDays > 0) {
          setImmediate(() => {
            try {
              const pruned = this.databaseManager.pruneExpiredCaptures(retentionDays);
              if (pruned.files.length > 0) deleteCaptureFiles(pruned.files);
              if (pruned.deleted > 0) {
                const win = this.windowManager.controlPanelWindow;
                if (win && !win.isDestroyed()) win.webContents?.send?.("saved-captures-changed");
              }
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

    // Built-in OpenWhispr Assistant target: direct IPC handoff with encoded
    // JPEG attachment + stashed lossless PNG (never touches the clipboard).
    if (resolvedTarget?.deliveryMode === "assistant-direct") {
      if (this.isAgentBlocked()) {
        return { success: false, error: "policy_blocked", sessionEnded: true };
      }
      const encoded = screenContextCapture.encodePngBufferWithinBudget(pngBuffer);
      if (!encoded) {
        return { success: false, error: "encode_failed", sessionEnded: true };
      }
      const captureId = crypto.randomUUID();
      const width = toDimension(payload?.width, session.width) || session.width;
      const height = toDimension(payload?.height, session.height) || session.height;
      const annotated =
        payload?.annotated === true ||
        (Array.isArray(payload?.annotations) && payload.annotations.length > 0);
      const cropMode = isRegionCrop ? "region" : "full";
      const accountId = this._getActiveAccountId();
      this._attachedCapture = {
        id: captureId,
        pngBuffer,
        width,
        height,
        annotated,
        cropMode,
        accountId,
        createdAt: Date.now(),
      };
      const text =
        transcript.trim() ||
        i18nMain.t("annotate.assistantDefaultPrompt", {
          defaultValue: "Look at this screenshot.",
        });
      const delivered = Boolean(
        await this.windowManager.agentWindow?.deliverCommand(
          {
            text,
            attachment: {
              image: encoded.data,
              mediaType: encoded.mediaType,
              captureId,
              width,
              height,
              annotated,
              cropMode,
              manual: true,
            },
          },
          {
            isCurrent: () =>
              this._getActiveAccountId() === accountId &&
              !this.isAgentBlocked() &&
              !this.isScreenContextBlocked(),
          }
        )
      );
      if (!delivered) this.clearAttachedCapture(captureId);
      const result = {
        success: delivered,
        delivered,
        mode: "assistant-direct",
        targetLabel: resolvedTarget.label,
        ...(delivered ? {} : { error: "assistant_unavailable", sessionEnded: true }),
      };
      return savedCapture ? { ...result, captureId: savedCapture.id } : result;
    }

    this.delivering = true;
    try {
      const result = await deliverAnnotation({
        pngBuffer,
        existingFilePath: isRegionCrop ? null : savedCapture?.image_path || null,
        transcript,
        target: resolvedTarget,
        autoSubmit,
        newChat,
        clipboardManager: this.clipboardManager,
        textEditMonitor: this.windowManager.textEditMonitor,
        selectionManager: this.windowManager.selectionManager,
        platform: this.platform,
      });
      const withSessionFlag = result?.success ? result : { ...result, sessionEnded: true };
      return savedCapture ? { ...withSessionFlag, captureId: savedCapture.id } : withSessionFlag;
    } finally {
      this.delivering = false;
    }
  }

  dismiss(options = {}) {
    if (!this.window) {
      this._endSession(options);
      return;
    }
    this._send("annotate-window-dismiss");
    this._endSession(options);
  }

  _buildPreviousTarget({ targetPid, appContext, winTarget, linuxTarget, runningWindows }) {
    const matchByWindowId = (list, targetId, numeric = false) => {
      if (targetId == null || targetId === "") return null;
      const matches = (candidate) =>
        candidate != null &&
        candidate !== "" &&
        (numeric
          ? Number(candidate) === Number(targetId)
          : String(candidate).toLowerCase() === String(targetId).toLowerCase());
      for (const win of list) {
        if (matches(win.windowId)) return { win, matchedTitle: win.windowTitles?.[0] || null };
        if (Array.isArray(win.windowEntries)) {
          const entry = win.windowEntries.find((e) => matches(e.windowId));
          if (entry) return { win, matchedTitle: entry.title || null };
        }
      }
      return null;
    };

    let matchedRunning = null;
    let matchedWindowTitle = null;
    if (Number.isInteger(targetPid) && targetPid > 0) {
      matchedRunning = runningWindows.find((w) => w.pid === targetPid) || null;
      matchedWindowTitle = matchedRunning?.windowTitles?.[0] || null;
    } else if (winTarget?.id) {
      const found = matchByWindowId(runningWindows, winTarget.id, false);
      matchedRunning = found?.win || null;
      matchedWindowTitle = found?.matchedTitle || null;
    } else if (linuxTarget?.id) {
      const found = matchByWindowId(runningWindows, linuxTarget.id, true);
      matchedRunning = found?.win || null;
      matchedWindowTitle = found?.matchedTitle || null;
    }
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
    const titles = matchedWindowTitle
      ? [
          matchedWindowTitle,
          ...(matchedRunning?.windowTitles || []).filter((t) => t !== matchedWindowTitle),
        ]
      : matchedRunning?.windowTitles || [];
    return {
      pid,
      windowId,
      bundleId,
      appName,
      exeName: winTarget?.exeName || matchedRunning?.exeName || null,
      windowClass:
        winTarget?.windowClass || linuxTarget?.windowClass || matchedRunning?.windowClass || null,
      isTerminal: Boolean(winTarget?.isTerminal || matchedRunning?.isTerminal),
      windowTitles: titles,
      activeWindowTitle: matchedWindowTitle,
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
    // The constructor option joins every Space but not another app's full-screen
    // one, and setupAlwaysOnTop skips a window already on all workspaces.
    if (this.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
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
      if (this.ready) this._endSession();
      this.ready = false;
    });
    // Esc must close the overlay even when the renderer can't, and dismiss()
    // notifies the renderer so voice capture always tears down cleanly.
    win.webContents.on("before-input-event", (event, input) => {
      if (this.window !== win || input.type !== "keyDown" || input.key !== "Escape") return;
      // Esc during IME composition only cancels the composition.
      if (!input.isComposing && this.isOpen()) {
        event.preventDefault?.();
        this.dismiss();
      }
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.window !== win || details?.reason === "clean-exit") return;
      debugLogger.warn(
        "Annotate window renderer gone; next press recreates it",
        { reason: details?.reason },
        "annotate"
      );
      this._destroy(win);
    });

    this.windowManager.loadWindowContent(win, false, { annotate: "true" }).catch((error) => {
      debugLogger.warn("Failed to load annotate window", { error: error.message }, "annotate");
      if (this.window === win) this._destroy(win);
    });
    return win;
  }

  _showPendingOpen() {
    const win = this.window;
    const payload = this.pendingOpen;
    clearTimeout(this.readyTimer);
    this.readyTimer = null;
    clearTimeout(this.frameReadyTimer);
    this.frameReadyTimer = null;
    this.pendingOpen = null;
    if (!win || win.isDestroyed() || !payload) return;
    // Send the screenshot payload BEFORE showing so the renderer decodes and
    // paints the current frame instead of flashing black or a stale session.
    this.pendingShowSessionId = payload.sessionId;
    win.webContents.send("annotate-window-open", payload);
    this.frameReadyTimer = setTimeout(() => {
      this._revealWindow(payload.sessionId);
    }, FRAME_READY_TIMEOUT_MS);
  }

  _revealWindow(sessionId) {
    clearTimeout(this.frameReadyTimer);
    this.frameReadyTimer = null;
    if (this.pendingShowSessionId !== sessionId) return;
    this.pendingShowSessionId = null;
    const win = this.window;
    if (!win || win.isDestroyed() || this.activeSession?.id !== sessionId) return;
    const elevatePill = Boolean(this.activeSession?.keepAgentPillAbove);
    // When the compact Voice Assistant recording pill should stay visible on
    // top of the crop overlay, place the overlay at `pop-up-menu` (still above
    // the menu bar, Dock, and full-screen apps) and elevate the live recording
    // pill to `screen-saver` so its live waveform stays visible while cropping.
    WindowPositionUtil.setupAlwaysOnTop(win, {
      level: elevatePill && this.platform === "darwin" ? "pop-up-menu" : "screen-saver",
    });
    win.show();
    win.focus();
    win.moveTop?.();
    if (elevatePill) {
      const agentWin = this.windowManager.agentWindow?.window;
      if (agentWin && !agentWin.isDestroyed()) {
        if (!agentWin.isVisible()) {
          agentWin.showInactive?.() ?? agentWin.show();
        }
        WindowPositionUtil.setupAlwaysOnTop(agentWin, { level: "screen-saver" });
        agentWin.moveTop?.();
        this._elevatedAgentWindow = true;
      }
    }
  }

  _restoreElevatedAgentWindow() {
    if (!this._elevatedAgentWindow) return;
    this._elevatedAgentWindow = false;
    const agentWin = this.windowManager.agentWindow?.window;
    if (agentWin && !agentWin.isDestroyed()) {
      WindowPositionUtil.setupAlwaysOnTop(agentWin);
    }
  }

  _getActiveAccountId() {
    return this.databaseManager?.activeAccountId ?? null;
  }

  async _hideAgentWindowIfLinux() {
    if (this.platform !== "linux") return false;
    const agentWin = this.windowManager.agentWindow?.window;
    if (!agentWin || agentWin.isDestroyed() || !agentWin.isVisible()) return false;
    agentWin.hide();
    await new Promise((resolve) => setTimeout(resolve, 60));
    return true;
  }

  _restoreLinuxAgentIfUnchanged(hidAgentForLinux, agentShowGen) {
    if (!hidAgentForLinux) return;
    const wm = this.windowManager;
    if (wm.isQuitting || wm._onboardingActive) return;
    if (agentShowGen !== null && wm.agentWindow?.showGeneration !== agentShowGen) return;
    this._restoreAgentWindow(true, false);
  }

  async _captureDisplayExcludingOwnChrome(targetBounds) {
    const wm = this.windowManager;
    const mainWin = wm.mainWindow;
    const mainVisible = Boolean(mainWin && !mainWin.isDestroyed() && mainWin.isVisible?.());
    let tempProtected = false;
    let hidMainForLinux = false;
    if (mainVisible) {
      if (this.platform === "linux") {
        mainWin.hide();
        hidMainForLinux = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
      } else if (
        !wm._screenContextProtection &&
        !wm._annotateContentProtection &&
        typeof mainWin.setContentProtection === "function"
      ) {
        mainWin.setContentProtection(true);
        tempProtected = true;
      }
    }
    try {
      return await screenContextCapture.captureDisplayForAnnotation(targetBounds);
    } finally {
      if (tempProtected) {
        if (typeof wm._updateMainContentProtection === "function") {
          wm._updateMainContentProtection();
        } else if (mainWin && !mainWin.isDestroyed()) {
          mainWin.setContentProtection(false);
        }
      }
      if (
        hidMainForLinux &&
        mainWin &&
        !mainWin.isDestroyed() &&
        !wm.isQuitting &&
        !wm._onboardingActive
      ) {
        mainWin.showInactive?.() ?? mainWin.show();
      }
    }
  }

  _restoreAgentWindow(restoreHidden, focus) {
    const agent = this.windowManager.agentWindow;
    const agentWin = agent?.window;
    if (!agentWin || agentWin.isDestroyed()) return;
    const wantsFocus = Boolean(focus && agent?.keyboardFocus);
    if (restoreHidden && !agentWin.isVisible()) {
      if (wantsFocus) agentWin.show();
      else agentWin.showInactive?.() ?? agentWin.show();
    }
    if (agentWin.isVisible()) {
      if (wantsFocus) {
        if (this.platform === "linux") agent._focusLinux?.();
        else agentWin.focus();
      } else {
        agentWin.moveTop?.();
      }
    }
  }

  _settlePendingAttach(result, { restoreAgent = true } = {}) {
    const pending = this._pendingAttach;
    if (!pending) return;
    this._pendingAttach = null;
    if (restoreAgent) {
      this._restoreAgentWindow(pending.restoreLinuxHidden, pending.focusAgentOnExit);
    }
    pending.resolve(result);
  }

  _openOverlayWindow({
    mode = "deliver",
    capture,
    targets,
    sourceContext,
    sourceUrlHost,
    initialTargetId = null,
    initialNote = null,
    initialNewChat = null,
    agentRecording = false,
    keepAgentPillAbove = false,
    agentPillClearancePx = null,
  }) {
    const sessionId = crypto.randomUUID();
    this.activeSession = {
      id: sessionId,
      mode,
      targets,
      rawDataUrl: capture.dataUrl,
      width: capture.width,
      height: capture.height,
      sourceContext,
      sourceUrlHost,
      agentRecording,
      keepAgentPillAbove,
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

    const display = screen.getDisplayMatching?.(targetRect) || screen.getPrimaryDisplay?.() || null;
    const workAreaTop = Math.min(
      120,
      Math.max(0, Math.round((display?.workArea?.y ?? targetRect.y) - targetRect.y))
    );
    // Notched MacBooks hide the top ~37-44px center behind the camera housing
    // even when the menu bar auto-hides (workArea.y === bounds.y).
    const topClearance = Math.max(workAreaTop, this.platform === "darwin" ? 40 : 0);
    const topInsetPx = Math.max(20, topClearance + 16);

    this.pendingOpen = {
      sessionId,
      mode,
      screenshot: {
        dataUrl: capture.dataUrl,
        width: capture.width,
        height: capture.height,
        scaleFactor: capture.scaleFactor,
        displayBounds: bounds,
      },
      targets: Array.isArray(targets) ? targets.map(toRendererTarget) : [],
      sourceContext,
      topInsetPx,
      ...(initialTargetId ? { initialTargetId } : {}),
      ...(initialNote ? { initialNote } : {}),
      ...(typeof initialNewChat === "boolean" ? { initialNewChat } : {}),
      ...(agentRecording ? { agentRecording: true } : {}),
      ...(keepAgentPillAbove ? { agentPillElevated: true } : {}),
      ...(typeof agentPillClearancePx === "number" ? { agentPillClearancePx } : {}),
    };
    if (this.ready) {
      this._showPendingOpen();
    } else {
      // A screen-saver-level window with no renderer behind it would trap the
      // screen, so it is shown only once the renderer answers.
      this.readyTimer = setTimeout(() => {
        debugLogger.warn("Annotate renderer did not signal ready, closing", {}, "annotate");
        this._destroy(win);
      }, READY_TIMEOUT_MS);
    }
    return sessionId;
  }

  // Every way a session ends goes through here, so none can leave the voice
  // state recording (which keeps dictation and the agent off the microphone).
  _endSession({ restoreAgent = true, attachResult = null } = {}) {
    this.openGeneration += 1;
    clearTimeout(this.readyTimer);
    this.readyTimer = null;
    clearTimeout(this.frameReadyTimer);
    this.frameReadyTimer = null;
    this.pendingShowSessionId = null;
    this.pendingOpen = null;
    this.activeSession = null;
    this._submitVoiceAfterAttach = false;
    this._applyVoiceState("idle");
    this._hide();
    this._restoreElevatedAgentWindow();
    this._settlePendingAttach(attachResult || { success: false, cancelled: true }, {
      restoreAgent,
    });
  }

  _forget() {
    this._endSession();
    this.window = null;
    this.ready = false;
  }

  _destroy(win) {
    if (this.window === win) this._forget();
    if (win && !win.isDestroyed()) win.destroy();
  }

  _send(channel, payload) {
    if (this.ready && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(channel, payload);
    }
  }

  _hide() {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) win.hide();
  }
}

module.exports = { AnnotateWindowManager };
