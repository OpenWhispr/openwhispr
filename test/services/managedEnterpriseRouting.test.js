const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const enTranslations = require("../../src/locales/en/translation.json");

const REASONING_RESTRICTED = enTranslations.common.policyAiProcessingRestricted;

const SCOPES = [
  "dictationCleanup",
  "dictationAgent",
  "noteFormatting",
  "chatIntelligence",
  "dictationTranslation",
];

const SCOPE_SETTINGS = [
  ["dictationCleanup", "cleanup"],
  ["dictationAgent", "dictationAgent"],
  ["noteFormatting", "noteFormatting"],
  ["chatIntelligence", "chatAgent"],
  ["dictationTranslation", "translation"],
];

const MANAGED_MODEL = "anthropic.claude-sonnet-4-20250514-v1:0";

for (const scenario of [
  "upgrade",
  "late import",
  "explicit modes",
  "named profile",
  "incomplete pair",
]) {
  test(`enterprise credentials retain their prior auth method on ${scenario}`, async (t) => {
    const initialStorage = { enterpriseSetupMode: "manual" };
    if (scenario === "explicit modes") {
      Object.assign(initialStorage, { bedrockAuthMode: "sso", vertexAuthMode: "adc" });
    }
    if (scenario === "named profile") initialStorage.bedrockProfile = "company";
    let imported = scenario !== "late import";
    let update;
    installBrowserGlobals(t, {
      initialStorage,
      window: {
        dispatchEvent() {},
        electronAPI: {
          setDictionary: async () => {},
          onSecretKeyChanged: (callback) => {
            update = callback;
          },
          getBedrockAccessKeyId: async () => (imported ? "synthetic-id" : ""),
          getBedrockSecretAccessKey: async () =>
            imported && scenario !== "incomplete pair" ? "synthetic-secret" : "",
          getVertexApiKey: async () => (imported ? "$VERTEX_API_KEY" : ""),
        },
      },
    });
    const vite = await createRendererServer(t);
    const { initializeSettings } = await vite.ssrLoadModule("/stores/settingsStore.ts");
    const { getEnterpriseCallSettings } = await vite.ssrLoadModule(
      "/services/ai/enterpriseSettings.ts"
    );
    await initializeSettings();
    if (!imported) {
      imported = true;
      let version = 0;
      for (const key of ["bedrockAccessKeyId", "bedrockSecretAccessKey", "vertexApiKey"]) {
        update({ key, version: ++version });
      }
      await new Promise(setImmediate);
    }
    const bedrock = getEnterpriseCallSettings("bedrock", "dictationCleanup");
    const vertex = getEnterpriseCallSettings("vertex", "chatIntelligence");
    assert.equal(bedrock.bedrockProfile, initialStorage.bedrockProfile || "");
    const useKeys = scenario !== "explicit modes" && scenario !== "named profile";
    assert.equal(bedrock.bedrockAccessKeyId, useKeys ? "synthetic-id" : "");
    assert.equal(
      bedrock.bedrockSecretAccessKey,
      useKeys && scenario !== "incomplete pair" ? "synthetic-secret" : ""
    );
    assert.equal(vertex.apiKey, scenario === "explicit modes" ? "" : "$VERTEX_API_KEY");
  });
}

