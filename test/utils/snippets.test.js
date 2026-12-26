const test = require("node:test");
const assert = require("node:assert/strict");

const {
  restoreSavedSnippetExpansions,
  expandSnippets,
  findSnippetTriggerRanges,
  standaloneSnippetTrigger,
  matchedSnippetTriggers,
  hasPlausibleLexicalMatch,
  hasOnlyGroundedSnippetExpansions,
  getCleanupValidationDictionaryLists,
  getDictionaryHintWords,
  getDictionaryHintTiers,
  getEffectiveDictionaryWords,
  getKeytermDictionaryWords,
  getLlmDictionaryWords,
  MAX_SHARED_KEYTERMS,
  MAX_SHARED_WORDS_IN_LLM_PROMPTS,
  MAX_SHARED_CHARS_IN_LLM_PROMPTS,
  getKeywordDictionaryWords,
  splitSharedDictionaryWords,
  toCloudDictionaryFields,
  getCloudLlmDictionaryFields,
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

test("rich date, clipboard, and profile variables resolve from context", () => {
  const now = new Date(2026, 10, 18, 9, 5);
  const context = {
    now,
    locale: "en-US",
    clipboard: "https://example.com/pr/42",
    userName: "Chad Piha",
    userEmail: "chad@openwhispr.com",
  };
  assert.equal(
    resolveSnippetVariables(
      "{{date_iso}} | {{date_long}} | {{weekday}} | {{clipboard}} | {{name}} | {{first_name}} | {{email}}",
      context
    ),
    "2026-11-18 | November 18, 2026 | Wednesday | https://example.com/pr/42 | Chad Piha | Chad | chad@openwhispr.com"
  );
  assert.notEqual(resolveSnippetVariables("{{timezone}}", context), "{{timezone}}");
  assert.equal(
    resolveSnippetVariables("Link: {{clipboard}}", { ...context, clipboard: "" }),
    "Link: "
  );
});

test("every advertised snippet variable is filled when context is provided", () => {
  const now = new Date(2026, 10, 18, 9, 5);
  const context = {
    now,
    locale: "en-US",
    clipboard: "copied text",
    userName: "Alex Rivera",
    userEmail: "alex@example.com",
  };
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
    ["first_name", "clipboard"]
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

test("tiers dedupe case-insensitively with personal spelling", () => {
  const tiers = getDictionaryHintTiers({
    customDictionary: ["OpenWhispr"],
    sharedDictionaryHints: { space: [], workspace: ["openwhispr", "ARR"] },
  });
  assert.deepEqual(tiers, [["OpenWhispr"], [], ["ARR"]]);
});

test("snippet triggers rank in the personal tier", () => {
  const tiers = getDictionaryHintTiers({
    customDictionary: ["Piha"],
    snippets: [{ trigger: "sig", replacement: "Regards" }],
    sharedDictionaryHints: { space: ["Kube", "SIG"], workspace: ["Acme"] },
  });
  assert.deepEqual(tiers, [["Piha", "sig"], ["Kube"], ["Acme"]]);
});

test("getDictionaryHintWords without shared hints is unchanged", () => {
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
      sharedDictionaryHints: { space: ["Kube"], workspace: ["piha", "Acme"] },
    }),
    ["Piha", "Kube", "Acme"]
  );
});

const teamWords = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

test("keyterms keep every personal word and fill shared ones up to 100 in total", () => {
  assert.equal(MAX_SHARED_KEYTERMS, 100);
  const keyterms = getKeytermDictionaryWords({
    customDictionary: ["Piha", ...teamWords("Mine", 20)],
    snippets: [{ trigger: "sig", replacement: "Regards" }],
    sharedDictionaryHints: { space: teamWords("Space", 30), workspace: teamWords("Team", 500) },
  });

  assert.deepEqual(keyterms.slice(0, 21), ["Piha", ...teamWords("Mine", 20)], "personal first");
  assert.equal(keyterms.length, 100, "shared words stop at the providers' 100-keyterm limit");
  assert.deepEqual(keyterms.slice(21, 51), teamWords("Space", 30), "space words before workspace");
  assert.ok(!keyterms.includes("sig"), "snippet triggers are not keyterms");
});

test("a personal list past the keyterm limit is sent whole, with no shared words", () => {
  const personal = teamWords("Mine", 150);
  const keyterms = getKeytermDictionaryWords({
    customDictionary: personal,
    sharedDictionaryHints: { space: ["Kube"], workspace: ["Acme"] },
  });
  assert.deepEqual(keyterms, personal);
});

