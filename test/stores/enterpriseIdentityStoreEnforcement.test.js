const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const SCOPES = [
  "dictationCleanup",
  "dictationAgent",
  "noteFormatting",
  "chatIntelligence",
  "dictationTranslation",
];
const identity = {
  issuer: "https://api.example.com/enterprise-identity",
  jwksUri: "https://api.example.com/enterprise-identity/jwks.json",
  subject: "workspace:workspace-a",
  audiences: { bedrock: "sts.amazonaws.com", azure: "api://AzureADTokenExchange" },
};
const bedrockRequired = {
  workspaceId: "workspace-a",
  version: 1,
  generation: 1,
  identity,
  providers: [
    {
      provider: "bedrock",
      mode: "managed_required",
      allowManualSetup: false,
      config: {
        roleArn: "arn:aws:iam::123456789012:role/OpenWhispr",
        region: "us-east-1",
        allowedModels: ["m"],
        scopeDefaults: Object.fromEntries(SCOPES.map((s) => [s, "m"])),
      },
      version: 1,
      updatedAt: "2026-08-10T00:00:00.000Z",
    },
  ],
};
const azureSttRequired = {
  workspaceId: "workspace-a",
  version: 1,
  generation: 1,
  identity,
  providers: [
    {
      provider: "azure",
      mode: "managed_required",
      allowManualSetup: false,
      config: {
        tenantId: "11111111-1111-4111-8111-111111111111",
        clientId: "22222222-2222-4222-8222-222222222222",
        endpoint: "https://example.openai.azure.com",
        apiVersion: "preview",
        transcription: {
          allowedDeployments: ["gpt-4o-transcribe"],
          defaultDeployment: "gpt-4o-transcribe",
        },
      },
      version: 1,
      updatedAt: "2026-08-10T00:00:00.000Z",
    },
  ],
};
const policy = {
  version: 1,
  transcription: {
    allowedModes: ["enterprise", "local"],
    allowedByokProviders: [],
    allowedEnterpriseProviders: ["azure"],
  },
  llm: {
    allowedModes: ["enterprise", "local"],
    allowedByokProviders: [],
    allowedEnterpriseProviders: ["bedrock"],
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

async function boot(t, { electronAPI = {}, initialStorage = {} } = {}) {
  installBrowserGlobals(t, { initialStorage, window: { electronAPI } });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-identity-enforcement-" });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const store = await vite.ssrLoadModule("/stores/enterpriseIdentityStore.ts");
  const { useEnterpriseIdentityStore, getManagedScopeResolution, setManagedAnthropicModel } = store;
  usePolicyStore.setState({ status: "managed", appVersion: "1.10.0", policy });
  return {
    useEnterpriseIdentityStore,
    getManagedScopeResolution,
    usePolicyStore,
    setManagedAnthropicModel,
    store,
  };
}

test("an LLM-only enforced workspace never fails transcription closed on a config outage", async (t) => {
  let call = 0;
  const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
    electronAPI: {
      getManagedEnterpriseConfig: async (accountId, workspaceId, authGeneration) => {
        call += 1;
        if (call === 1)
          return {
            success: true,
            status: "network",
            accountId,
            workspaceId,
            authGeneration,
            config: bedrockRequired,
          };
        return {
          success: false,
          status: "error",
          accountId,
          workspaceId,
          authGeneration,
          code: "AUTH_EXPIRED",
          error: "expired",
          enforcementRequired: true,
          enforcedScopes: SCOPES,
        };
      },
    },
  });
  await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  assert.equal(getManagedScopeResolution("transcription", "auto").kind, "manual");
  await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1, true);
  assert.equal(useEnterpriseIdentityStore.getState().status, "error");
  assert.equal(getManagedScopeResolution("transcription", "auto").kind, "manual");
  assert.equal(
    getManagedScopeResolution("dictationCleanup", "auto").code,
    "MANAGED_CONFIG_UNAVAILABLE"
  );
});

test("an STT-only enforced workspace fails only transcription closed", async (t) => {
  const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t);
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "error",
    config: null,
    error: "offline",
    managedScopes: ["transcription"],
    enforcedScopes: ["transcription"],
  });
  assert.equal(
    getManagedScopeResolution("transcription", "auto").code,
    "MANAGED_CONFIG_UNAVAILABLE"
  );
  assert.equal(getManagedScopeResolution("dictationCleanup", "auto").kind, "manual");
});

test("the first fetch holds only scopes the last-known config enforced", async (t) => {
  const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
    initialStorage: {
      "managedEnterpriseScopes:account-a:workspace-a": JSON.stringify({
        managed: ["transcription"],
        enforced: ["transcription"],
      }),
    },
    electronAPI: { getManagedEnterpriseConfig: () => new Promise(() => {}) },
  });
  void useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  assert.equal(useEnterpriseIdentityStore.getState().status, "loading");
  assert.equal(getManagedScopeResolution("transcription", "auto").code, "MANAGED_CONFIG_LOADING");
  assert.equal(getManagedScopeResolution("dictationCleanup", "auto").kind, "manual");
});

