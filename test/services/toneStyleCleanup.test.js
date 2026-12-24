const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function loadModules(t) {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-tone-style-test-" });
  return {
    window,
    prompts: await vite.ssrLoadModule("/config/prompts.ts"),
    toneStyle: await vite.ssrLoadModule("/config/toneStyle.ts"),
    settings: await vite.ssrLoadModule("/stores/settingsStore.ts"),
    openwhispr: (await vite.ssrLoadModule("/services/ai/inferenceProviders/openwhispr.ts"))
      .openwhisprProvider,
  };
}

test("the cleanup prompt ends with the app's medium, the tone and its priority", async (t) => {
  const { prompts } = await loadModules(t);
  const base = prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en");

  assert.equal(prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en", null), base);

  const email = prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en", {
    appCategory: "email",
    tone: "excited",
  });
  assert.ok(email.startsWith(base), "the tone comes after the dictionary suffix");
  const suffix = email.slice(base.length);
  assert.match(suffix, /^\n\nThe text is an email\. /);
  assert.match(suffix, /Apply this tone: upbeat and enthusiastic\./);
  assert.match(suffix, /overrides any instruction to keep the speaker's tone, voice, style/);
  assert.match(
    suffix,
    /It never changes meaning, intent, or which "you" is used \(keep each du\/Sie, tu\/vous, tú\/usted as spoken\)\./
  );

  const other = prompts.getCleanupSystemPrompt(null, [], "en", "en", {
    appCategory: "other",
    tone: "formal",
  });
  assert.match(other, /\n\nApply this tone: formal and polished\./);
  assert.doesNotMatch(other, /The text is/);
});

// The tone's priority sentence would override the user's own rules, so a
// toned dictation gets the prompt History's Re-transcribe uses, as on Cloud.
test("a custom cleanup prompt takes no tone", async (t) => {
  const { prompts, settings } = await loadModules(t);
  settings.useSettingsStore.getState().setCustomPrompt("cleanup", "Keep my exact words.");

  const toned = prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en", {
    appCategory: "email",
    tone: "formal",
  });
  assert.equal(toned, prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en"));
  assert.ok(toned.startsWith("Keep my exact words."));
});

// openwhispr-api's lib/prompts.ts TONE_INSTRUCTIONS, which Cloud cleanup
// appends for the same tone: BYOK and local cleanup must send the same words.
const SERVER_TONE_SENTENCES = {
  formal:
    "Apply this tone: formal and polished. Use complete sentences with standard capitalization and full punctuation, spell out informal contractions where the result still reads as natural written language (in English: I will, do not), but keep a contraction in a question or fixed phrase where spelling it out would be ungrammatical or stilted (in English: Don't you think?, Let's go), and keep any the language's grammar requires, and leave out slang, filler, texting shorthand, emoji and em dashes. Restyle only; do not add or remove information.",
  casual:
    "Apply this tone: casual and friendly, like a quick note to a colleague. Use the language's everyday contractions (in English: I'll, it's, don't) and everyday wording, standard capitalization and light punctuation with no semicolons or em dashes; a final period can be dropped. Restyle only; do not add or remove information.",
  very_casual:
    'Apply this tone: very casual, like texting a friend. Write in all lowercase and keep punctuation light: a question still ends with a question mark, but drop the final period and never use em dashes. Use texting shorthand common in the output language only where it stands for the exact words (in English: "u" for you, "lmk" for let me know). Restyle only; do not add or remove information.',
  excited:
    "Apply this tone: upbeat and enthusiastic. Use standard capitalization and warm, energetic wording, and end positive or friendly sentences with an exclamation mark, without overdoing it. Use commas or periods, never semicolons or em dashes, and no emoji. Restyle only; do not add or remove information.",
};

const SERVER_TONE_PRIORITY =
  'This tone overrides any instruction to keep the speaker\'s tone, voice, style, wording or formality, and it sets capitalization and punctuation; names, acronyms and dictionary terms keep their exact spelling and capitalization. It never changes meaning, intent, or which "you" is used (keep each du/Sie, tu/vous, tú/usted as spoken). Every other cleanup rule still applies.';

