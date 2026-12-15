const childProcess = require("node:child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { killProcessGroup } = require("./process");

const GRACEFUL_STOP_TIMEOUT_MS = 5000;

function tryBind(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    // A host whose address family is absent (e.g. IPv6 disabled) can't conflict on the port.
    s.once("error", (err) => resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT"));
    s.once("listening", () => s.close(() => resolve(true)));
    s.listen(port, host);
  });
}

async function isPortAvailable(port) {
  for (const host of ["0.0.0.0", "::", "127.0.0.1", "::1"]) {
    if (!(await tryBind(port, host))) return false;
  }
  return true;
}

async function findAvailablePort(rangeStart, rangeEnd, { startAfter } = {}) {
  const size = rangeEnd - rangeStart + 1;
  if (size <= 0) {
    throw new Error(`No available ports in range ${rangeStart}-${rangeEnd}`);
  }
  const offset =
    Number.isInteger(startAfter) && startAfter >= rangeStart && startAfter <= rangeEnd
      ? (startAfter - rangeStart + 1) % size
      : 0;
  for (let i = 0; i < size; i++) {
    const port = rangeStart + ((offset + i) % size);
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available ports in range ${rangeStart}-${rangeEnd}`);
}

function isExecutableFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    // Windows selects the packaged .exe; POSIX also requires execute permission.
    if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const pendingDecoderLaunches = new Map();

// --help loads the decoder and exits before opening a model or listening on a port.
// Only recovery requests this check: a Windows execute ACL or missing native
// dependency is visible when the loader starts, even on a readable binary.
function canLaunchSpeechDecoder(binary) {
  if (!binary) return Promise.resolve(false);
  const pending = pendingDecoderLaunches.get(binary);
  if (pending) return pending;
  const launch = new Promise((resolve) => {
    childProcess.execFile(
      binary,
      ["--help"],
      { windowsHide: true, timeout: 5000, killSignal: "SIGKILL" },
      (error) => resolve(!error)
    );
  }).finally(() => pendingDecoderLaunches.delete(binary));
  pendingDecoderLaunches.set(binary, launch);
  return launch;
}

function resolveBinaryPath(...binaryNames) {
  const directories = [];
  if (process.resourcesPath) directories.push(path.join(process.resourcesPath, "bin"));
  directories.push(path.resolve(__dirname, "..", "..", "resources", "bin"));
  for (const directory of directories) {
    for (const name of binaryNames) {
      const candidate = path.join(directory, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

async function gracefulStopProcess(proc) {
  if (!proc || proc.exitCode != null || proc.signalCode != null) return;
  killProcessGroup(proc, "SIGTERM");

  await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      if (proc && proc.exitCode == null && proc.signalCode == null) {
        killProcessGroup(proc, "SIGKILL");
      }
      resolve();
    }, GRACEFUL_STOP_TIMEOUT_MS);
    timeout.unref?.();

    proc.once("close", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

// Logical CPUs this process may use: unlike os.cpus().length this honours
// affinity masks and container limits, so inference thread counts fit the
// cores the sidecar will actually get.
function getAvailableParallelism() {
  return os.availableParallelism();
}

module.exports = {
  findAvailablePort,
  isPortAvailable,
  isExecutableFile,
  canLaunchSpeechDecoder,
  resolveBinaryPath,
  gracefulStopProcess,
  getAvailableParallelism,
};