test("shared keyterms stay inside the character budget and drop terms over 50 chars", () => {
  const long = "x".repeat(51);
  const words = Array.from(
    { length: 60 },
    (_, i) => `${"w".repeat(28)}${String(i).padStart(2, "0")}`
  );
  const keyterms = getKeytermDictionaryWords({
    customDictionary: ["Piha"],
    sharedDictionaryHints: { space: [long, "Kube"], workspace: words },
  });
  assert.ok(!keyterms.includes(long), "AssemblyAI rejects keyterms over 50 characters");
  assert.deepEqual(keyterms.slice(0, 2), ["Piha", "Kube"]);
  const chars = keyterms.reduce((total, term) => total + term.length, 0);
  assert.ok(chars <= 1000, `keyterms must stay inside Deepgram's budget, got ${chars}`);
  assert.equal(keyterms.length, 2 + Math.floor((1000 - 8) / 30));
  // A long personal word is the user's to keep.
  assert.deepEqual(getKeytermDictionaryWords({ customDictionary: [long] }), [long]);
});

test("gpt-transcribe keywords keep personal words and triggers, at most 100 shared", () => {
  const settings = {
    customDictionary: ["Piha"],
    snippets: [{ trigger: "sig", replacement: "Regards" }],
    sharedDictionaryHints: { space: ["Kube"], workspace: teamWords("Team", 500) },
  };
  const keywords = getKeywordDictionaryWords(settings);
  assert.deepEqual(keywords.slice(0, 3), ["Piha", "sig", "Kube"]);
  assert.equal(keywords.length, 2 + 100);
  assert.deepEqual(
    getKeywordDictionaryWords({ customDictionary: ["a", "b"], snippets: [{ trigger: "t" }] }),
    getDictionaryHintWords({ customDictionary: ["a", "b"], snippets: [{ trigger: "t" }] })
  );
});

test("tiers dedupe on NFC-normalised, trimmed, lowercased keys with personal spelling", () => {
  const tiers = getDictionaryHintTiers({
    customDictionary: ["Cafe\u0301 Noir"],
    sharedDictionaryHints: {
      space: ["CAF\u00C9 NOIR", " café noir "],
      workspace: ["Acme", "acme"],
    },
  });
  assert.deepEqual(tiers, [["Cafe\u0301 Noir"], [], ["Acme"]]);
});

test("splitSharedDictionaryWords tells applied shared words from personal ones", () => {
  const settings = {
    customDictionary: ["OpenWhispr"],
    snippets: [{ trigger: "sig", replacement: "Regards" }],
    sharedDictionaryHints: { space: ["openwhispr", "Kube"], workspace: ["Acme", "SIG"] },
  };
  const words = getLlmDictionaryWords(settings, { includeTriggers: false });
  assert.deepEqual(splitSharedDictionaryWords(words, settings), {
    personal: ["OpenWhispr"],
    shared: ["Kube", "Acme", "SIG"],
  });
  assert.deepEqual(splitSharedDictionaryWords(["a", "b"], { customDictionary: ["a", "b"] }), {
    personal: ["a", "b"],
    shared: [],
  });
});

test("keyterms without shared words are the personal dictionary", () => {
  assert.deepEqual(getKeytermDictionaryWords({ customDictionary: ["Piha", "Biscuit"] }), [
    "Piha",
    "Biscuit",
  ]);
});

test("LLM prompts get every personal word and at most 200 shared ones", () => {
  assert.equal(MAX_SHARED_WORDS_IN_LLM_PROMPTS, 200);
  const settings = {
    customDictionary: ["Piha", "Biscuit"],
    snippets: [{ trigger: "sig", replacement: "Regards" }],
    sharedDictionaryHints: { space: ["Kube"], workspace: teamWords("Team", 500) },
  };

  const withTriggers = getLlmDictionaryWords(settings, { includeTriggers: true });
  assert.deepEqual(withTriggers.slice(0, 4), ["Piha", "Biscuit", "sig", "Kube"]);
  assert.equal(withTriggers.length, 3 + 200);

  const withoutTriggers = getLlmDictionaryWords(settings, { includeTriggers: false });
  assert.deepEqual(withoutTriggers.slice(0, 3), ["Piha", "Biscuit", "Kube"]);
  assert.equal(withoutTriggers.length, 2 + 200);
});

