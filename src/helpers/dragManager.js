const { screen } = require("electron");
const { WindowPositionUtil } = require("./windowConfig");
const { plasmaWorkAreas } = require("./plasmaWorkAreas");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");

class DragManager {
  constructor({ constrainBounds = null, startThresholdPx = 0 } = {}) {
    this.constrainBounds = constrainBounds;
    this.startThresholdPx = startThresholdPx;
    this.isDragging = false;
    this.dragOffset = { x: 0, y: 0 };
    this.startCursorPos = null;
    this.hasExceededThreshold = false;
    this.mouseTrackingInterval = null;
    this.targetWindow = null;
    this.activeWindow = null;
  }

  setTargetWindow(window) {
    this.targetWindow = window;
  }

  _resetDragState() {
    this.isDragging = false;
    this.activeWindow = null;
    this.startCursorPos = null;
    this.hasExceededThreshold = false;
  }

  /** Drags the configured target window by default; a caller that owns a
   *  different frameless window (the control panel's manual titlebar) passes
   *  it explicitly for the duration of one drag. */
  async startWindowDrag(windowOverride = null) {
    const win = windowOverride || this.targetWindow;
    if (!win || win.isDestroyed()) {
      return { success: false, message: i18nMain.t("window.unavailable") };
    }

    try {
      this.isDragging = true;
      this.activeWindow = win;

      const cursorPos = screen.getCursorScreenPoint();
      const windowPos = win.getPosition();

      this.startCursorPos = { x: cursorPos.x, y: cursorPos.y };
      this.hasExceededThreshold = Boolean(windowOverride) || !(this.startThresholdPx > 0);
      this.dragOffset = {
        x: cursorPos.x - windowPos[0],
        y: cursorPos.y - windowPos[1],
      };

      this.setupMouseTracking();
      debugLogger.info("Window drag started", undefined, "window-drag");
      return { success: true };
    } catch (error) {
      console.error("Failed to start window drag:", error);
      this._resetDragState();
      return { success: false, message: error.message };
    }
  }

  async stopWindowDrag() {
    try {
      this._resetDragState();
      this.stopMouseTracking();
      debugLogger.info("Window drag stopped", undefined, "window-drag");
      return { success: true };
    } catch (error) {
      console.error("Failed to stop window drag:", error);
      return { success: false, message: error.message };
    }
  }

  setupMouseTracking() {
    if (this.mouseTrackingInterval) {
      clearInterval(this.mouseTrackingInterval);
    }

    this.mouseTrackingInterval = setInterval(() => {
      if (this.isDragging && this.activeWindow && !this.activeWindow.isDestroyed()) {
        this.updateWindowPosition();
      }
    }, 16); // ~60fps
  }

  updateWindowPosition() {
    try {
      const cursorPos = screen.getCursorScreenPoint();
      if (!this.hasExceededThreshold && this.startCursorPos) {
        const distance = Math.hypot(
          cursorPos.x - this.startCursorPos.x,
          cursorPos.y - this.startCursorPos.y
        );
        if (distance <= this.startThresholdPx) {
          return;
        }
        this.hasExceededThreshold = true;
      }
      const { width, height } = this.activeWindow.getBounds();
      const x = cursorPos.x - this.dragOffset.x;
      const y = cursorPos.y - this.dragOffset.y;

      // Constrain against the display the window lands on, not the one under the
      // cursor: near a boundary between differently sized displays, the cursor's
      // work area permits positions that leave the window in dead space.
      const bounds = { x, y, width, height };
      const clamped = this.constrainBounds
        ? this.constrainBounds(bounds)
        : WindowPositionUtil.clampToWorkArea(
            bounds,
            plasmaWorkAreas.resolve(
              screen.getDisplayNearestPoint({ x: x + width / 2, y: y + height / 2 })
            )
          );

      this.activeWindow.setPosition(clamped.x, clamped.y);
    } catch (error) {
      console.error("Error updating window position:", error);
      this.stopWindowDrag();
    }
  }

  stopMouseTracking() {
    if (this.mouseTrackingInterval) {
      clearInterval(this.mouseTrackingInterval);
      this.mouseTrackingInterval = null;
    }
  }

  isDragActive() {
    return this.isDragging;
  }

  getDragOffset() {
    return { ...this.dragOffset };
  }

  cleanup() {
    this.stopWindowDrag();
    this.targetWindow = null;
  }
}

module.exports = DragManager;
