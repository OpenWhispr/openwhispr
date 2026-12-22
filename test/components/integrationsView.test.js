const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");

const { createElement } = React;
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { findElement, installInteractiveDom } = require("../lib/interactiveDom");

const MOCKS = {
  "react-i18next": `
    const t = (key) => key;
    export const useTranslation = () => ({ t, i18n: { language: "en" } });
  `,
  "/stores/settingsStore": `
    export function useSettingsStore(selector) {
      return selector({
        isSignedIn: true,
        gcalAccounts: globalThis.__gcalAccounts ?? [],
        mcalAccounts: globalThis.__mcalAccounts ?? [],
        appleCalendarConnected: false,
      });
    }
  `,
  "/hooks/useConnectorAccess": `
    export function useConnectorAccess() {
      return globalThis.__connectorAccess;
    }
  `,
  "/stores/connectorStatusStore": `
    export function useConnectorStatusStore(selector) {
      return selector({ statuses: globalThis.__connectorStatuses ?? {} });
    }
    export async function ensureConnectorStatus() {}
  `,
  "/connectors/connectorRows": `
    export const CONNECTOR_ROWS = [{ id: "gmail" }, { id: "slack" }, { id: "linear" }, { id: "github" }];
  `,
  "/ConnectorsSection": `
    import React from "react";
    export function ConnectorsSection() {
      React.useEffect(() => {
        globalThis.__connectorsMounts += 1;
      }, []);
      return React.createElement("div", null, "CONNECTORS SECTION");
    }
  `,
  "/services/ApiKeysService": `
    export const ApiKeysService = {
      list: async () => {
        // Main refuses the list while the policy refuses actions.
        if (globalThis.__apiKeysListRefused) throw new Error("policy blocked");
        return { keys: [{ id: "1", name: "Personal test key", scopes: [] }] };
      },
    };
  `,
  "/ui/dialog": `
    export const Dialog = ({ open, children }) => open ? children : null;
    export const DialogContent = ({ children }) => children;
    export const DialogHeader = DialogContent;
    export const DialogTitle = DialogContent;
    export const DialogDescription = DialogContent;
    export const DialogFooter = DialogContent;
    export const ConfirmDialog = ({ open }) => (open ? "CONFIRM REVOKE" : null);
  `,
  "/integrations/CalendarsPane": `
    import React from "react";
    export function CalendarsPane() { return React.createElement("div", null, "CALENDARS PANE"); }
  `,
  "/integrations/SkillsPane": `
    import React from "react";
    export function SkillsPane(props) {
      globalThis.__skillsPaneProps = props;
      const state = props.active ? " shown" : " hidden";
      return React.createElement("div", null, "SKILLS PANE " + props.title + state);
    }
  `,
  "/ui/select": `
    import React from "react";
    const Pass = ({ children }) => React.createElement("div", null, children);
    export const Select = Pass;
    export const SelectContent = Pass;
    export const SelectTrigger = Pass;
    export const SelectValue = () => null;
    export const SelectItem = ({ children }) => React.createElement("span", null, children);
  `,
  "/ui/button": `
    import React from "react";
    export function Button(props) { return React.createElement("button", props); }
  `,
  "/ui/useToast": `
    export const useToast = () => ({ toast() {} });
  `,
};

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

const nav = (container) => findElement(container, (node) => node.tagName === "NAV");
const navButton = (container, section) =>
  findElement(
    nav(container),
    (node) =>
      node.tagName === "BUTTON" &&
      node.textContent.trim().startsWith(`integrations.nav.sections.${section}`)
  );
// Icons render whitespace text nodes, so labels are compared trimmed.
const label = (node) => node.textContent.trim();
// Sections stay mounted once opened; only the open one is shown.
const shownText = (node) => {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType === 1 && node.getAttribute("hidden") !== null) return "";
  return node.childNodes.map(shownText).join("");
};
// Focus checks compare as booleans: a failed assert would try to print the DOM.
const heading = (container, text) =>
  findElement(container, (node) => node.tagName === "H2" && label(node) === text);
const buttonWithText = (container, text) =>
  findElement(container, (node) => node.tagName === "BUTTON" && label(node) === text);

