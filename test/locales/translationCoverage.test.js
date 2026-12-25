const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { bundledRegistryData: modelRegistry } = require("../../src/models/registryData.js");

const SRC = path.join(__dirname, "../../src");
const LOCALES = path.join(SRC, "locales");
const NAMESPACES = ["translation", "prompts"];
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const T_CALL = /\bt\(\s*(['"`])([A-Za-z0-9_.-]+)\1/g;
// messageKey values are passed to t() as a variable, so the T_CALL scan
// cannot see them and a typo would render as the raw key string.
const MESSAGE_KEY = /\bmessageKey\s*[:=]\s*(['"`])([A-Za-z0-9_.-]+)\1/g;
const INTERPOLATION = /\{\{\s*([\w.]+)/g;
const ARABIC_PLURAL_CATEGORIES = ["zero", "one", "two", "few", "many", "other"];
const ARABIC_PLURAL_BASES = [
  "settingsPage.workspace.members.description",
  "settingsPage.workspace.teamspaces.adminCount",
  "settingsPage.workspace.teamspaces.form.createdInviteFailed",
  "settingsPage.workspace.teams.form.createdInvitedMany",
  "settingsPage.workspace.teams.form.createdCounts",
  "settingsPage.workspace.teamspaces.picker.teamPeople",
  "settingsPage.workspace.teamspaces.picker.teamChip",
  "settingsPage.workspace.teamspaces.picker.teamHasAccess",
  "settingsPage.workspace.teamspaces.addPeople.addingTitle",
  "settingsPage.workspace.teamspaces.addPeople.failedTitle",
  "settingsPage.workspace.teamspaces.addPeople.done",
  "settingsPage.workspace.people.invitations.pending",
  "settingsPage.workspace.people.selection.count",
  "settingsPage.workspace.people.invitations.resentMany",
  "settingsPage.workspace.people.invitations.resentPartial",
  "settingsPage.workspace.people.invitations.resendFailedSome",
  "settingsPage.workspace.people.invitations.resendFailedAll",
  "workspaces.cancelInvitations.title",
  "workspaces.cancelInvitations.done",
  "workspaces.cancelInvitations.partial",
  "workspaces.removeMembers.failedTitle",
  "settingsPage.billing.addSeats.confirm",
  "settingsPage.billing.personal.badges.trial",
  "settingsPage.billing.workspace.badges.trial",
  "settingsPage.billing.workspacePlan.memberCount",
  "settingsPage.privacy.retentionDays",
  "settingsPage.privacy.audioStorageHistoryFiles",
  "settingsPage.privacy.hoursAgo",
  "settingsPage.privacy.minutesAgo",
  "settingsPage.enterpriseCheckout.seatsHint",
  "workspaces.join.memberCount",
  "workspaces.invite.submit",
  "workspaces.invite.sentTitle",
  "workspaces.invite.sentMany",
  "workspaces.invite.noEmail",
  "workspaces.invite.someFailed",
  "workspaces.invite.seatsLeft",
  "workspaces.invite.seatsLeftAskOwner",
  "workspaces.invite.ceilingLeft",
  "workspaces.invite.skippedMany",
  "workspaces.invite.skippedNotAdded",
  "workspaces.invite.removeLast",
  "workspaces.invite.createdTitle",
  "workspaces.invite.rateLimitedLeft",
  "workspaces.invite.seatCostMany",
  "workspaces.invite.seatCostManyUnpriced",
  "notes.spaces.noteCount",
  "notes.spaces.invitedTo",
  "notes.folders.subfolderCount",
  "notes.addToFolder.addCount",
  "notes.overview.meta.folders",
  "notes.overview.meta.members",
  "dictionary.wordsReady",
  "dictionary.dragonImport.found",
  "dictionary.dragonImport.confirm",
  "dictionary.dragonImport.done",
  "dictionary.shared.memberCount",
  "dictionary.shared.deleteManyTitle",
  "dictionary.shared.deletedManyForEveryone",
  "dictionary.shared.selection.count",
  "dictionary.shared.share.titleMany",
  "dictionary.shared.share.partial",
  "dictionary.shared.deletedPersonalMany",
  "dictionary.shared.locked.paused",
  "dictionary.shared.locked.pausedMember",
  "dictionary.shared.skipped",
  "dictionary.shared.locked.wordCount",
  "dictionary.shared.arrival.title",
  "insights.days",
  "insights.longestStreak",
  "insights.dayTooltip",
  "insights.claimDescription",
  "insights.enableDescription",
  "skills.pane.seeMore",
  "skills.toasts.uploaded",
  "skills.upload.fileCount",
  "skills.upload.submitCount",
  "notes.speaker.turnCount",
  "notes.speaker.scopeAllTurns",
  "dictionary.snippets.variablesCount",
  "agentMode.confirmation.deleteNotesBatchPrompt",
  "agentMode.confirmation.deleteNotesBatchAllSharedPrompt",
  "agentMode.confirmation.deleteNotesBatchSomeSharedPrompt",
  "agentMode.confirmation.deleteNotesBatchConfirm",
  "agentMode.confirmation.folderTargetSubfolders",
  "agentMode.confirmation.folderTargetSubfoldersTeam",
  "agentMode.confirmation.deleteFolderAndNotesPrompt",
  "agentMode.confirmation.deleteFolderMoveNotesPrompt",
  "agentMode.confirmation.deleteFolderUnfileNotesPrompt",
  "agentMode.confirmation.deleteFolderWithNotesConfirm",
];
const ARABIC_NUMBER_NEUTRAL_TEMPLATES = {
  "workspaces.invite.seatUsage": "المقاعد المستخدمة: {{used}} من أصل {{seats}}",
  "notes.upload.partialWarningCount":
    "عدد الأجزاء الصوتية التي تعذر تفريغها: {{failed}} من أصل {{total}}.",
  "emailVerification.resendIn": "إعادة الإرسال بعد {{seconds}} ث",
  "insights.wpmCoverage": "استنادًا إلى نسبة {{count}}% من الكلمات المقاسة",
  "dictionary.promptLimitNotice":
    "عدد أحرف قاموسك: {{chars}}. لا تقرأ نماذج Groq وWhisper سوى بضع مئات من الأحرف الأخيرة منه، لذا تعمل القوائم الأقصر بشكل أفضل معها. أما النماذج الأخرى فتحصل على القائمة كاملة.",
  "finishSetup.progressCount": "{{done}} من أصل {{total}}",
};

const languages = fs
  .readdirSync(LOCALES)
  .filter((entry) => fs.statSync(path.join(LOCALES, entry)).isDirectory());

const load = (lang, namespace) =>
  JSON.parse(fs.readFileSync(path.join(LOCALES, lang, `${namespace}.json`), "utf8"));

function flatten(value, prefix = "", out = new Map()) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, out);
    }
  } else {
    out.set(prefix, value);
  }
  return out;
}

function sourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "locales" && entry.name !== "dist") sourceFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const stripPlural = (key) => key.replace(PLURAL_SUFFIX, "");

function registryDescriptionKeys(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) registryDescriptionKeys(child, out);
  } else if (node && typeof node === "object") {
    // Retired models never reach a picker (registryData strips them), so their
    // descriptions never render.
    if (node.retired) return out;
    if (typeof node.descriptionKey === "string") out.push(node.descriptionKey);
    for (const child of Object.values(node)) registryDescriptionKeys(child, out);
  }
  return out;
}

