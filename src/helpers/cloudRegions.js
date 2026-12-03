// The Bedrock and Vertex SDKs put the region into the host of a request that
// carries the user's cloud credentials, and the renderer supplies it, so only
// a region-shaped value may reach them; anything else could send those
// credentials to another host.
// Lowercase words and a number joined by hyphens: commercial (us-east-1), GovCloud
// (us-gov-west-1), ISO (us-iso-east-1, us-isob-east-1) and the European Sovereign
// Cloud (eusc-de-east-1). No dot, slash or other host character can pass.
const BEDROCK_REGION = /^[a-z]{2,4}(?:-[a-z]+){1,3}-\d{1,2}$/;
// Regional locations (us-central1, northamerica-northeast1) plus the SDK's
// global and multi-region values.
const VERTEX_LOCATION = /^(?:global|us|eu|[a-z]+-[a-z]+\d{1,2})$/;

function cloudRegion(value, fallback, pattern, label) {
  const region = value || fallback;
  if (typeof region !== "string" || !pattern.test(region)) {
    throw Object.assign(new Error(`Invalid ${label}`), { code: "INVALID_CLOUD_REGION" });
  }
  return region;
}

function bedrockRegion(value) {
  return cloudRegion(value, "us-east-1", BEDROCK_REGION, "AWS region");
}

function vertexLocation(value) {
  return cloudRegion(value, "us-central1", VERTEX_LOCATION, "Vertex AI location");
}

module.exports = { bedrockRegion, vertexLocation };
