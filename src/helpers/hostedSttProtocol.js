// Shared main-process wire contract. Managed destinations remain an exact allowlist.
const HOSTED_STT_PROVIDER = "hosted-stt";
const HOSTED_STT_WIRE_PROVIDER = "orukeet";
const HOSTED_STT_WIRE_PIPELINE_FIELD = "orukeetPipeline";
const HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD = "orukeetLanguageRouting";
const HOSTED_STT_WIRE_CLEANUP_FIELD = "orukeetCleanup";
const HOSTED_STT_BASE_URL = "https://orukeet.gizmovoice.ai";
const HOSTED_STT_MANAGED_ORIGINS = Object.freeze([
  HOSTED_STT_BASE_URL,
  "https://orukeet.openwhispr.com",
  "https://inference.gizmovoice.ai",
]);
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
const HOSTED_STT_SESSION_PATH = "/api/stt/orukeet/session";
const HOSTED_STT_PIPELINE_SESSION_PATH = "/api/stt/orukeet/pipeline-session";
const HOSTED_STT_PIPELINE_USAGE_PATH = "/api/stt/orukeet/pipeline-usage";
const HOSTED_STT_ASR_BASES = Object.freeze(
  HOSTED_STT_MANAGED_ORIGINS.flatMap((origin) => [origin, `${origin}/preview/language-routing`])
);
const HOSTED_STT_PIPELINE_BASES = Object.freeze(
  HOSTED_STT_MANAGED_ORIGINS.flatMap((origin) =>
    ["preview", "regions/us-west1", "regions/europe-west4", "regions/asia-southeast1"].map(
      (path) => `${origin}/${path}/${HOSTED_STT_CLEANUP_VARIANT}`
    )
  )
);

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
  HOSTED_STT_BASE_URL,
  HOSTED_STT_MANAGED_ORIGINS,
  HOSTED_STT_MODEL,
  HOSTED_STT_PCM_PROTOCOL,
  HOSTED_STT_PIPELINE_PROTOCOL,
  HOSTED_STT_CLEANUP_VARIANT,
  HOSTED_STT_CLEANUP_MODEL,
  HOSTED_STT_CLEANUP_RUNTIME_MODELS,
  HOSTED_STT_SESSION_PATH,
  HOSTED_STT_PIPELINE_SESSION_PATH,
  HOSTED_STT_PIPELINE_USAGE_PATH,
  HOSTED_STT_ASR_BASES,
  HOSTED_STT_PIPELINE_BASES,
  isHostedSttClientToken,
};
