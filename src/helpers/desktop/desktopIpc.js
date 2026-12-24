const { execFile } = require("child_process");
const { randomUUID } = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  app: electronApp,
  BrowserWindow,
  ipcMain: electronIpcMain,
  screen: electronScreen,
} = require("electron");
const { isDesktopControlReleaseEnabled } = require("../../config/desktopControlRelease");
const { isAnnotationStep, parseDesktopStep, resolveStepElement } = require("./actionSchema");
const { DesktopAppLauncher } = require("./appLauncher");
const { DecisionService } = require("./decisionService");
const {
  DesktopActionRunner,
  checkStepObservationStaleness,
  detectConnectorFirstRoute,
  isStepLiveExecution,
  showPreviewPointerForStep,
} = require("./desktopActionRunner");
const {
  DesktopApprovalLedger,
  DesktopExecutor,
  elementIdentity,
  matchesUniqueElement,
} = require("./desktopExecutor");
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
  run = execFileText,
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
    const out = await run("/usr/bin/lsappinfo", ["list"]);
    const blocks = out.split(/\n(?=\s*\d+\)\s+")/);
    for (const block of blocks) {
      if (!block.includes('type="Foreground"')) continue;
      const nameMatch = block.match(/^\s*\d+\)\s+"([^"]+)"/);
      if (!nameMatch) continue;
      const bundleMatch = block.match(/bundleID="([^"]+)"/);
      addCandidate(nameMatch[1], bundleMatch ? bundleMatch[1] : null);
    }
  } else if (platform === "win32") {
    const out = await run("tasklist.exe", ["/V", "/FO", "CSV", "/NH"]);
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
    const out = await run("wmctrl", ["-lx"]);
    for (const rawLine of out.split(/\r?\n/)) {
      const parts = rawLine.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const wmClass = parts[2] || "";
      // wmctrl prints instance.class. The class itself may contain dots.
      const className = wmClass.slice(wmClass.indexOf(".") + 1);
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
  canUseLive = () => true,
  isMeetingRecording = () => false,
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
  completeJson = null,
  warmCatalogOnStart = Boolean(process.versions.electron),
  autoStartObserver = warmCatalogOnStart,
  featureEnabled = undefined,
  executeStep = null,
  now = () => Date.now(),
} = {}) {
  const isFeatureEnabled = () =>
    typeof featureEnabled === "boolean" ? featureEnabled : isDesktopControlReleaseEnabled();
  const activePolicyRefusal = () =>
    isFeatureEnabled() ? desktopPolicyRefusal(getPolicySnapshot()) : "feature_disabled";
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
      canStreamScreen,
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
      onCleared: (payload) => broadcastToWindows("desktop-agent:approval-resolved", payload),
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
  if (!isFeatureEnabled() || desktopPolicyRefusal(getPolicySnapshot()) === "policy_blocked") {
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
  let windowActive = false;
  let execution = new AbortController();
  let controlWarmup = null;
  const canObserve = () =>
    guideOverlay.mode !== "assist" && canStreamScreen() && !activePolicyRefusal();
  const canStreamLive = () =>
    canObserve() && canUseLive() && !killswitch.stopped && !isMeetingRecording();
  let modeRevision = 0;
  const matchesMode = ({ mode, scopedApp, modeRevision: requestedRevision }) =>
    (requestedRevision == null || requestedRevision === modeRevision) &&
    (!mode ||
      mode === guideOverlay.mode ||
      (guideOverlay.mode === "control" && VALID_MODES.has(mode))) &&
    (!guideOverlay.scopedApp || !scopedApp || scopedApp === guideOverlay.scopedApp);

  // Retain only the identities returned to this renderer, never screenshots or text values.
  const observations = new Map();
  const rememberObservation = (event, obs) => {
    const observationId = randomUUID();
    const { frontmostApp, frontmostPid, frontmostBundleId, windowTitle, holdGeneration, frame } =
      obs;
    observations.set(event.sender?.id, {
      observationId,
      offscreenScope: obs.offscreenScope,
      offscreenWindowId: obs.offscreenWindowId,
      frontmostApp,
      frontmostPid,
      frontmostBundleId,
      windowTitle,
      holdGeneration,
      frame: frame && { frameId: frame.frameId, width: frame.width, height: frame.height },
      focusedElementId: obs.focusedElementId,
      elementsById: new Map((obs.elements ?? []).map((el) => [el.id, elementIdentity(el)])),
    });
    return observationId;
  };

  const abortWork = (reason, { abortExecutor = true, keepWarmup = false } = {}) => {
    execution.abort();
    execution = new AbortController();
    if (!keepWarmup) {
      controlWarmup?.abort();
      controlWarmup = null;
    }
    observations.clear();
    approvals.clearAll(reason);
    actionRunner.abortActiveBatches();
    for (const gate of activeGates) gate.resetState();
    // DesktopExecutor also listens for the native emergency stop.
    if (abortExecutor) {
      return desktopExecutor.abortActiveExecution(reason).catch(() => ({ ok: false, reason }));
    }
  };

  if (warmCatalogOnStart && isFeatureEnabled()) {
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
      canStream: canStreamLive,
      abortTurn: abortWork,
      waitForApproval: (id, signal) => approvals.waitForResolution(id, { signal, timeoutMs: 0 }),
      now,
    });

  let activeLiveSessionId = 0;
  let liveSessionSender = null;
  let owner = null;

  const emitLiveEvent = (payload) => {
    if (liveSessionSender && !liveSessionSender.isDestroyed?.()) {
      liveSessionSender.send("desktop-agent:live-event", payload);
    }
  };

  const forceDisconnectLiveTransport = (reason = "") => {
    activeLiveSessionId += 1;
    if (liveSessionSender) emitLiveEvent({ type: "close", code: 1000, reason });
    liveSessionSender = null;
    if (liveTransport.ws || liveTransport.connected) {
      liveTransport.disconnect().catch(() => {});
    }
  };

  const endLiveSessionForMeeting = () => {
    if (!liveSessionSender) return;
    forceDisconnectLiveTransport("meeting");
    void abortWork("meeting");
    if (!windowActive && !guideOverlay.budget.size) void desktopObserver.stop().catch(() => {});
  };

  liveTransport.on("audio", (payload) => emitLiveEvent({ type: "audio", ...payload }));
  liveTransport.on("text", (text) => emitLiveEvent({ type: "text", text }));
  liveTransport.on("interrupted", () => emitLiveEvent({ type: "interrupted" }));
  liveTransport.on("turn_complete", () => emitLiveEvent({ type: "turn_complete" }));
  liveTransport.on("close", (payload) => {
    emitLiveEvent({ type: "close", ...payload });
    liveSessionSender = null;
    void abortWork("live_disconnected");
    if (!windowActive && !guideOverlay.budget.size) void desktopObserver.stop().catch(() => {});
  });
  liveTransport.on("error", (err) =>
    emitLiveEvent({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    })
  );

  const enforceActivePolicyOrReset = () => {
    const refusal = activePolicyRefusal();
    if (refusal) {
      forceDisconnectLiveTransport();
      void abortWork(refusal === "feature_disabled" ? "feature_disabled" : "policy_revoked");
      void desktopObserver.stop().catch(() => {});
      if (
        (refusal === "policy_blocked" || refusal === "feature_disabled") &&
        guideOverlay.mode !== "assist"
      ) {
        const resetState = guideOverlay.setMode("assist", { scopedApp: null });
        broadcastToWindows("desktop-agent:mode-changed", {
          ...resetState,
          modeRevision: ++modeRevision,
        });
      }
    }
    return refusal;
  };
  const syncObserver = ({ stopInactive = true } = {}) => {
    const idle = !windowActive && !guideOverlay.budget.size && !liveTransport.connected;
    if (!canObserve() || (idle && stopInactive)) {
      return desktopObserver.stop().catch(() => {});
    }
    if (!idle && autoStartObserver && desktopObserver.client.isAvailable()) {
      const config = {
        fps: 2,
        maxEdge: 1280,
        includeElements: true,
        scopedApp: guideOverlay.scopedApp,
        takeoverArmed: false,
      };
      void (
        desktopObserver.client.isRunning
          ? desktopObserver.configure(config)
          : desktopObserver.start(config)
      ).catch(() => {});
    }
  };

  const onHelperExit = () => {
    void abortWork("helper_exit", { abortExecutor: false });
    forceDisconnectLiveTransport();
    guideOverlay.clearAll();
    if (!windowActive) void syncObserver();
  };
  desktopObserver.on?.("helper_exit", onHelperExit);

  // WebContents survives reloads. The document that started capture does not.
  const ownerEvents = ["destroyed", "render-process-gone", "did-navigate"];
  const releaseOwner = () => {
    for (const event of ownerEvents) owner?.removeListener?.(event, onOwnerLost);
    owner = null;
    windowActive = false;
  };
  const onOwnerLost = () => {
    releaseOwner();
    liveSessionSender = null;
    forceDisconnectLiveTransport();
    void abortWork("window_closed");
    guideOverlay.clearAll();
    void syncObserver();
  };
  const bindOwner = (sender) => {
    if (owner === sender) return;
    if (owner) onOwnerLost();
    owner = sender;
    for (const event of ownerEvents) owner?.once?.(event, onOwnerLost);
  };

  const refreshScreenConsent = () => {
    if (enforceActivePolicyOrReset()) return;
    if (!canStreamLive()) {
      if (canStreamScreen() && (liveTransport.connected || liveTransport.ws))
        void abortWork("live_disabled");
      forceDisconnectLiveTransport();
    }
    if (!canStreamScreen()) {
      void abortWork("screen_sharing_disabled");
      guideOverlay.clearAll();
    }
    return syncObserver();
  };

  const broadcastEmergencyStop = (payload) => {
    inputBuffer.reset();
    heldModifiers.clear();
    abortWork("emergency_stop", { abortExecutor: false });
    forceDisconnectLiveTransport();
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
    attachedGlobeKeyManager = isFeatureEnabled() ? manager || null : null;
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
    attachedWindowsKeyManager = isFeatureEnabled() ? manager || null : null;
    if (attachedWindowsKeyManager && typeof attachedWindowsKeyManager.on === "function") {
      attachedWindowsKeyManager.on("escape-down", onNativeEscape);
    }
  };

  if (globeKeyManager) attachGlobeKeyManager(globeKeyManager);
  if (windowsKeyManager) attachWindowsKeyManager(windowsKeyManager);

  const runOpenTargetStep = (targetText, { mode, platform, scopedApp }) =>
    launcher.openTarget(targetText, { mode, platform, scopedApp, signal: execution.signal });

  const runLiveStep = async (step, { mode, platform, request, viewport = null, observation }) => {
    if (
      step.type !== "open" &&
      step.type !== "wait" &&
      (observation?.offscreenScope !== desktopObserver.elements.latest()?.offscreenScope ||
        observation?.offscreenWindowId !== desktopObserver.elements.latest()?.offscreenWindowId)
    ) {
      return { ok: false, reason: "active_window_changed" };
    }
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
        scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
      });
    }
    if (!desktopObserver.client.isAvailable()) {
      return { ok: false, reason: "executor_unavailable" };
    }
    return desktopExecutor.executeStep(step, {
      mode,
      platform,
      scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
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
    if (!isAllowedSender(event) || !isFeatureEnabled()) {
      return { triggered: false, stopped: isFeatureEnabled() ? killswitch.stopped : false };
    }
    const triggered = killswitch.onEscape(now(), { source: "renderer" });
    return { triggered, stopped: killswitch.stopped };
  });

  registerChannel("desktop-agent:get-killswitch-state", async (event) => {
    if (!isAllowedSender(event)) return { stopped: true, reason: "unauthorized" };
    if (!isFeatureEnabled()) return { stopped: false, reason: null };
    return { stopped: killswitch.stopped, reason: killswitch.reason };
  });

  registerChannel("desktop-agent:reset-killswitch", async (event) => {
    if (!isAllowedSender(event)) return { stopped: killswitch.stopped };
    if (!isFeatureEnabled()) return { stopped: false };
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
    if (!isFeatureEnabled()) {
      return { mode: "assist", scopedApp: null, modeRevision };
    }
    return { ...guideOverlay.getModeState(), modeRevision };
  });

  registerChannel("desktop-agent:set-mode", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    if (request?.mode !== undefined && !VALID_MODES.has(request.mode)) {
      return { ok: false, reason: "invalid_mode" };
    }
    if (!isFeatureEnabled()) {
      const requestedScope = typeof request?.scopedApp === "string" ? request.scopedApp.trim() : "";
      if ((request?.mode && request.mode !== "assist") || requestedScope) {
        return { ok: false, reason: "feature_disabled" };
      }
      return { ok: true, mode: "assist", scopedApp: null, modeRevision };
    }
    const targetMode = request?.mode ?? guideOverlay.mode;
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal && targetMode !== "assist") {
      return { ok: false, reason: policyRefusal };
    }
    const previous = guideOverlay.getModeState();
    const nextState = guideOverlay.setMode(request?.mode, {
      scopedApp: request?.scopedApp,
    });
    if (previous.mode !== nextState.mode || previous.scopedApp !== nextState.scopedApp) {
      modeRevision++;
      // Changing just the selected app invalidates pending actions, but the
      // static control prefix contains no app name or observation.
      void abortWork("mode_changed", { keepWarmup: previous.mode === nextState.mode });
      forceDisconnectLiveTransport();
    }
    const updated = { ...nextState, modeRevision };
    broadcastToWindows("desktop-agent:mode-changed", updated);
    await syncObserver({
      stopInactive: previous.scopedApp !== nextState.scopedApp || autoStartObserver,
    });
    return { ok: true, ...updated };
  });

  registerChannel("desktop-agent:list-running-apps", async (event) => {
    if (!isAllowedSender(event)) {
      return { ok: false, apps: [], reason: "unauthorized" };
    }
    if (!isFeatureEnabled()) {
      return { ok: false, apps: [], reason: "feature_disabled" };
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
    if (!isFeatureEnabled()) {
      return { ok: true, active: false, streaming: false };
    }
    if (request?.active) bindOwner(event.sender);
    else if (owner && owner !== event.sender) return { ok: false, reason: "not_owner" };
    windowActive = Boolean(request?.active);
    if (!windowActive) {
      guideOverlay.hidePointer();
      if (liveSessionSender) {
        forceDisconnectLiveTransport();
        void abortWork("window_closed");
      }
    }
    await syncObserver();
    return { ok: true, active: windowActive, streaming: desktopObserver.client.isRunning };
  });

  registerChannel("desktop-agent:get-guide-state", async (event) => {
    if ((!isAllowedSender(event) && !guideOverlay.isOverlaySender(event)) || !isFeatureEnabled()) {
      return null;
    }
    return guideOverlay.buildSnapshot();
  });

  registerChannel("desktop-agent:set-guide-interactive", async (event, request = {}) => {
    if (!guideOverlay.isOverlaySender(event) && !isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    if (!isFeatureEnabled()) {
      return { ok: false, reason: "feature_disabled" };
    }
    return guideOverlay.setInteractive(Boolean(request?.interactive));
  });

  registerChannel("desktop-agent:dismiss-guide-annotation", async (event, request = {}) => {
    if (!guideOverlay.isOverlaySender(event) && !isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    if (!isFeatureEnabled()) {
      return { ok: false, reason: "feature_disabled" };
    }
    const result = guideOverlay.dismissAnnotation(request?.id);
    if (!windowActive && !guideOverlay.budget.size) await syncObserver();
    return result;
  });

  registerChannel("desktop-agent:clear-guide", async (event) => {
    if (!guideOverlay.isOverlaySender(event) && !isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    if (!isFeatureEnabled()) {
      return { ok: false, reason: "feature_disabled" };
    }
    const result = guideOverlay.clearAll();
    if (!windowActive) await syncObserver();
    return result;
  });

  registerChannel("desktop-agent:start-observer", async (event, options = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = activePolicyRefusal();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (!canObserve()) return { ok: false, reason: "screen_sharing_disabled" };
    bindOwner(event.sender);
    return desktopObserver.start({
      fps: typeof options?.fps === "number" ? options.fps : 2,
      maxEdge: typeof options?.maxEdge === "number" ? options.maxEdge : 1280,
      scopedApp: guideOverlay.scopedApp || options?.scopedApp || null,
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
    const policyRefusal = activePolicyRefusal();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (!matchesMode(options)) return { ok: false, reason: "mode_changed" };
    if (!canObserve()) return { ok: false, reason: "screen_sharing_disabled" };
    const { signal } = execution;
    const obs = await desktopObserver.getObservation({
      mode: guideOverlay.scopedApp ? guideOverlay.mode : undefined,
      maxAgeMs: typeof options?.maxAgeMs === "number" ? options.maxAgeMs : 1500,
      forceFresh: Boolean(options?.forceFresh),
      scopedApp: guideOverlay.scopedApp || options?.scopedApp,
    });
    if (signal.aborted || !canObserve()) return { ok: false, reason: "aborted" };
    return obs.ok ? { ...obs, observationId: rememberObservation(event, obs) } : obs;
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
    if (!matchesMode(request)) return { ok: false, reason: "mode_changed" };
    if (!canObserve()) return { ok: false, reason: "screen_sharing_disabled" };
    const { signal } = execution;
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
      if (signal.aborted || !canObserve()) return { ok: false, reason: "aborted" };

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
          scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
          holdGeneration: request?.holdGeneration ?? desktopObserver.holdGeneration,
          viewport: request?.viewport || null,
          resolvedElement: targetElement,
          resolvedFrom,
          resolvedTo,
          appName: latestElements?.frontmostApp || null,
          observation: latestElements,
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

      const execRes = await runLiveStep(step, {
        mode,
        platform,
        request,
        observation: latestElements,
      });
      return { ...execRes, verdict };
    } finally {
      activeGates.delete(gate);
    }
  });

  registerChannel("desktop-agent:confirm-approval", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = enforceActivePolicyOrReset();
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
      res.reason === "active_window_changed" ||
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
    if (!isFeatureEnabled()) {
      return { ok: false, status: "failed", reason: "feature_disabled" };
    }
    return approvals.waitForResolution(request?.approvalId, {
      timeoutMs: typeof request?.timeoutMs === "number" ? request.timeoutMs : undefined,
    });
  });

  registerChannel("desktop-agent:cancel-approval", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    if (!isFeatureEnabled()) {
      return { ok: false, reason: "feature_disabled" };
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
    if (!isFeatureEnabled()) {
      return { ok: false, reason: "feature_disabled" };
    }
    const reason = request?.reason || "aborted";
    if ((liveTransport.connected || liveTransport.resuming) && liveTransport.interruptTurn) {
      return liveTransport.interruptTurn(reason);
    }
    return abortWork(reason);
  });

  registerChannel("desktop-agent:inspect-region", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (!matchesMode(request)) return { ok: false, reason: "mode_changed" };
    if (!canObserve()) return { ok: false, reason: "screen_sharing_disabled" };
    const { signal } = execution;
    if (
      !desktopObserver.frames.latest() &&
      !desktopObserver.framesHeld &&
      desktopObserver.client.isAvailable()
    ) {
      await desktopObserver
        .getObservation({ scopedApp: guideOverlay.scopedApp || null })
        .catch(() => null);
    }
    if (signal.aborted || !canObserve()) return { ok: false, reason: "aborted" };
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
      const status = policyRefusal === "feature_disabled" ? "feature_disabled" : "policy_blocked";
      return { ok: false, status, reason: policyRefusal, executedSteps: [] };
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

    if (!canObserve() || !matchesMode(request)) {
      return {
        ok: false,
        status: "stopped",
        reason: !canObserve() ? "screen_sharing_disabled" : "mode_changed",
        executedSteps: [],
      };
    }
    const plannedObservation = request.observationId ? observations.get(event.sender?.id) : null;
    if (request.observationId && request.observationId !== plannedObservation?.observationId) {
      return {
        ok: false,
        status: "stale_observation",
        reason: "observation_expired",
        executedSteps: [],
      };
    }

    let after;
    const result = await actionRunner.runTask({
      signal: execution.signal,
      plannedObservation,
      canExecute: canObserve,
      onAfterObservation: (obs) => {
        after = obs;
        return rememberObservation(event, obs);
      },
      streamSource,
      goal: request?.goal || "",
      mode,
      platform: request?.platform,
      unit: request?.unit || "frame",
      scopedApp: guideOverlay.scopedApp || request?.scopedApp || null,
      sttMs: typeof request?.sttMs === "number" ? request.sttMs : null,
      truncated: Boolean(request?.truncated),
      maxSteps: typeof request?.maxSteps === "number" ? request.maxSteps : undefined,
    });
    // IDs can be reused after a click. Use the pinned identity checked at dispatch,
    // never the element with that number on the resulting page.
    const step = result.executedSteps?.[0];
    const target = plannedObservation?.elementsById.get(step?.elementId);
    if (
      !result.ok ||
      result.status !== "completed_batch" ||
      (mode !== "background" && mode !== "control") ||
      result.executedSteps?.length !== 1 ||
      !target?.name ||
      !plannedObservation.frontmostApp ||
      !canObserve()
    )
      return result;
    // Only a fresh, exact field value can confirm typing. Never interpret
    // formatted screen text or copy the field contents into a receipt.
    if (
      mode === "background" &&
      step.type === "type" &&
      !step.submit &&
      step.text &&
      step.text === request.steps?.[0]?.text &&
      ["Edit", "AXTextField", "AXTextArea"].includes(target.role) &&
      target.subrole !== "AXSecureTextField" &&
      after?.ok &&
      !after.held &&
      plannedObservation.frontmostPid &&
      plannedObservation.frontmostPid === after.frontmostPid &&
      plannedObservation.frontmostApp === after.frontmostApp &&
      plannedObservation.windowTitle === after.windowTitle &&
      plannedObservation.offscreenWindowId === after.offscreenWindowId &&
      plannedObservation.holdGeneration === after.holdGeneration
    ) {
      const field = after.elements.find((el) => el.name === target.name && el.value === step.text);
      if (field && matchesUniqueElement(target, field.id, after.elementsById)) {
        return { ...result, verifiedField: { app: after.frontmostApp, name: target.name } };
      }
    }
    if (
      step.type === "click" &&
      (!step.button || step.button === "left") &&
      !step.modifiers?.length &&
      (target.role === "Button" || target.role === "AXButton")
    ) {
      return {
        ...result,
        clickedButton: { app: plannedObservation.frontmostApp, name: target.name },
      };
    }
    return result;
  });

  registerChannel("desktop-agent:list-routines", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized", routines: [] };
    }
    const policyRefusal = activePolicyRefusal();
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
    if (!matchesMode(request)) return { ok: false, reason: "mode_changed" };
    if (guideOverlay.mode === "guide") {
      return { ok: false, reason: "guide_mode_read_only" };
    }
    const observed = request.observationId ? observations.get(event.sender?.id) : null;
    if (request.observationId && observed?.observationId !== request.observationId) {
      return { ok: false, reason: "observation_expired" };
    }
    const enrichedSteps = [];
    for (const entry of Array.isArray(request.steps) ? request.steps : []) {
      const step = entry?.step ?? entry;
      const meta = { ...entry?.meta };
      if (step?.elementId != null || step?.from?.elementId != null || step?.to?.elementId != null) {
        if (!observed) return { ok: false, reason: "observation_required" };
        const check = checkStepObservationStaleness(step, observed, desktopObserver);
        if (check.stale) return { ok: false, reason: check.reason };
        meta.appIdentity = observed.frontmostBundleId || observed.frontmostApp;
        meta.targetElement = observed.elementsById.get(step.elementId);
        meta.resolvedFrom = observed.elementsById.get(step.from?.elementId);
        meta.resolvedTo = observed.elementsById.get(step.to?.elementId);
      } else if (step?.type === "type") {
        const latest = desktopObserver.elements.latest();
        meta.focusedElement =
          observed?.elementsById.get(observed.focusedElementId) ||
          latest?.byId.get(latest.focusedElementId) ||
          meta.focusedElement;
      }
      enrichedSteps.push({ step, meta });
    }

    try {
      return getRoutinesStore().saveRoutine({
        id: request?.id,
        accountId: resolveRoutineAccountId(request),
        name: request?.name,
        description: request?.description || "",
        scopedApp: request?.scopedApp ?? null,
        platform: resolveDesktopPlatform(),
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
    const policyRefusal = activePolicyRefusal();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    try {
      if (!matchesMode(request)) return { ok: false, reason: "mode_changed" };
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
      const status = policyRefusal === "feature_disabled" ? "feature_disabled" : "policy_blocked";
      return {
        ok: false,
        status,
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
    if (mode === "guide") {
      return {
        ok: false,
        status: "guide_mode_read_only",
        reason: "guide_mode_read_only",
        executedSteps: [],
      };
    }
    if (!canObserve() || !matchesMode(request)) {
      return {
        ok: false,
        status: "stopped",
        reason: !canObserve() ? "screen_sharing_disabled" : "mode_changed",
        executedSteps: [],
      };
    }
    try {
      return await getRoutinesStore().replayRoutine(request?.idOrName, {
        actionRunner,
        signal: execution.signal,
        canExecute: canObserve,
        parameters: request?.parameters || {},
        mode,
        accountId: resolveRoutineAccountId(request),
        scopedApp: guideOverlay.scopedApp || request?.scopedApp || null,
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

    const scopedApp = guideOverlay.scopedApp || request?.scopedApp || null;
    if (isMeetingRecording()) return { ok: false, reason: "meeting-recording" };
    if (!canStreamLive()) return { ok: false, reason: "live_disabled" };
    if (
      mode !== guideOverlay.mode ||
      scopedApp !== guideOverlay.scopedApp ||
      !matchesMode(request)
    ) {
      return { ok: false, reason: "mode_changed" };
    }
    const sender = event.sender;
    if (sender?.isDestroyed?.()) return { ok: false, reason: "session_cancelled" };
    bindOwner(sender);
    if (liveSessionSender) {
      forceDisconnectLiveTransport();
      void abortWork("live_replaced");
    }
    const startKillGen = killswitch.generation;
    const sessionId = ++activeLiveSessionId;
    liveSessionSender = sender;

    try {
      // The renderer selects only the active mode and scope. Credentials and
      // connection settings stay in main and are never paired with a caller's URL.
      await liveTransport.connect({ apiKey: getGeminiApiKey(), mode, scopedApp });

      if (
        killswitch.stopped ||
        killswitch.generation !== startKillGen ||
        activeLiveSessionId !== sessionId ||
        sender?.isDestroyed?.() ||
        liveSessionSender !== sender ||
        !canStreamLive()
      ) {
        if (activeLiveSessionId === sessionId) liveSessionSender = null;
        if (!liveSessionSender) await liveTransport.disconnect().catch(() => {});
        return {
          ok: false,
          reason: isMeetingRecording() ? "meeting-recording" : "session_cancelled",
        };
      }

      void syncObserver();

      return {
        ok: true,
        sessionId,
        connected: liveTransport.connected,
        mode: liveTransport.mode,
        scopedApp: liveTransport.scopedApp,
      };
    } catch (err) {
      if (activeLiveSessionId === sessionId) liveSessionSender = null;
      if (isMeetingRecording()) return { ok: false, reason: "meeting-recording" };
      if (activeLiveSessionId !== sessionId || !canStreamLive()) {
        return { ok: false, reason: "session_cancelled" };
      }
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
    liveSessionSender = null;
    if (liveTransport.connected || liveTransport.ws) void abortWork("live_stopped");
    const result = await liveTransport.disconnect();
    if (!windowActive && !guideOverlay.budget.size) await desktopObserver.stop().catch(() => {});
    return result;
  });

  registerChannel("desktop-agent:send-live-audio", async (event, request = {}) => {
    if (!isAllowedSender(event)) {
      return { ok: false, reason: "unauthorized" };
    }
    const policyRefusal = enforceActivePolicyOrReset();
    if (policyRefusal) {
      return { ok: false, reason: policyRefusal };
    }
    if (!canStreamLive()) {
      void abortWork("live_disabled");
      forceDisconnectLiveTransport();
      return { ok: false, reason: killswitch.stopped ? "killswitch_active" : "live_disabled" };
    }
    if (
      (!liveTransport.connected && !liveTransport.resuming) ||
      event.sender !== liveSessionSender
    ) {
      return { ok: false, reason: "not_connected" };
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
    if (!isFeatureEnabled()) {
      return { connected: false, rotationDue: false, mode: "assist", scopedApp: null };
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

    if (!matchesMode(request)) return { ok: false, reason: "mode_changed" };
    const { signal } = execution;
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
      if (signal.aborted || enforceActivePolicyOrReset()) return { ok: false, reason: "aborted" };
      if (verdict.decision !== "allow") {
        let pendingApproval;
        if (verdict.decision === "confirm") {
          pendingApproval = approvals.createPending({
            step: parsed.step,
            verdict,
            mode,
            platform,
            scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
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
        scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
      });

      let observation;
      let observationId;
      const observerReady =
        Boolean(desktopObserver.client?.isRunning) ||
        (Boolean(desktopObserver.client?.isAvailable?.()) && platform === resolveDesktopPlatform());
      if (
        openRes?.ok &&
        !signal.aborted &&
        canObserve() &&
        live &&
        mode !== "assist" &&
        mode !== "background" &&
        (openRes.target?.kind === "app" || openRes.target?.kind === "folder") &&
        observerReady
      ) {
        const scopedApp = request?.scopedApp || guideOverlay.scopedApp || null;
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (signal.aborted || !canObserve()) return { ...openRes, verdict };
        let obs = await desktopObserver
          .getObservation({
            forceFresh: true,
            scopedApp,
          })
          .catch(() => null);
        if (obs?.ok && (obs.elements?.length ?? 0) === 0) {
          await new Promise((resolve) => setTimeout(resolve, 450));
          if (signal.aborted || !canObserve()) return { ...openRes, verdict };
          obs =
            (await desktopObserver
              .getObservation({
                forceFresh: true,
                scopedApp,
              })
              .catch(() => null)) || obs;
        }
        if (obs?.ok && !signal.aborted && canObserve()) {
          observationId = rememberObservation(event, obs);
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
        ...(observation ? { observation, observationId } : {}),
        verdict,
      };
    } finally {
      activeGates.delete(gate);
    }
  });

  registerChannel("desktop-agent:evaluate-instant", async (event, request = {}) => {
    if (!isAllowedSender(event) || !isFeatureEnabled()) {
      return { matched: false, isStop: false };
    }

    const rawText = typeof request?.text === "string" ? request.text : "";
    if (isVoiceStopCommand(rawText)) {
      return { matched: false, isStop: true };
    }

    const { signal } = execution;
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

    if (!matchesMode(request)) return { matched: false, isStop: false };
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
        if (signal.aborted || enforceActivePolicyOrReset()) {
          allExecuted = false;
          executionReason = "aborted";
          break;
        }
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
              scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
              viewport,
              resolvedElement: targetElement,
              appName: activeApp,
              observation: latestElSnap,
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
              scopedApp: request?.scopedApp || guideOverlay.scopedApp || null,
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

        const execResult = await runLiveStep(step, {
          mode,
          platform,
          request,
          viewport,
          observation: latestElSnap,
        });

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
    releaseOwner();
    inputBuffer.reset();
    heldModifiers.clear();
    scrollRepeat.clear();
    void abortWork("session_reset");
    forceDisconnectLiveTransport();
    closeRoutinesStore();
    decisionService.clearCache();
    const defaultMode =
      !isFeatureEnabled() || desktopPolicyRefusal(getPolicySnapshot()) === "policy_blocked"
        ? "assist"
        : "control";
    const resetState = guideOverlay.setMode(defaultMode, { scopedApp: null });
    guideOverlay.destroy();
    broadcastToWindows("desktop-agent:mode-changed", {
      ...resetState,
      modeRevision: ++modeRevision,
    });
    killswitch.reset();
    desktopExecutor.clearHumanTakeover();
    desktopObserver.stop().catch(() => {});
  };

  const dispose = () => {
    releaseOwner();
    desktopObserver.removeListener?.("helper_exit", onHelperExit);
    attachGlobeKeyManager(null);
    attachWindowsKeyManager(null);
    heldModifiers.clear();
    killswitch.removeAllListeners();
    void abortWork("disposed");
    liveTransport.removeAllListeners();
    forceDisconnectLiveTransport();
    closeRoutinesStore();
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
    refreshScreenConsent,
    controlWarmupSignal(event) {
      if (
        !isAllowedSender(event) ||
        (guideOverlay.mode !== "control" && guideOverlay.mode !== "background") ||
        killswitch.stopped ||
        !canObserve()
      )
        return null;
      controlWarmup ??= new AbortController();
      return controlWarmup.signal;
    },
    endLiveSessionForMeeting,
    resetSession,
    dispose,
  };
}

module.exports = { registerDesktopAgentIpc, isLiveExecutionMode, listRunningUserApps };
