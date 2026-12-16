import {
  getEffectiveCleanupModel,
  getSettings,
  isCloudCleanupMode,
  selectPolicyEffectiveSettings,
  selectResolvedLLMConfig,
  useSettingsStore,
} from "../../stores/settingsStore";
import { usePolicyStore } from "../../stores/policyStore";
import { getManagedScopeResolution } from "../../stores/enterpriseIdentityStore";

// Tone & Style only changes what cleanup writes, so its entry points turn
// cleanup on and check that it can run.
export function turnOnDictationCleanup() {
  useSettingsStore.getState().updateCleanupSettings({ useCleanupModel: true });
}

// Turning cleanup on doesn't give it a model; Cloud needs none.
export function dictationCleanupHasModel() {
  return !!getEffectiveCleanupModel() || isCloudCleanupMode();
}

export function hasCleanupModelForTransforms(): boolean {
  const settings = selectPolicyEffectiveSettings(getSettings(), usePolicyStore.getState());
  const managed = getManagedScopeResolution("dictationCleanup", settings.enterpriseSetupMode);
  if (managed.kind === "managed") return Boolean(managed.model?.trim());
  if (managed.kind === "error") return false;
  if (isCloudCleanupMode()) return true;
  const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
  return Boolean(cleanup.model?.trim());
}
