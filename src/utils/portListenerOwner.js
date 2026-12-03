const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// A local sidecar's port is picked by probing it free and passed on the command
// line, which other accounts can read; the sidecar binds it only once it is up
// (whisper-server after loading its model). Until then another account can listen
// there and answer in the sidecar's place. An answer on the port therefore counts
// as the sidecar's only once the OS says the listener there is the spawned child.
// This is a startup check against the listeners visible to the current account.
//
// Resolves to one of:
//   "child"   - the port has a listener, and every visible listener on it is `pid`'s
//   "other"   - something other than `pid` listens on the port
//   "none"    - nothing listens on the port (or `pid` is gone)
//   "unknown" - the OS could not be asked this time (a slow, failed or unreadable
//               lookup); callers must not use the port, but may ask again
//   "unavailable" - the lookup tool can't be run at all (missing, or blocked by
//               permissions or an application-control policy); asking again
//               won't help, so callers fail at once
const TOOL_TIMEOUT_MS = 5000;

// Launch failures that persist: the tool is missing or not allowed to run.
// Others (EAGAIN, EMFILE, ENFILE, a timeout) may pass and stay "unknown".
const UNRUNNABLE_TOOL_CODES = new Set(["ENOENT", "EACCES", "EPERM", "UNKNOWN"]);

function toolUnrunnable(error) {
  return Boolean(error && typeof error.code === "string" && UNRUNNABLE_TOOL_CODES.has(error.code));
}

function isLiveChild(child) {
  return Boolean(child && !child.killed && child.exitCode == null && child.signalCode == null);
}

// Resolves once `child` emits "close" (its stdio drained), or after timeoutMs.
// Node sets exitCode/signalCode at "exit"; a caller's own exit bookkeeping and
// the last stderr lines usually land only at "close".
function waitForChildClose(child, timeoutMs) {
  if (!child || typeof child.once !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.removeListener?.("close", done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once("close", done);
  });
}

function hexPort(port) {
  return port.toString(16).toUpperCase().padStart(4, "0");
}

// Rows of /proc/net/tcp{,6}: "sl local rem st tx:rx tr:when retrnsmt uid timeout inode ..."
function parseProcNetTcpListeners(text, port) {
  const suffix = `:${hexPort(port)}`;
  const inodes = [];
  for (const line of String(text || "").split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== "0A") continue;
    if (!fields[1].toUpperCase().endsWith(suffix)) continue;
    inodes.push(fields[9]);
  }
  return inodes;
}

// `netstat -ano` rows: "TCP  127.0.0.1:8178  0.0.0.0:0  LISTENING  1234". The
// state word is localized, so a listener is told by its foreign port being 0.
function parseNetstatListeners(text, port) {
  const pids = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4 || fields[0].toUpperCase() !== "TCP") continue;
    const local = /:(\d+)$/.exec(fields[1]);
    if (!local || Number(local[1]) !== port) continue;
    if (!/:0$/.test(fields[2])) continue;
    const pid = Number(fields[fields.length - 1]);
    if (Number.isInteger(pid)) pids.push(pid);
  }
  return pids;
}

function ownershipOf(listenerOwners, isChild) {
  if (listenerOwners.length === 0) return "none";
  return listenerOwners.every(isChild) ? "child" : "other";
}

function linuxOwnership(port, pid, deps) {
  const inodes = [];
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text;
    try {
      text = deps.readFileSync(table, "utf8");
    } catch (error) {
      // tcp6 is absent without IPv6; without the IPv4 table there is nothing to go on
      if (table === "/proc/net/tcp") return "unknown";
      if (error?.code !== "ENOENT") return "unknown";
      continue;
    }
    inodes.push(...parseProcNetTcpListeners(text, port));
  }
  if (inodes.length === 0) return "none";

  const fdDir = `/proc/${pid}/fd`;
  let fds;
  try {
    fds = deps.readdirSync(fdDir);
  } catch (error) {
    if (error?.code === "ENOENT") return "none";
    return "unknown";
  }
  const childSockets = new Set();
  let unreadableFd = false;
  for (const fd of fds) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(deps.readlinkSync(path.posix.join(fdDir, fd)));
      if (match) childSockets.add(match[1]);
    } catch (error) {
      // A descriptor may close between readdir and readlink. Other failures
      // leave us unable to attribute a listener missing from childSockets.
      if (error?.code !== "ENOENT") unreadableFd = true;
    }
  }
  const owner = ownershipOf(inodes, (inode) => childSockets.has(inode));
  return owner === "other" && unreadableFd ? "unknown" : owner;
}

