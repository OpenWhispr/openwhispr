const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { dirLinkType } = require("./harness/symlinks.js");
const { DatabaseSync } = require("node:sqlite");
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

// better-sqlite3 is built for Electron, so Node's own SQLite stands in for it.
const originalLoad = Module._load;
Module._load = function patchedLoad(request, ...rest) {
  if (request !== "better-sqlite3") return originalLoad.call(this, request, ...rest);
  return class extends DatabaseSync {
    constructor(databasePath) {
      super(databasePath, { readOnly: true });
    }
  };
};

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

const launch = (overrides) =>
  wipeLocalDataOnLaunch({
    userDataPath: roots.userData,
    appVersion: "1.12.7",
    roots,
    readDevicePolicy: async () => ({ status: "absent", managed: false }),
    clearBrowserData: async () => {},
    disableAutoStart: () => {},
    deleteMasterKey: () => {},
    logger: silentLogger(),
    env: {},
    ...overrides,
  });

for (const reason of ["workspace-removal", "device-policy"]) {
  test(`${reason} clears desktop routines and SQLite recovery files`, async () => {
    const files = ["", "-wal", "-shm", "-journal"].map((suffix) =>
      path.join(roots.userData, "desktop-routines.db" + suffix)
    );
    for (const file of files) seed(file, "private routine text");
    if (reason === "workspace-removal") {
      requestWorkspaceRemovalWipe(roots.userData, {
        workspaceId: "ws-1",
        removedAt: "2026-11-20T00:00:00.000Z",
      });
    }
    assert.equal(
      await launch(
        reason === "device-policy"
          ? {
              readDevicePolicy: async () => ({
                status: "valid",
                managed: true,
                wipeLocalDataOnLaunch: "wipe-routines",
              }),
            }
          : {}
      ),
      true
    );
    for (const file of files) assert.equal(exists(file), false, file);
  });
}

