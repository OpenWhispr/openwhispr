const os = require("os");
const { execFileSync } = require("child_process");

const MAX_DEFAULT_THREADS = 4;
const SYSCTL_TIMEOUT_MS = 1000;

function readPerformanceCores() {
  const output = execFileSync("/usr/sbin/sysctl", ["-n", "hw.perflevel0.physicalcpu"], {
    encoding: "utf8",
    timeout: SYSCTL_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return Number(output.trim());
}

// Half the logical CPUs, between 2 and 4. ONNX Runtime splits each operator evenly,
// so on Apple Silicon it gains from every performance core and loses once
// efficiency cores join. Other platforms keep the cap until someone measures them.
function resolveIntraOpThreads({
  platform = process.platform,
  arch = process.arch,
  cpuCount = os.cpus()?.length,
  getPerformanceCores = readPerformanceCores,
} = {}) {
  const defaultThreads = Math.min(
    MAX_DEFAULT_THREADS,
    Math.max(2, Math.floor((cpuCount || 4) / 2))
  );
  if (platform !== "darwin" || arch !== "arm64") return defaultThreads;
  try {
    const cores = getPerformanceCores();
    return Number.isSafeInteger(cores) && cores > defaultThreads ? cores : defaultThreads;
  } catch {
    return defaultThreads;
  }
}

module.exports = { resolveIntraOpThreads };
