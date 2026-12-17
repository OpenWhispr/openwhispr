const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");

const { createElement } = React;
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { findElement, installInteractiveDom } = require("../lib/interactiveDom");

const MOCKS = {
  "react-i18next": `
    const t = (key, options) => (options ? key + JSON.stringify(options) : key);
    export const useTranslation = () => ({ t, i18n: { language: "en", dir: () => "ltr" } });
    export const initReactI18next = { type: "3rdParty", init() {} };
  `,
  "/stores/settingsStore": `
    export const getSettings = () => globalThis.__settings;
    // The page reads its words through store selectors.
    export const useSettingsStore = (selector) => selector(globalThis.__settings ?? {});
    // Whose lists the page shows: a test moves them to another account by
    // bumping the revision, as main's account-scope broadcast does.
    export const getListsOwnerRevision = () => globalThis.__listsOwner.revision;
    export const subscribeListsOwner = (listener) => {
      globalThis.__listsOwner.listeners.add(listener);
      return () => globalThis.__listsOwner.listeners.delete(listener);
    };
  `,
  "/utils/agentName": `
    export const getAgentName = () => "Whispr";
    export const useAgentName = () => ({ agentName: "Whispr" });
  `,
  "/ui/dropdown-menu": `
    import { createElement } from "react";
    export const DropdownMenu = ({ children }) => children;
    export const DropdownMenuTrigger = ({ children }) => children;
    export const DropdownMenuContent = ({ children }) => createElement("div", null, children);
    export const DropdownMenuItem = ({ children, onSelect, textValue, ...props }) =>
      createElement("button", { ...props, onClick: onSelect, "data-menu-item": "" }, children);
    export const DropdownMenuSeparator = () => null;
  `,
  // Radix Tabs and Dialog measure styles this DOM doesn't implement.
  "/ui/tabs": `
    import { createElement } from "react";
    const Pass = ({ children }) => createElement("div", null, children);
    export const Tabs = ({ children, value, onValueChange, dir = "ltr" }) => {
      globalThis.__tabs = { value, onValueChange };
      return createElement("div", { dir, "data-dictionary-tabs": "" }, children);
    };
    export const TabsList = Pass;
    export const TabsTrigger = ({ children, value }) =>
      createElement(
        "button",
        { "data-tab": value, onClick: () => globalThis.__tabs.onValueChange(value) },
        children
      );
    export const TabsContent = ({ children, value }) =>
      value === globalThis.__tabs?.value ? createElement("div", null, children) : null;
  `,
  "/ui/dialog": `
    import { createElement } from "react";
    export const ConfirmDialog = ({ open, title, description, onConfirm, onOpenChange, confirmText, cancelText, confirmDisabled }) =>
      open
        ? createElement(
            "div",
            {
              "data-dialog": title,
              "data-description": description,
              "data-confirm-text": confirmText,
              "data-cancel-text": cancelText,
            },
            description,
            createElement("button", {
              "data-confirm": "",
              disabled: confirmDisabled,
              onClick: () => {
                onConfirm();
                onOpenChange(false);
              },
            }),
            createElement("button", { "data-cancel": "", onClick: () => onOpenChange(false) })
          )
        : null;
  `,
  "/ui/useToast": `
    export const useToast = () => ({ toast: (props) => { globalThis.__toasts.push(props); return "id"; } });
  `,
  "/SnippetsView": `
    export default function SnippetsView() { return null; }
  `,
  "/DictionaryEmptyIllustration": `
    export default function DictionaryEmptyIllustration() { return null; }
  `,
};

function setState(t, { initialStorage = {}, settings = {} } = {}) {
  const calls = [];
  globalThis.__calls = calls;
  globalThis.__toasts = [];
  globalThis.__settings = {
    customDictionary: ["OpenWhispr", "Supabase", "Whispr"],
    updateCustomDictionary: (changes, listsOwner) => {
      calls.push(["updateCustomDictionary", changes]);
      globalThis.__listsOwner.writes.push(listsOwner);
    },
    snippets: [],
    // Local dictation always gets the dictionary, so no dictation notice shows.
    useLocalWhisper: true,
    ...settings,
  };
  globalThis.__listsOwner = { revision: 0, listeners: new Set(), writes: [] };
  t.after(() => {
    for (const key of ["__calls", "__toasts", "__settings", "__tabs", "__listsOwner"]) {
      delete globalThis[key];
    }
  });
  return { calls, initialStorage };
}

