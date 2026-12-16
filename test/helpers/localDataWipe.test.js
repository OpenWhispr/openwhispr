const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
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
} = require("../../src/helpers/localDataWipe");

let root;
let roots;

test.beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "local-data-wipe-"));
  roots = {
    userData: path.join(root, "userData"),
    homeCache: path.join(root, "home-cache"),
    cacheRoot: path.join(root, "cache-root"),
    temp: [path.join(root, "temp")],
    sharedTemp: [path.join(root, "shared-temp")],
    mounts: [path.join(root, "Volumes")],
    bridgeFile: path.join(root, "home", ".openwhispr", "cli-bridge.json"),
    cliConfigFile: path.join(root, "home", ".openwhispr", "cli-config.json"),
    portalTokenFile: path.join(root, "xdg-cache", "openwhispr", "portal-paste-token"),
  };
});

test.afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function seed(file, text = "x") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function seedDevice() {
  for (const name of [...USER_DATA_ENTRIES, ...MODEL_USER_DATA_ENTRIES]) {
    seed(path.join(roots.userData, name, "item"));
  }
  seed(path.join(roots.userData, "audit", "keep.txt"));
  for (const name of [
    "meeting-audit-session.json",
    "meeting-audit-session.json.tmp",
    "globe-preference-state.json",
  ]) {
    seed(path.join(roots.userData, name), "{}");
  }
  for (const cache of [roots.homeCache, roots.cacheRoot]) {
    for (const name of [...CACHE_ENTRIES, ...MODEL_CACHE_ENTRIES]) {
      seed(path.join(cache, name, "item"));
    }
  }
  seed(roots.bridgeFile);
  seed(roots.cliConfigFile);
  seed(roots.portalTokenFile);
  for (const temp of [roots.temp[0], roots.sharedTemp[0]]) {
    for (const prefix of TEMP_PREFIXES) seed(path.join(temp, `${prefix}1.wav`));
  }
  seed(path.join(roots.temp[0], "another-app.tmp"));
}

const exists = (...parts) => fs.existsSync(path.join(...parts));

const silentLogger = () => ({
  info() {},
  warn() {},
  error() {},
  close() {},
});

function readAuditLines(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) =>
      fs
        .readFileSync(path.join(dir, f), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    );
}

const { DatabaseSync } = require("node:sqlite");

function mirrorWrote(userData, base, relPath, text, kind = "note") {
  if (kind === "dir") fs.mkdirSync(path.join(base, ...relPath.split("/")), { recursive: true });
  else seed(path.join(base, ...relPath.split("/")), text);
  fs.mkdirSync(userData, { recursive: true });
  const db = new DatabaseSync(path.join(userData, "transcriptions.db"));
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`CREATE TABLE IF NOT EXISTS note_mirror_files (
      base_path TEXT NOT NULL, rel_path TEXT NOT NULL, owner_id INTEGER, kind TEXT NOT NULL,
      content_hash TEXT, PRIMARY KEY (base_path, rel_path))`);
    db.prepare("INSERT INTO note_mirror_files VALUES (?, ?, 1, ?, ?)").run(
      fs.realpathSync(base),
      relPath,
      kind,
      crypto.createHash("sha256").update(text, "utf8").digest("hex")
    );
  } finally {
    db.close();
  }
}

