const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const managedPolicy = {
  version: 1,
  transcription: {
    allowedModes: ["local"],
    allowedByokProviders: [],
  },
  llm: {
    allowedModes: ["enterprise"],
    allowedByokProviders: [],
    allowedEnterpriseProviders: ["bedrock"],
  },
  features: { agentEnabled: true, webSearchEnabled: true },
  sharing: { externalLinkSharing: "allowed" },
  dataRetention: {
    audioRetentionMaxDays: null,
    localHistoryMode: "user_choice",
    cloudBackupAllowed: true,
  },
  minAppVersion: null,
};

test("enterprise-only transcription policy resolves meeting mode and provider before capture", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      meetingFollowsTranscription: "false",
      meetingTranscriptionMode: "openwhispr",
      meetingCloudTranscriptionProvider: "openai",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-enterprise-meeting-policy-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings, useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { isTranscriptionContextAllowed } = await vite.ssrLoadModule("/stores/policyRules.ts");
  for (const provider of ["azure", "openai-compatible"]) {
    usePolicyStore.setState({
      status: "managed",
      managed: true,
      appVersion: "1.11.0",
      policy: {
        ...managedPolicy,
        transcription: {
          allowedModes: ["enterprise"],
          allowedByokProviders: [],
          allowedEnterpriseProviders: [provider],
        },
      },
    });
    assert.equal(getSettings().meetingTranscriptionMode, "enterprise");
    assert.equal(getSettings().meetingCloudTranscriptionProvider, provider);
    assert.equal(
      isTranscriptionContextAllowed(usePolicyStore.getState(), getSettings(), "meeting"),
      true
    );
    assert.equal(useSettingsStore.getState().meetingTranscriptionMode, "openwhispr");
  }
});

