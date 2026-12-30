// Import URLs for non-English dictionaries so they can be loaded and released as data.
import enTranslation from "./en/translation.json";

import arTranslationUrl from "./ar/translation.json?url";
import deTranslationUrl from "./de/translation.json?url";
import esTranslationUrl from "./es/translation.json?url";
import frTranslationUrl from "./fr/translation.json?url";
import itTranslationUrl from "./it/translation.json?url";
import jaTranslationUrl from "./ja/translation.json?url";
import ptTranslationUrl from "./pt/translation.json?url";
import ruTranslationUrl from "./ru/translation.json?url";
import ukTranslationUrl from "./uk/translation.json?url";
import zhCNTranslationUrl from "./zh-CN/translation.json?url";
import zhTWTranslationUrl from "./zh-TW/translation.json?url";

export const EN_TRANSLATION = enTranslation;

export const TRANSLATION_ASSET_URLS = {
  ar: arTranslationUrl,
  de: deTranslationUrl,
  es: esTranslationUrl,
  fr: frTranslationUrl,
  it: itTranslationUrl,
  ja: jaTranslationUrl,
  pt: ptTranslationUrl,
  ru: ruTranslationUrl,
  uk: ukTranslationUrl,
  "zh-CN": zhCNTranslationUrl,
  "zh-TW": zhTWTranslationUrl,
} as const;
