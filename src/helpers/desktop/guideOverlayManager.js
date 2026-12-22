const path = require("path");
const { BrowserWindow: ElectronBrowserWindow, screen: electronScreen } = require("electron");
const DevServerManager = require("../devServerManager");
const { isFromWindow } = require("../ipcSender");
const { AnnotationOverlayBudget, isAnnotationStep } = require("./actionSchema");

const DEFAULT_GUIDE_COLOR = "#2563eb";
const VALID_MODES = new Set(["assist", "guide", "preview", "background", "control"]);
const CALLOUT_WIDTH = 248;
const CALLOUT_BASE_HEIGHT = 64;
const IDLE_WINDOW_DESTROY_MS = 1500;

function clampCalloutInDisplay(anchorX, anchorY, text, displayWidth, displayHeight) {
  const extraLines = Math.min(3, Math.floor((text?.length || 0) / 38));
  const cardHeight = CALLOUT_BASE_HEIGHT + extraLines * 18;
  const margin = 12;
  const safeW = Math.max(CALLOUT_WIDTH + margin * 2, displayWidth);
  const safeH = Math.max(cardHeight + margin * 2, displayHeight);

  let x = anchorX + 18;
  if (x + CALLOUT_WIDTH + margin > safeW) {
    x = anchorX - CALLOUT_WIDTH - 18;
  }
  x = Math.max(margin, Math.min(safeW - CALLOUT_WIDTH - margin, Math.round(x)));

  let y = anchorY - Math.round(cardHeight / 2);
  y = Math.max(margin, Math.min(safeH - cardHeight - margin, Math.round(y)));

  const cardRect = { x, y, width: CALLOUT_WIDTH, height: cardHeight };
  // Matches DesktopGuideOverlay callout card p-3 (12px) padding and size-5.5 (22px) dismiss button
  const closeRect = { x: x + CALLOUT_WIDTH - 34, y: y + 12, width: 22, height: 22 };
  return { cardRect, closeRect };
}

/**
 * Coordinates the click-through Guide overlay BrowserWindow (`?guide-overlay=true`),
 * live Accessibility/UIA element re-anchoring, OpenWhispr Pointer preview indicator,
 * and active `DesktopControlMode` across macOS and Windows.
 */
class GuideOverlayManager {
  constructor({
    BrowserWindowClass = ElectronBrowserWindow,
    screenApi = electronScreen,
    platform = process.platform,
    observer = null,
    killswitch = null,
    loadOverlayWindow = null,
  } = {}) {
    this.BrowserWindowClass = BrowserWindowClass;
    this.screenApi = screenApi;
    this.platform = platform;
    this.observer = observer;
    this.killswitch = killswitch;
    this.loadOverlayWindow = loadOverlayWindow;

    this.mode = "control";
    this.scopedApp = null;
    this.budget = new AnnotationOverlayBudget();
    this.pointer = null;

    this.window = null;
    this.windowReady = false;
    this.interactive = false;
    this.activeDisplay = null;
    this._loadingPromise = null;
    this._idleDestroyTimer = null;

    this._onObserverElements = () => {
      if (this.budget.size > 0 && this.window && !this.window.isDestroyed?.()) {
        this._pushStateToOverlay();
      }
    };
    this._onObserverFramesHeld = () => {
      // Never leave visual overlays floating above a password or UAC secure prompt
      this.clearAll();
    };
    this._onKillswitchTriggered = () => {
      this.clearAll();
    };

    this._bindObserverAndKillswitch();
  }

  _bindObserverAndKillswitch() {
    if (this.observer) {
      this.observer.on("elements", this._onObserverElements);
      this.observer.on("frames_held", this._onObserverFramesHeld);
    }
    if (this.killswitch) {
      this.killswitch.on("triggered", this._onKillswitchTriggered);
    }
  }

  _clearIdleDestroyTimer() {
    if (this._idleDestroyTimer) {
      clearTimeout(this._idleDestroyTimer);
      this._idleDestroyTimer = null;
    }
  }

  isOverlaySender(event) {
    return isFromWindow(event, this.window);
  }

  getModeState() {
    return {
      mode: this.mode,
      scopedApp: this.scopedApp,
    };
  }

