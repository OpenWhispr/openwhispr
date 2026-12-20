const test = require("node:test");
const assert = require("node:assert/strict");
const loadRouting = () => import("../../src/helpers/dictationStreamingRouting.js");

test("a BYOK custom Hosted STT endpoint is not language gated", async () => {
  const { resolveStreamingProviderName } = await loadRouting();
  assert.equal(
    resolveStreamingProviderName({
      settings: {
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionModel: "orukeet-v0.1.0",
        cloudTranscriptionBaseUrl: "https://stt.example.test",
      },
      context: "dictation",
      sttConfig: null,
      language: "ja",
    }),
    "hosted-stt"
  );
});
