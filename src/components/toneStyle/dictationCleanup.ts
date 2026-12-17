import {
  getEffectiveCleanupModel,
  getSettings,
  isCloudCleanupMode,
  selectIsCloudCleanupMode,
  selectResolvedLLMConfig,
  useSettingsStore,
} from "../../stores/settingsStore";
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
  // getSettings() already applies the active policy overlay.
  const settings = getSettings();
  const managed = getManagedScopeResolution("dictationCleanup", settings.enterpriseSetupMode);
  if (managed.kind === "managed") return Boolean(managed.model?.trim());
  if (managed.kind === "error") return false;
  const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
  if (cleanup.mode === "openwhispr") {
    return selectIsCloudCleanupMode(settings);
  }
  if (cleanup.mode === "self-hosted") {
    return Boolean(cleanup.remoteUrl?.trim());
  }
  return Boolean(cleanup.model?.trim());
}