test("a successful fetch persists the scope summary for the next cold start", async (t) => {
  const { useEnterpriseIdentityStore } = await boot(t, {
    electronAPI: {
      getManagedEnterpriseConfig: async (a, w, g) => ({
        success: true,
        status: "network",
        accountId: a,
        workspaceId: w,
        authGeneration: g,
        config: azureSttRequired,
      }),
    },
  });
  await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  assert.deepEqual(
    JSON.parse(globalThis.localStorage.getItem("managedEnterpriseScopes:account-a:workspace-a")),
    {
      managed: ["transcription"],
      enforced: ["transcription"],
      managedAudioOperations: ["batch"],
      enforcedAudioOperations: ["batch"],
    }
  );
  assert.deepEqual(useEnterpriseIdentityStore.getState().enforcedScopes, []);
  assert.deepEqual(useEnterpriseIdentityStore.getState().managedScopes, ["transcription"]);
});

test("a retry after an error holds the scopes carried in memory even with no persisted hint", async (t) => {
  let call = 0;
  const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
    electronAPI: {
      getManagedEnterpriseConfig: (accountId, workspaceId, authGeneration) => {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            success: false,
            status: "error",
            accountId,
            workspaceId,
            authGeneration,
            code: "AUTH_EXPIRED",
            error: "expired",
            enforcementRequired: true,
            enforcedScopes: SCOPES,
          });
        }
        // The retry: never resolves, so the store stays in "loading" for the
        // duration of the assertions below.
        return new Promise(() => {});
      },
    },
  });

  // First fetch fails; nothing has ever been persisted for this identity.
  await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  assert.equal(useEnterpriseIdentityStore.getState().status, "error");
  assert.deepEqual(useEnterpriseIdentityStore.getState().enforcedScopes, SCOPES);
  assert.equal(
    globalThis.localStorage.getItem("managedEnterpriseScopes:account-a:workspace-a"),
    null
  );

  // A retry for the same identity carries the in-memory enforcedScopes
  // forward into the "loading" window — it must not fail open just because
  // there is no persisted hint to fall back on.
  void useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  assert.equal(useEnterpriseIdentityStore.getState().status, "loading");
  assert.equal(useEnterpriseIdentityStore.getState().config, null);
  assert.equal(
    getManagedScopeResolution("dictationCleanup", "auto").code,
    "MANAGED_CONFIG_LOADING"
  );
  assert.equal(getManagedScopeResolution("transcription", "auto").kind, "manual");
});

test("another identity's config never stands in when its first fetch fails", async (t) => {
  const { useEnterpriseIdentityStore } = await boot(t, {
    electronAPI: {
      getManagedEnterpriseConfig: (accountId, workspaceId, authGeneration) =>
        Promise.resolve(
          accountId === "account-a"
            ? {
                success: true,
                status: "network",
                accountId,
                workspaceId,
                authGeneration,
                config: bedrockRequired,
              }
            : { success: false, status: "error", accountId, workspaceId, authGeneration }
        ),
    },
  });

  await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  assert.equal(useEnterpriseIdentityStore.getState().status, "ready");

  // Account B has nothing cached anywhere, so nothing is enforced for it.
  await useEnterpriseIdentityStore.getState().refresh("account-b", "workspace-b", 2);
  assert.equal(useEnterpriseIdentityStore.getState().status, "error");
  assert.deepEqual(useEnterpriseIdentityStore.getState().enforcedScopes, []);
});

test("the transcription opt-out is independent of the LLM setup mode", async (t) => {
  installBrowserGlobals(t, { initialStorage: { enterpriseSetupMode: "manual" } });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-stt-setup-mode-" });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const { getManagedTranscriptionResolution } = await vite.ssrLoadModule(
    "/services/managedTranscription.ts"
  );
  usePolicyStore.setState({ status: "managed", appVersion: "1.10.0", policy });
  const sttDefault = structuredClone(azureSttRequired);
  sttDefault.providers[0].mode = "managed_default";
  sttDefault.providers[0].allowManualSetup = true;
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config: sttDefault,
    error: null,
    managedScopes: ["transcription"],
    enforcedScopes: [],
  });
  assert.equal(useSettingsStore.getState().enterpriseSetupMode, "manual");
  assert.equal(useSettingsStore.getState().enterpriseTranscriptionSetupMode, "auto");
  assert.equal(getManagedTranscriptionResolution()?.kind, "managed");
  useSettingsStore.getState().setEnterpriseTranscriptionSetupMode("manual");
  assert.equal(getManagedTranscriptionResolution(), undefined);
  assert.equal(useSettingsStore.getState().enterpriseSetupMode, "manual");
});

