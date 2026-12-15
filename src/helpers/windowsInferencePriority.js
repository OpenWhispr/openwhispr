const os = require("os");

function lowerWindowsInferencePriority(pid) {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Process may have exited early or OS denied priority adjustment.
  }
}

module.exports = { lowerWindowsInferencePriority };
