const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");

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

test("resolveEnglishVariantTarget: en-GB converts, en-US and other languages never do", async () => {
  const { resolveEnglishVariantTarget } = await loadSpelling();
  for (const language of ["en-GB", "en_gb"]) {
    assert.equal(resolveEnglishVariantTarget(language, "en-US", "color"), "en-GB");
    assert.equal(
      resolveEnglishVariantTarget(language, "en-US", "Der Dialog ist sehr gut"),
      null,
      "dictating another language under en-GB"
    );
  }
  // en-US was labelled plain "English" before variants existed, so it picks no spelling.
  assert.equal(resolveEnglishVariantTarget("en-US", "en-GB", "My favourite colour"), null);
  assert.equal(resolveEnglishVariantTarget("fr", "en-GB", "The color is nice"), null);

  // Bare "en": a provider detected English, or Sarvam translated into it
  assert.equal(resolveEnglishVariantTarget("en", "en-GB", "color"), "en-GB");
  assert.equal(resolveEnglishVariantTarget("en", "en-US", "colour"), "en-US");
  assert.equal(resolveEnglishVariantTarget("en", "as-transcribed", "color"), null);
});

test("resolveEnglishVariantTarget under auto needs the text to read as English", async () => {
  const { resolveEnglishVariantTarget } = await loadSpelling();
  assert.equal(resolveEnglishVariantTarget("auto", "as-transcribed", "The color is great"), null);

  for (const english of [
    "The color is great",
    "Met my neighbor downtown",
    "That's a great color",
    "That’s a great color",
    "I don't like the flavor",
    "C'mon, organize the color samples",
    "The theater in Los Angeles",
    "Please send the UN report on labor",
    "The café has a naïve color scheme",
  ]) {
    assert.equal(resolveEnglishVariantTarget("auto", "en-GB", english), "en-GB", english);
    assert.equal(resolveEnglishVariantTarget("", "en-GB", english), "en-GB", english);
  }

  for (const other of [
    // Nothing here says it isn't English either, so it stays as transcribed
    "Color",
    "Organized by date",
    "Siempre a favor",
    "Color azul",
    "Honor y valor",
    "Mein Labor",
    "Kleur en theater",
    "Cor do tumor",
    "Fibre optique",
    "Der Dialog ist sehr gut",
    "Die Organisation war super",
    "Die Analyse ist fertig",
    "Was für Humor",
    "El color es muy bonito",
    "He oído ese rumor",
    "Het theater is open",
    "Le catalogue est disponible pour vous",
    "C'est un centre commercial",
    "J'analyse les catalogues",
    "L'organisation est bonne",
    "Il tumore è benigno",
    "O sabor do favor",
    "To jest bardzo dobry humor",
    "Český humor",
  ]) {
    assert.equal(resolveEnglishVariantTarget("auto", "en-GB", other), null, other);
    assert.equal(resolveEnglishVariantTarget("auto", "en-US", other), null, other);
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
    applyEnglishSpelling("Color and COLOR and color", "en-GB"),
    "Colour and COLOUR and colour"
  );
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
    "Run git diff --color=always --color now.",
    "Pick a color/flavor/odor in prose.",
    "CSS uses background-color, text-center, self-center, auto-capitalize, color-mix, and bg-gray or text-gray-500, while prose uses multi-colored, well-organized, color-coded, labor-intensive, dark-gray, call-center, and award-winning-flavor.",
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
      "Run git diff --color=always --color now.",
      "Pick a colour/flavour/odour in prose.",
      "CSS uses background-color, text-center, self-center, auto-capitalize, color-mix, and bg-gray or text-gray-500, while prose uses multi-coloured, well-organised, colour-coded, labour-intensive, dark-grey, call-centre, and award-winning-flavour.",
      "Proper name Gray and Prolog stay intact, while grey skies and prologue prose convert.",
      "Visit the Trade Center for Color, favorite, World Trade Center, React Fiber, and triggers /color :color: ;favorite #color color++ my favorite color, while another colour converts.",
      "```css\n.box { color: red; text-align: center; }\n```",
    ].join("\n")
  );
});

