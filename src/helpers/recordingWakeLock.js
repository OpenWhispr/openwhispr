// Keeps the display and the system awake while the user records. Dictation
// gives the OS no input events (a held push-to-talk key sends one at the
// press and none after), so without this a long take can start the
// screensaver or sleep the Mac mid-sentence.
//
// Dictation and meeting recording report independently and can overlap, so
// each source is tracked by name and one blocker is held while any is active.
// "prevent-display-sleep" also keeps the system awake and holds off the
// screensaver.
class RecordingWakeLock {
  constructor({ powerSaveBlocker, logger } = {}) {
    this._blocker = powerSaveBlocker ?? null;
    this._logger = logger ?? null;
    this._sources = new Set();
    this._blockerId = null;
  }

  setActive(source, active) {
    if (active) this._sources.add(source);
    else this._sources.delete(source);
    this._apply();
  }

  isHeld() {
    return this._blockerId !== null;
  }

  releaseAll() {
    this._sources.clear();
    this._apply();
  }

  _apply() {
    if (!this._blocker) return;
    const wanted = this._sources.size > 0;
    try {
      if (wanted && this._blockerId === null) {
        this._blockerId = this._blocker.start("prevent-display-sleep");
        this._logger?.debug?.("Recording wake lock held", { sources: [...this._sources] });
      } else if (!wanted && this._blockerId !== null) {
        const id = this._blockerId;
        this._blockerId = null;
        if (this._blocker.isStarted(id)) this._blocker.stop(id);
        this._logger?.debug?.("Recording wake lock released");
      }
    } catch (error) {
      // Never let a power-management failure touch a recording.
      this._logger?.warn?.("Recording wake lock failed", { error: error?.message });
    }
  }
}

let shared = null;

// The app-wide instance. Loaded lazily so tests can use the class without
// Electron.
function getRecordingWakeLock() {
  if (!shared) {
    const { powerSaveBlocker } = require("electron");
    const debugLogger = require("./debugLogger");
    shared = new RecordingWakeLock({ powerSaveBlocker, logger: debugLogger });
  }
  return shared;
}

module.exports = { RecordingWakeLock, getRecordingWakeLock };
