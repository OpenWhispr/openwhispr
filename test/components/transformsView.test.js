const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

const copy = require("../../src/locales/en/translation.json").transforms;
const OPENAI = {
  cleanupMode: "providers",
  cleanupCloudMode: "byok",
  cleanupProvider: "openai",
  cleanupModel: "gpt-6-luna",
};
const TRANSFORMS_TAB = { id: 1, tab: "transforms" };
const custom = (id) => ({
  id,
  name: `Mine ${id}`,
  instructions: "Rewrite",
  respectToneStyle: false,
});

// The Writing page's Transforms tab over the real settings store and the real Radix dialogs.
async function mount(t, { settings = {}, electronAPI = {} } = {}) {
  const { dom, render } = await mountAuditDom(t);
  Object.assign(dom.electronAPI, {
    updateTransformHotkey: async () => ({ success: true }),
    ...electronAPI,
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-transforms-view-",
    mockModules: {
      // The real auth client still uses the window a second after the page unmounts.
      "/useAuth": "export const useAuth = () => ({ isSignedIn: false, user: null });",
    },
  });
  const { default: DictionaryView } = await vite.ssrLoadModule("/components/DictionaryView.tsx");
  // The tab loads its page on demand; loaded here, it renders at once.
  await vite.ssrLoadModule("/components/TransformsView.tsx");
  const { ToastContext } = await vite.ssrLoadModule("/components/ui/useToast.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  useSettingsStore.setState({
    useCleanupModel: false,
    transformHotkeys: {},
    ...OPENAI,
    ...settings,
  });

  const toasts = [];
  let opened = 0;
  await render(
    React.createElement(
      ToastContext.Provider,
      { value: { toast: (entry) => toasts.push(entry.title), dismiss() {}, toastCount: 0 } },
      React.createElement(DictionaryView, {
        requestedTab: TRANSFORMS_TAB,
        onUpgrade() {},
        onOpenCleanupSettings: () => (opened += 1),
      })
    )
  );
  await React.act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

  const { document } = dom;
  const all = (selector) => [...document.querySelectorAll(selector)];
  const button = (label, scope = document) =>
    [...scope.querySelectorAll("button")].find(
      (element) =>
        element.textContent.trim() === label || element.getAttribute("aria-label") === label
    );
  const act = (fn) =>
    React.act(async () => {
      fn();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  return {
    button,
    toasts,
    store: useSettingsStore,
    opened: () => opened,
    text: () => document.body.textContent,
    dialog: () => document.querySelector('[role="dialog"]'),
    chips: () => all('[role="dialog"] button[aria-pressed]'),
    commands: () => all('[dir="ltr"] span').map((element) => element.textContent),
    click: (label, scope) => act(() => button(label, scope).click()),
    set: (next) => act(() => useSettingsStore.setState(next)),
    // React loads before this DOM exists, so it never hears its native input events.
    type: (id, value) =>
      act(() => {
        const field = document.getElementById(id);
        const props = field[Object.keys(field).find((key) => key.startsWith("__reactProps$"))];
        props.onChange({ target: { value } });
      }),
  };
}

test("every New transform click opens an empty editor", async (t) => {
  const h = await mount(t);
  for (let clicks = 1; clicks <= 6; clicks++) {
    await h.click(copy.newTransform);
    assert.ok(h.dialog(), `click ${clicks} opens the editor`);
    await h.click("Cancel", h.dialog());
    assert.equal(h.dialog(), null);
  }
});

test("a template fills an untouched editor and never replaces typed text", async (t) => {
  const h = await mount(t, { settings: { customTransforms: [] } });
  await h.click(copy.newTransform);
  await h.click(copy.presets.concise.name, h.dialog());
  assert.deepEqual(
    h.chips().map((chip) => chip.getAttribute("aria-pressed")),
    ["false", "false", "true", "false"]
  );
  await h.type("transform-instructions", "Translate to Spanish");
  assert.ok(h.chips().every((chip) => chip.disabled));
  await h.type("transform-name", "Spanish");
  await h.click("Create", h.dialog());
  assert.equal(h.dialog(), null);
  const [created] = h.store.getState().customTransforms;
  assert.equal(created.name, "Spanish");
  assert.equal(created.instructions, "Translate to Spanish");
  assert.equal(created.presetId, undefined);
  assert.deepEqual(h.toasts, ["Created transform “Spanish”"]);
});

test("changing only a starter's tone keeps its translated name and description", async (t) => {
  const h = await mount(t);
  await h.click("Edit Polish");
  await h.click(copy.editor.respectToneStyle, h.dialog());
  await h.click("Save", h.dialog());
  const polish = h.store.getState().customTransforms.find(({ id }) => id === "polish");
  assert.equal(polish.presetId, "polish");
  assert.equal(polish.respectToneStyle, false);
});

test("deleting a transform removes its card and its shortcut", async (t) => {
  const h = await mount(t, { settings: { transformHotkeys: { polish: "Control+Alt+P" } } });
  await h.click("Delete Polish");
  await h.click("Delete", h.dialog());
  assert.equal(
    h.store.getState().customTransforms.some(({ id }) => id === "polish"),
    false
  );
  assert.deepEqual(h.store.getState().transformHotkeys, {});
  assert.deepEqual(h.toasts, ["Deleted transform “Polish”"]);
});

test("a shortcut with no usable model says why, and Settings opens only where it helps", async (t) => {
  const h = await mount(t, { settings: { cleanupModel: "" } });
  assert.equal(h.button(copy.configureModel), undefined, "nothing runs without a shortcut");
  assert.equal(h.button(copy.openModelSettings), undefined, "Settings shows no model either");

  await h.set({ transformHotkeys: { polish: "Control+Alt+P" } });
  assert.ok(h.text().includes(copy.errors.noModel));
  await h.click(copy.configureModel);
  await h.click(copy.openModelSettings);
  assert.equal(h.opened(), 2);

  await h.set({ cleanupMode: "local", cleanupModel: "s1-mini-q4_k_m" });
  assert.ok(h.text().includes(copy.errors.cleanupOnlyModel));
  await h.set(OPENAI);
  assert.equal(h.button(copy.configureModel), undefined);
});

test("at the limit the page says why nothing can be added", async (t) => {
  const limit = copy.limitReached.replace("{{max}}", "50");
  const customTransforms = Array.from({ length: 50 }, (_, index) => custom(`custom_${index}`));
  const h = await mount(t, { settings: { customTransforms } });
  assert.ok(h.text().includes(limit));
  assert.equal(h.text().includes(copy.newTransformDescription), false);
  await h.set({ customTransforms: customTransforms.slice(1) });
  assert.equal(h.text().includes(limit), false);
  assert.ok(h.text().includes(copy.newTransformDescription));
});

test("a compositor OpenWhispr can't bind in gets each transform's own command", async (t) => {
  const h = await mount(t, {
    settings: { customTransforms: [custom("custom_1"), custom("custom_2")] },
    electronAPI: {
      getPlatform: () => "linux",
      getHotkeyModeInfo: async () => ({ waylandXWaylandOnly: true, supportsPushToTalk: true }),
    },
  });
  const commands = h.commands();
  assert.ok(commands.some((command) => command.endsWith("RunTransform string:custom_1")));
  assert.ok(commands.some((command) => command.endsWith("RunTransform string:custom_2")));
  assert.equal(h.text().includes("--toggle-dictation"), false);
  assert.ok(h.button("Copy the command for Mine custom_1"));
});

test("Wayland XWayland-only shows model warning and settings link even with cleanup off and no in-app shortcut", async (t) => {
  const h = await mount(t, {
    settings: { cleanupModel: "", useCleanupModel: false, transformHotkeys: {} },
    electronAPI: {
      getPlatform: () => "linux",
      getHotkeyModeInfo: async () => ({ waylandXWaylandOnly: true, supportsPushToTalk: true }),
    },
  });
  assert.ok(h.text().includes(copy.errors.noModel));
  assert.ok(h.button(copy.configureModel));
  assert.ok(h.button(copy.openModelSettings));
});

test("renaming a starter transform keeps its localized description when instructions are unchanged", async (t) => {
  const h = await mount(t);
  await h.click("Edit Polish");
  await h.type("transform-name", "Email Polish");
  await h.click("Save", h.dialog());
  assert.ok(h.text().includes("Email Polish"));
  assert.ok(h.text().includes(copy.presets.polish.description));
});

test("failing to delete a transform shows delete-specific error copy instead of registration copy", async (t) => {
  const h = await mount(t, {
    settings: { transformHotkeys: { polish: "Control+Alt+P" } },
    electronAPI: { updateTransformHotkey: async () => ({ success: false }) },
  });
  await h.click("Delete Polish");
  await h.click("Delete", h.dialog());
  assert.ok(h.text().includes(copy.errors.removeShortcutTitle));
  assert.ok(h.text().includes(copy.errors.deleteFailed));
});
