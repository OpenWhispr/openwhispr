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
const importDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-granola-ipc-"));
const csvPaths = ["granola-000.csv", "granola-001.csv", "granola-002.csv"].map((name, index) => {
  const filePath = path.join(importDir, name);
  fs.writeFileSync(
    filePath,
    `title,summary,created_at\nSync,"Summary ${index + 1}",2026-07-15T14:30:00Z`
  );
  return filePath;
});
let selectedCsvPaths = csvPaths;
let nextDialog;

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
    showOpenDialog: async () =>
      nextDialog ? nextDialog() : { canceled: false, filePaths: selectedCsvPaths },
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
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    _granolaImportPending: null,
    _granolaImportRequest: 0,
    databaseManager: {
      getImportedClientNoteIds: () => [],
    },
  };
  Ctor.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
  assert.ok(
    handlers.get("granola-import-pick-and-preview"),
    "granola preview handler must be registered"
  );
});

test.after(() => {
  disposeIpcServices(target);
  Module._load = originalLoad;
  fs.rmSync(importDir, { recursive: true, force: true });
});

test("multi-file Granola preview allocates distinct fallback ids that stay stable when file picker order changes", async () => {
  selectedCsvPaths = csvPaths;
  const result = await handlers.get("granola-import-pick-and-preview")({ sender: {} });

  assert.equal(result.success, true);
  assert.equal(result.total, 3);
  assert.equal(target._granolaImportPending.notes.length, 3);
  assert.equal(
    new Set(target._granolaImportPending.notes.map((note) => note.clientNoteId)).size,
    3
  );
  const idsByContent = Object.fromEntries(
    target._granolaImportPending.notes
      .map((note) => [note.content, note.clientNoteId])
      .sort(([leftContent], [rightContent]) => leftContent.localeCompare(rightContent))
  );

  selectedCsvPaths = [...csvPaths].reverse();
  await handlers.get("granola-import-pick-and-preview")({ sender: {} });
  const reversedIdsByContent = Object.fromEntries(
    target._granolaImportPending.notes
      .map((note) => [note.content, note.clientNoteId])
      .sort(([leftContent], [rightContent]) => leftContent.localeCompare(rightContent))
  );

  assert.deepEqual(reversedIdsByContent, idsByContent);
});

test("a canceled picker invalidates the old preview and another window cannot run it", async () => {
  const sender = {};
  selectedCsvPaths = csvPaths;
  await handlers.get("granola-import-pick-and-preview")({ sender });
  let imports = 0;
  target.databaseManager.importNotes = () => {
    imports++;
    return { imported: 0, skipped: 0, errors: [] };
  };
  assert.equal((await handlers.get("granola-import-run")({ sender: {} })).success, false);
  assert.equal(imports, 0);
  assert.equal((await handlers.get("granola-import-run")({ sender })).success, true);
  assert.equal(imports, 1);

  await handlers.get("granola-import-pick-and-preview")({ sender });
  nextDialog = async () => ({ canceled: true, filePaths: [] });
  try {
    assert.equal(
      (await handlers.get("granola-import-pick-and-preview")({ sender })).canceled,
      true
    );
    assert.equal((await handlers.get("granola-import-run")({ sender })).success, false);
    assert.equal(imports, 1);
  } finally {
    nextDialog = null;
  }
});

test("an older picker cannot replace a newer preview", async () => {
  const sender = {};
  let resolveOld;
  nextDialog = () => new Promise((resolve) => (resolveOld = resolve));
  try {
    const old = handlers.get("granola-import-pick-and-preview")({ sender });
    nextDialog = async () => ({ canceled: true, filePaths: [] });
    await handlers.get("granola-import-pick-and-preview")({ sender });
    resolveOld({ canceled: false, filePaths: csvPaths });
    await old;
    assert.equal(target._granolaImportPending, null);
  } finally {
    nextDialog = null;
  }
});

test("destroying the preview sender releases pending import notes", async () => {
  const { EventEmitter } = require("node:events");
  const sender = new EventEmitter();
  sender.isDestroyed = () => false;
  selectedCsvPaths = csvPaths;
  const preview = await handlers.get("granola-import-pick-and-preview")({ sender });
  assert.equal(preview.success, true);
  assert.ok(target._granolaImportPending);

  sender.emit("destroyed");
  assert.equal(target._granolaImportPending, null);
  const runResult = await handlers.get("granola-import-run")({ sender });
  assert.deepEqual(runResult, { success: false, error: "NO_PENDING_IMPORT" });
});
