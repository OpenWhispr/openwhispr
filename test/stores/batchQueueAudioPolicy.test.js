const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const en = require("../../src/locales/en/translation.json");

const transcription = { getApiKey: () => "", useLocalWhisper: true };
const diarization = { enabled: false, modelsReady: false, numSpeakers: null };
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function setup(t, accountId = "account-a") {
  const scope = { accountId, visibleAccountId: accountId };
  const scopeListeners = [];
  const switchAccount = (next) => {
    scope.accountId = next;
    for (const callback of scopeListeners) callback({ accountId: next, visibleAccountId: next });
  };
  const cancelled = [];
  const calls = [];
  const saved = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        cancelUploadTranscription: (id) => cancelled.push(id),
        cancelUrlDownload() {},
        deleteTempFile() {},
        getNoteWriteGuard: async () => ({ accountId: scope.accountId, authGeneration: 1 }),
        getDatabaseAccountScope: async () => ({ ...scope }),
        onDatabaseAccountScopeChanged: (callback) => {
          scopeListeners.push(callback);
          return () => {};
        },
      },
    },
  });
  // Each transcription waits until the test settles it through `results[i]`.
  const results = [];
  globalThis.__audioPolicyBatch = {
    calls,
    saved,
    transcribe: () =>
      new Promise((resolve) => {
        results.push(resolve);
      }),
  };
  t.after(() => {
    delete globalThis.__audioPolicyBatch;
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-policy-batch-",
    mockModules: {
      "/services/fileTranscription": `export async function transcribeFileWithSpeakers(...args) { globalThis.__audioPolicyBatch.calls.push(args); return globalThis.__audioPolicyBatch.transcribe(); }`,
      "/services/managedTranscription": `export const isManagedTranscriptionActive = () => !globalThis.__audioPolicyBatch.localRoute;`,
      "/services/uploadNotes": `export async function saveUploadNote(...args) { globalThis.__audioPolicyBatch.saved.push(args); return { success: true, note: { id: 7 } }; } export const uploadTitleFallback = () => "Audio";`,
      "/stores/settingsStore": `export const getSettings = () => ({});`,
    },
  });
  const store = await vite.ssrLoadModule("/stores/batchQueueStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const setPolicy = (meetingRecordingEnabled, audioUploadEnabled) =>
    usePolicyStore.setState({
      status: "managed",
      appVersion: "1.11.0",
      policy: { minAppVersion: null, features: { meetingRecordingEnabled, audioUploadEnabled } },
    });
  setPolicy(true, true);
  store.addFiles([
    { name: "one.wav", path: "/tmp/one.wav", sizeBytes: 1 },
    { name: "two.wav", path: "/tmp/two.wav", sizeBytes: 1 },
  ]);
  const run = async () => {
    store.processBatchQueue({ transcription, folderId: null }, diarization);
    await flush();
  };
  const items = () =>
    store.useBatchQueueStore
      .getState()
      .queue.map(({ status, error, retryOnNextRun }) => ({ status, error, retryOnNextRun }));
  return {
    store,
    vite,
    calls,
    saved,
    cancelled,
    results,
    setPolicy,
    usePolicyStore,
    run,
    items,
    switchAccount,
  };
}

async function setupShared(t) {
  installBrowserGlobals(t);
  return createRendererServer(t, { cachePrefix: "openwhispr-upload-refusal-codes-" });
}

test("upload restrictions prevent a managed-provider batch from starting", async (t) => {
  const { store, calls, setPolicy } = await setup(t);
  setPolicy(true, false);
  store.processBatchQueue({ transcription, folderId: null }, diarization);
  assert.equal(store.useBatchQueueStore.getState().isProcessing, false);
  assert.equal(calls.length, 0);
});

test("a managed batch with a saved Sarvam preference has no personal upload credential", async (t) => {
  const { store, calls, results } = await setup(t);
  store.processBatchQueue(
    {
      transcription: {
        cloudTranscriptionProvider: "sarvam",
        getApiKey: () => assert.fail("managed uploads do not use the saved personal key"),
      },
      folderId: null,
    },
    diarization
  );
  await flush();
  assert.equal(calls[0][1].sarvamKeyGeneration, null);
  globalThis.__audioPolicyBatch.localRoute = true;
  results[0]({ success: true, text: "Managed transcript" });
  await flush();
  assert.equal(calls[1][1].sarvamKeyGeneration, null);
  results[1]({ success: false, code: "PROVIDER_CREDENTIAL_CHANGED" });
  await flush();
});

