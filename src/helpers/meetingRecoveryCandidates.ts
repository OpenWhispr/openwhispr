import { getRunnableSpeechModel } from "../models/registryData";
import { resolveMeetingLocalModel } from "./meetingTranscriptionRouting";
import { resolveSherpaModelLanguage } from "./sherpaModelLanguage.js";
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
  capability: Pick<
    ParakeetCheckResult,
    "working" | "supported" | "runtimes" | "cohereOnnxSupported"
  >,
  settings: SettingsState,
  policy: PolicyDecisionSnapshot,
  dictationModelId?: string
): MeetingRecoveryCandidate | null {
  const sherpa = engine === "parakeet" ? getRunnableSpeechModel("parakeetModels", modelId) : null;
  const info = engine === "whisper" ? getRunnableSpeechModel("whisperModels", modelId) : sherpa;
  if (!info || capability.supported === false) return null;
  if (sherpa?.modelType === "cohere-transcribe-v2") {
    if (capability.cohereOnnxSupported === false) return null;
  } else {
    if (!capability.working) return null;
    if (sherpa && capability.runtimes?.[sherpa.runtime ?? "offline"] === false) return null;
  }
  if (!isLocalModelAllowedByPolicy(policy, "transcription", modelId)) return null;

  const language = getBaseLanguageCode(settings.preferredLanguage);
  const fixedLanguage = resolveSherpaModelLanguage(sherpa, language);
  const languages: readonly string[] = fixedLanguage
    ? [fixedLanguage]
    : (sherpa?.supportedLanguages ?? whisperLanguages);
  const expectedLanguages = language ? [language] : settings.spokenLanguages;
  if (
    expectedLanguages.some((code) => {
      const base = typeof code === "string" && getBaseLanguageCode(code.toLowerCase());
      return base && !languages.includes(base);
    })
  )
    return null;
  const provider = sherpa
    ? sherpa.modelType === "cohere-transcribe" || sherpa.modelType === "cohere-transcribe-v2"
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

type MeetingEngineCapability = Pick<ParakeetCheckResult, "working" | "supported" | "runtimes">;
type MeetingDecoder = "whisper" | "offline" | "online";

function meetingDecoder(provider: LocalTranscriptionProvider, modelId: string): MeetingDecoder {
  return provider === "whisper"
    ? "whisper"
    : (getRunnableSpeechModel("parakeetModels", modelId)?.runtime ?? "offline");
}

function checkDecoderLaunch(decoder: MeetingDecoder): Promise<MeetingEngineCapability> {
  return decoder === "whisper"
    ? window.electronAPI.checkWhisperInstallation(true)
    : window.electronAPI.checkParakeetInstallation(decoder);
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
  const decoders = candidates.map(({ provider, modelId }) => meetingDecoder(provider, modelId));
  const uniqueDecoders = [...new Set(decoders)];
  const launches = await Promise.allSettled(uniqueDecoders.map(checkDecoderLaunch));
  const working = uniqueDecoders.filter((decoder, index) => {
    const launch = launches[index];
    if (launch.status === "rejected") {
      incomplete = true;
      return false;
    }
    const capability = launch.value;
    return (
      capability.working &&
      capability.supported !== false &&
      (decoder === "whisper" || capability.runtimes?.[decoder] !== false)
    );
  });
  const runnable = candidates.filter((_candidate, index) => working.includes(decoders[index]));
  if (incomplete && !runnable.length) throw new Error("Could not check installed speech models");
  return runnable.sort(
    (first, second) =>
      Number(second.modelId === originalModelId) - Number(first.modelId === originalModelId) ||
      Number(second.usedForDictation) - Number(first.usedForDictation) ||
      Number(second.recommended) - Number(first.recommended)
  );
}

export async function checkMeetingRecoveryInstallation(
  provider: LocalTranscriptionProvider,
  modelId: string
): Promise<MeetingEngineCapability | null> {
  const api = window.electronAPI;
  const status = await (provider === "whisper"
    ? api.checkModelStatus(modelId)
    : api.checkParakeetModelStatus(modelId));
  return installed(status) ? checkDecoderLaunch(meetingDecoder(provider, modelId)) : null;
}

export function isMeetingRecoveryCandidateEligible(
  provider: LocalTranscriptionProvider,
  modelId: string,
  capability: MeetingEngineCapability | null
): boolean {
  if (!capability) return false;
  const policy = usePolicyStore.getState();
  if (!isAudioFeatureAllowed(policy, "meeting") || getManagedTranscriptionResolution("realtime"))
    return false;
  return (
    describeCandidate(
      provider === "whisper" ? "whisper" : "parakeet",
      modelId,
      capability,
      getSettings(),
      policy
    )?.provider === provider
  );
}
