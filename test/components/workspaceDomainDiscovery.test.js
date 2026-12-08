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

const CLOUD_API_MOCK = `
  export class CloudApiError extends Error {
    constructor(message, status, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  globalThis.__CloudApiError = CloudApiError;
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
    emailVerified: true,
    discoverySupported: true,
    loaded: true,
    emptyWorkspaces: false,
    refuseDiscovery: false,
    legacyCreateResponse: false,
    calls: [],
    active: [],
    toasts: [],
  };
  globalThis.__createTest = state;

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-create-workspace-discovery-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (k, p) => p ? k + "|" + JSON.stringify(p) : k });`,
      "/hooks/useAuth": `export const useAuth = () => ({ user: { id: "u1", email: globalThis.__createTest.email, emailVerified: globalThis.__createTest.emailVerified } });`,
      "/services/cloudApi": CLOUD_API_MOCK,
      "/stores/workspaceStore": `
        export const useWorkspaceStore = (selector) => selector({
          loaded: globalThis.__createTest.loaded,
          workspaces: globalThis.__createTest.emptyWorkspaces
            ? []
            : [
                globalThis.__createTest.discoverySupported
                  ? { id: "w-default", discoverable_domains: [] }
                  : { id: "w-default" },
              ],
          // The API creates the workspace private when the email can't anchor discovery.
          createWorkspace: async (name, options) => {
            globalThis.__createTest.calls.push({ name, options });
            if (globalThis.__createTest.legacyCreateResponse) {
              return { id: "w-new", name };
            }
            const anchored = options?.discoverable && !globalThis.__createTest.refuseDiscovery;
            return { id: "w-new", name, discoverable_domains: anchored ? ["acme.com"] : [] };
          },
          setActiveWorkspaceId: (id) => globalThis.__createTest.active.push(id),
        });
      `,
      "/ui/dialog": DIALOG_MOCK,
      "/ui/useToast": `export const useToast = () => ({ toast: (v) => globalThis.__createTest.toasts.push(v) });`,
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
  assert.ok(
    !state.toasts.some((toast) => toast.description === "workspaces.create.discoverableRefused"),
    "no refusal notice when the API made it discoverable"
  );

  // Closing and reopening resets the checkbox back to unchecked.
  await renderDialog(false);
  await renderDialog(true);
  const reopenedCheckbox = findNode(container, (n) => propsOf(n).role === "checkbox");
  assert.equal(propsOf(reopenedCheckbox)["aria-checked"], false);

  // The "@" sits inside the isolate so right-to-left text can't pull it to the far side.
  assert.ok(container.textContent.includes('"domain":"\u2068@acme.com\u2069"'));

  // A domain the API won't advertise: one request, workspace created private, single combined notice.
  state.refuseDiscovery = true;
  state.calls = [];
  state.toasts = [];
  await act(async () => propsOf(reopenedCheckbox).onClick());
  const reopenedForm = findNode(container, (n) => n.tagName === "FORM");
  await act(async () => propsOf(reopenedForm).onSubmit({ preventDefault() {} }));
  assert.deepEqual(state.calls, [{ name: "Acme Corp", options: { discoverable: true } }]);
  assert.deepEqual(state.active.at(-1), "w-new");
  assert.equal(
    state.toasts.length,
    1,
    "emits a single combined toast rather than two stacked toasts"
  );
  assert.equal(state.toasts[0].description, "workspaces.create.discoverableRefused");
  assert.equal(state.toasts[0].duration, 6000);
  state.refuseDiscovery = false;

  // Empty workspace store (first-workspace creation): discovery checkbox renders once loaded,
  // and a legacy API response omitting discoverable_domains keeps the normal created toast.
  state.emptyWorkspaces = true;
  state.loaded = false;
  await renderDialog(false);
  await renderDialog(true);
  assert.equal(
    findNode(container, (n) => propsOf(n).role === "checkbox"),
    undefined,
    "unloaded empty workspace list waits before assuming discovery support"
  );
  state.loaded = true;
  await renderDialog(false);
  await renderDialog(true);
  const firstWorkspaceCheckbox = findNode(container, (n) => propsOf(n).role === "checkbox");
  assert.ok(firstWorkspaceCheckbox, "loaded empty workspace list shows discovery opt-in");
  state.legacyCreateResponse = true;
  state.toasts = [];
  await act(async () => propsOf(firstWorkspaceCheckbox).onClick());
  const legacyForm = findNode(container, (n) => n.tagName === "FORM");
  await act(async () => propsOf(legacyForm).onSubmit({ preventDefault() {} }));
  assert.ok(
    state.toasts[0].description.startsWith("workspaces.created.description"),
    "legacy API response omitting discoverable_domains does not emit refusal toast"
  );
  state.legacyCreateResponse = false;
  state.emptyWorkspaces = false;

  const hidden = async (label) => {
    await renderDialog(false);
    await renderDialog(true);
    assert.equal(
      findNode(container, (n) => propsOf(n).role === "checkbox"),
      undefined,
      label
    );
  };

  state.email = "ada@gmail.com";
  await hidden("personal domain");
  state.email = "x1y2@privaterelay.appleid.com";
  await hidden("Apple Hide My Email");
  state.email = "alias@sub.mozmail.com";
  await hidden("privacy relay subdomain");
  state.email = "ada@acme.com";
  state.emailVerified = false;
  await hidden("unverified email");
  state.emailVerified = true;
  state.discoverySupported = false;
  await hidden("API without discovery");
});

