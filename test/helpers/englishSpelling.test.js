const test = require("node:test");
const assert = require("node:assert/strict");

async function loadSpelling() {
  return import("../../src/utils/englishSpelling.js");
}

async function loadChinese() {
  return import("../../src/utils/chineseScript.js");
}

async function loadEchoFilter() {
  return import("../../src/utils/dictionaryEchoFilter.js");
}

test("normalizeEnglishVariantPreference defaults unknown values", async () => {
  const { normalizeEnglishVariantPreference } = await loadSpelling();
  assert.equal(normalizeEnglishVariantPreference("en-GB"), "en-GB");
  assert.equal(normalizeEnglishVariantPreference("en-US"), "en-US");
  assert.equal(normalizeEnglishVariantPreference("as-transcribed"), "as-transcribed");
  assert.equal(normalizeEnglishVariantPreference("en-AU"), "as-transcribed");
  assert.equal(normalizeEnglishVariantPreference(undefined), "as-transcribed");
});

test("inferEnglishVariantFromLanguages infers unambiguous regional English", async () => {
  const { inferEnglishVariantFromLanguages } = await loadSpelling();
  assert.equal(inferEnglishVariantFromLanguages(["en-GB", "fr"]), "en-GB");
  assert.equal(inferEnglishVariantFromLanguages(["en-US", "es"]), "en-US");
  assert.equal(inferEnglishVariantFromLanguages(["en-GB", "en-US"]), null);
  assert.equal(inferEnglishVariantFromLanguages(["fr", "de"]), null);
  assert.equal(inferEnglishVariantFromLanguages([]), null);
});

test("resolveEnglishVariantTarget respects explicit languages and auto guards", async () => {
  const { resolveEnglishVariantTarget } = await loadSpelling();
  // Explicit en-GB / en-US always win, even without text (for Whisper prompt bias)
  assert.equal(resolveEnglishVariantTarget("en-GB", "en-US"), "en-GB");
  assert.equal(resolveEnglishVariantTarget("en-US", "en-GB"), "en-US");
  assert.equal(resolveEnglishVariantTarget("fr", "en-GB", "The color is nice"), null);

  // Under auto, omit text => null so Whisper auto-detection is never biased
  assert.equal(resolveEnglishVariantTarget("auto", "en-GB"), null);
  assert.equal(resolveEnglishVariantTarget("auto", "en-US"), null);

  // Under auto with text, applies to English and skips non-English Latin sentences
  assert.equal(resolveEnglishVariantTarget("auto", "en-GB", "The color is great"), "en-GB");
  assert.equal(resolveEnglishVariantTarget("auto", "en-GB", "color"), "en-GB");
  assert.equal(resolveEnglishVariantTarget("auto", "as-transcribed", "The color is great"), null);
  assert.equal(resolveEnglishVariantTarget("auto", "en-GB", "Der Dialog ist sehr gut"), null);
  assert.equal(resolveEnglishVariantTarget("auto", "en-GB", "El color es muy bonito"), null);
  assert.equal(resolveEnglishVariantTarget("auto", "en-GB", "Het theater is open"), null);
  assert.equal(
    resolveEnglishVariantTarget("auto", "en-GB", "Le catalog est disponible pour vous"),
    null
  );
});

test("applyEnglishSpelling converts US to UK across major spelling families", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  assert.equal(
    applyEnglishSpelling(
      "My favorite color is gray, and we will organize and analyze the defense at the center.",
      "en-GB"
    ),
    "My favourite colour is grey, and we will organise and analyse the defence at the centre."
  );
  assert.equal(
    applyEnglishSpelling(
      "She traveled five kilometers to the theater to cancel or fulfill the catalog dialog.",
      "en-GB"
    ),
    "She travelled five kilometres to the theatre to cancel or fulfil the catalogue dialogue."
  );
  assert.equal(
    applyEnglishSpelling(
      "The aluminum jewelry was labeled and modeled with skillful care in the cozy pediatric ward.",
      "en-GB"
    ),
    "The aluminium jewellery was labelled and modelled with skilful care in the cosy paediatric ward."
  );
  assert.equal(
    applyEnglishSpelling(
      "I am skeptical about the behavioral optimization and localization.",
      "en-GB"
    ),
    "I am sceptical about the behavioural optimisation and localisation."
  );
});

test("applyEnglishSpelling converts UK to US when en-US is targeted", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  assert.equal(
    applyEnglishSpelling(
      "Our favourite colour at the theatre was organised and analysed by the traveller.",
      "en-US"
    ),
    "Our favorite color at the theater was organized and analyzed by the traveler."
  );
});