test("local cleanup sends the server's exact tone sentences and preserves grammatical form of address", async (t) => {
  const { prompts } = await loadModules(t);
  for (const locale of ["en", "de"]) {
    const base = prompts.getCleanupSystemPrompt(null, [], locale, locale);
    for (const [tone, sentence] of Object.entries(SERVER_TONE_SENTENCES)) {
      const prompt = prompts.getCleanupSystemPrompt(null, [], locale, locale, {
        appCategory: "other",
        tone,
      });
      assert.ok(prompt.startsWith(base), `${locale}/${tone}`);
      assert.equal(
        prompt.slice(base.length),
        `\n\n${sentence} ${SERVER_TONE_PRIORITY}`,
        `${locale}/${tone}`
      );
    }
  }
});

test("default cleanup prompts preserve grammatical form of address across all 12 locales", async (t) => {
  const { prompts } = await loadModules(t);
  const expectedByLocale = {
    ar: /صيغة مخاطبته للآخرين كما نطقها/,
    de: /Anredeform \(du, ihr oder Sie, jeweils wie gesprochen\)/,
    en: /"you" forms \(such as du\/Sie, tu\/vous, tú\/usted\)/,
    es: /forma de tratamiento \(tu, vos o usted, tal como se dijo\)/,
    fr: /tutoiement ou vouvoiement \(tu ou vous, tel que prononce\)/,
    it: /modo di rivolgersi all interlocutore \(tu, voi o Lei, come pronunciato\)/,
    ja: /丁寧さのレベル（常体と敬体を勝手に切り替えない）/,
    pt: /forma de tratamento \(tu, voce ou o senhor\/a senhora, conforme falado\)/,
    ru: /форму обращения \(«ты» или «вы», как произнесено\)/,
    uk: /форму звертання \(«ти» чи «ви», як вимовлено\)/,
    "zh-CN": /称呼方式（“你”和“您”按原话保留）/,
    "zh-TW": /稱呼方式（「你」和「您」依原話保留）/,
  };
  for (const [locale, pattern] of Object.entries(expectedByLocale)) {
    assert.match(prompts.getCleanupSystemPrompt(null, [], locale, locale), pattern, locale);
  }
});

