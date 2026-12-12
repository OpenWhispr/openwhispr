const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function loadRuntime(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-ui-language-runtime-" });
  const { applyUiLanguage } = await vite.ssrLoadModule("/locales/uiLanguageRuntime.ts");
  const { default: i18n, SUPPORTED_UI_LANGUAGES } = await vite.ssrLoadModule("/i18n.ts");
  return { applyUiLanguage, i18n, SUPPORTED_UI_LANGUAGES };
}

test("loads dictionaries on demand, falls back to English and rereads an evicted locale", async (t) => {
  const read = t.mock.method(globalThis, "fetch", async (url) => Response.json({ title: url }));
  const { applyUiLanguage, i18n, SUPPORTED_UI_LANGUAGES } = await loadRuntime(t);
  const installed = () =>
    SUPPORTED_UI_LANGUAGES.filter((language) => i18n.hasResourceBundle(language, "translation"));

  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(installed(), ["en"]);
  await applyUiLanguage("de");
  assert.match(i18n.t("title"), /\/locales\/de\/translation\.json/);
  assert.equal(i18n.t("window.voiceRecorderTitle"), "Voice Recorder");
  assert.deepEqual(installed(), ["en", "de"]);

  await applyUiLanguage("fr");
  assert.deepEqual(installed(), ["en", "fr"]);
  await applyUiLanguage("de");
  assert.equal(read.mock.callCount(), 3);
  assert.match(i18n.t("title"), /\/locales\/de\/translation\.json/);
  assert.equal(i18n.t("window.voiceRecorderTitle"), "Voice Recorder");
  await applyUiLanguage("en");
  assert.deepEqual(installed(), ["en"]);
  assert.deepEqual(i18n.options.ns.slice().sort(), ["prompts", "translation"]);
});

test("a slow dictionary cannot overtake a newer switch, and failed reads leave that language working", async (t) => {
  const french = Promise.withResolvers();
  let germanAvailable = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("/fr/")) await french.promise;
    if (url.includes("/de/") && !germanAvailable) return new Response(null, { status: 404 });
    return Response.json({ title: url });
  });
  const { applyUiLanguage, i18n } = await loadRuntime(t);

  const slow = applyUiLanguage("fr");
  await applyUiLanguage("ar");
  french.resolve();
  await slow;
  assert.equal(i18n.language, "ar");
  assert.equal(i18n.hasResourceBundle("fr", "translation"), false);

  await assert.rejects(applyUiLanguage("de"), /HTTP 404/);
  assert.equal(i18n.language, "ar");
  germanAvailable = true;
  await applyUiLanguage("de");
  assert.equal(i18n.language, "de");
});
