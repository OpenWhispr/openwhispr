const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/transcriptionFallback.js");

test("self-hosted Hosted STT and BYOK Gemini keep their start failures", async () => {
  const { failsOverStreamingSession, holdsAudioUntilConnected, resolveStreamingStartFallback } =
    await import("../../src/helpers/transcriptionFallback.js");
  const result = { success: false, status: 503 };
  assert.equal(
    resolveStreamingStartFallback({
      providerName: "hosted-stt",
      cloudTranscriptionMode: "byok",
      result,
    }),
    null
  );
  assert.equal(
    resolveStreamingStartFallback({
      providerName: "gemini",
      cloudTranscriptionMode: "byok",
      result,
    }),
    null
  );
  assert.equal(
    holdsAudioUntilConnected({
      providerName: "gemini",
      cloudTranscriptionMode: "byok",
    }),
    true
  );
  assert.equal(
    failsOverStreamingSession({
      providerName: "gemini",
      cloudTranscriptionMode: "byok",
    }),
    true
  );
});

test("a device policy's refusal is a policy refusal, so local fallback doesn't run", async () => {
  const { isTranscriptionPolicyRefusal } =
    await import("../../src/helpers/transcriptionFallback.js");
  assert.equal(isTranscriptionPolicyRefusal({ code: "DEVICE_POLICY_BLOCKED" }), true);
  assert.equal(isTranscriptionPolicyRefusal({ code: "POLICY_MODE_BLOCKED" }), true);
  assert.equal(isTranscriptionPolicyRefusal({ code: "NETWORK_POLICY_ERROR" }), false);
});

test("a refused Sarvam key or spent budget is shown at start instead of failing over", async () => {
  const { resolveStreamingStartFallback } = await load();
  const start = (code) =>
    resolveStreamingStartFallback({
      providerName: "sarvam",
      cloudTranscriptionMode: "byok",
      result: { success: false, code },
    });
  for (const code of [
    "API_KEY_MISSING",
    "PROVIDER_AUTH_FAILED",
    "PROVIDER_ACCESS_DENIED",
    "PROVIDER_QUOTA_EXHAUSTED",
  ])
    assert.equal(start(code), null, code);
  for (const code of [undefined, "PROVIDER_UNREACHABLE", "PROVIDER_TIMEOUT"])
    assert.equal(start(code), "session_unavailable", code);
});
