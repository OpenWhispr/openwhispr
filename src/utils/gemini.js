export const GEMINI_TRANSCRIPTION_MODES = /** @type {const} */ (["verbatim", "smart"]);

/** @typedef {(typeof GEMINI_TRANSCRIPTION_MODES)[number]} GeminiTranscriptionMode */

/**
 * @param {unknown} mode
 * @returns {GeminiTranscriptionMode}
 */
export function resolveGeminiTranscriptionMode(mode) {
  return mode === "smart" ? "smart" : "verbatim";
}
