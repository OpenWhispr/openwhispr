const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");
const { findAll } = require("../lib/skillsHarness");

const CHATS = [
  {
    id: 1,
    title: "Summarize my week",
    last_message: "Here's a recap",
    created_at: "2026-10-30T09:00:00.000Z",
    updated_at: "2026-10-30T09:00:00.000Z",
    archived_at: null,
  },
];

const insideButton = (node) => {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (parent.nodeName === "BUTTON") return true;
  }
  return false;
};

// A button inside a button is invalid HTML: React warns, and screen readers flatten the
// row into one control, so the menu can't be reached on its own.
test("a chat row's menu button sits beside the row's button, not inside it", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getAgentConversationsWithPreview: async (_limit, _offset, isArchived) =>
          isArchived ? [] : CHATS,
      },
    },
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-conversation-item-markup-test-",
  });
  const { default: ConversationList } = await vite.ssrLoadModule(
    "/components/chat/ConversationList.tsx"
  );
  root = createRoot(container);
  const noop = () => {};
  await React.act(async () =>
    root.render(
      React.createElement(ConversationList, {
        activeConversationId: null,
        onSelectConversation: noop,
        onNewChat: noop,
        onOpenSearch: noop,
        onArchive: noop,
        onUnarchive: noop,
        onDelete: noop,
        refreshKey: 0,
      })
    )
  );

  const buttons = findAll(container, (node) => node.nodeName === "BUTTON");
  const row = buttons.find((node) => node.textContent.includes("Summarize my week"));
  assert.ok(row, "the row renders");
  const [trigger] = findAll(container, (node) => node.getAttribute?.("aria-haspopup") === "menu");
  assert.ok(trigger, "the row has a menu button");
  assert.deepEqual(
    buttons.filter(insideButton).map((node) => node.outerHTML ?? node.textContent),
    [],
    "no button is nested in another"
  );
  assert.equal(trigger.getAttribute("aria-label"), "Actions", "the menu button has a name");
});
