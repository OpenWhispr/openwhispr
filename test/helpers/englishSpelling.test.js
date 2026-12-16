const test = require("node:test");
const assert = require("node:assert/strict");

async function loadSpelling() {
  return import("../../src/utils/englishSpelling.js");
}

async function loadChinese() {
  return import("../../src/utils/chineseScript.js");
}

async function loadLanguageSupport() {
  return import("../../src/utils/languageSupport.ts");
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
  assert.equal(inferEnglishVariantFromLanguages(["en_gb", "fr"]), "en-GB");
  assert.equal(inferEnglishVariantFromLanguages(["en-US", "es"]), "en-US");
  assert.equal(inferEnglishVariantFromLanguages(["en-GB", "en-US"]), null);
  assert.equal(inferEnglishVariantFromLanguages(["fr", "de"]), null);
  assert.equal(inferEnglishVariantFromLanguages([]), null);
});

test("resolveEnglishVariantTarget respects explicit languages, bare en, and auto guards", async () => {
  const { resolveEnglishVariantTarget } = await loadSpelling();
  // Explicit en-GB / en-US (case/separator normalized) always win
  assert.equal(resolveEnglishVariantTarget("en-GB", "en-US"), "en-GB");
  assert.equal(resolveEnglishVariantTarget("en_gb", "en-US"), "en-GB");
  assert.equal(resolveEnglishVariantTarget("en-US", "en-GB"), "en-US");
  assert.equal(resolveEnglishVariantTarget("fr", "en-GB", "The color is nice"), null);

  // Bare "en" (e.g. Sarvam translate) applies preference directly
  assert.equal(resolveEnglishVariantTarget("en", "en-GB"), "en-GB");
  assert.equal(resolveEnglishVariantTarget("en", "as-transcribed"), null);

  // Under auto, omit text => null; with text, applies to English and skips non-English
  assert.equal(resolveEnglishVariantTarget("auto", "en-GB"), null);
  assert.equal(resolveEnglishVariantTarget("auto", "as-transcribed", "The color is great"), null);

  for (const english of [
    "The color is great",
    "color",
    "50 kilometers per hour",
    "Cost per liter",
    "Pour two liters",
    "Met my neighbor downtown",
    "Die cast aluminum",
    "Naïve color choice",
    "Café color",
    "Résumé color",
    "Fiancé color",
    "Cliché humor",
    "Touché humor",
    "Protégé honor",
    "Soigné color",
    "Gray van outside",
    "D'Angelo's favorite color",
    "C'mon, organize color",
    "T's and C's: color, center",
    "Non-colored fiber",
    "Check example.com color",
    "3 PM EST, finalize color",
    "Los Angeles theater",
    "1 ton aluminum",
    "UN peacekeeping armor",
    "Mon, Tue: organize color",
    "Mon: organize color",
    "MON, TUE: organize color",
    "3 PM ET, finalize color",
    "MIT fiber optics",
    "ONS labor statistics",
    "Aux input color",
    "Y axis color",
    "Set en-GB color",
    "Im sorry, wrong color",
    "Sports bra color",
    "Jest test color",
    "Non profit organization",
  ]) {
    assert.equal(resolveEnglishVariantTarget("auto", "en-GB", english), "en-GB", english);
  }

  for (const nonEnglish of [
    "Der Dialog ist sehr gut",
    "Was für Humor",
    "El color es muy bonito",
    "Color rojo",
    "Favor de enviar",
    "Honor y valor",
    "He oído ese rumor",
    "Has visto el color",
    "He visto color",
    "Het theater is open",
    "Het was theater",
    "Kleur en theater",
    "Kleur of tumor",
    "Een liter of twee",
    "Le catalog est disponible pour vous",
    "C'est un centre commercial",
    "C'EST UN CENTRE",
    "J'utilise Python",
    "Un litre d'eau",
    "UN LITRE D'EAU",
    "Mon catalogue",
    "Fibre optique",
    "Un color bonito",
    "Mi color favorito",
    "Mein Labor",
    "Im Theater",
    "Cor do tumor",
    "O sabor do favor",
    "To jest bardzo dobry humor",
    "Idę do teatru, dobry humor",
    "Český humor",
  ]) {
    assert.equal(resolveEnglishVariantTarget("auto", "en-GB", nonEnglish), null, nonEnglish);
    assert.equal(resolveEnglishVariantTarget("auto", "en-US", nonEnglish), null, nonEnglish);
  }
});

