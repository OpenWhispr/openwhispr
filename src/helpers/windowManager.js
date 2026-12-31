const { app, screen, BrowserWindow, dialog, ipcMain } = require("electron");
const debugLogger = require("./debugLogger");
const tokenStore = require("./tokenStore");
const accountScopeBinding = require("./accountScopeBinding");
const {
  describeMeetingNote,
  meetingDestinationContext,
} = require("./meetingNotificationDestination");
const { createLinuxWindowInputRegion } = require("./linuxWindowInputRegion");
const { getLinuxSessionInfo } = require("./linuxSession");
const { createWin32WindowShape } = require("./win32WindowShape");
// Aliased: this class has an openExternalUrl method wrapping the helper.
const { openExternalUrl: openUrlInExternalBrowser } = require("./externalUrlOpener");
const HotkeyManager = require("./hotkeyManager");
const { isGlobeLikeHotkey } = HotkeyManager;
const { isValidTransformId } = require("./transformSlots");
const DragManager = require("./dragManager");
const MainWindowPlacementCoordinator = require("./mainWindowPlacementCoordinator");
const { plasmaWorkAreas } = require("./plasmaWorkAreas");
const MenuManager = require("./menuManager");
const DevServerManager = require("./devServerManager");
const {
  isAllowedAppNavigation,
  isExternalBrowserUrl,
  isExternalOpenUrl,
} = require("./navigationGuard");
const { pathToFileURL } = require("url");
const dockManager = require("./dockManager");
const { i18nMain } = require("./i18nMain");
const { isSavingBeforeQuit } = require("./quitSave");
const { MAIN_WINDOW_LOAD_STAGE } = require("./windowsSandboxStartup");
const { NotificationDismissTimer, getNotificationTimeoutMs } = require("./notificationTimer");
const {
  DICTATION_LIFECYCLE,
  normalizeDictationLifecycle,
  shouldIgnoreDictationHotkey,
  isDictationRecording,
} = require("./dictationLifecycle");
const { DEV_SERVER_PORT } = DevServerManager;
const DRAG_MOVE_TOLERANCE_PX = 5;
// Fractional DPI can round getBounds() outward by up to 2 DIPs (see win32WindowShape.js).
const BASE_SIZE_TOLERANCE_DIP = 2;
const DISPLAY_EVENTS = ["display-metrics-changed", "display-removed", "display-added"];
const IDLE_SCREEN_FOLLOW_INTERVAL_MS = 400;
const PARKED_CURSOR_WAKE_DISTANCE_PX = 24;
const ERR_ABORTED = -3;
const {
  MAIN_WINDOW_CONFIG,
  CONTROL_PANEL_CONFIG,
  ONBOARDING_WINDOW_SIZES,
  NOTIFICATION_WINDOW_CONFIG,
  fitMeetingNotificationWindow,
  fitAssistantContentWindowToWorkArea,
  fitDictationErrorContentWindowToWorkArea,
  fitDictationErrorWindowToWorkArea,
  resolveHorizontalWindowDirection,
  WINDOW_SIZES,
  WindowPositionUtil,
} = require("./windowConfig");
// The collapsed prompt card, inset 4px inside the notification window.
const MEETING_NOTIFICATION_CARD_REGION = Object.freeze({
  x: 4,
  y: 4,
  width: NOTIFICATION_WINDOW_CONFIG.width - 8,
  height: NOTIFICATION_WINDOW_CONFIG.height - 8,
});
const { centeredBounds, clampedBounds } = require("./onboardingWindowBounds");
const { ONBOARDING_DEMO_KINDS, isOnboardingInputAllowed } = require("./onboardingInputPolicy");
const { createHotkeyRepeatGate } = require("./hotkeyRepeatGate");

// The renderer asks for a window mode per onboarding step; each one names its
// size in ONBOARDING_WINDOW_SIZES. "restore" is handled separately.
const ONBOARDING_WINDOW_SIZE_KEYS = {
  compact: "COMPACT",
  expanded: "EXPANDED",
  "local-setup": "LOCAL_SETUP",
};

class WindowManager {
  constructor() {
    this.mainWindow = null;
    this.controlPanelWindow = null;
    this._settingsHost = null;
    this._pendingSettingsOpen = null;
    this._pendingSettingsSection = null;
    this._settingsBlocked = false;
    this._settingsRequestId = 0;
    this._settingsDocumentId = 0;
    this._resizeMaskTokenCounter = 0;
    this._controlPanelVisibilityTimer = null;
    this._onboardingRestoreBounds = null;
    this._onboardingWindowMode = null;
    this._onboardingWindowState = null;
    // Fail closed until AppRouter has resolved persisted onboarding state and
    // committed the normal app. This covers the startup gap before React mounts.
    this._onboardingActive = true;
    this._onboardingDemoKind = null;
    // Set by IPCHandlers so its demo session dies with the demo kind on every
    // teardown path (id-matched end, onboarding exit, control panel closed).
    this.onOnboardingDemoTeardown = null;
    // Main observes accepted transitions for cleanup residency and the tray.
    this.onDictationStateChanged = null;
    // Set by IPCHandlers: the org-policy refusal of meeting recording, or null.
    this.getMeetingRecordingRefusal = () => null;
    // Set by IPCHandlers: the same refusal, fetching the policy if it hasn't loaded.
    this.resolveMeetingRecordingRefusal = async () => null;
    // Set by main.js: an app started to the tray creates no control panel.
    this.startedMinimized = false;
    this.notificationWindow = null;
    this._meetingNotificationOwner = null;
    this.meetingRecentDestinations = [];
    this._notificationDismissTimer = new NotificationDismissTimer(() => {
      // Dismiss first: a prompt raised from the timeout handler must not be
      // closed by this dismissal. The engine is not told the card closed either —
      // handleNotificationTimeout below settles this expiry, and a close report
      // here would flush the queue into a card that handler is about to clear.
      this.dismissMeetingNotification({ notifyEngine: false });
      this.meetingDetectionEngine?.handleNotificationTimeout();
    });
    this.notificationPrefs = {
      notificationsEnabled: true,
      notifyMeetingDetection: true,
      notifyCalendarReminders: true,
    };
    this.tray = null;
    // Set by main.js: the assistant's own window (agentWindowManager.js).
    this.agentWindow = null;
    // Set by main.js: the full-screen annotation overlay (annotateWindowManager.js).
    this.annotateWindow = null;
    this.hotkeyManager = new HotkeyManager();
    this.dragManager = new DragManager({ startThresholdPx: DRAG_MOVE_TOLERANCE_PX });
    this._mainWindowPlacementCoordinator = new MainWindowPlacementCoordinator();
    this.isQuitting = false;
    this.loadErrorShown = false;
    this.macCompoundPushState = null;
    this.winPushState = null;
    this._nativeKeyListenersReady = false;
    this._cachedActivationMode = "tap";
    this._cachedVoiceAgentActivationMode = "tap";
    this._onResetNativePushState = null;
    this._floatingIconAutoHide = false;
    this._panelStartPosition = "bottom-right";
    this._activeHorizontalDirection = null;
    this._mainWindowInteractive = false;
    this._idleScreenFollowTimer = null;
    this._parkedCursorPoint = null;
    this._isDictatingToggle = false;
    this._dictationLifecycleState = DICTATION_LIFECYCLE.IDLE;
    this._dictationAttempt = null;
    this._externalStartPending = false;
    this._externalStartTimer = null;
    this._pendingMeetingNoteNavigation = null;
    this._pendingNoteNavigation = null;

    app.on("before-quit", () => {
      if (isSavingBeforeQuit()) return;
      this.isQuitting = true;
      this._stopIdleScreenFollow();
      this.hotkeyManager.unregisterAll();
    });
  }

  // Startup passes reportInitialLoadFailure: false and reports a failed first
  // load itself (main.js reportStartupFailure, #2555), so the user sees one
  // dialog that explains it rather than this generic one on top.
  async createMainWindow({ reportInitialLoadFailure = true } = {}) {
    let initialLoadPending = true;
    // The agent window anchors above a center-docked dictation pill, so it
    // follows once the pill has moved.
    void plasmaWorkAreas.start(async () => {
      await this._reanchorMainWindow();
      this.agentWindow?.refit();
    });
    const display = this._getCursorDisplay() || screen.getPrimaryDisplay();
    const position = this._getDesiredMainWindowBounds(display);

    this.mainWindow = new BrowserWindow({
      ...MAIN_WINDOW_CONFIG,
      ...position,
      title: i18nMain.t("window.voiceRecorderTitle"),
    });

    this.setMainWindowInteractivity(false);
    this._updateMainContentProtection();
    this.registerMainWindowEvents();
    this.registerExternalLinkHandlers(this.mainWindow, false);

    // Register load event handlers BEFORE loading to catch all events
    this.mainWindow.webContents.on(
      "did-fail-load",
      async (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        if (
          process.env.NODE_ENV === "development" &&
          validatedURL &&
          validatedURL.includes(`localhost:${DEV_SERVER_PORT}`)
        ) {
          setTimeout(async () => {
            const isReady = await DevServerManager.waitForDevServer();
            if (isReady) {
              this.mainWindow.reload();
            }
          }, 2000);
        } else if (reportInitialLoadFailure || !initialLoadPending) {
          this.showLoadFailureDialog(
            i18nMain.t("window.voiceRecorderTitle"),
            errorCode,
            errorDescription,
            validatedURL
          );
        }
      }
    );

    const dictationContents = this.mainWindow.webContents;
    const releaseDictation = () => {
      if (this.mainWindow?.webContents === dictationContents) {
        this.setDictationLifecycleState(DICTATION_LIFECYCLE.IDLE);
      }
    };
    dictationContents.on("did-navigate", releaseDictation);
    dictationContents.on("render-process-gone", releaseDictation);
    dictationContents.on("destroyed", releaseDictation);
    this.mainWindow.webContents.on("did-finish-load", () => {
      // A reload has not resolved its route yet. AppRouter releases this gate
      // after it renders the normal app; fresh onboarding keeps it active.
      this.setOnboardingActive(true);
      this.endOnboardingDemo();
      this.mainWindow.setTitle(i18nMain.t("window.voiceRecorderTitle"));
      this.enforceMainWindowOnTop();
      this._notifyMainWindowHorizontalDirection();
    });

    try {
      await this.loadMainWindow();
    } catch (error) {
      // Lets the startup failure handler tell this load from any other step.
      if (error && typeof error === "object") error.startupStage = MAIN_WINDOW_LOAD_STAGE;
      throw error;
    } finally {
      initialLoadPending = false;
    }
    await this.initializeHotkey();
    this.dragManager.setTargetWindow(this.mainWindow);
    MenuManager.setupMainMenu(() => this.openSettings());
  }