test("manual inference sends credentials for the selected auth method", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { getEnterpriseCallSettings } = await vite.ssrLoadModule(
    "/services/ai/enterpriseSettings.ts"
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    enterpriseSetupMode: "manual",
    bedrockAuthMode: "sso",
    bedrockProfile: "company",
    bedrockAccessKeyId: "access-id",
    bedrockSecretAccessKey: "$GROQ_API_KEY",
    bedrockSessionToken: "session-token",
    vertexAuthMode: "adc",
    vertexProject: "workspace-project",
    vertexApiKey: "$GEMINI_API_KEY",
  });
  const bedrock = () => getEnterpriseCallSettings("bedrock", "dictationCleanup");
  const vertex = () => getEnterpriseCallSettings("vertex", "chatIntelligence");
  assert.equal(bedrock().bedrockProfile, "company");
  assert.equal(bedrock().bedrockAccessKeyId, "");
  assert.equal(bedrock().bedrockSecretAccessKey, "");
  assert.equal(bedrock().bedrockSessionToken, "");
  assert.equal(vertex().vertexProject, "workspace-project");
  assert.equal(vertex().apiKey, "");
  assert.equal(vertex().vertexApiKey, "");

  useSettingsStore.setState({ bedrockAuthMode: "keys", vertexAuthMode: "apikey" });
  assert.equal(bedrock().bedrockProfile, "");
  assert.equal(bedrock().bedrockAccessKeyId, "access-id");
  assert.equal(bedrock().bedrockSecretAccessKey, "$GROQ_API_KEY");
  assert.equal(bedrock().bedrockSessionToken, "session-token");
  assert.equal(vertex().apiKey, "$GEMINI_API_KEY");
});

function managedBedrockConfig() {
  return {
    workspaceId: "workspace-a",
    version: 1,
    generation: 1,
    identity: {
      issuer: "https://api.example.com/enterprise-identity",
      jwksUri: "https://api.example.com/enterprise-identity/jwks.json",
      subject: "workspace:workspace-a",
      audiences: { bedrock: "sts.amazonaws.com", azure: "api://AzureADTokenExchange" },
    },
    providers: [
      {
        provider: "bedrock",
        mode: "managed_required",
        allowManualSetup: false,
        config: {
          roleArn: "arn:aws:iam::123456789012:role/OpenWhispr",
          region: "us-east-1",
          allowedModels: [MANAGED_MODEL],
          scopeDefaults: Object.fromEntries(SCOPES.map((scope) => [scope, MANAGED_MODEL])),
        },
        version: 1,
        updatedAt: "2026-08-10T00:00:00.000Z",
      },
    ],
  };
}

function buildPolicy({ llmModes, llmEnterpriseProviders = [] }) {
  return {
    version: 1,
    transcription: { allowedModes: [], allowedByokProviders: [] },
    llm: {
      allowedModes: llmModes,
      allowedByokProviders: [],
      allowedEnterpriseProviders: llmEnterpriseProviders,
    },
    features: { agentEnabled: true, webSearchEnabled: false },
    sharing: { externalLinkSharing: "disabled" },
    dataRetention: {
      audioRetentionMaxDays: null,
      localHistoryMode: "user_choice",
      cloudBackupAllowed: false,
    },
    minAppVersion: null,
  };
}

