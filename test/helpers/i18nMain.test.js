const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  i18nMain,
  normalizeUiLanguage,
  SUPPORTED_UI_LANGUAGES,
} = require("../../src/helpers/i18nMain");

describe("normalizeUiLanguage", () => {
  it("keeps exact supported tags, including underscore zh_CN / zh_TW", () => {
    assert.equal(normalizeUiLanguage("zh-CN"), "zh-CN");
    assert.equal(normalizeUiLanguage("zh_TW"), "zh-TW");
    assert.equal(normalizeUiLanguage("en-US"), "en");
    assert.equal(normalizeUiLanguage("pt-BR"), "pt");
    assert.equal(normalizeUiLanguage("uk"), "uk");
    assert.equal(normalizeUiLanguage("uk-UA"), "uk");
    assert.equal(normalizeUiLanguage("uk_UA"), "uk");
  });

  it("maps Chinese script and region tags onto zh-CN / zh-TW", () => {
    assert.equal(normalizeUiLanguage("zh-Hans"), "zh-CN");
    assert.equal(normalizeUiLanguage("zh-Hans-CN"), "zh-CN");
    assert.equal(normalizeUiLanguage("zh"), "zh-CN");
    assert.equal(normalizeUiLanguage("zh-Hant"), "zh-TW");
    assert.equal(normalizeUiLanguage("zh-Hant-TW"), "zh-TW");
    assert.equal(normalizeUiLanguage("zh_Hant_TW"), "zh-TW");
    assert.equal(normalizeUiLanguage("zh-HK"), "zh-TW");
  });

  it("falls back to English for unknown languages", () => {
    assert.equal(normalizeUiLanguage("ko-KR"), "en");
    assert.equal(normalizeUiLanguage(""), "en");
  });
});

describe("Ukrainian main-process bundle", () => {
  it("registers uk and resolves localized menu, window, hotkey, and prompt strings", () => {
    assert.ok(SUPPORTED_UI_LANGUAGES.includes("uk"));
    assert.equal(i18nMain.t("menu.edit", { lng: "uk" }), "Редагування");
    assert.equal(i18nMain.t("window.unavailable", { lng: "uk" }), "Вікно недоступне");
    assert.equal(
      i18nMain.t("hotkey.errors.registrationFailed", { lng: "uk", hotkey: "F8" }),
      "Не вдалося зареєструвати «F8». Можливо, її використовує інший застосунок."
    );
    assert.match(i18nMain.t("cleanupPrompt", { lng: "uk", ns: "prompts" }), /слова-паразити/);
  });
});
