const test = require("node:test");
const assert = require("node:assert/strict");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// The harness renders i18n keys verbatim; the assertions only read classes.
async function loadModule(t, file) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-backdrop-blur-test-" });
  return vite.ssrLoadModule(file);
}

async function renderActionOverlay(t, state) {
  const mod = await loadModule(t, "/components/notes/ActionProcessingOverlay.tsx");
  return renderToStaticMarkup(createElement(mod.default, { state, actionName: "Generate Notes" }));
}

function cardClass(html) {
  const match = html.match(/class="(relative flex flex-col[^"]*)"/);
  assert.ok(match, "the overlay renders its card");
  return match[1];
}

test("a running action keeps its blur and translucent tints", async (t) => {
  const html = await renderActionOverlay(t, "processing");
  const card = cardClass(html);

  assert.match(html, /bg-surface-primary\/60/);
  assert.match(html, /backdrop-blur-md/);
  assert.match(card, /bg-accent-solid\/6(?!\d)/);
  assert.match(card, /backdrop-blur-xl/);
  assert.doesNotMatch(card, /color-mix/);
});

test("a settings panel draws no backdrop blur", async (t) => {
  // It sits on a solid pane, so the blur showed nothing, and scrolling Settings redrew it
  // under every card on each frame.
  const mod = await loadModule(t, "/components/ui/SettingsSection.tsx");
  const html = renderToStaticMarkup(createElement(mod.SettingsPanel, null, "row"));

  assert.doesNotMatch(html, /backdrop-blur/);
});

test("the language picker's trigger draws no backdrop blur", async (t) => {
  const mod = await loadModule(t, "/components/ui/LanguageSelector.tsx");
  const html = renderToStaticMarkup(
    createElement(mod.default, {
      value: "en",
      onChange: () => {},
      options: [{ value: "en", label: "English", flag: "🇺🇸" }],
    })
  );

  assert.match(html, /English/);
  assert.doesNotMatch(html, /backdrop-blur/);
});