async function renderView(t, options = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const { calls, initialStorage } = setState(t, options);
  const exported = [];
  const electronAPI = {
    exportDictionary: async (words) => {
      exported.push(words);
      return {};
    },
  };
  const { storage } = installBrowserGlobals(t, { initialStorage, window: { electronAPI } });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-dictionary-view-test-",
    noExternal: ["react-i18next"],
    mockModules: { ...MOCKS, ...options.mockModules },
  });
  const { default: DictionaryView } = await vite.ssrLoadModule("/components/DictionaryView.tsx");
  // Loaded after the DOM is installed, so react-dom detects native input events.
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  const rerender = () => React.act(async () => root.render(createElement(DictionaryView, {})));
  await rerender();
  return { container, calls, storage, exported, rerender };
}

const click = (element) =>
  React.act(async () => element.dispatchEvent({ type: "click", bubbles: true }));

const domEvent = (type, extra = {}) => ({
  type,
  bubbles: true,
  ...extra,
  preventDefault() {
    this.defaultPrevented = true;
  },
  stopPropagation() {
    this.cancelBubble = true;
  },
});

// React's change event reads the new value from the element, then an input event.
// It only treats an <input> as text when its type property says so, which this
// DOM leaves unset for an input rendered without a type.
const type = (element, value) =>
  React.act(async () => {
    element.type ??= "text";
    element.value = value;
    element.dispatchEvent(domEvent("input"));
  });

const pressEnter = (element) =>
  React.act(async () => element.dispatchEvent(domEvent("keydown", { key: "Enter" })));

const keyDown = (element, key, extra = {}) =>
  React.act(async () => element.dispatchEvent(domEvent("keydown", { key, ...extra })));

const focusOut = (element) =>
  React.act(async () => element.dispatchEvent(domEvent("focusout", { relatedTarget: null })));

const addInput = (container) =>
  findElement(
    container,
    (node) =>
      node.tagName === "INPUT" &&
      node.getAttribute("placeholder") === "dictionary.shared.add.placeholder"
  );

const byAttribute = (container, name, value = "") =>
  findElement(container, (node) => node.getAttribute?.(name) === value);

const rowFor = (container, word) =>
  findElement(
    container,
    (node) => node.tagName === "LI" && node.getAttribute("data-word") === word
  );

const buttonsIn = (node) => node.querySelectorAll("button");
const ariaLabels = (row) => buttonsIn(row).map((button) => button.getAttribute("aria-label"));
const named = (key, word) => `${key}{"word":"${word}"}`;

const shownWords = (container) =>
  container
    .querySelectorAll("li")
    .map((node) => node.getAttribute("data-word"))
    .filter(Boolean);

const isDisabled = (node) => node.disabled === true || node.getAttribute("disabled") !== null;
const buttonWithText = (container, text) =>
  findElement(container, (node) => node.tagName === "BUTTON" && node.textContent.trim() === text);

const editorIn = (container, word) =>
  rowFor(container, word) &&
  findElement(rowFor(container, word), (node) => node.tagName === "INPUT");

const openEditor = (container, word) =>
  click(byAttribute(rowFor(container, word), "aria-label", named("dictionary.editWord", word)));

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

// React keeps an element's current props on the node; a handler read before
// the account change is the one an in-flight keypress or click would still run.
const reactProps = (node) => node[Object.keys(node).find((key) => key.startsWith("__reactProps$"))];

const changeListsOwner = () =>
  React.act(async () => {
    globalThis.__listsOwner.revision += 1;
    for (const listener of globalThis.__listsOwner.listeners) listener();
  });