test("a cold start (status idle, no config yet) holds only the scopes a persisted hint enforces", async (t) => {
  const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
    initialStorage: {
      "managedEnterpriseScopes:account-a:workspace-a": JSON.stringify({
        managed: ["transcription"],
        enforced: ["transcription"],
      }),
    },
  });
  // The window between app start (or a workspace switch) and the first
  // refresh() call resolving: the store's initial status is "idle", not
  // "loading", but the identity is already known (e.g. restored from a
  // prior session) and no config has arrived yet.
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
  });
  assert.equal(useEnterpriseIdentityStore.getState().status, "idle");
  assert.equal(useEnterpriseIdentityStore.getState().config, null);
  assert.equal(getManagedScopeResolution("transcription", "auto").code, "MANAGED_CONFIG_LOADING");
  assert.equal(getManagedScopeResolution("dictationCleanup", "auto").kind, "manual");
});

test("clear() never strands a signed-out user under a stale persisted hint", async (t) => {
  const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
    initialStorage: {
      "managedEnterpriseScopes:account-a:workspace-a": JSON.stringify({
        managed: ["transcription"],
        enforced: ["transcription"],
      }),
    },
    electronAPI: {
      getManagedEnterpriseConfig: async (a, w, g) => ({
        success: true,
        status: "network",
        accountId: a,
        workspaceId: w,
        authGeneration: g,
        config: azureSttRequired,
      }),
    },
  });
  await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  assert.equal(
    getManagedScopeResolution("transcription", "auto").kind,
    "managed",
    "sanity check: the workspace really does enforce transcription while signed in"
  );

  useEnterpriseIdentityStore.getState().clear();

  const state = useEnterpriseIdentityStore.getState();
  assert.equal(state.status, "idle");
  assert.equal(state.accountId, null);
  assert.equal(state.workspaceId, null);
  assert.equal(state.config, null);
  // No accountId/workspaceId means the persisted hint for account-a/workspace-a
  // can't be looked up, so a signed-out user is never held for someone else's
  // (or their own former) organization's enforcement.
  assert.equal(getManagedScopeResolution("transcription", "auto").kind, "manual");
  assert.equal(getManagedScopeResolution("dictationCleanup", "auto").kind, "manual");
});

test("a cold start holds realtime only when the persisted hint enforced it", async (t) => {
  for (const [summary, realtimeHeld] of [
    [{ managedAudioOperations: ["batch"], enforcedAudioOperations: ["batch"] }, false],
    [
      {
        managedAudioOperations: ["batch", "realtime"],
        enforcedAudioOperations: ["batch", "realtime"],
      },
      true,
    ],
    // Hints persisted by older builds carry no operations and keep holding both.
    [{}, true],
  ]) {
    const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
      initialStorage: {
        "managedEnterpriseScopes:account-a:workspace-a": JSON.stringify({
          managed: ["transcription"],
          enforced: ["transcription"],
          ...summary,
        }),
      },
    });
    useEnterpriseIdentityStore.setState({
      accountId: "account-a",
      workspaceId: "workspace-a",
      authGeneration: 1,
    });
    assert.equal(getManagedScopeResolution("transcription", "auto").code, "MANAGED_CONFIG_LOADING");
    assert.deepEqual(
      getManagedScopeResolution("transcription", "auto", "realtime"),
      realtimeHeld ? getManagedScopeResolution("transcription", "auto") : { kind: "manual" },
      JSON.stringify(summary)
    );
  }
});

test("a config outage for a required batch-only workspace leaves meetings on the personal route", async (t) => {
  for (const report of [
    { enforcedScopes: ["transcription"], enforcedAudioOperations: ["batch"] },
    // Without a main-process report the last-known config decides.
    {},
  ]) {
    let call = 0;
    const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
      electronAPI: {
        getManagedEnterpriseConfig: async (accountId, workspaceId, authGeneration) => {
          call += 1;
          const scope = { accountId, workspaceId, authGeneration };
          return call === 1
            ? { success: true, status: "network", ...scope, config: azureSttRequired }
            : {
                success: false,
                status: "error",
                ...scope,
                code: "AUTH_EXPIRED",
                error: "expired",
                enforcementRequired: true,
                ...report,
              };
        },
      },
    });
    await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
    await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1, true);
    assert.equal(useEnterpriseIdentityStore.getState().status, "error");
    for (const setupMode of ["auto", "managed"]) {
      assert.equal(
        getManagedScopeResolution("transcription", setupMode).code,
        "MANAGED_CONFIG_UNAVAILABLE"
      );
      assert.deepEqual(getManagedScopeResolution("transcription", setupMode, "realtime"), {
        kind: "manual",
      });
    }
  }
});