const NOTHING_LEFT = { errors: [], leftBehind: [], retryNotes: false };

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

  assert.deepEqual(await removeLocalData({ includeModels: false, roots }), NOTHING_LEFT);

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

  assert.deepEqual(await removeLocalData({ includeModels: true, roots }), NOTHING_LEFT);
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
    NOTHING_LEFT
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

  assert.deepEqual(await removeLocalData({ includeModels: false, roots }), NOTHING_LEFT);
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
    launch({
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
  let autoStartDisabled = 0;
  const runWipe = () =>
    launch({
      readDevicePolicy: async () => ({
        status: "valid",
        managed: true,
        wipeLocalDataOnLaunch: "tok-retry",
        wipeLocalDataIncludesModels: false,
      }),
      clearBrowserData: async () => {
        if (failBrowser) throw new Error("storage busy");
      },
      disableAutoStart: () => {
        autoStartDisabled += 1;
      },
    });

  await assert.rejects(runWipe, (err) => err.errors?.some((e) => e.includes("storage busy")));
  const afterFail = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(afterFail.at(-1).reason, "incomplete");
  assert.equal(autoStartDisabled, 0, "launch at login starts the retry");

  // Next launch retries and succeeds, advancing the token.
  failBrowser = false;
  assert.equal(await runWipe(), true);
  assert.equal(autoStartDisabled, 1);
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
    await launch({
      deleteMasterKey: () => {
        masterKeyDeleted += 1;
      },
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
    await launch({
      readDevicePolicy: async () => ({
        status: "absent",
        managed: false,
        wipeLocalDataIncludesModels: true,
      }),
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
    await launch({
      readDevicePolicy: async () => ({
        status: "invalid",
        managed: true,
        auditLogPath: logsDir,
      }),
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
  {
    skip:
      process.platform === "win32"
        ? "Windows has no POSIX file modes"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  async () => {
    const vault = path.join(root, "VaultLocked");
    const noteText = "---\nid: 9\ntitle: Locked\n---\n\nbody\n";
    mirrorWrote(roots.userData, vault, "Personal/9-locked.md", noteText);
    const notePath = path.join(vault, "Personal/9-locked.md");
    fs.chmodSync(notePath, 0o000);
    try {
      const first = await removeLocalData({ includeModels: false, roots });
      assert.equal(first.errors.length, 1);
      assert.equal(first.retryNotes, true);
      assert.equal(exists(roots.userData, "transcriptions.db"), true);

      fs.chmodSync(notePath, 0o600);
      assert.deepEqual(await removeLocalData({ includeModels: false, roots }), NOTHING_LEFT);
      assert.equal(exists(notePath), false);
      assert.equal(exists(roots.userData, "transcriptions.db"), false);
    } finally {
      if (fs.existsSync(notePath)) fs.chmodSync(notePath, 0o600);
    }
  }
);

test("unwritable wipe record rejects and logs incomplete", async () => {
  fs.mkdirSync(roots.userData, { recursive: true });
  // Pre-create local-data-wipe.json.tmp as a directory so writeFileSync fails.
  fs.mkdirSync(path.join(roots.userData, "local-data-wipe.json.tmp"));
  await assert.rejects(
    () =>
      launch({
        readDevicePolicy: async () => ({
          status: "valid",
          managed: true,
          wipeLocalDataOnLaunch: "tok-unwritable",
          wipeLocalDataIncludesModels: false,
        }),
      }),
    (err) => err.errors?.some((e) => e.startsWith("wipe record:"))
  );
  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(events.at(-1).reason, "incomplete");
});

test("damaged wipe record is repaired so future MDM tokens still wipe", async () => {
  seed(path.join(roots.userData, "local-data-wipe.json"), "{not-valid-json");
  seed(path.join(roots.userData, "notes", "keep.md"), "existing");
  const run = (token) =>
    launch({
      readDevicePolicy: async () => ({
        status: "valid",
        managed: true,
        wipeLocalDataOnLaunch: token,
        wipeLocalDataIncludesModels: false,
      }),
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

  // Launch 1 keeps the DB for one retry and rejects.
  await assert.rejects(launch, (err) => err.errors?.some((e) => e.includes("not a database")));
  assert.equal(exists(roots.userData, "transcriptions.db"), true);

  // Launch 2 deletes the DB, logs incomplete to audit, clears pendingRemoval, and opens fresh.
  assert.equal(await launch(), true);
  assert.equal(exists(roots.userData, "transcriptions.db"), false);
  assert.equal(await launch(), false);
  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(events.at(-1).event, "local-data.wiped");
  assert.equal(events.at(-1).reason, "incomplete");
});

test("a wipe that left notes behind stays incomplete in the audit log when a later launch finishes it", async () => {
  seed(path.join(roots.userData, "transcriptions.db"), "corrupt-not-sqlite");
  requestWorkspaceRemovalWipe(roots.userData, {
    workspaceId: "ws-1",
    removedAt: "2026-11-20T00:00:00.000Z",
  });
  const clearBrowserData = async () => {
    throw new Error("storage busy");
  };

  await assert.rejects(() => launch({ clearBrowserData }));
  // The notes' retry is spent, so the database that listed them goes while another store fails.
  await assert.rejects(() => launch({ clearBrowserData }));
  assert.equal(exists(roots.userData, "transcriptions.db"), false);

  assert.equal(await launch(), true);
  const reasons = readAuditLines(path.join(roots.userData, "audit")).map((e) => e.reason);
  assert.deepEqual(reasons, ["incomplete", "incomplete", "incomplete"]);

  // The next wipe starts clean.
  requestWorkspaceRemovalWipe(roots.userData, {
    workspaceId: "ws-2",
    removedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(await launch(), true);
  assert.equal(readAuditLines(path.join(roots.userData, "audit")).at(-1).reason, null);
});

test("the audit line goes to the default folder when AuditLogPath doesn't answer", async (t) => {
  const share = path.join(root, "share");
  requestWorkspaceRemovalWipe(roots.userData, {
    workspaceId: "ws-1",
    removedAt: "2026-11-20T00:00:00.000Z",
  });
  const { mkdir } = fs.promises;
  t.mock.method(fs.promises, "mkdir", (dir, options) =>
    dir === share ? new Promise(() => {}) : mkdir(dir, options)
  );
  const { setTimeout: realSetTimeout } = global;
  t.mock.method(global, "setTimeout", (callback, ms, ...args) =>
    realSetTimeout(callback, Math.min(ms, 200), ...args)
  );
  // The wait itself doesn't hold the process open.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const readDevicePolicy = async () => ({
      status: "absent",
      managed: false,
      auditLogPath: share,
    });
    assert.equal(await launch({ readDevicePolicy }), true);
  } finally {
    clearInterval(keepAlive);
  }
  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.deepEqual(
    events.map((e) => [e.event, e.reason]),
    [["local-data.wiped", null]]
  );
});

test("a damaged wipe record waits for a readable policy before it is repaired", async () => {
  seed(path.join(roots.userData, "local-data-wipe.json"), "{not-valid-json");
  seed(path.join(roots.userData, "notes", "keep.md"), "existing");

  assert.equal(
    await launch({ readDevicePolicy: async () => ({ status: "invalid", managed: true }) }),
    false
  );
  // Saved as "no token", the record would make this one look new and wipe the device again.
  const readDevicePolicy = async () => ({
    status: "valid",
    managed: true,
    wipeLocalDataOnLaunch: "tok-1",
  });
  assert.equal(await launch({ readDevicePolicy }), false);
  assert.equal(exists(roots.userData, "notes", "keep.md"), true);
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

  assert.equal(await launch(), true);
  assert.equal(exists(roots.userData, "transcriptions.db"), false);
  const events = readAuditLines(path.join(roots.userData, "audit"));
  assert.equal(events.at(-1).reason, "incomplete");
});

test("symlinked store unlinks the link, logs incomplete, and keeps incomplete across a retry", async () => {
  const outside = path.join(root, "outside-notes");
  seed(path.join(outside, "secret.md"), "stay");
  fs.mkdirSync(roots.userData, { recursive: true });
  fs.symlinkSync(outside, path.join(roots.userData, "notes"), dirLinkType);
  requestWorkspaceRemovalWipe(roots.userData, {
    workspaceId: "ws-1",
    removedAt: "2026-11-20T00:00:00.000Z",
  });

  // Launch 1 unlinks the symlink without touching outside, and fails on browser data.
  await assert.rejects(() =>
    launch({
      clearBrowserData: async () => {
        throw new Error("storage busy");
      },
    })
  );
  assert.equal(exists(roots.userData, "notes"), false);
  assert.equal(exists(outside, "secret.md"), true);

  // Launch 2 succeeds and still marks the audit event incomplete even though the link is gone.
  assert.equal(await launch(), true);
  const reasons = readAuditLines(path.join(roots.userData, "audit")).map((e) => e.reason);
  assert.deepEqual(reasons, ["incomplete", "incomplete"]);

  // A later clean wipe logs complete again.
  requestWorkspaceRemovalWipe(roots.userData, {
    workspaceId: "ws-2",
    removedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(await launch(), true);
  assert.equal(readAuditLines(path.join(roots.userData, "audit")).at(-1).reason, null);
});

test("retiring an incomplete MDM wipe token clears stale retry and leftBehind flags", async () => {
  const outside = path.join(root, "outside-store");
  seed(path.join(outside, "stay.md"), "stay");
  fs.mkdirSync(roots.userData, { recursive: true });
  fs.symlinkSync(outside, path.join(roots.userData, "notes"), dirLinkType);
  seed(path.join(roots.userData, "transcriptions.db"), "corrupt-not-sqlite");

  const withToken = (token) =>
    launch({
      readDevicePolicy: async () =>
        token
          ? { status: "valid", managed: true, wipeLocalDataOnLaunch: token }
          : { status: "absent", managed: false },
    });

  // Launch 1 fails on corrupt DB (persists notesRetried + leftBehind from the unlinked symlink).
  await assert.rejects(() => withToken("tok-1"));
  const persisted = JSON.parse(
    fs.readFileSync(path.join(roots.userData, "local-data-wipe.json"), "utf8")
  );
  assert.deepEqual([persisted.notesRetried, persisted.leftBehind], [true, true]);

  // IT retires the token: the stale flags are cleared.
  assert.equal(await withToken(null), false);
  const cleared = JSON.parse(
    fs.readFileSync(path.join(roots.userData, "local-data-wipe.json"), "utf8")
  );
  assert.equal(cleared.notesRetried, undefined);
  assert.equal(cleared.leftBehind, undefined);

  // A future wipe starts fresh: gets its DB retry and logs complete once clean.
  await assert.rejects(() => withToken("tok-2"));
  assert.equal(exists(roots.userData, "transcriptions.db"), true);
  fs.rmSync(path.join(roots.userData, "transcriptions.db"), { force: true });
  assert.equal(await withToken("tok-2"), true);
  assert.equal(readAuditLines(path.join(roots.userData, "audit")).at(-1).reason, null);
});

test(
  "unplugged drive paired with a retried note logs complete if reconnected before Launch 2",
  {
    skip:
      process.platform === "win32"
        ? "Windows has no POSIX file modes"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  async () => {
    const vault = path.join(root, "VaultBoth");
    const realMounts = path.join(fs.realpathSync(root), "Volumes");
    const usbVault = path.join(realMounts, "USBDrive", "Notes");
    const noteText = "---\nid: 11\ntitle: Both\n---\n\nbody\n";
    mirrorWrote(roots.userData, vault, "Personal/11-both.md", noteText);
    const db = new DatabaseSync(path.join(roots.userData, "transcriptions.db"));
    try {
      db.prepare("INSERT INTO note_mirror_files VALUES (?, ?, 2, 'note', ?)").run(
        usbVault,
        "Personal/12-usb.md",
        crypto.createHash("sha256").update(noteText, "utf8").digest("hex")
      );
    } finally {
      db.close();
    }
    const lockedPath = path.join(vault, "Personal/11-both.md");
    fs.chmodSync(lockedPath, 0o000);
    requestWorkspaceRemovalWipe(roots.userData, {
      workspaceId: "ws-1",
      removedAt: "2026-11-20T00:00:00.000Z",
    });
    const run = () => launch({ roots: { ...roots, mounts: [realMounts] } });

    try {
      // Launch 1 keeps DB for the locked note and must not persist leftBehind for the USB drive.
      await assert.rejects(run);
      assert.equal(exists(roots.userData, "transcriptions.db"), true);

      // Reconnect the USB drive and unlock the note before Launch 2.
      fs.chmodSync(lockedPath, 0o600);
      seed(path.join(usbVault, "Personal/12-usb.md"), noteText);

      assert.equal(await run(), true);
      assert.equal(exists(lockedPath), false);
      assert.equal(exists(usbVault, "Personal/12-usb.md"), false);
      assert.equal(exists(roots.userData, "transcriptions.db"), false);
      assert.equal(readAuditLines(path.join(roots.userData, "audit")).at(-1).reason, null);
    } finally {
      if (fs.existsSync(lockedPath)) fs.chmodSync(lockedPath, 0o600);
    }
  }
);

test("inventory lists every userData, cache, and temp path the app builds", () => {
  const repoRoot = path.join(__dirname, "../..");
  const files = [
    "main.js",
    ...fs
      .readdirSync(path.join(repoRoot, "src"), { recursive: true })
      .map((name) => path.posix.join("src", name.split(path.sep).join("/")))
      .filter((name) => /\.([cm]?js|ts)$/.test(name) && !name.endsWith("/localDataWipe.js")),
  ];
  // Entries the scan can't read, checked by hand.
  const reviewed = [
    // Downloaded GPU packs, with nothing of the user's in them.
    "src/helpers/gpuBinaryManager.js: temp asset.name",
    "src/helpers/gpuBinaryManager.js: temp temp-extract-",
    // paid-key-checks.json, from paidKeyCheck.js.
    "src/helpers/ipcHandlers.js: userData PAID_KEY_CHECKS_FILE",
    // enterprise-audio-device-id, from enterpriseAudioSetup.js.
    "src/helpers/ipcHandlers.js: userData ENTERPRISE_AUDIO_DEVICE_ID_FILE",
    // Each service is checked where it is asked for.
    "src/helpers/modelDirUtils.js: cache root `${service}-models`",
    // Looks for a database from the old bundle.
    "src/helpers/postMigrationDetector.js: userData name",
  ];

  const within = (entries) => (name) => entries.includes(name);
  const stores = [
    {
      kind: "userData",
      folder: /^(app\.getPath\("userData"\)|userDataDir|userDataPath|bootstrapDirectory)$/,
      known: within([...USER_DATA_ENTRIES, ...MODEL_USER_DATA_ENTRIES, ...KEPT_USER_DATA_ENTRIES]),
    },
    {
      kind: "cache",
      folder: /^(path\.join\( ?)?(os\.)?homedir\(\), "\.cache", "openwhispr"\)?$/,
      known: within([...CACHE_ENTRIES, ...MODEL_CACHE_ENTRIES]),
    },
    {
      kind: "cache root",
      folder: /^getCacheRoot\(\)$/,
      known: within(MODEL_CACHE_ROOT_ENTRIES),
    },
    {
      kind: "temp",
      folder: /^((os\.)?tmpdir|getSafeTempDir|getUserTempDir)\(\)$/,
      known: (name) => TEMP_PREFIXES.some((prefix) => name.startsWith(prefix)),
    },
  ];

  // What a name last stood for: `const name = …;` or `for (const name of […])`.
  const definitionOf = (name, textBefore) => {
    if (!/^\w+$/.test(name)) return null;
    const pattern = `\\b(?:const|let) ${name} (?:= ([^;]+);|of (\\[[^\\]]*\\]))`;
    const last = [...textBefore.matchAll(new RegExp(pattern, "g"))].at(-1);
    return last ? (last[1] ?? last[2]) : null;
  };
  const literalsIn = (expression) => {
    const trimmed = expression.trim();
    if (trimmed.startsWith("`")) {
      const match = /^`([^`$]+)/.exec(trimmed);
      return match ? [match[1]] : [];
    }
    const branches = trimmed.startsWith('"') ? trimmed : trimmed.slice(trimmed.indexOf("?") + 1);
    return [...branches.matchAll(/"([^"]+)"|`([^`$]+)/g)].map((match) => match[1] ?? match[2]);
  };
  const namesIn = (expression, textBefore) => {
    const trimmed = expression.trim();
    const arrayMatch = /^\[([\s\S]*)\]$/.exec(trimmed);
    if (arrayMatch) {
      return arrayMatch[1]
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .flatMap((part) => {
          const resolved = namesIn(part, textBefore);
          return resolved.length > 0 ? resolved : [part];
        });
    }
    const literals = literalsIn(trimmed);
    if (literals.length > 0) return literals;
    const def = definitionOf(trimmed, textBefore);
    return def ? namesIn(def, textBefore) : [];
  };

  const missing = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(repoRoot, file), "utf8").replace(/\s+/g, " ");
    const joins = text.matchAll(
      /path\.join\( ?((?:os\.)?homedir\(\), "\.cache", "openwhispr"|[\w.]+(?:\("?\w*"?\))?), ([^,)]+)/g
    );
    for (const { 1: folder, 2: entry, index } of joins) {
      const textBefore = text.slice(0, index);
      const store = stores.find(
        (each) => each.folder.test(folder) || each.folder.test(definitionOf(folder, textBefore))
      );
      if (!store) continue;
      const name = entry.trim();
      const names = namesIn(name, textBefore);
      const unlisted = names.length > 0 ? names.filter((each) => !store.known(each)) : [name];
      missing.push(...unlisted.map((each) => `${file}: ${store.kind} ${each}`));
    }
    for (const [, service] of text.matchAll(/getModelsDirForService\("([^"]+)"\)/g)) {
      if (!MODEL_CACHE_ROOT_ENTRIES.includes(`${service}-models`)) {
        missing.push(`${file}: models ${service}`);
      }
    }
  }
  assert.deepEqual(
    missing.filter((entry) => !reviewed.includes(entry)),
    []
  );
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

// Every tool that acts on the real Mac is stubbed, so a test never touches a running app or keychain.
function macosScript(stubs = {}) {
  const paths = {
    home: path.join(root, "fake-home"),
    tmp: path.join(root, "fake-tmp"),
    sysTmp: path.join(root, "fake-sys-tmp"),
    securityLog: path.join(root, "security-calls.log"),
  };
  const bin = path.join(root, "stub-bin");
  const tools = {
    pkill: "exit 1",
    pgrep: "exit 1",
    security: `echo "$*" >> "${paths.securityLog}"`,
    ...stubs,
  };
  for (const [tool, body] of Object.entries(tools)) {
    seed(path.join(bin, tool), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(bin, tool), 0o755);
  }
  const dataDir = path.join(paths.home, "Library/Application Support/open-whispr");
  seed(path.join(dataDir, "transcriptions.db"), "db");
  const run = (args, script = path.join(__dirname, "../../scripts/mdm/wipe-local-data-macos.sh")) =>
    spawnSync("/bin/bash", [script, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: paths.tmp,
        OPENWHISPR_WIPE_SYS_TMP: paths.sysTmp,
      },
    });
  return { ...paths, dataDir, run };
}

test(
  "macOS MDM script cleans a home hermetically, refuses symlinks, and supports --include-models",
  { skip: process.platform === "win32" && "the script runs in bash on macOS" },
  () => {
    const { home, tmp, sysTmp, securityLog, dataDir, run } = macosScript();
    const cacheDir = path.join(home, ".cache/openwhispr");
    seed(path.join(dataDir, "audit/keep.jsonl"), "{}\n");
    seed(path.join(dataDir, "local-data-wipe.json"), '{"token":"t1"}');
    seed(path.join(dataDir, "installed-models.json"), "[]");
    seed(path.join(dataDir, "voice-harness/report.json"), "{}");
    seed(path.join(cacheDir, "qdrant-data/idx"), "idx");
    seed(path.join(cacheDir, "whisper-models/m.bin"), "model");
    seed(path.join(cacheDir, "voice-models/silero_vad.onnx"), "model");
    seed(path.join(home, ".openwhispr/cli-bridge.json"), "{}");
    seed(path.join(home, ".openwhispr/cli-config.json"), '{"apiKey":"k"}');
    seed(path.join(home, "Library/Keychains/login.keychain-db"), "fake-kc");
    seed(path.join(tmp, "ow-temp.wav"), "wav");
    seed(path.join(tmp, "other-app.tmp"), "keep");
    seed(path.join(sysTmp, "ow-sys.tmp"), "wav");
    seed(path.join(sysTmp, "other-sys.tmp"), "keep");

    // Default run (with Jamf $1-$3 prefix and trailing slashes): keeps audit, wipe record, and models.
    const first = run(["/", "MacBook", "alice", "", `${home}//`]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), `Cleaned OpenWhispr local data in ${home}`);
    assert.equal(exists(dataDir, "transcriptions.db"), false);
    assert.equal(exists(dataDir, "audit/keep.jsonl"), true);
    assert.equal(exists(dataDir, "local-data-wipe.json"), true);
    assert.equal(exists(dataDir, "installed-models.json"), true);
    assert.equal(exists(dataDir, "voice-harness"), false);
    assert.equal(exists(cacheDir, "qdrant-data"), false);
    assert.equal(exists(cacheDir, "whisper-models/m.bin"), true);
    assert.equal(exists(cacheDir, "voice-models/silero_vad.onnx"), true);
    assert.equal(exists(home, ".openwhispr/cli-bridge.json"), false);
    assert.equal(exists(home, ".openwhispr/cli-config.json"), false);
    assert.deepEqual(fs.readdirSync(tmp), ["other-app.tmp"]);
    assert.deepEqual(fs.readdirSync(sysTmp), ["other-sys.tmp"]);
    assert.match(fs.readFileSync(securityLog, "utf8"), /login\.keychain-db/);

    // --include-models removes models too while still preserving audit log.
    assert.equal(run(["--include-models", home]).status, 0);
    assert.equal(exists(dataDir, "installed-models.json"), false);
    assert.equal(exists(cacheDir, "whisper-models"), false);
    assert.equal(exists(cacheDir, "voice-models"), false);
    assert.equal(exists(dataDir, "audit/keep.jsonl"), true);

    // Re-running on an already-clean home prints no "Cleaned" line.
    const again = run([home]);
    assert.deepEqual([again.status, again.stdout], [0, ""]);

    // A symlinked folder (.cache -> outside) is refused, and the rest is cleaned without a "Cleaned" line.
    const outside = path.join(root, "outside");
    seed(path.join(outside, "openwhispr", "keep.txt"), "safe");
    seed(path.join(dataDir, "transcriptions.db"), "db");
    fs.rmSync(path.join(home, ".cache"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(home, ".cache"));
    const linked = run([home]);
    assert.deepEqual([linked.status, linked.stdout], [1, ""]);
    assert.equal(exists(outside, "openwhispr", "keep.txt"), true);
    assert.equal(exists(dataDir, "transcriptions.db"), false);

    // Symlinked home passed with multiple trailing slashes is also refused.
    const symlinkHome = path.join(root, "symlink-home");
    fs.symlinkSync(outside, symlinkHome);
    assert.equal(run([`${symlinkHome}//`]).status, 1);
  }
);

test(
  "macOS MDM script leaves a home alone while OpenWhispr won't quit",
  { skip: process.platform === "win32" && "the script runs in bash on macOS" },
  () => {
    const { home, dataDir, run } = macosScript({ pkill: "exit 0", pgrep: "exit 0", sleep: "" });
    const result = run([home]);
    assert.deepEqual([result.status, result.stdout], [1, ""]);
    assert.match(result.stderr, /OpenWhispr is still running/);
    assert.equal(exists(dataDir, "transcriptions.db"), true);
  }
);

test(
  "macOS MDM script reports a folder it can't read",
  {
    skip:
      process.platform === "win32"
        ? "the script runs in bash on macOS"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  () => {
    const { home, dataDir, run } = macosScript();
    fs.chmodSync(dataDir, 0o300);
    try {
      const result = run([home]);
      assert.deepEqual([result.status, result.stdout], [1, ""]);
      assert.match(result.stderr, /Cannot read: /);
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
  }
);

test(
  "macOS MDM script fails on a symlinked or unreadable temp folder",
  {
    skip:
      process.platform === "win32"
        ? "the script runs in bash on macOS"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  () => {
    const outside = path.join(root, "outside-tmp");
    seed(path.join(outside, "ow-stay.wav"), "stay");
    const { home, tmp, run } = macosScript();
    fs.symlinkSync(outside, tmp);
    const linked = run([home]);
    assert.deepEqual([linked.status, linked.stdout], [1, ""]);
    assert.match(linked.stderr, /Skipping non-directory or symlink/);
    assert.equal(exists(outside, "ow-stay.wav"), true);

    fs.unlinkSync(tmp);
    fs.mkdirSync(tmp, { mode: 0o300 });
    try {
      const unreadable = run([home]);
      assert.deepEqual([unreadable.status, unreadable.stdout], [1, ""]);
      assert.match(unreadable.stderr, /Cannot read: /);
    } finally {
      fs.chmodSync(tmp, 0o700);
    }
  }
);

test(
  "macOS MDM script run as root skips a home whose owner_uid cannot be read",
  {
    skip:
      process.platform === "win32"
        ? "the script runs in bash on macOS"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../scripts/mdm/wipe-local-data-macos.sh"),
      "utf8"
    );
    const asRoot = path.join(root, "as-root-empty-uid.sh");
    fs.writeFileSync(asRoot, source.replaceAll("$EUID", "0"));
    const { home, dataDir, run } = macosScript({ stat: "exit 1" });
    const emptyUid = run([home], asRoot);
    assert.deepEqual([emptyUid.status, emptyUid.stdout], [1, ""]);
    assert.match(emptyUid.stderr, /Skipping root-owned or unreadable home/);
    assert.equal(exists(dataDir, "transcriptions.db"), true);
  }
);

test(
  "macOS MDM script run as root removes everything as the home's owner",
  {
    skip:
      process.platform === "win32"
        ? "the script runs in bash on macOS"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  () => {
    const rootCalls = path.join(root, "calls-as-root.log");
    const userTmp = path.join(root, "fake-user-tmp");
    // sudo marks what it runs, so rm and security can tell root's calls from the owner's.
    const unlessOwner = (tool) =>
      `[ "$AS_USER" = "${os.userInfo().username}" ] || echo "${tool} $*" >> "${rootCalls}"`;
    const { home, tmp, dataDir, run } = macosScript({
      sudo: [
        '[ "$1 $2" = "-H -u" ] || exit 1',
        'AS_USER="$3"; export AS_USER; shift 3',
        `[ "$1" = getconf ] && { echo "${userTmp}/"; exit 0; }`,
        'exec "$@"',
      ].join("\n"),
      rm: `${unlessOwner("rm")}\nexec /bin/rm "$@"`,
      security: unlessOwner("security"),
    });
    seed(path.join(home, ".openwhispr/cli-config.json"), "{}");
    seed(path.join(home, ".cache/openwhispr/qdrant-data/idx"), "idx");
    seed(path.join(home, "Library/Keychains/login.keychain-db"), "fake-kc");
    seed(path.join(tmp, "ow-temp.wav"), "wav");
    seed(path.join(userTmp, "ow-user.wav"), "wav");

    const source = fs.readFileSync(
      path.join(__dirname, "../../scripts/mdm/wipe-local-data-macos.sh"),
      "utf8"
    );
    assert.match(source, /\$EUID/);
    const asRoot = path.join(root, "as-root.sh");
    fs.writeFileSync(asRoot, source.replaceAll("$EUID", "0"));

    const result = run([home], asRoot);
    assert.equal(result.status, 0, result.stderr);
    for (const gone of [
      path.join(dataDir, "transcriptions.db"),
      path.join(home, ".openwhispr/cli-config.json"),
      path.join(home, ".cache/openwhispr/qdrant-data"),
      path.join(tmp, "ow-temp.wav"),
      path.join(userTmp, "ow-user.wav"),
    ]) {
      assert.equal(fs.existsSync(gone), false, gone);
    }
    assert.equal(fs.existsSync(rootCalls), false, "nothing is removed as root");
  }
);

// Needs a real Windows profiles folder and its registry, so it runs only on CI's Windows machine,
// where the signed-in account's own profile holds nothing of value.
test(
  "Windows MDM script cleans a signed-out profile and leaves signed-in ones alone",
  { skip: process.platform !== "win32" || !process.env.CI },
  (t) => {
    const script = path.join(__dirname, "../../scripts/mdm/wipe-local-data-windows.ps1");
    const run = (...args) => {
      const result = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args],
        { encoding: "utf8" }
      );
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };
    const seedProfile = (folder) => {
      const dataDir = path.join(folder, "AppData", "Roaming", "open-whispr");
      const cacheDir = path.join(folder, ".cache", "openwhispr");
      for (const name of [...USER_DATA_ENTRIES, ...MODEL_USER_DATA_ENTRIES]) {
        seed(path.join(dataDir, name, "item"));
      }
      for (const name of KEPT_USER_DATA_ENTRIES) seed(path.join(dataDir, name));
      for (const name of [...CACHE_ENTRIES, ...MODEL_CACHE_ENTRIES]) {
        seed(path.join(cacheDir, name, "item"));
      }
      return { dataDir, cacheDir };
    };

    const profile = fs.mkdtempSync(path.join(path.dirname(os.homedir()), "ow-wipe-"));
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    const { dataDir, cacheDir } = seedProfile(profile);
    const cliConfig = path.join(profile, ".openwhispr", "cli-config.json");
    const temp = path.join(profile, "AppData", "Local", "Temp");
    const outside = path.join(root, "outside");
    seed(cliConfig, '{"apiKey":"k"}');
    seed(path.join(temp, "ow-temp.wav"));
    seed(path.join(temp, "another-app.tmp"));
    seed(path.join(outside, "openwhispr", "keep.txt"));
    fs.symlinkSync(outside, path.join(dataDir, "audio", "junction"), "junction");

    // A signed-out profile: keeps audit, wipe record, and models, and never follows a junction.
    const first = run("-UserProfile", profile);
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /Cleaned OpenWhispr local data in/);
    assert.deepEqual(
      fs.readdirSync(dataDir).sort(),
      [...KEPT_USER_DATA_ENTRIES, ...MODEL_USER_DATA_ENTRIES].sort()
    );
    assert.deepEqual(fs.readdirSync(cacheDir).sort(), [...MODEL_CACHE_ENTRIES].sort());
    assert.equal(fs.existsSync(cliConfig), false);
    assert.deepEqual(fs.readdirSync(temp), ["another-app.tmp"]);
    assert.equal(exists(outside, "openwhispr", "keep.txt"), true);

    // -IncludeModels removes models too.
    assert.equal(run("-IncludeModels", "-UserProfile", profile).status, 0);
    assert.deepEqual(fs.readdirSync(dataDir).sort(), [...KEPT_USER_DATA_ENTRIES].sort());
    assert.deepEqual(fs.readdirSync(cacheDir), []);

    // A junction in place of .cache is refused.
    fs.rmSync(path.join(profile, ".cache"), { recursive: true });
    fs.symlinkSync(outside, path.join(profile, ".cache"), "junction");
    const linked = run("-UserProfile", profile);
    assert.equal(linked.status, 1, linked.output);
    assert.equal(exists(outside, "openwhispr", "keep.txt"), true);
    fs.rmdirSync(path.join(profile, ".cache"));

    // The account running this test is signed in, so its profile is left alone.
    const own = path.join(os.homedir(), "AppData", "Roaming", "open-whispr", "ow-wipe-test.txt");
    seed(own);
    t.after(() => fs.rmSync(own, { force: true }));
    const signedIn = run("-UserProfile", os.homedir());
    assert.equal(signedIn.status, 1, signedIn.output);
    assert.match(signedIn.output, /Skipping signed-in profile/);
    assert.equal(fs.existsSync(own), true);

    // So are the shared folders while anyone is signed in.
    const shared = path.join(process.env.ProgramData, "OpenWhispr", "temp", "ow-wipe-test.wav");
    seed(shared);
    t.after(() => fs.rmSync(shared, { force: true }));
    const sharedRun = run("-UserProfile", profile);
    assert.equal(sharedRun.status, 1, sharedRun.output);
    assert.match(sharedRun.output, /Skipping shared OpenWhispr folders/);
    assert.equal(fs.existsSync(shared), true);
    fs.rmSync(shared, { force: true });

    // A folder that isn't a Windows profile is refused: the signed-in check can't vouch for it.
    const elsewhere = path.join(root, "elsewhere");
    const { dataDir: elsewhereData } = seedProfile(elsewhere);
    const refused = run("-UserProfile", elsewhere);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.output, /not a profile folder/);
    assert.equal(exists(elsewhereData, "transcriptions.db"), true);
  }
);
