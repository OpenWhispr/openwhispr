import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { PROMPTS_BY_LOCALE } from "./locales/prompts";
import { EN_TRANSLATION } from "./locales/translations";
import {
  SUPPORTED_UI_LANGUAGES,
  normalizeUiLanguage,
  type UiLanguage,
} from "./locales/uiLanguages";

export { SUPPORTED_UI_LANGUAGES, normalizeUiLanguage, type UiLanguage };

const resources = SUPPORTED_UI_LANGUAGES.reduce<Record<string, Record<string, unknown>>>(
  (acc, locale) => {
    acc[locale] = {
      prompts: PROMPTS_BY_LOCALE[locale],
      ...(locale === "en" ? { translation: EN_TRANSLATION } : {}),
    };
    return acc;
  },
  {}
);

void i18n.use(initReactI18next).init({
  resources,
  lng: "en",
  fallbackLng: "en",
  ns: ["translation", "prompts"],
  defaultNS: "translation",
  interpolation: {
    escapeValue: false,
  },
  returnEmptyString: true,
  returnNull: false,
});

export default i18n;
