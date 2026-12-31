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
  ...sqliteFiles("desktop-routines.db"),
  "audio",
  "captures",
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
  "voice-harness",
  ".bundle-migrated",
  ".bundle-migrated-dismissed",
  ".onboarding-completed",
  ".onboarding-completed.tmp",
  ".gpu-pack-migration-notice",
  ".gpu-pack-orphan-flagged",
  ".whisper-gpu-retry-version",
  ".linux-system-audio-restore-token.json",
  ".gnome-cancel-shortcut-approval",
  "mac-app-control-targets.json",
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
  "voice-models",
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

function parseState(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readState(statePath) {
  try {
    return parseState(fs.readFileSync(statePath, "utf8"));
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
  const state = parseState(text);
  if (state) return state;
  logger.warn("Local data wipe record damaged");
  const repaired = token ? { token } : {};
  if (tokenKnown) {
    try {
      writeState(statePath, repaired);
    } catch {}
  }
  return repaired;
}

const databaseName = () =>
  process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db";

function recordedMirrorFiles(userDataPath) {
  const databasePath = path.join(userDataPath, databaseName());
  if (!fs.statSync(databasePath, { throwIfNoEntry: false })?.isFile()) return new Map();
  const Database = require("better-sqlite3");
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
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
  canRetryNotes = true,
}) {
  const { isAuditFileName } = require("./meetingAuditLog");
  const errors = [];
  const leftBehind = [];
  const notesLeft = [];
  let retryNotes = false;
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
      if (link !== null) leftBehind.push(`${name}: it led to ${link}, which wasn't removed`);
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
  let mirrored = new Map();
  const notesFailed = (error) => {
    (canRetryNotes ? errors : notesLeft).push(`notes mirror: ${error.message}`);
    retryNotes = canRetryNotes;
  };
  try {
    mirrored = recordedMirrorFiles(roots.userData);
  } catch (error) {
    notesFailed(error);
  }
  for (const [basePath, entries] of mirrored) {
    try {
      if (!require("./markdownMirror").removeMirroredFiles(basePath, entries)) {
        notesLeft.push(`notes mirror: ${basePath} is a symlink, so its notes weren't removed`);
      }
    } catch (error) {
      const unplugged =
        !fs.existsSync(path.parse(basePath).root) ||
        (roots.mounts.some((mount) => basePath.startsWith(`${mount}${path.sep}`)) &&
          !fs.existsSync(basePath));
      if (unplugged) {
        notesLeft.push(`notes mirror: ${basePath} cannot be reached (drive disconnected)`);
        continue;
      }
      if (error.code === "ENOENT" && !fs.existsSync(basePath)) continue;
      notesFailed(error);
    }
  }

  try {
    await require("./enterpriseAudioBootstrap").removeClaimedBootstraps(roots.userData);
  } catch (error) {
    errors.push(`enterprise audio bootstrap: ${error.message}`);
  }

  const keptDatabase = retryNotes ? sqliteFiles(databaseName()) : [];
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
    remove("cli-config.json", roots.cliConfigFile),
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

  // When retryNotes is true the database stays, so the next launch will re-check
  // every mirrored folder; only fold notesLeft into leftBehind once the DB is gone.
  if (!retryNotes) leftBehind.push(...notesLeft);

  return { errors, leftBehind, retryNotes };
}

function requestWorkspaceRemovalWipe(userDataPath, removal) {
  const statePath = path.join(userDataPath, WIPE_STATE_FILE);
  try {
    writeState(statePath, { ...readState(statePath), pendingRemoval: removal });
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
  const { notice, ...state } = readState(statePath) ?? {};
  if (!notice) return null;
  try {
    writeState(statePath, state);
  } catch {}
  return notice;
}

async function recordWipeAudit({ userDataPath, appVersion, auditLogPath, logger }, entry) {
  const { createMeetingAuditLog } = require("./meetingAuditLog");
  const write = (configuredPath) => {
    const audit = createMeetingAuditLog({
      isEnabled: () => true,
      getConfiguredPath: () => configuredPath,
      userDataPath,
      appVersion,
      logger,
    });
    audit.localDataWiped(entry);
    return Promise.race([audit.flush().then(() => true), auditWait()]);
  };
  // The app exits next, so a share that doesn't answer in time would lose the line.
  if (!(await write(auditLogPath)) && auditLogPath) await write(null);
}

async function wipeLocalDataOnLaunch({
  userDataPath,
  appVersion,
  clearBrowserData,
  roots,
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
  if (!wipeToken && !removal) {
    if (tokenKnown && (state.notesRetried || state.leftBehind)) {
      const clean = { ...state };
      delete clean.notesRetried;
      delete clean.leftBehind;
      try {
        writeState(statePath, clean);
      } catch {}
    }
    return false;
  }

  const trigger = removal ? "workspace-removal" : "device-policy";
  logger.warn("Wiping local data", { trigger, includeModels });

  let loadedEnv = {};
  try {
    loadedEnv = require("dotenv").parse(fs.readFileSync(path.join(userDataPath, ".env")));
  } catch {}
  const isProduction = (env.OPENWHISPR_CHANNEL ?? "production") === "production";

  // Wait for open log handles to close before removing logs/ (required on Windows).
  await logger.close();

  const { errors, leftBehind, retryNotes } = await removeLocalData({
    includeModels,
    roots,
    auditLogPath,
    canRetryNotes: !state.notesRetried,
  });
  for (const [key, value] of Object.entries(loadedEnv)) {
    if (env[key] === value) delete env[key];
  }
  for (const key of require("./environment").SECRET_KEYS) delete env[key];

  try {
    await clearBrowserData();
  } catch (error) {
    errors.push(`browser data: ${error.message}`);
  }
  if (isProduction) deleteMasterKey();
  // An incomplete wipe keeps launch at login, which starts its retry.
  if (errors.length === 0) {
    try {
      await disableAutoStart();
    } catch (error) {
      errors.push(`launch at login: ${error.message}`);
    }
  }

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
  } else if (retryNotes || leftBehind.length > 0) {
    // The next launch must know that the notes had their retry, or that data was
    // left behind: once a symlink or database is gone, nothing else says so.
    try {
      writeState(statePath, {
        ...state,
        ...(retryNotes ? { notesRetried: true } : {}),
        ...(leftBehind.length > 0 ? { leftBehind: true } : {}),
      });
    } catch {}
  }

  const blocked = errors.length > 0;
  const incomplete = blocked || leftBehind.length > 0 || state.leftBehind === true;
  if (incomplete) logger.warn("Local data wipe incomplete", { errors, leftBehind });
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
