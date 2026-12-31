import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_ENDPOINTS, normalizeBaseUrl } from "../../src/config/constants.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
const localSetupTable = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "src/models/localSetupTable.json"), "utf8")
);
const modelRegistryData = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "src/models/modelRegistryData.json"), "utf8")
);

export const APP_VERSION = pkg.version;
export const ONBOARDING_LOCAL_ASSISTANT_MODEL = localSetupTable.models.assistant;
export const DEFAULT_LOCAL_URL = "http://127.0.0.1:18229";

// Approximate USD per 1M tokens (input / output) for relative cost tracking.
// OpenWhispr Cloud returns null (not billed per token client-side).
const MODEL_PRICING_PER_M = {
  "openai/gpt-6.2-astra": { input: 2.5, output: 10.0 },
  "openai/gpt-6.2-sol": { input: 0.4, output: 1.6 },
  "openai/gpt-6.1-terra": { input: 1.25, output: 5.0 },
  "openai/gpt-6-luna": { input: 0.2, output: 0.8 },
  "anthropic/claude-fable-5-2": { input: 3.0, output: 15.0 },
  "anthropic/claude-fable-5-1": { input: 3.0, output: 15.0 },
  "anthropic/claude-haiku-4-5": { input: 0.8, output: 4.0 },
  "groq/openai/gpt-oss-120b": { input: 0.15, output: 0.75 },
  "groq/openai/gpt-oss-20b": { input: 0.1, output: 0.5 },
  "groq/qwen/qwen3.8-27b": { input: 0.25, output: 0.75 },
  "gemini/gemini-3.6-flash": { input: 0.15, output: 0.6 },
  "gemini/gemini-3.8-flash": { input: 0.15, output: 0.6 },
  "gemini/gemini-4-carbon": { input: 0.3, output: 1.2 },
  "gemini/gemini-4-neon": { input: 1.25, output: 5.0 },
};

const PROVIDER_KEY_ENVS = {
  openai: ["EVAL_OPENAI_API_KEY", "OPENAI_API_KEY", "LLM_CANARY_OPENAI_KEY"],
  anthropic: ["EVAL_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", "LLM_CANARY_ANTHROPIC_KEY"],
  groq: ["EVAL_GROQ_API_KEY", "GROQ_API_KEY", "LLM_CANARY_GROQ_KEY"],
  gemini: [
    "EVAL_GEMINI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "LLM_CANARY_GEMINI_KEY",
  ],
  openrouter: ["EVAL_OPENROUTER_API_KEY", "OPENROUTER_API_KEY", "LLM_CANARY_OPENROUTER_KEY"],
  tinfoil: ["EVAL_TINFOIL_API_KEY", "TINFOIL_API_KEY", "LLM_CANARY_TINFOIL_KEY"],
  corti: ["EVAL_CORTI_API_KEY", "CORTI_API_KEY"],
};

const SUPPORTED_PRESETS = ["default", "cloud", "local-onboarding", "local-recommended", "byok"];

export function findLocalRegistryModel(modelId) {
  const needle = String(modelId || "")
    .toLowerCase()
    .replace(/\.gguf$/i, "");
  for (const provider of modelRegistryData.localProviders ?? []) {
    for (const model of provider.models ?? []) {
      const idMatch = model.id.toLowerCase() === needle;
      const fileStem = String(model.fileName ?? "")
        .toLowerCase()
        .replace(/\.gguf$/i, "");
      if (idMatch || (fileStem && fileStem === needle)) {
        return { ...model, providerId: provider.id };
      }
    }
  }
  return null;
}

// Mirrors chatTurnEngine.ts LOCAL_TOOL_MIN_PARAMS_B = 4, plus handles `-e4b-`
// (Gemma 4 E4B) and `_4b` / `-4b` filename variants from llama-server /props.
export function estimateLocalSupportsTools(modelId, registryEntry = null) {
  const entry = registryEntry ?? findLocalRegistryModel(modelId);
  if (typeof entry?.supportsTools === "boolean") return entry.supportsTools;
  const match = String(modelId).match(/(?:^|[-_])[eE]?([\d.]+)[bB](?:[-_.]|$)/);
  return match ? parseFloat(match[1]) >= 4 : false;
}

