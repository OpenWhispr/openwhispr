const fs = require("fs");
const os = require("os");
const path = require("path");
const { redactUserPaths } = require("./windowsSandboxStartup");
const { app } = require("electron");

// A startup that fails leaves no trace at the default log level: debugLogger
// writes a file only at --log-level=debug, and a packaged Windows build has no
// console. This small log is written at any level, from before app ready, so a
// support request about a failed launch (#2555) has something to attach. It is
// appended to, so the launches before and after a repair are both kept, and
// starts over once it passes MAX_LOG_BYTES.
const LOG_FILENAME = "startup-failure.log";
const MAX_LOG_BYTES = 256 * 1024;

function getStartupFailureLogPath() {
  try {
    return path.join(app.getPath("userData"), "logs", LOG_FILENAME);
  } catch {
    return null;
  }
}

// Returns the log's path, or null when it couldn't be written. Never throws.
function writeStartupFailureLog(message, meta) {
  try {
    const logPath = getStartupFailureLogPath();
    if (!logPath) return null;
    const paths = {
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      APPDATA: process.env.APPDATA,
      USERPROFILE: process.env.USERPROFILE,
      HOME: app.getPath("home"),
      USERDATA: app.getPath("userData"),
    };
    const details =
      meta === undefined
        ? ""
        : ` ${JSON.stringify(meta, (_, value) => redactUserPaths(value, paths))}`;
    const line = `[${new Date().toISOString()}] [${app.getVersion()}] [${process.platform} ${os.release()}] ${message}${details}\n`;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(logPath).size;
    } catch {
      // No log yet.
    }
    if (size + Buffer.byteLength(line) > MAX_LOG_BYTES) fs.writeFileSync(logPath, line);
    else fs.appendFileSync(logPath, line);
    return logPath;
  } catch {
    return null;
  }
}

module.exports = { MAX_LOG_BYTES, getStartupFailureLogPath, writeStartupFailureLog };
