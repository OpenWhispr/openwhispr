const { withHandlerState } = require("./harness/handlerState");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-dictionary-hints-"));

const electronStub = {
  app: {
    getPath: () => userData,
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

Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};

let Ctor;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  Ctor = IPCHandlers.default || IPCHandlers;
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userData, { recursive: true, force: true });
});

function setupOrukeet(t) {
  const DatabaseManager = require("../../src/helpers/database");
  const ParakeetManager = require("../../src/helpers/parakeet");
  const databaseManager = Object.create(DatabaseManager.prototype);
  databaseManager.db = new DatabaseSync(":memory:");
  databaseManager.db.exec(
    "CREATE TABLE custom_dictionary (id INTEGER PRIMARY KEY, word TEXT NOT NULL, deleted_at TEXT)"
  );
  databaseManager._registerKeyFolding();
  const parakeetManager = new ParakeetManager();
  t.after(() => {
    clearTimeout(parakeetManager.serverManager.hotwordsRefreshTimer);
    databaseManager.db.close();
  });

  for (const method of ["_setupRetentionCleanup", "_logDetectedGpus"]) {
    t.mock.method(Ctor.prototype, method, () => {});
  }
  const ipc = new Ctor(
    withHandlerState({
      databaseManager,
      parakeetManager,
      windowManager: { retireMeetingNotificationScope() {}, showDictationPanel() {} },
    })
  );
  return { ipc, databaseManager };
}

test("every dictionary write reloads Orukeet's hotwords in the background", async (t) => {
  const { ipc, databaseManager } = setupOrukeet(t);
  const refresh = t.mock.method(ipc.parakeetManager, "refreshHotwordsSoon", () => {});
  t.mock.method(databaseManager, "setDictionary", () => ({ success: true }));
  t.mock.method(databaseManager, "applyDictionaryChanges", () => ({ success: true }));
  t.mock.method(databaseManager, "seedDictionary", () => ({ success: true, seeded: true }));
  const writes = {
    set: () => handlers.get("db-set-dictionary")({}, ["Qdrant"]),
    seed: () => handlers.get("db-seed-dictionary")({}, ["Qdrant"]),
    apply: () => handlers.get("db-apply-dictionary-changes")({}, { add: ["Qdrant"] }),
    undo: () => handlers.get("undo-learned-corrections")({}, ["Qdrant"]),
    sync: () => handlers.get("db-broadcast-dictionary-updated")(),
    autoLearn: () => {
      ipc._autoLearnLatestData = {
        originalText: "We store vectors in Quadrant now",
        newFieldValue: "We store vectors in Qdrant now",
      };
      ipc._processCorrections();
    },
  };

  for (const [name, write] of Object.entries(writes)) {
    const before = refresh.mock.callCount();
    await write();
    assert.equal(refresh.mock.callCount(), before + 1, name);
  }
});
