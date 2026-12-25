const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function loadNav(t, { agentAllowed = true, policyActionsAllowed = true } = {}) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-control-panel-nav-",
    mockModules: {
      "/stores/policyStore": `
        export const usePolicyStore = (selector) =>
          selector({ agentAllowed: ${agentAllowed}, policyActionsAllowed: ${policyActionsAllowed} });
      `,
      "/stores/policyRules": `
        export const isAgentAllowed = (s) => s.agentAllowed;
        export const isPolicyActionAllowed = (s) => s.policyActionsAllowed;
      `,
    },
  });
  await (await vite.ssrLoadModule("/i18n.ts")).default.changeLanguage("en");
  const { useControlPanelNavItems } = await vite.ssrLoadModule("/components/controlPanelNav.ts");
  let items = [];
  function Probe() {
    items = useControlPanelNavItems();
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  return items;
}

test("sidebar lists Dictionary, Snippets, Tone & Style, and Rewrites as separate nav items", async (t) => {
  const items = await loadNav(t);
  assert.deepEqual(
    items.map(({ id, label }) => [id, label]),
    [
      ["home", "Home"],
      ["insights", "Insights"],
      ["chat", "Chat"],
      ["personal-notes", "Notes"],
      ["upload", "Upload"],
      ["dictionary", "Dictionary"],
      ["snippets", "Snippets"],
      ["toneStyle", "Tone & Style"],
      ["transforms", "Rewrites"],
      ["integrations", "Integrations"],
    ]
  );
  // Every top-level nav item uses a distinct icon.
  const icons = new Set(items.map((item) => item.icon));
  assert.equal(icons.size, items.length);
});

test("policy gating hides Chat and Upload while keeping all four writing views visible", async (t) => {
  const items = await loadNav(t, { agentAllowed: false, policyActionsAllowed: false });
  assert.deepEqual(
    items.map((item) => item.id),
    [
      "home",
      "insights",
      "personal-notes",
      "dictionary",
      "snippets",
      "toneStyle",
      "transforms",
      "integrations",
    ]
  );
});
