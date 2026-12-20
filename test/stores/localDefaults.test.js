const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("a fresh profile starts with local transcription and inference in every scope", async (t) => {
  installBrowserGlobals(t, { window: { electronAPI: {} } });
  const vite = await createRendererServer(t, { cachePrefix: "localwhispr-defaults-" });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = useSettingsStore.getState();

  for (const key of [
    "transcriptionMode",
    "meetingTranscriptionMode",
    "uploadTranscriptionMode",
    "cleanupMode",
    "noteFormattingMode",
    "translationMode",
    "dictationAgentMode",
    "chatAgentMode",
  ]) {
    assert.equal(state[key], "local", key);
  }
  assert.equal(state.useLocalWhisper, true);
  assert.equal(state.uploadUseLocalWhisper, true);
  assert.equal("isSignedIn" in state, false);
  assert.equal(localStorage.getItem("isSignedIn"), null);
});
