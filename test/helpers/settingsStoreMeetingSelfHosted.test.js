const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const DICTATION_URL = "http://192.168.11.83:8090";
const DICTATION_MODEL = "large-v3";
const MEETING_URL = "http://192.168.11.85:8090";
const MEETING_MODEL = "meeting-asr";

const SELF_HOSTED_PROFILE = {
  transcriptionMode: "self-hosted",
  meetingTranscriptionMode: "self-hosted",
  remoteTranscriptionUrl: DICTATION_URL,
  remoteTranscriptionModel: DICTATION_MODEL,
  meetingFollowsTranscription: "false",
};

test("note recording has its own self-hosted server and never falls back to dictation or OpenAI", async (t) => {
  const { storage } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-self-hosted-test-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
  });
  const load = async (seed) => {
    storage.clear();
    for (const [key, value] of Object.entries(seed)) storage.setItem(key, value);
    vite.moduleGraph.invalidateAll();
    const mod = await vite.ssrLoadModule("/stores/settingsStore.ts");
    return { mod, store: mod.useSettingsStore };
  };
  const resolved = (mod, store) => mod.selectResolvedMeetingTranscription(store.getState());

  await t.test(
    "meetings use only the Note Recording URL and model, never dictation's or the OpenAI default",
    async () => {
      const { mod, store } = await load({});
      store.getState().setRemoteTranscriptionUrl(DICTATION_URL);
      store.getState().setRemoteTranscriptionModel(DICTATION_MODEL);
      // An empty Note Recording tab must not route meetings to dictation's server or OpenAI's default base.
      assert.equal(resolved(mod, store).remoteTranscriptionUrl, "");
      assert.equal(resolved(mod, store).remoteTranscriptionModel, "");
      assert.notEqual(resolved(mod, store).remoteTranscriptionUrl, "https://api.openai.com/v1");

      store.getState().setMeetingRemoteTranscriptionUrl(MEETING_URL);
      store.getState().setMeetingRemoteTranscriptionModel(MEETING_MODEL);
      const state = store.getState();
      assert.equal(state.remoteTranscriptionUrl, DICTATION_URL, "dictation URL untouched");
      assert.equal(state.remoteTranscriptionModel, DICTATION_MODEL, "dictation model untouched");
      assert.equal(resolved(mod, store).remoteTranscriptionUrl, MEETING_URL);
      assert.equal(resolved(mod, store).remoteTranscriptionModel, MEETING_MODEL);
    }
  );

  await t.test("an existing self-hosted profile seeds its Note Recording server once", async () => {
    const { mod, store } = await load(SELF_HOSTED_PROFILE);
    const state = store.getState();
    assert.equal(state.meetingRemoteTranscriptionUrl, DICTATION_URL);
    assert.equal(state.meetingRemoteTranscriptionModel, DICTATION_MODEL);
    assert.equal(resolved(mod, store).remoteTranscriptionUrl, DICTATION_URL);
    assert.equal(resolved(mod, store).remoteTranscriptionModel, DICTATION_MODEL);
    assert.equal(storage.getItem("meetingSelfHostedMigrated"), "true");
  });

  await t.test("the seed preserves explicit meeting keys and runs only once", async () => {
    const kept = await load({
      ...SELF_HOSTED_PROFILE,
      meetingRemoteTranscriptionUrl: MEETING_URL,
    });
    assert.equal(kept.store.getState().meetingRemoteTranscriptionUrl, MEETING_URL);
    assert.equal(kept.store.getState().meetingRemoteTranscriptionModel, DICTATION_MODEL);

    const alreadyDone = await load({
      ...SELF_HOSTED_PROFILE,
      meetingSelfHostedMigrated: "true",
    });
    assert.equal(storage.getItem("meetingRemoteTranscriptionUrl"), null);
    assert.equal(storage.getItem("meetingRemoteTranscriptionModel"), null);
    assert.equal(alreadyDone.store.getState().meetingRemoteTranscriptionUrl, "");

    await load({});
    assert.equal(storage.getItem("meetingSelfHostedMigrated"), "true");
    assert.equal(storage.getItem("meetingRemoteTranscriptionUrl"), null);
  });

  await t.test(
    "the Note Recording tab shows its own self-hosted server, not dictation's",
    async () => {
      await load({
        ...SELF_HOSTED_PROFILE,
        meetingRemoteTranscriptionUrl: MEETING_URL,
        meetingRemoteTranscriptionModel: MEETING_MODEL,
      });
      const { MeetingTranscriptionPanel } = await vite.ssrLoadModule(
        "/components/settings/MeetingSettings.tsx"
      );
      const html = renderToStaticMarkup(React.createElement(MeetingTranscriptionPanel));
      assert.ok(html.includes(MEETING_URL) && html.includes(MEETING_MODEL), "meeting server shown");
      assert.ok(
        !html.includes(DICTATION_URL) && !html.includes(DICTATION_MODEL),
        "dictation server hidden"
      );
    }
  );
});
