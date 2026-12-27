const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom, interactions } = require("../lib/happyDomDialog");

// Mounts SnippetsView with the real Radix dialog and popover in happy-dom, so the
// dialog's scroll lock and portal event propagation match the browser.

let SnippetsView;
let createRoot;
let happyWindow;
let ui;
let vite;

test.before(async (t) => {
  ({ happyWindow, createRoot } = await installHappyDom());
  ui = interactions(happyWindow);
  vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-snippets-view-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": ENGLISH_I18N_MOCK,
      "/stores/settingsStore": `
        export const useSettingsStore = (selector) =>
          selector({
            snippets: globalThis.__mockSnippets ?? [],
            setSnippets: (next) => {
              globalThis.__recordedSnippets = next;
            },
          });
      `,
      "/hooks/useAuth": `
        export const useAuth = () => ({ isSignedIn: false, user: null });
      `,
      "/hooks/useListsOwnerRevision": `
        export const useListsOwnerRevision = () => 1;
      `,
      "/components/DictionaryEmptyIllustration": `
        export default function DictionaryEmptyIllustration() { return null; }
      `,
    },
  });
  ({ default: SnippetsView } = await vite.ssrLoadModule("/components/SnippetsView.tsx"));
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

const h = React.createElement;
const doc = () => happyWindow.document;

async function openNewSnippetDialog(t) {
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await ui.act(() => root.unmount());
    container.remove();
  });

  await ui.act(() => root.render(h(SnippetsView)));
  const newButton = Array.from(doc().querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("New snippet")
  );
  assert.ok(newButton, "the New snippet button exists");
  await ui.click(newButton);

  return { root };
}

async function mountNewSnippetDialog(t) {
  await openNewSnippetDialog(t);

  const variableTrigger = doc().querySelector('button[aria-label="Insert variable"]');
  assert.ok(variableTrigger, "the Insert variable button exists in the new snippet dialog");
  await ui.click(variableTrigger);

  const firstVariable = doc().querySelector("[data-snippet-variable]");
  assert.ok(firstVariable, "the variables dropdown opens with variable options");
  const scrollList = firstVariable.closest(".overflow-y-auto");
  assert.ok(scrollList, "the variables dropdown renders a scrollable container");

  return { firstVariable, scrollList };
}

test("the variables dropdown can be wheel- and touch-scrolled inside the new snippet modal", async (t) => {
  const { firstVariable, scrollList } = await mountNewSnippetDialog(t);

  const wheel = async (target) => {
    const event = new happyWindow.WheelEvent("wheel", {
      deltaY: 40,
      bubbles: true,
      cancelable: true,
    });
    await ui.act(() => target.dispatchEvent(event));
    return event.defaultPrevented;
  };

  const touchMove = async (target) => {
    const event = new happyWindow.Event("touchmove", {
      bubbles: true,
      cancelable: true,
    });
    await ui.act(() => target.dispatchEvent(event));
    return event.defaultPrevented;
  };

  // The modal dialog's scroll lock cancels wheel and touchmove outside the dialog.
  assert.equal(await wheel(doc().body), true, "wheel lock is active outside the dialog");
  assert.equal(await touchMove(doc().body), true, "touch lock is active outside the dialog");

  // The variables list portals to document.body and must still scroll.
  assert.equal(await wheel(scrollList), false, "wheel scrolls the variables list container");
  assert.equal(await wheel(firstVariable), false, "wheel scrolls over a variable item");
  assert.equal(await touchMove(scrollList), false, "touchmove scrolls the variables list");
  assert.equal(await touchMove(firstVariable), false, "touchmove scrolls over a variable item");
});

test("selecting a variable inserts its token into the replacement field", async (t) => {
  await mountNewSnippetDialog(t);

  const dateOption = doc().querySelector('[data-snippet-variable="date"]');
  assert.ok(dateOption, "date variable option is rendered");
  await ui.click(dateOption);

  const textarea = doc().querySelector("#snippet-replacement");
  assert.equal(textarea.value, "{{date}}");
});

const EXPANDED_STORAGE_KEY = "openwhispr:snippet-editor-expanded";