test("packaged UI dictionaries contain only string leaves", () => {
  for (const language of languages) {
    for (const [key, value] of flatten(load(language, "translation"))) {
      assert.equal(typeof value, "string", `${language}: ${key}`);
    }
  }
});

test("every t() key referenced in source resolves in en", () => {
  const keys = new Set();
  for (const namespace of NAMESPACES) {
    for (const key of flatten(load("en", namespace)).keys()) keys.add(key);
  }
  // i18next also resolves a plural base and a parent path returned as an object.
  const bases = new Set([...keys].map(stripPlural));
  const parents = new Set();
  for (const key of keys) {
    const parts = key.split(".");
    for (let i = 1; i < parts.length; i += 1) parents.add(parts.slice(0, i).join("."));
  }

  const broken = [];
  for (const file of sourceFiles(SRC)) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(T_CALL)) {
      const key = match[2];
      if (!key.includes(".")) continue;
      if (keys.has(key) || bases.has(key) || parents.has(key)) continue;
      broken.push(
        `${path.relative(SRC, file)}:${source.slice(0, match.index).split("\n").length} → ${key}`
      );
    }
  }

  assert.deepEqual(broken, [], `Missing en translations:\n${broken.join("\n")}`);
});

// Model descriptions are data-driven (t(descriptionKey, { defaultValue })), so
// the source scan above can't see them and a missing key silently falls back
// to English. Other locales are covered by the en-parity test below.
test("every model registry descriptionKey resolves in en", () => {
  const en = flatten(load("en", "translation"));
  const keys = registryDescriptionKeys(modelRegistry);
  assert.ok(keys.length > 0, "no descriptionKey found in the model registry");

  const broken = keys.filter((key) => typeof en.get(key) !== "string" || en.get(key) === "");
  assert.deepEqual(broken, [], `Registry descriptionKeys missing in en:\n${broken.join("\n")}`);
});

