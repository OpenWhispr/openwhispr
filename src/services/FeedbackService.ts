import i18n from "../i18n";
import { describeEngine, describeOs, type FeedbackDiagnostics } from "../lib/support";
import { getLocalTranscriptionModel } from "../stores/modelSelection";
import { selectResolvedLLMConfig, useSettingsStore } from "../stores/settingsStore";
export async function collectFeedbackDiagnostics(): Promise<FeedbackDiagnostics> {
  const settings = useSettingsStore.getState();
  const version = await window.electronAPI?.getAppVersion?.().catch(() => null);
  const local = settings.transcriptionMode === "local";
  return {
    appVersion: version?.version,
    os: window.electronAPI?.getSystemInfo
      ? describeOs(window.electronAPI.getSystemInfo())
      : undefined,
    locale: i18n.language,
    transcription: describeEngine({
      mode: settings.transcriptionMode,
      provider: local ? settings.localTranscriptionProvider : settings.cloudTranscriptionProvider,
      model: local
        ? getLocalTranscriptionModel(settings, "dictation")
        : settings.cloudTranscriptionModel,
    }),
    cleanup: settings.useCleanupModel
      ? describeEngine(selectResolvedLLMConfig(settings, "dictationCleanup"))
      : "off",
  };
}
