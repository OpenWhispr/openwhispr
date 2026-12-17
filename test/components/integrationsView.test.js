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
        gcalAccounts: globalThis.__gcalAccounts ?? [],
        mcalAccounts: [],
        appleCalendarConnected: false,
      });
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
  { section = "connectors", statuses = {}, gcalAccounts = [], skillsProps = {} } = {}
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
        openExternal(url) {
          openedUrls.push(url);
        },
      },
    },
  });
  globalThis.__connectorStatuses = statuses;
  globalThis.__gcalAccounts = gcalAccounts;
  globalThis.__connectorsMounts = 0;
  t.after(() => {
    delete globalThis.__connectorStatuses;
    delete globalThis.__gcalAccounts;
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
  function Harness() {
    const [current, setCurrent] = React.useState(section);
    return createElement(IntegrationsView, {
      section: current,
      onSectionChange: setCurrent,
      ...skillsProps,
    });
  }
  root = createRoot(container);
  await React.act(async () => root.render(createElement(Harness)));
  return { container, openedUrls };
}

test("sectionMeta shows how many connectors and calendars are connected", async (t) => {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-integrations-sections-test-",
  });
  const { sectionMeta } = await vite.ssrLoadModule(
    "/components/integrations/integrationsSections.ts"
  );
  const connected = { connectors: { ready: 2 }, connectedCalendars: 1 };
  const empty = { connectors: { ready: 0 }, connectedCalendars: 0 };

  assert.deepEqual(sectionMeta("connectors", connected), { kind: "count", value: 2 });
  assert.deepEqual(sectionMeta("calendars", connected), { kind: "count", value: 1 });
  assert.equal(sectionMeta("cli", connected), null);

  assert.equal(sectionMeta("connectors", empty), null);
  assert.equal(sectionMeta("calendars", empty), null);
});

test("Skills has no nav tag", async (t) => {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-integrations-skills-meta-test-",
  });
  const { sectionMeta } = await vite.ssrLoadModule(
    "/components/integrations/integrationsSections.ts"
  );
  assert.equal(sectionMeta("skills", { connectors: { ready: 2 }, connectedCalendars: 1 }), null);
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
  assert.deepEqual(order, ["calendars", "connectors", "skills", "cli"]);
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

  await React.act(async () => click(navButton(container, "cli")));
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

  await React.act(async () => click(navButton(container, "cli")));
  assert.doesNotMatch(shownText(container), /connectors\.beta/);
});

test("Calendars stays mounted from any section, so its listeners keep the nav count fresh", async (t) => {
  const { container } = await renderView(t, { section: "cli" });

  assert.match(container.textContent, /CALENDARS PANE/);
  assert.doesNotMatch(shownText(container), /CALENDARS PANE/);
});

test("the section it's given opens first", async (t) => {
  const { container } = await renderView(t, { section: "calendars" });

  assert.equal(navButton(container, "calendars").getAttribute("aria-current"), "page");
  assert.match(shownText(container), /CALENDARS PANE/);
});

test("picking a section from the nav leaves focus on the nav", async (t) => {
  const { container } = await renderView(t);
  const cliButton = navButton(container, "cli");
  cliButton.focus();

  await React.act(async () => click(cliButton));

  assert.equal(container.ownerDocument.activeElement === cliButton, true);
});

test("the nav shows how many connectors and calendars are connected", async (t) => {
  const { container } = await renderView(t, {
    statuses: {
      gmail: { id: "gmail", connected: true },
      slack: { id: "slack", connected: true },
      linear: { id: "linear", connected: false },
      github: { id: "github", connected: true, needsReconnect: true },
    },
    gcalAccounts: [{ email: "a@acme.com" }],
  });

  assert.equal(label(navButton(container, "connectors")), "integrations.nav.sections.connectors2");
  assert.equal(label(navButton(container, "calendars")), "integrations.nav.sections.calendars1");
  assert.equal(label(navButton(container, "cli")), "integrations.nav.sections.cli");
});

test("the CLI's docs button opens its documentation", async (t) => {
  const { container, openedUrls } = await renderView(t, { section: "cli" });
  const pane = heading(container, "integrations.nav.sections.cli").parentNode.parentNode.parentNode;
  await React.act(async () => click(buttonWithText(pane, "integrations.readDocs")));
  assert.equal(openedUrls.at(-1), "https://docs.openwhispr.com/cli/install");
});
