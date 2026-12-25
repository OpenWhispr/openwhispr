const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const {
  LLAMA_GPU_FAILURE_KEYS,
  WHISPER_GPU_FAILURE_REASON_KEYS,
} = require("./whisperGpuFailureReason");

// WHISPER_GPU_FAILED / LLAMA_GPU_FAILED persist until a manual Retry, so a GPU
// knocked out once (a driver hiccup, Smart App Control blocking an unsigned
// pack, or 1.8.3's pack deletion) stays on CPU forever. This sentinel remembers
// the last app version that ran: on the first launch of a new version the
// remembered failure is cleared, giving the GPU exactly one fresh attempt per
// upgrade — a real failure re-records the flag on the next server start. Must
// run before server pre-warm resolves GPU options.
const SENTINEL_FILENAME = ".whisper-gpu-retry-version";
// The failure flags and the reasons saved with them (#1736, #3822) are one record
const GPU_FAILURE_KEYS = [
  "WHISPER_GPU_FAILED",
  ...Object.values(WHISPER_GPU_FAILURE_REASON_KEYS),
  LLAMA_GPU_FAILURE_KEYS.failed,
  LLAMA_GPU_FAILURE_KEYS.reason,
];

function getSentinelPath() {
  return path.join(app.getPath("userData"), SENTINEL_FILENAME);
}

function resetWhisperGpuFailureOnUpgrade(environmentManager) {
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
  debugLogger.info("Cleared remembered whisper GPU failure for a fresh attempt after upgrade", {
    from: lastRun,
    to: version,
  });
  // Targeted removal: a full saveAllKeysToEnvFile() rewrite would drop
  // hand-added .env lines.
  for (const key of storedKeys) {
    environmentManager.removeKeyFromEnvFile(key).catch((err) => {
      debugLogger.error("Failed to persist whisper GPU failure clear to .env", {
        key,
        error: err.message,
      });
    });
  }
  return true;
}

module.exports = { resetWhisperGpuFailureOnUpgrade };
