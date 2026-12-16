const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Single source of truth for OpenWhispr-owned local stores removed by an
// offboarding wipe (WipeLocalDataOnLaunch or workspace removal). Any new
// userData/cache/temp store must be added here (or to KEPT_USER_DATA_ENTRIES);
// test/helpers/localDataWipe.test.js enforces coverage.

const sqliteFiles = (name) => [name, `${name}-wal`, `${name}-shm`, `${name}-journal`];
const PRODUCT_EVENTS_FILE = "product-events.json";
const WIPE_STATE_FILE = "local-data-wipe.json";
const AUDIT_FLUSH_WAIT_MS = 5000;
const auditWait = () =>
  new Promise((resolve) => setTimeout(resolve, AUDIT_FLUSH_WAIT_MS, null).unref());

const USER_DATA_ENTRIES = [
  ...sqliteFiles("transcriptions.db"),
  ...sqliteFiles("transcriptions-dev.db"),
  ...sqliteFiles("meta-activation.db"),
  "audio",
  "notes",
  "logs",
  ".env",
  ".env.tmp",
  "secure-keys",
  "auth-token.bin",
  "account-scope-binding.json",
  "affiliate-candidate.json",
  "affiliate-candidate.json.tmp",
  "workspace-policy.json",
  "managed-enterprise-config.json",
  ".system-audio-permission",
  "model-registry.json",
  "model-registry.json.tmp",
  "model-registry.json.backup",
  "installed-models.json.tmp",
  "paid-key-checks.json",
  PRODUCT_EVENTS_FILE,
  "enterprise-audio-keys",
  "enterprise-audio-bootstrap.json",
  "enterprise-audio-device-id",
  "bin",
  "llama-cpp",
  "connectors",
  "skills",
  "skill-versions",
  "sidecar-pids",
  ".bundle-migrated",
  ".bundle-migrated-dismissed",
  ".gpu-pack-migration-notice",
  ".gpu-pack-orphan-flagged",
  ".whisper-gpu-retry-version",
  ".linux-system-audio-restore-token.json",
  ".gnome-cancel-shortcut-approval",
];

// Preserved across wipes: audit trail, wipe token/notice state, and Globe key
// crash recovery marker. Chromium profile files are cleared via session APIs.
const KEPT_USER_DATA_ENTRIES = [
  "audit",
  "meeting-audit-session.json",
  "meeting-audit-session.json.tmp",
  WIPE_STATE_FILE,
  `${WIPE_STATE_FILE}.tmp`,
  "globe-preference-state.json",
];

const MODEL_USER_DATA_ENTRIES = ["installed-models.json"];
const CACHE_ENTRIES = ["qdrant-data", "qdrant-data-dev", "yt-dlp"];
const MODEL_CACHE_ROOT_ENTRIES = [
  "whisper-models",
  "parakeet-models",
  "diarization-models",
  "models",
  "whisper-vad",
];
const MODEL_CACHE_ENTRIES = [...MODEL_CACHE_ROOT_ENTRIES, "embedding-models"];
const TEMP_PREFIXES = [
  "ow-",
  "openwhispr-",
  "whisper-input-",
  "whisper-output-",
  "parakeet-",
  "enterprise-buffer-",
  "enterprise-chunks-",
  "kwin-active-class-",
];

const samePath = (a, b) =>
  process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

function defaultRoots({ includeModels = false } = {}) {
  const { app } = require("electron");
  const { getBridgeFilePath } = require("./cliBridge");
  const homeCache = path.join(os.homedir(), ".cache", "openwhispr");
  let sharedTemp = [];
  if (process.platform === "win32") {
    const safeTemp = require("./safeTempDir").getSafeTempDir();
    if (!samePath(safeTemp, os.tmpdir())) sharedTemp = [safeTemp];
  }
  return {
    userData: app.getPath("userData"),
    homeCache,
    // Avoid creating/migrating fallback model cache dirs when models are preserved.
    cacheRoot: includeModels ? require("./modelDirUtils").getCacheRoot() : homeCache,
    temp: [os.tmpdir()],
    sharedTemp,
    mounts:
      process.platform === "win32" ? [] : ["/Volumes", "/media", "/run/media", "/mnt", "/run/user"],
    bridgeFile: getBridgeFilePath(),
    cliConfigFile: path.join(os.homedir(), ".openwhispr", "cli-config.json"),
    portalTokenFile: path.join(
      process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
      "openwhispr",
      "portal-paste-token"
    ),
  };
}