test("an opted-in setup only holds the audio operations the workspace managed", async (t) => {
  const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t);
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "error",
    config: null,
    error: "offline",
    managedScopes: ["transcription"],
    enforcedScopes: [],
    managedAudioOperations: ["batch"],
    enforcedAudioOperations: [],
  });
  assert.equal(
    getManagedScopeResolution("transcription", "managed").code,
    "MANAGED_CONFIG_UNAVAILABLE"
  );
  assert.deepEqual(getManagedScopeResolution("transcription", "managed", "realtime"), {
    kind: "manual",
  });
});

test("a workspace downgraded from Enterprise releases its managed audio setup; an outage does not", async (t) => {
  const azureOptional = {
    ...azureSttRequired,
    providers: [
      { ...azureSttRequired.providers[0], mode: "managed_default", allowManualSetup: true },
    ],
  };
  for (const [code, held] of [
    ["ENTERPRISE_REQUIRED", false],
    ["AUTH_EXPIRED", true],
  ]) {
    let call = 0;
    let notify;
    const { useEnterpriseIdentityStore, getManagedScopeResolution } = await boot(t, {
      electronAPI: {
        onManagedEnterpriseConfigChanged: (callback) => {
          notify = callback;
          return () => {};
        },
        getManagedEnterpriseConfig: async (accountId, workspaceId, authGeneration) => {
          call += 1;
          const scope = { accountId, workspaceId, authGeneration };
          return call === 1
            ? { success: true, status: "network", ...scope, config: azureOptional }
            : {
                success: false,
                status: "error",
                ...scope,
                code,
                error: "refused",
                enforcementRequired: false,
                enforcedScopes: [],
                enforcedAudioOperations: [],
              };
        },
      },
    });
    const store = useEnterpriseIdentityStore;
    await store.getState().refresh("account-a", "workspace-a", 1);
    assert.equal(getManagedScopeResolution("transcription", "managed").kind, "managed");
    await store.getState().refresh("account-a", "workspace-a", 1, true);
    const expected = held ? "MANAGED_CONFIG_UNAVAILABLE" : undefined;
    assert.equal(getManagedScopeResolution("transcription", "managed").code, expected, code);
    // The cold-start hint must not hold the next launch either.
    const hint = JSON.parse(localStorage.getItem("managedEnterpriseScopes:account-a:workspace-a"));
    assert.deepEqual(hint.managed, held ? ["transcription"] : [], code);

    // The main process's eviction broadcast follows the same rule.
    store.setState({ status: "ready", config: azureOptional });
    notify({
      accountId: "account-a",
      workspaceId: "workspace-a",
      authGeneration: 1,
      config: null,
      code,
      enforcementRequired: false,
      enforcedScopes: [],
      enforcedAudioOperations: [],
    });
    assert.equal(getManagedScopeResolution("transcription", "managed").code, expected, code);
  }
});

test("Anthropic-only policy and workspace model choices survive refresh and fail closed after removal", async (t) => {
  const config = structuredClone(bedrockRequired);
  config.providers[0] = {
    ...config.providers[0],
    provider: "anthropic",
    config: {
      allowedModels: ["m", "n"],
      scopeDefaults: Object.fromEntries(SCOPES.map((scope) => [scope, "m"])),
    },
  };
  const {
    useEnterpriseIdentityStore,
    usePolicyStore,
    getManagedScopeResolution,
    setManagedAnthropicModel,
  } = await boot(t, {
    electronAPI: {
      getManagedEnterpriseConfig: async (accountId, workspaceId, authGeneration) => ({
        success: true,
        accountId,
        workspaceId,
        authGeneration,
        config,
      }),
    },
  });
  usePolicyStore.setState({
    policy: {
      ...policy,
      llm: {
        ...policy.llm,
        allowedModes: ["enterprise"],
        allowedEnterpriseProviders: ["anthropic"],
      },
    },
  });
  assert.equal(
    getManagedScopeResolution("chatIntelligence", "manual").code,
    "MANAGED_CONFIG_UNAVAILABLE"
  );
  await useEnterpriseIdentityStore.getState().refresh("account-a", config.workspaceId, 1);
  assert.equal(getManagedScopeResolution("dictationAgentVision", "manual").model, "m");
  setManagedAnthropicModel("dictationAgentVision", "n");
  assert.throws(() => setManagedAnthropicModel("dictationAgent", "outside"), /not allowed/);
  assert.equal(getManagedScopeResolution("dictationAgent", "manual").model, "n");
  assert.equal(getManagedScopeResolution("chatIntelligence", "manual").model, "m");
  await useEnterpriseIdentityStore.getState().refresh("account-a", config.workspaceId, 1, true);
  assert.equal(getManagedScopeResolution("dictationAgent", "manual").model, "n");
  useEnterpriseIdentityStore.getState().clear();
  await useEnterpriseIdentityStore.getState().refresh("account-b", config.workspaceId, 2);
  assert.equal(getManagedScopeResolution("dictationAgent", "manual").model, "m");
  config.providers = [];
  await useEnterpriseIdentityStore.getState().refresh("account-b", config.workspaceId, 2, true);
  for (const scope of SCOPES)
    assert.equal(getManagedScopeResolution(scope, "auto").code, "MANAGED_CONFIG_UNAVAILABLE");
  assert.equal(getManagedScopeResolution("transcription", "auto").kind, "manual");
});

