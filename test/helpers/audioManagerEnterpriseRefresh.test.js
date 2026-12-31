const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

// useAudioRecording starts a batch recording without waiting for the workspace's
// Enterprise answer, so the real processAudio has to: it decides where audio goes.

const identity = { accountId: "account-a", workspaceId: "workspace-a", authGeneration: 1 };
const refused = {
  ...identity,
  success: false,
  status: "error",
  code: "ENTERPRISE_REQUIRED",
  error: "refused",
  enforcementRequired: false,
  enforcedScopes: [],
  enforcedAudioOperations: [],
};
const managedRequired = {
  ...identity,
  success: true,
  status: "network",
  config: {
    workspaceId: "workspace-a",
    generation: 1,
    providers: [
      {
        provider: "azure",
        mode: "managed_required",
        allowManualSetup: false,
        version: 1,
        config: {
          endpoint: "https://company.openai.azure.com",
          transcription: { allowedDeployments: ["company"], defaultDeployment: "company" },
        },
      },
    ],
  },
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function setUp(t) {
  const loaded = await loadAudioManager(t, {
    cachePrefix: "openwhispr-enterprise-refresh-route-test-",
    settingsKey: "__enterpriseRefreshRouteSettings",
    settings: {
      useLocalWhisper: false,
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: "http://10.0.0.5:8000/v1",
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "custom",
      enterpriseSetupMode: "auto",
      enterpriseTranscriptionSetupMode: "auto",
      preferredLanguage: "en",
      customDictionary: [],
      appDictationRules: [],
      isSignedIn: true,
    },
  });
  const { useEnterpriseIdentityStore, refreshEnterpriseIdentityForUse } =
    await loaded.vite.ssrLoadModule("/stores/enterpriseIdentityStore.ts");
  const { usePolicyStore } = await loaded.vite.ssrLoadModule("/stores/policyStore.ts");
  const { getManagedTranscriptionResolution } = await loaded.vite.ssrLoadModule(
    "/services/managedTranscription.ts"
  );
  usePolicyStore.setState({ status: "unmanaged", appVersion: "1.12.0", policy: null });

  let answer = refused;
  loaded.window.electronAPI.getManagedEnterpriseConfig = async () => answer;
  const routes = [];
  const errors = [];
  const manager = loaded.createManager({
    isProcessing: true,
    onStateChange() {},
    onTranscriptionComplete() {},
    onError: (error) => errors.push(error),
    processWithOpenAIAPI: async () => {
      routes.push(getManagedTranscriptionResolution()?.kind ?? "personal");
      return { success: true, text: "hello", rawText: "hello" };
    },
  });
  return {
    routes,
    errors,
    refreshForUse: refreshEnterpriseIdentityForUse,
    clear: () => useEnterpriseIdentityStore.getState().clear(),
    refresh: () => useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1),
    setAnswer: (next) => (answer = next),
    process: () =>
      manager.processAudio(new Blob(["speech"], { type: "audio/webm" }), { durationSeconds: 2 }),
  };
}

for (const [name, answer, route] of [
  ["a personal workspace", refused, "personal"],
  ["a workspace that requires a managed provider", managedRequired, "managed"],
]) {
  test(`a recording waits for the first answer of ${name}`, async (t) => {
    const h = await setUp(t);
    const pending = Promise.withResolvers();
    h.setAnswer(pending.promise);
    void h.refresh();

    const processing = h.process();
    await settle();
    assert.deepEqual(h.routes, [], "no upload before the answer");
    pending.resolve(answer);
    await processing;
    assert.deepEqual(h.routes, [route]);
    assert.deepEqual(h.errors, []);
  });
}

test("a recording made during a recheck follows a workspace that just became managed", async (t) => {
  const h = await setUp(t);
  await h.refresh();
  const answeredAt = Date.now();
  t.mock.method(Date, "now", () => answeredAt + 6 * 60_000);
  const pending = Promise.withResolvers();
  h.setAnswer(pending.promise);
  // The press starts the recheck; the recording ends while it is still running.
  void h.refreshForUse();

  const processing = h.process();
  await settle();
  assert.deepEqual(h.routes, [], "no upload on the personal route before the answer");
  pending.resolve(managedRequired);
  await processing;
  assert.deepEqual(h.routes, ["managed"]);
});

test("a workspace change during the wait sends nothing and says so in the app's language", async (t) => {
  const h = await setUp(t);
  const pending = Promise.withResolvers();
  h.setAnswer(pending.promise);
  void h.refresh();

  const processing = h.process();
  await settle();
  h.clear();
  pending.resolve(refused);
  await processing;
  assert.deepEqual(h.routes, []);
  assert.deepEqual(
    h.errors.map((error) => error.messageKey),
    ["hooks.audioRecording.workspaceChanged.description"]
  );
});
