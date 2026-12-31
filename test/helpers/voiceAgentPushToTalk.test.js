const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const originalLoad = Module._load;
const hotkeyLogs = [];
const electronStub = {
  globalShortcut: {
    register: () => true,
    unregister: () => undefined,
    isRegistered: () => false,
    unregisterAll: () => undefined,
  },
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
  },
  app: {
    getPath: () => os.tmpdir(),
    getAppPath: () => os.tmpdir(),
    isReady: () => false,
  },
  safeStorage: { isEncryptionAvailable: () => false },
};

const debugLoggerPath = require.resolve("../../src/helpers/debugLogger");
const originalDebugLogger = require.cache[debugLoggerPath];
require.cache[require.resolve("electron")] = { exports: electronStub };
require.cache[debugLoggerPath] = {
  id: debugLoggerPath,
  filename: debugLoggerPath,
  loaded: true,
  exports: {
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    info: () => undefined,
    debug: (message, meta, scope) => {
      if (scope === "hotkey") hotkeyLogs.push({ message, meta });
    },
  },
};

const HotkeyManager = require("../../src/helpers/hotkeyManager");
const GnomeShortcutManager = require("../../src/helpers/gnomeShortcut");
const KDEShortcutManager = require("../../src/helpers/kdeShortcut");
const LinuxDbusService = require("../../src/helpers/linuxDbusService");

test.after(() => {
  if (originalDebugLogger) require.cache[debugLoggerPath] = originalDebugLogger;
  else delete require.cache[debugLoggerPath];
  Module._load = originalLoad;
});

async function withPlatform(platform, run) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

test("getNativeListenerKeys watches voiceAgent hotkeys only when voiceAgentActivationMode is push", async () => {
  await withPlatform("win32", () => {
    const manager = new HotkeyManager();
    manager.slots.set("dictation", { hotkeys: ["F8"], accelerators: ["F8"], callback: () => {} });
    manager.slots.set("voiceAgent", { hotkeys: ["F9"], accelerators: ["F9"], callback: () => {} });

    assert.deepEqual(manager.getNativeListenerKeys("tap", "tap"), []);
    assert.deepEqual(manager.getNativeListenerKeys("push", "tap"), ["F8"]);
    assert.deepEqual(manager.getNativeListenerKeys("tap", "push"), ["F9"]);
    assert.deepEqual(manager.getNativeListenerKeys("push", "push"), ["F8", "F9"]);

    // Falls back to instance slot modes when arguments are omitted
    manager.activationMode = "tap";
    manager.voiceAgentActivationMode = "push";
    assert.deepEqual(manager.getNativeListenerKeys(), ["F9"]);
  });
});

test("logHotkeyEvent logs per-slot activationMode independently for dictation and voiceAgent", () => {
  hotkeyLogs.length = 0;
  const manager = new HotkeyManager();
  manager.activationMode = "tap";
  manager.voiceAgentActivationMode = "push";
  manager.slots.set("dictation", { hotkeys: ["F8"], accelerators: ["F8"], callback: () => {} });
  manager.slots.set("voiceAgent", { hotkeys: ["F9"], accelerators: ["F9"], callback: () => {} });

  manager.logHotkeyEvent("native-listener", "down", "F8");
  manager.logHotkeyEvent("native-listener", "down", "F9");

  assert.equal(hotkeyLogs.length, 2);
  assert.deepEqual(hotkeyLogs[0].meta, {
    source: "native-listener",
    action: "down",
    key: "F8",
    slots: ["dictation"],
    activationMode: "tap",
  });
  assert.deepEqual(hotkeyLogs[1].meta, {
    source: "native-listener",
    action: "down",
    key: "F9",
    slots: ["voiceAgent"],
    activationMode: "push",
  });
});

test("macOS enforces release-signal requirements independently for voiceAgent Hold", async () => {
  await withPlatform("darwin", async () => {
    const manager = new HotkeyManager();
    manager.slots.set("voiceAgent", { hotkeys: ["F8"], accelerators: ["F8"], callback: () => {} });
    const failures = [];
    manager.notifyHotkeyFailure = (hotkey, result) => failures.push({ hotkey, result });

    assert.equal(manager.supportsPushToTalk("F8", "voiceAgent"), false);
    assert.equal(manager.supportsPushToTalk("RightOption", "voiceAgent"), true);
    assert.equal(manager.supportsPushToTalk("GLOBE", "voiceAgent"), true);
    assert.equal(manager.supportsPushToTalk("MouseButton4", "voiceAgent"), true);
    assert.equal(manager.supportsPushToTalk("Control+R", "voiceAgent"), true);

    assert.equal(await manager.setVoiceAgentActivationMode("push"), false);
    assert.equal(manager.voiceAgentActivationMode, "tap");
    assert.equal(failures.length, 1);

    manager.slots.set("voiceAgent", {
      hotkeys: ["Control+R"],
      accelerators: ["Control+R"],
      callback: () => {},
    });
    assert.equal(await manager.setVoiceAgentActivationMode("push"), true);
    assert.equal(manager.voiceAgentActivationMode, "push");
    assert.equal(manager.getSlotActivationMode("dictation"), "tap");
  });
});

