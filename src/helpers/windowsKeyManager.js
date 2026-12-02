/**
 * WindowsKeyManager - Detects key up/down for global hotkeys on Windows
 *
 * Modifier-only and right-side-modifier hotkeys can't register through Electron's
 * globalShortcut, so each one is watched by a native low-level keyboard hook. One
 * hook process is spawned per watched key; key-down/key-up events are emitted
 * tagged with the key so the caller can route them to the right hotkey slot
 * (dictation, voice assistant, translation, meeting) and drive push-to-talk.
 */

const { spawn } = require("child_process");
const path = require("path");
const EventEmitter = require("events");
const fs = require("fs");
const debugLogger = require("./debugLogger");

// The helper prints READY within milliseconds. Antivirus software can hold it
// at launch while it shows a prompt, or end it once its keyboard hook starts.
const READY_TIMEOUT_MS = 10000;
const STARTUP_GRACE_MS = 5000;
// windows-key-listener.c exits with this when the hotkey names a key it can't
// watch. That is not Windows blocking the helper, and it would refuse the
// hotkey again, so the key is not started again.
const UNRECOGNIZED_KEY_EXIT_CODE = 2;

class WindowsKeyManager extends EventEmitter {
  constructor() {
    super();
    this.isSupported = process.platform === "win32";
    this.hasReportedError = false;
    this.hasReportedUnavailable = false;
    this.startupFailed = false;
    this.listeners = new Map(); // key string -> child process
    this.unrecognizedKeys = new Set();
  }

  /**
   * Reconcile the watched keys to exactly `keys`: spawn a listener for each new
   * key, stop listeners no longer wanted. Idempotent — safe to call repeatedly.
   */
  setKeys(keys) {
    if (!this.isSupported || this.startupFailed) return;
    const desired = new Set(keys.filter(Boolean));

    for (const key of [...this.listeners.keys()]) {
      if (!desired.has(key)) this._stopKey(key);
    }

    if (desired.size === 0) return;

    const listenerPath = this.resolveListenerBinary();
    if (!listenerPath) {
      // Binary not found - this is OK, Push-to-Talk will use fallback mode
      if (!this.hasReportedUnavailable) {
        this.hasReportedUnavailable = true;
        this.emit("unavailable", new Error("Windows key listener binary not found"));
      }
      return;
    }

    for (const key of desired) {
      if (this.startupFailed) break;
      if (!this.listeners.has(key) && !this.unrecognizedKeys.has(key)) {
        this._startKey(key, listenerPath);
      }
    }
  }