test("the page is one personal list, with Clear all and Export", async (t) => {
  const { container } = await renderView(t);
  assert.ok(container.textContent.includes("dictionary.shared.personal · 2"));
  assert.deepEqual(shownWords(container), ["OpenWhispr", "Supabase"]);
  assert.ok(byAttribute(container, "aria-label", "dictionary.clearAll"));
  assert.ok(byAttribute(container, "aria-label", "dictionary.exportDictionary"));
  assert.ok(container.textContent.includes("dictionary.agentDefault"));
});

test("rows have Edit and Delete as their only hover actions", async (t) => {
  const { container } = await renderView(t);
  assert.deepEqual(ariaLabels(rowFor(container, "Supabase")), [
    named("dictionary.shared.selection.selectWord", "Supabase"),
    named("dictionary.editWord", "Supabase"),
    named("dictionary.shared.actions.deleteWord", "Supabase"),
  ]);
});

test("an empty dictionary shows the empty state, whose button focuses the add field", async (t) => {
  const { container } = await renderView(t, { settings: { customDictionary: ["Whispr"] } });
  assert.ok(container.textContent.includes("dictionary.emptyTitle"));
  assert.equal(byAttribute(container, "aria-label", "dictionary.clearAll"), null);
  await click(buttonWithText(container, "dictionary.addFirstWord"));
  assert.ok(globalThis.document.activeElement === addInput(container));
});

test("closing search restores all words and returns keyboard focus to its button", async (t) => {
  const { container } = await renderView(t);
  const searchButton = () =>
    findElement(
      container,
      (node) =>
        node.tagName === "BUTTON" &&
        node.getAttribute("aria-label") === "dictionary.shared.toolbar.search"
    );
  const searchInput = () =>
    findElement(
      container,
      (node) =>
        node.tagName === "INPUT" &&
        node.getAttribute("aria-label") === "dictionary.shared.toolbar.search"
    );
  await click(searchButton());
  assert.ok(globalThis.document.activeElement === searchInput(), "search receives keyboard focus");
  await type(searchInput(), "supa");
  assert.ok(rowFor(container, "Supabase"));
  assert.equal(rowFor(container, "OpenWhispr"), null);

  await React.act(async () => searchInput().dispatchEvent(domEvent("keydown", { key: "Escape" })));
  assert.ok(rowFor(container, "OpenWhispr"));
  assert.ok(globalThis.document.activeElement === searchButton(), "Escape returns focus to search");

  await click(searchButton());
  assert.equal(searchInput().value, "");
  await type(searchInput(), "missing-word");
  assert.ok(container.textContent.includes('dictionary.shared.noMatches{"query":"missing-word"}'));
  await click(byAttribute(container, "aria-label", "dictionary.shared.toolbar.closeSearch"));
  assert.ok(rowFor(container, "Supabase"));
  assert.ok(globalThis.document.activeElement === searchButton(), "close returns focus to search");
});

test("sort choice persists to localStorage", async (t) => {
  const { container, storage } = await renderView(t, {
    initialStorage: { dictionarySort: "za" },
  });
  assert.deepEqual(shownWords(container), ["Supabase", "OpenWhispr"]);

  const az = findElement(
    container,
    (node) =>
      node.getAttribute?.("data-menu-item") === "" &&
      node.textContent === "dictionary.shared.sort.az"
  );
  await click(az);
  assert.equal(storage.getItem("dictionarySort"), "az");
  assert.deepEqual(shownWords(container), ["OpenWhispr", "Supabase"]);
});

test("Enter adds to the dictionary through the settings store", async (t) => {
  const { container, calls } = await renderView(t);
  await type(addInput(container), "Grafana, Supabase, grafana");
  await pressEnter(addInput(container));
  assert.deepEqual(
    calls.find(([name]) => name === "updateCustomDictionary"),
    ["updateCustomDictionary", { add: ["Grafana"] }]
  );
  assert.equal(addInput(container).value, "");
});

test("Enter that commits an IME composition doesn't add", async (t) => {
  const { container, calls } = await renderView(t);
  await type(addInput(container), "Grafana");
  await React.act(async () =>
    addInput(container).dispatchEvent(domEvent("keydown", { key: "Enter", isComposing: true }))
  );
  assert.equal(addInput(container).value, "Grafana");
  assert.deepEqual(
    calls.filter(([name]) => name === "updateCustomDictionary"),
    []
  );
});

