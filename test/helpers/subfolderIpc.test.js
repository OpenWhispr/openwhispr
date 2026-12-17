const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// The real folder handler closures over a real DatabaseManager and the real
// note files mirror (noteFilesSync over markdownMirror). A subfolder's directory
// sits inside its parent's, and its notes and the user's files follow it through
// every change to its parent.
const { createDb } = require("./harness/db.js");
const { getUserDataDir, setUserDataDir } = require("./harness/electronStub.js");
const markdownMirror = require("../../src/helpers/markdownMirror");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const sent = [];

const electronStub = {
  app: {
    getPath: () => getUserDataDir(),
    getAppPath: () => process.cwd(),
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    isReady: () => false,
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
      return [
        {
          isDestroyed: () => false,
          webContents: { send: (channel, data) => sent.push([channel, data]) },
        },
      ];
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

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (request === "./debugLogger" || request === "../helpers/debugLogger") {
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

const current = { db: null };
let target = null;
// Handler setup opens its own databases under userData before any test sets one.
const setupUserData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-subfolder-ipc-"));

test.before(() => {
  setUserDataDir(setupUserData);
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = Object.create(Ctor.prototype);
  // Handler setup reads the database before any test has one.
  Object.defineProperty(target, "databaseManager", { get: () => current.db ?? anything() });
  target.notifyVectorChanges = () => {};
  Ctor.prototype.setupHandlers.call(
    new Proxy(target, {
      get: (value, property) => (property in value ? value[property] : anything()),
      set: (value, property, next) => {
        value[property] = next;
        return true;
      },
    })
  );
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(setupUserData, { recursive: true, force: true });
});

const invoke = (channel, ...args) => handlers.get(channel)({ sender: {} }, ...args);

// The handlers' deferred work, then everything the mirror has scheduled.
const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await target._noteFilesSync?.flush();
  await new Promise((resolve) => setImmediate(resolve));
};

async function setup(t) {
  const db = createDb(t);
  if (!db) return null;
  current.db = db;
  const basePath = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-subfolder-mirror-"));
  target._noteFilesSync = undefined;
  t.after(async () => {
    await settle();
    await invoke("note-files-set-enabled", false);
    fs.rmSync(basePath, { recursive: true, force: true });
  });
  const enabled = await invoke("note-files-set-enabled", true, basePath, { skipRebuild: true });
  assert.equal(enabled.success, true);
  await settle();
  sent.length = 0;
  return { db, basePath, privateDir: path.join(basePath, "Private notes") };
}

const createFolder = async (name, spaceId = null, parentFolderId = undefined) =>
  (await invoke("db-create-folder", name, spaceId, parentFolderId)).folder;
const setParent = (id, parentFolderId) => invoke("db-set-folder-parent", id, parentFolderId);

const writeUserFile = (...segments) => {
  fs.mkdirSync(path.dirname(path.join(...segments)), { recursive: true });
  fs.writeFileSync(path.join(...segments), "the user's own");
};
const transcript = JSON.stringify([{ speaker: "speaker_0", timestamp: 0, text: "Hello." }]);
const saveMirroredNote = (db, title, folderId) => {
  const note = db.saveNote(title, "Body", "personal", null, null, folderId, null, transcript).note;
  target.noteFiles.writeNote(note);
  return note;
};
const notePath = (note, ...dir) => path.join(...dir, `${note.id}-${note.title.toLowerCase()}.md`);
const filesUnder = (dirPath) =>
  fs.existsSync(dirPath) ? fs.readdirSync(dirPath, { recursive: true }).sort() : [];

test("creating, renaming and re-parenting a subfolder keeps its directory inside its parent's", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, privateDir } = ctx;

  const parent = await createFolder("Client A");
  const child = await createFolder("Q1", null, parent.id);
  await settle();
  assert.equal(child.parent_folder_id, parent.id);
  assert.ok(fs.statSync(path.join(privateDir, "Client A", "Q1")).isDirectory());
  assert.ok(!fs.existsSync(path.join(privateDir, "Q1")));
  const note = saveMirroredNote(db, "Plan", child.id);
  await settle();
  writeUserFile(privateDir, "Client A", "Q1", "photo.png");

  await invoke("db-rename-folder", child.id, "Q2");
  await settle();
  assert.equal(markdownMirror.getNotePath(note.id), notePath(note, privateDir, "Client A", "Q2"));
  assert.ok(fs.existsSync(path.join(privateDir, "Client A", "Q2", "photo.png")));
  assert.ok(!fs.existsSync(path.join(privateDir, "Client A", "Q1")));

  const unnested = await setParent(child.id, null);
  await settle();
  assert.equal(unnested.folder.parent_folder_id, null);
  assert.equal(markdownMirror.getNotePath(note.id), notePath(note, privateDir, "Q2"));
  assert.ok(fs.existsSync(path.join(privateDir, "Q2", "photo.png")));
  assert.deepEqual(filesUnder(path.join(privateDir, "Client A")), []);
  assert.deepEqual(sent.at(-1), ["folder-synced", unnested.folder]);

  const refused = await setParent(db.getMeetingsFolder().id, parent.id);
  assert.equal(refused.success, false);
});