  _updateMainContentProtection() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.setContentProtection?.(
      Boolean(this._screenContextProtection || this._annotateContentProtection)
    );
  }

  setScreenContextProtection(enabled) {
    this._screenContextProtection = Boolean(enabled);
    this._updateMainContentProtection();
  }

  setAnnotateContentProtection(enabled) {
    this._annotateContentProtection = Boolean(enabled);
    this._updateMainContentProtection();
  }

  // blur() leaves X focus on the Linux pill, and GNOME hands focus back to the
  // previous app only when the focused override-redirect window unmaps. A hidden
  // pill holds no focus, and remapping it would undo whatever hid it.
  returnLinuxKeyboardFocus() {
    const win = this.mainWindow;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    win.hide();
    win.showInactive();
  }

  setMainWindowInteractivity(shouldCapture) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    this._mainWindowInteractive = Boolean(shouldCapture);

    if (process.platform === "win32") {
      // Windows click-through forwarding is unreliable for this floating panel.
      this.mainWindow.setIgnoreMouseEvents(false);
      return;
    }

    if (process.platform === "linux") {
      // Native capture is the fallback when the input-region helper is unavailable.
      this.mainWindow.setIgnoreMouseEvents(!shouldCapture);
    } else if (shouldCapture) {
      this.mainWindow.setIgnoreMouseEvents(false);
    } else {
      this.mainWindow.setIgnoreMouseEvents(true, { forward: true });
    }
  }

  _mainWindowInputRegion() {
    const win = this.mainWindow;
    if (this._linuxWindowInputRegion?.window !== win) {
      this._linuxWindowInputRegion?.stop();
      this._linuxWindowInputRegion = { window: win, ...createLinuxWindowInputRegion(win) };
    }
    return this._linuxWindowInputRegion;
  }

  _win32MainWindowShape() {
    const win = this.mainWindow;
    if (this._win32WindowShape?.window !== win) {
      this._win32WindowShape = { window: win, ...createWin32WindowShape(win) };
    }
    return this._win32WindowShape;
  }

  async setMainWindowInputRegion(region) {
    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return false;
    if (process.platform === "win32") {
      const visible = win.isVisible() && !win.isMinimized();
      // A hidden pill shows whole; the renderer shapes it again once shown.
      this._win32MainWindowShape().set(visible ? region : null);
      return visible;
    }
    if (process.platform !== "linux") return false;
    this._mainWindowInteractive = region === null;
    try {
      // Electron reapplies this flag on every bounds, state and theme change. Clear it for
      // full-window input and let the helper set the exact clickable area for a collapsed pill.
      win.setIgnoreMouseEvents(region !== null);
      await this._mainWindowInputRegion().set(region);
      return !win.isDestroyed() && win.isVisible() && !win.isMinimized();
    } catch (error) {
      // The writer rejects after its process closes, so an old shape cannot
      // overwrite this fallback and leave native hover unreachable.
      if (!win.isDestroyed()) win.setIgnoreMouseEvents(false);
      throw error;
    }
  }

  // Every token or account change retires the prompt first, so only the
  // current binding has to agree with the database's account.
  hasMeetingNotificationScope() {
    const database = this.meetingDetectionEngine?.databaseManager;
    if (!database) return false;
    const state = tokenStore.getState();
    // A token without a valid binding scopes like no token (signed out).
    const boundAccountId = state.token
      ? (accountScopeBinding.resolveActiveAccountScope({
          ...state,
          binding: accountScopeBinding.read(),
        })?.accountId ?? null)
      : null;
    return boundAccountId === database.activeAccountId;
  }

  captureMeetingNotificationOwner(sender) {
    const owner = this._meetingNotificationOwner;
    return owner && owner.window.webContents === sender && this.isMeetingNotificationOwner(owner)
      ? owner
      : null;
  }

  isMeetingNotificationOwner(owner) {
    return Boolean(
      owner &&
      owner === this._meetingNotificationOwner &&
      !owner.window.isDestroyed() &&
      !this._onboardingActive &&
      owner.detection &&
      this.meetingDetectionEngine?.activeDetections?.get(owner.prompt.detectionId) ===
        owner.detection &&
      this.hasMeetingNotificationScope()
    );
  }

  retireMeetingNotificationScope() {
    this.meetingRecentDestinations = [];
    this._pendingMeetingNoteNavigation = null;
    this._cancelMeetingNavigation("STALE_NOTIFICATION");
    const owner = this._meetingNotificationOwner;
    this.meetingDetectionEngine?.retireNotificationScope(owner?.shown ? null : owner?.detection);
    this.dismissMeetingNotification({ notifyEngine: false });
  }

  updateMeetingNotificationPause(owner) {
    if (owner !== this._meetingNotificationOwner) return;
    if (owner.pointerInside || owner.mode !== "closed" || owner.responseInFlight) {
      this._notificationDismissTimer.pause();
    } else this._notificationDismissTimer.resume();
  }

  setNotificationInteractivity(sender, interactive) {
    const win = this.notificationWindow;
    if (!win || win.isDestroyed() || sender !== win.webContents) return;
    if (process.platform !== "linux") win.setIgnoreMouseEvents(!interactive, { forward: true });
    const owner = this._meetingNotificationOwner;
    owner.pointerInside = interactive;
    this.updateMeetingNotificationPause(owner);
  }

  setMeetingNotificationSurface(owner, state) {
    if (!this.isMeetingNotificationOwner(owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    if (
      !state ||
      !Number.isSafeInteger(state.revision) ||
      state.revision <= owner.layoutRevision ||
      !["closed", "list", "form"].includes(state.mode) ||
      !["request", "release", "keep"].includes(state.focus) ||
      !Number.isFinite(state.contentHeight) ||
      state.contentHeight <= 0 ||
      state.contentHeight > 4096 ||
      !Array.isArray(state.regions) ||
      !state.regions.length ||
      state.regions.length > 16 ||
      state.regions.some(
        (r) =>
          !r ||
          ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
          r.x < 0 ||
          r.y < 0 ||
          r.width <= 0 ||
          r.height <= 0 ||
          r.x + r.width > NOTIFICATION_WINDOW_CONFIG.width ||
          r.y + r.height > 4096
      )
    ) {
      return { success: false, code: "INVALID_REQUEST" };
    }
    const win = owner.window;
    const display = plasmaWorkAreas.resolve(screen.getDisplayMatching(win.getBounds()));
    const bounds = fitMeetingNotificationWindow(
      state.contentHeight,
      display.workArea || display.bounds
    );
    const regions = state.regions
      .map((r) => ({
        x: Math.min(Math.round(r.x), bounds.width),
        y: Math.min(Math.round(r.y), bounds.height),
        width: Math.max(0, Math.min(Math.ceil(r.width), bounds.width - Math.round(r.x))),
        height: Math.max(0, Math.min(Math.ceil(r.height), bounds.height - Math.round(r.y))),
      }))
      .filter((r) => r.width > 0 && r.height > 0);
    if (!regions.length) return { success: false, code: "INVALID_REQUEST" };
    owner.layoutRevision = state.revision;
    owner.mode = state.mode;
    owner.surface = state;
    const previousBounds = win.getBounds();
    if (Object.keys(bounds).some((key) => bounds[key] !== previousBounds[key]))
      win.setBounds(bounds);
    if (process.platform === "linux") win.setShape(regions);
    if (state.focus === "request" && state.mode !== "closed") {
      if (process.platform !== "linux") win.setFocusable(true);
      // macOS panels need show() to activate after becoming focusable. Only an
      // explicit chooser action reaches here; measurement never raises them.
      win.show();
      win.focus();
    } else if (state.focus === "release") {
      // macOS blur orders the window out and back, blinking the whole card.
      // Keep it visible while disabling input focus.
      if (process.platform !== "darwin") win.blur();
      if (process.platform !== "linux") win.setFocusable(false);
    }
    const cursor = screen.getCursorScreenPoint();
    owner.pointerInside = regions.some(
      (r) =>
        cursor.x >= bounds.x + r.x &&
        cursor.x < bounds.x + r.x + r.width &&
        cursor.y >= bounds.y + r.y &&
        cursor.y < bounds.y + r.y + r.height
    );
    if (process.platform !== "linux")
      win.setIgnoreMouseEvents(!owner.pointerInside, { forward: true });
    this.updateMeetingNotificationPause(owner);
    return {
      success: true,
      value: {
        width: bounds.width,
        height: bounds.height,
        maxHeight: fitMeetingNotificationWindow(512, display.workArea || display.bounds).height,
      },
    };
  }

  resizeMainWindow(sizeKey) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, message: i18nMain.t("window.unavailable") };
    }
    return this._enqueueMainWindowMutation(() => this._performMainWindowResize(sizeKey));
  }

  resizeAssistantWindowToContent(surfaceHeight) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, message: i18nMain.t("window.unavailable") };
    }

    return this._enqueueMainWindowMutation(() =>
      this._performMainWindowResize("ASSISTANT_CONTENT", { surfaceHeight })
    );
  }

  resizeDictationErrorWindowToContent(surfaceHeight) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, message: i18nMain.t("window.unavailable") };
    }

    return this._enqueueMainWindowMutation(() =>
      this._performMainWindowResize("DICTATION_ERROR_CONTENT", { surfaceHeight })
    );
  }

  // Deliberate moves are not anchored resizes: the renderer must drop any live
  // resize mask rather than hold a translation against invalidated bounds.
  _clearRendererResizeMask() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("main-window-will-resize", { anchor: "none" });
  }

  async _prepareRendererForMainWindowResize(bounds, anchor) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    // The renderer must install screen-space anchor compensation before
    // setBounds reaches the OS compositor. Without this handshake, Windows
    // and macOS can paint the new viewport size one frame before the
    // corresponding window position, which visibly kicks the pill or panel.
    // A fixed sleep loses that race whenever the renderer is mid-task (an
    // entrance commit, mic warm-up), so wait for its explicit ack; the
    // timeout only covers an unresponsive or torn-down renderer.
    const token = ++this._resizeMaskTokenCounter;
    const ackPromise = new Promise((resolve) => {
      const listener = (_event, ackToken) => {
        if (ackToken !== token) return;
        ipcMain.removeListener("main-window-resize-mask-ready", listener);
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(() => {
        ipcMain.removeListener("main-window-resize-mask-ready", listener);
        resolve();
      }, 60);
      ipcMain.on("main-window-resize-mask-ready", listener);
    });
    this.mainWindow.webContents.send("main-window-will-resize", { bounds, anchor, token });
    await ackPromise;
  }

  _enqueueMainWindowMutation(run) {
    // Renderer voice requests are latest-wins, while errors and other overlays
    // and active-display placement can also mutate the native bounds. Serialize
    // once more at the native boundary so setBounds calls cannot interleave.
    this._mainWindowResizeQueue = (this._mainWindowResizeQueue || Promise.resolve()).then(run, run);
    return this._mainWindowResizeQueue;
  }

  _getCursorDisplay() {
    if (
      typeof screen.getCursorScreenPoint !== "function" ||
      typeof screen.getDisplayNearestPoint !== "function"
    ) {
      return null;
    }
    return plasmaWorkAreas.resolve(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
  }

  // The pill is bottom-anchored, so the display that owns its bottom-center
  // point is the one that must keep it through resizes and repositions.
  _getMainWindowDisplayFor(bounds) {
    if (typeof screen.getDisplayNearestPoint !== "function") {
      return null;
    }
    return plasmaWorkAreas.resolve(
      screen.getDisplayNearestPoint({
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height,
      })
    );
  }

  _resolveMainWindowSize(sizeKey, workArea, request) {
    switch (sizeKey) {
      case "DICTATION_ERROR":
      case "DICTATION_ERROR_WITH_TRANSCRIPT":
        return fitDictationErrorWindowToWorkArea(WINDOW_SIZES[sizeKey], workArea);
      case "ASSISTANT_CONTENT":
        return fitAssistantContentWindowToWorkArea(request?.surfaceHeight, workArea);
      case "DICTATION_ERROR_CONTENT":
        return fitDictationErrorContentWindowToWorkArea(request?.surfaceHeight, workArea);
      default:
        return WINDOW_SIZES[sizeKey] || WINDOW_SIZES.BASE;
    }
  }

  _setResizedMainWindowBounds(bounds) {
    // A Windows shape measured at the old size would cover the wrong part of
    // the resized window, or none of it, until the resize event clears it.
    if (process.platform === "win32") this._win32MainWindowShape().prepareResize(bounds);
    this.mainWindow.setBounds(bounds);
  }

  async _performMainWindowResize(sizeKey, request) {
    // The queue can drain after the window is gone (quit, recreate); the
    // caller's guard ran before enqueueing.
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, error: "Main window not available" };
    }
    // Bounds, display and the work-area fit are all sampled inside the queue:
    // a queued cross-display move would otherwise leave a fit computed at
    // enqueue time describing the display the window is about to leave.
    const currentBounds = this.mainWindow.getBounds();
    const display = this._getMainWindowDisplayFor(currentBounds);
    const newSize = this._resolveMainWindowSize(
      sizeKey,
      display.workArea || display.bounds,
      request
    );

    // A window moved since the last resize (dragged) means the captured BASE
    // bounds no longer describe where the user wants the pill — drop them.
    // Tolerate a couple of pixels: fractional DPI scaling can round setBounds
    // values, and treating that as a drag would defeat the restore forever.
    const MOVE_TOLERANCE_PX = 2;
    if (
      this._lastResizeBounds &&
      (Math.abs(currentBounds.x - this._lastResizeBounds.x) > MOVE_TOLERANCE_PX ||
        Math.abs(currentBounds.y - this._lastResizeBounds.y) > MOVE_TOLERANCE_PX)
    ) {
      this._baseBoundsBeforeResize = null;
      this._activeHorizontalDirection = null;
    }

    // Returning to BASE restores the exact pre-grow bounds. Anchoring the
    // shrink on the grown bounds instead would re-anchor on whatever the
    // work-area clamp did on the way up, walking the pill away from where the
    // user put it a little more on every grow/shrink cycle.
    if (sizeKey === "BASE" && this._baseBoundsBeforeResize) {
      // The work area can shrink while the window is grown (dock/taskbar
      // reappearing, resolution change) — clamp the restore so the pill
      // cannot come back off-screen.
      const restored = {
        ...this._baseBoundsBeforeResize,
        ...WindowPositionUtil.clampToWorkArea(this._baseBoundsBeforeResize, display),
      };
      const restoreAnchor =
        this._panelStartPosition === "center"
          ? "center"
          : `bottom-${this._activeHorizontalDirection || this.getMainWindowHorizontalDirection()}`;
      this._baseBoundsBeforeResize = null;
      if (
        restored.x === currentBounds.x &&
        restored.y === currentBounds.y &&
        restored.width === currentBounds.width &&
        restored.height === currentBounds.height
      ) {
        // Nothing moved (BASE and the grown size share bounds) — skip the mask
        // handshake and setBounds so the restore cannot perturb the renderer.
        this._lastResizeBounds = restored;
        this._activeHorizontalDirection = null;
        this._notifyMainWindowHorizontalDirection();
        return { success: true, bounds: restored, changed: false };
      }
      await this._prepareRendererForMainWindowResize(restored, restoreAnchor);
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        return { success: false, message: i18nMain.t("window.unavailable") };
      }
      this._lastResizeBounds = restored;
      this._setResizedMainWindowBounds(restored);
      this._activeHorizontalDirection = null;
      this._notifyMainWindowHorizontalDirection();
      return { success: true, bounds: restored, changed: true };
    }

    if (
      sizeKey !== "BASE" &&
      !this._baseBoundsBeforeResize &&
      this._isMainWindowAtBaseSize(currentBounds)
    ) {
      this._baseBoundsBeforeResize = { ...currentBounds, ...WINDOW_SIZES.BASE };
      this._activeHorizontalDirection = resolveHorizontalWindowDirection(
        currentBounds,
        display,
        this._panelStartPosition
      );
    }

    if (sizeKey !== "BASE" && !this._activeHorizontalDirection) {
      this._activeHorizontalDirection = resolveHorizontalWindowDirection(
        currentBounds,
        display,
        this._panelStartPosition
      );
    }
    const position =
      this._panelStartPosition === "center"
        ? "center"
        : `bottom-${this._activeHorizontalDirection || this.getMainWindowHorizontalDirection()}`;

    let newX, newY;

    if (position === "bottom-left") {
      // Anchor bottom-left corner: keep x, expand rightward and upward
      newX = currentBounds.x;
      newY = currentBounds.y + currentBounds.height - newSize.height;
    } else if (position === "center") {
      // Anchor bottom-center: expand symmetrically and upward
      const centerX = currentBounds.x + currentBounds.width / 2;
      newX = centerX - newSize.width / 2;
      newY = currentBounds.y + currentBounds.height - newSize.height;
    } else {
      // bottom-right (default): anchor bottom-right corner, expand leftward and upward
      const bottomRightX = currentBounds.x + currentBounds.width;
      newX = bottomRightX - newSize.width;
      newY = currentBounds.y + currentBounds.height - newSize.height;
    }

    const clamped = WindowPositionUtil.clampToWorkArea({ x: newX, y: newY, ...newSize }, display);
    const newBounds = { ...clamped, ...newSize };

    // Opening a voice mode and the size-priority effect can request the same
    // footprint in adjacent ticks. Avoid asking the OS compositor to rebuild
    // an unchanged transparent window surface.
    if (
      currentBounds.x === newBounds.x &&
      currentBounds.y === newBounds.y &&
      currentBounds.width === newBounds.width &&
      currentBounds.height === newBounds.height
    ) {
      this._lastResizeBounds = { ...currentBounds };
      if (sizeKey === "BASE") {
        this._activeHorizontalDirection = null;
        this._notifyMainWindowHorizontalDirection();
      }
      return { success: true, bounds: currentBounds, changed: false };
    }

    await this._prepareRendererForMainWindowResize(newBounds, position);
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, message: i18nMain.t("window.unavailable") };
    }
    this._setResizedMainWindowBounds(newBounds);
    this._lastResizeBounds = newBounds;
    if (sizeKey === "BASE") {
      this._activeHorizontalDirection = null;
      this._notifyMainWindowHorizontalDirection();
    }

    return { success: true, bounds: newBounds, changed: true };
  }

  async loadWindowContent(window, isControlPanel = false, query = {}) {
    if (process.env.NODE_ENV === "development") {
      const appUrl = DevServerManager.getAppUrl(isControlPanel, query);
      await DevServerManager.waitForDevServer();
      await window.loadURL(appUrl);
    } else {
      const fileInfo = DevServerManager.getAppFilePath(isControlPanel, query);
      if (!fileInfo) {
        throw new Error("Failed to get app file path");
      }

      const fs = require("fs");
      if (!fs.existsSync(fileInfo.path)) {
        throw new Error(`HTML file not found: ${fileInfo.path}`);
      }

      await window.loadFile(fileInfo.path, { query: fileInfo.query });
    }
  }

  async loadMainWindow() {
    await this.loadWindowContent(this.mainWindow, false);
  }

  createHotkeyCallback() {
    const isPress = createHotkeyRepeatGate();

    // globalShortcut registrations pass the hotkey that fired; native shortcuts
    // use down/up phases and resolve their primary hotkey from the active slot.
    return async (triggeredHotkey, phase) => {
      if (this.hotkeyManager.isInListeningMode()) {
        return;
      }
      if (phase === "start") {
        this.startDictationExternal();
        return;
      }
      if (phase === "stop") {
        this.stopDictationExternal();
        return;
      }
      if (phase === "cancel") {
        this.cancelDictationExternal();
        return;
      }
      if (this.isDictationProcessing()) {
        return;
      }

      const activationMode = this.getActivationMode();
      const currentHotkey = triggeredHotkey || this.hotkeyManager.getCurrentHotkey?.();

      if (process.platform === "linux" && activationMode === "push") {
        if (phase === "down") {
          this.startWindowsPushToTalk(currentHotkey, "dictation");
        } else if (phase === "up") {
          this.handleWindowsPushKeyUp(currentHotkey, { slotName: "dictation" });
        }
        return;
      }
      if (phase === "up") return;

      if (
        process.platform === "darwin" &&
        activationMode === "push" &&
        currentHotkey &&
        !isGlobeLikeHotkey(currentHotkey) &&
        currentHotkey.includes("+")
      ) {
        this.startMacCompoundPushToTalk(currentHotkey, "dictation");
        return;
      }

      // Push mode: defer to native listener (globalShortcut can't detect key-up)
      if (
        (process.platform === "win32" || process.platform === "linux") &&
        activationMode === "push"
      ) {
        return;
      }

      if (!isPress()) return;
      this.sendToggleDictation();
    };
  }

  createVoiceAgentHotkeyCallback() {
    const isPress = createHotkeyRepeatGate();

    return async (triggeredHotkey, phase) => {
      if (this.hotkeyManager.isInListeningMode()) {
        return;
      }

      const activationMode = this.getVoiceAgentActivationMode();
      const currentHotkey = triggeredHotkey || this.hotkeyManager.getSlotHotkey?.("voiceAgent");

      if (process.platform === "linux" && activationMode === "push") {
        if (phase === "down") {
          this.startWindowsPushToTalk(currentHotkey, "voiceAgent");
        } else if (phase === "up") {
          this.handleWindowsPushKeyUp(currentHotkey, { slotName: "voiceAgent" });
        }
        return;
      }
      if (phase === "up") return;

      if (
        process.platform === "darwin" &&
        activationMode === "push" &&
        currentHotkey &&
        !isGlobeLikeHotkey(currentHotkey) &&
        currentHotkey.includes("+")
      ) {
        this.startMacCompoundPushToTalk(currentHotkey, "voiceAgent");
        return;
      }

      // Push mode: defer to native listener (globalShortcut can't detect key-up)
      if (
        (process.platform === "win32" || process.platform === "linux") &&
        activationMode === "push"
      ) {
        return;
      }

      if (!isPress()) return;
      this.sendToggleVoiceAgent();
    };
  }

  canStartSlotPush(slotName = "dictation") {
    if (this.hotkeyManager.isInListeningMode()) return false;
    if (slotName === "voiceAgent") {
      if (this._onboardingActive) {
        if (!this._isOnboardingInputAllowed("assistant")) return false;
        if (this._shouldBlockDictationInput()) return false;
        if (this.isDictationProcessing()) return false;
        return Boolean(this.mainWindow && !this.mainWindow.isDestroyed());
      }
      if (this.isDictationActive()) return false;
      if (this.agentWindow?.isVoiceBusy?.()) return false;
      if (this.annotateWindow?.isOpen?.() || this.annotateWindow?.opening) return false;
      return Boolean(this.agentWindow);
    }

    if (!this._isOnboardingInputAllowed("dictation")) return false;
    if (this._shouldBlockDictationInput()) return false;
    if (this.isDictationProcessing()) return false;
    return Boolean(this.mainWindow && !this.mainWindow.isDestroyed());
  }

  hasActivePushSession(slotName = null) {
    const winActive =
      Boolean(this.winPushState?.active) &&
      (!slotName || (this.winPushState.slotName || "dictation") === slotName);
    const macCompoundActive =
      Boolean(this.macCompoundPushState?.active) &&
      (!slotName || (this.macCompoundPushState.slotName || "dictation") === slotName);
    const macNativeState = this._getMacNativePushState?.();
    const macNativeActive =
      Boolean(macNativeState) &&
      (!slotName || (macNativeState.slotName || "dictation") === slotName);
    return winActive || macCompoundActive || macNativeActive;
  }

  startMacCompoundPushToTalk(hotkey, slotName = "dictation") {
    if (this.hasActivePushSession()) {
      return;
    }
    if (!this.canStartSlotPush(slotName)) {
      return;
    }

    const requiredModifiers = this.getMacRequiredModifiers(hotkey);
    if (requiredModifiers.size === 0) {
      return;
    }

    const MIN_HOLD_DURATION_MS = 150;
    const MAX_PUSH_DURATION_MS = 300000; // 5 minutes max recording
    const downTime = Date.now();

    if (slotName === "voiceAgent") {
      if (!this.sendPrepareVoiceAgent()) return;
    } else {
      const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
      this.showDictationPanel({ reposition: true, targetPidPromise });
      this.sendPrepareDictation();
    }

    const safetyTimeoutId = setTimeout(() => {
      if (this.macCompoundPushState?.active && this.macCompoundPushState.downTime === downTime) {
        debugLogger.warn("Compound PTT safety timeout", { slotName }, "ptt");
        this.forceStopMacCompoundPush("timeout");
      }
    }, MAX_PUSH_DURATION_MS);

    const session = {
      active: true,
      slotName,
      hotkey,
      downTime,
      isRecording: false,
      requiredModifiers,
      holdTimerId: null,
      safetyTimeoutId,
    };
    this.macCompoundPushState = session;

    session.holdTimerId = setTimeout(() => {
      if (this.macCompoundPushState !== session || session.isRecording) {
        return;
      }
      session.holdTimerId = null;
      const started =
        slotName === "voiceAgent" ? this.sendStartVoiceAgent() : this.sendStartDictation();
      if (started === false) {
        if (this.macCompoundPushState === session) {
          clearTimeout(session.safetyTimeoutId);
          this.macCompoundPushState = null;
        }
        return;
      }
      session.isRecording = true;
    }, MIN_HOLD_DURATION_MS);
  }

  handleMacPushModifierUp(modifier) {
    if (!this.macCompoundPushState?.active) {
      return;
    }

    if (!this.macCompoundPushState.requiredModifiers.has(modifier)) {
      return;
    }

    // The press came through globalShortcut, which can't see the release.
    this.hotkeyManager.logHotkeyEvent("macos-native", "up", this.macCompoundPushState.hotkey);

    if (this.macCompoundPushState.holdTimerId) {
      clearTimeout(this.macCompoundPushState.holdTimerId);
    }
    if (this.macCompoundPushState.safetyTimeoutId) {
      clearTimeout(this.macCompoundPushState.safetyTimeoutId);
    }

    const wasRecording = this.macCompoundPushState.isRecording;
    const slotName = this.macCompoundPushState.slotName || "dictation";
    this.macCompoundPushState = null;

    if (wasRecording) {
      if (slotName === "voiceAgent") {
        this.sendStopVoiceAgent();
      } else {
        this.sendStopDictation();
      }
    } else if (slotName === "voiceAgent") {
      this.sendCancelVoiceAgentPreparation();
    } else {
      this.sendCancelDictationPreparation();
      this.hideDictationPanel();
    }
  }

  // A push that ends without a physical release leaves the trigger keys down, so
  // an injected paste shortcut lands in a modifier state the target app cannot
  // interpret and the transcript is lost. Tell the renderer to hold the text
  // back instead of pasting it.
  _notifyPushForceStopped(reason) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("dictation-force-stopped", { reason });
    }
  }

  forceStopMacCompoundPush(reason = "manual", { slotName: targetSlotName } = {}) {
    if (!this.macCompoundPushState) {
      return;
    }

    const slotName = this.macCompoundPushState.slotName || "dictation";
    if (targetSlotName && slotName !== targetSlotName) {
      return;
    }

    if (this.macCompoundPushState.holdTimerId) {
      clearTimeout(this.macCompoundPushState.holdTimerId);
    }
    if (this.macCompoundPushState.safetyTimeoutId) {
      clearTimeout(this.macCompoundPushState.safetyTimeoutId);
    }

    const wasRecording = this.macCompoundPushState.isRecording;
    this.macCompoundPushState = null;

    if (slotName === "dictation" || this._onboardingActive) {
      this._notifyPushForceStopped(reason);
    }

    if (wasRecording) {
      if (slotName === "voiceAgent") {
        this.sendStopVoiceAgent();
      } else {
        this.sendStopDictation();
      }
    } else if (slotName === "voiceAgent") {
      this.sendCancelVoiceAgentPreparation();
    } else {
      this.sendCancelDictationPreparation();
      this.hideDictationPanel();
    }
  }

  getMacRequiredModifiers(hotkey) {
    const required = new Set();
    const parts = hotkey.split("+").map((part) => part.trim());

    for (const part of parts) {
      switch (part) {
        case "Command":
        case "Cmd":
        case "RightCommand":
        case "RightCmd":
        case "CommandOrControl":
        case "Super":
        case "Meta":
          required.add("command");
          break;
        case "Control":
        case "Ctrl":
        case "RightControl":
        case "RightCtrl":
          required.add("control");
          break;
        case "Alt":
        case "Option":
        case "RightAlt":
        case "RightOption":
          required.add("option");
          break;
        case "Shift":
        case "RightShift":
          required.add("shift");
          break;
        case "Fn":
          required.add("fn");
          break;
        default:
          break;
      }
    }

    return required;
  }

  startWindowsPushToTalk(key, slotName = "dictation") {
    if (this.hasActivePushSession()) {
      return;
    }
    if (!this.canStartSlotPush(slotName)) {
      return;
    }

    const MIN_HOLD_DURATION_MS = 150;
    const MAX_PUSH_DURATION_MS = 300000;
    const downTime = Date.now();

    if (slotName === "voiceAgent") {
      if (!this.sendPrepareVoiceAgent()) return;
    } else {
      this.showDictationPanel({ reposition: true });
      this.sendPrepareDictation();
    }

    const safetyTimeoutId = setTimeout(() => {
      if (!this.winPushState || this.winPushState.downTime !== downTime) return;
      debugLogger.warn("Native PTT safety timeout", { slotName }, "ptt");
      this.handleWindowsPushKeyUp(undefined, { reason: "timeout", slotName });
    }, MAX_PUSH_DURATION_MS);

    const session = {
      active: true,
      slotName,
      key,
      downTime,
      isRecording: false,
      holdTimerId: null,
      safetyTimeoutId,
    };
    this.winPushState = session;

    session.holdTimerId = setTimeout(() => {
      if (this.winPushState !== session || session.isRecording) {
        return;
      }
      session.holdTimerId = null;
      const started =
        slotName === "voiceAgent" ? this.sendStartVoiceAgent() : this.sendStartDictation();
      if (started === false) {
        if (this.winPushState === session) {
          clearTimeout(session.safetyTimeoutId);
          this.winPushState = null;
        }
        return;
      }
      session.isRecording = true;
    }, MIN_HOLD_DURATION_MS);
  }

  // With several hotkeys bound, only the slot and key that started the push may
  // stop it; called without a key to force-stop. "release" is the user letting
  // go; every other reason ends a push whose trigger keys are still physically
  // down, which the renderer must know before it pastes.
  handleWindowsPushKeyUp(key, { reason = "release", slotName } = {}) {
    if (!this.winPushState?.active) {
      return;
    }
    const activeSlot = this.winPushState.slotName || "dictation";
    if (slotName && slotName !== activeSlot) {
      return;
    }
    if (key && this.winPushState.key && key !== this.winPushState.key) {
      return;
    }

    if (this.winPushState.holdTimerId) {
      clearTimeout(this.winPushState.holdTimerId);
    }
    if (this.winPushState.safetyTimeoutId) {
      clearTimeout(this.winPushState.safetyTimeoutId);
    }

    const wasRecording = this.winPushState.isRecording;
    this.winPushState = null;

    if (reason !== "release" && (activeSlot === "dictation" || this._onboardingActive)) {
      this._notifyPushForceStopped(reason);
    }

    if (wasRecording) {
      if (activeSlot === "voiceAgent") {
        this.sendStopVoiceAgent();
      } else {
        this.sendStopDictation();
      }
    } else if (activeSlot === "voiceAgent") {
      this.sendCancelVoiceAgentPreparation();
    } else {
      this.sendCancelDictationPreparation();
      this.hideDictationPanel();
    }
  }

  resetWindowsPushState(slotName) {
    if (!this.winPushState?.active) {
      return;
    }
    const activeSlot = this.winPushState.slotName || "dictation";
    if (slotName && activeSlot !== slotName) {
      return;
    }

    this.handleWindowsPushKeyUp(undefined, { reason: "reset", slotName: activeSlot });
  }

  resetPushState(slotName) {
    this.resetWindowsPushState(slotName);
    if (
      this.macCompoundPushState?.active &&
      (!slotName || (this.macCompoundPushState.slotName || "dictation") === slotName)
    ) {
      this.forceStopMacCompoundPush("reset", { slotName });
    }
    this._onResetNativePushState?.(slotName);
  }

  cancelPushState(slotName = null) {
    if (
      this.winPushState?.active &&
      (!slotName || (this.winPushState.slotName || "dictation") === slotName)
    ) {
      const session = this.winPushState;
      this.winPushState = null;
      if (session.holdTimerId) clearTimeout(session.holdTimerId);
      if (session.safetyTimeoutId) clearTimeout(session.safetyTimeoutId);
      const activeSlot = session.slotName || "dictation";
      if (session.isRecording) {
        if (activeSlot === "voiceAgent") this.sendCancelVoiceAgent();
        else this.sendCancelDictation();
      } else if (activeSlot === "voiceAgent") {
        this.sendCancelVoiceAgentPreparation();
      } else {
        this.sendCancelDictationPreparation();
        this.hideDictationPanel();
      }
    }
    if (
      this.macCompoundPushState?.active &&
      (!slotName || (this.macCompoundPushState.slotName || "dictation") === slotName)
    ) {
      const session = this.macCompoundPushState;
      this.macCompoundPushState = null;
      if (session.holdTimerId) clearTimeout(session.holdTimerId);
      if (session.safetyTimeoutId) clearTimeout(session.safetyTimeoutId);
      const activeSlot = session.slotName || "dictation";
      if (session.isRecording) {
        if (activeSlot === "voiceAgent") this.sendCancelVoiceAgent();
        else this.sendCancelDictation();
      } else if (activeSlot === "voiceAgent") {
        this.sendCancelVoiceAgentPreparation();
      } else {
        this.sendCancelDictationPreparation();
        this.hideDictationPanel();
      }
    }
    this._onCancelNativePushState?.(slotName);
  }

  _isOnboardingInputAllowed(inputKind) {
    return isOnboardingInputAllowed(this._onboardingActive, this._onboardingDemoKind, inputKind);
  }

  // "meeting" is never a demo kind, so this is simply "not during onboarding".
  isMeetingInputAllowed() {
    return this._isOnboardingInputAllowed("meeting");
  }

  // The one entry for starting a meeting by hand: the meeting hotkey, the pill's
  // command menu, and the tray. Fails closed during onboarding and while a
  // hotkey is being captured, like every hotkey slot.
  async startManualMeeting(options) {
    if (this.hotkeyManager.isInListeningMode() || !this.isMeetingInputAllowed()) return;
    try {
      await this.meetingDetectionEngine?.startManualMeeting(options);
    } catch (error) {
      debugLogger.error("Failed to start manual meeting", { error: error.message }, "meeting");
    }
  }

  // The assistant is recording or the annotation overlay is open/opening:
  // hold dictation off so it can't capture the mic behind the overlay.
  _shouldBlockDictationInput() {
    return Boolean(
      this.agentWindow?.isRecording() ||
      this.annotateWindow?.isRecording() ||
      this.annotateWindow?.isOpen?.() ||
      this.annotateWindow?.opening
    );
  }

  _sendDictationToggle(channel, inputKind) {
    if (!this._isOnboardingInputAllowed(inputKind)) return;
    if (this.hasActivePushSession()) return;
    if (this._shouldBlockDictationInput()) {
      return;
    }
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) {
      debugLogger.debug("Ignoring dictation toggle while transcription is processing", {
        channel,
      });
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const isStarting = !this._isDictatingToggle;
      // Capture the paste target and any selection before the overlay steals
      // focus — the paste can't refocus the target otherwise (#668). A stop
      // press keeps the macOS app captured when recording began, so a user who
      // switched apps while speaking still gets the text where they started.
      // If this state lags the renderer and the press actually starts a
      // recording, the renderer refreshes the target as recording begins
      // (capture-dictation-target), so no target outlives its dictation.
      const keepRecordingTarget = !isStarting && this.textEditMonitor?.lastTargetPid != null;
      const targetPidPromise = keepRecordingTarget
        ? undefined
        : this.textEditMonitor?.captureTargetPid?.();
      void this.selectionManager?.captureTarget?.({ force: !isStarting });
      if (!isStarting) {
        this._mainWindowPlacementCoordinator.cancelPending();
      }
      this.showDictationPanel({
        reposition: isStarting,
        targetPidPromise,
      });
      // About-to-start guess: open the mic one IPC message ahead of the toggle.
      // A wrong guess (renderer declines) is bounded by the prepared capture's
      // max-age expiry, and the renderer dedups its own prepare call. Pass the
      // toggle's own kind so the pre-warm survives the assistant demo, whose
      // gate rejects "dictation".
      if (isStarting) {
        this.sendPrepareDictation({ inputKind });
      }
      this.mainWindow.webContents.send(channel);
    }
  }

  setDictationLifecycleState(state, attempt, voiceAgentRequested = false) {
    const nextState = normalizeDictationLifecycle(state);
    if (attempt !== undefined) {
      if (nextState === DICTATION_LIFECYCLE.PREPARING && !this._dictationAttempt) {
        if (this._shouldBlockDictationInput()) return false;
        this._dictationAttempt = attempt;
      }
      if (this._dictationAttempt !== attempt) return false;
    }
    if (nextState === DICTATION_LIFECYCLE.IDLE) this._dictationAttempt = null;
    if (nextState !== DICTATION_LIFECYCLE.PREPARING) {
      this._clearExternalStartPending();
    }
    if (nextState === this._dictationLifecycleState) return true;

    this._dictationLifecycleState = nextState;
    this._isDictatingToggle = isDictationRecording(nextState);
    this.syncUserRecording();
    this.onDictationStateChanged?.(nextState, voiceAgentRequested);
    return true;
  }

  // The tray's listen item is a toggle over this state, like the pill's.
  isDictating() {
    return this._isDictatingToggle;
  }

  // Preparing, recording or processing: the agent window stays off the mic.
  isDictationActive() {
    return this._dictationLifecycleState !== DICTATION_LIFECYCLE.IDLE;
  }

  getDictationLifecycleState() {
    return this._dictationLifecycleState;
  }

  _clearExternalStartPending() {
    this._externalStartPending = false;
    if (this._externalStartTimer) {
      clearTimeout(this._externalStartTimer);
      this._externalStartTimer = null;
    }
  }

  // Talking to the assistant or annotating is the user recording too: it must
  // not read as a meeting starting.
  syncUserRecording() {
    this.meetingDetectionEngine?.setUserRecording(
      this._isDictatingToggle ||
        Boolean(this.agentWindow?.isRecording()) ||
        Boolean(this.annotateWindow?.isRecording())
    );
  }

  isDictationProcessing() {
    return shouldIgnoreDictationHotkey(this._dictationLifecycleState);
  }

  sendToggleDictation() {
    this._sendDictationToggle("toggle-dictation", "dictation");
  }

  // The assistant lives in its own window. Onboarding's assistant demo is the
  // exception: it still records in the dictation window, whose gate admits it.
  sendToggleVoiceAgent() {
    if (this._onboardingActive) {
      this._sendDictationToggle("toggle-voice-agent", "assistant");
      return;
    }
    this.agentWindow?.handleHotkey();
  }

  sendToggleTranslation() {
    this._sendDictationToggle("toggle-translation", "translation");
  }

  sendToggleAnnotate() {
    void this.annotateWindow?.handleHotkey();
  }

  canRunTransform(transformId) {
    if (!isValidTransformId(transformId)) return false;
    if (this._onboardingActive) return false;
    if (this.hotkeyManager.isInListeningMode()) return false;
    if (this.isDictationActive()) return false;
    if (this.hasActivePushSession()) return false;
    if (this.annotateWindow?.isOpen?.() || this.annotateWindow?.opening) return false;
    if (this.agentWindow?.blocksSelectionTransforms()) return false;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return false;
    return true;
  }

  async sendRunTransform(transformId) {
    if (!this.canRunTransform(transformId)) return;

    const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
    void this.selectionManager?.captureTarget?.({ force: true });
    const wasVisible = this.isDictationPanelVisible();
    this.showDictationPanel({
      reposition: true,
      targetPidPromise,
    });
    if (targetPidPromise) {
      await targetPidPromise.catch(() => {});
    }
    if (!this.canRunTransform(transformId)) {
      if (!wasVisible) this.hideDictationPanel({ onlyIfIdle: true });
      return;
    }
    this.mainWindow.webContents.send("run-transform", { transformId });
  }

  // The pill explains a refused meeting start the way it explains a refused
  // tray action: the start may have come from a hotkey with nothing else shown.
  sendMeetingStartRefused(code) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("meeting-start-refused", code);
  }

  // A meeting start that stopped another note's recording says so on the pill,
  // which stays visible over the call the user just joined.
  sendMeetingRecordingSwitched(stoppedTitle) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("meeting-recording-switched", stoppedTitle);
  }

  // The tray's and the pill menu's Ask assistant: the agent window opens to the
  // composer, and its renderer explains a policy refusal itself.
  openAgentWindow() {
    this.agentWindow?.open({ layout: "typing" });
  }

  sendStartDictation() {
    if (!this._isOnboardingInputAllowed("dictation")) return false;
    if (this._shouldBlockDictationInput()) {
      return false;
    }
    if (this.hotkeyManager.isInListeningMode()) {
      return false;
    }
    if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) {
      return false;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
      void this.selectionManager?.captureTarget?.();
      this.showDictationPanel({ reposition: true, targetPidPromise });
      this.mainWindow.webContents.send("start-dictation");
      return true;
    }
    return false;
  }

  sendStopDictation() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("stop-dictation");
    }
  }

  sendPrepareDictation({ inputKind = "dictation" } = {}) {
    if (!this._isOnboardingInputAllowed(inputKind)) return;
    if (this._shouldBlockDictationInput()) {
      return;
    }
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("prepare-dictation");
    }
  }

  sendCancelDictationPreparation() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("cancel-dictation-preparation");
    }
  }

  sendCancelDictation() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("cancel-dictation-preparation");
      this.mainWindow.webContents.send("cancel-hotkey-pressed");
    }
  }

  sendPrepareVoiceAgent() {
    if (this._onboardingActive) {
      if (!this._isOnboardingInputAllowed("assistant")) return false;
      if (this._shouldBlockDictationInput()) return false;
      if (this.hotkeyManager.isInListeningMode()) return false;
      if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) return false;
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return false;
      const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
      void this.selectionManager?.captureTarget?.({ force: true });
      this.showDictationPanel({ reposition: true, targetPidPromise });
      this.mainWindow.webContents.send("prepare-voice-agent");
      return true;
    }
    return Boolean(this.agentWindow?.preparePushToTalk?.());
  }

  sendStartVoiceAgent() {
    if (this._onboardingActive) {
      if (!this._isOnboardingInputAllowed("assistant")) return false;
      if (this._shouldBlockDictationInput()) return false;
      if (this.hotkeyManager.isInListeningMode()) return false;
      if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) return false;
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return false;
      const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
      void this.selectionManager?.captureTarget?.({ force: true });
      this.showDictationPanel({ reposition: true, targetPidPromise });
      this.mainWindow.webContents.send("start-voice-agent");
      return true;
    }
    return Boolean(this.agentWindow?.startPushToTalk?.());
  }

  sendStopVoiceAgent() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (this._onboardingActive) {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("stop-voice-agent");
      }
      return;
    }
    this.agentWindow?.stopPushToTalk?.();
  }

  sendCancelVoiceAgentPreparation() {
    if (this._onboardingActive) {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("cancel-voice-agent-preparation");
      }
      this.hideDictationPanel();
      return;
    }
    this.agentWindow?.cancelPushToTalkPreparation?.();
  }

  sendCancelVoiceAgent() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (this._onboardingActive) {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("cancel-voice-agent-preparation");
        this.mainWindow.webContents.send("cancel-hotkey-pressed");
      }
      return;
    }
    this.agentWindow?.cancelPushToTalk?.();
  }

  startDictationExternal() {
    if (!this._isOnboardingInputAllowed("dictation")) return false;
    if (this._shouldBlockDictationInput()) return false;
    if (this.hotkeyManager.isInListeningMode()) return false;
    if (this.isDictationProcessing()) return false;
    if (
      this._isDictatingToggle ||
      this._dictationLifecycleState === DICTATION_LIFECYCLE.RECORDING ||
      this._dictationLifecycleState === DICTATION_LIFECYCLE.PREPARING ||
      this._externalStartPending
    ) {
      return true;
    }
    this._clearExternalStartPending();
    this._externalStartPending = true;
    this._externalStartTimer = setTimeout(() => {
      this._externalStartPending = false;
      this._externalStartTimer = null;
    }, 1500);
    this._externalStartTimer.unref?.();
    this.sendPrepareDictation({ inputKind: "dictation" });
    this.sendStartDictation();
    return true;
  }

  stopDictationExternal() {
    if (this.hotkeyManager.isInListeningMode()) return false;
    if (this.winPushState?.active && (this.winPushState.slotName || "dictation") === "dictation") {
      this.handleWindowsPushKeyUp(undefined, { slotName: "dictation" });
      return true;
    }
    if (
      this.macCompoundPushState?.active &&
      (this.macCompoundPushState.slotName || "dictation") === "dictation"
    ) {
      this.forceStopMacCompoundPush("external", { slotName: "dictation" });
      return true;
    }
    if (this._stopMacNativePushExternal?.("dictation")) {
      return true;
    }
    if (
      this._dictationLifecycleState === DICTATION_LIFECYCLE.PREPARING ||
      (this._externalStartPending && !this._isDictatingToggle)
    ) {
      this._clearExternalStartPending();
      this.sendCancelDictationPreparation();
      this.hideDictationPanel();
      this.setDictationLifecycleState(DICTATION_LIFECYCLE.IDLE);
      return true;
    }
    if (
      this._isDictatingToggle ||
      this._dictationLifecycleState === DICTATION_LIFECYCLE.RECORDING
    ) {
      this._clearExternalStartPending();
      this.sendStopDictation();
      return true;
    }
    return false;
  }

  cancelDictationExternal() {
    if (this.hotkeyManager.isInListeningMode()) return false;
    const hadPendingStart = this._externalStartPending;
    this._clearExternalStartPending();

    let hadActivePush = false;
    let wasPushRecording = false;
    if (this.winPushState?.active && (this.winPushState.slotName || "dictation") === "dictation") {
      hadActivePush = true;
      wasPushRecording = Boolean(this.winPushState.isRecording);
      if (this.winPushState.holdTimerId) {
        clearTimeout(this.winPushState.holdTimerId);
      }
      if (this.winPushState.safetyTimeoutId) {
        clearTimeout(this.winPushState.safetyTimeoutId);
      }
      this.winPushState = null;
    }
    if (
      this.macCompoundPushState?.active &&
      (this.macCompoundPushState.slotName || "dictation") === "dictation"
    ) {
      hadActivePush = true;
      wasPushRecording = wasPushRecording || Boolean(this.macCompoundPushState.isRecording);
      if (this.macCompoundPushState.holdTimerId) {
        clearTimeout(this.macCompoundPushState.holdTimerId);
      }
      if (this.macCompoundPushState.safetyTimeoutId) {
        clearTimeout(this.macCompoundPushState.safetyTimeoutId);
      }
      this.macCompoundPushState = null;
    }
    const nativeCancel = this._cancelMacNativePushExternal?.("dictation");
    if (nativeCancel?.hadActivePush) {
      hadActivePush = true;
      wasPushRecording = wasPushRecording || Boolean(nativeCancel.wasPushRecording);
    }

    const isPreparing =
      this._dictationLifecycleState === DICTATION_LIFECYCLE.PREPARING ||
      hadPendingStart ||
      (hadActivePush && !wasPushRecording);
    const isRecording =
      wasPushRecording ||
      this._isDictatingToggle ||
      this._dictationLifecycleState === DICTATION_LIFECYCLE.RECORDING;

    if (!isPreparing && !isRecording) return false;

    this.sendCancelDictation();
    if (!isRecording) {
      this.hideDictationPanel();
      this.setDictationLifecycleState(DICTATION_LIFECYCLE.IDLE);
    }
    return true;
  }

  getActivationMode() {
    return this._cachedActivationMode;
  }

  async setActivationModeCache(mode) {
    const nextMode = mode === "push" ? "push" : "tap";
    const success = await this.hotkeyManager.setActivationMode(nextMode);
    if (!success) return false;
    this._cachedActivationMode = nextMode;
    if (nextMode === "tap") this.requestCancelShortcutApproval();
    return true;
  }

  getVoiceAgentActivationMode() {
    return this._cachedVoiceAgentActivationMode;
  }

  async setVoiceAgentActivationModeCache(mode) {
    const nextMode = mode === "push" ? "push" : "tap";
    const success = await this.hotkeyManager.setVoiceAgentActivationMode(nextMode);
    if (!success) return false;
    this._cachedVoiceAgentActivationMode = nextMode;
    return true;
  }

  getSlotActivationMode(slotName = "dictation") {
    return slotName === "voiceAgent"
      ? this.getVoiceAgentActivationMode()
      : this.getActivationMode();
  }

  // Called once dispatch handlers and optional slots are installed. Registration
  // may still be reading the saved dictation key or falling back to another backend.
  async initializeNativeKeyListeners() {
    await this.hotkeyManager.registrationReady;
    this._nativeKeyListenersReady = true;
    this.reconcileNativeKeyListeners();
  }

  /**
   * Sync the native low-level key listeners (Windows/Linux) so every hotkey slot
   * that needs one is watched. Call after any change to a slot hotkey or the
   * activation mode. No-op during hotkey capture (listeners are stopped then).
   */
  reconcileNativeKeyListeners() {
    if (this.isQuitting || !this._nativeKeyListenersReady) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    if (this.hotkeyManager.isInListeningMode()) return;
    const activationMode = this.getActivationMode();
    const voiceAgentActivationMode = this.getVoiceAgentActivationMode();
    const nativeListenerKeys = this.hotkeyManager.getNativeListenerKeys(
      activationMode,
      voiceAgentActivationMode
    );
    // Native desktop shortcuts replace the low-level listener in tap mode (except
    // COSMIC's transient `cancel` slot, which uses evdev when available). In push
    // mode, keep the dictation and voiceAgent listeners for release events.
    const keys = this.hotkeyManager.isUsingNativeShortcut()
      ? nativeListenerKeys.filter(
          (key) =>
            (activationMode === "push" && this.hotkeyManager.slotHasHotkey("dictation", key)) ||
            (voiceAgentActivationMode === "push" &&
              this.hotkeyManager.slotHasHotkey("voiceAgent", key)) ||
            (this.hotkeyManager.isUsingCosmic?.() &&
              this.hotkeyManager.slotHasHotkey("cancel", key))
        )
      : nativeListenerKeys;
    if (process.platform === "win32" && this.windowsKeyManager) {
      this.windowsKeyManager.setKeys(keys);
    } else if (process.platform === "linux" && this.linuxKeyManager) {
      this.linuxKeyManager.setKeys(keys);
    }
  }

  setFloatingIconAutoHide(enabled) {
    this._floatingIconAutoHide = Boolean(enabled);
    this._syncIdleScreenFollow();
  }

  getMainWindowHorizontalDirection() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return this._panelStartPosition === "bottom-left" ? "left" : "right";
    }
    const bounds = this.mainWindow.getBounds();
    const display = this._getMainWindowDisplayFor(bounds);
    return resolveHorizontalWindowDirection(bounds, display, this._panelStartPosition);
  }

  _notifyMainWindowHorizontalDirection() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(
      "main-window-horizontal-direction-changed",
      this.getMainWindowHorizontalDirection()
    );
  }

  _resolveSettingsTargetDisplay(fallbackBounds) {
    if (
      this.controlPanelWindow &&
      !this.controlPanelWindow.isDestroyed() &&
      this.controlPanelWindow.isVisible?.() &&
      typeof this.controlPanelWindow.getBounds === "function" &&
      typeof screen.getDisplayMatching === "function"
    ) {
      return plasmaWorkAreas.resolve(
        screen.getDisplayMatching(this.controlPanelWindow.getBounds())
      );
    }
    return this._getCursorDisplay() || this._getMainWindowDisplayFor(fallbackBounds);
  }

  setPanelStartPosition(position) {
    this._panelStartPosition = position || "bottom-right";
    this._mainWindowPlacementCoordinator.resetManualPosition();
    this._activeHorizontalDirection = null;
    this._parkedCursorPoint = null;
    if (
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      typeof this.mainWindow.getBounds === "function"
    ) {
      const currentBounds = this.mainWindow.getBounds();
      const currentDisplay = this._getMainWindowDisplayFor(currentBounds);
      const display = this._resolveSettingsTargetDisplay(currentBounds);
      if (display) {
        this._updateParkedCursorGuard(display);
        const newPos = WindowPositionUtil.getMainWindowPosition(
          display,
          this._normalizeMainWindowSize(currentBounds),
          this._panelStartPosition
        );
        this._moveMainWindowTo(newPos, display, currentDisplay);
        this.agentWindow?.refit();
      }
    }
  }

  setHotkeyListeningMode(enabled) {
    this.hotkeyManager.setListeningMode(enabled);
  }

  async initializeHotkey() {
    await this.hotkeyManager.initializeHotkey(this.mainWindow, this.createHotkeyCallback());
  }

  async updateHotkey(hotkey) {
    return await this.hotkeyManager.updateHotkey(hotkey, this.createHotkeyCallback());
  }

  isUsingGnomeHotkeys() {
    return this.hotkeyManager.isUsingGnome();
  }

  isUsingHyprlandHotkeys() {
    return this.hotkeyManager.isUsingHyprland();
  }

  getHyprlandConfigStatus() {
    return this.hotkeyManager.getHyprlandConfigStatus();
  }

  isUsingKDEHotkeys() {
    return this.hotkeyManager.isUsingKDE();
  }

  isUsingNativeShortcutHotkeys() {
    return this.hotkeyManager.isUsingNativeShortcut();
  }

  // The control panel is transparent on macOS, where Electron ignores
  // `-webkit-app-region: drag` entirely — the renderer recreates its titlebar
  // drag through the shared DragManager instead (useControlPanelWindowDrag).
  // No pill bookkeeping: position ownership below is main-window-only.
  async startControlPanelDrag() {
    if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
      return { success: false, message: i18nMain.t("window.unavailable") };
    }
    return await this.dragManager.startWindowDrag(this.controlPanelWindow);
  }

  async stopControlPanelDrag() {
    return await this.dragManager.stopWindowDrag();
  }

  async startWindowDrag() {
    // A lookup started by a prior hotkey must never land while the user is
    // taking ownership of the panel position.
    this._mainWindowPlacementCoordinator.cancelPending();
    this._dragStartBounds =
      this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow.getBounds() : null;
    return await this.dragManager.startWindowDrag();
  }

  async stopWindowDrag() {
    const result = await this.dragManager.stopWindowDrag();
    if (result.success && this.mainWindow && !this.mainWindow.isDestroyed()) {
      const draggedBounds = this.mainWindow.getBounds();
      const start = this._dragStartBounds;
      // Every pill click goes through start/stopWindowDrag; only an actual
      // move hands position ownership to the user on the display it landed on.
      const moved =
        Boolean(start) &&
        Math.hypot(draggedBounds.x - start.x, draggedBounds.y - start.y) > DRAG_MOVE_TOLERANCE_PX;
      if (moved) {
        const normalizedBounds = {
          ...draggedBounds,
          ...this._normalizeMainWindowSize(draggedBounds),
        };
        const display = this._getMainWindowDisplayFor(normalizedBounds);
        this._mainWindowPlacementCoordinator.markManuallyPositioned(display?.id, normalizedBounds);
        this._baseBoundsBeforeResize = null;
        this._lastResizeBounds = { ...draggedBounds };
        this._parkedCursorPoint = null;
      }
    }
    this._dragStartBounds = null;
    this._activeHorizontalDirection = null;
    this._notifyMainWindowHorizontalDirection();
    return result;
  }

  openExternalUrl(url, showError = true) {
    openUrlInExternalBrowser(url).catch((error) => {
      if (showError) {
        dialog.showErrorBox(
          i18nMain.t("dialog.openLink.title"),
          i18nMain.t("dialog.openLink.message", { url, error: error.message })
        );
      }
    });
  }

  // Links in either window open in the default browser, never in an in-app
  // window or by navigating the app away from itself.
  registerExternalLinkHandlers(window, isControlPanel) {
    window.webContents.on("will-navigate", (event, url) => {
      // getAppUrl() is null in packaged builds; exactly one of the two is set.
      const appUrl =
        DevServerManager.getAppUrl(isControlPanel) ??
        pathToFileURL(DevServerManager.getAppFilePath(isControlPanel).path).href;

      if (isAllowedAppNavigation(url, appUrl)) {
        return;
      }

      event.preventDefault();
      if (isExternalBrowserUrl(url)) {
        this.openExternalUrl(url);
      } else {
        debugLogger.debug("Blocked untrusted navigation", { url }, "window");
      }
    });

    window.webContents.setWindowOpenHandler(({ url }) => {
      if (isExternalOpenUrl(url)) {
        this.openExternalUrl(url);
      } else {
        debugLogger.debug("Blocked untrusted window open", { url }, "window");
      }
      return { action: "deny" };
    });

    window.webContents.on("did-create-window", (childWindow, details) => {
      childWindow.close();
      if (details.url && isExternalOpenUrl(details.url)) {
        this.openExternalUrl(details.url, false);
      }
    });
  }

  async createControlPanelWindow(options) {
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      this.showControlPanel(options);
      return;
    }

    this.controlPanelWindow = new BrowserWindow({
      ...CONTROL_PANEL_CONFIG,
      title: i18nMain.t("window.controlPanelTitle"),
    });
    this._onboardingRestoreBounds = null;
    this._onboardingWindowMode = null;
    this._onboardingWindowState = null;

    this.registerExternalLinkHandlers(this.controlPanelWindow, true);

    // Nothing else shows this window: ready-to-show deliberately doesn't, so the
    // renderer can pick the onboarding size first and avoid a visible
    // expanded → compact flash on fresh installs. That makes this the only
    // backstop if the renderer never gets that far — it loads but throws, a lazy
    // chunk fails, or auth/policy resolution never settles — so it must outlive
    // did-finish-load. Only a real show cancels it.
    this._controlPanelVisibilityTimer = setTimeout(() => {
      this._showControlPanel();
    }, 10000);

    this.controlPanelWindow.on("close", (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        this.hideControlPanelToTray();
      }
    });

    this.controlPanelWindow.on("closed", () => {
      this.meetingDetectionEngine?.closeCurrentMeetingNote?.();
      this._clearControlPanelVisibilityTimer();
      this.endOnboardingDemo();
      this.controlPanelWindow = null;
      this._settingsHost = null;
      this._pendingSettingsOpen = null;
      this._pendingSettingsSection = null;
      this._settingsBlocked = false;
      this._settingsDocumentId++;
      this._onboardingActive = true;
      this._hideNormalAppSurfaces();
      this._onboardingRestoreBounds = null;
      this._onboardingWindowMode = null;
      this._onboardingWindowState = null;
      dockManager.setControlPanelVisible(false);
    });

    MenuManager.setupControlPanelMenu(this.controlPanelWindow, (section) =>
      this.openSettings(section)
    );

    // Committed main-frame documents only: will-navigate can still block a started navigation.
    // The initial load may already own a queued note; only release a replaced document's session.
    let controlPanelDocumentLoaded = false;
    this.controlPanelWindow.webContents.on("did-navigate", () => {
      this._settingsHost = null;
      this._settingsBlocked = false;
      this._settingsDocumentId++;
      if (!controlPanelDocumentLoaded) return;
      controlPanelDocumentLoaded = false;
      this.meetingDetectionEngine?.closeCurrentMeetingNote?.();
    });
    this.controlPanelWindow.webContents.on("did-finish-load", () => {
      controlPanelDocumentLoaded = true;
      // Every fresh document starts unresolved. AppRouter releases the gate
      // only after it commits the normal app, so OAuth/onboarding reloads cannot
      // expose the dictation pill, hotkeys, or popup surfaces in between.
      this.setOnboardingActive(true);
      this.endOnboardingDemo();
      this.controlPanelWindow.setTitle(i18nMain.t("window.controlPanelTitle"));
    });

    this.controlPanelWindow.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        // An aborted navigation leaves the document in place; any other failure replaced it.
        if (errorCode !== ERR_ABORTED) this.meetingDetectionEngine?.closeCurrentMeetingNote?.();
        if (process.env.NODE_ENV !== "development") {
          this.showLoadFailureDialog(
            i18nMain.t("window.controlPanelTitle"),
            errorCode,
            errorDescription,
            validatedURL
          );
        }
        // Show it regardless: a failed load can't reach the renderer path that
        // normally does, and a hidden window leaves the failure invisible.
        this._showControlPanel();
      }
    );

    this.controlPanelWindow.webContents.on("render-process-gone", (_event, details) => {
      this._settingsHost = null;
      this._settingsBlocked = false;
      this._settingsDocumentId++;
      this.meetingDetectionEngine?.closeCurrentMeetingNote?.();
      if (details.reason === "crashed" || details.reason === "killed" || details.reason === "oom") {
        debugLogger.error(
          "Control panel renderer process gone",
          { reason: details.reason, exitCode: details.exitCode },
          "window"
        );
        // The renderer owned any running demo; without this, its stale session
        // keeps swallowing dictations after the reload.
        this.endOnboardingDemo();
        setTimeout(() => this.loadControlPanel(), 1000);
      }
    });

    this.controlPanelWindow.on("show", () => {
      if (this.controlPanelWindow.webContents.isCrashed()) {
        debugLogger.error("Control panel crashed, reloading on show", undefined, "window");
        this.loadControlPanel();
      }
    });

    await this.loadControlPanel();
  }

  async loadControlPanel() {
    await this.loadWindowContent(this.controlPanelWindow, true);
  }

  async showTranscriptionPreview(text) {
    if (this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("preview-text", text);
    // Partials arrive several times a second; re-showing a visible window
    // restacks it (and re-fires "show") on every chunk (#1262).
    if (!this.mainWindow.isVisible()) {
      this.mainWindow.showInactive();
      this.enforceMainWindowOnTop();
    }
  }

  appendTranscriptionPreview(text) {
    if (this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("preview-append", text);
  }

  holdTranscriptionPreview(options = {}) {
    if (this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const payload = {
      showCleanup: !!options.showCleanup,
    };
    this.mainWindow.webContents.send("preview-hold", payload);
  }

  completeTranscriptionPreview(text) {
    if (this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const payload = { text };
    this.mainWindow.webContents.send("preview-result", payload);
    this.enforceMainWindowOnTop();
  }

  hideTranscriptionPreview() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("preview-hide");
  }

  // The display the user is working on is the one showing the app being dictated
  // into, which on a multi-monitor desk is often not the one the mouse rests on.
  // Falls back to the cursor when the target has no readable window (non-macOS,
  // no target captured yet, or an app with no ordinary window).
  async _resolveActiveDisplay(targetPidPromise, { useLastTarget = true } = {}) {
    let pid = useLastTarget ? this.textEditMonitor?.lastTargetPid : null;
    if (targetPidPromise) {
      try {
        pid = await targetPidPromise;
      } catch {
        pid = null;
      }
    }
    const bounds = pid ? await this.textEditMonitor.getTargetWindowBounds(pid) : null;
    return bounds
      ? plasmaWorkAreas.resolve(screen.getDisplayMatching(bounds))
      : this._getCursorDisplay();
  }

  _repositionToActiveDisplay(targetPidPromise, options) {
    // A panel edit that leaves the root work area unchanged raises no display
    // event, so look again on every show; a change re-anchors the pill.
    void plasmaWorkAreas.refresh();
    return this._mainWindowPlacementCoordinator.request(
      () => this._resolveActiveDisplay(targetPidPromise, options),
      (activeDisplay, isCurrent) =>
        this._enqueueMainWindowMutation(() =>
          this._performActiveDisplayReposition(activeDisplay, isCurrent)
        )
    );
  }

  _isMainWindowAtBaseSize(bounds) {
    return (
      Math.abs(bounds.width - WINDOW_SIZES.BASE.width) <= BASE_SIZE_TOLERANCE_DIP &&
      Math.abs(bounds.height - WINDOW_SIZES.BASE.height) <= BASE_SIZE_TOLERANCE_DIP
    );
  }

  _normalizeMainWindowSize(bounds) {
    return this._isMainWindowAtBaseSize(bounds)
      ? { width: WINDOW_SIZES.BASE.width, height: WINDOW_SIZES.BASE.height }
      : { width: bounds.width, height: bounds.height };
  }

  _getDesiredMainWindowBounds(display, customSize = null) {
    const size = customSize || WINDOW_SIZES.BASE;
    const saved = this._mainWindowPlacementCoordinator.getManualPosition(display?.id);
    if (!saved) {
      return WindowPositionUtil.getMainWindowPosition(display, size, this._panelStartPosition);
    }
    let x = saved.x;
    const y = saved.y + saved.height - size.height;
    if (size.width !== saved.width) {
      if (this._panelStartPosition === "center") {
        x = Math.round(saved.x + saved.width / 2 - size.width / 2);
      } else if (
        resolveHorizontalWindowDirection(saved, display, this._panelStartPosition) === "right"
      ) {
        x = saved.x + saved.width - size.width;
      }
    }
    return {
      ...WindowPositionUtil.clampToWorkArea({ x, y, ...size }, display),
      ...size,
    };
  }

  _updateParkedCursorGuard(activeDisplay) {
    if (typeof screen.getCursorScreenPoint !== "function") {
      this._parkedCursorPoint = null;
      return;
    }
    const cursorDisplay = this._getCursorDisplay();
    this._parkedCursorPoint =
      cursorDisplay && cursorDisplay.id !== activeDisplay.id ? screen.getCursorScreenPoint() : null;
  }

  _performActiveDisplayReposition(activeDisplay, isCurrent, { fromIdleFollow = false } = {}) {
    if (
      !isCurrent() ||
      this.dragManager?.isDragActive?.() ||
      !this.mainWindow ||
      this.mainWindow.isDestroyed() ||
      typeof this.mainWindow.getBounds !== "function" ||
      !activeDisplay
    ) {
      return { applied: false, reason: "superseded" };
    }

    const currentBounds = this.mainWindow.getBounds();
    const currentDisplay = this._getMainWindowDisplayFor(currentBounds);
    if (!currentDisplay) {
      return { applied: false, reason: "unavailable" };
    }

    if (!fromIdleFollow) {
      this._updateParkedCursorGuard(activeDisplay);
    }

    if (currentDisplay.id === activeDisplay.id) {
      // Nearest-display math can't tell "on this display" from "just past its
      // edge", so a rearranged monitor or a drag that ended over another
      // display can leave the panel stranded in dead space, looking like the
      // overlay vanished. Pull it back before showing it.
      const clamped = WindowPositionUtil.clampToWorkArea(currentBounds, currentDisplay);
      if (clamped.x !== currentBounds.x || clamped.y !== currentBounds.y) {
        return this._moveMainWindowTo({ ...currentBounds, ...clamped }, currentDisplay);
      }
      return { applied: false, reason: "same-display" };
    }

    const newPos = this._getDesiredMainWindowBounds(
      activeDisplay,
      this._normalizeMainWindowSize(currentBounds)
    );
    debugLogger.debug(
      "[WindowManager] Moving dictation panel to the active display",
      { from: currentBounds, to: newPos, displayId: activeDisplay.id },
      "window"
    );
    return this._moveMainWindowTo(newPos, activeDisplay, currentDisplay);
  }

  _moveMainWindowTo(newPos, display = null, previousDisplay = null) {
    this._clearRendererResizeMask();
    this.mainWindow.setBounds(newPos);
    // Windows rescales bounds under the old DPI during a cross-DPI move (WM_DPICHANGED).
    if (
      process.platform === "win32" &&
      previousDisplay &&
      display &&
      previousDisplay.id !== display.id &&
      previousDisplay.scaleFactor !== display.scaleFactor
    ) {
      this.mainWindow.setBounds(newPos);
    }
    this._lastResizeBounds = { ...newPos };
    this._baseBoundsBeforeResize =
      display && !this._isMainWindowAtBaseSize(newPos)
        ? this._getDesiredMainWindowBounds(display, WINDOW_SIZES.BASE)
        : null;
    this._activeHorizontalDirection = null;
    this._notifyMainWindowHorizontalDirection();
    return { applied: true, bounds: newPos };
  }

  // Re-clamp dragged spots or re-anchor default spots after work-area or monitor changes.
  _reanchorMainWindow() {
    return this._enqueueMainWindowMutation(() => {
      if (
        !this.mainWindow ||
        this.mainWindow.isDestroyed() ||
        typeof this.mainWindow.getBounds !== "function" ||
        this.dragManager?.isDragActive?.()
      ) {
        return;
      }
      const currentBounds = this.mainWindow.getBounds();
      const display = this._getMainWindowDisplayFor(currentBounds);
      if (!display) return;
      const newPos = this._getDesiredMainWindowBounds(
        display,
        this._normalizeMainWindowSize(currentBounds)
      );
      if (newPos.x === currentBounds.x && newPos.y === currentBounds.y) return;
      debugLogger.debug(
        "[WindowManager] Re-anchoring dictation panel to the corrected work area",
        { from: currentBounds, to: newPos },
        "window"
      );
      this._moveMainWindowTo(newPos, display);
    });
  }

  _shouldRunIdleScreenFollow() {
    // Under XWayland, X11 cursor queries freeze while native Wayland windows hold pointer focus.
    if (process.platform === "linux" && getLinuxSessionInfo().isWayland) {
      return false;
    }
    if (
      this.isQuitting ||
      this._onboardingActive ||
      this._floatingIconAutoHide ||
      !this.mainWindow ||
      this.mainWindow.isDestroyed() ||
      typeof this.mainWindow.isVisible !== "function" ||
      !this.mainWindow.isVisible() ||
      this.mainWindow.isMinimized?.() ||
      typeof screen.getAllDisplays !== "function" ||
      typeof screen.getCursorScreenPoint !== "function" ||
      typeof screen.getDisplayNearestPoint !== "function"
    ) {
      return false;
    }
    return screen.getAllDisplays().length > 1;
  }

  _syncIdleScreenFollow() {
    if (!this._shouldRunIdleScreenFollow()) {
      this._stopIdleScreenFollow();
      return;
    }
    if (this._idleScreenFollowTimer) return;
    this._idleScreenFollowTimer = setInterval(() => {
      void this._tickIdleScreenFollow();
    }, IDLE_SCREEN_FOLLOW_INTERVAL_MS);
    this._idleScreenFollowTimer.unref?.();
  }

  _stopIdleScreenFollow() {
    if (this._idleScreenFollowTimer) {
      clearInterval(this._idleScreenFollowTimer);
      this._idleScreenFollowTimer = null;
    }
  }

  async _tickIdleScreenFollow() {
    if (!this._shouldRunIdleScreenFollow()) {
      this._stopIdleScreenFollow();
      return { applied: false };
    }
    if (
      this._mainWindowPlacementCoordinator?.isPending?.() ||
      this.isDictationActive() ||
      this.hasActivePushSession() ||
      this.dragManager?.isDragActive?.() ||
      this._mainWindowInteractive ||
      typeof this.mainWindow.getBounds !== "function"
    ) {
      return { applied: false };
    }
    const currentBounds = this.mainWindow.getBounds();
    if (!this._isMainWindowAtBaseSize(currentBounds)) {
      return { applied: false };
    }
    const currentDisplay = this._getMainWindowDisplayFor(currentBounds);
    if (!currentDisplay) {
      return { applied: false };
    }

    const cursor = screen.getCursorScreenPoint();
    const cursorDisplay = plasmaWorkAreas.resolve(screen.getDisplayNearestPoint(cursor));
    if (!cursorDisplay || cursorDisplay.id === currentDisplay.id) {
      this._parkedCursorPoint = null;
      return { applied: false };
    }

    if (this._parkedCursorPoint) {
      const movedDistance = Math.hypot(
        cursor.x - this._parkedCursorPoint.x,
        cursor.y - this._parkedCursorPoint.y
      );
      if (movedDistance <= PARKED_CURSOR_WAKE_DISTANCE_PX) {
        return { applied: false };
      }
      this._parkedCursorPoint = null;
    }

    return this._mainWindowPlacementCoordinator.request(
      async () => cursorDisplay,
      (targetDisplay, isCurrent) =>
        this._enqueueMainWindowMutation(() =>
          this._performActiveDisplayReposition(targetDisplay, isCurrent, { fromIdleFollow: true })
        )
    );
  }

  // hide() also hides Chromium's child input window (Chrome_RenderWidgetHostHWND),
  // and showing the pill again does not bring it back. Clicks then land on the
  // non-focusable top-level window, which answers WM_MOUSEACTIVATE with
  // MA_NOACTIVATEANDEAT, so Windows drops every button press while moves and
  // releases still arrive: the pill can't be clicked or dragged until something
  // resizes the window (a menu or toast). A resize shows the child again, so
  // nudge the width and put it back.
  _restoreWin32MainWindowClicks() {
    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    // Electron stores the non-resizable pill's requested size in its constraints.
    // Reading the size from getBounds() instead rounds screen edges outward at
    // fractional DPI, so restoring that size would grow the window on each show.
    const [width, height] = win.getMinimumSize();
    // Nudge past the rounded bounds so the renderer's DIP size also changes.
    win.setBounds({ ...bounds, width: bounds.width + 1 });
    win.setBounds({ ...bounds, width, height });
  }

  showDictationPanel(options = {}) {
    if (this._onboardingActive) return;
    const {
      focus = false,
      reposition = false,
      targetPidPromise,
      useLastTarget = Boolean(targetPidPromise),
    } = options;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    if (reposition) {
      void this._repositionToActiveDisplay(targetPidPromise, { useLastTarget });
    }
    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore();
    }
    if (!this.mainWindow.isVisible()) {
      if (typeof this.mainWindow.showInactive === "function") {
        this.mainWindow.showInactive();
      } else {
        this.mainWindow.show();
      }
    }
    if (focus) {
      this.mainWindow.focus();
    }
    this._syncIdleScreenFollow();
  }

  setOnboardingActive(active) {
    const nextActive = active === true;
    if (!nextActive) this.permissionGuide?.close();
    if (nextActive === this._onboardingActive) {
      if (nextActive) this._hideNormalAppSurfaces();
      return true;
    }

    if (nextActive) {
      this.cancelPushState();
      this._onboardingActive = true;
      this._stopIdleScreenFollow();
      this.sendCancelDictation();
      this._hideNormalAppSurfaces();
      return true;
    }

    this.cancelPushState();
    this.endOnboardingDemo();
    this.sendCancelDictation();
    this.hideDictationPanel();
    this._onboardingActive = false;
    if (!this._floatingIconAutoHide) this.showDictationPanel({ reposition: true });
    this.requestCancelShortcutApproval();
    this.agentWindow?.prewarm();
    if (this.hotkeyManager.getSlotHotkeys("annotate").length > 0) this.annotateWindow?.prewarm();
    return true;
  }

  _hideNormalAppSurfaces() {
    this.hideDictationPanel();
    this.hideTranscriptionPreview();
    this.agentWindow?.dismiss();
    this.annotateWindow?.dismiss();
    this.dismissMeetingNotification({ flushQueued: false });
  }

  beginOnboardingDemo(kind) {
    if (!ONBOARDING_DEMO_KINDS.has(kind)) return false;
    this.cancelPushState();
    this._onboardingActive = true;
    this._onboardingDemoKind = kind;
    // A prior recording must not leak into a new correlated demo session.
    this.sendCancelDictation();
    this.hideDictationPanel();
    return true;
  }

  isOnboardingDemoActive() {
    return this._onboardingDemoKind !== null;
  }

  isOnboardingActive() {
    return this._onboardingActive;
  }

  stopOnboardingDemoRecording() {
    if (!this._onboardingDemoKind) return false;
    this.sendStopDictation();
    this.hideDictationPanel();
    return true;
  }

  endOnboardingDemo() {
    // Before the early return on purpose: IPCHandlers' demo session must die
    // on every teardown path even if the demo kind is already gone — a stale
    // session broadcasts every later dictation on onboarding-demo-event.
    this.onOnboardingDemoTeardown?.();
    if (!this._onboardingDemoKind) return false;
    this.cancelPushState();
    // Leaving/retrying is cancellation, not a transcription request. The
    // overlay owns AudioManager, so route cleanup must be delivered there.
    this.sendCancelDictation();
    this.hideDictationPanel();
    this._onboardingDemoKind = null;
    return true;
  }

  _clearControlPanelVisibilityTimer() {
    clearTimeout(this._controlPanelVisibilityTimer);
    this._controlPanelVisibilityTimer = null;
  }

  _showControlPanel({ onlyBeforeFirstShow = false } = {}) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    // onlyBeforeFirstShow reveals a new panel only while its visibility timer is pending;
    // after that, a hidden or minimized panel stays as the user left it.
    if (onlyBeforeFirstShow && this._controlPanelVisibilityTimer === null) return;
    // Cancel the backstop either way: once the window has been shown on purpose,
    // a later timer firing could pull it back out of the tray.
    this._clearControlPanelVisibilityTimer();
    if (win.isVisible()) return;
    this.showControlPanel();
  }

  // Every path that opens the control panel comes through here. The Dock is
  // reported first: on an active app dock.show() activates the Dock and then
  // re-activates the app, which macOS does not honour, so a window surfaced
  // before it is left behind the previously frontmost app. show() runs even
  // for a visible window, since on macOS it activates the app while another
  // app is active and focus() does not. `activate: false` skips that for an
  // open panel, for openers that send the user to another app (joining a
  // meeting, the meeting hotkey mid-call): the panel updates behind it.
  showControlPanel({ activate = true } = {}) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    this._clearControlPanelVisibilityTimer();
    dockManager.setControlPanelVisible(true);
    if (win.isMinimized()) win.restore();
    if (activate || !win.isVisible()) win.show();
    win.focus();
    // An opener that leaves the user in another app must not raise a dialog over it.
    if (activate) this.requestCancelShortcutApproval();
  }

  // GNOME asks once before Escape can cancel from any app. Ask while the user is
  // in the control panel, never during onboarding or mid-dictation, where the
  // dialog would take focus from what they are dictating into.
  requestCancelShortcutApproval() {
    const win = this.controlPanelWindow;
    if (
      this._onboardingActive ||
      this.isDictationActive() ||
      !win ||
      win.isDestroyed() ||
      !win.isVisible()
    ) {
      return;
    }
    this.hotkeyManager.requestGnomeCancelShortcutApproval().catch((err) => {
      debugLogger.warn("[WindowManager] GNOME cancel shortcut approval failed:", err.message);
    });
  }

  // Compact onboarding starts at smaller bounds, but every mode exposes the
  // complete window-control contract so a frameless window never traps the
  // user in setup.
  _applyOnboardingWindowChrome(win, mode) {
    win.setResizable(true);
    win.setMinimizable(true);
    win.setMaximizable(true);
    win.setClosable(true);
    win.setFullScreenable(false);
    // Floor at the mode's canonical size so no step renders below the bounds
    // it was designed for — clamped to the work area, or a 1366x768-class
    // display could never fit (and setContentBounds would fight the minimum).
    const floor = ONBOARDING_WINDOW_SIZES[ONBOARDING_WINDOW_SIZE_KEYS[mode]];
    const { workArea } = screen.getDisplayMatching(win.getBounds());
    win.setMinimumSize(
      Math.min(floor.width, workArea.width),
      Math.min(floor.height, workArea.height)
    );
    if (process.platform === "darwin" && typeof win.setWindowButtonVisibility === "function") {
      win.setWindowButtonVisibility(true);
    }
  }

  setOnboardingWindowMode(mode) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return false;
    if (mode !== "restore" && !Object.hasOwn(ONBOARDING_WINDOW_SIZE_KEYS, mode)) return false;
    if (mode !== "restore" && (win.isFullScreen() || win.isMaximized())) {
      // Entering onboarding from a maximized/fullscreen control panel must not
      // refuse: each mode is applied at its canonical centered bounds, which
      // only take effect from a normal window state. Both modes stay
      // maximizable, so the user can simply maximize again afterwards.
      if (win.isFullScreen()) win.setFullScreen(false);
      if (win.isMaximized()) win.unmaximize();
    }

    const current = win.getContentBounds();
    const { workArea } = screen.getDisplayMatching(win.getBounds());

    if (mode === "restore") {
      // A maximized/fullscreen window the user made keeps its bounds, but the
      // chrome state below must still be restored and the tracking cleared —
      // refusing outright left setFullScreenable(false) and onboarding's
      // minimum-size floor on the control panel for the rest of its life.
      if (!win.isFullScreen() && !win.isMaximized() && this._onboardingRestoreBounds) {
        win.setContentBounds(clampedBounds(this._onboardingRestoreBounds, workArea), true);
      }
      const state = this._onboardingWindowState;
      if (state) {
        win.setResizable(state.resizable);
        win.setMinimizable(state.minimizable);
        win.setMaximizable(state.maximizable);
        win.setClosable(state.closable);
        win.setFullScreenable(state.fullscreenable);
        if (state.minimumSize) win.setMinimumSize(...state.minimumSize);
      }
      if (process.platform === "darwin" && typeof win.setWindowButtonVisibility === "function") {
        win.setWindowButtonVisibility(true);
      }
      this._onboardingRestoreBounds = null;
      this._onboardingWindowMode = null;
      this._onboardingWindowState = null;
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    if (!this._onboardingRestoreBounds) {
      this._onboardingRestoreBounds = current;
      this._onboardingWindowState = {
        resizable: win.isResizable(),
        minimizable: win.isMinimizable(),
        maximizable: win.isMaximizable(),
        closable: win.isClosable(),
        fullscreenable: win.isFullScreenable(),
        minimumSize: win.getMinimumSize(),
      };
    }

    this._applyOnboardingWindowChrome(win, mode);

    if (this._onboardingWindowMode === mode) {
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    const target = ONBOARDING_WINDOW_SIZES[ONBOARDING_WINDOW_SIZE_KEYS[mode]];
    const next = centeredBounds(current, target, workArea);
    if (
      current.x === next.x &&
      current.y === next.y &&
      current.width === next.width &&
      current.height === next.height
    ) {
      this._onboardingWindowMode = mode;
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    win.setContentBounds(next, true);
    this._onboardingWindowMode = mode;
    this._showControlPanel({ onlyBeforeFirstShow: true });
    return true;
  }

  hideControlPanelToTray() {
    if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
      return;
    }

    // An explicit hide is authoritative: the visibility backstop exists to
    // rescue a window that never got shown, and letting it fire now would
    // pull the panel (and the Dock icon) back out of the tray.
    this._clearControlPanelVisibilityTimer();
    // A demo left running when the panel hides would keep swallowing normal
    // dictations (paste suppressed, transcripts rerouted to the demo session).
    this.endOnboardingDemo();
    // The guide cannot watch the panel's hide event (occlusion fires it too),
    // so the one real hide path tells it.
    this.permissionGuide?.close(false, true);
    this.controlPanelWindow.hide();
    dockManager.setControlPanelVisible(false);
  }

  hideDictationPanel({ onlyIfIdle = false } = {}) {
    if (onlyIfIdle && (this.isDictationActive() || this.hasActivePushSession())) {
      return;
    }
    this._mainWindowPlacementCoordinator.cancelPending();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.hide();
    this._stopIdleScreenFollow();
  }

  isDictationPanelVisible() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return false;
    }

    if (this.mainWindow.isMinimized && this.mainWindow.isMinimized()) {
      return false;
    }

    return this.mainWindow.isVisible();
  }

  registerMainWindowEvents() {
    const win = this.mainWindow;
    if (!win) {
      return;
    }

    if (process.platform === "linux" || process.platform === "win32") {
      // backgroundThrottling:false keeps document.visibilityState visible even
      // after hide(). Native visibility owns the Linux input-region and the
      // Windows window-shape updates, which pause while the pill is hidden.
      for (const event of ["show", "hide", "minimize", "restore"]) {
        win.on(event, () => {
          win.webContents.send(
            "main-window-visibility-changed",
            win.isVisible() && !win.isMinimized()
          );
        });
      }
    }

    if (process.platform === "win32") {
      const shape = this._win32MainWindowShape();
      win.on("hide", () => shape.set(null));
      for (const event of ["resize", "move"]) {
        win.on(event, shape.revalidate);
      }
    }

    const onDisplayChanged = () => {
      if (this.mainWindow !== win || win.isDestroyed()) return;
      void this._reanchorMainWindow?.()?.then(() => this.agentWindow?.refit());
      this._syncIdleScreenFollow?.();
    };
    for (const event of DISPLAY_EVENTS) screen.on?.(event, onDisplayChanged);

    // Safety timeout: force show the window if ready-to-show doesn't fire within 10 seconds
    const showTimeout = setTimeout(() => {
      if (
        this.mainWindow &&
        !this.mainWindow.isDestroyed() &&
        !this.mainWindow.isVisible() &&
        !this._floatingIconAutoHide
      ) {
        this.showDictationPanel?.({ reposition: true });
      }
    }, 10000);

    win.once("ready-to-show", () => {
      clearTimeout(showTimeout);
      this.enforceMainWindowOnTop();
      if (!this.mainWindow.isVisible() && !this._floatingIconAutoHide) {
        this.showDictationPanel?.({ reposition: true });
      }
    });

    win.on("show", () => {
      this.enforceMainWindowOnTop();
      if (process.platform === "win32") this._restoreWin32MainWindowClicks?.();
      this._syncIdleScreenFollow?.();
    });

    win.on("hide", () => this._stopIdleScreenFollow?.());
    win.on("minimize", () => this._stopIdleScreenFollow?.());
    win.on("restore", () => this._syncIdleScreenFollow?.());

    win.on("focus", () => this.enforceMainWindowOnTop());

    win.on("closed", () => {
      clearTimeout(showTimeout);
      for (const event of DISPLAY_EVENTS) screen.removeListener?.(event, onDisplayChanged);
      if (this.mainWindow !== win) return;
      this._stopIdleScreenFollow?.();
      this.setDictationLifecycleState?.(DICTATION_LIFECYCLE.IDLE);
      this.dragManager?.cleanup?.();
      this.mainWindow = null;
    });
  }

  enforceMainWindowOnTop() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      WindowPositionUtil.setupAlwaysOnTop(this.mainWindow);
    }
  }

  async showMeetingNotification(promptData, { autoDismiss = true } = {}) {
    if (this._onboardingActive) {
      // No card will settle this detection, and while it stays active the
      // engine skips every repeat of it.
      if (promptData?.detectionId) {
        this.meetingDetectionEngine?.handleDetectionNotificationClosed?.(promptData.detectionId, {
          flushQueued: false,
        });
      }
      return false;
    }
    this._cancelMeetingNavigation("STALE_NOTIFICATION");
    const previousOwner = this._meetingNotificationOwner;
    if (
      previousOwner?.detection &&
      previousOwner.prompt.detectionId !== promptData.detectionId &&
      this.meetingDetectionEngine?.activeDetections?.get(previousOwner.prompt.detectionId) ===
        previousOwner.detection
    ) {
      this.meetingDetectionEngine.activeDetections.delete(previousOwner.prompt.detectionId);
    }
    this._meetingNotificationOwner = null;
    if (this.notificationWindow && !this.notificationWindow.isDestroyed()) {
      const previousWindow = this.notificationWindow;
      this.notificationWindow = null;
      this._pendingNotificationData = null;
      previousWindow.close();
    }
    this._notificationDismissTimer.cancel();
    if (this._notificationReadyFallback) {
      clearTimeout(this._notificationReadyFallback);
      this._notificationReadyFallback = null;
    }

    void plasmaWorkAreas.refresh();
    const position = WindowPositionUtil.getNotificationPosition(
      this._getCursorDisplay() || screen.getPrimaryDisplay()
    );

    const win = new BrowserWindow({
      ...NOTIFICATION_WINDOW_CONFIG,
      // Linux has no setFocusable, so the picker's typing needs this from creation.
      ...(process.platform === "linux" && { focusable: true, type: "normal" }),
      ...position,
    });
    this.notificationWindow = win;

    // "closed" fires asynchronously, so a replaced prompt's window emits it
    // after the replacement already took over the reference and the countdown.
    win.on("closed", () => {
      if (this.notificationWindow !== win) return;
      const closedDetectionId = this._pendingNotificationData?.detectionId ?? null;
      this.notificationWindow = null;
      this._meetingNotificationOwner = null;
      this._pendingNotificationData = null;
      this._notificationDismissTimer.cancel();
      if (this._notificationReadyFallback) {
        clearTimeout(this._notificationReadyFallback);
        this._notificationReadyFallback = null;
      }
      if (closedDetectionId) {
        this.meetingDetectionEngine?.handleDetectionNotificationClosed?.(closedDetectionId);
      }
    });

    win.setContentProtection(true);

    if (process.platform === "darwin") {
      win.setIgnoreMouseEvents(true, { forward: true });
    }

    // Notifications must clear every other window, including our own floating
    // dictation panel and the agent window.
    WindowPositionUtil.setupAlwaysOnTop(win, { level: "screen-saver" });

    this._pendingNotificationData = promptData;
    const owner = {
      prompt: promptData,
      window: win,
      detection: this.meetingDetectionEngine?.activeDetections?.get(promptData.detectionId),
      selectedDestination: null,
      createRequests: new Map(),
      layoutRevision: 0,
      mode: "closed",
      pointerInside: false,
    };
    this._meetingNotificationOwner = owner;
    const retireRenderer = () => {
      if (this._meetingNotificationOwner !== owner) return;
      this.dismissMeetingNotification();
    };
    const notificationContents = win.webContents;
    notificationContents.once("render-process-gone", retireRenderer);
    win.on("closed", () => {
      notificationContents.removeListener("render-process-gone", retireRenderer);
    });
    if (process.platform === "linux") win.setShape([MEETING_NOTIFICATION_CARD_REGION]);
    win.on("blur", () => {
      if (!this.isMeetingNotificationOwner(owner) || owner.mode === "closed") return;
      this.setMeetingNotificationSurface(owner, {
        revision: owner.layoutRevision + 1,
        mode: "closed",
        contentHeight: NOTIFICATION_WINDOW_CONFIG.height,
        regions: [MEETING_NOTIFICATION_CARD_REGION],
        focus: "release",
      });
      win.webContents.send("meeting-notification-surface-closed", {
        revision: owner.layoutRevision,
      });
    });
    const refit = () => {
      if (!this.isMeetingNotificationOwner(owner) || !owner.surface) return;
      this.setMeetingNotificationSurface(owner, {
        ...owner.surface,
        revision: owner.layoutRevision + 1,
        focus: "keep",
      });
      win.webContents.send("meeting-notification-surface-resized", {
        revision: owner.layoutRevision,
      });
    };
    for (const event of DISPLAY_EVENTS) screen.on(event, refit);
    win.on("closed", () => {
      for (const event of DISPLAY_EVENTS) screen.removeListener(event, refit);
    });

    // Everything past the load addresses `win` directly: a replacement taking
    // over mid-load must not have this prompt's data, countdown or force-show
    // applied to its window.
    try {
      if (process.env.NODE_ENV === "development") {
        await DevServerManager.waitForDevServer();
        if (this.notificationWindow !== win) return false;
        await win.loadURL(`${DevServerManager.DEV_SERVER_URL}?meeting-notification=true`);
      } else {
        const fileInfo = DevServerManager.getAppFilePath(false);
        await win.loadFile(fileInfo.path, {
          query: { ...fileInfo.query, "meeting-notification": "true" },
        });
      }
    } catch (error) {
      // A load aborted by our own replacement or dismissal is not a failure —
      // but the caller must still learn the notification never appeared.
      if (this.notificationWindow !== win) return false;
      this.dismissMeetingNotification();
      throw error;
    }
    if (this.notificationWindow !== win) return false;
    if (this._onboardingActive) {
      // Queued prompts would only reach the same closed gate.
      this.dismissMeetingNotification({ flushQueued: false });
      return false;
    }

    const readyFallback = setTimeout(() => {
      if (this._notificationReadyFallback !== readyFallback) return;
      this._notificationReadyFallback = null;
      if (this._onboardingActive || this.notificationWindow !== win || win.isDestroyed()) return;
      debugLogger.warn("Notification renderer did not signal ready, force-showing", {}, "meeting");
      win.webContents.send("meeting-notification-data", promptData);
      this.showNotificationWindow(win.webContents);
    }, 3000);
    this._notificationReadyFallback = readyFallback;

    if (autoDismiss) {
      this._notificationDismissTimer.start(getNotificationTimeoutMs(promptData.source));
    }
    return true;
  }

  // Only the window that loaded the prompt may reveal it: a stale window's late
  // "ready" must not clear the fallback that would force-show its replacement.
  showNotificationWindow(ownerWebContents) {
    if (this._onboardingActive) {
      this.dismissMeetingNotification({ flushQueued: false });
      return;
    }
    const win = this.notificationWindow;
    if (!win || win.isDestroyed() || (ownerWebContents && win.webContents !== ownerWebContents)) {
      return;
    }

    if (this._notificationReadyFallback) {
      clearTimeout(this._notificationReadyFallback);
      this._notificationReadyFallback = null;
    }
    win.showInactive();
    if (this._meetingNotificationOwner) this._meetingNotificationOwner.shown = true;
  }

  dismissMeetingNotification({ notifyEngine = true, flushQueued = true } = {}) {
    const notification = this._pendingNotificationData;
    this._meetingNotificationOwner = null;
    this._pendingNotificationData = null;
    if (this._notificationReadyFallback) {
      clearTimeout(this._notificationReadyFallback);
      this._notificationReadyFallback = null;
    }
    this._notificationDismissTimer.cancel();
    const win = this.notificationWindow;
    this.notificationWindow = null;
    if (win && !win.isDestroyed()) win.close();
    if (notifyEngine && notification?.detectionId) {
      this.meetingDetectionEngine?.handleDetectionNotificationClosed?.(notification.detectionId, {
        flushQueued,
      });
    }
  }

  sendToControlPanel(channel, data) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    if (win.webContents.isLoading()) {
      win.webContents.once("did-finish-load", () => {
        if (!win.isDestroyed()) win.webContents.send(channel, data);
      });
    } else {
      win.webContents.send(channel, data);
    }
  }

  async queueMeetingNoteNavigation(payload, options) {
    if (!payload.navigationId) {
      this._pendingMeetingNoteNavigation = payload;
      try {
        await this.createControlPanelWindow(options);
        if (this._pendingMeetingNoteNavigation === payload)
          this.sendToControlPanel("meeting-note-navigation-pending");
      } catch (error) {
        if (this._pendingMeetingNoteNavigation === payload)
          this._pendingMeetingNoteNavigation = null;
        this.meetingDetectionEngine?.abandonMeetingNote?.(payload.noteSessionId);
        throw error;
      }
      return;
    }
    if (!this.isMeetingNotificationOwner(options.owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    this._cancelMeetingNavigation("STALE_NOTIFICATION");
    let resolve;
    const result = new Promise((done) => {
      resolve = done;
    });
    const operation = {
      payload,
      owner: options.owner,
      resolve,
      consumed: false,
      panel: null,
    };
    this._meetingNavigationOperation = operation;
    // Bound panel creation as well as the renderer handshake; reset at delivery.
    operation.timer = setTimeout(
      () => this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" }),
      15000
    );
    void (async () => {
      try {
        await this.createControlPanelWindow({ activate: options.activate });
        if (this._meetingNavigationOperation !== operation) return;
        const panel = this.controlPanelWindow;
        if (!panel || panel.isDestroyed()) throw new Error("Panel unavailable");
        operation.panel = panel;
        operation.contents = panel.webContents;
        operation.onClose = () =>
          this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" });
        panel.once("closed", operation.onClose);
        panel.webContents.once("render-process-gone", operation.onClose);
        const deliver = () => {
          if (this._meetingNavigationOperation !== operation) return;
          if (this.controlPanelWindow !== panel || panel.isDestroyed()) {
            this._settleMeetingNavigation(operation, {
              success: false,
              code: "STALE_NOTIFICATION",
            });
            return;
          }
          clearTimeout(operation.timer);
          operation.timer = setTimeout(
            () =>
              this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" }),
            15000
          );
          this._pendingMeetingNoteNavigation = payload;
          panel.webContents.send("meeting-note-navigation-pending");
        };
        operation.deliver = deliver;
        // Not did-finish-load: creating a panel resolves inside it, with isLoading() still true.
        // Waiting keeps a reloading panel's outgoing document from taking the navigation.
        if (panel.webContents.isLoading()) panel.webContents.once("did-stop-loading", deliver);
        else deliver();
      } catch {
        this._settleMeetingNavigation(operation, { success: false, code: "START_FAILED" });
      }
    })();
    return result;
  }

  isMeetingNoteNavigationPending(noteSessionId) {
    if (noteSessionId == null) return false;
    return (
      this._pendingMeetingNoteNavigation?.noteSessionId === noteSessionId ||
      // A navigation still waiting for a reloading panel isn't pending yet.
      this._meetingNavigationOperation?.payload.noteSessionId === noteSessionId
    );
  }

  _settleMeetingNavigation(operation, result) {
    if (this._meetingNavigationOperation !== operation) return;
    if (!result.success)
      this.meetingDetectionEngine?.abandonMeetingNote?.(operation.payload.noteSessionId);
    this._meetingNavigationOperation = null;
    clearTimeout(operation.timer);
    operation.panel?.removeListener("closed", operation.onClose);
    operation.contents?.removeListener("render-process-gone", operation.onClose);
    if (operation.deliver) operation.contents.removeListener("did-stop-loading", operation.deliver);
    if (this._pendingMeetingNoteNavigation === operation.payload)
      this._pendingMeetingNoteNavigation = null;
    operation.resolve(result);
  }

  _cancelMeetingNavigation(code) {
    const operation = this._meetingNavigationOperation;
    if (operation) this._settleMeetingNavigation(operation, { success: false, code });
  }

  consumePendingMeetingNoteNavigation(sender) {
    const payload = this._pendingMeetingNoteNavigation;
    if (payload?.navigationId) {
      const operation = this._meetingNavigationOperation;
      if (
        !operation ||
        operation.payload !== payload ||
        operation.panel !== this.controlPanelWindow ||
        operation.contents !== sender
      )
        return null;
      operation.consumed = true;
    }
    this._pendingMeetingNoteNavigation = null;
    return payload;
  }

  confirmMeetingNoteNavigation(sender, navigationId, status = "ready") {
    const operation = this._meetingNavigationOperation;
    if (
      !operation ||
      operation.payload.navigationId !== navigationId ||
      !operation.consumed ||
      operation.panel !== this.controlPanelWindow ||
      operation.contents !== sender
    ) {
      return { success: false, code: "STALE_NOTIFICATION" };
    }
    let result;
    if (status === "cancel") result = { success: false, code: "START_FAILED" };
    else if (status !== "ready") return { success: false, code: "INVALID_REQUEST" };
    else {
      try {
        const db = this.meetingDetectionEngine.databaseManager;
        const note = db.getNote(operation.payload.noteId);
        if (!describeMeetingNote(db, note)) result = { success: false, code: "NOTE_UNAVAILABLE" };
        else if (
          note.space_id !== operation.payload.spaceId ||
          note.folder_id !== operation.payload.folderId
        ) {
          result = {
            success: false,
            code: "LINKED_NOTE_CHANGED",
            context: meetingDestinationContext(db, operation.owner, this.meetingRecentDestinations),
          };
        } else result = { success: true, value: note };
      } catch {
        result = { success: false, code: "NOTE_UNAVAILABLE" };
      }
    }
    this._settleMeetingNavigation(operation, result);
    return result;
  }

  async queueNoteNavigation(payload, options) {
    this._pendingNoteNavigation = payload;
    await this.createControlPanelWindow(options);
    this.sendToControlPanel("note-navigation-pending");
  }

  consumePendingNoteNavigation() {
    const payload = this._pendingNoteNavigation;
    this._pendingNoteNavigation = null;
    return payload;
  }

  snapControlPanelToMeetingMode() {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    if (!this._preMeetingBounds) this._preMeetingBounds = win.getBounds();
    const display = screen.getPrimaryDisplay();
    const workArea = display.workArea;
    const width = Math.round(workArea.width / 3);
    win.setBounds({
      x: workArea.x + workArea.width - width,
      y: workArea.y,
      width,
      height: workArea.height,
    });
    win.focus();
  }

  restoreControlPanelFromMeetingMode() {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    if (this._preMeetingBounds) {
      win.setBounds(this._preMeetingBounds);
      this._preMeetingBounds = null;
    } else {
      const { width, height } = CONTROL_PANEL_CONFIG;
      win.setSize(width, height);
      win.center();
    }
  }

  refreshLocalizedUi() {
    MenuManager.setupMainMenu(() => this.openSettings());
    this.agentWindow?.refreshLocalizedUi();

    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      MenuManager.setupControlPanelMenu(this.controlPanelWindow, (section) =>
        this.openSettings(section)
      );
      this.controlPanelWindow.setTitle(i18nMain.t("window.controlPanelTitle"));
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.setTitle(i18nMain.t("window.voiceRecorderTitle"));
    }
  }

  _isSettingsSender(event) {
    const win = this.controlPanelWindow;
    return (
      !!win &&
      !win.isDestroyed() &&
      event.sender === win.webContents &&
      event.senderFrame === win.webContents.mainFrame
    );
  }

  getSettingsDocumentId(event) {
    return this._isSettingsSender(event) ? this._settingsDocumentId : null;
  }

  setSettingsHostReady(event, hostId, ready, documentId) {
    if (
      !this._isSettingsSender(event) ||
      documentId !== this._settingsDocumentId ||
      typeof hostId !== "string" ||
      !hostId ||
      hostId.length > 128 ||
      typeof ready !== "boolean"
    )
      return;
    if (ready) {
      this._settingsHost = { id: hostId, frame: event.senderFrame, deliveredRequestId: null };
      this._deliverPendingSettingsOpen();
    } else if (this._settingsHost?.id === hostId) {
      this._settingsHost = null;
    }
  }

  // Onboarding and sign-in have no Settings host, so an open request made there
  // is dropped instead of replayed once the normal app mounts one.
  setSettingsBlocked(event, blocked) {
    if (!this._isSettingsSender(event)) return;
    this._settingsBlocked = blocked;
    if (!blocked) return;
    this._pendingSettingsOpen = null;
    this._pendingSettingsSection = null;
  }

  acknowledgeSettingsOpen(event, hostId, requestId) {
    if (
      !this._isSettingsSender(event) ||
      this._settingsHost?.id !== hostId ||
      this._settingsHost.frame !== event.senderFrame ||
      requestId !== this._pendingSettingsOpen
    )
      return;
    this._pendingSettingsOpen = null;
    this._pendingSettingsSection = null;
  }

  _deliverPendingSettingsOpen() {
    const win = this.controlPanelWindow;
    if (
      !win ||
      win.isDestroyed() ||
      !this._settingsHost ||
      this._settingsHost.frame !== win.webContents.mainFrame ||
      this._pendingSettingsOpen === null ||
      this._settingsHost.deliveredRequestId === this._pendingSettingsOpen
    )
      return;
    this._settingsHost.deliveredRequestId = this._pendingSettingsOpen;
    win.webContents.send("show-settings", {
      hostId: this._settingsHost.id,
      requestId: this._pendingSettingsOpen,
      section: this._pendingSettingsSection ?? undefined,
    });
  }

  async openSettings(section) {
    // A document load is not React/auth/policy readiness. Keep the open intent
    // and any named section until the eligible host acknowledges them.
    if (this._settingsBlocked) {
      await this.createControlPanelWindow();
      return;
    }
    if (section) this._pendingSettingsSection = section;
    this._pendingSettingsOpen = ++this._settingsRequestId;
    await this.createControlPanelWindow();
    this._deliverPendingSettingsOpen();
  }

  showLoadFailureDialog(windowName, errorCode, errorDescription, validatedURL) {
    if (this.loadErrorShown) {
      return;
    }
    this.loadErrorShown = true;
    const detailLines = [
      i18nMain.t("dialog.loadFailure.detail.window", { windowName }),
      i18nMain.t("dialog.loadFailure.detail.error", { errorCode, errorDescription }),
      validatedURL ? i18nMain.t("dialog.loadFailure.detail.url", { url: validatedURL }) : null,
      i18nMain.t("dialog.loadFailure.detail.hint"),
    ].filter(Boolean);
    dialog.showMessageBox({
      type: "error",
      title: i18nMain.t("dialog.loadFailure.title"),
      message: i18nMain.t("dialog.loadFailure.message"),
      detail: detailLines.join("\n"),
    });
  }
}

module.exports = WindowManager;
