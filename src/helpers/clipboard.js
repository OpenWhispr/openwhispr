const { app, clipboard, nativeImage, systemPreferences } = require("electron");
const { spawn, spawnSync } = require("child_process");
const { randomUUID } = require("crypto");
const { killProcess } = require("../utils/process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const debugLogger = require("./debugLogger");
const { getUserTempDir } = require("./safeTempDir");
const { getLinuxSessionInfo } = require("./linuxSession");
const { getCosmicActiveAppId } = require("./cosmicToplevel");
const { PRIVACY_SETTINGS_URL, usesAppControlPicker } = require("./macAppControl");
const { queryPostEventAccess, queryAppControlAccess } = require("./settingsWindowState");
const { windowsPowerShellEnv } = require("./windowsPowerShell");

const CACHE_TTL_MS = 30000;

// isTrustedAccessibilityClient() is a cheap synchronous syscall (the macOS 27.3
// input-posting check behind it spawns a short-lived helper), so the cache only
// exists to debounce the dialog shown on denial.
const ACCESSIBILITY_CHECK_TTL_MS = 5000;

function pasteCancelledError() {
  return Object.assign(new Error("Paste cancelled"), { code: "PASTE_CANCELLED" });
}

const PASTE_DELAYS = {
  darwin: 120,
  win32_fast: 10,
  win32_pwsh: 40,
  linux: 50,
};

// How long a Linux paste or copy waits for the user to let go of held modifiers
// before giving up and leaving the text on the clipboard. Covers someone still
// resting on the rest of a push-to-talk chord; a key held on purpose past this
// surfaces as an unpasted transcript instead of an indefinite wait.
const MODIFIER_RELEASE_WAIT_MS = 1500;

// How long the macOS fast-paste binary keeps the transcript as a pasteboard
// promise, waiting for the target to read it (`--await-read` in
// resources/macos-fast-paste.swift), on top of the time its own work may take.
const PASTE_READ_BUDGET_MS = 3000;
const FAST_PASTE_TIMEOUT_MS = 3000;

// Tags the fast-paste binary's transcript item; keep in sync with
// pasteSessionType in resources/macos-fast-paste.swift.
const PASTE_SESSION_TYPE = "com.openwhispr.paste-session";
const PASTE_POSTED = /^PASTE_POSTED( typed)?$/m;
const PASTE_TARGET_LINE = /^PASTE_TARGET ([^\r\n]+)\r?\n/m;
const PASTE_TARGET_FINAL = /^PASTE_TARGET ([^\r\n]+)$/m;
const PASTE_READ_VERDICT = /^PASTE_(?:READ \d+|NOT_READ|REPLACED|TYPED)$/m;
const TARGET_NOT_TRUSTED = /^TARGET_NOT_TRUSTED ([^\t\r\n]*)\t([^\r\n]*)$/m;
const MAX_AUTHORIZED_TARGET_BUNDLES = 20;
const AUTHORIZED_TARGETS_FILE = "mac-app-control-targets.json";

const RESTORE_DELAYS = {
  // macOS restores just after the target reads the transcript, but never sooner
  // than `darwin` after ⌘V, so an early reader (a clipboard manager ignoring the
  // transient marker) can't trigger a restore before the target pastes.
  darwin_after_read: 50,
  darwin: 450,
  win32_pwsh: 500,
  linux: 800,
  linux_kde_wayland: 1200,
};

// Long Unicode payloads need more clipboard settle time before SendInput Ctrl+V
// on Windows. Without this, windows-fast-paste.exe can report PASTE_OK while the
// focused app still sees the previous clipboard (#829).
function windowsPasteSettleMs(textLength) {
  const len = Number.isFinite(textLength) ? textLength : 0;
  if (len <= 150) return PASTE_DELAYS.win32_fast;
  if (len <= 400) return 80;
  return 120;
}

function windowsRestoreDelayMs(textLength) {
  const len = Number.isFinite(textLength) ? textLength : 0;
  if (len <= 150) return RESTORE_DELAYS.win32_pwsh;
  if (len <= 400) return 800;
  return 1000;
}

// VS Code can expose its class on Wayland without an X11 PID. In that case
// the process-based Electron check cannot recognize its integrated terminal.
// Match complete identities so unrelated apps containing "code" are unaffected.
const LINUX_VSCODE_CLASSES = new Set([
  "code",
  "code-insiders",
  "code - insiders",
  "code-oss",
  "code - oss",
  "com.microsoft.vscode",
]);

// Window classes that identify terminal emulators, which expect
// Ctrl+Shift+V/C instead of Ctrl+V/C. Mirrors terminal_classes in
// resources/linux-fast-paste.c — keep the two lists in sync.
const LINUX_TERMINAL_CLASSES = [
  "konsole",
  "gnome-terminal",
  "terminal",
  "kitty",
  "alacritty",
  "terminator",
  "xterm",
  "urxvt",
  "rxvt",
  "tilix",
  "terminology",
  "wezterm",
  "foot",
  "st",
  "yakuake",
  "ghostty",
  "guake",
  "tilda",
  "hyper",
  "tabby",
  "sakura",
  "warp",
  "termius",
  "waveterm",
  "ptyxis",
  "kgx",
  "org.gnome.console",
  "cosmicterm",
  "xst",
  "stterm",
];

// macOS reports localized app names rather than window classes, and iTerm2 has
// no entry above because it has no Linux window class. Matching it on Linux too
// is harmless — no such window class exists there.
const TERMINAL_SIGNATURES = [...LINUX_TERMINAL_CLASSES, "iterm"];

// Omarchy gives terminal-launched apps their own IDs instead of the emulator's
// class. Keep these prefixes in sync with resources/linux-fast-paste.c.
const OMARCHY_TERMINAL_PREFIXES = ["org.omarchy.", "tui."];

function isOmarchyTerminalSignature(signature) {
  const normalized = String(signature || "").toLowerCase();
  return OMARCHY_TERMINAL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function writeClipboardInRenderer(webContents, text) {
  if (!webContents || !webContents.executeJavaScript) {
    return Promise.reject(new Error("Invalid webContents for clipboard write"));
  }
  const escaped = JSON.stringify(text);
  return webContents.executeJavaScript(`navigator.clipboard.writeText(${escaped})`);
}

// wl-copy exits only once the compositor has taken the selection, a round trip a
// loaded or cold system can stretch past 50 ms. Where wl-copy is required (#2621), a
// write killed early holds the paste back, so it gets the other clipboard tools' 200 ms.
const WL_COPY_TIMEOUT_MS = 200;

// The text goes on stdin, never in the arguments: every account on the machine can
// read /proc/<pid>/cmdline, and wl-copy's forked child keeps its arguments for as long
// as it owns the selection (Linux also refuses one of 128 KiB or more). Typed, so
// wl-copy doesn't run xdg-mime to sniff it. stdout and stderr are ignored: the forked
// child keeps them open while it owns the selection, and spawnSync would wait on a
// pipe until the timeout killed it.
function spawnWlCopy(flags, text) {
  return spawnSync("wl-copy", [...flags, "--type", "text/plain"], {
    input: text,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: WL_COPY_TIMEOUT_MS,
  });
}

// xclip also forks a child that owns the selection, and that child keeps the stdout and
// stderr it inherited, so they're ignored for the same reason.
function spawnXclip(selection, text) {
  return spawnSync("xclip", ["-selection", selection], {
    input: text,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 200,
  });
}

class ClipboardManager {
  constructor() {
    this.accessibilityCache = { value: null, expiresAt: 0 };
    this.postEventAccess = null;
    this.appControlScope = null;
    this.authorizedTargetBundleIds = new Set();
    this._authorizedTargetsLoaded = false;
    this.commandAvailabilityCache = new Map();
    this.fastPastePath = null;
    this.fastPasteChecked = false;
    this.winFastPastePath = null;
    this.winFastPasteChecked = false;
    this.winAnnotateBinary = null;
    this.winAnnotateChecked = false;
    this.linuxFastPastePath = null;
    this.linuxFastPasteChecked = false;
    this.portalDenied = false;
    this.portalUnavailable = false;
    this.portalTokenPasteFailed = false;
    this.portalKeysymChecked = false;
    this.portalKeysymAvailable = false;
    this.portalFailed = false;
    this.uinputTimedOut = false;
    this.xtestTimedOut = false;
    this._kwinScriptPath = null;
    this.pasteQueue = Promise.resolve();

    process.on("exit", () => {
      if (this._kwinScriptPath) {
        try {
          fs.unlinkSync(this._kwinScriptPath);
        } catch {}
      }
    });
  }

  _isWayland() {
    if (process.platform !== "linux") return false;
    const { isWayland } = getLinuxSessionInfo();
    return isWayland;
  }

  // Where wl-copy is required, a missing one holds back every paste, so its
  // absence is probed again there instead of read from the cache: a wl-copy
  // installed after a held-back paste is used by the next one.
  _wlCopyExists() {
    if (
      this.commandAvailabilityCache.get("wl-copy")?.exists === false &&
      getLinuxSessionInfo().requiresWlCopy
    ) {
      this.commandAvailabilityCache.delete("wl-copy");
    }
    return this.commandExists("wl-copy");
  }

  // True when wl-copy wrote the Wayland clipboard; every other path only reaches
  // XWayland's.
  _writeClipboardWayland(text, webContents) {
    if (this._wlCopyExists()) {
      try {
        const result = spawnWlCopy([], text);
        if (result.status === 0) {
          clipboard.writeText(text);
          return true;
        }
      } catch {}
    }

    if (webContents && !webContents.isDestroyed()) {
      writeClipboardInRenderer(webContents, text).catch(() => {});
    }

    clipboard.writeText(text);
    return false;
  }

  // PRIMARY selection (X11's "highlight to copy") is what terminals like alacritty,
  // foot, konsole, xterm, and st bind Shift+Insert to. Mirror the transcription
  // there so Shift+Insert pastes reliably regardless of which selection the
  // terminal uses. Falls through wl-copy → xclip → xsel → Electron's selection
  // target so we cover Wayland, X11, and XWayland setups. True when wl-copy wrote
  // the Wayland primary selection.
  _writePrimarySelection(text) {
    const { isWayland, isKde } = getLinuxSessionInfo();
    if (process.platform !== "linux" && !isWayland) return false;

    if (isWayland && this.commandExists("wl-copy")) {
      try {
        const result = spawnWlCopy(["--primary"], text);
        if (result.status === 0) {
          // KDE can leave XWayland's selection out of sync with Wayland's, so write both.
          if (isKde) clipboard.writeText(text, "selection");
          return true;
        }
      } catch {}
    }

    if (this.commandExists("xclip")) {
      try {
        const result = spawnXclip("primary", text);
        if (result.status === 0) return false;
      } catch {}
    }

    if (this.commandExists("xsel")) {
      try {
        const result = spawnSync("xsel", ["--primary", "--input"], {
          input: text,
          timeout: 200,
        });
        if (result.status === 0) return false;
      } catch {}
    }

    try {
      clipboard.writeText(text, "selection");
    } catch {}
    return false;
  }

  _readPrimarySelection() {
    if (process.platform !== "linux") return null;

    const { isWayland } = getLinuxSessionInfo();

    if (isWayland && this.commandExists("wl-paste")) {
      try {
        const result = spawnSync("wl-paste", ["--primary", "--no-newline"], { timeout: 200 });
        if (result.status === 0) return result.stdout.toString();
      } catch {}
    }

    if (this.commandExists("xclip")) {
      try {
        const result = spawnSync("xclip", ["-selection", "primary", "-o"], { timeout: 200 });
        if (result.status === 0) return result.stdout.toString();
      } catch {}
    }

    if (this.commandExists("xsel")) {
      try {
        const result = spawnSync("xsel", ["--primary", "--output"], { timeout: 200 });
        if (result.status === 0) return result.stdout.toString();
      } catch {}
    }

    try {
      return clipboard.readText("selection") || "";
    } catch {}
    return null;
  }

  // A text type, so a copied image never comes back as raw bytes.
  _readWaylandClipboardText(type = "text") {
    if (!this._isWayland() || !this.commandExists("wl-paste")) return null;
    try {
      const result = spawnSync("wl-paste", ["--no-newline", "--type", type], { timeout: 200 });
      if (result.status === 0) return result.stdout.toString();
    } catch {}
    return null;
  }

  // Accepts a Linux window class or a macOS app name. A short name like "st" would
  // match inside unrelated names ("com.system76.CosmicEdit"), so it must be a whole word.
  isTerminalSignature(signature) {
    if (!signature) return false;
    if (isOmarchyTerminalSignature(signature)) return true;
    const normalized = String(signature).toLowerCase();
    const words = normalized.split(/[^a-z0-9]+/);
    return TERMINAL_SIGNATURES.some((term) =>
      term.length > 2 ? normalized.includes(term) : words.includes(term)
    );
  }

  isLinuxTerminalWindowClass(windowClass) {
    return this.isTerminalSignature(windowClass);
  }

  // Selection capture (SelectionManager) seeds a sentinel and polls until a
  // synthetic copy replaces it. On Wayland — KDE especially — the X11 and
  // Wayland clipboards can be desynced, so write and read BOTH sides; a value
  // appearing on either side counts.
  _writeClipboardTextAll(text) {
    if (this._isWayland() && this.commandExists("wl-copy")) {
      try {
        spawnWlCopy([], text);
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xclip")) {
      try {
        spawnXclip("clipboard", text);
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xsel")) {
      try {
        spawnSync("xsel", ["--clipboard", "--input"], { input: text, timeout: 200 });
      } catch {}
    }
    clipboard.writeText(text);
  }

  _readClipboardTextAll() {
    const texts = [];
    if (this._isWayland() && this.commandExists("wl-paste")) {
      try {
        const result = spawnSync("wl-paste", ["--no-newline"], { timeout: 200 });
        if (result.status === 0) texts.push(result.stdout.toString());
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xclip")) {
      try {
        const result = spawnSync("xclip", ["-selection", "clipboard", "-o"], { timeout: 200 });
        if (result.status === 0) texts.push(result.stdout.toString());
      } catch {}
    }
    if (process.platform === "linux" && this.commandExists("xsel")) {
      try {
        const result = spawnSync("xsel", ["--clipboard", "--output"], { timeout: 200 });
        if (result.status === 0) texts.push(result.stdout.toString());
      } catch {}
    }
    try {
      texts.push(clipboard.readText());
    } catch {}
    return [...new Set(texts.filter((text) => typeof text === "string"))];
  }

  _resolveNativeBinary(binaryName, platform, cacheKeyChecked, cacheKeyPath) {
    if (this[cacheKeyChecked]) {
      return this[cacheKeyPath];
    }
    this[cacheKeyChecked] = true;

    if (process.platform !== platform) {
      return null;
    }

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

    for (const candidate of candidates) {
      try {
        const stats = fs.statSync(candidate);
        if (stats.isFile()) {
          try {
            fs.accessSync(candidate, fs.constants.X_OK);
          } catch {
            fs.chmodSync(candidate, 0o755);
          }
          this[cacheKeyPath] = candidate;
          return candidate;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  resolveFastPasteBinary() {
    return this._resolveNativeBinary(
      "macos-fast-paste",
      "darwin",
      "fastPasteChecked",
      "fastPastePath"
    );
  }

  resolveWindowsFastPasteBinary() {
    return this._resolveNativeBinary(
      "windows-fast-paste.exe",
      "win32",
      "winFastPasteChecked",
      "winFastPastePath"
    );
  }

  resolveLinuxFastPasteBinary() {
    return this._resolveNativeBinary(
      "linux-fast-paste",
      "linux",
      "linuxFastPasteChecked",
      "linuxFastPastePath"
    );
  }

  _isYdotoolDaemonRunning() {
    const uid = process.getuid?.();
    const socketPaths = [
      process.env.YDOTOOL_SOCKET,
      uid != null ? `/run/user/${uid}/.ydotool_socket` : null,
      "/tmp/.ydotool_socket",
    ].filter(Boolean);

    for (const socketPath of socketPaths) {
      try {
        fs.accessSync(socketPath, fs.constants.W_OK);
        // Export so spawned ydotool clients inherit this socket instead of their own default.
        process.env.YDOTOOL_SOCKET = socketPath;
        return true;
      } catch {}
    }

    try {
      return spawnSync("pidof", ["ydotoold"], { timeout: 1000 }).status === 0;
    } catch {
      return false;
    }
  }

  _isYdotoolLegacy() {
    if (this._ydotoolLegacyChecked !== undefined) return this._ydotoolLegacyChecked;
    try {
      const result = spawnSync("ydotool", ["help"], { stdio: "pipe", timeout: 2000 });
      const output = (result.stdout?.toString() || "") + (result.stderr?.toString() || "");
      // ydotool 1.0.x has 'bakers' subcommand that 0.1.x doesn't
      this._ydotoolLegacyChecked = !output.includes("bakers");
    } catch {
      this._ydotoolLegacyChecked = false;
    }
    debugLogger.debug(
      "ydotool version detection",
      { legacy: this._ydotoolLegacyChecked },
      "clipboard"
    );
    return this._ydotoolLegacyChecked;
  }

  _canAccessUinput({ refresh = false } = {}) {
    if (process.platform !== "linux") return false;
    const now = Date.now();
    if (!refresh && this._uinputCache && now < this._uinputCache.expiresAt) {
      return this._uinputCache.accessible;
    }
    let accessible = false;
    try {
      fs.accessSync("/dev/uinput", fs.constants.W_OK);
      accessible = true;
    } catch {}
    this._uinputCache = { accessible, expiresAt: now + 30000 };
    return accessible;
  }

  _getPortalTokenPath() {
    const cacheDir = path.join(
      process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
      "openwhispr"
    );
    return path.join(cacheDir, "portal-paste-token");
  }

  _readPortalToken() {
    try {
      return fs.readFileSync(this._getPortalTokenPath(), "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  _savePortalToken(token) {
    try {
      const tokenPath = this._getPortalTokenPath();
      const dir = path.dirname(tokenPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(tokenPath, token);
    } catch (err) {
      debugLogger.warn("Failed to save portal-paste token", { error: err.message }, "clipboard");
    }
  }

  async _runPortalPaste(fastPasteBinary, options = {}) {
    const { shiftInsert = false, terminal = false, copy = false, signal, validateTarget } = options;
    if (options.validateTarget) await this._validatePasteTarget(options);
    if (options.isCancelled?.()) throw pasteCancelledError();
    return new Promise((resolve, reject) => {
      const args = ["--portal"];
      if (signal || validateTarget) {
        // An older helper must never receive a cancellation signal in the
        // middle of its modifier chord. Only this protocol treats EOF safely.
        const capabilities = spawnSync(fastPasteBinary, ["--capabilities"], { timeout: 700 });
        if (
          capabilities.status !== 0 ||
          !/\bportal-cancel-v1\b/.test(capabilities.stdout?.toString() ?? "") ||
          (validateTarget && !/\bportal-approval-v1\b/.test(capabilities.stdout?.toString() ?? ""))
        ) {
          return reject(new Error("portal-cancellation-unavailable"));
        }
        args.push("--cancel-on-stdin-close");
        if (validateTarget) args.push("--await-paste-approval");
      }
      if (copy) args.push("--copy");
      if (shiftInsert) args.push("--shift-insert");
      else if (terminal) args.push("--terminal");

      const restoreToken = this._readPortalToken();
      if (restoreToken) {
        args.push("--restore-token", restoreToken);
      }

      debugLogger.debug(
        "Attempting linux-fast-paste --portal (RemoteDesktop D-Bus)",
        { binary: fastPasteBinary, hasToken: !!restoreToken },
        "clipboard"
      );

      const proc = spawn(fastPasteBinary, args);
      let stdout = "";
      let stderr = "";
      let validationError = null;
      let awaitingValidation = false;
      let closed = false;
      const cancel = () => {
        if (!closed) proc.stdin.end();
      };
      const cleanup = () => signal?.removeEventListener("abort", cancel);
      if (signal || validateTarget) proc.stdin.on("error", () => {});
      if (signal) {
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      }

      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
        if (validateTarget && !awaitingValidation && /^PASTE_READY$/m.test(stdout)) {
          awaitingValidation = true;
          clearTimeout(timeoutId);
          timeoutId = setTimeout(() => {
            timedOut = true;
            cancel();
          }, 5000);
          this._validatePasteTarget(options).then(
            () => {
              if (!timedOut && !closed) proc.stdin.write("1");
            },
            (error) => {
              validationError = error;
              cancel();
            }
          );
        }
      });

      proc.stderr?.on("data", (data) => {
        stderr += data.toString();
      });

      let timedOut = false;
      // 15s only for the first grant (no token yet) so the permission dialog has
      // time. With a saved token the session is pre-approved, so fail fast instead
      // of hanging on a stale RemoteDesktop session that no longer responds (#1614).
      const timeoutMs = restoreToken ? 2500 : 15000;
      let timeoutId = setTimeout(() => {
        timedOut = true;
        if (signal || validateTarget) cancel();
        else killProcess(proc, "SIGKILL");
      }, timeoutMs);

      proc.on("close", (code) => {
        closed = true;
        cleanup();
        clearTimeout(timeoutId);
        if (validationError) return reject(validationError);
        // A deadline also closes stdin; only a user abort suppresses fallback.
        // A helper that already committed its input must still count as success.
        if (timedOut && (!signal || (code !== 0 && !signal.aborted))) {
          return reject(new Error("linux-fast-paste --portal timed out"));
        }
        if (code === 7) return reject(pasteCancelledError());
        const newToken = stdout
          .split(/\r?\n/)
          .filter((line) => line && line !== "PASTE_READY")
          .join("\n")
          .trim();
        if (newToken) {
          this._savePortalToken(newToken);
        }
        if (code === 0) {
          resolve(newToken || null);
        } else if (code === 3) {
          // User explicitly clicked "Deny" in the portal dialog.
          reject(new Error("portal-denied"));
        } else if (code === 5) {
          reject(new Error("portal support not compiled in"));
        } else if (code === 6) {
          reject(new Error("portal symbolic keyboard input unavailable"));
        } else {
          reject(
            new Error(
              `linux-fast-paste --portal exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
            )
          );
        }
      });

      proc.on("error", (error) => {
        closed = true;
        cleanup();
        if (timedOut) return;
        clearTimeout(timeoutId);
        reject(error);
      });
    });
  }

  _detectKdeWindowInfo() {
    if (this.commandExists("kdotool")) {
      try {
        const idResult = spawnSync("kdotool", ["getactivewindow"], { timeout: 1000 });
        if (idResult.status === 0) {
          const winId = idResult.stdout.toString().trim();
          const classResult = spawnSync("kdotool", ["getwindowclassname", winId], {
            timeout: 1000,
          });
          if (classResult.status === 0) {
            const cls = classResult.stdout.toString().toLowerCase().trim();
            if (cls) {
              const pidResult = spawnSync("kdotool", ["getwindowpid", winId], { timeout: 1000 });
              const pid =
                pidResult.status === 0 ? parseInt(pidResult.stdout.toString().trim(), 10) : null;
              return { windowClass: cls, pid: Number.isFinite(pid) && pid > 0 ? pid : null };
            }
          }
        }
      } catch {}
    }

    // Fallback (KDE 5 and 6): load a tiny script into KWin via D-Bus that
    // prints the active window's class and PID to the journal, read it back.
    const qdbus = ["qdbus6", "qdbus"].find((cmd) => this.commandExists(cmd));
    if (qdbus) {
      const journalMarker = `OW_CLASS_${process.pid}`;
      try {
        // Revalidate the private directory even when reusing a script. A temp
        // cleaner may have removed either one since the last paste.
        const scriptPath = path.join(getUserTempDir(), `kwin-active-class-${process.pid}.js`);
        if (this._kwinScriptPath !== scriptPath || !fs.existsSync(scriptPath)) {
          this._kwinScriptPath = null;
          fs.writeFileSync(
            scriptPath,
            `var w = workspace.activeWindow || workspace.activeClient; print("${journalMarker}:" + JSON.stringify({ windowClass: w ? w.resourceClass : "", pid: w ? w.pid : 0 }))`,
            { mode: 0o600 }
          );
          this._kwinScriptPath = scriptPath;
        }
        const loadResult = spawnSync(
          qdbus,
          ["org.kde.KWin", "/Scripting", "loadScript", scriptPath],
          { timeout: 1000, stdio: "pipe" }
        );
        if (loadResult.status === 0) {
          const scriptId = loadResult.stdout.toString().trim();
          spawnSync(qdbus, ["org.kde.KWin", `/Scripting/Script${scriptId}`, "run"], {
            timeout: 1000,
            stdio: "pipe",
          });
          // KWin script executes in the compositor; brief pause lets the journal flush.
          spawnSync("sleep", ["0.03"], { timeout: 100 });

          const baseJournalArgs = [
            // KDE 6 logs KWin output under this identifier
            "--identifier=kwin_wayland_wrapper",
            "--since=3 seconds ago",
            "-n",
            "5",
            "--no-pager",
            "-o",
            "cat",
          ];

          let windowInfo = null;
          // Try user journal first; fall back to system journal when
          // /var/log/journal/ is missing and entries land there instead.
          for (const prefix of [["--user"], []]) {
            const journalResult = spawnSync("journalctl", [...prefix, ...baseJournalArgs], {
              timeout: 1000,
              stdio: "pipe",
            });
            if (journalResult.status === 0) {
              const lines = journalResult.stdout.toString().split("\n");
              for (let i = lines.length - 1; i >= 0; i--) {
                const idx = lines[i].indexOf(`${journalMarker}:`);
                if (idx !== -1) {
                  let info;
                  try {
                    info = JSON.parse(lines[i].slice(idx + journalMarker.length + 1));
                  } catch {
                    continue;
                  }
                  if (typeof info?.windowClass !== "string") continue;
                  const windowClass = info.windowClass.toLowerCase().trim();
                  const pid = Number.isFinite(info.pid) && info.pid > 0 ? info.pid : null;
                  if (windowClass) {
                    windowInfo = { windowClass, pid };
                    break;
                  }
                }
              }
              if (windowInfo) break;
            }
          }

          spawnSync(qdbus, ["org.kde.KWin", `/Scripting/Script${scriptId}`, "stop"], {
            timeout: 1000,
            stdio: "pipe",
          });

          if (windowInfo) return windowInfo;
        }
      } catch (err) {
        debugLogger.warn("KWin script fallback failed", { error: err?.message }, "clipboard");
      }
    }

    return null;
  }

  _detectKdeWindowClass() {
    return this._detectKdeWindowInfo()?.windowClass || null;
  }

  _detectHyprlandWindowInfo() {
    if (!this.commandExists("hyprctl")) return null;
    try {
      const result = spawnSync("hyprctl", ["activewindow", "-j"], { timeout: 1000 });
      if (result.status !== 0) return null;
      const win = JSON.parse(result.stdout.toString());
      const windowClass = win.class?.toLowerCase().trim() || null;
      const pid = Number.isInteger(win.pid) && win.pid > 0 ? win.pid : null;
      return windowClass || pid ? { windowClass, pid } : null;
    } catch (err) {
      debugLogger.warn("hyprctl window detection failed", { error: err?.message }, "clipboard");
      return null;
    }
  }

  _detectHyprlandWindowClass() {
    return this._detectHyprlandWindowInfo()?.windowClass || null;
  }

  // A paste or copy chord injected while the user still holds a modifier reaches
  // the target as a different shortcut (Super+Ctrl+V), and the text is lost.
  // Resolves { state, waitedMs }: "released" (waitedMs > 0 when it had to wait),
  // "held" once the wait runs out, or "unknown" when the key state can't be read,
  // in which case the caller proceeds as it always has.
  _awaitModifierRelease() {
    const unknown = { state: "unknown", waitedMs: 0 };
    const binary = this.resolveLinuxFastPasteBinary();
    if (!binary) return Promise.resolve(unknown);

    return new Promise((resolve) => {
      // --capabilities comes first so an older binary that doesn't know the wait
      // flag prints its capabilities and exits instead of falling through to a paste.
      const proc = spawn(binary, [
        "--capabilities",
        "--await-modifier-release",
        String(MODIFIER_RELEASE_WAIT_MS),
      ]);
      let stdout = "";
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      // Also kills a helper that reported but is still running this late.
      const timeoutId = setTimeout(() => {
        killProcess(proc, "SIGKILL");
        settle(unknown);
      }, MODIFIER_RELEASE_WAIT_MS + 1000);

      const settleFromOutput = () => {
        if (settled) return;
        const [, state = "unknown", waitedMs = "0"] =
          stdout.match(/^MODIFIERS (released|held|unknown) (\d+)$/m) || [];
        if (state === "held" || Number(waitedMs) > 0) {
          debugLogger.info("Waited for held modifier keys", { state, waitedMs }, "clipboard");
        }
        // "unknown" (no /dev/input access on Wayland, or a helper too old for the
        // flag) means the wait is inert; say so once so support can tell it apart
        // from a genuine "released".
        if (state === "unknown" && !this._modifierStateUnreadableLogged) {
          this._modifierStateUnreadableLogged = true;
          debugLogger.info(
            "Modifier key state unreadable, pasting without waiting",
            { isWayland: getLinuxSessionInfo().isWayland, helperOutput: stdout.trim() },
            "clipboard"
          );
        }
        settle({ state, waitedMs: Number(waitedMs) });
      };

      // The helper reports before it closes its X display or its input devices, and
      // each evdev close waits out a kernel RCU grace period, so resolve on the line,
      // not on exit.
      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
        if (/^MODIFIERS \w+ \d+\n/m.test(stdout)) settleFromOutput();
      });

      proc.on("close", () => {
        clearTimeout(timeoutId);
        settleFromOutput();
      });

      proc.on("error", () => {
        clearTimeout(timeoutId);
        settle(unknown);
      });
    });
  }

  async _runLinuxPasteCommand(command, args, label, options = {}) {
    if (options.validateTarget) await this._validatePasteTarget(options);
    if (options.isCancelled?.()) throw pasteCancelledError();
    const { expectedOutput } = options;
    return new Promise((resolve, reject) => {
      debugLogger.debug("Attempting Linux paste command", { command, args, label }, "clipboard");
      const proc = spawn(command, args);
      let stdout = "";
      let stderr = "";
      let timedOut = false;

      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
      });

      proc.stderr?.on("data", (data) => {
        stderr += data.toString();
      });

      const timeoutId = setTimeout(() => {
        timedOut = true;
        killProcess(proc, "SIGKILL");
        reject(new Error(`${label} timed out`));
      }, 2000);

      proc.on("close", (code) => {
        if (timedOut) return;
        clearTimeout(timeoutId);
        const output = stdout.trim();
        if (code === 0 && (expectedOutput === undefined || output === expectedOutput)) {
          resolve();
        } else {
          const errorOutput = stderr.trim() || output;
          reject(
            new Error(`${label} exited with code ${code}${errorOutput ? `: ${errorOutput}` : ""}`)
          );
        }
      });

      proc.on("error", (error) => {
        if (timedOut) return;
        clearTimeout(timeoutId);
        reject(error);
      });
    });
  }

  _saveClipboard() {
    const formats = clipboard.availableFormats();
    const data = {};

    const text = clipboard.readText();
    if (text) data.text = text;

    if (formats.includes("text/html")) {
      const html = clipboard.readHTML();
      if (html) data.html = html;
    }

    if (formats.includes("text/rtf") || formats.includes("public.rtf")) {
      const rtf = clipboard.readRTF();
      if (rtf) data.rtf = rtf;
    }

    if (formats.some((f) => f.startsWith("image/"))) {
      const image = clipboard.readImage();
      if (image && !image.isEmpty()) data.image = image;
    }

    const keys = Object.keys(data);
    // A Wayland app's copy can leave an older X11 owner in place on KWin,
    // and the KDE restore writes the Wayland clipboard too. Plain text only: `--type text`
    // falls back to the html that Chromium offers with a copied image. A Wayland-only copy
    // with no plain text (a Spectacle screenshot) isn't saved, so it comes back as X11's text.
    if (keys.length > 0 && getLinuxSessionInfo().isKde) {
      const waylandText = this._readWaylandClipboardText("text/plain;charset=utf-8");
      if (waylandText && waylandText !== text) return { type: "text", data: waylandText };
    }
    if (keys.length === 1 && keys[0] === "image") {
      return { type: "image", data: data.image };
    }
    if (keys.length === 1 && keys[0] === "text") {
      return { type: "text", data: data.text };
    }
    if (keys.length > 0) return { type: "formats", data };

    // The app runs on XWayland, and the compositor refuses its reads of a native
    // Wayland app's clipboard while a Wayland window is focused (KWin does). Saving
    // that empty read would make the restore wipe the user's clipboard (#2055).
    return { type: "text", data: this._readWaylandClipboardText() ?? text };
  }

  _restoreClipboard(original) {
    if (!original) return;
    // The KDE save trusts Wayland text that differs from X11's, so replace the transcript or
    // sentinel left there. X11 goes last, so KWin 6.0.3+ bridges the rich original to Wayland.
    if (original.type !== "text" && getLinuxSessionInfo().isKde) {
      this._writeClipboardWayland(original.data.text ?? "");
    }
    if (original.type === "formats") {
      clipboard.write(original.data);
    } else if (original.type === "image") {
      clipboard.writeImage(original.data);
    } else {
      clipboard.writeText(original.data);
    }
    this.safeLog("🔄 Clipboard restored");
  }

  async _restoreClipboardAfterDelay(
    original,
    { delayMs, expectedText, expectedSession, restore } = {}
  ) {
    if (!original) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));

    const holdsSession =
      typeof expectedSession === "string" && this._holdsPasteSession(expectedSession);
    // An app that rewrote the transcript (a format stripper) drops the session tag,
    // so the text check still applies.
    if (!holdsSession && typeof expectedText === "string") {
      let currentText = null;
      try {
        currentText = clipboard.readText();
      } catch {}

      if (currentText !== expectedText) {
        debugLogger.debug(
          "Skipping clipboard restore because clipboard changed",
          {
            expectedLength: expectedText.length,
            currentLength: typeof currentText === "string" ? currentText.length : null,
          },
          "clipboard"
        );
        return;
      }
    }

    if (restore) {
      restore();
      return;
    }

    this._restoreClipboard(original);
  }

  // Reading the tag never requests the transcript itself, which would count as the
  // target's read, and it still holds when the binary died before handing it over.
  _holdsPasteSession(session) {
    try {
      return clipboard.readBuffer(PASTE_SESSION_TYPE).toString("utf8") === session;
    } catch {
      return false;
    }
  }

  safeLog(...args) {
    if (process.env.NODE_ENV === "development") {
      try {
        console.log(...args);
      } catch (error) {
        // Silently ignore EPIPE errors in logging
        if (error.code !== "EPIPE") {
          process.stderr.write(`Log error: ${error.message}\n`);
        }
      }
    }
  }

  commandExists(cmd) {
    const now = Date.now();
    const cached = this.commandAvailabilityCache.get(cmd);
    if (cached && now < cached.expiresAt) {
      return cached.exists;
    }
    try {
      const res = spawnSync("sh", ["-c", `command -v ${cmd}`], {
        stdio: "ignore",
      });
      const exists = res.status === 0;
      this.commandAvailabilityCache.set(cmd, {
        exists,
        expiresAt: now + CACHE_TTL_MS,
      });
      return exists;
    } catch {
      this.commandAvailabilityCache.set(cmd, {
        exists: false,
        expiresAt: now + CACHE_TTL_MS,
      });
      return false;
    }
  }

  async pasteText(text, options = {}) {
    return this._runClipboardOperation(
      () => this._pasteText(text, options),
      (result) => result?.restoreComplete
    );
  }

  async runClipboardOperation(operation) {
    return this._runClipboardOperation(operation);
  }

  async _runClipboardOperation(operation, completionForResult = null) {
    const previousPaste = this.pasteQueue.catch(() => {});
    let markRestoreComplete;
    const restoreGate = new Promise((resolve) => {
      markRestoreComplete = resolve;
    });

    this.pasteQueue = previousPaste.then(() => restoreGate).catch(() => {});
    await previousPaste;

    try {
      const result = await operation();
      const completion = completionForResult ? completionForResult(result) : null;
      Promise.resolve(completion).then(markRestoreComplete, markRestoreComplete);
      return result;
    } catch (error) {
      markRestoreComplete();
      throw error;
    }
  }

  async _validatePasteTarget(options) {
    if (options.isCancelled?.()) throw pasteCancelledError();
    if (options.validateTarget && !(await options.validateTarget())) {
      if (options.isCancelled?.()) throw pasteCancelledError();
      throw Object.assign(new Error("Paste target changed"), { code: "PASTE_TARGET_CHANGED" });
    }
    if (options.isCancelled?.()) throw pasteCancelledError();
  }

  async _pasteText(text, options = {}) {
    const startTime = Date.now();
    const platform = process.platform;
    let method = "unknown";
    const webContents = options.webContents;
    const allowClipboardFallback = options.allowClipboardFallback === true;
    let originalClipboard = null;
    let originalPrimary = null;

    try {
      if (options.isCancelled?.()) throw pasteCancelledError();
      const shouldRestore = options.restoreClipboard !== false;
      originalClipboard = shouldRestore ? this._saveClipboard() : null;
      originalPrimary = platform === "linux" && shouldRestore ? this._readPrimarySelection() : null;
      if (shouldRestore) {
        this.safeLog("💾 Saved original clipboard:", originalClipboard.type);
      }

      // A restored macOS paste hands the transcript to the fast-paste binary, which
      // puts it on the pasteboard as a transient, this-Mac-only promise; a plain write
      // here would let clipboard managers and Universal Clipboard pick it up.
      const hasFastPaste = platform === "darwin" && !!this.resolveFastPasteBinary();
      const fastPasteHoldsTranscript =
        hasFastPaste && (shouldRestore || options.transientTranscript === true);

      // Apps paste the clipboard; terminals given Shift+Insert (niri always sends it)
      // paste the primary selection.
      const waylandWrites = { clipboard: false, primary: false };
      if (platform === "linux") {
        if (this._isWayland()) {
          waylandWrites.clipboard = this._writeClipboardWayland(text, webContents);
        } else {
          clipboard.writeText(text);
        }
        waylandWrites.primary = this._writePrimarySelection(text);
      } else if (!fastPasteHoldsTranscript) {
        clipboard.writeText(text);
      }
      this.safeLog("📋 Text copied to clipboard:", text.substring(0, 50) + "...");

      if (platform === "win32") {
        await this._ensureClipboardText(text);
      }

      let pasteResult = { restoreComplete: Promise.resolve() };

      if (platform === "darwin") {
        method = hasFastPaste ? "cgevent" : "applescript";
        const useTargetAwarePaste = usesAppControlPicker() && hasFastPaste;
        const silentCheck = allowClipboardFallback || options.silentAccessibilityCheck === true;

        // On macOS 27.3+, per-app ("Choose Apps") grants are evaluated per target
        // app, so go straight to macos-fast-paste instead of paying a redundant
        // preflight subprocess spawn on every paste.
        if (!useTargetAwarePaste) {
          this.safeLog("🔍 Checking accessibility permissions for paste operation...");
          const hasPermissions = await this.checkAccessibilityPermissions(silentCheck);
          if (options.isCancelled?.()) throw pasteCancelledError();

          if (!hasPermissions) {
            if (fastPasteHoldsTranscript) clipboard.writeText(text);
            this.safeLog("⚠️ No accessibility permissions - text copied to clipboard only");
            if (allowClipboardFallback) {
              this.safeLog("✅ Clipboard fallback used (manual paste required)");
              return {
                restoreComplete: Promise.resolve(),
                pasted: false,
                reason: "accessibility-missing",
              };
            }
            const errorMsg =
              "Accessibility permissions required for automatic pasting. Text has been copied to clipboard - please paste manually with Cmd+V.";
            throw Object.assign(new Error(errorMsg), {
              code: "ACCESSIBILITY_PERMISSION_REQUIRED",
              clipboardCopied: true,
            });
          }
        } else {
          this._ensureAuthorizedTargetsLoaded();
        }

        this.safeLog(
          useTargetAwarePaste
            ? "🔍 Attempting macOS 27.3 target-aware paste..."
            : "✅ Permissions granted, attempting to paste..."
        );
        try {
          pasteResult = await this.pasteMacOS(originalClipboard, {
            ...options,
            expectedClipboardText: text,
          });
          method = pasteResult?.method || method;
        } catch (firstError) {
          if (firstError?.code === "PASTE_TARGET_CHANGED") throw firstError;
          if (firstError?.code === "PASTE_CANCELLED" || options.isCancelled?.()) {
            throw pasteCancelledError();
          }
          if (firstError?.code === "ACCESSIBILITY_PERMISSION_REQUIRED") {
            if (fastPasteHoldsTranscript && !firstError.clipboardCopied) {
              clipboard.writeText(text);
            }
            this.safeLog("⚠️ Target app lacks paste permission - text copied to clipboard only", {
              targetAppName: firstError.targetAppName,
              appControlScoped: firstError.appControlScoped === true,
            });
            if (allowClipboardFallback || firstError.appControlScoped === true) {
              return {
                restoreComplete: Promise.resolve(),
                pasted: false,
                reason: "accessibility-missing",
                ...(firstError.targetAppName ? { targetAppName: firstError.targetAppName } : {}),
                ...(firstError.appControlScoped ? { appControlScoped: true } : {}),
              };
            }
            if (!silentCheck) {
              const now = Date.now();
              if (
                now >= this.accessibilityCache.expiresAt ||
                this.accessibilityCache.value !== false
              ) {
                this.accessibilityCache = {
                  value: false,
                  expiresAt: now + ACCESSIBILITY_CHECK_TTL_MS,
                };
                this.showAccessibilityDialog("not allowed assistive access");
              }
            }
            throw firstError;
          }
          if (firstError?.pasteMayHavePosted) throw firstError;
          this.safeLog("⚠️ First paste attempt failed, retrying...", firstError?.message);
          clipboard.writeText(text);
          await new Promise((r) => setTimeout(r, 200));
          pasteResult = await this.pasteMacOS(originalClipboard, {
            ...options,
            expectedClipboardText: text,
          });
          method = pasteResult?.method || method;
        }
      } else if (platform === "win32") {
        method = this.resolveWindowsFastPasteBinary() ? "sendinput" : "powershell";
        pasteResult = await this.pasteWindows(originalClipboard, {
          ...options,
          expectedClipboardText: text,
          targetWindow: options.targetWindow,
        });
      } else if (
        getLinuxSessionInfo().requiresWlCopy &&
        !(waylandWrites.clipboard && waylandWrites.primary)
      ) {
        // Wayland apps here read only what wl-copy wrote: a selection it didn't write
        // is stale, and a chord could paste it. The text stays unrestored.
        const reason = this.commandExists("wl-copy") ? "wl-copy-failed" : "wl-copy-missing";
        debugLogger.warn(
          "Wayland selections not written, leaving the text unpasted",
          { reason, written: waylandWrites },
          "clipboard"
        );
        pasteResult = { pasted: false, reason, restoreComplete: Promise.resolve() };
      } else {
        pasteResult = await this.pasteLinux(originalClipboard, {
          ...options,
          originalPrimary,
          expectedClipboardText: text,
        });
        method = pasteResult?.method || "linux-tools";
      }

      this.safeLog("✅ Paste operation complete", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        textLength: text.length,
      });
      return pasteResult || { restoreComplete: Promise.resolve() };
    } catch (error) {
      if (
        error?.code === "PASTE_TARGET_CHANGED" ||
        error?.code === "PASTE_CANCELLED" ||
        options.isCancelled?.()
      ) {
        const restoreComplete = (async () => {
          await this._restoreClipboardAfterDelay(originalClipboard, {
            delayMs: 0,
            expectedText: text,
            restore: () => {
              if (
                platform === "linux" &&
                this._isWayland() &&
                this._readWaylandClipboardText() !== text
              )
                return;
              if (platform === "linux" && this._isWayland() && originalClipboard.type === "text") {
                this._writeClipboardWayland(originalClipboard.data, webContents);
              } else this._restoreClipboard(originalClipboard);
            },
          });
          if (
            platform === "linux" &&
            originalPrimary != null &&
            this._readPrimarySelection() === text
          ) {
            this._writePrimarySelection(originalPrimary);
          }
        })();
        return {
          pasted: false,
          reason: error?.code === "PASTE_TARGET_CHANGED" ? "target-changed" : "cancelled",
          restoreComplete,
        };
      }
      this.safeLog("❌ Paste operation failed", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    }
  }

  async pasteMacOS(originalClipboard, options = {}) {
    const fastPasteBinary = this.resolveFastPasteBinary();
    const useFastPaste = !!fastPasteBinary;
    const pasteDelay = options.fromStreaming ? (useFastPaste ? 15 : 50) : PASTE_DELAYS.darwin;
    const text = options.expectedClipboardText;
    // A restore or a transient-transcript paste (e.g. image-then-text) hands the
    // transcript to macos-fast-paste on stdin under a session id so it stays
    // transient on the pasteboard instead of being skipped or pasting stale data.
    const session =
      useFastPaste &&
      (originalClipboard != null || options.transientTranscript === true) &&
      typeof text === "string"
        ? randomUUID()
        : null;

    return new Promise((resolve, reject) => {
      setTimeout(async () => {
        try {
          if (options.validateTarget) await this._validatePasteTarget(options);
          if (options.isCancelled?.()) throw pasteCancelledError();
        } catch (error) {
          return reject(error);
        }
        const pasteProcess = useFastPaste
          ? spawn(
              fastPasteBinary,
              session ? ["--await-read", String(PASTE_READ_BUDGET_MS), "--session", session] : []
            )
          : spawn("osascript", [
              "-e",
              'tell application "System Events" to key code 9 using command down',
            ]);

        let output = "";
        let errorOutput = "";
        let hasTimedOut = false;
        // Set once the binary reports the transcript going out (⌘V posted, or typing
        // begun). From then on it is never retried or handed to osascript, either of
        // which would paste it twice.
        let settleRead = null;
        // Before that, a failed binary leaves the transcript for the fallback or the user.
        const keepTranscript = () => {
          if (session && !options.isCancelled?.()) clipboard.writeText(text);
        };

        if (session) {
          // An older binary exits without reading the transcript.
          pasteProcess.stdin.on("error", () => {});
          pasteProcess.stdin.end(text);
        }

        let recordedTarget = false;
        pasteProcess.stdout.on("data", (data) => {
          output += data.toString();
          if (!recordedTarget) {
            const targetMatch = PASTE_TARGET_LINE.exec(output);
            if (targetMatch) {
              recordedTarget = true;
              this._recordAuthorizedTarget(targetMatch[1]);
            }
          }
          const posted = !settleRead && PASTE_POSTED.exec(output);
          if (!posted) return;
          const method = posted[1] ? "typed" : "cgevent";
          const read = new Promise((resolveRead) => {
            settleRead = resolveRead;
          });
          resolve({
            method,
            session,
            readVerdict: read,
            // The target never took the text: it has nowhere to paste (a PDF, a web page).
            notRead: read.then((verdict) => verdict === "PASTE_NOT_READ"),
            restoreComplete: read.then((verdict) => {
              debugLogger.debug(
                "Fast paste finished",
                { method, verdict: verdict ?? "none" },
                "clipboard"
              );
              return session && originalClipboard != null
                ? this._restoreAfterPasteRead(
                    originalClipboard,
                    { session, expectedText: text },
                    verdict
                  )
                : undefined;
            }),
          });
        });

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();

          if (settleRead) {
            settleRead(code === 0 ? (output.match(PASTE_READ_VERDICT)?.[0] ?? null) : null);
            return;
          }

          if (code !== 0 && options.isCancelled?.()) return reject(pasteCancelledError());

          if (code === 0) {
            if (!recordedTarget) {
              const targetMatch = PASTE_TARGET_FINAL.exec(output);
              if (targetMatch) {
                recordedTarget = true;
                this._recordAuthorizedTarget(targetMatch[1]);
              }
            }
            this.safeLog(`Text pasted successfully via ${useFastPaste ? "CGEvent" : "osascript"}`);
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: RESTORE_DELAYS.darwin,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
          } else if (useFastPaste && code === 3) {
            keepTranscript();
            this.safeLog("CGEvent paste could not resolve the active keyboard layout", {
              stderr: errorOutput.trim(),
            });
            reject(
              new Error(
                "Paste could not resolve the active keyboard layout. Text is copied to clipboard - please paste manually with Cmd+V."
              )
            );
          } else if (useFastPaste && this.canPasteWithOsascript()) {
            this.safeLog(
              code === 2
                ? "CGEvent binary lacks permission to post input, falling back to osascript"
                : `CGEvent paste failed (code ${code}), falling back to osascript`,
              { stderr: errorOutput.trim() }
            );
            keepTranscript();
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard, options).then(resolve).catch(reject);
          } else if (useFastPaste && code === 2) {
            keepTranscript();
            if (this.accessibilityCache.value === true) {
              this.accessibilityCache = { value: null, expiresAt: 0 };
            }
            const deniedMatch = TARGET_NOT_TRUSTED.exec(errorOutput);
            const targetBundleId = deniedMatch?.[1]?.trim() || undefined;
            const targetAppName = deniedMatch?.[2]?.trim() || undefined;
            if (targetBundleId) {
              this._removeAuthorizedTarget(targetBundleId);
            }
            const isScopedGrant = this._hasScopedAppControlGrant();
            const errorMsg =
              "Accessibility permissions required for automatic pasting. Text has been copied to clipboard - please paste manually with Cmd+V.";
            reject(
              Object.assign(new Error(errorMsg), {
                code: "ACCESSIBILITY_PERMISSION_REQUIRED",
                clipboardCopied: true,
                ...(isScopedGrant && targetAppName
                  ? { targetAppName, appControlScoped: true }
                  : {}),
              })
            );
          } else {
            if (useFastPaste) keepTranscript();
            this.accessibilityCache = { value: null, expiresAt: 0 };
            const stderr = errorOutput.trim();
            const errorMsg = `Paste failed (code ${code}${stderr ? `: ${stderr}` : ""}). Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();

          if (settleRead) {
            settleRead(null);
            return;
          }
          if (options.isCancelled?.()) return reject(pasteCancelledError());
          if (useFastPaste && this.canPasteWithOsascript()) {
            keepTranscript();
            this.safeLog("CGEvent paste error, falling back to osascript");
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard, options).then(resolve).catch(reject);
          } else {
            if (useFastPaste) keepTranscript();
            const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        const timeoutId = setTimeout(
          () => {
            hasTimedOut = true;
            killProcess(pasteProcess, "SIGKILL");
            pasteProcess.removeAllListeners();
            if (settleRead) {
              settleRead(null);
              return;
            }
            keepTranscript();
            const errorMsg =
              "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V.";
            // PASTE_POSTED may be waiting unread in the pipe, so retrying could paste twice.
            reject(Object.assign(new Error(errorMsg), { pasteMayHavePosted: useFastPaste }));
          },
          session ? PASTE_READ_BUDGET_MS + FAST_PASTE_TIMEOUT_MS : FAST_PASTE_TIMEOUT_MS
        );
      }, pasteDelay);
    });
  }

  // `PASTE_READ <ms>`: shortly after the read, but no sooner than the plain delay after
  // ⌘V. Nothing read in the budget, or replaced: at once. No verdict: the plain delay.
  // Typed (a Chromium browser): the pasteboard never left the user's clipboard.
  _restoreAfterPasteRead(originalClipboard, { session, expectedText }, verdict) {
    if (verdict === "PASTE_TYPED") return Promise.resolve();
    const readMs = /^PASTE_READ (\d+)$/.exec(verdict ?? "")?.[1];
    let delayMs = RESTORE_DELAYS.darwin;
    if (readMs != null) {
      delayMs = Math.max(RESTORE_DELAYS.darwin_after_read, RESTORE_DELAYS.darwin - Number(readMs));
    } else if (verdict) {
      delayMs = 0;
    }
    debugLogger.debug("Clipboard restore scheduled", { restoreDelayMs: delayMs }, "clipboard");
    return this._restoreClipboardAfterDelay(originalClipboard, {
      delayMs,
      expectedSession: session,
      expectedText,
    });
  }

  async pasteMacOSWithOsascript(originalClipboard, options = {}) {
    if (options.validateTarget) await this._validatePasteTarget(options);
    if (options.isCancelled?.()) throw pasteCancelledError();
    return new Promise((resolve, reject) => {
      const pasteProcess = spawn("osascript", [
        "-e",
        'tell application "System Events" to key code 9 using command down',
      ]);

      let hasTimedOut = false;

      pasteProcess.on("close", (code) => {
        if (hasTimedOut) return;
        clearTimeout(timeoutId);
        pasteProcess.removeAllListeners();

        if (code === 0) {
          this.safeLog("Text pasted successfully via osascript fallback");
          if (originalClipboard != null) {
            resolve({
              restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                delayMs: RESTORE_DELAYS.darwin,
                expectedText: options.expectedClipboardText,
              }),
            });
          } else {
            resolve({ restoreComplete: Promise.resolve() });
          }
        } else {
          this.accessibilityCache = { value: null, expiresAt: 0 };
          const errorMsg = `Paste failed (code ${code}). Text is copied to clipboard - please paste manually with Cmd+V.`;
          reject(new Error(errorMsg));
        }
      });

      pasteProcess.on("error", (error) => {
        if (hasTimedOut) return;
        clearTimeout(timeoutId);
        pasteProcess.removeAllListeners();
        const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
        reject(new Error(errorMsg));
      });

      const timeoutId = setTimeout(() => {
        hasTimedOut = true;
        killProcess(pasteProcess, "SIGKILL");
        pasteProcess.removeAllListeners();
        reject(
          new Error(
            "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V."
          )
        );
      }, 3000);
    });
  }

  _windowsTextLength(options = {}) {
    return typeof options.expectedClipboardText === "string"
      ? options.expectedClipboardText.length
      : 0;
  }

  async _ensureClipboardText(text, { attempts = 8, gapMs = 15 } = {}) {
    for (let i = 0; i < attempts; i++) {
      try {
        if (clipboard.readText() === text) return true;
      } catch {
        // Clipboard can briefly throw while another process owns it.
      }
      if (i + 1 >= attempts) break;
      try {
        clipboard.writeText(text);
      } catch {
        // The next read decides whether the write landed.
      }
      await new Promise((resolve) => setTimeout(resolve, gapMs));
    }
    try {
      return clipboard.readText() === text;
    } catch {
      return false;
    }
  }

  async pasteWindows(originalClipboard, options = {}) {
    const textLength = this._windowsTextLength(options);
    const pasteDelayMs = windowsPasteSettleMs(textLength);
    const restoreDelayMs = windowsRestoreDelayMs(textLength);
    const winOptions = { ...options, pasteDelayMs, restoreDelayMs };

    const fastPastePath = this.resolveWindowsFastPasteBinary();

    if (fastPastePath) {
      return this.pasteWithFastPaste(fastPastePath, originalClipboard, winOptions);
    }

    return this.pasteWithPowerShell(originalClipboard, winOptions);
  }

  async pasteWithFastPaste(fastPastePath, originalClipboard, options = {}) {
    const pasteDelayMs =
      typeof options.pasteDelayMs === "number"
        ? options.pasteDelayMs
        : windowsPasteSettleMs(this._windowsTextLength(options));
    const restoreDelayMs =
      typeof options.restoreDelayMs === "number"
        ? options.restoreDelayMs
        : windowsRestoreDelayMs(this._windowsTextLength(options));

    return new Promise((resolve, reject) => {
      setTimeout(async () => {
        try {
          if (options.validateTarget) await this._validatePasteTarget(options);
          if (options.isCancelled?.()) throw pasteCancelledError();
        } catch (error) {
          return reject(error);
        }
        let hasTimedOut = false;
        const startTime = Date.now();

        // Restore the window captured at record start (#859) so the paste lands
        // where the user was dictating even if focus drifted during
        // transcription. The hex handle comes from --detect-only's TARGET line
        // via selectionManager. An older cached binary ignores the unknown flag
        // and pastes into the current foreground — the pre-fix behavior.
        const args =
          options.targetWindow != null ? ["--restore-window", String(options.targetWindow)] : [];

        this.safeLog("⚡ Windows fast-paste starting", {
          pasteDelayMs,
          restoreDelayMs,
          textLength: this._windowsTextLength(options),
          targetWindow: options.targetWindow,
        });

        const pasteProcess = spawn(fastPastePath, args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });

        let stdoutData = "";
        let stderrData = "";

        pasteProcess.stdout.on("data", (data) => {
          stdoutData += data.toString();
        });

        pasteProcess.stderr.on("data", (data) => {
          stderrData += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);

          const elapsed = Date.now() - startTime;
          const output = stdoutData.trim();

          if (code === 0) {
            this.safeLog("✅ Windows fast-paste success", {
              elapsedMs: elapsed,
              output,
            });
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: restoreDelayMs,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
          } else {
            if (options.isCancelled?.()) return reject(pasteCancelledError());
            this.safeLog(
              `❌ Windows fast-paste failed (code ${code}), falling back to PowerShell`,
              { elapsedMs: elapsed, stderr: stderrData.trim() }
            );
            this.pasteWithPowerShell(originalClipboard, options).then(resolve).catch(reject);
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          if (options.isCancelled?.()) return reject(pasteCancelledError());
          this.safeLog("❌ Windows fast-paste error, falling back to PowerShell", {
            elapsedMs: Date.now() - startTime,
            error: error.message,
          });
          this.pasteWithPowerShell(originalClipboard, options).then(resolve).catch(reject);
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          this.safeLog("⏱️ Windows fast-paste timeout, falling back to PowerShell");
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          if (options.isCancelled?.()) return reject(pasteCancelledError());
          this.pasteWithPowerShell(originalClipboard, options).then(resolve).catch(reject);
        }, 2000);
      }, pasteDelayMs);
    });
  }

  async pasteWithPowerShell(originalClipboard, options = {}) {
    return new Promise((resolve, reject) => {
      const pasteDelay =
        typeof options.pasteDelayMs === "number"
          ? Math.max(options.pasteDelayMs, PASTE_DELAYS.win32_pwsh)
          : PASTE_DELAYS.win32_pwsh;
      const restoreDelay =
        typeof options.restoreDelayMs === "number"
          ? options.restoreDelayMs
          : RESTORE_DELAYS.win32_pwsh;

      setTimeout(async () => {
        try {
          if (options.validateTarget) await this._validatePasteTarget(options);
          if (options.isCancelled?.()) throw pasteCancelledError();
        } catch (error) {
          return reject(error);
        }
        let hasTimedOut = false;
        const startTime = Date.now();

        this.safeLog(`🪟 PowerShell paste starting (delay: ${pasteDelay}ms)`);

        const pasteProcess = spawn(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms');[System.Windows.Forms.SendKeys]::SendWait('^v')",
          ],
          { windowsHide: true, env: windowsPowerShellEnv() }
        );

        let errorOutput = "";

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);

          const elapsed = Date.now() - startTime;

          if (code === 0) {
            this.safeLog(`✅ PowerShell paste success`, {
              elapsedMs: elapsed,
              restoreDelayMs: restoreDelay,
            });
            if (originalClipboard != null) {
              resolve({
                restoreComplete: this._restoreClipboardAfterDelay(originalClipboard, {
                  delayMs: restoreDelay,
                  expectedText: options.expectedClipboardText,
                }),
              });
            } else {
              resolve({ restoreComplete: Promise.resolve() });
            }
          } else {
            this.safeLog(`❌ PowerShell paste failed`, {
              code,
              elapsedMs: elapsed,
              stderr: errorOutput,
            });
            reject(
              new Error(
                `Windows paste failed with code ${code}. Text is copied to clipboard - please paste manually with Ctrl+V.`
              )
            );
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          const elapsed = Date.now() - startTime;
          this.safeLog(`❌ PowerShell paste error`, {
            elapsedMs: elapsed,
            error: error.message,
          });
          reject(
            new Error(
              `Windows paste failed: ${error.message}. Text is copied to clipboard - please paste manually with Ctrl+V.`
            )
          );
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          const elapsed = Date.now() - startTime;
          this.safeLog(`⏱️ PowerShell paste timeout`, { elapsedMs: elapsed });
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          reject(
            new Error(
              "Paste operation timed out. Text is copied to clipboard - please paste manually with Ctrl+V."
            )
          );
        }, 5000);
      }, pasteDelay);
    });
  }

  async pasteLinux(originalClipboard, options = {}) {
    const { isWayland, xwaylandAvailable, isGnome, isKde, isWlroots, isHyprland, isCosmic } =
      getLinuxSessionInfo();
    const webContents = options.webContents;
    const originalPrimary = options.originalPrimary ?? null;
    const expectedText = options.expectedClipboardText;
    const xdotoolExists = this.commandExists("xdotool");
    const wtypeExists = this.commandExists("wtype");
    const ydotoolExists = this.commandExists("ydotool");
    const ydotoolDaemonRunning = ydotoolExists && this._isYdotoolDaemonRunning();
    const linuxFastPaste = this.resolveLinuxFastPasteBinary();

    debugLogger.debug(
      "Linux paste environment",
      {
        isWayland,
        xwaylandAvailable,
        isGnome,
        isKde,
        isWlroots,
        linuxFastPaste: !!linuxFastPaste,
        canAccessUinput: this._canAccessUinput(),
        xdotoolExists,
        wtypeExists,
        ydotoolExists,
        ydotoolDaemonRunning,
        display: process.env.DISPLAY,
        waylandDisplay: process.env.WAYLAND_DISPLAY,
        xdgSessionType: process.env.XDG_SESSION_TYPE,
        xdgCurrentDesktop: process.env.XDG_CURRENT_DESKTOP,
      },
      "clipboard"
    );

    const restoreClipboard = () => {
      const delay = isKde && isWayland ? RESTORE_DELAYS.linux_kde_wayland : RESTORE_DELAYS.linux;
      if (originalClipboard != null) {
        return this._restoreClipboardAfterDelay(originalClipboard, {
          delayMs: delay,
          expectedText,
          restore: () => {
            if (isWayland && originalClipboard.type === "text") {
              this._writeClipboardWayland(originalClipboard.data, webContents);
            } else {
              this._restoreClipboard(originalClipboard);
            }
            if (originalPrimary != null) {
              this._writePrimarySelection(originalPrimary);
            }
          },
        });
      }
      if (originalPrimary != null) {
        return this._restoreClipboardAfterDelay(
          { type: "text", data: "" },
          {
            delayMs: delay,
            expectedText,
            restore: () => this._writePrimarySelection(originalPrimary),
          }
        );
      }
      return Promise.resolve();
    };

    // X11 needs the target before dispatch; Wayland probes only for an X11 fallback.
    // COSMIC's XWayland keeps naming the last X11 window while a native Wayland
    // window has focus, so xdotool would name the wrong target even as a fallback.
    const xdotoolSeesTarget = xdotoolExists && !(isWayland && (!xwaylandAvailable || isCosmic));
    const preDetectTargetWindow = () => {
      if (!xdotoolSeesTarget) return null;
      try {
        const result = spawnSync("xdotool", ["getactivewindow"]);
        return result.status === 0 ? result.stdout.toString().trim() || null : null;
      } catch {
        return null;
      }
    };

    const preDetectWindowClass = (windowId) => {
      if (!xdotoolSeesTarget) return null;
      try {
        const args = windowId
          ? ["getwindowclassname", windowId]
          : ["getactivewindow", "getwindowclassname"];
        const result = spawnSync("xdotool", args);
        return result.status === 0 ? result.stdout.toString().toLowerCase().trim() || null : null;
      } catch {
        return null;
      }
    };

    // Some terminals (notably Konsole on X11) intermittently report no WM_CLASS via
    // xdotool, leaving WM_CLASS detection blind. Fall back to the owning process
    // name from /proc/<pid>/comm so terminal-aware paste keys still get chosen.
    const preDetectWindowPid = (windowId) => {
      if (!xdotoolSeesTarget) return null;
      try {
        const args = windowId ? ["getwindowpid", windowId] : ["getactivewindow", "getwindowpid"];
        const result = spawnSync("xdotool", args, { timeout: 1000 });
        if (result.status !== 0) return null;
        const pid = parseInt(result.stdout.toString().trim(), 10);
        return Number.isFinite(pid) && pid > 0 ? pid : null;
      } catch {
        return null;
      }
    };

    const preDetectWindowComm = (pid) => {
      if (!pid) return null;
      try {
        return fs.readFileSync(`/proc/${pid}/comm`, "utf8").toLowerCase().trim() || null;
      } catch {
        return null;
      }
    };

    // Electron apps bundle their runtime next to the executable (resources/app.asar
    // or resources/app). Resolving the window PID to its exe via /proc spots them
    // independent of window class, so this works on KDE and X11, not just on the
    // blind-Wayland case where no class is reported at all.
    const preDetectIsElectron = (pid) => {
      if (!pid) return false;
      try {
        const dir = path.dirname(fs.readlinkSync(`/proc/${pid}/exe`));
        return (
          fs.existsSync(path.join(dir, "resources", "app.asar")) ||
          fs.existsSync(path.join(dir, "resources", "app"))
        );
      } catch {
        return false;
      }
    };

    // Every tool below injects a chord, so wait here once for held modifiers. The
    // text is already on the clipboard; returning before a restore is scheduled
    // keeps it there for a manual paste. The wait comes before target detection:
    // focus can move while a key is held, and the chord must suit the window the
    // paste will actually reach.
    const modifiers = await this._awaitModifierRelease();
    if (options.isCancelled?.()) throw pasteCancelledError();
    if (modifiers.state === "held") {
      this.safeLog("⌨️ Modifier keys still held, leaving the text on the clipboard");
      return { pasted: false, reason: "modifiers-held", restoreComplete: Promise.resolve() };
    }

    const forceCtrlV = options.forceCtrlV === true;
    // A guarded paste must use the focus the final probe approved. Restoring
    // a window detected before that probe could redirect it after focus moved.
    // An explicit target window (annotate delivery) is used as given.
    const explicitTargetWindow = options.targetWindow ? String(options.targetWindow) : null;
    const targetWindowId =
      explicitTargetWindow ??
      (isWayland || options.validateTarget ? null : preDetectTargetWindow());
    let detectedWindowClass = isWayland ? null : preDetectWindowClass(targetWindowId);
    let detectedWindowPid = isWayland ? null : preDetectWindowPid(targetWindowId);

    if (!detectedWindowClass && isKde) {
      const kdeWindow = Object.hasOwn(this, "_detectKdeWindowClass")
        ? { windowClass: this._detectKdeWindowClass(), pid: null }
        : this._detectKdeWindowInfo();
      detectedWindowClass = kdeWindow?.windowClass || null;
      detectedWindowPid = kdeWindow?.pid || null;
      if (detectedWindowClass) {
        debugLogger.debug("KDE window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    if (!detectedWindowClass && isHyprland) {
      const hyprlandWindow = Object.hasOwn(this, "_detectHyprlandWindowClass")
        ? { windowClass: this._detectHyprlandWindowClass(), pid: null }
        : this._detectHyprlandWindowInfo();
      detectedWindowClass = hyprlandWindow?.windowClass || null;
      detectedWindowPid = hyprlandWindow?.pid || null;
      if (detectedWindowClass) {
        debugLogger.debug("Hyprland window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    if (!detectedWindowClass && isCosmic) {
      detectedWindowClass = await getCosmicActiveAppId();
      if (options.isCancelled?.()) throw pasteCancelledError();
      if (detectedWindowClass) {
        debugLogger.debug("COSMIC window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    const classifyPasteTarget = (windowClass, pid) => {
      const windowComm = preDetectWindowComm(pid);
      const windowSignals = [windowClass, windowComm].filter(Boolean);
      const isElectron = preDetectIsElectron(pid);
      if (isElectron) {
        this.safeLog("🪟 Electron window detected, using Shift+Insert paste", { pid, windowClass });
      }
      const isVSCode = windowSignals.some((signal) =>
        LINUX_VSCODE_CLASSES.has(signal.trim().toLowerCase())
      );
      const isKonsole = windowSignals.some((signal) => signal.includes("konsole"));
      const isTerminalTarget =
        !forceCtrlV && windowSignals.some((signal) => this.isLinuxTerminalWindowClass(signal));

      // Shift+Insert avoids TUI agents' image-paste shortcut and Konsole's Ctrl+Shift+V
      // focus quirk. It also covers unclassified Wayland targets; COSMIC reports app
      // identity but no PID, so there only a known terminal leaves Shift+Insert.
      // An image paste (forceCtrlV) always sends Ctrl+V: Shift+Insert reads the
      // text-only PRIMARY selection.
      const useShiftInsert =
        !forceCtrlV &&
        (windowSignals.some(isOmarchyTerminalSignature) ||
          isKonsole ||
          isElectron ||
          isVSCode ||
          (isWayland && (windowSignals.length === 0 || (isCosmic && !isTerminalTarget))));
      return { windowComm, windowSignals, isKonsole, isTerminalTarget, useShiftInsert };
    };
    const pasteTarget = classifyPasteTarget(detectedWindowClass, detectedWindowPid);
    const { windowComm, windowSignals, isKonsole, isTerminalTarget, useShiftInsert } = pasteTarget;
    const signalsMatch = (needle) => windowSignals.some((signal) => signal.includes(needle));
    const hyprlandShortcut = useShiftInsert
      ? { modifiers: "SHIFT", key: "Insert" }
      : isTerminalTarget
        ? { modifiers: "CTRL SHIFT", key: "V" }
        : { modifiers: "CTRL", key: "V" };
    const wtypeArgs = useShiftInsert
      ? ["-M", "shift", "-k", "Insert", "-m", "shift"]
      : isTerminalTarget
        ? ["-M", "ctrl", "-M", "shift", "-k", "v", "-m", "shift", "-m", "ctrl"]
        : ["-M", "ctrl", "-k", "v", "-m", "ctrl"];

    // ydotool 0.1.x (Ubuntu 24.04) uses key names; 1.0.x uses raw keycodes.
    // Wayland's physical fallback is always Shift+Insert to avoid KEY_V's layout-sensitive position.
    const buildYdotoolArgs = () => {
      const legacyYdotool = this._isYdotoolLegacy();
      if (!forceCtrlV && (isWayland || useShiftInsert)) {
        return legacyYdotool ? ["key", "shift+Insert"] : ["key", "42:1", "110:1", "110:0", "42:0"];
      }
      if (!forceCtrlV && isTerminalTarget) {
        return legacyYdotool
          ? ["key", "ctrl+shift+v"]
          : ["key", "29:1", "42:1", "47:1", "47:0", "42:0", "29:0"];
      }
      return legacyYdotool ? ["key", "ctrl+v"] : ["key", "29:1", "47:1", "47:0", "29:0"];
    };
    let ydotoolAttempted = false;

    // Konsole on X11 silently drops simulated Ctrl+Shift+V via XTest (a long-standing
    // focus/grab quirk), and the native fast-paste binary uses XTest. Route Konsole+X11
    // through the xdotool fallback instead, which sends shift+Insert with
    // windowactivate --sync and reliably reaches the target window.
    const skipFastPasteForKonsole = isKonsole && !isWayland;

    const appendModeFlag = (args, target = pasteTarget) => {
      if (target.useShiftInsert) args.push("--shift-insert");
      else if (target.isTerminalTarget) args.push("--terminal");
    };

    let xwaylandTarget;
    const getXwaylandTarget = () =>
      (xwaylandTarget ??= (() => {
        // Only an unguarded fallback can target a specific XWayland window. Choose the
        // shortcut for that window rather than reusing another window's compositor metadata.
        const windowId = options.validateTarget ? null : preDetectTargetWindow();
        if (!windowId) return { windowId, target: pasteTarget };
        const target = classifyPasteTarget(
          preDetectWindowClass(windowId),
          preDetectWindowPid(windowId)
        );
        return { windowId, target: target.windowSignals.length ? target : pasteTarget };
      })());

    // cosmic-comp ignores modifier state over zwp_virtual_keyboard_v1 (pop-os/cosmic-comp#2945),
    // causing wtype to type a bare "v" and exit 0, so restrict wtype to wlroots compositors
    // and let COSMIC terminals fall through to uinput Shift+Insert (#2987).
    if (isWayland && wtypeExists && isWlroots) {
      try {
        await this._runLinuxPasteCommand("wtype", wtypeArgs, "wtype", options);
        this.safeLog("✅ Paste successful using wtype");
        return { method: "wtype", restoreComplete: restoreClipboard() };
      } catch (error) {
        if (error?.code === "PASTE_TARGET_CHANGED") throw error;
        if (error?.code === "PASTE_CANCELLED" || options.isCancelled?.())
          throw pasteCancelledError();
        debugLogger.warn(
          "wtype paste failed, falling back",
          { error: error?.message },
          "clipboard"
        );
      }
    }

    // sendshortcut resolves keys through the compositor's keymap, so it is
    // layout-independent — but it has a known stuck-modifier bug (synthetic
    // modifiers stay latched in XKB: hyprwm/Hyprland#14099, unresolved as of
    // 0.56). wtype above is equally layout-independent and unaffected, so
    // sendshortcut is only the zero-dependency fallback. The explicit
    // "activewindow" target is the community-reported mitigation for #14099.
    if (isWayland && isHyprland && this.commandExists("hyprctl")) {
      const currentDispatcher = `hl.dsp.send_shortcut({ mods = "${hyprlandShortcut.modifiers}", key = "${hyprlandShortcut.key}", window = "activewindow" })`;
      const legacyDispatcher = `${hyprlandShortcut.modifiers}, ${hyprlandShortcut.key}, activewindow`;
      const dispatchers = [
        { args: ["dispatch", currentDispatcher], label: "hyprctl send_shortcut" },
        {
          args: ["dispatch", "sendshortcut", legacyDispatcher],
          label: "hyprctl legacy sendshortcut",
        },
      ];
      let lastDispatcherError;

      for (const dispatcher of dispatchers) {
        try {
          await this._runLinuxPasteCommand("hyprctl", dispatcher.args, dispatcher.label, {
            ...options,
            expectedOutput: "ok",
          });
          this.safeLog("✅ Paste shortcut dispatched by Hyprland", {
            dispatcher: dispatcher.label,
            shortcut: dispatcher.args.at(-1),
          });
          return { method: "hyprland-sendshortcut", restoreComplete: restoreClipboard() };
        } catch (error) {
          if (error?.code === "PASTE_TARGET_CHANGED") throw error;
          if (error?.code === "PASTE_CANCELLED" || options.isCancelled?.())
            throw pasteCancelledError();
          lastDispatcherError = error;
          debugLogger.debug(
            "Hyprland dispatcher failed",
            { dispatcher: dispatcher.label, error: error?.message },
            "clipboard"
          );
        }
      }

      debugLogger.warn(
        "Hyprland symbolic paste failed, falling back",
        { error: lastDispatcherError?.message },
        "clipboard"
      );
    }

    if (linuxFastPaste && !skipFastPasteForKonsole) {
      const spawnFastPaste = (args, label) =>
        this._runLinuxPasteCommand(linuxFastPaste, args, `linux-fast-paste ${label}`, options);

      if (isWayland) {
        const tryUinputPaste = async () => {
          if (this.uinputTimedOut) {
            throw new Error("uinput timed out earlier this session, skipping");
          }
          // Setup may have changed permissions since the cached diagnostics probe.
          if (!this._canAccessUinput({ refresh: true })) {
            throw new Error("/dev/uinput is not writable, skipping uinput");
          }
          const args = forceCtrlV
            ? ["--uinput"]
            : ["--uinput", isCosmic && signalsMatch("warp") ? "--terminal" : "--shift-insert"];
          try {
            await spawnFastPaste(args, "uinput");
          } catch (error) {
            if (error?.code === "PASTE_TARGET_CHANGED") throw error;
            if (error?.code === "PASTE_CANCELLED" || options.isCancelled?.())
              throw pasteCancelledError();
            // A timeout means uinput hangs in this environment (unlike a fast
            // error, which can be transient) — don't re-pay 2s on every paste.
            if (error?.message?.endsWith(" timed out")) {
              this.uinputTimedOut = true;
            }
            throw error;
          }
          this.safeLog("✅ Paste injection dispatched using native linux-fast-paste (uinput)");
          debugLogger.info(
            "Paste injection dispatched",
            { tool: "linux-fast-paste", method: "uinput", detectedWindowClass },
            "clipboard"
          );
          return { restoreComplete: restoreClipboard() };
        };

        const tryPortalPaste = async () => {
          try {
            await this._runPortalPaste(linuxFastPaste, {
              isCancelled: options.isCancelled,
              signal: options.signal,
              validateTarget: options.validateTarget,
              // KWin resolves portal keysyms in the active layout only: on a
              // non-Latin layout there is no XK_v, so Ctrl+V arrives as Ctrl alone
              // while the helper still exits 0 (#2055). Insert is in every layout,
              // but Warp binds paste to Ctrl+Shift+V only.
              shiftInsert: !forceCtrlV && (useShiftInsert || (isKde && !signalsMatch("warp"))),
              terminal: !forceCtrlV && isTerminalTarget,
            });
            this.safeLog("✅ Paste successful using linux-fast-paste --portal (RemoteDesktop)");
            return { restoreComplete: restoreClipboard() };
          } catch (portalError) {
            if (portalError?.code === "PASTE_TARGET_CHANGED") throw portalError;
            if (portalError?.code === "PASTE_CANCELLED" || options.isCancelled?.())
              throw pasteCancelledError();
            if (portalError?.message === "portal-cancellation-unavailable") return false;
            if (portalError?.message === "portal-denied") {
              this.portalDenied = true;
            } else if (
              portalError?.message === "portal support not compiled in" ||
              portalError?.message === "portal symbolic keyboard input unavailable"
            ) {
              this.portalUnavailable = true;
            } else {
              // Timeout or service error: the session stays broken until app
              // restart, so skip the portal from now on (#1614).
              this.portalFailed = true;
            }
            debugLogger.warn(
              "linux-fast-paste --portal failed, falling back",
              { error: portalError?.message },
              "clipboard"
            );
            return false;
          }
        };

        // KDE with XWayland: portal first because clipboard and input are both
        // on X11; uinput causes clipboard desync (X11 clipboard vs Wayland input).
        if (isKde && !this.portalDenied && !this.portalUnavailable && !this.portalFailed) {
          const portalPaste = await tryPortalPaste();
          if (portalPaste) return { method: "portal", ...portalPaste };
        }

        // GNOME: only lead with the portal when a saved token lets it run
        // silently — a tokenless portal can stall 10s+ on a permission dialog
        // (issue #494), so first-time pastes try uinput and only fall back to
        // the portal (and its dialog) when uinput is unavailable.
        const shouldPreferGnomePortal =
          isGnome &&
          !this.portalDenied &&
          !this.portalUnavailable &&
          !this.portalFailed &&
          !this.portalTokenPasteFailed &&
          !!this._readPortalToken();
        if (shouldPreferGnomePortal) {
          const portalPaste = await tryPortalPaste();
          if (portalPaste) return { method: "portal", ...portalPaste };
          this.portalTokenPasteFailed = true;
        }

        // GNOME/KDE: a running ydotoold already owns a persistent uinput device, so
        // paste through it instead of the throwaway device the binary creates per
        // paste. On GNOME, Mutter can take 150–500 ms to pick up a hotplugged device, but the
        // binary destroys its device ~100 ms after creation and exits 0 regardless,
        // so the keystrokes are dropped and the fallbacks never run (#956).
        if ((isGnome || isKde) && ydotoolDaemonRunning) {
          ydotoolAttempted = true;
          try {
            await this._runLinuxPasteCommand("ydotool", buildYdotoolArgs(), "ydotool", options);
            this.safeLog("✅ Paste successful using ydotool");
            debugLogger.info("Paste successful", { tool: "ydotool" }, "clipboard");
            return { method: "ydotool", restoreComplete: restoreClipboard() };
          } catch (error) {
            if (error?.code === "PASTE_TARGET_CHANGED") throw error;
            if (error?.code === "PASTE_CANCELLED" || options.isCancelled?.())
              throw pasteCancelledError();
            debugLogger.warn(
              "ydotool paste failed, trying uinput",
              { error: error?.message },
              "clipboard"
            );
          }
        }

        try {
          const uinputPaste = await tryUinputPaste();
          return { method: "uinput", ...uinputPaste };
        } catch (uinputError) {
          if (uinputError?.code === "PASTE_TARGET_CHANGED") throw uinputError;
          if (uinputError?.code === "PASTE_CANCELLED" || options.isCancelled?.())
            throw pasteCancelledError();
          debugLogger.warn("uinput paste failed", { error: uinputError?.message }, "clipboard");
        }

        if (
          isGnome &&
          !shouldPreferGnomePortal &&
          !this.portalDenied &&
          !this.portalUnavailable &&
          !this.portalFailed
        ) {
          const portalPaste = await tryPortalPaste();
          if (portalPaste) return { method: "portal", ...portalPaste };
        }

        // XTest/XWayland fallback: works for XWayland apps on any Wayland compositor
        if (xwaylandAvailable && !this.xtestTimedOut) {
          const { windowId, target } = getXwaylandTarget();
          const xtestArgs = [];
          if (windowId) xtestArgs.push("--window", windowId);
          appendModeFlag(xtestArgs, target);

          try {
            await spawnFastPaste(xtestArgs, "XTest/XWayland fallback");
            this.safeLog("✅ Paste successful using native linux-fast-paste (XTest/XWayland)");
            debugLogger.info(
              "Paste successful",
              { tool: "linux-fast-paste", method: "xtest-xwayland" },
              "clipboard"
            );
            return {
              method: "xtest-xwayland",
              restoreComplete: restoreClipboard(),
            };
          } catch (xtestError) {
            if (xtestError?.code === "PASTE_TARGET_CHANGED") throw xtestError;
            if (xtestError?.code === "PASTE_CANCELLED" || options.isCancelled?.())
              throw pasteCancelledError();
            if (xtestError?.message?.endsWith(" timed out")) {
              this.xtestTimedOut = true;
            }
            debugLogger.warn(
              "XTest/XWayland fallback also failed",
              { error: xtestError?.message },
              "clipboard"
            );
          }
        }

        this.safeLog("⚠️ Native linux-fast-paste failed, falling back to system tools");
      } else {
        const xtestArgs = [];
        if (targetWindowId) xtestArgs.push("--window", targetWindowId);
        appendModeFlag(xtestArgs);

        try {
          await spawnFastPaste(xtestArgs, "XTest");
          this.safeLog("✅ Paste successful using native linux-fast-paste (XTest)");
          debugLogger.info(
            "Paste successful",
            { tool: "linux-fast-paste", method: "xtest" },
            "clipboard"
          );
          return {
            method: "xtest",
            restoreComplete: restoreClipboard(),
          };
        } catch (error) {
          if (error?.code === "PASTE_TARGET_CHANGED") throw error;
          if (error?.code === "PASTE_CANCELLED" || options.isCancelled?.())
            throw pasteCancelledError();
          this.safeLog(
            `⚠️ Native linux-fast-paste failed: ${error?.message || error}, falling back to system tools`
          );
          debugLogger.warn(
            "Native linux-fast-paste failed, falling back",
            { error: error?.message },
            "clipboard"
          );
        }
      }
    }

    if (isTerminalTarget) {
      this.safeLog(`🖥️ Terminal detected: ${windowSignals.join(" | ")}`);
    }
    const pasteKeysFor = (target) =>
      target.useShiftInsert ? "shift+Insert" : target.isTerminalTarget ? "ctrl+shift+v" : "ctrl+v";

    const canUseYdotool = ydotoolDaemonRunning;
    const canUseXdotool = isWayland ? xwaylandAvailable && xdotoolExists : xdotoolExists;

    const xdotoolEntry = canUseXdotool ? [{ cmd: "xdotool" }] : [];
    const ydotoolEntry =
      canUseYdotool && !ydotoolAttempted ? [{ cmd: "ydotool", args: buildYdotoolArgs() }] : [];

    // Compositor-aware priority ordering. X11 and wlroots (where wtype already
    // ran): xdotool first — native on X11, no daemon needed. GNOME, KDE, or
    // unknown Wayland: ydotool (uinput) first because it reaches every window,
    // while xdotool exits 0 even when the focused window is native Wayland and
    // never receives the keystroke; its Wayland args are layout-safe Shift+Insert.
    const candidates =
      !isWayland || isWlroots
        ? [...xdotoolEntry, ...ydotoolEntry]
        : [...ydotoolEntry, ...xdotoolEntry];

    const available = candidates.filter((c) => this.commandExists(c.cmd));

    debugLogger.debug(
      "Available paste tools",
      {
        candidateTools: candidates.map((c) => c.cmd),
        availableTools: available.map((c) => c.cmd),
        targetWindowId,
        detectedWindowClass,
        detectedWindowComm: windowComm,
        inTerminal: isTerminalTarget,
        useShiftInsert,
      },
      "clipboard"
    );

    const pasteWith = (tool) =>
      new Promise((resolve, reject) => {
        const delay = isWayland ? 0 : PASTE_DELAYS.linux;

        setTimeout(async () => {
          try {
            if (options.validateTarget) await this._validatePasteTarget(options);
            if (options.isCancelled?.()) throw pasteCancelledError();
          } catch (error) {
            return reject(error);
          }
          debugLogger.debug(
            "Attempting paste",
            {
              cmd: tool.cmd,
              args: tool.args,
              delay,
              isWayland,
            },
            "clipboard"
          );

          const proc = spawn(tool.cmd, tool.args);
          let stderr = "";
          let stdout = "";

          if (tool.input !== undefined) {
            proc.stdin?.on("error", () => {});
            proc.stdin?.end(tool.input);
          }

          proc.stderr?.on("data", (data) => {
            stderr += data.toString();
          });

          proc.stdout?.on("data", (data) => {
            stdout += data.toString();
          });

          let timedOut = false;
          const timeoutId = setTimeout(() => {
            timedOut = true;
            killProcess(proc, "SIGKILL");
            debugLogger.warn(
              "Paste tool timed out",
              {
                cmd: tool.cmd,
                timeoutMs: 2000,
              },
              "clipboard"
            );
          }, 2000);

          proc.on("close", (code) => {
            if (timedOut) return reject(new Error(`Paste with ${tool.cmd} timed out`));
            clearTimeout(timeoutId);

            if (code === 0) {
              debugLogger.debug("Paste successful", { cmd: tool.cmd }, "clipboard");
              resolve({ restoreComplete: restoreClipboard() });
            } else {
              debugLogger.error(
                "Paste command failed",
                {
                  cmd: tool.cmd,
                  args: tool.args,
                  exitCode: code,
                  stderr: stderr.trim(),
                  stdout: stdout.trim(),
                },
                "clipboard"
              );
              reject(
                new Error(
                  `${tool.cmd} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
                )
              );
            }
          });

          proc.on("error", (error) => {
            if (timedOut) return;
            clearTimeout(timeoutId);
            debugLogger.error(
              "Paste command spawn error",
              {
                cmd: tool.cmd,
                error: error.message,
                code: error.code,
              },
              "clipboard"
            );
            reject(error);
          });
        }, delay);
      });

    const failedAttempts = [];
    for (const tool of available) {
      try {
        if (tool.cmd === "xdotool") {
          const { windowId, target } = isWayland
            ? getXwaylandTarget()
            : { windowId: targetWindowId, target: pasteTarget };
          const pasteKeys = pasteKeysFor(target);
          tool.args = windowId
            ? ["windowactivate", "--sync", windowId, "key", pasteKeys]
            : ["key", pasteKeys];
        }
        const pasteResult = await pasteWith(tool);
        this.safeLog(`✅ Paste successful using ${tool.cmd}`);
        debugLogger.info("Paste successful", { tool: tool.cmd }, "clipboard");
        return { method: tool.cmd, ...pasteResult };
      } catch (error) {
        if (error?.code === "PASTE_TARGET_CHANGED") throw error;
        if (error?.code === "PASTE_CANCELLED" || options.isCancelled?.())
          throw pasteCancelledError();
        const failureInfo = {
          tool: tool.cmd,
          args: tool.args,
          error: error?.message || String(error),
        };
        failedAttempts.push(failureInfo);
        this.safeLog(`⚠️ Paste with ${tool.cmd} failed:`, error?.message || error);
        debugLogger.warn("Paste tool failed, trying next", failureInfo, "clipboard");
      }
    }

    debugLogger.error("All paste tools failed", { failedAttempts }, "clipboard");

    // xdotool type fallback for terminals where Ctrl+Shift+V simulation fails
    if (isTerminalTarget && xdotoolExists && !isWayland) {
      debugLogger.debug(
        "Trying xdotool type fallback for terminal",
        {
          textLength: clipboard.readText().length,
          targetWindowId,
        },
        "clipboard"
      );
      this.safeLog("🔄 Trying xdotool type fallback for terminal...");
      // On stdin, not in the arguments, which every account can read in /proc/<pid>/cmdline.
      const textToType = clipboard.readText();
      const typeArgs = targetWindowId
        ? ["windowactivate", "--sync", targetWindowId, "type", "--clearmodifiers", "--file", "-"]
        : ["type", "--clearmodifiers", "--file", "-"];

      try {
        const pasteResult = await pasteWith({ cmd: "xdotool", args: typeArgs, input: textToType });
        this.safeLog("✅ Paste successful using xdotool type fallback");
        debugLogger.info("Terminal paste successful via xdotool type", {}, "clipboard");
        return { method: "xdotool-type", ...pasteResult };
      } catch (error) {
        if (error?.code === "PASTE_TARGET_CHANGED") throw error;
        if (error?.code === "PASTE_CANCELLED" || options.isCancelled?.())
          throw pasteCancelledError();
        const fallbackFailure = {
          tool: "xdotool type",
          args: typeArgs,
          error: error?.message || String(error),
        };
        failedAttempts.push(fallbackFailure);
        this.safeLog(`⚠️ xdotool type fallback failed:`, error?.message || error);
        debugLogger.warn("xdotool type fallback failed", fallbackFailure, "clipboard");
      }
    }

    const failureSummary =
      failedAttempts.length > 0
        ? `\n\nAttempted tools: ${failedAttempts.map((f) => `${f.tool} (${f.error})`).join(", ")}`
        : "";

    let errorMsg;
    if (isWayland) {
      if (isGnome || isKde) {
        if (!xwaylandAvailable && !ydotoolDaemonRunning) {
          errorMsg =
            "Clipboard copied, but automatic pasting on Wayland requires xdotool (with XWayland) or ydotool (with ydotoold daemon running). Please paste manually with Ctrl+V.";
        } else if (!xdotoolExists && !ydotoolDaemonRunning) {
          errorMsg =
            "Clipboard copied, but automatic pasting requires xdotool (recommended) or ydotool. Please install xdotool or paste manually with Ctrl+V.";
        } else {
          errorMsg =
            "Clipboard copied, but paste simulation failed. Please paste manually with Ctrl+V.";
        }
      } else if (isWlroots) {
        if (!wtypeExists && !xdotoolExists && !ydotoolDaemonRunning) {
          errorMsg =
            "Clipboard copied, but automatic pasting requires wtype (recommended for your compositor) or xdotool. Please install one or paste manually with Ctrl+V.";
        } else {
          errorMsg =
            "Clipboard copied, but paste simulation failed. Please paste manually with Ctrl+V.";
        }
      } else {
        errorMsg =
          "Clipboard copied, but paste simulation failed on Wayland. Please install xdotool or paste manually with Ctrl+V.";
      }
    } else {
      errorMsg =
        "Clipboard copied, but paste simulation failed on X11. Please install xdotool or paste manually with Ctrl+V.";
    }

    if (ydotoolExists && !ydotoolDaemonRunning) {
      errorMsg +=
        "\n\nNote: ydotool is installed but the ydotoold daemon is not running. Start it with: systemctl --user enable --now ydotoold";
    }

    const err = new Error(errorMsg + failureSummary);
    err.code = "PASTE_SIMULATION_FAILED";
    err.failedAttempts = failedAttempts;
    debugLogger.error(
      "Throwing paste simulation failed error",
      {
        errorMsg,
        failedAttempts,
        isWayland,
        isGnome,
        isKde,
        isWlroots,
      },
      "clipboard"
    );
    throw err;
  }

  _getAuthorizedTargetsPath() {
    if (process.platform !== "darwin" || !usesAppControlPicker()) return null;
    if (typeof app?.getPath !== "function") return null;
    try {
      const userData = app.getPath("userData");
      return userData ? path.join(userData, AUTHORIZED_TARGETS_FILE) : null;
    } catch {
      return null;
    }
  }

  _ensureAuthorizedTargetsLoaded() {
    if (this._authorizedTargetsLoaded) return;
    this._authorizedTargetsLoaded = true;
    const filePath = this._getAuthorizedTargetsPath();
    if (!filePath) return;
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const entry of parsed) {
        if (typeof entry !== "string") continue;
        const bundleId = entry.trim();
        if (!bundleId) continue;
        this.authorizedTargetBundleIds.add(bundleId);
        if (this.authorizedTargetBundleIds.size >= MAX_AUTHORIZED_TARGET_BUNDLES) break;
      }
    } catch {
      // Missing or unreadable cache is harmless; live TCC checks rebuild it.
    }
  }

  _persistAuthorizedTargets() {
    const filePath = this._getAuthorizedTargetsPath();
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify([...this.authorizedTargetBundleIds]));
    } catch {
      // Non-fatal: in-memory targets still work for the current session.
    }
  }

  _hasScopedAppControlGrant() {
    this._ensureAuthorizedTargetsLoaded();
    return (
      this.appControlScope === "per-app" ||
      (this.appControlScope === null && this.authorizedTargetBundleIds.size > 0)
    );
  }

  _recordAuthorizedTarget(rawBundleId, { persist = true } = {}) {
    if (typeof rawBundleId !== "string") return false;
    const bundleId = rawBundleId.trim();
    if (!bundleId) return false;
    this._ensureAuthorizedTargetsLoaded();
    const isNew = !this.authorizedTargetBundleIds.has(bundleId);
    if (isNew && this.authorizedTargetBundleIds.size >= MAX_AUTHORIZED_TARGET_BUNDLES) {
      const oldest = this.authorizedTargetBundleIds.values().next().value;
      if (oldest !== undefined) this.authorizedTargetBundleIds.delete(oldest);
    }
    this.authorizedTargetBundleIds.add(bundleId);
    this.postEventAccess = true;
    if (this.appControlScope !== "global") {
      this.appControlScope = "per-app";
    }
    if (this.accessibilityCache.value === false) {
      this.accessibilityCache = { value: null, expiresAt: 0 };
    }
    if (isNew && persist) {
      this._persistAuthorizedTargets();
    }
    return isNew;
  }

  _removeAuthorizedTarget(rawBundleId) {
    if (typeof rawBundleId !== "string") return;
    const bundleId = rawBundleId.trim();
    if (!bundleId) return;
    this._ensureAuthorizedTargetsLoaded();
    if (!this.authorizedTargetBundleIds.delete(bundleId)) return;
    this._persistAuthorizedTargets();
    if (this.authorizedTargetBundleIds.size === 0 && this.appControlScope === "per-app") {
      this.appControlScope = "none";
      this.postEventAccess = false;
    }
  }

  requestPostEventAccess() {
    return queryPostEventAccess(true);
  }

  async _queryAppControl(targetBundleIds) {
    if (typeof queryAppControlAccess === "function") {
      return queryAppControlAccess({
        request: false,
        targetBundleIds,
      });
    }
    const allowed = await queryPostEventAccess(false);
    if (allowed === null) return null;
    return { scope: allowed ? "global" : "none", authorizedBundleIds: [] };
  }

  async hasPostEventAccess() {
    this._ensureAuthorizedTargetsLoaded();
    const queriedTargets = [...this.authorizedTargetBundleIds];
    let access = await this._queryAppControl(queriedTargets);
    // The first spawn after launch is the slow one and has no earlier verdict
    // to fall back on, so it gets a second try before reading as "not granted".
    if (access === null && this.postEventAccess === null) {
      access = await this._queryAppControl(queriedTargets);
    }
    // A helper that could not answer keeps the last known verdict, so a slow
    // spawn does not turn a granted paste into a clipboard-only one.
    if (access !== null) {
      let targetsChanged = false;
      this.appControlScope = access.scope;
      this.postEventAccess = access.scope !== "none";
      if (access.scope === "none") {
        for (const id of queriedTargets) {
          if (this.authorizedTargetBundleIds.delete(id)) targetsChanged = true;
        }
      } else if (access.scope === "per-app") {
        const confirmed = new Set(
          Array.isArray(access.authorizedBundleIds) ? access.authorizedBundleIds : []
        );
        for (const id of queriedTargets) {
          if (!confirmed.has(id) && this.authorizedTargetBundleIds.delete(id)) {
            targetsChanged = true;
          }
        }
        for (const bundleId of confirmed) {
          if (this._recordAuthorizedTarget(bundleId, { persist: false })) {
            targetsChanged = true;
          }
        }
      }
      if (this.postEventAccess && this.accessibilityCache.value === false) {
        this.accessibilityCache = { value: null, expiresAt: 0 };
      }
      if (targetsChanged) {
        this._persistAuthorizedTargets();
      }
    }
    return this.postEventAccess === true;
  }

  // System Events keystrokes need assistive access; on macOS 27.3 a grant made
  // through the app picker covers input posting only.
  canPasteWithOsascript() {
    return !usesAppControlPicker() || systemPreferences.isTrustedAccessibilityClient(false);
  }

  async checkAccessibilityPermissions(silent = false) {
    if (process.platform !== "darwin") return true;

    if (!silent) {
      const now = Date.now();
      if (now < this.accessibilityCache.expiresAt && this.accessibilityCache.value !== null) {
        return this.accessibilityCache.value;
      }
    }

    const allowed =
      systemPreferences.isTrustedAccessibilityClient(false) ||
      (usesAppControlPicker() && (await this.hasPostEventAccess()));

    if (!silent) {
      this.accessibilityCache = {
        value: allowed,
        expiresAt: Date.now() + ACCESSIBILITY_CHECK_TTL_MS,
      };

      if (!allowed) {
        this.showAccessibilityDialog("not allowed assistive access");
      }
    }

    return allowed;
  }

  showAccessibilityDialog(testError) {
    const isStuckPermission =
      testError.includes("not allowed assistive access") ||
      testError.includes("(-1719)") ||
      testError.includes("(-25006)");

    let dialogMessage;
    if (usesAppControlPicker()) {
      dialogMessage = `To enable automatic pasting, select OpenWhispr in Privacy & Security → System & App Protection Override. Without permission, you can paste the copied text with Command-V.

Would you like to open System Settings now?`;
    } else if (isStuckPermission) {
      dialogMessage = `🔒 OpenWhispr needs Accessibility permissions, but it looks like you may have OLD PERMISSIONS from a previous version.

❗ COMMON ISSUE: If you've rebuilt/reinstalled OpenWhispr, the old permissions may be "stuck" and preventing new ones.

🔧 To fix this:
1. Open System Settings → Privacy & Security → Accessibility
2. Look for ANY old "OpenWhispr" entries and REMOVE them (click the - button)
3. Also remove any entries that say "Electron" or have unclear names
4. Click the + button and manually add the NEW OpenWhispr app
5. Make sure the checkbox is enabled
6. Restart OpenWhispr

⚠️ This is especially common during development when rebuilding the app.

📝 Without this permission, text will only copy to clipboard (no automatic pasting).

Would you like to open System Settings now?`;
    } else {
      dialogMessage = `🔒 OpenWhispr needs Accessibility permissions to paste text into other applications.

📋 Current status: Clipboard copy works, but pasting (Cmd+V simulation) fails.

🔧 To fix this:
1. Open System Settings (or System Preferences on older macOS)
2. Go to Privacy & Security → Accessibility
3. Click the lock icon and enter your password
4. Add OpenWhispr to the list and check the box
5. Restart OpenWhispr

⚠️ Without this permission, dictated text will only be copied to clipboard but won't paste automatically.

💡 In production builds, this permission is required for full functionality.

Would you like to open System Settings now?`;
    }

    const permissionDialog = spawn("osascript", [
      "-e",
      `display dialog "${dialogMessage}" buttons {"Cancel", "Open System Settings"} default button "Open System Settings"`,
    ]);

    permissionDialog.on("close", (dialogCode) => {
      if (dialogCode === 0) {
        this.openSystemSettings();
      }
    });

    permissionDialog.on("error", () => {});
  }

  openSystemSettings() {
    const useAppPicker = usesAppControlPicker();
    const settingsCommands = [
      [
        "open",
        [
          useAppPicker
            ? PRIVACY_SETTINGS_URL
            : "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        ],
      ],
      ["open", ["-b", "com.apple.systempreferences"]],
      ["open", ["/System/Library/PreferencePanes/Security.prefPane"]],
    ];

    let commandIndex = 0;
    const tryNextCommand = () => {
      if (commandIndex < settingsCommands.length) {
        const [cmd, args] = settingsCommands[commandIndex];
        const settingsProcess = spawn(cmd, args);

        settingsProcess.on("error", (error) => {
          commandIndex++;
          tryNextCommand();
        });

        settingsProcess.on("close", (settingsCode) => {
          if (settingsCode !== 0) {
            commandIndex++;
            tryNextCommand();
          } else if (useAppPicker) {
            void this.requestPostEventAccess();
          }
        });
      } else {
        spawn("open", ["-a", "System Preferences"]).on("error", () => {
          spawn("open", ["-a", "System Settings"]).on("error", () => {});
        });
      }
    };

    tryNextCommand();
  }

  preWarmAccessibility() {
    if (process.platform === "linux") {
      this.resolveLinuxFastPasteBinary();
      return;
    }
    if (process.platform !== "darwin") return;
    this.checkAccessibilityPermissions(true).catch(() => {});
    this.resolveFastPasteBinary();
  }

  async readClipboard() {
    return clipboard.readText();
  }

  // `xwaylandOnly`: where wl-copy is required (#2621), a write it didn't make reaches
  // native Wayland apps only while an OpenWhispr window has focus.
  async writeClipboard(text, webContents = null) {
    if (process.platform === "linux" && this._isWayland()) {
      const wroteWayland = this._writeClipboardWayland(text, webContents);
      return {
        success: true,
        xwaylandOnly: !wroteWayland && getLinuxSessionInfo().requiresWlCopy,
      };
    }
    clipboard.writeText(text);
    return { success: true };
  }

  checkPasteTools() {
    const platform = process.platform;

    if (platform === "darwin") {
      const fastPaste = this.resolveFastPasteBinary();
      return {
        platform: "darwin",
        available: true,
        method: fastPaste ? "cgevent" : "applescript",
        requiresPermission: true,
        tools: [],
      };
    }

    if (platform === "win32") {
      const winFastPaste = this.resolveWindowsFastPasteBinary();
      return {
        platform: "win32",
        available: true,
        method: winFastPaste ? "sendinput" : "powershell",
        requiresPermission: false,
        terminalAware: !!winFastPaste,
        tools: [],
      };
    }

    const {
      isWayland,
      xwaylandAvailable,
      isGnome,
      isKde,
      isWlroots,
      isHyprland,
      isCosmic,
      requiresWlCopy,
    } = getLinuxSessionInfo();
    const linuxFastPaste = this.resolveLinuxFastPasteBinary();
    const hasNativeBinary = !!linuxFastPaste;
    let portalKeysymAvailable = false;
    if (linuxFastPaste && isWayland && (isGnome || isKde)) {
      // spawnSync blocks the main process, so probe the binary only once.
      if (!this.portalKeysymChecked) {
        this.portalKeysymChecked = true;
        try {
          const result = spawnSync(linuxFastPaste, ["--capabilities"], { timeout: 1000 });
          this.portalKeysymAvailable =
            result.status === 0 &&
            result.stdout.toString().split(/\s+/).includes("portal-keysym-v1");
        } catch {}
      }
      portalKeysymAvailable = this.portalKeysymAvailable;
    }

    const tools = [];
    const hasHyprlandShortcut = isWayland && isHyprland && this.commandExists("hyprctl");
    const hasWtype = isWayland && isWlroots && this.commandExists("wtype");
    const canUseYdotool = this.commandExists("ydotool") && this._isYdotoolDaemonRunning();
    const canUseXdotool = !isWayland || xwaylandAvailable;

    if (!isWayland) {
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    } else if (isWlroots) {
      if (hasWtype) tools.push("wtype");
      if (hasHyprlandShortcut) tools.push("hyprland-sendshortcut");
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    } else {
      if (portalKeysymAvailable) tools.push("portal");
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    }

    const hasUinput = this._canAccessUinput();
    const nativeBinaryUsable = hasNativeBinary && (!isWayland || hasUinput || xwaylandAvailable);
    const available = nativeBinaryUsable || tools.length > 0;
    let recommendedInstall;
    if (!nativeBinaryUsable && tools.length === 0) {
      if (!isWayland) {
        recommendedInstall = "xdotool";
      } else if (isWlroots) {
        recommendedInstall = "wtype";
      } else {
        recommendedInstall = "xdotool";
      }
    }

    let method;
    if (!isWayland) {
      method = nativeBinaryUsable ? "xtest" : tools[0] || null;
    } else if (hasWtype && isWlroots) {
      method = "wtype";
    } else if (hasHyprlandShortcut) {
      method = "hyprland-sendshortcut";
    } else if ((isGnome || isKde) && portalKeysymAvailable) {
      method = "portal";
    } else if (nativeBinaryUsable) {
      method = "uinput";
    } else {
      method = tools[0] || null;
    }

    return {
      platform: "linux",
      available,
      method,
      requiresPermission: method === "portal",
      isWayland,
      xwaylandAvailable,
      hasNativeBinary,
      hasUinput,
      hasWtype,
      isWlroots,
      isCosmic,
      wlCopyMissing: requiresWlCopy && !this._wlCopyExists(),
      tools,
      recommendedInstall,
    };
  }
  copyImageToClipboard(pngBuffer) {
    const image = nativeImage.createFromBuffer(pngBuffer);
    if (image.isEmpty()) {
      throw new Error("Cannot copy empty PNG image to clipboard");
    }
    clipboard.writeImage(image);
  }

  async _sendRawPasteShortcut({ targetWindow, validateTarget } = {}) {
    const platform = process.platform;
    if (platform === "darwin") {
      const fastPasteBinary = this.resolveFastPasteBinary();
      const runCmd = (command, args, captureOutput = false) =>
        new Promise((resolve, reject) => {
          const proc = spawn(command, args, {
            stdio: captureOutput ? ["ignore", "pipe", "pipe"] : "ignore",
          });
          let stdout = "";
          let stderr = "";
          if (captureOutput) {
            proc.stdout?.on("data", (data) => {
              stdout += data.toString();
            });
            proc.stderr?.on("data", (data) => {
              stderr += data.toString();
            });
          }
          const timer = setTimeout(() => {
            killProcess(proc, "SIGKILL");
            reject(Object.assign(new Error("Image paste timed out"), { timedOut: true }));
          }, FAST_PASTE_TIMEOUT_MS);
          proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          proc.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) {
              const targetMatch = PASTE_TARGET_FINAL.exec(stdout);
              if (targetMatch) this._recordAuthorizedTarget(targetMatch[1]);
              resolve();
            } else {
              const deniedMatch = code === 2 ? TARGET_NOT_TRUSTED.exec(stderr) : null;
              const targetBundleId = deniedMatch?.[1]?.trim() || undefined;
              const targetAppName = deniedMatch?.[2]?.trim() || undefined;
              if (targetBundleId) this._removeAuthorizedTarget(targetBundleId);
              const isScopedGrant = code === 2 && this._hasScopedAppControlGrant();
              reject(
                Object.assign(new Error(`Image paste failed (code ${code})`), {
                  code,
                  ...(isScopedGrant && targetAppName
                    ? { targetAppName, appControlScoped: true }
                    : {}),
                })
              );
            }
          });
        });

      if (fastPasteBinary) {
        try {
          await runCmd(fastPasteBinary, ["--force-paste-shortcut"], true);
          return { pasted: true };
        } catch (error) {
          // Match pasteMacOS: exit code 3 (unresolvable keyboard layout, e.g. Dvorak
          // where key code 9 is Cmd+K) and timeouts (risk of double paste) must never
          // fall back to osascript key code 9.
          if (error?.code === 3 || error?.timedOut || !this.canPasteWithOsascript()) throw error;
        }
      }
      if (!this.canPasteWithOsascript()) {
        throw new Error("Paste helper unavailable and osascript paste is not permitted");
      }
      await runCmd("osascript", [
        "-e",
        'tell application "System Events" to key code 9 using command down',
      ]);
      return { pasted: true };
    }

    const forwardOptions = {
      targetWindow,
      ...(validateTarget ? { validateTarget } : {}),
    };
    try {
      if (platform === "win32") {
        const res = await this.pasteWindows(null, forwardOptions);
        return { pasted: res?.pasted !== false, reason: res?.reason };
      }

      const res = await this.pasteLinux(null, { ...forwardOptions, forceCtrlV: true });
      return { pasted: res?.pasted !== false, reason: res?.reason };
    } catch (error) {
      if (error?.code === "PASTE_TARGET_CHANGED") {
        return { pasted: false, reason: "target-changed" };
      }
      throw error;
    }
  }

  resolveWindowsAnnotateBinary() {
    if (this.winAnnotateChecked) return this.winAnnotateBinary;
    const binary = this.resolveWindowsFastPasteBinary();
    if (!binary) return null;
    const result = spawnSync(binary, ["--capabilities"], { timeout: 700, windowsHide: true });
    // A probe that timed out or couldn't start says nothing about the helper: ask again.
    if (result.error || result.status !== 0) return null;
    this.winAnnotateChecked = true;
    if (/\bannotate-v1\b/.test(result.stdout?.toString() || "")) this.winAnnotateBinary = binary;
    return this.winAnnotateBinary;
  }

  _runKeystroke(command, args, { timeoutMs = 1500, returnDetails = false, ...spawnOptions } = {}) {
    return new Promise((resolve) => {
      const done = (ok, timedOut = false) => resolve(returnDetails ? { ok, timedOut } : ok);
      const proc = spawn(command, args, { stdio: "ignore", ...spawnOptions });
      const timer = setTimeout(() => {
        killProcess(proc, "SIGKILL");
        done(false, true);
      }, timeoutMs);
      proc.on("error", () => {
        clearTimeout(timer);
        done(false, false);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        done(code === 0, false);
      });
    });
  }

  async _waitLinuxModifiersAndConfirm(confirmTarget) {
    const modifiers = await this._awaitModifierRelease?.();
    if (modifiers?.state === "held") return false;
    if (modifiers?.waitedMs > 0 && !(await confirmTarget?.())) return false;
    return true;
  }

  // Enter submits whatever has focus, so it is sent only once the caller has
  // confirmed its target is still in front.
  async pressEnter({ confirmTarget } = {}) {
    if (!(await confirmTarget?.())) return false;

    const platform = process.platform;
    if (platform === "darwin") {
      const fastPasteBinary = this.resolveFastPasteBinary();
      if (fastPasteBinary) return this._runKeystroke(fastPasteBinary, ["--press-enter"]);
      if (!this.canPasteWithOsascript()) return false;
      return this._runKeystroke("osascript", [
        "-e",
        'tell application "System Events" to key code 36',
      ]);
    }

    if (platform === "win32") {
      const nativeBin = this.resolveWindowsAnnotateBinary();
      if (nativeBin) {
        const status = await this._runKeystroke(nativeBin, ["--press-enter"], {
          windowsHide: true,
          returnDetails: true,
        });
        if (status.ok) return true;
        if (status.timedOut) return false;
        if (!(await confirmTarget?.())) return false;
      }
      return this._runKeystroke(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')",
        ],
        { timeoutMs: 4000, windowsHide: true, env: windowsPowerShellEnv() }
      );
    }

    // xdotool exits 0 on Wayland without delivering keys to native Wayland windows.
    if (this._isWayland() || !this.commandExists("xdotool")) return false;
    if (!(await this._waitLinuxModifiersAndConfirm(confirmTarget))) return false;
    return this._runKeystroke("xdotool", ["key", "--clearmodifiers", "Return"]);
  }

  async pressShortcut(key, { shift = false, confirmTarget } = {}) {
    if (typeof key !== "string" || !/^[a-z]$/i.test(key)) return false;
    if (!(await confirmTarget?.())) return false;

    const lower = key.toLowerCase();
    const platform = process.platform;
    if (platform === "darwin") {
      const fastPasteBinary = this.resolveFastPasteBinary();
      if (fastPasteBinary) {
        const args = ["--shortcut", lower, ...(shift ? ["--shift"] : [])];
        const status = await this._runKeystroke(fastPasteBinary, args, { returnDetails: true });
        if (status.ok) return true;
        if (status.timedOut) return false;
      }
      if (!this.canPasteWithOsascript()) return false;
      const mods = shift ? "{command down, shift down}" : "{command down}";
      return this._runKeystroke("osascript", [
        "-e",
        `tell application "System Events" to keystroke "${lower}" using ${mods}`,
      ]);
    }

    if (platform === "win32") {
      const sendKeys = shift ? `^+${lower}` : `^${lower}`;
      return this._runKeystroke(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${sendKeys}')`,
        ],
        { timeoutMs: 4000, windowsHide: true, env: windowsPowerShellEnv() }
      );
    }

    if (this._isWayland() || !this.commandExists("xdotool")) return false;
    if (!(await this._waitLinuxModifiersAndConfirm(confirmTarget))) return false;
    return this._runKeystroke("xdotool", [
      "key",
      "--clearmodifiers",
      shift ? `ctrl+shift+${lower}` : `ctrl+${lower}`,
    ]);
  }

  /**
   * Two-step paste for rich desktop/web AI composers: writes PNG to clipboard,
   * triggers raw paste (Cmd+V / Ctrl+V) so the app attaches the image, waits
   * for ingestion, then pastes the optional transcript and restores the user's
   * original clipboard.
   */
  async pasteImageAndText(options = {}) {
    return this._runClipboardOperation(
      () => this._pasteImageAndText(options),
      (result) => result?.restoreComplete
    );
  }

  async _pasteImageAndText({
    pngBuffer,
    transcript = "",
    autoSubmit = false,
    confirmTarget,
    validateTarget,
    targetWindow,
    restoreClipboard = true,
    allowClipboardFallback = true,
    imageSettleMs = 320,
    onImagePasted,
    onPasteNotRead,
  } = {}) {
    const platform = process.platform;
    const originalClipboard = restoreClipboard ? this._saveClipboard() : null;
    const originalPrimary =
      platform === "linux" && restoreClipboard ? this._readPrimarySelection() : null;
    const image = nativeImage.createFromBuffer(pngBuffer);
    if (image.isEmpty()) {
      throw new Error("Cannot paste empty PNG image");
    }

    if (platform === "darwin") {
      const useTargetAwarePaste = usesAppControlPicker() && !!this.resolveFastPasteBinary();
      if (!useTargetAwarePaste) {
        const hasPermissions = await this.checkAccessibilityPermissions(allowClipboardFallback);
        if (!hasPermissions) {
          clipboard.writeImage(image);
          return {
            pasted: false,
            reason: "accessibility-missing",
            restoreComplete: Promise.resolve(),
          };
        }
      } else {
        this._ensureAuthorizedTargetsLoaded();
      }
    }

    const cleanTranscript = typeof transcript === "string" ? transcript.trim() : "";

    const attemptImageAndText = async () => {
      clipboard.writeImage(image);
      // Windows and Linux apply their own paste delays inside pasteWindows/pasteLinux.
      if (platform === "darwin") {
        await new Promise((r) => setTimeout(r, PASTE_DELAYS.darwin));
      }

      if (validateTarget && !(await validateTarget())) {
        return { earlyReturn: { pasted: false, reason: "target-changed" } };
      }

      let imagePasteResult;
      try {
        imagePasteResult = await this._sendRawPasteShortcut({ targetWindow, validateTarget });
      } catch (error) {
        if (platform === "darwin" && error?.code === 2) {
          return {
            earlyReturn: {
              pasted: false,
              reason: "accessibility-missing",
              ...(error.targetAppName ? { targetAppName: error.targetAppName } : {}),
              ...(error.appControlScoped ? { appControlScoped: true } : {}),
            },
          };
        }
        throw error;
      }
      if (imagePasteResult?.pasted === false) {
        return {
          earlyReturn: {
            pasted: false,
            reason: imagePasteResult.reason || "image-paste-held-back",
          },
        };
      }
      onImagePasted?.();

      let textPasted = true;
      let textResult = null;
      let readVerdict = null;
      if (cleanTranscript) {
        await new Promise((r) => setTimeout(r, imageSettleMs));
        textResult = await this._pasteText(cleanTranscript, {
          restoreClipboard: false,
          transientTranscript: true,
          allowClipboardFallback,
          silentAccessibilityCheck: true,
          targetWindow,
          ...(validateTarget ? { validateTarget } : {}),
        });
        // Wait for macOS Chromium unicode typing / PASTE_READ to finish before pressing Enter.
        await textResult?.restoreComplete;
        readVerdict = textResult?.readVerdict ? await textResult.readVerdict : null;
        if (textResult?.pasted === false) {
          textPasted = false;
        }
      }

      return { textPasted, textResult, readVerdict };
    };

    let attempt = await attemptImageAndText();
    if (
      !attempt.earlyReturn &&
      attempt.readVerdict === "PASTE_NOT_READ" &&
      typeof onPasteNotRead === "function"
    ) {
      const recovered = Boolean(await onPasteNotRead());
      if (recovered) {
        attempt = await attemptImageAndText();
      }
    }

    if (attempt.earlyReturn) {
      return {
        ...attempt.earlyReturn,
        restoreComplete: Promise.resolve(),
      };
    }

    let { textPasted, textResult, readVerdict } = attempt;
    if (readVerdict === "PASTE_NOT_READ") {
      // Neither image nor text was read (e.g. target app had no focused input box).
      // Keep the screenshot + prompt on the clipboard instead of restoring/wiping it.
      textPasted = false;
      if (allowClipboardFallback) {
        try {
          if (typeof clipboard.write === "function") {
            clipboard.write({
              image,
              ...(cleanTranscript ? { text: cleanTranscript } : {}),
            });
          } else {
            clipboard.writeImage(image);
          }
        } catch {}
      }
      return {
        pasted: false,
        autoSubmitted: false,
        reason: "paste-not-read",
        restoreComplete: Promise.resolve(),
      };
    }

    if (!textPasted && cleanTranscript && allowClipboardFallback) {
      // transientTranscript skipped writing to clipboard; place the unpasted
      // transcript on the clipboard so manual paste inserts the prompt rather
      // than duplicating the image that already pasted.
      try {
        clipboard.writeText(cleanTranscript);
      } catch {}
    }

    let autoSubmitted = false;
    if (autoSubmit && textPasted) {
      // With no text paste after it, the image still needs its time to attach.
      await new Promise((r) => setTimeout(r, cleanTranscript ? 80 : imageSettleMs));
      autoSubmitted = Boolean(await this.pressEnter({ confirmTarget }));
    }

    const isLinuxWayland = platform === "linux" && Boolean(this._isWayland?.());
    const isLinuxKde =
      platform === "linux" && /kde|plasma/i.test(process.env.XDG_CURRENT_DESKTOP || "");
    const restoreDelay =
      platform === "darwin"
        ? RESTORE_DELAYS.darwin
        : platform === "win32"
          ? RESTORE_DELAYS.win32_pwsh
          : isLinuxKde && isLinuxWayland
            ? RESTORE_DELAYS.linux_kde_wayland
            : RESTORE_DELAYS.linux;

    const restoreComplete =
      (originalClipboard || originalPrimary != null) && textPasted
        ? (async () => {
            if (originalClipboard) {
              await this._restoreClipboardAfterDelay(originalClipboard, {
                delayMs: restoreDelay,
                expectedSession: textResult?.session ?? undefined,
                // Empty when typed directly (pasteboard still holds the PNG, not text) or image-only.
                expectedText: textResult?.method === "typed" ? "" : cleanTranscript,
                ...(isLinuxWayland && originalClipboard.type === "text"
                  ? { restore: () => this._writeClipboardWayland(originalClipboard.data) }
                  : {}),
              });
            } else {
              await new Promise((r) => setTimeout(r, restoreDelay));
            }
            if (
              platform === "linux" &&
              cleanTranscript &&
              originalPrimary != null &&
              this._readPrimarySelection() === cleanTranscript
            ) {
              this._writePrimarySelection(originalPrimary);
            }
          })()
        : Promise.resolve();

    return {
      pasted: textPasted,
      autoSubmitted,
      ...(textResult?.reason ? { reason: textResult.reason } : {}),
      restoreComplete,
    };
  }
}

ClipboardManager.windowsPasteSettleMs = windowsPasteSettleMs;
ClipboardManager.windowsRestoreDelayMs = windowsRestoreDelayMs;

module.exports = ClipboardManager;
