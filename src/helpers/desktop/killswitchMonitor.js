const EventEmitter = require("events");

// Shared synthetic input marker across OpenWhispr native helpers (matching windows-fast-paste.c
// and windows-key-listener.c) so injected Escape presses never trip the human killswitch.
const OPENWHISPR_INJECTED_EVENT_TAG = 0x4f574650;
const DEFAULT_WINDOW_MS = 1000;
const DEFAULT_CROSS_SOURCE_DEDUP_MS = 40;
const DEFAULT_DIFF_SOURCE_DEDUP_MS = 180;

/**
 * Hardware panic killswitch: pressing Escape twice within 1.0 s triggers an
 * immediate emergency stop across active assistant/desktop turns.
 */
class KillswitchMonitor extends EventEmitter {
  constructor({
    windowMs = DEFAULT_WINDOW_MS,
    crossSourceDedupMs = DEFAULT_CROSS_SOURCE_DEDUP_MS,
    diffSourceDedupMs = DEFAULT_DIFF_SOURCE_DEDUP_MS,
  } = {}) {
    super();
    this.windowMs = windowMs;
    this.crossSourceDedupMs = crossSourceDedupMs;
    this.diffSourceDedupMs = diffSourceDedupMs;
    this._lastEscapeAt = null;
    this._lastSource = null;
    this._stopped = false;
    this.reason = null;
    this.generation = 0;
  }

  get stopped() {
    return this._stopped;
  }

  /**
   * Records a physical Escape press at `atMs`. Returns true if this press
   * completed a double-Escape within `windowMs` and triggered the killswitch.
   */
  onEscape(atMs = Date.now(), { source = "renderer" } = {}) {
    if (typeof atMs !== "number" || !Number.isFinite(atMs)) return false;

    if (this._lastEscapeAt !== null) {
      const elapsed = atMs - this._lastEscapeAt;
      const dedupMs =
        this._lastSource && source !== this._lastSource
          ? Math.max(this.crossSourceDedupMs, this.diffSourceDedupMs)
          : this.crossSourceDedupMs;
      // Ignore duplicate reports of the same physical key press across native/renderer or multi-key hooks.
      if (elapsed >= 0 && elapsed < dedupMs) {
        return false;
      }
      if (elapsed >= 0 && elapsed <= this.windowMs) {
        this._lastEscapeAt = null;
        this._lastSource = null;
        this.trigger("Escape pressed twice", { at: atMs, source: "double-escape" });
        return true;
      }
    }

    this._lastEscapeAt = atMs;
    this._lastSource = source;
    return false;
  }

  trigger(reason = "Emergency stop", { at = Date.now(), source = "manual" } = {}) {
    this._stopped = true;
    this.reason = reason;
    this.generation += 1;
    const payload = { reason, at, source };
    this.emit("triggered", payload);
    return payload;
  }

  reset() {
    this._stopped = false;
    this.reason = null;
    this._lastEscapeAt = null;
    this._lastSource = null;
  }
}

module.exports = {
  OPENWHISPR_INJECTED_EVENT_TAG,
  DEFAULT_WINDOW_MS,
  DEFAULT_CROSS_SOURCE_DEDUP_MS,
  DEFAULT_DIFF_SOURCE_DEDUP_MS,
  KillswitchMonitor,
};
