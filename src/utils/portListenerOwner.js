const childProcess = require("node:child_process");

// A local sidecar's port is picked by probing it free and passed on the command
// line, which other accounts can read; the sidecar binds it only once it is up
// (whisper-server after loading its model). Until then another account can listen
// there and answer in the sidecar's place. An answer on the port therefore counts
// as the sidecar's once the OS says the listener there is the spawned child, and
// a confirmed foreign listener fails the start. When the OS can't be asked, the
// sidecar's health answer is trusted, with a warning, as it was before this check.
// This is a startup check against the listeners visible to the current account.
//
// Resolves to one of:
//   "child"   - the port has a listener, and every visible listener on it is `pid`'s
//   "other"   - something other than `pid` listens on the port
//   "none"    - nothing listens on the port (or `pid` is gone)
//   "unknown" - the OS could not be asked this time (a slow, failed or unreadable
//               lookup); callers may ask again
//   "unavailable" - the lookup tool can't be run at all (missing, or blocked by
//               permissions or an application-control policy); asking again
//               won't help
// Callers that can't get an answer accept the health check, with a warning.
const TOOL_TIMEOUT_MS = 5000;
// Consecutive "unknown" lookups on an already-healthy server before falling back
// to its health/ready answer rather than stalling startup until the full deadline.
const MAX_UNKNOWN_OWNER_CHECKS = 3;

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

function ownershipOf(listenerOwners, isChild) {
  if (listenerOwners.length === 0) return "none";
  return listenerOwners.every(isChild) ? "child" : "other";
}

function runTool(deps, file, args) {
  return new Promise((resolve) => {
    try {
      deps.execFile(
        file,
        args,
        {
          timeout: TOOL_TIMEOUT_MS,
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) =>
          resolve({ error, stdout: String(stdout || ""), stderr: String(stderr || "") })
      );
    } catch (error) {
      // spawn() throws, rather than reporting, launch errors it doesn't map
      resolve({ error, stdout: "", stderr: "" });
    }
  });
}

// Ask for every visible listener, including on other addresses and families.
// lsof cannot rule out sockets hidden by the account's inspection permissions.
async function lsofOwnership(port, pid, deps) {
  const result = await runTool(deps, "/usr/sbin/lsof", [
    "-nP",
    // Don't block on a stale network mount; -w drops the warnings -b prints
    "-b",
    "-w",
    `-iTCP:${port}`,
    "-sTCP:LISTEN",
    "-t",
  ]);
  if (toolUnrunnable(result.error)) return "unavailable";
  const { error, stdout, stderr } = result;
  // lsof exits 1 without output when nothing matched. Terse output is one PID per line.
  if (error) return error.code === 1 && !stdout.trim() && !stderr.trim() ? "none" : "unknown";
  if (!stdout.trim()) return "none";
  const owners = stdout.trim().split(/\r?\n/);
  if (!owners.every((owner) => /^\d+$/.test(owner))) return "unknown";
  return ownershipOf(owners, (owner) => Number(owner) === pid);
}

async function getPortListenerOwnership(port, pid, overrides = {}) {
  const deps = { execFile: childProcess.execFile, ...overrides };
  if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return "unknown";
  }
  try {
    return await lsofOwnership(port, pid, deps);
  } catch {
    return "unknown";
  }
}

// The port answered but its listener couldn't be named: accept it as main did.
function warnPortOwnerUnchecked(logger, name, port, owner) {
  logger.warn(`could not check which process listens on ${name}'s port; trusting its answer`, {
    port,
    owner,
  });
}

module.exports = {
  MAX_UNKNOWN_OWNER_CHECKS,
  isLiveChild,
  waitForChildClose,
  getPortListenerOwnership,
  warnPortOwnerUnchecked,
};
