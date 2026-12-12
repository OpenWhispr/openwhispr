const DEFAULT_DISPLAY_KEY = "default";

const normalizeDisplayKey = (displayId) =>
  displayId !== undefined && displayId !== null ? displayId : DEFAULT_DISPLAY_KEY;

class MainWindowPlacementCoordinator {
  constructor() {
    this._requestId = 0;
    this._pendingRequestId = 0;
    this._manualPositions = new Map();
  }

  cancelPending() {
    this._requestId += 1;
    this._pendingRequestId = 0;
  }

  isPending() {
    return this._pendingRequestId !== 0 && this._pendingRequestId === this._requestId;
  }

  markManuallyPositioned(displayId, bounds) {
    if (bounds) {
      this._manualPositions.set(normalizeDisplayKey(displayId), { ...bounds });
    }
    this.cancelPending();
  }

  getManualPosition(displayId) {
    const saved = this._manualPositions.get(normalizeDisplayKey(displayId));
    return saved ? { ...saved } : null;
  }

  hasManualPosition(displayId) {
    if (displayId === undefined) {
      return this._manualPositions.size > 0;
    }
    return this._manualPositions.has(normalizeDisplayKey(displayId));
  }

  resetManualPosition() {
    this._manualPositions.clear();
    this.cancelPending();
  }

  async request(resolvePlacement, applyPlacement) {
    const requestId = ++this._requestId;
    this._pendingRequestId = requestId;
    const isCurrent = () => requestId === this._requestId;
    try {
      const placement = await resolvePlacement();

      if (!isCurrent()) {
        return { applied: false, reason: "superseded" };
      }

      return await applyPlacement(placement, isCurrent);
    } finally {
      if (this._pendingRequestId === requestId) {
        this._pendingRequestId = 0;
      }
    }
  }
}

module.exports = MainWindowPlacementCoordinator;
