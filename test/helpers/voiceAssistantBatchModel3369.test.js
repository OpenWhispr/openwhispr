// Regression test for #3369: the voice assistant always showed "Transcription failed"
// with Gemini 3.5 Transcribe Live selected, on every platform. Its take goes through
// the batch file route (resolveFileTranscriptionRoute -> resolveTranscriptionRoute),
// which sent the streaming-only Live model ID to Gemini's batch API, and Gemini
// answered 400 for every take. This calls the real Voice Assistant entry point.
// Tinfoil is not checked here: its route returns model null because the attested
// client picks the model (see transcriptionRoute.test.js), so a route-level
// assertion would mean nothing.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

function geminiConfig(cloudTranscriptionModel) {
  return {
    useLocalWhisper: false,
    localTranscriptionProvider: "whisper",
    whisperModel: "base",
    parakeetModel: "parakeet-tdt-0.6b-v3",
    isOpenWhisprCloud: false,
    getApiKey: () => "unused",
    cloudTranscriptionProvider: "gemini",
    cloudTranscriptionBaseUrl: "",
    cloudTranscriptionModel,
    language: "en",
    transcriptionMode: "providers",
  };
}

test("#3369: the voice assistant's batch route never sends Gemini's Live model", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-voice-assistant-3369-test-",
    mockModules: {
      "/lib/auth": "export const withSessionRefresh = (fn) => fn();",
    },
  });
  const { resolveFileTranscriptionRoute } = await vite.ssrLoadModule(
    "/services/fileTranscription.ts"
  );

  const live = resolveFileTranscriptionRoute(geminiConfig("gemini-3.5-transcribe-live"));
  assert.notEqual(live.transport, "error", live.message);
  assert.equal(live.transport, "proxied");
  assert.equal(live.provider, "gemini");
  assert.equal(
    live.model,
    "gemini-3.5-transcribe",
    "the Live model streams only; Gemini's batch API rejects it"
  );

  const batch = resolveFileTranscriptionRoute(geminiConfig("gemini-3.5-transcribe"));
  assert.equal(batch.transport, "proxied");
  assert.equal(batch.model, "gemini-3.5-transcribe");
});