function anthropicConfig(workspaceId, generation = 1) {
  const config = structuredClone(bedrockRequired);
  config.workspaceId = workspaceId;
  config.generation = generation;
  config.providers[0] = {
    ...config.providers[0],
    provider: "anthropic",
    config: {
      allowedModels: ["m", "n"],
      scopeDefaults: Object.fromEntries(SCOPES.map((scope) => [scope, "m"])),
    },
  };
  return config;
}

const anthropicPolicy = {
  ...policy,
  llm: { ...policy.llm, allowedModes: ["enterprise"], allowedEnterpriseProviders: ["anthropic"] },
};

test("managed model choices stay with their workspace; only signing out forgets them", async (t) => {
  let generation = 1;
  let failure = null;
  const {
    useEnterpriseIdentityStore,
    usePolicyStore,
    getManagedScopeResolution,
    setManagedAnthropicModel,
  } = await boot(t, {
    electronAPI: {
      getManagedEnterpriseConfig: async (accountId, workspaceId, authGeneration) =>
        failure
          ? { success: false, accountId, workspaceId, authGeneration, ...failure }
          : {
              success: true,
              accountId,
              workspaceId,
              authGeneration,
              config: anthropicConfig(workspaceId, generation),
            },
    },
  });
  usePolicyStore.setState({ policy: anthropicPolicy });
  const identity = () => useEnterpriseIdentityStore.getState();
  const chosen = () => getManagedScopeResolution("chatIntelligence", "manual").model;

  await identity().refresh("account-a", "workspace-a", 1);
  setManagedAnthropicModel("chatIntelligence", "n");
  await identity().refresh("account-a", "workspace-b", 1);
  assert.equal(chosen(), "m", "another workspace has its own choices");
  setManagedAnthropicModel("dictationAgent", "n");
  await identity().refresh("account-a", "workspace-a", 1);
  assert.equal(chosen(), "n", "switching back finds the workspace's choice");

  await identity().refresh("account-a", "workspace-a", 2);
  assert.equal(chosen(), "n", "a token rotation keeps it");
  generation = 2;
  await identity().refresh("account-a", "workspace-a", 2, true);
  assert.equal(chosen(), "n", "an administrator's edit keeps it");
  failure = { code: "NETWORK_ERROR", error: "offline" };
  await identity().refresh("account-a", "workspace-a", 2, true);
  assert.equal(identity().status, "error");
  failure = null;
  await identity().refresh("account-a", "workspace-a", 2, true);
  assert.equal(chosen(), "n", "a failed refresh keeps it");

  identity().clear({ next: { accountId: "account-a", workspaceId: null } });
  await identity().refresh("account-a", "workspace-a", 2);
  assert.equal(chosen(), "n", "a moment without a workspace is no sign-out");

  const keys = ["workspace-a", "workspace-b"].map((id) => `managedAnthropicModels:account-a:${id}`);
  for (const key of keys) assert.notEqual(localStorage.getItem(key), null);
  identity().clear();
  for (const key of keys) assert.equal(localStorage.getItem(key), null);
  await identity().refresh("account-a", "workspace-a", 3);
  assert.equal(chosen(), "m", "signing out forgets every workspace's choices");
});

