const fs = require("fs");
const path = require("path");
const { resolveExecutablePath } = require("./linuxAutostart");

const CONTROL_FLAG_MAP = Object.freeze({
  "--toggle": { action: "toggle-dictation", dbusMethod: "Toggle" },
  "--toggle-dictation": { action: "toggle-dictation", dbusMethod: "Toggle" },
  "--start-dictation": { action: "start-dictation", dbusMethod: "StartDictation" },
  "--stop-dictation": { action: "stop-dictation", dbusMethod: "StopDictation" },
  "--cancel-dictation": { action: "cancel-dictation", dbusMethod: "CancelDictation" },
  "--toggle-voice-agent": { action: "toggle-voice-agent", dbusMethod: "ToggleVoiceAgent" },
  "--toggle-translation": { action: "toggle-translation", dbusMethod: "ToggleTranslation" },
  "--toggle-meeting": { action: "toggle-meeting", dbusMethod: "ToggleMeeting" },
  "--toggle-meeting-recording": {
    action: "toggle-meeting-recording",
    dbusMethod: "ToggleMeetingRecording",
  },
  "--start-meeting": { action: "start-meeting", dbusMethod: "StartMeeting" },
  "--stop-meeting": { action: "stop-meeting", dbusMethod: "StopMeeting" },
});

function parseLinuxControlArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const match = CONTROL_FLAG_MAP[arg.trim()];
    if (match) return { flag: arg.trim(), ...match };
  }
  return null;
}

function dispatchLinuxControlAction(action, windowManager) {
  if (!windowManager) return false;
  switch (action) {
    case "toggle-dictation":
      windowManager.sendToggleDictation();
      return true;
    case "start-dictation":
      windowManager.startDictationExternal();
      return true;
    case "stop-dictation":
      windowManager.stopDictationExternal();
      return true;
    case "cancel-dictation":
      windowManager.cancelDictationExternal();
      return true;
    case "toggle-voice-agent":
      windowManager.sendToggleVoiceAgent();
      return true;
    case "toggle-translation":
      windowManager.sendToggleTranslation();
      return true;
    case "toggle-meeting":
      void windowManager.startManualMeeting({ activate: false, startSource: "hotkey" });
      return true;
    case "toggle-meeting-recording":
      void windowManager.toggleManualMeeting({ activate: false, startSource: "hotkey" });
      return true;
    case "start-meeting":
      void windowManager.startManualMeeting({ activate: false, startSource: "hotkey" });
      return true;
    case "stop-meeting":
      windowManager.stopManualMeeting();
      return true;
    default:
      return false;
  }
}

function isBinaryOnPath(name, envPath = process.env.PATH || "") {
  for (const dir of envPath.split(":")) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

function quoteShellPath(filePath) {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(filePath)) return filePath;
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

function resolveLinuxCompositorBindCommand() {
  if (process.env.APPIMAGE) {
    return `${quoteShellPath(process.env.APPIMAGE)} --toggle-dictation`;
  }
  if (process.env.NODE_ENV === "development" || isBinaryOnPath("open-whispr")) {
    return "open-whispr --toggle-dictation";
  }
  if (isBinaryOnPath("openwhispr") && !process.execPath.endsWith("-app")) {
    return "open-whispr --toggle-dictation";
  }
  if (process.execPath.endsWith("-app")) {
    return `${quoteShellPath(resolveExecutablePath())} --toggle-dictation`;
  }
  return "open-whispr --toggle-dictation";
}

module.exports = {
  CONTROL_FLAG_MAP,
  parseLinuxControlArgv,
  dispatchLinuxControlAction,
  resolveLinuxCompositorBindCommand,
};
