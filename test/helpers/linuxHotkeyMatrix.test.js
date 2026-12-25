const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const KDEShortcutManager = require("../../src/helpers/kdeShortcut");
const { normalizeQtKeyCode } = KDEShortcutManager;
const loadHotkeyCapturePolicy = () => import("../../src/components/ui/hotkeyCapturePolicy.ts");

function withPlatformAndEnv(platform, envOverrides, fn) {
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const savedEnv = {};
  const keys = new Set([
    "XDG_SESSION_TYPE",
    "WAYLAND_DISPLAY",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_DESKTOP",
    "DESKTOP_SESSION",
    "HYPRLAND_INSTANCE_SIGNATURE",
    "SWAYSOCK",
    ...Object.keys(envOverrides),
  ]);
  for (const key of keys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  Object.assign(process.env, envOverrides);
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      Object.defineProperty(process, "platform", origPlatform);
      for (const key of keys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });
}

function loadFreshHotkeyManager() {
  const registered = new Set();
  const originalLoad = Module._load;
  const hmPath = require.resolve("../../src/helpers/hotkeyManager");
  delete require.cache[hmPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") {
      return {
        globalShortcut: {
          register(accel) {
            registered.add(accel);
            return true;
          },
          unregister(accel) {
            registered.delete(accel);
          },
          unregisterAll() {
            registered.clear();
          },
          isRegistered(accel) {
            return registered.has(accel);
          },
        },
        BrowserWindow: { getAllWindows: () => [] },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const HotkeyManager = require(hmPath);
    return { HotkeyManager, registered, restore: () => (Module._load = originalLoad) };
  } catch (err) {
    Module._load = originalLoad;
    throw err;
  }
}

test("KDE Plasma 6.8 modifier-only normalization, F13-F24, and Enter->Key_Return (#2750, #2905, #3200)", () => {
  // Control+Super requested as ControlModifier|MetaModifier (0x14000000) is normalized
  // by KGlobalAccel 6.8 to MetaModifier|Qt::Key_Control (0x11000021) or ControlModifier|Qt::Key_Meta (0x05000022).
  const requested = KDEShortcutManager.convertToQtKeyCode("Control+Super");
  assert.equal(requested, 0x14000000);
  assert.equal(normalizeQtKeyCode(requested), normalizeQtKeyCode(0x11000021));
  assert.equal(normalizeQtKeyCode(requested), normalizeQtKeyCode(0x05000022));

  // Enter maps to Qt::Key_Return (0x01000004), not keypad Qt::Key_Enter (0x01000005).
  assert.equal(KDEShortcutManager.convertToQtKeyCode("Control+Enter"), 0x04000000 | 0x01000004);

  // F13-F24 map to 0x0100003c..0x01000047.
  assert.equal(KDEShortcutManager.convertToQtKeyCode("F13"), 0x0100003c);
  assert.equal(KDEShortcutManager.convertToQtKeyCode("F24"), 0x01000047);
});

test("X11/XWayland HotkeyInput modifier capture tracks MetaLeft even when event.metaKey is false (#2750/#3075)", async () => {
  const { heldModifiersAfterKeyDown } = await loadHotkeyCapturePolicy();
  const afterCtrl = heldModifiersAfterKeyDown({
    code: "ControlLeft",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
  });
  assert.deepEqual(afterCtrl, { ctrl: true, meta: false, alt: false, shift: false });

  const afterSuper = heldModifiersAfterKeyDown({
    code: "MetaLeft",
    ctrlKey: true,
    metaKey: false, // X11/XWayland Chromium reports false on the MetaLeft keydown itself
    altKey: false,
    shiftKey: false,
  });
  assert.deepEqual(afterSuper, { ctrl: true, meta: true, alt: false, shift: false });

  // XKB remaps (`ctrl:swapcaps`, `altwin:swap_lalt_lwin`) follow `e.key` rather than physical `e.code`.
  assert.deepEqual(
    heldModifiersAfterKeyDown({
      code: "CapsLock",
      key: "Control",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }),
    { ctrl: true, meta: false, alt: false, shift: false }
  );
  assert.deepEqual(
    heldModifiersAfterKeyDown({
      code: "ControlLeft",
      key: "CapsLock",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }),
    { ctrl: false, meta: false, alt: false, shift: false }
  );
  assert.deepEqual(
    heldModifiersAfterKeyDown({
      code: "AltLeft",
      key: "Super",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    }),
    { ctrl: false, meta: true, alt: false, shift: false }
  );
});

test("Linux Wayland & X11 backend matrix: COSMIC, Sway/Niri with evdev vs XWayland-only, and X11", async () => {
  // 1. Sway / Niri WITH evdev access: regular-key Tap chords use Linux key listener (accelerator === null), NOT XWayland globalShortcut!
  await withPlatformAndEnv(
    "linux",
    { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: "sway" },
    async () => {
      const { HotkeyManager, registered, restore } = loadFreshHotkeyManager();
      try {
        const mgr = new HotkeyManager();
        mgr.isInitialized = true;
        mgr.nativeListenerProbe = () => ({ available: true });

        const dictRes = mgr.setupShortcuts("Control+Super+Space", () => {}, "dictation");
        assert.equal(dictRes.success, true);
        assert.equal(registered.size, 0, "must not grab XWayland globalShortcut when evdev works");
        assert.deepEqual(mgr.slots.get("dictation").accelerators, [null]);
        assert.deepEqual(mgr.getNativeListenerKeys("tap"), ["Control+Super+Space"]);
        assert.equal(mgr.isWaylandXWaylandOnly(), false);
        assert.equal(mgr.supportsPushToTalk("Control+Super+Space"), true);
        assert.equal(mgr.supportsPushToTalk("Control+Super"), true);

        const agentRes = await mgr.registerSlot("voiceAgent", "Alt+Space", () => {});
        assert.equal(agentRes.success, true);
        assert.deepEqual(mgr.getNativeListenerKeys("tap"), ["Control+Super+Space", "Alt+Space"]);
      } finally {
        restore();
      }
    }
  );

  // 2. Sway / Niri WITHOUT evdev access: falls back to XWayland globalShortcut AND flags waylandXWaylandOnly = true!
  await withPlatformAndEnv(
    "linux",
    { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: "niri" },
    async () => {
      const { HotkeyManager, registered, restore } = loadFreshHotkeyManager();
      try {
        const mgr = new HotkeyManager();
        mgr.isInitialized = true;
        mgr.nativeListenerProbe = () => ({ available: false, reason: "input_access_denied" });

        // Modifier-only fails cleanly so startup fallback tries F8.
        const modRes = mgr.setupShortcuts("Control+Super", () => {}, "dictation");
        assert.equal(modRes.success, false);
        assert.equal(modRes.reason, "input_access_denied");

        const f8Res = mgr.setupShortcuts("F8", () => {}, "dictation");
        assert.equal(f8Res.success, true);
        assert.equal(registered.has("F8"), true);
        assert.equal(mgr.isWaylandXWaylandOnly("F8"), true);
        assert.equal(mgr.supportsPushToTalk("F8"), false);
      } finally {
        restore();
      }
    }
  );

  // 3. Linux X11 WITHOUT evdev access: globalShortcut works globally across X11, so waylandXWaylandOnly is FALSE!
  await withPlatformAndEnv("linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }, async () => {
    const { HotkeyManager, registered, restore } = loadFreshHotkeyManager();
    try {
      const mgr = new HotkeyManager();
      mgr.isInitialized = true;
      mgr.nativeListenerProbe = () => ({ available: false, reason: "input_access_denied" });

      const f8Res = mgr.setupShortcuts("F8", () => {}, "dictation");
      assert.equal(f8Res.success, true);
      assert.equal(registered.has("F8"), true);
      assert.equal(mgr.isWaylandXWaylandOnly("F8"), false);
    } finally {
      restore();
    }
  });

  // 4. COSMIC Wayland: Tap works with zero input permissions (both Control+Super and Control+Super+Space), Hold uses evdev when available!
  await withPlatformAndEnv(
    "linux",
    { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: "COSMIC" },
    async () => {
      const { HotkeyManager, restore } = loadFreshHotkeyManager();
      try {
        const cosmicCalls = [];
        const mgr = new HotkeyManager();
        mgr.isInitialized = true;
        mgr.useCosmic = true;
        mgr.cosmicManager = {
          registeredSlots: new Map(),
          async registerKeybinding(hk, slot) {
            cosmicCalls.push(`reg:${slot}:${hk}`);
            this.registeredSlots.set(slot, { hk });
            return true;
          },
          async unregisterKeybinding(slot) {
            cosmicCalls.push(`unreg:${slot}`);
            this.registeredSlots.delete(slot);
            return true;
          },
          close() {},
        };

        // Without input group: Tap works, waylandXWaylandOnly is false, Hold asks for input group.
        mgr.nativeListenerProbe = () => ({ available: false, reason: "input_access_denied" });
        const upd = await mgr.updateHotkey("Control+Super+Space", () => {});
        assert.equal(upd.success, true);
        assert.equal(mgr.isWaylandXWaylandOnly(), false);
        assert.equal(mgr.reliesOnLinuxKeyListener(), false);
        assert.equal(mgr.supportsPushToTalk("Control+Super+Space"), false);

        // With input group: Hold works even for modifier-only Control+Super, and switching to push unregisters COSMIC Tap!
        mgr.nativeListenerProbe = () => ({ available: true });
        assert.equal(mgr.supportsPushToTalk("Control+Super"), true);
        assert.equal(await mgr.setActivationMode("push"), true);
        assert.equal(cosmicCalls.at(-1), "unreg:dictation");
        assert.equal(await mgr.setActivationMode("tap"), true);
        assert.equal(cosmicCalls.at(-1), "reg:dictation:Control+Super+Space");

        // COSMIC transient `cancel` slot routes through Linux native listener when evdev is available.
        const cancelRes = await mgr.registerSlot("cancel", "Escape", () => {});
        assert.equal(cancelRes.success, true);
        assert.deepEqual(mgr.slots.get("cancel").accelerators, [null]);
        assert.equal(mgr.getNativeListenerKeys("tap").includes("Escape"), true);
      } finally {
        restore();
      }
    }
  );
});

