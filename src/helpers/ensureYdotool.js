const fs = require("fs");
const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);
const { dialog } = require("electron");
const { getLinuxSessionInfo } = require("./linuxSession");

function getLogger() {
  return require("./debugLogger");
}

async function runCommand(file, args, timeout = 5000) {
  try {
    const { stdout } = await execFileAsync(file, args, { timeout });
    return stdout.trim();
  } catch {
    return "";
  }
}

function pathAccessible(file, mode) {
  return fs.promises.access(file, mode).then(
    () => true,
    () => false
  );
}

function commandExists(name) {
  return runCommand("which", [name]).then(Boolean);
}

async function isYdotooldRunning() {
  const [ydotooldService, ydotoolService, pgrepOutput] = await Promise.all([
    runCommand("systemctl", ["--user", "is-active", "ydotoold"]),
    runCommand("systemctl", ["--user", "is-active", "ydotool"]),
    runCommand("pgrep", ["-x", "ydotoold"]),
  ]);
  return ydotooldService === "active" || ydotoolService === "active" || Boolean(pgrepOutput);
}

function serviceFileExists() {
  const home = os.homedir();
  const paths = [
    "/usr/lib/systemd/user/ydotoold.service",
    "/usr/lib/systemd/user/ydotool.service",
    `${home}/.config/systemd/user/ydotoold.service`,
    `${home}/.config/systemd/user/ydotool.service`,
  ];
  return Promise.all(paths.map((file) => pathAccessible(file))).then((results) =>
    results.some(Boolean)
  );
}

function isUinputAccessible() {
  return pathAccessible("/dev/uinput", fs.constants.W_OK);
}

function userInInputGroup() {
  return runCommand("groups", []).then((groups) => groups.split(/\s+/).includes("input"));
}

async function hasUdevUinputRule() {
  for (const dir of ["/etc/udev/rules.d", "/usr/lib/udev/rules.d", "/lib/udev/rules.d"]) {
    for (const file of await fs.promises.readdir(dir).catch(() => [])) {
      if (!file.endsWith(".rules")) continue;
      const rule = await fs.promises.readFile(`${dir}/${file}`, "utf8").catch(() => "");
      if (rule.includes("uinput")) return true;
    }
  }
  return false;
}