test("WorkspaceGeneralSection manages opt-in domain discovery with strict guardrails", async (t) => {
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    delete globalThis.__genTest;
  });
  const focusListeners = new Set();
  installBrowserGlobals(t, {
    window: {
      addEventListener: (type, listener) => type === "focus" && focusListeners.add(listener),
      removeEventListener: (type, listener) => focusListeners.delete(listener),
    },
  });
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
    // What the server holds, read fresh before every change.
    serverDomains: null,
    refreshError: false,
    isOfflineAccount: false,
    refuseUpdate: null,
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
            if (globalThis.__genTest.refuseUpdate) {
              throw new globalThis.__CloudApiError("refused", 400, globalThis.__genTest.refuseUpdate);
            }
            return { ...globalThis.__genTest.workspace, ...patch };
          },
        };
      `,
      "/services/cloudApi": CLOUD_API_MOCK,
      "/stores/workspaceStore": `
        const state = () => ({
          refresh: async () => { globalThis.__genTest.refreshes += 1; },
          error: globalThis.__genTest.refreshError,
          workspaces: [
            globalThis.__genTest.serverDomains
              ? { ...globalThis.__genTest.workspace, discoverable_domains: globalThis.__genTest.serverDomains }
              : globalThis.__genTest.workspace,
          ],
        });
        export const useWorkspaceStore = (selector) => selector(state());
        useWorkspaceStore.getState = state;
      `,
      "/hooks/useAuth": `export const useAuth = () => ({ user: { id: "u1", name: "Ada", email: globalThis.__genTest.email, emailVerified: true }, isOfflineAccount: globalThis.__genTest.isOfflineAccount });`,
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
  assert.deepEqual(state.updates, [
    {
      id: "w1",
      patch: { discoverable_domains: ["acme.com"], expected_discoverable_domains: [] },
    },
  ]);
  assert.equal(state.refreshes, 2, "reads the list fresh before the change and after it");
  assert.equal(state.toasts.at(-1).title, "settingsPage.workspace.general.discoveryEnabled");

  // 1b. Another admin's domain added since this page loaded is kept, not overwritten.
  state.serverDomains = ["subsidiary.com"];
  await act(async () => propsOf(toggle).onClick());
  assert.deepEqual(state.updates.at(-1), {
    id: "w1",
    patch: {
      discoverable_domains: ["subsidiary.com", "acme.com"],
      expected_discoverable_domains: ["subsidiary.com"],
    },
  });
  state.serverDomains = null;

  // 1b2. A failed pre-write refresh aborts instead of patching from stale local state,
  // and does not fire a redundant second refresh in the error handler.
  state.refreshError = true;
  const updatesBeforeError = state.updates.length;
  const refreshesBeforeError = state.refreshes;
  await act(async () => propsOf(toggle).onClick());
  assert.equal(state.updates.length, updatesBeforeError, "never sends PATCH after failed refresh");
  assert.equal(
    state.refreshes - refreshesBeforeError,
    1,
    "skips post-error refresh when pre-write refresh itself failed"
  );
  assert.equal(state.toasts.at(-1).variant, "destructive");
  state.refreshError = false;

  // 1c. Every refusal shows translated copy, not the server's English message, and re-reads the
  // workspace so a stale view (another admin's change, Require SSO turned on) corrects itself.
  for (const [code, key] of [
    ["domain_not_owned", "discoveryNotAllowed"],
    ["invalid_discovery_domain", "discoveryNotAllowed"],
    ["sso_enforced", "discoverySsoEnforced"],
    ["SSO_REQUIRED", "discoverySsoRequired"],
    ["discoverable_domains_conflict", "discoveryConflict"],
    ["too_many_domains", "discoveryTooMany"],
    ["default_workspace", "discoveryDefaultWorkspace"],
  ]) {
    state.refuseUpdate = code;
    const refreshesBefore = state.refreshes;
    await act(async () => propsOf(toggle).onClick());
    assert.equal(state.toasts.at(-1).description, `settingsPage.workspace.general.${key}`, code);
    assert.equal(state.refreshes - refreshesBefore, 2, `${code}: re-reads before and after`);
  }
  state.refuseUpdate = null;

  // 2. Toggling OFF removes the domain.
  state.workspace = { ...state.workspace, discoverable_domains: ["acme.com"] };
  await rerender();
  const enabledToggle = findNode(container, (n) => propsOf(n).role === "switch");
  assert.equal(propsOf(enabledToggle)["aria-checked"], true);
  await act(async () => propsOf(enabledToggle).onClick());
  assert.deepEqual(state.updates.at(-1), {
    id: "w1",
    patch: { discoverable_domains: [], expected_discoverable_domains: ["acme.com"] },
  });
  assert.equal(state.toasts.at(-1).title, "settingsPage.workspace.general.discoveryDisabled");

  // 2b. An Enterprise workspace that requires SSO: the domain can't be turned on, but a listed
  // one can still be turned off, and the page re-reads the workspace when it opens or regains focus.
  state.workspace = {
    ...state.workspace,
    plan: "enterprise",
    status: "active",
    require_sso: true,
    discoverable_domains: [],
  };
  const refreshesBeforeSso = state.refreshes;
  await rerender();
  assert.equal(state.refreshes - refreshesBeforeSso, 1, "re-reads on open");
  await act(async () => {
    for (const listener of focusListeners) listener();
  });
  assert.equal(state.refreshes - refreshesBeforeSso, 2, "re-reads on focus");
  const ssoToggle = findNode(container, (n) => propsOf(n).role === "switch");
  assert.equal(propsOf(ssoToggle).disabled, true, "can't turn discovery on under SSO");
  assert.ok(container.textContent.includes("settingsPage.workspace.general.discoverySsoEnforced"));
  state.workspace = { ...state.workspace, discoverable_domains: ["acme.com", "subsidiary.com"] };
  await rerender();
  assert.equal(
    propsOf(findNode(container, (n) => propsOf(n).role === "switch")).disabled,
    false,
    "a domain left on can still be turned off"
  );
  assert.ok(
    findNode(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        n.textContent.trim() === "settingsPage.workspace.general.discoveryDisable"
    ),
    "other listed domains can still be removed"
  );
  // A trial counts as entitled; a lapsed plan doesn't enforce SSO.
  state.workspace = { ...state.workspace, status: "canceled", discoverable_domains: [] };
  await rerender();
  assert.equal(propsOf(findNode(container, (n) => propsOf(n).role === "switch")).disabled, false);
  state.workspace = {
    ...state.workspace,
    plan: "free",
    status: "active",
    require_sso: false,
    discoverable_domains: ["acme.com"],
  };

  // 3. Members see a read-only disabled toggle when enabled, and no section when discovery is off.
  state.caps = { manage_settings: false };
  await rerender();
  assert.equal(propsOf(findNode(container, (n) => propsOf(n).role === "switch")).disabled, true);
  state.workspace = { ...state.workspace, discoverable_domains: [] };
  await rerender();
  assert.equal(
    findNode(container, (n) => propsOf(n).role === "switch"),
    undefined,
    "non-admin does not see an empty discovery section"
  );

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
  assert.deepEqual(state.updates.at(-1), {
    id: "w1",
    patch: { discoverable_domains: [], expected_discoverable_domains: ["subsidiary.com"] },
  });
  assert.ok(
    state.toasts.at(-1).title.startsWith("settingsPage.workspace.general.discoveryDomainRemoved"),
    "names the domain that was turned off, not discovery as a whole"
  );

  // 6. An API that predates discovery leaves the field off: no section to toggle in vain.
  state.email = "ada@acme.com";
  const { discoverable_domains: _omitted, ...legacyWorkspace } = state.workspace;
  state.workspace = legacyWorkspace;
  await rerender();
  assert.equal(
    findNode(container, (n) => propsOf(n).role === "switch"),
    undefined
  );
});

test("JoinYourTeamModal omits member PII for domain matches and asks to join them", async (t) => {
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
      "/services/cloudApi": CLOUD_API_MOCK,
      "/services/WorkspacesService": `
        export const WorkspacesService = {
          join: async (id) => {
            if (globalThis.__joinModalTest.joinError) {
              throw globalThis.__joinModalTest.joinError;
            }
            globalThis.__joinModalTest.joined.push(id);
          },
          requestJoin: async (id) => {
            if (globalThis.__joinModalTest.requestError) {
              throw globalThis.__joinModalTest.requestError;
            }
            globalThis.__joinModalTest.requested.push(id);
          },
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
      mode: "request",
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
  assert.ok(html.includes("\u2068@acme.com\u2069"), "the @ sits inside the isolate");

  // An invitation still shows who is inside, and a mixed list explains both kinds of row.
  const invitation = {
    ...entries[0],
    source: "invitation",
    mode: "join",
    invitation_id: "inv-1",
    workspace_id: "w-invite",
    workspace_name: "Design",
    matched_domain: null,
    members: [{ name: "Grace", email: "grace@acme.com", image: "https://example.com/grace.png" }],
    inviter_name: "Grace",
    inviter_email: "grace@acme.com",
  };
  const mixed = renderToStaticMarkup(
    createElement(JoinYourTeamModal, {
      joinable: [invitation, entries[0]],
      domain: "acme.com",
      onDismiss() {},
      onRequested() {},
    })
  );
  assert.ok(mixed.includes("grace.png"), "invitation rows keep their member avatars");
  assert.ok(!mixed.includes("secret.png"), "domain rows still hide members");
  assert.ok(mixed.includes("workspaces.join.mixedDescription"));
  assert.ok(mixed.includes("workspaces.join.join"), "the invitation joins directly");

  // A request made before an admin turned discovery off stays listed as pending, with no
  // matched domain: the headline falls back to the user's own domain, then to the generic copy.
  const leftover = { ...entries[0], request_state: "pending", matched_domain: null };
  const pendingHtml = renderToStaticMarkup(
    createElement(JoinYourTeamModal, {
      joinable: [leftover],
      domain: "acme.com",
      manual: true,
      onDismiss() {},
      onRequested() {},
    })
  );
  assert.ok(pendingHtml.includes("workspaces.join.requested"), "shows Requested, no button");
  assert.ok(!pendingHtml.includes(">workspaces.join.request<"), "offers no second request");
  assert.ok(pendingHtml.includes("\u2068@acme.com\u2069"));
  const noDomainHtml = renderToStaticMarkup(
    createElement(JoinYourTeamModal, {
      joinable: [leftover],
      domain: null,
      manual: true,
      onDismiss() {},
      onRequested() {},
    })
  );
  assert.ok(noDomainHtml.includes("workspaces.join.descriptionFallback"));
  assert.ok(noDomainHtml.includes("workspaces.join.title"));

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

  // A 404 on requestJoin triggers onReload so stale non-discoverable rows drop out.
  let reloads = 0;
  state.requestError = new globalThis.__CloudApiError("Workspace is not open to requests", 404);
  await act(async () =>
    root.render(
      createElement(JoinYourTeamModal, {
        joinable: entries,
        domain: "acme.com",
        onDismiss() {},
        onRequested() {},
        onReload: () => (reloads += 1),
      })
    )
  );
  await act(async () => propsOf(askButton).onClick());
  assert.equal(reloads, 1);
  state.requestError = null;

  // Joining an invitation calls onJoined without calling onDismiss (so untouched rows stay undismissed).
  let dismissedOnJoin = 0;
  const joinedIds = [];
  await act(async () =>
    root.render(
      createElement(JoinYourTeamModal, {
        joinable: [invitation, entries[0]],
        domain: "acme.com",
        onDismiss: () => (dismissedOnJoin += 1),
        onRequested() {},
        onJoined: ({ workspaceId }) => joinedIds.push(workspaceId),
        onReload: () => (reloads += 1),
      })
    )
  );
  const joinBtn = findNode(
    container,
    (n) => n.tagName === "BUTTON" && n.textContent.trim() === "workspaces.join.join"
  );
  await act(async () => propsOf(joinBtn).onClick());
  assert.deepEqual(joinedIds, ["w-invite"]);
  assert.equal(dismissedOnJoin, 0, "joining one invitation must not dismiss untouched entries");

  // A 404 or 403 on join (revoked/expired invitation) triggers onReload to prune stale rows.
  for (const status of [404, 403]) {
    const reloadsBefore = reloads;
    state.joinError = new globalThis.__CloudApiError("Invitation expired", status);
    await act(async () => propsOf(joinBtn).onClick());
    assert.equal(reloads - reloadsBefore, 1, `status ${status} reloads joinable list`);
  }
  state.joinError = null;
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
      "/services/cloudApi": CLOUD_API_MOCK,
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

  // The dismissed invitation stays browsable but stops counting toward the badge.
  assert.equal(latest.actionableCount, 1);

  // Requesting marks pending and decrements actionableCount; removing drops the joined workspace.
  await act(async () => latest.markRequested("w-eng"));
  assert.equal(latest.actionableCount, 0);
  assert.equal(latest.allJoinable.find((e) => e.workspace_id === "w-eng").request_state, "pending");

  await act(async () => latest.removeEntry("w-design"));
  assert.deepEqual(
    latest.allJoinable.map((e) => e.workspace_id),
    ["w-eng"]
  );

  // A request approved since the list loaded: the workspace is now the user's, so it drops out.
  await act(async () =>
    root.render(
      createElement(Harness, {
        userId: "u1",
        enabled: true,
        options: { workspacesReady: true, memberWorkspaceIds: ["w-eng"] },
      })
    )
  );
  assert.deepEqual(latest.allJoinable, []);

  // Another account never sees this one's list, even before its own check answers.
  let answer;
  globalThis.__hookEntries = new Promise((resolve) => {
    answer = resolve;
  });
  await act(async () =>
    root.render(createElement(Harness, { userId: "u2", enabled: true, options: {} }))
  );
  assert.deepEqual(latest.allJoinable, []);
  assert.equal(latest.pending, true);
  await act(async () => answer([inviteEntry]));
  assert.deepEqual(
    latest.allJoinable.map((e) => e.workspace_id),
    ["w-design"]
  );

  // A leftover pending request (discovery since turned off) is context: no prompt, no badge.
  const leftoverEntry = {
    ...domainEntry,
    workspace_id: "w-old",
    request_state: "pending",
    matched_domain: null,
  };
  globalThis.__hookEntries = [leftoverEntry];
  await act(async () => latest.reload());
  assert.deepEqual(latest.joinable, []);
  assert.equal(latest.actionableCount, 0);
  assert.deepEqual(
    latest.allJoinable.map((e) => e.workspace_id),
    ["w-old"]
  );

  // Reloading keeps the current list on screen until the new answer arrives.
  globalThis.__hookEntries = new Promise((resolve) => {
    answer = resolve;
  });
  await act(async () => latest.reload());
  assert.equal(latest.allJoinable.length, 1);
  await act(async () => answer([]));
  assert.deepEqual(latest.allJoinable, []);

  // closePrompt hides the current auto-prompt without persisting dismissals or zeroing the badge.
  globalThis.__hookEntries = [domainEntry, inviteEntry];
  await act(async () =>
    root.render(createElement(Harness, { userId: "u3", enabled: true, options: {} }))
  );
  assert.equal(latest.joinable.length, 2);
  assert.equal(latest.actionableCount, 2);
  await act(async () => latest.closePrompt());
  assert.deepEqual(latest.joinable, []);
  assert.equal(latest.actionableCount, 2, "untouched entries keep their switcher badge");
  assert.equal(localStorage.getItem("workspaces.joinPromptDismissed.u3"), null);

  // Disabling resets checkedUserId so re-enabling holds pending until the new fetch resolves.
  await act(async () =>
    root.render(createElement(Harness, { userId: "u3", enabled: false, options: {} }))
  );
  globalThis.__hookEntries = new Promise((resolve) => {
    answer = resolve;
  });
  await act(async () =>
    root.render(createElement(Harness, { userId: "u3", enabled: true, options: {} }))
  );
  assert.equal(latest.pending, true, "re-enabling holds pending while listJoinable is in flight");
  await act(async () => answer([]));
  assert.equal(latest.pending, false);
});

