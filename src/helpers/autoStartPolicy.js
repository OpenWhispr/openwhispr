// Launch-at-login and relaunch decisions, kept free of Electron so they can be unit-tested.
//
// A login launch should come up in the tray, and Windows has no way to ask for
// that (macOS' openAsHidden is macOS-only and a no-op on macOS 13+). So the login
// item carries a flag we read back at startup. Linux puts the same flag on the
// autostart entry's Exec line; macOS reports it through wasOpenedAtLogin.

const HIDDEN_LAUNCH_FLAG = "--hidden";
// Set on the relaunch after a Windows sandbox permission repair (#2555,
// windowsSandboxStartup.js), so a failure that survives the repair isn't
// offered the same repair again.
const SANDBOX_REPAIRED_FLAG = "--openwhispr-permissions-repaired";
const BASE_WINDOWS_APP_ID = "com.gizmolabs.openwhispr";

function isCanonicalWindowsLaunchItemName(name, canonicalName) {
  if (!name) return false;
  if (canonicalName) return name === canonicalName;
  return name === BASE_WINDOWS_APP_ID || name.startsWith(`${BASE_WINDOWS_APP_ID}.`);
}

// getLoginItemSettings compares the registry value against `"exe" args` verbatim,
// so reads have to pass exactly what writes did or openAtLogin is always false.
function getLoginItemArgs(platform) {
  return platform === "win32" ? [HIDDEN_LAUNCH_FLAG] : [];
}

// Electron 43's GetLoginItemSettingsHelper parses options.path (or process.execPath
// when omitted) with CommandLine::FromString().GetProgram(), which splits an unquoted
// path such as `C:\Program Files\OpenWhispr\OpenWhispr.exe` at the space (`C:\Program`)
// and false-matches unrelated unquoted Program Files Run entries (#3763). Surrounding
// quotes preserve the full path there and are stripped by FormatCommandLineString.
function quoteWindowsExecPath(execPath) {
  if (!execPath) return undefined;
  return execPath.startsWith('"') && execPath.endsWith('"') ? execPath : `"${execPath}"`;
}

function getLoginItemOptions(platform, execPath) {
  const args = getLoginItemArgs(platform);
  if (platform !== "win32") return { args };
  const quotedPath = quoteWindowsExecPath(execPath);
  return quotedPath ? { path: quotedPath, args } : { args };
}

// For the platforms setLoginItemSettings covers: win32 and darwin.
function resolveAutoStartState({ platform, loginItemSettings }) {
  if (platform === "win32") {
    // openAtLogin only checks whether the Run entry matches this executable and
    // args; it ignores Explorer's StartupApproved key, which is what Task Manager
    // writes when a user disables a startup app. Only this field covers both.
    return { enabled: !!loginItemSettings.executableWillLaunchAtLogin, requiresApproval: false };
  }
  return {
    enabled: !!loginItemSettings.openAtLogin,
    // macOS 13+ routes login items through SMAppService, which can register an
    // item and still leave it awaiting approval in System Settings. Unsurfaced,
    // that just looks like a toggle that will not stick.
    requiresApproval: loginItemSettings.status === "requires-approval",
  };
}

// An entry written before this build carries no flag, so it no longer matches what
// we write and reads as disabled while still launching the app with its window
// showing. Rewriting reuses the same registry value name, so it re-points that
// entry rather than adding a second one.
function needsHiddenFlagMigration({ platform, loginItemSettings }) {
  if (platform !== "win32") return false;
  if (!loginItemSettings.executableWillLaunchAtLogin || loginItemSettings.openAtLogin) {
    return false;
  }
  // Machine-wide (HKLM) Run entries cannot be rewritten through HKCU; migrating
  // when no user-scope entry is enabled would create a duplicate HKCU entry.
  if (Array.isArray(loginItemSettings.launchItems)) {
    return loginItemSettings.launchItems.some((item) => item?.scope === "user" && item.enabled);
  }
  return true;
}

function getUserLaunchItemNames(loginItemSettings) {
  if (!Array.isArray(loginItemSettings?.launchItems)) return [];
  return [
    ...new Set(
      loginItemSettings.launchItems
        .filter((item) => item?.scope === "user" && item.name)
        .map((item) => item.name)
    ),
  ];
}