export function getRecommendedLocalAssistantModels() {
  const seen = new Set();
  const models = [];
  const add = (id, source, providerId) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    models.push({ id, source, providerId });
  };

  const onboardingEntry = findLocalRegistryModel(ONBOARDING_LOCAL_ASSISTANT_MODEL);
  add(
    ONBOARDING_LOCAL_ASSISTANT_MODEL,
    "onboarding-default",
    onboardingEntry?.providerId ?? "local"
  );

  for (const provider of modelRegistryData.localProviders ?? []) {
    if (provider.id === "openwhispr-local") continue;
    for (const model of provider.models ?? []) {
      if (!model.recommended) continue;
      if (!estimateLocalSupportsTools(model.id, model)) continue;
      add(model.id, "registry-recommended", provider.id);
    }
  }
  return models;
}

export function resolveEnvKey(provider) {
  const candidates = PROVIDER_KEY_ENVS[provider] ?? [];
  for (const name of candidates) {
    if (process.env[name]?.trim()) return process.env[name].trim();
  }
  return null;
}

export function resolveCloudConfig() {
  const apiUrl = (
    process.env.EVAL_OPENWHISPR_API_URL ||
    process.env.OPENWHISPR_API_URL ||
    "https://api.openwhispr.com"
  ).replace(/\/+$/, "");
  const token =
    process.env.EVAL_OPENWHISPR_TOKEN?.trim() || process.env.OPENWHISPR_AUTH_TOKEN?.trim() || null;
  const cookie =
    process.env.EVAL_OPENWHISPR_COOKIE?.trim() ||
    process.env.OPENWHISPR_AUTH_COOKIE?.trim() ||
    null;
  const workspaceId = process.env.EVAL_OPENWHISPR_WORKSPACE_ID?.trim() || null;
  return { apiUrl, token, cookie, workspaceId };
}

export function getPresetTargets(presetName) {
  const localUrl = process.env.EVAL_LOCAL_URL || DEFAULT_LOCAL_URL;
  switch (presetName) {
    case "cloud":
      return ["openwhispr/cloud"];
    case "local-onboarding":
      return [`local/${ONBOARDING_LOCAL_ASSISTANT_MODEL}@${localUrl}`];
    case "local-recommended":
      return getRecommendedLocalAssistantModels().map((m) => `local/${m.id}@${localUrl}`);
    case "byok":
      return [
        "groq/openai/gpt-oss-120b",
        "anthropic/claude-fable-5-2",
        "openai/gpt-6.2-astra",
        "gemini/gemini-3.6-flash",
      ];
    case "default":
      return ["openwhispr/cloud", `local/${ONBOARDING_LOCAL_ASSISTANT_MODEL}@${localUrl}`];
    default:
      throw new Error(
        `Unknown preset "${presetName}". Valid presets: ${SUPPORTED_PRESETS.join(", ")}`
      );
  }
}

function parseValidatedHttpUrl(rawUrl, rawSpec) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      `Invalid local server URL "${rawUrl}" in target "${rawSpec}". Use http://host:port.`
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}" in target "${rawSpec}".`);
  }
  const normalized = normalizeBaseUrl(parsed.toString()).replace(/\/+$/, "");
  const apiBase = /\/v1$/i.test(normalized) ? normalized : `${normalized}/v1`;
  const serverOrigin = apiBase.replace(/\/v1$/i, "");
  return { apiBase, serverOrigin, hostPort: parsed.host };
}

/**
 * Parses a target spec string:
 *   openwhispr/cloud
 *   local/qwen3.5-4b-q4_k_m@http://127.0.0.1:18229
 *   local/http://127.0.0.1:18229
 *   groq/openai/gpt-oss-120b
 *   anthropic/claude-fable-5-2
 *   openai/gpt-6.2-astra
 *   gemini/gemini-3.6-flash
 *   openrouter/openai/gpt-4o-mini
 */
