const path = require("path");
const { SANDBOX_REPAIRED_FLAG, getRelaunchOptions } = require("./autoStartPolicy");
const { formatExitCode, isWindowsCodeIntegrityExitCode } = require("./whisperGpuFailureReason");

// On Windows, Chromium's sandboxed processes (the renderer, the GPU process,
// the network service) can be stopped before the first window shows anything,
// and startup then fails with nothing more than ERR_FAILED (-2) for a file that
// is there (#2555). The known cause is an install folder that doesn't grant
// ALL RESTRICTED APPLICATION PACKAGES read access, which Electron asks every
// installer to add (electron/electron#49143): a per-user install under
// %LOCALAPPDATA% inherits that folder's ACL, and AppContainer SIDs other apps
// leave there break the sandbox's token. The installer now adds the grant on
// every install and update (resources/nsis/installer.nsh); this module explains
// the failure, offers the same grant as a repair, and never turns the sandbox off.
//
// Kept free of Electron so the whole flow runs under node:test.

// Keep in sync with OW_RESTRICTED_APP_PACKAGES_GRANT in resources/nsis/installer.nsh.
const RESTRICTED_APP_PACKAGES_GRANT = "*S-1-15-2-2:(OI)(CI)(RX)";
const SANDBOX_HELP_URL =
  "https://github.com/OpenWhispr/openwhispr/blob/main/TROUBLESHOOTING.md#windows-sandbox-startup-error";
// What windowManager.createMainWindow() tags its first load's error with.
const MAIN_WINDOW_LOAD_STAGE = "main-window-load";
const ERR_FAILED = -2;
const ICACLS_TIMEOUT_MS = 60_000;
const MAX_RECORDED_EXITS = 20;
const MAX_REASON_LENGTH = 200;
const MAX_FLOW_STEPS = 50;

// Collects how Chromium's child processes ended while the app starts. The
// renderer's exit is reported after loadFile() has already failed, so the
// failure handler can wait a moment for it.
function createProcessExitRecorder({ onRecord } = {}) {
  const exits = [];
  const rendererWaiters = new Set();
  let closed = false;

  const releaseWaiters = () => {
    for (const release of [...rendererWaiters]) release();
  };

  return {
    record(details) {
      if (closed || !details || details.reason === "clean-exit") return;
      if (exits.length >= MAX_RECORDED_EXITS) return;
      const exit = {};
      for (const field of ["type", "reason", "exitCode", "name", "serviceName"]) {
        if (details[field] !== undefined && details[field] !== null) exit[field] = details[field];
      }
      exits.push(exit);
      try {
        onRecord?.(exit);
      } catch {
        // Recording must never get in the way of startup.
      }
      if (exit.type === "Renderer") releaseWaiters();
    },
    list() {
      return exits.map((exit) => ({ ...exit }));
    },
    waitForRenderer(ms) {
      if (closed || exits.some((exit) => exit.type === "Renderer")) return Promise.resolve();
      return new Promise((resolve) => {
        let timer = null;
        const release = () => {
          clearTimeout(timer);
          rendererWaiters.delete(release);
          resolve();
        };
        timer = setTimeout(release, ms);
        rendererWaiters.add(release);
      });
    },
    // Once the app is up, later exits are no longer startup evidence.
    close() {
      closed = true;
      releaseWaiters();
    },
  };
}

// Windows exit codes are unsigned 32-bit values that Electron reports signed:
// -2147483645 is 0x80000003, a breakpoint (a failed CHECK in a sandboxed child).
function toUnsignedExitCode(exitCode) {
  return Number.isInteger(exitCode) && exitCode < 0 ? exitCode >>> 0 : exitCode;
}

function describeProcessExit(exit = {}) {
  const type = exit.type || "Unknown";
  const name = exit.name || exit.serviceName;
  const exitCode = toUnsignedExitCode(exit.exitCode);
  return {
    process: name && name !== type ? `${type} (${name})` : type,
    reason: exit.reason || "unknown",
    exitCode: Number.isInteger(exitCode) ? formatExitCode(exitCode) : "?",
  };
}