test("runtime settings use managed fallbacks without overwriting raw preferences", async (t) => {
  const browser = installBrowserGlobals(t, {
    initialStorage: {
      transcriptionMode: "providers",
      useLocalWhisper: "false",
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "groq",
      cleanupMode: "providers",
      cleanupCloudMode: "byok",
      cleanupProvider: "openai",
      cleanupModel: "gpt-5.6-sol",
      bedrockRegion: "eu-west-2",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-effective-settings-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { isLlmSelectionAllowed, isTranscriptionContextAllowed } =
    await vite.ssrLoadModule("/stores/policyRules.ts");
  const { getSettings, useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: managedPolicy,
    appVersion: "1.8.1",
  });

  const effective = getSettings();
  assert.equal(effective.transcriptionMode, "local");
  assert.equal(effective.useLocalWhisper, true);
  assert.equal(effective.cleanupMode, "enterprise");
  assert.equal(effective.cleanupProvider, "bedrock");
  assert.ok(effective.cleanupModel);
  assert.match(effective.cleanupModel, /^eu\./);
  assert.equal(
    isTranscriptionContextAllowed(usePolicyStore.getState(), effective, "dictation"),
    true
  );
  assert.equal(
    isLlmSelectionAllowed(usePolicyStore.getState(), {
      mode: effective.cleanupMode,
      provider: effective.cleanupProvider,
    }),
    true
  );

  const raw = useSettingsStore.getState();
  assert.equal(raw.transcriptionMode, "providers");
  assert.equal(raw.useLocalWhisper, false);
  assert.equal(raw.cleanupMode, "providers");
  assert.equal(raw.cleanupProvider, "openai");
  assert.equal(browser.storage.getItem("transcriptionMode"), "providers");
  assert.equal(browser.storage.getItem("cleanupProvider"), "openai");

  usePolicyStore.setState({
    status: "unmanaged",
    managed: false,
    policy: null,
    appVersion: "1.8.1",
  });

  const unmanaged = getSettings();
  assert.equal(unmanaged.transcriptionMode, "providers");
  assert.equal(unmanaged.useLocalWhisper, false);
  assert.equal(unmanaged.cloudTranscriptionProvider, "groq");
});

test("managed transcription fallback binds known providers to their canonical endpoint", async (t) => {
  const customEndpoint = "https://custom.example.invalid/v1";
  installBrowserGlobals(t, {
    initialStorage: {
      // Sentinels, so the one-shot copies leave the scoped selections this case
      // is about alone.
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      meetingFollowsTranscription: "false",
      transcriptionMode: "providers",
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionModel: "custom-model",
      cloudTranscriptionBaseUrl: customEndpoint,
      meetingTranscriptionMode: "providers",
      meetingCloudTranscriptionProvider: "custom",
      meetingCloudTranscriptionModel: "custom-model",
      meetingCloudTranscriptionBaseUrl: customEndpoint,
      uploadTranscriptionMode: "providers",
      uploadCloudTranscriptionProvider: "custom",
      uploadCloudTranscriptionModel: "custom-model",
      uploadCloudTranscriptionBaseUrl: customEndpoint,
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-effective-endpoint-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings, useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const registry = await vite.ssrLoadModule("/models/modelRegistryData.json");
  const openai = registry.default.transcriptionProviders.find(
    (provider) => provider.id === "openai"
  );
  const providerPolicy = {
    ...managedPolicy,
    transcription: {
      allowedModes: ["providers"],
      allowedByokProviders: ["openai"],
    },
  };

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: providerPolicy,
    appVersion: "1.8.1",
  });

  const effective = getSettings();
  assert.equal(effective.cloudTranscriptionProvider, "openai");
  assert.equal(effective.cloudTranscriptionBaseUrl, openai.baseUrl);
  assert.equal(effective.cloudTranscriptionModel, openai.models[0].id);
  assert.equal(effective.meetingCloudTranscriptionProvider, "openai");
  assert.equal(effective.meetingCloudTranscriptionBaseUrl, openai.baseUrl);
  assert.equal(effective.uploadCloudTranscriptionProvider, "openai");
  assert.equal(effective.uploadCloudTranscriptionBaseUrl, openai.baseUrl);

  const raw = useSettingsStore.getState();
  assert.equal(raw.cloudTranscriptionProvider, "custom");
  assert.equal(raw.cloudTranscriptionBaseUrl, customEndpoint);
  assert.equal(raw.meetingCloudTranscriptionBaseUrl, customEndpoint);
  assert.equal(raw.uploadCloudTranscriptionBaseUrl, customEndpoint);
});

test("automatic Custom fallbacks never inherit another provider's endpoint", async (t) => {
  const unrelatedEndpoint = "https://unrelated.example.invalid/v1";
  installBrowserGlobals(t, {
    initialStorage: {
      transcriptionMode: "providers",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionBaseUrl: unrelatedEndpoint,
      cleanupMode: "providers",
      cleanupProvider: "openai",
      cleanupCloudBaseUrl: unrelatedEndpoint,
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-effective-custom-endpoint-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings, useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const customOnlyPolicy = {
    ...managedPolicy,
    transcription: {
      allowedModes: ["providers"],
      allowedByokProviders: ["custom"],
    },
    llm: {
      allowedModes: ["providers"],
      allowedByokProviders: ["custom"],
      allowedEnterpriseProviders: [],
    },
  };

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: customOnlyPolicy,
    appVersion: "1.8.1",
  });

  const effective = getSettings();
  assert.equal(effective.cloudTranscriptionProvider, "custom");
  assert.equal(effective.cloudTranscriptionBaseUrl, "");
  assert.equal(effective.cleanupProvider, "custom");
  assert.equal(effective.cleanupCloudBaseUrl, "");

  const raw = useSettingsStore.getState();
  assert.equal(raw.cloudTranscriptionProvider, "openai");
  assert.equal(raw.cloudTranscriptionBaseUrl, unrelatedEndpoint);
  assert.equal(raw.cleanupProvider, "openai");
  assert.equal(raw.cleanupCloudBaseUrl, unrelatedEndpoint);
});

test("Note Recording never inherits an unsupported self-hosted policy fallback", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      transcriptionMode: "self-hosted",
      meetingTranscriptionMode: "self-hosted",
      uploadTranscriptionMode: "self-hosted",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-effective-meeting-self-hosted-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const selfHostedPolicy = {
    ...managedPolicy,
    transcription: {
      allowedModes: ["self-hosted", "local"],
      allowedByokProviders: [],
    },
  };

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: selfHostedPolicy,
    appVersion: "1.8.1",
  });

  const effective = getSettings();
  assert.equal(effective.transcriptionMode, "self-hosted");
  assert.equal(effective.uploadTranscriptionMode, "self-hosted");
  assert.equal(effective.meetingTranscriptionMode, "local");
  assert.equal(effective.meetingUseLocalWhisper, true);
});

test("a managed screen-context denial forces the effective setting off without touching the preference", async (t) => {
  const browser = installBrowserGlobals(t, {
    initialStorage: { voiceAgentScreenContext: "true" },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-screen-context-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings, useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: {
      ...managedPolicy,
      features: { ...managedPolicy.features, screenContextEnabled: false },
    },
    appVersion: "1.8.1",
  });

  assert.equal(getSettings().voiceAgentScreenContext, false);
  // The raw preference survives the policy for when it lifts.
  assert.equal(useSettingsStore.getState().voiceAgentScreenContext, true);
  assert.equal(browser.storage.getItem("voiceAgentScreenContext"), "true");

  // A policy that omits the field (older server) leaves the setting alone.
  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: managedPolicy,
    appVersion: "1.8.1",
  });
  assert.equal(getSettings().voiceAgentScreenContext, true);

  usePolicyStore.setState({ status: "unmanaged", managed: false, policy: null });
  assert.equal(getSettings().voiceAgentScreenContext, true);
});

