const { getRunnableSpeechModel } = require("../models/registryData.js");

const TRANSDUCER_MODEL_FILES = [
  "encoder.int8.onnx",
  "decoder.int8.onnx",
  "joiner.int8.onnx",
  "tokens.txt",
];

const COHERE_TRANSCRIBE_MODEL_FILES = [
  "encoder.int8.onnx",
  "encoder.int8.onnx.data",
  "decoder.int8.onnx",
  "tokens.txt",
];

const MODEL_FILES = {
  "cohere-transcribe": COHERE_TRANSCRIBE_MODEL_FILES,
  "gigaam-ctc": ["model.int8.onnx", "tokens.txt"],
  transducer: TRANSDUCER_MODEL_FILES,
};

function getModelInfo(modelName) {
  return getRunnableSpeechModel("parakeetModels", modelName) ?? undefined;
}

function getModelRuntime(modelName) {
  return getModelInfo(modelName)?.runtime === "online" ? "online" : "offline";
}

function getModelType(modelName) {
  const type = getModelInfo(modelName)?.modelType;
  return Object.hasOwn(MODEL_FILES, type) ? type : "transducer";
}

function getSherpaModelType(modelName) {
  // NeMo and stateless transducers use different sherpa decoders. Unverified
  // models must retain metadata detection rather than inherit a decoder type.
  return getModelRuntime(modelName) === "offline" &&
    getModelType(modelName) === "transducer" &&
    getModelInfo(modelName)?.sherpaModelType === "nemo_transducer"
    ? "nemo_transducer"
    : null;
}

function getRequiredModelFiles(modelName) {
  return MODEL_FILES[getModelType(modelName)];
}

// Both providers route to the parakeet/sherpa-onnx stack; only whisper differs.
function isSherpaLocalProvider(provider) {
  return provider === "nvidia" || provider === "cohere";
}

// Cohere Transcribe has no auto language detection — the WS server is started
// for exactly one language. Maps the app language (e.g. "auto", "zh-CN") to a
// supported code, falling back to English. Self-detecting models get null.
function resolveModelLanguage(modelName, language) {
  if (getModelType(modelName) !== "cohere-transcribe") return null;
  const base =
    typeof language === "string"
      ? language.trim().replace(/_/g, "-").split("-")[0].toLowerCase()
      : "";
  const supported = getModelInfo(modelName)?.supportedLanguages || [];
  if (supported.includes(base)) return base;
  // English when the model offers it, otherwise a language the model can actually run.
  return supported.length === 0 || supported.includes("en") ? "en" : supported[0];
}

module.exports = {
  getModelRuntime,
  getModelType,
  getSherpaModelType,
  getRequiredModelFiles,
  isSherpaLocalProvider,
  resolveModelLanguage,
};