test("cancelDictationExternal cancels active Push-to-Talk without transcribing via sendStopDictation", () => {
  const originalLoad = Module._load;
  const wmPath = require.resolve("../../src/helpers/windowManager");
  delete require.cache[wmPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") {
      return {
        app: { on() {}, getPath: () => "/tmp" },
        screen: {
          on() {},
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }),
        },
        BrowserWindow: { getAllWindows: () => [] },
        shell: {},
        ipcMain: { on() {}, handle() {} },
        globalShortcut: {
          register: () => true,
          unregister() {},
          unregisterAll() {},
          isRegistered: () => false,
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let WindowManager;
  try {
    WindowManager = require(wmPath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[wmPath];
  }

  const events = [];
  const fakeWm = Object.create(WindowManager.prototype);
  fakeWm.hotkeyManager = { isInListeningMode: () => false };
  fakeWm._externalStartPending = false;
  fakeWm._clearExternalStartPending = () => {};
  fakeWm._isDictatingToggle = false;
  fakeWm._dictationLifecycleState = "recording";
  fakeWm.winPushState = { active: true, isRecording: true, safetyTimeoutId: null };
  fakeWm.macCompoundPushState = null;
  fakeWm.sendStopDictation = () => events.push("STOP_TRANSCRIBE");
  fakeWm.sendCancelDictation = () => events.push("CANCEL");
  fakeWm.hideDictationPanel = () => events.push("HIDE");
  fakeWm.setDictationLifecycleState = (s) => events.push(`STATE:${s}`);

  assert.equal(fakeWm.cancelDictationExternal(), true);
  assert.equal(fakeWm.winPushState, null);
  assert.deepEqual(events, ["CANCEL"]);
});

test("HotkeyManager.runExclusive serializes concurrent capture exit and hotkey updates (#3086)", async () => {
  const { HotkeyManager, restore } = loadFreshHotkeyManager();
  try {
    const mgr = new HotkeyManager();
    const order = [];
    const p1 = mgr.runExclusive(async () => {
      order.push("update:start");
      await new Promise((r) => setTimeout(r, 25));
      order.push("update:end");
      return "first";
    });
    const p2 = mgr.runExclusive(async () => {
      order.push("capture-exit:start");
      order.push("capture-exit:end");
      return "second";
    });

    const results = await Promise.all([p1, p2]);
    assert.deepEqual(results, ["first", "second"]);
    assert.deepEqual(order, [
      "update:start",
      "update:end",
      "capture-exit:start",
      "capture-exit:end",
    ]);
  } finally {
    restore();
  }
});

test("LinuxKeyManager.checkAvailability delegates to --check when binary has setgid bit (#1329)", () => {
  const fs = require("node:fs");
  const childProcess = require("node:child_process");
  const origReaddir = fs.readdirSync;
  const origAccess = fs.accessSync;
  const origStat = fs.statSync;
  const origSpawnSync = childProcess.spawnSync;

  const lmPath = require.resolve("../../src/helpers/linuxKeyManager");
  delete require.cache[lmPath];

  let checkSpawnArgs = null;
  fs.readdirSync = (dir) => (dir === "/dev/input" ? ["event0"] : origReaddir(dir));
  fs.accessSync = (p, mode) => {
    if (String(p).startsWith("/dev/input/")) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    return origAccess(p, mode);
  };
  fs.statSync = (p, opts) => {
    if (p === "/fake/setgid-listener") {
      return { isFile: () => true, mode: 0o102755 };
    }
    return origStat(p, opts);
  };
  childProcess.spawnSync = (cmd, args, opts) => {
    if (cmd === "/fake/setgid-listener") {
      checkSpawnArgs = args;
      return { status: 0 };
    }
    return origSpawnSync(cmd, args, opts);
  };

  try {
    const LinuxKeyManager = require(lmPath);
    const mgr = new LinuxKeyManager();
    mgr.resolveListenerBinary = () => "/fake/setgid-listener";
    assert.deepEqual(mgr.checkAvailability("Control+Super+Space"), { available: true });
    assert.deepEqual(checkSpawnArgs, ["--check", "Control+Super+Space"]);
  } finally {
    fs.readdirSync = origReaddir;
    fs.accessSync = origAccess;
    fs.statSync = origStat;
    childProcess.spawnSync = origSpawnSync;
    delete require.cache[lmPath];
  }
});

test("initializeHotkey settles registrationReady on did-stop-loading when Electron 43 already emitted did-finish-load", async () => {
  const { EventEmitter } = require("node:events");
  await withPlatformAndEnv(
    "linux",
    { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: "sway" },
    async () => {
      const prevDictationKey = process.env.DICTATION_KEY;
      delete process.env.DICTATION_KEY;
      const { HotkeyManager, restore } = loadFreshHotkeyManager();
      try {
        const webContents = new EventEmitter();
        webContents.isLoadingMainFrame = () => true;
        webContents.isLoading = () => true;
        webContents.executeJavaScript = async () => "";
        webContents.send = () => {};
        const mainWindow = { isDestroyed: () => false, webContents };

        const mgr = new HotkeyManager();
        mgr.nativeListenerProbe = () => ({ available: true });
        mgr._persistHotkeyToEnvFile = async () => {};

        await mgr.initializeHotkey(mainWindow, () => {});
        // Simulate Electron 43 where loadFile() already emitted did-finish-load
        // and did-stop-loading arrives one tick later.
        webContents.emit("did-stop-loading");
        await mgr.registrationReady;
        assert.equal(mgr.currentHotkey, "Control+Super");
      } finally {
        if (prevDictationKey !== undefined) process.env.DICTATION_KEY = prevDictationKey;
        else delete process.env.DICTATION_KEY;
        restore();
      }
    }
  );
});

test("ISO IntlBackslash (<) maps cleanly across KDE, GNOME, COSMIC, Hyprland, and XWayland capture", async () => {
  const GnomeShortcutManager = require("../../src/helpers/gnomeShortcut");
  const HyprlandShortcutManager = require("../../src/helpers/hyprlandShortcut");
  const CosmicShortcutManager = require("../../src/helpers/cosmicShortcut");
  const LinuxKeyManager = require("../../src/helpers/linuxKeyManager");
  const { heldModifiersAfterKeyDown } = await loadHotkeyCapturePolicy();

  assert.equal(KDEShortcutManager.convertToQtKeyCode("Super+<"), 0x10000000 | 0x3c);
  assert.equal(GnomeShortcutManager.convertToGnomeFormat("Super+<"), "<Super>less");
  assert.equal(GnomeShortcutManager.convertToGnomeFormat("Shift+<"), "greater");
  assert.deepEqual(HyprlandShortcutManager.convertToHyprlandFormat("Super+<"), {
    mods: "SUPER",
    key: "less",
    luaKeys: "SUPER + LESS",
    bindKey: "SUPER, less",
  });
  assert.equal(CosmicShortcutManager.convertToCosmicBinding("Super+<")?.key, "less");
  assert.equal(LinuxKeyManager.isRecognizedHotkey("Super+<"), true);

  const afterSuper = heldModifiersAfterKeyDown({
    code: "MetaLeft",
    key: "Super",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
  });
  const afterIntlBackslash = heldModifiersAfterKeyDown(
    {
      code: "IntlBackslash",
      key: "<",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    },
    afterSuper
  );
  assert.deepEqual(afterIntlBackslash, { ctrl: false, meta: true, alt: false, shift: false });
});

test("Linux X11 bare PrintScreen requires an available native listener and never uses globalShortcut", async () => {
  await withPlatformAndEnv("linux", { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }, async () => {
    const { HotkeyManager, registered, restore } = loadFreshHotkeyManager();
    try {
      const missingProbeMgr = new HotkeyManager();
      missingProbeMgr.isInitialized = true;
      missingProbeMgr.nativeListenerProbe = null;

      const missingRes = missingProbeMgr.setupShortcuts("PrintScreen", () => {}, "dictation");
      assert.equal(missingRes.success, false);
      assert.equal(registered.size, 0, "must not register PrintScreen via globalShortcut");

      const deniedProbeMgr = new HotkeyManager();
      deniedProbeMgr.isInitialized = true;
      deniedProbeMgr.nativeListenerProbe = () => ({
        available: false,
        reason: "input_access_denied",
      });

      const deniedRes = deniedProbeMgr.setupShortcuts("PrintScreen", () => {}, "dictation");
      assert.equal(deniedRes.success, false);
      assert.equal(deniedRes.reason, "input_access_denied");
      assert.equal(registered.size, 0, "must not register PrintScreen via globalShortcut");

      const availableMgr = new HotkeyManager();
      availableMgr.isInitialized = true;
      availableMgr.nativeListenerProbe = () => ({ available: true });

      const okRes = availableMgr.setupShortcuts("PrintScreen", () => {}, "dictation");
      assert.equal(okRes.success, true);
      assert.equal(registered.size, 0, "must not register PrintScreen via globalShortcut on X11");
      assert.deepEqual(availableMgr.slots.get("dictation").accelerators, [null]);
      assert.deepEqual(availableMgr.getNativeListenerKeys("tap"), ["PrintScreen"]);
      assert.deepEqual(availableMgr.getNativeListenerKeys("push"), ["PrintScreen"]);

      const chord = availableMgr.setupShortcuts("Control+PrintScreen", () => {}, "dictation");
      assert.equal(chord.success, true);
      assert.equal(registered.size, 0);
      assert.deepEqual(availableMgr.getNativeListenerKeys("tap"), ["Control+PrintScreen"]);
    } finally {
      restore();
    }
  });
});