test("a personal Sarvam batch shows each finished piece as progress", async (t) => {
  const { store, calls, usePolicyStore } = await setup(t);
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  globalThis.__audioPolicyBatch.localRoute = true;
  let report;
  Object.assign(globalThis.window.electronAPI, {
    getSarvamKeyGeneration: async () => 3,
    onUploadTranscriptionProgress: (listener) => {
      report = listener;
      return () => (report = undefined);
    },
  });
  store.processBatchQueue(
    {
      transcription: { cloudTranscriptionProvider: "sarvam", getApiKey: () => "" },
      folderId: null,
    },
    diarization
  );
  await flush();
  assert.equal(calls[0][1].sarvamKeyGeneration, 3);
  report({ chunksCompleted: 1, chunksTotal: 2 });
  assert.equal(store.useBatchQueueStore.getState().queue[0].progress, 45);
});

test("an upload restriction cancels an active batch and discards late results; meeting-only restrictions leave it running", async (t) => {
  const { store, calls, saved, cancelled, results, setPolicy, run, items } = await setup(t);
  await run();
  assert.equal(calls.length, 1);
  setPolicy(false, true);
  assert.equal(store.useBatchQueueStore.getState().isProcessing, true);
  assert.equal(cancelled.length, 0);
  setPolicy(false, false);
  assert.equal(store.useBatchQueueStore.getState().isProcessing, false);
  assert.equal(cancelled.length, 1);
  results[0]({ success: true, text: "late result" });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(saved.length, 0);
  assert.deepEqual(
    items(),
    [
      { status: "error", error: en.notes.upload.disabledByOrg, retryOnNextRun: true },
      { status: "queued", error: undefined, retryOnNextRun: undefined },
    ],
    "the item in flight names the org; the rest wait to be retried"
  );
});

test("a batch stopped by policy shows the page banner's reason for that policy", async (t) => {
  for (const [policy, expected] of [
    [
      {
        status: "managed",
        appVersion: "1.0.0",
        policy: { minAppVersion: "1.11.0", features: { audioUploadEnabled: true } },
      },
      en.common.policyTranscriptionRestricted,
    ],
  ]) {
    const { usePolicyStore, run, items } = await setup(t);
    await run();
    usePolicyStore.setState(policy);
    assert.equal(items()[0].error, expected, policy.status);
  }
});

for (const status of ["error", "loading"]) {
  test(`a policy that's ${status} leaves a running batch running`, async (t) => {
    const { store, cancelled, usePolicyStore, run } = await setup(t);
    await run();

    usePolicyStore.setState({ status, policy: null });

    assert.equal(store.useBatchQueueStore.getState().isProcessing, true);
    assert.equal(cancelled.length, 0);
  });
}

test("a server's policy refusal ends the run and leaves the rest queued", async (t) => {
  const { store, calls, results, run, items } = await setup(t);
  await run();
  results[0]({ success: false, code: "POLICY_AUDIO_UPLOAD_DISABLED", error: "raw server text" });
  await flush();

  assert.equal(calls.length, 1, "the next item isn't sent to be refused too");
  assert.equal(store.useBatchQueueStore.getState().isProcessing, false);
  assert.deepEqual(items(), [
    { status: "error", error: "disabledByOrg", retryOnNextRun: true },
    { status: "queued", error: undefined, retryOnNextRun: undefined },
  ]);
});

test("Transcribe retries the item policy stopped along with the rest once uploads are allowed", async (t) => {
  const { calls, saved, results, setPolicy, run, items } = await setup(t);
  await run();
  setPolicy(true, false);
  await run();
  assert.equal(calls.length, 1, "Transcribe stays refused while uploads are off");
  assert.equal(items()[0].retryOnNextRun, true, "the reason stays shown until then");

  setPolicy(true, true);
  await run();
  results[1]({ success: true, text: "One" });
  await flush();
  results[2]({ success: true, text: "Two" });
  await flush();

  assert.deepEqual(
    calls.slice(1).map(([path]) => path),
    ["/tmp/one.wav", "/tmp/two.wav"]
  );
  assert.equal(saved.length, 2);
  assert.deepEqual(
    items().map(({ status }) => status),
    ["done", "done"]
  );
});

test("Cancel all still cancels every unfinished item", async (t) => {
  const { store, run, items } = await setup(t);
  await run();
  store.cancelBatch();
  assert.deepEqual(
    items().map(({ status, error }) => ({ status, error })),
    [
      { status: "error", error: "batchCancelled" },
      { status: "error", error: "batchCancelled" },
    ]
  );
});

