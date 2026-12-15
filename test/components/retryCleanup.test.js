const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("cleanup retry uses the saved raw text without audio, transcription or paste", async (t) => {
  const row = {
    id: 7,
    client_transcription_id: "first",
    status: "completed",
    has_audio: 0,
    text: "raw fallback",
    raw_text: "original",
    error_code: "CLEANUP_FAILED",
  };
  const writes = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getTranscriptionById: async () => row,
        updateTranscriptionText: async (...args) => {
          writes.push(args);
          return { success: true, transcription: { ...row, text: args[1], error_code: null } };
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-retry-cleanup-",
    mockModules: {
      "/services/ReasoningService": `
        export default { processText: (...args) => globalThis.__retryCleanup(...args) };
      `,
    },
  });
  const { retrySavedCleanup, canRetryCleanup } = await vite.ssrLoadModule(
    "/components/retryCleanup.ts"
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({ useCleanupModel: true, preferredLanguage: "en" });
  t.after(() => {
    delete globalThis.__retryCleanup;
  });
  assert.equal(canRetryCleanup({ ...row, route_kind: "translation" }), false);
  assert.equal(canRetryCleanup({ ...row, raw_text: " " }), false);
  assert.equal(canRetryCleanup({ ...row, error_code: null }), false);
  assert.equal(canRetryCleanup({ ...row, error_code: null, text: row.raw_text }), true);
  globalThis.__retryCleanup = () => {
    throw new Error("provider unavailable");
  };
  assert.equal(await retrySavedCleanup({ ...row, text: "changed" }), undefined);
  await assert.rejects(retrySavedCleanup(row), /provider unavailable/);
  globalThis.__retryCleanup = () => " ";
  assert.equal(await retrySavedCleanup(row), undefined);
  assert.equal(writes.length, 0);
  globalThis.__retryCleanup = (text, _model, _name, config) => {
    assert.equal(text, "original");
    assert.equal(config.requireCompleteOutput, true);
    return "Original.";
  };
  const updated = await retrySavedCleanup(row);
  assert.equal(updated.text, "Original.");
  assert.equal(updated.error_code, null);
  assert.deepEqual(writes, [
    [
      7,
      "Original.",
      "original",
      { text: row.text, client_transcription_id: "first", error_code: "CLEANUP_FAILED" },
    ],
  ]);
});
