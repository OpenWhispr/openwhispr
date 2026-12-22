const { BrowserWindow, ipcMain: electronIpcMain, screen: electronScreen } = require("electron");
const { parseDesktopStep, resolveStepElement } = require("./actionSchema");
const { DesktopAppLauncher } = require("./appLauncher");
const { DesktopApprovalLedger, DesktopExecutor } = require("./desktopExecutor");
const { DesktopObserver } = require("./desktopObserver");
const { desktopPolicyRefusal } = require("./desktopPolicy");
const { DesktopSafetyGate, RollingInputBuffer } = require("./desktopSafetyGate");
const {
  InstantActionError,
  ScrollRepeatState,
  buildInstantSteps,
  isVoiceStopCommand,
  mapCursorToFrame,
  matchInstantVoiceCommand,
} = require("./instantCommands");
const { resolveDesktopPlatform } = require("./keys");
const { KillswitchMonitor } = require("./killswitchMonitor");

const DEFAULT_VIEWPORT_WIDTH = 1280;
const DEFAULT_VIEWPORT_HEIGHT = 800;

function isLiveExecutionMode(mode) {
  return mode === "assist" || mode === "background" || mode === "control";
}

function readLiveScreenFallback(screenApi = electronScreen) {
  if (!screenApi || typeof screenApi.getCursorScreenPoint !== "function") {
    return { cursor: null, viewport: null };
  }
  try {
    const pt = screenApi.getCursorScreenPoint();
    if (!pt || typeof pt.x !== "number" || typeof pt.y !== "number") {
      return { cursor: null, viewport: null };
    }
    const display =
      typeof screenApi.getDisplayNearestPoint === "function"
        ? screenApi.getDisplayNearestPoint(pt)
        : null;
    const bounds = display?.bounds;
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      return {
        cursor: [Math.round(pt.x - bounds.x), Math.round(pt.y - bounds.y)],
        viewport: {
          width: bounds.width,
          height: bounds.height,
          ...(display?.id !== undefined ? { displayId: display.id } : {}),
          monitorBounds: {
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
          },
        },
      };
    }
    return { cursor: [Math.round(pt.x), Math.round(pt.y)], viewport: null };
  } catch {
    return { cursor: null, viewport: null };
  }
}

