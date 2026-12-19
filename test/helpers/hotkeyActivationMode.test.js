const test = require("node:test");
const assert = require("node:assert/strict");

require.cache[require.resolve("electron")] = {
  exports: {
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
  },
};

const HotkeyManager = require("../../src/helpers/hotkeyManager");

// globalShortcut never reports a release and re-fires on autorepeat, so a lone
// regular key held down would toggle dictation on and off. Only keys a native
// listener watches, or chords whose modifier release ends the hold, can be held.
test("macOS can hold only keys it can see released", async () => {
  const manager = new HotkeyManager();

  assert.equal(manager.supportsPushToTalk("F8"), false);
  assert.equal(manager.supportsPushToTalk("PageDown"), false);
  assert.equal(manager.supportsPushToTalk("GLOBE"), true);
  assert.equal(manager.supportsPushToTalk("RightOption"), true);
  assert.equal(manager.supportsPushToTalk("Control+R"), true);
  assert.equal(manager.supportsPushToTalk("MouseButton4"), true);
});

test("a failed activation-mode registration preserves Tap and notifies the user", async () => {
  const manager = new HotkeyManager();
  const failures = [];
  manager.activationMode = "tap";
  manager.currentHotkey = "F8";
  manager.hotkeyCallback = () => undefined;
  manager.notifyHotkeyFailure = (hotkey, result) => failures.push({ hotkey, result });

  assert.equal(await manager.setActivationMode("push"), false);
  assert.equal(manager.activationMode, "tap");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].hotkey, "F8");
});

// Runs startup with `savedHotkey` in localStorage and records what the user is told.
async function startWithSavedHotkey(manager, savedHotkey) {
  const savedEnvHotkey = process.env.DICTATION_KEY;
  delete process.env.DICTATION_KEY;
  const told = { failures: [], fallbacks: [], active: [] };
  manager.notifyHotkeyFailure = (hotkey) => told.failures.push(hotkey);
  manager.notifyHotkeyFallback = (original, fallback) =>
    told.fallbacks.push({ original, fallback });
  manager.notifyActiveHotkey = (hotkey) => told.active.push(hotkey);
  manager._persistHotkeyToEnvFile = async () => undefined;
  try {
    const mainWindow = { webContents: { executeJavaScript: async () => savedHotkey } };
    await manager.loadSavedHotkeyOrDefault(mainWindow, () => undefined);
    return told;
  } finally {
    if (savedEnvHotkey === undefined) delete process.env.DICTATION_KEY;
    else process.env.DICTATION_KEY = savedEnvHotkey;
  }
}

test("startup reports a Globe fallback when a saved shortcut is unavailable", async () => {
  const { globalShortcut } = require("electron");
  const register = globalShortcut.register;
  globalShortcut.register = (accelerator) => accelerator === "F9";
  try {
    const manager = new HotkeyManager();

    const told = await startWithSavedHotkey(manager, "Alt+F7");
    assert.equal(manager.getCurrentHotkey(), "GLOBE");
    assert.deepEqual(told.active, ["GLOBE"]);
    assert.deepEqual(told.failures, []);
    assert.deepEqual(told.fallbacks, [{ original: "Alt+F7", fallback: "GLOBE" }]);
  } finally {
    globalShortcut.register = register;
  }
});

// Voice Assistant, Translation and Meeting restore after dictation; a saved
// hotkey that no longer registers must reach the user, not just the log.
test("restore failures reach the user for a failed slot and for each refused hotkey", () => {
  const manager = new HotkeyManager();
  const failures = [];
  manager.notifyHotkeyFailure = (hotkey, result) => failures.push({ hotkey, error: result.error });

  manager.notifyRestoreFailures("RightControl", { success: false, error: "refused" });
  manager.notifyRestoreFailures("F9,Control+Alt", {
    success: true,
    failures: [{ hotkey: "Control+Alt", error: "listener" }],
  });
  manager.notifyRestoreFailures("F10", { success: true });

  assert.deepEqual(failures, [
    { hotkey: "RightControl", error: "refused" },
    { hotkey: "Control+Alt", error: "listener" },
  ]);
});

// The Voice Assistant and Translation dialogs show main's error as written, so an
// exception's own text (English, technical) must never be it.
test("a registration that throws reports the translated failure, not the exception", async () => {
  const { globalShortcut } = require("electron");
  const register = globalShortcut.register;
  globalShortcut.register = () => {
    throw new Error("conversion failed: bad accelerator");
  };
  try {
    const manager = new HotkeyManager();
    const result = await manager.registerSlot("voiceAgent", "Alt+F7", () => undefined, {
      atomic: true,
    });

    assert.equal(result.success, false);
    assert.match(result.error, /^Could not register "Alt\+F7"/);
    assert.doesNotMatch(result.error, /conversion failed/);
  } finally {
    globalShortcut.register = register;
  }
});
