const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { deferred } = require("./harness/deferred");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const FIVE_MINUTES_MS = 5 * 60_000;
const IDENTITY = { accountId: "account-a", workspaceId: "workspace-a", authGeneration: 1 };

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    globalThis.__enterpriseRefreshFixture.manager = this;
    this.sttConfig = { success: true };
    this.state = {};
  }
  getState() { return { ...this.state }; }
  setCallbacks(callbacks) { this.callbacks = callbacks; }
  setVoiceAgentRequested() {}
  setTranslationRequested() {}
  beginSelectionCapture() {}
  shouldUseStreaming() { return false; }
  isSttConfigStale() { return false; }
  getRecordingAudioLevel() { return 0; }
  prepareMicCapture() { globalThis.__enterpriseRefreshFixture.prepares++; }
  cancelPreparedMicCapture() { globalThis.__enterpriseRefreshFixture.cancelledPrepares++; }
  cancelRecording() { this.state.isRecording = false; this.callbacks?.onStateChange?.(this.getState()); return true; }
  stopRecording() { return this.cancelRecording(); }
  cleanup() { this.callbacks = null; }
  async startRecording() {
    globalThis.__enterpriseRefreshFixture.starts++;
    this.state.isRecording = true;
    this.callbacks?.onStateChange?.(this.getState());
    return true;
  }
}
`;

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function mountHook(t, { getManagedEnterpriseConfig } = {}) {
  const fixture = {
    starts: 0,
    prepares: 0,
    cancelledPrepares: 0,
    requests: 0,
    now: Date.parse("2026-12-23T12:00:00.000Z"),
  };
  globalThis.__enterpriseRefreshFixture = fixture;
  t.after(() => delete globalThis.__enterpriseRefreshFixture);

  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  const noopDispose = () => () => {};
  const reported = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        dictationLifecycleStateChanged: async (state) => {
          reported.push(state);
          return true;
        },
        captureDictationTarget: async () => {},
        getManagedEnterpriseConfig: async (...args) => {
          fixture.requests += 1;
          return getManagedEnterpriseConfig(...args);
        },
      },
    },
  });
  const container = installHookDom(t);
  t.mock.method(Date, "now", () => fixture.now);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-enterprise-refresh-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
    },
  });

  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  usePolicyStore.setState({
    status: "unmanaged",
    managed: false,
    policy: null,
    appVersion: "1.12.7",
  });
  useSettingsStore.setState({
    isSignedIn: true,
    transcriptionMode: "local",
    useLocalWhisper: true,
    localTranscriptionProvider: "whisper",
    whisperModel: "base",
    cloudTranscriptionMode: "openwhispr",
    enterpriseSetupMode: "auto",
  });

  let api;
  const noop = () => {};
  const demoOptions = { onDemoEvent: noop };
  function Harness() {
    api = useAudioRecording(noop, demoOptions);
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });
  reported.length = 0;

  return {
    api: () => api,
    fixture,
    reported,
    usePolicyStore,
    useSettingsStore,
    useEnterpriseIdentityStore,
  };
}

test("authorized local dictation starts without waiting on a stale enterprise background refresh", async (t) => {
  let reply = {
    ...IDENTITY,
    success: false,
    status: "error",
    code: "ENTERPRISE_REQUIRED",
    error: "not enterprise",
    enforcementRequired: false,
    enforcedScopes: [],
  };
  const h = await mountHook(t, {
    getManagedEnterpriseConfig: () => reply,
  });

  await h.useEnterpriseIdentityStore
    .getState()
    .refresh(IDENTITY.accountId, IDENTITY.workspaceId, IDENTITY.authGeneration);
  assert.equal(h.fixture.requests, 1);

  h.fixture.now += FIVE_MINUTES_MS;
  const stalled = deferred();
  reply = stalled.promise;

  let started;
  await React.act(async () => {
    started = await h.api().startRecording();
  });

  assert.equal(started, true);
  assert.equal(h.fixture.starts, 1);
  assert.equal(h.fixture.requests, 2, "background refresh still runs without blocking capture");

  await React.act(async () => {
    await h.api().cancelRecording();
  });

  // A second dictation while the earlier background refresh is still stalled must not block either.
  await React.act(async () => {
    started = await h.api().startRecording();
  });

  assert.equal(started, true);
  assert.equal(h.fixture.starts, 2);

  stalled.resolve({
    ...IDENTITY,
    success: false,
    status: "error",
    code: "MANAGED_CONFIG_FAILED",
    error: "This operation was aborted",
    enforcementRequired: false,
    enforcedScopes: [],
  });
  await flush();
});

test("releasing push-to-talk during a pending initial enterprise check cancels instead of starting late", async (t) => {
  const initial = deferred();
  const h = await mountHook(t, {
    getManagedEnterpriseConfig: () => initial.promise,
  });

  void h.useEnterpriseIdentityStore
    .getState()
    .refresh(IDENTITY.accountId, IDENTITY.workspaceId, IDENTITY.authGeneration);

  let starting;
  await React.act(async () => {
    starting = h.api().startRecording();
    await flush();
  });

  assert.equal(h.api().isPreparing, true);
  assert.equal(h.fixture.starts, 0);

  await React.act(async () => {
    await h.api().stopRecording();
  });

  assert.equal(h.api().isPreparing, false);
  assert.equal(h.api().isStopping, true);

  let result;
  await React.act(async () => {
    initial.resolve({
      ...IDENTITY,
      success: false,
      status: "error",
      code: "MANAGED_CONFIG_FAILED",
      error: "This operation was aborted",
      enforcementRequired: false,
      enforcedScopes: [],
    });
    result = await starting;
  });

  assert.equal(result, false);
  assert.equal(h.fixture.starts, 0, "must not start recording after key release");
  assert.equal(h.api().isRecording, false);
  assert.equal(h.api().isPreparing, false);
  assert.equal(h.api().isStopping, false);
  assert.deepEqual(h.reported, ["preparing", "idle"]);
});

test("unseen workspace initial enterprise check still gates local capture until answered", async (t) => {
  const initial = deferred();
  const h = await mountHook(t, {
    getManagedEnterpriseConfig: () => initial.promise,
  });

  void h.useEnterpriseIdentityStore
    .getState()
    .refresh(IDENTITY.accountId, IDENTITY.workspaceId, IDENTITY.authGeneration);

  let settled = false;
  let starting;
  await React.act(async () => {
    starting = h
      .api()
      .startRecording()
      .then((value) => {
        settled = true;
        return value;
      });
    await flush();
  });

  assert.equal(settled, false, "unseen workspace waits for initial enterprise answer");
  assert.equal(h.fixture.starts, 0);

  await React.act(async () => {
    initial.resolve({
      ...IDENTITY,
      success: false,
      status: "error",
      code: "ENTERPRISE_REQUIRED",
      error: "not enterprise",
      enforcementRequired: false,
      enforcedScopes: [],
    });
    assert.equal(await starting, true);
  });

  assert.equal(h.fixture.starts, 1);
});

test("non-local dictation still awaits a stale enterprise refresh before starting capture", async (t) => {
  let reply = {
    ...IDENTITY,
    success: false,
    status: "error",
    code: "ENTERPRISE_REQUIRED",
    error: "not enterprise",
    enforcementRequired: false,
    enforcedScopes: [],
  };
  const h = await mountHook(t, {
    getManagedEnterpriseConfig: () => reply,
  });

  await h.useEnterpriseIdentityStore
    .getState()
    .refresh(IDENTITY.accountId, IDENTITY.workspaceId, IDENTITY.authGeneration);

  h.useSettingsStore.setState({
    transcriptionMode: "openwhispr",
    useLocalWhisper: false,
    cloudTranscriptionMode: "openwhispr",
  });

  h.fixture.now += FIVE_MINUTES_MS;
  const pending = deferred();
  reply = pending.promise;

  let settled = false;
  let starting;
  await React.act(async () => {
    starting = h
      .api()
      .startRecording()
      .then((value) => {
        settled = true;
        return value;
      });
    await flush();
  });

  assert.equal(settled, false, "cloud dictation waits for enterprise refresh");
  assert.equal(h.fixture.starts, 0);

  await React.act(async () => {
    pending.resolve({
      ...IDENTITY,
      success: false,
      status: "error",
      code: "ENTERPRISE_REQUIRED",
      error: "not enterprise",
      enforcementRequired: false,
      enforcedScopes: [],
    });
    assert.equal(await starting, true);
  });

  assert.equal(h.fixture.starts, 1);
});

test("unseen workspace initial enterprise check still enforces policy disallowing local dictation", async (t) => {
  const initial = deferred();
  const h = await mountHook(t, {
    getManagedEnterpriseConfig: () => initial.promise,
  });

  void h.useEnterpriseIdentityStore
    .getState()
    .refresh(IDENTITY.accountId, IDENTITY.workspaceId, IDENTITY.authGeneration);

  let starting;
  await React.act(async () => {
    starting = h.api().startRecording();
    await flush();
  });

  assert.equal(h.fixture.starts, 0);

  await React.act(async () => {
    h.usePolicyStore.setState({
      status: "managed",
      managed: true,
      appVersion: "1.12.7",
      policy: {
        version: 1,
        transcription: {
          allowedModes: ["local"],
          allowedLocalModels: ["small"],
          allowedByokProviders: [],
          allowedEnterpriseProviders: [],
        },
        llm: {
          allowedModes: ["enterprise"],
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
      },
    });
    initial.resolve({
      ...IDENTITY,
      success: false,
      status: "error",
      code: "ENTERPRISE_REQUIRED",
      error: "not enterprise",
      enforcementRequired: false,
      enforcedScopes: [],
    });
    assert.equal(await starting, false);
  });

  assert.equal(h.fixture.starts, 0);
  assert.deepEqual(h.reported, ["preparing", "idle"]);
});