test("the snippet editor toggles expanded layout and restores preference across remounts", async (t) => {
  happyWindow.localStorage.removeItem(EXPANDED_STORAGE_KEY);
  t.after(() => happyWindow.localStorage.removeItem(EXPANDED_STORAGE_KEY));

  const first = await openNewSnippetDialog(t);

  const dialog = doc().querySelector('[role="dialog"]');
  assert.ok(dialog, "snippet editor dialog is rendered");
  assert.ok(dialog.classList.contains("max-w-xl"), "starts at compact max-w-xl width");

  const expandButton = doc().querySelector('button[aria-label="Expand editor"]');
  assert.ok(expandButton, "Expand editor toggle is rendered");
  assert.equal(expandButton.getAttribute("aria-pressed"), "false");

  await ui.click(expandButton);
  assert.ok(dialog.classList.contains("max-w-3xl"), "expanded mode widens dialog to max-w-3xl");
  assert.equal(happyWindow.localStorage.getItem(EXPANDED_STORAGE_KEY), "1");

  const collapseButton = doc().querySelector('button[aria-label="Collapse editor"]');
  assert.ok(collapseButton, "toggle updates label to Collapse editor when expanded");
  assert.equal(collapseButton.getAttribute("aria-pressed"), "true");

  // Unmount and remount to confirm readExpandedPreference restores expanded mode.
  await ui.act(() => first.root.unmount());
  await openNewSnippetDialog(t);

  const reopenedDialog = doc().querySelector('[role="dialog"]');
  assert.ok(
    reopenedDialog.classList.contains("max-w-3xl"),
    "reopened dialog restores expanded layout from localStorage"
  );
  const reopenedCollapse = doc().querySelector('button[aria-label="Collapse editor"]');
  assert.ok(reopenedCollapse, "reopened dialog reflects expanded state");

  await ui.click(reopenedCollapse);
  assert.ok(reopenedDialog.classList.contains("max-w-xl"), "collapses cleanly back to max-w-xl");
  assert.equal(happyWindow.localStorage.getItem(EXPANDED_STORAGE_KEY), "0");
});

