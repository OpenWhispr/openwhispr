const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const { i18nMain, changeLanguage } = require("../../src/helpers/i18nMain");

function loadHotkeyManager() {
  const originalLoad = Module._load;
  const managerPath = require.resolve("../../src/helpers/hotkeyManager");
  delete require.cache[managerPath];

  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        app: { isReady: () => false, isPackaged: false },
        globalShortcut: { unregisterAll() {} },
        BrowserWindow: class {},
      };
    }
    if (request === "./debugLogger") {
      return {
        log() {},
        info() {},
        warn() {},
        error() {},
        debug() {},
        isEnabled: () => false,
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(managerPath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[managerPath];
  }
}

const HotkeyManager = loadHotkeyManager();

function mockManager() {
  const manager = new HotkeyManager();
  Object.assign(manager, {
    activationMode: "tap",
    _findSlotConflict: () => null,
    notifyActiveHotkey: () => {},
    saveHotkeyToRenderer: async () => true,
    setupShortcuts: () => ({ success: true }),
  });
  return manager;
}

test("hotkey updates use the current UI language", async () => {
  const previous = i18nMain.language;
  try {
    for (const language of ["uk", "en"]) {
      changeLanguage(language);
      const manager = mockManager();
      const result = await manager.updateHotkey("F8", () => {});
      const prefix = language === "uk" ? "Гарячу клавішу змінено на F8" : "Hotkey updated to: F8";
      assert.deepEqual(result, {
        success: true,
        message: prefix,
      });
    }
  } finally {
    changeLanguage(previous);
  }
});

test("unexpected hotkey update failures retain the diagnostic in Ukrainian", async () => {
  const previous = i18nMain.language;
  try {
    changeLanguage("uk");
    const manager = mockManager(null);
    manager.setupShortcuts = () => {
      throw new Error("test diagnostic");
    };
    assert.deepEqual(await manager.updateHotkey("F8", () => {}), {
      success: false,
      message: "Не вдалося змінити гарячу клавішу: test diagnostic",
    });
  } finally {
    changeLanguage(previous);
  }
});
