const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const LinuxDbusService = require("../../src/helpers/linuxDbusService");

test("LinuxDbusService builds parameterized RunTransform commands for GNOME/Hyprland and COSMIC", () => {
  assert.equal(
    LinuxDbusService.buildToggleCommand("transform:polish"),
    "dbus-send --session --type=method_call --dest=com.openwhispr.App /com/openwhispr/App com.openwhispr.App.RunTransform string:polish"
  );
  assert.equal(
    LinuxDbusService.buildToggleCommand("transform:custom_1"),
    "dbus-send --session --type=method_call --dest=com.openwhispr.App /com/openwhispr/App com.openwhispr.App.RunTransform string:custom_1"
  );
  const cosmicCmd = LinuxDbusService.buildCosmicToggleCommand("transform:prompt-engineer");
  assert.match(cosmicCmd, /RunTransform string:prompt-engineer/);
  assert.match(cosmicCmd, /busctl --user --expect-reply=no call .* RunTransform s prompt-engineer/);
});

test("LinuxDbusService accepts dynamic transform slot callbacks", () => {
  const service = new LinuxDbusService();
  let called = 0;
  service.setSlotCallback("transform:custom_1", () => {
    called += 1;
  });
  assert.equal(typeof service.callbacks["transform:custom_1"], "function");
  service.callbacks["transform:custom_1"]();
  assert.equal(called, 1);

  service.setSlotCallback("transform:../bad", () => {});
  assert.equal(service.callbacks["transform:../bad"], undefined);

  service.clearSlotCallback("transform:custom_1");
  assert.equal("transform:custom_1" in service.callbacks, false);
});

test("HotkeyManager forceBackendCleanup unregisters stranded GNOME/COSMIC slots and tryNativeFallbacks skips transform-owned keys", async () => {
  const HotkeyManager = require("../../src/helpers/hotkeyManager");
  const manager = new HotkeyManager();
  const unbound = [];
  manager.useGnome = true;
  manager.gnomeManager = {
    unregisterKeybinding: async (slotName) => {
      unbound.push(slotName);
      return true;
    },
    slotCallbacks: new Map([["transform:custom_stale", () => {}]]),
  };

  await manager.unregisterSlot("transform:custom_stale", { forceBackendCleanup: true });
  assert.deepEqual(unbound, ["transform:custom_stale"]);
  assert.equal(manager.slots.has("transform:custom_stale"), false);
  assert.equal(manager.gnomeManager.slotCallbacks.has("transform:custom_stale"), false);

  // tryNativeFallbacks must skip F8 when a transform slot already holds it.
  manager.useGnome = false;
  manager.gnomeManager = null;
  manager.slots.set("transform:polish", {
    hotkeys: ["F8"],
    accelerators: ["F8"],
    callback: () => {},
  });
  manager._persistHotkeyToEnvFile = async () => {};
  manager.notifyActiveHotkey = () => {};
  manager.notifyHotkeyFallback = () => {};

  const attempted = [];
  const ok = await manager.tryNativeFallbacks("Control+Super", "KDE", async (fallback) => {
    attempted.push(fallback);
    return true;
  });
  assert.equal(ok, true);
  assert.deepEqual(attempted, ["F9"]);
});

test("EnvironmentManager base64-encodes TRANSFORM_HOTKEYS in .env and round-trips special characters", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-transform-env-"));
  const envModulePath = require.resolve("../../src/helpers/environment");
  const originalLoad = Module._load;
  const originalTransformHotkeys = process.env.TRANSFORM_HOTKEYS;
  const originalResourcesPath = process.resourcesPath;
  process.resourcesPath = tmpDir;

  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        app: {
          getPath: () => tmpDir,
          isPackaged: false,
        },
        safeStorage: { isEncryptionAvailable: () => false },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete process.env.TRANSFORM_HOTKEYS;
    delete require.cache[envModulePath];
    const EnvironmentManager = require(envModulePath);
    const manager = new EnvironmentManager();

    manager.saveTransformHotkeys({
      polish: "Control+Shift+#",
      custom_1: "CommandOrControl+Alt+P",
    });
    await manager.saveAllKeysToEnvFile();

    const envFileText = fs.readFileSync(path.join(tmpDir, ".env"), "utf8");
    const line = envFileText.split("\n").find((entry) => entry.startsWith("TRANSFORM_HOTKEYS="));
    assert.ok(line, "TRANSFORM_HOTKEYS should be written to .env");
    assert.match(line, /^TRANSFORM_HOTKEYS=base64:/);

    // Simulate fresh startup loading from the .env file written above.
    delete process.env.TRANSFORM_HOTKEYS;
    require("dotenv").config({ path: path.join(tmpDir, ".env") });

    assert.deepEqual(manager.getTransformHotkeys(), {
      polish: "Control+Shift+#",
      custom_1: "CommandOrControl+Alt+P",
    });
  } finally {
    Module._load = originalLoad;
    delete require.cache[envModulePath];
    if (originalTransformHotkeys === undefined) {
      delete process.env.TRANSFORM_HOTKEYS;
    } else {
      process.env.TRANSFORM_HOTKEYS = originalTransformHotkeys;
    }
    if (originalResourcesPath === undefined) {
      delete process.resourcesPath;
    } else {
      process.resourcesPath = originalResourcesPath;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
