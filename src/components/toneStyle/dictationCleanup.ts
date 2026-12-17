import {
  getEffectiveCleanupModel,
  getSettings,
  isCloudCleanupMode,
  selectIsCloudCleanupMode,
  selectResolvedLLMConfig,
  useSettingsStore,
} from "../../stores/settingsStore";
import { getManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { runsOnlyDictationCleanup } from "../../config/cleanupPromptProfiles";
import { resolveModeReachability } from "../../helpers/dictationRouting.js";

// Tone & Style only changes what cleanup writes, so its entry points turn
// cleanup on and check that it can run.
export function turnOnDictationCleanup() {
  useSettingsStore.getState().updateCleanupSettings({ useCleanupModel: true });
}

// Turning cleanup on doesn't give it a model; Cloud needs none.
export function dictationCleanupHasModel() {
  return !!getEffectiveCleanupModel() || isCloudCleanupMode();
}

/** Why transforms can't run on the Dictation Cleanup model, as a message key; null when they can. */
export function getTransformModelIssue(): string | null {
  const settings = getSettings();
  const managed = getManagedScopeResolution("dictationCleanup", settings.enterpriseSetupMode);
  if (managed.kind === "error") return managed.messageKey;
  if (selectIsCloudCleanupMode(settings)) return null;

  const { mode, provider, model, cloudBaseUrl, remoteUrl } = selectResolvedLLMConfig(
    settings,
    "dictationCleanup"
  );
  if (mode === "openwhispr" && !settings.isSignedIn) return "hooks.audioRecording.cleanupSignedOut";
  if (settings.policyBlockedLocalScopes?.includes("dictationCleanup")) {
    return "models.policy.modelBlocked";
  }
  if (mode === "local" && runsOnlyDictationCleanup(model)) {
    return "transforms.errors.cleanupOnlyModel";
  }
  const isSelfHosted = mode === "self-hosted" && !!remoteUrl?.trim();
  const hasEndpoint = mode !== "providers" || provider !== "custom" || !!cloudBaseUrl?.trim();
  return hasEndpoint &&
    resolveModeReachability({ mode, provider, model, isCloud: false, isSelfHosted })
    ? null
    : "transforms.errors.noModel";
}

// Small local models often ignore a style in the user's words, and OpenWhispr's
// own are trained on the preset tones alone.
export function cleanupRunsOnLocalModel() {
  const settings = getSettings();
  const { mode, model } = selectResolvedLLMConfig(settings, "dictationCleanup");
  return settings.useCleanupModel && mode === "local" && !!model;
}
