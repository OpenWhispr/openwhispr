const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function setup(t, save) {
  let receiveCommit;
  const sent = [];
  installBrowserGlobals(t, {
    initialStorage: { uiLanguage: "en" },
    window: {
      electronAPI: {
        getUiLanguage: async () => "en",
        onSettingUpdated: (handler) => (receiveCommit = handler),
        setUiLanguage: async (language) => {
          sent.push(language);
          if (!(await save(language))) return { success: false, language };
          receiveCommit({ key: "uiLanguage", value: language });
          return { success: true, language };
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-ui-language-settings-" });
  const { initializeUiLanguage } = await vite.ssrLoadModule("/locales/uiLanguageRuntime.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await initializeUiLanguage();
  const onLanguage = (target) =>
    new Promise((resolve) => {
      const listener = (language) => {
        if (language !== target) return;
        i18n.off("languageChanged", listener);
        resolve();
      };
      i18n.on("languageChanged", listener);
    });
  return { i18n, select: useSettingsStore.getState().setUiLanguage, onLanguage, sent };
}

test("a superseded choice is never saved", async (t) => {
  const french = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("/fr/")) await french.promise;
    return Response.json({ title: "translated" });
  });
  const { select, sent, onLanguage } = await setup(t, () => true);
  const applied = onLanguage("ar");
  const first = select("fr");
  await select("ar");
  await applied;
  french.resolve();
  await first;

  assert.deepEqual(sent, ["ar"]);
  assert.equal(localStorage.getItem("uiLanguage"), "ar");
});

test("an earlier commit does not cancel a newer choice, and a failed save leaves the UI alone", async (t) => {
  const frenchSaving = Promise.withResolvers();
  const frenchSave = Promise.withResolvers();
  const arabic = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("/ar/")) await arabic.promise;
    return Response.json({ title: "translated" });
  });
  const { i18n, select, sent, onLanguage } = await setup(t, (language) => {
    if (language !== "fr") return language === "ar";
    frenchSaving.resolve();
    return frenchSave.promise;
  });

  const first = select("fr");
  await frenchSaving.promise;
  assert.equal(i18n.language, "en");
  const second = select("ar");
  const frenchApplied = onLanguage("fr");
  frenchSave.resolve(true);
  await frenchApplied;
  await first;
  const arabicApplied = onLanguage("ar");
  arabic.resolve();
  await second;
  await arabicApplied;
  await select("de");

  assert.deepEqual(sent, ["fr", "ar", "de"]);
  assert.equal(i18n.language, "ar");
  assert.equal(localStorage.getItem("uiLanguage"), "ar");
  assert.equal(i18n.hasResourceBundle("de", "translation"), false);
});
