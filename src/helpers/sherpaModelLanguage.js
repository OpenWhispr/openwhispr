/**
 * Cohere starts in one fixed language. Other Sherpa decoders detect the language themselves.
 * @param {{ modelType?: string, supportedLanguages?: readonly string[] } | null | undefined} model
 * @param {string | null | undefined} language
 * @returns {string | null}
 */
export function resolveSherpaModelLanguage(model, language) {
  if (model?.modelType !== "cohere-transcribe") return null;
  const base =
    typeof language === "string"
      ? language.trim().replace(/_/g, "-").split("-")[0].toLowerCase()
      : "";
  const supported = model.supportedLanguages ?? [];
  if (supported.includes(base)) return base;
  return supported.length === 0 || supported.includes("en") ? "en" : supported[0];
}
