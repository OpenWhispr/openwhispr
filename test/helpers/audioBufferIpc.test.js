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
const importDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-audio-buffer-ipc-"));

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

// A recording under half of Buffer.poolSize is read into Node's shared pool
const shortPath = path.join(importDir, "short.webm");
fs.writeFileSync(shortPath, Buffer.alloc(3000, 0x1a));
const longPath = path.join(importDir, "long.webm");
fs.writeFileSync(longPath, Buffer.alloc(Buffer.poolSize, 0x45));
const recordings = new Map([
  [7, shortPath],
  [8, longPath],
]);

let target;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    databaseManager: { getTranscriptionById: (id) => (recordings.has(id) ? { id } : null) },
    audioStorageManager: {
      getAudioBuffer: (id) => (recordings.has(id) ? fs.readFileSync(recordings.get(id)) : null),
    },
  };
  Ctor.prototype.setupHandlers.call(
    new Proxy(target, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
  assert.ok(handlers.get("get-audio-buffer"), "audio buffer handler must be registered");
});

test.after(() => {
  disposeIpcServices(target);
  Module._load = originalLoad;
  fs.rmSync(importDir, { recursive: true, force: true });
});

const getAudioBuffer = (id) => handlers.get("get-audio-buffer")({ sender: {} }, id);

test("get-audio-buffer returns exactly the recording's bytes", async () => {
  for (const [id, filePath] of recordings) {
    const reply = await getAudioBuffer(id);
    assert.ok(reply instanceof ArrayBuffer);
    assert.equal(reply.byteLength, fs.statSync(filePath).size);
    assert.deepEqual(Buffer.from(reply), fs.readFileSync(filePath));
  }
});

test("get-audio-buffer returns null for a recording it can't serve", async () => {
  assert.equal(await getAudioBuffer(99), null);
});