test("GNOME voiceAgent Hold delegates to evdev without disturbing Dictation's portal", async () => {
  await withPlatform("linux", async () => {
    const gnomeCalls = [];
    const manager = new HotkeyManager();
    manager.isInitialized = true;
    manager.useGnome = true;
    manager.activationMode = "push";
    manager.gnomeManager = {
      supportsPushToTalk: () => true,
      setVoiceAgentCallback: () => {},
      registerKeybinding: async (hotkey, slot, _resolved, { holdGrab }) => {
        gnomeCalls.push(["register", hotkey, slot, holdGrab]);
        return true;
      },
    };
    manager.slots.set("voiceAgent", {
      hotkeys: ["Alt+V"],
      accelerators: [],
      callback: () => {},
    });

    // Denied evdev access refuses voiceAgent Hold while Dictation portal Hold stays available
    manager.nativeListenerProbe = () => ({ available: false, reason: "input_access_denied" });
    assert.equal(manager.supportsPushToTalk("Alt+R", "dictation"), true);
    assert.equal(manager.supportsPushToTalk("Alt+V", "voiceAgent"), false);
    assert.equal(manager.getHoldFailure("Alt+V", "voiceAgent").reason, "input_access_denied");
    assert.equal(manager.getGnomeHoldReleaseHelp("Alt+V", "voiceAgent").releaseKey, null);

    // Readable evdev lets voiceAgent Hold use the listener. The gsettings binding
    // stays as a grab, so the held chord never reaches the focused app.
    manager.nativeListenerProbe = () => ({ available: true });
    assert.equal(await manager.setVoiceAgentActivationMode("push"), true);
    assert.deepEqual(gnomeCalls, [["register", "<Alt>v", "voiceAgent", true]]);

    assert.equal(await manager.setVoiceAgentActivationMode("tap"), true);
    assert.deepEqual(gnomeCalls.at(-1), ["register", "<Alt>v", "voiceAgent", false]);

    manager.voiceAgentActivationMode = "push";
    assert.equal((await manager.registerSlot("voiceAgent", "Alt+B", () => {})).success, true);
    assert.deepEqual(gnomeCalls.at(-1), ["register", "<Alt>b", "voiceAgent", true]);
  });
});

test("KDE re-registers voiceAgent slot with push flag and forwards globalShortcutReleased", async () => {
  await withPlatform("linux", async () => {
    const kdeCalls = [];
    const manager = new HotkeyManager();
    manager.isInitialized = true;
    manager.useKDE = true;
    manager.kdeManager = {
      unregisterKeybinding: async (slot) => {
        kdeCalls.push(["unregister", slot]);
        return true;
      },
      registerKeybinding: async (hotkey, slot, _cb, isPtt) => {
        kdeCalls.push(["register", hotkey, slot, isPtt]);
        return true;
      },
    };
    const cb = () => {};
    manager.slots.set("voiceAgent", { hotkeys: ["Alt+V"], accelerators: [], callback: cb });

    assert.equal(await manager.setVoiceAgentActivationMode("push"), true);
    assert.deepEqual(
      kdeCalls,
      [],
      "KDE does not tear down KGlobalAccel when toggling activation mode"
    );

    // KDEShortcutManager emits up events for voiceAgent
    const kde = new KDEShortcutManager();
    const phases = [];
    const listeners = {};
    kde.bus = {
      getService: () => ({
        getInterface: (_path, _iface, done) =>
          done(null, {
            on: (event, fn) => {
              listeners[event] = fn;
            },
          }),
      }),
    };
    kde.callbacks.set("voiceAgent", (_key, phase) => phases.push(phase));
    kde.registeredSlots.add("voiceAgent");
    await kde._listenForComponent();
    listeners.globalShortcutPressed("openwhispr", "voiceAgent", 0);
    listeners.globalShortcutReleased("openwhispr", "voiceAgent");
    assert.deepEqual(phases, ["down", "up"]);
  });
});

