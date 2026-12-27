const test = require("node:test");
const assert = require("node:assert/strict");
const {
  transcribeWithCohere,
  resolveCohereLanguage,
  groupWordsIntoSegments,
} = require("../../src/helpers/cohereTranscription");
const {
  COHERE_DEFAULT_MODEL,
  migrateLegacyCohereModelId,
  resolveCohereApiModel,
} = require("../../src/helpers/cohereModelId.js");

const AUDIO = Buffer.from("fake-audio-bytes");
const WAV_AUDIO = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ");
const CONVERTED_WAV = Buffer.from("RIFF\x30\x00\x00\x00WAVEfmt converted");

function makeFetch(status, body) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  return { fetchImpl, calls };
}

test("posts multipart audio with Bearer auth and puts all form fields before file", async () => {
  const { fetchImpl, calls } = makeFetch(200, { text: "hello world" });
  let converted = false;

  const result = await transcribeWithCohere(
    {
      audioBuffer: AUDIO,
      model: "cohere-transcribe-2.0-nano",
      fileName: "memo.wav",
      contentType: "audio/wav",
      language: "de",
      apiKey: " co-key ",
    },
    fetchImpl,
    {
      convertToWav: async () => {
        converted = true;
        return CONVERTED_WAV;
      },
    }
  );

  assert.equal(converted, false, "supported wav files pass straight through");
  assert.equal(calls[0].url, "https://api.cohere.com/v2/audio/transcriptions");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(calls[0].init.headers, { Authorization: "Bearer co-key" });
  assert.equal(calls[0].init.redirect, "error");
  const form = calls[0].init.body;
  assert.deepEqual([...form.keys()], ["model", "language", "file"]);
  assert.equal(form.get("model"), "cohere-transcribe-2.0-nano");
  assert.equal(form.get("language"), "de");
  const file = form.get("file");
  assert.equal(file.name, "memo.wav");
  assert.equal(file.type, "audio/wav");
  assert.equal(Buffer.from(await file.arrayBuffer()).toString(), "fake-audio-bytes");
  assert.deepEqual(result, { text: "hello world", model: "cohere-transcribe-2.0-nano" });
});

test("normalizes legacy unprefixed and padded Cohere model IDs consistently", async () => {
  assert.equal(COHERE_DEFAULT_MODEL, "cohere-transcribe-2.0");
  assert.equal(migrateLegacyCohereModelId("transcribe-2.0"), "cohere-transcribe-2.0");
  assert.equal(migrateLegacyCohereModelId(" transcribe-2.0-nano "), "cohere-transcribe-2.0-nano");
  assert.equal(migrateLegacyCohereModelId("cohere-transcribe-2.0"), "cohere-transcribe-2.0");
  assert.equal(migrateLegacyCohereModelId("whisper-1"), "whisper-1");
  assert.equal(migrateLegacyCohereModelId("toString"), "toString");
  assert.equal(migrateLegacyCohereModelId("constructor"), "constructor");
  assert.equal(migrateLegacyCohereModelId(""), "");
  assert.equal(migrateLegacyCohereModelId(null), "");

  assert.equal(resolveCohereApiModel("transcribe-2.0"), "cohere-transcribe-2.0");
  assert.equal(resolveCohereApiModel(" transcribe-2.0-nano "), "cohere-transcribe-2.0-nano");
  assert.equal(resolveCohereApiModel(""), "cohere-transcribe-2.0");
  assert.equal(resolveCohereApiModel("   "), "cohere-transcribe-2.0");
  assert.equal(resolveCohereApiModel(undefined), "cohere-transcribe-2.0");
  assert.equal(resolveCohereApiModel("cohere-transcribe-2.0-nano"), "cohere-transcribe-2.0-nano");
  assert.equal(resolveCohereApiModel("cohere-transcribe-03-2026"), "cohere-transcribe-03-2026");
  assert.equal(resolveCohereApiModel("toString"), "toString");

  const legacy = makeFetch(200, { text: "legacy ok" });
  const legacyResult = await transcribeWithCohere(
    { audioBuffer: AUDIO, model: " transcribe-2.0-nano ", fileName: "a.wav", apiKey: "k" },
    legacy.fetchImpl
  );
  assert.equal(legacy.calls[0].init.body.get("model"), "cohere-transcribe-2.0-nano");
  assert.deepEqual(legacyResult, { text: "legacy ok", model: "cohere-transcribe-2.0-nano" });

  const blankModel = makeFetch(200, { text: "default ok" });
  const blankResult = await transcribeWithCohere(
    { audioBuffer: AUDIO, model: "   ", fileName: "a.wav", apiKey: "k" },
    blankModel.fetchImpl
  );
  assert.equal(blankModel.calls[0].init.body.get("model"), "cohere-transcribe-2.0");
  assert.deepEqual(blankResult, { text: "default ok", model: "cohere-transcribe-2.0" });
});

test("converts webm dictation recordings to wav and defaults model and language", async () => {
  const { fetchImpl, calls } = makeFetch(200, { text: "ok" });
  const convertCalls = [];

  await transcribeWithCohere({ audioBuffer: AUDIO, language: "ru", apiKey: "k" }, fetchImpl, {
    convertToWav: async (buf, opts) => {
      convertCalls.push({ buf, opts });
      return CONVERTED_WAV;
    },
  });

  assert.equal(convertCalls.length, 1);
  const form = calls[0].init.body;
  assert.deepEqual([...form.keys()], ["model", "language", "file"]);
  assert.equal(form.get("model"), "cohere-transcribe-2.0");
  assert.equal(form.get("language"), "auto");
  const file = form.get("file");
  assert.equal(file.name, "audio.wav");
  assert.equal(file.type, "audio/wav");
  assert.equal(Buffer.from(await file.arrayBuffer()).equals(CONVERTED_WAV), true);

  assert.equal(resolveCohereLanguage("pt-BR"), "pt");
  assert.equal(resolveCohereLanguage("auto"), "auto");
  assert.equal(resolveCohereLanguage("uk"), "auto");
  assert.equal(resolveCohereLanguage(undefined), "auto");
});