test("LLM prompts carry at most 2,000 characters of shared words, personal words whole", () => {
  assert.equal(MAX_SHARED_CHARS_IN_LLM_PROMPTS, 2000);
  const personal = [`${"p".repeat(3000)}`];
  const words = Array.from(
    { length: 150 },
    (_, i) => `${"w".repeat(37)}${String(i).padStart(3, "0")}`
  );
  const kept = getLlmDictionaryWords(
    { customDictionary: personal, sharedDictionaryHints: { space: [], workspace: words } },
    { includeTriggers: false }
  );
  assert.equal(kept[0], personal[0]);
  const shared = kept.slice(1);
  assert.equal(shared.length, 50, "2,000 characters hold 50 of these 40-character words");
  assert.deepEqual(shared, words.slice(0, 50));
});

test("without shared words every list is the personal one it always was", () => {
  const long = Array.from({ length: 300 }, (_, i) => `Term ${i}, with comma.`);
  for (const customDictionary of [[], ["Piha"], long, ["x".repeat(5000), "Café", "café"]]) {
    for (const sharedDictionaryHints of [undefined, { space: [], workspace: [] }]) {
      const settings = {
        customDictionary,
        snippets: [{ trigger: "my sig", replacement: "Chad" }],
        sharedDictionaryHints,
      };
      const hintWords = [...customDictionary, "my sig"];
      assert.deepEqual(getKeytermDictionaryWords(settings), customDictionary);
      assert.deepEqual(getKeywordDictionaryWords(settings), hintWords);
      assert.deepEqual(getLlmDictionaryWords(settings, { includeTriggers: true }), hintWords);
      assert.deepEqual(
        getLlmDictionaryWords(settings, { includeTriggers: false }),
        customDictionary
      );
      assert.deepEqual(splitSharedDictionaryWords(hintWords, settings).shared, []);
    }
  }
});

test("Cloud LLM requests carry shared words in their own field without snippet triggers", () => {
  const settings = {
    customDictionary: ["Piha"],
    snippets: [{ trigger: "my sig", replacement: "Chad" }],
    sharedDictionaryHints: { space: ["Kube"], workspace: ["piha", ...teamWords("Team", 300)] },
  };
  const fields = getCloudLlmDictionaryFields(settings);
  assert.deepEqual(fields.customDictionary, ["Piha"]);
  assert.deepEqual(fields.sharedDictionary.slice(0, 2), ["Kube", "Team0"]);
  assert.equal(fields.sharedDictionary.length, MAX_SHARED_WORDS_IN_LLM_PROMPTS);
  assert.deepEqual(Object.keys(fields), ["customDictionary", "sharedDictionary"]);
});

test("a personal-only Cloud request has no sharedDictionary field", () => {
  for (const settings of [
    { customDictionary: ["Piha"], snippets: [{ trigger: "my sig", replacement: "Chad" }] },
    {
      customDictionary: ["Piha"],
      snippets: [{ trigger: "my sig", replacement: "Chad" }],
      sharedDictionaryHints: { space: [], workspace: [] },
    },
  ]) {
    const fields = getCloudLlmDictionaryFields(settings);
    assert.deepEqual(fields, { customDictionary: ["Piha"] });
    assert.equal(
      JSON.stringify({ text: "x", ...fields, customPrompt: undefined }),
      JSON.stringify({
        text: "x",
        customDictionary: getLlmDictionaryWords(settings, { includeTriggers: false }),
        customPrompt: undefined,
      })
    );
  }
  assert.deepEqual(toCloudDictionaryFields([], null), { customDictionary: [] });
});

