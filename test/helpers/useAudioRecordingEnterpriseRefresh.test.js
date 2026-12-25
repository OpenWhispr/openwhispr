const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { deferred } = require("./harness/deferred");
const { managedPolicy } = require("./harness/policyFixtures");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.sttConfig = { success: true };
    this.callbacks = {};
    this.state = { isRecording: false, isProcessing: false, isStreaming: false };
    this.preparedCount = 0;
    this.startCount = 0;
    this.streamingStartCount = 0;
    this.stopCount = 0;
    FakeAudioManager.instance = this;
  }
  getState() { return this.state; }
  setCallbacks(callbacks) { this.callbacks = callbacks; }
  setVoiceAgentRequested(value) { this.voiceAgentRequested = value; }
  setAssistantSelectionContext() {}
  setTranslationRequested(value) { this.translationRequested = value; }
  shouldUseStreaming() { return Boolean(globalThis.__enterpriseRefreshStreaming); }
  getStreamingProviderName() { return globalThis.__enterpriseRefreshStreaming ? "deepgram" : null; }
  getActiveStreamingProviderName() { return this.getStreamingProviderName(); }
  isSttConfigStale() { return false; }
  getRecordingAudioLevel() { return null; }
  prepareMicCapture() { this.preparedCount += 1; }
  cancelPreparedMicCapture() {}
  cleanup() {}
  async startRecording() {
    this.startCount += 1;
    this.state = { isRecording: true, isProcessing: false, isStreaming: false };
    this.callbacks.onStateChange?.(this.state);
    return true;
  }
  async startStreamingRecording() {
    this.streamingStartCount += 1;
    this.state = { isRecording: true, isProcessing: false, isStreaming: true };
    this.callbacks.onStateChange?.(this.state);
    return true;
  }
  stopRecording() {
    if (!this.state.isRecording) return false;
    this.stopCount += 1;
    this.state = { isRecording: false, isProcessing: true, isStreaming: false };
    this.callbacks.onStateChange?.(this.state);
    return true;
  }
}
`;

// A start that wrongly waits never settles, so it has to time out.
const HANGS_ON_REGRESSION = { timeout: 30_000 };

const identity = { accountId: "account-a", workspaceId: "workspace-a", authGeneration: 1 };
const refusedNonEnterprise = {
  ...identity,
  success: false,
  status: "error",
  code: "ENTERPRISE_REQUIRED",
  error: "refused",
  enforcementRequired: false,
  enforcedScopes: [],
  enforcedAudioOperations: [],
};

async function setup(t, { streaming = false, initialStorage = {} } = {}) {
  let root = null;
  let configAnswer = refusedNonEnterprise;
  let configRequests = 0;
  let now = Date.parse("2026-12-25T12:00:00.000Z");
  globalThis.__enterpriseRefreshStreaming = streaming;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__enterpriseRefreshStreaming;
  });

  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    initialStorage,
    window: {
      addEventListener: noopDispose,
      removeEventListener: noopDispose,
      setInterval: () => 1,
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        captureDictationTarget: async () => {},
        dictationLifecycleStateChanged: async () => true,
        getManagedEnterpriseConfig: async () => {
          configRequests += 1;
          return typeof configAnswer === "function" ? configAnswer() : configAnswer;
        },
      },
    },
  });
  t.mock.method(Date, "now", () => now);

  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-enterprise-refresh-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const { default: FakeAudioManager } = await vite.ssrLoadModule("/helpers/audioManager");

  usePolicyStore.setState({ status: "unmanaged", appVersion: "1.12.0", policy: null });
  useSettingsStore.setState({
    transcriptionMode: "self-hosted",
    useLocalWhisper: false,
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "custom",
    toneStyleEnabled: false,
    isSignedIn: true,
  });

  let api;
  const toast = () => {};
  const hookOptions = { onDemoEvent: () => {} };
  function Harness() {
    api = useAudioRecording(toast, hookOptions);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));

  return {
    api,
    manager: FakeAudioManager.instance,
    usePolicyStore,
    useSettingsStore,
    useEnterpriseIdentityStore,
    setAnswer(next) {
      configAnswer = next;
    },
    getRequests: () => configRequests,
    advanceMs(ms) {
      now += ms;
    },
  };
}

test(
  "self-hosted push-to-talk after 5+ min idle does not stall on a delayed enterprise recheck",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t);
    await h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
    assert.equal(h.getRequests(), 1);

    h.advanceMs(5 * 60_000);
    const stalled = deferred();
    h.setAnswer(() => stalled.promise);

    await React.act(async () => {
      assert.equal(await h.api.startRecording(), true);
    });
    assert.equal(
      h.manager.startCount,
      1,
      "batch recording starts immediately while recheck stalls"
    );
    assert.equal(h.getRequests(), 2, "background recheck is still triggered");

    await React.act(async () => {
      assert.equal(await h.api.stopRecording(), true);
    });
    assert.equal(h.manager.stopCount, 1, "short push-to-talk utterance stops normally");

    stalled.resolve(refusedNonEnterprise);
  }
);

test(
  "first-sign-in batch recording does not block mic start on a slow enterprise refresh",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t);
    const stalled = deferred();
    h.setAnswer(() => stalled.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);

    await React.act(async () => {
      assert.equal(await h.api.startRecording(), true);
    });
    assert.equal(h.manager.startCount, 1);

    stalled.resolve(refusedNonEnterprise);
  }
);

test(
  "streaming recording waits for a first-sign-in enterprise refresh before connecting",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t, { streaming: true });
    const pending = deferred();
    h.setAnswer(() => pending.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);

    let startPromise;
    await React.act(async () => {
      startPromise = h.api.startRecording();
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.equal(h.manager.streamingStartCount, 0, "streaming must wait before sending audio");

    await React.act(async () => {
      pending.resolve(refusedNonEnterprise);
      assert.equal(await startPromise, true);
    });
    assert.equal(h.manager.streamingStartCount, 1);
  }
);

test(
  "managed enterprise workspace awaits pending refresh and enforces policy before starting",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t, {
      initialStorage: {
        "managedEnterpriseScopes:account-a:workspace-a": JSON.stringify({
          managed: ["transcription"],
          enforced: ["transcription"],
          managedAudioOperations: ["batch"],
          enforcedAudioOperations: ["batch"],
        }),
      },
    });
    h.useSettingsStore.setState({
      transcriptionMode: "local",
      useLocalWhisper: true,
      localTranscriptionProvider: "whisper",
      whisperModel: "small",
    });
    h.usePolicyStore.setState({
      status: "managed",
      appVersion: "1.12.0",
      policy: {
        ...managedPolicy({
          transcription: {
            allowedModes: ["local", "enterprise"],
            allowedLocalModels: ["small"],
            allowedByokProviders: [],
            allowedEnterpriseProviders: ["azure"],
          },
        }),
        features: { agentEnabled: true },
      },
    });
    const pending = deferred();
    h.setAnswer(() => pending.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);

    let startPromise;
    await React.act(async () => {
      startPromise = h.api.startRecording();
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.equal(h.manager.startCount, 0, "enforced workspace holds recording start during fetch");

    // If the workspace is cleared while the start is waiting on the enterprise
    // refresh, startRecording aborts without starting capture.
    await React.act(async () => {
      h.useEnterpriseIdentityStore.getState().clear();
      pending.resolve({
        ...identity,
        success: false,
        status: "error",
        code: "AUTH_EXPIRED",
        error: "expired",
        enforcementRequired: true,
        enforcedScopes: ["transcription"],
        enforcedAudioOperations: ["batch"],
      });
      assert.equal(await startPromise, false);
    });
    assert.equal(h.manager.startCount, 0, "aborted managed workspace never starts recording");
  }
);

const selfHostedPolicy = (overrides = {}) => ({
  status: "managed",
  appVersion: "1.12.0",
  policy: {
    ...managedPolicy({
      transcription: {
        allowedModes: ["self-hosted", "providers"],
        allowedLocalModels: null,
        allowedByokProviders: ["custom", "deepgram"],
        allowedEnterpriseProviders: [],
      },
    }),
    features: { agentEnabled: true },
    ...overrides,
  },
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test(
  "a managed policy without Enterprise routing does not hold the microphone for a recheck",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t);
    await h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
    h.usePolicyStore.setState(selfHostedPolicy());
    await settle();
    h.advanceMs(5 * 60_000);
    const stalled = deferred();
    h.setAnswer(() => stalled.promise);

    await React.act(async () => {
      assert.equal(await h.api.startRecording(), true);
    });
    assert.equal(h.manager.startCount, 1);
    stalled.resolve(refusedNonEnterprise);
  }
);

test(
  "a key released while the start is still running stops the recording once it began",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t);
    const stalled = deferred();
    h.setAnswer(() => stalled.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
    const target = deferred();
    globalThis.window.electronAPI.captureDictationTarget = () => target.promise;

    await React.act(async () => {
      const startPromise = h.api.startRecording();
      await settle();
      void h.api.stopRecording();
      target.resolve();
      assert.equal(await startPromise, true);
    });
    assert.equal(h.manager.startCount, 1);
    assert.equal(h.manager.stopCount, 1);
    stalled.resolve(refusedNonEnterprise);
  }
);

test(
  "the weekly Cloud limit waits for the answer, which can move the dictation off Cloud",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t);
    h.useSettingsStore.setState({
      transcriptionMode: "openwhispr",
      cloudTranscriptionMode: "openwhispr",
    });
    globalThis.window.electronAPI.cloudUsage = async () => ({
      success: true,
      isSubscribed: false,
      wordsUsed: 2040,
      limit: 2000,
    });
    await React.act(async () => h.manager.callbacks.onError({ code: "LIMIT_REACHED" }));
    const pending = deferred();
    h.setAnswer(() => pending.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);

    await React.act(async () => {
      const startPromise = h.api.startRecording();
      await settle();
      pending.resolve({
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
      });
      assert.equal(await startPromise, true);
    });
    assert.equal(h.manager.startCount, 1);
  }
);

test(
  "signed-in Cloud batch dictation does not hold the microphone for a recheck",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t);
    h.useSettingsStore.setState({
      transcriptionMode: "openwhispr",
      cloudTranscriptionMode: "openwhispr",
    });
    const stalled = deferred();
    h.setAnswer(() => stalled.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);

    await React.act(async () => {
      assert.equal(await h.api.startRecording(), true);
    });
    assert.equal(h.manager.startCount, 1);
    stalled.resolve(refusedNonEnterprise);
  }
);

test(
  "a start that turns into streaming late still waits for the answer",
  HANGS_ON_REGRESSION,
  async (t) => {
    const h = await setup(t);
    const pending = deferred();
    h.setAnswer(() => pending.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
    // An app rule or a late STT config decides after the first check.
    globalThis.window.electronAPI.captureDictationTarget = async () => {
      globalThis.__enterpriseRefreshStreaming = true;
    };

    let startPromise;
    await React.act(async () => {
      startPromise = h.api.startRecording();
      await settle();
    });
    assert.equal(h.manager.streamingStartCount, 0, "no audio leaves before the answer");

    await React.act(async () => {
      pending.resolve(refusedNonEnterprise);
      assert.equal(await startPromise, true);
    });
    assert.equal(h.manager.streamingStartCount, 1);
    assert.equal(h.manager.startCount, 0);
  }
);

for (const [name, voiceAgentRequested, overrides] of [
  [
    "dictation",
    false,
    { transcription: managedPolicy({ transcription: { allowedModes: [] } }).transcription },
  ],
  ["the assistant", true, { features: { agentEnabled: false } }],
]) {
  test(
    `a policy that turns off ${name} during the wait stops the start`,
    HANGS_ON_REGRESSION,
    async (t) => {
      const h = await setup(t, { streaming: true });
      h.usePolicyStore.setState(selfHostedPolicy());
      const pending = deferred();
      h.setAnswer(() => pending.promise);
      void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);

      let startPromise;
      await React.act(async () => {
        startPromise = h.api.startRecording({ voiceAgentRequested });
        await settle();
      });
      assert.equal(h.manager.streamingStartCount, 0);

      await React.act(async () => {
        h.usePolicyStore.setState(selfHostedPolicy(overrides));
        pending.resolve(refusedNonEnterprise);
        assert.equal(await startPromise, false);
      });
      assert.equal(h.manager.streamingStartCount, 0);
    }
  );
}

for (const [name, change, expected] of [
  [
    "makes the workspace managed records a batch instead",
    () => {
      globalThis.__enterpriseRefreshStreaming = false;
    },
    { started: true, batch: 1 },
  ],
  [
    "comes after a sign-out starts nothing",
    (h) => h.useEnterpriseIdentityStore.getState().clear(),
    { started: false, batch: 0 },
  ],
  [
    "comes with a policy that turns off dictation starts nothing",
    (h) =>
      h.usePolicyStore.setState(
        selfHostedPolicy({
          transcription: managedPolicy({ transcription: { allowedModes: [] } }).transcription,
        })
      ),
    { started: false, batch: 0 },
  ],
]) {
  test(`a late streaming start whose answer ${name}`, HANGS_ON_REGRESSION, async (t) => {
    const h = await setup(t);
    const pending = deferred();
    h.setAnswer(() => pending.promise);
    void h.useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
    globalThis.window.electronAPI.captureDictationTarget = async () => {
      globalThis.__enterpriseRefreshStreaming = true;
    };

    await React.act(async () => {
      const startPromise = h.api.startRecording();
      await settle();
      change(h);
      pending.resolve(refusedNonEnterprise);
      assert.equal(await startPromise, expected.started);
    });
    assert.equal(h.manager.streamingStartCount, 0);
    assert.equal(h.manager.startCount, expected.batch);
  });
}