test("Hyprland and LinuxDbusService support VoiceAgentPttDown and VoiceAgentPttUp", async () => {
  await withPlatform("linux", async () => {
    const hyprCalls = [];
    const manager = new HotkeyManager();
    manager.isInitialized = true;
    manager.useHyprland = true;
    manager.hyprlandManager = {
      registerSlotKeybinding: async (hotkey, slot, _cb, isPtt) => {
        hyprCalls.push([hotkey, slot, isPtt]);
        return true;
      },
    };
    manager.slots.set("voiceAgent", { hotkeys: ["Alt+V"], accelerators: [], callback: () => {} });

    assert.equal(await manager.setVoiceAgentActivationMode("push"), true);
    assert.deepEqual(hyprCalls, [["Alt+V", "voiceAgent", true]]);
    assert.equal(await manager.setVoiceAgentActivationMode("tap"), true);
    assert.deepEqual(hyprCalls, [
      ["Alt+V", "voiceAgent", true],
      ["Alt+V", "voiceAgent", false],
    ]);

    // Verify LinuxDbusService exports VoiceAgentPttDown/Up when connecting
    let exportedMethods = null;
    const fakeDbus = {
      sessionBus: () => ({
        connection: { on: () => {}, end: () => {} },
        requestName: (_name, _flags, cb) => cb(null, 1),
        exportInterface: (methods) => {
          exportedMethods = methods;
        },
      }),
    };
    const dbusNativePath = require.resolve("@homebridge/dbus-native");
    const origDbusNative = require.cache[dbusNativePath];
    require.cache[dbusNativePath] = {
      id: dbusNativePath,
      filename: dbusNativePath,
      loaded: true,
      exports: fakeDbus,
    };
    try {
      const service = new LinuxDbusService();
      const events = [];
      service.setSlotCallback("voiceAgent", (_key, phase) => events.push(phase));
      assert.equal(await service.start(), true);
      exportedMethods.VoiceAgentPttDown();
      exportedMethods.VoiceAgentPttUp();
      assert.deepEqual(events, ["down", "up"]);

      // A toggle is named, so it toggles whatever the activation mode
      exportedMethods.ToggleVoiceAgent();
      assert.deepEqual(events, ["down", "up", "toggle"]);

      // Where no desktop backend set a callback (KDE, no backend), main's default takes all three
      service.clearSlotCallback("voiceAgent");
      const defaults = [];
      service.setDefaultSlotCallback("voiceAgent", (_key, phase) => defaults.push(phase));
      exportedMethods.VoiceAgentPttDown();
      exportedMethods.VoiceAgentPttUp();
      exportedMethods.ToggleVoiceAgent();
      assert.deepEqual(defaults, ["down", "up", "toggle"]);
      service.close();
    } finally {
      if (origDbusNative) require.cache[dbusNativePath] = origDbusNative;
      else delete require.cache[dbusNativePath];
    }
  });
});

test("COSMIC delegates voiceAgent Hold to Linux key listener and restores Tap", async () => {
  await withPlatform("linux", async () => {
    const cosmicCalls = [];
    const manager = new HotkeyManager();
    manager.isInitialized = true;
    manager.useCosmic = true;
    manager.nativeListenerProbe = () => ({ available: true });
    manager.cosmicManager = {
      unregisterKeybinding: async (slot) => {
        cosmicCalls.push(["unregister", slot]);
        return true;
      },
      registerKeybinding: async (hotkey, slot) => {
        cosmicCalls.push(["register", hotkey, slot]);
        return true;
      },
    };
    manager.slots.set("voiceAgent", { hotkeys: ["Alt+V"], accelerators: [], callback: () => {} });

    assert.equal(await manager.setVoiceAgentActivationMode("push"), true);
    assert.deepEqual(cosmicCalls, [["unregister", "voiceAgent"]]);
    assert.equal(await manager.setVoiceAgentActivationMode("tap"), true);
    assert.deepEqual(cosmicCalls, [
      ["unregister", "voiceAgent"],
      ["register", "Alt+V", "voiceAgent"],
    ]);
  });
});