test("hasPlausibleLexicalMatch distinguishes STT spelling repairs from unrelated speech", () => {
  assert.equal(
    hasPlausibleLexicalMatch("please run open whisper review", "OpenWhispr review"),
    true
  );
  assert.equal(hasPlausibleLexicalMatch("send them my calandly link", "my Calendly"), true);
  assert.equal(hasPlausibleLexicalMatch("we use gcp and parakeet", "GCP"), true);
  assert.equal(hasPlausibleLexicalMatch("send my resume please", "Résumé"), true);
  assert.equal(hasPlausibleLexicalMatch("on Friedrich Strasse", "Straße"), true);
  assert.equal(hasPlausibleLexicalMatch("isik on the road", "Işık"), true);
  assert.equal(hasPlausibleLexicalMatch("我用超微处理器", "超微"), true);
  assert.equal(hasPlausibleLexicalMatch("카카오를 사용합니다", "카카오"), true);
  assert.equal(hasPlausibleLexicalMatch("send myworkemail please", "my work email"), true);
  assert.equal(hasPlausibleLexicalMatch("check stateoftheart model", "state-of-the-art"), true);
  assert.equal(hasPlausibleLexicalMatch("we use h t t p 2", "HTTP2"), true);
  assert.equal(hasPlausibleLexicalMatch("check aws's pricing", "AWS"), true);
  assert.equal(hasPlausibleLexicalMatch("multiple apis here", "API"), true);

  assert.equal(hasPlausibleLexicalMatch("search open or installed websites", "OpenWhispr"), false);
  assert.equal(
    hasPlausibleLexicalMatch("search open or installed websites", "Review this PR"),
    false
  );
  assert.equal(hasPlausibleLexicalMatch("um so imzalar are ready", "Imza"), false);
  // 4-char and shorter terms require exact matches (no 1-edit false grounding).
  assert.equal(hasPlausibleLexicalMatch("I had a meeting yesterday", "Chad"), false);
  assert.equal(hasPlausibleLexicalMatch("it was really great", "Wasm"), false);
  assert.equal(hasPlausibleLexicalMatch("I'm a software engineer", "İmza"), false);
  assert.equal(hasPlausibleLexicalMatch("so a quick update", "SOTA"), false);
  assert.equal(hasPlausibleLexicalMatch("search open or installed websites", "PR"), false);
  assert.equal(hasPlausibleLexicalMatch("review this pr please", "PR"), true);
  // Sigil-prefixed/suffixed terms cannot ground against plain words without the sigil,
  // nor inside unrelated URLs/emails.
  assert.equal(hasPlausibleLexicalMatch("please review this", "/review"), false);
  assert.equal(hasPlausibleLexicalMatch("tell me about this", "@me"), false);
  assert.equal(hasPlausibleLexicalMatch("option c is fine", "C++"), false);
  assert.equal(hasPlausibleLexicalMatch("we use c++ here", "C++"), true);
  assert.equal(hasPlausibleLexicalMatch("we write c plus plus and c sharp", "C++"), true);
  assert.equal(hasPlausibleLexicalMatch("we write c plus plus and c sharp", "C#"), true);
  assert.equal(hasPlausibleLexicalMatch("a sharp knife", "C#"), false);
  assert.equal(hasPlausibleLexicalMatch("a plus plus b", "C++"), false);
  assert.equal(hasPlausibleLexicalMatch("send to email@alice.com", "@alice"), false);
  assert.equal(
    hasPlausibleLexicalMatch("visit https://x.com/code-quality", "/code-quality"),
    false
  );
  assert.equal(hasPlausibleLexicalMatch("STRAẞE", "Straße"), true);

  // Non-Latin scripts keep dakuten/handakuten, Hangul syllables, and Indic vowel signs intact.
  assert.equal(hasPlausibleLexicalMatch("ははが来ました", "ぱぱ"), false);
  assert.equal(hasPlausibleLexicalMatch("한국에 갔어요", "하"), false);
  assert.equal(hasPlausibleLexicalMatch("한국", "한군"), false);
  assert.equal(hasPlausibleLexicalMatch("कमल खिल रहा है", "कमाल"), false);
});

test("matchedSnippetTriggers returns distinct matched triggers in order", () => {
  const snippets = [
    { trigger: "my sig", replacement: "Best, Chad" },
    { trigger: "Review this PR", replacement: "Critically review this PR." },
  ];
  assert.deepEqual(matchedSnippetTriggers("search open websites", snippets), []);
  assert.deepEqual(
    matchedSnippetTriggers("please add my sig and MY SIG before review this pr", snippets),
    ["my sig", "review this pr"]
  );
});

