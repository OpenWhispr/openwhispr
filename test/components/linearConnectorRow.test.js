const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

function click(element) {
  element.dispatchEvent({
    type: "click",
    bubbles: true,
    button: 0,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  });
}

// No i18next instance is initialized, so text renders as its keys.
function findButton(root, label) {
  return findElement(
    root,
    (element) => element.tagName === "BUTTON" && element.textContent === label
  );
}

// A boolean, so a failed assertion never tries to print a DOM node.
function hasButton(root, label) {
  return Boolean(findButton(root, label));
}

function button(root, label) {
  const found = findButton(root, label);
  assert.ok(found, `button ${label} is rendered`);
  return found;
}

function submit(form) {
  form.dispatchEvent({
    type: "submit",
    bubbles: true,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  });
}

const byTag = (root, tagName) => findElement(root, (element) => element.tagName === tagName);

const LINEAR = {
  id: "linear",
  connected: true,
  configured: true,
  accountLabel: "Dana",
  workspaceLabel: "Acme",
  needsReconnect: false,
};
const DISCONNECTED = { ...LINEAR, connected: false, accountLabel: null, workspaceLabel: null };

// The Linear entry of CONNECTOR_ROWS in the shared login row, with the real
// status store loaded from `status`.
async function renderLinearRow(t, { status, blockedByOrg = false, electronAPI = {} } = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        connectorStatus: async () => (status ? [status] : []),
        onConnectorStatusChanged: () => () => {},
        connectorRecentActions: async () => [],
        ...electronAPI,
      },
    },
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-linear-connector-row-test-",
    mockModules: {
      "/ui/button": `
        import React from "react";
        export function Button(props) { return React.createElement("button", props); }
      `,
      "/ui/SettingsSection": `
        import React from "react";
        export const SettingsPanelRow = ({ children }) => React.createElement("div", null, children);
        export const SettingsPanel = SettingsPanelRow;
      `,
    },
  });
  const [{ CONNECTOR_ROWS }, { ConnectorLoginRow }] = await Promise.all([
    vite.ssrLoadModule("/components/connectors/connectorRows.tsx"),
    vite.ssrLoadModule("/components/connectors/ConnectorLoginRow.tsx"),
  ]);
  const row = CONNECTOR_ROWS.find((spec) => spec.id === "linear");
  assert.ok(row, "CONNECTOR_ROWS has a Linear entry");
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  await React.act(async () =>
    root.render(React.createElement(ConnectorLoginRow, { row, blockedByOrg }))
  );
  // Let the status load from the mount effect commit.
  await React.act(async () => {});
  return { container, row, rows: CONNECTOR_ROWS };
}

test("the Linear row comes just before GitHub and names the user and the workspace", async (t) => {
  const { container, row, rows } = await renderLinearRow(t, { status: LINEAR });

  assert.deepEqual(
    rows.slice(2, 4).map((entry) => entry.id),
    ["linear", "github"]
  );
  assert.deepEqual(row.accountSummary(LINEAR), { account: "Dana", workspace: "Acme" });
  assert.deepEqual(row.accountSummary(DISCONNECTED), { account: "", workspace: "" });
  assert.match(container.textContent, /connectors\.linear\.title/);
  assert.match(container.textContent, /connectors\.linear\.connectedAs/);
  assert.equal(hasButton(container, "connectors.linear.disconnect"), true);
});

test("a row main reports as not configured is hidden", async (t) => {
  const { container } = await renderLinearRow(t, {
    status: { ...DISCONNECTED, configured: false },
  });
  assert.equal(container.textContent, "");
});

test("Connect asks for an API key, sends it to main once, and says why it was refused", async (t) => {
  const connects = [];
  const opened = [];
  const { container } = await renderLinearRow(t, {
    status: DISCONNECTED,
    electronAPI: {
      connectorConnect: async (connectorId, options) => {
        connects.push([connectorId, options]);
        return { status: "failed", errorCode: "invalid_token" };
      },
      openExternal: async (url) => opened.push(url),
    },
  });
  assert.match(container.textContent, /connectors\.linear\.description/);
  assert.equal(byTag(container, "INPUT"), null, "no key field until Connect");

  await React.act(async () => click(button(container, "connectors.linear.connect")));

  const input = byTag(container, "INPUT");
  assert.ok(input, "the key field opens");
  assert.equal(input.getAttribute("type") ?? input.type, "password", "the token is masked");
  assert.match(container.textContent, /connectors\.linear\.token\.hint/);
  await React.act(async () => click(button(container, "connectors.linear.token.open")));
  assert.deepEqual(opened, ["https://linear.app/settings/account/security"]);

  input.value = "  lin_api_SECRET  ";
  await React.act(async () => submit(byTag(container, "FORM")));

  assert.deepEqual(connects, [["linear", { token: "lin_api_SECRET" }]]);
  assert.equal(input.value, "", "the field is cleared once the key is sent");
  assert.match(container.textContent, /connectors\.linear\.errors\.invalid_token/);
  assert.ok(byTag(container, "INPUT"), "a refused key leaves the field open to try again");
});