function getNonCanonicalUserLaunchItemNames(loginItemSettings, canonicalName) {
  return getUserLaunchItemNames(loginItemSettings).filter(
    (name) => !isCanonicalWindowsLaunchItemName(name, canonicalName)
  );
}

// User-scope Run entries left under a legacy value name (anything other than the
// AppUserModelId entry writeLoginItem(true) just wrote).
function getDuplicateMigratedLaunchItemNames({ beforeSettings, afterSettings, canonicalName }) {
  if (!afterSettings?.openAtLogin) return [];
  const afterUserItems = (afterSettings?.launchItems || []).filter(
    (item) => item?.scope === "user" && item.name
  );
  if (afterUserItems.length <= 1) return [];
  const hasHiddenFlag = (item) =>
    Array.isArray(item?.args) && item.args.includes(HIDDEN_LAUNCH_FLAG);
  const nonCanonicalFromBefore = (beforeSettings?.launchItems || [])
    .filter(
      (item) =>
        item?.scope === "user" &&
        item.name &&
        !isCanonicalWindowsLaunchItemName(item.name, canonicalName) &&
        hasHiddenFlag(item)
    )
    .map((item) => item.name);
  const nonCanonicalFromAfter = afterUserItems
    .filter(
      (item) => !isCanonicalWindowsLaunchItemName(item.name, canonicalName) && !hasHiddenFlag(item)
    )
    .map((item) => item.name);
  return [...new Set([...nonCanonicalFromBefore, ...nonCanonicalFromAfter])];
}

// Whether the session started this process rather than the user.
function wasLaunchedHidden({ platform, argv, loginItemSettings }) {
  if (platform === "darwin") return !!loginItemSettings?.wasOpenedAtLogin;
  return Array.isArray(argv) && argv.slice(1).includes(HIDDEN_LAUNCH_FLAG);
}

// Second-instance launches only expose the incoming process's argv; macOS login
// launches use wasOpenedAtLogin on the primary process rather than a CLI flag.
function wasSecondInstanceHidden({ platform, argv }) {
  if (platform === "darwin" || !Array.isArray(argv)) return false;
  return argv.slice(1).includes(HIDDEN_LAUNCH_FLAG);
}

// A relaunch must not replay how this process was launched: --hidden would put the
// restarted app in the tray, startup would handle a cold-start deep link again
// (a sign-in link would restore the session a reset just cleared), and a sandbox
// repair's flag would outlive the launch it was meant for. An AppImage runs
// from a FUSE mount that is gone once this process exits, so app.relaunch() cannot
// bring it back: getRelaunchWaiter() starts the on-disk file from outside instead.
function getRelaunchOptions({ argv, protocol, appImagePath }) {
  const args = argv
    .slice(1)
    .filter(
      (arg) =>
        arg !== HIDDEN_LAUNCH_FLAG &&
        arg !== SANDBOX_REPAIRED_FLAG &&
        !arg.startsWith(`${protocol}://`)
    );
  return appImagePath ? { launcherPath: appImagePath, args } : { args };
}

// Polls until the pid exits (and the FUSE mount with it), then execs the AppImage
// with the surviving args.
function getRelaunchWaiter({ launcherPath, args, pid }) {
  return {
    file: "/bin/sh",
    args: [
      "-c",
      'while kill -0 "$0"; do sleep 0.2; done; exec "$@"',
      String(pid),
      launcherPath,
      ...args,
    ],
  };
}

module.exports = {
  HIDDEN_LAUNCH_FLAG,
  SANDBOX_REPAIRED_FLAG,
  getLoginItemArgs,
  getLoginItemOptions,
  resolveAutoStartState,
  needsHiddenFlagMigration,
  getUserLaunchItemNames,
  getNonCanonicalUserLaunchItemNames,
  getDuplicateMigratedLaunchItemNames,
  wasLaunchedHidden,
  wasSecondInstanceHidden,
  getRelaunchOptions,
  getRelaunchWaiter,
};
