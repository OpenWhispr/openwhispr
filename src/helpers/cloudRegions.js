// The Bedrock and Vertex SDKs put the region into the host of a request that
// carries the user's cloud credentials, and the renderer supplies it, so only
// a region-shaped value may reach them; anything else could send those
// credentials to another host.
// The aws and aws-us-gov partitions only, the ones a managed role ARN may name
// (enterpriseManagedConfig.mjs keeps the same rule): commercial (us-east-1) and
// GovCloud (us-gov-west-1). The SDK builds bedrock-runtime.<region>.amazonaws.com,
// which China (amazonaws.com.cn), ISO and the European Sovereign Cloud don't serve.
// No dot, slash or other host character can pass.
const BEDROCK_REGION = /^(?!cn-)[a-z]{2}(?:-gov)?-[a-z]+-\d{1,2}$/;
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