async function detectNixOS() {
  return (
    (await pathAccessible("/etc/NIXOS")) ||
    /^ID=("?)nixos\1$/m.test(await fs.promises.readFile("/etc/os-release", "utf8").catch(() => ""))
  );
}

// Paste methods the compositor offers without ydotool: the GNOME/KDE
// RemoteDesktop portal, wtype on wlroots, and Hyprland's sendshortcut.
const COMPOSITOR_PASTE_TOOLS = ["portal", "wtype", "hyprland-sendshortcut"];

function hasCompositorPaste(pasteTools) {
  return !!pasteTools?.tools?.some((tool) => COMPOSITOR_PASTE_TOOLS.includes(tool));
}

// checkPasteTools is ClipboardManager.checkPasteTools, passed in so this module
// stays free of the clipboard manager.
async function ensureYdotool({ checkPasteTools } = {}) {
  if (process.platform !== "linux") return;

  const sessionType = (process.env.XDG_SESSION_TYPE || "").toLowerCase();
  if (sessionType !== "wayland" && !process.env.WAYLAND_DISPLAY) return;

  const log = getLogger();

  const [hasYdotool, hasYdotoold, daemonRunning, hasService, hasUinput, hasGroup] =
    await Promise.all([
      commandExists("ydotool"),
      commandExists("ydotoold"),
      isYdotooldRunning(),
      serviceFileExists(),
      isUinputAccessible(),
      userInInputGroup(),
    ]);

  log.debug(
    "ydotool check",
    { hasYdotool, hasYdotoold, daemonRunning, hasService, hasUinput, hasGroup },
    "clipboard"
  );

  // Everything is fine
  if (hasYdotool && hasYdotoold && daemonRunning && hasUinput) {
    log.debug("ydotool fully configured", {}, "clipboard");
    return;
  }

  // If the service exists and daemon is just not running, try to start it
  if (hasYdotoold && hasService && !daemonRunning) {
    for (const unit of ["ydotoold", "ydotool"]) {
      await runCommand("systemctl", ["--user", "start", unit], 10000);
      if (await isYdotooldRunning()) {
        log.info("ydotoold daemon started", {}, "clipboard");
        return;
      }
    }
  }

  // Something is missing — build an informative message
  const missing = [];

  if (!hasYdotool) {
    missing.push("- ydotool is not installed. Install it with your package manager.");
  }
  if (!hasYdotoold) {
    missing.push(
      "- ydotoold (daemon) is not installed. On Ubuntu/Pop!_OS: sudo apt install ydotoold. On Arch: included in the ydotool package."
    );
  }
  if (!hasUinput) {
    missing.push(
      '- /dev/uinput is not accessible. Add a udev rule:\n  echo \'KERNEL=="uinput", GROUP="input", MODE="0660", TAG+="uaccess"\' | sudo tee /etc/udev/rules.d/70-uinput.rules\n  sudo udevadm control --reload-rules && sudo udevadm trigger /dev/uinput'
    );
  }
  if (!hasGroup) {
    missing.push(
      "- Your user is not in the 'input' group. Run: sudo usermod -aG input $USER\n  (requires logout/login to take effect)"
    );
  }
  if (hasYdotoold && !hasService) {
    missing.push(
      "- No systemd service found for ydotoold. Enable it with:\n  systemctl --user enable ydotoold && systemctl --user start ydotoold"
    );
  }
  if (hasYdotoold && hasService && !daemonRunning) {
    missing.push(
      "- ydotoold service exists but is not running. Start it with:\n  systemctl --user start ydotoold"
    );
  }

  if (missing.length > 0) {
    // ydotool is only a fallback when the compositor already pastes for us, so
    // warning about it at every start just nags users who chose not to grant
    // /dev/uinput access.
    if (hasCompositorPaste(checkPasteTools?.())) {
      log.debug("ydotool setup incomplete, compositor paste available", {}, "clipboard");
      return;
    }

    const detail = missing.join("\n\n");
    log.warn("ydotool setup incomplete", { missing: missing.length }, "clipboard");

    dialog.showMessageBox({
      type: "warning",
      title: "Wayland Paste Setup",
      message: "ydotool is not fully configured. Auto-paste on Wayland may not work.",
      detail: `The following issues were detected:\n\n${detail}\n\nAfter fixing, restart OpenWhispr.`,
    });
  }
}

async function getYdotoolStatus() {
  const { isWayland, isKde, isWlroots, isCosmic, requiresWlCopy } = getLinuxSessionInfo();
  const isLinux = process.platform === "linux";
  const status = {
    isLinux,
    isWayland,
    isKde,
    isWlroots,
    isCosmic,
    requiresWlCopy,
    hasWlCopy: false,
    hasYdotool: false,
    hasYdotoold: false,
    hasWtype: false,
    daemonRunning: false,
    hasService: false,
    hasUinput: false,
    hasUdevRule: false,
    hasGroup: false,
    isNixOS: false,
  };
  if (!isLinux || !isWayland) return status;

  const [
    hasYdotool,
    hasYdotoold,
    hasWtype,
    hasWlCopy,
    daemonRunning,
    hasService,
    hasUinput,
    hasUdevRule,
    hasGroup,
    nixOS,
  ] = await Promise.all([
    commandExists("ydotool"),
    commandExists("ydotoold"),
    commandExists("wtype"),
    (requiresWlCopy || isKde) && commandExists("wl-copy"),
    isYdotooldRunning(),
    serviceFileExists(),
    isUinputAccessible(),
    hasUdevUinputRule(),
    userInInputGroup(),
    detectNixOS(),
  ]);
  return {
    ...status,
    hasWlCopy: !!hasWlCopy,
    hasYdotool,
    hasYdotoold,
    hasWtype,
    daemonRunning,
    hasService,
    hasUinput,
    hasUdevRule,
    hasGroup,
    isNixOS: nixOS,
  };
}

module.exports = { ensureYdotool, getYdotoolStatus, hasCompositorPaste };
