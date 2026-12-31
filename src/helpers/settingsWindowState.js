const { execFile } = require("child_process");
const { resolveBundledBinary } = require("./binaryResolver");

// Reads the System Settings window state and, on macOS 27.3 and later, the
// app's input-posting access: both come from the one bundled, signed helper.
//
// The guide polls this while the overlay is open, so a hung helper must never
// hold it up: the query is cheap enough that a short timeout is plenty.
const TIMEOUT_MS = 400;
const APP_CONTROL_CHECK_TIMEOUT_MS = 800;
const PERMISSION_REQUEST_TIMEOUT_MS = 5000;

// Resolved once: the resolver logs every lookup, and the guide polls twice a
// second for as long as the overlay is open.
let binaryPath;
function helperBinary() {
  if (binaryPath === undefined) {
    binaryPath =
      process.platform === "darwin"
        ? resolveBundledBinary("macos-window-bounds", "permission-guide")
        : null;
  }
  return binaryPath;
}

function isSettingsWindowStateAvailable() {
  return helperBinary() !== null;
}

const MAX_TARGET_BUNDLE_IDS = 20;

function parseAppControlOutput(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (trimmed === "POST_EVENT_ALLOWED") {
    return { scope: "global", authorizedBundleIds: [] };
  }
  if (trimmed === "POST_EVENT_ALLOWED_SCOPED" || trimmed.startsWith("POST_EVENT_ALLOWED_SCOPED ")) {
    const rest = trimmed.slice("POST_EVENT_ALLOWED_SCOPED".length).trim();
    const authorizedBundleIds = rest ? rest.split(/\s+/).filter(Boolean) : [];
    return { scope: "per-app", authorizedBundleIds };
  }
  return { scope: "none", authorizedBundleIds: [] };
}

// { scope: "global" | "per-app" | "none", authorizedBundleIds }, or null when
// the helper could not answer (missing, timed out, failed). null means unknown,
// never "denied": the paste path asks before every paste, and one slow spawn
// must not cost a grant.
function queryAppControlAccess({ request = false, targetBundleIds = [] } = {}) {
  const binary = helperBinary();
  if (!binary) return Promise.resolve(null);

  const flag = request ? "--request-post-event-access" : "--check-post-event-access";
  const args = [flag];
  if (!request && Array.isArray(targetBundleIds)) {
    const seen = new Set();
    for (const rawId of targetBundleIds) {
      if (typeof rawId !== "string") continue;
      const bundleId = rawId.trim();
      if (!bundleId || seen.has(bundleId)) continue;
      seen.add(bundleId);
      args.push("--target", bundleId);
      if (seen.size >= MAX_TARGET_BUNDLE_IDS) break;
    }
  }
  const timeout = request ? PERMISSION_REQUEST_TIMEOUT_MS : APP_CONTROL_CHECK_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(binary, args, { timeout }, (error, stdout) => {
      // Older copies of the helper respond with window state, even for unknown flags.
      resolve(error ? null : parseAppControlOutput(stdout));
    });
  });
}

// true or false as the helper reports it, or null when it could not answer.
function queryPostEventAccess(request) {
  return queryAppControlAccess({ request }).then((result) =>
    result === null ? null : result.scope !== "none"
  );
}

// { settings: bounds | null, authPrompt, frontmost, settingsRunning }, or null
// when the state could not be read at all. null means unknown, never "closed":
// dismissing the overlay on a transient read failure would strand the user
// mid-permission. settingsRunning tells a dialog on another Space (no window
// on screen, app still running) from one that was closed.
function readSettingsWindowState() {
  const binary = helperBinary();
  if (!binary) return Promise.resolve(null);

  return new Promise((resolve) => {
    execFile(binary, [String(process.pid)], { timeout: TIMEOUT_MS }, (error, stdout) => {
      if (error) return resolve(null);

      try {
        resolve(JSON.parse(String(stdout)));
      } catch {
        resolve(null);
      }
    });
  });
}

module.exports = {
  readSettingsWindowState,
  isSettingsWindowStateAvailable,
  queryPostEventAccess,
  queryAppControlAccess,
};