  setMode(nextMode, { scopedApp = undefined } = {}) {
    if (typeof nextMode === "string" && VALID_MODES.has(nextMode)) {
      this.mode = nextMode;
    }
    if (scopedApp !== undefined) {
      const trimmed = typeof scopedApp === "string" ? scopedApp.trim() : "";
      this.scopedApp = trimmed || null;
    } else if (this.mode === "assist") {
      this.scopedApp = null;
    }
    if (this.mode === "assist" || this.mode === "background") {
      this.destroy();
    } else if (this.window && !this.window.isDestroyed?.()) {
      this._pushStateToOverlay();
    }
    return this.getModeState();
  }

  _resolvePrimaryDisplay() {
    try {
      if (this.screenApi && typeof this.screenApi.getPrimaryDisplay === "function") {
        const primary = this.screenApi.getPrimaryDisplay();
        if (primary?.bounds) return primary;
      }
    } catch {
      // headless test environment fallback
    }
    return {
      id: 1,
      scaleFactor: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
    };
  }

  _resolveTargetDisplay() {
    const latestFrame = this.observer?.frames?.latest();
    try {
      if (
        this.platform === "darwin" &&
        latestFrame?.displayId != null &&
        typeof this.screenApi?.getAllDisplays === "function"
      ) {
        const matched = this.screenApi
          .getAllDisplays()
          ?.find((d) => d?.id === latestFrame.displayId && d?.bounds);
        if (matched) return matched;
      }
      if (
        latestFrame?.monitorBounds &&
        typeof this.screenApi?.getDisplayNearestPoint === "function"
      ) {
        let centerPt = {
          x: Math.round(latestFrame.monitorBounds.x + latestFrame.monitorBounds.width / 2),
          y: Math.round(latestFrame.monitorBounds.y + latestFrame.monitorBounds.height / 2),
        };
        if (
          (this.platform === "win32" || this.platform === "linux") &&
          typeof this.screenApi?.screenToDipPoint === "function"
        ) {
          centerPt = this.screenApi.screenToDipPoint(centerPt);
        }
        const nearest = this.screenApi.getDisplayNearestPoint(centerPt);
        if (nearest?.bounds) return nearest;
      }
    } catch {
      // ignore headless fallback
    }
    return this._resolvePrimaryDisplay();
  }

  _syncWindowToDisplay(display) {
    if (!display?.bounds) return;
    const prev = this.activeDisplay?.bounds;
    const changed =
      !prev ||
      prev.x !== display.bounds.x ||
      prev.y !== display.bounds.y ||
      prev.width !== display.bounds.width ||
      prev.height !== display.bounds.height;
    this.activeDisplay = display;
    if (changed && this.window && !this.window.isDestroyed?.()) {
      this.window.setBounds?.(display.bounds);
    }
  }

  _mapElementToDisplayRect(elementId, display, frameWidth, frameHeight) {
    const latest = this.observer?.elements?.latest();
    const el = latest?.byId?.get(elementId);
    if (!el) return null;

    const dispBounds = display.bounds;
    const scale = display.scaleFactor || 1;

    if (el.screenBounds) {
      if (this.platform === "win32" || this.platform === "linux") {
        if (typeof this.screenApi?.screenToDipRect === "function") {
          const dip = this.screenApi.screenToDipRect(this.window || null, el.screenBounds);
          return {
            x: Math.round(dip.x - dispBounds.x),
            y: Math.round(dip.y - dispBounds.y),
            width: Math.max(4, Math.round(dip.width)),
            height: Math.max(4, Math.round(dip.height)),
          };
        }
        const latestFrame = this.observer?.frames?.latest();
        const monOriginX = latestFrame?.monitorBounds?.x ?? dispBounds.x * scale;
        const monOriginY = latestFrame?.monitorBounds?.y ?? dispBounds.y * scale;
        return {
          x: Math.round((el.screenBounds.x - monOriginX) / scale),
          y: Math.round((el.screenBounds.y - monOriginY) / scale),
          width: Math.max(4, Math.round(el.screenBounds.width / scale)),
          height: Math.max(4, Math.round(el.screenBounds.height / scale)),
        };
      }
      // On macOS screenBounds are already in global display points.
      return {
        x: Math.round(el.screenBounds.x - dispBounds.x),
        y: Math.round(el.screenBounds.y - dispBounds.y),
        width: Math.max(4, Math.round(el.screenBounds.width)),
        height: Math.max(4, Math.round(el.screenBounds.height)),
      };
    }

    if (el.bounds) {
      const sx = dispBounds.width / Math.max(1, frameWidth);
      const sy = dispBounds.height / Math.max(1, frameHeight);
      return {
        x: Math.round(el.bounds.x * sx),
        y: Math.round(el.bounds.y * sy),
        width: Math.max(4, Math.round(el.bounds.width * sx)),
        height: Math.max(4, Math.round(el.bounds.height * sy)),
      };
    }

    return null;
  }