for (const [label, settings, approved, keeps] of [
  ["revoking its model stops the run", {}, ["small"], false],
  ["a list that still approves its model leaves it running", {}, ["base", "small"], true],
  [
    "a cloud upload with a stale refused model keeps running",
    { uploadTranscriptionMode: "openwhispr", uploadUseLocalWhisper: false },
    ["small"],
    true,
  ],
]) {
  test(`a batch: ${label}`, async (t) => {
    const { managedPolicy } = require("../helpers/harness/policyFixtures");
    const { store, cancelled, usePolicyStore, run, items, vite } = await setup(t);
    globalThis.__audioPolicyBatch.localRoute = true;
    const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
    useSettingsStore.setState({
      uploadTranscriptionMode: "local",
      uploadUseLocalWhisper: true,
      uploadLocalTranscriptionProvider: "whisper",
      uploadWhisperModel: "base",
      localTranscriptionProvider: "whisper",
      whisperModel: "base",
      ...settings,
    });
    const approve = (allowedLocalModels) =>
      usePolicyStore.setState({
        status: "managed",
        appVersion: "1.11.1",
        policy: managedPolicy({
          transcription: { allowedModes: ["local", "openwhispr"], allowedLocalModels },
        }),
      });
    approve(["base"]);
    await run();

    approve(approved);

    assert.equal(store.useBatchQueueStore.getState().isProcessing, keeps);
    assert.equal(cancelled.length, keeps ? 0 : 1);
    if (!keeps) {
      assert.deepEqual(items(), [
        { status: "error", error: en.models.policy.modelBlocked, retryOnNextRun: true },
        { status: "queued", error: undefined, retryOnNextRun: undefined },
      ]);
    }
  });
}

test("a local model refusal stops a batch, as every later item would meet it too", async (t) => {
  const { isUploadPolicyRefusal } = await (
    await setupShared(t)
  ).ssrLoadModule("/components/notes/shared.ts");
  for (const code of [
    "POLICY_MODEL_BLOCKED",
    "POLICY_LOCAL_MODE_BLOCKED",
    "POLICY_APP_VERSION_BLOCKED",
  ]) {
    assert.equal(isUploadPolicyRefusal({ code }), true, code);
  }
  assert.equal(isUploadPolicyRefusal({ code: "NETWORK_ERROR" }), false);
});

test("switching workspaces before a queued upload finishes skips title generation", async (t) => {
  const { store, saved, results, vite } = await setup(t);
  const { useEnterpriseIdentityStore, inferenceRoutingKey } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  useEnterpriseIdentityStore.setState({
    accountId: "member",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    managedScopes: ["noteFormatting"],
    enforcedScopes: ["noteFormatting"],
    config: {
      workspaceId: "workspace-a",
      generation: 1,
      providers: [
        {
          provider: "anthropic",
          mode: "managed_required",
          allowManualSetup: false,
          config: {
            allowedModels: ["claude-sonnet-4-6"],
            scopeDefaults: { noteFormatting: "claude-sonnet-4-6" },
          },
        },
      ],
    },
  });
  assert.equal(inferenceRoutingKey("noteFormatting"), "managed:member:workspace-a");
  store.clearBatchQueue();
  store.addFiles([{ name: "meeting.wav", path: "/tmp/meeting.wav", sizeBytes: 1 }]);
  let titleCalls = 0;
  store.processBatchQueue(
    {
      transcription,
      generateTitle: async () => {
        titleCalls += 1;
        return "AI title";
      },
      folderId: null,
    },
    diarization
  );
  await flush();
  useEnterpriseIdentityStore.setState({ workspaceId: "workspace-b" });
  results[0]({ success: true, text: "Confidential workspace A transcript" });
  await flush();

  assert.equal(titleCalls, 0, "workspace A transcript must not be sent to workspace B for a title");
  assert.equal(saved.length, 1);
  assert.equal(saved[0][0].title, "Audio");

  // A file queued earlier and then transcribed under workspace B still generates its title.
  store.clearBatchQueue();
  store.addFiles([{ name: "next.wav", path: "/tmp/next.wav", sizeBytes: 1 }]);
  store.processBatchQueue(
    {
      transcription,
      generateTitle: async () => {
        titleCalls += 1;
        return "Workspace B title";
      },
      folderId: null,
    },
    diarization
  );
  await flush();
  results[1]({ success: true, text: "Workspace B transcript" });
  await flush();

  assert.equal(titleCalls, 1);
  assert.equal(saved.length, 2);
  assert.equal(saved[1][0].title, "Workspace B title");
});

