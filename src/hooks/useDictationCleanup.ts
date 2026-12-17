import { ASSEMBLYAI_DICTATION_MODEL, resolveByokModel } from "../helpers/transcriptionRoute";
import { useRegistryVersion } from "./useRegistryVersion";
import { useSettingsStore } from "../stores/settingsStore";

export function useAssemblyAiDictationCleanup() {
  useRegistryVersion();
  return useSettingsStore(
    (s) =>
      s.transcriptionMode === "providers" &&
      !s.useLocalWhisper &&
      s.cloudTranscriptionProvider === "assemblyai" &&
      resolveByokModel("assemblyai", s.cloudTranscriptionModel) === ASSEMBLYAI_DICTATION_MODEL
  );
}

export function useGeminiSmartDictationCleanup() {
  return useSettingsStore(
    (s) =>
      s.transcriptionMode === "providers" &&
      !s.useLocalWhisper &&
      s.cloudTranscriptionProvider === "gemini" &&
      s.geminiTranscriptionMode === "smart"
  );
}