test("a key Linear accepts closes the field; Cancel closes it without asking main", async (t) => {
  const connects = [];
  const { container } = await renderLinearRow(t, {
    status: DISCONNECTED,
    electronAPI: {
      connectorConnect: async (connectorId, options) => {
        connects.push([connectorId, options]);
        return { status: "connected", accountLabel: "Dana", workspaceLabel: "Acme" };
      },
    },
  });

  await React.act(async () => click(button(container, "connectors.linear.connect")));
  await React.act(async () => click(button(container, "common.cancel")));
  assert.equal(byTag(container, "INPUT"), null);
  assert.equal(hasButton(container, "connectors.linear.connect"), true);
  assert.deepEqual(connects, []);

  await React.act(async () => click(button(container, "connectors.linear.connect")));
  byTag(container, "INPUT").value = "lin_api_SECRET";
  await React.act(async () => submit(byTag(container, "FORM")));
  assert.deepEqual(connects, [["linear", { token: "lin_api_SECRET" }]]);
  assert.equal(byTag(container, "INPUT"), null);
});

test("an empty key field sends nothing", async (t) => {
  const connects = [];
  const { container } = await renderLinearRow(t, {
    status: DISCONNECTED,
    electronAPI: { connectorConnect: async (...args) => connects.push(args) },
  });
  await React.act(async () => click(button(container, "connectors.linear.connect")));
  byTag(container, "INPUT").value = "   ";
  await React.act(async () => submit(byTag(container, "FORM")));
  assert.deepEqual(connects, []);
});

test("Reconnect opens the same key field", async (t) => {
  const { container } = await renderLinearRow(t, { status: { ...LINEAR, needsReconnect: true } });
  await React.act(async () => click(button(container, "connectors.linear.reconnect")));
  assert.ok(byTag(container, "INPUT"));
  assert.equal(hasButton(container, "connectors.linear.reconnect"), false);
  assert.equal(hasButton(container, "connectors.linear.disconnect"), true);
});

test("Disconnect removes the Linear login, not another connector's", async (t) => {
  const disconnects = [];
  const { container } = await renderLinearRow(t, {
    status: LINEAR,
    electronAPI: {
      connectorDisconnect: async (connectorId) => {
        disconnects.push(connectorId);
        return { status: "disconnected" };
      },
    },
  });

  await React.act(async () => click(button(container, "connectors.linear.disconnect")));

  assert.deepEqual(disconnects, ["linear"]);
});

test("a Linear login that needs reconnecting offers Reconnect and Disconnect", async (t) => {
  const { container } = await renderLinearRow(t, { status: { ...LINEAR, needsReconnect: true } });
  assert.match(container.textContent, /connectors\.linear\.needsReconnect/);
  assert.equal(hasButton(container, "connectors.linear.reconnect"), true);
  assert.equal(hasButton(container, "connectors.linear.disconnect"), true);
});

test("with connectors turned off by the org, only Disconnect remains for a Linear login", async (t) => {
  const kept = await renderLinearRow(t, {
    status: { ...LINEAR, needsReconnect: true },
    blockedByOrg: true,
  });
  assert.equal(hasButton(kept.container, "connectors.linear.disconnect"), true);
  assert.equal(hasButton(kept.container, "connectors.linear.reconnect"), false);
});

test("with connectors turned off and no Linear login, the row is hidden", async (t) => {
  const { container } = await renderLinearRow(t, { status: DISCONNECTED, blockedByOrg: true });
  assert.equal(container.textContent, "");
});

test("each Linear tool has its own tool-step icon", async (t) => {
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-linear-tool-icons-test-" });
  const [{ toolIcons }, icons] = await Promise.all([
    vite.ssrLoadModule("/components/chat/toolIcons.ts"),
    vite.ssrLoadModule("/components/icons/index.ts"),
  ]);
  assert.equal(toolIcons.linear_search_issues, icons.Search);
  assert.equal(toolIcons.linear_create_issue, icons.CheckCircle);
  assert.equal(toolIcons.linear_comment, icons.MessageSquare);
});
