const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");

// Mounts the dialog with the real Radix dialog in happy-dom; labels render as their keys.

const DOM_GLOBALS = [
  "document",
  "navigator",
  "localStorage",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "MutationObserver",
  "getComputedStyle",
  "KeyboardEvent",
  "MouseEvent",
  "PointerEvent",
  "FocusEvent",
  "Event",
  "CustomEvent",
  "ResizeObserver",
  "DOMRect",
];

const INSTALLED = [
  { name: "Slack", appId: "slack.exe" },
  { name: "Slack Helper", appId: "slack-helper.exe" },
  { name: "zoom.us", appId: "us.zoom.xos" },
];
const D = "toneStyle.rules.dialog";

let AppRuleDialog;
let createRoot;
let happyWindow;
let useSettingsStore;

test.before(async (t) => {
  const { Window } = await import("happy-dom");
  happyWindow = new Window({ url: "http://localhost/" });
  happyWindow.electronAPI = {
    listDictationTargetApps: async () => ({ installedApps: INSTALLED }),
  };
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", happyWindow);
  for (const name of DOM_GLOBALS) define(name, happyWindow[name]);
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame"]) {
    define(name, happyWindow[name].bind(happyWindow));
  }
  define("IS_REACT_ACT_ENVIRONMENT", true);
  ({ createRoot } = require("react-dom/client"));
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-app-rule-dialog-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export const useTranslation = () => ({ t, i18n: { language: "en" } });
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  ({ useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts"));
  ({ default: AppRuleDialog } = await vite.ssrLoadModule(
    "/components/toneStyle/AppRuleDialog.tsx"
  ));
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

const doc = () => happyWindow.document;
const bodyText = () => doc().body.textContent;
const input = () => doc().querySelector('input[role="combobox"]');
const options = () =>
  [...doc().querySelectorAll('[role="option"]')].map((el) => el.textContent.trim());
const button = (label) =>
  [...doc().querySelectorAll("button")].find((el) => el.textContent === label);
const act = (fn) => React.act(async () => fn());
const click = (element) => {
  assert.ok(element, "the control exists");
  return act(() => element.dispatchEvent(new happyWindow.MouseEvent("click", { bubbles: true })));
};
const type = (element, value) =>
  act(() => {
    const { prototype } =
      element.tagName === "TEXTAREA"
        ? happyWindow.HTMLTextAreaElement
        : happyWindow.HTMLInputElement;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
    element.dispatchEvent(new happyWindow.Event("input", { bubbles: true }));
  });
const press = (element, key, init = {}) =>
  act(() =>
    element.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })
    )
  );

async function mount(t, props = {}) {
  const calls = { saved: [], open: [], edited: [] };
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  await act(() =>
    root.render(
      React.createElement(AppRuleDialog, {
        open: true,
        onOpenChange: (open) => calls.open.push(open),
        rule: null,
        existingRules: [],
        useCleanupModel: true,
        localCleanup: false,
        onSave: (rule) => calls.saved.push(rule),
        onEditExisting: (rule) => calls.edited.push(rule),
        ...props,
      })
    )
  );
  return calls;
}

test("Escape closes the open list first, then the dialog", async (t) => {
  const calls = await mount(t);
  await type(input(), "slack");
  assert.ok(options().length > 0);
  await press(input(), "Escape");
  assert.deepEqual(options(), []);
  assert.deepEqual(calls.open, [], "the draft is still open");
  await press(input(), "Escape");
  assert.deepEqual(calls.open, [false]);
});

test("Enter picks the best match, and never while an input method is composing", async (t) => {
  await mount(t);
  await type(input(), "slack.exe");
  assert.equal(options()[0], "Slack", "an .exe is an app, not a website");
  assert.ok(!options().some((label) => label.includes("matchWebsite")));
  await press(input(), "Enter", { isComposing: true });
  assert.ok(input(), "composing keeps the field");

  await type(input(), "zoom.us");
  assert.equal(options()[0], "zoom.us", "an installed app named like a website comes first");
  assert.ok(options()[1].includes("matchWebsite"), "the website is still offered");
  await press(input(), "Enter");
  assert.equal(input(), null);
  assert.ok(bodyText().includes("toneStyle.rules.kind.app"));
});

