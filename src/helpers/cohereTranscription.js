const path = require("node:path");
const { net } = require("electron");
const debugLogger = require("./debugLogger");
const { convertBufferToWav, isWavFormat } = require("./ffmpegUtils");
const {
  PROVIDER_ERROR_CODES,
  providerHttpError,
  providerError,
  redactProviderBody,
} = require("./providerHttpErrors");
const { COHERE_DEFAULT_MODEL, toCohereApiModel } = require("./cohereModelId");

// Cohere Transcribe 2 uses /v2/audio/transcriptions on api.cohere.com and is
// proxied through main so the renderer never holds the key or hits CORS.
const COHERE_STT_URL = "https://api.cohere.com/v2/audio/transcriptions";
const DEFAULT_MODEL = COHERE_DEFAULT_MODEL;

// Cohere validates the uploaded file extension and rejects containers like webm/m4a.
const COHERE_SUPPORTED_EXTENSIONS = new Set(["flac", "mp3", "mpeg", "mpga", "ogg", "wav"]);

function hasSupportedExtension(fileName) {
  const ext = path
    .extname(fileName || "")
    .slice(1)
    .toLowerCase();
  return COHERE_SUPPORTED_EXTENSIONS.has(ext);
}

const COHERE_STT_LANGUAGES = new Set([
  "ar",
  "de",
  "el",
  "en",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt",
  "vi",
  "zh",
]);

function resolveCohereLanguage(language) {
  if (!language || language === "auto") return "auto";
  const base = String(language).trim().split("-")[0].toLowerCase();
  return COHERE_STT_LANGUAGES.has(base) ? base : "auto";
}

// Same segment-grouping thresholds as elevenLabsTranscription.js so word-level
// verbose_json responses turn into readable transcript bubbles on audio uploads.
const MAX_PAUSE_SECONDS = 1;
const SENTENCE_BREAK_SECONDS = 20;
const MAX_SEGMENT_SECONDS = 30;
const SENTENCE_END = /[\p{Sentence_Terminal}…][\p{Pe}\p{Pf}\p{Pi}"']*$/u;

function groupWordsIntoSegments(words) {
  const segments = [];
  let previousEnd = 0;
  let sentenceEnded = false;
  for (const item of words) {
    const raw = typeof item?.word === "string" ? item.word : item?.text;
    if (typeof raw !== "string") continue;
    const token = raw.trim();
    if (!token) continue;
    const start = Number.isFinite(item.start) ? item.start : previousEnd;
    const end = Number.isFinite(item.end) ? item.end : start;
    const segment = segments.at(-1);
    if (
      !segment ||
      start - previousEnd > MAX_PAUSE_SECONDS ||
      end - segment.start > MAX_SEGMENT_SECONDS ||
      (previousEnd - segment.start > SENTENCE_BREAK_SECONDS && sentenceEnded)
    ) {
      segments.push({ text: token, start, end });
    } else {
      const separator = /^\s/.test(raw) || !/^[.,!?;:)\]}]/.test(token) ? " " : "";
      segment.text += separator + token;
      segment.end = end;
    }
    previousEnd = end;
    sentenceEnded = SENTENCE_END.test(token);
  }
  return segments;
}

async function transcribeWithCohere(
  { audioBuffer, model, fileName, contentType, language, timestamps, apiKey, signal },
  fetchImpl,
  { convertToWav = convertBufferToWav } = {}
) {
  const trimmedKey = apiKey?.trim();
  if (!trimmedKey) {
    throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
      provider: "Cohere",
      surface: "transcription",
    });
  }

  const resolvedModel = model || DEFAULT_MODEL;
  const apiModel = toCohereApiModel(resolvedModel);
  const resolvedLanguage = resolveCohereLanguage(language);
  const rawBuffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
  let uploadBuffer = rawBuffer;
  let uploadFileName = fileName || "audio.webm";
  let uploadContentType = contentType || "audio/webm";

  signal?.throwIfAborted();
  if (!hasSupportedExtension(uploadFileName)) {
    if (!isWavFormat(rawBuffer)) {
      uploadBuffer = await convertToWav(rawBuffer, { signal });
      signal?.throwIfAborted();
    }
    uploadFileName = "audio.wav";
    uploadContentType = "audio/wav";
  }

  const audio = new Blob([uploadBuffer], { type: uploadContentType });

  debugLogger.debug(
    "Cohere batch transcription starting",
    { model: apiModel, language: resolvedLanguage, audioBytes: uploadBuffer.byteLength },
    "transcription"
  );

  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));

  const formData = new FormData();
  // Cohere streams multipart requests and requires all form fields before the file part.
  formData.append("model", apiModel);
  formData.append("language", resolvedLanguage);
  if (timestamps) {
    formData.append("response_format", "verbose_json");
    formData.append("timestamp_granularities[]", "word");
  }
  formData.append("file", audio, uploadFileName);

  const response = await doFetch(COHERE_STT_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${trimmedKey}` },
    body: formData,
    // Cohere's fixed endpoint never redirects; fail closed instead of forwarding audio.
    redirect: "error",
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    const errorText = await response.text().catch((error) => {
      if (error.name === "AbortError") throw error;
      return "";
    });
    signal?.throwIfAborted();
    debugLogger.warn("Cohere transcription failed", {
      status: response.status,
      body: redactProviderBody(errorText),
    });
    throw providerHttpError({
      provider: "Cohere",
      model: resolvedModel,
      status: response.status,
      body: errorText,
      headers: response.headers,
      surface: "transcription",
    });
  }

  const data = await response.json().catch((error) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  if (typeof data?.text !== "string") {
    throw providerError(PROVIDER_ERROR_CODES.ERROR, {
      provider: "Cohere",
      surface: "transcription",
      technicalDetails: { underlyingError: "Expected a JSON transcript with a text field." },
    });
  }

  const trimmed = data.text.trim();
  const segments =
    trimmed && timestamps
      ? Array.isArray(data.segments) && data.segments.length > 0
        ? data.segments
        : Array.isArray(data.words)
          ? groupWordsIntoSegments(data.words)
          : []
      : [];

  return {
    text: trimmed ? data.text : "",
    model: resolvedModel,
    ...(segments.length ? { segments } : {}),
  };
}

module.exports = {
  COHERE_STT_URL,
  COHERE_STT_LANGUAGES,
  COHERE_SUPPORTED_EXTENSIONS,
  resolveCohereLanguage,
  groupWordsIntoSegments,
  transcribeWithCohere,
};
