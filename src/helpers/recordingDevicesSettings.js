const { spawn } = require("child_process");
const path = require("path");

// A bare "control.exe" would be looked up in the working directory first.
const controlPanelPath = () =>
  path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "control.exe");

// Opens the Sound dialog's Recording tab, where a microphone's Properties → Advanced
// holds the exclusive-mode checkbox (#1138). Windows only.
function openRecordingDevicesSettings({ platform = process.platform, spawnProcess = spawn } = {}) {
  if (platform !== "win32") return Promise.resolve({ success: false });
  return new Promise((resolve, reject) => {
    const child = spawnProcess(controlPanelPath(), ["mmsys.cpl,,1"], {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve({ success: true });
    });
  }).catch((error) => ({ success: false, error: error.message }));
}

module.exports = { openRecordingDevicesSettings };