test("Write/Preview tabs wire ARIA panels, preserve focus on arrow nav, and support Cmd+Enter from Preview", async (t) => {
  globalThis.__recordedSnippets = null;
  t.after(() => {
    globalThis.__recordedSnippets = null;
  });
  await openNewSnippetDialog(t);

  assert.equal(doc().querySelector('[role="tablist"]'), null, "tabs hidden without variables");

  const triggerInput = doc().querySelector("#snippet-trigger");
  const textarea = doc().querySelector("#snippet-replacement");
  await ui.type(triggerInput, "daily note");
  await ui.typeText(textarea, "Today: {{date}} — end");
  textarea.setSelectionRange(0, 0);

  const tablist = doc().querySelector('[role="tablist"]');
  assert.ok(tablist, "Write/Preview tabs appear once a variable is present");

  const previewTab = Array.from(tablist.querySelectorAll('[role="tab"]')).find((tab) =>
    tab.textContent?.includes("Preview")
  );
  const writeTab = Array.from(tablist.querySelectorAll('[role="tab"]')).find((tab) =>
    tab.textContent?.includes("Write")
  );
  assert.ok(previewTab && writeTab, "both Write and Preview tabs are rendered");

  // Both aria-controls IDREFs resolve to real tabpanel elements with matching aria-labelledby.
  const writePanel = doc().getElementById(writeTab.getAttribute("aria-controls"));
  const previewPanel = doc().getElementById(previewTab.getAttribute("aria-controls"));
  assert.ok(writePanel && previewPanel, "both tabs reference existing tabpanel elements");
  assert.equal(writePanel.getAttribute("role"), "tabpanel");
  assert.equal(writePanel.getAttribute("aria-labelledby"), writeTab.id);
  assert.equal(previewPanel.getAttribute("role"), "tabpanel");
  assert.equal(previewPanel.getAttribute("aria-labelledby"), previewTab.id);

  await ui.pressTab(previewTab);

  assert.equal(previewTab.getAttribute("aria-selected"), "true");
  assert.equal(previewPanel.hidden, false, "Preview panel is visible");
  assert.equal(previewPanel.tabIndex, 0, "Preview panel is keyboard-focusable for scrolling");
  assert.equal(
    previewPanel.textContent.includes("{{date}}"),
    false,
    "Preview resolves {{date}} instead of showing raw placeholder"
  );
  assert.ok(previewPanel.textContent.startsWith("Today: "), "Preview keeps surrounding text");
  assert.ok(
    doc().querySelector('[role="dialog"]').textContent.includes("1 variable"),
    "footer displays resolved variable count in Preview"
  );
  assert.equal(
    doc().querySelector('label[for="snippet-replacement"]'),
    null,
    "label does not target the hidden textarea while previewing"
  );

  // Textarea stays mounted (same DOM node & preserved selection) while previewing.
  const sameTextarea = doc().querySelector("#snippet-replacement");
  assert.equal(sameTextarea, textarea, "textarea DOM node stays mounted across Write/Preview");
  assert.equal(sameTextarea.selectionStart, 0, "selection position is preserved while previewing");
  assert.equal(writePanel.getAttribute("aria-hidden"), "true");
  assert.equal(sameTextarea.tabIndex, -1);

  // Switching back to Write via keyboard ArrowLeft keeps focus on the Write tab.
  await ui.act(() => previewTab.focus());
  await ui.press(previewTab, "ArrowLeft");
  await ui.act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(writeTab.getAttribute("aria-selected"), "true", "ArrowLeft activates Write tab");
  assert.equal(
    doc().activeElement,
    writeTab,
    "ArrowLeft keeps keyboard focus in the tablist rather than yanking it to the textarea"
  );

  // Switch back to Preview and dispatch Cmd+Enter from DialogContent (outside <form>).
  await ui.pressTab(previewTab);
  const dialog = doc().querySelector('[role="dialog"]');
  await ui.act(() =>
    dialog.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        repeat: true,
        bubbles: true,
        cancelable: true,
      })
    )
  );
  assert.equal(globalThis.__recordedSnippets, null, "repeated Cmd+Enter keydown is ignored");

  await ui.act(() =>
    previewPanel.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      })
    )
  );
  assert.deepEqual(
    globalThis.__recordedSnippets,
    [{ trigger: "daily note", replacement: "Today: {{date}} — end" }],
    "Cmd+Enter saves snippet when dispatched from the Preview panel"
  );
});

test("opening Insert variable from Preview inserts at preserved cursor and restores textarea focus", async (t) => {
  await openNewSnippetDialog(t);

  const textarea = doc().querySelector("#snippet-replacement");
  await ui.typeText(textarea, "Hi {{date}}");
  textarea.setSelectionRange(0, 0);

  const previewTab = Array.from(doc().querySelectorAll('[role="tab"]')).find((tab) =>
    tab.textContent?.includes("Preview")
  );
  await ui.pressTab(previewTab);
  assert.equal(previewTab.getAttribute("aria-selected"), "true");

  const previewPanel = doc().getElementById(previewTab.getAttribute("aria-controls"));
  await ui.click(doc().querySelector('button[aria-label="Insert variable"]'));
  assert.equal(previewPanel.hidden, true, "opening variable picker switches back to Write");
  await ui.click(doc().querySelector('[data-snippet-variable="time"]'));
  await ui.act(() => new Promise((resolve) => setTimeout(resolve, 20)));

  assert.equal(
    textarea.value,
    "{{time}}Hi {{date}}",
    "inserted variable lands at the preserved cursor position instead of appending at end"
  );
  assert.equal(
    doc().activeElement,
    textarea,
    "focus returns to the textarea after inserting a variable"
  );
  assert.equal(textarea.selectionStart, "{{time}}".length, "caret advances past inserted token");

  // Removing all variables hides the Write/Preview tabs.
  await ui.typeText(textarea, "Plain text only");
  assert.equal(doc().querySelector('[role="tablist"]'), null, "tabs hide when variables removed");
});

