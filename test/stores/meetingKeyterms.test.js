const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function prepareWithDictionary(
  t,
  { customDictionary, attendeeNames, mode = "providers", provider = "corti" }
) {
  const prepared = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        meetingTranscriptionPrepare: async (options) => {
          prepared.push(options);
          return { success: true };
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-keyterms-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    meetingTranscriptionMode: mode,
    meetingCloudTranscriptionProvider: provider,
    customDictionary,
  });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  await store.prepareTranscription(attendeeNames);
  assert.equal(prepared.length, 1, "prepare must reach main");
  return prepared[0];
}

test("meeting keyterms include calendar attendee names on BYOK Deepgram, after the personal words", async (t) => {
  const options = await prepareWithDictionary(t, {
    provider: "deepgram",
    customDictionary: ["OpenWhispr"],
    attendeeNames: ["Priya Deshmukh", "openwhispr", "ops@example.com", "Søren Lindqvist"],
  });

  assert.deepEqual(options.keyterms, ["OpenWhispr", "Priya Deshmukh", "Søren Lindqvist"]);
});

test("extractAttendeeKeytermNames filters resources, declined guests, emails, and duplicates", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-attendee-keyterms-test-",
  });
  const { extractAttendeeKeytermNames } = await vite.ssrLoadModule("/utils/noteAttendees.ts");
  const names = extractAttendeeKeytermNames(
    JSON.stringify([
      { displayName: "Ada Lovelace", email: "ada@example.com" },
      { displayName: "Boardroom A", email: "room@calendar.google.com", resource: true },
      { displayName: "Declined Guest", email: "declined@example.com", responseStatus: "declined" },
      {
        displayName: "Self Host",
        email: "self@example.com",
        self: true,
        responseStatus: "declined",
      },
      { displayName: "grace@example.com", email: "grace@example.com" },
      { displayName: "ada lovelace", email: "ada2@example.com" },
      { displayName: "  Alan Turing  ", email: "alan@example.com" },
    ])
  );
  assert.deepEqual(names, ["Ada Lovelace", "Self Host", "Alan Turing"]);
});