function registerDesktopAgentIpc({
  ipcMain = electronIpcMain,
  BrowserWindowClass = BrowserWindow,
  screenApi = electronScreen,
  isAllowedSender = () => true,
  getPolicySnapshot = () => ({ success: true, status: "unmanaged", managed: false, policy: null }),
  globeKeyManager = null,
  windowsKeyManager = null,
  appLauncher = null,
  observer = null,
  executor = null,
  approvalLedger = null,
  warmCatalogOnStart = Boolean(process.versions.electron),
  executeStep = null,
  now = () => Date.now(),
} = {}) {
  const killswitch = new KillswitchMonitor();
  const scrollRepeat = new ScrollRepeatState();
  const inputBuffer = new RollingInputBuffer();
  const heldModifiers = new Set();
  const launcher = appLauncher || new DesktopAppLauncher();
  const desktopObserver = observer || new DesktopObserver({ now });
  const desktopExecutor =
    executor ||
    new DesktopExecutor({
      observer: desktopObserver,
      launcher,
      killswitch,
      now,
    });
  const broadcastToWindows = (channel, payload) => {
    const windows =
      typeof BrowserWindowClass?.getAllWindows === "function"
        ? BrowserWindowClass.getAllWindows()
        : [];
    for (const win of windows) {
      if (win && !win.isDestroyed?.() && win.webContents && !win.webContents.isDestroyed?.()) {
        win.webContents.send(channel, payload);
      }
    }
  };

  const approvals =
    approvalLedger ||
    new DesktopApprovalLedger({
      executor: desktopExecutor,
      observer: desktopObserver,
      killswitch,
      onExpired: (payload) => broadcastToWindows("desktop-agent:approval-resolved", payload),
      now,
    });
  const activeGates = new Set();

  if (warmCatalogOnStart) {
    launcher.warmUp().catch(() => {});
  }

  const broadcastEmergencyStop = (payload) => {
    inputBuffer.reset();
    heldModifiers.clear();
    approvals.clearAll();
    for (const gate of activeGates) {
      gate.resetState();
    }
    broadcastToWindows("desktop-agent:emergency-stop", payload);
  };

  killswitch.on("triggered", broadcastEmergencyStop);
  desktopExecutor.on("human_takeover", (payload) => {
    broadcastToWindows("desktop-agent:human-takeover", payload);
  });

  let attachedGlobeKeyManager = null;
  let attachedWindowsKeyManager = null;
  const onNativeEscape = () => {
    killswitch.onEscape(now(), { source: "native" });
  };

  const attachGlobeKeyManager = (manager) => {
    if (attachedGlobeKeyManager && typeof attachedGlobeKeyManager.removeListener === "function") {
      attachedGlobeKeyManager.removeListener("escape-down", onNativeEscape);
    }
    attachedGlobeKeyManager = manager || null;
    if (attachedGlobeKeyManager && typeof attachedGlobeKeyManager.on === "function") {
      attachedGlobeKeyManager.on("escape-down", onNativeEscape);
    }
  };

  const attachWindowsKeyManager = (manager) => {
    if (
      attachedWindowsKeyManager &&
      typeof attachedWindowsKeyManager.removeListener === "function"
    ) {
      attachedWindowsKeyManager.removeListener("escape-down", onNativeEscape);
    }
    attachedWindowsKeyManager = manager || null;
    if (attachedWindowsKeyManager && typeof attachedWindowsKeyManager.on === "function") {
      attachedWindowsKeyManager.on("escape-down", onNativeEscape);
    }
  };

  if (globeKeyManager) attachGlobeKeyManager(globeKeyManager);
  if (windowsKeyManager) attachWindowsKeyManager(windowsKeyManager);

  const runOpenTargetStep = (targetText, { mode, platform, scopedApp }) =>
    launcher.openTarget(targetText, { mode, platform, scopedApp });

  const runLiveStep = async (step, { mode, platform, request, viewport = null }) => {
    if (typeof executeStep === "function") {
      return executeStep(step, {
        mode,
        platform,
        request,
        viewport: viewport || request?.viewport || null,
        launcher,
        executor: desktopExecutor,
      });
    }
    if (step.type === "open") {
      return runOpenTargetStep(step.target, {
        mode,
        platform,
        scopedApp: request?.scopedApp || null,
      });
    }
    if (!desktopObserver.client.isAvailable()) {
      return { ok: false, reason: "executor_unavailable" };
    }
    return desktopExecutor.executeStep(step, {
      mode,
      platform,
      scopedApp: request?.scopedApp || null,
      holdGeneration: request?.holdGeneration ?? null,
      viewport: viewport || request?.viewport || null,
    });
  };

  const registeredChannels = [];
  const registerChannel = (channel, handler) => {
    registeredChannels.push(channel);
    ipcMain.handle(channel, handler);
  };

  registerChannel("desktop-agent:report-escape", async (event) => {
    if (!isAllowedSender(event)) return { triggered: false, stopped: killswitch.stopped };
    const triggered = killswitch.onEscape(now(), { source: "renderer" });
    return { triggered, stopped: killswitch.stopped };
  });

  registerChannel("desktop-agent:get-killswitch-state", async (event) => {
    if (!isAllowedSender(event)) return { stopped: true, reason: "unauthorized" };
    return { stopped: killswitch.stopped, reason: killswitch.reason };
  });

  registerChannel("desktop-agent:reset-killswitch", async (event) => {
    if (!isAllowedSender(event)) return { stopped: killswitch.stopped };
    const wasStopped = killswitch.stopped;
    killswitch.reset();
    desktopExecutor.clearHumanTakeover();
    if (wasStopped) {
      scrollRepeat.clear();
      inputBuffer.reset();
      heldModifiers.clear();
    }
    return { stopped: false };
  });

  registerChannel("desktop-agent:start-observer", async (event, options = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    return desktopObserver.start({
      fps: typeof options?.fps === "number" ? options.fps : 2,
      maxEdge: typeof options?.maxEdge === "number" ? options.maxEdge : 1280,
      scopedApp: options?.scopedApp || null,
      includeElements: options?.includeElements !== false,
    });
  });

  registerChannel("desktop-agent:stop-observer", async (event) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    return desktopObserver.stop();
  });

  registerChannel("desktop-agent:get-observation", async (event, options = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    return desktopObserver.getObservation({
      maxAgeMs: typeof options?.maxAgeMs === "number" ? options.maxAgeMs : 1500,
      forceFresh: Boolean(options?.forceFresh),
      scopedApp: options?.scopedApp,
    });
  });

  registerChannel("desktop-agent:execute-step", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (killswitch.stopped) {
      return { ok: false, reason: "killswitch_active" };
    }

    const platform = resolveDesktopPlatform(request?.platform);
    const mode = request?.mode || "control";
    const live = isLiveExecutionMode(mode);
    const latestElements = desktopObserver.elements.latest();
    const elementMap = latestElements?.byId || null;

    const parsed = parseDesktopStep(request?.step, {
      platform,
      unit: request?.unit || "frame",
      width: request?.viewport?.width || desktopObserver.frames.latest()?.width || null,
      height: request?.viewport?.height || desktopObserver.frames.latest()?.height || null,
      elements: elementMap,
    });

    if (!parsed?.ok) {
      return { ok: false, reason: "invalid_step", error: parsed?.error };
    }

    const step = parsed.step;
    const targetElement = resolveStepElement(step, elementMap);
    const focusedElement =
      latestElements?.focusedElementId && elementMap
        ? elementMap.get(latestElements.focusedElementId) || null
        : null;

    const startGen = killswitch.generation;
    const gate = new DesktopSafetyGate({ mode, platform, inputBuffer, heldModifiers });
    activeGates.add(gate);
    try {
      const assessed = await gate.assessStep(step, {
        userPrompt: request?.userPrompt || "",
        elements: elementMap,
        targetElement,
        focusedElement,
        activeBundleId: request?.activeBundleId || latestElements?.frontmostBundleId || null,
      });
      const verdict = await gate.commitStep(step, assessed, { executeLive: live });

      if (verdict.decision === "deny") {
        return { ok: false, reason: "denied", verdict };
      }

      if (killswitch.stopped || killswitch.generation !== startGen) {
        return { ok: false, reason: "killswitch_active", verdict };
      }

      if (verdict.decision === "confirm") {
        const resolvedFrom =
          step.type === "drag" ? resolveStepElement(step.from, elementMap) : null;
        const resolvedTo = step.type === "drag" ? resolveStepElement(step.to, elementMap) : null;
        const pendingApproval = approvals.createPending({
          step,
          verdict,
          mode,
          platform,
          scopedApp: request?.scopedApp || null,
          holdGeneration: request?.holdGeneration ?? desktopObserver.holdGeneration,
          viewport: request?.viewport || null,
          resolvedElement: targetElement,
          resolvedFrom,
          resolvedTo,
          appName: latestElements?.frontmostApp || null,
        });
        broadcastToWindows("desktop-agent:approval-requested", pendingApproval);
        return {
          ok: false,
          reason: "confirmation_required",
          verdict,
          pendingApproval,
        };
      }

      if (!live) {
        const previewRes = await desktopExecutor.executeStep(step, {
          mode,
          platform,
          scopedApp: request?.scopedApp || null,
          holdGeneration: request?.holdGeneration ?? null,
          viewport: request?.viewport || null,
        });
        return { ...previewRes, verdict };
      }

      const execRes = await runLiveStep(step, { mode, platform, request });
      return { ...execRes, verdict };
    } finally {
      activeGates.delete(gate);
    }
  });

  registerChannel("desktop-agent:confirm-approval", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }

    const res = await approvals.confirm(request?.approvalId, {
      isTrusted: request?.isTrusted === true,
    });
    if (
      res.approved ||
      res.reason === "approval_expired" ||
      res.reason === "killswitch_active" ||
      res.reason === "password_hold_generation_changed"
    ) {
      broadcastToWindows("desktop-agent:approval-resolved", {
        approvalId: request?.approvalId,
        status: res.ok ? "approved" : "failed",
        reason: res.reason || null,
      });
    }
    return res;
  });

  registerChannel("desktop-agent:wait-for-approval", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, status: "failed", reason: "unauthorized" };
    }
    return approvals.waitForResolution(request?.approvalId, {
      timeoutMs: typeof request?.timeoutMs === "number" ? request.timeoutMs : undefined,
    });
  });

  registerChannel("desktop-agent:cancel-approval", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const res = approvals.cancel(request?.approvalId);
    broadcastToWindows("desktop-agent:approval-resolved", {
      approvalId: request?.approvalId,
      status: "cancelled",
    });
    return res;
  });

  registerChannel("desktop-agent:abort-execution", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    approvals.clearAll();
    return desktopExecutor.abortActiveExecution(request?.reason || "aborted");
  });

  registerChannel("desktop-agent:open-target", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }

    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }

    if (killswitch.stopped) {
      return { ok: false, reason: "killswitch_active" };
    }

    const targetText = typeof request?.target === "string" ? request.target.trim() : "";
    if (!targetText) {
      return { ok: false, reason: "invalid_target" };
    }

    const platform = resolveDesktopPlatform(request?.platform);
    const mode = request?.mode || "assist";
    const live = isLiveExecutionMode(mode);

    const parsed = parseDesktopStep({ type: "open", target: targetText }, { platform });
    if (!parsed?.ok) {
      return { ok: false, reason: "invalid_target", error: parsed?.error };
    }

    const startGen = killswitch.generation;
    const gate = new DesktopSafetyGate({ mode, platform, inputBuffer, heldModifiers });
    activeGates.add(gate);
    try {
      const assessed = await gate.assessStep(parsed.step, {
        userPrompt: request?.userPrompt || "",
      });
      const verdict = await gate.commitStep(parsed.step, assessed, { executeLive: live });
      if (verdict.decision !== "allow") {
        let pendingApproval;
        if (verdict.decision === "confirm") {
          pendingApproval = approvals.createPending({
            step: parsed.step,
            verdict,
            mode,
            platform,
            scopedApp: request?.scopedApp || null,
          });
          broadcastToWindows("desktop-agent:approval-requested", pendingApproval);
        }
        return {
          ok: false,
          reason: verdict.decision === "confirm" ? "confirmation_required" : "denied",
          verdict,
          ...(pendingApproval ? { pendingApproval } : {}),
        };
      }
      if (killswitch.stopped || killswitch.generation !== startGen) {
        return { ok: false, reason: "killswitch_active", verdict };
      }

      const openRes = await runOpenTargetStep(parsed.step.target, {
        mode,
        platform,
        scopedApp: request?.scopedApp || null,
      });

      return {
        ...openRes,
        verdict,
      };
    } finally {
      activeGates.delete(gate);
    }
  });

  registerChannel("desktop-agent:evaluate-instant", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { matched: false, isStop: false };
    }

    const rawText = typeof request?.text === "string" ? request.text : "";
    if (isVoiceStopCommand(rawText)) {
      return { matched: false, isStop: true };
    }

    const mode = request?.mode || "preview";
    const platform = resolveDesktopPlatform(request?.platform);
    const latestElSnap = desktopObserver.elements.latest();
    const activeApp =
      request?.scopedApp || request?.activeApp || latestElSnap?.frontmostApp || null;
    const activeBundleId = request?.activeBundleId || latestElSnap?.frontmostBundleId || null;
    const currentNow = now();
    const recentScroll = scrollRepeat.read(currentNow);
    const action = matchInstantVoiceCommand(rawText, {
      lastScroll: recentScroll,
      nowMs: currentNow,
      platform,
      activeApp,
    });

    // In default Assist mode, only `open` instant commands run; OS input shortcuts require an explicit desktop mode.
    if (!action || (mode === "assist" && action.kind !== "open")) {
      return { matched: false, isStop: false };
    }

    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return {
        matched: true,
        isStop: false,
        blockedReason: policyRefusal,
        action,
        steps: [],
        verdicts: [],
        executed: false,
      };
    }

    if (killswitch.stopped) {
      return {
        matched: true,
        isStop: false,
        blockedReason: "killswitch_active",
        action,
        steps: [],
        verdicts: [],
        executed: false,
      };
    }

    const startGen = killswitch.generation;
    const liveScreen =
      !request?.cursor || !request?.viewport ? readLiveScreenFallback(screenApi) : null;
    const viewport = request?.viewport || liveScreen?.viewport || null;
    const width = viewport?.width > 0 ? viewport.width : DEFAULT_VIEWPORT_WIDTH;
    const height = viewport?.height > 0 ? viewport.height : DEFAULT_VIEWPORT_HEIGHT;

    let frameCursor = null;
    if (Array.isArray(request?.cursor) && request.cursor.length === 2) {
      if (viewport && (viewport.cropRegion || request?.displays)) {
        frameCursor = mapCursorToFrame(
          request.cursor[0],
          request.cursor[1],
          viewport,
          request.displays || null
        );
      } else {
        frameCursor = request.cursor;
      }
    } else if (Array.isArray(liveScreen?.cursor) && liveScreen.cursor.length === 2) {
      frameCursor = liveScreen.cursor;
    }

    let rawSteps;
    try {
      rawSteps = buildInstantSteps(action, {
        width,
        height,
        cursor: frameCursor,
        lastScroll: recentScroll,
      });
    } catch (err) {
      if (err instanceof InstantActionError || err?.name === "InstantActionError") {
        return {
          matched: true,
          isStop: false,
          error: err.code || err.message,
          action,
          steps: [],
          verdicts: [],
          executed: false,
        };
      }
      throw err;
    }

    const live = isLiveExecutionMode(mode);
    const gate = new DesktopSafetyGate({
      mode,
      platform,
      inputBuffer,
      heldModifiers,
    });
    activeGates.add(gate);

    const steps = [];
    const verdicts = [];
    let resolvedTarget = null;
    let pendingApproval = null;
    let allExecuted = true;
    let executionReason;

    try {
      for (let idx = 0; idx < rawSteps.length; idx += 1) {
        if (killswitch.stopped || killswitch.generation !== startGen) {
          return {
            matched: true,
            isStop: false,
            blockedReason: "killswitch_active",
            action,
            steps,
            verdicts,
            executed: false,
          };
        }

        const parsed = parseDesktopStep(rawSteps[idx], { width, height, index: idx, platform });
        if (!parsed || !parsed.ok) {
          return {
            matched: true,
            isStop: false,
            error: parsed?.error || "invalid_step",
            action,
            steps,
            verdicts,
            executed: false,
          };
        }

        const step = parsed.step;
        steps.push(step);

        const elementMap = latestElSnap?.byId || null;
        const targetElement = resolveStepElement(step, elementMap);
        const focusedElement =
          latestElSnap?.focusedElementId && elementMap
            ? elementMap.get(latestElSnap.focusedElementId) || null
            : null;
        const assessed = await gate.assessStep(step, {
          userPrompt: rawText,
          elements: elementMap,
          targetElement,
          focusedElement,
          activeBundleId,
        });
        const verdict = await gate.commitStep(step, assessed, { executeLive: live });
        verdicts.push(verdict);

        if (verdict.decision !== "allow") {
          allExecuted = false;
          executionReason = verdict.decision === "confirm" ? "confirmation_required" : "denied";
          if (verdict.decision === "confirm") {
            pendingApproval = approvals.createPending({
              step,
              verdict,
              mode,
              platform,
              scopedApp: request?.scopedApp || null,
              viewport,
              resolvedElement: targetElement,
              appName: activeApp,
            });
            broadcastToWindows("desktop-agent:approval-requested", pendingApproval);
          }
          break;
        }

        if (!live) {
          allExecuted = false;
          if (step.type === "open" && mode === "preview") {
            const previewRes = await runOpenTargetStep(step.target, {
              mode: "preview",
              platform,
              scopedApp: request?.scopedApp || null,
            });
            if (!previewRes?.ok) {
              executionReason = previewRes?.reason || "target_not_found";
              break;
            }
            resolvedTarget = previewRes.target || null;
          }
          executionReason = "preview";
          if (step.type === "scroll") {
            scrollRepeat.record(step.deltaX, step.deltaY, currentNow);
          }
          continue;
        }

        if (killswitch.stopped || killswitch.generation !== startGen) {
          return {
            matched: true,
            isStop: false,
            blockedReason: "killswitch_active",
            action,
            steps,
            verdicts,
            executed: false,
          };
        }

        const execResult = await runLiveStep(step, { mode, platform, request, viewport });

        if (!execResult?.ok) {
          allExecuted = false;
          executionReason = execResult?.reason || "execution_failed";
          break;
        }
        if (execResult.target) {
          resolvedTarget = execResult.target;
        }
        if (step.type === "scroll") {
          scrollRepeat.record(step.deltaX, step.deltaY, currentNow);
        }
      }
    } finally {
      activeGates.delete(gate);
    }

    return {
      matched: true,
      isStop: false,
      action,
      steps,
      verdicts,
      executed: allExecuted && steps.length > 0,
      ...(resolvedTarget ? { resolvedTarget } : {}),
      ...(pendingApproval ? { pendingApproval } : {}),
      ...(executionReason ? { executionReason } : {}),
    };
  });

  const resetSession = () => {
    inputBuffer.reset();
    heldModifiers.clear();
    scrollRepeat.clear();
    approvals.clearAll("session_reset");
    killswitch.reset();
    desktopExecutor.clearHumanTakeover();
    desktopExecutor.abortActiveExecution("session_reset").catch(() => {});
    desktopObserver.stop().catch(() => {});
  };

  const dispose = () => {
    attachGlobeKeyManager(null);
    attachWindowsKeyManager(null);
    heldModifiers.clear();
    killswitch.removeAllListeners();
    approvals.clearAll("disposed");
    desktopExecutor.destroy?.();
    desktopExecutor.removeAllListeners();
    desktopObserver.stop().catch(() => {});
    desktopObserver.destroy?.();
    if (typeof ipcMain?.removeHandler === "function") {
      for (const channel of registeredChannels) {
        ipcMain.removeHandler(channel);
      }
    }
  };

  return {
    killswitch,
    scrollRepeat,
    inputBuffer,
    heldModifiers,
    launcher,
    observer: desktopObserver,
    executor: desktopExecutor,
    approvals,
    attachGlobeKeyManager,
    attachWindowsKeyManager,
    resetSession,
    dispose,
  };
}

module.exports = { registerDesktopAgentIpc, isLiveExecutionMode };