// Japanese politeness lives in verb endings, so formal and casual differ by it: the tone
// has to override the prompt's rule against switching between plain and polite style.
test("a tone may set politeness and only guards which you is used", async (t) => {
  const { prompts } = await loadModules(t);
  const base = prompts.getCleanupSystemPrompt(null, [], "ja", "ja");
  const suffix = prompts
    .getCleanupSystemPrompt(null, [], "ja", "ja", { appCategory: "personal", tone: "formal" })
    .slice(base.length);
  assert.match(suffix, /overrides any instruction to keep the speaker's tone.*formality/);
  assert.doesNotMatch(suffix, /politeness|register/);
});

test("custom style rules preserve form of address by default but allow explicit overrides", async (t) => {
  const { prompts } = await loadModules(t);
  for (const locale of ["en", "de"]) {
    const base = prompts.getCleanupSystemPrompt(null, [], locale, locale);
    const prompt = prompts.getCleanupSystemPrompt(null, [], locale, locale, {
      appCategory: "email",
      customStyle: "Always address the recipient using formal Sie.",
      fromAppRule: true,
    });
    assert.ok(prompt.startsWith(base), locale);
    const suffix = prompt.slice(base.length);
    assert.match(
      suffix,
      /Apply this style: Always address the recipient using formal Sie\./,
      locale
    );
    assert.match(suffix, /wording, formality or form of address,/, locale);
    assert.match(
      suffix,
      /keeps each "you" form \(such as du\/Sie\) as spoken unless this style asks for another\./,
      locale
    );
    assert.doesNotMatch(suffix, /or which "you" is used/, locale);
  }

  const cloudDe = prompts.resolveCloudCleanupTonePayload(
    {
      appCategory: "email",
      customStyle: "Always address the recipient using formal Sie.",
      fromAppRule: true,
    },
    undefined,
    "de"
  );
  assert.equal(cloudDe.usesSavedPrompt, false);
  assert.deepEqual(cloudDe.toneFields, {});
  assert.match(cloudDe.customPrompt, /Anredeform \(du, ihr oder Sie/);
  assert.match(
    cloudDe.customPrompt,
    /keeps each "you" form \(such as du\/Sie\) as spoken unless this style asks for another\./
  );
  assert.doesNotMatch(cloudDe.customPrompt, /or which "you" is used/);
});

test("Cloud cleanup sends the tone and category only for a toned dictation", async (t) => {
  const { window, openwhispr } = await loadModules(t);
  const requests = [];
  window.electronAPI.cloudReason = async (_text, options) => {
    requests.push(options);
    return { success: true, text: "ok" };
  };
  const ctx = {
    getCustomDictionary: () => [],
    getPreferredLanguage: () => "en",
    getUiLanguage: () => "en",
  };
  const call = (config) =>
    openwhispr.call({ text: "hey", model: "", agentName: null, config, ctx });

  await call({
    inferenceScope: "dictationCleanup",
    toneStyle: { appCategory: "personal", tone: "very_casual" },
  });
  await call({ inferenceScope: "dictationCleanup" });

  assert.equal(requests[0].tone, "very_casual");
  assert.equal(requests[0].appCategory, "personal");
  assert.equal(requests[0].promptMode, "cleanup");
  assert.equal("tone" in requests[1], false);
  assert.equal("appCategory" in requests[1], false);
});

test("stored tones keep only the options each category offers", async (t) => {
  const { toneStyle } = await loadModules(t);
  const { normalizeToneStyles, DEFAULT_TONE_STYLES } = toneStyle;

  assert.deepEqual(normalizeToneStyles(""), DEFAULT_TONE_STYLES);
  assert.deepEqual(normalizeToneStyles("not json"), DEFAULT_TONE_STYLES);
  assert.deepEqual(
    normalizeToneStyles(
      JSON.stringify({ personal: "very_casual", work: "very_casual", email: "excited" })
    ),
    { ...DEFAULT_TONE_STYLES, personal: "very_casual", email: "excited" }
  );
});

test("app rule custom style appends onto full default cleanup prompt and overrides global custom prompt", async (t) => {
  const { prompts, settings } = await loadModules(t);
  const base = prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en");

  // Even when the user has a global custom cleanup prompt, an explicit app rule wins
  // and keeps the full default cleanup rules intact beneath the custom style suffix.
  settings.useSettingsStore.getState().setCustomPrompt("cleanup", "Global custom prompt.");

  const customRulePrompt = prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en", {
    appCategory: "other",
    customStyle: "Format as concise markdown bullet points.",
    fromAppRule: true,
  });
  assert.ok(customRulePrompt.startsWith(base), "custom style layers on top of default cleanup");
  assert.match(customRulePrompt, /Apply this style: Format as concise markdown bullet points\./);
  assert.match(customRulePrompt, /Every other cleanup rule still applies\./);
  assert.doesNotMatch(customRulePrompt, /Global custom prompt\./);

  const presetRulePrompt = prompts.getCleanupSystemPrompt(null, ["OpenWhispr"], "en", "en", {
    appCategory: "work",
    tone: "excited",
    fromAppRule: true,
  });
  assert.ok(presetRulePrompt.startsWith(base));
  assert.match(presetRulePrompt, /Apply this tone: upbeat and enthusiastic\./);
});

test("Cloud cleanup composes default cleanup + custom style for app rules", async (t) => {
  const { window, openwhispr, settings } = await loadModules(t);
  const requests = [];
  window.electronAPI.cloudReason = async (_text, options) => {
    requests.push(options);
    return { success: true, text: "ok" };
  };
  const ctx = {
    getCustomDictionary: () => [],
    getPreferredLanguage: () => "en",
    getUiLanguage: () => "en",
  };
  settings.useSettingsStore.getState().setCustomPrompt("cleanup", "Global custom prompt.");

  await openwhispr.call({
    text: "hey",
    model: "",
    agentName: null,
    config: {
      inferenceScope: "dictationCleanup",
      toneStyle: {
        appCategory: "other",
        customStyle: "Write concise technical prose.",
        fromAppRule: true,
      },
    },
    ctx,
  });

  assert.equal("tone" in requests[0], false);
  assert.equal("appCategory" in requests[0], false);
  assert.ok(requests[0].customPrompt.includes("Write concise technical prose."));
  assert.ok(
    requests[0].customPrompt.length > 200,
    "sends full default cleanup prompt + style suffix, not bare 1-sentence instruction"
  );
  assert.doesNotMatch(requests[0].customPrompt, /Global custom prompt\./);

  await openwhispr.call({
    text: "hey",
    model: "",
    agentName: null,
    config: {
      inferenceScope: "dictationCleanup",
      toneStyle: {
        appCategory: "work",
        tone: "casual",
        fromAppRule: true,
      },
    },
    ctx,
  });

  assert.equal(requests[1].customPrompt, undefined);
  assert.equal(requests[1].tone, "casual");
  assert.equal(requests[1].appCategory, "work");
});

