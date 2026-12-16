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
            setSnippets: () => {},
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

test("the snippet editor uses a single scroll container and toggles expanded layout with persistence", async (t) => {
  happyWindow.localStorage.removeItem("openwhispr:snippet-editor-expanded");
  await openNewSnippetDialog(t);

  const dialog = doc().querySelector('[role="dialog"]');
  assert.ok(dialog, "snippet editor dialog is rendered");
  assert.ok(dialog.classList.contains("overflow-hidden"), "dialog shell clips rounded corners");
  assert.ok(dialog.classList.contains("max-w-xl"), "starts at compact max-w-xl width");

  const textarea = doc().querySelector("#snippet-replacement");
  assert.ok(textarea, "replacement textarea is rendered");
  assert.ok(textarea.classList.contains("field-sizing-content"), "auto-grows in compact mode");
  assert.ok(textarea.classList.contains("overflow-y-auto"), "textarea itself is the scroller");
  assert.ok(textarea.classList.contains("overscroll-contain"), "prevents scroll chaining");
  assert.equal(
    textarea.parentElement.closest(".overflow-y-auto"),
    null,
    "no outer modal scroll container wraps the textarea"
  );

  const expandButton = doc().querySelector('button[aria-label="Expand editor"]');
  assert.ok(expandButton, "Expand editor toggle is rendered in dialog header");
  assert.equal(expandButton.getAttribute("aria-pressed"), "false");

  await ui.click(expandButton);

  assert.ok(dialog.classList.contains("max-w-3xl"), "expanded mode widens dialog to max-w-3xl");
  assert.equal(
    textarea.classList.contains("field-sizing-content"),
    false,
    "expanded mode fills modal height via flex instead of content sizing"
  );
  assert.equal(
    happyWindow.localStorage.getItem("openwhispr:snippet-editor-expanded"),
    "1",
    "expanded preference persists to localStorage"
  );

  const collapseButton = doc().querySelector('button[aria-label="Collapse editor"]');
  assert.ok(collapseButton, "toggle updates label to Collapse editor when expanded");
  assert.equal(collapseButton.getAttribute("aria-pressed"), "true");

  await ui.click(collapseButton);
  assert.ok(dialog.classList.contains("max-w-xl"), "collapses cleanly back to max-w-xl");
  assert.equal(happyWindow.localStorage.getItem("openwhispr:snippet-editor-expanded"), "0");
});

test("Write/Preview tabs appear when variables exist and inserting a variable returns to Write", async (t) => {
  await openNewSnippetDialog(t);

  assert.equal(doc().querySelector('[role="tablist"]'), null, "tabs hidden without variables");

  const variableTrigger = doc().querySelector('button[aria-label="Insert variable"]');
  await ui.click(variableTrigger);
  await ui.click(doc().querySelector('[data-snippet-variable="date"]'));

  const tablist = doc().querySelector('[role="tablist"]');
  assert.ok(tablist, "Write/Preview tabs appear once a variable is present");

  const previewTab = Array.from(tablist.querySelectorAll('[role="tab"]')).find((tab) =>
    tab.textContent?.includes("Preview")
  );
  assert.ok(previewTab, "Preview tab is rendered");
  await ui.click(previewTab);

  assert.equal(previewTab.getAttribute("aria-selected"), "true");
  assert.equal(doc().querySelector("#snippet-replacement"), null, "Preview replaces the textarea");

  // Clicking Insert variable while in Preview switches back to Write seamlessly.
  await ui.click(doc().querySelector('button[aria-label="Insert variable"]'));
  assert.ok(doc().querySelector("#snippet-replacement"), "switches back to Write on picker open");
});