test("removes every store and keeps the audit log, wipe record, and models by default", async () => {
  seedDevice();
  for (const name of ["local-data-wipe.json", "local-data-wipe.json.tmp"]) {
    seed(path.join(roots.userData, name), "{}");
  }

  assert.deepEqual(
    await removeLocalData({
      includeModels: false,
      roots,
      openDatabase: (databasePath) => new DatabaseSync(databasePath, { readOnly: true }),
    }),
    []
  );

  for (const name of USER_DATA_ENTRIES) assert.equal(exists(roots.userData, name), false, name);
  for (const name of [...KEPT_USER_DATA_ENTRIES, ...MODEL_USER_DATA_ENTRIES]) {
    assert.equal(exists(roots.userData, name), true, name);
  }
  for (const name of CACHE_ENTRIES) assert.equal(exists(roots.homeCache, name), false, name);
  for (const name of MODEL_CACHE_ENTRIES) assert.equal(exists(roots.homeCache, name), true, name);
  for (const name of [...CACHE_ENTRIES, ...MODEL_CACHE_ENTRIES]) {
    assert.equal(exists(roots.cacheRoot, name), true, name);
  }
  assert.equal(fs.existsSync(roots.bridgeFile), false);
  assert.equal(fs.existsSync(roots.cliConfigFile), false);
  assert.equal(fs.existsSync(roots.portalTokenFile), false);
  assert.deepEqual(fs.readdirSync(roots.temp[0]), ["another-app.tmp"]);
  assert.deepEqual(fs.readdirSync(roots.sharedTemp[0]), []);

  assert.deepEqual(await removeLocalData({ includeModels: true, roots }), []);
  for (const name of MODEL_USER_DATA_ENTRIES) assert.equal(exists(roots.userData, name), false);
  for (const name of MODEL_CACHE_ENTRIES) assert.equal(exists(roots.homeCache, name), false, name);
  assert.deepEqual(
    fs.readdirSync(roots.cacheRoot).sort(),
    [
      ...CACHE_ENTRIES,
      ...MODEL_CACHE_ENTRIES.filter((name) => !MODEL_CACHE_ROOT_ENTRIES.includes(name)),
    ].sort()
  );
});

test("preserves audit files when AuditLogPath sits inside a wiped folder", async () => {
  const logsDir = path.join(roots.userData, "logs");
  seed(path.join(logsDir, "app.log"), "debug");
  seed(path.join(logsDir, "meeting-audit-alice-2026-11-01.jsonl"), "{}\n");

  assert.deepEqual(
    await removeLocalData({ includeModels: false, roots, auditLogPath: logsDir }),
    []
  );
  assert.equal(exists(logsDir, "app.log"), false);
  assert.equal(exists(logsDir, "meeting-audit-alice-2026-11-01.jsonl"), true);
});

test("cleans pristine mirrored notes in a user-chosen folder and keeps user/edited files", async () => {
  const vault = path.join(root, "Vault");
  const noteText = "---\nid: 1\ntitle: Standup\n---\n\nhello\n";
  const crlfText = "---\nid: 2\ntitle: Sync\n---\n\nbody\n";
  mirrorWrote(roots.userData, vault, "Personal/1-standup.md", noteText);
  mirrorWrote(roots.userData, vault, "Personal/2-sync.md", crlfText);
  // CRLF + BOM re-save still counts as pristine.
  fs.writeFileSync(
    path.join(vault, "Personal/2-sync.md"),
    `\uFEFF${crlfText.replace(/\n/g, "\r\n")}`
  );
  mirrorWrote(roots.userData, vault, "Work/3-edited.md", noteText);
  fs.writeFileSync(path.join(vault, "Work/3-edited.md"), `${noteText}\nuser edit`);
  mirrorWrote(roots.userData, vault, "EmptyMirrorDir", "", "dir");
  seed(path.join(vault, "Personal/my-own-note.md"), "mine");

  assert.deepEqual(
    await removeLocalData({
      includeModels: false,
      roots,
      openDatabase: (databasePath) => new DatabaseSync(databasePath, { readOnly: true }),
    }),
    []
  );
  assert.equal(exists(vault, "Personal/1-standup.md"), false);
  assert.equal(exists(vault, "Personal/2-sync.md"), false);
  assert.equal(exists(vault, "Personal/my-own-note.md"), true);
  assert.equal(exists(vault, "Work/3-edited.md"), true);
  assert.equal(exists(vault, "EmptyMirrorDir"), false);
  assert.equal(exists(roots.userData, "transcriptions.db"), false);
});