test("a word already in the dictionary, or the agent name, is refused inline", async (t) => {
  const { container, calls } = await renderView(t);
  for (const word of ["supabase", "whispr"]) {
    await type(addInput(container), word);
    assert.ok(
      container.textContent.includes(
        'dictionary.shared.alreadyIn{"list":"dictionary.shared.personal"}'
      ),
      word
    );
    await pressEnter(addInput(container));
  }
  assert.equal(
    calls.find(([name]) => name === "updateCustomDictionary"),
    undefined
  );
});

test("a rename to a word the dictionary has, or the agent name, keeps the editor open", async (t) => {
  const { container, calls } = await renderView(t);
  await openEditor(container, "OpenWhispr");

  // An empty word is never sent.
  await type(editorIn(container, "OpenWhispr"), "  ");
  await pressEnter(editorIn(container, "OpenWhispr"));
  assert.ok(editorIn(container, "OpenWhispr"));

  for (const word of ["supabase", "whispr"]) {
    await type(editorIn(container, "OpenWhispr"), word);
    await pressEnter(editorIn(container, "OpenWhispr"));
    assert.ok(editorIn(container, "OpenWhispr"), `${word}: the editor stays open`);
    assert.ok(
      rowFor(container, "OpenWhispr").textContent.includes(
        'dictionary.shared.alreadyIn{"list":"dictionary.shared.personal"}'
      ),
      word
    );
  }
  assert.equal(
    calls.find(([name]) => name === "updateCustomDictionary"),
    undefined
  );

  await focusOut(editorIn(container, "OpenWhispr"));
  assert.equal(editorIn(container, "OpenWhispr"), null, "leaving a refused edit reverts it");
});

test("a rename saves through the settings store; another casing of the same word is allowed", async (t) => {
  const { container, calls } = await renderView(t);
  await openEditor(container, "Supabase");
  await type(editorIn(container, "Supabase"), "SupaBase");
  await pressEnter(editorIn(container, "Supabase"));
  assert.deepEqual(calls.filter(([name]) => name === "updateCustomDictionary").at(-1), [
    "updateCustomDictionary",
    { add: ["SupaBase"], remove: ["Supabase"] },
  ]);
});

test("a rename opened under one account never saves into the next one's list", async (t) => {
  const { container, calls } = await renderView(t);
  await openEditor(container, "Supabase");
  const editor = editorIn(container, "Supabase");
  await type(editor, "Supabase Cloud");
  const staleKeyDown = reactProps(editor).onKeyDown;

  // Another account takes over the lists while the editor is open.
  await changeListsOwner();
  assert.equal(
    editorIn(container, "Supabase"),
    null,
    "the editor opened for the previous account is closed"
  );

  await React.act(async () => staleKeyDown(domEvent("keydown", { key: "Enter" })));
  assert.deepEqual(
    globalThis.__listsOwner.writes,
    [0],
    "the late save names the account it was opened under, which the store refuses"
  );

  // The page the next account sees saves under that account.
  await openEditor(container, "Supabase");
  const fresh = editorIn(container, "Supabase");
  await type(fresh, "Supabase Cloud");
  await pressEnter(fresh);
  assert.deepEqual(globalThis.__listsOwner.writes, [0, 1]);
  assert.deepEqual(calls.filter(([name]) => name === "updateCustomDictionary").at(-1), [
    "updateCustomDictionary",
    { add: ["Supabase Cloud"], remove: ["Supabase"] },
  ]);
});

