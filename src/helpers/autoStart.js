// Launch at login, for ipcHandlers.js and main.js. setLoginItemSettings covers
// macOS and Windows; on Linux it does nothing, so an XDG autostart entry stands in
// (linuxAutostart.js). Decisions live in autoStartPolicy.js.

const { app } = require("electron");
const linuxAutostart = require("./linuxAutostart");
const {
  getLoginItemOptions,
  resolveAutoStartState,
  needsHiddenFlagMigration,
  getUserLaunchItemNames,
  getNonCanonicalUserLaunchItemNames,
  getDuplicateMigratedLaunchItemNames,
  wasLaunchedHidden,
} = require("./autoStartPolicy");

const isLinux = () => process.platform === "linux";

function readLoginItemSettings() {
  return app.getLoginItemSettings(getLoginItemOptions(process.platform, process.execPath));
}

function writeLoginItem(enabled, name) {
  app.setLoginItemSettings({
    openAtLogin: enabled,
    ...getLoginItemOptions(process.platform, process.execPath),
    ...(name ? { name } : {}),
  });
}

// { enabled, requiresApproval } — requiresApproval is macOS-only.
function getAutoStartState() {
  if (isLinux()) {
    return { enabled: linuxAutostart.isAutostartEnabled(), requiresApproval: false };
  }
  return resolveAutoStartState({
    platform: process.platform,
    loginItemSettings: readLoginItemSettings(),
  });
}

function setAutoStartEnabled(enabled) {
  if (isLinux()) {
    linuxAutostart.setAutostartEnabled(enabled);
    return;
  }
  if (process.platform === "win32") {
    if (!enabled) {
      const existing = readLoginItemSettings();
      writeLoginItem(false);
      for (const name of getUserLaunchItemNames(existing)) {
        writeLoginItem(false, name);
      }
      return;
    }
    writeLoginItem(true);
    for (const name of getNonCanonicalUserLaunchItemNames(readLoginItemSettings())) {
      writeLoginItem(false, name);
    }
    return;
  }
  writeLoginItem(enabled);
}

function wasLaunchedAtLoginHidden() {
  return wasLaunchedHidden({
    platform: process.platform,
    argv: process.argv,
    loginItemSettings: process.platform === "darwin" ? app.getLoginItemSettings() : null,
  });
}

// Repairs an entry that still exists but no longer starts this executable, or
// starts it without the flag that sends it to the tray. True when it rewrote one.
function syncAutoStartEntry() {
  if (isLinux()) return linuxAutostart.syncAutostartEntry();

  const beforeSettings = readLoginItemSettings();
  if (
    !needsHiddenFlagMigration({ platform: process.platform, loginItemSettings: beforeSettings })
  ) {
    return false;
  }

  writeLoginItem(true);
  if (process.platform === "win32") {
    const afterSettings = readLoginItemSettings();
    for (const name of getDuplicateMigratedLaunchItemNames({ beforeSettings, afterSettings })) {
      writeLoginItem(false, name);
    }
  }
  return true;
}

module.exports = {
  getAutoStartState,
  setAutoStartEnabled,
  wasLaunchedAtLoginHidden,
  syncAutoStartEntry,
};
