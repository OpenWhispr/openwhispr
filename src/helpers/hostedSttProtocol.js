const HOSTED_STT_PROVIDER = "hosted-stt";
const HOSTED_STT_WIRE_PROVIDER = "orukeet";
const HOSTED_STT_WIRE_PIPELINE_FIELD = "orukeetPipeline";
const HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD = "orukeetLanguageRouting";
const HOSTED_STT_WIRE_CLEANUP_FIELD = "orukeetCleanup";
const HOSTED_STT_MODEL = "orukeet-v0.1.0";
const HOSTED_STT_PCM_PROTOCOL = "orukeet.pcm.v1";
const HOSTED_STT_PIPELINE_PROTOCOL = "orukeet.pipeline.v2";
const HOSTED_STT_CLEANUP_VARIANT = "gemma12";
const HOSTED_STT_CLEANUP_MODEL = "gemma-4-12b";
// Older GPU images report their runtime quantization ID in the final event.
const HOSTED_STT_CLEANUP_RUNTIME_MODELS = Object.freeze([
  HOSTED_STT_CLEANUP_MODEL,
  "gemma-4-12B-it-qat",
]);

function isHostedSttClientToken(value, pipeline = false) {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9._-]+$/.test(value) &&
    value.length <= (pipeline ? 160 : 96)
  );
}

module.exports = {
  HOSTED_STT_PROVIDER,
  HOSTED_STT_WIRE_PROVIDER,
  HOSTED_STT_WIRE_PIPELINE_FIELD,
  HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD,
  HOSTED_STT_WIRE_CLEANUP_FIELD,
  HOSTED_STT_MODEL,
  HOSTED_STT_PCM_PROTOCOL,
  HOSTED_STT_PIPELINE_PROTOCOL,
  HOSTED_STT_CLEANUP_VARIANT,
  HOSTED_STT_CLEANUP_MODEL,
  HOSTED_STT_CLEANUP_RUNTIME_MODELS,
  isHostedSttClientToken,
};
