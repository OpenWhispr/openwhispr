const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Registers the real handler closures against a fake `this` (the scaffolding
// from meetingDetectionPreferencesIpc.test.js) so the floating pill's meeting
// handlers run their real code into a recording window manager and engine.
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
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

const pillContents = { id: "pill" };
const hides = [];
const stops = [];
let target;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    windowManager: {
      mainWindow: { isDestroyed: () => false, webContents: pillContents },
      hideDictationPanel: (options) => hides.push(options),
      getMeetingIndicatorState: () => ({ active: true, generation: 3, micMuted: false }),
    },
    meetingDetectionEngine: {
      stopRecordingFromIndicator: (generation) => {
        stops.push(generation);
        return true;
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
  Module._load = originalLoad;
});

test("only the floating pill can stop the meeting, with the generation it was shown", async () => {
  const stop = handlers.get("meeting-indicator-stop");
  stops.length = 0;

  assert.equal(await stop({ sender: { id: "control-panel" } }, 3), false);
  assert.equal(await stop({}, 3), false);
  assert.deepEqual(stops, []);

  assert.equal(await stop({ sender: pillContents }, 3), true);
  assert.deepEqual(stops, [3]);
});

test("the pill reads the meeting state when it loads", async () => {
  assert.deepEqual(await handlers.get("get-meeting-indicator-state")({}), {
    active: true,
    generation: 3,
    micMuted: false,
  });
});

test("hide-window passes on an explicit user hide, and nothing else counts as one", async () => {
  const hide = handlers.get("hide-window");
  hides.length = 0;

  await hide({}, { reason: "user" });
  await hide({}, { onlyIfIdle: true });
  await hide({}, { reason: "meeting" });
  await hide({});

  assert.deepEqual(hides, [
    { onlyIfIdle: false, reason: "user" },
    { onlyIfIdle: true, reason: null },
    { onlyIfIdle: false, reason: null },
    { onlyIfIdle: false, reason: null },
  ]);
});