test("every en key is present in every other language", () => {
  for (const namespace of NAMESPACES) {
    const en = flatten(load("en", namespace));
    for (const lang of languages) {
      if (lang === "en") continue;
      const translated = flatten(load(lang, namespace));
      // Plural categories are language specific (ru adds _few/_many, zh only has
      // _other), so a matching plural base counts as covered.
      const bases = new Set([...translated.keys()].map(stripPlural));
      const gaps = [...en.keys()].filter(
        (key) => !translated.has(key) && !bases.has(stripPlural(key))
      );
      assert.deepEqual(gaps, [], `${lang}/${namespace} is missing:\n${gaps.join("\n")}`);
    }
  }
});

// Compares names, not repeat counts — word order can make a translation reference the same
// variable a different number of times.
const variables = (value) =>
  typeof value === "string"
    ? [...new Set([...value.matchAll(INTERPOLATION)].map((m) => m[1]))].sort()
    : [];

// A plural form may use any variable from any of en's forms of the same message, since a
// language's `one` can cover more than 1 (Russian 21, 31, …) where en's `one` drops the number;
// it may also leave one out (Arabic's `two` spells the number). Every other key matches en
// exactly.
function interpolationMismatches(en, translated) {
  const pluralVariables = new Map();
  for (const [key, value] of en) {
    if (!PLURAL_SUFFIX.test(key)) continue;
    const base = stripPlural(key);
    const names = pluralVariables.get(base) ?? new Set();
    for (const name of variables(value)) names.add(name);
    pluralVariables.set(base, names);
  }

  const mismatches = [];
  for (const [key, value] of translated) {
    const allowed = PLURAL_SUFFIX.test(key) ? pluralVariables.get(stripPlural(key)) : undefined;
    if (allowed) {
      const unknown = variables(value).filter((name) => !allowed.has(name));
      if (unknown.length > 0) mismatches.push(`${key} uses {{${unknown.join("}}, {{")}}}`);
    } else if (en.has(key) && variables(value).join() !== variables(en.get(key)).join()) {
      mismatches.push(`${key} has different {{variables}} than en`);
    }
  }
  return mismatches;
}

test("interpolation variables match en in every language", () => {
  for (const namespace of NAMESPACES) {
    const en = flatten(load("en", namespace));
    for (const lang of languages) {
      if (lang === "en") continue;
      assert.deepEqual(
        interpolationMismatches(en, flatten(load(lang, namespace))),
        [],
        `${lang}/${namespace}`
      );
    }
  }
});

test("a plural form may use a variable from another of en's forms, but not a new one", () => {
  const en = new Map([
    ["invite.submit_one", "Send invite"],
    ["invite.submit_other", "Send {{count}} invites"],
    ["invite.title", "Invite {{name}}"],
  ]);

  assert.deepEqual(
    interpolationMismatches(
      en,
      new Map([
        ["invite.submit_one", "Отправить {{count}} приглашение"],
        ["invite.submit_two", "إرسال دعوتين"],
        ["invite.title", "Пригласить {{name}}"],
      ])
    ),
    []
  );
  assert.deepEqual(
    interpolationMismatches(
      en,
      new Map([
        ["invite.submit_one", "Отправить {{total}} приглашение"],
        ["invite.title", "Пригласить"],
      ])
    ),
    ["invite.submit_one uses {{total}}", "invite.title has different {{variables}} than en"]
  );
});

test("every messageKey literal resolves in en", () => {
  const keys = new Set();
  for (const namespace of NAMESPACES) {
    for (const key of flatten(load("en", namespace)).keys()) keys.add(key);
  }

  const missing = [];
  for (const file of sourceFiles(SRC)) {
    const source = fs.readFileSync(file, "utf8");
    for (const [, , key] of source.matchAll(MESSAGE_KEY)) {
      if (!keys.has(stripPlural(key))) missing.push(`${key} (${path.relative(SRC, file)})`);
    }
  }

  assert.deepEqual(missing, [], `unresolved messageKey values:\n${missing.join("\n")}`);
});

test("Arabic defines every CLDR plural category for each counted message", () => {
  const ar = flatten(load("ar", "translation"));
  for (const base of ARABIC_PLURAL_BASES) {
    for (const category of ARABIC_PLURAL_CATEGORIES) {
      assert.equal(
        typeof ar.get(`${base}_${category}`),
        "string",
        `ar/translation is missing ${base}_${category}`
      );
    }
  }
});