  _mapTargetPointToDisplay(pointOrStep, display, frameWidth, frameHeight) {
    if (!pointOrStep || typeof pointOrStep !== "object") return null;
    if (typeof pointOrStep.elementId === "number") {
      const rc = this._mapElementToDisplayRect(
        pointOrStep.elementId,
        display,
        frameWidth,
        frameHeight
      );
      if (!rc) return null;
      return {
        x: Math.round(rc.x + rc.width / 2),
        y: Math.round(rc.y + rc.height / 2),
        rect: rc,
      };
    }
    if (typeof pointOrStep.x === "number" && typeof pointOrStep.y === "number") {
      const sx = display.bounds.width / Math.max(1, frameWidth);
      const sy = display.bounds.height / Math.max(1, frameHeight);
      return {
        x: Math.round(pointOrStep.x * sx),
        y: Math.round(pointOrStep.y * sy),
        rect: null,
      };
    }
    return null;
  }

  buildSnapshot() {
    const display = this._resolveTargetDisplay();
    this._syncWindowToDisplay(display);
    const dispW = display.bounds.width;
    const dispH = display.bounds.height;
    const latestFrame = this.observer?.frames?.latest();
    const frameW = latestFrame?.width || dispW;
    const frameH = latestFrame?.height || dispH;

    const rendered = [];
    for (const raw of this.budget.items.values()) {
      const color = raw.color || DEFAULT_GUIDE_COLOR;

      if (raw.type === "ring") {
        const pt = this._mapTargetPointToDisplay(raw, display, frameW, frameH);
        if (!pt) continue;
        const defaultRadius = pt.rect
          ? Math.max(18, Math.round(Math.max(pt.rect.width, pt.rect.height) / 2 + 8))
          : 28;
        const radiusScale = (dispW / Math.max(1, frameW) + dispH / Math.max(1, frameH)) / 2;
        rendered.push({
          kind: "ring",
          id: raw.id,
          x: pt.x,
          y: pt.y,
          radius: raw.radius ? Math.max(12, Math.round(raw.radius * radiusScale)) : defaultRadius,
          ...(raw.label ? { label: raw.label } : {}),
          color,
        });
      } else if (raw.type === "box") {
        let rect = null;
        if (typeof raw.elementId === "number") {
          rect = this._mapElementToDisplayRect(raw.elementId, display, frameW, frameH);
        } else if (raw.rect) {
          const sx = dispW / Math.max(1, frameW);
          const sy = dispH / Math.max(1, frameH);
          rect = {
            x: Math.round(raw.rect.x * sx),
            y: Math.round(raw.rect.y * sy),
            width: Math.max(6, Math.round(raw.rect.width * sx)),
            height: Math.max(6, Math.round(raw.rect.height * sy)),
          };
        }
        if (!rect) continue;
        rendered.push({
          kind: "box",
          id: raw.id,
          rect,
          ...(raw.label ? { label: raw.label } : {}),
          color,
        });
      } else if (raw.type === "arrow") {
        const fromPt = this._mapTargetPointToDisplay(raw.from, display, frameW, frameH);
        const toPt = this._mapTargetPointToDisplay(raw.to, display, frameW, frameH);
        if (!fromPt || !toPt) continue;
        rendered.push({
          kind: "arrow",
          id: raw.id,
          from: { x: fromPt.x, y: fromPt.y },
          to: { x: toPt.x, y: toPt.y },
          ...(raw.label ? { label: raw.label } : {}),
          color,
        });
      } else if (raw.type === "callout") {
        const anchor = this._mapTargetPointToDisplay(raw, display, frameW, frameH);
        if (!anchor) continue;
        const { cardRect, closeRect } = clampCalloutInDisplay(
          anchor.x,
          anchor.y,
          raw.text,
          dispW,
          dispH
        );
        rendered.push({
          kind: "callout",
          id: raw.id,
          anchor: { x: anchor.x, y: anchor.y },
          cardRect,
          closeRect,
          text: raw.text,
          color,
        });
      }
    }

    return {
      displayId: display.id ?? 1,
      width: dispW,
      height: dispH,
      mode: this.mode,
      annotations: rendered,
      pointer: this.pointer,
    };
  }