test("resolveDetectedEnglishOutputLanguage never lets detected language override explicit language", async () => {
  const { resolveDetectedEnglishOutputLanguage } = await loadSpelling();
  // Explicit non-auto output languages always win
  assert.equal(resolveDetectedEnglishOutputLanguage("en-GB", "en"), "en-GB");
  assert.equal(resolveDetectedEnglishOutputLanguage("en-GB", "en-US"), "en-GB");
  assert.equal(resolveDetectedEnglishOutputLanguage("en-US", "en"), "en-US");
  assert.equal(resolveDetectedEnglishOutputLanguage("fr", "en"), "fr");

  // Under auto, detected English narrows to bare "en"; non-English passes through
  assert.equal(resolveDetectedEnglishOutputLanguage("auto", "en"), "en");
  assert.equal(resolveDetectedEnglishOutputLanguage("auto", "english"), "en");
  assert.equal(resolveDetectedEnglishOutputLanguage("auto", "en-US"), "en");
  assert.equal(resolveDetectedEnglishOutputLanguage("auto", "en_GB"), "en");
  assert.equal(resolveDetectedEnglishOutputLanguage("auto", "es"), "es");
  assert.equal(resolveDetectedEnglishOutputLanguage("auto", "auto"), "auto");
  assert.equal(resolveDetectedEnglishOutputLanguage("auto", undefined), "auto");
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
      "She traveled five kilometers to the theater to cancel or fulfill the catalog.",
      "en-GB"
    ),
    "She travelled five kilometres to the theatre to cancel or fulfil the catalogue."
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
      "I am skeptical about the behavioral optimization, organizational mold, and marvelous tranquilizer.",
      "en-GB"
    ),
    "I am sceptical about the behavioural optimisation, organisational mould, and marvellous tranquilliser."
  );
  assert.equal(
    applyEnglishSpelling(
      "The councilor refueled, containerized, tokenized, virtualized, parallelized, modularized, and relabeled the uninitialized centerpiece despite disorganization.",
      "en-GB"
    ),
    "The councillor refuelled, containerised, tokenised, virtualised, parallelised, modularised, and relabelled the uninitialised centrepiece despite disorganisation."
  );
});

test("applyEnglishSpelling UK to US preserves standard US nouns, proper names, and preferred US spellings", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  assert.equal(
    applyEnglishSpelling(
      "Our favourite colour at the theatre was organised, analysed, and tranquillised by the traveller.",
      "en-US"
    ),
    "Our favorite color at the theater was organized, analyzed, and tranquilized by the traveler."
  );
  // Plural nouns, proper names, grey consistency, and preferred US forms stay intact under en-US
  const standardUs =
    "The MITRE Sabre Spectre grey greying statistical analyses, facial paralyses, and enzymatic catalyses in the prologue, epilogue, dialogue, monologue, archaeology, and glamour stayed intact.";
  assert.equal(applyEnglishSpelling(standardUs, "en-US"), standardUs);
});

test("applyEnglishSpelling preserves casing, accented words, and is idempotent", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  assert.equal(
    applyEnglishSpelling("Color COLOR color COlor", "en-GB"),
    "Colour COLOUR colour Colour"
  );
  assert.equal(applyEnglishSpelling("Organize ORGANIZE", "en-GB"), "Organise ORGANISE");

  // Unicode word boundaries must not split inside accented words
  assert.equal(
    applyEnglishSpelling("Honoré de Balzac wrote about coloré fabrics.", "en-GB"),
    "Honoré de Balzac wrote about coloré fabrics."
  );
  assert.equal(
    applyEnglishSpelling("Il faut réorganiser et prévisualiser et décentraliser.", "en-US"),
    "Il faut réorganiser et prévisualiser et décentraliser."
  );

  const ukSample =
    "Our favourite colour at the centre was organised and analysed while travelling five kilometres.";
  assert.equal(applyEnglishSpelling(ukSample, "en-GB"), ukSample);

  const usSample =
    "Our favorite color at the center was organized and analyzed while traveling five kilometers.";
  assert.equal(applyEnglishSpelling(usSample, "en-US"), usSample);
});