test("WipeLocalDataOnLaunch is idempotent per token and wipes again on a new token", async () => {
  seed(path.join(roots.userData, "notes", "n.md"), "secret");
  let browserClears = 0;
  let autoStartDisabled = 0;
  let masterKeyDeleted = 0;
  const runWipe = (snapshot) =>
    wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      readDevicePolicy: async () => snapshot,
      clearBrowserData: async () => {
        browserClears += 1;
      },
      disableAutoStart: () => {
        autoStartDisabled += 1;
      },
      deleteMasterKey: () => {
        masterKeyDeleted += 1;
      },
      logger: silentLogger(),
      env: {},
    });

  // Absent or invalid policy never triggers a wipe.
  assert.equal(await runWipe({ status: "absent", managed: false }), false);
  assert.equal(
    await runWipe({ status: "invalid", managed: true, wipeLocalDataOnLaunch: "tok-1" }),
    false
  );
  assert.equal(exists(roots.userData, "notes", "n.md"), true);

  // First launch with tok-1 wipes and records token + audit entry.
  assert.equal(
    await runWipe({
      status: "valid",
      managed: true,
      wipeLocalDataOnLaunch: "tok-1",
      wipeLocalDataIncludesModels: false,
    }),
    true
  );
  assert.equal(exists(roots.userData, "notes", "n.md"), false);
  assert.equal(browserClears, 1);
  assert.equal(autoStartDisabled, 1);
  assert.equal(masterKeyDeleted, 1);

  // Second launch with the same token does not wipe again.
  seed(path.join(roots.userData, "notes", "fresh.md"), "new user");
  assert.equal(
    await runWipe({
      status: "valid",
      managed: true,
      wipeLocalDataOnLaunch: "tok-1",
      wipeLocalDataIncludesModels: false,
    }),
    false
  );
  assert.equal(exists(roots.userData, "notes", "fresh.md"), true);

  // A new token wipes again.
  assert.equal(
    await runWipe({
      status: "valid",
      managed: true,
      wipeLocalDataOnLaunch: "tok-2",
      wipeLocalDataIncludesModels: false,
    }),
    true
  );
  assert.equal(exists(roots.userData, "notes", "fresh.md"), false);

  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(events.length, 2);
  assert.ok(
    events.every(
      (e) => e.event === "local-data.wiped" && e.trigger === "device-policy" && e.reason === null
    )
  );
});

test("incomplete wipe keeps token pending, logs incomplete, and retries on next launch", async () => {
  seed(path.join(roots.userData, "notes", "n.md"), "secret");
  let failBrowser = true;
  const runWipe = () =>
    wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      readDevicePolicy: async () => ({
        status: "valid",
        managed: true,
        wipeLocalDataOnLaunch: "tok-retry",
        wipeLocalDataIncludesModels: false,
      }),
      clearBrowserData: async () => {
        if (failBrowser) throw new Error("storage busy");
      },
      disableAutoStart: () => {},
      deleteMasterKey: () => {},
      logger: silentLogger(),
      env: {},
    });

  await assert.rejects(runWipe, (err) => err.errors?.some((e) => e.includes("storage busy")));
  const afterFail = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(afterFail.at(-1).reason, "incomplete");

  // Next launch retries and succeeds, advancing the token.
  failBrowser = false;
  assert.equal(await runWipe(), true);
  assert.equal(await runWipe(), false);
  const afterSuccess = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(afterSuccess.at(-1).reason, null);
});

