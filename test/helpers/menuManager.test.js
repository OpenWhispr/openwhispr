const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

function runWithPlatform(platform, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    fn();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

function loadMenuManager(translate = (key) => key) {
  const originalLoad = Module._load;
  const menuPath = require.resolve("../../src/helpers/menuManager");
  delete require.cache[menuPath];

  let appMenu = null;
  const builtTemplates = [];
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        Menu: {
          buildFromTemplate(template) {
            builtTemplates.push(template);
            return { template };
          },
          setApplicationMenu(menu) {
            appMenu = menu;
          },
        },
      };
    }
    if (request === "./i18nMain") {
      return { i18nMain: { t: translate } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const MenuManager = require(menuPath);
    return { MenuManager, getAppMenu: () => appMenu, builtTemplates };
  } finally {
    Module._load = originalLoad;
    delete require.cache[menuPath];
  }
}

test("setupControlPanelMenu binds both Shift+= and plain = for zoomIn across platforms", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    runWithPlatform(platform, () => {
      const { MenuManager, getAppMenu } = loadMenuManager();
      let windowMenu = null;
      const win = {
        setMenu(menu) {
          windowMenu = menu;
        },
      };

      MenuManager.setupControlPanelMenu(win, () => {});

      const activeMenu = platform === "darwin" ? getAppMenu() : windowMenu;
      assert.ok(activeMenu, `expected menu on ${platform}`);
      const viewSection = activeMenu.template.find((item) => item.label === "menu.view");
      assert.ok(viewSection, `expected View menu on ${platform}`);
      assert.deepEqual(
        viewSection.submenu.filter((item) => item.role && item.role.toLowerCase().includes("zoom")),
        [
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomIn", accelerator: "CommandOrControl+=", visible: false },
          { role: "zoomOut" },
        ]
      );
    });
  }
});

test("main and control panel menus use the Ukrainian dictionary on every platform", () => {
  const { i18nMain } = require("../../src/helpers/i18nMain");
  const translate = (key, opts) => i18nMain.t(key, { ...opts, lng: "uk" });
  for (const platform of ["darwin", "win32", "linux"]) {
    runWithPlatform(platform, () => {
      const { MenuManager, getAppMenu } = loadMenuManager(translate);
      MenuManager.setupMainMenu(() => {});
      if (platform === "darwin") {
        const mainMenu = getAppMenu();
        assert.ok(mainMenu, "expected main menu on darwin");
        const appSubmenuLabels = mainMenu.template[0].submenu
          .map((item) => item.label)
          .filter(Boolean);
        assert.ok(appSubmenuLabels.includes("Налаштування…"));
        assert.ok(appSubmenuLabels.includes("Вийти з LocalWhispr"));
      }

      let windowMenu = null;
      MenuManager.setupControlPanelMenu(
        {
          setMenu(menu) {
            windowMenu = menu;
          },
        },
        () => {}
      );
      const activeMenu = platform === "darwin" ? getAppMenu() : windowMenu;
      const labels = activeMenu.template.map((item) => item.label);
      assert.ok(
        labels.every((label) => typeof label === "string" && label.trim().length > 0),
        platform
      );
      assert.ok(labels.includes("Редагування"), platform);
      assert.ok(labels.includes("Вигляд"), platform);
      if (platform === "darwin") assert.ok(labels.includes("Вікно"));
      assert.ok(!labels.some((label) => ["Edit", "View", "Window"].includes(label)));
    });
  }
});

test("no menu offers help or feedback that reaches a third party", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    runWithPlatform(platform, () => {
      const { MenuManager, getAppMenu } = loadMenuManager();
      let windowMenu = null;
      MenuManager.setupMainMenu(() => {});
      MenuManager.setupControlPanelMenu(
        {
          setMenu(menu) {
            windowMenu = menu;
          },
        },
        () => {}
      );
      const menus = [getAppMenu(), windowMenu].filter(Boolean);
      const items = menus.flatMap((menu) =>
        menu.template.flatMap((item) => [item, ...(item.submenu ?? [])])
      );
      const labels = items.map((item) => item.label).filter(Boolean);
      for (const key of ["menu.help", "menu.sendFeedback", "menu.learnMore"]) {
        assert.ok(!labels.includes(key), `${platform}: ${key}`);
      }
    });
  }
});