  async _ensureOverlayWindow() {
    this._clearIdleDestroyTimer();
    if (this.window && !this.window.isDestroyed?.()) {
      return this.window;
    }
    if (this._loadingPromise) {
      return this._loadingPromise;
    }

    this._loadingPromise = (async () => {
      const display = this._resolveTargetDisplay();
      this.activeDisplay = display;

      if (typeof this.BrowserWindowClass !== "function") {
        this._loadingPromise = null;
        return null;
      }

      const win = new this.BrowserWindowClass({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        show: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        hasShadow: false,
        webPreferences: {
          preload: path.join(__dirname, "../../../preload.js"),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      });

      // Exclude Guide overlay from ScreenCaptureKit & Windows.Graphics.Capture (WDA_EXCLUDEFROMCAPTURE)
      win.setContentProtection?.(true);
      win.setIgnoreMouseEvents?.(true, { forward: true });
      win.setAlwaysOnTop?.(true, "screen-saver");
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });

      this.window = win;
      this.windowReady = false;
      this.interactive = false;

      win.on?.("closed", () => {
        if (this.window === win) {
          this.window = null;
          this.windowReady = false;
          this.interactive = false;
        }
      });
      win.webContents?.on?.("render-process-gone", () => {
        if (this.window === win) {
          this.destroy();
        }
      });
      win.webContents?.on?.("will-navigate", (nav) => nav.preventDefault?.());
      win.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));

      try {
        if (typeof this.loadOverlayWindow === "function") {
          await this.loadOverlayWindow(win);
        } else if (process.env.NODE_ENV === "development") {
          await win.loadURL(`${DevServerManager.DEV_SERVER_URL}?guide-overlay=true`);
        } else {
          const file = DevServerManager.getAppFilePath(false);
          await win.loadFile(file.path, {
            query: { ...file.query, "guide-overlay": "true" },
          });
        }
        if (this.window === win && !win.isDestroyed?.()) {
          this.windowReady = true;
        }
      } catch {
        if (this.window === win) {
          this.destroy();
        }
        return null;
      } finally {
        this._loadingPromise = null;
      }