  _startKey(key, listenerPath) {
    let child;
    try {
      child = spawn(listenerPath, [key], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      debugLogger.error("[WindowsKeyManager] Failed to spawn process", { error: error.message });
      this._reportListenerFailure(error, false);
      return;
    }

    this.hasReportedError = false;
    this.listeners.set(key, child);
    debugLogger.debug("[WindowsKeyManager] Starting key listener", {
      key,
      binaryPath: listenerPath,
    });

    let ready = false;
    // A listener counts as started once it has run for STARTUP_GRACE_MS after READY.
    let started = false;
    let startupTimer = setTimeout(() => {
      if (this.listeners.get(key) !== child) return;
      this._stopKey(key);
      this._reportListenerFailure(
        new Error(`Windows key listener did not report READY within ${READY_TIMEOUT_MS} ms`),
        false
      );
    }, READY_TIMEOUT_MS);
    startupTimer.unref?.();
    const handleLine = (line) => {
      if (line === "READY" && !ready) {
        ready = true;
        clearTimeout(startupTimer);
        startupTimer = setTimeout(() => {
          started = true;
        }, STARTUP_GRACE_MS);
        startupTimer.unref?.();
      }
      this.handleOutputLine(line, key);
    };
    let lineBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (this.listeners.get(key) !== child) return;
      lineBuffer += chunk;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop();
      for (const raw of lines) {
        if (this.listeners.get(key) !== child) return;
        const line = raw.trim();
        if (line) handleLine(line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data) => {
      const message = data.toString().trim();
      if (message.length > 0) {
        // Native binary logs to stderr for info messages, don't treat as error
        debugLogger.debug("[WindowsKeyManager] Native stderr", { key, message });
      }
    });

    child.on("error", (error) => {
      if (this.listeners.get(key) !== child) return;
      clearTimeout(startupTimer);
      this.listeners.delete(key);
      this._reportListenerFailure(error, started);
    });

    // exit can precede the final KEY_UP on stdout; close waits for the pipe to drain.
    child.on("close", (code, signal) => {
      const trailingLine = lineBuffer.trim();
      if (trailingLine && this.listeners.get(key) === child) {
        handleLine(trailingLine);
      }

      clearTimeout(startupTimer);
      // Intentional stops and spawn errors already retired the child.
      if (this.listeners.get(key) !== child) return;
      this.listeners.delete(key);
      if (ready && !code && !signal) return;
      if (code === UNRECOGNIZED_KEY_EXIT_CODE) {
        this.unrecognizedKeys.add(key);
        debugLogger.warn("[WindowsKeyManager] Listener doesn't recognize a key in the hotkey", {
          key,
        });
        this.emit("unrecognized-key", key);
        return;
      }

      const error = new Error(
        `Windows key listener exited${ready ? "" : " before READY"} with code ${code ?? "null"} signal ${signal ?? "null"}`
      );
      this._reportListenerFailure(error, started);
    });
  }

  _stopKey(key) {
    const child = this.listeners.get(key);
    if (!child) return;
    this.listeners.delete(key);
    debugLogger.debug("[WindowsKeyManager] Stopping key listener", { key });
    try {
      child.kill();
    } catch {
      // Already gone
    }
  }

  handleOutputLine(line, key) {
    if (line === "READY") {
      debugLogger.debug("[WindowsKeyManager] Listener ready", { key });
      this.emit("ready", key);
      return;
    }

    if (line === "KEY_DOWN") {
      this.emit("key-down", key);
      return;
    }

    if (line === "KEY_UP") {
      this.emit("key-up", key);
      return;
    }

    debugLogger.debug("[WindowsKeyManager] Unknown output", { key, line });
  }

  /**
   * Stop all key listeners.
   */
  stop() {
    for (const key of [...this.listeners.keys()]) this._stopKey(key);
  }

  /**
   * Check if the listener binary is available
   */
  isAvailable() {
    return !this.startupFailed && this.resolveListenerBinary() !== null;
  }

  /**
   * Same shape as LinuxKeyManager.checkAvailability, for HotkeyManager's probe.
   * Given a hotkey, it also answers whether the helper refused that hotkey.
   * @param {string} [hotkey]
   * @returns {{available: true} | {available: false, reason: "startup_failed" | "binary_missing" | "unrecognized_key"}}
   */
  checkAvailability(hotkey) {
    if (this.startupFailed) return { available: false, reason: "startup_failed" };
    if (!this.isAvailable()) return { available: false, reason: "binary_missing" };
    if (hotkey && this.unrecognizedKeys.has(hotkey)) {
      return { available: false, reason: "unrecognized_key" };
    }
    return { available: true };
  }

  _reportListenerFailure(error, started) {
    // A helper can reject one key while other listeners still work.
    if (started || this.listeners.size > 0) this.reportError(error);
    else this._reportStartupFailure(error);
  }

  _reportStartupFailure(error) {
    // Every watched key uses the same executable. A session in Tap can work
    // without it and avoids relaunching a helper Windows may still be blocking.
    this.startupFailed = true;
    this.stop();
    this.reportError(error);
    this.emit("startup-failed");
  }

  /**
   * Report an error (only once per session to avoid log spam)
   */
  reportError(error) {
    if (this.hasReportedError) return;
    this.hasReportedError = true;
    debugLogger.warn("[WindowsKeyManager] Error occurred", { error: error.message });
    this.emit("error", error);
  }

  /**
   * Find the listener binary in various possible locations
   */
  resolveListenerBinary() {
    const binaryName = "windows-key-listener.exe";
    const candidates = new Set([
      path.join(__dirname, "..", "..", "resources", "bin", binaryName),
      path.join(__dirname, "..", "..", "resources", binaryName),
    ]);

    if (process.resourcesPath) {
      [
        path.join(process.resourcesPath, binaryName),
        path.join(process.resourcesPath, "bin", binaryName),
        path.join(process.resourcesPath, "resources", binaryName),
        path.join(process.resourcesPath, "resources", "bin", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", "bin", binaryName),
      ].forEach((candidate) => candidates.add(candidate));
    }

    const candidatePaths = [...candidates];

    for (const candidate of candidatePaths) {
      try {
        const stats = fs.statSync(candidate);
        if (stats.isFile()) {
          return candidate;
        }
      } catch {
        continue;
      }
    }

    return null;
  }
}

module.exports = WindowsKeyManager;
