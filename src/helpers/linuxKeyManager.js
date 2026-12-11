const { spawn, spawnSync } = require("child_process");
const path = require("path");
const EventEmitter = require("events");
const fs = require("fs");
const debugLogger = require("./debugLogger");

const INPUT_DIR = "/dev/input";
const INPUT_SYSFS_DIR = "/sys/class/input";
// linux/input-event-codes.h
const EV_KEY = 1n;
const KEY_A = 30n;

// linux-key-listener.c exits with this when the hotkey names a key it can't
// watch. It would refuse again, so the key is not started again.
const UNRECOGNIZED_KEY_EXIT_CODE = 2;
const INPUT_ACCESS_DENIED_EXIT_CODE = 3;

// Mirrors parse_hotkey() and KEY_NAMES[] in resources/linux-key-listener.c so
// checkAvailability(hotkey) refuses unrecognized hotkeys synchronously on the
// first attempt even when all /dev/input nodes are readable.
const MAX_HOTKEY_BYTES = 255;

const LISTENER_MODIFIERS = new Set([
  "commandorcontrol",
  "control",
  "ctrl",
  "cmdorctrl",
  "alt",
  "option",
  "shift",
  "super",
  "meta",
  "win",
  "command",
  "cmd",
  "rightalt",
  "rightoption",
  "rightcontrol",
  "rightctrl",
  "rightshift",
  "rightsuper",
  "rightwin",
  "rightmeta",
  "rightcommand",
  "rightcmd",
]);

const LISTENER_KEY_NAMES = new Set([
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
  "f13",
  "f14",
  "f15",
  "f16",
  "f17",
  "f18",
  "f19",
  "f20",
  "f21",
  "f22",
  "f23",
  "f24",
  "space",
  "escape",
  "esc",
  "tab",
  "enter",
  "return",
  "backspace",
  "delete",
  "del",
  "insert",
  "ins",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "arrowup",
  "down",
  "arrowdown",
  "left",
  "arrowleft",
  "right",
  "arrowright",
  "pause",
  "printscreen",
  "print",
  "scrolllock",
  "numlock",
  "capslock",
  "backquote",
  "num0",
  "num1",
  "num2",
  "num3",
  "num4",
  "num5",
  "num6",
  "num7",
  "num8",
  "num9",
  "numdec",
  "numadd",
  "numsub",
  "nummult",
  "numdiv",
  "mediaplaypause",
  "mediastop",
  "medianexttrack",
  "mediaprevioustrack",
  "volumeup",
  "volumedown",
  "volumemute",
]);