test("applyEnglishSpelling keeps names and converts sentence starts", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  const names =
    "Center Parcs and Pearl Harbor are far from the World Trade Center. Harvey Specter met Dr. Specter, Mrs. Gray and the Department of Labor.";
  assert.equal(applyEnglishSpelling(names, "en-GB"), names);
  const ukNames = "Under Armour sponsors the Labour Party at the Savoy Theatre.";
  assert.equal(applyEnglishSpelling(ukNames, "en-US"), ukNames);

  assert.equal(
    applyEnglishSpelling('Color is key. Organize it!\n- Flavor first\n"Honor them"', "en-GB"),
    'Colour is key. Organise it!\n- Flavour first\n"Honour them"'
  );
});

test("applyEnglishSpelling converts meter only as a measurement", async () => {
  const { applyEnglishSpelling } = await loadSpelling();
  assert.equal(
    applyEnglishSpelling(
      "Run 100 meters past the parking meter, a five-meter gap, two square meters, not meters.",
      "en-GB"
    ),
    "Run 100 metres past the parking meter, a five-metre gap, two square metres, not meters."
  );
  assert.equal(applyEnglishSpelling("It is 50 metres away", "en-US"), "It is 50 meters away");
});

test("the API's copy of the spelling table matches this one", async () => {
  const { US_TO_UK } = await loadSpelling();
  const pairs = [...US_TO_UK].map(([us, uk]) => `${uk}:${us}`).sort();
  assert.equal(
    createHash("sha256").update(pairs.join("\n")).digest("hex"),
    "50dea6cdf8eb26d6bdd850d959c34649af53ab755d5d750b30620454e215e023",
    "Update UK_TO_US_PAIR_SPEC or IZE_ROOTS in openwhispr-api's lib/english-spelling-keys.ts to match, then the hash in both repositories"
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

test("language instructions normalize regional tags and combine under auto", async () => {
  const { getLanguageInstruction } = await loadLanguageSupport();
  const { appendLanguageAndDictionary } = await import("../../src/config/prompts/index.ts");
  const instruct = (opts) =>
    appendLanguageAndDictionary("Clean up.", { uiLanguage: "en", ...opts });

  assert.equal(getLanguageInstruction("en-gb"), getLanguageInstruction("en-GB"));
  assert.equal(getLanguageInstruction("en_GB"), getLanguageInstruction("en-GB"));

  assert.match(instruct({ language: "en-GB" }), /preferred language is British English/);
  assert.match(
    instruct({ language: "en", cleanupEnglishVariant: "en-GB" }),
    /preferred language is British English/
  );
  for (const language of ["auto", undefined]) {
    const prompt = instruct({ language, cleanupEnglishVariant: "en-GB" });
    assert.match(prompt, /British English spelling conventions for English passages/);
    assert.match(prompt, /Keep each passage in its original language/);
  }

  const both = instruct({
    language: "auto",
    cleanupScript: "traditional",
    cleanupEnglishVariant: "en-GB",
  });
  assert.match(both, /Traditional characters for Chinese passages/);
  assert.match(both, /British English spelling conventions for English passages/);
  assert.equal((both.match(/Keep each passage in its original language/g) || []).length, 1);
});

test("British dates, pounds and full stop reach only the built-in cleanup prompt", async () => {
  const { getCleanupSystemPrompt, resolvePrompt, appendCleanupSuffixes } =
    await import("../../src/config/prompts.ts");
  const british = /15 January 2026.*full stop/;
  const cleanup = (language, variant, template) =>
    getCleanupSystemPrompt(null, [], language, "en", null, undefined, template, variant);

  assert.match(cleanup("en-GB"), british);
  assert.match(cleanup("auto", "en-GB"), british);
  assert.match(appendCleanupSuffixes("Tuned.", { language: "en-GB" }), british);
  assert.doesNotMatch(cleanup("en-US"), british);
  assert.doesNotMatch(cleanup("auto", "en-US"), british);
  assert.doesNotMatch(cleanup("en-GB", undefined, "My own prompt"), british);
  assert.doesNotMatch(
    resolvePrompt("dictationAgent", { agentName: null, language: "en-GB" }),
    british
  );
});