test("reopening Edit mode after closing from Preview starts in Write mode", async (t) => {
  globalThis.__mockSnippets = [
    { trigger: "recap", replacement: "Date: {{date}}" },
    { trigger: "signoff", replacement: "Thanks,\nAlex" },
  ];
  t.after(() => {
    globalThis.__mockSnippets = [];
  });

  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await ui.act(() => root.unmount());
    container.remove();
  });

  await ui.act(() => root.render(h(SnippetsView)));
  await ui.click(doc().querySelector('button[aria-label="Edit recap"]'));

  const previewTab = Array.from(doc().querySelectorAll('[role="tab"]')).find((tab) =>
    tab.textContent?.includes("Preview")
  );
  await ui.pressTab(previewTab);
  assert.equal(previewTab.getAttribute("aria-selected"), "true");

  const cancelButton = Array.from(doc().querySelectorAll('[role="dialog"] button')).find(
    (btn) => btn.textContent?.trim() === "Cancel"
  );
  await ui.click(cancelButton);

  await ui.click(doc().querySelector('button[aria-label="Edit signoff"]'));
  const textarea = doc().querySelector("#snippet-replacement");
  assert.ok(textarea, "replacement textarea is rendered on reopen");
  assert.equal(textarea.value, "Thanks,\nAlex");
  assert.notEqual(
    textarea.tabIndex,
    -1,
    "reopened Edit dialog is in Write mode, not stale Preview"
  );
});

test("standalone Snippets toolbar filters snippets and clears search when the last snippet is removed", async (t) => {
  globalThis.__mockSnippets = [
    { trigger: "recap", replacement: "Daily recap" },
    { trigger: "signoff", replacement: "Thanks, Alex" },
  ];
  t.after(() => {
    globalThis.__mockSnippets = [];
  });

  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await ui.act(() => root.unmount());
    container.remove();
  });

  await ui.act(() => root.render(h(SnippetsView)));
  const searchButton = doc().querySelector('button[aria-label="Search snippets"]');
  assert.ok(searchButton, "toolbar renders when snippets exist");

  await ui.click(searchButton);
  const searchInput = doc().querySelector('input[aria-label="Search snippets"]');
  await ui.act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      happyWindow.HTMLInputElement.prototype,
      "value"
    ).set;
    setter.call(searchInput, "recap");
    searchInput.dispatchEvent(new happyWindow.Event("input", { bubbles: true }));
  });
  assert.ok(doc().body.textContent.includes("Daily recap"));
  assert.equal(doc().body.textContent.includes("Thanks, Alex"), false);

  // Removing the last snippet clears stale search so a newly added snippet isn't hidden.
  globalThis.__mockSnippets = [{ trigger: "recap", replacement: "Daily recap" }];
  await ui.act(() => root.render(h(SnippetsView)));
  await ui.click(doc().querySelector('button[aria-label="Remove recap"]'));
  globalThis.__mockSnippets = [{ trigger: "signoff", replacement: "Thanks, Alex" }];
  await ui.act(() => root.render(h(SnippetsView)));
  assert.ok(
    doc().body.textContent.includes("Thanks, Alex"),
    "new snippet is visible without stale search filtering it out"
  );
});

const SORT_STORAGE_KEY = "openwhispr:snippets-sort";

