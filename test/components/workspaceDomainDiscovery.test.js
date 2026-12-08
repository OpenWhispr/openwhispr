const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { act, createElement } = React;
const { createRoot } = require("react-dom/client");
const { renderToStaticMarkup } = require("react-dom/server");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

function propsOf(node) {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}

function findNode(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.childNodes) {
    const match = findNode(child, predicate);
    if (match) return match;
  }
  return undefined;
}

const DIALOG_MOCK = `
  import React from "react";
  export const Dialog = ({ open, children }) => (open ? React.createElement("div", { "data-dialog": "" }, children) : null);
  export const DialogContent = ({ children }) => React.createElement("div", null, children);
  export const DialogHeader = ({ children }) => React.createElement("div", null, children);
  export const DialogFooter = ({ children }) => React.createElement("div", null, children);
  export const DialogTitle = ({ children }) => React.createElement("h2", null, children);
  export const DialogDescription = ({ children }) => React.createElement("p", null, children);
`;

test("CreateWorkspaceDialog shows unchecked discovery opt-in for work domains and hides it for personal domains", async (t) => {
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    delete globalThis.__createTest;
  });
  installBrowserGlobals(t);
  const container = installHostDom(t);
  const state = {
    email: "ada@acme.com",
    calls: [],
    active: [],
  };
  globalThis.__createTest = state;

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-create-workspace-discovery-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (k, p) => p ? k + "|" + JSON.stringify(p) : k });`,
      "/hooks/useAuth": `export const useAuth = () => ({ user: { id: "u1", email: globalThis.__createTest.email } });`,
      "/stores/workspaceStore": `
        export const useWorkspaceStore = (selector) => selector({
          createWorkspace: async (name, options) => {
            globalThis.__createTest.calls.push({ name, options });
            return { id: "w-new", name };
          },
          setActiveWorkspaceId: (id) => globalThis.__createTest.active.push(id),
        });
      `,
      "/ui/dialog": DIALOG_MOCK,
      "/ui/useToast": `export const useToast = () => ({ toast() {} });`,
      "/hooks/useDelayedFlag": `export const useDelayedFlag = () => false;`,
    },
  });

  const { default: CreateWorkspaceDialog } = await vite.ssrLoadModule(
    "/components/CreateWorkspaceDialog.tsx"
  );
  root = createRoot(container);

  const renderDialog = (open = true) =>
    act(async () =>
      root.render(
        createElement(CreateWorkspaceDialog, { open, onOpenChange() {}, defaultName: "Acme Corp" })
      )
    );

  // Work domain: checkbox renders unchecked by default and stays off unless clicked.
  await renderDialog(true);
  const checkbox = findNode(container, (n) => propsOf(n).role === "checkbox");
  assert.ok(checkbox, "work domain sees discovery checkbox");
  assert.equal(propsOf(checkbox)["aria-checked"], false);

  const form = findNode(container, (n) => n.tagName === "FORM");
  await act(async () => propsOf(form).onSubmit({ preventDefault() {} }));
  assert.deepEqual(state.calls, [{ name: "Acme Corp", options: undefined }]);

  // Checking the box opts in explicitly.
  await act(async () => propsOf(checkbox).onClick());
  assert.equal(propsOf(checkbox)["aria-checked"], true);
  await act(async () => propsOf(form).onSubmit({ preventDefault() {} }));
  assert.deepEqual(state.calls.at(-1), { name: "Acme Corp", options: { discoverable: true } });

  // Closing and reopening resets the checkbox back to unchecked.
  await renderDialog(false);
  await renderDialog(true);
  const reopenedCheckbox = findNode(container, (n) => propsOf(n).role === "checkbox");
  assert.equal(propsOf(reopenedCheckbox)["aria-checked"], false);

  // Personal domain: checkbox is hidden completely.
  state.email = "ada@gmail.com";
  await renderDialog(false);
  await renderDialog(true);
  assert.equal(
    findNode(container, (n) => propsOf(n).role === "checkbox"),
    undefined
  );
});

test("WorkspaceGeneralSection manages opt-in domain discovery with strict guardrails", async (t) => {
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    delete globalThis.__genTest;
  });
  installBrowserGlobals(t);
  const container = installHostDom(t);
  const state = {
    email: "ada@acme.com",
    caps: { manage_settings: true },
    workspace: {
      id: "w1",
      name: "Acme",
      role: "admin",
      is_account_default: false,
      discoverable_domains: [],
    },
    updates: [],
    refreshes: 0,
    toasts: [],
  };
  globalThis.__genTest = state;

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-general-discovery-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (k, p) => p ? k + "|" + JSON.stringify(p) : k });`,
      "/i18n": `export default { t: (k) => k };`,
      "/useSettingsWorkspace": `
        export const useSettingsWorkspace = () => ({
          status: "ready",
          workspace: globalThis.__genTest.workspace,
          workspaces: [globalThis.__genTest.workspace],
          retry() {},
        });
      `,
      "/SettingsWorkspaceFrame": `export default function Frame({ state, children }) { return children(state.workspace); }`,
      "/lib/capabilities": `export const workspaceCan = (_w, cap) => globalThis.__genTest.caps[cap] === true;`,
      "/services/workspaceActions": `export const leaveWorkspace = async () => {}; export const deleteWorkspace = async () => {};`,
      "/services/WorkspacesService": `
        export const WorkspacesService = {
          update: async (id, patch) => {
            globalThis.__genTest.updates.push({ id, patch });
            return { ...globalThis.__genTest.workspace, ...patch };
          },
        };
      `,
      "/stores/workspaceStore": `
        export const useWorkspaceStore = (selector) => selector({
          refresh: async () => { globalThis.__genTest.refreshes += 1; },
          workspaces: [globalThis.__genTest.workspace],
        });
      `,
      "/hooks/useAuth": `export const useAuth = () => ({ user: { id: "u1", name: "Ada", email: globalThis.__genTest.email } });`,
      "/ui/useToast": `export const useToast = () => ({ toast: (v) => globalThis.__genTest.toasts.push(v) });`,
      "/EnterpriseConsoleRow": `export default function Mock() { return null; }`,
      "/WorkspaceExitDialog": `export function WorkspaceExitDialog() { return null; }`,
      "/TransferOwnershipDialog": `export function TransferOwnershipDialog() { return null; }`,
    },
  });

  const { default: WorkspaceGeneralSection } = await vite.ssrLoadModule(
    "/components/settings/WorkspaceGeneralSection.tsx"
  );
  root = createRoot(container);
  const rerender = () => act(async () => root.render(createElement(WorkspaceGeneralSection, {})));

  // 1. Default off on non-default team workspace; toggling ON adds admin's domain.
  await rerender();
  const toggle = findNode(container, (n) => propsOf(n).role === "switch");
  assert.ok(toggle, "admin with work email sees discovery switch");
  assert.equal(propsOf(toggle)["aria-checked"], false);
  assert.equal(propsOf(toggle).disabled, false);

  await act(async () => propsOf(toggle).onClick());
  assert.deepEqual(state.updates, [{ id: "w1", patch: { discoverable_domains: ["acme.com"] } }]);
  assert.equal(state.refreshes, 1);
  assert.equal(state.toasts.at(-1).title, "settingsPage.workspace.general.discoveryEnabled");

  // 2. Toggling OFF removes the domain.
  state.workspace = { ...state.workspace, discoverable_domains: ["acme.com"] };
  await rerender();
  const enabledToggle = findNode(container, (n) => propsOf(n).role === "switch");
  assert.equal(propsOf(enabledToggle)["aria-checked"], true);
  await act(async () => propsOf(enabledToggle).onClick());
  assert.deepEqual(state.updates.at(-1), { id: "w1", patch: { discoverable_domains: [] } });
  assert.equal(state.toasts.at(-1).title, "settingsPage.workspace.general.discoveryDisabled");

  // 3. Members see read-only disabled toggle.
  state.caps = { manage_settings: false };
  await rerender();
  assert.equal(propsOf(findNode(container, (n) => propsOf(n).role === "switch")).disabled, true);

  // 4. Personal/default workspace never shows domain discovery.
  state.caps = { manage_settings: true };
  state.workspace = { ...state.workspace, is_account_default: true, discoverable_domains: [] };
  await rerender();
  assert.equal(
    findNode(container, (n) => propsOf(n).role === "switch"),
    undefined
  );

  // 5. Cross-domain admin can disable another admin's enabled domain.
  state.email = "ada@gmail.com";
  state.workspace = {
    ...state.workspace,
    is_account_default: false,
    discoverable_domains: ["subsidiary.com"],
  };
  await rerender();
  assert.equal(
    findNode(container, (n) => propsOf(n).role === "switch"),
    undefined,
    "personal-email admin has no toggle to enable their own domain"
  );
  const disableBtn = findNode(
    container,
    (n) =>
      n.tagName === "BUTTON" &&
      n.textContent.trim() === "settingsPage.workspace.general.discoveryDisable"
  );
  assert.ok(disableBtn, "admin can disable existing domain from another admin");
  await act(async () => propsOf(disableBtn).onClick());
  assert.deepEqual(state.updates.at(-1), { id: "w1", patch: { discoverable_domains: [] } });
});

