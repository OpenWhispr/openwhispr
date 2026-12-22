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
const custom = (id) => ({
  id,
  name: `Mine ${id}`,
  instructions: "Rewrite",
  respectToneStyle: false,
});

// The Rewrites page over the real settings store and the real Radix dialogs.
async function mount(t, { settings = {}, electronAPI = {} } = {}) {
  const { dom, render } = await mountAuditDom(t);
  Object.assign(dom.electronAPI, {
    updateTransformHotkey: async () => ({ success: true }),
    ...electronAPI,
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-transforms-view-",
  });
  const { default: TransformsView } = await vite.ssrLoadModule("/components/TransformsView.tsx");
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
      React.createElement(TransformsView, {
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
    all,
    button,
    toasts,
    store: useSettingsStore,
    opened: () => opened,
    text: () => document.body.textContent,
    dialog: () => document.querySelector('[role="dialog"]'),
    value: (id) => document.getElementById(id).value,
    commands: () => all('[dir="ltr"] span').map((element) => element.textContent),
    click: (label, scope) => act(() => button(label, scope).click()),
    set: (next) => act(() => useSettingsStore.setState(next)),
    // React loads before this DOM exists, so it never hears its native input events.
    shortcutField: () => document.querySelector('[role="dialog"] [role="group"] [role="button"]'),
    shortcutLabels: () => all("kbd").map((element) => element.textContent),
    focus: (element) => act(() => element.focus()),
    // A browser reports the blur, and the field redraws, before the next control has focus.
    leaveFor: (id) =>
      act(() =>
        document.activeElement.dispatchEvent(
          new dom.FocusEvent("focusout", {
            bubbles: true,
            relatedTarget: document.getElementById(id),
          })
        )
      ),
    focused: () => document.activeElement.id,
    press: (key, code = key, modifiers = {}) =>
      act(() =>
        document.activeElement.dispatchEvent(
          new dom.KeyboardEvent("keydown", {
            key,
            code,
            bubbles: true,
            cancelable: true,
            ...modifiers,
          })
        )
      ),
    type: (id, value) =>
      act(() => {
        const field = document.getElementById(id);
        const props = field[Object.keys(field).find((key) => key.startsWith("__reactProps$"))];
        props.onChange({ target: { value } });
      }),
  };
}

test("every New rewrite click opens an empty editor", async (t) => {
  const h = await mount(t);
  for (let clicks = 1; clicks <= 6; clicks++) {
    await h.click(copy.newTransform);
    assert.ok(h.dialog(), `click ${clicks} opens the editor`);
    await h.click("Cancel", h.dialog());
    assert.equal(h.dialog(), null);
  }
});

test("the editor offers no templates, and text typed over the empty page's one is the user's", async (t) => {
  const h = await mount(t, { settings: { customTransforms: [] } });
  assert.equal(
    h.all("button").filter((el) => el.textContent.trim() === copy.newTransform).length,
    1,
    "empty state shows a single New rewrite CTA without a duplicate header button"
  );
  await h.click(copy.newTransform);
  assert.equal(h.button(copy.presets.concise.name, h.dialog()), undefined);
  await h.click("Cancel", h.dialog());
  await h.click(copy.presets.concise.name);
  assert.equal(h.value("transform-name"), copy.presets.concise.name);
  await h.type("transform-instructions", "Translate to Spanish");
  await h.type("transform-name", "Spanish");
  await h.click("Create", h.dialog());
  assert.equal(h.dialog(), null);
  const [created] = h.store.getState().customTransforms;
  assert.equal(created.name, "Spanish");
  assert.equal(created.instructions, "Translate to Spanish");
  assert.equal(created.presetId, undefined);
  assert.deepEqual(h.toasts, ["Created rewrite “Spanish”"]);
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
  assert.deepEqual(h.toasts, ["Deleted rewrite “Polish”"]);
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
  assert.equal(h.button(copy.newTransform), undefined, "header button hides at cap");
  assert.equal(h.text().includes(copy.newTransformDescription), false);
  await h.set({ customTransforms: customTransforms.slice(1) });
  assert.equal(h.text().includes(limit), false);
  assert.ok(h.button(copy.newTransform), "header button returns below cap");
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
  assert.equal(h.text().includes("--toggle-dictation"), false);
  assert.equal(h.text().includes(copy.addShortcut), false, "it may be bound in the compositor");
  for (const id of ["custom_1", "custom_2"]) {
    await h.click(`Edit Mine ${id}`);
    assert.ok(h.commands().some((command) => command.endsWith(`RunTransform string:${id}`)));
    await h.click("Cancel", h.dialog());
  }

  // A new transform keeps the id in the command it showed.
  await h.click(copy.newTransform);
  const [, id] = h
    .commands()
    .join(" ")
    .match(/RunTransform string:(custom_\w+)/);
  await h.type("transform-name", "Spanish");
  await h.type("transform-instructions", "Translate to Spanish");
  await h.click("Create", h.dialog());
  assert.equal(h.store.getState().customTransforms.at(-1).id, id);
});

test("a card only shows its shortcut, which is changed in the editor and kept on Cancel", async (t) => {
  const calls = [];
  const h = await mount(t, {
    settings: { transformHotkeys: { polish: "Control+Alt+P" } },
    electronAPI: {
      updateTransformHotkey: async (...args) => {
        calls.push(args);
        return { success: true };
      },
    },
  });
  assert.equal(h.shortcutLabels().length, 1);
  assert.ok(h.button(copy.addShortcut), "Prompt Engineer offers Add shortcut button");
  assert.equal(h.text().includes("Click to set shortcut"), false);

  await h.click(copy.addShortcut);
  assert.ok(h.dialog(), "clicking Add shortcut opens the transform editor");
  await h.click("Cancel", h.dialog());

  await h.click("Edit Polish");
  await h.focus(h.shortcutField());
  await h.press("k", "KeyK", { ctrlKey: true, shiftKey: true });
  await h.click("Cancel", h.dialog());
  assert.deepEqual(calls, []);
  assert.deepEqual(h.store.getState().transformHotkeys, { polish: "Control+Alt+P" });

  await h.click("Edit Polish");
  await h.focus(h.shortcutField());
  await h.press("k", "KeyK", { ctrlKey: true, shiftKey: true });
  await h.click("Save", h.dialog());
  assert.deepEqual(calls, [["polish", "Control+Shift+K", "Polish"]]);
  assert.deepEqual(h.store.getState().transformHotkeys, { polish: "Control+Shift+K" });
});

test("a template from the empty page is created with the shortcut set in its editor", async (t) => {
  const h = await mount(t, { settings: { customTransforms: [] } });
  await h.click(copy.presets.concise.name);
  await h.focus(h.shortcutField());
  await h.press("k", "KeyK", { ctrlKey: true, shiftKey: true });
  await h.click("Create", h.dialog());
  const created = h.store.getState().customTransforms.at(-1);
  assert.equal(created.presetId, "concise");
  assert.deepEqual(h.store.getState().transformHotkeys, { [created.id]: "Control+Shift+K" });
});

test("a shortcut that can't be registered keeps the editor open and saves nothing", async (t) => {
  const h = await mount(t, {
    settings: { customTransforms: [] },
    electronAPI: {
      updateTransformHotkey: async () => ({ success: false, message: "Taken by another app" }),
    },
  });
  await h.click(copy.newTransform);
  await h.type("transform-name", "Spanish");
  await h.type("transform-instructions", "Translate to Spanish");
  await h.focus(h.shortcutField());
  await h.press("k", "KeyK", { ctrlKey: true, shiftKey: true });
  await h.click("Create", h.dialog());
  assert.ok(h.text().includes("Taken by another app"));
  assert.deepEqual(h.store.getState().customTransforms, []);
  assert.deepEqual(h.toasts, []);

  await h.click("OK");
  assert.equal(h.value("transform-name"), "Spanish");
  assert.equal(h.value("transform-instructions"), "Translate to Spanish");
  await h.click("Remove shortcut", h.dialog());
  await h.click("Create", h.dialog());
  assert.equal(h.store.getState().customTransforms[0].name, "Spanish");
});

test("in the shortcut field Tab moves on and Esc stops recording without closing", async (t) => {
  const h = await mount(t);
  await h.click("Edit Polish");
  await h.focus(h.shortcutField());
  assert.equal(h.shortcutField().dataset.capturing, "true");
  await h.press("Tab");
  assert.equal(h.shortcutField().textContent.includes("Tab"), false);
  await h.press("Escape");
  assert.ok(h.dialog());
  assert.equal(h.shortcutField().dataset.capturing, undefined);
  assert.equal(h.shortcutField().textContent.includes("Esc"), false);
  await h.press("Escape");
  assert.equal(h.dialog(), null);
});

test("leaving the shortcut field for another one keeps the cursor there", async (t) => {
  const h = await mount(t, { settings: { transformHotkeys: { polish: "Control+Alt+P" } } });
  await h.click("Edit Polish");
  await h.focus(h.shortcutField());
  await h.leaveFor("transform-name");
  assert.equal(h.focused(), "transform-name");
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