// ERR_FAILED alone is enough to show diagnostics, not to change permissions.
function classifyStartupFailure({ platform, error, exits = [] }) {
  if (platform !== "win32" || error?.startupStage !== MAIN_WINDOW_LOAD_STAGE) return null;
  if (error.errno !== ERR_FAILED) return null;
  return { exits };
}

// Match the breakpoint crash reported in #2555. A utility exit or an
// out-of-memory renderer is not evidence of a missing install-folder grant.
function hasPermissionCrash(exits) {
  return exits.some(
    ({ type, reason, exitCode }) =>
      (type === "GPU" || type === "Renderer") &&
      reason === "crashed" &&
      toUnsignedExitCode(exitCode) === 0x80000003
  );
}

// Smart App Control or an App Control policy, not the folder's ACL.
function hasCodeIntegrityExit(exits = []) {
  return exits.some(
    (exit) =>
      exit.reason === "integrity-failure" ||
      isWindowsCodeIntegrityExitCode(toUnsignedExitCode(exit.exitCode))
  );
}

function icaclsPath(env = process.env) {
  return path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
}

function icaclsGrantArgs(dir) {
  return [dir, "/grant", RESTRICTED_APP_PACKAGES_GRANT, "/Q"];
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// People screenshot startup errors into public issues, and these folders are
// usually named after their owner. Longest first, so %LOCALAPPDATA% wins over
// %USERPROFILE%.
const USER_PATH_VARIABLES = ["USERDATA", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME"];

function redactUserPaths(text, env = process.env) {
  if (typeof text !== "string" || !text) return text;
  let result = text;
  for (const name of USER_PATH_VARIABLES) {
    const root = typeof env[name] === "string" ? env[name].replace(/[\\/]+$/, "") : "";
    if (!root) continue;
    const slashed = root.replace(/\\/g, "/");
    // A load error can carry Chromium's file URL, which percent-encodes a
    // space or a non-ASCII letter in the user's name.
    const encoded = encodeURI(slashed).replaceAll("#", "%23").replaceAll("?", "%3F");
    for (const variant of new Set([root, slashed, encoded])) {
      result = result.replace(
        new RegExp(`${escapeRegExp(variant)}(?=[\\\\/'"\\s]|$)`, "gi"),
        `%${name}%`
      );
    }
  }
  return result;
}

// Quoted for cmd and PowerShell alike: PowerShell reads the unquoted
// parentheses as an expression.
function manualRepairCommand(dir) {
  return `icacls "${dir}" /grant "${RESTRICTED_APP_PACKAGES_GRANT}"`;
}

function normalizeWindowsPath(dir) {
  return path.win32.normalize(dir).replace(/\\+$/, "").toLowerCase();
}

// Program Files already grants the sandbox's SIDs, and changing it needs an
// administrator, so a repair from there can't help.
function isUnderProgramFiles(dir, env = process.env) {
  if (typeof dir !== "string" || !dir) return false;
  const target = normalizeWindowsPath(dir);
  return ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"].some((name) => {
    const root = env[name];
    if (typeof root !== "string" || !root) return false;
    const normalizedRoot = normalizeWindowsPath(root);
    return target === normalizedRoot || target.startsWith(`${normalizedRoot}\\`);
  });
}

function trimReason(text) {
  const reason = String(text)
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return reason.length > MAX_REASON_LENGTH
    ? `${reason.slice(0, MAX_REASON_LENGTH - 1).trimEnd()}…`
    : reason;
}

// icacls exits with the Win32 error it hit.
const ERROR_ACCESS_DENIED = 5;

// icacls's own message, for the log only. Piped, it writes in the console's
// OEM code page (CP850, CP866, CP932, …), which can't be decoded reliably, so
// only a plain-ASCII message is kept. Its first line echoes the folder as
// "<path>: <message>"; a Windows path holds no ": " (the drive's colon is
// followed by a backslash), so cutting at the first one drops the user's name.
function icaclsMessage(error) {
  const line = [error?.stderr, error?.stdout]
    .map((stream) => (stream ? Buffer.from(stream).toString("latin1") : ""))
    .join("\n")
    .split(/\r?\n/)
    .map((text) => text.trim())
    .find(Boolean);
  if (!line) return null;
  const separator = line.indexOf(": ");
  const message = (separator === -1 ? line : line.slice(separator + 2)).trim();
  return /^[\x20-\x7E]+$/.test(message) ? message : null;
}

