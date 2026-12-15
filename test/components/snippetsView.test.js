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

async function mountNewSnippetDialog(t) {
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await ui.act(() => root.unmount());
    container.remove();
  });

  await ui.act(() => root.render(h(SnippetsView, { createRequest: 0 })));
  await ui.act(() => root.render(h(SnippetsView, { createRequest: 1 })));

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
