const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { readSource } = require("./harness/sourceText");

const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/hotkeyManager.js"), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(savedHotkey = "Scrolllock") {
  const timers = [];
  const globalShortcuts = new Map();
  const notifications = [];
  const window = {
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: async () => savedHotkey,
      send: (...args) => notifications.push(args),
    },
  };
  const mocks = {
    events: require("node:events"),
    electron: {
      globalShortcut: {
        register(accelerator, callback) {
          if (globalShortcuts.has(accelerator)) return false;
          globalShortcuts.set(accelerator, callback);
          return true;
        },
        isRegistered: (accelerator) => globalShortcuts.has(accelerator),
        unregister: (accelerator) => globalShortcuts.delete(accelerator),
        unregisterAll: () => globalShortcuts.clear(),
      },
      BrowserWindow: { getAllWindows: () => [window] },
    },
    "./debugLogger": { debug() {}, log() {}, warn() {}, error() {} },
    "./i18nMain": { i18nMain: { t: (key) => key } },
    "./hotkeyList": require("../../src/helpers/hotkeyList"),
    "./hotkeyRepeatGate": require("../../src/helpers/hotkeyRepeatGate"),
  };
  const context = {
    module: { exports: {} },
    process: { platform: "darwin", env: {} },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    require(name) {
      assert.ok(name in mocks, name);
      return mocks[name];
    },
  };
  vm.runInNewContext(source, context);
  const manager = new context.module.exports();
  manager._persistHotkeyToEnvFile = async () => {};
  return {
    manager,
    env: context.process.env,
    window,
    globalShortcuts,
    notifications,
  };
}

// Runs main.js's startup Hold check, the code between createMainWindow() and the
// backend's delayed registration, against the given window manager.
function startupHoldCheck(windowManager, { writes = [], notifications = [] } = {}) {
  const main = readSource("main.js");
  const start = main.indexOf("async function dropUnsupportedStartupHold() {");
  assert.notEqual(start, -1);
  const recheck = main.indexOf("async function checkStartupHold() {", start);
  assert.notEqual(recheck, -1);
  const fn = main.slice(start, main.indexOf("\n}\n", recheck) + 3);
  return vm.runInNewContext(`(async () => {${fn}\nawait checkStartupHold();})()`, {
    windowManager: {
      ...windowManager,
    },
    environmentManager: { saveActivationMode: (mode) => writes.push(mode) },
    debugLogger: { warn() {} },
    BrowserWindow: {
      getAllWindows: () => [
        {
          isDestroyed: () => false,
          webContents: { send: (...args) => notifications.push(args) },
        },
      ],
    },
  });
}

test(`macOS globalShortcut readiness waits for the saved renderer hotkey`, async () => {
  const f = fixture("Control+Space");
  let finishRead;
  f.window.webContents.isLoading = () => false;
  f.window.webContents.executeJavaScript = () =>
    new Promise((resolve) => {
      finishRead = resolve;
    });
  f.manager.setupShortcuts = (hotkey) => {
    f.manager.currentHotkey = hotkey;
    return { success: true };
  };
  await f.manager.initializeHotkey(f.window, () => {});
  let ready = false;
  f.manager.registrationReady.then(() => {
    ready = true;
  });
  await tick();
  assert.equal(ready, false);
  finishRead("Control+Space");
  await f.manager.registrationReady;
  assert.equal(f.manager.currentHotkey, "Control+Space");
});

test(`macOS readiness includes an env registration failure's fallback`, async () => {
  const f = fixture("");
  f.env.DICTATION_KEY = "F13";
  f.manager.setupShortcuts = () => ({ success: false });
  let finishFallback;
  f.manager.loadSavedHotkeyOrDefault = () =>
    new Promise((resolve) => {
      finishFallback = resolve;
    });
  await f.manager.initializeHotkey(f.window, () => {});
  let ready = false;
  f.manager.registrationReady.then(() => {
    ready = true;
  });
  await tick();
  assert.equal(ready, false);
  finishFallback();
  await f.manager.registrationReady;
  assert.equal(ready, true);
});

test(`macOS env registration is ready without waiting for a document`, async () => {
  const f = fixture("");
  f.env.DICTATION_KEY = "Control+Space";
  f.window.webContents.executeJavaScript = () => {
    throw new Error("unexpected renderer read");
  };
  f.manager.setupShortcuts = (hotkey) => {
    f.manager.currentHotkey = hotkey;
    return { success: true };
  };
  await f.manager.initializeHotkey(f.window, () => {});
  await f.manager.registrationReady;
  assert.equal(f.manager.currentHotkey, "Control+Space");
});

test("globalShortcut readiness includes document load before a renderer lookup", async () => {
  const f = fixture();
  let documentLoaded;
  f.window.webContents.isLoading = () => true;
  f.window.webContents.once = (event, callback) => {
    assert.equal(event, "did-finish-load");
    documentLoaded = callback;
  };
  f.manager.setupShortcuts = (hotkey) => {
    f.manager.currentHotkey = hotkey;
    return { success: true };
  };
  await f.manager.initializeHotkey(f.window, () => {});
  let ready = false;
  f.manager.registrationReady.then(() => {
    ready = true;
  });
  await tick();
  assert.equal(ready, false);
  documentLoaded();
  await f.manager.registrationReady;
  assert.equal(f.manager.currentHotkey, "Scrolllock");
});
test("startup Tap fallback preserves the saved preference when registration fails", async () => {
  const notifications = [];
  const writes = [];
  await startupHoldCheck(
    {
      getActivationMode: () => "push",
      hotkeyManager: {
        once() {},
        getCurrentHotkey: () => "Scrolllock",
        getHoldFailure: () => ({ error: "unavailable" }),
      },
      setActivationModeCache: async () => false,
    },
    { writes, notifications }
  );
  assert.equal(writes.length, 0);
  assert.equal(notifications.length, 0);
});

test("startup checks the registered hotkey after fallback", async () => {
  const checked = [];
  const notifications = [];
  await startupHoldCheck(
    {
      getActivationMode: () => "push",
      hotkeyManager: {
        once() {},
        getCurrentHotkey: () => "F8",
        getHoldFailure: (hotkey) => {
          checked.push(hotkey);
          return hotkey === "F8" ? { error: "unavailable" } : null;
        },
      },
      setActivationModeCache: async () => true,
    },
    { notifications }
  );
  assert.deepEqual(checked, ["F8"]);
  assert.equal(notifications.length, 1);
});

test("startup checks Hold before the control panel opens and the hotkey registers", () => {
  const main = readSource("main.js");
  const created = main.indexOf("  await windowManager.createMainWindow();\n");
  assert.notEqual(created, -1);
  const next = created + "  await windowManager.createMainWindow();\n".length;
  assert.ok(main.startsWith("  await checkStartupHold();\n", next));
});