test("Clear all removes every word but the agent name; Export keeps it", async (t) => {
  const { container, calls, exported } = await renderView(t);
  await click(byAttribute(container, "aria-label", "dictionary.clearAll"));
  const clearDialog = byAttribute(container, "data-dialog", "dictionary.clearTitle");
  assert.equal(clearDialog.getAttribute("data-confirm-text"), "dictionary.clearAll");
  assert.equal(clearDialog.getAttribute("data-cancel-text"), "common.cancel");
  await click(byAttribute(clearDialog, "data-confirm"));
  assert.deepEqual(
    calls.find(([name]) => name === "updateCustomDictionary"),
    ["updateCustomDictionary", { remove: ["OpenWhispr", "Supabase"] }]
  );

  await click(byAttribute(container, "aria-label", "dictionary.exportDictionary"));
  assert.deepEqual(exported, [["OpenWhispr", "Supabase", "Whispr"]]);
});

const FIVE_WORDS = { customDictionary: ["Biscuit", "Piha", "Qdrant", "sherpa-onnx", "Tiptap"] };

const checkboxFor = (container, word) =>
  findElement(
    rowFor(container, word),
    (node) => node.tagName === "BUTTON" && node.getAttribute("role") === "checkbox"
  );

const shiftClick = (element) =>
  React.act(async () => element.dispatchEvent({ type: "click", bubbles: true, shiftKey: true }));

// The floating selection bar, found by its accessible name.
const toolbar = (container) =>
  byAttribute(container, "aria-label", "dictionary.shared.selection.label");

const barButton = (container, label) =>
  findElement(
    toolbar(container),
    (node) => node.tagName === "BUTTON" && node.textContent === label
  );

const checkedWords = (container) =>
  container
    .querySelectorAll("li")
    .filter(
      (node) =>
        checkboxFor(container, node.getAttribute("data-word"))?.getAttribute("aria-checked") ===
        "true"
    )
    .map((node) => node.getAttribute("data-word"));

test("shift-click selects a range in the list", async (t) => {
  const { container } = await renderView(t, { settings: FIVE_WORDS });
  assert.equal(toolbar(container), null, "no bar until something is ticked");

  await click(checkboxFor(container, "Biscuit"));
  await shiftClick(checkboxFor(container, "Qdrant"));
  assert.deepEqual(checkedWords(container), ["Biscuit", "Piha", "Qdrant"]);

  const bar = toolbar(container).textContent;
  assert.ok(bar.includes('dictionary.shared.selection.count{"count":3}'));
  assert.ok(bar.includes('dictionary.shared.selection.selectAll{"total":5}'));
  // With a selection, rows keep only their checkbox: the hover actions step aside.
  assert.deepEqual(ariaLabels(rowFor(container, "Tiptap")), [
    named("dictionary.shared.selection.selectWord", "Tiptap"),
  ]);

  await click(barButton(container, 'dictionary.shared.selection.selectAll{"total":5}'));
  assert.equal(checkedWords(container).length, 5);
});

test("⌘A selects all while the list has focus, and Esc clears", async (t) => {
  const { container, calls } = await renderView(t, { settings: FIVE_WORDS });
  const list = container.querySelector("ul");

  // The add field keeps ⌘A for its text.
  await keyDown(addInput(container), "a", { metaKey: true, code: "KeyA" });
  assert.equal(toolbar(container), null);

  // By physical key: a Russian layout's ⌘A sends "ф".
  await keyDown(list, "ф", { metaKey: true, code: "KeyA" });
  assert.equal(checkedWords(container).length, 5);
  await keyDown(list, "Escape");
  assert.equal(toolbar(container), null);

  await click(checkboxFor(container, "Piha"));
  await click(barButton(container, "dictionary.shared.actions.delete"));
  assert.deepEqual(calls.filter(([name]) => name === "updateCustomDictionary").at(-1), [
    "updateCustomDictionary",
    { remove: ["Piha"] },
  ]);
  assert.equal(toolbar(container), null, "a finished bulk action clears the selection");
  assert.deepEqual(globalThis.__toasts, [], "deleting one word offers no Undo, as before");
});

