const test = require("node:test");
const assert = require("node:assert/strict");

const {
  expandSnippets,
  findSnippetTriggerRanges,
  standaloneSnippetTrigger,
  getDictionaryHintWords,
  getDictionaryHintTiers,
  getEffectiveDictionaryWords,
  getKeytermDictionaryWords,
  getLlmDictionaryWords,
  getKeywordDictionaryWords,
  splitSharedDictionaryWords,
  resolveSnippetVariables,
  findTemplateVariables,
  findReferencedSnippetVariables,
  snippetLocale,
  SNIPPET_VARIABLE_NAMES,
  SNIPPET_PICKER_VARIABLES,
} = require("../../src/utils/snippets.ts");

test("snippet variables are written in the given locale", () => {
  const now = new Date(2026, 10, 18, 9, 5);
  const template = "{{date}} | {{time}} | {{datetime}} | {{locale}}";
  assert.equal(
    resolveSnippetVariables(template, { now, locale: "en-US" }),
    "11/18/2026 | 9:05 AM | 11/18/2026, 9:05 AM | en-US"
  );
  assert.equal(
    resolveSnippetVariables(template, { now, locale: "en-GB" }),
    "18/11/2026 | 09:05 | 18/11/2026, 09:05 | en-GB"
  );
  assert.equal(
    resolveSnippetVariables(template, { now, locale: "de" }),
    "18.11.2026 | 09:05 | 18.11.2026, 09:05 | de"
  );
  assert.equal(
    resolveSnippetVariables(template, { now, locale: "ja" }),
    "2026/11/18 | 9:05 | 2026/11/18 9:05 | ja"
  );
});

test("rich date and clipboard variables resolve from context", () => {
  const now = new Date(2026, 10, 18, 9, 5);
  const context = { now, locale: "en-US", clipboard: "https://example.com/pr/42" };
  assert.equal(
    resolveSnippetVariables(
      "{{date_iso}} | {{date_long}} | {{weekday}} | {{clipboard}} | {{name}} | {{first_name}} | {{email}}",
      context
    ),
    "2026-11-18 | November 18, 2026 | Wednesday | https://example.com/pr/42 | {{name}} | {{first_name}} | {{email}}"
  );
  assert.notEqual(resolveSnippetVariables("{{timezone}}", context), "{{timezone}}");
  assert.equal(
    resolveSnippetVariables("Link: {{clipboard}}", { ...context, clipboard: "" }),
    "Link: "
  );
});

