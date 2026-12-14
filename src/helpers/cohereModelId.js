// The app's Cohere picker stores "transcribe-2.0" / "transcribe-2.0-nano", but
// the API names the models "cohere-transcribe-2.0" / "cohere-transcribe-2.0-nano"
// and rejects the unprefixed ids. Map at the request so saved selections keep
// working without a migration.
const COHERE_DEFAULT_MODEL = "transcribe-2.0";

function toCohereApiModel(model) {
  const trimmed = String(model || "").trim() || COHERE_DEFAULT_MODEL;
  return trimmed.startsWith("transcribe-") ? `cohere-${trimmed}` : trimmed;
}

module.exports = { COHERE_DEFAULT_MODEL, toCohereApiModel };
