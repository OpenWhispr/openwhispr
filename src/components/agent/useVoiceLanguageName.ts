import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { getLanguageLabel } from "../../utils/languageSupport";
import type { VoiceCallLanguage } from "../../services/voice/types";

/** Names a call language in the app's language, or in `locale` when given. */
export function useLanguageName(locale?: string) {
  const { t, i18n } = useTranslation();
  const lng = locale ?? i18n.language;
  return useMemo(() => {
    let names: Intl.DisplayNames | null = null;
    try {
      names = new Intl.DisplayNames([lng], { type: "language" });
    } catch {
      names = null;
    }
    return (language: VoiceCallLanguage) =>
      language === "auto"
        ? t("agentWindow.call.settings.autoDetect", { lng })
        : (names?.of(language) ?? getLanguageLabel(language));
  }, [lng, t]);
}
