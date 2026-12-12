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

function loadMenuManager() {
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
      return { i18nMain: { t: (key) => key } };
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
      const viewSection = activeMenu.template.find((item) => item.label === "View");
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
