import type { EnterpriseProvider } from "../../models/ModelRegistry";
import type { SettingsState } from "../../stores/settingsStore";

export type ManualEnterpriseCallSettings =
  | Pick<
      SettingsState,
      | "bedrockRegion"
      | "bedrockProfile"
      | "bedrockAccessKeyId"
      | "bedrockSecretAccessKey"
      | "bedrockSessionToken"
    >
  | (Pick<SettingsState, "azureEndpoint" | "azureApiVersion" | "azureApiKey"> & { apiKey: string })
  | (Pick<SettingsState, "vertexProject" | "vertexLocation" | "vertexApiKey"> & { apiKey: string });

type BedrockSettingsInput = Pick<
  SettingsState,
  | "bedrockAuthMode"
  | "bedrockRegion"
  | "bedrockProfile"
  | "bedrockAccessKeyId"
  | "bedrockSecretAccessKey"
  | "bedrockSessionToken"
>;
type AzureSettingsInput = Pick<SettingsState, "azureEndpoint" | "azureApiVersion" | "azureApiKey">;
type VertexSettingsInput = Pick<
  SettingsState,
  "vertexAuthMode" | "vertexProject" | "vertexLocation" | "vertexApiKey"
>;

export function getManualEnterpriseCallSettings(
  provider: "bedrock",
  settings: BedrockSettingsInput
): ManualEnterpriseCallSettings;
export function getManualEnterpriseCallSettings(
  provider: "azure",
  settings: AzureSettingsInput
): ManualEnterpriseCallSettings;
export function getManualEnterpriseCallSettings(
  provider: "vertex",
  settings: VertexSettingsInput
): ManualEnterpriseCallSettings;
export function getManualEnterpriseCallSettings(
  provider: EnterpriseProvider,
  settings: SettingsState
): ManualEnterpriseCallSettings;
export function getManualEnterpriseCallSettings(
  provider: EnterpriseProvider,
  settings: BedrockSettingsInput | AzureSettingsInput | VertexSettingsInput | SettingsState
): ManualEnterpriseCallSettings {
  switch (provider) {
    case "bedrock": {
      const s = settings as BedrockSettingsInput;
      const useKeys = s.bedrockAuthMode === "keys";
      return {
        bedrockRegion: s.bedrockRegion,
        bedrockProfile: s.bedrockAuthMode === "sso" ? s.bedrockProfile : "",
        bedrockAccessKeyId: useKeys ? s.bedrockAccessKeyId : "",
        bedrockSecretAccessKey: useKeys ? s.bedrockSecretAccessKey : "",
        bedrockSessionToken: useKeys ? s.bedrockSessionToken : "",
      };
    }
    case "azure": {
      const s = settings as AzureSettingsInput;
      return {
        azureEndpoint: s.azureEndpoint,
        azureApiVersion: s.azureApiVersion,
        azureApiKey: s.azureApiKey,
        apiKey: s.azureApiKey,
      };
    }
    case "vertex": {
      const s = settings as VertexSettingsInput;
      const apiKey = s.vertexAuthMode === "apikey" ? s.vertexApiKey : "";
      return {
        vertexProject: s.vertexProject,
        vertexLocation: s.vertexLocation,
        vertexApiKey: apiKey,
        apiKey,
      };
    }
  }
}
