const test = require("node:test");
const assert = require("node:assert/strict");

require.cache[require.resolve("electron")] = {
  exports: {
    globalShortcut: { unregisterAll() {} },
    BrowserWindow: class {},
  },
};

const HotkeyManager = require("../../src/helpers/hotkeyManager");
const { i18nMain, changeLanguage } = require("../../src/helpers/i18nMain");

function mockManager(backend) {
  const manager = Object.create(HotkeyManager.prototype);
  Object.assign(manager, {
    activationMode: "tap",
    _findSlotConflict: () => null,
    notifyActiveHotkey: () => {},
    saveHotkeyToRenderer: async () => true,
    setupShortcuts: () => ({ success: true }),
    registerGnomeDictationHotkey: async () => true,
    useGnome: backend === "GNOME",
    useHyprland: backend === "Hyprland",
    useCosmic: backend === "COSMIC",
    useKDE: backend === "KDE D-Bus",
    gnomeManager: {},
    hyprlandManager: { updateKeybinding: async () => true },
    cosmicManager: { registerKeybinding: async () => true },
    kdeManager: {
      unregisterKeybinding: async () => true,
      registerKeybinding: async () => true,
    },
  });
  return manager;
}

test("hotkey updates use the current UI language for all shortcut backends", async () => {
  const previous = i18nMain.language;
  try {
    for (const language of ["uk", "en"]) {
      changeLanguage(language);
      for (const backend of [null, "GNOME", "Hyprland", "COSMIC", "KDE D-Bus"]) {
        const manager = mockManager(backend);
        const result = await manager.updateHotkey("F8", () => {});
        const prefix = language === "uk" ? "Гарячу клавішу змінено на F8" : "Hotkey updated to: F8";
        const via = language === "uk" ? "через" : "via";
        assert.deepEqual(result, {
          success: true,
          message: backend ? `${prefix} (${via} ${backend})` : prefix,
        });
      }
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