async function renderView(
  t,
  {
    isPaid = true,
    section = "connectors",
    statuses = {},
    gcalAccounts = [],
    mcalAccounts = [],
    connectorAccess = { isPaid, blockedByOrg: false, connectorsAllowed: true },
    skillsProps = {},
    updateMode = "user_choice",
  } = {}
) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const openedUrls = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getPlatform: () => "darwin",
        getUpdateStatus: async () => ({ updateMode }),
        openExternal(url) {
          openedUrls.push(url);
        },
      },
    },
  });
  globalThis.__connectorStatuses = statuses;
  globalThis.__gcalAccounts = gcalAccounts;
  globalThis.__mcalAccounts = mcalAccounts;
  globalThis.__connectorAccess = connectorAccess;
  globalThis.__connectorsMounts = 0;
  t.after(() => {
    delete globalThis.__connectorStatuses;
    delete globalThis.__gcalAccounts;
    delete globalThis.__mcalAccounts;
    delete globalThis.__connectorAccess;
    delete globalThis.__connectorsMounts;
    delete globalThis.__skillsPaneProps;
  });
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-integrations-view-test-",
    noExternal: ["react-i18next"],
    mockModules: MOCKS,
  });
  const { default: IntegrationsView } = await vite.ssrLoadModule(
    "/components/IntegrationsView.tsx"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged" });
  const setPolicy = (state) => React.act(async () => usePolicyStore.setState(state));
  const managedPolicy = (overrides = {}) => ({
    features: { apiAccessEnabled: true },
    dataRetention: { cloudBackupAllowed: false },
    ...overrides,
  });
  const setApiAccess = (enabled) =>
    setPolicy({
      status: "managed",
      policy: managedPolicy({ features: { apiAccessEnabled: enabled } }),
    });
  const upgrades = { count: 0 };
  function Harness() {
    const [current, setCurrent] = React.useState(section);
    return createElement(IntegrationsView, {
      isPaid,
      onUpgrade: () => upgrades.count++,
      section: current,
      onSectionChange: setCurrent,
      ...skillsProps,
    });
  }
  root = createRoot(container);
  await React.act(async () => root.render(createElement(Harness)));
  return { container, upgrades, openedUrls, setApiAccess, setPolicy, managedPolicy };
}

test("sectionMeta shows counts on a paid plan and plan badges on a free one", async (t) => {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-integrations-sections-test-",
  });
  const { sectionMeta } = await vite.ssrLoadModule(
    "/components/integrations/integrationsSections.ts"
  );
  const connectors = (isPaid, ready, blockedByOrg = false) => ({ isPaid, blockedByOrg, ready });
  const paid = {
    apiAccessRestricted: false,
    isPaid: true,
    connectors: connectors(true, 2),
    connectedCalendars: 1,
  };
  const free = {
    apiAccessRestricted: false,
    isPaid: false,
    connectors: connectors(false, 0),
    connectedCalendars: 1,
  };
  const empty = {
    apiAccessRestricted: false,
    isPaid: true,
    connectors: connectors(true, 0),
    connectedCalendars: 0,
  };

  assert.deepEqual(sectionMeta("connectors", paid), { kind: "count", value: 2 });
  assert.deepEqual(sectionMeta("calendars", paid), { kind: "count", value: 1 });
  assert.equal(sectionMeta("api", paid), null);
  assert.equal(sectionMeta("mcp", paid), null);
  assert.equal(sectionMeta("cli", paid), null);

  assert.deepEqual(sectionMeta("connectors", free), { kind: "badge", badge: "pro" });
  assert.deepEqual(sectionMeta("calendars", free), { kind: "count", value: 1 });
  assert.deepEqual(sectionMeta("api", free), { kind: "badge", badge: "pro" });
  assert.deepEqual(sectionMeta("mcp", free), { kind: "badge", badge: "pro" });
  assert.deepEqual(sectionMeta("cli", free), { kind: "badge", badge: "free" });

  assert.equal(sectionMeta("connectors", empty), null);
  assert.equal(sectionMeta("calendars", empty), null);

  // The organization restricts API access: no plan would unlock it.
  const restricted = { ...free, apiAccessRestricted: true };
  assert.equal(sectionMeta("api", restricted), null);
  assert.equal(sectionMeta("mcp", restricted), null);
  assert.deepEqual(sectionMeta("cli", restricted), { kind: "badge", badge: "free" });

  // The organization turned connectors off: no plan badge and no count, on any plan.
  for (const isPaid of [true, false]) {
    const blocked = { ...paid, isPaid, connectors: connectors(isPaid, 2, true) };
    assert.equal(sectionMeta("connectors", blocked), null);
  }
});