test("⌘A then Delete offers Undo, which adds every removed word back", async (t) => {
  const { container, calls } = await renderView(t, { settings: FIVE_WORDS });
  await keyDown(container.querySelector("ul"), "a", { metaKey: true, code: "KeyA" });
  await click(barButton(container, "dictionary.shared.actions.delete"));

  const removed = ["Biscuit", "Piha", "Qdrant", "sherpa-onnx", "Tiptap"];
  assert.deepEqual(calls.filter(([name]) => name === "updateCustomDictionary").at(-1), [
    "updateCustomDictionary",
    { remove: removed },
  ]);
  const toast = globalThis.__toasts.at(-1);
  assert.equal(toast.title, 'dictionary.shared.deletedPersonalMany{"count":5}');
  assert.equal(toast.actions[0].label, "dictionary.shared.undo");

  await React.act(async () => toast.actions[0].onClick());
  assert.deepEqual(calls.filter(([name]) => name === "updateCustomDictionary").at(-1), [
    "updateCustomDictionary",
    { add: removed },
  ]);
});

test("a ticked row that leaves the list isn't still ticked when it comes back", async (t) => {
  const { container, rerender } = await renderView(t, { settings: FIVE_WORDS });
  await click(checkboxFor(container, "Piha"));
  await click(checkboxFor(container, "Tiptap"));

  await click(byAttribute(container, "aria-label", "dictionary.shared.toolbar.search"));
  const search = () =>
    findElement(
      container,
      (node) =>
        node.tagName === "INPUT" &&
        node.getAttribute("aria-label") === "dictionary.shared.toolbar.search"
    );
  await type(search(), "ti");
  assert.deepEqual(checkedWords(container), ["Tiptap"]);
  // The search only hides Piha, so it stays selected and counted.
  assert.ok(
    toolbar(container).textContent.includes('dictionary.shared.selection.count{"count":2}')
  );

  await type(search(), "");
  assert.deepEqual(checkedWords(container), ["Piha", "Tiptap"], "a search never unticks");

  // A word that is removed from the dictionary is unticked for good.
  globalThis.__settings = { ...globalThis.__settings, customDictionary: ["Biscuit", "Tiptap"] };
  await rerender();
  globalThis.__settings = {
    ...globalThis.__settings,
    customDictionary: FIVE_WORDS.customDictionary,
  };
  await rerender();
  assert.deepEqual(checkedWords(container), ["Tiptap"], "Piha left the list, so it was unticked");
});

test("an account change clears the selection", async (t) => {
  const { container } = await renderView(t, { settings: FIVE_WORDS });
  await click(checkboxFor(container, "Piha"));
  assert.ok(toolbar(container));
  await changeListsOwner();
  assert.equal(toolbar(container), null);
  assert.deepEqual(checkedWords(container), []);
});

const dragonDialog = (container) =>
  byAttribute(container, "data-dialog", "dictionary.dragonImport.title");
const dragonConfirm = (container) => byAttribute(dragonDialog(container), "data-confirm");
const personalUpdates = (calls) =>
  calls.filter(([name]) => name === "updateCustomDictionary").map(([, changes]) => changes);
const almostFullDictionary = () => Array.from({ length: 4999 }, (_, index) => `existing-${index}`);

const pickDragon = async (container, text) => {
  globalThis.window.electronAPI.dragonImportPickFile = async () => ({
    success: true,
    canceled: false,
    fileName: "vocabulary.txt",
    bytes: Buffer.from(text),
  });
  const menuItem = buttonWithText(container, "dictionary.importFromDragon");
  assert.ok(menuItem, "Dragon import is available");
  await click(menuItem);
};

test("Dragon preview follows dictionary changes while the native picker is open", async (t) => {
  const { container, calls, rerender } = await renderView(t, {
    settings: { customDictionary: almostFullDictionary() },
  });
  const picker = deferred();
  globalThis.window.electronAPI.dragonImportPickFile = () => picker.promise;
  await click(buttonWithText(container, "dictionary.importFromDragon"));
  globalThis.__settings.customDictionary = [...globalThis.__settings.customDictionary, "from-sync"];
  await rerender();
  await React.act(async () => {
    picker.resolve({ success: true, bytes: Buffer.from("alpha\nbeta") });
    await picker.promise;
  });
  assert.equal(
    dragonDialog(container).getAttribute("data-confirm-text"),
    'dictionary.dragonImport.confirm{"count":0}'
  );
  assert.ok(isDisabled(dragonConfirm(container)));
  await click(dragonConfirm(container));
  assert.deepEqual(personalUpdates(calls), []);
  assert.deepEqual(globalThis.__toasts, []);
});

