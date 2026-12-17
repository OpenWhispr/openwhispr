import {
  getEffectiveCleanupModel,
  getSettings,
  isCloudCleanupMode,
  selectResolvedLLMConfig,
  useSettingsStore,
} from "../../stores/settingsStore";

// Tone & Style only changes what cleanup writes, so its entry points turn
// cleanup on and check that it can run.
export function turnOnDictationCleanup() {
  useSettingsStore.getState().updateCleanupSettings({ useCleanupModel: true });
}

// Turning cleanup on doesn't give it a model; Cloud needs none.
export function dictationCleanupHasModel() {
  return !!getEffectiveCleanupModel() || isCloudCleanupMode();
}

// Small local models often ignore a style in the user's words, and OpenWhispr's
// own are trained on the preset tones alone.
export function cleanupRunsOnLocalModel() {
  const settings = getSettings();
  const { mode, model } = selectResolvedLLMConfig(settings, "dictationCleanup");
  return settings.useCleanupModel && mode === "local" && !!model;
}