// Regression: a self-hosted endpoint left over from before the administrator enabled managed
// access used to win the route, so prompts left through the employee's own server while the UI
// reported "Managed by your organization" — silently defeating managed_required.
test("managed enterprise access outranks a leftover self-hosted route", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-managed-routing-test-",
  });

  const reasoningService = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => reasoningService.destroy());
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");

  // The employee still has a self-hosted cleanup endpoint configured.
  useSettingsStore.setState({
    enterpriseSetupMode: "auto",
    cleanupMode: "self-hosted",
    cleanupRemoteUrl: "http://192.0.2.1:8080",
  });
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config: managedBedrockConfig(),
    error: null,
  });

  const setPolicy = (overrides) =>
    usePolicyStore.setState({
      status: "managed",
      appVersion: "1.8.1",
      policy: buildPolicy(overrides),
    });

  // An enterprise-only policy is the observation mechanism: it admits the managed route and
  // rejects the self-hosted one, so the outcome names the route that was chosen without ever
  // opening a socket.
  const enterpriseOnly = { llmModes: ["enterprise"], llmEnterpriseProviders: ["bedrock"] };

  await t.test("the stale self-hosted mode does not capture the route", async () => {
    setPolicy(enterpriseOnly);
    await assert.rejects(
      reasoningService.processText("hi", "", null, { inferenceScope: "dictationCleanup" }),
      (error) => error.message !== REASONING_RESTRICTED
    );
  });

  await t.test("an explicit per-call lanUrl does not capture the route either", async () => {
    setPolicy(enterpriseOnly);
    await assert.rejects(
      reasoningService.processText("hi", "", null, {
        inferenceScope: "noteFormatting",
        lanUrl: "http://192.0.2.9:9090",
      }),
      (error) => error.message !== REASONING_RESTRICTED
    );
  });

  await t.test("without managed access the self-hosted route still wins", async () => {
    useEnterpriseIdentityStore.setState({ config: null, status: "idle" });
    setPolicy(enterpriseOnly);
    await assert.rejects(
      reasoningService.processText("hi", "", null, {
        inferenceScope: "dictationCleanup",
        lanUrl: "http://192.0.2.1:8080",
      }),
      { message: REASONING_RESTRICTED }
    );
  });

  await t.test(
    "the first cleanup after five idle minutes uses the newly required provider",
    async (t) => {
      let now = 0;
      t.mock.method(Date, "now", () => now);
      usePolicyStore.setState({ status: "unmanaged", managed: false, policy: null });
      const scope = { accountId: "account-a", workspaceId: "workspace-a", authGeneration: 1 };
      window.electronAPI.getManagedEnterpriseConfig = async () => ({
        ...scope,
        success: false,
        code: "ENTERPRISE_REQUIRED",
      });
      await useEnterpriseIdentityStore
        .getState()
        .refresh(scope.accountId, scope.workspaceId, scope.authGeneration);
      now += 5 * 60_000;
      window.electronAPI.getManagedEnterpriseConfig = async () => ({
        ...scope,
        success: true,
        config: managedBedrockConfig(),
      });
      const enterprise = t.mock.fn(async () => ({ success: true, text: "Managed result" }));
      window.electronAPI.processEnterpriseReasoning = enterprise;
      t.mock.method(globalThis, "fetch", async () => {
        throw new Error("Unexpected personal request");
      });
      const text = await reasoningService.processText("fixture", "", null, {
        inferenceScope: "dictationCleanup",
        systemPrompt: "Use the fixture",
      });
      assert.equal(text, "Managed result");
      assert.equal(enterprise.mock.calls[0].arguments[3].managedContext.provider, "bedrock");
    }
  );
});

test("enterprise call settings cannot omit or bypass a resolved managed route", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-managed-call-settings-test-",
  });
  const { getEnterpriseCallSettings } = await vite.ssrLoadModule(
    "/services/ai/enterpriseSettings.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );

  useSettingsStore.setState({ enterpriseSetupMode: "auto", azureApiKey: "$GROQ_API_KEY" });
  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.8.1",
    policy: buildPolicy({ llmModes: ["enterprise"], llmEnterpriseProviders: ["bedrock"] }),
  });
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config: managedBedrockConfig(),
    error: null,
    managedScopes: SCOPES,
    enforcedScopes: [],
  });

  const settings = getEnterpriseCallSettings("azure", "dictationCleanup");
  assert.equal(settings.managedContext.provider, "bedrock");
  assert.equal(settings.managedContext.generation, 1);
  assert.deepEqual(Object.keys(settings), ["managedContext"]);

  useEnterpriseIdentityStore.setState({ accountId: null });
  assert.throws(
    () => getEnterpriseCallSettings("azure", "dictationCleanup"),
    (error) => error.code === "MANAGED_CONFIG_UNAVAILABLE"
  );

  useEnterpriseIdentityStore.setState({
    status: "error",
    config: null,
    error: "Company SSO is required",
    managedScopes: SCOPES,
    enforcedScopes: SCOPES,
  });
  assert.throws(
    () => getEnterpriseCallSettings("azure", "dictationCleanup"),
    (error) => error.code === "MANAGED_CONFIG_UNAVAILABLE"
  );
});