function writeState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const pending = `${statePath}.tmp`;
  fs.writeFileSync(pending, JSON.stringify(state), { flush: true });
  fs.renameSync(pending, statePath);
}

function readJson(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readLaunchState(statePath, { token, tokenKnown }, logger) {
  let text;
  try {
    text = fs.readFileSync(statePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    logger.warn("Local data wipe record unreadable", { error: error.message });
    return { token: token ?? undefined };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  logger.warn("Local data wipe record damaged");
  const repaired = { ...(token ? { token } : {}) };
  if (tokenKnown) {
    try {
      writeState(statePath, repaired);
    } catch {}
  }
  return repaired;
}

const databaseName = () =>
  process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db";

function openReadonlyDatabase(databasePath) {
  return new (require("better-sqlite3"))(databasePath, { readonly: true, fileMustExist: true });
}

function recordedMirrorFiles(userDataPath, openDatabase = openReadonlyDatabase) {
  const databasePath = path.join(userDataPath, databaseName());
  if (!fs.statSync(databasePath, { throwIfNoEntry: false })?.isFile()) return new Map();
  const db = openDatabase(databasePath);
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_mirror_files'")
      .get();
    if (!exists) return new Map();
    const rows = db
      .prepare(
        "SELECT base_path AS basePath, rel_path AS relPath, kind, content_hash AS hash FROM note_mirror_files"
      )
      .all();
    return Map.groupBy(rows, (row) => row.basePath);
  } finally {
    db.close();
  }
}

async function keptBelow(target, keep) {
  const stat = await fs.promises.lstat(target).catch(() => null);
  if (!stat?.isDirectory()) return null;
  const below = path.relative(await fs.promises.realpath(target), keep);
  return below === ".." || below.startsWith(`..${path.sep}`) || path.isAbsolute(below)
    ? null
    : below;
}

async function removeTempFiles(directory, remove, errors, { shared = false } = {}) {
  const othersMayOwn = shared && !process.getuid;
  let names;
  try {
    names = await fs.promises.readdir(directory);
  } catch (error) {
    if (error.code !== "ENOENT") errors.push(`temp files: ${error.message}`);
    return;
  }
  for (const name of names) {
    if (!TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const target = path.join(directory, name);
    let stat;
    try {
      stat = await fs.promises.lstat(target);
    } catch (error) {
      if (!(
        error.code === "ENOENT" ||
        (othersMayOwn && ["EPERM", "EACCES"].includes(error.code))
      )) {
        errors.push(`${name}: ${error.message}`);
      }
      continue;
    }
    if (!process.getuid || stat.uid === process.getuid()) {
      await remove(name, target, { othersMayOwn });
    }
  }
}

async function removeLocalData({
  includeModels,
  roots = defaultRoots({ includeModels }),
  auditLogPath = null,
  openDatabase = openReadonlyDatabase,
  allowDatabaseRetry = true,
  mirrorWarnings = [],
}) {
  const { isAuditFileName } = require("./meetingAuditLog");
  const errors = [];
  const keep = path.isAbsolute(auditLogPath ?? "")
    ? await Promise.race([fs.promises.realpath(auditLogPath).catch(() => null), auditWait()])
    : null;

  const remove = async (name, target, { othersMayOwn = false } = {}) => {
    try {
      const below = keep && (await keptBelow(target, keep));
      if (typeof below === "string") {
        for (const child of await fs.promises.readdir(target)) {
          if (below !== "" || !isAuditFileName(child)) {
            await remove(name, path.join(target, child), { othersMayOwn });
          }
        }
        return;
      }
      const link = await fs.promises.readlink(target).catch(() => null);
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3 });
      if (link !== null) errors.push(`${name}: it led to ${link}, which wasn't removed`);
    } catch (error) {
      if (!(othersMayOwn && ["EPERM", "EACCES"].includes(error.code))) {
        errors.push(`${name}: ${error.message}`);
      }
    }
  };

  // Clean pristine mirrored notes before deleting the SQLite ledger. Keep the
  // database for at most one retry on transient read/delete failures; on the
  // second attempt (or for unplugged mounts / symlinks), delete the database so
  // transcripts do not stay on disk and the device is never permanently bricked.
  const mounts = roots.mounts ?? [];
  let mirrored = new Map();
  let keepDatabase = false;
  const recordMirrorFailure = (message, { retryable = true } = {}) => {
    if (retryable && allowDatabaseRetry) {
      errors.push(message);
      keepDatabase = true;
    } else {
      mirrorWarnings.push(message);
    }
  };
  try {
    mirrored = recordedMirrorFiles(roots.userData, openDatabase);
  } catch (error) {
    recordMirrorFailure(`notes mirror: ${error.message}`);
  }
  for (const [basePath, entries] of mirrored) {
    try {
      const links = require("./markdownMirror").removeMirroredFiles(basePath, entries);
      for (const link of links) {
        recordMirrorFailure(`notes mirror: ${link} is a symlink, so its notes weren't removed`, {
          retryable: false,
        });
      }
    } catch (error) {
      const unplugged =
        !fs.existsSync(path.parse(basePath).root) ||
        (mounts.some((mount) => basePath.startsWith(`${mount}${path.sep}`)) &&
          !fs.existsSync(basePath));
      if (unplugged) {
        recordMirrorFailure(`notes mirror: ${basePath} cannot be reached (drive disconnected)`, {
          retryable: false,
        });
        continue;
      }
      if (error.code === "ENOENT" && !fs.existsSync(basePath)) continue;
      recordMirrorFailure(`notes mirror: ${error.message}`);
    }
  }

  try {
    await require("./enterpriseAudioBootstrap").removeClaimedBootstraps(roots.userData);
  } catch (error) {
    errors.push(`enterprise audio bootstrap: ${error.message}`);
  }

  const keptDatabase = keepDatabase ? sqliteFiles(databaseName()) : [];
  const userDataEntries = [
    ...USER_DATA_ENTRIES,
    ...(includeModels ? MODEL_USER_DATA_ENTRIES : []),
  ].filter((name) => !keptDatabase.includes(name));
  const homeCacheEntries = [...CACHE_ENTRIES, ...(includeModels ? MODEL_CACHE_ENTRIES : [])];
  const cacheRootEntries =
    includeModels && !samePath(roots.cacheRoot, roots.homeCache) ? MODEL_CACHE_ROOT_ENTRIES : [];

  await Promise.all([
    ...userDataEntries.map((name) => remove(name, path.join(roots.userData, name))),
    ...homeCacheEntries.map((name) => remove(name, path.join(roots.homeCache, name))),
    ...cacheRootEntries.map((name) =>
      remove(name, path.join(roots.cacheRoot, name), { othersMayOwn: !process.getuid })
    ),
    remove("cli-bridge.json", roots.bridgeFile),
    ...(roots.cliConfigFile ? [remove("cli-config.json", roots.cliConfigFile)] : []),
    remove("portal-paste-token", roots.portalTokenFile),
    ...roots.temp.map((directory) => removeTempFiles(directory, remove, errors)),
    ...roots.sharedTemp.map((directory) =>
      removeTempFiles(directory, remove, errors, { shared: true })
    ),
  ]);

  try {
    require("./productEvents")
      .createFileStore(path.join(roots.userData, PRODUCT_EVENTS_FILE))
      .erase();
  } catch (error) {
    errors.push(`product events: ${error.message}`);
  }

  return errors;
}

function requestWorkspaceRemovalWipe(userDataPath, removal) {
  const statePath = path.join(userDataPath, WIPE_STATE_FILE);
  try {
    writeState(statePath, { ...readJson(statePath), pendingRemoval: removal });
    return true;
  } catch (error) {
    require("./debugLogger").error("Could not record the workspace removal wipe", {
      error: error.message,
    });
    return false;
  }
}

function takeWipeNotice(userDataPath) {
  const statePath = path.join(userDataPath, WIPE_STATE_FILE);
  const { notice, ...state } = readJson(statePath) ?? {};
  if (!notice) return null;
  try {
    writeState(statePath, state);
  } catch {}
  return notice;
}

async function recordWipeAudit({ userDataPath, appVersion, auditLogPath, logger }, entry) {
  const { createMeetingAuditLog } = require("./meetingAuditLog");
  const audit = createMeetingAuditLog({
    isEnabled: () => true,
    getConfiguredPath: () => auditLogPath ?? null,
    userDataPath,
    appVersion,
    logger,
  });
  audit.localDataWiped(entry);
  await Promise.race([audit.flush(), auditWait()]);
}

async function wipeLocalDataOnLaunch({
  userDataPath,
  appVersion,
  clearBrowserData,
  roots,
  openDatabase,
  readDevicePolicy,
  deleteMasterKey = () => require("./secretCrypto").deleteMasterKey(),
  disableAutoStart = () => require("./autoStart").setAutoStartEnabled(false),
  logger = require("./debugLogger"),
  env = process.env,
}) {
  const statePath = path.join(userDataPath, WIPE_STATE_FILE);
  let device = null;
  let tokenKnown = false;
  let includeModels = false;
  let auditLogPath = null;
  try {
    const snapshot = await readDevicePolicy();
    if (snapshot.status === "valid") device = snapshot;
    tokenKnown = snapshot.status === "valid" || snapshot.status === "absent";
    includeModels = snapshot.wipeLocalDataIncludesModels === true;
    auditLogPath = snapshot.auditLogPath ?? null;
  } catch (error) {
    logger.warn("Device policy unreadable", { error: error.message });
  }

  const token = device?.wipeLocalDataOnLaunch ?? null;
  const state = readLaunchState(statePath, { token, tokenKnown }, logger);
  const wipeToken = token !== null && state.token !== token ? token : null;
  const removal = state.pendingRemoval ?? null;
  if (!wipeToken && !removal) return false;

  const trigger = removal ? "workspace-removal" : "device-policy";
  logger.warn("Wiping local data", { trigger, includeModels });

  let loadedEnv = {};
  try {
    loadedEnv = require("dotenv").parse(fs.readFileSync(path.join(userDataPath, ".env")));
  } catch {}
  const isProduction = (env.OPENWHISPR_CHANNEL ?? "production") === "production";

  // Wait for open log handles to close before removing logs/ (required on Windows).
  await logger.close();

  const mirrorWarnings = [];
  const allowDatabaseRetry = state.mirrorRetryUsed !== true;
  const errors = await removeLocalData({
    includeModels,
    roots,
    auditLogPath,
    openDatabase,
    allowDatabaseRetry,
    mirrorWarnings,
  });
  for (const [key, value] of Object.entries(loadedEnv)) {
    if (env[key] === value) delete env[key];
  }
  for (const key of require("./environment").SECRET_KEYS) delete env[key];

  for (const [name, step] of [
    ["browser data", clearBrowserData],
    ["launch at login", disableAutoStart],
  ]) {
    try {
      await step();
    } catch (error) {
      errors.push(`${name}: ${error.message}`);
    }
  }
  if (isProduction) deleteMasterKey();

  if (errors.length === 0) {
    try {
      writeState(statePath, {
        ...(wipeToken || state.token ? { token: wipeToken ?? state.token } : {}),
        ...(removal
          ? { notice: "workspace-removal" }
          : state.notice
            ? { notice: state.notice }
            : {}),
      });
    } catch (error) {
      errors.push(`wipe record: ${error.message}`);
    }
  } else if (allowDatabaseRetry && errors.some((e) => e.startsWith("notes mirror:"))) {
    // Remember that we already gave the database/notes mirror its one retry.
    try {
      writeState(statePath, { ...state, mirrorRetryUsed: true });
    } catch {}
  }

  const blocked = errors.length > 0;
  const incomplete = blocked || mirrorWarnings.length > 0;
  if (incomplete) logger.warn("Local data wipe incomplete", { errors, mirrorWarnings });
  await recordWipeAudit(
    { userDataPath, appVersion, auditLogPath, logger },
    { trigger, incomplete }
  );

  if (blocked) {
    throw Object.assign(new Error("Local data wipe incomplete"), { errors });
  }
  return true;
}

module.exports = {
  CACHE_ENTRIES,
  KEPT_USER_DATA_ENTRIES,
  MODEL_CACHE_ENTRIES,
  MODEL_CACHE_ROOT_ENTRIES,
  MODEL_USER_DATA_ENTRIES,
  TEMP_PREFIXES,
  USER_DATA_ENTRIES,
  removeLocalData,
  requestWorkspaceRemovalWipe,
  takeWipeNotice,
  wipeLocalDataOnLaunch,
};
