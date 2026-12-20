const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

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

test("setupControlPanelMenu binds both Shift+= and plain = for zoomIn", () => {
  const { MenuManager, getAppMenu } = loadMenuManager();

  MenuManager.setupControlPanelMenu(() => {});

  const activeMenu = getAppMenu();
  assert.ok(activeMenu, "expected an application menu");
  const viewSection = activeMenu.template.find((item) => item.label === "menu.view");
  assert.ok(viewSection, "expected a View menu");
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

test("main and control panel menus use the Ukrainian dictionary", () => {
  const { i18nMain } = require("../../src/helpers/i18nMain");
  const translate = (key, opts) => i18nMain.t(key, { ...opts, lng: "uk" });
  const { MenuManager, getAppMenu } = loadMenuManager(translate);
  MenuManager.setupMainMenu(() => {});
  const mainMenu = getAppMenu();
  assert.ok(mainMenu, "expected the main menu");
  const appSubmenuLabels = mainMenu.template[0].submenu.map((item) => item.label).filter(Boolean);
  assert.ok(appSubmenuLabels.includes("Налаштування…"));
  assert.ok(appSubmenuLabels.includes("Вийти з LocalWhispr"));

  MenuManager.setupControlPanelMenu(() => {});
  const labels = getAppMenu().template.map((item) => item.label);
  assert.ok(labels.every((label) => typeof label === "string" && label.trim().length > 0));
  assert.ok(labels.includes("Редагування"));
  assert.ok(labels.includes("Вигляд"));
  assert.ok(labels.includes("Вікно"));
  assert.ok(!labels.some((label) => ["Edit", "View", "Window"].includes(label)));
});

test("no menu offers help or feedback that reaches a third party", () => {
  const { MenuManager, getAppMenu } = loadMenuManager();
  MenuManager.setupMainMenu(() => {});
  const mainMenu = getAppMenu();
  MenuManager.setupControlPanelMenu(() => {});
  const menus = [mainMenu, getAppMenu()];
  const items = menus.flatMap((menu) =>
    menu.template.flatMap((item) => [item, ...(item.submenu ?? [])])
  );
  const labels = items.map((item) => item.label).filter(Boolean);
  for (const key of ["menu.help", "menu.sendFeedback", "menu.learnMore"]) {
    assert.ok(!labels.includes(key), key);
  }
});