test("Snippets toolbar sorts display order, combines with search, and persists preference without mutating snippets", async (t) => {
  const initialSnippets = Object.freeze([
    { trigger: "zeta", replacement: "Same note" },
    { trigger: "café", replacement: "Zebra note" },
    { trigger: "Beta", replacement: "Same note" },
    { trigger: "alpha", replacement: "apple note" },
  ]);
  globalThis.__mockSnippets = initialSnippets;
  globalThis.__recordedSnippets = null;
  happyWindow.localStorage.removeItem(SORT_STORAGE_KEY);
  t.after(() => {
    globalThis.__mockSnippets = [];
    globalThis.__recordedSnippets = null;
    happyWindow.localStorage.removeItem(SORT_STORAGE_KEY);
  });

  const mountView = async () => {
    const container = doc().createElement("div");
    doc().body.appendChild(container);
    const root = createRoot(container);
    t.after(async () => {
      await ui.act(() => root.unmount());
      container.remove();
    });
    await ui.act(() => root.render(h(SnippetsView)));
    return { container, root };
  };

  const renderedTriggers = (container) =>
    Array.from(
      container.querySelectorAll("ul > li"),
      (li) => li.querySelector("span")?.textContent
    );

  const openSortMenu = async () => {
    const sortButton = doc().querySelector('button[aria-label="Sort snippets"]');
    assert.ok(sortButton, "Sort snippets toolbar button is rendered");
    await ui.press(sortButton, "Enter");
    const menu = doc().querySelector('[role="menu"]');
    assert.ok(menu, "sort menu opens");
    return menu;
  };

  const findSortOption = (menu, label) => {
    const item = Array.from(menu.querySelectorAll('[role="menuitemradio"]')).find(
      (candidate) => candidate.textContent?.trim() === label
    );
    assert.ok(item, `sort option "${label}" is rendered`);
    return item;
  };

  const first = await mountView();
  assert.deepEqual(
    renderedTriggers(first.container),
    ["zeta", "café", "Beta", "alpha"],
    "defaults to creation order"
  );
  const alphaRow = Array.from(first.container.querySelectorAll("ul > li")).find(
    (li) => li.querySelector("span")?.textContent === "alpha"
  );
  assert.ok(alphaRow, "alpha row exists before sorting");

  let menu = await openSortMenu();
  assert.equal(findSortOption(menu, "Creation order").getAttribute("aria-checked"), "true");
  assert.equal(findSortOption(menu, "Trigger A–Z").getAttribute("aria-checked"), "false");
  assert.equal(findSortOption(menu, "Replacement A–Z").getAttribute("aria-checked"), "false");

  await ui.click(findSortOption(menu, "Trigger A–Z"));
  assert.deepEqual(
    renderedTriggers(first.container),
    ["alpha", "Beta", "café", "zeta"],
    "Trigger A–Z uses locale-aware comparison"
  );
  assert.equal(
    first.container.querySelector("ul > li"),
    alphaRow,
    "reordering preserves stable row DOM identity"
  );
  assert.equal(happyWindow.localStorage.getItem(SORT_STORAGE_KEY), "trigger");

  menu = await openSortMenu();
  assert.equal(findSortOption(menu, "Trigger A–Z").getAttribute("aria-checked"), "true");
  await ui.click(findSortOption(menu, "Replacement A–Z"));
  assert.deepEqual(
    renderedTriggers(first.container),
    ["alpha", "Beta", "zeta", "café"],
    "Replacement A–Z groups equal replacements and ties by trigger"
  );
  assert.equal(happyWindow.localStorage.getItem(SORT_STORAGE_KEY), "replacement");

  await ui.click(doc().querySelector('button[aria-label="Search snippets"]'));
  const searchInput = doc().querySelector('input[aria-label="Search snippets"]');
  await ui.type(searchInput, "same");
  assert.deepEqual(
    renderedTriggers(first.container),
    ["Beta", "zeta"],
    "search preserves filtered semantics within active sort order"
  );

  // Remount to confirm selected sort order is restored from localStorage.
  await ui.act(() => first.root.unmount());
  const second = await mountView();
  assert.deepEqual(
    renderedTriggers(second.container),
    ["alpha", "Beta", "zeta", "café"],
    "remounted view restores persisted sort order from localStorage"
  );

  menu = await openSortMenu();
  assert.equal(findSortOption(menu, "Replacement A–Z").getAttribute("aria-checked"), "true");
  await ui.click(findSortOption(menu, "Creation order"));
  assert.deepEqual(
    renderedTriggers(second.container),
    ["zeta", "café", "Beta", "alpha"],
    "switching back to Creation order restores original order"
  );
  assert.equal(happyWindow.localStorage.getItem(SORT_STORAGE_KEY), "created");
  assert.equal(globalThis.__recordedSnippets, null, "sorting is display-only and never saves list");
  assert.deepEqual(
    initialSnippets.map((snippet) => snippet.trigger),
    ["zeta", "café", "Beta", "alpha"],
    "underlying snippets list is never mutated"
  );
});
