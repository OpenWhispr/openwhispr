import i18n from "../../i18n";
import * as settingsStore from "../../stores/settingsStore";
import { getSettings, LLM_ENTERPRISE_POLICY_PROVIDER_IDS } from "../../stores/settingsStore";
import { usePolicyStore } from "../../stores/policyStore";
import type { EnterpriseTextProvider } from "../../models/ModelRegistry";
import type { InferenceScope } from "../../config/inferenceScopes";
import type { ManagedEnterpriseRequestContext } from "../../types/enterpriseIdentity";
import {
  effectiveSetupMode,
  getManagedScopeResolution,
  useEnterpriseIdentityStore,
} from "../../stores/enterpriseIdentityStore";
import {
  getManualEnterpriseCallSettings,
  type ManualEnterpriseCallSettings,
} from "./manualEnterpriseSettings";

export { getManualEnterpriseCallSettings };

const ENTERPRISE_SECRET_KEYS: Record<string, readonly string[]> = {
  bedrock: ["bedrockAccessKeyId", "bedrockSecretAccessKey", "bedrockSessionToken"],
  azure: ["azureApiKey"],
  vertex: ["vertexApiKey"],
};

export async function waitForEnterpriseSecretPublication(
  provider: string,
  settings?: EnterpriseCallSettings
): Promise<void> {
  if (settings?.managedContext) return;
  const wait = settingsStore.waitForSecretPublication as
    ((storeKey: string) => Promise<void>) | undefined;
  const keys = ENTERPRISE_SECRET_KEYS[provider];
  if (!wait || !keys) return;
  await Promise.all(keys.map((key) => wait(key)));
}

export type EnterpriseCallSettings =
  | (ManualEnterpriseCallSettings & { managedContext?: undefined })
  | { managedContext: ManagedEnterpriseRequestContext };

export function getEnterpriseCallSettings(
  provider: EnterpriseTextProvider,
  inferenceScope: InferenceScope
): EnterpriseCallSettings {
  const settings = getSettings();
  const resolution = getManagedScopeResolution(inferenceScope, settings.enterpriseSetupMode);
  if (resolution.kind === "error") {
    throw Object.assign(new Error(resolution.message), {
      code: resolution.code,
      messageKey: resolution.messageKey,
    });
  }
  if (resolution.kind !== "managed") {
    // A saved personal provider must not run when the managed desktop picker cannot offer it.
    if (
      usePolicyStore.getState().status === "managed" &&
      !LLM_ENTERPRISE_POLICY_PROVIDER_IDS.some((supportedId) => supportedId === provider)
    ) {
      throw Object.assign(new Error(i18n.t("common.policyAiProcessingRestricted")), {
        code: "POLICY_RESTRICTED",
        messageKey: "common.policyAiProcessingRestricted",
      });
    }
    // Anthropic runs only through the workspace's managed connection.
    if (provider === "anthropic") {
      throw Object.assign(new Error(i18n.t("common.policyAiProcessingRestricted")), {
        code: "POLICY_RESTRICTED",
        messageKey: "common.policyAiProcessingRestricted",
      });
    }
    return getManualEnterpriseCallSettings(provider, settings);
  }
  const managedState = useEnterpriseIdentityStore.getState();
  if (
    !managedState.config ||
    !managedState.accountId ||
    !managedState.workspaceId ||
    managedState.authGeneration == null
  ) {
    throw Object.assign(new Error(i18n.t("common.managedConfigUnavailable")), {
      code: "MANAGED_CONFIG_UNAVAILABLE",
      messageKey: "common.managedConfigUnavailable",
    });
  }
  if (provider === "anthropic" && resolution.provider !== "anthropic") {
    throw Object.assign(new Error(i18n.t("common.policyAiProcessingRestricted")), {
      code: "POLICY_RESTRICTED",
      messageKey: "common.policyAiProcessingRestricted",
    });
  }
  return {
    managedContext: {
      accountId: managedState.accountId,
      workspaceId: managedState.workspaceId,
      authGeneration: managedState.authGeneration,
      setupMode: effectiveSetupMode(settings.enterpriseSetupMode, inferenceScope),
      inferenceScope,
      provider: resolution.provider,
      generation: managedState.config.generation,
      providerVersion: resolution.record.version,
    },
  };
}
