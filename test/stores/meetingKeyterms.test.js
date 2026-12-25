const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Meeting keyterms come from the effective dictionary: personal words, then the
// active workspace's shared words. Hidden and paused words never reach
// sharedDictionaryHints (selectSharedHintWords), so they never reach a meeting.

const SPACE_A = "11111111-1111-4111-8111-111111111111";

function entry(cloudId, spaceId, word) {
  return {
    cloudId,
    spaceId,
    word,
    addedByUserId: null,
    createdAt: "2026-10-20T00:00:00.000Z",
    updatedAt: "2026-10-20T00:00:00.000Z",
  };
}

// A synced snapshot: the member reads the workspace list and Space A.
function snapshot(entries, hiddenIds = []) {
  return {
    entries,
    hiddenIds,
    meta: {
      scopes: [
        { space_id: null, name: "Workspace", member_count: 3, word_count: 0 },
        { space_id: SPACE_A, name: "Space A", member_count: 2, word_count: 0 },
      ],
      contributors: [],
      paused: false,
      syncedAt: "2026-10-20T00:00:00.000Z",
    },
  };
}

// Runs the real path: snapshot → selectSharedHintWords → settings store →
// meeting transcription options. Corti BYOK is the route that carries keyterms.
async function prepareWithDictionary(
  t,
  { customDictionary, sharedSnapshot, attendeeNames, mode = "providers", provider = "corti" }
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
  const { selectSharedHintWords } = await vite.ssrLoadModule("/utils/sharedDictionaryHints.ts");
  useSettingsStore.setState({
    meetingTranscriptionMode: mode,
    meetingCloudTranscriptionProvider: provider,
    customDictionary,
    sharedDictionaryHints: selectSharedHintWords(sharedSnapshot),
  });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  await store.prepareTranscription(attendeeNames);
  assert.equal(prepared.length, 1, "prepare must reach main");
  return prepared[0];
}

test("meeting keyterms include shared words, exclude hidden", async (t) => {
  const options = await prepareWithDictionary(t, {
    customDictionary: ["Piha", "OpenWhispr"],
    sharedSnapshot: snapshot(
      [
        entry("s1", SPACE_A, "Openwhispr"),
        entry("s2", SPACE_A, "Qdrant"),
        entry("s3", SPACE_A, "Hidden"),
        entry("w1", null, "ARR"),
      ],
      ["s3"]
    ),
  });

  assert.deepEqual(options.keyterms, ["Piha", "OpenWhispr", "Qdrant", "ARR"]);
});

test("meeting keyterms keep every personal word and fill shared ones to 100 in all", async (t) => {
  const workspaceEntries = Array.from({ length: 500 }, (_, i) => entry(`w${i}`, null, `Team${i}`));
  const options = await prepareWithDictionary(t, {
    customDictionary: ["Piha"],
    sharedSnapshot: snapshot(workspaceEntries),
  });

  assert.equal(options.keyterms[0], "Piha");
  assert.equal(options.keyterms.length, 100);
});

test("meeting keyterms include calendar attendee names on managed cloud and BYOK Deepgram, prioritized above trailing shared words", async (t) => {
  const workspaceEntries = Array.from({ length: 150 }, (_, i) => entry(`w${i}`, null, `Team${i}`));
  const options = await prepareWithDictionary(t, {
    mode: "openwhispr",
    customDictionary: ["OpenWhispr"],
    sharedSnapshot: snapshot(workspaceEntries),
    attendeeNames: ["Priya Deshmukh", "openwhispr", "ops@example.com", "Søren Lindqvist"],
  });

  assert.equal(options.keyterms.length, 100);
  assert.equal(options.keyterms[0], "OpenWhispr");
  assert.equal(options.keyterms[1], "Priya Deshmukh");
  assert.equal(options.keyterms[2], "Søren Lindqvist");
  assert.equal(options.keyterms.includes("ops@example.com"), false);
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

test("meeting keyterms exclude suppressed personal words from personalCount so attendees still outrank shared words", async (t) => {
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
    cachePrefix: "openwhispr-meeting-keyterms-suppressed-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    meetingTranscriptionMode: "openwhispr",
    customDictionary: ["ActivePersonal", "SuppressedWord"],
    sharedDictionaryHints: {
      space: [],
      workspace: Array.from({ length: 120 }, (_, i) => `Team${i}`),
      suppressedPersonal: ["SuppressedWord"],
    },
  });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  await store.prepareTranscription(["Priya Deshmukh"]);
  assert.equal(prepared.length, 1);
  const options = prepared[0];

  // With personalCount = 1 (not 2), attendee lands at index 1 right after ActivePersonal,
  // before Team0..TeamN (never shifted past Team0 by the suppressed word).
  assert.equal(options.keyterms[0], "ActivePersonal");
  assert.equal(options.keyterms[1], "Priya Deshmukh");
  assert.equal(options.keyterms.includes("SuppressedWord"), false);
});