test("applyEnglishSpelling preserves casing and is idempotent", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  assert.equal(applyEnglishSpelling("Color COLOR color", "en-GB"), "Colour COLOUR colour");
  assert.equal(applyEnglishSpelling("Organize ORGANIZE", "en-GB"), "Organise ORGANISE");

  const sample =
    "Our favourite colour at the centre was organised and analysed while travelling five kilometres.";
  assert.equal(applyEnglishSpelling(sample, "en-GB"), sample);

  const usSample =
    "Our favorite color at the center was organized and analyzed while traveling five kilometers.";
  assert.equal(applyEnglishSpelling(usSample, "en-US"), usSample);
});

test("applyEnglishSpelling protects code, URLs, emails, identifiers, CSS, and custom dictionary", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  const input = [
    "Visit https://example.com/color-center or email color@center.org.",
    "Edit src/theme/color.ts and check `backgroundColor` and bg_color and style.color.",
    "CSS uses background-color and text-center, while prose uses multi-colored and well-organized.",
    "Proper name Gray stays Gray, while gray skies become grey.",
    "Custom term ColorOS stays ColorOS.",
    "```css\n.box { color: red; text-align: center; }\n```",
  ].join("\n");

  const result = applyEnglishSpelling(input, "en-GB", { preserveWords: ["ColorOS"] });
  assert.equal(
    result,
    [
      "Visit https://example.com/color-center or email color@center.org.",
      "Edit src/theme/color.ts and check `backgroundColor` and bg_color and style.color.",
      "CSS uses background-color and text-center, while prose uses multi-coloured and well-organised.",
      "Proper name Gray stays Gray, while grey skies become grey.",
      "Custom term ColorOS stays ColorOS.",
      "```css\n.box { color: red; text-align: center; }\n```",
    ].join("\n")
  );
});

test("applyEnglishSpelling avoids false positives and ambiguous words", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  const safe =
    "The humorous, vigorous, glamorous doctor checked the honorary program, practice, license, tire, and parking meter.";
  assert.equal(applyEnglishSpelling(safe, "en-GB"), safe);
});

test("getCleanupLanguageContext integrates englishVariantPreference in auto mode", async () => {
  const { getCleanupLanguageContext } = await loadChinese();
  assert.deepEqual(getCleanupLanguageContext("auto", "as-transcribed", "en-GB"), {
    language: "auto",
    cleanupEnglishVariant: "en-GB",
  });
  assert.deepEqual(getCleanupLanguageContext("auto", "simplified", "en-GB"), {
    language: "auto",
    cleanupScript: "simplified",
    cleanupEnglishVariant: "en-GB",
  });
  // Explicit language carries its own instruction without adding cleanupEnglishVariant
  assert.deepEqual(getCleanupLanguageContext("en-GB", "as-transcribed", "en-US"), {
    language: "en-GB",
  });
  assert.deepEqual(getCleanupLanguageContext("fr", "as-transcribed", "en-GB"), {
    language: "fr",
  });
});

test("Whisper prompt bias and echo filter handle en-GB cleanly", async () => {
  const { mergeWhisperPrompt } = await loadChinese();
  const { getEnglishVariantPromptBias } = await loadSpelling();
  const { stripTrailingDictionaryEcho } = await loadEchoFilter();

  const bias = getEnglishVariantPromptBias("en-GB");
  assert.ok(bias);
  assert.equal(getEnglishVariantPromptBias("en-US"), null);
  assert.equal(mergeWhisperPrompt("OpenWhispr, Piha", null, "en-GB"), `${bias} OpenWhispr, Piha`);
  assert.equal(mergeWhisperPrompt(null, null, "en-GB"), bias);

  const stripped = stripTrailingDictionaryEcho(
    "Hello world. OpenWhispr, Piha.",
    `${bias} OpenWhispr, Piha`,
    ["OpenWhispr", "Piha"]
  );
  assert.equal(stripped, "Hello world.");
});

test("appendLanguageAndDictionary emits British English instructions for explicit en-GB and auto variant", async () => {
  const { appendLanguageAndDictionary } = await import("../../src/config/prompts/index.ts");

  const explicitGb = appendLanguageAndDictionary("Clean up.", {
    language: "en-GB",
    uiLanguage: "en",
  });
  assert.match(explicitGb, /British English/);
  assert.match(explicitGb, /full stop/);

  const autoGb = appendLanguageAndDictionary("Clean up.", {
    language: "auto",
    cleanupEnglishVariant: "en-GB",
    uiLanguage: "en",
  });
  assert.match(autoGb, /British English spelling conventions for English passages/);
  assert.match(autoGb, /Keep each passage in its original language/);

  const autoBoth = appendLanguageAndDictionary("Clean up.", {
    language: "auto",
    cleanupScript: "traditional",
    cleanupEnglishVariant: "en-GB",
    uiLanguage: "en",
  });
  assert.match(autoBoth, /Traditional characters for Chinese passages/);
  assert.match(autoBoth, /British English spelling conventions for English passages/);
});
