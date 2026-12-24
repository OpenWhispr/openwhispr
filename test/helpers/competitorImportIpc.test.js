const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const { disposeIpcServices } = require("./harness/ipcServices");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const importDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-unified-ipc-"));

const swDir = path.join(importDir, "superwhisper");
fs.mkdirSync(path.join(swDir, "settings"), { recursive: true });
fs.writeFileSync(
  path.join(swDir, "settings", "settings.json"),
  JSON.stringify({
    vocabulary: ["OpenWhispr"],
    replacements: [{ original: "sig", with: "Best, Chad" }],
  })
);
fs.mkdirSync(path.join(swDir, "recordings", "rec-1"), { recursive: true });
fs.writeFileSync(
  path.join(swDir, "recordings", "rec-1", "meta.json"),
  JSON.stringify({ llmResult: "Hello from Superwhisper.", datetime: "2026-09-01T12:00:00Z" })
);

let dialogResult = { canceled: false, filePaths: [swDir] };
let lastDialogOptions = null;

const electronStub = {
  app: {
    getPath: () => importDir,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {
    showOpenDialog: async (...args) => {
      lastDialogOptions = args.length === 2 ? args[1] : args[0];
      return dialogResult;
    },
  },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

let target;
let committedTxRows = [];
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    _unifiedImportPending: null,
    _unifiedImportRequest: 0,
    _retentionSettings: { dataRetentionEnabled: true },
    databaseManager: {
      activeAccountId: "acct-1",
      getImportedClientNoteIds: () => [],
      getImportedClientTranscriptionIds: () => [],
      importNotes: () => ({ success: true, imported: 0, skipped: 0, errors: [] }),
      importTranscriptions: (rows) => {
        committedTxRows = rows;
        return { success: true, imported: rows.length, skipped: 0, errors: [] };
      },
    },
  };
  Ctor.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
});

test.after(() => {
  disposeIpcServices(target);
  Module._load = originalLoad;
  fs.rmSync(importDir, { recursive: true, force: true });
});

test("unified importer preview & commit enforces sender ownership and respects entity toggles", async () => {
  target.databaseManager.activeAccountId = "acct-1";
  target._retentionSettings.dataRetentionEnabled = true;
  dialogResult = { canceled: false, filePaths: [swDir] };

  const sender = { once: () => {}, removeListener: () => {} };
  const preview = await handlers.get("importer-preview")(
    { sender },
    { sourceId: "superwhisper", mode: "pick" }
  );

  assert.equal(preview.success, true);
  assert.equal(preview.counts.dictionary.total, 1);
  assert.equal(preview.counts.snippets.total, 1);
  assert.equal(preview.counts.transcriptions.newCount, 1);
  // Preview omits full replacement bodies to avoid double IPC payload bloat.
  assert.equal(preview.rendererItems.snippets[0].replacement, "");

  // Another sender cannot commit this sender's pending preview.
  const wrongSender = await handlers.get("importer-commit")({ sender: {} }, {});
  assert.equal(wrongSender.success, false);
  assert.equal(wrongSender.error, "NO_PENDING_IMPORT");

  // Commit with transcriptions disabled and dictionary/snippets enabled.
  committedTxRows = [];
  const commit = await handlers.get("importer-commit")(
    { sender },
    { dictionary: true, snippets: true, transcriptions: false }
  );
  assert.equal(commit.success, true);
  assert.equal(committedTxRows.length, 0);
  assert.deepEqual(commit.rendererPayload.dictionary, ["OpenWhispr"]);
  assert.equal(commit.rendererPayload.snippets[0].replacement, "Best, Chad");
  assert.equal(target._unifiedImportPending, null);
});

test("importer-cancel clears pending preview and bumps request counter", async () => {
  const sender = { once: () => {}, removeListener: () => {} };
  await handlers.get("importer-preview")({ sender }, { sourceId: "superwhisper", mode: "pick" });
  const reqBefore = target._unifiedImportRequest;
  assert.ok(target._unifiedImportPending);

  await handlers.get("importer-cancel")({ sender });
  assert.equal(target._unifiedImportPending, null);
  assert.equal(target._unifiedImportRequest, reqBefore + 1);
});

test("importer-commit rejects when activeAccountId changes between preview and commit", async () => {
  target.databaseManager.activeAccountId = "acct-1";
  const sender = { once: () => {}, removeListener: () => {} };
  const preview = await handlers.get("importer-preview")(
    { sender },
    { sourceId: "superwhisper", mode: "pick" }
  );
  assert.equal(preview.success, true);

  target.databaseManager.activeAccountId = "acct-2";
  const commit = await handlers.get("importer-commit")({ sender }, {});
  assert.equal(commit.success, false);
  assert.equal(commit.error, "ACCOUNT_CHANGED");
});

test("dataRetentionEnabled=false policy suppresses transcriptions in preview and commit", async () => {
  target.databaseManager.activeAccountId = "acct-1";
  target._retentionSettings.dataRetentionEnabled = false;
  const sender = { once: () => {}, removeListener: () => {} };
  const preview = await handlers.get("importer-preview")(
    { sender },
    { sourceId: "superwhisper", mode: "pick" }
  );
  assert.equal(preview.success, true);
  assert.equal(preview.counts.transcriptions.total, 0);

  committedTxRows = [];
  const commit = await handlers.get("importer-commit")(
    { sender },
    { transcriptions: true, dictionary: true }
  );
  assert.equal(commit.success, true);
  assert.equal(committedTxRows.length, 0);

  // A history-only bundle under dataRetentionEnabled=false returns LOCAL_HISTORY_DISABLED instead of an empty preview.
  const txOnlyDir = path.join(importDir, "sw-tx-only");
  fs.mkdirSync(path.join(txOnlyDir, "recordings", "rec-only"), { recursive: true });
  fs.writeFileSync(
    path.join(txOnlyDir, "recordings", "rec-only", "meta.json"),
    JSON.stringify({ llmResult: "Only history here.", datetime: "2026-09-01T12:00:00Z" })
  );
  dialogResult = { canceled: false, filePaths: [txOnlyDir] };
  const suppressed = await handlers.get("importer-preview")(
    { sender },
    { sourceId: "superwhisper", mode: "pick" }
  );
  assert.equal(suppressed.success, false);
  assert.equal(suppressed.error, "LOCAL_HISTORY_DISABLED");

  dialogResult = { canceled: false, filePaths: [swDir] };
  target._retentionSettings.dataRetentionEnabled = true;
});

test("pickDirectory=true passes only openDirectory cleanly without combining openFile", async () => {
  dialogResult = { canceled: true, filePaths: [] };
  lastDialogOptions = null;
  const sender = { once: () => {}, removeListener: () => {} };
  await handlers.get("importer-preview")(
    { sender },
    { sourceId: "markdown-folder", mode: "pick", pickDirectory: true }
  );
  assert.deepEqual(lastDialogOptions.properties, ["openDirectory"]);
});