test("waiting files in a batch skip AI titles after a workspace switch during an earlier file", async (t) => {
  const { store, results, saved, vite } = await setup(t);
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const managedProvider = (workspaceId) => ({
    workspaceId,
    version: 1,
    generation: 1,
    providers: [
      {
        provider: "anthropic",
        mode: "managed_required",
        allowManualSetup: false,
        config: {
          allowedModels: ["claude-sonnet-4-6"],
          scopeDefaults: { noteFormatting: "claude-sonnet-4-6" },
        },
      },
    ],
  });
  useEnterpriseIdentityStore.setState({
    accountId: "member",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    managedScopes: ["noteFormatting"],
    enforcedScopes: ["noteFormatting"],
    config: managedProvider("workspace-a"),
  });
  let titleCalls = 0;
  store.processBatchQueue(
    {
      transcription,
      generateTitle: async () => {
        titleCalls += 1;
        return "Should not run";
      },
      folderId: null,
    },
    diarization
  );
  await flush();
  // Switch to another managed workspace while the first queued file is transcribing.
  useEnterpriseIdentityStore.setState({
    workspaceId: "workspace-b",
    config: managedProvider("workspace-b"),
  });
  results[0]({ success: true, text: "First A transcript" });
  await flush();
  results[1]({ success: true, text: "Second A transcript" });
  await flush();

  assert.equal(titleCalls, 0, "neither file in workspace A's batch may use workspace B's provider");
  assert.equal(saved.length, 2);
  assert.deepEqual(
    saved.map(([note]) => note.title),
    ["Audio", "Audio"]
  );
});

for (const next of [null, "account-b"]) {
  test(`leaving the account for ${next ?? "a guest"} ends its batch and empties the queue`, async (t) => {
    const { store, calls, saved, cancelled, results, run, items, switchAccount } = await setup(t);
    await run();
    switchAccount(next);
    // Main cancels the file it was on and answers after the change.
    results[0]({ success: true, text: "Account A's words" });
    await flush();
    assert.equal(calls.length, 1, "the next file is never sent as the next account");
    assert.equal(cancelled.length, 1);
    assert.deepEqual(saved, []);
    assert.deepEqual(items(), []);
    assert.equal(store.useBatchQueueStore.getState().isProcessing, false);
  });
}

test("a guest who signs in keeps the batch they started", async (t) => {
  const { calls, saved, results, run, switchAccount } = await setup(t, null);
  await run();
  switchAccount("account-a");
  results[0]({ success: true, text: "First" });
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(saved.length, 1);
});

test("a batch saves its notes for the account that started it", async (t) => {
  const { saved, results, run } = await setup(t);
  await run();
  results[0]({ success: true, text: "First" });
  await flush();
  assert.deepEqual(saved[0][0].writeGuard, { accountId: "account-a", authGeneration: 1 });
});

async function signIn(vite) {
  const token = { token: "token-a", generation: 1 };
  globalThis.window.location = { origin: "https://desktop.openwhispr.test" };
  globalThis.window.electronAPI.authGetTokenState = async () => ({ ...token });
  const auth = await vite.ssrLoadModule("/lib/authRequestContext.ts");
  const answer = (user) =>
    auth.handleAuthRequestSuccess({
      data: user ? { user: { id: user }, session: { id: "session" } } : null,
      response: new Response("{}"),
      request: {
        url: "https://auth.openwhispr.test/api/auth/get-session",
        headers: new Headers({ Authorization: `Bearer ${token.token}` }),
        openWhisprAuthGeneration: token.generation,
      },
    });
  await answer("account-a");
  assert.equal(auth.getAuthRequestContextSnapshot().sessionUserId, "account-a");
  return { auth, answer };
}

// The server can answer with no session just after a sign-in; the account hasn't left for that.
test("a no-session answer keeps the account's batch", async (t) => {
  const { vite, calls, saved, results, run } = await setup(t);
  const { auth, answer } = await signIn(vite);
  await run();
  await answer(null);
  assert.equal(auth.getAuthRequestContextSnapshot().sessionUserId, null);
  results[0]({ success: true, text: "First" });
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(saved.length, 1);
});

test("losing the account's token ends its batch", async (t) => {
  const { vite, calls, saved, results, run, items } = await setup(t);
  const { auth } = await signIn(vite);
  await run();
  auth.observeAuthTokenState({ token: null, generation: 2 });
  results[0]({ success: true, text: "First" });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(saved.length, 0);
  assert.deepEqual(items(), []);
});