function runTool(deps, file, args) {
  return new Promise((resolve) => {
    try {
      deps.execFile(
        file,
        args,
        {
          windowsHide: true,
          timeout: deps.timeoutMs ?? TOOL_TIMEOUT_MS,
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) =>
          resolve({ error, stdout: String(stdout || ""), stderr: String(stderr || "") })
      );
    } catch (error) {
      // spawn() throws, rather than reporting, launch errors it doesn't map
      // (Windows reports a blocked executable as UNKNOWN this way)
      resolve({ error, stdout: "", stderr: "", launchThrew: true });
    }
  });
}

function unrunnable(result) {
  return Boolean(result.launchThrew || toolUnrunnable(result.error));
}

// Ask for every visible listener, including on other addresses and families.
// lsof cannot rule out sockets hidden by the account's inspection permissions.
async function macOwnership(port, pid, deps) {
  const result = await runTool(deps, "/usr/sbin/lsof", [
    "-nP",
    `-iTCP:${port}`,
    "-sTCP:LISTEN",
    "-t",
  ]);
  if (unrunnable(result)) return "unavailable";
  const { error, stdout, stderr } = result;
  // lsof exits 1 without output when nothing matched. Terse output is one PID per line.
  if (error) return error.code === 1 && !stdout.trim() && !stderr.trim() ? "none" : "unknown";
  if (!stdout.trim()) return "none";
  const owners = stdout.trim().split(/\r?\n/);
  if (!owners.every((owner) => /^\d+$/.test(owner))) return "unknown";
  return ownershipOf(owners, (owner) => Number(owner) === pid);
}

async function windowsOwnership(port, pid, deps) {
  const systemRoot = deps.env.SystemRoot || deps.env.SYSTEMROOT || "C:\\Windows";
  const result = await runTool(deps, path.win32.join(systemRoot, "System32", "NETSTAT.EXE"), [
    "-ano",
  ]);
  if (unrunnable(result)) return "unavailable";
  const { error, stdout } = result;
  if (error) return "unknown";
  return ownershipOf(parseNetstatListeners(stdout, port), (owner) => owner === pid);
}

async function getPortListenerOwnership(port, pid, overrides = {}) {
  const deps = {
    platform: process.platform,
    env: process.env,
    readFileSync: fs.readFileSync,
    readdirSync: fs.readdirSync,
    readlinkSync: fs.readlinkSync,
    execFile: childProcess.execFile,
    timeoutMs: TOOL_TIMEOUT_MS,
    ...overrides,
  };
  if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return "unknown";
  }
  try {
    if (deps.platform === "linux") return linuxOwnership(port, pid, deps);
    if (deps.platform === "darwin") return await macOwnership(port, pid, deps);
    if (deps.platform === "win32") return await windowsOwnership(port, pid, deps);
  } catch {
    return "unknown";
  }
  return "unknown";
}

// Thrown when a sidecar answers but the OS can't say who listens on its port.
// `owner` "unavailable" means the lookup tool itself can't be run.
function portOwnerUnverifiedError(name, owner) {
  const reason =
    owner === "unavailable"
      ? ": the system tool that lists listening ports (netstat or lsof) can't be run"
      : "";
  const error = new Error(
    `could not confirm that ${name} is the process listening on its port${reason}`
  );
  error.portOwnerUnverified = true;
  if (owner === "unavailable") error.portOwnerToolUnavailable = true;
  return error;
}

module.exports = {
  isLiveChild,
  waitForChildClose,
  getPortListenerOwnership,
  portOwnerUnverifiedError,
  parseProcNetTcpListeners,
  parseNetstatListeners,
};
