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

// No i18next instance is initialized, so buttons render their keys.
function button(root, label) {
  const found = findElement(
    root,
    (element) => element.tagName === "BUTTON" && element.textContent === label
  );
  assert.ok(found, `button ${label} is rendered`);
  return found;
}

test("Connect asks for a user token, sends it to main once, and says why it was refused", async (t) => {
  const connects = [];
  const opened = [];
  const container = await renderDisconnectedRow(t, {
    connectorConnect: async (connectorId, options) => {
      connects.push([connectorId, options]);
      return { status: "failed", errorCode: "token_not_user" };
    },
    openExternal: async (url) => opened.push(url),
  });
  assert.equal(byTag(container, "INPUT"), null, "no token field until Connect");

  await React.act(async () => click(button(container, "connectors.slack.connect")));

  const input = byTag(container, "INPUT");
  assert.ok(input, "the token field opens");
  assert.equal(input.getAttribute("type") ?? input.type, "password", "the token is masked");
  await React.act(async () => click(button(container, "connectors.slack.token.open")));
  assert.deepEqual(opened, ["https://api.slack.com/apps"]);

  input.value = "xoxb-SECRET";
  await React.act(async () => submit(byTag(container, "FORM")));

  assert.deepEqual(connects, [["slack", { token: "xoxb-SECRET" }]]);
  assert.equal(input.value, "", "the field is cleared once the token is sent");
  assert.doesNotMatch(container.textContent, /SECRET/);
  assert.match(container.textContent, /connectors\.slack\.errors\.token_not_user/);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// A disconnected row whose Connect answers with `connectorConnect`.
async function renderDisconnectedRow(t, { connectorConnect, ...electronAPI }) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        connectorConnect,
        connectorStatus: async () => [],
        onConnectorStatusChanged: () => () => {},
        connectorRecentActions: async () => [],
        ...electronAPI,
      },
    },
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-slack-connector-row-reconnect-test-",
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
  const [{ ConnectorLoginRow }, { CONNECTOR_ROWS }] = await Promise.all([
    vite.ssrLoadModule("/components/connectors/ConnectorLoginRow.tsx"),
    vite.ssrLoadModule("/components/connectors/connectorRows.tsx"),
  ]);
  const row = CONNECTOR_ROWS.find((entry) => entry.id === "slack");
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(ConnectorLoginRow, {
        row,
        blockedByOrg: false,
      })
    )
  );
  return container;
}

test("while main checks the token the row says so, and a token it takes closes the field", async (t) => {
  const attempt = deferred();
  const container = await renderDisconnectedRow(t, { connectorConnect: () => attempt.promise });

  await React.act(async () => click(button(container, "connectors.slack.connect")));
  byTag(container, "INPUT").value = "xoxp-SECRET";
  await React.act(async () => submit(byTag(container, "FORM")));
  assert.match(container.textContent, /connectors\.slack\.connecting/);

  await React.act(async () =>
    attempt.resolve({ status: "connected", accountLabel: "chad", workspaceLabel: "Acme Test" })
  );
  assert.doesNotMatch(container.textContent, /connectors\.slack\.connecting/);
  assert.equal(byTag(container, "INPUT"), null);
});

test("a Connect cancelled by another window's attempt shows no error", async (t) => {
  const container = await renderDisconnectedRow(t, {
    connectorConnect: async () => ({ status: "failed", errorCode: "oauth_cancelled" }),
  });

  await React.act(async () => click(button(container, "connectors.slack.connect")));
  byTag(container, "INPUT").value = "xoxp-SECRET";
  await React.act(async () => submit(byTag(container, "FORM")));

  assert.doesNotMatch(container.textContent, /connectors\.slack\.errors\./);
  assert.doesNotMatch(container.textContent, /connectors\.slack\.connecting/);
});

// Shared setup for the Disconnect tests below: a connected row (so the
// Disconnect button renders), with `connectorDisconnect` swapped per test.
async function renderConnectedRow(t, { connectorDisconnect }) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        connectorDisconnect,
        connectorStatus: async () => [
          {
            id: "slack",
            connected: true,
            accountLabel: "chad",
            workspaceLabel: "Acme Test",
            needsReconnect: false,
          },
        ],
        onConnectorStatusChanged: () => () => {},
        connectorRecentActions: async () => [],
      },
    },
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-slack-connector-row-disconnect-test-",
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
  const [{ ConnectorLoginRow }, { CONNECTOR_ROWS }] = await Promise.all([
    vite.ssrLoadModule("/components/connectors/ConnectorLoginRow.tsx"),
    vite.ssrLoadModule("/components/connectors/connectorRows.tsx"),
  ]);
  const row = CONNECTOR_ROWS.find((entry) => entry.id === "slack");
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(ConnectorLoginRow, {
        row,
        blockedByOrg: false,
      })
    )
  );
  // Let the status load fired from the row's mount effect resolve and commit
  // (so `connected` flips true and the Disconnect button renders) before
  // interacting with the row.
  await React.act(async () => {});
  return container;
}

test("Disconnect shows the row's copy for an unavailable result", async (t) => {
  const disconnects = [];
  const container = await renderConnectedRow(t, {
    connectorDisconnect: async (connectorId) => {
      disconnects.push(connectorId);
      return { status: "unavailable", reason: "signed_out" };
    },
  });

  await React.act(async () => click(button(container, "connectors.slack.disconnect")));

  assert.deepEqual(disconnects, ["slack"]);
  assert.match(container.textContent, /connectors\.slack\.errors\.signed_out/);
});

test("a Disconnect click that succeeds shows no error", async (t) => {
  const disconnects = [];
  const container = await renderConnectedRow(t, {
    connectorDisconnect: async (connectorId) => {
      disconnects.push(connectorId);
      return { status: "disconnected" };
    },
  });

  await React.act(async () => click(button(container, "connectors.slack.disconnect")));

  assert.deepEqual(disconnects, ["slack"]);
  assert.doesNotMatch(container.textContent, /connectors\.slack\.errors\./);
});
