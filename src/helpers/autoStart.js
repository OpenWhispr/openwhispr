const { app } = require("electron");
const {
  getLoginItemOptions,
  resolveAutoStartState,
  needsHiddenFlagMigration,
  wasLaunchedHidden,
} = require("./autoStartPolicy");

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
  return resolveAutoStartState({
    platform: process.platform,
    loginItemSettings: readLoginItemSettings(),
  });
}

function setAutoStartEnabled(enabled) {
  writeLoginItem(enabled);
}

function wasLaunchedAtLoginHidden() {
  return wasLaunchedHidden({
    platform: process.platform,
    argv: process.argv,
    loginItemSettings: app.getLoginItemSettings(),
  });
}

// Repairs an entry that still exists but no longer starts this executable, or
// starts it without the flag that sends it to the tray. True when it rewrote one.
function syncAutoStartEntry() {
  const beforeSettings = readLoginItemSettings();
  if (
    !needsHiddenFlagMigration({ platform: process.platform, loginItemSettings: beforeSettings })
  ) {
    return false;
  }

  writeLoginItem(true);
  return true;
}

module.exports = {
  getAutoStartState,
  setAutoStartEnabled,
  wasLaunchedAtLoginHidden,
  syncAutoStartEntry,
};