test("required managed access fails closed when workspace policy forbids it", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-managed-policy-gate-test-",
  });

  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore, selectResolvedLLMConfig } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );

  useSettingsStore.setState({
    enterpriseSetupMode: "auto",
    cleanupMode: "local",
    cleanupProvider: "local",
    cleanupModel: "qwen-local",
  });
  useEnterpriseIdentityStore.setState({ status: "ready", config: managedBedrockConfig() });

  const resolvedMode = () =>
    selectResolvedLLMConfig(useSettingsStore.getState(), "dictationCleanup");

  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.8.1",
    policy: buildPolicy({ llmModes: ["enterprise"], llmEnterpriseProviders: ["bedrock"] }),
  });
  assert.equal(resolvedMode().provider, "bedrock", "allowed managed provider applies");

  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.8.1",
    policy: buildPolicy({ llmModes: ["local"], llmEnterpriseProviders: [] }),
  });
  const blocked = resolvedMode();
  assert.equal(blocked.mode, "enterprise");
  assert.equal(blocked.provider, "");
  assert.equal(blocked.model, "");

  useEnterpriseIdentityStore.setState({
    status: "error",
    config: null,
    error: "Sign in with company SSO",
    managedScopes: SCOPES,
    enforcedScopes: SCOPES,
  });
  const unavailable = resolvedMode();
  assert.equal(unavailable.mode, "enterprise");
  assert.equal(unavailable.provider, "");
  assert.equal(unavailable.model, "");
});

