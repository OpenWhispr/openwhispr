const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/lib/settingsNav.ts");

const ids = (nav, group) => nav.filter((entry) => !group || entry.group === group).map((e) => e.id);

const SIGNED_IN_ADMIN = { isSignedIn: true, hasWorkspace: true, canManageSettings: true };
const SIGNED_IN_MEMBER = { isSignedIn: true, hasWorkspace: true, canManageSettings: false };

test("signed out shows no workspace group", async () => {
  const { buildSettingsNav } = await load();

  const nav = buildSettingsNav({
    isSignedIn: false,
    hasWorkspace: false,
    canManageSettings: false,
  });

  assert.deepEqual(ids(nav, "workspace"), []);
  assert.deepEqual(ids(nav), [
    "account",
    "general",
    "toneStyle",
    "hotkeys",
    "plansBilling",
    "speechToText",
    "llms",
    "privacyData",
    "system",
    "help",
  ]);
});

test("member sees General, People, Teamspaces and Plan & Billing, no Developer", async () => {
  const { buildSettingsNav } = await load();

  const nav = buildSettingsNav(SIGNED_IN_MEMBER);

  assert.deepEqual(ids(nav, "workspace"), [
    "workspaceGeneral",
    "workspacePeople",
    "workspaceTeamspaces",
    "plansBilling",
  ]);
});

test("everyone with a workspace sees Teamspaces, in order", async () => {
  const { buildSettingsNav } = await load();

  // Teamspaces needs no capability: members read the list and join open ones.
  for (const canManageSettings of [false, true]) {
    const nav = buildSettingsNav({ isSignedIn: true, hasWorkspace: true, canManageSettings });

    assert.deepEqual(
      ids(nav, "workspace").slice(0, 3),
      ["workspaceGeneral", "workspacePeople", "workspaceTeamspaces"],
      `canManageSettings: ${canManageSettings}`
    );
  }

  for (const input of [
    { isSignedIn: true, hasWorkspace: false, canManageSettings: true },
    { isSignedIn: false, hasWorkspace: false, canManageSettings: false },
  ]) {
    assert.ok(!ids(buildSettingsNav(input)).includes("workspaceTeamspaces"));
  }
});

test("admin sees Developer last in the workspace group", async () => {
  const { buildSettingsNav } = await load();

  const nav = buildSettingsNav(SIGNED_IN_ADMIN);

  assert.deepEqual(ids(nav, "workspace"), [
    "workspaceGeneral",
    "workspacePeople",
    "workspaceTeamspaces",
    "plansBilling",
    "workspaceDeveloper",
  ]);
  assert.deepEqual(
    nav.map((entry) => entry.group),
    [
      "account",
      "account",
      "account",
      "account",
      "workspace",
      "workspace",
      "workspace",
      "workspace",
      "workspace",
      "aiModels",
      "aiModels",
      "system",
      "system",
      "system",
    ]
  );
});

test("no workspace yet shows General and Plan & Billing in the workspace group", async () => {
  const { buildSettingsNav } = await load();

  const nav = buildSettingsNav({ isSignedIn: true, hasWorkspace: false, canManageSettings: true });

  assert.deepEqual(ids(nav, "workspace"), ["workspaceGeneral", "plansBilling"]);
});

test("signed in, Plan & Billing moves from Account to the workspace", async () => {
  const { buildSettingsNav } = await load();

  assert.ok(!ids(buildSettingsNav(SIGNED_IN_MEMBER), "account").includes("plansBilling"));
  assert.ok(
    ids(
      buildSettingsNav({ isSignedIn: false, hasWorkspace: false, canManageSettings: false }),
      "account"
    ).includes("plansBilling")
  );
});

test("Tone & Style sits right after Preferences", async () => {
  const { buildSettingsNav } = await load();

  const nav = ids(buildSettingsNav(SIGNED_IN_MEMBER));

  assert.equal(nav[nav.indexOf("general") + 1], "toneStyle");
  assert.deepEqual(ids(buildSettingsNav(SIGNED_IN_MEMBER), "account"), [
    "account",
    "general",
    "toneStyle",
    "hotkeys",
  ]);
});

test("legacy workspace deep link opens General", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();

  const nav = buildSettingsNav(SIGNED_IN_MEMBER);

  assert.equal(resolveSettingsSection("workspace", nav), "workspaceGeneral");
});

test("hidden Developer falls back to General", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();

  assert.equal(
    resolveSettingsSection("workspaceDeveloper", buildSettingsNav(SIGNED_IN_MEMBER)),
    "workspaceGeneral"
  );
  assert.equal(
    resolveSettingsSection(
      "workspacePeople",
      buildSettingsNav({ isSignedIn: true, hasWorkspace: false, canManageSettings: false })
    ),
    "workspaceGeneral"
  );
  // Signed out there is no workspace group at all.
  assert.equal(
    resolveSettingsSection(
      "workspace",
      buildSettingsNav({ isSignedIn: false, hasWorkspace: false, canManageSettings: false })
    ),
    "account"
  );
});

