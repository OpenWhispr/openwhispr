import * as settingsStore from "../../stores/settingsStore";
import { getSettings } from "../../stores/settingsStore";
import type { EnterpriseTextProvider } from "../../models/ModelRegistry";
import type { InferenceScope } from "../../config/inferenceScopes";


const ENTERPRISE_SECRET_KEYS: Record<string, readonly string[]> = {
  bedrock: ["bedrockAccessKeyId", "bedrockSecretAccessKey", "bedrockSessionToken"],
  azure: ["azureApiKey"],
  vertex: ["vertexApiKey"],
};

export async function waitForEnterpriseSecretPublication(
  provider: string,
  settings?: EnterpriseCallSettings
): Promise<void> {
  const wait = settingsStore.waitForSecretPublication as
    ((storeKey: string) => Promise<void>) | undefined;
  const keys = ENTERPRISE_SECRET_KEYS[provider];
  if (!wait || !keys) return;
  await Promise.all(keys.map((key) => wait(key)));
}

export type EnterpriseCallSettings =
{
      apiKey: string;
      bedrockRegion: string;
      bedrockProfile: string;
      bedrockAccessKeyId: string;
      bedrockSecretAccessKey: string;
      bedrockSessionToken: string;
      azureEndpoint: string;
      azureApiVersion: string;
      vertexProject: string;
      vertexLocation: string;
    };

export function getEnterpriseCallSettings(
  provider: EnterpriseTextProvider,
  inferenceScope: InferenceScope
): EnterpriseCallSettings {
  const s = getSettings();
  return {
    apiKey: provider === "azure" ? s.azureApiKey : provider === "vertex" ? s.vertexApiKey : "",
    bedrockRegion: s.bedrockRegion,
    bedrockProfile: s.bedrockProfile,
    bedrockAccessKeyId: s.bedrockAccessKeyId,
    bedrockSecretAccessKey: s.bedrockSecretAccessKey,
    bedrockSessionToken: s.bedrockSessionToken,
    azureEndpoint: s.azureEndpoint,
    azureApiVersion: s.azureApiVersion,
    vertexProject: s.vertexProject,
    vertexLocation: s.vertexLocation,

  };
}