test("already-WAV bytes under an unsupported filename skip ffmpeg conversion", async () => {
  const { fetchImpl, calls } = makeFetch(200, { text: "wav ok" });
  let converted = false;

  await transcribeWithCohere(
    { audioBuffer: WAV_AUDIO, fileName: "audio.webm", contentType: "audio/webm", apiKey: "k" },
    fetchImpl,
    {
      convertToWav: async () => {
        converted = true;
        return CONVERTED_WAV;
      },
    }
  );

  assert.equal(converted, false);
  const file = calls[0].init.body.get("file");
  assert.equal(file.name, "audio.wav");
  assert.equal(file.type, "audio/wav");
});

test("requests verbose_json word timestamps before file and groups words into segments", async () => {
  const { fetchImpl, calls } = makeFetch(200, {
    text: "Hello world. Next thought",
    segments: [],
    words: [
      { word: "Hello", start: 0.1, end: 0.4 },
      { word: "world.", start: 0.45, end: 0.8 },
      { word: "Next", start: 2.5, end: 2.8 },
      { word: "thought", start: 2.85, end: 3.2 },
    ],
  });

  const result = await transcribeWithCohere(
    {
      audioBuffer: AUDIO,
      fileName: "memo.mp3",
      contentType: "audio/mpeg",
      timestamps: true,
      apiKey: "k",
    },
    fetchImpl
  );

  const form = calls[0].init.body;
  assert.deepEqual(
    [...form.keys()],
    ["model", "language", "response_format", "timestamp_granularities[]", "file"]
  );
  assert.equal(form.get("response_format"), "verbose_json");
  assert.equal(form.get("timestamp_granularities[]"), "word");
  assert.deepEqual(result.segments, [
    { text: "Hello world.", start: 0.1, end: 0.8 },
    { text: "Next thought", start: 2.5, end: 3.2 },
  ]);
});

test("groupWordsIntoSegments accepts text fields and splits long segments at sentence boundaries", () => {
  const segments = groupWordsIntoSegments([
    { text: "First", start: 0, end: 10 },
    { text: "sentence.", start: 10.1, end: 21 },
    { text: "Second", start: 21.2, end: 22 },
  ]);
  assert.deepEqual(segments, [
    { text: "First sentence.", start: 0, end: 21 },
    { text: "Second", start: 21.2, end: 22 },
  ]);
});

test("missing key fails before making a network request", async () => {
  const { fetchImpl, calls } = makeFetch(200, { text: "never" });
  await assert.rejects(
    transcribeWithCohere({ audioBuffer: AUDIO, fileName: "a.wav", apiKey: "  " }, fetchImpl),
    (error) => error.code === "API_KEY_MISSING"
  );
  assert.equal(calls.length, 0);
});

test("classifies HTTP errors and malformed bodies", async () => {
  const unauthorized = makeFetch(401, { message: "invalid api token" });
  await assert.rejects(
    transcribeWithCohere(
      { audioBuffer: AUDIO, fileName: "a.wav", apiKey: "bad" },
      unauthorized.fetchImpl
    ),
    (error) => error.code === "PROVIDER_AUTH_FAILED" && error.settingsTarget === "speechToText"
  );

  const rateLimited = makeFetch(429, { message: "too many requests" });
  await assert.rejects(
    transcribeWithCohere(
      { audioBuffer: AUDIO, fileName: "a.wav", apiKey: "k" },
      rateLimited.fetchImpl
    ),
    (error) => error.code === "PROVIDER_RATE_LIMITED"
  );

  const notFound = makeFetch(404, { message: "model not found" });
  await assert.rejects(
    transcribeWithCohere(
      { audioBuffer: AUDIO, model: "transcribe-2.0-nano", fileName: "a.wav", apiKey: "k" },
      notFound.fetchImpl
    ),
    (error) =>
      error.code === "PROVIDER_MODEL_NOT_FOUND" &&
      error.messageParams?.model === "cohere-transcribe-2.0-nano"
  );

  const malformed = makeFetch(200, { unexpected: true });
  await assert.rejects(
    transcribeWithCohere(
      { audioBuffer: AUDIO, fileName: "a.wav", apiKey: "k" },
      malformed.fetchImpl
    ),
    (error) => error.code === "PROVIDER_ERROR"
  );
});

test("blank transcript normalizes to empty string and honors AbortSignal", async () => {
  const blank = makeFetch(200, { text: "   " });
  const result = await transcribeWithCohere(
    { audioBuffer: AUDIO, fileName: "a.wav", apiKey: "k" },
    blank.fetchImpl
  );
  assert.deepEqual(result, { text: "", model: "cohere-transcribe-2.0" });

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    transcribeWithCohere(
      { audioBuffer: AUDIO, fileName: "a.wav", apiKey: "k", signal: controller.signal },
      blank.fetchImpl
    ),
    (error) => error.name === "AbortError"
  );
});