test("an enterprise-only transcription policy resolves for dictation and upload", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      transcriptionMode: "providers",
      useLocalWhisper: "false",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-effective-transcription-enterprise-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings, useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { isTranscriptionContextAllowed } = await vite.ssrLoadModule("/stores/policyRules.ts");

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: {
      ...managedPolicy,
      transcription: {
        allowedModes: ["enterprise"],
        allowedByokProviders: [],
        allowedEnterpriseProviders: ["azure"],
      },
    },
    appVersion: "1.10.0",
  });

  const effective = getSettings();
  assert.equal(effective.transcriptionMode, "enterprise");
  assert.equal(effective.useLocalWhisper, false);
  assert.equal(effective.uploadTranscriptionMode, "enterprise");
  assert.equal(
    isTranscriptionContextAllowed(usePolicyStore.getState(), effective, "dictation"),
    true
  );
  assert.equal(isTranscriptionContextAllowed(usePolicyStore.getState(), effective, "upload"), true);
  // Raw preferences are untouched.
  assert.equal(useSettingsStore.getState().transcriptionMode, "providers");
});

test("a local scope with no model stays unset under a policy that allows local", async (t) => {
  // Onboarding's local setup writes a switched-off row as local with no model.
  installBrowserGlobals(t, {
    initialStorage: {
      cleanupMode: "local",
      cleanupProvider: "",
      cleanupModel: "",
      chatAgentMode: "local",
      chatAgentProvider: "qwen",
      chatAgentModel: "qwen3.5-4b-q4_k_m",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-effective-local-unset-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: {
      ...managedPolicy,
      llm: { ...managedPolicy.llm, allowedModes: ["openwhispr", "local"] },
    },
    appVersion: "1.8.1",
  });

  const effective = getSettings();
  assert.equal(effective.cleanupMode, "local");
  assert.equal(effective.cleanupModel, "");
  // A scope with a model keeps it.
  assert.equal(effective.chatAgentModel, "qwen3.5-4b-q4_k_m");
});

test("a managed screen-context denial blanks the effective annotate hotkey only", async (t) => {
  const browser = installBrowserGlobals(t, {
    initialStorage: { annotateKey: "Alt+Shift+A" },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-policy-annotate-test-",
  });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getSettings, useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: {
      ...managedPolicy,
      features: { ...managedPolicy.features, screenContextEnabled: false },
    },
    appVersion: "1.8.1",
  });
  assert.equal(getSettings().annotateKey, "");
  // UI only: the stored key survives for when the policy lifts.
  assert.equal(useSettingsStore.getState().annotateKey, "Alt+Shift+A");
  assert.equal(browser.storage.getItem("annotateKey"), "Alt+Shift+A");

  usePolicyStore.setState({
    status: "managed",
    managed: true,
    policy: managedPolicy,
    appVersion: "1.8.1",
  });
  assert.equal(getSettings().annotateKey, "Alt+Shift+A");
});
