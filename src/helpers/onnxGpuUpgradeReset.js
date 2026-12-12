const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const { ONNX_GPU_FAILURE_REASON_KEYS } = require("./onnxGpuFailureReason");

// ONNX_GPU_FAILED persists until a manual Retry, so a GPU knocked out once
// stays on CPU forever unless cleared on upgrade. This sentinel remembers the
// last app version that ran and gives the GPU one fresh attempt per upgrade.
const SENTINEL_FILENAME = ".onnx-gpu-retry-version";
const GPU_FAILURE_KEYS = ["ONNX_GPU_FAILED", ...Object.values(ONNX_GPU_FAILURE_REASON_KEYS)];

function getSentinelPath() {
  return path.join(app.getPath("userData"), SENTINEL_FILENAME);
}

function resetOnnxGpuFailureOnUpgrade(environmentManager) {
  const version = app.getVersion();
  let lastRun = null;
  try {
    lastRun = fs.readFileSync(getSentinelPath(), "utf8").trim();
  } catch {}
  if (lastRun === version) return false;
  try {
    fs.writeFileSync(getSentinelPath(), version);
  } catch {
    // Best-effort: without the sentinel the flag is cleared again next launch.
  }
  const storedKeys = GPU_FAILURE_KEYS.filter((key) => process.env[key]);
  if (storedKeys.length === 0) return false;
  for (const key of storedKeys) delete process.env[key];
  debugLogger.info("Cleared remembered ONNX GPU failure for a fresh attempt after upgrade", {
    from: lastRun,
    to: version,
  });
  for (const key of storedKeys) {
    environmentManager.removeKeyFromEnvFile(key).catch((err) => {
      debugLogger.error("Failed to persist ONNX GPU failure clear to .env", {
        key,
        error: err.message,
      });
    });
  }
  return true;
}

module.exports = { resetOnnxGpuFailureOnUpgrade, SENTINEL_FILENAME, GPU_FAILURE_KEYS };
