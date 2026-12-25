const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

function resolvePackagedBinary(binaryName, requiredPlatform = null) {
  if (requiredPlatform && process.platform !== requiredPlatform) {
    return null;
  }
  const candidates = [];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, "bin", binaryName));
  }
  candidates.push(path.resolve(__dirname, "..", "..", "..", "resources", "bin", binaryName));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
}

function execBinaryJson(
  binaryPath,
  args,
  {
    timeoutMs = 6000,
    maxBuffer = 6 * 1024 * 1024,
    timeoutCode = "launch_timeout",
    failCode = "launch_failed",
    invalidOutputCode = "invalid_helper_output",
  } = {}
) {
  return new Promise((resolve) => {
    execFile(
      binaryPath,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer },
      (err, stdout) => {
        const text = typeof stdout === "string" ? stdout.trim() : "";
        if (text) {
          try {
            resolve(JSON.parse(text));
            return;
          } catch {
            // fall through
          }
        }
        if (err) {
          resolve({ ok: false, error: err.killed ? timeoutCode : failCode });
          return;
        }
        resolve({ ok: false, error: invalidOutputCode });
      }
    );
  });
}

module.exports = {
  resolvePackagedBinary,
  execBinaryJson,
};
