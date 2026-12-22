const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const {
  app: electronApp,
  BrowserWindow,
  ipcMain: electronIpcMain,
  screen: electronScreen,
} = require("electron");
const { isAnnotationStep, parseDesktopStep, resolveStepElement } = require("./actionSchema");
const { DesktopAppLauncher } = require("./appLauncher");
const { DecisionService } = require("./decisionService");
const {
  DesktopActionRunner,
  detectConnectorFirstRoute,
  isStepLiveExecution,
  showPreviewPointerForStep,
} = require("./desktopActionRunner");
const { DesktopApprovalLedger, DesktopExecutor } = require("./desktopExecutor");
const { DesktopObserver } = require("./desktopObserver");
const { desktopPolicyRefusal } = require("./desktopPolicy");
const { DesktopRoutinesStore } = require("./desktopRoutinesStore");
const { DesktopSafetyGate, RollingInputBuffer } = require("./desktopSafetyGate");
const { GuideOverlayManager, VALID_MODES } = require("./guideOverlayManager");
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
const { MultimodalLiveDesktopTransport } = require("./multimodalLiveTransport");

const DEFAULT_VIEWPORT_WIDTH = 1280;
const DEFAULT_VIEWPORT_HEIGHT = 800;
const IGNORED_RUNNING_APP_NAMES = new Set([
  "openwhispr",
  "open-whispr",
  "electron",
  "loginwindow",
  "dock",
  "windowserver",
  "systemuiserver",
  "controlcenter",
  "notificationcenter",
]);

function execFileText(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: 2500, maxBuffer: 1024 * 1024, windowsHide: true, ...options },
      (err, stdout) => {
        resolve(err || typeof stdout !== "string" ? "" : stdout);
      }
    );
  });
}

function isIgnoredRunningApp(name, bundleId = null) {
  const folded = String(name || "")
    .trim()
    .toLowerCase();
  if (!folded || IGNORED_RUNNING_APP_NAMES.has(folded)) return true;
  if (bundleId) {
    const lowerBundle = String(bundleId).toLowerCase();
    if (
      lowerBundle.includes("openwhispr") ||
      lowerBundle.startsWith("com.github.electron") ||
      lowerBundle === "com.apple.loginwindow"
    ) {
      return true;
    }
  }
  return false;
}

function parseCsvLine(line) {
  const cols = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

async function listRunningUserApps({
  platform = process.platform,
  observedFrontmostApp = null,
} = {}) {
  const byKey = new Map();
  const addCandidate = (rawName, rawBundleId = null) => {
    const name = String(rawName || "").trim();
    const bundleId = rawBundleId ? String(rawBundleId).trim() : null;
    if (isIgnoredRunningApp(name, bundleId)) return;
    const key = name.toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, { name, ...(bundleId ? { bundleId } : {}) });
    }
  };

  if (platform === "darwin") {
    const out = await execFileText("/usr/bin/lsappinfo", ["list"]);
    const blocks = out.split(/\n(?=\s*\d+\)\s+")/);
    for (const block of blocks) {
      if (!block.includes('type="Foreground"')) continue;
      const nameMatch = block.match(/^\s*\d+\)\s+"([^"]+)"/);
      if (!nameMatch) continue;
      const bundleMatch = block.match(/bundleID="([^"]+)"/);
      addCandidate(nameMatch[1], bundleMatch ? bundleMatch[1] : null);
    }
  } else if (platform === "win32") {
    const out = await execFileText("tasklist.exe", ["/V", "/FO", "CSV", "/NH"]);
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const cols = parseCsvLine(line);
      const imageName = (cols[0] || "").replace(/\.exe$/i, "").trim();
      const windowTitle = (cols[8] || "").trim();
      if (
        !imageName ||
        !windowTitle ||
        windowTitle === "N/A" ||
        windowTitle === "OleMainThreadWndName" ||
        windowTitle === "Default IME" ||
        windowTitle === "MSCTFIME UI"
      ) {
        continue;
      }
      addCandidate(imageName);
    }
  } else {
    const out = await execFileText("wmctrl", ["-lx"]);
    for (const rawLine of out.split(/\r?\n/)) {
      const parts = rawLine.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const wmClass = parts[2] || "";
      const className = wmClass.includes(".") ? wmClass.split(".").pop() : wmClass;
      addCandidate(className);
    }
  }

  if (observedFrontmostApp) {
    addCandidate(observedFrontmostApp);
  }

  return Array.from(byKey.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 25);
}

