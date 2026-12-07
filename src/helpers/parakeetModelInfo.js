const { getRunnableSpeechModel } = require("../models/registryData.js");
const { resolveSherpaModelLanguage } = require("./sherpaModelLanguage.js");

const { files: qwenFiles } = require("./qwen3AsrBundle");
const { files: cohereV2Files } = require("./cohereOnnxBundle");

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
  "cohere-transcribe-v2": cohereV2Files,
  "gigaam-ctc": ["model.int8.onnx", "tokens.txt"],
  "qwen3-asr": qwenFiles,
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

function isCohereModelType(modelType) {
  return modelType === "cohere-transcribe" || modelType === "cohere-transcribe-v2";
}

function getRequiredModelFiles(modelName) {
  return MODEL_FILES[getModelType(modelName)];
}

// NVIDIA and Cohere selections share the Parakeet manager.
function isSherpaLocalProvider(provider) {
  return provider === "nvidia" || provider === "cohere";
}

function resolveModelLanguage(modelName, language) {
  return resolveSherpaModelLanguage(getModelInfo(modelName), language);
}

module.exports = {
  getModelRuntime,
  getModelType,
  isCohereModelType,
  getSherpaModelType,
  getRequiredModelFiles,
  isSherpaLocalProvider,
  resolveModelLanguage,
};
