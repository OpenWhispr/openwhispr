// Pure ESM like selfHostedSttHeaders.js: shared across renderer settings/routing
// and main-process Cohere HTTP helpers.
//
// 1.12.6 shipped BYOK Cohere under unprefixed catalog IDs ("transcribe-2.0",
// "transcribe-2.0-nano"), which Cohere's /v2/audio/transcriptions rejects.
// Normalize those legacy IDs to Cohere's API model names everywhere.
export const COHERE_DEFAULT_MODEL = "cohere-transcribe-2.0";

const LEGACY_COHERE_MODELS = Object.freeze({
  "transcribe-2.0": "cohere-transcribe-2.0",
  "transcribe-2.0-nano": "cohere-transcribe-2.0-nano",
});

/**
 * Maps a legacy unprefixed Cohere BYOK picker ID ("transcribe-2.0" / "transcribe-2.0-nano")
 * to Cohere's API model name, leaving every other ID untouched.
 * @param {unknown} model
 * @returns {string}
 */
export function migrateLegacyCohereModelId(model) {
  const trimmed = typeof model === "string" ? model.trim() : "";
  return LEGACY_COHERE_MODELS[trimmed] ?? trimmed;
}

/**
 * Resolves a Cohere BYOK model ID for outbound API requests: trims whitespace,
 * normalizes legacy unprefixed IDs, and falls back to COHERE_DEFAULT_MODEL.
 * @param {unknown} model
 * @returns {string}
 */
export function resolveCohereApiModel(model) {
  const normalized = migrateLegacyCohereModelId(model);
  if (!normalized) return COHERE_DEFAULT_MODEL;
  return normalized.startsWith("transcribe-") ? `cohere-${normalized}` : normalized;
}