test("workspace removal wipe clears env secrets, preserves non-prod keyring, and leaves one-time notice", async () => {
  fs.mkdirSync(roots.userData, { recursive: true });
  seed(path.join(roots.userData, ".env"), "OPENAI_API_KEY=sk-1\nCUSTOM_SETTING=abc\n");
  assert.equal(
    requestWorkspaceRemovalWipe(roots.userData, {
      workspaceId: "ws-1",
      removedAt: "2026-11-20T00:00:00.000Z",
    }),
    true
  );

  const env = {
    OPENWHISPR_CHANNEL: "staging",
    OPENAI_API_KEY: "sk-1",
    ANTHROPIC_API_KEY: "sk-ant-decrypted",
    CUSTOM_SETTING: "abc",
    UNRELATED_ENV: "keep",
  };
  let masterKeyDeleted = 0;

  assert.equal(
    await wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      readDevicePolicy: async () => ({ status: "absent", managed: false }),
      clearBrowserData: async () => {},
      disableAutoStart: () => {},
      deleteMasterKey: () => {
        masterKeyDeleted += 1;
      },
      logger: silentLogger(),
      env,
    }),
    true
  );

  assert.equal(masterKeyDeleted, 0, "non-production channel must not delete shared master key");
  assert.equal("OPENAI_API_KEY" in env, false);
  assert.equal("ANTHROPIC_API_KEY" in env, false);
  assert.equal("CUSTOM_SETTING" in env, false);
  assert.equal(env.UNRELATED_ENV, "keep");

  assert.equal(takeWipeNotice(roots.userData), "workspace-removal");
  assert.equal(takeWipeNotice(roots.userData), null);

  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(events.at(-1).trigger, "workspace-removal");
  assert.equal(events.at(-1).reason, null);
});

test("pendingRemoval honors WipeLocalDataIncludesModels: true without a wipe token", async () => {
  seed(path.join(roots.userData, "installed-models.json"), "[]");
  seed(path.join(roots.homeCache, "whisper-models", "m.bin"), "model");
  assert.equal(
    requestWorkspaceRemovalWipe(roots.userData, {
      workspaceId: "ws-1",
      removedAt: "2026-11-20T00:00:00.000Z",
    }),
    true
  );

  assert.equal(
    await wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      readDevicePolicy: async () => ({
        status: "absent",
        managed: false,
        wipeLocalDataIncludesModels: true,
      }),
      clearBrowserData: async () => {},
      disableAutoStart: () => {},
      deleteMasterKey: () => {},
      logger: silentLogger(),
      env: {},
    }),
    true
  );
  assert.equal(exists(roots.userData, "installed-models.json"), false);
  assert.equal(exists(roots.homeCache, "whisper-models"), false);
});

test("invalid device policy still preserves AuditLogPath during a workspace-removal wipe", async () => {
  const logsDir = path.join(roots.userData, "logs");
  seed(path.join(logsDir, "app.log"), "debug");
  seed(path.join(logsDir, "meeting-audit-alice-2026-11-01.jsonl"), "{}\n");
  assert.equal(
    requestWorkspaceRemovalWipe(roots.userData, {
      workspaceId: "ws-1",
      removedAt: "2026-11-20T00:00:00.000Z",
    }),
    true
  );

  assert.equal(
    await wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      readDevicePolicy: async () => ({
        status: "invalid",
        managed: true,
        auditLogPath: logsDir,
      }),
      clearBrowserData: async () => {},
      disableAutoStart: () => {},
      deleteMasterKey: () => {},
      logger: silentLogger(),
      env: {},
    }),
    true
  );

  assert.equal(exists(logsDir, "app.log"), false);
  assert.equal(exists(logsDir, "meeting-audit-alice-2026-11-01.jsonl"), true);
  const events = readAuditLines(logsDir);
  assert.equal(
    events.some((e) => e.event === "local-data.wiped" && e.trigger === "workspace-removal"),
    true
  );
});

