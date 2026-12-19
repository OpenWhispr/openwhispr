const { withHandlerState } = require("./harness/handlerState");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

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

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (
    parent?.filename === handlersModulePath &&
    (request.startsWith("./") || request.startsWith("../")) &&
    request !== "./hotkeyList"
  ) {
    return anything();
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

const HotkeyManager = require("../../src/helpers/hotkeyManager");

let hotkeyManager;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const target = {
    windowManager: {
      get hotkeyManager() {
        return hotkeyManager;
      },
      getActivationMode: () => "tap",
    },
    environmentManager: { getActivationMode: () => "push" },
  };
  IPCHandlers.prototype.setupHandlers.call(
    withHandlerState(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
});

test.after(() => {
  Module._load = originalLoad;
});

test("renderers read the activation mode in effect, not the saved preference", async () => {
  assert.equal(await handlers.get("get-activation-mode")({}), "tap");
});

test("Hold is offered only for shortcuts with a macOS release signal", async () => {
  hotkeyManager = new HotkeyManager();
  const info = (hotkey) => handlers.get("get-hotkey-mode-info")({}, hotkey);
  for (const key of ["GLOBE", "RightOption", "MouseButton4", "Control+,,Control+Plus"]) {
    assert.deepEqual(await info(key), {
      supportsPushToTalk: true,
      pushToTalkUnavailableReason: null,
    });
  }
  hotkeyManager.currentHotkey = "F8";
  const unsupported = await info();
  assert.equal(unsupported.supportsPushToTalk, false);
  assert.match(unsupported.pushToTalkUnavailableReason, /release/);
});