const SINGLE_CHAR_KEY_PATTERN = /^[a-z0-9`\-=[\]\\;',./<]$/i;

function isRecognizedHotkey(hotkey) {
  if (typeof hotkey !== "string" || hotkey.length === 0) return false;
  if (Buffer.byteLength(hotkey, "utf8") > MAX_HOTKEY_BYTES) return false;

  let hasTargetKey = false;
  for (const rawPart of hotkey.split("+")) {
    const token = rawPart.replace(/^ +| +$/g, "");
    if (!token) return false;
    const lowered = token.toLowerCase();
    if (LISTENER_MODIFIERS.has(lowered)) continue;
    if (LISTENER_KEY_NAMES.has(lowered) || SINGLE_CHAR_KEY_PATTERN.test(token)) {
      if (hasTargetKey) return false;
      hasTargetKey = true;
      continue;
    }
    return false;
  }
  return true;
}

// The keyboard test of watches_device_keys() in linux-key-listener.c, read from
// sysfs, where the kernel prints the capability bitmaps its ioctl returns: hex
// words, most significant first, so the bits wanted here sit in the last word
// (BigInt, since a 64-bit word overflows a double). When sysfs cannot say, as
// in a sandbox without /sys, the node counts as a keyboard rather than refuse a
// hotkey it may serve.
function couldBeKeyboard(device) {
  const capabilities = path.posix.join(INPUT_SYSFS_DIR, device, "device", "capabilities");
  const hasBit = (bitmap, bit) => {
    const words = fs.readFileSync(path.posix.join(capabilities, bitmap), "utf8").trim().split(" ");
    return ((BigInt(`0x${words.at(-1)}`) >> bit) & 1n) === 1n;
  };
  try {
    return hasBit("ev", EV_KEY) && hasBit("key", KEY_A);
  } catch {
    return true;
  }
}

// Key state comes from an evdev reader (resources/linux-key-listener.c) that reads
// /dev/input directly, so it observes KEY_UP regardless of which window has focus
// and cannot miss a release. The ceiling for a genuinely stuck key is
// MAX_PUSH_DURATION_MS in windowManager, which owns push state; enforcing one here
// too would end the push by synthesizing a release, making a forced stop
// indistinguishable from the user letting go.
class LinuxKeyManager extends EventEmitter {
  constructor() {
    super();
    this.isSupported = process.platform === "linux";
    this.hasReportedError = false;
    this.hasReportedUnavailable = false;
    this.listeners = new Map(); // key string -> { child }
    this.unrecognizedKeys = new Set();
  }

  /**
   * Reconcile the watched keys to exactly `keys`: spawn a listener for each new
   * key, stop listeners no longer wanted. Idempotent — safe to call repeatedly.
   */
  setKeys(keys) {
    if (!this.isSupported) return;
    const desired = new Set(keys.filter(Boolean));

    for (const key of [...this.listeners.keys()]) {
      if (!desired.has(key)) this._stopKey(key);
    }

    if (desired.size === 0) return;

    const listenerPath = this.resolveListenerBinary();
    if (!listenerPath) {
      if (!this.hasReportedUnavailable) {
        this.hasReportedUnavailable = true;
        this.emit("unavailable", new Error("Linux key listener binary not found"));
      }
      return;
    }

    for (const key of desired) {
      if (!this.listeners.has(key) && !this.unrecognizedKeys.has(key)) {
        this._startKey(key, listenerPath);
      }
    }
  }

  _startKey(key, listenerPath) {
    let child;
    try {
      child = spawn(listenerPath, [key], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      debugLogger.error("[LinuxKeyManager] Failed to spawn process", { error: error.message });
      this.reportError(error);
      return;
    }

    this.hasReportedError = false;
    const entry = { child };
    this.listeners.set(key, entry);
    debugLogger.debug("[LinuxKeyManager] Starting key listener", { key, binaryPath: listenerPath });

    let lineBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (this.listeners.get(key) !== entry) return;
      lineBuffer += chunk;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop();
      for (const raw of lines) {
        if (this.listeners.get(key) !== entry) return;
        const line = raw.trim();
        if (line) this.handleOutputLine(line, key);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data) => {
      const message = data.toString().trim();
      if (message.length > 0) {
        debugLogger.debug("[LinuxKeyManager] Native stderr", { key, message });
      }
    });

    child.on("error", (error) => {
      if (this.listeners.get(key) !== entry) return;
      this._stopKey(key);
      this.reportError(error);
    });

    // exit can precede the final KEY_UP on stdout; close waits for the pipe to drain.
    child.on("close", (code, signal) => {
      const trailingLine = lineBuffer.trim();
      if (trailingLine && this.listeners.get(key) === entry) {
        this.handleOutputLine(trailingLine, key);
      }

      // wasTracked is false for intentional stops (_stopKey deletes first), so this
      // reports only unexpected exits — including signal crashes, where code is null.
      const wasTracked = this.listeners.get(key) === entry;
      if (wasTracked) this._stopKey(key);
      if (wasTracked && code === UNRECOGNIZED_KEY_EXIT_CODE) {
        this.unrecognizedKeys.add(key);
        debugLogger.warn("[LinuxKeyManager] Listener doesn't recognize a key in the hotkey", {
          key,
        });
        this.emit("unrecognized-key", key);
        return;
      }
      if (wasTracked && (code || signal)) {
        this.reportError(
          new Error(
            `Linux key listener exited with code ${code ?? "null"} signal ${signal ?? "null"}`
          )
        );
      }
    });
  }

  _stopKey(key) {
    const entry = this.listeners.get(key);
    if (!entry) return;
    this.listeners.delete(key);
    debugLogger.debug("[LinuxKeyManager] Stopping key listener", { key });
    try {
      entry.child.kill();
    } catch {
      // Already gone
    }
  }

  handleOutputLine(line, key) {
    if (line === "READY") {
      debugLogger.debug("[LinuxKeyManager] Listener ready", { key });
      this.emit("ready", key);
      return;
    }

    if (line === "NO_PERMISSION") {
      debugLogger.warn("[LinuxKeyManager] No permission to access input devices");
      this.emit("permission-denied");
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

    debugLogger.debug("[LinuxKeyManager] Unknown output", { key, line });
  }

  stop() {
    for (const key of [...this.listeners.keys()]) this._stopKey(key);
  }

  /**
   * Whether the listener could actually run right now: binary present and a
   * readable keyboard or device that supplies the requested key. An empty
   * /dev/input is fine because the listener waits for hotplug. A readable
   * non-keyboard node might be a media remote or an unrelated joystick.
   * Callers ask at registration time, because a hotkey only this listener can
   * serve must not report success when the listener cannot run. Given a
   * hotkey, it also answers whether the listener refused that hotkey.
   * @param {string} [hotkey]
   * @returns {{available: true} | {available: false, reason: "binary_missing" | "unrecognized_key" | "input_access_denied" | "input_devices_unavailable"}}
   */
  checkAvailability(hotkey) {
    const listenerPath = this.resolveListenerBinary();
    if (!listenerPath) return { available: false, reason: "binary_missing" };
    let hasElevatedMode = false;
    try {
      const stats = fs.statSync(listenerPath);
      hasElevatedMode = typeof stats.mode === "number" && (stats.mode & 0o6000) !== 0;
    } catch {}
    if (hotkey && this.unrecognizedKeys.has(hotkey)) {
      return { available: false, reason: "unrecognized_key" };
    }

    let devices;
    try {
      devices = fs.readdirSync(INPUT_DIR).filter((entry) => entry.startsWith("event"));
    } catch (error) {
      // The listener cannot watch a directory it cannot list, so it never sees a
      // keyboard, and it reports nothing: NO_PERMISSION only covers device nodes.
      const deniedAccess = error.code === "EACCES" || error.code === "EPERM";
      return {
        available: false,
        reason: deniedAccess ? "input_access_denied" : "input_devices_unavailable",
      };
    }

    let denied = false;
    let readable = false;
    for (const device of devices) {
      try {
        fs.accessSync(path.posix.join(INPUT_DIR, device), fs.constants.R_OK);
      } catch {
        denied = true;
        continue;
      }
      readable = true;
      if (!hotkey && couldBeKeyboard(device)) return { available: true };
    }

    if (!denied) {
      if (hotkey && !isRecognizedHotkey(hotkey)) {
        return { available: false, reason: "unrecognized_key" };
      }
      return { available: true };
    }
    if ((hotkey && readable) || hasElevatedMode) {
      // Mixed-permission setups (or a setgid `input` listener binary that can open
      // /dev/input nodes the unprivileged Electron process cannot) delegate the
      // device capability check to the native helper itself.
      const probeHotkey = hotkey || "F8";
      const { status } = spawnSync(listenerPath, ["--check", probeHotkey], {
        stdio: "ignore",
        timeout: 1000,
      });
      if (status === 0) return { available: true };
      if (status === UNRECOGNIZED_KEY_EXIT_CODE) {
        return { available: false, reason: "unrecognized_key" };
      }
      if (status !== INPUT_ACCESS_DENIED_EXIT_CODE) {
        return { available: false, reason: "input_devices_unavailable" };
      }
    }
    return { available: false, reason: "input_access_denied" };
  }

  reportError(error) {
    if (this.hasReportedError) return;
    this.hasReportedError = true;
    debugLogger.warn("[LinuxKeyManager] Error occurred", { error: error.message });
    this.emit("error", error);
  }

  resolveListenerBinary() {
    const arch = process.arch;
    const binaryNameWithArch = `linux-key-listener-${arch}`;
    const binaryNameNoArch = "linux-key-listener";

    const candidates = new Set([
      path.join(__dirname, "..", "..", "resources", "bin", binaryNameWithArch),
      path.join(__dirname, "..", "..", "resources", binaryNameWithArch),
    ]);

    if (process.resourcesPath) {
      [
        path.join(process.resourcesPath, binaryNameWithArch),
        path.join(process.resourcesPath, "bin", binaryNameWithArch),
        path.join(process.resourcesPath, "resources", binaryNameWithArch),
        path.join(process.resourcesPath, "resources", "bin", binaryNameWithArch),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", binaryNameWithArch),
        path.join(
          process.resourcesPath,
          "app.asar.unpacked",
          "resources",
          "bin",
          binaryNameWithArch
        ),
      ].forEach((candidate) => candidates.add(candidate));
    }

    [
      path.join(__dirname, "..", "..", "resources", "bin", binaryNameNoArch),
      path.join(__dirname, "..", "..", "resources", binaryNameNoArch),
    ].forEach((candidate) => candidates.add(candidate));

    if (process.resourcesPath) {
      [
        path.join(process.resourcesPath, binaryNameNoArch),
        path.join(process.resourcesPath, "bin", binaryNameNoArch),
        path.join(process.resourcesPath, "resources", binaryNameNoArch),
        path.join(process.resourcesPath, "resources", "bin", binaryNameNoArch),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", binaryNameNoArch),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", "bin", binaryNameNoArch),
      ].forEach((candidate) => candidates.add(candidate));
    }

    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        continue;
      }
    }

    return null;
  }
}

LinuxKeyManager.isRecognizedHotkey = isRecognizedHotkey;

module.exports = LinuxKeyManager;