test("Save always says what it is waiting for", async (t) => {
  const calls = await mount(t);
  const save = () => button(`${D}.saveRule`);
  const waitsFor = (key) => {
    assert.equal(save().disabled, true);
    const hint = doc().getElementById(save().getAttribute("aria-describedby"));
    assert.equal(hint?.textContent, `${D}.${key}`);
  };
  waitsFor("targetNeededHint");
  await type(input(), "github.com");
  await press(input(), "Enter");
  waitsFor("customNeededHint");
  await click(
    [...doc().querySelectorAll("button")].find((b) => /styleModes.inherit/.test(b.textContent))
  );
  waitsFor("inheritNeedsOverrideHint");
  await click(
    [...doc().querySelectorAll("button")].find((b) => /styleModes.raw/.test(b.textContent))
  );
  assert.equal(save().disabled, false);
  assert.equal(save().getAttribute("aria-describedby"), null);
  await click(save());
  assert.deepEqual(
    calls.saved.map(({ match, style, overrides }) => ({ match, style, overrides })),
    [
      {
        match: { kind: "site", urlHost: "github.com" },
        style: { mode: "raw" },
        overrides: undefined,
      },
    ]
  );
});

test("opening the rule that already covers a target asks before dropping a draft", async (t) => {
  const existing = {
    id: "r-gh",
    enabled: true,
    name: "github.com",
    match: { kind: "site", urlHost: "github.com" },
    style: { mode: "raw" },
  };
  const calls = await mount(t, { existingRules: [existing] });
  await type(doc().querySelector("textarea"), "Short and direct.");
  await type(input(), "github.com");
  await press(input(), "Enter");
  await click(button("toneStyle.rules.edit"));
  assert.deepEqual(calls.edited, []);
  await click(button(`${D}.keepEditing`));
  assert.equal(doc().querySelector("textarea").value, "Short and direct.");

  await click(button("toneStyle.rules.edit"));
  await click(button(`${D}.discard`));
  assert.deepEqual(calls.edited, [existing]);
});

test("a translating rule says where the translation runs, or that it can't", async (t) => {
  const rule = {
    id: "r-mail",
    enabled: true,
    name: "Mail",
    match: { kind: "app", appName: "Mail" },
    style: { mode: "inherit" },
    overrides: { translationTarget: "es" },
  };
  useSettingsStore.setState({ translationMode: "local", translationModel: "" });
  await mount(t, { rule });
  assert.ok(bodyText().includes("toneStyle.rules.overrides.translationUnavailable"));

  useSettingsStore.setState({ translationMode: "local", translationModel: "qwen3-4b-q4_k_m" });
  await mount(t, { rule });
  assert.ok(bodyText().includes("toneStyle.rules.overrides.translationRunsOn"));
});

test("only a custom style says a local cleanup model may ignore it", async (t) => {
  const notice = "toneStyle.rules.customStyleLimited";
  const pick = (mode) =>
    click(
      [...doc().querySelectorAll("button")].find((b) =>
        b.textContent.includes(`toneStyle.rules.styleModes.${mode}`)
      )
    );
  await mount(t, { localCleanup: true });
  await pick("custom");
  assert.ok(bodyText().includes(notice));
  await pick("raw");
  assert.equal(bodyText().includes(notice), false);
});

test("a custom style over the limit is kept whole and blocks Save until it fits", async (t) => {
  const calls = await mount(t);
  await type(input(), "github.com");
  await press(input(), "Enter");
  const textarea = () => doc().querySelector("textarea");
  const save = () => button(`${D}.saveRule`);
  const counter = (length) =>
    [...doc().querySelectorAll("span")].find((el) => el.textContent === `${length}/500`);

  // happy-dom never cuts a scripted value, so check the attribute that cuts a real paste.
  assert.equal(textarea().hasAttribute("maxlength"), false);
  await type(textarea(), "a".repeat(620));
  assert.equal(textarea().value.length, 620);
  assert.match(counter(620).className, /\btext-red\b/);
  assert.equal(textarea().getAttribute("aria-invalid"), "true");
  assert.equal(save().disabled, true);
  const hint = doc().getElementById(save().getAttribute("aria-describedby"));
  assert.equal(hint?.textContent, `${D}.customTooLongHint`);

  await type(textarea(), `${"a".repeat(500)}\n`);
  assert.doesNotMatch(counter(500).className, /\btext-red\b/, "the trimmed text is what counts");
  assert.equal(save().disabled, false);
  await click(save());
  assert.deepEqual(calls.saved[0].style, { mode: "custom", instruction: "a".repeat(500) });
});

test("an over-long custom draft doesn't block saving another style", async (t) => {
  const calls = await mount(t);
  await type(input(), "github.com");
  await press(input(), "Enter");
  await type(doc().querySelector("textarea"), "a".repeat(501));
  assert.equal(button(`${D}.saveRule`).disabled, true);
  await click(
    [...doc().querySelectorAll("button")].find((b) => /styleModes.raw/.test(b.textContent))
  );
  await click(button(`${D}.saveRule`));
  assert.deepEqual(calls.saved[0]?.style, { mode: "raw" });
});
