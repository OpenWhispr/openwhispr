const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("i18n still loads under a window stub that lacks localStorage", async (t) => {
  installBrowserGlobals(t, { window: { localStorage: undefined } });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-i18n-import-test-",
  });

  const mod = await vite.ssrLoadModule("/i18n.ts");

  assert.equal(typeof mod.normalizeUiLanguage, "function");
  assert.equal(mod.normalizeUiLanguage("uk"), "uk");
  assert.equal(mod.normalizeUiLanguage("uk-UA"), "uk");
  assert.equal(mod.normalizeUiLanguage("uk_UA"), "uk");
  assert.ok(mod.SUPPORTED_UI_LANGUAGES.includes(mod.default.language));

  const ukrainian = mod.default.getResourceBundle("uk", "prompts");
  const english = mod.default.getResourceBundle("en", "prompts");
  assert.match(ukrainian.cleanupPrompt, /слова-паразити/);
  assert.match(ukrainian.cleanupPrompt, /пунктуацію/);
  assert.match(ukrainian.cleanupPrompt, /технічні терміни/);
  assert.match(ukrainian.cleanupPrompt, /\{\{agentName\}\}/);
  assert.match(ukrainian.translatePrompt, /\{\{targetLanguage\}\}/);
  assert.equal(ukrainian.fullPrompt, english.fullPrompt);
});