test("useJoinableWorkspaces retries after AUTH_CONTEXT_UNVALIDATED once auth commits and never deadlocks", async (t) => {
  let root;
  t.after(async () => {
    if (root) await act(async () => root.unmount());
    delete globalThis.__authRecoveryTest;
  });
  installBrowserGlobals(t);
  const container = installHostDom(t);

  const authListeners = new Set();
  const state = {
    validatedGen: null,
    calls: 0,
    mode: "unvalidated_then_ok",
    notify() {
      for (const listener of authListeners) listener();
    },
  };
  globalThis.__authRecoveryTest = { state, authListeners };

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-joinable-auth-recovery-",
    mockModules: {
      "/lib/authRequestContext": `
        export const getValidatedAuthGeneration = () => globalThis.__authRecoveryTest.state.validatedGen;
        export const subscribeAuthRequestContext = (listener) => {
          globalThis.__authRecoveryTest.authListeners.add(listener);
          return () => globalThis.__authRecoveryTest.authListeners.delete(listener);
        };
      `,
      "/services/WorkspacesService": `
        export const WorkspacesService = {
          listJoinable: async () => {
            const s = globalThis.__authRecoveryTest.state;
            s.calls += 1;
            if (s.mode === "always_unvalidated" || s.validatedGen === null) {
              throw Object.assign(new Error("Unvalidated"), { code: "AUTH_CONTEXT_UNVALIDATED" });
            }
            return [{
              source: "invitation",
              mode: "join",
              request_state: "none",
              invitation_id: "inv-1",
              workspace_id: "w-1",
              workspace_name: "Acme",
              workspace_slug: "acme",
              role: "member",
              member_count: 2,
              members: [],
              inviter_name: "Ada",
              inviter_email: "ada@acme.com",
            }];
          },
        };
      `,
    },
  });

  const { useJoinableWorkspaces } = await vite.ssrLoadModule("/hooks/useJoinableWorkspaces.ts");
  let latest;
  function Harness(props) {
    latest = useJoinableWorkspaces(props.userId, props.enabled);
    return null;
  }

  root = createRoot(container);

  // 1. Initial call rejects with AUTH_CONTEXT_UNVALIDATED while auth is unvalidated:
  // pending stays true until auth commits, then automatically retries and resolves.
  await act(async () => root.render(createElement(Harness, { userId: "u1", enabled: true })));
  assert.equal(state.calls, 1);
  assert.equal(latest.pending, true, "holds pending while waiting for auth validation");

  await act(async () => {
    state.validatedGen = 3;
    state.notify();
  });
  assert.equal(state.calls, 2, "re-runs listJoinable once auth validates");
  assert.equal(latest.pending, false, "clears pending after post-validation fetch succeeds");
  assert.deepEqual(
    latest.allJoinable.map((e) => e.workspace_id),
    ["w-1"]
  );

  // 2. If listJoinable keeps rejecting even with a validated generation, retries once then settles
  // pending to false so the modal gate can never deadlock.
  state.mode = "always_unvalidated";
  state.calls = 0;
  await act(async () => root.render(createElement(Harness, { userId: "u2", enabled: true })));
  assert.equal(state.calls, 2, "retries once for the validated generation then stops");
  assert.equal(latest.pending, false, "never deadlocks pending on persistent rejection");
});