test("hasOnlyGroundedSnippetExpansions allows dropped false starts/stutters and blocks hallucinated triggers", () => {
  const snippets = [
    { trigger: "Review this PR", replacement: "Using subagents critically review this PR." },
    { trigger: "Post a PR approval message", replacement: "Post an approval message." },
    { trigger: "OpenWhispr review", replacement: "Run OpenWhispr review." },
    { trigger: "my sig", replacement: "Best, Chad" },
    { trigger: "my email", replacement: "a@home.com" },
    { trigger: "my work email", replacement: "a@work.com" },
    { trigger: "İmza", replacement: "Best regards,\nUmut" },
  ];

  // Unrelated text with no triggers passes.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "search open or installed websites",
      "Search open or installed websites.",
      snippets
    ),
    true
  );

  // Spoken trigger preserved passes.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "um please add my sig before sending",
      "Please add my sig before sending.",
      snippets
    ),
    true
  );

  // A hesitation inside the spoken trigger still grounds the cleaned-up trigger.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "add my uh sig at the end",
      "Add my sig at the end.",
      snippets
    ),
    true
  );
  assert.equal(
    hasOnlyGroundedSnippetExpansions("I'm at the end", "I'm at the end, my sig.", snippets),
    false
  );

  // Self-corrections and stutters that drop an earlier spoken trigger pass.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "send it to my email uh i mean my work email",
      "Send it to my work email.",
      snippets
    ),
    true
  );
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "add my sig my sig at the end",
      "Add my sig at the end.",
      snippets
    ),
    true
  );
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "um please add my sig before sending",
      "Please add my signature before sending.",
      snippets
    ),
    true
  );

  // Duplicated trigger invented from a single spoken trigger fails.
  assert.equal(
    hasOnlyGroundedSnippetExpansions("add my sig", "Add my sig and my sig.", snippets),
    false
  );

  // Grounded STT spelling repair is allowed so the snippet still expands.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "please run open whisper review",
      "Please run OpenWhispr review.",
      snippets
    ),
    true
  );

  // One misheard phrase cannot ground repeated hallucinated copies.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "please run open whisper review",
      "Please run OpenWhispr review. OpenWhispr review.",
      snippets
    ),
    false
  );

  // Words on opposite sides of a masked trigger cannot glue together to ground a hallucination.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "please open my sig whisper",
      "Please open my sig OpenWhispr.",
      [
        { trigger: "my sig", replacement: "SIG" },
        { trigger: "OpenWhispr", replacement: "OW" },
      ]
    ),
    false
  );

  // Overlapping shorter + longer trigger allows legitimate STT repair to upgrade.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "please run open whisper review",
      "Please run OpenWhispr review.",
      [
        { trigger: "review", replacement: "SHORT" },
        { trigger: "OpenWhispr review", replacement: "LONG" },
      ]
    ),
    true
  );

  // Hallucinated triggers from unrelated speech fail.
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "it says you can search open or installed websites or type in a URL",
      "It says you can search OpenWhispr, Review this PR, Post a PR approval message, or type in a URL.",
      snippets
    ),
    false
  );

  // Unrelated longer Turkish word cannot ground shorter trigger.
  assert.equal(
    hasOnlyGroundedSnippetExpansions("um so imzalar are ready", "Imza is ready.", snippets),
    false
  );

  // CJK/Hangul: single occurrence cannot ground duplicated copies, while out-of-order
  // distinct spoken terms both ground cleanly.
  assert.equal(
    hasOnlyGroundedSnippetExpansions("東京で会いましょう", "東京、東京 で会いましょう", [
      { trigger: "東京", replacement: "TOKYO_EXP" },
    ]),
    false
  );
  assert.equal(
    hasOnlyGroundedSnippetExpansions("서울에서 부산으로 갑니다", "부산, 서울 갑니다", [
      { trigger: "서울", replacement: "S" },
      { trigger: "부산", replacement: "B" },
    ]),
    true
  );

  // Trigger upgrade must be strictly longer (no same-word-count swaps) and consume
  // surrounding words so they cannot ground an extra hallucinated trigger.
  assert.equal(
    hasOnlyGroundedSnippetExpansions("papa", "papá", [
      { trigger: "papa", replacement: "POTATO" },
      { trigger: "papá", replacement: "DAD" },
    ]),
    false
  );
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "please do open whisper review today",
      "Please do OpenWhispr review and OpenWhispr today",
      [
        { trigger: "review", replacement: "REV" },
        { trigger: "OpenWhispr review", replacement: "OW_REV" },
        { trigger: "OpenWhispr", replacement: "OW" },
      ]
    ),
    false
  );
  assert.equal(
    hasOnlyGroundedSnippetExpansions(
      "review open whisper then sign off",
      "review OpenWhispr then OpenWhispr then sign off",
      [
        { trigger: "review", replacement: "REV" },
        { trigger: "review OpenWhispr", replacement: "REV_OW" },
        { trigger: "OpenWhispr", replacement: "OW" },
        { trigger: "sign off", replacement: "SIG" },
      ]
    ),
    false
  );
});

