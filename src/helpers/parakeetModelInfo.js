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

function getModelInfo(modelName) {
  return getRunnableSpeechModel("parakeetModels", modelName) ?? undefined;
}

function getModelRuntime(modelName) {
  return getModelInfo(modelName)?.runtime === "online" ? "online" : "offline";
}

function getModelType(modelName) {
  return getModelInfo(modelName)?.modelType ?? "transducer";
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
  const modelType = getModelType(modelName);
  if (modelType === "qwen3-asr") return qwenFiles;
  if (modelType === "cohere-transcribe-v2") return cohereV2Files;
  return modelType === "cohere-transcribe" ? COHERE_TRANSCRIBE_MODEL_FILES : TRANSDUCER_MODEL_FILES;
}

// Both providers route to the parakeet/sherpa-onnx stack; only whisper differs.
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