test("the inference route changes only when work leaves a managed route", async (t) => {
  let answer;
  const { useEnterpriseIdentityStore, store } = await boot(t, {
    initialStorage: {
      "managedEnterpriseScopes:account-a:workspace-c": JSON.stringify({
        managed: ["chatIntelligence"],
        enforced: [],
      }),
    },
    electronAPI: {
      getManagedEnterpriseConfig: (accountId, workspaceId, authGeneration) =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              success: true,
              accountId,
              workspaceId,
              authGeneration,
              config: anthropicConfig(workspaceId),
            });
        }),
    },
  });
  const { inferenceRoutingKey, captureInferenceOwner, isInferenceRouteCurrent } = store;
  let left = 0;
  t.after(store.subscribeInferenceRouteChange(() => left++, "chatIntelligence"));

  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
  });
  const personal = captureInferenceOwner("chatIntelligence");
  assert.equal(inferenceRoutingKey("chatIntelligence"), store.PERSONAL_INFERENCE_ROUTE);
  useEnterpriseIdentityStore.setState({ workspaceId: "workspace-b" });
  useEnterpriseIdentityStore.setState({ authGeneration: 2 });
  assert.equal(personal(), true, "a personal workspace switch or token rotation fences nothing");

  // Entering a managed workspace from a different personal workspace fences the
  // personal work so it cannot dispatch into the new workspace's managed provider.
  useEnterpriseIdentityStore.setState({ workspaceId: "workspace-c", status: "loading" });
  const route = inferenceRoutingKey("chatIntelligence");
  assert.equal(route, "managed:account-a:workspace-c");
  assert.equal(
    personal(),
    false,
    "personal work in workspace-a cannot move into managed workspace-c"
  );
  assert.equal(left, 1);
  const managed = captureInferenceOwner("chatIntelligence");
  const refreshing = useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-c", 3);
  assert.equal(managed(), true, "a token rotation's refresh keeps the managed route");
  answer();
  await refreshing;
  assert.equal(inferenceRoutingKey("chatIntelligence"), route);
  assert.equal(managed(), true);
  assert.equal(left, 1);

  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-d",
    status: "idle",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  assert.equal(managed(), false);
  assert.equal(left, 2);
  assert.equal(isInferenceRouteCurrent(route, "chatIntelligence"), false);
  assert.equal(isInferenceRouteCurrent(store.PERSONAL_INFERENCE_ROUTE, "chatIntelligence"), true);

  useEnterpriseIdentityStore.setState({ workspaceId: "workspace-c" });
  assert.equal(isInferenceRouteCurrent(route, "chatIntelligence"), true);
  assert.equal(managed(), false, "work stays cancelled when its route comes back");
});

test("same-account personal -> optional managed workspace switch fences personal work, while same-workspace initial load does not", async (t) => {
  const { useEnterpriseIdentityStore, usePolicyStore, store } = await boot(t);
  const { captureInferenceOwner, subscribeInferenceRouteChange } = store;
  usePolicyStore.setState({
    status: "managed",
    policy: {
      ...policy,
      llm: {
        ...policy.llm,
        allowedModes: ["local", "enterprise"],
        allowedEnterpriseProviders: ["anthropic"],
      },
    },
  });

  // Initial config loading within the same workspace does not fence.
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "loading",
    config: null,
    managedScopes: [],
  });
  let notifications = 0;
  const unsub = subscribeInferenceRouteChange(() => {
    notifications += 1;
  }, "noteFormatting");
  t.after(unsub);
  const sameWorkspaceInitial = captureInferenceOwner("noteFormatting");
  const optionalAnthropic = {
    ...anthropicConfig("workspace-a"),
    providers: [
      {
        ...anthropicConfig("workspace-a").providers[0],
        mode: "managed_default",
        allowManualSetup: true,
      },
    ],
  };
  useEnterpriseIdentityStore.setState({
    status: "ready",
    config: optionalAnthropic,
    managedScopes: SCOPES,
  });
  assert.equal(sameWorkspaceInitial(), true);
  assert.equal(notifications, 0);

  // Switching from personal workspace A to optional-managed workspace B under the same account fences A's work.
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-a",
    status: "ready",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  notifications = 0;
  const personalInA = captureInferenceOwner("noteFormatting");
  assert.equal(personalInA(), true);
  const optionalInB = {
    ...anthropicConfig("workspace-b"),
    providers: [
      {
        ...anthropicConfig("workspace-b").providers[0],
        mode: "managed_default",
        allowManualSetup: true,
      },
    ],
  };
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-b",
    status: "ready",
    config: optionalInB,
    managedScopes: SCOPES,
  });
  assert.equal(personalInA(), false);
  assert.equal(notifications, 1);

  // Switching to workspace C while its config is still loading fences A's work immediately,
  // and keeps the originating workspace so finishing C's load still notifies listeners.
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-a",
    status: "ready",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  notifications = 0;
  const personalBeforeLoad = captureInferenceOwner("noteFormatting");
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-c",
    status: "loading",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  const startedInCDuringLoad = captureInferenceOwner("noteFormatting");
  assert.equal(
    personalBeforeLoad(),
    false,
    "personal work in workspace A must not dispatch while workspace C is loading"
  );
  assert.equal(
    store.isInferenceRouteCurrent(store.PERSONAL_INFERENCE_ROUTE, "dictationAgent", "workspace-a"),
    false,
    "personal command from workspace A cannot dispatch while workspace C is loading"
  );
  useEnterpriseIdentityStore.setState({
    status: "ready",
    config: {
      ...anthropicConfig("workspace-c"),
      providers: [
        {
          ...anthropicConfig("workspace-c").providers[0],
          mode: "managed_default",
          allowManualSetup: true,
        },
      ],
    },
    managedScopes: SCOPES,
  });
  assert.equal(personalBeforeLoad(), false);
  assert.equal(
    startedInCDuringLoad(),
    true,
    "work started in workspace C while loading is not falsely fenced when C resolves"
  );
  assert.equal(notifications, 1);
  assert.equal(
    store.isInferenceRouteCurrent(store.PERSONAL_INFERENCE_ROUTE, "dictationAgent", "workspace-a"),
    false,
    "personal command from workspace A cannot dispatch into managed workspace C"
  );
  assert.equal(
    store.isInferenceRouteCurrent(store.PERSONAL_INFERENCE_ROUTE, "dictationAgent"),
    false,
    "personal command without workspace cannot dispatch into managed workspace C"
  );
  assert.equal(
    store.isInferenceRouteCurrent(store.PERSONAL_INFERENCE_ROUTE, "dictationAgent", "workspace-c"),
    true,
    "same-workspace personal command remains valid after initial config load"
  );
});

