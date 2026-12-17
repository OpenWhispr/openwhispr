const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/components/onboarding/setupEligibility.ts");

const TRANSCRIPTION_PROVIDERS = [{ id: "openai" }, { id: "groq" }];
const LLM_PROVIDERS = [{ id: "anthropic" }, { id: "groq" }];

function availability(overrides = {}) {
  return load().then(({ getOnboardingSetupAvailability }) =>
    getOnboardingSetupAvailability({
      transcriptionProviders: TRANSCRIPTION_PROVIDERS,
      llmProviders: LLM_PROVIDERS,
      supportedLocalTranscriptionModels: [{ id: "base" }],
      ...overrides,
    })
  );
}

test("BYOK requires a usable provider for both stages", async () => {
  assert.equal((await availability({ transcriptionProviders: [], llmProviders: [] })).byok, false);
  assert.equal((await availability({ llmProviders: [] })).byok, false);
  assert.equal((await availability({ transcriptionProviders: [] })).byok, false);
  assert.equal((await availability()).byok, true);
});

test("self-hosted eligibility is independent from hosted provider mode", async () => {
  const result = await availability({ transcriptionProviders: [], llmProviders: [] });
  assert.equal(result.byok, false);
  assert.equal(result.selfHosted, true);
});

test("local setup requires a device-supported speech model", async () => {
  assert.equal((await availability({ supportedLocalTranscriptionModels: [] })).local, false);
  assert.equal(
    (await availability({ supportedLocalTranscriptionModels: [{ id: "orukeet-v0.1.0" }] })).local,
    true
  );
});