test("manual enterprise requests follow the desktop provider catalog without erasing preferences", async (t) => {
  const requests = [];
  let streamListener;
  const personalSettings = Object.fromEntries(
    SCOPE_SETTINGS.flatMap(([, prefix]) => [
      [`${prefix}Mode`, "enterprise"],
      [`${prefix}Provider`, "azure"],
      [`${prefix}Model`, "personal-deployment"],
    ])
  );
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      enterpriseSetupMode: "manual",
      ...personalSettings,
    },
    window: {
      electronAPI: {
        processEnterpriseReasoning: async (_text, model, _agentName, config) => {
          requests.push({ model, config });
          return { success: true, text: "Processed text" };
        },
        onEnterpriseStreamPart: (listener) => {
          streamListener = listener;
          return () => {};
        },
        enterpriseStreamStart: async ({ streamId, modelId, provider, config }) => {
          requests.push({ model: modelId, config: { ...config, provider } });
          streamListener({ streamId, done: true });
          return { success: true };
        },
      },
    },
  });
  const vite = await createRendererServer(t);
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { createEnterpriseChatModel } = await vite.ssrLoadModule(
    "/services/ai/enterpriseChatModel.ts"
  );
  const { useSettingsStore, getSettings, selectResolvedLLMConfig } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  useSettingsStore.setState({
    azureApiKey: "personal-test-key",
    azureEndpoint: "https://personal.example.invalid",
  });
  const setManagedPolicy = (providers) =>
    usePolicyStore.setState({
      status: "managed",
      policy: buildPolicy({ llmModes: ["enterprise"], llmEnterpriseProviders: providers }),
    });
  const run = async (scope, transport) => {
    const { provider, model } = selectResolvedLLMConfig(getSettings(), scope);
    if (transport === "standard") {
      return service.processText("Text", model, null, {
        provider,
        inferenceScope: scope,
        systemPrompt: "Process text",
      });
    }
    if (transport === "agent") {
      const stream = service.processTextStreamingAI(
        [{ role: "user", content: "Text" }],
        model,
        provider,
        { inferenceScope: scope, systemPrompt: "Process text" }
      );
      try {
        return await stream.next();
      } finally {
        await stream.return();
      }
    }
    const { stream } = await createEnterpriseChatModel(provider, model, scope).doStream({
      prompt: [],
    });
    assert.equal((await stream.getReader().read()).done, true);
  };

  await t.test(
    "an Azure-only workspace stops both transports before sending personal credentials",
    async () => {
      setManagedPolicy(["azure"]);
      for (const scope of SCOPES) {
        for (const transport of ["standard", "streaming", "agent"]) {
          await assert.rejects(run(scope, transport), {
            code: "POLICY_RESTRICTED",
            messageKey: "common.policyAiProcessingRestricted",
          });
        }
      }
      assert.deepEqual(requests, []);
    }
  );

  await t.test("a supported Bedrock fallback remains usable", async () => {
    setManagedPolicy(["bedrock", "azure"]);
    for (const scope of SCOPES) {
      for (const transport of ["standard", "streaming"]) {
        await run(scope, transport);
        assert.equal(requests.at(-1).config.provider, "bedrock");
        assert.equal(requests.at(-1).config.managedContext, undefined);
      }
    }
  });

  await t.test("removing the policy restores personal Azure in every scope", async () => {
    usePolicyStore.setState({ status: "unmanaged", policy: null });
    for (const [scope, prefix] of SCOPE_SETTINGS) {
      assert.equal(useSettingsStore.getState()[`${prefix}Provider`], "azure");
      assert.equal(storage.getItem(`${prefix}Provider`), "azure");
      assert.equal(storage.getItem(`${prefix}Model`), "personal-deployment");
      for (const transport of ["standard", "streaming"]) {
        await run(scope, transport);
        const request = requests.at(-1);
        assert.equal(request.model, "personal-deployment");
        assert.equal(request.config.provider, "azure");
        assert.equal(request.config.apiKey, "personal-test-key");
        assert.equal(request.config.azureEndpoint, "https://personal.example.invalid");
        assert.equal(request.config.managedContext, undefined);
      }
    }
  });

  await t.test(
    "organization-provisioned Azure still runs under an Azure-only policy",
    async (managedTest) => {
      setManagedPolicy(["azure"]);
      const config = managedBedrockConfig();
      config.providers[0] = {
        ...config.providers[0],
        provider: "azure",
        config: {
          tenantId: "11111111-1111-4111-8111-111111111111",
          clientId: "22222222-2222-4222-8222-222222222222",
          endpoint: "https://workspace.openai.azure.com",
          apiVersion: "v1",
          allowedDeployments: ["workspace-deployment"],
          scopeDefaults: Object.fromEntries(SCOPES.map((scope) => [scope, "workspace-deployment"])),
        },
      };
      useEnterpriseIdentityStore.setState({
        status: "ready",
        config,
        accountId: "account-a",
        workspaceId: "workspace-a",
        authGeneration: 1,
      });
      for (const scope of SCOPES) {
        for (const transport of ["standard", "streaming"]) {
          await run(scope, transport);
          const request = requests.at(-1);
          assert.equal(request.model, "workspace-deployment");
          assert.equal(request.config.managedContext.provider, "azure");
          assert.equal(request.config.managedContext.inferenceScope, scope);
        }
      }

      await managedTest.test(
        "optional managed Azure requires opting into the organization setup",
        async () => {
          useEnterpriseIdentityStore.setState({
            config: {
              ...config,
              providers: config.providers.map((record) => ({
                ...record,
                mode: "managed_default",
                allowManualSetup: true,
              })),
            },
          });
          const requestsBefore = requests.length;
          await assert.rejects(run("dictationCleanup", "standard"), { code: "POLICY_RESTRICTED" });
          await assert.rejects(run("chatIntelligence", "agent"), { code: "POLICY_RESTRICTED" });
          assert.equal(requests.length, requestsBefore);
          useSettingsStore.getState().setEnterpriseSetupMode("auto");
          await run("chatIntelligence", "streaming");
          assert.equal(requests.at(-1).config.managedContext.provider, "azure");
          assert.equal(requests.at(-1).model, "workspace-deployment");
        }
      );
    }
  );
});