test("getCleanupValidationDictionaryLists returns only lists with at least two entries", () => {
  const settings = {
    customDictionary: ["OpenWhispr", "Parakeet"],
    snippets: [{ trigger: "my sig", replacement: "Chad" }],
    sharedDictionaryHints: { space: ["GCP"], workspace: ["SOC2"] },
  };
  const words = getLlmDictionaryWords(settings, { includeTriggers: false });
  assert.deepEqual(getCleanupValidationDictionaryLists(words, settings), [
    ["OpenWhispr", "Parakeet"],
    ["GCP", "SOC2"],
  ]);
  assert.deepEqual(
    getCleanupValidationDictionaryLists(["OpenWhispr", "GCP"], {
      customDictionary: ["OpenWhispr"],
      sharedDictionaryHints: { space: ["GCP"], workspace: [] },
    }),
    []
  );
});

test("suppressed moved words leave every personal tier, other personal words stay", () => {
  const settings = {
    customDictionary: ["Acme", "Piha"],
    snippets: [{ trigger: "acme", replacement: "Acme Corp" }],
    sharedDictionaryHints: { space: [], workspace: ["Kube"], suppressedPersonal: ["ACME"] },
  };
  assert.deepEqual(getDictionaryHintTiers(settings), [["Piha", "acme"], [], ["Kube"]]);
  assert.deepEqual(getKeytermDictionaryWords(settings), ["Piha", "Kube"]);
  assert.deepEqual(getEffectiveDictionaryWords(settings), ["Piha", "Kube"]);
  assert.deepEqual(getLlmDictionaryWords(settings, { includeTriggers: false }), ["Piha", "Kube"]);
});

test("History restores recorded values without evaluating changed snippet templates", () => {
  const snippets = [
    { trigger: "my stamp", replacement: "changed" },
    { trigger: "my link", replacement: "{{clipboard}}" },
  ];
  const restore = (spoken, saved, cleaned) =>
    restoreSavedSnippetExpansions(spoken, saved, cleaned, snippets);
  assert.equal(
    restore(
      "send my stamp and my link now",
      "send old date and a\nb {{clipboard}} now",
      "Send my stamp, and my link now."
    ),
    "Send old date, and a\nb {{clipboard}} now."
  );
  assert.equal(
    restore("my stamp my link", "old date old clipboard", "My stamp my link!"),
    "old date old clipboard!"
  );
  assert.equal(
    restore("my stamp and my stamp", "first and second", "My stamp, then my stamp."),
    "first, then second."
  );
  assert.equal(restore("my stamp", "my stamp", "My stamp."), "My stamp.");
  assert.equal(restore("hello", "hello", "Hello my link."), "Hello my link.");
  assert.equal(restore("my link", "$& {{date}} my stamp", "My link!"), "$& {{date}} my stamp!");
  assert.equal(
    restoreSavedSnippetExpansions("imzam", "Ece", "İmzam.", [
      { trigger: "imzam", replacement: "{{name}}" },
    ]),
    "Ece."
  );
});

test("History uses the same Turkish trigger key as expansion, including dotless I", () => {
  const snippets = [{ trigger: "ışık", replacement: "LIGHT" }];
  assert.equal(expandSnippets("Işık.", snippets), "LIGHT.");
  assert.equal(restoreSavedSnippetExpansions("ışık", "LIGHT", "Işık.", snippets), "LIGHT.");
  // A distinct, explicit dotted trigger takes precedence, even with the same template.
  snippets.push({ trigger: "işık", replacement: "LIGHT" });
  assert.equal(restoreSavedSnippetExpansions("ışık", "LIGHT", "Işık.", [...snippets]), null);
});

test("History declines a rewrite if it cannot safely identify the original expansions", () => {
  const snippets = [
    { trigger: "stamp", replacement: "a" },
    { trigger: "link", replacement: "b" },
  ];
  for (const [spoken, saved, cleaned] of [
    ["stamp and link", "one and two", "Link and stamp."],
    ["stamp and link", "one and two", "Stamp."],
    ["stamp and link", "one and two and three", "Stamp, then link."],
    ["send stamp", "unexpected content", "Send stamp."],
    ["removed trigger", "old private value", "Removed trigger."],
  ]) {
    assert.equal(restoreSavedSnippetExpansions(spoken, saved, cleaned, snippets), null);
  }
});