test("normalizeSiteHost and normalizeAppRules sanitize persisted rules", async (t) => {
  const { toneStyle } = await loadModules(t);
  const { normalizeSiteHost } = await import("../../src/utils/siteHost.js");
  const { normalizeAppRules, resolveDictationToneStyle, appRuleSttLanguages, DEFAULT_TONE_STYLES } =
    toneStyle;

  assert.equal(normalizeSiteHost("https://www.GitHub.com/OpenWhispr/openwhispr"), "github.com");
  assert.equal(normalizeSiteHost("not a host"), "");

  const rules = normalizeAppRules(
    JSON.stringify([
      {
        id: "r1",
        enabled: true,
        name: "GitHub",
        match: { kind: "site", urlHost: "https://www.github.com/pulls" },
        style: { mode: "custom", instruction: "Use markdown bullets." },
        overrides: { language: "en", autoPaste: false },
      },
      {
        id: "r2",
        enabled: true,
        name: "Terminal",
        match: { kind: "app", appId: "com.apple.Terminal", appName: "Terminal" },
        style: { mode: "raw" },
      },
      { id: "bad", match: { kind: "site", urlHost: "invalid" } },
    ])
  );

  assert.equal(rules.length, 2);
  assert.equal(rules[0].match.urlHost, "github.com");
  assert.deepEqual(resolveDictationToneStyle(DEFAULT_TONE_STYLES, "other", rules[0]), {
    appCategory: "other",
    customStyle: "Use markdown bullets.",
    fromAppRule: true,
  });
  assert.equal(resolveDictationToneStyle(DEFAULT_TONE_STYLES, "other", rules[1]), null);
  // Explicit app rule still resolves when category tones (toneStyleEnabled) are off.
  assert.deepEqual(resolveDictationToneStyle(DEFAULT_TONE_STYLES, "other", rules[0], false), {
    appCategory: "other",
    customStyle: "Use markdown bullets.",
    fromAppRule: true,
  });
  assert.equal(resolveDictationToneStyle(DEFAULT_TONE_STYLES, "other", null, false), null);
  // Punycode and Unicode IDNs normalize cleanly.
  assert.equal(normalizeSiteHost("https://example.xn--p1ai/path"), "example.xn--p1ai");
  assert.equal(normalizeSiteHost("https://münchen.de/docs"), "xn--mnchen-3ya.de");
  assert.deepEqual(appRuleSttLanguages(rules, false, "de"), ["en"]);
  assert.deepEqual(appRuleSttLanguages([{ ...rules[0], enabled: false }], false, "de"), []);
  const translateOffRule = {
    ...rules[1],
    overrides: { translationTarget: "off" },
  };
  assert.deepEqual(appRuleSttLanguages([translateOffRule], false, "de"), []);
  assert.deepEqual(appRuleSttLanguages([translateOffRule], true, "de"), ["de"]);
});

test("resolveCloudCleanupTonePayload omits toneFields for non-app-rule tone when global custom prompt exists", async (t) => {
  const { prompts } = await loadModules(t);
  const res = prompts.resolveCloudCleanupTonePayload(
    { appCategory: "work", tone: "formal" },
    "My global custom prompt",
    "en"
  );
  assert.equal(res.customPrompt, "My global custom prompt");
  assert.deepEqual(res.toneFields, {});
});

test("hasEffectiveCustomCleanupPrompt handles custom style vs app-rule preset vs global custom prompt", async (t) => {
  const { prompts } = await loadModules(t);
  assert.equal(
    prompts.hasEffectiveCustomCleanupPrompt(
      { toneStyle: { appCategory: "other", customStyle: "Use bullets.", fromAppRule: true } },
      undefined
    ),
    true
  );
  assert.equal(
    prompts.hasEffectiveCustomCleanupPrompt(
      { toneStyle: { appCategory: "work", tone: "casual", fromAppRule: true } },
      "Global custom prompt"
    ),
    false
  );
  assert.equal(
    prompts.hasEffectiveCustomCleanupPrompt(
      { toneStyle: { appCategory: "work", tone: "casual" } },
      "Global custom prompt"
    ),
    true
  );
  // Explicit empty cleanupPrompt selects the shipped default prompt, not the global custom prompt.
  assert.equal(
    prompts.hasEffectiveCustomCleanupPrompt(
      { cleanupPrompt: "", toneStyle: { appCategory: "work", tone: "casual" } },
      "Global custom prompt"
    ),
    false
  );
});
