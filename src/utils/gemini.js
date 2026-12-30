export const GEMINI_TRANSCRIPTION_MODES = /** @type {const} */ (["verbatim", "smart"]);

/** @typedef {(typeof GEMINI_TRANSCRIPTION_MODES)[number]} GeminiTranscriptionMode */

/**
 * @param {unknown} mode
 * @returns {GeminiTranscriptionMode}
 */
export function resolveGeminiTranscriptionMode(mode) {
  return mode === "smart" ? "smart" : "verbatim";
}

/**
 * Resolves the effective Gemini mode for a dictation request, downgrading to
 * verbatim for assistant/translation commands, disallowed LLM policies, or when
 * the app's own custom prompt / Tone & Style cleanup pass will run instead.
 * @param {{ geminiTranscriptionMode?: unknown, useCleanupModel?: boolean, customPrompts?: { cleanup?: string }, toneStyleEnabled?: boolean } | null | undefined} settings
 * @param {{ voiceAgentRequested?: boolean, translationRequested?: boolean, providerLlmAllowed?: boolean, cleanupReachable?: boolean, hasAppRuleStyle?: boolean }} [options]
 * @returns {GeminiTranscriptionMode}
 */
export function resolveEffectiveGeminiMode(
  settings,
  {
    voiceAgentRequested = false,
    translationRequested = false,
    providerLlmAllowed = true,
    cleanupReachable = false,
    hasAppRuleStyle = false,
  } = {}
) {
  if (voiceAgentRequested || translationRequested || !providerLlmAllowed) {
    return "verbatim";
  }
  if (resolveGeminiTranscriptionMode(settings?.geminiTranscriptionMode) !== "smart") {
    return "verbatim";
  }
  const usesOwnCleanup =
    Boolean(settings?.useCleanupModel) &&
    Boolean(cleanupReachable) &&
    (Boolean(settings?.customPrompts?.cleanup) ||
      Boolean(settings?.toneStyleEnabled) ||
      Boolean(hasAppRuleStyle));
  return usesOwnCleanup ? "verbatim" : "smart";
}
