const LinuxKeyManager = require("./linuxKeyManager");
const debugLogger = require("./debugLogger");

// Match the recorder's five-minute safety ceiling. At most one entry per
// millisecond survives, even if a keyboard generates duplicate events.
const MAX_HOLD_MS = 5 * 60 * 1000;
const TIMESTAMP_PERIOD = 2 ** 32;

function portalEventTime(timestamp) {
  // Mutter passes Clutter's low 32 bits of monotonic milliseconds through the
  // portal. Reconstruct the epoch of the kernel timestamp across the 49-day wrap.
  if (!Number.isInteger(timestamp) || timestamp <= 0 || timestamp >= TIMESTAMP_PERIOD) return null;
  const now = Number(process.hrtime.bigint() / 1_000_000n);
  return timestamp + Math.round((now - timestamp) / TIMESTAMP_PERIOD) * TIMESTAMP_PERIOD;
}

function discardBefore(collection, cutoff) {
  for (const time of collection.keys()) {
    if (time >= cutoff) break;
    collection.delete(time);
  }
}

class GnomePortalHold {
  static watch(hotkey, callback) {
    const listener = new LinuxKeyManager({ portalRelease: true });
    const reportError = (error) => {
      debugLogger.debug("[GnomeGlobalShortcutsPortal] Physical release unavailable", {
        error: error.message,
      });
    };
    try {
      if (!listener.isSupported || !listener.checkAvailability().available) return null;
      const hold = new GnomePortalHold(callback, listener);
      listener.on("error", reportError);
      listener.on("physical-release", (press, release) => hold.physicalRelease(press, release));
      listener.setKeys([hotkey]);
      return hold;
    } catch (error) {
      listener.stop();
      reportError(error);
      return null;
    }
  }

  constructor(callback, listener) {
    this.callback = callback;
    this.listener = listener;
    this.activations = new Set();
    this.strokes = new Map();
    this.releasedThrough = -1;
    this.physicallyReleased = false;
  }

  activated(timestamp) {
    const time = portalEventTime(timestamp);
    if (time !== null && time <= this.releasedThrough) return;
    if (time !== null) {
      discardBefore(this.activations, time - MAX_HOLD_MS);
      this.activations.add(time);
    }
    this.physicallyReleased = false;
    this.callback(undefined, "down");
    this.finishMatchedStrokes();
  }

  deactivated(timestamp) {
    const time = portalEventTime(timestamp);
    if (time !== null && time <= this.releasedThrough) return;
    if (time !== null) this.releasedThrough = time;
    this.activations.clear();
    if (!this.physicallyReleased) this.callback(undefined, "up");
    this.physicallyReleased = false;
  }

  physicalRelease(press, release) {
    if (press <= this.releasedThrough || release < press) return;
    discardBefore(this.strokes, release - MAX_HOLD_MS);
    this.strokes.set(press, release);
    this.finishMatchedStrokes();
  }

  finishMatchedStrokes() {
    // Match the first portal press only. An unrelated physical press during a
    // hold must never qualify just because it coincides with a portal repeat.
    while (this.activations.size) {
      const press = this.activations.values().next().value;
      const release = this.strokes.get(press);
      if (release === undefined) return;
      this.strokes.delete(press);
      this.releasedThrough = release;
      discardBefore(this.activations, release + 1);
      this.physicallyReleased = !this.activations.size;
      this.callback(undefined, "up");
      // The next press can already have arrived on D-Bus while the first
      // release was queued on the helper's pipe.
      if (this.activations.size) this.callback(undefined, "down");
    }
  }

  stop() {
    this.listener.stop();
  }
}

module.exports = GnomePortalHold;