test("managed Anthropic dispatches every text scope through enterprise IPC", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "managed-anthropic-text-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore, selectIsCloudCleanupMode } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const model = "claude-company-model";
  const config = managedBedrockConfig();
  config.providers[0] = {
    ...config.providers[0],
    provider: "anthropic",
    config: {
      allowedModels: [model],
      scopeDefaults: Object.fromEntries(SCOPES.map((scope) => [scope, model])),
    },
  };
  useSettingsStore.setState({
    isSignedIn: true,
    cleanupMode: "openwhispr",
    cleanupCloudMode: "openwhispr",
    enterpriseSetupMode: "auto",
  });
  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.12.3",
    policy: buildPolicy({ llmModes: ["enterprise"], llmEnterpriseProviders: ["anthropic"] }),
  });
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config,
    managedScopes: SCOPES,
    enforcedScopes: SCOPES,
  });
  const readPersonalKey = t.mock.fn(() => {
    throw new Error("Unexpected credential read");
  });
  window.electronAPI.getAnthropicKey = readPersonalKey;
  window.electronAPI.getOpenAIKey = readPersonalKey;
  const ipc = t.mock.fn(async () => ({ success: true, text: "Company response" }));
  window.electronAPI.processEnterpriseReasoning = ipc;
  window.electronAPI.processAnthropicReasoning = () => assert.fail("personal Anthropic IPC");
  assert.equal(selectIsCloudCleanupMode(useSettingsStore.getState()), false);
  const { LLM_ENTERPRISE_POLICY_PROVIDER_IDS } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  assert.deepEqual(LLM_ENTERPRISE_POLICY_PROVIDER_IDS, ["bedrock"]);
  for (const scope of SCOPES) {
    assert.equal(
      await service.processText("Synthetic", "personal-model", null, {
        inferenceScope: scope,
        provider: "anthropic",
        systemPrompt: "Format text",
        baseUrl: "https://example.invalid",
        customApiKey: "fixture",
      }),
      "Company response"
    );
    const [, dispatchedModel, , options] = ipc.mock.calls.at(-1).arguments;
    assert.equal(dispatchedModel, model);
    assert.equal(options.managedContext.inferenceScope, scope);
    assert.equal(options.managedContext.workspaceId, "workspace-a");
    assert.equal(options.managedContext.setupMode, "auto");
    assert.equal(options.customApiKey, undefined);
    assert.equal(options.baseUrl, undefined);
    assert.equal(options.bedrockSecretAccessKey, undefined);
  }
  assert.equal(readPersonalKey.mock.callCount(), 0);
  // A member with saved enterpriseSetupMode="manual" under an Anthropic-only policy + managed_default
  // must dispatch effective setupMode="auto", never stranding on raw "manual".
  useSettingsStore.setState({ enterpriseSetupMode: "manual" });
  useEnterpriseIdentityStore.setState({
    config: {
      ...config,
      providers: [{ ...config.providers[0], mode: "managed_default", allowManualSetup: true }],
    },
  });
  await service.processText("Synthetic manual", "personal-model", null, {
    inferenceScope: "dictationCleanup",
  });
  assert.equal(ipc.mock.calls.at(-1).arguments[3].managedContext.setupMode, "auto");
  useSettingsStore.setState({ enterpriseSetupMode: "auto" });
  useEnterpriseIdentityStore.setState({ config });
  const { cancelRequest } = await vite.ssrLoadModule("/services/ai/requestCancellation.ts");
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  window.electronAPI.processEnterpriseReasoning = async () => {
    entered.resolve();
    return finish.promise;
  };
  const cancel = t.mock.fn();
  window.electronAPI.cancelEnterpriseReasoning = cancel;
  const note = service.processText("meeting", model, null, {
    requestId: "note-b",
    inferenceScope: "noteFormatting",
  });
  await entered.promise;
  cancelRequest("note-b");
  finish.resolve({ success: true, text: "late" });
  await assert.rejects(note);
  assert.deepEqual(
    cancel.mock.calls.map((call) => call.arguments),
    [["note-b"]]
  );

  useEnterpriseIdentityStore.setState({ status: "ready", config: { ...config, providers: [] } });
  // The route still runs, to report the policy message instead of skipping cleanup.
  assert.equal(await service.isAvailable(), true);
  assert.equal(readPersonalKey.mock.callCount(), 0);
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  useSettingsStore.setState({ useCleanupModel: true, useDictationAgent: false });
  const recorder = Object.create(AudioManager.prototype);
  assert.equal(await recorder.processTranscriptionCore("original text", "local"), "original text");
  assert.equal(recorder.pendingCleanupFailure.messageKey, "common.managedConfigUnavailable");
});

