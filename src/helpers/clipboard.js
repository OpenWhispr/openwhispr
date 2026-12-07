const { clipboard, systemPreferences } = require("electron");
const { spawn, spawnSync } = require("child_process");
const { killProcess } = require("../utils/process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const debugLogger = require("./debugLogger");
const {
  parseFastPasteStdout,
  buildPasteRecord,
  buildRestoreRecord,
} = require("./windowsPasteTelemetry");
const {
  writeTextVerified,
  shouldRestoreClipboard,
  planClipboardSnapshot,
} = require("./clipboardWriteVerifier");

const CACHE_TTL_MS = 30000;

// isTrustedAccessibilityClient() is a cheap synchronous syscall, so the cache
// only exists to debounce the dialog shown on denial.
const ACCESSIBILITY_CHECK_TTL_MS = 5000;

const getLinuxDesktopEnv = () =>
  [process.env.XDG_CURRENT_DESKTOP, process.env.XDG_SESSION_DESKTOP, process.env.DESKTOP_SESSION]
    .filter(Boolean)
    .join(":")
    .toLowerCase();

const isGnomeDesktop = (desktopEnv) => desktopEnv.includes("gnome");

const isKdeDesktop = (desktopEnv) => desktopEnv.includes("kde");

const isWlrootsCompositor = (desktopEnv) => {
  const wlrootsDesktops = ["sway", "hyprland", "wayfire", "river", "dwl", "labwc", "cage"];
  return (
    wlrootsDesktops.some((wm) => desktopEnv.includes(wm)) ||
    !!process.env.SWAYSOCK ||
    !!process.env.HYPRLAND_INSTANCE_SIGNATURE
  );
};

const getLinuxSessionInfo = () => {
  const isWayland =
    (process.env.XDG_SESSION_TYPE || "").toLowerCase() === "wayland" ||
    !!process.env.WAYLAND_DISPLAY;
  const xwaylandAvailable = isWayland && !!process.env.DISPLAY;
  const desktopEnv = getLinuxDesktopEnv();
  const isGnome = isWayland && isGnomeDesktop(desktopEnv);
  const isKde = isWayland && isKdeDesktop(desktopEnv);
  const isWlroots = isWayland && isWlrootsCompositor(desktopEnv);
  const isHyprland = isWayland && !!process.env.HYPRLAND_INSTANCE_SIGNATURE;

  return { isWayland, xwaylandAvailable, desktopEnv, isGnome, isKde, isWlroots, isHyprland };
};

const PASTE_DELAYS = {
  darwin: 120,
  win32_fast: 10,
  win32_nircmd: 30,
  win32_pwsh: 40,
  linux: 50,
};

// Windows restores wait 500ms: the previous 80ms fired before the target app
// had finished reading CF_UNICODETEXT, which pasted the restored (stale) text.
const RESTORE_DELAYS = {
  darwin: 450,
  win32_fast: 500,
  win32_nircmd: 500,
  win32_pwsh: 500,
  linux: 200,
  linux_kde_wayland: 600,
};

// A queued Windows paste waits for its predecessor at most this long, then runs
// anyway. Above today's worst case (~9 s: fast-paste 2 s + nircmd 2 s +
// PowerShell 5 s timeouts plus paste delays), so it only fires on a real hang.
const WINDOWS_PASTE_QUEUE_MAX_WAIT_MS = 15000;

/**
 * Windows only (T2): append one keystroke attempt to `ctx.attempts`, so the
 * "Windows paste" record attributes method/exitCode/spawnMs to the attempt that
 * actually ran last instead of a last-writer-wins `ctx.exitCode` (finding 3).
 * `result` is `ok` / `exit_nonzero` / `spawn_error` / `timeout`; no error
 * message or stderr is ever recorded.
 */
function recordWindowsAttempt(ctx, attempt) {
  if (!ctx || typeof ctx !== "object") return;
  if (!Array.isArray(ctx.attempts)) ctx.attempts = [];
  ctx.attempts.push(attempt);
}

function writeClipboardInRenderer(webContents, text) {
  if (!webContents || !webContents.executeJavaScript) {
    return Promise.reject(new Error("Invalid webContents for clipboard write"));
  }
  const escaped = JSON.stringify(text);
  return webContents.executeJavaScript(`navigator.clipboard.writeText(${escaped})`);
}

class ClipboardManager {
  constructor() {
    this.accessibilityCache = { value: null, expiresAt: 0 };
    this.commandAvailabilityCache = new Map();
    this.nircmdPath = null;
    this.nircmdChecked = false;
    this.fastPastePath = null;
    this.fastPasteChecked = false;
    this.winFastPastePath = null;
    this.winFastPasteChecked = false;
    this.linuxFastPastePath = null;
    this.linuxFastPasteChecked = false;
    this.portalDenied = false;
    this._kwinScriptPath = null;
    // Windows only: the restore owned by the latest paste, as
    // `{ timeoutId, original, expectedText }`. Published as a reservation
    // (`timeoutId: null`) before the async paste starts, armed by
    // `_armWindowsRestore`, taken over by `_takePendingRestore`.
    // See `planClipboardSnapshot`.
    this._pendingRestore = null;
    // Windows only: settles when the latest queued `pasteText` call settles.
    // Never rejects, so one failed paste cannot block the next.
    // Each link is `{ started, startedAt, settled }`: `started` resolves when
    // that paste begins running and `startedAt` records that moment
    // (`Date.now()`); `settled` resolves when it resolves or rejects. The initial
    // link has no paste behind it: `startedAt: null` means no queue cap applies.
    this._windowsPasteChain = {
      started: Promise.resolve(),
      startedAt: null,
      settled: Promise.resolve(),
    };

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

  _writeClipboardWayland(text, webContents) {
    const { isKde } = getLinuxSessionInfo();

    // On KDE with XWayland, write to X11 clipboard directly because
    // wl-copy targets the Wayland clipboard which is desynced from X11
    if (isKde) {
      if (this.commandExists("xclip")) {
        try {
          const result = spawnSync("xclip", ["-selection", "clipboard"], {
            input: text,
            timeout: 200,
          });
          if (result.status === 0) {
            clipboard.writeText(text);
            return;
          }
        } catch {}
      }
      if (this.commandExists("xsel")) {
        try {
          const result = spawnSync("xsel", ["--clipboard", "--input"], {
            input: text,
            timeout: 200,
          });
          if (result.status === 0) {
            clipboard.writeText(text);
            return;
          }
        } catch {}
      }
      // Last resort: Electron's clipboard.writeText should work on XWayland
      clipboard.writeText(text);
      return;
    }

    if (this.commandExists("wl-copy")) {
      try {
        const result = spawnSync("wl-copy", ["--", text], { timeout: 50 });
        if (result.status === 0) {
          clipboard.writeText(text);
          return;
        }
      } catch {}
    }

    if (webContents && !webContents.isDestroyed()) {
      writeClipboardInRenderer(webContents, text).catch(() => {});
    }

    clipboard.writeText(text);
  }

  // PRIMARY selection (X11's "highlight to copy") is what terminals like alacritty,
  // foot, konsole, xterm, and st bind Shift+Insert to. Mirror the transcription
  // there so Shift+Insert pastes reliably regardless of which selection the
  // terminal uses. Falls through wl-copy → xclip → xsel → Electron's selection
  // target so we cover Wayland, X11, and XWayland setups.
  _writePrimarySelection(text) {
    if (process.platform !== "linux") return;

    const { isWayland } = getLinuxSessionInfo();

    if (isWayland && this.commandExists("wl-copy")) {
      try {
        const result = spawnSync("wl-copy", ["--primary", "--", text], { timeout: 50 });
        if (result.status === 0) return;
      } catch {}
    }

    if (this.commandExists("xclip")) {
      try {
        const result = spawnSync("xclip", ["-selection", "primary"], {
          input: text,
          timeout: 200,
        });
        if (result.status === 0) return;
      } catch {}
    }

    if (this.commandExists("xsel")) {
      try {
        const result = spawnSync("xsel", ["--primary", "--input"], {
          input: text,
          timeout: 200,
        });
        if (result.status === 0) return;
      } catch {}
    }

    try {
      clipboard.writeText(text, "selection");
    } catch {}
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

  getNircmdPath() {
    if (this.nircmdChecked) {
      return this.nircmdPath;
    }

    this.nircmdChecked = true;

    if (process.platform !== "win32") {
      return null;
    }

    const possiblePaths = [
      ...(process.resourcesPath ? [path.join(process.resourcesPath, "bin", "nircmd.exe")] : []),
      path.join(__dirname, "..", "..", "resources", "bin", "nircmd.exe"),
      path.join(process.cwd(), "resources", "bin", "nircmd.exe"),
    ];

    for (const nircmdPath of possiblePaths) {
      try {
        if (fs.existsSync(nircmdPath)) {
          this.safeLog(`✅ Found nircmd.exe at: ${nircmdPath}`);
          this.nircmdPath = nircmdPath;
          return nircmdPath;
        }
      } catch (error) {}
    }

    this.safeLog("⚠️ nircmd.exe not found, will use PowerShell fallback");
    return null;
  }

  getNircmdStatus() {
    if (process.platform !== "win32") {
      return { available: false, reason: "Not Windows" };
    }
    const nircmdPath = this.getNircmdPath();
    return {
      available: !!nircmdPath,
      path: nircmdPath,
    };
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
        if (fs.statSync(socketPath)) return true;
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

  _canAccessUinput() {
    if (process.platform !== "linux") return false;
    const now = Date.now();
    if (this._uinputCache && now < this._uinputCache.expiresAt) {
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

  _runPortalPaste(fastPasteBinary, { shiftInsert = false, terminal = false } = {}) {
    return new Promise((resolve, reject) => {
      const args = ["--portal"];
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

      proc.stdout?.on("data", (data) => {
        stdout += data.toString();
      });

      proc.stderr?.on("data", (data) => {
        stderr += data.toString();
      });

      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        killProcess(proc, "SIGKILL");
      }, 15000); // Portal may show a user dialog, allow more time

      proc.on("close", (code) => {
        if (timedOut) return reject(new Error("linux-fast-paste --portal timed out"));
        clearTimeout(timeoutId);
        if (code === 0) {
          const newToken = stdout.trim();
          if (newToken) {
            this._savePortalToken(newToken);
          }
          // Exit 0 without token: dialog was dismissed without approving (e.g. clicked outside).
          // Reject with a recognizable message so the caller can retry.
          if (!restoreToken && !newToken) {
            reject(new Error("portal-dismissed"));
            return;
          }
          resolve(newToken || null);
        } else if (code === 3) {
          // User explicitly clicked "Deny" in the portal dialog.
          reject(new Error("portal-denied"));
        } else if (code === 5) {
          reject(new Error("portal support not compiled in"));
        } else {
          reject(
            new Error(
              `linux-fast-paste --portal exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
            )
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

  _detectKdeWindowClass() {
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
            if (cls) return cls;
          }
        }
      } catch {}
    }

    // Fallback (KDE 5 and 6): load a tiny script into KWin via D-Bus that
    // prints the active window's resourceClass to the journal, read it back.
    const qdbus = ["qdbus6", "qdbus"].find((cmd) => this.commandExists(cmd));
    if (qdbus) {
      const journalMarker = `OW_CLASS_${process.pid}`;
      try {
        if (!this._kwinScriptPath) {
          this._kwinScriptPath = path.join(os.tmpdir(), `kwin-active-class-${process.pid}.js`);
          fs.writeFileSync(
            this._kwinScriptPath,
            `print("${journalMarker}:" + (workspace.activeWindow ? workspace.activeWindow.resourceClass : ""))`
          );
        }
        const loadResult = spawnSync(
          qdbus,
          ["org.kde.KWin", "/Scripting", "loadScript", this._kwinScriptPath],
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

          let windowClass = null;
          // Try user journal first; fall back to system journal when
          // /var/log/journal/ is missing and entries land there instead.
          for (const prefix of [["--user"], []]) {
            const journalResult = spawnSync(
              "journalctl",
              [...prefix, ...baseJournalArgs],
              { timeout: 1000, stdio: "pipe" }
            );
            if (journalResult.status === 0) {
              const lines = journalResult.stdout.toString().split("\n");
              for (let i = lines.length - 1; i >= 0; i--) {
                const idx = lines[i].indexOf(`${journalMarker}:`);
                if (idx !== -1) {
                  const cls = lines[i]
                    .slice(idx + journalMarker.length + 1)
                    .trim()
                    .toLowerCase();
                  if (cls) {
                    windowClass = cls;
                    break;
                  }
                }
              }
              if (windowClass) break;
            }
          }

          spawnSync(qdbus, ["org.kde.KWin", `/Scripting/Script${scriptId}`, "stop"], {
            timeout: 1000,
            stdio: "pipe",
          });

          if (windowClass) return windowClass;
        }
      } catch (err) {
        debugLogger.warn("KWin script fallback failed", { error: err?.message }, "clipboard");
      }
    }

    return null;
  }

  _detectHyprlandWindowClass() {
    if (!this.commandExists("hyprctl")) return null;
    try {
      const result = spawnSync("hyprctl", ["activewindow", "-j"], { timeout: 1000 });
      if (result.status !== 0) return null;
      const win = JSON.parse(result.stdout.toString());
      return win.class?.toLowerCase() || null;
    } catch (err) {
      debugLogger.warn("hyprctl window detection failed", { error: err?.message }, "clipboard");
      return null;
    }
  }

  _saveClipboard() {
    const formats = clipboard.availableFormats();
    if (formats.some((f) => f.startsWith("image/"))) {
      return { type: "image", data: clipboard.readImage() };
    } else if (formats.includes("text/html")) {
      return { type: "html", text: clipboard.readText(), html: clipboard.readHTML() };
    } else {
      return { type: "text", data: clipboard.readText() };
    }
  }

  /**
   * Restore the pre-paste clipboard snapshot.
   *
   * `expectedText` is optional. Callers that omit it (macOS, Linux) keep the
   * historical unconditional restore; Windows callers pass what they wrote so
   * the guard can skip the restore when a third party now owns the clipboard.
   */
  _restoreClipboard(original, expectedText) {
    if (!original) return { restored: false, reason: "no_original" };

    // Only the guarded (Windows) callers pay for the re-read; the 1-arg macOS/Linux
    // sites resolve to "unguarded" regardless, so they keep their exact old cost.
    // This condition must stay identical to the one `shouldRestoreClipboard` uses
    // to return "unguarded", or a non-string expectedText would pay for the reads
    // and then be ignored anyway.
    let currentText = null;
    let currentFormats = null;
    if (typeof expectedText === "string") {
      try {
        currentText = clipboard.readText();
      } catch {
        currentText = null;
      }
      // Formats disambiguate an empty read-back: it is our cleared text, or it is
      // a third party's image/files/HTML that readText() cannot see.
      try {
        currentFormats = clipboard.availableFormats();
      } catch {
        currentFormats = null;
      }
    }

    const { restore, reason } = shouldRestoreClipboard({
      expectedText,
      currentText,
      currentFormats,
    });
    if (!restore) {
      this.safeLog("⏭️ Clipboard restore skipped", { reason });
      return { restored: false, reason };
    }

    if (original.type === "image") {
      if (!original.data.isEmpty()) clipboard.writeImage(original.data);
    } else if (original.type === "html") {
      clipboard.write({ text: original.text, html: original.html });
    } else {
      clipboard.writeText(original.data);
    }
    this.safeLog("🔄 Clipboard restored");
    return { restored: true, reason };
  }

  /**
   * Windows only: take ownership of the pending restore, if any. Cancels its
   * timer and empties the slot, so the previous paste can no longer restore
   * (and, if it is still in flight, can no longer arm — see
   * `_armWindowsRestore`).
   *
   * @returns {{timeoutId: unknown, original: unknown, expectedText: unknown} | null}
   */
  _takePendingRestore() {
    const entry = this._pendingRestore;
    if (!entry) return null;
    if (entry.timeoutId != null) clearTimeout(entry.timeoutId);
    this._pendingRestore = null;
    return entry;
  }

  /**
   * Windows only: arm the guarded restore of `original` after `delayMs`.
   *
   * When `entry` (the paste's reservation) is given but is no longer the slot's
   * current entry, a newer paste took this snapshot over: nothing is armed.
   * The timer frees the slot only while it still holds this entry, so it can
   * never wipe a newer paste's reservation.
   */
  _armWindowsRestore(entry, original, expectedText, delayMs) {
    if (entry && this._pendingRestore !== entry) {
      this.safeLog("⏭️ Clipboard restore not armed", { reason: "superseded" });
      return null;
    }
    const target = entry || {};
    if (target.timeoutId != null) clearTimeout(target.timeoutId);
    target.original = original;
    target.expectedText = expectedText;
    target.timeoutId = setTimeout(() => {
      if (this._pendingRestore === target) this._pendingRestore = null;
      const { restored, reason } = this._restoreClipboard(original, expectedText);
      try {
        this._logWindowsRestore(target.pasteId, restored, reason, original);
      } catch {
        // Telemetry must never break a restore.
      }
    }, delayMs);
    // Published so a dictation starting inside this window decides from the
    // live clipboard whether to inherit the snapshot (`planClipboardSnapshot`).
    this._pendingRestore = target;
    return target;
  }

  /**
   * Windows only: the `"Windows paste restore"` follow-up record (TM-1 b), plus
   * a warn when the restore was skipped (TM-2). Built from the allow-list only.
   */
  _logWindowsRestore(pasteId, restored, reason, original) {
    const record = buildRestoreRecord({
      pasteId,
      restoreSkipped: !restored,
      restoreSkipReason: restored ? null : reason,
      restoreType: original ? original.type : null,
    });
    debugLogger.debug("Windows paste restore", record, "clipboard");
    if (record.restoreSkipped) {
      debugLogger.warn(
        "Windows paste: restore skipped",
        {
          pasteId: record.pasteId,
          restoreSkipReason: record.restoreSkipReason,
          restoreType: record.restoreType,
        },
        "clipboard"
      );
    }
  }

  /**
   * Windows only: the MAIN `"Windows paste"` record (TM-1 a) and its anomaly
   * warns (TM-2). Attribution comes from the per-attempt log each keystroke
   * helper appends to `ctx.attempts`: `method` / `exitCode` / `spawnMs` belong
   * to the attempt that ran last, `fallbackFrom` / `fallbackReason` to the
   * first one when a fallback happened.
   */
  _logWindowsPaste({ meta, text, outcome, writeResult, ctx, snapshotPlan, restoreState, startTime }) {
    const attempts = (ctx && Array.isArray(ctx.attempts) && ctx.attempts) || [];
    const first = attempts[0] || null;
    const last = attempts[attempts.length - 1] || null;
    const fellBack = attempts.length > 1;
    const fastPaste = attempts.find((attempt) => attempt.stdout) || null;
    const record = buildPasteRecord({
      pasteId: meta && meta.pasteId,
      method: outcome === "skipped" ? "skipped" : last && last.method,
      fallbackFrom: fellBack ? first.method : null,
      fallbackReason: fellBack ? first.result : null,
      textLength: typeof text === "string" ? text.length : null,
      writeVerified: writeResult ? writeResult.verified : null,
      writeAttempts: writeResult ? writeResult.attempts : null,
      writeMismatchKind: writeResult ? writeResult.mismatchKind : null,
      spawnMs: last && last.spawnMs,
      exitCode: last && last.exitCode,
      stdoutToken: fastPaste && fastPaste.stdout.token,
      windowClass: fastPaste && fastPaste.stdout.windowClass,
      keystroke: fastPaste && fastPaste.stdout.keystroke,
      restoreDelayMs: ctx && ctx.restoreDelayMs,
      totalMs: Date.now() - startTime,
      outcome,
      writeElapsedMs: writeResult ? writeResult.elapsedMs : null,
      snapshotPlan,
      restoreState,
      queueWaitMs: meta && meta.queueWaitMs,
    });
    debugLogger.debug("Windows paste", record, "clipboard");

    const { pasteId } = record;
    if (record.writeVerified === false) {
      debugLogger.warn(
        "Windows paste: write unverified",
        {
          pasteId,
          writeMismatchKind: record.writeMismatchKind,
          writeAttempts: record.writeAttempts,
        },
        "clipboard"
      );
    }
    if (fellBack) {
      debugLogger.warn(
        "Windows paste: fallback taken",
        {
          pasteId,
          method: record.method,
          fallbackFrom: record.fallbackFrom,
          fallbackReason: record.fallbackReason,
        },
        "clipboard"
      );
    }
    // One warn per paste, for the last attempt that exited non-zero.
    const nonZero = [...attempts].reverse().find((attempt) => attempt.result === "exit_nonzero");
    if (nonZero) {
      const nonZeroRecord = buildPasteRecord({ method: nonZero.method, exitCode: nonZero.exitCode });
      debugLogger.warn(
        "Windows paste: non-zero exit",
        { pasteId, method: nonZeroRecord.method, exitCode: nonZeroRecord.exitCode },
        "clipboard"
      );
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

  /**
   * Paste `text` into the focused app.
   *
   * Windows only: pastes run one at a time. Each call starts after the previous
   * Windows `pasteText` call has SETTLED (resolved or rejected) — never after its
   * restore timer — so no paste can observe another one mid-write. Each caller
   * still gets its own result or rejection. Other platforms are not queued.
   *
   * The wait is bounded by `WINDOWS_PASTE_QUEUE_MAX_WAIT_MS`, counted from the
   * predecessor's actual START timestamp — not from when this call was queued
   * (which would let a third paste overlap a slow-but-settling second one), and
   * not from when this call observed the start (a paste queued 60 s into a hang
   * would wait another full cap). Once the cap has already elapsed the paste
   * runs at once. A predecessor that never settles delays only the paste right
   * after it; later pastes chain on their own predecessor. The warn's
   * `waitedMs` is the time since the predecessor started.
   */
  pasteText(text, options = {}) {
    if (process.platform !== "win32") {
      return this._pasteTextNow(text, options);
    }
    // Telemetry correlation (T2): one id per Windows paste, shared by its MAIN
    // and RESTORE records; `queueWaitMs` is kept out of `totalMs`.
    const pasteId = crypto.randomUUID();
    const queuedAt = Date.now();
    const previous = this._windowsPasteChain;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const link = { started, startedAt: null, settled: null };
    // Neither `previous.started` nor `previous.settled` ever rejects.
    const turn = previous.started.then(
      () =>
        new Promise((resolve) => {
          let capTimer = null;
          const predecessorStartedAt = previous.startedAt;
          if (predecessorStartedAt !== null) {
            const remainingMs = Math.max(
              0,
              WINDOWS_PASTE_QUEUE_MAX_WAIT_MS - (Date.now() - predecessorStartedAt)
            );
            capTimer = setTimeout(() => {
              debugLogger.warn(
                "Windows paste queue: previous paste did not settle",
                { pasteId, waitedMs: Date.now() - predecessorStartedAt },
                "clipboard"
              );
              resolve();
            }, remainingMs);
          }
          // An already-settled predecessor wins even over a 0 ms cap: this
          // callback is a microtask, the cap timer a macrotask.
          previous.settled.then(() => {
            if (capTimer !== null) clearTimeout(capTimer);
            resolve();
          });
        })
    );
    const run = turn.then(() => {
      link.startedAt = Date.now();
      markStarted();
      return this._pasteTextNow(text, options, {
        pasteId,
        queueWaitMs: link.startedAt - queuedAt,
      });
    });
    link.settled = run.then(
      () => undefined,
      () => undefined
    );
    this._windowsPasteChain = link;
    return run;
  }

  // `meta` is internal (win32 only): `{ pasteId, queueWaitMs }` from `pasteText`.
  async _pasteTextNow(text, options = {}, meta = {}) {
    const startTime = Date.now();
    const platform = process.platform;
    let method = "unknown";
    let writeResult = null;
    const webContents = options.webContents;
    const allowClipboardFallback = options.allowClipboardFallback === true;
    // Windows only: this paste's slot entry, and the snapshot it inherited.
    let reservation = null;
    let carried = null;
    // Windows only telemetry state (T2): the keystroke context, the paste's
    // outcome and its snapshot decision.
    let windowsCtx = null;
    let windowsOutcome = null;
    let snapshotPlan = null;

    try {
      const shouldRestore = options.restoreClipboard !== false;
      let originalClipboard = null;
      if (shouldRestore) {
        // Windows only (NR-1): when a previous dictation still owns a restore,
        // the clipboard may hold OUR last transcript, and a fresh snapshot would
        // later hand it back to the user as their "original". Take that restore
        // over (its timer is cancelled either way: with identical transcripts a
        // stale timer would read `ours` and restore mid-paste) and inherit its
        // snapshot only while the live clipboard is still ours.
        const pending = platform === "win32" ? this._takePendingRestore() : null;
        if (pending) {
          let currentText = null;
          let currentFormats = null;
          try {
            currentText = clipboard.readText();
          } catch {
            currentText = null;
          }
          try {
            currentFormats = clipboard.availableFormats();
          } catch {
            currentFormats = null;
          }
          const plan = planClipboardSnapshot({
            pendingRestore: pending,
            currentText,
            currentFormats,
          });
          if (plan.reuse) {
            originalClipboard = plan.original;
            carried = { original: pending.original, expectedText: pending.expectedText };
          } else {
            originalClipboard = this._saveClipboard();
          }
          snapshotPlan = plan.reason;
          this.safeLog("🧷 Clipboard snapshot plan", { reason: plan.reason });
        } else {
          originalClipboard = this._saveClipboard();
          if (platform === "win32") snapshotPlan = "fresh";
        }
        if (platform === "win32") {
          // Reserve the slot BEFORE the async write/paste, so a paste starting
          // while this one is in flight takes this snapshot over instead of
          // finding the slot empty and snapshotting our transcript.
          reservation = {
            original: originalClipboard,
            expectedText: text,
            timeoutId: null,
            pasteId: meta ? meta.pasteId : null,
          };
          this._pendingRestore = reservation;
        }
      }
      const originalPrimary =
        platform === "linux" && shouldRestore ? this._readPrimarySelection() : null;
      if (shouldRestore) {
        this.safeLog("💾 Saved original clipboard:", originalClipboard.type);
      }

      if (platform === "linux") {
        if (this._isWayland()) {
          this._writeClipboardWayland(text, webContents);
        } else {
          clipboard.writeText(text);
        }
        this._writePrimarySelection(text);
      } else if (platform === "win32") {
        // A locked or contended Windows clipboard accepts writeText() silently,
        // so read the value back and retry. The result gates the keystroke below:
        // an unverified write sends no Ctrl+V at all.
        writeResult = await writeTextVerified({
          text,
          write: (t) => clipboard.writeText(t),
          read: () => clipboard.readText(),
          sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
        });
      } else {
        clipboard.writeText(text);
      }
      this.safeLog("📋 Text copied to clipboard:", text.substring(0, 50) + "...");

      if (platform === "darwin") {
        method = this.resolveFastPasteBinary() ? "cgevent" : "applescript";
        this.safeLog("🔍 Checking accessibility permissions for paste operation...");
        const hasPermissions = await this.checkAccessibilityPermissions(allowClipboardFallback);

        if (!hasPermissions) {
          this.safeLog("⚠️ No accessibility permissions - text copied to clipboard only");
          if (allowClipboardFallback) {
            this.safeLog("✅ Clipboard fallback used (manual paste required)");
            return;
          }
          const errorMsg =
            "Accessibility permissions required for automatic pasting. Text has been copied to clipboard - please paste manually with Cmd+V.";
          throw new Error(errorMsg);
        }

        this.safeLog("✅ Permissions granted, attempting to paste...");
        try {
          await this.pasteMacOS(originalClipboard, options);
        } catch (firstError) {
          this.safeLog("⚠️ First paste attempt failed, retrying...", firstError?.message);
          clipboard.writeText(text);
          await new Promise((r) => setTimeout(r, 200));
          await this.pasteMacOS(originalClipboard, options);
        }
      } else if (platform === "win32") {
        const ctx = { text, writeResult, startTime, reservation, attempts: [] };
        windowsCtx = ctx;

        // Ctrl+V on an unverified write would paste whatever the clipboard holds
        // now (stale or third-party text). Send no keystroke; the `finally` below
        // settles the reservation (re-arms a carried snapshot, else releases it)
        // and emits the "Windows paste" record.
        if (!writeResult || writeResult.verified !== true) {
          method = "skipped";
          windowsOutcome = "skipped";
          this.safeLog("⏭️ Paste keystroke skipped", { reason: "clipboard_unverified" });
          return { pasted: false, reason: "clipboard_unverified" };
        }

        const winFastPaste = this.resolveWindowsFastPasteBinary();
        if (winFastPaste) {
          method = "sendinput";
        } else {
          const nircmdPath = this.getNircmdPath();
          method = nircmdPath ? "nircmd" : "powershell";
        }
        await this.pasteWindows(originalClipboard, ctx);
        windowsOutcome = "pasted";
      } else {
        method =
          (await this.pasteLinux(originalClipboard, { ...options, originalPrimary })) ||
          "linux-tools";
      }

      this.safeLog("✅ Paste operation complete", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        textLength: text.length,
      });
    } catch (error) {
      this.safeLog("❌ Paste operation failed", {
        platform,
        method,
        elapsedMs: Date.now() - startTime,
        error: error.message,
      });
      throw error;
    } finally {
      // Windows only: settle a reservation that was never armed (the write or
      // every keystroke path failed). A carried snapshot is re-armed unchanged
      // only when this paste's own write was NOT verified: the clipboard may
      // still hold the previous transcript, and the guard then reads `ours` and
      // brings the user's original back. After a verified write the transcript
      // stays on the clipboard for a manual paste (today's contract); re-arming
      // there would rely on the guard reading `foreign`, which fails when two
      // consecutive transcripts are identical. Otherwise the reservation is
      // simply released.
      let restoreState = "none";
      if (reservation && this._pendingRestore === reservation && reservation.timeoutId === null) {
        const writeVerified = Boolean(writeResult && writeResult.verified === true);
        if (carried && !writeVerified) {
          this._armWindowsRestore(
            reservation,
            carried.original,
            carried.expectedText,
            RESTORE_DELAYS.win32_fast
          );
          restoreState = "rearmed_carried";
        } else {
          this._pendingRestore = null;
          restoreState = "released";
        }
      } else if (reservation) {
        // Armed by a keystroke helper, or taken over by a newer paste first.
        restoreState = reservation.timeoutId !== null ? "armed" : "superseded";
      }

      // Windows only: one MAIN record per paste, whatever the outcome
      // (finding 4: a fully failed paste must still be diagnosable).
      if (platform === "win32") {
        try {
          this._logWindowsPaste({
            meta,
            text,
            outcome: windowsOutcome || "failed",
            writeResult,
            ctx: windowsCtx,
            snapshotPlan,
            restoreState,
            startTime,
          });
        } catch {
          // Telemetry must never replace the paste's own result or error.
        }
      }
    }
  }

  async pasteMacOS(originalClipboard, options = {}) {
    const fastPasteBinary = this.resolveFastPasteBinary();
    const useFastPaste = !!fastPasteBinary;
    const pasteDelay = options.fromStreaming ? (useFastPaste ? 15 : 50) : PASTE_DELAYS.darwin;

    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const pasteProcess = useFastPaste
          ? spawn(fastPasteBinary)
          : spawn("osascript", [
              "-e",
              'tell application "System Events" to key code 9 using command down',
            ]);

        let errorOutput = "";
        let hasTimedOut = false;

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          pasteProcess.removeAllListeners();

          if (code === 0) {
            this.safeLog(`Text pasted successfully via ${useFastPaste ? "CGEvent" : "osascript"}`);
            if (originalClipboard != null) {
              setTimeout(() => {
                this._restoreClipboard(originalClipboard);
              }, RESTORE_DELAYS.darwin);
            }
            resolve();
          } else if (useFastPaste) {
            this.safeLog(
              code === 2
                ? "CGEvent binary lacks accessibility trust, falling back to osascript"
                : `CGEvent paste failed (code ${code}), falling back to osascript`
            );
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard).then(resolve).catch(reject);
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

          if (useFastPaste) {
            this.safeLog("CGEvent paste error, falling back to osascript");
            this.fastPasteChecked = true;
            this.fastPastePath = null;
            this.pasteMacOSWithOsascript(originalClipboard).then(resolve).catch(reject);
          } else {
            const errorMsg = `Paste command failed: ${error.message}. Text is copied to clipboard - please paste manually with Cmd+V.`;
            reject(new Error(errorMsg));
          }
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          const errorMsg =
            "Paste operation timed out. Text is copied to clipboard - please paste manually with Cmd+V.";
          reject(new Error(errorMsg));
        }, 3000);
      }, pasteDelay);
    });
  }

  async pasteMacOSWithOsascript(originalClipboard) {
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
            setTimeout(() => {
              this._restoreClipboard(originalClipboard);
            }, RESTORE_DELAYS.darwin);
          }
          resolve();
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

  async pasteWindows(originalClipboard, ctx = {}) {
    const fastPastePath = this.resolveWindowsFastPasteBinary();

    if (fastPastePath) {
      return this.pasteWithFastPaste(fastPastePath, originalClipboard, ctx);
    }

    return this.pasteWithNircmdOrPowerShell(originalClipboard, ctx);
  }

  async pasteWithFastPaste(fastPastePath, originalClipboard, ctx = {}) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        let hasTimedOut = false;
        const startTime = Date.now();

        this.safeLog("⚡ Windows fast-paste starting");

        const pasteProcess = spawn(fastPastePath, [], {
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
          recordWindowsAttempt(ctx, {
            method: "sendinput",
            result: code === 0 ? "ok" : "exit_nonzero",
            exitCode: code,
            spawnMs: elapsed,
            // Only the PASTE_OK fields are kept (TM-5: never the exe name).
            stdout: parseFastPasteStdout(stdoutData),
          });

          if (code === 0) {
            this.safeLog("✅ Windows fast-paste success", {
              elapsedMs: elapsed,
              output,
            });
            if (originalClipboard != null) {
              ctx.restoreDelayMs = RESTORE_DELAYS.win32_fast;
              this._armWindowsRestore(
                ctx.reservation,
                originalClipboard,
                ctx.text,
                RESTORE_DELAYS.win32_fast
              );
            }
            resolve();
          } else {
            this.safeLog(
              `❌ Windows fast-paste failed (code ${code}), falling back to nircmd/PowerShell`,
              { elapsedMs: elapsed, stderr: stderrData.trim() }
            );
            this.pasteWithNircmdOrPowerShell(originalClipboard, ctx).then(resolve).catch(reject);
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          recordWindowsAttempt(ctx, {
            method: "sendinput",
            result: "spawn_error",
            exitCode: null,
            spawnMs: Date.now() - startTime,
            stdout: parseFastPasteStdout(stdoutData),
          });
          this.safeLog("❌ Windows fast-paste error, falling back to nircmd/PowerShell", {
            elapsedMs: Date.now() - startTime,
            error: error.message,
          });
          this.pasteWithNircmdOrPowerShell(originalClipboard, ctx).then(resolve).catch(reject);
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          recordWindowsAttempt(ctx, {
            method: "sendinput",
            result: "timeout",
            exitCode: null,
            spawnMs: Date.now() - startTime,
            stdout: parseFastPasteStdout(stdoutData),
          });
          this.safeLog("⏱️ Windows fast-paste timeout, falling back to nircmd/PowerShell");
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          this.pasteWithNircmdOrPowerShell(originalClipboard, ctx).then(resolve).catch(reject);
        }, 2000);
      }, PASTE_DELAYS.win32_fast);
    });
  }

  async pasteWithNircmdOrPowerShell(originalClipboard, ctx = {}) {
    const nircmdPath = this.getNircmdPath();
    if (nircmdPath) {
      return this.pasteWithNircmd(nircmdPath, originalClipboard, ctx);
    }
    return this.pasteWithPowerShell(originalClipboard, ctx);
  }

  async pasteWithNircmd(nircmdPath, originalClipboard, ctx = {}) {
    return new Promise((resolve, reject) => {
      const pasteDelay = PASTE_DELAYS.win32_nircmd;
      const restoreDelay = RESTORE_DELAYS.win32_nircmd;

      setTimeout(() => {
        let hasTimedOut = false;
        const startTime = Date.now();

        this.safeLog(`⚡ nircmd paste starting (delay: ${pasteDelay}ms)`);

        const pasteProcess = spawn(nircmdPath, ["sendkeypress", "ctrl+v"]);

        let errorOutput = "";

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);

          const elapsed = Date.now() - startTime;
          recordWindowsAttempt(ctx, {
            method: "nircmd",
            result: code === 0 ? "ok" : "exit_nonzero",
            exitCode: code,
            spawnMs: elapsed,
          });

          if (code === 0) {
            this.safeLog(`✅ nircmd paste success`, {
              elapsedMs: elapsed,
              restoreDelayMs: restoreDelay,
            });
            if (originalClipboard != null) {
              ctx.restoreDelayMs = restoreDelay;
              this._armWindowsRestore(ctx.reservation, originalClipboard, ctx.text, restoreDelay);
            }
            resolve();
          } else {
            this.safeLog(`❌ nircmd failed (code ${code}), falling back to PowerShell`, {
              elapsedMs: elapsed,
              stderr: errorOutput,
            });
            this.pasteWithPowerShell(originalClipboard, ctx).then(resolve).catch(reject);
          }
        });

        pasteProcess.on("error", (error) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);
          const elapsed = Date.now() - startTime;
          recordWindowsAttempt(ctx, {
            method: "nircmd",
            result: "spawn_error",
            exitCode: null,
            spawnMs: elapsed,
          });
          this.safeLog(`❌ nircmd error, falling back to PowerShell`, {
            elapsedMs: elapsed,
            error: error.message,
          });
          this.pasteWithPowerShell(originalClipboard, ctx).then(resolve).catch(reject);
        });

        const timeoutId = setTimeout(() => {
          hasTimedOut = true;
          const elapsed = Date.now() - startTime;
          recordWindowsAttempt(ctx, {
            method: "nircmd",
            result: "timeout",
            exitCode: null,
            spawnMs: elapsed,
          });
          this.safeLog(`⏱️ nircmd timeout, falling back to PowerShell`, { elapsedMs: elapsed });
          killProcess(pasteProcess, "SIGKILL");
          pasteProcess.removeAllListeners();
          this.pasteWithPowerShell(originalClipboard, ctx).then(resolve).catch(reject);
        }, 2000);
      }, pasteDelay);
    });
  }

  async pasteWithPowerShell(originalClipboard, ctx = {}) {
    return new Promise((resolve, reject) => {
      const pasteDelay = PASTE_DELAYS.win32_pwsh;
      const restoreDelay = RESTORE_DELAYS.win32_pwsh;

      setTimeout(() => {
        let hasTimedOut = false;
        const startTime = Date.now();

        this.safeLog(`🪟 PowerShell paste starting (delay: ${pasteDelay}ms)`);

        const pasteProcess = spawn("powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms');[System.Windows.Forms.SendKeys]::SendWait('^v')",
        ]);

        let errorOutput = "";

        pasteProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
        });

        pasteProcess.on("close", (code) => {
          if (hasTimedOut) return;
          clearTimeout(timeoutId);

          const elapsed = Date.now() - startTime;
          recordWindowsAttempt(ctx, {
            method: "powershell",
            result: code === 0 ? "ok" : "exit_nonzero",
            exitCode: code,
            spawnMs: elapsed,
          });

          if (code === 0) {
            this.safeLog(`✅ PowerShell paste success`, {
              elapsedMs: elapsed,
              restoreDelayMs: restoreDelay,
            });
            if (originalClipboard != null) {
              ctx.restoreDelayMs = restoreDelay;
              this._armWindowsRestore(ctx.reservation, originalClipboard, ctx.text, restoreDelay);
            }
            resolve();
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
          recordWindowsAttempt(ctx, {
            method: "powershell",
            result: "spawn_error",
            exitCode: null,
            spawnMs: elapsed,
          });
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
          recordWindowsAttempt(ctx, {
            method: "powershell",
            result: "timeout",
            exitCode: null,
            spawnMs: elapsed,
          });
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
    const { isWayland, xwaylandAvailable, isGnome, isKde, isWlroots, isHyprland } =
      getLinuxSessionInfo();
    const webContents = options.webContents;
    const originalPrimary = options.originalPrimary ?? null;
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
        setTimeout(() => {
          if (isWayland && originalClipboard.type === "text") {
            this._writeClipboardWayland(originalClipboard.data, webContents);
          } else {
            this._restoreClipboard(originalClipboard);
          }
        }, delay);
      }
      if (originalPrimary != null) {
        setTimeout(() => this._writePrimarySelection(originalPrimary), delay);
      }
    };

    const terminalClasses = [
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
    ];

    // Pre-detect the target window BEFORE our window takes focus or blurs,
    // so the fast-paste binary and fallback tools know where to send keystrokes.
    const preDetectTargetWindow = () => {
      if (!xdotoolExists || (isWayland && !xwaylandAvailable)) return null;
      try {
        const result = spawnSync("xdotool", ["getactivewindow"]);
        return result.status === 0 ? result.stdout.toString().trim() || null : null;
      } catch {
        return null;
      }
    };

    const preDetectWindowClass = (windowId) => {
      if (!xdotoolExists || (isWayland && !xwaylandAvailable)) return null;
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
      if (!xdotoolExists || (isWayland && !xwaylandAvailable)) return null;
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

    const targetWindowId = preDetectTargetWindow();
    let detectedWindowClass = preDetectWindowClass(targetWindowId);

    if (!detectedWindowClass && isKde) {
      detectedWindowClass = this._detectKdeWindowClass();
      if (detectedWindowClass) {
        debugLogger.debug("KDE window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    if (!detectedWindowClass && isHyprland) {
      detectedWindowClass = this._detectHyprlandWindowClass();
      if (detectedWindowClass) {
        debugLogger.debug("Hyprland window class detected", { detectedWindowClass }, "clipboard");
      }
    }

    const detectedWindowPid = preDetectWindowPid(targetWindowId);
    const detectedWindowComm = preDetectWindowComm(detectedWindowPid);
    const detectedIsElectron = preDetectIsElectron(detectedWindowPid);
    if (detectedIsElectron) {
      this.safeLog("🪟 Electron window detected, using Shift+Insert paste", {
        pid: detectedWindowPid,
        windowClass: detectedWindowClass,
      });
    }
    const windowSignals = [detectedWindowClass, detectedWindowComm].filter(Boolean);
    const signalsMatch = (needle) => windowSignals.some((signal) => signal.includes(needle));
    const detectedIsKonsole = signalsMatch("konsole");

    // Shift+Insert is the universal Linux paste shortcut — works in terminals and
    // GUI apps, and (unlike Ctrl+V) is not intercepted by TUI agents like Codex,
    // Claude Code, or OpenCode as "paste image". Use it whenever the target window
    // can't be classified, or for Konsole which silently drops simulated Ctrl+Shift+V.
    // Electron apps (VS Code, Cursor) host TUI terminals too, so route them to
    // Shift+Insert on any desktop environment, even when their class is detected.
    const useShiftInsert =
      detectedIsKonsole || detectedIsElectron || (isWayland && windowSignals.length === 0);

    // Konsole on X11 silently drops simulated Ctrl+Shift+V via XTest (a long-standing
    // focus/grab quirk), and the native fast-paste binary uses XTest. Route Konsole+X11
    // through the xdotool fallback instead, which sends shift+Insert with
    // windowactivate --sync and reliably reaches the target window.
    const skipFastPasteForKonsole = detectedIsKonsole && !isWayland;

    if (linuxFastPaste && !skipFastPasteForKonsole) {
      const earlyIsTerminal =
        windowSignals.length > 0 ? terminalClasses.some((term) => signalsMatch(term)) : false;
      const appendModeFlag = (args) => {
        if (useShiftInsert) args.push("--shift-insert");
        else if (earlyIsTerminal) args.push("--terminal");
      };

      const spawnFastPaste = (args, label) =>
        new Promise((resolve, reject) => {
          debugLogger.debug(
            `Attempting native linux-fast-paste (${label})`,
            {
              linuxFastPaste,
              args,
              targetWindowId,
              detectedWindowClass,
              detectedWindowComm,
              earlyIsTerminal,
            },
            "clipboard"
          );
          const proc = spawn(linuxFastPaste, args);
          let stderr = "";

          proc.stderr?.on("data", (data) => {
            stderr += data.toString();
          });

          let timedOut = false;
          const timeoutId = setTimeout(() => {
            timedOut = true;
            killProcess(proc, "SIGKILL");
          }, 2000);

          proc.on("close", (code) => {
            if (timedOut) return reject(new Error("linux-fast-paste timed out"));
            clearTimeout(timeoutId);
            if (code === 0) {
              resolve();
            } else {
              reject(
                new Error(
                  `linux-fast-paste exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`
                )
              );
            }
          });

          proc.on("error", (error) => {
            if (timedOut) return;
            clearTimeout(timeoutId);
            reject(error);
          });
        });

      if (isWayland) {
        const tryUinputPaste = async () => {
          const args = ["--uinput"];
          appendModeFlag(args);
          await spawnFastPaste(args, "uinput");
          this.safeLog("✅ Paste successful using native linux-fast-paste (uinput)");
          debugLogger.info(
            "Paste successful",
            { tool: "linux-fast-paste", method: "uinput", detectedWindowClass },
            "clipboard"
          );
          restoreClipboard();
        };

        const tryPortalPaste = async () => {
          const MAX_PORTAL_RETRIES = 3;
          for (let attempt = 0; attempt < MAX_PORTAL_RETRIES; attempt++) {
            try {
              const portalResult = await this._runPortalPaste(linuxFastPaste, {
                shiftInsert: useShiftInsert,
                terminal: earlyIsTerminal,
              });
              this.safeLog("✅ Paste successful using linux-fast-paste --portal (RemoteDesktop)");
              debugLogger.info(
                "Paste successful",
                { tool: "linux-fast-paste", method: "portal", token: !!portalResult },
                "clipboard"
              );
              restoreClipboard();
              return true;
            } catch (portalError) {
              if (portalError?.message === "portal-dismissed") {
                debugLogger.warn(
                  "Portal dialog dismissed without response, retrying",
                  { attempt: attempt + 1, maxRetries: MAX_PORTAL_RETRIES },
                  "clipboard"
                );
                continue;
              }
              if (portalError?.message === "portal-denied") {
                this.portalDenied = true;
                debugLogger.warn(
                  "User denied portal access, skipping portal for this session",
                  {},
                  "clipboard"
                );
              } else {
                debugLogger.warn(
                  "linux-fast-paste --portal failed, falling back",
                  { error: portalError?.message },
                  "clipboard"
                );
              }
              return false;
            }
          }
          return false;
        };

        // KDE with XWayland: portal first because clipboard and input are both
        // on X11. uinput causes clipboard desync (X11 clipboard vs Wayland input).
        // GNOME: uinput first because the portal often times out or shows a
        // confusing permission dialog, causing a 10s+ delay (issue #494).
        if (isKde && linuxFastPaste && !this.portalDenied) {
          if (await tryPortalPaste()) return "portal";
          try {
            await tryUinputPaste();
            return "uinput";
          } catch (uinputError) {
            debugLogger.warn("uinput paste failed", { error: uinputError?.message }, "clipboard");
          }
        } else if (isGnome && linuxFastPaste) {
          try {
            await tryUinputPaste();
            return "uinput";
          } catch (uinputError) {
            debugLogger.warn(
              "uinput paste failed on GNOME, trying portal",
              { error: uinputError?.message },
              "clipboard"
            );
          }
          if (!this.portalDenied && (await tryPortalPaste())) return "portal";
        } else {
          // Other compositors (wlroots, etc.): try uinput only
          try {
            await tryUinputPaste();
            return "uinput";
          } catch (uinputError) {
            debugLogger.warn("uinput paste failed", { error: uinputError?.message }, "clipboard");
          }
        }

        // XTest/XWayland fallback: works for XWayland apps on any Wayland compositor
        if (xwaylandAvailable) {
          const xtestArgs = [];
          if (targetWindowId) xtestArgs.push("--window", targetWindowId);
          appendModeFlag(xtestArgs);

          try {
            await spawnFastPaste(xtestArgs, "XTest/XWayland fallback");
            this.safeLog("✅ Paste successful using native linux-fast-paste (XTest/XWayland)");
            debugLogger.info(
              "Paste successful",
              { tool: "linux-fast-paste", method: "xtest-xwayland" },
              "clipboard"
            );
            restoreClipboard();
            return "xtest-xwayland";
          } catch (xtestError) {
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
          restoreClipboard();
          return "xtest";
        } catch (error) {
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

    // Terminals use Ctrl+Shift+V instead of Ctrl+V
    const isTerminal = () => {
      if (windowSignals.length === 0) return false;
      const isTerminalWindow = terminalClasses.some((term) => signalsMatch(term));
      if (isTerminalWindow) {
        this.safeLog(`🖥️ Terminal detected: ${windowSignals.join(" | ")}`);
      }
      return isTerminalWindow;
    };

    const inTerminal = isTerminal();
    const pasteKeys = useShiftInsert ? "shift+Insert" : inTerminal ? "ctrl+shift+v" : "ctrl+v";

    const canUseWtype = isWayland && isWlroots;
    const canUseYdotool = ydotoolDaemonRunning;
    const canUseXdotool = isWayland ? xwaylandAvailable && xdotoolExists : xdotoolExists;

    // windowactivate ensures the target window (not ours) receives the keystroke
    const xdotoolArgs = targetWindowId
      ? ["windowactivate", "--sync", targetWindowId, "key", pasteKeys]
      : ["key", pasteKeys];

    if (targetWindowId) {
      this.safeLog(
        `🎯 Targeting window ID ${targetWindowId} for paste (signals: ${windowSignals.join(" | ") || "none"})`
      );
    }

    // ydotool 0.1.x (Ubuntu 24.04) uses key names; 1.0.x uses raw keycodes
    // 29 = KEY_LEFTCTRL, 42 = KEY_LEFTSHIFT, 47 = KEY_V, 110 = KEY_INSERT
    const legacyYdotool = this._isYdotoolLegacy();
    let ydotoolArgs;
    if (useShiftInsert) {
      ydotoolArgs = legacyYdotool
        ? ["key", "shift+Insert"]
        : ["key", "42:1", "110:1", "110:0", "42:0"];
    } else if (inTerminal) {
      ydotoolArgs = legacyYdotool
        ? ["key", "ctrl+shift+v"]
        : ["key", "29:1", "42:1", "47:1", "47:0", "42:0", "29:0"];
    } else {
      ydotoolArgs = legacyYdotool ? ["key", "ctrl+v"] : ["key", "29:1", "47:1", "47:0", "29:0"];
    }

    let wtypeArgs;
    if (useShiftInsert) {
      wtypeArgs = ["-M", "shift", "-k", "Insert", "-m", "shift"];
    } else if (inTerminal) {
      wtypeArgs = ["-M", "ctrl", "-M", "shift", "-k", "v", "-m", "shift", "-m", "ctrl"];
    } else {
      wtypeArgs = ["-M", "ctrl", "-k", "v", "-m", "ctrl"];
    }
    const wtypeEntry = canUseWtype ? [{ cmd: "wtype", args: wtypeArgs }] : [];
    const xdotoolEntry = canUseXdotool ? [{ cmd: "xdotool", args: xdotoolArgs }] : [];
    const ydotoolEntry = canUseYdotool ? [{ cmd: "ydotool", args: ydotoolArgs }] : [];

    // Compositor-aware priority ordering
    let candidates;
    if (!isWayland) {
      // X11: xdotool is native and needs no daemon; ydotool as fallback
      candidates = [...xdotoolEntry, ...ydotoolEntry];
    } else if (isWlroots) {
      // wlroots (Sway, Hyprland, etc.): wtype is native; then xdotool for XWayland; ydotool last
      candidates = [...wtypeEntry, ...xdotoolEntry, ...ydotoolEntry];
    } else {
      // GNOME, KDE, or unknown Wayland: ydotool (uinput) works for all windows; xdotool for XWayland only
      candidates = [...ydotoolEntry, ...xdotoolEntry, ...wtypeEntry];
    }

    const available = candidates.filter((c) => this.commandExists(c.cmd));

    debugLogger.debug(
      "Available paste tools",
      {
        candidateTools: candidates.map((c) => c.cmd),
        availableTools: available.map((c) => c.cmd),
        targetWindowId,
        detectedWindowClass,
        detectedWindowComm,
        inTerminal,
        useShiftInsert,
        pasteKeys,
      },
      "clipboard"
    );

    const pasteWith = (tool) =>
      new Promise((resolve, reject) => {
        const delay = isWayland ? 0 : PASTE_DELAYS.linux;

        setTimeout(() => {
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
              restoreClipboard();
              resolve();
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
        await pasteWith(tool);
        this.safeLog(`✅ Paste successful using ${tool.cmd}`);
        debugLogger.info("Paste successful", { tool: tool.cmd }, "clipboard");
        return tool.cmd;
      } catch (error) {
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
    if (inTerminal && xdotoolExists && !isWayland) {
      debugLogger.debug(
        "Trying xdotool type fallback for terminal",
        {
          textLength: clipboard.readText().length,
          targetWindowId,
        },
        "clipboard"
      );
      this.safeLog("🔄 Trying xdotool type fallback for terminal...");
      const textToType = clipboard.readText();
      const typeArgs = targetWindowId
        ? ["windowactivate", "--sync", targetWindowId, "type", "--clearmodifiers", "--", textToType]
        : ["type", "--clearmodifiers", "--", textToType];

      try {
        await pasteWith({ cmd: "xdotool", args: typeArgs });
        this.safeLog("✅ Paste successful using xdotool type fallback");
        debugLogger.info("Terminal paste successful via xdotool type", {}, "clipboard");
        return "xdotool-type";
      } catch (error) {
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

  async checkAccessibilityPermissions(silent = false) {
    if (process.platform !== "darwin") return true;

    if (!silent) {
      const now = Date.now();
      if (now < this.accessibilityCache.expiresAt && this.accessibilityCache.value !== null) {
        return this.accessibilityCache.value;
      }
    }

    const allowed = systemPreferences.isTrustedAccessibilityClient(false);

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
    if (isStuckPermission) {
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
    const settingsCommands = [
      ["open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]],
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

  async writeClipboard(text, webContents = null) {
    if (process.platform === "linux" && this._isWayland()) {
      this._writeClipboardWayland(text, webContents);
    } else {
      clipboard.writeText(text);
    }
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

    const { isWayland, xwaylandAvailable, isGnome, isKde, isWlroots } = getLinuxSessionInfo();
    const linuxFastPaste = this.resolveLinuxFastPasteBinary();
    const hasNativeBinary = !!linuxFastPaste;

    const tools = [];
    const canUseWtype = isWayland && isWlroots;
    const canUseYdotool = this.commandExists("ydotool") && this._isYdotoolDaemonRunning();
    const canUseXdotool = !isWayland || xwaylandAvailable;

    if (!isWayland) {
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    } else if (isWlroots) {
      if (canUseWtype && this.commandExists("wtype")) tools.push("wtype");
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
    } else {
      if (canUseXdotool && this.commandExists("xdotool")) tools.push("xdotool");
      if (canUseYdotool) tools.push("ydotool");
      if (canUseWtype && this.commandExists("wtype")) tools.push("wtype");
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
    } else if (isWayland && hasNativeBinary && !hasUinput && tools.length === 0) {
      recommendedInstall = "usermod -aG input $USER";
    }

    return {
      platform: "linux",
      available,
      method: nativeBinaryUsable
        ? isWayland && hasUinput
          ? "uinput"
          : "xtest"
        : available
          ? tools[0]
          : null,
      requiresPermission: false,
      isWayland,
      xwaylandAvailable,
      hasNativeBinary,
      hasUinput,
      tools,
      recommendedInstall,
    };
  }
}

module.exports = ClipboardManager;