test("Skills has no nav tag on any plan", async (t) => {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-integrations-skills-meta-test-",
  });
  const { sectionMeta } = await vite.ssrLoadModule(
    "/components/integrations/integrationsSections.ts"
  );
  for (const isPaid of [true, false]) {
    const input = {
      isPaid,
      apiAccessRestricted: false,
      connectors: { isPaid, blockedByOrg: false, ready: 2 },
      connectedCalendars: 1,
    };
    assert.equal(sectionMeta("skills", input), null);
  }
});

test("the Skills pane learns when its section is shown", async (t) => {
  const { container } = await renderView(t, { section: "skills" });

  assert.match(shownText(container), /SKILLS PANE integrations\.nav\.sections\.skills shown/);

  await React.act(async () => click(navButton(container, "connectors")));

  // Still mounted, so a screen or draft in it survives the visit
  assert.match(container.textContent, /SKILLS PANE integrations\.nav\.sections\.skills hidden/);
});

test("an open-skill request opens the Skills section and that skill", async (t) => {
  const request = { id: 1, name: "meeting-prep" };
  const calls = { handled: 0, starts: [] };
  const { container } = await renderView(t, {
    section: "skills",
    skillsProps: {
      openSkillRequest: request,
      onOpenSkillRequestHandled: () => (calls.handled += 1),
      onStartSkillChat: (start) => calls.starts.push(start),
    },
  });

  assert.match(shownText(container), /SKILLS PANE integrations\.nav\.sections\.skills shown/);
  const props = globalThis.__skillsPaneProps;
  assert.equal(props.openSkillRequest, request);
  props.onOpenSkillRequestHandled();
  props.onStartSkillChat({ kind: "create" });
  assert.deepEqual(calls, { handled: 1, starts: [{ kind: "create" }] });
});

test("the nav lists every section and switches the pane it shows", async (t) => {
  const { container } = await renderView(t);

  const order = [];
  findElement(nav(container), (node) => {
    if (node.tagName === "BUTTON" && label(node).startsWith("integrations.nav.sections.")) {
      order.push(label(node).replace(/^integrations\.nav\.sections\.([a-z]+).*$/, "$1"));
    }
    return false;
  });
  assert.deepEqual(order, ["calendars", "connectors", "skills", "api", "mcp", "cli"]);
  assert.equal(navButton(container, "connectors").getAttribute("aria-current"), "page");
  assert.match(container.textContent, /CONNECTORS SECTION/);

  await React.act(async () => click(navButton(container, "cli")));

  assert.equal(navButton(container, "cli").getAttribute("aria-current"), "page");
  assert.equal(navButton(container, "connectors").getAttribute("aria-current"), null);
  assert.doesNotMatch(shownText(container), /CONNECTORS SECTION/);
  assert.match(shownText(container), /npm install -g @openwhispr\/cli/);
});

test("a section keeps its state while another one is open", async (t) => {
  const { container } = await renderView(t);

  await React.act(async () => click(navButton(container, "api")));
  await React.act(async () => click(navButton(container, "connectors")));

  // A connect running in a connector row (GitHub's device code) would stop on unmount.
  assert.equal(globalThis.__connectorsMounts, 1);
  assert.match(shownText(container), /CONNECTORS SECTION/);
});

test("the Connectors title carries the one beta badge; other sections carry none", async (t) => {
  const { container } = await renderView(t);
  const titleRow = heading(container, "integrations.nav.sections.connectors").parentNode;
  assert.match(titleRow.textContent, /connectors\.beta/);
  assert.equal(shownText(container).match(/connectors\.beta/g).length, 1);

  await React.act(async () => click(navButton(container, "api")));
  assert.doesNotMatch(shownText(container), /connectors\.beta/);
});

