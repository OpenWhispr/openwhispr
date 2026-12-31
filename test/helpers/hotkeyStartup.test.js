const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const React = require("react");
const { createRoot } = require("react-dom/client");
const GnomeShortcutManager = require("../../src/helpers/gnomeShortcut");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");
const { readSource } = require("./harness/sourceText");

const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/hotkeyManager.js"), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(
  backend,
  savedHotkey = "Scrolllock",
  registrationResult = true,
  platform = "linux"
) {
  const timers = [];
  const registrations = [];
  const globalShortcuts = new Map();
  const notifications = [];
  const window = {
    isDestroyed: () => false,
    webContents: {
      executeJavaScript: async () => savedHotkey,
      send: (...args) => notifications.push(args),
    },
  };
  const register = async (hotkey, push) => {
    registrations.push({ hotkey, push });
    return registrationResult;
  };
  class Hyprland {
    static isWayland() {
      return true;
    }
    static isHyprland() {
      return backend === "Hyprland";
    }
    static isHyprctlAvailable() {
      return true;
    }
    async initDBusService() {
      return true;
    }
    registerKeybinding(...args) {
      return register(...args);
    }
    updateKeybinding(...args) {
      return register(...args);
    }
  }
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
    "./gnomeShortcut": class extends GnomeShortcutManager {
      static isGnome() {
        return backend === "GNOME";
      }
    },
    "./hyprlandShortcut": Hyprland,
    "./kdeShortcut": { isKDE: () => backend === "KDE" },
    "./cosmicShortcut": { isCosmic: () => backend === "COSMIC" },
    "./linuxDbusService": class {
      async start() {
        return true;
      }
      setSlotCallback() {}
      setHandlers() {}
      close() {}
    },
    "./linuxSession": require("../../src/helpers/linuxSession"),
    "./i18nMain": { i18nMain: { t: (key) => key } },
    "./hotkeyList": require("../../src/helpers/hotkeyList"),
    "./hotkeyRepeatGate": require("../../src/helpers/hotkeyRepeatGate"),
    "./transformSlots": require("../../src/helpers/transformSlots"),
  };
  const context = {
    module: { exports: {} },
    process: { platform, env: {} },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    require(name) {
      assert.ok(name in mocks, name);
      return mocks[name];
    },
  };
  vm.runInNewContext(source, context);
  const manager = new context.module.exports();
  manager._persistHotkeyToEnvFile = async () => {};
  // Only the portal and gsettings are faked: gsettings refuses what GNOME refuses.
  const gnome = {
    supportsPushToTalk: () => true,
    registerPushToTalk: (hotkey) => register(hotkey, true),
    unregisterPushToTalk: async () => {},
    registerKeybinding: async (shortcut) =>
      GnomeShortcutManager.isValidShortcut(shortcut) && register(shortcut, false),
  };
  manager.initializeGnomeShortcuts = async () => {
    manager.useGnome = true;
    manager.gnomeManager = gnome;
    return true;
  };
  manager.initializeKDEShortcuts = async () => {
    manager.useKDE = true;
    manager.kdeManager = {
      registerKeybinding: (hotkey, _slot, _callback, push) => register(hotkey, push),
      close() {},
    };
    return true;
  };
  const cache = {
    _cachedActivationMode: "tap",
    async setActivationModeCache(mode) {
      if (!(await manager.setActivationMode(mode))) return false;
      this._cachedActivationMode = mode;
      return true;
    },
  };
  return {
    manager,
    cache,
    timers,
    registrations,
    gnome,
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
      resetPushState() {},
      reconcileNativeKeyListeners() {},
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

// Mirrors startApp: restore the saved Hold, start the backend (registration is
// still pending behind its timer), run the check, then let registration run.
async function startWithSavedHold(f, mode) {
  const writes = [];
  const notifications = [];
  await f.cache.setActivationModeCache("push");
  await f.manager.initializeHotkey(f.window, () => {});
  assert.equal(f.timers.length, 1, "the saved hotkey has not registered yet");
  await startupHoldCheck(
    {
      getActivationMode: () => f.cache._cachedActivationMode,
      getVoiceAgentActivationMode: () => "tap",
      hotkeyManager: f.manager,
      setActivationModeCache: (next) => f.cache.setActivationModeCache(next),
    },
    { writes, notifications }
  );
  assert.equal(f.cache._cachedActivationMode, mode, "checked before registration");
  assert.deepEqual(f.registrations, [], "nothing registers before the backend does");
  f.timers.shift().callback();
  for (let i = 0; i < 5; i++) await tick();
  return { writes, notifications };
}

for (const backend of ["Hyprland", "GNOME", "KDE"]) {
  test(`${backend} registration readiness waits for the actual binding`, async () => {
    let finishRegistration;
    const binding = new Promise((resolve) => {
      finishRegistration = resolve;
    });
    const f = fixture(backend, "Scrolllock", binding);
    await f.cache.setActivationModeCache("push");
    await f.manager.initializeHotkey(f.window, () => {});
    assert.equal(typeof f.manager.registrationReady?.then, "function");
    let ready = false;
    f.manager.registrationReady.then(() => {
      ready = true;
    });
    await tick();
    assert.equal(ready, false, "the registration timer has not fired");
    f.timers.shift().callback();
    await tick();
    assert.equal(ready, false, "the backend has not answered");
    finishRegistration(true);
    await f.manager.registrationReady;
    assert.equal(f.manager.currentHotkey, "Scrolllock");
  });

  for (const hotkey of ["Scrolllock", "Control+Shift+Space"]) {
    test(`${backend} startup keeps a saved Hold for saved ${hotkey}`, async () => {
      const f = fixture(backend, hotkey);
      const { writes, notifications } = await startWithSavedHold(f, "push");
      assert.equal(f.cache._cachedActivationMode, "push");
      assert.equal(f.manager.activationMode, "push");
      assert.deepEqual(notifications, []);
      assert.deepEqual(writes, []);
      assert.deepEqual(f.registrations, [{ hotkey, push: true }]);
      assert.equal(f.manager.currentHotkey, hotkey);
    });
  }

  const modifierOnly = `${backend} startup drops Hold before registering a modifier-only hotkey`;
  test(modifierOnly, async () => {
    const f = fixture(backend, "Control+Alt");
    const { writes, notifications } = await startWithSavedHold(f, "tap");
    assert.equal(f.cache._cachedActivationMode, "tap");
    assert.equal(notifications.length, 1);
    assert.deepEqual(writes, [], "the saved Hold is retried next launch");
    // GNOME cannot bind a modifier-only key, so it falls back to F8 in Tap.
    const registered = backend === "GNOME" ? "F8" : "Control+Alt";
    assert.deepEqual(f.registrations, [{ hotkey: registered, push: false }]);
  });
}

// Until registration reads the saved key, the dictation slot holds Control+Super
// as a placeholder, and the other slots are restored in that window.
for (const backend of ["KDE", "COSMIC"]) {
  test(`${backend} startup restores another slot saved as the dictation placeholder`, async () => {
    const f = fixture(backend, "F9");
    f.manager.initializeCosmicShortcuts = async () => {
      f.manager.useCosmic = true;
      f.manager.cosmicManager = { registerKeybinding: async () => true };
      return true;
    };
    await f.manager.initializeHotkey(f.window, () => {});

    const restored = await f.manager.registerSlot("voiceAgent", "Control+Super", () => {});
    assert.equal(restored.success, true);

    f.timers.shift().callback();
    await f.manager.registrationReady;
    assert.equal(f.manager.currentHotkey, "F9");
    assert.deepEqual(Array.from(f.manager.getSlotHotkeys("voiceAgent")), ["Control+Super"]);

    const taken = await f.manager.registerSlot("transform:polish", "F9", () => {});
    assert.equal(taken.conflictSlot, "dictation", "the real dictation key still conflicts");
  });
}

const noPortal = "GNOME without the shortcuts portal drops Hold before its key registers";
test(noPortal, async () => {
  const f = fixture("GNOME");
  f.gnome.supportsPushToTalk = () => false;
  const { writes, notifications } = await startWithSavedHold(f, "tap");
  assert.equal(f.cache._cachedActivationMode, "tap");
  assert.equal(notifications.length, 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(f.registrations, [{ hotkey: "Scroll_Lock", push: false }]);
  assert.equal(f.manager.useGnome, true, "the GNOME binding was kept");
});

// The registration delay can elapse while main.js still reads the saved hotkey.
for (const backend of ["GNOME", "Hyprland"]) {
  test(`${backend} drops Hold when its registration starts during the check`, async () => {
    const f = fixture(backend, "Control+Alt");
    const reads = [];
    f.window.webContents.executeJavaScript = () => new Promise((resolve) => reads.push(resolve));
    await f.cache.setActivationModeCache("push");
    await f.manager.initializeHotkey(f.window, () => {});
    const check = startupHoldCheck({
      getActivationMode: () => f.cache._cachedActivationMode,
      getVoiceAgentActivationMode: () => "tap",
      hotkeyManager: f.manager,
      setActivationModeCache: (next) => f.cache.setActivationModeCache(next),
    });
    f.timers.shift().callback();
    reads[0]("Control+Alt");
    await check;
    reads[1]("Control+Alt");
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(f.cache._cachedActivationMode, "tap");
    const registered = backend === "GNOME" ? "F8" : "Control+Alt";
    assert.deepEqual(f.registrations, [{ hotkey: registered, push: false }]);
  });
}

for (const backend of ["GNOME", "Hyprland", "KDE"]) {
  test(`${backend} readiness includes a slow globalShortcut fallback`, async () => {
    const f = fixture(backend, "Scrolllock", false);
    let finishFallback;
    const fallback = new Promise((resolve) => {
      finishFallback = resolve;
    });
    f.manager.loadSavedHotkeyOrDefault = async () => {
      await fallback;
      f.manager.currentHotkey = "F8";
    };
    await f.manager.initializeHotkey(f.window, () => {});
    let ready = false;
    f.manager.registrationReady.then(() => {
      ready = true;
    });
    f.timers.shift().callback();
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(f.manager.isUsingNativeShortcut(), false);
    assert.equal(ready, false, "do not start listeners with the abandoned backend's key");
    finishFallback();
    await f.manager.registrationReady;
    assert.equal(f.manager.currentHotkey, "F8");
  });
}

for (const platform of ["darwin", "win32", "linux"]) {
  test(`${platform} globalShortcut readiness waits for the saved renderer hotkey`, async () => {
    const f = fixture(null, "Control+Space", true, platform);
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

  test(`${platform} readiness includes an env registration failure's fallback`, async () => {
    const f = fixture(null, "", true, platform);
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

  test(`${platform} env registration is ready without waiting for a document`, async () => {
    const f = fixture(null, "", true, platform);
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
}

test("globalShortcut readiness includes document load before a renderer lookup", async () => {
  const f = fixture(null);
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

// gnomeShortcut.js answers with a reason when the keymap leaves GNOME nothing to grab.
test("GNOME startup falls back to F8 when GNOME can't grab the saved key", async () => {
  const f = fixture("GNOME", "F19");
  const register = f.gnome.registerKeybinding;
  f.gnome.registerKeybinding = async (shortcut) =>
    shortcut === "F19" ? "keysym_missing" : register(shortcut);
  await f.manager.initializeHotkey(f.window, () => {});
  f.timers.shift().callback();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(f.manager.currentHotkey, "F8");
  assert.deepEqual(f.registrations, [{ hotkey: "F8", push: false }]);
});

// Without its evdev listener a Linux session cannot hold through globalShortcut.
test("KDE that cannot register falls back to globalShortcut and checks Hold again", async () => {
  const f = fixture("KDE", "Scrolllock", false);
  f.manager.nativeListenerProbe = () => ({ available: false, reason: "input_access_denied" });
  f.manager.loadSavedHotkeyOrDefault = async () => {
    f.manager.currentHotkey = "Scrolllock";
    f.manager.emit("hotkey-loaded", "Scrolllock");
  };
  const { writes, notifications } = await startWithSavedHold(f, "push");
  assert.equal(f.manager.isUsingNativeShortcut(), false, "KDE was abandoned");
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(f.cache._cachedActivationMode, "tap");
  assert.equal(notifications.length, 1);
  assert.deepEqual(writes, []);
});

test("startup Tap fallback preserves the saved preference when registration fails", async () => {
  const notifications = [];
  const writes = [];
  await startupHoldCheck(
    {
      getActivationMode: () => "push",
      getVoiceAgentActivationMode: () => "tap",
      hotkeyManager: {
        once() {},
        isUsingNativeShortcut: () => true,
        getSavedDictationHotkey: async () => "Scrolllock",
        getHoldFailure: () => ({ error: "unavailable" }),
      },
      setActivationModeCache: async () => false,
    },
    { writes, notifications }
  );
  assert.equal(writes.length, 0);
  assert.equal(notifications.length, 0);
});

// Without a desktop backend the hotkey registers during startup, and a fallback
// can replace the first saved hotkey, so the registered one decides.
test("startup checks the registered hotkey when no desktop backend delays it", async () => {
  const checked = [];
  const notifications = [];
  await startupHoldCheck(
    {
      getActivationMode: () => "push",
      getVoiceAgentActivationMode: () => "tap",
      hotkeyManager: {
        once() {},
        isUsingNativeShortcut: () => false,
        getSavedDictationHotkey: async () => "Control+Shift+Space",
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
  const createLine =
    "  await windowManager.createMainWindow({ reportInitialLoadFailure: false });\n";
  const created = main.indexOf(createLine);
  assert.notEqual(created, -1);
  const next = created + createLine.length;
  assert.ok(main.startsWith("  await checkStartupHold();\n", next));
});

async function triggerWindowsListenerStartupFailure(fixtureState, writes) {
  const { cache, manager, window } = fixtureState;
  const main = readSource("main.js");
  const helpers = main.slice(
    main.indexOf("async function dropUnsupportedStartupHold() {"),
    main.indexOf("// Main application startup")
  );
  const start = main.indexOf(
    "  // Windows and Linux share the same native low-level key listener model"
  );
  const listenerSetup = main.slice(start, main.indexOf("\n}\n", start));
  const windowsKeyManager = new EventEmitter();
  vm.runInNewContext(`${helpers}\n${listenerSetup}`, {
    process: { platform: "win32" },
    hotkeyManager: manager,
    windowsKeyManager,
    windowManager: {
      hotkeyManager: manager,
      mainWindow: window,
      getActivationMode: () => cache._cachedActivationMode,
      getVoiceAgentActivationMode: () => "tap",
      setActivationModeCache: (mode) => cache.setActivationModeCache(mode),
      resetPushState() {},
      reconcileNativeKeyListeners() {},
      initializeNativeKeyListeners: async () => {},
    },
    isLiveWindow: (candidate) => candidate && !candidate.isDestroyed(),
    environmentManager: { saveActivationMode: (mode) => writes.push(mode) },
    debugLogger: { debug() {}, warn() {} },
    i18nMain: { t: (key) => key },
    BrowserWindow: { getAllWindows: () => [window] },
    ipcMain: { on() {} },
    pendingWindowsListenerBlocked: null,
  });
  manager.nativeListenerProbe = () => ({ available: false, reason: "startup_failed" });
  windowsKeyManager.emit("startup-failed");
  await tick();
}

for (const { savedHotkey, activeHotkeys } of [
  { savedHotkey: "Control+Super", activeHotkeys: ["F9"] },
  { savedHotkey: "Control+Super,F7,F10", activeHotkeys: ["F7", "F10"] },
  { savedHotkey: "Control+Shift+Space", activeHotkeys: ["Control+Shift+Space"] },
]) {
  test(`Windows startup failure keeps ${savedHotkey} saved and enables ${activeHotkeys.join(",")} in Tap`, async () => {
    const f = fixture(null, savedHotkey, true, "win32");
    const triggered = [];
    const writes = [];
    f.env.DICTATION_KEY = savedHotkey;
    f.env.ACTIVATION_MODE = "push";
    f.manager._persistHotkeyToEnvFile = (hotkey) => writes.push(hotkey);
    const meetingCallback = () => {};
    await f.manager.registerSlot("meeting", "F8", meetingCallback);
    const meetingBinding = f.globalShortcuts.get("F8");
    await f.cache.setActivationModeCache("push");
    await f.manager.initializeHotkey(f.window, (hotkey) => {
      if (f.cache._cachedActivationMode === "tap") triggered.push(hotkey);
    });
    f.notifications.length = 0;
    await triggerWindowsListenerStartupFailure(f, writes);

    assert.equal(f.cache._cachedActivationMode, "tap");
    // One toast covers both the shortcut and the mode, even when the shortcut stays.
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(f.notifications.filter(([event]) => event === "windows-ptt-unavailable"))
      ),
      [
        [
          "windows-ptt-unavailable",
          {
            reason: "startup_failed",
            hotkey: activeHotkeys.join(","),
            message: "windows.listenerBlocked",
          },
        ],
      ]
    );
    assert.ok(!f.notifications.some(([event]) => event === "hotkey-fallback-used"));
    assert.ok(
      f.notifications.some(
        ([event, data]) =>
          event === "setting-updated" &&
          data.key === "activationMode" &&
          data.value === "tap" &&
          data.persist === false
      )
    );
    assert.deepEqual(Array.from(f.manager.getSlotHotkeys("dictation")), activeHotkeys);
    for (const hotkey of activeHotkeys) f.globalShortcuts.get(hotkey)();
    assert.deepEqual(triggered, activeHotkeys);
    assert.equal(f.globalShortcuts.get("F8"), meetingBinding, "leave the other slot bound");
    assert.equal(f.env.DICTATION_KEY, savedHotkey);
    assert.equal(f.env.ACTIVATION_MODE, "push");
    assert.deepEqual(writes, []);
  });
}

test("recreating the Windows dictation window after startup failure keeps the saved shortcut", async () => {
  const f = fixture(null, "Control+Super", true, "win32");
  const writes = [];
  f.env.DICTATION_KEY = "Control+Super";
  f.manager._persistHotkeyToEnvFile = async (hotkey) => writes.push(hotkey);
  const callback = () => {};
  await f.manager.registerSlot("meeting", "F8", callback);
  await f.manager.initializeHotkey(f.window, callback);
  await triggerWindowsListenerStartupFailure(f, writes);

  await f.manager.initializeHotkey(f.window, callback);
  await f.manager.registrationReady;

  assert.equal(f.manager.getCurrentHotkey(), "F9");
  assert.equal(f.env.DICTATION_KEY, "Control+Super");
  assert.deepEqual(writes, []);
});

test("Windows startup failure drops listener-only voiceAgent shortcuts, keeps globalShortcut alternates working, and avoids duplicate toasts", async () => {
  const f = fixture(null, "Control+Super", true, "win32");
  const writes = [];
  const voiceAgentTriggered = [];
  f.env.DICTATION_KEY = "Control+Super";
  f.manager._persistHotkeyToEnvFile = (hotkey) => writes.push(hotkey);
  await f.manager.registerSlot("voiceAgent", "RightControl,Control+Shift+Space", (key) => {
    voiceAgentTriggered.push(key);
  });
  await f.manager.registerSlot("translation", "Control+Alt", () => {});
  await f.manager.initializeHotkey(f.window, () => {});
  f.notifications.length = 0;

  await triggerWindowsListenerStartupFailure(f, writes);

  assert.deepEqual(Array.from(f.manager.getSlotHotkeys("voiceAgent")), ["Control+Shift+Space"]);
  assert.deepEqual(Array.from(f.manager.getSlotHotkeys("translation")), []);
  f.globalShortcuts.get("Control+Shift+Space")();
  assert.deepEqual(voiceAgentTriggered, ["Control+Shift+Space"]);
  assert.deepEqual(
    f.notifications.filter(([event]) => event === "hotkey-registration-failed"),
    [],
    "consolidated keyListenerBlocked notice covers dropped listener-only slots without stacked generic toasts"
  );
  assert.deepEqual(writes, []);
});

test("Windows startup recovery waits for a hotkey update already running", async () => {
  const f = fixture(null, "Control+Super", true, "win32");
  f.env.DICTATION_KEY = "Control+Super";
  await f.manager.initializeHotkey(f.window, () => {});
  f.notifications.length = 0;
  const update = Promise.withResolvers();
  const running = f.manager.runExclusive(() => update.promise);
  const blockedNotices = () =>
    f.notifications.filter(([event]) => event === "windows-ptt-unavailable").length;

  await triggerWindowsListenerStartupFailure(f, []);
  assert.equal(blockedNotices(), 0);

  update.resolve();
  await running;
  await tick();
  assert.equal(blockedNotices(), 1);
});

test("dropping Windows listener-only shortcuts leaves dictation and cancel alone", () => {
  const { manager } = fixture(null, "Control+Super", true, "win32");
  for (const slotName of ["dictation", "cancel", "translation"]) {
    manager.slots.set(slotName, {
      hotkeys: ["RightControl", "F10"],
      accelerators: [null, "F10"],
      callback: () => {},
    });
  }

  manager.dropUnavailableWindowsListenerSlots();

  const hotkeys = (slotName) => Array.from(manager.slots.get(slotName).hotkeys);
  assert.deepEqual(hotkeys("dictation"), ["RightControl", "F10"]);
  assert.deepEqual(hotkeys("cancel"), ["RightControl", "F10"]);
  assert.deepEqual(hotkeys("translation"), ["F10"]);
});

// Runs main.js's native listener setup on Linux and reports `key` as one the
// evdev listener refused, the way LinuxKeyManager does when it exits 2.
async function refuseLinuxListenerKey(f, key, { duringStartupProbe = false } = {}) {
  const main = readSource("main.js");
  const helpers = main.slice(
    main.indexOf("async function dropUnsupportedStartupHold() {"),
    main.indexOf("// Main application startup")
  );
  const start = main.indexOf(
    "  // Windows and Linux share the same native low-level key listener model"
  );
  const listenerSetup = main.slice(start, main.indexOf("\n}\n", start));
  const linuxKeyManager = new EventEmitter();
  const pendingNotices = main.slice(
    main.indexOf("const pendingLinuxHotkeyRefusals ="),
    main.indexOf("function isNoteDeepLink")
  );
  const ipcHandlers = new Map();
  const panelEvents = [];
  const panel = {
    isDestroyed: () => false,
    webContents: { send: (...args) => panelEvents.push(args) },
  };
  let watched = f.manager.getNativeListenerKeys(f.cache._cachedActivationMode);
  let pushResets = 0;
  let toggles = 0;
  const checkStartup = vm.runInNewContext(
    `${pendingNotices}\n${helpers}\n${listenerSetup}\ncheckStartupHold`,
    {
      process: { platform: "linux" },
      hotkeyManager: f.manager,
      linuxKeyManager,
      windowManager: {
        hotkeyManager: f.manager,
        mainWindow: f.window,
        getActivationMode: () => f.cache._cachedActivationMode,
        getVoiceAgentActivationMode: () => "tap",
        setActivationModeCache: (mode) => f.cache.setActivationModeCache(mode),
        initializeNativeKeyListeners: async () => {},
        reconcileNativeKeyListeners() {
          watched = f.manager.getNativeListenerKeys(f.cache._cachedActivationMode);
        },
        resetPushState() {
          pushResets++;
        },
        sendToggleDictation() {
          toggles++;
        },
      },
      isLiveWindow: (candidate) => candidate && !candidate.isDestroyed(),
      debugLogger: { debug() {}, warn() {} },
      i18nMain: { t: (key) => key },
      BrowserWindow: { getAllWindows: () => [f.window, panel] },
      ipcMain: { on() {}, handle: (name, handler) => ipcHandlers.set(name, handler) },
    }
  );
  // LinuxKeyManager.checkAvailability once the listener has refused `key`.
  f.manager.nativeListenerProbe = (hotkey) =>
    hotkey === key ? { available: false, reason: "unrecognized_key" } : { available: true };
  if (duringStartupProbe) {
    await checkStartup();
  } else {
    linuxKeyManager.emit("unrecognized-key", key);
  }
  await tick();
  return {
    takeNotices: ipcHandlers.get("take-linux-hotkey-refusals"),
    panelEvents,
    pushResets,
    press(hotkey) {
      if (watched.includes(hotkey)) linuxKeyManager.emit("key-down", hotkey);
      f.globalShortcuts.get(hotkey)?.();
      return toggles;
    },
  };
}

// Without a desktop backend only the evdev listener reports a Hold, so a
// hotkey it refused would leave dictation dead with nothing said.
test("Linux without a desktop backend leaves Hold for a hotkey the listener refused", async () => {
  const f = fixture(null, "", true, "linux");
  f.env.DICTATION_KEY = "Control+Plus,F8";
  let electronToggles = 0;
  await f.cache.setActivationModeCache("push");
  await f.manager.initializeHotkey(f.window, () => {
    electronToggles++;
  });
  await f.manager.registrationReady;
  f.notifications.length = 0;

  const fallback = await refuseLinuxListenerKey(f, "Control+Plus");

  assert.equal(fallback.pushResets, 1);
  assert.equal(
    fallback.press("F8") + electronToggles,
    1,
    "only Electron toggles the alternate in Tap"
  );
  assert.ok(
    fallback.panelEvents.some(
      ([event, key]) => event === "linux-hotkey-unrecognized" && key === "Control+Plus"
    )
  );
  const notices = fallback.takeNotices();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].hotkey, "Control+Plus");
  assert.equal(notices[0].error, "hotkey.errors.holdKeyNotRecognized");
  assert.equal(fallback.takeNotices().length, 0);
  assert.equal(f.cache._cachedActivationMode, "tap");
  assert.ok(
    f.notifications.some(
      ([event, data]) =>
        event === "setting-updated" &&
        data.key === "activationMode" &&
        data.value === "tap" &&
        data.persist === false
    )
  );
  assert.equal(await f.cache.setActivationModeCache("push"), false, "Hold stays refused");
});

test("the startup probe reports a refused primary before any listener starts", async () => {
  const f = fixture(null, "", true, "linux");
  f.env.DICTATION_KEY = "Control+Plus";
  await f.cache.setActivationModeCache("push");
  await f.manager.initializeHotkey(f.window, () => {});
  await f.manager.registrationReady;

  const result = await refuseLinuxListenerKey(f, "Control+Plus", { duringStartupProbe: true });
  assert.equal(result.takeNotices()[0].hotkey, "Control+Plus");
  assert.equal(f.cache._cachedActivationMode, "tap");
  assert.equal(f.env.DICTATION_KEY, "Control+Plus");
});

test("a refused extra dictation hotkey is named while the main one keeps Hold", async () => {
  const f = fixture(null, "", true, "linux");
  f.env.DICTATION_KEY = "F8,Control+Plus";
  await f.cache.setActivationModeCache("push");
  await f.manager.initializeHotkey(f.window, () => {});
  await f.manager.registrationReady;
  f.notifications.length = 0;

  const result = await refuseLinuxListenerKey(f, "Control+Plus");

  assert.equal(result.takeNotices()[0].hotkey, "Control+Plus");
  assert.equal(result.pushResets, 0);
  assert.equal(f.cache._cachedActivationMode, "push");
});

// GNOME's portal reports the press and release itself; the listener was only
// the spare release source there.
test("GNOME keeps Hold when the listener refuses its hotkey", async () => {
  const f = fixture("GNOME", "Control+Plus");
  f.manager.isInitialized = true;
  f.manager.useGnome = true;
  f.manager.gnomeManager = f.gnome;
  f.manager.mainWindow = f.window;
  f.manager.currentHotkey = "Control+Plus";
  f.manager.activationMode = "push";
  f.cache._cachedActivationMode = "push";

  await refuseLinuxListenerKey(f, "Control+Plus");

  assert.equal(f.cache._cachedActivationMode, "push");
  assert.deepEqual(f.notifications, []);
  assert.equal(f.manager.supportsPushToTalk("Control+Plus"), true);
});

for (const fallbackTiming of ["before hydration", "during hydration", "after hydration"]) {
  test(`the renderer shows the Tap fallback and keeps preferences when recovery happens ${fallbackTiming}`, async (t) => {
    let settingUpdated;
    let dictationKeyActive;
    let recovered = fallbackTiming === "before hydration";
    const recover = () => {
      recovered = true;
      settingUpdated?.({ key: "activationMode", value: "tap", persist: false });
      dictationKeyActive?.("F9");
    };
    const { storage } = installBrowserGlobals(t, {
      initialStorage: { activationMode: "push", dictationKey: "Control+Super" },
      window: {
        electronAPI: {
          getActivationMode: async () => (recovered ? "tap" : "push"),
          getVoiceAgentActivationMode: () => "tap",
          getActiveDictationKey: async () => (recovered ? "F9" : "Control+Super"),
          async getTranslationKey() {
            if (fallbackTiming === "during hydration") recover();
            return "";
          },
          setDictionary: async () => ({ success: true }),
          onSettingUpdated(callback) {
            settingUpdated = callback;
          },
          onDictationKeyActive(callback) {
            dictationKeyActive = callback;
          },
        },
      },
    });
    const vite = await createRendererServer(t, { cachePrefix: "openwhispr-hotkey-startup-" });
    const { initializeSettings, useSettingsStore } = await vite.ssrLoadModule(
      "/stores/settingsStore.ts"
    );
    await initializeSettings();
    if (fallbackTiming === "after hydration") recover();

    assert.equal(useSettingsStore.getState().activationMode, "tap");
    assert.equal(useSettingsStore.getState().activeDictationKey, "F9");
    assert.equal(storage.getItem("activationMode"), "push");
    assert.equal(storage.getItem("dictationKey"), "Control+Super");
  });
}

test("Windows Settings stops offering Hold when the listener fails to start", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  let available = true;
  let listenerUnavailable;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getHotkeyModeInfo: async () => ({
          isUsingNativeShortcut: false,
          isUsingHyprland: false,
          supportsPushToTalk: available,
          pushToTalkUnavailableReason: available ? null : "Windows key listener unavailable",
        }),
        onWindowsPushToTalkUnavailable(callback) {
          listenerUnavailable = callback;
          return () => {
            listenerUnavailable = undefined;
          };
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-hotkey-settings-" });
  const { useHotkeyModeInfo } = await vite.ssrLoadModule("/hooks/useHotkeyModeInfo.ts");
  let modeInfo;
  function Settings() {
    modeInfo = useHotkeyModeInfo("settings", "F9");
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Settings)));
  assert.equal(modeInfo.supportsPushToTalk, true);

  available = false;
  await React.act(async () => listenerUnavailable?.({ reason: "startup_failed" }));
  assert.equal(modeInfo.supportsPushToTalk, false);
});

for (const [platform, savedMode, persist] of [
  ["win32", "push", false],
  ["linux", "push", false],
  ["linux", "tap", true],
]) {
  test(`${platform} reverts a rejected Hold retry and keeps the saved ${savedMode} preference`, async () => {
    const main = readSource("main.js");
    const handler = main.slice(
      main.indexOf("  let activationModeChangeQueue"),
      main.indexOf('  ipcMain.on("floating-icon-auto-hide-changed"')
    );
    let onModeChanged;
    const notifications = [];
    const window = {
      isDestroyed: () => false,
      webContents: { send: (...args) => notifications.push(args) },
    };
    vm.runInNewContext(handler, {
      process: { platform },
      environmentManager: { getActivationMode: () => savedMode },
      windowsKeyManager: {
        checkAvailability: () => ({ available: false, reason: "startup_failed" }),
      },
      windowManager: {
        setActivationModeCache: async () => false,
        getActivationMode: () => "tap",
        getVoiceAgentActivationMode: () => "tap",
        resetPushState() {},
        reconcileNativeKeyListeners() {},
      },
      BrowserWindow: { getAllWindows: () => [window] },
      ipcMain: {
        on: (_event, callback) => {
          onModeChanged = callback;
        },
      },
    });
    onModeChanged(null, "push");
    await tick();
    assert.equal(notifications[0]?.[1].persist, persist);
  });
}

test("the dictation window explains a blocked Windows key listener once", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  let listenerUnavailable;
  // Main records the notice before the window has mounted (it is still loading).
  let pendingNotice = { reason: "startup_failed", hotkey: "F8", message: "blocked, use F8" };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onWindowsPushToTalkUnavailable(callback) {
          listenerUnavailable = callback;
          return () => {
            listenerUnavailable = undefined;
          };
        },
        async getPendingWindowsListenerBlocked() {
          const notice = pendingNotice;
          pendingNotice = null;
          return notice;
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-hotkey-toast-" });
  const { useMainProcessNotifications } = await vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );
  const toasts = [];
  const toast = (options) => {
    toasts.push(options);
    return String(toasts.length);
  };
  const dismiss = () => {};
  const translate = (key) => key;
  function DictationWindow() {
    useMainProcessNotifications({ toast, dismiss, t: translate });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(DictationWindow)));
  await tick();
  assert.equal(toasts.length, 1, "a notice recorded before mount is shown on mount");
  assert.equal(toasts[0].title, "app.toasts.keyListenerBlocked.title");
  assert.equal(toasts[0].description, "blocked, use F8");

  await React.act(async () =>
    listenerUnavailable({ reason: "startup_failed", hotkey: "F8", message: "blocked, use F8" })
  );
  await React.act(async () => root.render(null));
  await React.act(async () => root.render(React.createElement(DictationWindow)));
  await tick();
  assert.equal(toasts.length, 1, "the push and a remount don't show it again");

  // A notice recorded after mount (e.g. Hold picked in Settings) arrives with its push.
  pendingNotice = { reason: "startup_failed", hotkey: "F9", message: "blocked, use F9" };
  await React.act(async () =>
    listenerUnavailable({ reason: "startup_failed", hotkey: "F9", message: "blocked, use F9" })
  );
  await tick();
  assert.equal(toasts.length, 2, "a notice recorded after mount is shown on its push");
  assert.equal(toasts[1].description, "blocked, use F9");
  await React.act(async () =>
    listenerUnavailable({ reason: "startup_failed", hotkey: "F9", message: "blocked, use F9" })
  );
  await tick();
  assert.equal(toasts.length, 2, "a second push with nothing recorded shows nothing");

  pendingNotice = { reason: "startup_failed", hotkey: null, message: "unavailable" };
  listenerUnavailable({ reason: "error", message: "exited" });
  await React.act(async () =>
    listenerUnavailable({ reason: "startup_failed", hotkey: null, message: "unavailable" })
  );
  await tick();
  assert.equal(toasts.length, 2, "the hotkey failure toast covers a session with no shortcut");
});