test("JoinYourTeamModal omits member PII for domain matches and always requests access instead of auto-joining", async (t) => {
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    delete globalThis.__joinModalTest;
  });
  installBrowserGlobals(t);
  const container = installHostDom(t);
  const state = { joined: [], requested: [], onRequested: [] };
  globalThis.__joinModalTest = state;

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-join-modal-privacy-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (k, p) => p ? k + "|" + JSON.stringify(p) : k });`,
      "/ui/dialog": DIALOG_MOCK,
      "/ui/useToast": `export const useToast = () => ({ toast() {} });`,
      "/services/WorkspacesService": `
        export const WorkspacesService = {
          join: async (id) => globalThis.__joinModalTest.joined.push(id),
          requestJoin: async (id) => globalThis.__joinModalTest.requested.push(id),
        };
      `,
      "/services/membershipActions": `export const afterWorkspaceJoined = async () => {};`,
    },
  });

  const { default: JoinYourTeamModal } = await vite.ssrLoadModule(
    "/components/JoinYourTeamModal.tsx"
  );

  const entries = [
    {
      source: "domain",
      // Even if a server sent mode: "join", domain discovery enforces request-only in v1.
      mode: "join",
      request_state: "none",
      invitation_id: null,
      workspace_id: "w-domain",
      workspace_name: "Acme Engineering",
      workspace_slug: "acme-eng",
      icon_url: "https://example.com/acme.png",
      matched_domain: "acme.com",
      role: "member",
      member_count: 14,
      members: [
        {
          name: "Secret Person",
          email: "secret@acme.com",
          image: "https://example.com/secret.png",
        },
      ],
      inviter_name: null,
      inviter_email: null,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(JoinYourTeamModal, {
      joinable: entries,
      domain: "acme.com",
      manual: true,
      onDismiss() {},
      onRequested() {},
    })
  );

  assert.ok(html.includes("Acme Engineering"));
  assert.ok(html.includes("https://example.com/acme.png"), "renders workspace icon");
  assert.ok(!html.includes("secret@acme.com"), "never leaks member email");
  assert.ok(!html.includes("secret.png"), "never renders member avatar");
  assert.ok(html.includes("workspaces.join.request"), "domain row shows Ask to join");
  assert.ok(html.includes("common.close"), "manual modal shows Close");

  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(JoinYourTeamModal, {
        joinable: entries,
        domain: "acme.com",
        onDismiss() {},
        onRequested: (id) => state.onRequested.push(id),
      })
    )
  );
  const askButton = findNode(
    container,
    (n) => n.tagName === "BUTTON" && n.textContent.trim() === "workspaces.join.request"
  );
  await act(async () => propsOf(askButton).onClick());
  assert.deepEqual(state.requested, ["w-domain"]);
  assert.deepEqual(state.joined, []);
  assert.deepEqual(state.onRequested, ["w-domain"]);
});

test("useJoinableWorkspaces suppresses domain auto-prompt for existing team members while keeping allJoinable browsable", async (t) => {
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    delete globalThis.__hookEntries;
  });
  installBrowserGlobals(t);
  const container = installHostDom(t);

  const domainEntry = {
    source: "domain",
    mode: "request",
    request_state: "none",
    invitation_id: null,
    workspace_id: "w-eng",
    workspace_name: "Engineering",
    workspace_slug: "eng",
    role: "member",
    member_count: 8,
    members: [],
    inviter_name: null,
    inviter_email: null,
  };
  const inviteEntry = {
    source: "invitation",
    mode: "join",
    request_state: "none",
    invitation_id: "inv-1",
    workspace_id: "w-design",
    workspace_name: "Design",
    workspace_slug: "design",
    role: "member",
    member_count: 4,
    members: [],
    inviter_name: "Grace",
    inviter_email: "grace@acme.com",
  };
  globalThis.__hookEntries = [domainEntry, inviteEntry];

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-joinable-hook-",
    mockModules: {
      "/services/WorkspacesService": `
        export const WorkspacesService = {
          listJoinable: async () => globalThis.__hookEntries,
        };
      `,
    },
  });

  const { useJoinableWorkspaces } = await vite.ssrLoadModule("/hooks/useJoinableWorkspaces.ts");
  let latest;
  function Harness(props) {
    latest = useJoinableWorkspaces(props.userId, props.enabled, props.options);
    return null;
  }

  root = createRoot(container);

  // While workspacesReady is false, pending stays true and auto-prompt stays empty.
  await act(async () =>
    root.render(
      createElement(Harness, {
        userId: "u1",
        enabled: true,
        options: { suppressDomainAutoPrompt: true, workspacesReady: false },
      })
    )
  );
  assert.equal(latest.pending, true);
  assert.deepEqual(latest.joinable, []);

  // Once workspacesReady is true with suppressDomainAutoPrompt: only invitations auto-prompt,
  // while allJoinable retains both entries for manual browsing in the switcher.
  await act(async () =>
    root.render(
      createElement(Harness, {
        userId: "u1",
        enabled: true,
        options: { suppressDomainAutoPrompt: true, workspacesReady: true },
      })
    )
  );
  assert.equal(latest.pending, false);
  assert.deepEqual(
    latest.joinable.map((e) => e.workspace_id),
    ["w-design"]
  );
  assert.deepEqual(
    latest.allJoinable.map((e) => e.workspace_id),
    ["w-eng", "w-design"]
  );
  assert.equal(latest.actionableCount, 2);

  // Dismissing clears the auto-prompt but keeps allJoinable intact.
  await act(async () => latest.dismiss());
  assert.deepEqual(latest.joinable, []);
  assert.equal(latest.allJoinable.length, 2);

  // Requesting marks pending and decrements actionableCount; removing drops the joined workspace.
  await act(async () => latest.markRequested("w-eng"));
  assert.equal(latest.actionableCount, 1);
  assert.equal(latest.allJoinable.find((e) => e.workspace_id === "w-eng").request_state, "pending");

  await act(async () => latest.removeEntry("w-design"));
  assert.deepEqual(
    latest.allJoinable.map((e) => e.workspace_id),
    ["w-eng"]
  );
  assert.equal(latest.actionableCount, 0);
});