test("Calendars stays mounted from any section, so its listeners keep the nav count fresh", async (t) => {
  const { container } = await renderView(t, { section: "api" });

  assert.match(container.textContent, /CALENDARS PANE/);
  assert.doesNotMatch(shownText(container), /CALENDARS PANE/);
});

test("the section it's given opens first", async (t) => {
  const { container } = await renderView(t, { section: "calendars" });

  assert.equal(navButton(container, "calendars").getAttribute("aria-current"), "page");
  assert.match(shownText(container), /CALENDARS PANE/);
});

test("MCP's Create API key step opens the API keys section and asks it to create one", async (t) => {
  const { container } = await renderView(t, { section: "mcp" });

  await React.act(async () => click(buttonWithText(container, "apiKeysSection.createButton")));

  assert.equal(navButton(container, "api").getAttribute("aria-current"), "page");
  assert.match(shownText(container), /apiKeysSection\.create\.title/);
  assert.equal(
    container.ownerDocument.activeElement.getAttribute("placeholder"),
    "apiKeysSection.create.namePlaceholder"
  );
});

test("the API keys section links on to MCP and the command line", async (t) => {
  const { container } = await renderView(t, { section: "api" });

  const cliLink = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" &&
      node.textContent.trim() === "integrations.nav.sections.cli" &&
      !nav(container).contains(node)
  );
  await React.act(async () => click(cliLink));

  assert.equal(navButton(container, "cli").getAttribute("aria-current"), "page");
  // The link is hidden with its section, so focus moves to the opened one.
  assert.equal(
    container.ownerDocument.activeElement === heading(container, "integrations.nav.sections.cli"),
    true
  );
});

test("picking a section from the nav leaves focus on the nav", async (t) => {
  const { container } = await renderView(t);
  const cliButton = navButton(container, "cli");
  cliButton.focus();

  await React.act(async () => click(cliButton));

  assert.equal(container.ownerDocument.activeElement === cliButton, true);
});

test("a paid plan sees how many connectors and calendars are connected", async (t) => {
  const { container } = await renderView(t, {
    statuses: {
      gmail: { id: "gmail", connected: true },
      slack: { id: "slack", connected: true },
      linear: { id: "linear", connected: false },
      github: { id: "github", connected: true, needsReconnect: true },
    },
    gcalAccounts: [{ email: "a@acme.com" }],
    mcalAccounts: [{ email: "expired@corp.test", needsReconnect: true }],
  });

  assert.equal(label(navButton(container, "connectors")), "integrations.nav.sections.connectors2");
  assert.equal(label(navButton(container, "calendars")), "integrations.nav.sections.calendars1");
  assert.equal(label(navButton(container, "api")), "integrations.nav.sections.api");
});

test("the Connectors tag follows the plan check the Connectors pane uses", async (t) => {
  // Usage still loading: the page counts as paid, while connectors fall back to
  // the saved subscription flag, as the pane does.
  const { container } = await renderView(t, {
    isPaid: true,
    connectorAccess: { isPaid: false, blockedByOrg: false, connectorsAllowed: false },
  });

  assert.equal(
    label(navButton(container, "connectors")),
    "integrations.nav.sections.connectorsintegrations.plan.pro"
  );
  assert.equal(label(navButton(container, "api")), "integrations.nav.sections.api");
});

test("a free plan sees plan badges, the API upsell, and no key list", async (t) => {
  const { container, upgrades } = await renderView(t, { isPaid: false, section: "api" });

  assert.equal(
    label(navButton(container, "connectors")),
    "integrations.nav.sections.connectorsintegrations.plan.pro"
  );
  assert.equal(
    label(navButton(container, "mcp")),
    "integrations.nav.sections.mcpintegrations.plan.pro"
  );
  assert.equal(
    label(navButton(container, "cli")),
    "integrations.nav.sections.cliintegrations.cli.local.freeBadge"
  );
  assert.match(shownText(container), /integrations\.api\.proRequired/);
  assert.doesNotMatch(container.textContent, /Personal test key/);

  await React.act(async () => click(buttonWithText(container, "integrations.api.viewPlans")));
  assert.equal(upgrades.count, 1);
});