// What went wrong, as a kind the dialog can put in the user's language
// (describeRepairFailure), plus an English line for the log.
function describeIcaclsFailure(error) {
  if (error?.code === "ETIMEDOUT") {
    return { failure: { kind: "timedOut" }, reason: "timed out" };
  }
  if (!Number.isInteger(error?.status)) {
    const code = typeof error?.code === "string" ? error.code : "unknown";
    return {
      failure: { kind: "couldNotRun", code },
      reason: `could not run icacls (${code})`,
    };
  }
  const message = icaclsMessage(error);
  return {
    failure: {
      kind: error.status === ERROR_ACCESS_DENIED ? "accessDenied" : "exitCode",
      exitCode: error.status,
    },
    reason: trimReason(`exit code ${error.status}${message ? `: ${message}` : ""}`),
  };
}

// Synchronous on purpose: while it runs, nothing else on the main thread can
// act on a sandboxed process's crash and end the app under the dialog.
function repairInstallFolderPermissions({ installDir, execFileSyncImpl, env = process.env }) {
  try {
    execFileSyncImpl(icaclsPath(env), icaclsGrantArgs(installDir), {
      timeout: ICACLS_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, ...describeIcaclsFailure(error) };
  }
}

function describeRepairFailure(t, failure) {
  switch (failure?.kind) {
    case "timedOut":
      return t("startup.sandboxError.repairFailed.reasons.timedOut");
    case "couldNotRun":
      return t("startup.sandboxError.repairFailed.reasons.couldNotRun", { code: failure.code });
    case "accessDenied":
      return t("startup.sandboxError.repairFailed.reasons.accessDenied");
    case "exitCode":
      return t("startup.sandboxError.repairFailed.reasons.exitCode", {
        exitCode: failure.exitCode,
      });
    default:
      return null;
  }
}

// The relaunch after a repair carries a flag so that, if the folder wasn't the
// cause, the next failure says so instead of offering the same repair again.
function relaunchArgsAfterRepair({ argv, protocol, canResumeLink }) {
  const { args } = getRelaunchOptions({ argv, protocol });
  // The initial window failed before startApp could dispatch its first URL.
  const link = argv.slice(1).find((arg) => arg.startsWith(`${protocol}://`));
  if (link && canResumeLink?.(link)) args.push(link);
  return [...args, SANDBOX_REPAIRED_FLAG];
}

function buttonLabel(t, action) {
  switch (action) {
    case "repair":
      return t("startup.sandboxError.buttons.repair");
    case "help":
      return t("startup.sandboxError.buttons.help");
    case "copy":
      return t("startup.sandboxError.buttons.copyCommand");
    default:
      return t("startup.sandboxError.buttons.quit");
  }
}

function dialogOptions({ t, message, detail, actions }) {
  return {
    options: {
      type: "error",
      title: t("startup.sandboxError.title"),
      message,
      detail,
      buttons: actions.map((action) => buttonLabel(t, action)),
      defaultId: 0,
      // Esc and the close box answer with cancelId; they must never repair.
      cancelId: actions.indexOf("quit"),
      noLink: true,
    },
    actions,
  };
}

function buildSandboxFailureDialog({
  t,
  error,
  exits = [],
  logPath,
  canRepair,
  afterRepair,
  codeIntegrity,
  programFiles,
  env = process.env,
}) {
  const permissionCrash = hasPermissionCrash(exits);
  const explanation = [];
  if (afterRepair) explanation.push(t("startup.sandboxError.afterRepair.detail"));
  if (codeIntegrity) {
    explanation.push(t("startup.sandboxError.codeIntegrityHint"));
  } else if (!afterRepair && programFiles) {
    explanation.push(t("startup.sandboxError.programFilesHint"));
  } else if (!afterRepair && permissionCrash) {
    explanation.push(
      t("startup.sandboxError.cause"),
      canRepair ? t("startup.sandboxError.repairHint") : t("startup.sandboxError.reinstallHint")
    );
  }
  const processLines = exits.length
    ? [
        t("startup.sandboxError.processes"),
        ...exits.map((exit) => t("startup.sandboxError.processLine", describeProcessExit(exit))),
      ]
    : [t("startup.sandboxError.noProcesses")];
  const errorText = redactUserPaths(String(error?.message || error || ""), env);
  const detail = [
    explanation.join(" "),
    processLines.join("\n"),
    [
      errorText ? t("startup.sandboxError.error", { error: errorText }) : null,
      logPath ? t("startup.sandboxError.logPath", { path: redactUserPaths(logPath, env) }) : null,
    ]
      .filter(Boolean)
      .join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
  const actions = [canRepair && permissionCrash ? "repair" : null, "help", "quit"].filter(Boolean);
  return dialogOptions({
    t,
    message: afterRepair
      ? t("startup.sandboxError.afterRepair.message")
      : permissionCrash || codeIntegrity
        ? t("startup.sandboxError.message")
        : t("startup.error.title"),
    detail,
    actions,
  });
}

function buildRepairFailedDialog({ t, command, reason }) {
  const detail = [
    `${t("startup.sandboxError.repairFailed.detail")}\n\n${command}`,
    t("startup.sandboxError.repairFailed.reinstall"),
    reason ? t("startup.sandboxError.repairFailed.reason", { reason }) : null,
  ]
    .filter(Boolean)
    .join("\n\n");
  return dialogOptions({
    t,
    message: t("startup.sandboxError.repairFailed.message"),
    detail,
    actions: ["copy", "help", "quit"],
  });
}

function attempt(effect) {
  try {
    const result = effect();
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // Help and Copy are conveniences; the dialog comes back either way.
  }
}

// Shows the failure until the user quits or a repair succeeds. Returns
// "relaunch" after a successful repair and "quit" otherwise.
function runSandboxFailureFlow({
  t,
  error,
  exits = [],
  logPath,
  canRepair,
  afterRepair,
  codeIntegrity,
  programFiles,
  installDir,
  env = process.env,
  showMessageBoxSync,
  openHelp,
  writeClipboard,
  repair,
  onRepairResult,
}) {
  let failedRepair = null;
  for (let step = 0; step < MAX_FLOW_STEPS; step += 1) {
    const { options, actions } = failedRepair
      ? buildRepairFailedDialog({
          t,
          // The dialog hides the user's name; the copied command is the real
          // path, so it also works in PowerShell, which doesn't expand %VAR%.
          command: manualRepairCommand(redactUserPaths(installDir, env)),
          reason: describeRepairFailure(t, failedRepair.failure),
        })
      : buildSandboxFailureDialog({
          t,
          error,
          exits,
          logPath,
          canRepair,
          afterRepair,
          codeIntegrity,
          programFiles,
          env,
        });
    const action = actions[showMessageBoxSync(options)];
    if (action === "help") {
      attempt(openHelp);
      continue;
    }
    if (action === "copy") {
      attempt(() => writeClipboard(manualRepairCommand(installDir)));
      continue;
    }
    if (action === "repair") {
      let result;
      try {
        result = repair();
      } catch (repairError) {
        result = { ok: false, reason: trimReason(repairError?.message || "unknown error") };
      }
      attempt(() => onRepairResult?.(result));
      if (result?.ok) return "relaunch";
      failedRepair = result || { ok: false };
      continue;
    }
    return "quit";
  }
  return "quit";
}

module.exports = {
  ERR_FAILED,
  ICACLS_TIMEOUT_MS,
  MAIN_WINDOW_LOAD_STAGE,
  MAX_RECORDED_EXITS,
  RESTRICTED_APP_PACKAGES_GRANT,
  SANDBOX_HELP_URL,
  SANDBOX_REPAIRED_FLAG,
  buildRepairFailedDialog,
  buildSandboxFailureDialog,
  classifyStartupFailure,
  createProcessExitRecorder,
  describeProcessExit,
  hasCodeIntegrityExit,
  icaclsGrantArgs,
  icaclsPath,
  isUnderProgramFiles,
  manualRepairCommand,
  redactUserPaths,
  relaunchArgsAfterRepair,
  describeRepairFailure,
  repairInstallFolderPermissions,
  runSandboxFailureFlow,
};