function optionalCleanupConfig(workspaceId) {
  const config = structuredClone(bedrockRequired);
  config.workspaceId = workspaceId;
  config.providers[0] = {
    ...config.providers[0],
    mode: "managed_default",
    allowManualSetup: true,
    config: {
      ...config.providers[0].config,
      scopeDefaults: { dictationCleanup: "m" },
    },
  };
  return config;
}

test("a workspace switch fences only the scopes that left a managed route", async (t) => {
  const { useEnterpriseIdentityStore, store } = await boot(t);
  const { captureInferenceOwner, inferenceRoutingKey } = store;
  let chatLeft = 0;
  let dictationLeft = 0;
  t.after(store.subscribeInferenceRouteChange(() => chatLeft++, "chatIntelligence"));
  t.after(
    store.subscribeInferenceRouteChange(() => dictationLeft++, store.DICTATION_INFERENCE_SCOPES)
  );
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config: optionalCleanupConfig("workspace-a"),
    managedScopes: ["dictationCleanup"],
  });
  assert.equal(inferenceRoutingKey("dictationCleanup"), "managed:account-a:workspace-a");
  assert.equal(inferenceRoutingKey("chatIntelligence"), store.PERSONAL_INFERENCE_ROUTE);
  const chat = captureInferenceOwner("chatIntelligence");
  const dictation = captureInferenceOwner(store.DICTATION_INFERENCE_SCOPES);

  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-b",
    status: "ready",
    config: null,
    managedScopes: [],
  });
  assert.equal(chat(), true, "chat on the member's own provider keeps running");
  assert.equal(chatLeft, 0);
  assert.equal(dictation(), false, "a dictation cleaned up by the managed provider stops");
  assert.equal(dictationLeft, 1);
});

test("personal setup routes optional managed scopes to the member's own setup", async (t) => {
  const { useEnterpriseIdentityStore, store } = await boot(t);
  const { captureInferenceOwner, inferenceRoutingKey } = store;
  let setupMode = "auto";
  let setupModeChanged = () => {};
  store.bindInferenceRouteSetupMode(
    () => setupMode,
    (onChange) => {
      setupModeChanged = onChange;
    }
  );
  t.after(() =>
    store.bindInferenceRouteSetupMode(
      () => "auto",
      () => {}
    )
  );
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config: optionalCleanupConfig("workspace-a"),
    managedScopes: ["dictationCleanup"],
  });
  const managed = captureInferenceOwner("dictationCleanup");
  setupMode = "manual";
  setupModeChanged();
  assert.equal(inferenceRoutingKey("dictationCleanup"), store.PERSONAL_INFERENCE_ROUTE);
  assert.equal(managed(), false, "work begun on the managed route stops when it is left");

  const personal = captureInferenceOwner("dictationCleanup");
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-b",
    config: null,
    managedScopes: [],
  });
  assert.equal(personal(), true, "a workspace switch leaves personal-setup work alone");

  // A required record still routes in manual setup.
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-a",
    config: bedrockRequired,
    managedScopes: SCOPES,
  });
  assert.equal(inferenceRoutingKey("chatIntelligence"), "managed:account-a:workspace-a");
});