// CLDR gives es, fr, it and pt a "many" form (1,000,000 and up) and ru "few"
// and "many"; without them i18next returns the raw key. Checked for the
// Dictionary page's strings, which all count words or members.
test("the dictionary's counted strings define every plural form they need", () => {
  const needed = {
    es: ["many"],
    fr: ["many"],
    it: ["many"],
    pt: ["many"],
    ru: ["few", "many"],
    uk: new Intl.PluralRules("uk").resolvedOptions().pluralCategories,
  };
  const bases = [...flatten(load("en", "translation")).keys()]
    .filter((key) => key.startsWith("dictionary.") && key.endsWith("_other"))
    .map(stripPlural);
  assert.ok(bases.length > 0);
  for (const [lang, categories] of Object.entries(needed)) {
    const translated = flatten(load(lang, "translation"));
    const missing = bases.flatMap((base) =>
      categories
        .map((category) => `${base}_${category}`)
        .filter((key) => typeof translated.get(key) !== "string")
    );
    assert.deepEqual(missing, [], `${lang}/translation is missing:\n${missing.join("\n")}`);
  }
});

test("Ukrainian counts resolve locally for every translated CLDR category", async () => {
  const i18next = require("i18next");
  const instance = i18next.createInstance();
  await instance.init({
    lng: "uk",
    fallbackLng: "en",
    resources: {
      uk: { translation: load("uk", "translation") },
      en: { translation: load("en", "translation") },
    },
    interpolation: { escapeValue: false },
  });

  const en = flatten(load("en", "translation"));
  const uk = flatten(load("uk", "translation"));
  const bases = [
    ...new Set([...en.keys()].filter((key) => PLURAL_SUFFIX.test(key)).map(stripPlural)),
  ];
  const rules = new Intl.PluralRules("uk");
  const categories = rules.resolvedOptions().pluralCategories;
  assert.ok(bases.length > 0);

  for (const base of bases) {
    const replacements = {};
    for (const category of categories) {
      const key = `${base}_${category}`;
      const value = uk.get(key);
      assert.equal(typeof value, "string", `Missing uk plural: ${key}`);
      assert.ok(value.trim(), `Empty uk plural: ${key}`);
      assert.ok(variables(value).includes("count"), `Missing count: ${key}`);
      for (const name of variables(value)) {
        if (name !== "count") replacements[name] = `[${name}]`;
      }
    }
    for (const count of [0, 1, 2, 3, 4, 5, 11, 12, 14, 21, 24, 25, 100, 101, 1.5]) {
      const details = instance.t(base, { ...replacements, count, returnDetails: true });
      assert.equal(details.usedLng, "uk", `${base} count=${count}`);
      assert.equal(details.exactUsedKey, `${base}_${rules.select(count)}`);
      assert.ok(!details.res.includes("{{"), `Unresolved variable: ${base} count=${count}`);
    }
  }
  assert.equal(instance.t("dictionary.shared.locked.wordCount", { count: 21 }), "21 слово");
  assert.equal(instance.t("dictionary.shared.locked.wordCount", { count: 24 }), "24 слова");
  assert.equal(instance.t("dictionary.shared.locked.wordCount", { count: 11 }), "11 слів");
  assert.equal(instance.t("settingsPage.workspace.people.teamsCount", { count: 21 }), "21 команда");
  assert.equal(instance.t("settingsPage.workspace.people.teamsCount", { count: 24 }), "24 команди");
  assert.equal(instance.t("settingsPage.workspace.people.teamsCount", { count: 11 }), "11 команд");
});