test(
  "unreadable mirrored note preserves database and retries cleanly once readable",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async () => {
    const vault = path.join(root, "VaultLocked");
    const noteText = "---\nid: 9\ntitle: Locked\n---\n\nbody\n";
    mirrorWrote(roots.userData, vault, "Personal/9-locked.md", noteText);
    const notePath = path.join(vault, "Personal/9-locked.md");
    fs.chmodSync(notePath, 0o000);
    try {
      const openDatabase = (databasePath) => new DatabaseSync(databasePath, { readOnly: true });
      const firstErrors = await removeLocalData({ includeModels: false, roots, openDatabase });
      assert.equal(firstErrors.length > 0, true);
      assert.equal(exists(roots.userData, "transcriptions.db"), true);

      fs.chmodSync(notePath, 0o600);
      assert.deepEqual(await removeLocalData({ includeModels: false, roots, openDatabase }), []);
      assert.equal(exists(notePath), false);
      assert.equal(exists(roots.userData, "transcriptions.db"), false);
    } finally {
      if (fs.existsSync(notePath)) fs.chmodSync(notePath, 0o600);
    }
  }
);

test(
  "unwritable wipe record rejects and logs incomplete",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async () => {
    fs.mkdirSync(roots.userData, { recursive: true });
    // Pre-create local-data-wipe.json.tmp as a directory so writeFileSync fails.
    fs.mkdirSync(path.join(roots.userData, "local-data-wipe.json.tmp"));
    await assert.rejects(
      () =>
        wipeLocalDataOnLaunch({
          userDataPath: roots.userData,
          appVersion: "1.12.7",
          roots,
          readDevicePolicy: async () => ({
            status: "valid",
            managed: true,
            wipeLocalDataOnLaunch: "tok-unwritable",
            wipeLocalDataIncludesModels: false,
          }),
          clearBrowserData: async () => {},
          disableAutoStart: () => {},
          deleteMasterKey: () => {},
          logger: silentLogger(),
          env: {},
        }),
      (err) => err.errors?.some((e) => e.startsWith("wipe record:"))
    );
    const events = readAuditLines(path.join(roots.userData, "audit"));
    assert.equal(events.at(-1).reason, "incomplete");
  }
);

test("damaged wipe record is repaired so future MDM tokens still wipe", async () => {
  seed(path.join(roots.userData, "local-data-wipe.json"), "{not-valid-json");
  seed(path.join(roots.userData, "notes", "keep.md"), "existing");
  const run = (token) =>
    wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      readDevicePolicy: async () => ({
        status: "valid",
        managed: true,
        wipeLocalDataOnLaunch: token,
        wipeLocalDataIncludesModels: false,
      }),
      clearBrowserData: async () => {},
      disableAutoStart: () => {},
      deleteMasterKey: () => {},
      logger: silentLogger(),
      env: {},
    });

  // Current token counts as acted on and repairs the record on disk.
  assert.equal(await run("tok-1"), false);
  assert.equal(exists(roots.userData, "notes", "keep.md"), true);

  // A later new token now wipes normally instead of being ignored forever.
  assert.equal(await run("tok-2"), true);
  assert.equal(exists(roots.userData, "notes", "keep.md"), false);
});

test("damaged database keeps DB for one retry then deletes it so launch never sticks forever", async () => {
  seed(path.join(roots.userData, "transcriptions.db"), "corrupt-not-sqlite");
  assert.equal(
    requestWorkspaceRemovalWipe(roots.userData, {
      workspaceId: "ws-1",
      removedAt: "2026-11-20T00:00:00.000Z",
    }),
    true
  );
  const run = () =>
    wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      openDatabase: () => {
        throw new Error("database disk image is malformed");
      },
      readDevicePolicy: async () => ({ status: "absent", managed: false }),
      clearBrowserData: async () => {},
      disableAutoStart: () => {},
      deleteMasterKey: () => {},
      logger: silentLogger(),
      env: {},
    });

  // Launch 1 keeps the DB for one retry and rejects.
  await assert.rejects(run, (err) => err.errors?.some((e) => e.includes("malformed")));
  assert.equal(exists(roots.userData, "transcriptions.db"), true);

  // Launch 2 deletes the DB, logs incomplete to audit, clears pendingRemoval, and opens fresh.
  assert.equal(await run(), true);
  assert.equal(exists(roots.userData, "transcriptions.db"), false);
  assert.equal(await run(), false);
  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(events.at(-1).event, "local-data.wiped");
  assert.equal(events.at(-1).reason, "incomplete");
});

