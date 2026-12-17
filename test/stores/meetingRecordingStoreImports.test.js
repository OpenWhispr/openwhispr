const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("meetingRecordingStore still loads under the renderer harness after the reducer extraction", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-store-import-test-",
  });

  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const reducer = await vite.ssrLoadModule("/stores/meetingSegmentReducer.ts");

  assert.equal(typeof store.startRecording, "function");
  assert.equal(typeof store.useMeetingRecordingStore?.getState, "function");
  assert.equal(typeof reducer.reduceMeetingSegmentEvent, "function");
  const initial = store.useMeetingRecordingStore.getState();
  assert.deepEqual(initial.segments, []);
  assert.equal(initial.micPartial, "");
  assert.equal(initial.systemPartial, "");
});

test("personal meeting options carry the personal dictionary and the meeting's own Sarvam mode", async (t) => {
  const calls = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        meetingTranscriptionPrepare: async (options) => {
          calls.push(options);
          return { success: false };
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-personal-options-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { prepareTranscription } = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");

  useSettingsStore.setState({
    meetingFollowsTranscription: false,
    meetingTranscriptionMode: "providers",
    meetingCloudTranscriptionProvider: "corti",
    customDictionary: ["Personal"],
  });
  await prepareTranscription();
  const options = calls.at(-1);
  assert.equal(options.provider, "corti-realtime");
  assert.deepEqual(options.keyterms, ["Personal"]);

  useSettingsStore.setState({
    meetingCloudTranscriptionProvider: "sarvam",
    meetingCloudTranscriptionModel: "saaras:v4",
    sarvamMode: "verbatim",
    meetingSarvamMode: "translit",
  });
  await prepareTranscription();
  assert.equal(calls.at(-1).sarvamMode, "translit");
  assert.deepEqual(calls.at(-1).keyterms, ["Personal"]);
});
