// Main-process AI SDK factory for enterprise providers (Bedrock, Azure and
// Vertex). These SDKs depend on Node-only APIs (fs, process, AWS/Azure/Google
// credential chains) and can't run in a Vite-bundled renderer, which is why
// they live here and not in `src/services/ai/providers.ts`. The renderer's
// counterpart handles cloud + local providers only.
//
// Each enterprise SDK is required lazily inside its create*Model function so
// app startup doesn't eager-load ~100 MB of AWS/Azure/Google SDKs for users
// who never select an enterprise provider.

const { bedrockRegion, vertexLocation } = require("./cloudRegions");

async function getEnterpriseAIModel(provider, model, apiKey, enterprise) {
  switch (provider) {
    case "bedrock":
      return createBedrockModel(model, enterprise);
    case "azure":
      return createAzureModel(model, apiKey, enterprise);
    case "vertex":
      return createVertexModel(model, apiKey, enterprise);
    default:
      throw new Error(`Unsupported enterprise provider: ${provider}`);
  }
}

async function createBedrockModel(model, enterprise) {
  const { createAmazonBedrock } = require("@ai-sdk/amazon-bedrock");
  const region = bedrockRegion(enterprise?.bedrockRegion);
  const explicitCredentialSource = enterprise?.bedrockProfile
    ? "profile credential provider"
    : enterprise?.bedrockAccessKeyId || enterprise?.bedrockSecretAccessKey
      ? "static credentials"
      : null;
  const credentials = enterprise?.bedrockProfile
    ? await require("@aws-sdk/credential-providers").fromNodeProviderChain({
        profile: enterprise.bedrockProfile,
      })()
    : explicitCredentialSource
      ? {
          accessKeyId: enterprise.bedrockAccessKeyId,
          secretAccessKey: enterprise.bedrockSecretAccessKey,
          sessionToken: enterprise.bedrockSessionToken,
        }
      : null;

  if (
    explicitCredentialSource &&
    (!credentials ||
      typeof credentials.accessKeyId !== "string" ||
      credentials.accessKeyId.length === 0 ||
      typeof credentials.secretAccessKey !== "string" ||
      credentials.secretAccessKey.length === 0)
  ) {
    const error = new Error(
      `AWS ${explicitCredentialSource} returned invalid credentials. Expected accessKeyId and secretAccessKey.`
    );
    error.name = "CredentialsProviderError";
    throw error;
  }

  return createAmazonBedrock({
    region,
    // Pin the regional endpoint so AWS_ENDPOINT_URL(_BEDROCK_RUNTIME) cannot
    // redirect signed requests away from the configured region. bedrockRegion()
    // only admits the aws and aws-us-gov partitions, both on amazonaws.com.
    baseURL: `https://bedrock-runtime.${region}.amazonaws.com`,
    ...(credentials
      ? {
          // Prevent AWS_BEARER_TOKEN_BEDROCK from overriding explicit SigV4 credentials.
          apiKey: "",
          accessKeyId: credentials.accessKeyId,
          secretAccessKey: credentials.secretAccessKey,
          sessionToken: credentials.sessionToken,
        }
      : {}),
  })(model);
}

function createAzureModel(model, apiKey, enterprise) {
  const { createAzure } = require("@ai-sdk/azure");
  return createAzure({
    apiKey,
    baseURL: enterprise?.azureEndpoint,
    apiVersion: enterprise?.azureApiVersion || "2024-10-21",
  })(model);
}

function createVertexModel(model, apiKey, enterprise) {
  const { createVertex } = require("@ai-sdk/google-vertex");
  if (apiKey) {
    return createVertex({ apiKey })(model);
  }
  return createVertex({
    project: enterprise?.vertexProject,
    location: vertexLocation(enterprise?.vertexLocation),
  })(model);
}

module.exports = { getEnterpriseAIModel };
