const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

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

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.props) return textOf(node.props.children);
  return "";
}

const makeItem = (id, kind, name, isBuiltin = 1) => ({
  id,
  client_id: `${kind}-${id}`,
  name,
  description: "",
  prompt: "prompt",
  kind,
  sections: null,
  output: kind === "action" ? "chat" : null,
  is_builtin: isBuiltin,
  sort_order: id,
});

const SAMPLE_ITEMS = [
  makeItem(1, "template", "AI Summary", 1),
  makeItem(2, "template", "1:1", 1),
  makeItem(3, "template", "Stand-up", 1),
  makeItem(4, "template", "Sales call", 1),
  makeItem(5, "template", "User interview", 1),
  makeItem(6, "template", "Board Sync", 0),
  makeItem(11, "action", "Follow-up email", 1),
  makeItem(12, "action", "Create to-dos", 1),
  makeItem(13, "action", "Make notes shorter", 1),
  makeItem(14, "action", "Make notes longer", 1),
  makeItem(15, "action", "Write TL;DR", 1),
  makeItem(16, "action", "Create outline", 1),
  makeItem(17, "action", "Slack update", 1),
];

test("OverviewTemplatesAndActions prioritizes custom items, shows overflow, and routes clicks", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getActions: async () => SAMPLE_ITEMS,
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-overview-templates-actions-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = (key, opts) => opts?.defaultValue ?? key; export const useTranslation = () => ({ t });`,
    },
  });
  const { OverviewTemplatesAndActions } = await vite.ssrLoadModule(
    "/components/notes/overview/OverviewTemplatesAndActions.tsx"
  );

  const requests = [];
  let tree;
  function Harness() {
    tree = OverviewTemplatesAndActions({ onOpenManager: (req) => requests.push(req) });
    return null;
  }

  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));

  const buttons = collect(tree).filter((n) => n.type === "button");
  const byText = (label) => buttons.find((b) => textOf(b).trim() === label);
  const byAria = (label) => buttons.find((b) => b.props["aria-label"] === label);

  // Custom template is prioritized ahead of the 5th built-in; overflow pills (+1, +2) render.
  assert.ok(byText("Board Sync"), "custom template appears in preview");
  assert.equal(byText("User interview"), undefined, "5th built-in moves into overflow");
  assert.ok(byText("+1"), "template overflow pill shown");
  assert.ok(byText("+2"), "action overflow pill shown");

  await React.act(async () => byText("Board Sync").props.onClick());
  await React.act(async () => byText("Create to-dos").props.onClick());
  await React.act(async () => byText("+1").props.onClick());
  await React.act(async () => byAria("notes.templates.addTemplate").props.onClick());
  await React.act(async () => byAria("notes.actions.addAction").props.onClick());
  await React.act(async () => byText("notes.overview.emptyShowcase.browseActions").props.onClick());
  await React.act(async () => byText("notes.overview.emptyShowcase.customize").props.onClick());

  assert.deepEqual(requests, [
    { kind: "template", actionId: 6 },
    { kind: "action", actionId: 12 },
    { kind: "template" },
    { kind: "template", create: true },
    { kind: "action", create: true },
    { kind: "action" },
    { kind: "template" },
  ]);
});
