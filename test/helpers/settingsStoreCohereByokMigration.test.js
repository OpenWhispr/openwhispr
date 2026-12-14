const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("migrates legacy unprefixed Cohere BYOK model IDs silently on startup", async (t) => {
  const { storage } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-cohere-byok-migration-test-",
  });
  const load = async (seed) => {
    storage.clear();
    for (const [key, value] of Object.entries(seed)) storage.setItem(key, value);
    vite.moduleGraph.invalidateAll();
    const [settingsMod, retiredSwitchMod] = await Promise.all([
      vite.ssrLoadModule("/stores/settingsStore.ts"),
      vite.ssrLoadModule("/stores/retiredModelSwitchStore.ts"),
    ]);
    return {
      store: settingsMod.useSettingsStore,
      retiredSwitchStore: retiredSwitchMod.useRetiredModelSwitchStore,
    };
  };

  await t.test(
    "repoints dictation, inherited upload, explicit meeting, and remembered Cohere models",
    async () => {
      const { store, retiredSwitchStore } = await load({
        _providerSettingsMigrated: "1",
        uploadTranscriptionMigrated: "true",
        meetingFollowsTranscription: "false",
        cloudTranscriptionProvider: "cohere",
        cloudTranscriptionModel: " transcribe-2.0-nano ",
        uploadCloudTranscriptionProvider: "",
        uploadCloudTranscriptionModel: "transcribe-2.0",
        meetingCloudTranscriptionProvider: "cohere",
        meetingCloudTranscriptionModel: "transcribe-2.0-nano",
        transcriptionModelByProvider: JSON.stringify({
          "dictation:cohere": "transcribe-2.0-nano",
          "upload:cohere": "transcribe-2.0",
          "meeting:cohere": " transcribe-2.0-nano ",
          "dictation:custom": "transcribe-2.0",
        }),
      });

      const state = store.getState();
      assert.equal(state.cloudTranscriptionModel, "cohere-transcribe-2.0-nano");
      assert.equal(state.uploadCloudTranscriptionModel, "cohere-transcribe-2.0");
      assert.equal(state.meetingCloudTranscriptionModel, "cohere-transcribe-2.0-nano");
      assert.deepEqual(state.transcriptionModelByProvider, {
        "dictation:cohere": "cohere-transcribe-2.0-nano",
        "upload:cohere": "cohere-transcribe-2.0",
        "meeting:cohere": "cohere-transcribe-2.0-nano",
        "dictation:custom": "transcribe-2.0",
      });
      assert.equal(localStorage.getItem("_cohereByokModelIdsMigrated"), "1");
      assert.deepEqual(retiredSwitchStore.getState().events, []);
      assert.equal(localStorage.getItem("retiredModelSwitchesQueue"), null);
    }
  );

  await t.test(
    "leaves non-Cohere providers untouched even if they store transcribe-2.0",
    async () => {
      const { store } = await load({
        _providerSettingsMigrated: "1",
        uploadTranscriptionMigrated: "true",
        meetingFollowsTranscription: "false",
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionModel: "transcribe-2.0",
        uploadCloudTranscriptionProvider: "openai",
        uploadCloudTranscriptionModel: "transcribe-2.0",
      });

      const state = store.getState();
      assert.equal(state.cloudTranscriptionModel, "transcribe-2.0");
      assert.equal(state.uploadCloudTranscriptionModel, "transcribe-2.0");
    }
  );

  await t.test(
    "restores migrated Cohere model when switching back from another provider",
    async () => {
      const { store } = await load({
        _providerSettingsMigrated: "1",
        uploadTranscriptionMigrated: "true",
        meetingFollowsTranscription: "false",
        cloudTranscriptionProvider: "openai",
        cloudTranscriptionModel: "gpt-transcribe",
        transcriptionModelByProvider: JSON.stringify({
          "dictation:cohere": "transcribe-2.0-nano",
        }),
      });

      store.getState().switchCloudTranscriptionProvider("dictation", "cohere");
      assert.equal(store.getState().cloudTranscriptionModel, "cohere-transcribe-2.0-nano");
    }
  );

  await t.test(
    "migrates upload and meeting scopes copied by earlier startup migrations",
    async () => {
      const { store } = await load({
        _providerSettingsMigrated: "1",
        cloudTranscriptionProvider: "cohere",
        cloudTranscriptionModel: "transcribe-2.0-nano",
      });

      const state = store.getState();
      assert.equal(state.cloudTranscriptionModel, "cohere-transcribe-2.0-nano");
      assert.equal(state.uploadCloudTranscriptionModel, "cohere-transcribe-2.0-nano");
      assert.equal(state.meetingCloudTranscriptionModel, "cohere-transcribe-2.0-nano");
      assert.equal(localStorage.getItem("_cohereByokModelIdsMigrated"), "1");
    }
  );

  await t.test(
    "migrates inherited meeting model, tolerates malformed memory JSON, and respects the one-shot latch",
    async () => {
      const { store } = await load({
        _providerSettingsMigrated: "1",
        uploadTranscriptionMigrated: "true",
        meetingFollowsTranscription: "false",
        cloudTranscriptionProvider: "cohere",
        cloudTranscriptionModel: "transcribe-2.0",
        meetingCloudTranscriptionProvider: "",
        meetingCloudTranscriptionModel: "transcribe-2.0-nano",
        transcriptionModelByProvider: "{not-json",
      });

      assert.equal(store.getState().cloudTranscriptionModel, "cohere-transcribe-2.0");
      assert.equal(store.getState().meetingCloudTranscriptionModel, "cohere-transcribe-2.0-nano");
      assert.equal(localStorage.getItem("_cohereByokModelIdsMigrated"), "1");

      const { store: latchedStore } = await load({
        _providerSettingsMigrated: "1",
        uploadTranscriptionMigrated: "true",
        meetingFollowsTranscription: "false",
        _cohereByokModelIdsMigrated: "1",
        cloudTranscriptionProvider: "cohere",
        cloudTranscriptionModel: "transcribe-2.0-nano",
      });

      assert.equal(latchedStore.getState().cloudTranscriptionModel, "transcribe-2.0-nano");
    }
  );
});