test("an Anthropic-only policy routes a member who chose personal setup to the workspace's Anthropic", async (t) => {
  const { useEnterpriseIdentityStore, usePolicyStore, getManagedScopeResolution, store } =
    await boot(t);
  const config = anthropicConfig("workspace-a");
  config.providers[0] = { ...config.providers[0], mode: "managed_default", allowManualSetup: true };
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config,
    managedScopes: SCOPES,
  });

  usePolicyStore.setState({ policy: anthropicPolicy });
  const chosen = getManagedScopeResolution("dictationCleanup", "manual");
  assert.equal(chosen.kind, "managed", "personal setup cannot run, so the managed route serves");
  assert.equal(chosen.provider, "anthropic");
  assert.equal(
    store.inferenceRoutingKey("dictationCleanup", undefined, "manual"),
    "managed:account-a:workspace-a",
    "the fence follows the route the text really takes"
  );

  usePolicyStore.setState({ policy });
  assert.equal(getManagedScopeResolution("dictationCleanup", "manual").kind, "manual");
  assert.equal(
    store.inferenceRoutingKey("dictationCleanup", undefined, "manual"),
    store.PERSONAL_INFERENCE_ROUTE
  );
});

test("held Anthropic-only workspace fences on leave, shows loading on cold start, and clears saved models on null-account sign-out", async (t) => {
  const { useEnterpriseIdentityStore, usePolicyStore, getManagedScopeResolution, store } =
    await boot(t);

  // Cold start under Anthropic-only policy before the first config fetch settles shows LOADING, not UNAVAILABLE.
  usePolicyStore.setState({ status: "managed", policy: anthropicPolicy });
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "loading",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  assert.equal(
    getManagedScopeResolution("dictationCleanup", "auto").code,
    "MANAGED_CONFIG_LOADING"
  );

  // Even after provider removal (empty providers/scopes), leaving a held Anthropic-only workspace fences work.
  useEnterpriseIdentityStore.setState({
    status: "ready",
    config: { ...anthropicConfig("workspace-a"), providers: [] },
    managedScopes: [],
    enforcedScopes: [],
  });
  assert.equal(
    getManagedScopeResolution("dictationCleanup", "auto").code,
    "MANAGED_CONFIG_UNAVAILABLE"
  );
  assert.equal(
    store.inferenceRoutingKey("dictationCleanup", undefined, "auto"),
    "managed:account-a:workspace-a"
  );
  const heldOwner = store.captureInferenceOwner("dictationCleanup");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-personal",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  assert.equal(heldOwner(), false, "leaving a held Anthropic-only workspace fences in-flight work");

  // Sign-out after a workspace-less transition (accountId already null) still wipes saved Anthropic models.
  localStorage.setItem(
    "managedAnthropicModels:account-a:workspace-a",
    JSON.stringify({ dictationCleanup: "claude-sonnet-4-5" })
  );
  useEnterpriseIdentityStore.setState({ accountId: null, workspaceId: null });
  useEnterpriseIdentityStore.getState().clear();
  assert.equal(localStorage.getItem("managedAnthropicModels:account-a:workspace-a"), null);

  // Cross-account personal -> managed transition fences Account A's work and notifies listeners.
  usePolicyStore.setState({ status: "unmanaged", policy: null, accountId: "account-a" });
  useEnterpriseIdentityStore.setState({
    accountId: "account-a",
    workspaceId: "workspace-personal-a",
    authGeneration: 1,
    status: "ready",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  let routeChangedCount = 0;
  const unsub = store.subscribeInferenceRouteChange(() => {
    routeChangedCount += 1;
  }, "dictationCleanup");
  const accountAPersonal = store.captureInferenceOwner("dictationCleanup");
  assert.equal(accountAPersonal(), true);
  usePolicyStore.setState({ status: "managed", policy: anthropicPolicy, accountId: "account-b" });
  useEnterpriseIdentityStore.setState({
    accountId: "account-b",
    workspaceId: "workspace-b",
    authGeneration: 2,
    status: "ready",
    config: anthropicConfig("workspace-b"),
    managedScopes: SCOPES,
    enforcedScopes: SCOPES,
  });
  unsub();
  assert.equal(
    accountAPersonal(),
    false,
    "Account A's personal dictation must not dispatch into Account B's managed Anthropic"
  );
  assert.equal(routeChangedCount, 1, "Account A personal -> Account B managed notifies listeners");

  // Signed-out (null) -> Managed Account B also fences via captureInferenceOwner.
  usePolicyStore.setState({ status: "unmanaged", policy: null, accountId: null });
  useEnterpriseIdentityStore.setState({
    accountId: null,
    workspaceId: null,
    authGeneration: null,
    status: "idle",
    config: null,
    managedScopes: [],
    enforcedScopes: [],
  });
  const signedOutOwner = store.captureInferenceOwner("dictationCleanup");
  assert.equal(signedOutOwner(), true);
  usePolicyStore.setState({ status: "managed", policy: anthropicPolicy, accountId: "account-b" });
  useEnterpriseIdentityStore.setState({
    accountId: "account-b",
    workspaceId: "workspace-b",
    authGeneration: 3,
    status: "ready",
    config: anthropicConfig("workspace-b"),
    managedScopes: SCOPES,
    enforcedScopes: SCOPES,
  });
  assert.equal(signedOutOwner(), false);
});
