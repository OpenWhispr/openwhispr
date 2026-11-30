import { getRunnableSpeechModel } from "../models/registryData";
import { resolveMeetingLocalModel } from "./meetingTranscriptionRouting";
import { getManagedTranscriptionResolution } from "../services/managedTranscription";
import {
  isAudioFeatureAllowed,
  isLocalModelAllowedByPolicy,
  getLocalTranscriptionModel,
  type PolicyDecisionSnapshot,
} from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import { getSettings, type SettingsState } from "../stores/settingsStore";
import type {
  LocalTranscriptionProvider,
  ParakeetCheckResult,
  WhisperModelResult,
} from "../types/electron";
import { getBaseLanguageCode, WHISPER_LANGUAGES } from "../utils/languageSupport";

const whisperLanguages = [...WHISPER_LANGUAGES].filter((code) => !code.includes("-"));

export interface MeetingRecoveryCandidate {
  provider: LocalTranscriptionProvider;
  modelId: string;
  name: string;
  languages: readonly string[];
  usedForDictation: boolean;
  recommended: boolean;
}

function activeDictationModel(settings: SettingsState): string | undefined {
  if (
    !settings.useLocalWhisper ||
    settings.policyBlockedLocalScopes?.includes("dictation") ||
    getManagedTranscriptionResolution("batch")
  )
    return;
  const saved = getLocalTranscriptionModel(settings, "dictation");
  if (saved || settings.localTranscriptionProvider === "cohere") return saved;
  return resolveMeetingLocalModel({
    localProvider: settings.localTranscriptionProvider,
    whisperModel: settings.whisperModel,
    parakeetModel: settings.parakeetModel,
    cohereModel: settings.cohereModel,
  });
}

function describeCandidate(
  engine: "whisper" | "parakeet",
  modelId: string,
  capability: Pick<ParakeetCheckResult, "working" | "supported" | "runtimes">,
  settings: SettingsState,
  policy: PolicyDecisionSnapshot,
  dictationModelId?: string
): MeetingRecoveryCandidate | null {
  const sherpa = engine === "parakeet" ? getRunnableSpeechModel("parakeetModels", modelId) : null;
  const info = engine === "whisper" ? getRunnableSpeechModel("whisperModels", modelId) : sherpa;
  if (!info || !capability.working || capability.supported === false) return null;
  if (sherpa && capability.runtimes?.[sherpa.runtime ?? "offline"] === false) return null;
  if (!isLocalModelAllowedByPolicy(policy, "transcription", modelId)) return null;

  const language = getBaseLanguageCode(settings.preferredLanguage);
  const languages = sherpa?.supportedLanguages ?? whisperLanguages;
  if (language && !languages.includes(language)) return null;
  const provider = sherpa
    ? sherpa.modelType === "cohere-transcribe"
      ? "cohere"
      : "nvidia"
    : "whisper";
  return {
    modelId,
    provider,
    name: info.name,
    languages,
    usedForDictation:
      settings.localTranscriptionProvider === provider && modelId === dictationModelId,
    recommended: info.recommended === true,
  };
}

function installed(result: WhisperModelResult): boolean {
  if (!result.success) throw new Error("Could not check installed speech models");
  return result.downloaded && !result.isInstalling && !result.isDownloading;
}

export async function loadMeetingRecoveryCandidates(
  originalModelId?: string
): Promise<MeetingRecoveryCandidate[]> {
  const api = window.electronAPI;
  const [whisper, parakeet] = await Promise.allSettled([
    Promise.all([api.listWhisperModels(), api.checkWhisperInstallation()]),
    Promise.all([api.listParakeetModels(), api.checkParakeetInstallation()]),
  ]);
  const settings = getSettings();
  const policy = usePolicyStore.getState();
  if (!isAudioFeatureAllowed(policy, "meeting") || getManagedTranscriptionResolution("realtime"))
    return [];
  const candidates: MeetingRecoveryCandidate[] = [];
  const dictationModelId = activeDictationModel(settings);
  const savedIds = new Set([dictationModelId, originalModelId]);
  let incomplete = false;
  for (const [engine, inventory, checkStatus] of [
    ["whisper", whisper, api.checkModelStatus],
    ["parakeet", parakeet, api.checkParakeetModelStatus],
  ] as const) {
    if (inventory.status === "rejected" || !inventory.value[0].success) {
      incomplete = true;
      continue;
    }
    const [list, capability] = inventory.value;
    const listed = new Map(list.models.map((row) => [row.model, row] as const));
    for (const modelId of new Set([...listed.keys(), ...savedIds])) {
      if (!modelId) continue;
      const row = listed.get(modelId);
      const candidate = describeCandidate(
        engine,
        modelId,
        capability,
        settings,
        policy,
        dictationModelId
      );
      if (!candidate) continue;
      // Retired selections disappear from the offered inventory even while their files can run.
      if (!row && modelId !== originalModelId && !candidate.usedForDictation) continue;
      try {
        if (installed(row ?? (await checkStatus(modelId)))) candidates.push(candidate);
      } catch {
        incomplete = true;
      }
    }
  }
  if (incomplete && !candidates.length) throw new Error("Could not check installed speech models");
  return candidates.sort(
    (first, second) =>
      Number(second.modelId === originalModelId) - Number(first.modelId === originalModelId) ||
      Number(second.usedForDictation) - Number(first.usedForDictation) ||
      Number(second.recommended) - Number(first.recommended)
  );
}

export async function isMeetingRecoveryCandidateEligible(
  provider: LocalTranscriptionProvider,
  modelId: string
): Promise<boolean> {
  const api = window.electronAPI;
  const whisper = provider === "whisper";
  const [status, engine] = await Promise.all(
    whisper
      ? ([api.checkModelStatus(modelId), api.checkWhisperInstallation()] as const)
      : ([api.checkParakeetModelStatus(modelId), api.checkParakeetInstallation()] as const)
  );
  if (!installed(status)) return false;
  const policy = usePolicyStore.getState();
  if (!isAudioFeatureAllowed(policy, "meeting") || getManagedTranscriptionResolution("realtime"))
    return false;
  return (
    describeCandidate(whisper ? "whisper" : "parakeet", modelId, engine, getSettings(), policy)
      ?.provider === provider
  );
}