test("a deep link without a workspace lands on the workspace group", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();

  const noWorkspace = buildSettingsNav({
    isSignedIn: true,
    hasWorkspace: false,
    canManageSettings: false,
  });

  assert.equal(resolveSettingsSection("workspaceTeamspaces", noWorkspace), "workspaceGeneral");
  assert.equal(
    resolveSettingsSection("workspaceTeamspaces", buildSettingsNav(SIGNED_IN_MEMBER)),
    "workspaceTeamspaces"
  );
  // Signed out there is no workspace group to land in.
  assert.equal(
    resolveSettingsSection(
      "workspaceTeamspaces",
      buildSettingsNav({ isSignedIn: false, hasWorkspace: false, canManageSettings: false })
    ),
    "account"
  );
});

test("legacy AI aliases still resolve", async () => {
  const { buildSettingsNav, resolveSettingsSection, LEGACY_SUB_TAB } = await load();

  const nav = buildSettingsNav(SIGNED_IN_ADMIN);

  assert.equal(resolveSettingsSection("agentMode", nav), "llms");
  assert.equal(resolveSettingsSection("transcription", nav), "speechToText");
  assert.equal(resolveSettingsSection("permissions", nav), "privacyData");
  assert.equal(resolveSettingsSection("plansBilling", nav), "plansBilling");
  assert.equal(resolveSettingsSection(undefined, nav), "account");
  assert.equal(resolveSettingsSection("noSuchSection", nav), "account");
  assert.equal(LEGACY_SUB_TAB.agentMode, "chatIntelligence");
});

test("a meeting's refusal opens Speech-to-Text on its Note Recording tab", async () => {
  const nav = await load();
  const { isProviderSettingsTarget } = await import("../../src/helpers/providerHttpErrors.js");

  assert.equal(isProviderSettingsTarget("noteRecording"), true);
  assert.equal(nav.SECTION_ALIASES.noteRecording, "speechToText");
  assert.equal(nav.LEGACY_SUB_TAB.noteRecording, "noteRecording");
});

test("desktop model guidance opens the effective assistant's local model picker", async () => {
  const nav = await load();
  const { isProviderSettingsTarget } = await import("../../src/helpers/providerHttpErrors.js");
  for (const [target, tab] of [
    ["dictationAgent", "dictationAgent"],
    ["agentMode", "chatIntelligence"],
  ]) {
    assert.equal(isProviderSettingsTarget(target), true);
    assert.equal(nav.SECTION_ALIASES[target], "llms");
    assert.equal(nav.LEGACY_SUB_TAB[target], tab);
  }
});

test("dictationCleanup opens LLMs on its Dictation Cleanup tab", async () => {
  const nav = await load();
  const { isProviderSettingsTarget } = await import("../../src/helpers/providerHttpErrors.js");

  assert.equal(isProviderSettingsTarget("dictationCleanup"), true);
  assert.equal(nav.SECTION_ALIASES.dictationCleanup, "llms");
  assert.equal(nav.LEGACY_SUB_TAB.dictationCleanup, "dictationCleanup");
});

const BILLING_WORKSPACE_ID = "3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b";

test("parsePlansBillingTarget: plansBilling is Personal, a workspace target names its id", async () => {
  const { parsePlansBillingTarget } = await load();
  assert.deepEqual(parsePlansBillingTarget("plansBilling"), { kind: "personal" });
  assert.deepEqual(parsePlansBillingTarget(`plansBilling:workspace:${BILLING_WORKSPACE_ID}`), {
    kind: "workspace",
    workspaceId: BILLING_WORKSPACE_ID,
  });
  assert.equal(parsePlansBillingTarget("llms"), null);
  assert.equal(parsePlansBillingTarget(undefined), null);
  assert.equal(parsePlansBillingTarget("plansBilling:workspace:nope"), null);
});

test("a workspace billing target resolves to the plansBilling section", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();
  const nav = buildSettingsNav(SIGNED_IN_MEMBER);
  assert.equal(
    resolveSettingsSection(`plansBilling:workspace:${BILLING_WORKSPACE_ID}`, nav),
    "plansBilling"
  );
});

test("Get help is the last system page for everyone, and old support links land on it", async () => {
  const { buildSettingsNav, resolveSettingsSection } = await load();

  for (const input of [
    { isSignedIn: false, hasWorkspace: false, canManageSettings: false },
    SIGNED_IN_MEMBER,
  ]) {
    const nav = buildSettingsNav(input);
    assert.equal(nav.at(-1).id, "help");
    for (const requested of ["help", "support", "feedback"]) {
      assert.equal(resolveSettingsSection(requested, nav), "help");
    }
  }
});
