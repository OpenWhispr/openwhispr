const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// A local sidecar's port is picked by probing it free and passed on the command
// line, which other accounts can read; the sidecar binds it only once it is up
// (whisper-server after loading its model). Until then another account can listen
// there and answer in the sidecar's place. An answer on the port therefore counts
// as the sidecar's only once the OS says the listener there is the spawned child.
// Once it is, the kernel keeps other accounts off that address and port (Linux,
// macOS and Windows all refuse another user's bind over a live listener).
//
// Resolves to one of:
//   "child"   - the port has a listener, and every listener on it is `pid`'s
//   "other"   - something other than `pid` listens on the port
//   "none"    - nothing listens on the port (or `pid` is gone)
//   "unknown" - the OS could not be asked; callers must not use the port
const TOOL_TIMEOUT_MS = 5000;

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

// `lsof -F n` prints a "p<pid>", "f<fd>" and "n<address>" line per socket.
function parseLsofListenerPorts(text) {
  const ports = [];
  for (const line of String(text || "").split("\n")) {
    if (!line.startsWith("n")) continue;
    const match = /:(\d+)$/.exec(line.trim());
    if (match) ports.push(Number(match[1]));
  }
  return ports;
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
  for (const fd of fds) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(deps.readlinkSync(path.posix.join(fdDir, fd)));
      if (match) childSockets.add(match[1]);
    } catch {
      // An fd closed while the directory was read
    }
  }
  return ownershipOf(inodes, (inode) => childSockets.has(inode));
}

function runTool(deps, file, args) {
  return new Promise((resolve) => {
    deps.execFile(
      file,
      args,
      { windowsHide: true, timeout: TOOL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve({ error, stdout: String(stdout || "") })
    );
  });
}

// lsof shows only sockets of processes this account may inspect, so it is asked
// about the child alone: macOS refuses another user's bind that would take the
// child's connections, so a listener of the child's is enough.
async function macOwnership(port, pid, deps) {
  const { error, stdout } = await runTool(deps, "/usr/sbin/lsof", [
    "-nP",
    "-a",
    "-p",
    String(pid),
    `-iTCP:${port}`,
    "-sTCP:LISTEN",
    "-Fn",
  ]);
  // lsof exits 1 when nothing matched
  if (error && !(error.code === 1 && !stdout.trim())) return "unknown";
  return parseLsofListenerPorts(stdout).includes(port) ? "child" : "none";
}

async function windowsOwnership(port, pid, deps) {
  const systemRoot = deps.env.SystemRoot || deps.env.SYSTEMROOT || "C:\\Windows";
  const { error, stdout } = await runTool(
    deps,
    path.win32.join(systemRoot, "System32", "NETSTAT.EXE"),
    ["-ano"]
  );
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
function portOwnerUnverifiedError(name) {
  const error = new Error(`could not confirm that ${name} is the process listening on its port`);
  error.portOwnerUnverified = true;
  return error;
}

module.exports = {
  getPortListenerOwnership,
  portOwnerUnverifiedError,
  parseProcNetTcpListeners,
  parseLsofListenerPorts,
  parseNetstatListeners,
};
