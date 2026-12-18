const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");

const { createElement } = React;
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

// The create dialog renders as a marker while open; the list comes from __apiKeys.
const MOCKS = {
  "react-i18next": `
    const t = (key) => key;
    export const useTranslation = () => ({ t, i18n: { language: "en" } });
  `,
  "/services/ApiKeysService": `
    export const ApiKeysService = {
      list: () => globalThis.__apiKeysList(),
      revoke: async () => {},
      create: async () => ({}),
    };
  `,
  "/ui/dialog": `
    import React from "react";
    export const Dialog = ({ open, children }) =>
      open ? React.createElement("div", null, "CREATE DIALOG", children) : null;
    const Pass = ({ children }) => React.createElement("div", null, children);
    export const DialogContent = Pass;
    export const DialogHeader = Pass;
    export const DialogTitle = Pass;
    export const DialogDescription = Pass;
    export const DialogFooter = Pass;
    export const ConfirmDialog = () => null;
  `,
  "/ui/select": `
    import React from "react";
    const Pass = ({ children }) => React.createElement("div", null, children);
    export const Select = Pass;
    export const SelectContent = Pass;
    export const SelectTrigger = Pass;
    export const SelectValue = () => null;
    export const SelectItem = Pass;
  `,
  "/ui/useToast": `
    export const useToast = () => ({ toast() {} });
  `,
};

const keysOf = (count) =>
  Array.from({ length: count }, (_, index) => ({
    id: `key-${index}`,
    name: `Key ${index}`,
    key_prefix: `ow_${index}`,
    scopes: [],
    last_used_at: null,
  }));

async function renderSection(t, { keyCount = 0 } = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, { window: { electronAPI: {} } });
  let resolveList;
  globalThis.__apiKeysList = () =>
    new Promise((resolve) => {
      resolveList = () => resolve({ keys: keysOf(keyCount) });
    });
  t.after(() => delete globalThis.__apiKeysList);
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-api-keys-section-test-",
    noExternal: ["react-i18next"],
    mockModules: MOCKS,
  });
  const { default: ApiKeysSection } = await vite.ssrLoadModule("/components/ApiKeysSection.tsx");
  root = createRoot(container);
  const availability = [];
  const onCanCreateChange = (canCreate) => availability.push(canCreate);
  const render = (createRequest, props = {}) =>
    React.act(async () =>
      root.render(createElement(ApiKeysSection, { createRequest, onCanCreateChange, ...props }))
    );
  return { container, render, availability, loadKeys: () => React.act(async () => resolveList()) };
}

test("a create request opens the create dialog once the keys have loaded", async (t) => {
  const { container, render, loadKeys } = await renderSection(t, { keyCount: 1 });
  await render(1);
  assert.doesNotMatch(container.textContent, /CREATE DIALOG/);

  await loadKeys();
  assert.match(container.textContent, /CREATE DIALOG/);
});

test("without a create request, the dialog stays closed", async (t) => {
  const { container, render, loadKeys } = await renderSection(t, { keyCount: 1 });
  await render(0);
  await loadKeys();
  assert.doesNotMatch(container.textContent, /CREATE DIALOG/);
});

test("at the key limit a create request opens nothing, and the list says why", async (t) => {
  const { container, render, loadKeys } = await renderSection(t, { keyCount: 5 });
  await render(1);
  await loadKeys();
  assert.doesNotMatch(container.textContent, /CREATE DIALOG/);
  assert.match(container.textContent, /apiKeysSection\.maxKeysReached/);
});

for (const keyCount of [0, 1, 5]) {
  test(`the header creation action stays disabled while loading and respects the limit (${keyCount})`, async (t) => {
    const { render, loadKeys, availability } = await renderSection(t, { keyCount });
    await render(0);
    assert.equal(availability.at(-1), false);
    await loadKeys();
    assert.equal(availability.at(-1), keyCount < 5);
  });
}

test("while creation is refused the keys stay listed and no request opens the dialog", async (t) => {
  const { container, render, loadKeys, availability } = await renderSection(t, { keyCount: 1 });
  await render(0);
  await loadKeys();
  await render(1);
  assert.match(container.textContent, /CREATE DIALOG/);

  await render(2, { allowCreate: false });
  assert.doesNotMatch(container.textContent, /CREATE DIALOG/);
  assert.match(container.textContent, /Key 0/);
  assert.equal(availability.at(-1), false);

  // Allowing it again opens nothing until someone asks.
  await render(2);
  assert.doesNotMatch(container.textContent, /CREATE DIALOG/);
  assert.equal(availability.at(-1), true);
  await render(3);
  assert.match(container.textContent, /CREATE DIALOG/);
});

test("the create dialog groups transcriptions:write with transcriptions:read and shows raw scope names", async (t) => {
  const { container, render, loadKeys } = await renderSection(t, { keyCount: 0 });
  await render(1);
  await loadKeys();

  const scopeLabels = [...container.querySelectorAll("label")].filter(
    (label) => label.querySelector("input")?.type === "checkbox"
  );

  const rows = scopeLabels.map((label) => {
    const input = label.querySelector("input");
    const span = label.querySelector("span");
    const code = label.querySelector("code");
    assert.equal(input.checked, true);
    assert.match(input.getAttribute("class"), /\bshrink-0\b/);
    assert.match(span.getAttribute("class"), /\bflex-1\b/);
    assert.match(span.getAttribute("class"), /\bmin-w-0\b/);
    assert.equal(code.getAttribute("dir"), "ltr");
    // Avoid ms-auto on a dir="ltr" element: CSS resolves margin-inline-start
    // from the element's own direction, breaking end-alignment in RTL locales.
    assert.doesNotMatch(code.getAttribute("class"), /\bms-auto\b/);
    return [span.textContent, code.textContent];
  });

  assert.deepEqual(rows, [
    ["apiKeysSection.scopes.notesRead", "notes:read"],
    ["apiKeysSection.scopes.notesWrite", "notes:write"],
    ["apiKeysSection.scopes.transcriptionsRead", "transcriptions:read"],
    ["apiKeysSection.scopes.transcriptionsWrite", "transcriptions:write"],
    ["apiKeysSection.scopes.dictionaryRead", "dictionary:read"],
    ["apiKeysSection.scopes.dictionaryWrite", "dictionary:write"],
    ["apiKeysSection.scopes.snippetsRead", "snippets:read"],
    ["apiKeysSection.scopes.snippetsWrite", "snippets:write"],
  ]);
});
