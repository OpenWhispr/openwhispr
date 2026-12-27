const { net } = require("electron");
const debugLogger = require("./debugLogger");
const {
  PROVIDER_ERROR_CODES,
  providerHttpError,
  providerError,
  redactProviderBody,
} = require("./providerHttpErrors");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

// Gemini batch transcription models (gemini-transcribe-1, gemini-3.5-transcribe)
// are served by the Interactions API; Live models only exist on WebSockets.
const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const DEFAULT_BATCH_MODEL = "gemini-3.5-transcribe";

function isGeminiLiveModelId(model) {
  return typeof model === "string" && /-live(?:-\d+)?$/i.test(model.trim());
}

// Gemini documents audio/mp3 and audio/aac instead of the audio/mpeg and
// audio/mp4 types the rest of the pipeline uses.
const GEMINI_MIME_TYPES = {
  "audio/mpeg": "audio/mp3",
  "audio/mp4": "audio/aac",
};

// The full transcript lives in output_text, but the documented sample response
// omits it — joining the steps' text content is the safe fallback.
function extractText(data) {
  const outputText = data?.output_text;
  if (typeof outputText === "string" && outputText.trim()) {
    return outputText;
  }
  const parts = (data?.steps || [])
    .flatMap((step) => step?.content || [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text);
  return joinTranscriptSegments(parts);
}

const MAX_CUSTOM_VOCABULARY = 100;

async function transcribeWithGemini(
  { audioBuffer, model, contentType, language, keyterms, geminiMode, apiKey, signal },
  fetchImpl
) {
  if (!apiKey?.trim()) {
    throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
      provider: "Gemini",
      surface: "transcription",
    });
  }

  const trimmedModel = typeof model === "string" ? model.trim() : "";
  const resolvedModel =
    trimmedModel && !isGeminiLiveModelId(trimmedModel) ? trimmedModel : DEFAULT_BATCH_MODEL;
  const transcriptionConfig = {};
  // Interactions API uses lowercase "smart" (unlike Live WebSocket's "SMART").
  // Keep Google's verbatim default unless the caller explicitly opts into smart.
  if (geminiMode === "smart") {
    transcriptionConfig.mode = "smart";
  }
  if (language && language !== "auto") {
    transcriptionConfig.language_codes = [language];
  }
  const customVocabulary = (keyterms || [])
    .map((term) => String(term).trim())
    .filter(Boolean)
    .slice(-MAX_CUSTOM_VOCABULARY);
  if (customVocabulary.length > 0) {
    transcriptionConfig.custom_vocabulary = customVocabulary;
  }
  const requestBody = {
    model: resolvedModel,
    input: [
      {
        type: "audio",
        data: (Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer)).toString(
          "base64"
        ),
        mime_type: GEMINI_MIME_TYPES[contentType] || contentType,
      },
    ],
  };
  if (Object.keys(transcriptionConfig).length > 0) {
    requestBody.generation_config = { transcription_config: transcriptionConfig };
  }

  debugLogger.debug(
    "Gemini batch transcription starting",
    {
      model: resolvedModel,
      language,
      geminiMode: transcriptionConfig.mode || "verbatim",
      audioBytes: audioBuffer.byteLength,
    },
    "transcription"
  );

  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));
  const response = await doFetch(GEMINI_INTERACTIONS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(requestBody),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    debugLogger.warn("Gemini transcription failed", {
      status: response.status,
      body: redactProviderBody(errorText),
    });
    // Google rejects a bad key with 400 + API_KEY_INVALID; the classifier reads that signal.
    throw providerHttpError({
      provider: "Gemini",
      model: resolvedModel,
      status: response.status,
      body: errorText,
      headers: response.headers,
      surface: "transcription",
    });
  }

  const data = await response.json();
  // Anything short of "completed" (failed, cancelled, budget_exceeded, ...) must
  // not fall through to extractText, which would return empty or truncated text
  // as a successful transcription.
  if (data?.status && data.status !== "completed") {
    const detail = data?.error?.message;
    throw new Error(
      detail
        ? `Gemini transcription failed: ${detail}`
        : `Gemini transcription did not complete (status: ${data.status})`
    );
  }
  return { text: extractText(data), model: resolvedModel };
}

module.exports = { transcribeWithGemini };
