const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

function textOf(node) {
  if (node.nodeType === 3) return node.nodeValue;
  return [...(node.childNodes ?? [])].map(textOf).join("");
}

const trimmedText = (node) => textOf(node).trim();

function findAll(node, predicate) {
  const matches = predicate(node) ? [node] : [];
  for (const child of node.childNodes ?? []) {
    matches.push(...findAll(child, predicate));
  }
  return matches;
}

const GLOBALS = [
  "__uiLanguageLocale",
  "__selectUiLanguageCalls",
  "__onSelectUiLanguage",
  "__menuContentProps",
  "__menuItemActions",
  "__platform",
];

async function loadSwitcherHarness(t) {
  const roots = [];
  t.after(async () => {
    for (const root of roots) await React.act(async () => root.unmount());
    for (const key of GLOBALS) delete globalThis[key];
  });
  installBrowserGlobals(t);
  globalThis.__uiLanguageLocale = "en";
  globalThis.__selectUiLanguageCalls = [];
  globalThis.__menuItemActions = new Map();
  globalThis.__platform = "darwin";

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-onboarding-language-switcher-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        export const initReactI18next = { type: "3rdParty", init() {} };
        export function useTranslation() {
          const lang = globalThis.__uiLanguageLocale;
          return {
            t: (key) => key,
            i18n: {
              language: lang,
              resolvedLanguage: lang,
              dir: (code) => ((code || lang) === "ar" ? "rtl" : "ltr"),
            },
          };
        }
      `,
      "/locales/uiLanguageRuntime": `
        export function selectUiLanguage(language) {
          globalThis.__selectUiLanguageCalls.push(language);
          globalThis.__onSelectUiLanguage?.(language);
          return Promise.resolve();
        }
      `,
      "/utils/platform": `
        export function getPlatform() {
          return globalThis.__platform;
        }
      `,
      "/hooks/useWindowControls": `
        export function useWindowControls() {
          return {
            isMaximized: false,
            minimize: () => {},
            toggleMaximize: () => {},
            close: () => {},
          };
        }
      `,
      "/ui/dropdown-menu": `
        import React from "react";
        export const DropdownMenu = ({ children }) => React.createElement(React.Fragment, null, children);
        export const DropdownMenuTrigger = ({ children }) => React.createElement(React.Fragment, null, children);
        export const DropdownMenuContent = ({
          children,
          align,
          sideOffset,
          collisionPadding,
          ...props
        }) => {
          globalThis.__menuContentProps = { align, sideOffset, collisionPadding, ...props };
          globalThis.__menuItemActions = new Map();
          return React.createElement("div", { role: "menu", ...props }, children);
        };
        export const DropdownMenuItem = ({ children, onSelect, textValue, ...props }) => {
          globalThis.__menuItemActions.set(textValue, onSelect);
          return React.createElement("div", { role: "menuitem", ...props }, children);
        };
      `,
    },
  });

  const { UI_LANGUAGE_OPTIONS, getUiLanguageOption } =
    await vite.ssrLoadModule("/locales/uiLanguages.ts");
  const { SUPPORTED_UI_LANGUAGES } = await vite.ssrLoadModule("/i18n.ts");
  const { OnboardingLanguageSwitcher } = await vite.ssrLoadModule(
    "/components/onboarding/OnboardingLanguageSwitcher.tsx"
  );
  const { default: OnboardingShell } = await vite.ssrLoadModule(
    "/components/onboarding/OnboardingShell.tsx"
  );

  const mount = async (element) => {
    const container = installHostDom(t);
    const root = createRoot(container);
    roots.push(root);
    await React.act(async () => root.render(element));
    return container;
  };

  return {
    mount,
    UI_LANGUAGE_OPTIONS,
    getUiLanguageOption,
    SUPPORTED_UI_LANGUAGES,
    OnboardingLanguageSwitcher,
    OnboardingShell,
  };
}

test("UI_LANGUAGE_OPTIONS stays in 1:1 parity with SUPPORTED_UI_LANGUAGES in expected order", async (t) => {
  const { UI_LANGUAGE_OPTIONS, getUiLanguageOption, SUPPORTED_UI_LANGUAGES } =
    await loadSwitcherHarness(t);

  const values = UI_LANGUAGE_OPTIONS.map((option) => option.value);
  assert.equal(values.length, SUPPORTED_UI_LANGUAGES.length);
  assert.deepEqual([...values].sort(), [...SUPPORTED_UI_LANGUAGES].sort());
  assert.deepEqual(values, [
    "en",
    "es",
    "zh-CN",
    "zh-TW",
    "fr",
    "de",
    "pt",
    "ja",
    "it",
    "ru",
    "uk",
    "ar",
  ]);
  assert.equal(getUiLanguageOption("uk").label, "Українська");
  assert.equal(getUiLanguageOption("ja").label, "日本語");
  assert.equal(getUiLanguageOption("unknown").value, "en");
});

test("lists all 12 native language names without flags and switches on selection", async (t) => {
  const { mount, UI_LANGUAGE_OPTIONS, OnboardingLanguageSwitcher } = await loadSwitcherHarness(t);
  const container = await mount(React.createElement(OnboardingLanguageSwitcher, { compact: true }));

  const trigger = findAll(container, (node) => node.tagName === "BUTTON")[0];
  assert.ok(trigger);
  assert.equal(trimmedText(trigger), "English");
  assert.equal(trigger.attributes["aria-label"], "settings.language.uiLabel, English");
  assert.equal(trigger.attributes.dir, "ltr");
  assert.equal(trigger.attributes["data-no-window-drag"], "");
  assert.match(trigger.attributes.class, /bg-black\/15/);

  const items = findAll(container, (node) => node.attributes?.role === "menuitem");
  assert.equal(items.length, UI_LANGUAGE_OPTIONS.length);
  assert.deepEqual(
    items.map((item) => trimmedText(item)),
    UI_LANGUAGE_OPTIONS.map((option) => option.label)
  );
  for (const option of UI_LANGUAGE_OPTIONS) {
    assert.doesNotMatch(textOf(container), new RegExp(option.flag));
  }

  const activeItems = items.filter((item) => item.attributes["aria-current"] === "true");
  assert.equal(activeItems.length, 1);
  assert.equal(trimmedText(activeItems[0]), "English");

  assert.equal(globalThis.__menuContentProps.align, "end");
  assert.equal(globalThis.__menuContentProps["data-no-window-drag"], "");

  const selected = new Promise((resolve) => {
    globalThis.__onSelectUiLanguage = resolve;
  });
  await React.act(async () => {
    globalThis.__menuItemActions.get("English")();
    globalThis.__menuItemActions.get("日本語")();
    await selected;
  });
  assert.deepEqual(globalThis.__selectUiLanguageCalls, ["ja"]);
});

test("anchors menu to physical right in RTL and uses onboarding tokens on expanded steps", async (t) => {
  const { mount, OnboardingLanguageSwitcher } = await loadSwitcherHarness(t);
  globalThis.__uiLanguageLocale = "ar";
  const container = await mount(
    React.createElement(OnboardingLanguageSwitcher, { compact: false })
  );

  const trigger = findAll(container, (node) => node.tagName === "BUTTON")[0];
  assert.equal(trimmedText(trigger), "العربية");
  assert.equal(trigger.attributes.dir, "rtl");
  assert.match(trigger.attributes.class, /--onboarding-control-border/);
  assert.equal(globalThis.__menuContentProps.align, "start");
});

test("OnboardingShell places switcher at physical top-right before Windows/Linux controls", async (t) => {
  const { mount, OnboardingShell } = await loadSwitcherHarness(t);

  globalThis.__platform = "darwin";
  const macContainer = await mount(
    React.createElement(
      OnboardingShell,
      { compact: true },
      React.createElement("div", null, "step")
    )
  );
  const macChrome = findAll(
    macContainer,
    (node) => node.tagName === "DIV" && node.attributes?.["data-no-window-drag"] === ""
  )[0];
  assert.ok(macChrome);
  assert.equal(macChrome.attributes.dir, "ltr");
  assert.match(macChrome.attributes.class, /\bright-3\b/);
  assert.match(macChrome.attributes.class, /\btop-3\b/);
  assert.equal(findAll(macChrome, (node) => node.tagName === "BUTTON").length, 1);

  globalThis.__platform = "win32";
  const winContainer = await mount(
    React.createElement(
      OnboardingShell,
      { compact: false },
      React.createElement("div", null, "step")
    )
  );
  const winChrome = findAll(
    winContainer,
    (node) => node.tagName === "DIV" && node.attributes?.["data-no-window-drag"] === ""
  )[0];
  const buttons = findAll(winChrome, (node) => node.tagName === "BUTTON");
  assert.equal(buttons.length, 4);
  assert.equal(trimmedText(buttons[0]), "English");
  assert.equal(buttons[1].attributes["aria-label"], "windowControls.minimize");
  assert.equal(buttons[2].attributes["aria-label"], "windowControls.maximize");
  assert.equal(buttons[3].attributes["aria-label"], "windowControls.close");
});