test("EnvironmentManager defaults VOICE_AGENT_ACTIVATION_MODE to tap and persists push", async (t) => {
  const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-va-mode-"));
  const originalResourcesPath = process.resourcesPath;
  const hadEnv = Object.hasOwn(process.env, "VOICE_AGENT_ACTIVATION_MODE");
  const prevEnv = process.env.VOICE_AGENT_ACTIVATION_MODE;
  delete process.env.VOICE_AGENT_ACTIVATION_MODE;
  process.resourcesPath = userDataDirectory;

  const envPath = require.resolve("../../src/helpers/environment");
  const originalEnvModule = require.cache[envPath];
  const dotenvPath = require.resolve("dotenv");
  const originalDotenv = require.cache[dotenvPath];
  delete require.cache[envPath];
  require.cache[dotenvPath] = {
    id: dotenvPath,
    filename: dotenvPath,
    loaded: true,
    exports: { config: () => ({ parsed: {} }) },
  };
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        app: {
          getPath: () => userDataDirectory,
          getAppPath: () => userDataDirectory,
          isReady: () => false,
        },
        safeStorage: { isEncryptionAvailable: () => false },
      };
    }
    if (request === "./secretCrypto") return { isAvailable: () => false };
    return originalLoad.call(this, request, parent, isMain);
  };

  t.after(() => {
    Module._load = originalLoad;
    if (originalEnvModule) require.cache[envPath] = originalEnvModule;
    else delete require.cache[envPath];
    if (originalDotenv) require.cache[dotenvPath] = originalDotenv;
    else delete require.cache[dotenvPath];
    if (hadEnv) process.env.VOICE_AGENT_ACTIVATION_MODE = prevEnv;
    else delete process.env.VOICE_AGENT_ACTIVATION_MODE;
    process.resourcesPath = originalResourcesPath;
    fs.rmSync(userDataDirectory, { recursive: true, force: true });
  });

  const EnvironmentManager = require(envPath);
  const envManager = new EnvironmentManager();
  assert.equal(envManager.getVoiceAgentActivationMode(), "tap");
  envManager.saveVoiceAgentActivationMode("push");
  assert.equal(envManager.getVoiceAgentActivationMode(), "push");
  await envManager.saveAllKeysToEnvFile();
  const persisted = fs.readFileSync(path.join(userDataDirectory, ".env"), "utf8");
  assert.match(persisted, /^VOICE_AGENT_ACTIVATION_MODE=push$/m);
});

test("setVoiceAgentActivationMode ignores dictation nativeRegistrationPending and GNOME/COSMIC reject Tap-incompatible Hold keys", async () => {
  await withPlatform("linux", async () => {
    const gnomeCalls = [];
    const manager = new HotkeyManager();
    manager.isInitialized = true;
    manager.useGnome = true;
    manager.nativeRegistrationPending = true;
    manager.nativeListenerProbe = () => ({ available: true });
    manager.gnomeManager = {
      supportsPushToTalk: () => true,
      unregisterKeybinding: async (slot) => {
        gnomeCalls.push(["unregister", slot]);
        return true;
      },
      setVoiceAgentCallback: () => {},
      registerKeybinding: async (shortcut, slot) => {
        gnomeCalls.push(["register", shortcut, slot]);
        return GnomeShortcutManager.isValidShortcut(shortcut);
      },
    };
    manager.voiceAgentActivationMode = "push";
    manager.slots.set("voiceAgent", { hotkeys: ["Alt+V"], accelerators: [], callback: () => {} });

    // Even while dictation's nativeRegistrationPending is true, switching voiceAgent to Tap must register on GNOME
    assert.equal(await manager.setVoiceAgentActivationMode("tap"), true);
    assert.deepEqual(gnomeCalls, [["register", "<Alt>v", "voiceAgent"]]);

    // Modifier-only keys cannot enter Hold on GNOME (would trap the user on Tap fallback)
    assert.equal(manager.supportsPushToTalk("Control+Super", "voiceAgent"), false);
    assert.ok(manager.getHoldFailure("Control+Super", "voiceAgent"));

    // Secondary unrecognized keys are ignored on GNOME because GNOME only binds the primary key
    assert.equal(manager.getHoldFailure("Alt+V,Control+Super", "voiceAgent"), null);

    // GNOME registerSlot in Hold rejects shortcuts GNOME cannot represent in Tap
    manager.voiceAgentActivationMode = "push";
    const badReg = await manager.registerSlot("voiceAgent", "Control+Super", () => {});
    assert.equal(badReg.success, false);
  });

  await withPlatform("darwin", async () => {
    const manager = new HotkeyManager();
    assert.ok(
      manager.getHoldFailure("Control+Space,F8", "voiceAgent"),
      "macOS multi-hotkey voiceAgent Hold rejects non-holdable secondary keys"
    );
    assert.equal(manager.getHoldFailure("Control+Space,RightOption", "voiceAgent"), null);
  });
});