test("every advertised snippet variable is filled when context is provided", () => {
  const now = new Date(2026, 10, 18, 9, 5);
  const context = { now, locale: "en-US", clipboard: "copied text" };
  for (const name of SNIPPET_VARIABLE_NAMES) {
    assert.doesNotMatch(resolveSnippetVariables(`{{${name}}}`, context), /\{\{/);
  }
  assert.equal(
    SNIPPET_PICKER_VARIABLES.some((entry) => entry.name === "locale"),
    false,
    "legacy locale stays out of the primary picker"
  );
});

test("only exact, known snippet variables are filled, and unsupplied context stays literal", () => {
  const context = { now: new Date(2026, 10, 18, 9, 5), locale: "en-US" };
  const literal =
    "{{clipboard}} {{name}} {{first_name}} {{email}} {{Date}} {{ date }} {{constructor}} {{__proto__}} {{toString}} {date}";
  assert.equal(resolveSnippetVariables(literal, context), literal);
  assert.equal(resolveSnippetVariables("Best regards,\nUmut", context), "Best regards,\nUmut");
});

test("findTemplateVariables and findReferencedSnippetVariables detect only matched snippet variables", () => {
  assert.deepEqual(
    [...findTemplateVariables("Hi {{first_name}}, check {{clipboard}} ({{unknown}})")],
    ["clipboard"]
  );
  const snippets = [
    { trigger: "share link", replacement: "Check this out: {{clipboard}}" },
    { trigger: "sign off", replacement: "Best,\n{{first_name}}" },
  ];
  assert.deepEqual(
    [...findReferencedSnippetVariables("please share link", snippets)],
    ["clipboard"]
  );
  assert.deepEqual([...findReferencedSnippetVariables("no triggers here", snippets)], []);
});

test("variables are filled in a snippet's saved text, never in the rest of the dictation", () => {
  const context = { now: new Date(2026, 10, 18, 9, 5), locale: "en-US" };
  const snippets = [{ trigger: "stamp", replacement: "Logged {{date}} at {{time}}" }];

  assert.equal(
    expandSnippets("stamp, then put {{date}} in the template", snippets, context),
    "Logged 11/18/2026 at 9:05 AM, then put {{date}} in the template"
  );
  // The same dictation reads the same whether or not unrelated snippets exist.
  assert.equal(
    expandSnippets("put {{date}} in the template", snippets, context),
    "put {{date}} in the template"
  );
  assert.equal(
    expandSnippets("put {{date}} in the template", [], context),
    "put {{date}} in the template"
  );
});

test("a filled snippet value is never expanded again as a trigger", () => {
  const context = { now: new Date(2026, 10, 18, 9, 5), locale: "en-US" };
  const snippets = [
    { trigger: "stamp", replacement: "{{time}}" },
    { trigger: "AM", replacement: "ante meridiem" },
  ];
  assert.equal(expandSnippets("stamp", snippets, context), "9:05 AM");
});

test("snippet dates follow the UI language, taking the system region only for that language", () => {
  assert.equal(snippetLocale("en", "en-GB"), "en-GB");
  assert.equal(snippetLocale("de", "en-US"), "de");
  assert.equal(snippetLocale("zh-CN", "zh-TW"), "zh-CN");
  assert.equal(snippetLocale(null, "en-GB"), "en-GB");
  assert.equal(snippetLocale(null, ""), "en");
});

test("expands a trigger containing Turkish capital İ", () => {
  const snippets = [{ trigger: "İmza", replacement: "Best regards,\nUmut" }];
  assert.equal(expandSnippets("İmza", snippets), "Best regards,\nUmut");
});

test("İ trigger matches every casing the transcript may use", () => {
  const snippets = [{ trigger: "İmza", replacement: "Best regards,\nUmut" }];
  for (const spoken of ["imza", "İmza", "İMZA", "Imza"]) {
    assert.equal(
      expandSnippets(`Meeting is over. ${spoken} please.`, snippets),
      "Meeting is over. Best regards,\nUmut please.",
      `expected "${spoken}" to expand`
    );
  }
});

test("lowercase trigger matches capital İ in the transcript", () => {
  const snippets = [{ trigger: "imza", replacement: "Best regards,\nUmut" }];
  assert.equal(expandSnippets("İmza goes here", snippets), "Best regards,\nUmut goes here");
  assert.equal(expandSnippets("İMZA goes here", snippets), "Best regards,\nUmut goes here");
});

test("dotless ı trigger matches capital I in the transcript", () => {
  const snippets = [{ trigger: "ışık", replacement: "LIGHT" }];
  for (const spoken of ["ışık", "Işık", "IŞIK"]) {
    assert.equal(
      expandSnippets(`${spoken} on`, snippets),
      "LIGHT on",
      `expected "${spoken}" to expand`
    );
  }
});

test("trigger saved with capital I matches both Turkish and English readings", () => {
  const snippets = [{ trigger: "Işık", replacement: "LIGHT" }];
  for (const spoken of ["ışık", "Işık", "IŞIK", "işık"]) {
    assert.equal(
      expandSnippets(`${spoken} on`, snippets),
      "LIGHT on",
      `expected "${spoken}" to expand`
    );
  }
});

test("all-caps English trigger with capital I still matches", () => {
  const snippets = [{ trigger: "IBAN", replacement: "TR00 0000 0000" }];
  assert.equal(expandSnippets("iban please", snippets), "TR00 0000 0000 please");
  assert.equal(expandSnippets("IBAN please", snippets), "TR00 0000 0000 please");
  assert.equal(expandSnippets("İBAN please", snippets), "TR00 0000 0000 please");
});

test("decomposed İ (capital I + combining dot above) still matches", () => {
  const snippets = [{ trigger: "İmza", replacement: "Best regards,\nUmut" }];
  assert.equal(expandSnippets("İmza done".normalize("NFD"), snippets), "Best regards,\nUmut done");
});

test("İ still respects word boundaries", () => {
  const snippets = [{ trigger: "İmza", replacement: "SIGNATURE" }];
  assert.equal(expandSnippets("imzalar are ready", snippets), "imzalar are ready");
  assert.equal(expandSnippets("(İmza) is required", snippets), "(SIGNATURE) is required");
});

test("plain ASCII triggers still fold case both ways", () => {
  const snippets = [{ trigger: "Signoff", replacement: "Regards" }];
  assert.equal(expandSnippets("SIGNOFF now", snippets), "Regards now");
  assert.equal(expandSnippets("signoff now", snippets), "Regards now");
});

test("multiple occurrences and unmatched text are preserved", () => {
  const snippets = [{ trigger: "İmza", replacement: "X" }];
  assert.equal(expandSnippets("İmza and imza, done", snippets), "X and X, done");
});

test("expandSnippets leaves the transcript unchanged when snippets is nullish", () => {
  assert.equal(expandSnippets("hello there", null), "hello there");
  assert.equal(expandSnippets("hello there", undefined), "hello there");
});

test("standaloneSnippetTrigger matches a lone trigger and drops a single trailing full stop", () => {
  const snippets = [
    { trigger: "my work email", replacement: "pat@example.com" },
    { trigger: "メール", replacement: "pat@example.com" },
    { trigger: "ईमेल", replacement: "pat@example.com" },
    { trigger: "ایمیل", replacement: "pat@example.com" },
  ];

  assert.equal(standaloneSnippetTrigger("my work email", snippets), "my work email");
  assert.equal(standaloneSnippetTrigger("  My work email.  ", snippets), "My work email");
  assert.equal(standaloneSnippetTrigger("My work email .", snippets), "My work email");
  assert.equal(standaloneSnippetTrigger("メール。", snippets), "メール");
  assert.equal(standaloneSnippetTrigger("メール．", snippets), "メール");
  assert.equal(standaloneSnippetTrigger("メール｡", snippets), "メール");
  assert.equal(standaloneSnippetTrigger("メール︒", snippets), "メール");
  assert.equal(standaloneSnippetTrigger("ईमेल।", snippets), "ईमेल");
  assert.equal(standaloneSnippetTrigger("ایمیل۔", snippets), "ایمیل");
});

test("standaloneSnippetTrigger keeps meaningful punctuation, ellipses, and surrounding prose", () => {
  const snippets = [{ trigger: "my work email", replacement: "pat@example.com" }];

  assert.equal(standaloneSnippetTrigger("my work email?", snippets), null);
  assert.equal(standaloneSnippetTrigger("my work email!", snippets), null);
  assert.equal(standaloneSnippetTrigger("my work email...", snippets), null);
  assert.equal(standaloneSnippetTrigger("my work email…", snippets), null);
  assert.equal(standaloneSnippetTrigger("Send my work email.", snippets), null);
  assert.equal(standaloneSnippetTrigger("my work email my work email", snippets), null);
});

test("standaloneSnippetTrigger preserves a period belonging to the matched trigger", () => {
  const onlyDotted = [{ trigger: "v1.", replacement: "https://v1.example" }];
  assert.equal(standaloneSnippetTrigger("v1.", onlyDotted), "v1.");
  assert.equal(standaloneSnippetTrigger("v1..", onlyDotted), "v1.");

  const overlapping = [
    { trigger: "v1", replacement: "short" },
    { trigger: "v1.", replacement: "https://v1.example" },
  ];
  assert.equal(standaloneSnippetTrigger("v1.", overlapping), "v1.");
  assert.equal(standaloneSnippetTrigger("v1..", overlapping), "v1.");
  assert.equal(standaloneSnippetTrigger("v1", overlapping), "v1");
});

test("standaloneSnippetTrigger matches decomposed Unicode and guards empty or nullish input", () => {
  const snippets = [
    { trigger: "café", replacement: "https://cafe.io" },
    { trigger: "İmza", replacement: "Best regards,\nUmut" },
  ];

  assert.equal(standaloneSnippetTrigger("café.".normalize("NFD"), snippets), "café");
  assert.equal(standaloneSnippetTrigger("İmza.".normalize("NFD"), snippets), "İmza");
  assert.equal(standaloneSnippetTrigger("", snippets), null);
  assert.equal(standaloneSnippetTrigger("   ", snippets), null);
  assert.equal(standaloneSnippetTrigger(".", snippets), null);
  assert.equal(standaloneSnippetTrigger(null, snippets), null);
  assert.equal(standaloneSnippetTrigger(undefined, snippets), null);
  assert.equal(standaloneSnippetTrigger("café.", null), null);
  assert.equal(standaloneSnippetTrigger("café.", []), null);
});

test("getDictionaryHintWords returns empty list on nullish, empty, or partial settings", () => {
  assert.deepEqual(getDictionaryHintWords(null), []);
  assert.deepEqual(getDictionaryHintWords(undefined), []);
  assert.deepEqual(getDictionaryHintWords({}), []);
  assert.deepEqual(getDictionaryHintWords({ customDictionary: null }), []);
  assert.deepEqual(getDictionaryHintWords({ snippets: null }), []);
  assert.deepEqual(getDictionaryHintWords({ customDictionary: null, snippets: null }), []);
});

test("getDictionaryHintWords preserves customDictionary when snippets are absent or empty", () => {
  const customDictionary = ["OpenWhispr", "Supabase"];
  const result = getDictionaryHintWords({ customDictionary });
  assert.deepEqual(result, ["OpenWhispr", "Supabase"]);
  // Must return a fresh array, not the input reference
  assert.notEqual(result, customDictionary);

  const emptySnippetsResult = getDictionaryHintWords({ customDictionary, snippets: [] });
  assert.deepEqual(emptySnippetsResult, ["OpenWhispr", "Supabase"]);
  assert.notEqual(emptySnippetsResult, customDictionary);
});

test("getDictionaryHintWords extracts triggers when customDictionary is absent or empty", () => {
  const snippets = [
    { trigger: "my cal", replacement: "cal.com/me" },
    { trigger: "zoom link", replacement: "zoom.us/j/123" },
  ];
  assert.deepEqual(getDictionaryHintWords({ snippets }), ["my cal", "zoom link"]);
  assert.deepEqual(getDictionaryHintWords({ customDictionary: [], snippets }), [
    "my cal",
    "zoom link",
  ]);
});

test("getDictionaryHintWords combines dictionary words and snippet triggers safely", () => {
  const settings = {
    customDictionary: ["OpenWhispr", "Supabase"],
    snippets: [
      { trigger: "my cal", replacement: "cal.com/me" },
      { trigger: "zoom link", replacement: "zoom.us/j/123" },
    ],
  };
  assert.deepEqual(getDictionaryHintWords(settings), [
    "OpenWhispr",
    "Supabase",
    "my cal",
    "zoom link",
  ]);
});

test("findSnippetTriggerRanges reports where each trigger occurs", () => {
  const snippets = [{ trigger: "openwhispr review", replacement: "Review the PR" }];

  assert.deepEqual(findSnippetTriggerRanges("openwhispr review this PR", snippets), [
    { start: 0, end: 17 },
  ]);
  assert.deepEqual(findSnippetTriggerRanges("please openwhispr review it", snippets), [
    { start: 7, end: 24 },
  ]);
  assert.deepEqual(findSnippetTriggerRanges("nothing to expand here", snippets), []);
  assert.deepEqual(findSnippetTriggerRanges("openwhispr review", null), []);
});

// Wake-word suppression keys off these ranges, so a range that expandSnippets
// will not actually replace costs the user both the wake word and the snippet.
// The matcher folds case the Unicode way (/iu) while the replacement lookup
// uses toLowerCase(); Turkish dotless ı is where the two part company, since
// the pattern's [ıI] matches a plain "i" that is not a Map key.
test("findSnippetTriggerRanges reports only ranges expandSnippets will replace", () => {
  const snippets = [{ trigger: "ımza", replacement: "Saygılarımla" }];

  assert.equal(expandSnippets("imza raporu hazırla", snippets), "imza raporu hazırla");
  assert.deepEqual(findSnippetTriggerRanges("imza raporu hazırla", snippets), []);
});

test("snippet triggers rank in the personal tier", () => {
  const tiers = getDictionaryHintTiers({
    customDictionary: ["Piha"],
    snippets: [{ trigger: "sig", replacement: "Regards" }],
  });
  assert.deepEqual(tiers[0], ["Piha", "sig"]);
});

test("getDictionaryHintWords lists dictionary words, then snippet triggers", () => {
  assert.deepEqual(
    getDictionaryHintWords({
      customDictionary: ["a", "b"],
      snippets: [{ trigger: "t", replacement: "x" }],
    }),
    ["a", "b", "t"]
  );
  assert.deepEqual(getDictionaryHintWords(null), []);
});

test("getEffectiveDictionaryWords omits triggers", () => {
  assert.deepEqual(
    getEffectiveDictionaryWords({
      customDictionary: ["Piha"],
      snippets: [{ trigger: "sig", replacement: "Regards" }],
    }),
    ["Piha"]
  );
});

test("a personal list past the keyterm limit is sent whole", () => {
  const personal = Array.from({ length: 150 }, (_, i) => `Mine${i}`);
  assert.deepEqual(getKeytermDictionaryWords({ customDictionary: personal }), personal);
});

test("keyterms are the personal dictionary", () => {
  assert.deepEqual(getKeytermDictionaryWords({ customDictionary: ["Piha", "Biscuit"] }), [
    "Piha",
    "Biscuit",
  ]);
});

test("every dictionary list is the personal one, with triggers only where they belong", () => {
  const long = Array.from({ length: 300 }, (_, i) => `Term ${i}, with comma.`);
  for (const customDictionary of [[], ["Piha"], long, ["x".repeat(5000), "Café", "café"]]) {
    const settings = {
      customDictionary,
      snippets: [{ trigger: "my sig", replacement: "Chad" }],
    };
    const hintWords = [...customDictionary, "my sig"];
    assert.deepEqual(getKeytermDictionaryWords(settings), customDictionary);
    assert.deepEqual(getKeywordDictionaryWords(settings), hintWords);
    assert.deepEqual(getLlmDictionaryWords(settings, { includeTriggers: true }), hintWords);
    assert.deepEqual(getLlmDictionaryWords(settings, { includeTriggers: false }), customDictionary);
    assert.deepEqual(splitSharedDictionaryWords(hintWords, settings).shared, []);
  }
});
