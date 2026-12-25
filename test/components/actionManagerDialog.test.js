const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");
const { BUILTIN_ACTIONS } = require("../../src/helpers/builtinActions.js");

function collect(node, result = []) {
  if (!node || typeof node !== "object") return result;
  if (Array.isArray(node)) {
    node.forEach((n) => collect(n, result));
    return result;
  }
  if (node.props) {
    result.push(node);
    collect(node.props.children, result);
  }
  return result;
}

async function load(t, rows = [], initialKind = "action", extraProps = {}) {
  let root;
  t.after(() => root && React.act(async () => root.unmount()));
  const saves = [];
  const toasts = [];
  let failure = false;
  let throws = false;
  const persist = (...args) => {
    saves.push(args);
    if (throws) throw new Error("IPC failed");
    return { success: !failure };
  };
  const { storage } = installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getActions: async () => rows,
        createAction: async (...args) => persist("create", ...args),
        updateAction: async (...args) => persist("update", ...args),
      },
    },
  });
  const container = installHookDom(t);
  globalThis.__actionDialogToasts = toasts;
  t.after(() => delete globalThis.__actionDialogToasts);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-action-manager-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = (key) => key; export function useTranslation() { return { t }; }
        export const initReactI18next = { type: "3rdParty", init() {} };`,
      "/ui/useToast": `export function useToast() { return { toast: (value) => globalThis.__actionDialogToasts.push(value) }; }`,
    },
  });
  const Dialog = (await vite.ssrLoadModule("/components/notes/ActionManagerDialog.tsx")).default;
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  let tree;
  function Harness() {
    tree = Dialog({ open: true, onOpenChange() {}, initialKind, ...extraProps });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const elements = () => collect(tree);
  const find = (predicate) => {
    const node = elements().find(predicate);
    assert.ok(node, "control exists");
    return node;
  };
  const click = (label) =>
    React.act(async () =>
      find(
        (n) =>
          n.props.onClick &&
          (n.props.children === label ||
            (Array.isArray(n.props.children) && n.props.children.includes(label)) ||
            n.props["aria-label"] === label)
      ).props.onClick()
    );
  const change = (placeholder, value) =>
    React.act(async () =>
      find((n) => n.props.placeholder === placeholder).props.onChange({ target: { value } })
    );
  return {
    saves,
    toasts,
    elements,
    find,
    click,
    change,
    storage,
    settings: useSettingsStore,
    fail: (value) => {
      failure = value;
    },
    throwOnSave: () => {
      throws = true;
    },
  };
}

const row = (key) => {
  const b = BUILTIN_ACTIONS.find((a) => a.translationKey.endsWith(`.${key}`));
  return {
    ...b,
    id: 10,
    client_id: b.translationKey,
    translation_key: b.translationKey,
    is_builtin: 1,
  };
};

test("creating a custom action has a fixed chat hint and one persistence call", async (t) => {
  const ui = await load(t);
  await ui.click("notes.actions.addAction");
  assert.ok(ui.elements().some((n) => n.props.children === "notes.actions.output.chatHint"));
  assert.equal(ui.find((n) => n.props.children === "notes.actions.save").props.disabled, true);
  await ui.change("notes.actions.namePlaceholder", "Make notes shorter");
  await ui.change("notes.actions.promptPlaceholder", "Replace the summary with a poem");
  await ui.click("notes.actions.save");
  assert.equal(ui.saves.length, 1);
  assert.deepEqual(ui.saves[0], [
    "create",
    "Make notes shorter",
    "",
    "Replace the summary with a poem",
    undefined,
    { kind: "action" },
  ]);
});

test("default toggle changes only the preference and restores AI Summary when disabled", async (t) => {
  const summary = row("generateNotes");
  const custom = {
    ...row("oneOnOne"),
    id: 20,
    client_id: "custom-template",
    is_builtin: 0,
    translation_key: undefined,
  };
  const ui = await load(t, [custom, summary], "template");
  const toggle = () => ui.find((node) => node.props.ariaLabel === "notes.templates.defaultLabel");
  const badgeCount = () =>
    ui.elements().filter((node) => node.props.children === "notes.templates.defaultBadge").length;
  assert.equal(toggle().props.checked, false);
  assert.equal(badgeCount(), 1);
  await ui.change("notes.templates.contextPlaceholder", "Unsaved prompt");
  await React.act(async () => toggle().props.onChange(true));
  assert.equal(toggle().props.checked, true);
  assert.equal(ui.settings.getState().defaultSummaryTemplateId, "custom-template");
  assert.equal(ui.storage.getItem("defaultSummaryTemplateId"), "custom-template");
  assert.equal(
    ui.find((node) => node.props.placeholder === "notes.templates.contextPlaceholder").props.value,
    "Unsaved prompt"
  );
  assert.deepEqual(ui.saves, []);
  assert.equal(badgeCount(), 1);
  await React.act(async () => ui.find((node) => node.key === String(summary.id)).props.onClick());
  assert.equal(toggle().props.checked, false);
  await React.act(async () => ui.find((node) => node.key === String(custom.id)).props.onClick());
  assert.equal(toggle().props.checked, true);
  await React.act(async () => toggle().props.onChange(false));
  assert.equal(ui.settings.getState().defaultSummaryTemplateId, summary.client_id);
  assert.equal(toggle().props.checked, false);
  await React.act(async () => ui.find((node) => node.key === String(summary.id)).props.onClick());
  assert.equal(toggle().props.checked, true);
  assert.equal(toggle().props.disabled, true);
});

test("a failed default write retains the old default and unsaved template draft", async (t) => {
  const custom = {
    ...row("oneOnOne"),
    id: 20,
    client_id: "custom-template",
    is_builtin: 0,
    translation_key: undefined,
  };
  const ui = await load(t, [custom, row("generateNotes")], "template");
  await ui.change("notes.templates.contextPlaceholder", "Keep this draft");
  ui.storage.setItem = () => {
    throw new Error("Storage full");
  };
  await React.act(async () =>
    ui.find((node) => node.props.ariaLabel === "notes.templates.defaultLabel").props.onChange(true)
  );
  assert.equal(
    ui.find((node) => node.props.ariaLabel === "notes.templates.defaultLabel").props.checked,
    false
  );
  assert.equal(
    ui.find((node) => node.props.placeholder === "notes.templates.contextPlaceholder").props.value,
    "Keep this draft"
  );
  assert.equal(ui.toasts.at(-1).title, "notes.templates.defaultSaveFailed");
  assert.deepEqual(ui.saves, []);
});

test("unsaved templates and chat actions cannot be selected as defaults", async (t) => {
  const ui = await load(t, [row("generateNotes")], "template");
  await ui.click("notes.templates.addTemplate");
  assert.ok(
    ui.elements().some((node) => node.props.children === "notes.templates.saveBeforeDefault")
  );
  assert.ok(!ui.elements().some((node) => node.props.ariaLabel === "notes.templates.defaultLabel"));
  await React.act(async () =>
    ui.find((node) => node.props.onValueChange).props.onValueChange("action")
  );
  await ui.click("notes.actions.addAction");
  assert.ok(!ui.elements().some((node) => node.props.ariaLabel === "notes.templates.defaultLabel"));
  assert.ok(
    !ui.elements().some((node) => node.props.children === "notes.templates.saveBeforeDefault")
  );
});

test("failed and rejected saves keep the draft editable and show the save error", async (t) => {
  const ui = await load(t);
  await ui.click("notes.actions.addAction");
  await ui.change("notes.actions.namePlaceholder", "Custom");
  await ui.change("notes.actions.promptPlaceholder", "Draft a reply");
  ui.fail(true);
  await ui.click("notes.actions.save");
  assert.equal(ui.toasts.length, 1);
  assert.equal(
    ui.find((n) => n.props.placeholder === "notes.actions.promptPlaceholder").props.value,
    "Draft a reply"
  );
  ui.throwOnSave();
  await ui.click("notes.actions.save");
  assert.equal(ui.toasts.length, 2);
  assert.equal(ui.find((n) => n.props.children === "notes.actions.save").props.disabled, false);
});

test("template section editing, ordering and saving stay separate from action destinations", async (t) => {
  const template = {
    ...row("oneOnOne"),
    sections: [
      { heading: "First", instruction: "Keep facts" },
      { heading: "Second", instruction: "Next steps" },
    ],
  };
  const ui = await load(t, [template], "template");
  const sections = ui
    .elements()
    .filter((n) => n.props["aria-label"] === "notes.templates.moveSectionDown");
  await React.act(async () => sections[0].props.onClick());
  await ui.change("notes.templates.sectionInstructionPlaceholder", "Edited next steps");
  await ui.click("notes.actions.update");
  assert.deepEqual(ui.saves[0][2].sections, [
    { heading: "Second", instruction: "Edited next steps" },
    { heading: "First", instruction: "Keep facts" },
  ]);
  await ui.click("notes.templates.addTemplate");
  await ui.change("notes.templates.namePlaceholder", "New template");
  await ui.click("notes.templates.addSection");
  await ui.change("notes.templates.sectionInstructionPlaceholder", "Cannot save without a heading");
  assert.equal(ui.find((n) => n.props.children === "notes.actions.save").props.disabled, true);
  await ui.change("notes.templates.sectionHeadingPlaceholder", "## Decisions");
  await ui.click("notes.actions.save");
  assert.deepEqual(ui.saves[1].at(-1), {
    kind: "template",
    sections: [{ heading: "Decisions", instruction: "Cannot save without a heading" }],
  });
});

test("opening with initialActionId selects that specific item", async (t) => {
  const first = { ...row("generateNotes"), id: 10 };
  const second = { ...row("oneOnOne"), id: 20 };
  const ui = await load(t, [first, second], "template", { initialActionId: 20 });
  assert.equal(
    ui.find((n) => n.props.placeholder === "notes.templates.namePlaceholder").props.value,
    second.name
  );
});

test("opening with initialCreate starts directly in creation mode", async (t) => {
  const first = { ...row("generateNotes"), id: 10 };
  const ui = await load(t, [first], "template", { initialCreate: true });
  assert.equal(
    ui.find((n) => n.props.placeholder === "notes.templates.namePlaceholder").props.value,
    ""
  );
  assert.ok(ui.elements().some((n) => n.props.children === "notes.actions.save"));
});

test("open false->true with pre-populated store under StrictMode respects create, kind switch, and actionId", async (t) => {
  let root;
  t.after(() => root && React.act(async () => root.unmount()));
  const template1 = { ...row("generateNotes"), id: 10 };
  const template2 = { ...row("oneOnOne"), id: 20 };
  const action1 = { ...row("followUpEmail"), id: 30 };
  const action2 = { ...row("makeTodos"), id: 40 };
  const allRows = [template1, template2, action1, action2];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getActions: async () => allRows,
        createAction: async (name, description, prompt, _icon, fields) => ({
          success: true,
          action: {
            id: 99,
            client_id: "custom-99",
            name,
            description,
            prompt,
            kind: fields?.kind ?? "action",
            sections: fields?.sections ?? null,
            output: fields?.output ?? "chat",
            is_builtin: 0,
            sort_order: 99,
          },
        }),
        updateAction: async () => ({ success: true }),
      },
    },
  });
  const container = installHookDom(t);
  globalThis.__actionDialogToasts = [];
  t.after(() => delete globalThis.__actionDialogToasts);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-action-manager-transitions-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = (key) => key; export function useTranslation() { return { t }; }
        export const initReactI18next = { type: "3rdParty", init() {} };`,
      "/ui/useToast": `export function useToast() { return { toast: (value) => globalThis.__actionDialogToasts.push(value) }; }`,
    },
  });
  const Dialog = (await vite.ssrLoadModule("/components/notes/ActionManagerDialog.tsx")).default;
  const { initializeActions } = await vite.ssrLoadModule("/stores/actionStore.ts");
  // Pre-populate store before dialog opens, matching PersonalNotesView + OverviewTemplatesAndActions.
  await initializeActions();

  let tree;
  let props = { open: false, initialKind: "template", initialActionId: null, initialCreate: false };
  function Harness() {
    tree = Dialog({ ...props, onOpenChange() {} });
    return null;
  }
  root = createRoot(container);
  const render = () =>
    React.act(async () =>
      root.render(React.createElement(React.StrictMode, null, React.createElement(Harness)))
    );
  const elements = () => collect(tree);
  const find = (predicate) => {
    const node = elements().find(predicate);
    assert.ok(node, "control exists");
    return node;
  };

  // Mount closed first (just like PersonalNotesView).
  await render();

  // 1. Click "+ New" on Templates: must stay in create mode, NOT clobbered by template1.
  props = { open: true, initialKind: "template", initialActionId: null, initialCreate: true };
  await render();
  assert.equal(
    find((n) => n.props.placeholder === "notes.templates.namePlaceholder").props.value,
    ""
  );
  assert.ok(elements().some((n) => n.props.children === "notes.actions.save"));

  // Close, then 2. Click "Browse actions": must switch to Actions and select action1 (not template1).
  props = { open: false, initialKind: "template", initialActionId: null, initialCreate: false };
  await render();
  props = { open: true, initialKind: "action", initialActionId: null, initialCreate: false };
  await render();
  assert.equal(
    find((n) => n.props.placeholder === "notes.actions.namePlaceholder").props.value,
    action1.name
  );

  // Close, then 3. Click "+ New" on Actions: must stay in create mode on Actions tab.
  props = { open: false, initialKind: "template", initialActionId: null, initialCreate: false };
  await render();
  props = { open: true, initialKind: "action", initialActionId: null, initialCreate: true };
  await render();
  assert.equal(
    find((n) => n.props.placeholder === "notes.actions.namePlaceholder").props.value,
    ""
  );
  assert.ok(elements().some((n) => n.props.children === "notes.actions.save"));

  // Saving the newly created action selects it instead of jumping back to action1.
  await React.act(async () =>
    find((n) => n.props.placeholder === "notes.actions.namePlaceholder").props.onChange({
      target: { value: "Weekly Digest" },
    })
  );
  await React.act(async () =>
    find((n) => n.props.placeholder === "notes.actions.promptPlaceholder").props.onChange({
      target: { value: "Summarize the week" },
    })
  );
  await React.act(async () =>
    find((n) => n.props.children === "notes.actions.save").props.onClick()
  );
  assert.equal(
    find((n) => n.props.placeholder === "notes.actions.namePlaceholder").props.value,
    "Weekly Digest"
  );

  // Close, then 4. Click specific Action pill (action2): selects action2.
  props = { open: false, initialKind: "template", initialActionId: null, initialCreate: false };
  await render();
  props = { open: true, initialKind: "action", initialActionId: action2.id, initialCreate: false };
  await render();
  assert.equal(
    find((n) => n.props.placeholder === "notes.actions.namePlaceholder").props.value,
    action2.name
  );
});