test("Dragon preview replans capacity and duplicates until confirmation", async (t) => {
  const { container, calls, rerender } = await renderView(t, {
    settings: { customDictionary: almostFullDictionary() },
  });
  await pickDragon(container, "alpha\nbeta");
  assert.equal(
    dragonDialog(container).getAttribute("data-confirm-text"),
    'dictionary.dragonImport.confirm{"count":1}'
  );
  globalThis.__settings.customDictionary = [...globalThis.__settings.customDictionary, "alpha"];
  await rerender();
  assert.ok(isDisabled(dragonConfirm(container)));
  assert.match(
    dragonDialog(container).textContent,
    /dictionary\.dragonImport\.overLimit\{"count":1/
  );
  globalThis.__settings.customDictionary = globalThis.__settings.customDictionary.slice(2);
  await rerender();
  assert.equal(
    dragonDialog(container).getAttribute("data-confirm-text"),
    'dictionary.dragonImport.confirm{"count":1}'
  );
  await click(dragonConfirm(container));
  assert.deepEqual(personalUpdates(calls), [{ add: ["beta"] }]);
  assert.equal(globalThis.__toasts.at(-1).title, 'dictionary.dragonImport.done{"count":1}');
});

test("Dragon confirmation checks current store state before React renders its update", async (t) => {
  const { container, calls } = await renderView(t, {
    settings: { customDictionary: almostFullDictionary() },
  });
  await pickDragon(container, "alpha\nbeta");
  globalThis.__settings.customDictionary = [...globalThis.__settings.customDictionary, "from-sync"];
  await click(dragonConfirm(container));
  assert.deepEqual(personalUpdates(calls), []);
  assert.deepEqual(globalThis.__toasts, []);
});

test("Dragon preserves cancellation, dedupe, warnings, errors and retry behavior", async (t) => {
  const { container, calls, rerender } = await renderView(t);
  await pickDragon(container, "OpenWhispr\nalpha\nALPHA\nbeta\\\\spoken\n" + "x".repeat(101));
  assert.equal(
    dragonDialog(container).getAttribute("data-confirm-text"),
    'dictionary.dragonImport.confirm{"count":2}'
  );
  assert.match(dragonDialog(container).textContent, /dictionary\.dragonImport\.tooLong/);
  await click(byAttribute(dragonDialog(container), "data-cancel"));
  assert.deepEqual(personalUpdates(calls), []);
  await pickDragon(container, "alpha\nbeta");
  await click(dragonConfirm(container));
  assert.deepEqual(personalUpdates(calls), [{ add: ["alpha", "beta"] }]);
  assert.equal(globalThis.__toasts.pop().title, 'dictionary.dragonImport.done{"count":2}');
  globalThis.__settings.customDictionary = ["OpenWhispr", "alpha", "beta"];
  await rerender();
  await pickDragon(container, "alpha\nbeta");
  assert.ok(isDisabled(dragonConfirm(container)));
  assert.match(dragonDialog(container).textContent, /dictionary\.dragonImport\.nothingNew/);
  await click(byAttribute(dragonDialog(container), "data-cancel"));
  for (const result of [
    { canceled: true },
    { canceled: false, success: false, error: "FILE_TOO_LARGE" },
  ]) {
    globalThis.window.electronAPI.dragonImportPickFile = async () => result;
    await click(buttonWithText(container, "dictionary.importFromDragon"));
    assert.equal(dragonDialog(container), null);
  }
  assert.equal(globalThis.__toasts.pop().variant, "destructive");
  await pickDragon(container, '<WordExport><Word name="gamma"><Property/></Word></WordExport>');
  assert.match(dragonDialog(container).textContent, /dictionary\.dragonImport\.propertiesIgnored/);
  await click(dragonConfirm(container));
  assert.deepEqual(personalUpdates(calls).at(-1), { add: ["gamma"] });
});

test("the import menu keeps Enter, manual import, editing, removal and export", async (t) => {
  const { container, calls, exported } = await renderView(t, {
    settings: { customDictionary: ["Whispr", "existing"] },
  });
  await type(addInput(container), "new word");
  await pressEnter(addInput(container));
  assert.deepEqual(personalUpdates(calls).at(-1), { add: ["new word"] });
  await click(buttonWithText(container, "dictionary.importList"));
  const textarea = findElement(container, (node) => node.tagName === "TEXTAREA");
  await type(textarea, "first, second\nexisting");
  await click(
    buttonWithText(container, 'dictionary.shared.importTo{"list":"dictionary.shared.personal"}')
  );
  assert.deepEqual(personalUpdates(calls).at(-1), { add: ["first", "second"] });
  await openEditor(container, "existing");
  const editor = editorIn(container, "existing");
  await type(editor, "edited");
  await pressEnter(editor);
  assert.deepEqual(personalUpdates(calls).at(-1), { add: ["edited"], remove: ["existing"] });
  await click(
    byAttribute(
      rowFor(container, "existing"),
      "aria-label",
      named("dictionary.shared.actions.deleteWord", "existing")
    )
  );
  assert.deepEqual(personalUpdates(calls).at(-1), { remove: ["existing"] });
  await click(byAttribute(container, "aria-label", "dictionary.exportDictionary"));
  assert.deepEqual(exported, [["Whispr", "existing"]]);
});

test("Dragon confirmation reports only additions that still fit before the next render", async (t) => {
  const { container, calls } = await renderView(t, {
    settings: { customDictionary: almostFullDictionary().slice(1) },
  });
  await pickDragon(container, "alpha\nbeta");
  assert.equal(
    dragonDialog(container).getAttribute("data-confirm-text"),
    'dictionary.dragonImport.confirm{"count":2}'
  );
  globalThis.__settings.customDictionary = [...globalThis.__settings.customDictionary, "from-sync"];
  await click(dragonConfirm(container));
  assert.deepEqual(personalUpdates(calls), [{ add: ["alpha"] }]);
  assert.equal(globalThis.__toasts.at(-1).title, 'dictionary.dragonImport.done{"count":1}');
});

test("Dragon imports preserve commas and long written forms", async (t) => {
  const { container, calls } = await renderView(t);
  const longWord = "x".repeat(100);
  await pickDragon(container, `<3\\\\heart\nAcme, Inc.\n${longWord}`);
  await click(dragonConfirm(container));
  assert.deepEqual(personalUpdates(calls), [{ add: ["<3", "Acme, Inc.", longWord] }]);
});

test("Dragon picker and preview are withdrawn after an account change", async (t) => {
  const { container, calls } = await renderView(t);
  const picker = deferred();
  globalThis.window.electronAPI.dragonImportPickFile = () => picker.promise;
  await click(buttonWithText(container, "dictionary.importFromDragon"));
  await changeListsOwner();
  await React.act(async () => {
    picker.resolve({ success: true, bytes: Buffer.from("alpha") });
    await picker.promise;
  });
  assert.equal(dragonDialog(container), null);
  assert.deepEqual(personalUpdates(calls), []);
  assert.deepEqual(globalThis.__toasts, []);

  await pickDragon(container, "alpha");
  assert.ok(dragonDialog(container));
  await changeListsOwner();
  assert.equal(dragonDialog(container), null);
  assert.deepEqual(personalUpdates(calls), []);
  assert.deepEqual(globalThis.__toasts, []);
});

test("the dictionary follows Arabic direction through its tab container", async (t) => {
  const { container } = await renderView(t, {
    mockModules: {
      "react-i18next": `
        const t = (key, options) => options ? key + JSON.stringify(options) : key;
        export const useTranslation = () => ({ t, i18n: { language: "ar", dir: () => "rtl" } });
      `,
    },
  });
  assert.equal(byAttribute(container, "data-dictionary-tabs").getAttribute("dir"), "rtl");
  assert.equal(addInput(container).getAttribute("dir"), "auto");
});