test("applyEnglishSpelling protects code, URLs, paths, CLI flags, CSS, compounds, overlapping and punctuated triggers", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  const input = [
    "Visit https://en.wikipedia.org/wiki/Art_(color) or example.com/color or email color@center.org.",
    "Edit src/color/theme.ts, color/theme.ts, src/color/, /color/, src\\color\\theme.ts, color\\theme.ts, src\\color\\, \\\\server\\share\\color, `backgroundColor`, bg_color, and style.color.",
    "Run git diff --color=always --color and -Color is great.",
    "Pick a color/flavor/odor in prose.",
    "CSS uses background-color, text-center, self-center, auto-color, auto-center, auto-capitalize, and bg-gray, while prose uses multi-colored, well-organized, color-coded, labor-intensive, dark-gray, and gray-scale.",
    "Proper name Gray and Prolog stay intact, while gray skies and prolog prose convert.",
    "Visit the Trade Center for Color, favorite, World Trade Center, React Fiber, and triggers /color :color: ;favorite #color color++ my favorite color, while another color converts.",
    "```css\n.box { color: red; text-align: center; }\n```",
  ].join("\n");

  const result = applyEnglishSpelling(input, "en-GB", {
    preserveWords: [
      "-",
      "favorite",
      "Trade Center",
      "Center for Color",
      "World Trade Center",
      "React Fiber",
      "/color",
      ":color:",
      ";favorite",
      "#color",
      "color++",
      "my favorite color",
    ],
  });
  assert.equal(
    result,
    [
      "Visit https://en.wikipedia.org/wiki/Art_(color) or example.com/color or email color@center.org.",
      "Edit src/color/theme.ts, color/theme.ts, src/color/, /color/, src\\color\\theme.ts, color\\theme.ts, src\\color\\, \\\\server\\share\\color, `backgroundColor`, bg_color, and style.color.",
      "Run git diff --color=always --color and -Colour is great.",
      "Pick a colour/flavour/odour in prose.",
      "CSS uses background-color, text-center, self-center, auto-color, auto-center, auto-capitalize, and bg-gray, while prose uses multi-coloured, well-organised, colour-coded, labour-intensive, dark-grey, and grey-scale.",
      "Proper name Gray and Prolog stay intact, while grey skies and prologue prose convert.",
      "Visit the Trade Center for Color, favorite, World Trade Center, React Fiber, and triggers /color :color: ;favorite #color color++ my favorite color, while another colour converts.",
      "```css\n.box { color: red; text-align: center; }\n```",
    ].join("\n")
  );
});

test("applyEnglishSpelling avoids false positives, NHS clinical terms, tech terms, and ambiguous words", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  const safe =
    "The humorous, vigorous, glamorous doctor checked Airplane mode, fetus specialty and specialties, build artifacts in the dialog box, the micrometer gauge, rigor mortis, patient rigors, and the honorary program, practice, license, tire, and parking meter.";
  assert.equal(applyEnglishSpelling(safe, "en-GB"), safe);
});

test("getCleanupLanguageContext integrates englishVariantPreference in auto and bare en modes", async () => {
  const { getCleanupLanguageContext } = await loadChinese();
  assert.deepEqual(getCleanupLanguageContext("auto", "as-transcribed", "en-GB"), {
    language: "auto",
    cleanupEnglishVariant: "en-GB",
  });
  assert.deepEqual(getCleanupLanguageContext("en", "as-transcribed", "en-GB"), {
    language: "en",
    cleanupEnglishVariant: "en-GB",
  });
  assert.deepEqual(getCleanupLanguageContext("auto", "simplified", "en-GB"), {
    language: "auto",
    cleanupScript: "simplified",
    cleanupEnglishVariant: "en-GB",
  });
  assert.deepEqual(getCleanupLanguageContext("en-GB", "as-transcribed", "en-US"), {
    language: "en-GB",
  });
  assert.deepEqual(getCleanupLanguageContext("fr", "as-transcribed", "en-GB"), {
    language: "fr",
  });
});

test("language instructions normalize regional tags and deduplicate combined auto instructions", async () => {
  const { getLanguageInstruction } = await loadLanguageSupport();
  const { appendLanguageAndDictionary } = await import("../../src/config/prompts/index.ts");

  assert.equal(getLanguageInstruction("en-gb"), getLanguageInstruction("en-GB"));
  assert.equal(getLanguageInstruction("en_GB"), getLanguageInstruction("en-GB"));
  assert.match(getLanguageInstruction("en-GB"), /Preserve the speaker's own wording/);

  const explicitGb = appendLanguageAndDictionary("Clean up.", {
    language: "en-GB",
    uiLanguage: "en",
  });
  assert.match(explicitGb, /British English/);
  assert.match(explicitGb, /full stop/);

  const bareEnGb = appendLanguageAndDictionary("Clean up.", {
    language: "en",
    cleanupEnglishVariant: "en-GB",
    uiLanguage: "en",
  });
  assert.match(bareEnGb, /preferred language is British English/);

  const autoGb = appendLanguageAndDictionary("Clean up.", {
    language: "auto",
    cleanupEnglishVariant: "en-GB",
    uiLanguage: "en",
  });
  assert.match(autoGb, /British English spelling conventions for English passages/);
  assert.match(autoGb, /Keep each passage in its original language/);

  const autoUndefinedGb = appendLanguageAndDictionary("Clean up.", {
    cleanupEnglishVariant: "en-GB",
    uiLanguage: "en",
  });
  assert.match(autoUndefinedGb, /British English spelling conventions for English passages/);

  const autoBoth = appendLanguageAndDictionary("Clean up.", {
    language: "auto",
    cleanupScript: "traditional",
    cleanupEnglishVariant: "en-GB",
    uiLanguage: "en",
  });
  assert.match(autoBoth, /Traditional characters for Chinese passages/);
  assert.match(autoBoth, /British English spelling conventions for English passages/);
  assert.equal((autoBoth.match(/Keep each passage in its original language/g) || []).length, 1);
});