test("enterprise chat cancellation never starts an aborted request and releases the active stream", async (t) => {
  let subscribed = 0;
  const started = t.mock.fn(() => new Promise(() => {}));
  const cancel = t.mock.fn(async () => {});
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        enterpriseStreamStart: started,
        enterpriseStreamCancel: cancel,
        onEnterpriseStreamPart: () => {
          subscribed++;
          return () => {
            subscribed--;
          };
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "managed-stream-cancel-" });
  const { createEnterpriseChatModel } = await vite.ssrLoadModule(
    "/services/ai/enterpriseChatModel.ts"
  );
  const model = createEnterpriseChatModel("bedrock", "fixture");
  await assert.rejects(model.doStream({ prompt: [], abortSignal: AbortSignal.abort() }), {
    name: "AbortError",
  });
  assert.equal(subscribed, 0);
  assert.equal(started.mock.callCount(), 0);
  const controller = new AbortController();
  const { stream } = await model.doStream({ prompt: [], abortSignal: controller.signal });
  const pending = stream.getReader().read();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(subscribed, 0);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(cancel.mock.calls[0].arguments[0], started.mock.calls[0].arguments[0].streamId);
});

test("a managed chat turn's tool steps keep its workspace and follow a token rotation", async (t) => {
  const started = [];
  let listener;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onEnterpriseStreamPart: (next) => {
          listener = next;
          return () => {};
        },
        enterpriseStreamStart: async (payload) => {
          started.push(payload);
          listener({ streamId: payload.streamId, done: true });
          return { success: true };
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "managed-chat-steps-" });
  const { createEnterpriseChatModel } = await vite.ssrLoadModule(
    "/services/ai/enterpriseChatModel.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  usePolicyStore.setState({
    status: "managed",
    policy: buildPolicy({ llmModes: ["enterprise"], llmEnterpriseProviders: ["anthropic"] }),
  });
  const config = (workspaceId, generation) => ({
    workspaceId,
    version: 1,
    generation,
    providers: [
      {
        provider: "anthropic",
        mode: "managed_required",
        allowManualSetup: false,
        version: 1,
        config: {
          allowedModels: ["claude-haiku-4-5"],
          scopeDefaults: { chatIntelligence: "claude-haiku-4-5" },
        },
      },
    ],
  });
  useEnterpriseIdentityStore.setState({
    accountId: "member",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config: config("workspace-a", 1),
  });
  const model = createEnterpriseChatModel("anthropic", "claude-haiku-4-5");
  const step = async () => {
    const { stream } = await model.doStream({ prompt: [] });
    const reader = stream.getReader();
    while (!(await reader.read()).done);
  };
  await step();
  useEnterpriseIdentityStore.setState({ authGeneration: 2, config: config("workspace-a", 2) });
  await step();
  assert.deepEqual(
    started.map(({ config: { managedContext } }) => [
      managedContext.workspaceId,
      managedContext.authGeneration,
      managedContext.generation,
    ]),
    [
      ["workspace-a", 1, 1],
      ["workspace-a", 2, 2],
    ],
    "a later step carries the rotated token and the current configuration"
  );
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-b",
    config: config("workspace-b", 1),
  });
  await assert.rejects(step(), { code: "MANAGED_CONFIG_CHANGED" });
  assert.equal(started.length, 2, "a step never moves to another workspace");
});