test("unplugged external notes drive deletes DB and logs incomplete instead of complete", async () => {
  const unpluggedBase = path.join(roots.mounts[0], "USBDrive", "Notes");
  fs.mkdirSync(roots.userData, { recursive: true });
  const db = new DatabaseSync(path.join(roots.userData, "transcriptions.db"));
  try {
    db.exec(`CREATE TABLE note_mirror_files (
      base_path TEXT NOT NULL, rel_path TEXT NOT NULL, owner_id INTEGER, kind TEXT NOT NULL,
      content_hash TEXT, PRIMARY KEY (base_path, rel_path))`);
    db.prepare("INSERT INTO note_mirror_files VALUES (?, ?, 1, 'note', 'abc')").run(
      unpluggedBase,
      "1-note.md"
    );
  } finally {
    db.close();
  }
  assert.equal(
    requestWorkspaceRemovalWipe(roots.userData, {
      workspaceId: "ws-1",
      removedAt: "2026-11-20T00:00:00.000Z",
    }),
    true
  );

  assert.equal(
    await wipeLocalDataOnLaunch({
      userDataPath: roots.userData,
      appVersion: "1.12.7",
      roots,
      openDatabase: (p) => new DatabaseSync(p, { readOnly: true }),
      readDevicePolicy: async () => ({ status: "absent", managed: false }),
      clearBrowserData: async () => {},
      disableAutoStart: () => {},
      deleteMasterKey: () => {},
      logger: silentLogger(),
      env: {},
    }),
    true
  );
  assert.equal(exists(roots.userData, "transcriptions.db"), false);
  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(events.at(-1).reason, "incomplete");
});

