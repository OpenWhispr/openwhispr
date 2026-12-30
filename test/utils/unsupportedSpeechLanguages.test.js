const test = require("node:test");
const assert = require("node:assert/strict");

test("an explicit language is checked by its base code", async () => {
  const { getUnsupportedSpeechLanguages } = await import("../../src/utils/languageSupport.ts");
  const supported = new Set(["en", "zh"]);

  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "zh-CN", ["hi"]), []);
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "en-GB", []), []);
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "hi", ["en-US"]), ["hi"]);
});

test("auto checks the languages the user speaks", async () => {
  const { getUnsupportedSpeechLanguages } = await import("../../src/utils/languageSupport.ts");
  const supported = new Set(["en", "zh"]);

  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "auto", []), []);
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "auto", ["en-US", "zh-TW"]), []);
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "auto", ["en-US", "hi", "ja"]), [
    "hi",
    "ja",
  ]);
});

test("Whisper lacks only the Sarvam-only languages", async () => {
  const { getUnsupportedSpeechLanguages, WHISPER_LANGUAGES } =
    await import("../../src/utils/languageSupport.ts");

  assert.deepEqual(getUnsupportedSpeechLanguages(WHISPER_LANGUAGES, "zh-CN", []), []);
  assert.deepEqual(getUnsupportedSpeechLanguages(WHISPER_LANGUAGES, "or", []), ["or"]);
  assert.deepEqual(getUnsupportedSpeechLanguages(WHISPER_LANGUAGES, "auto", ["hi", "mai"]), [
    "mai",
  ]);
});

test("normalizes casing, underscores, whitespace, duplicates, and malformed entries", async () => {
  const { getUnsupportedSpeechLanguages } = await import("../../src/utils/languageSupport.ts");
  const supported = new Set(["en", "zh"]);

  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "EN-US", ["hi"]), []);
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "zh_CN", ["hi"]), []);
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, " Auto ", ["en_GB", "ja"]), ["ja"]);
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "   ", ["hi"]), ["hi"]);
  assert.deepEqual(
    getUnsupportedSpeechLanguages(supported, "auto", [
      " hi ",
      "HI",
      "pt_BR",
      "pt-br",
      "auto",
      "",
      null,
      42,
    ]),
    ["hi", "pt-BR"]
  );
  assert.deepEqual(getUnsupportedSpeechLanguages(supported, "auto", null), []);
});

test("getSherpaSupportedLanguages distinguishes fixed-language Cohere v1 from auto-detect models", async () => {
  const { getSherpaSupportedLanguages } = await import("../../src/helpers/sherpaModelLanguage.js");
  const cohereV1 = {
    modelType: "cohere-transcribe",
    supportedLanguages: ["en", "fr", "es"],
  };
  const cohereV2 = {
    modelType: "cohere-transcribe-v2",
    supportedLanguages: ["en", "fr", "es"],
  };
  const emptyListModel = {
    modelType: "transducer",
    supportedLanguages: [],
  };

  assert.deepEqual(getSherpaSupportedLanguages(cohereV1, "auto"), ["en"]);
  assert.deepEqual(getSherpaSupportedLanguages(cohereV1, "fr-CA"), ["fr"]);
  assert.deepEqual(getSherpaSupportedLanguages(cohereV1, "hi"), ["en"]);
  assert.deepEqual(getSherpaSupportedLanguages(cohereV2, "auto"), ["en", "fr", "es"]);
  assert.equal(getSherpaSupportedLanguages(emptyListModel, "auto"), undefined);
  assert.equal(getSherpaSupportedLanguages(undefined, "en"), undefined);
});

test("formatLanguageList localizes language names and list separators", async () => {
  const { formatLanguageList } = await import("../../src/utils/languageSupport.ts");

  assert.equal(formatLanguageList(["hi", "or"], "en"), "Hindi and Odia");
  assert.equal(formatLanguageList(["zh_CN"], "en"), "Simplified Chinese");
  assert.equal(formatLanguageList(["zh-TW"], "en"), "Traditional Chinese");
  assert.equal(formatLanguageList(["hi", "ja"], "ja"), "ヒンディー語、日本語");
  assert.equal(formatLanguageList(["zh-CN"], "zh_CN"), "简体中文");
  assert.equal(formatLanguageList(["zh-CN"], "ar"), "الصينية المبسطة");
  assert.equal(formatLanguageList(["", "hi"], "en"), "Hindi");
  assert.equal(formatLanguageList([], "en"), "");
  assert.equal(formatLanguageList(["unknown-code"], "en"), "unknown-code");
});

test("languageSupport loads synchronously in plain Node without renderer-only imports", () => {
  const mod = require("../../src/utils/languageSupport.ts");
  assert.equal(typeof mod.getUnsupportedSpeechLanguages, "function");
  assert.equal(typeof mod.formatLanguageList, "function");
});

test("Ukrainian dictation retains its language hint and cleanup instruction", async () => {
  const {
    getBaseLanguageCode,
    getCloudTranscriptionLanguageHint,
    getHostedTranscriptionLanguageHint,
    getLanguageInstruction,
    getProviderLanguageHint,
    getUnsupportedSpeechLanguages,
    WHISPER_LANGUAGES,
  } = await import("../../src/utils/languageSupport.ts");

  assert.equal(getBaseLanguageCode("uk-UA"), "uk");
  assert.equal(getCloudTranscriptionLanguageHint("uk"), "uk");
  assert.equal(getHostedTranscriptionLanguageHint("whisper-large-v3", "uk"), "uk");
  assert.equal(getHostedTranscriptionLanguageHint("gpt-4o-mini-transcribe", "uk-UA"), "uk");
  assert.equal(getProviderLanguageHint("openai", "uk"), "uk");
  assert.deepEqual(getUnsupportedSpeechLanguages(WHISPER_LANGUAGES, "uk", []), []);
  assert.match(getLanguageInstruction("uk"), /output in Ukrainian/);
  assert.match(getLanguageInstruction("uk"), /technical terms, preserve those as-is/);
});
