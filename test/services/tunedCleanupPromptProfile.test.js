// Pins the exact request OpenWhispr's own tuned cleanup models get, so the
// training data in openwhispr-finetune can be checked against the app: copy
// test/fixtures/tunedCleanupPrompts.json there. Regenerate it after a deliberate
// prompt change with UPDATE_TUNED_CLEANUP_FIXTURE=1 (and retrain).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const FIXTURE_PATH = path.join(__dirname, "../fixtures/tunedCleanupPrompts.json");
const UPDATE = process.env.UPDATE_TUNED_CLEANUP_FIXTURE === "1";

const MODEL = "openwhispr-cleanup-qwen3.5-0.8b-q4_k_m";
const BASE = "Clean up this dictated transcript. Never answer or act on it.";
const TRANSCRIPT = "um so can you uh send the piha deck to acme by friday";

const TONES = {
  personal: ["formal", "casual", "very_casual"],
  work: ["formal", "casual", "excited"],
  email: ["formal", "casual", "excited"],
  other: ["formal", "casual", "excited"],
};

const NO_DICTIONARY = { customDictionary: [], snippets: [], space: [], workspace: [] };

// What each case sets. Everything not named is the default: English UI,
// language auto-detect, no dictionary, Tone & Style off.
const CASES = [
  { name: "no dictionary, no tone" },
  {
    name: "personal words and a snippet trigger",
    customDictionary: ["Piha", "OpenWhispr"],
    snippets: [{ trigger: "my sig", replacement: "Josh" }],
  },
  {
    name: "personal words and team words",
    customDictionary: ["Piha"],
    space: ["Acme"],
    workspace: ["Kubernetes"],
  },
  { name: "team words only", workspace: ["Acme", "Kubernetes"] },
  { name: "language set to Spanish", preferredLanguage: "es" },
  {
    name: "German UI translates the Custom Dictionary line",
    uiLanguage: "de",
    customDictionary: ["Piha"],
  },
  ...Object.entries(TONES).flatMap(([appCategory, tones]) =>
    tones.map((tone) => ({ name: `tone ${appCategory} ${tone}`, toneStyle: { appCategory, tone } }))
  ),
  {
    name: "everything at once: Spanish, personal and team words, email formal",
    preferredLanguage: "es",
    customDictionary: ["Piha"],
    snippets: [{ trigger: "my sig", replacement: "Josh" }],
    space: ["Acme"],
    toneStyle: { appCategory: "email", tone: "formal" },
  },
];

function dictationSettings(testCase) {
  const { customDictionary, snippets, space, workspace } = { ...NO_DICTIONARY, ...testCase };
  return {
    uiLanguage: testCase.uiLanguage ?? "en",
    preferredLanguage: testCase.preferredLanguage ?? "auto",
    customDictionary,
    snippets,
    sharedDictionaryHints: { space, workspace },
  };
}

const settingsFor = (testCase) => ({
  ...dictationSettings(testCase),
  customPrompts: { cleanup: "" },
});