test("inventory lists every userData, cache, and temp path referenced in main.js and src/helpers", () => {
  const repoRoot = path.join(__dirname, "../..");
  const collectJs = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectJs(full));
      else if (entry.name.endsWith(".js") && entry.name !== "localDataWipe.js") out.push(full);
    }
    return out;
  };
  const files = [path.join(repoRoot, "main.js"), ...collectJs(path.join(repoRoot, "src/helpers"))];

  const extractNames = (expr, text) => {
    const trimmed = expr.trim();
    const branchPart = trimmed.includes("?") ? trimmed.slice(trimmed.indexOf("?") + 1) : trimmed;
    const quoted = [...branchPart.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    if (quoted.length > 0) return quoted;
    if (/^[A-Z0-9_]+$/.test(trimmed)) {
      const def = new RegExp(`(?:const|let|var)\\s+${trimmed}\\s*=\\s*["']([^"']+)["']`).exec(text);
      return def ? [def[1]] : [];
    }
    return [];
  };

  const userData = new Set([
    ...USER_DATA_ENTRIES,
    ...MODEL_USER_DATA_ENTRIES,
    ...KEPT_USER_DATA_ENTRIES,
  ]);
  const caches = new Set([...CACHE_ENTRIES, ...MODEL_CACHE_ENTRIES]);
  const cacheRoot = new Set(MODEL_CACHE_ROOT_ENTRIES);
  const missing = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const where = path.relative(repoRoot, file);
    const check = (pattern, known, kind) => {
      for (const match of text.matchAll(pattern)) {
        for (const name of extractNames(match[1], text)) {
          if (!known(name)) missing.push(`${where}: ${kind} ${name}`);
        }
      }
    };
    check(
      /(?:getPath\("userData"\)|userDataDir|userDataPath|bootstrapDirectory),\s*([^,)]+)/g,
      (name) => userData.has(name),
      "userData"
    );
    check(/"\.cache",\s*"openwhispr",\s*([^,)]+)/g, (name) => caches.has(name), "cache");
    check(/path\.join\(getCacheRoot\(\),\s*([^,)]+)/g, (name) => cacheRoot.has(name), "cache root");
    check(
      /getModelsDirForService\(("[^"]+")\)/g,
      (name) => cacheRoot.has(`${name}-models`),
      "models"
    );
    for (const match of text.matchAll(/(?:tmpdir\(\)|getSafeTempDir\(\)),\s*[`"]([^`"$]+)/g)) {
      if (!TEMP_PREFIXES.some((prefix) => match[1].startsWith(prefix))) {
        missing.push(`${where}: temp ${match[1]}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("startApp runs the launch wipe before logger, catalog, and core managers", () => {
  const main = fs.readFileSync(path.join(__dirname, "../../main.js"), "utf8");
  const startApp = main.slice(main.indexOf("async function startApp()"));
  const at = (snippet) => {
    const idx = startApp.indexOf(snippet);
    assert.ok(idx >= 0, `startApp() contains ${snippet}`);
    return idx;
  };
  const wipe = at("await wipeLocalDataOnLaunch(");
  assert.ok(at("await reapStaleSidecars();") < wipe);
  for (const later of [
    "debugLogger.ensureFileLogging();",
    "await registryLoader.start();",
    "initializeCoreManagers();",
  ]) {
    assert.ok(wipe < at(later), `wipe runs before ${later}`);
  }
  assert.ok(wipe < at("autoStart.scheduleRelaunch(OAUTH_PROTOCOL)"));
});

test("MDM scripts keep the exact same entry lists as localDataWipe.js", () => {
  const scriptsDir = path.join(__dirname, "../../scripts/mdm");
  const bash = fs.readFileSync(path.join(scriptsDir, "wipe-local-data-macos.sh"), "utf8");
  const ps1 = fs.readFileSync(path.join(scriptsDir, "wipe-local-data-windows.ps1"), "utf8");

  const bashList = (name) => new RegExp(`^${name}=\\(([^)]*)\\)`, "m").exec(bash)[1].split(/\s+/);
  const ps1List = (name) =>
    [...new RegExp(`^\\$${name} = @\\(([^)]*)\\)`, "m").exec(ps1)[1].matchAll(/"([^"]+)"/g)].map(
      (m) => m[1]
    );

  for (const [bashName, ps1Name, expected] of [
    ["kept_user_data", "keptUserData", KEPT_USER_DATA_ENTRIES],
    ["model_user_data", "modelUserData", MODEL_USER_DATA_ENTRIES],
    ["model_cache", "modelCache", MODEL_CACHE_ENTRIES],
    ["temp_prefixes", "tempPrefixes", TEMP_PREFIXES],
  ]) {
    assert.deepEqual(bashList(bashName), expected, bashName);
    assert.deepEqual(ps1List(ps1Name), expected, ps1Name);
  }
  assert.deepEqual(ps1List("modelCacheRoot"), MODEL_CACHE_ROOT_ENTRIES, "modelCacheRoot");
});

test(
  "macOS MDM script cleans a home hermetically, refuses symlinks, and supports --include-models",
  { skip: process.platform === "win32" },
  () => {
    const script = path.join(__dirname, "../../scripts/mdm/wipe-local-data-macos.sh");
    const home = path.join(root, "fake-home");
    const dataDir = path.join(home, "Library/Application Support/open-whispr");
    const cacheDir = path.join(home, ".cache/openwhispr");
    const tmpDir = path.join(root, "fake-tmp");
    const sysTmpDir = path.join(root, "fake-sys-tmp");
    const stubBin = path.join(root, "stub-bin");
    const securityLog = path.join(root, "security-calls.log");

    // Stub pkill, pgrep, and security so running tests never touches a real app or keychain.
    fs.mkdirSync(stubBin, { recursive: true });
    for (const [tool, body] of [
      ["pkill", "#!/bin/sh\nexit 1\n"],
      ["pgrep", "#!/bin/sh\nexit 1\n"],
      ["security", `#!/bin/sh\nprintf '%s\\n' "$*" >> "${securityLog}"\nexit 0\n`],
    ]) {
      const p = path.join(stubBin, tool);
      fs.writeFileSync(p, body, { mode: 0o755 });
    }
    const env = {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
      TMPDIR: tmpDir,
      OPENWHISPR_WIPE_SYS_TMP: sysTmpDir,
    };

    seed(path.join(dataDir, "transcriptions.db"), "db");
    seed(path.join(dataDir, "audit/keep.jsonl"), "{}\n");
    seed(path.join(dataDir, "local-data-wipe.json"), '{"token":"t1"}');
    seed(path.join(dataDir, "installed-models.json"), "[]");
    seed(path.join(cacheDir, "qdrant-data/idx"), "idx");
    seed(path.join(cacheDir, "whisper-models/m.bin"), "model");
    seed(path.join(home, ".openwhispr/cli-bridge.json"), "{}");
    seed(path.join(home, ".openwhispr/cli-config.json"), '{"apiKey":"k"}');
    seed(path.join(home, "Library/Keychains/login.keychain-db"), "fake-kc");
    seed(path.join(tmpDir, "ow-temp.wav"), "wav");
    seed(path.join(tmpDir, "other-app.tmp"), "keep");
    seed(path.join(sysTmpDir, "ow-sys.tmp"), "wav");
    seed(path.join(sysTmpDir, "other-sys.tmp"), "keep");

    // Default run (with Jamf $1-$3 prefix and trailing slashes): keeps audit, wipe record, and models.
    execFileSync("/bin/bash", [script, "/", "MacBook", "alice", "", `${home}//`], { env });
    assert.equal(exists(dataDir, "transcriptions.db"), false);
    assert.equal(exists(dataDir, "audit/keep.jsonl"), true);
    assert.equal(exists(dataDir, "local-data-wipe.json"), true);
    assert.equal(exists(dataDir, "installed-models.json"), true);
    assert.equal(exists(cacheDir, "qdrant-data"), false);
    assert.equal(exists(cacheDir, "whisper-models/m.bin"), true);
    assert.equal(exists(home, ".openwhispr/cli-bridge.json"), false);
    assert.equal(exists(home, ".openwhispr/cli-config.json"), false);
    assert.equal(exists(tmpDir, "ow-temp.wav"), false);
    assert.equal(exists(tmpDir, "other-app.tmp"), true);
    assert.equal(exists(sysTmpDir, "ow-sys.tmp"), false);
    assert.equal(exists(sysTmpDir, "other-sys.tmp"), true);
    assert.match(fs.readFileSync(securityLog, "utf8"), /login\.keychain-db/);

    // --include-models removes models too while still preserving audit log.
    execFileSync("/bin/bash", [script, "--include-models", home], { env });
    assert.equal(exists(dataDir, "installed-models.json"), false);
    assert.equal(exists(cacheDir, "whisper-models"), false);
    assert.equal(exists(dataDir, "audit/keep.jsonl"), true);

    // Re-running on an already-clean home prints no "Cleaned" line.
    const emptyOut = execFileSync("/bin/bash", [script, home], { env, encoding: "utf8" });
    assert.equal(emptyOut.trim(), "");

    // Symlinked intermediate folder (.cache -> outside) is refused without deleting target.
    const outside = path.join(root, "outside");
    seed(path.join(outside, "openwhispr", "keep.txt"), "safe");
    fs.rmSync(path.join(home, ".cache"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(home, ".cache"));
    assert.throws(() => execFileSync("/bin/bash", [script, home], { env, stdio: "pipe" }));
    assert.equal(exists(outside, "openwhispr", "keep.txt"), true);

    // Symlinked home passed with multiple trailing slashes is also refused.
    const symlinkHome = path.join(root, "symlink-home");
    fs.symlinkSync(outside, symlinkHome);
    assert.throws(() =>
      execFileSync("/bin/bash", [script, `${symlinkHome}//`], { env, stdio: "pipe" })
    );
  }
);