test("deleting a parent announces each deleted folder, subfolders first, and removes their directories", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { privateDir } = ctx;

  const parent = await createFolder("Client A");
  const child = await createFolder("Q1", null, parent.id);
  await settle();
  sent.length = 0;

  const result = await invoke("db-delete-folder", parent.id);
  await settle();
  assert.ok(result.success);
  assert.deepEqual(sent, [
    ["folder-deleted", { id: child.id, noteIds: [] }],
    ["folder-deleted", { id: parent.id, noteIds: [] }],
  ]);
  assert.ok(!fs.existsSync(path.join(privateDir, "Client A")));
  assert.ok(!fs.existsSync(path.join(privateDir, "Q1")));
});

test("nesting a folder moves its directory, notes and the user's files into its parent's", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, privateDir } = ctx;

  const parent = await createFolder("Client A");
  const archive = await createFolder("Archive");
  const note = saveMirroredNote(db, "Plan", archive.id);
  await settle();
  writeUserFile(privateDir, "Archive", "roadmap.txt");
  sent.length = 0;

  const nested = await setParent(archive.id, parent.id);
  await settle();
  assert.equal(nested.folder.parent_folder_id, parent.id);
  assert.deepEqual(sent, [["folder-synced", nested.folder]]);
  assert.equal(
    markdownMirror.getNotePath(note.id),
    notePath(note, privateDir, "Client A", "Archive")
  );
  assert.ok(fs.existsSync(path.join(privateDir, "Client A", "Archive", "roadmap.txt")));
  assert.ok(!fs.existsSync(path.join(privateDir, "Archive")));
});

test("deleting a folder removes its and its subfolders' notes' files and keeps the user's own", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, privateDir } = ctx;

  const parent = await createFolder("P");
  const child = await createFolder("Q", null, parent.id);
  const parentNote = saveMirroredNote(db, "Parent", parent.id);
  const childNote = saveMirroredNote(db, "Child", child.id);
  await settle();
  writeUserFile(privateDir, "P", "contract.pdf");
  writeUserFile(privateDir, "P", "Q", "photo.png");

  await invoke("db-delete-folder", parent.id);
  await settle();

  assert.equal(markdownMirror.getNotePath(parentNote.id), null);
  assert.equal(markdownMirror.getNotePath(childNote.id), null);
  assert.deepEqual(filesUnder(path.join(privateDir, "P")), [
    "Q",
    path.join("Q", "photo.png"),
    "contract.pdf",
  ]);
});

test("deleting a subfolder leaves none of its notes' text behind", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, privateDir } = ctx;

  const parent = await createFolder("P");
  const child = await createFolder("Q", null, parent.id);
  const note = saveMirroredNote(db, "Secret", child.id);
  await settle();

  await invoke("db-delete-folder", child.id);
  await settle();

  assert.equal(markdownMirror.getNotePath(note.id), null);
  assert.deepEqual(filesUnder(path.join(privateDir, "P")), []);
});

test("renaming a parent moves its directory with its subfolder's notes and files inside", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, privateDir } = ctx;

  const parent = await createFolder("P");
  const child = await createFolder("Q", null, parent.id);
  const note = saveMirroredNote(db, "Child", child.id);
  await settle();
  writeUserFile(privateDir, "P", "contract.pdf");
  writeUserFile(privateDir, "P", "Q", "photo.png");

  await invoke("db-rename-folder", parent.id, "R");
  await settle();

  assert.ok(!fs.existsSync(path.join(privateDir, "P")));
  assert.equal(markdownMirror.getNotePath(note.id), notePath(note, privateDir, "R", "Q"));
  assert.ok(fs.existsSync(path.join(privateDir, "R", "contract.pdf")));
  assert.ok(fs.existsSync(path.join(privateDir, "R", "Q", "photo.png")));
  const frontmatter = fs.readFileSync(markdownMirror.getNotePath(note.id), "utf8");
  assert.match(frontmatter, /^folder: "R\/Q"$/m);
});
