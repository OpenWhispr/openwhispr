const { app } = require("electron");
const { resolveAutoStartState } = require("./autoStartPolicy");

function getAutoStartState() {
  return resolveAutoStartState(app.getLoginItemSettings());
}

function setAutoStartEnabled(enabled) {
  app.setLoginItemSettings({ openAtLogin: enabled });
}

function wasLaunchedAtLoginHidden() {
  return !!app.getLoginItemSettings().wasOpenedAtLogin;
}

module.exports = { getAutoStartState, setAutoStartEnabled, wasLaunchedAtLoginHidden };