export function parseTargetSpec(rawSpec) {
  const spec = String(rawSpec || "").trim();
  const slash = spec.indexOf("/");
  if (slash === -1) {
    throw new Error(
      `Invalid target "${spec}". Expected "<provider>/<model>" (e.g. openwhispr/cloud, local/${ONBOARDING_LOCAL_ASSISTANT_MODEL}@${DEFAULT_LOCAL_URL}, groq/openai/gpt-oss-120b).`
    );
  }
  const provider = spec.slice(0, slash).toLowerCase();
  const rest = spec.slice(slash + 1);
  if (!rest) throw new Error(`Missing model in target "${spec}"`);

  if (provider === "openwhispr") {
    if (rest !== "cloud") {
      throw new Error(
        `Unsupported OpenWhispr target "${spec}". Only "openwhispr/cloud" is supported by /api/agent/stream.`
      );
    }
    return {
      id: "openwhispr/cloud",
      provider: "openwhispr",
      model: "cloud",
      mode: "openwhispr",
      contextTier: "hosted",
      toolHistory: "parts",
      supportsTools: true,
    };
  }

  if (provider === "local") {
    let model = ONBOARDING_LOCAL_ASSISTANT_MODEL;
    let rawUrl = process.env.EVAL_LOCAL_URL || DEFAULT_LOCAL_URL;
    if (/^https?:\/\//i.test(rest)) {
      rawUrl = rest;
      model = "auto";
    } else if (/@(?=https?:\/\/)/i.test(rest)) {
      const idx = rest.search(/@(?=https?:\/\/)/i);
      model = rest.slice(0, idx).trim() || ONBOARDING_LOCAL_ASSISTANT_MODEL;
      rawUrl = rest.slice(idx + 1).trim();
    } else if (rest.includes("@")) {
      const idx = rest.lastIndexOf("@");
      model = rest.slice(0, idx).trim();
      rawUrl = rest.slice(idx + 1).trim();
    } else {
      model = rest;
    }

    const { apiBase, serverOrigin, hostPort } = parseValidatedHttpUrl(rawUrl, spec);
    const defaultHost = new URL(DEFAULT_LOCAL_URL).host;
    const idSuffix = hostPort !== defaultHost ? `@${hostPort}` : "";
    const supportsTools = model === "auto" ? true : estimateLocalSupportsTools(model);
    return {
      id: `local/${model}${idSuffix}`,
      provider: "local",
      model,
      mode: "local",
      baseUrl: apiBase,
      serverOrigin,
      contextTier: "selfHosted",
      toolHistory: "text",
      supportsTools,
    };
  }

  const supportedByok = new Set([
    "openai",
    "anthropic",
    "groq",
    "gemini",
    "openrouter",
    "tinfoil",
    "corti",
  ]);
  if (!supportedByok.has(provider)) {
    throw new Error(`Unsupported target provider "${provider}" in "${spec}"`);
  }
  return {
    id: `${provider}/${rest}`,
    provider,
    model: rest,
    mode: "providers",
    ...(provider === "openrouter" ? { baseUrl: API_ENDPOINTS.OPENROUTER_BASE } : {}),
    contextTier: "hosted",
    toolHistory: "parts",
    supportsTools: true,
  };
}

export function estimateCostUsd(provider, model, inputTokens = 0, outputTokens = 0) {
  if (provider === "local") return 0;
  if (provider === "openwhispr") return null;
  const key = `${provider}/${model}`;
  const price = MODEL_PRICING_PER_M[key];
  if (!price) return null;
  const cost = (inputTokens / 1_000_000) * price.input + (outputTokens / 1_000_000) * price.output;
  return Number(cost.toFixed(6));
}

export function checkTargetCredentials(target) {
  if (target.provider === "openwhispr") {
    const { token, cookie } = resolveCloudConfig();
    if (!token && !cookie) {
      return {
        ready: false,
        reason: "Set EVAL_OPENWHISPR_TOKEN (or EVAL_OPENWHISPR_COOKIE) to target openwhispr/cloud",
      };
    }
    return { ready: true };
  }
  if (target.provider === "local") {
    return { ready: true };
  }
  const key = resolveEnvKey(target.provider);
  if (!key) {
    const envNames = (PROVIDER_KEY_ENVS[target.provider] ?? []).join(" / ");
    return { ready: false, reason: `Missing API key env (${envNames})` };
  }
  return { ready: true };
}