test("a free plan still sees MCP's setup steps, with Create API key disabled", async (t) => {
  const { container } = await renderView(t, { isPaid: false, section: "mcp" });

  assert.match(container.textContent, /integrations\.mcp\.proRequired/);
  assert.match(container.textContent, /https:\/\/mcp\.openwhispr\.com\/mcp/);
  assert.notEqual(
    buttonWithText(container, "apiKeysSection.createButton").getAttribute("disabled"),
    null
  );
});

test("the API header opens the existing creation dialog through its request", async (t) => {
  const { container } = await renderView(t, { section: "api" });
  const createButton = buttonWithText(container, "apiKeysSection.createButton");
  assert.ok(createButton);
  assert.equal(createButton.getAttribute("disabled") !== null, false);
  await React.act(async () => click(createButton));
  assert.match(shownText(container), /apiKeysSection\.create\.title/);
});

test("revoking API access closes the open dialog and keeps only revoking in both mounted panes", async (t) => {
  const { container, setApiAccess } = await renderView(t, { section: "mcp" });
  await React.act(async () => click(buttonWithText(container, "apiKeysSection.createButton")));
  assert.match(shownText(container), /apiKeysSection\.create\.title/);

  await setApiAccess(false);
  assert.match(shownText(container), /common\.managedByOrg/);
  assert.match(shownText(container), /integrations\.apiAccessDisabled/);
  // A leaked key can still be revoked while access is off.
  assert.match(shownText(container), /Personal test key/);
  assert.doesNotMatch(container.textContent, /apiKeysSection\.create|integrations\.api\.useWith/);
  await React.act(async () => click(navButton(container, "mcp")));
  assert.match(shownText(container), /integrations\.apiAccessDisabled/);
  assert.doesNotMatch(container.textContent, /mcp\.openwhispr\.com|integrations\.mcp\.oauthTitle/);

  await setApiAccess(true);
  assert.match(shownText(container), /integrations\.mcp\.oauthTitle/);
  await React.act(async () => click(navButton(container, "api")));
  assert.match(shownText(container), /Personal test key/);
  assert.doesNotMatch(shownText(container), /apiKeysSection\.create\.title|apiAccessDisabled/);
  await React.act(async () => click(buttonWithText(container, "apiKeysSection.createButton")));
  assert.match(shownText(container), /apiKeysSection\.create\.title/);
});

test("with access off the API pane lists existing keys with revoke, and nothing creates one", async (t) => {
  const { container, setApiAccess } = await renderView(t, { section: "api" });
  await setApiAccess(false);

  assert.match(shownText(container), /common\.managedByOrg/);
  assert.match(shownText(container), /Personal test key/);
  assert.equal(buttonWithText(container, "apiKeysSection.createButton"), null);
  const revoke = findElement(
    container,
    (node) =>
      node.tagName === "BUTTON" &&
      node.getAttribute("aria-label") === "apiKeysSection.revoke.button"
  );
  await React.act(async () => click(revoke));
  assert.match(shownText(container), /CONFIRM REVOKE/);
});

test("a policy still loading shows the usual API pane, with no notice", async (t) => {
  const { container, setPolicy } = await renderView(t, { section: "api" });
  await setPolicy({ status: "loading", policy: null });

  assert.doesNotMatch(container.textContent, /managedByOrg|policy\.unresolved|updateRequiredByOrg/);
  assert.match(shownText(container), /Personal test key/);
  assert.ok(buttonWithText(container, "apiKeysSection.createButton"));
  assert.equal(label(navButton(container, "api")), "integrations.nav.sections.api");
});

test("an org minimum version or an unresolvable policy says why API and MCP are unavailable", async (t) => {
  const { container, setPolicy, managedPolicy } = await renderView(t, { section: "api" });
  for (const [state, pattern] of [
    [
      { status: "managed", policy: managedPolicy({ minAppVersion: "9.0.0" }), appVersion: "1.0.0" },
      /controlPanel\.updateRequiredByOrg\.title.*controlPanel\.updateRequiredByOrg\.description/,
    ],
    [{ status: "error", policy: null }, /models\.policy\.unresolved/],
  ]) {
    await setPolicy(state);
    for (const section of ["api", "mcp"]) {
      await React.act(async () => click(navButton(container, section)));
      assert.match(shownText(container), pattern);
      // The policy blocks listing keys too, so the pane can't say there are none.
      assert.doesNotMatch(
        shownText(container),
        /apiKeysSection\.createButton|common\.policy|Personal test key/
      );
    }
  }
});