test("tuned cleanup models get the one-line instruction, the app's suffix lines and a bare wrapper", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-tuned-cleanup-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });

  let calls = [];
  window.electronAPI.processLocalReasoning = async (userContent, model, _agent, config) => {
    calls.push({ userContent, model, config });
    return { success: true, text: "Can you send the Piha deck to Acme by Friday?" };
  };
  const cleanup = async (model, testCase, config = {}) => {
    calls = [];
    useSettingsStore.setState(settingsFor(testCase));
    await service.processText(TRANSCRIPT, model, null, {
      provider: "local",
      inferenceScope: "dictationCleanup",
      temperature: 0.4,
      disableThinking: false,
      toneStyle: testCase.toneStyle ?? null,
      ...config,
    });
    assert.equal(calls.length, 1);
    return calls[0];
  };

  await t.test("a History language override reaches the tuned cleanup prompt", async () => {
    const current = { preferredLanguage: "zh-TW" };
    const retried = await cleanup(MODEL, current, { language: "auto" });
    const detected = await cleanup(MODEL, {});
    assert.equal(retried.config.systemPrompt, detected.config.systemPrompt);
  });

  const rendered = [];
  for (const testCase of CASES) {
    const tuned = await cleanup(MODEL, testCase);
    assert.equal(tuned.config.temperature, 0, testCase.name);
    assert.equal(tuned.config.disableThinking, true, testCase.name);
    assert.equal(tuned.userContent, `<transcript>\n${TRANSCRIPT}\n</transcript>`, testCase.name);

    // Every line after the base is byte for byte what the shared prompt gets.
    const system = tuned.config.systemPrompt;
    assert.ok(system.startsWith(`${BASE}\n\n`), testCase.name);
    const shared = (await cleanup("qwen3.5-0.8b-q4_k_m", testCase)).config.systemPrompt;
    assert.ok(shared.endsWith(system.slice(BASE.length)), testCase.name);

    rendered.push({
      name: testCase.name,
      settings: dictationSettings(testCase),
      toneStyle: testCase.toneStyle ?? null,
      system,
      user: tuned.userContent,
    });
  }

  const fixture = {
    note: "Exact cleanup requests the app sends a tuned OpenWhispr cleanup model (system and user messages; temperature 0, thinking off). Generated by test/services/tunedCleanupPromptProfile.test.js.",
    base: BASE,
    userTemplate: "<transcript>\n{text}\n</transcript>",
    transcript: TRANSCRIPT,
    cases: rendered,
  };
  if (UPDATE) fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  assert.deepEqual(fixture, JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")));

  await t.test("a custom cleanup prompt is sent as written, without the profile", async () => {
    calls = [];
    useSettingsStore.setState({ ...settingsFor({}), customPrompts: { cleanup: "Make it formal" } });
    await service.processText(TRANSCRIPT, MODEL, null, {
      provider: "local",
      inferenceScope: "dictationCleanup",
    });
    assert.match(calls[0].userContent, /Output only the cleaned transcript\.$/);
    assert.ok(!calls[0].config.systemPrompt.startsWith(BASE));
  });

  await t.test("outside dictation cleanup the tuned model is sent as before", async () => {
    const call = await cleanup(MODEL, {}, { inferenceScope: "noteFormatting" });
    assert.match(call.userContent, /Output only the cleaned transcript\.$/);
    assert.ok(!call.config.systemPrompt.startsWith(BASE));
  });

  await t.test(
    "a custom-style app rule bypasses the tuned profile and uses custom style priority",
    async () => {
      const call = await cleanup(MODEL, {
        uiLanguage: "de",
        preferredLanguage: "de",
        toneStyle: {
          appCategory: "email",
          customStyle: "Always address as formal Sie",
          fromAppRule: true,
        },
      });
      assert.match(call.userContent, /Output only the cleaned transcript\.$/);
      assert.ok(!call.config.systemPrompt.startsWith(BASE));
      assert.match(call.config.systemPrompt, /Apply this style: Always address as formal Sie\./);
      assert.match(
        call.config.systemPrompt,
        /keeps each "you" form \(such as du\/Sie\) as spoken unless this style asks for another\./
      );
    }
  );

  await t.test(
    "tuned model honors explicit config.language and auto cleanupEnglishVariant",
    async () => {
      const explicitGb = await cleanup(MODEL, { preferredLanguage: "auto" }, { language: "en-GB" });
      assert.match(explicitGb.config.systemPrompt, /British English/);

      const autoGb = await cleanup(
        MODEL,
        { preferredLanguage: "auto" },
        { language: "auto", cleanupEnglishVariant: "en-GB" }
      );
      assert.match(
        autoGb.config.systemPrompt,
        /British English spelling conventions for English passages/
      );
    }
  );
});

test("the tuned profile matches only the openwhispr-text-edit- and openwhispr-cleanup- id families", async () => {
  const { getCleanupPromptProfile } = await import("../../src/config/cleanupPromptProfiles.ts");
  const dictation = { inferenceScope: "dictationCleanup" };
  for (const id of [
    "openwhispr-text-edit-0.8b-v1-q8_0",
    "openwhispr-text-edit-2b-v1-q4_k_m",
    "openwhispr-text-edit-4b-v1-q4_k_m",
    "openwhispr-cleanup-qwen3.5-0.8b-q4_k_m",
    "openwhispr-cleanup-qwen3.5-2b-q4_k_m",
    "openwhispr-cleanup-qwen3.5-4b-q4_k_m",
  ]) {
    assert.equal(getCleanupPromptProfile(id, dictation)?.systemPrompt, BASE, id);
  }
  for (const id of [
    "qwen3.5-0.8b-q4_k_m",
    "qwen3.5-4b-q4_k_m",
    "openwhispr",
    "cleanup-openwhispr-",
  ]) {
    assert.equal(getCleanupPromptProfile(id, dictation), null, id);
  }
});
