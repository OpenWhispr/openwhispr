// Main-process AI SDK factory for enterprise providers (Bedrock, Azure,
// Vertex, and Managed Anthropic). These SDKs depend on Node-only APIs (fs, process, AWS/Azure/Google
// credential chains) and can't run in a Vite-bundled renderer, which is why
// they live here and not in `src/services/ai/providers.ts`. The renderer's
// counterpart handles cloud + local providers only.
//
// Each enterprise SDK is required lazily inside its create*Model function so
// app startup doesn't eager-load ~100 MB of AWS/Azure/Google SDKs for users
// who never select an enterprise provider.

const { isAllowedAzureEndpoint } = require("./enterpriseManagedConfig.mjs");
const { bedrockRegion, vertexLocation } = require("./cloudRegions");

async function getEnterpriseAIModel(provider, model, apiKey, enterprise, options = {}) {
  switch (provider) {
    case "anthropic":
      return createManagedAnthropicModel(model, enterprise, options.thinking);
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

// The SDK can't express every catalog value that turns thinking off
// (`between_tools`), so single replies pass it here.
function createManagedAnthropicModel(model, enterprise, thinkingOverride) {
  const relay = enterprise?.anthropicRelay;
  if (!relay) throw new Error("Managed Anthropic requires an active workspace connection.");
  const { createAnthropic } = require("@ai-sdk/anthropic");
  return createAnthropic({
    baseURL: relay.baseURL,
    // The SDK requires an explicit credential to bypass its environment lookup.
    // Only the main-process session headers are attached by relay.send.
    authToken: "workspace-relay",
    fetch: async (_url, init) => {
      const { messages, system, max_tokens, temperature, stream, tools, thinking } = JSON.parse(
        init.body
      );
      const localTools = tools?.map(({ type, name, description, input_schema }) => {
        if (type || input_schema?.type !== "object")
          throw new Error("Managed Anthropic supports local function tools only.");
        const { properties, required, additionalProperties } = input_schema;
        return {
          name,
          description,
          input_schema: { type: "object", properties, required, additionalProperties },
        };
      });
      const response = await relay.send(
        {
          model,
          messages,
          system,
          ...(typeof max_tokens === "number" ? { max_tokens: Math.min(max_tokens, 32768) } : {}),
          temperature,
          stream,
          tools: localTools,
          thinking: thinkingOverride ?? thinking,
        },
        AbortSignal.any([init.signal, enterprise.workspaceSignal].filter(Boolean))
      );
      // Reset the streaming idle timer on raw SSE bytes (including Anthropic
      // keep-alive pings that the SDK swallows without emitting stream parts).
      if (stream && typeof enterprise.onStreamActivity === "function" && response?.body) {
        const onActivity = enterprise.onStreamActivity;
        onActivity();
        const body = response.body.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              onActivity();
              controller.enqueue(chunk);
            },
          })
        );
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      return response;
    },
  })(model);
}

async function createBedrockModel(model, enterprise) {
  const { createAmazonBedrock } = require("@ai-sdk/amazon-bedrock");
  const region = bedrockRegion(enterprise?.bedrockRegion);
  const explicitCredentialSource = enterprise?.managedCredentialProvider
    ? "managed credential provider"
    : enterprise?.bedrockProfile
      ? "profile credential provider"
      : enterprise?.bedrockAccessKeyId || enterprise?.bedrockSecretAccessKey
        ? "static credentials"
        : null;
  const credentials = enterprise?.managedCredentialProvider
    ? await enterprise.managedCredentialProvider()
    : enterprise?.bedrockProfile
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

// Managed text runs on the /openai/v1 surface, which rejects the dated versions
// the deployments transcription route requires (400 "API version not supported").
// The workspace has one apiVersion for both, so translate it here as the API
// validator does: aliases pass through and a dated version becomes "preview".
function managedAzureTextApiVersion(apiVersion) {
  if (!apiVersion) return "v1";
  return apiVersion === "v1" || apiVersion === "preview" ? apiVersion : "preview";
}

function createAzureModel(model, apiKey, enterprise) {
  const { createAzure } = require("@ai-sdk/azure");
  const managed = Boolean(enterprise?.managedTokenProvider);
  return createAzure({
    ...(managed ? { tokenProvider: enterprise.managedTokenProvider } : { apiKey }),
    baseURL: managed ? toAzureOpenAIBaseUrl(enterprise?.azureEndpoint) : enterprise?.azureEndpoint,
    apiVersion: managed
      ? managedAzureTextApiVersion(enterprise?.azureApiVersion)
      : enterprise?.azureApiVersion || "2024-10-21",
  })(model);
}

// One allowlist for managed Azure hosts (resource, AI Services, and Foundry),
// shared with the envelope validator so the two can never disagree.
//
// @ai-sdk/azure appends `/v1` and `?api-version=` itself ONLY when the base
// URL's hostname ends in `.openai.azure.com`; for every other host it uses the
// base URL verbatim and sends no api-version, so the version segment has to be
// part of it here or AI Services / Foundry requests land on `/openai/<path>`
// and 404.
function toAzureOpenAIBaseUrl(endpoint) {
  if (!isAllowedAzureEndpoint(endpoint)) {
    throw new Error("Managed Azure OpenAI requires a public Azure resource origin");
  }
  const url = new URL(endpoint);
  return url.hostname.endsWith(".openai.azure.com")
    ? `${url.origin}/openai`
    : `${url.origin}/openai/v1`;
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

module.exports = { getEnterpriseAIModel, toAzureOpenAIBaseUrl };
