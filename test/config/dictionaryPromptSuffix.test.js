const test = require("node:test");
const assert = require("node:assert/strict");

const load = async () => {
  const prompts = await import("../../src/config/prompts/index.ts");
  const { useSettingsStore } = await import("../../src/stores/settingsStore.ts");
  const { getLlmDictionaryWords } = await import("../../src/utils/snippets.ts");
  return { ...prompts, useSettingsStore, getLlmDictionaryWords };
};

const PERSONAL_SUFFIX =
  "\n\nCustom Dictionary (use these exact spellings when they appear in the text): ";

function withDictionary(t, useSettingsStore, { personal = [], snippets = [] }) {
  const previous = useSettingsStore.getState();
  useSettingsStore.setState({ customDictionary: personal, snippets });
  t.after(() =>
    useSettingsStore.setState({
      customDictionary: previous.customDictionary,
      snippets: previous.snippets,
    })
  );
  return useSettingsStore.getState();
}

test("a personal-only dictionary keeps today's suffix byte for byte", async (t) => {
  const { appendDictionarySuffix, useSettingsStore, getLlmDictionaryWords } = await load();
  const settings = withDictionary(t, useSettingsStore, {
    personal: ["Piha", "Biscuit"],
    snippets: [{ trigger: "my sig", replacement: "Chad" }],
  });
  const words = getLlmDictionaryWords(settings, { includeTriggers: true });

  assert.equal(
    appendDictionarySuffix("BASE", words, "en"),
    `BASE${PERSONAL_SUFFIX}Piha, Biscuit, my sig`
  );
  assert.equal(appendDictionarySuffix("BASE", [], "en"), "BASE");
  assert.equal(appendDictionarySuffix("BASE", undefined, "en"), "BASE");
});

test("resolvePrompt keeps the personal-only default prompt unchanged", async (t) => {
  const { resolvePrompt, getDefaultPromptText, useSettingsStore, getLlmDictionaryWords } =
    await load();
  const settings = withDictionary(t, useSettingsStore, { personal: ["Piha"] });
  const prompt = resolvePrompt("cleanup", {
    agentName: "Jarvis",
    customDictionary: getLlmDictionaryWords(settings, { includeTriggers: true }),
    uiLanguage: "en",
  });
  assert.ok(prompt.endsWith(`${PERSONAL_SUFFIX}Piha`));
  assert.ok(
    prompt.startsWith(getDefaultPromptText("cleanup", "en").replace(/\{\{agentName\}\}/g, "Jarvis"))
  );
  assert.doesNotMatch(prompt, /Shared team dictionary/);
});
