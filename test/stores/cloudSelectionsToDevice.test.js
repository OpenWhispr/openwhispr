const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("an upgrade moves saved Cloud selections to this device and drops the signed-in flag", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      isSignedIn: "true",
      transcriptionMode: "openwhispr",
      meetingTranscriptionMode: "openwhispr",
      dictationAgentMode: "openwhispr",
      dictationAgentModel: "",
    },
    window: { electronAPI: {} },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-cloud-selections-" });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = useSettingsStore.getState();

  assert.equal(state.transcriptionMode, "local");
  assert.equal(state.meetingTranscriptionMode, "local");
  assert.equal(state.dictationAgentMode, "local");
  assert.equal("isSignedIn" in state, false);
  assert.equal(localStorage.getItem("isSignedIn"), null);
});