test("an org minimum version under IT-managed updates says to contact IT", async (t) => {
  const { container, setPolicy, managedPolicy } = await renderView(t, {
    section: "api",
    updateMode: "it_managed",
  });
  await setPolicy({
    status: "managed",
    policy: managedPolicy({ minAppVersion: "9.0.0" }),
    appVersion: "1.0.0",
  });
  assert.match(shownText(container), /controlPanel\.updateRequiredByOrg\.contactIT/);
  assert.doesNotMatch(shownText(container), /controlPanel\.updateRequiredByOrg\.description/);
});

test("a list the policy refused stays hidden until it allows actions, then loads", async (t) => {
  globalThis.__apiKeysListRefused = true;
  t.after(() => delete globalThis.__apiKeysListRefused);
  const { container, setPolicy, setApiAccess, managedPolicy } = await renderView(t, {
    section: "api",
  });
  await setPolicy({ status: "error", policy: null });
  // Access off below the org minimum: main still refuses the list and revoking.
  await setPolicy({
    status: "managed",
    policy: managedPolicy({ minAppVersion: "9.0.0", features: { apiAccessEnabled: false } }),
    appVersion: "1.0.0",
  });
  assert.match(shownText(container), /integrations\.apiAccessDisabled/);
  assert.doesNotMatch(shownText(container), /apiKeysSection\.empty|Personal test key/);

  globalThis.__apiKeysListRefused = false;
  await setApiAccess(false);
  assert.match(shownText(container), /Personal test key/);
});

test("with access off the CLI's cloud mode says why, and local mode is unchanged", async (t) => {
  const { container, setApiAccess } = await renderView(t, { section: "cli" });
  assert.match(shownText(container), /openwhispr auth login/);

  await setApiAccess(false);
  assert.match(shownText(container), /integrations\.cli\.cloud\.label/);
  assert.match(shownText(container), /integrations\.apiAccessDisabled/);
  assert.doesNotMatch(shownText(container), /openwhispr auth login|cli\.cloud\.description/);
  assert.match(shownText(container), /openwhispr --local notes list/);
});

test("a managed restriction takes precedence over both free-plan upsells", async (t) => {
  const { container, setApiAccess } = await renderView(t, { section: "api", isPaid: false });
  await setApiAccess(false);
  for (const section of ["api", "mcp"]) {
    await React.act(async () => click(navButton(container, section)));
    assert.match(shownText(container), /integrations\.apiAccessDisabled/);
    assert.doesNotMatch(shownText(container), /proRequired|apiKeysSection\.createButton/);
    assert.equal(label(navButton(container, section)), "integrations.nav.sections." + section);
  }
});

test("API, MCP and CLI use one docs label and open their own documentation", async (t) => {
  const { container, openedUrls } = await renderView(t, { section: "api" });
  for (const [section, url] of [
    ["api", "https://docs.openwhispr.com/api/overview"],
    ["mcp", "https://docs.openwhispr.com/integrations/mcp"],
    ["cli", "https://docs.openwhispr.com/cli/install"],
  ]) {
    await React.act(async () => click(navButton(container, section)));
    const pane = heading(container, `integrations.nav.sections.${section}`).parentNode.parentNode
      .parentNode;
    await React.act(async () => click(buttonWithText(pane, "integrations.readDocs")));
    assert.equal(openedUrls.at(-1), url);
  }
});

test("MCP offers OAuth and API-key alternatives on free and paid plans", async (t) => {
  for (const isPaid of [true, false])
    await t.test(String(isPaid), async (st) => {
      const { container } = await renderView(st, { section: "mcp", isPaid });
      assert.match(shownText(container), /integrations\.mcp\.oauthDescription/);
      assert.match(shownText(container), /integrations\.mcp\.apiKeyDescription/);
      assert.match(shownText(container), /Authorization: Bearer YOUR_API_KEY/);
      assert.equal(
        buttonWithText(container, "apiKeysSection.createButton").getAttribute("disabled") !== null,
        !isPaid
      );
    });
});