function isLiveExecutionMode(mode, step = null) {
  return isStepLiveExecution(mode, step);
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
  canStreamScreen = () => true,
  getAccountScope = undefined,
  getGeminiApiKey = () => null,
  listApps = listRunningUserApps,
  globeKeyManager = null,
  windowsKeyManager = null,
  appLauncher = null,
  observer = null,
  executor = null,
  approvalLedger = null,
  guideOverlayManager = null,
  decisionService: injectedDecisionService = null,
  actionRunner: injectedActionRunner = null,
  routinesStore: injectedRoutinesStore = null,
  routinesDbPath = null,
  liveTransport: injectedLiveTransport = null,
  allowLoopbackLiveGateway = false,
  completeJson = null,
  warmCatalogOnStart = Boolean(process.versions.electron),
  autoStartObserver = warmCatalogOnStart,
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
  let guideOverlay = null;
  const broadcastToWindows = (channel, payload) => {
    const windows =
      typeof BrowserWindowClass?.getAllWindows === "function"
        ? BrowserWindowClass.getAllWindows()
        : [];
    for (const win of windows) {
      if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) {
        continue;
      }
      if (guideOverlay?.isOverlaySender?.({ sender: win.webContents })) {
        continue;
      }
      win.webContents.send(channel, payload);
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
  guideOverlay =
    guideOverlayManager ||
    new GuideOverlayManager({
      BrowserWindowClass,
      observer: desktopObserver,
      killswitch,
    });
  if (desktopPolicyRefusal(getPolicySnapshot()) === "policy_blocked") {
    guideOverlay.setMode("assist", { scopedApp: null });
  }
  const decisionService = injectedDecisionService || new DecisionService({ completeJson, now });
  const actionRunner =
    injectedActionRunner ||
    new DesktopActionRunner({
      observer: desktopObserver,
      executor: desktopExecutor,
      launcher,
      guideOverlay,
      approvals,
      killswitch,
      decisionService,
      inputBuffer,
      heldModifiers,
      onApprovalRequested: (pendingApproval) =>
        broadcastToWindows("desktop-agent:approval-requested", pendingApproval),
      now,
    });
  const activeGates = new Set();
  let windowActive = true;

  const desiredObserverFps = () => (canStreamScreen() ? 2 : 0);

  if (warmCatalogOnStart) {
    launcher.warmUp().catch(() => {});
  }

  let routinesStore = injectedRoutinesStore;
  const resolveRoutinesDbPath = () => {
    if (routinesDbPath) return routinesDbPath;
    try {
      const userData =
        typeof electronApp?.getPath === "function" ? electronApp.getPath("userData") : null;
      return userData ? path.join(userData, "desktop-routines.db") : ":memory:";
    } catch {
      return ":memory:";
    }
  };
  const getRoutinesStore = () => {
    if (!routinesStore) {
      routinesStore = new DesktopRoutinesStore({ dbPath: resolveRoutinesDbPath(), now });
    }
    return routinesStore;
  };
  const closeRoutinesStore = () => {
    if (routinesStore && !injectedRoutinesStore) {
      routinesStore.close();
      routinesStore = null;
    }
  };
  const deleteAccountRoutines = (accountId, opts = {}) => {
    if (routinesStore) {
      return routinesStore.deleteAccountData(accountId, opts);
    }
    const dbPath = resolveRoutinesDbPath();
    if (dbPath === ":memory:" || !fs.existsSync(dbPath)) {
      return { deletedCount: 0 };
    }
    const tempStore = new DesktopRoutinesStore({ dbPath, now });
    try {
      return tempStore.deleteAccountData(accountId, opts);
    } finally {
      tempStore.close();
    }
  };

  const resolveRoutineAccountId = (request) => {
    if (typeof getAccountScope === "function") {
      const rawScope = getAccountScope();
      const scopeId =
        typeof rawScope === "string"
          ? rawScope
          : rawScope && typeof rawScope === "object" && typeof rawScope.accountId === "string"
            ? rawScope.accountId
            : null;
      return scopeId && scopeId.trim() ? scopeId.trim() : null;
    }
    return typeof request?.accountId === "string" && request.accountId.trim()
      ? request.accountId.trim()
      : null;
  };

  const liveTransport =
    injectedLiveTransport ||
    new MultimodalLiveDesktopTransport({
      observer: desktopObserver,
      actionRunner,
      allowLoopbackGateway: Boolean(allowLoopbackLiveGateway),
      now,
    });

  let activeLiveSessionId = 0;
  let liveSessionSender = null;
  let detachLiveSenderDestroy = null;

  const clearLiveSenderBinding = () => {
    detachLiveSenderDestroy?.();
    detachLiveSenderDestroy = null;
    liveSessionSender = null;
  };

  const emitLiveEvent = (payload) => {
    if (liveSessionSender && !liveSessionSender.isDestroyed?.()) {
      liveSessionSender.send("desktop-agent:live-event", payload);
      return;
    }
    broadcastToWindows("desktop-agent:live-event", payload);
  };

  const forceDisconnectLiveTransport = () => {
    activeLiveSessionId += 1;
    clearLiveSenderBinding();
    if (liveTransport.ws || liveTransport.connected) {
      liveTransport.disconnect().catch(() => {});
    }
  };

  liveTransport.on("audio", (payload) => emitLiveEvent({ type: "audio", ...payload }));
  liveTransport.on("text", (text) => emitLiveEvent({ type: "text", text }));
  liveTransport.on("interrupted", () => emitLiveEvent({ type: "interrupted" }));
  liveTransport.on("turn_complete", () => emitLiveEvent({ type: "turn_complete" }));
  liveTransport.on("close", (payload) => {
    clearLiveSenderBinding();
    emitLiveEvent({ type: "close", ...payload });
  });
  liveTransport.on("error", (err) =>
    emitLiveEvent({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    })
  );

  const enforceActivePolicyOrReset = () => {
    const refusal = desktopPolicyRefusal(getPolicySnapshot());
    if (refusal) {
      forceDisconnectLiveTransport();
      if (refusal === "policy_blocked" && guideOverlay.mode !== "assist") {
        const resetState = guideOverlay.setMode("assist", { scopedApp: null });
        approvals.clearAll("policy_revoked");
        desktopObserver.stop().catch(() => {});
        broadcastToWindows("desktop-agent:mode-changed", resetState);
      }
    }
    return refusal;
  };
  const broadcastEmergencyStop = (payload) => {
    inputBuffer.reset();
    heldModifiers.clear();
    approvals.clearAll();
    forceDisconnectLiveTransport();
    actionRunner.abortActiveBatches();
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

  registerChannel("desktop-agent:get-mode", async (event) => {
    if (!isAllowedSender(event) && !guideOverlay.isOverlaySender(event)) {
      return { mode: "assist", scopedApp: null };
    }
    return guideOverlay.getModeState();
  });

  registerChannel("desktop-agent:set-mode", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    if (request?.mode !== undefined && !VALID_MODES.has(request.mode)) {
      return { ok: false, reason: "invalid_mode" };
    }
    const targetMode = request?.mode ?? guideOverlay.mode;
    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal && targetMode !== "assist") {
      return { ok: false, reason: policyRefusal };
    }
    const nextState = guideOverlay.setMode(request?.mode, {
      scopedApp: request?.scopedApp,
    });
    if (nextState.mode === "assist") {
      approvals.clearAll("mode_assist");
      forceDisconnectLiveTransport();
      if (desktopObserver.client.isRunning) {
        await desktopObserver.stop().catch(() => {});
      }
    } else {
      liveTransport.updateModeState?.(nextState.mode, nextState.scopedApp);
      if (
        (windowActive || liveTransport.connected) &&
        autoStartObserver &&
        desktopObserver.client.isAvailable()
      ) {
        if (!desktopObserver.client.isRunning) {
          void desktopObserver
            .start({
              fps: desiredObserverFps(),
              maxEdge: 1280,
              scopedApp: nextState.scopedApp,
              takeoverArmed: false,
            })
            .catch(() => {});
        } else {
          void desktopObserver
            .configure({
              fps: desiredObserverFps(),
              scopedApp: nextState.scopedApp,
              takeoverArmed: false,
            })
            .catch(() => {});
        }
      } else if (desktopObserver.client.isRunning) {
        await desktopObserver
          .configure({
            fps: desiredObserverFps(),
            scopedApp: nextState.scopedApp,
            takeoverArmed: false,
          })
          .catch(() => {});
      }
    }
    broadcastToWindows("desktop-agent:mode-changed", nextState);
    return { ok: true, ...nextState };
  });

  registerChannel("desktop-agent:list-running-apps", async (event) => {
    if (!isAllowedSender(event)) {
      return { ok: false, apps: [], reason: "unauthorized" };
    }
    const apps = await listApps({
      observedFrontmostApp: desktopObserver.elements.latest()?.frontmostApp || null,
    });
    return { ok: true, apps };
  });

  registerChannel("desktop-agent:set-window-active", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    windowActive = Boolean(request?.active);
    if (!windowActive) {
      guideOverlay.hidePointer();
      if (
        desktopObserver.client.isRunning &&
        guideOverlay.budget.size === 0 &&
        !liveTransport.connected
      ) {
        await desktopObserver.stop().catch(() => {});
      }
      return { ok: true, active: false, streaming: desktopObserver.client.isRunning };
    }

    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (
      !policyRefusal &&
      guideOverlay.mode !== "assist" &&
      autoStartObserver &&
      desktopObserver.client.isAvailable()
    ) {
      if (!desktopObserver.client.isRunning) {
        void desktopObserver
          .start({
            fps: desiredObserverFps(),
            maxEdge: 1280,
            scopedApp: guideOverlay.scopedApp,
            takeoverArmed: false,
          })
          .catch(() => {});
      } else {
        void desktopObserver
          .configure({
            fps: desiredObserverFps(),
            scopedApp: guideOverlay.scopedApp,
            takeoverArmed: false,
          })
          .catch(() => {});
      }
    }
    return { ok: true, active: true, streaming: desktopObserver.client.isRunning };
  });

  registerChannel("desktop-agent:get-guide-state", async (event) => {
    if (!isAllowedSender(event) && !guideOverlay.isOverlaySender(event)) {
      return null;
    }
    return guideOverlay.buildSnapshot();
  });

  registerChannel("desktop-agent:set-guide-interactive", async (event, request = {}) => {
    if (!guideOverlay.isOverlaySender(event) && !isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    return guideOverlay.setInteractive(Boolean(request?.interactive));
  });

  registerChannel("desktop-agent:dismiss-guide-annotation", async (event, request = {}) => {
    if (!guideOverlay.isOverlaySender(event) && !isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    return guideOverlay.dismissAnnotation(request?.id);
  });

  registerChannel("desktop-agent:clear-guide", async (event) => {
    if (!guideOverlay.isOverlaySender(event) && !isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    return guideOverlay.clearAll();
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
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (killswitch.stopped) {
      return { ok: false, reason: "killswitch_active" };
    }

    const platform = resolveDesktopPlatform(request?.platform);
    const mode = request?.mode || guideOverlay.mode || "control";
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
    const live = isLiveExecutionMode(mode, step);
    const targetElement = resolveStepElement(step, elementMap);
    const focusedElement =
      latestElements?.focusedElementId && elementMap
        ? elementMap.get(latestElements.focusedElementId) || null
        : null;

    const startGen = killswitch.generation;
    const gate = new DesktopSafetyGate({
      mode,
      platform,
      inputBuffer,
      heldModifiers,
      riskEvaluator: decisionService.completeJson
        ? decisionService.createSafetyGateEvaluator({
            userPrompt: request?.userPrompt || "",
            activeApp: latestElements?.frontmostApp || "",
            windowTitle: latestElements?.windowTitle || "",
          })
        : null,
    });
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

      if (isAnnotationStep(step)) {
        const guideRes = await guideOverlay.applyAnnotation(step);
        return { ...guideRes, verdict };
      }

      if (!live) {
        const previewRes = await desktopExecutor.executeStep(step, {
          mode,
          platform,
          scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
          holdGeneration: request?.holdGeneration ?? null,
          viewport: request?.viewport || null,
        });
        if (mode === "preview" && previewRes.ok) {
          await showPreviewPointerForStep(
            guideOverlay,
            step,
            targetElement,
            request?.viewport || null
          );
        }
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
    actionRunner.abortActiveBatches();
    return desktopExecutor.abortActiveExecution(request?.reason || "aborted");
  });

  registerChannel("desktop-agent:inspect-region", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (
      !desktopObserver.frames.latest() &&
      !desktopObserver.framesHeld &&
      desktopObserver.client.isAvailable()
    ) {
      await desktopObserver
        .getObservation({ scopedApp: guideOverlay.scopedApp || null })
        .catch(() => null);
    }
    return actionRunner.inspectRegion(request?.rect, {
      unit: request?.unit || "frame",
    });
  });

  registerChannel("desktop-agent:run-plan", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, status: "unauthorized", reason: "unauthorized", executedSteps: [] };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, status: "policy_blocked", reason: policyRefusal, executedSteps: [] };
    }
    if (killswitch.stopped) {
      return {
        ok: false,
        status: "stopped",
        reason: "killswitch_active",
        executedSteps: [],
      };
    }

    const mode = request?.mode || guideOverlay.mode || "control";
    if (!VALID_MODES.has(mode)) {
      return { ok: false, status: "invalid_mode", reason: "invalid_mode", executedSteps: [] };
    }
    if (mode === "assist") {
      return {
        ok: false,
        status: "assist_mode_active",
        reason: "assist_mode_active",
        executedSteps: [],
      };
    }
    const hasExplicitSteps =
      (typeof request?.stepsNdjson === "string" && request.stepsNdjson.trim().length > 0) ||
      (Array.isArray(request?.steps) && request.steps.length > 0);
    if (!hasExplicitSteps) {
      const connectorRoute = detectConnectorFirstRoute(request?.goal || "", {
        connectedIds: request?.connectedIds || [],
        calendarConnected: Boolean(request?.calendarConnected),
        mode,
      });
      if (connectorRoute.preferConnector) {
        return {
          ok: true,
          status: "prefer_connector",
          connectorId: connectorRoute.connectorId,
          summary: connectorRoute.reason,
          executedSteps: [],
          verdicts: [],
        };
      }
    }

    const streamSource =
      typeof request?.stepsNdjson === "string"
        ? request.stepsNdjson
        : Array.isArray(request?.steps)
          ? request.steps
          : "";

    return actionRunner.runStreamedBatch({
      streamSource,
      goal: request?.goal || "",
      mode,
      platform: request?.platform,
      unit: request?.unit || "frame",
      scopedApp: request?.scopedApp ?? guideOverlay.scopedApp ?? null,
      sttMs: typeof request?.sttMs === "number" ? request.sttMs : null,
      truncated: Boolean(request?.truncated),
      maxSteps: typeof request?.maxSteps === "number" ? request.maxSteps : undefined,
    });
  });

  registerChannel("desktop-agent:list-routines", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized", routines: [] };
    }
    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal, routines: [] };
    }
    try {
      return {
        ok: true,
        routines: getRoutinesStore().listRoutines({
          accountId: resolveRoutineAccountId(request),
        }),
      };
    } catch (err) {
      return {
        ok: false,
        reason: "routine_storage_error",
        error: err instanceof Error ? err.message : String(err),
        routines: [],
      };
    }
  });

  registerChannel("desktop-agent:save-routine", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (desktopObserver.framesHeld) {
      return { ok: false, reason: "secret_step_refused" };
    }
    const latestElements = desktopObserver.elements.latest();
    const elementMap = latestElements?.byId || null;
    const focusedElement =
      latestElements?.focusedElementId && elementMap
        ? elementMap.get(latestElements.focusedElementId) || null
        : null;
    const rawSteps = Array.isArray(request?.steps) ? request.steps : request?.steps;
    const enrichedSteps = Array.isArray(rawSteps)
      ? rawSteps.map((entry) => {
          if (!entry || typeof entry !== "object") return entry;
          const rawStep = entry.step && typeof entry.step === "object" ? entry.step : entry;
          const rawMeta = entry.meta && typeof entry.meta === "object" ? { ...entry.meta } : {};
          if (elementMap && rawStep && typeof rawStep === "object") {
            if (!rawMeta.targetElement && typeof rawStep.elementId === "number") {
              rawMeta.targetElement = elementMap.get(rawStep.elementId) || null;
            }
            if (!rawMeta.resolvedFrom && typeof rawStep.from?.elementId === "number") {
              rawMeta.resolvedFrom = elementMap.get(rawStep.from.elementId) || null;
            }
            if (!rawMeta.resolvedTo && typeof rawStep.to?.elementId === "number") {
              rawMeta.resolvedTo = elementMap.get(rawStep.to.elementId) || null;
            }
            if (
              !rawMeta.focusedElement &&
              focusedElement &&
              rawStep.type === "type" &&
              rawStep.elementId === undefined
            ) {
              rawMeta.focusedElement = focusedElement;
            }
          }
          return { step: rawStep, meta: rawMeta };
        })
      : rawSteps;

    try {
      return getRoutinesStore().saveRoutine({
        id: request?.id,
        accountId: resolveRoutineAccountId(request),
        name: request?.name,
        description: request?.description || "",
        scopedApp: request?.scopedApp ?? null,
        platform: request?.platform,
        steps: enrichedSteps,
      });
    } catch (err) {
      return {
        ok: false,
        reason: "routine_storage_error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  registerChannel("desktop-agent:delete-routine", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = desktopPolicyRefusal(getPolicySnapshot());
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    try {
      return getRoutinesStore().deleteRoutine(request?.id, {
        accountId: resolveRoutineAccountId(request),
      });
    } catch (err) {
      return {
        ok: false,
        reason: "routine_storage_error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  registerChannel("desktop-agent:replay-routine", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, status: "unauthorized", reason: "unauthorized", executedSteps: [] };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return {
        ok: false,
        status: "policy_blocked",
        reason: policyRefusal,
        executedSteps: [],
      };
    }
    if (killswitch.stopped) {
      return {
        ok: false,
        status: "stopped",
        reason: "killswitch_active",
        executedSteps: [],
      };
    }
    const mode = request?.mode || guideOverlay.mode || "control";
    if (!VALID_MODES.has(mode)) {
      return { ok: false, status: "invalid_mode", reason: "invalid_mode", executedSteps: [] };
    }
    if (mode === "assist") {
      return {
        ok: false,
        status: "assist_mode_active",
        reason: "assist_mode_active",
        executedSteps: [],
      };
    }
    try {
      return await getRoutinesStore().replayRoutine(request?.idOrName, {
        actionRunner,
        parameters: request?.parameters || {},
        mode,
        accountId: resolveRoutineAccountId(request),
        scopedApp: request?.scopedApp ?? guideOverlay.scopedApp ?? null,
      });
    } catch (err) {
      return {
        ok: false,
        status: "routine_storage_error",
        reason: "routine_storage_error",
        error: err instanceof Error ? err.message : String(err),
        executedSteps: [],
      };
    }
  });

  registerChannel("desktop-agent:start-live-session", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (killswitch.stopped) {
      return { ok: false, reason: "killswitch_active" };
    }
    const mode = request?.mode || guideOverlay.mode || "control";
    if (!VALID_MODES.has(mode)) {
      return { ok: false, reason: "invalid_mode" };
    }
    if (mode === "assist") {
      return { ok: false, reason: "assist_mode_active" };
    }

    const scopedApp = request?.scopedApp ?? guideOverlay.scopedApp ?? null;
    const startKillGen = killswitch.generation;
    const sessionId = ++activeLiveSessionId;
    const resolvedApiKey =
      (typeof request?.apiKey === "string" && request.apiKey.trim()) ||
      (typeof getGeminiApiKey === "function" ? getGeminiApiKey() : null) ||
      undefined;

    try {
      await liveTransport.connect({
        apiKey: resolvedApiKey,
        accessToken: request?.accessToken,
        gatewayUrl: request?.gatewayUrl,
        protocols: request?.protocols,
        model: request?.model,
        mode,
        platform: request?.platform,
        scopedApp,
        voiceName: request?.voiceName,
      });

      if (
        killswitch.stopped ||
        killswitch.generation !== startKillGen ||
        activeLiveSessionId !== sessionId ||
        desktopPolicyRefusal(getPolicySnapshot())
      ) {
        await liveTransport.disconnect().catch(() => {});
        return { ok: false, reason: "session_cancelled" };
      }

      clearLiveSenderBinding();
      const sender = event?.sender || null;
      liveSessionSender = sender;
      if (sender && typeof sender.once === "function") {
        const onDestroyed = () => {
          if (activeLiveSessionId === sessionId) {
            forceDisconnectLiveTransport();
          }
        };
        sender.once("destroyed", onDestroyed);
        detachLiveSenderDestroy = () => {
          sender.removeListener?.("destroyed", onDestroyed);
        };
      }

      if (
        autoStartObserver &&
        desktopObserver.client.isAvailable() &&
        !desktopObserver.client.isRunning
      ) {
        void desktopObserver
          .start({
            fps: desiredObserverFps(),
            maxEdge: 1280,
            scopedApp,
            takeoverArmed: false,
          })
          .catch(() => {});
      }

      return {
        ok: true,
        sessionId,
        connected: liveTransport.connected,
        mode: liveTransport.mode,
        scopedApp: liveTransport.scopedApp,
      };
    } catch (err) {
      return {
        ok: false,
        reason: "live_connect_failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  registerChannel("desktop-agent:stop-live-session", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    if (
      typeof request?.sessionId === "number" &&
      request.sessionId > 0 &&
      request.sessionId !== activeLiveSessionId
    ) {
      return { ok: true, ignoredStaleSession: true };
    }
    activeLiveSessionId += 1;
    clearLiveSenderBinding();
    return liveTransport.disconnect();
  });

  registerChannel("desktop-agent:send-live-audio", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (killswitch.stopped || !liveTransport.connected) {
      return { ok: false, reason: killswitch.stopped ? "killswitch_active" : "not_connected" };
    }
    const pcmBuf =
      typeof request?.pcmBase64 === "string" && request.pcmBase64
        ? Buffer.from(request.pcmBase64, "base64")
        : null;
    if (!pcmBuf || pcmBuf.length === 0) {
      return { ok: false, reason: "empty_audio" };
    }
    const sampleRate = typeof request?.sampleRate === "number" ? request.sampleRate : 16000;
    const sent = liveTransport.sendAudioPcm16(pcmBuf, sampleRate);
    return {
      ok: sent,
      rotationDue: liveTransport.isSessionRotationDue,
    };
  });

  registerChannel("desktop-agent:get-live-session-state", async (event) => {
    if (!isAllowedSender(event)) {
      return { connected: false, rotationDue: false };
    }
    return {
      connected: liveTransport.connected,
      rotationDue: liveTransport.isSessionRotationDue,
      mode: liveTransport.mode,
      scopedApp: liveTransport.scopedApp,
    };
  });

  registerChannel("desktop-agent:open-target", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }

    const policyRefusal = enforceActivePolicyOrReset();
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
    const mode = request?.mode || guideOverlay.mode || "control";

    const parsed = parseDesktopStep({ type: "open", target: targetText }, { platform });
    if (!parsed?.ok) {
      return { ok: false, reason: "invalid_target", error: parsed?.error };
    }

    const live = isLiveExecutionMode(mode, parsed.step);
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

      let observation;
      const observerReady =
        Boolean(desktopObserver.client?.isRunning) ||
        (Boolean(desktopObserver.client?.isAvailable?.()) && platform === resolveDesktopPlatform());
      if (
        openRes?.ok &&
        live &&
        mode !== "assist" &&
        mode !== "background" &&
        (openRes.target?.kind === "app" || openRes.target?.kind === "folder") &&
        observerReady
      ) {
        const scopedApp = request?.scopedApp || null;
        await new Promise((resolve) => setTimeout(resolve, 300));
        let obs = await desktopObserver
          .getObservation({
            forceFresh: true,
            scopedApp,
          })
          .catch(() => null);
        if (obs?.ok && (obs.elements?.length ?? 0) === 0) {
          await new Promise((resolve) => setTimeout(resolve, 450));
          obs =
            (await desktopObserver
              .getObservation({
                forceFresh: true,
                scopedApp,
              })
              .catch(() => null)) || obs;
        }
        if (obs?.ok) {
          observation = {
            activeApp: obs.frontmostApp || null,
            windowTitle: obs.windowTitle || null,
            focusedElementId: obs.focusedElementId ?? null,
            elementCount: obs.elements?.length ?? 0,
            elementSummary: obs.elementSummary || "",
          };
        }
      }

      return {
        ...openRes,
        ...(observation ? { observation } : {}),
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

    // In Assist or Guide mode, only `open` instant commands run directly; Guide routes UI actions to visual annotations.
    if (!action || ((mode === "assist" || mode === "guide") && action.kind !== "open")) {
      return { matched: false, isStop: false };
    }

    const policyRefusal = enforceActivePolicyOrReset();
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
        const live = isLiveExecutionMode(mode, step);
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
          } else if (mode === "preview" && (step.x !== undefined || step.elementId !== undefined)) {
            await showPreviewPointerForStep(guideOverlay, step, targetElement, viewport);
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
    forceDisconnectLiveTransport();
    closeRoutinesStore();
    actionRunner.abortActiveBatches();
    decisionService.clearCache();
    const defaultMode =
      desktopPolicyRefusal(getPolicySnapshot()) === "policy_blocked" ? "assist" : "control";
    const resetState = guideOverlay.setMode(defaultMode, { scopedApp: null });
    guideOverlay.destroy();
    broadcastToWindows("desktop-agent:mode-changed", resetState);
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
    liveTransport.removeAllListeners();
    forceDisconnectLiveTransport();
    closeRoutinesStore();
    actionRunner.abortActiveBatches();
    decisionService.clearCache();
    desktopExecutor.destroy?.();
    guideOverlay.dispose();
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
    guideOverlay,
    decisionService,
    actionRunner,
    liveTransport,
    getRoutinesStore,
    closeRoutinesStore,
    deleteAccountRoutines,
    attachGlobeKeyManager,
    attachWindowsKeyManager,
    resetSession,
    dispose,
  };
}

module.exports = { registerDesktopAgentIpc, isLiveExecutionMode, listRunningUserApps };
