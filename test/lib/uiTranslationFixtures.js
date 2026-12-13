const path = require("node:path");

function registerUiTranslationBundles(i18n, locales) {
  for (const locale of locales) {
    if (i18n.hasResourceBundle(locale, "translation")) continue;
    const bundle = require(
      path.join(__dirname, "..", "..", "src", "locales", locale, "translation.json")
    );
    i18n.addResourceBundle(locale, "translation", bundle, true, true);
  }
  return i18n;
}

module.exports = { registerUiTranslationBundles };
