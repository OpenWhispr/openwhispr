import i18n, { normalizeUiLanguage, SUPPORTED_UI_LANGUAGES, type UiLanguage } from "../i18n";
import logger from "../utils/logger";
import { EN_TRANSLATION, TRANSLATION_ASSET_URLS } from "./translations";

type TranslationBundle = Record<string, unknown>;

const pendingReads = new Map<UiLanguage, Promise<TranslationBundle>>();
let selection: { locale: UiLanguage; bundle?: TranslationBundle } | undefined;
let latestSwitch = 0;

async function readBundle(locale: UiLanguage): Promise<TranslationBundle> {
  if (locale === "en") return EN_TRANSLATION;
  const installed = i18n.getResourceBundle(locale, "translation");
  if (installed) return installed;
  if (selection?.locale === locale && selection.bundle) return selection.bundle;
  const pending = pendingReads.get(locale);
  if (pending) return pending;

  const read = (async () => {
    const response = await fetch(TRANSLATION_ASSET_URLS[locale]);
    if (!response.ok) throw new Error(`UI translation for ${locale}: HTTP ${response.status}`);
    const bundle: unknown = await response.json();
    if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
      throw new Error(`Invalid UI translation for ${locale}`);
    }
    return bundle as TranslationBundle;
  })();
  pendingReads.set(locale, read);
  try {
    return await read;
  } finally {
    pendingReads.delete(locale);
  }
}

export async function applyUiLanguage(language: string, retry = false): Promise<boolean> {
  const locale = normalizeUiLanguage(language);
  const request = ++latestSwitch;
  if (i18n.language === locale && i18n.hasResourceBundle(locale, "translation")) return true;

  const bundle = await readBundle(locale).catch((error) => {
    if (retry && request === latestSwitch) return readBundle(locale);
    throw error;
  });
  if (request !== latestSwitch) return false;

  if (!i18n.hasResourceBundle(locale, "translation")) {
    i18n.addResourceBundle(locale, "translation", bundle);
  }
  // No i18next backend: the dictionary is installed, so this switch is synchronous.
  void i18n.changeLanguage(locale);
  for (const other of SUPPORTED_UI_LANGUAGES) {
    if (other !== "en" && other !== locale && i18n.hasResourceBundle(other, "translation")) {
      i18n.removeResourceBundle(other, "translation");
    }
  }
  // i18next removes the namespace from its list even though English still has it.
  const namespaces = i18n.options.ns as string[];
  if (!namespaces.includes("translation")) namespaces.push("translation");
  return true;
}

export async function selectUiLanguage(language: string): Promise<void> {
  const choice: NonNullable<typeof selection> = { locale: normalizeUiLanguage(language) };
  selection = choice;
  try {
    choice.bundle = await readBundle(choice.locale);
    if (selection !== choice) return;

    const save = window.electronAPI?.setUiLanguage;
    if (save) {
      // The confirmed broadcast switches this window too; no preview to undo if saving fails.
      if (!(await save(choice.locale)).success) throw new Error("Could not save UI language");
    } else if (await applyUiLanguage(choice.locale)) {
      localStorage.setItem("uiLanguage", choice.locale);
    }
  } catch (error) {
    logger.warn("Could not change UI language", { language: choice.locale, error }, "settings");
  } finally {
    if (selection === choice) selection = undefined;
  }
}

export async function initializeUiLanguage(): Promise<void> {
  const api = window.electronAPI;
  let switching: Promise<unknown> | undefined;
  const load = (language: string) =>
    applyUiLanguage(language, true).catch((error) => {
      logger.warn("Could not load UI language", { language, error }, "settings");
    });
  api?.onSettingUpdated?.(({ key, value }) => {
    if (key !== "uiLanguage" || typeof value !== "string") return;
    localStorage.setItem("uiLanguage", value);
    switching = load(value);
  });

  const saved = await api?.getUiLanguage?.().catch(() => "");
  switching ??= load(
    saved ||
      localStorage.getItem("uiLanguage") ||
      navigator.language ||
      navigator.languages?.[0] ||
      "en"
  );
  // An incoming commit can supersede the preference read or dictionary load before first paint.
  let pending;
  do {
    pending = switching;
    await pending;
  } while (pending !== switching);
}
