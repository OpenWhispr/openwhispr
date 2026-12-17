const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// First: its electron stub is what DatabaseManager loads against.
const { createDb } = require("./harness/db.js");
const { withHandlerState } = require("./harness/handlerState");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "account-scoped-sync-ipc-"));

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  net: {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./windowBroadcast") {
    return { broadcastToWindows: () => {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

const target = { databaseManager: anything() };

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  const fakeThis = new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
  Ctor.prototype.setupHandlers.call(withHandlerState(fakeThis));
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

function setup(t) {
  const db = createDb(t);
  if (!db) return null;
  target.databaseManager = db;
  return db;
}

const invoke = (channel, ...args) => handlers.get(channel)({}, ...args);

test("the seed IPCs write a cached list only into a database that has never held one", async (t) => {
  const db = setup(t);
  if (!db) return;
  await assert.rejects(invoke("db-seed-dictionary", "Kubernetes"), /array/);
  await assert.rejects(invoke("db-seed-snippets", {}), /array/);

  assert.equal((await invoke("db-seed-dictionary", ["Kubernetes"])).seeded, true);
  assert.equal(
    (await invoke("db-seed-snippets", [{ trigger: "addr", replacement: "A's address" }])).seeded,
    true
  );
  assert.equal((await invoke("db-seed-dictionary", ["Terraform"])).seeded, false);
  assert.equal(
    (await invoke("db-seed-snippets", [{ trigger: "sig", replacement: "A" }])).seeded,
    false
  );
  assert.deepEqual(db.getDictionary(), ["Kubernetes"]);
});

test("audio retention expires a recording past the retention period", async (t) => {
  const db = setup(t);
  if (!db) return;
  const AudioStorageManager = require("../../src/helpers/audioStorage");
  const audio = new AudioStorageManager();
  const record = (text, ageDays) => {
    const { id } = db.saveTranscription(text);
    const { path: filePath } = audio.saveAudio(id, Buffer.from(text));
    const modified = new Date(Date.now() - ageDays * 86400000);
    fs.utimesSync(filePath, modified, modified);
    db.updateTranscriptionAudio(id, { hasAudio: 1 });
    return { id, filePath };
  };
  const expiredA = record("An old recording", 90);
  const expiredB = record("Another old recording", 90);
  const fresh = record("A new recording", 1);

  assert.equal(audio.cleanupExpiredAudio(30, db).deleted, 2);

  assert.equal(fs.existsSync(expiredA.filePath), false);
  assert.equal(fs.existsSync(expiredB.filePath), false);
  assert.equal(fs.existsSync(fresh.filePath), true, "a recording inside the period stays");
  assert.equal(db.getTranscriptionById(expiredA.id).has_audio, 0);
  assert.equal(db.getTranscriptionById(expiredB.id).has_audio, 0);
  assert.equal(db.getTranscriptionById(fresh.id).has_audio, 1);
});
