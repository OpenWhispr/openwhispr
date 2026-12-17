const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

async function setupManager(t, settings = {}) {
  const loaded = await loadAudioManager(t, {
    cachePrefix: "openwhispr-english-spelling-test-",
    settingsKey: "__englishSpellingTestSettings",
    settings: {
      preferredLanguage: "en-GB",
      englishVariantPreference: "as-transcribed",
      chineseScriptPreference: "as-transcribed",
      useCleanupModel: false,
      customDictionary: [],
      sharedDictionary: [],
      snippets: [],
      customPrompts: {},
      translationEnabled: false,
      translationTargetLanguage: "en-GB",
      cloudTranscriptionMode: "openwhispr",
      isSignedIn: true,
      ...settings,
    },
  });
  const manager = loaded.createManager({
    voiceAgentRequested: false,
    translationRequested: false,
    pendingSelectionEdit: null,
  });
  return { ...loaded, manager };
}

function fakeAudioBlob() {
  return {
    size: 4,
    type: "audio/webm",
    async arrayBuffer() {
      return new Uint8Array([1, 2, 3, 4]).buffer;
    },
  };
}

function setOnline(t) {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  });
}

test("processWithOpenWhisprCloud keeps the explicit English variant when cloud returns sttLanguage: 'en'", async (t) => {
  const { manager, setSettings } = await setupManager(t);
  setOnline(t);

  // 1. Explicit en-GB + as-transcribed + cloud returns sttLanguage: "en" -> converts to UK
  setSettings({
    preferredLanguage: "en-GB",
    englishVariantPreference: "as-transcribed",
    chineseScriptPreference: "as-transcribed",
    useCleanupModel: false,
    customDictionary: [],
    sharedDictionary: [],
    snippets: [],
    customPrompts: {},
  });
  globalThis.window.electronAPI.cloudTranscribe = async () => ({
    success: true,
    text: "My favorite color is at the center.",
    sttLanguage: "en",
  });
  let res = await manager.processWithOpenWhisprCloud(fakeAudioBlob());
  assert.equal(res.text, "My favourite colour is at the centre.");

  // 2. Explicit en-US + stale hidden englishVariantPreference: "en-GB" + sttLanguage: "en" -> as transcribed
  setSettings({
    preferredLanguage: "en-US",
    englishVariantPreference: "en-GB",
    chineseScriptPreference: "as-transcribed",
    useCleanupModel: false,
    customDictionary: [],
    sharedDictionary: [],
    snippets: [],
    customPrompts: {},
  });
  globalThis.window.electronAPI.cloudTranscribe = async () => ({
    success: true,
    text: "My favourite colour is at the centre.",
    sttLanguage: "en",
  });
  res = await manager.processWithOpenWhisprCloud(fakeAudioBlob());
  assert.equal(res.text, "My favourite colour is at the centre.");

  // 3. Explicit en-GB + stale hidden englishVariantPreference: "en-US" + sttLanguage: "en" -> converts to UK
  setSettings({
    preferredLanguage: "en-GB",
    englishVariantPreference: "en-US",
    chineseScriptPreference: "as-transcribed",
    useCleanupModel: false,
    customDictionary: [],
    sharedDictionary: [],
    snippets: [],
    customPrompts: {},
  });
  globalThis.window.electronAPI.cloudTranscribe = async () => ({
    success: true,
    text: "My favorite color is at the center.",
    sttLanguage: "en",
  });
  res = await manager.processWithOpenWhisprCloud(fakeAudioBlob());
  assert.equal(res.text, "My favourite colour is at the centre.");
});

test("processWithOpenWhisprCloud in auto mode uses detected sttLanguage to apply or suppress conversion", async (t) => {
  const { manager, setSettings } = await setupManager(t);
  setOnline(t);

  setSettings({
    preferredLanguage: "auto",
    englishVariantPreference: "en-GB",
    chineseScriptPreference: "as-transcribed",
    useCleanupModel: false,
    customDictionary: [],
    sharedDictionary: [],
    snippets: [],
    customPrompts: {},
  });

  // Detected "english" -> converts
  globalThis.window.electronAPI.cloudTranscribe = async () => ({
    success: true,
    text: "color",
    sttLanguage: "english",
  });
  let res = await manager.processWithOpenWhisprCloud(fakeAudioBlob());
  assert.equal(res.text, "colour");

  // Detected "es" -> suppresses English conversion even on cognates
  globalThis.window.electronAPI.cloudTranscribe = async () => ({
    success: true,
    text: "Color rojo",
    sttLanguage: "es",
  });
  res = await manager.processWithOpenWhisprCloud(fakeAudioBlob());
  assert.equal(res.text, "Color rojo");
});

test("finalizeEnglishSpelling respects selection edits, translation target, and dictionary/snippet hints", async (t) => {
  const { manager } = await setupManager(t);
  const baseSettings = {
    preferredLanguage: "en-GB",
    englishVariantPreference: "as-transcribed",
    customDictionary: ["favorite"],
    sharedDictionaryHints: { space: [], workspace: ["World Trade Center"] },
    snippets: [{ trigger: "/color", replacement: "#ff0000" }],
    translationEnabled: false,
    translationTargetLanguage: "fr",
  };

  // Preserves personal dictionary, shared dictionary, and punctuated snippet triggers
  assert.equal(
    manager.finalizeEnglishSpelling(
      "Use /color for favorite color at the World Trade Center and organize the center.",
      baseSettings
    ),
    "Use /color for favorite colour at the World Trade Center and organise the centre."
  );

  // Selection edits skip deterministic conversion
  manager.pendingSelectionEdit = { selectedText: "color" };
  assert.equal(
    manager.finalizeEnglishSpelling("My favorite color.", baseSettings),
    "My favorite color."
  );
  manager.pendingSelectionEdit = null;

  // Successful translation to en-GB converts; successful translation to fr skips conversion
  manager.translationRequested = true;
  manager.translationApplied = true;
  assert.equal(
    manager.finalizeEnglishSpelling("My color.", {
      ...baseSettings,
      preferredLanguage: "fr",
      translationTargetLanguage: "en-GB",
    }),
    "My colour."
  );
  assert.equal(
    manager.finalizeEnglishSpelling("Le color est bon.", {
      ...baseSettings,
      preferredLanguage: "en-GB",
      translationTargetLanguage: "fr",
    }),
    "Le color est bon."
  );

  // Failed translation from en-GB to fr falls back to translationSourceLanguage (en-GB)
  manager.translationApplied = false;
  assert.equal(
    manager.finalizeEnglishSpelling("My color.", {
      ...baseSettings,
      translationSourceLanguage: "en-GB",
      translationTargetLanguage: "fr",
    }),
    "My colour."
  );
});