      return this.window;
    })();

    return this._loadingPromise;
  }

  _pushStateToOverlay() {
    if (!this.window || this.window.isDestroyed?.() || !this.windowReady) return;
    const snap = this.buildSnapshot();
    this.window.webContents?.send?.("desktop-agent:guide-overlay-state", snap);
  }

  async applyAnnotation(step) {
    if (!isAnnotationStep(step)) {
      return { ok: false, reason: "not_annotation" };
    }
    const res = this.budget.apply(step);
    if (!res.accepted) {
      return { ok: false, reason: res.reason };
    }

    if (this.budget.size === 0 && !this.pointer?.visible) {
      this._hideOverlayWindow();
      return { ok: true, cleared: true };
    }

    const win = await this._ensureOverlayWindow();
    if (win && !win.isDestroyed?.()) {
      this._pushStateToOverlay();
      if (!win.isVisible?.()) {
        win.showInactive?.();
      }
    }
    return { ok: true, id: res.id || null, activeCount: this.budget.size };
  }

  async showPointer({
    x,
    y,
    elementId,
    label = "",
    mode = this.mode,
    pulsing = true,
    viewport = null,
  } = {}) {
    this._clearIdleDestroyTimer();
    const display =
      viewport?.monitorBounds && typeof this.screenApi?.getDisplayNearestPoint === "function"
        ? this.screenApi.getDisplayNearestPoint({
            x: Math.round(viewport.monitorBounds.x + viewport.monitorBounds.width / 2),
            y: Math.round(viewport.monitorBounds.y + viewport.monitorBounds.height / 2),
          }) || this._resolveTargetDisplay()
        : this._resolveTargetDisplay();
    this._syncWindowToDisplay(display);
    const latestFrame = this.observer?.frames?.latest();
    const frameW = viewport?.width || latestFrame?.width || display.bounds.width;
    const frameH = viewport?.height || latestFrame?.height || display.bounds.height;
    const pt = this._mapTargetPointToDisplay(
      elementId !== undefined ? { elementId } : { x, y },
      display,
      frameW,
      frameH
    );
    if (!pt) {
      return { ok: false, reason: "pointer_target_unresolved" };
    }

    this.pointer = {
      visible: true,
      x: pt.x,
      y: pt.y,
      mode,
      label: typeof label === "string" ? label.slice(0, 80) : "",
      pulsing: Boolean(pulsing),
    };

    const win = await this._ensureOverlayWindow();
    if (win && !win.isDestroyed?.()) {
      this._pushStateToOverlay();
      if (!win.isVisible?.()) {
        win.showInactive?.();
      }
    }
    return { ok: true, pointer: this.pointer };
  }

  hidePointer() {
    this.pointer = null;
    if (this.budget.size === 0) {
      this._hideOverlayWindow();
    } else {
      this._pushStateToOverlay();
    }
    return { ok: true };
  }

  dismissAnnotation(id) {
    this.setInteractive(false);
    if (typeof id === "string" && id) {
      this.budget.apply({ type: "clearAnnotations", id });
    }
    if (this.budget.size === 0 && !this.pointer?.visible) {
      this._hideOverlayWindow();
    } else {
      this._pushStateToOverlay();
    }
    return { ok: true, activeCount: this.budget.size };
  }

  clearAll() {
    this.budget.apply({ type: "clearAnnotations" });
    this.pointer = null;
    this._hideOverlayWindow();
    return { ok: true };
  }

  setInteractive(isInteractive) {
    const next = Boolean(isInteractive);
    if (next === this.interactive) return { ok: true, interactive: this.interactive };
    this.interactive = next;
    if (this.window && !this.window.isDestroyed?.()) {
      if (next) {
        this.window.setIgnoreMouseEvents?.(false);
      } else {
        this.window.setIgnoreMouseEvents?.(true, { forward: true });
      }
    }
    return { ok: true, interactive: this.interactive };
  }

  _hideOverlayWindow() {
    this.interactive = false;
    if (this.window && !this.window.isDestroyed?.()) {
      this.window.setIgnoreMouseEvents?.(true, { forward: true });
      this._pushStateToOverlay();
      if (this.window.isVisible?.()) {
        this.window.hide?.();
      }
      this._clearIdleDestroyTimer();
      this._idleDestroyTimer = setTimeout(() => {
        this._idleDestroyTimer = null;
        if (this.budget.size === 0 && !this.pointer?.visible) {
          this.destroy();
        }
      }, IDLE_WINDOW_DESTROY_MS);
      this._idleDestroyTimer.unref?.();
    }
  }

  destroy() {
    this._clearIdleDestroyTimer();
    this.budget.apply({ type: "clearAnnotations" });
    this.pointer = null;
    this.interactive = false;
    this.windowReady = false;
    const win = this.window;
    this.window = null;
    if (win && !win.isDestroyed?.()) {
      try {
        win.destroy?.();
      } catch {
        // ignore closed window
      }
    }
  }

  dispose() {
    this.destroy();
    if (this.observer && typeof this.observer.removeListener === "function") {
      this.observer.removeListener("elements", this._onObserverElements);
      this.observer.removeListener("frames_held", this._onObserverFramesHeld);
    }
    if (this.killswitch && typeof this.killswitch.removeListener === "function") {
      this.killswitch.removeListener("triggered", this._onKillswitchTriggered);
    }
  }
}

module.exports = {
  DEFAULT_GUIDE_COLOR,
  VALID_MODES,
  clampCalloutInDisplay,
  GuideOverlayManager,
};
