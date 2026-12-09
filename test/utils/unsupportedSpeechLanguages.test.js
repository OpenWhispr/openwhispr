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
