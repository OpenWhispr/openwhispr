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
            snippets: [],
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

  await ui.act(() => root.render(h(SnippetsView, { createRequest: 0 })));
  await ui.act(() => root.render(h(SnippetsView, { createRequest: 1 })));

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

async function setInputValue(el, value) {
  const proto =
    el instanceof happyWindow.HTMLTextAreaElement
      ? happyWindow.HTMLTextAreaElement.prototype
      : happyWindow.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  await ui.act(() => {
    setter.call(el, value);
    el.dispatchEvent(new happyWindow.Event("input", { bubbles: true }));
  });
}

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

test("Write/Preview tabs resolve variables, preserve textarea state, and support Cmd+Enter save", async (t) => {
  globalThis.__recordedSnippets = null;
  t.after(() => {
    globalThis.__recordedSnippets = null;
  });
  await openNewSnippetDialog(t);

  assert.equal(doc().querySelector('[role="tablist"]'), null, "tabs hidden without variables");

  const triggerInput = doc().querySelector("#snippet-trigger");
  const textarea = doc().querySelector("#snippet-replacement");
  await setInputValue(triggerInput, "daily note");
  await setInputValue(textarea, "Today: {{date}} — end");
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

  // Radix Tabs activates via pointerdown/mousedown + click.
  await ui.act(() => {
    previewTab.dispatchEvent(new happyWindow.MouseEvent("mousedown", { bubbles: true, button: 0 }));
    previewTab.click();
  });

  assert.equal(previewTab.getAttribute("aria-selected"), "true");
  const previewPanel = doc().querySelector('[role="tabpanel"]');
  assert.ok(previewPanel, "Preview tabpanel is rendered");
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

  // Textarea stays mounted (same DOM node & preserved selection) while previewing.
  const sameTextarea = doc().querySelector("#snippet-replacement");
  assert.equal(sameTextarea, textarea, "textarea DOM node stays mounted across Write/Preview");
  assert.equal(sameTextarea.selectionStart, 0, "selection position is preserved while previewing");
  assert.equal(sameTextarea.getAttribute("aria-hidden"), "true");
  assert.equal(sameTextarea.tabIndex, -1);

  // Cmd+Enter saves even while inspecting the Preview tab.
  const form = doc().querySelector('[role="dialog"] form');
  await ui.act(() =>
    form.dispatchEvent(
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
    "Cmd+Enter saves snippet from the Preview tab"
  );
});

test("opening Insert variable from Preview returns to Write and inserts at preserved cursor", async (t) => {
  await openNewSnippetDialog(t);

  const textarea = doc().querySelector("#snippet-replacement");
  await setInputValue(textarea, "Hi {{date}}");
  textarea.setSelectionRange(0, 0);

  const previewTab = Array.from(doc().querySelectorAll('[role="tab"]')).find((tab) =>
    tab.textContent?.includes("Preview")
  );
  await ui.act(() => {
    previewTab.dispatchEvent(new happyWindow.MouseEvent("mousedown", { bubbles: true, button: 0 }));
    previewTab.click();
  });
  assert.equal(previewTab.getAttribute("aria-selected"), "true");

  await ui.click(doc().querySelector('button[aria-label="Insert variable"]'));
  assert.equal(
    doc().querySelector('[role="tabpanel"]'),
    null,
    "opening variable picker switches back to Write"
  );
  await ui.click(doc().querySelector('[data-snippet-variable="time"]'));
  assert.equal(
    textarea.value,
    "{{time}}Hi {{date}}",
    "inserted variable lands at the preserved cursor position instead of appending at end"
  );

  // Removing all variables hides the Write/Preview tabs.
  await setInputValue(textarea, "Plain text only");
  assert.equal(doc().querySelector('[role="tablist"]'), null, "tabs hide when variables removed");
});
