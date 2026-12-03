const test = require("node:test");
const assert = require("node:assert/strict");
const { act } = require("react");
const { managedPolicy } = require("../helpers/harness/policyFixtures");
const { mountSettingsPanel } = require("../lib/settingsPanelHarness");

const modulePath = "/components/EnterpriseSection.tsx";
const props = {
  currentProvider: "bedrock",
  reasoningModel: "",
  setReasoningModel: () => {},
  setLocalReasoningProvider: () => {},
};
const tabs = (panel) => panel.find((node) => Array.isArray(node.props?.providers))[0]?.props;

test("Anthropic-only members can select approved models and never see a key setup", async (t) => {
  const models = ["claude-haiku-4-5", "claude-sonnet-4-5"];
  const workspaceId = "test-workspace";
  const panel = await mountSettingsPanel(t, {
    module: "/components/settings/InferenceConfigEditor.tsx",
    props: { scope: "dictationCleanup" },
    secrets: { anthropicApiKey: "saved-personal-value" },
    policy: {
      status: "managed",
      policy: managedPolicy({
        llm: { allowedModes: ["enterprise"], allowedEnterpriseProviders: ["anthropic"] },
      }),
    },
  });
  const { useEnterpriseIdentityStore } = await panel.vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const config = {
    workspaceId,
    version: 1,
    generation: 3,
    providers: [
      {
        provider: "anthropic",
        mode: "managed_required",
        allowManualSetup: false,
        version: 2,
        config: { allowedModels: models, scopeDefaults: { dictationCleanup: models[0] } },
      },
    ],
  };
  const picker = () => panel.find((node) => typeof node.props?.onValueChange === "function");
  const setupControls = () =>
    panel.find(
      (node) =>
        node.type === "input" || node.props?.getConfig || node.props?.setLocalReasoningProvider
    );
  await act(() =>
    useEnterpriseIdentityStore.setState({
      accountId: "member",
      authGeneration: 1,
      workspaceId,
      status: "ready",
      config,
    })
  );
  assert.deepEqual(
    picker().map((node) => node.props.value),
    [models[0]]
  );
  assert.deepEqual(
    panel
      .find(
        (node) => node.props?.children === node.props?.value && models.includes(node.props?.value)
      )
      .map((node) => node.props.value),
    models
  );
  await panel.choose(models[1]);
  assert.equal(picker()[0].props.value, models[1]);
  assert.deepEqual(setupControls(), []);
  assert.deepEqual(panel.requests(), []);

  await act(() => useEnterpriseIdentityStore.setState({ config: { ...config, providers: [] } }));
  assert.equal(panel.find((node) => node.props?.role === "alert").length, 1);
  assert.deepEqual(picker(), []);
  assert.deepEqual(setupControls(), []);
});

test("personal setup is not offered, and cannot strand a member, under an Anthropic-only policy", async (t) => {
  const panel = await mountSettingsPanel(t, {
    module: "/components/settings/InferenceConfigEditor.tsx",
    props: { scope: "dictationCleanup" },
    settings: { enterpriseSetupMode: "manual" },
    policy: {
      status: "managed",
      policy: managedPolicy({
        llm: { allowedModes: ["enterprise"], allowedEnterpriseProviders: ["anthropic"] },
      }),
    },
  });
  const { useEnterpriseIdentityStore } = await panel.vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  await act(() =>
    useEnterpriseIdentityStore.setState({
      accountId: "member",
      authGeneration: 1,
      workspaceId: "test-workspace",
      status: "ready",
      config: {
        workspaceId: "test-workspace",
        version: 1,
        generation: 1,
        providers: [
          {
            provider: "anthropic",
            mode: "managed_default",
            allowManualSetup: true,
            version: 1,
            config: {
              allowedModels: ["claude-haiku-4-5"],
              scopeDefaults: { dictationCleanup: "claude-haiku-4-5" },
            },
          },
        ],
      },
    })
  );
  assert.equal(panel.find((node) => node.props?.role === "alert").length, 0);
  assert.deepEqual(
    panel
      .find((node) => typeof node.props?.onValueChange === "function")
      .map((node) => node.props.value),
    ["claude-haiku-4-5"],
    "a member who once chose personal setup still gets the approved model"
  );
  assert.deepEqual(
    panel.find(
      (node) =>
        node.props?.children === "settingsPage.aiModels.managedEnterprise.usePersonalSetup" &&
        node.props.onClick
    ),
    []
  );
});

test("managed workspaces only offer enterprise providers supported by desktop policy", async (t) => {
  const panel = await mountSettingsPanel(t, {
    module: modulePath,
    props,
    policy: {
      status: "managed",
      policy: managedPolicy({
        llm: { allowedModes: ["enterprise"], allowedEnterpriseProviders: ["bedrock", "azure"] },
      }),
    },
  });
  assert.deepEqual(
    tabs(panel).providers.map(({ id }) => id),
    ["bedrock"]
  );
  assert.equal(tabs(panel).selectedId, "bedrock");

  await panel.setPolicy({
    policy: managedPolicy({
      llm: { allowedModes: ["enterprise"], allowedEnterpriseProviders: ["azure"] },
    }),
  });
  assert.equal(tabs(panel), undefined);
});

test("unmanaged users can still select and configure Azure OpenAI", async (t) => {
  const selected = [];
  const panel = await mountSettingsPanel(t, {
    module: modulePath,
    props: { ...props, setLocalReasoningProvider: (provider) => selected.push(provider) },
    policy: { status: "unmanaged", policy: null },
  });
  await panel.selectTab("azure");
  assert.deepEqual(selected, ["azure"]);
  await panel.setProps({ currentProvider: "azure" });
  assert.equal(tabs(panel).selectedId, "azure");
  assert.equal(panel.find((node) => node.props?.provider === "azure").length, 1);
});

test("an Azure-only policy hides manual setup and preserves every scope for policy removal", async (t) => {
  const scopes = [
    ["dictationCleanup", "cleanup"],
    ["dictationAgent", "dictationAgent"],
    ["noteFormatting", "noteFormatting"],
    ["chatIntelligence", "chatAgent"],
    ["dictationTranslation", "translation"],
  ];
  const panel = await mountSettingsPanel(t, {
    module: "/components/settings/InferenceConfigEditor.tsx",
    props: { scope: "dictationCleanup" },
    settings: {
      enterpriseSetupMode: "manual",
      ...Object.fromEntries(
        scopes.flatMap(([, prefix]) => [
          [`${prefix}Mode`, "enterprise"],
          [`${prefix}Provider`, "azure"],
          [`${prefix}Model`, "personal-deployment"],
        ])
      ),
    },
    policy: { status: "unmanaged", policy: null },
  });
  const enterpriseSection = () =>
    panel.find((node) => typeof node.props?.currentProvider === "string")[0]?.props;

  for (const [scope, prefix] of scopes) {
    await panel.setProps({ scope });
    assert.equal(enterpriseSection().currentProvider, "azure", scope);
    await panel.setPolicy({
      status: "managed",
      policy: managedPolicy({
        llm: { allowedModes: ["enterprise"], allowedEnterpriseProviders: ["azure"] },
      }),
    });
    assert.equal(enterpriseSection(), undefined, scope);
    assert.equal(panel.state()[`${prefix}Provider`], "azure", scope);
    assert.equal(panel.state()[`${prefix}Model`], "personal-deployment", scope);
    await panel.setPolicy({ status: "unmanaged", policy: null });
    assert.equal(enterpriseSection().currentProvider, "azure", scope);
    assert.equal(enterpriseSection().reasoningModel, "personal-deployment", scope);
  }
});