test("billing summaries and seat purchases have localized copy, variables and plural forms", () => {
  const billingPrefix = "settingsPage.billing.";
  const en = flatten(load("en", "translation"));
  const addSeatsKeys = [...en.keys()]
    .filter((key) => key.startsWith(billingPrefix + "addSeats.") && !PLURAL_SUFFIX.test(key))
    .map((key) => key.slice(billingPrefix.length));
  const ordinaryKeys = [
    ...addSeatsKeys,
    "personal.actions.cancelTrial",
    "personal.actions.cancelBusiness",
    "personal.actions.keepPlan",
    "personal.badges.stripeTrial",
    "personal.price.trialStarts",
    "personal.price.trialYearlyStarts",
    "personal.banners.endingDated.title",
    "personal.banners.endingDated.body",
    "personal.banners.ending.title",
    "personal.banners.ending.body",
    "personal.banners.paymentFailedRetry.title",
    "personal.banners.paymentFailedRetry.body",
    "personal.banners.coveredStripeTrial.title",
    "personal.banners.coveredStripeTrial.body",
    "personal.banners.coveredStripeTrialUnnamed.title",
    "personal.banners.coveredStripeTrialUnnamed.body",
    "personal.details.firstInvoice",
    "personal.details.ends",
    "personal.details.ended",
    ...["personal", "workspace"].flatMap((view) =>
      ["nextInvoice", "nextRetry", "amountDue", "billingContact"].map(
        (key) => `${view}.details.${key}`
      )
    ),
    "workspace.interval.monthly",
    "workspace.interval.annual",
    "workspace.planLine.seatPrice",
    "workspace.planLine.customPricing",
  ];
  const confirm = billingPrefix + "addSeats.confirm";
  assert.ok(addSeatsKeys.includes("addSeats.proration"));
  for (const lang of languages) {
    const translated = flatten(load(lang, "translation"));
    const keys = ordinaryKeys.map((key) => billingPrefix + key);
    for (const category of new Intl.PluralRules(lang).resolvedOptions().pluralCategories) {
      const key = `${confirm}_${category}`;
      keys.push(key);
      assert.deepEqual(variables(translated.get(key)), ["count"], `${lang}/translation ${key}`);
    }
    for (const key of keys) {
      assert.ok(translated.get(key)?.trim(), `${lang}/translation is missing ${key}`);
    }
    assert.deepEqual(
      interpolationMismatches(en, new Map(keys.map((key) => [key, translated.get(key)]))),
      [],
      `${lang}/translation`
    );
  }
});

test("Arabic non-count numeric templates remain number-neutral", () => {
  const ar = flatten(load("ar", "translation"));
  for (const [key, template] of Object.entries(ARABIC_NUMBER_NEUTRAL_TEMPLATES)) {
    assert.equal(ar.get(key), template, `${key} reintroduced a fixed Arabic number form`);
  }
});

test("Arabic plural counts resolve the exact CLDR form without English fallback", async () => {
  const i18next = require("i18next");
  const instance = i18next.createInstance();
  await instance.init({
    lng: "ar",
    fallbackLng: "en",
    resources: {
      ar: { translation: load("ar", "translation") },
      en: { translation: load("en", "translation") },
    },
    interpolation: { escapeValue: false },
  });

  const counts = [0, 1, 2, 3, 7, 11, 100, 101];
  const pluralRules = new Intl.PluralRules("ar");
  for (const base of ARABIC_PLURAL_BASES) {
    for (const count of counts) {
      const details = instance.t(base, { count, returnDetails: true });
      const category = pluralRules.select(count);
      assert.equal(details.usedLng, "ar", `${base} count=${count} used ${details.usedLng}`);
      assert.equal(
        details.exactUsedKey,
        `${base}_${category}`,
        `${base} count=${count} did not use the Arabic ${category} form`
      );
    }
  }
});

// Teams used to be called groups. The paywall and the workspaces intro use the
// verb ("group people into teams"), so they sit outside the check.
const OLD_TEAM_NOUN = {
  en: /\bgroups?\b/i,
  es: /grupos?/i,
  fr: /groupes?/i,
  de: /gruppen?/i,
  pt: /grupos?/i,
  it: /grupp[oi]/i,
  ru: /групп/i,
  uk: /груп/i,
  "zh-CN": /群组|组/,
  "zh-TW": /群組/,
  ja: /グループ/,
  ar: /مجموع/,
};
const GROUP_FREE_PREFIXES = ["settingsPage.workspace.", "notes.spaces."];
const GROUP_FREE_KEYS = [
  "notes.structureIntro.teamSpace.description",
  "workspaces.invite.roleDescription.admin",
];
const GROUP_VERB_PREFIXES = ["settingsPage.workspace.teams.paywall"];

test("no workspace copy says group", () => {
  const found = [];
  for (const locale of Object.keys(OLD_TEAM_NOUN)) {
    for (const [key, value] of flatten(load(locale, "translation"))) {
      const inScope =
        GROUP_FREE_KEYS.includes(key) ||
        GROUP_FREE_PREFIXES.some((prefix) => key.startsWith(prefix));
      if (!inScope || GROUP_VERB_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
      if (OLD_TEAM_NOUN[locale].test(String(value))) found.push(`${locale}: ${key}`);
    }
  }
  assert.deepEqual(found, []);
});
