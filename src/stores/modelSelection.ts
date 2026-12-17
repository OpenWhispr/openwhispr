import { pickDefaultModelId } from "../models/providerDefaultModel.ts";
import type { InferenceMode, ShareVisibility } from "../types/electron";
import type { SettingsState } from "./settingsStore";
import {
  listRunnableLocalModels,
  registryData as modelRegistryData,
} from "../models/registryData.js";
import { isUploadOnlyTranscriptionModel } from "../models/appTranscriptionProviders.js";
export function isKnownLocalModelId(scope: "llm" | "transcription", modelId: string): boolean {
  const sections =
    scope === "transcription"
      ? (["whisperModels", "parakeetModels"] as const)
      : (["localProviders"] as const);
  return sections.some((section) =>
    listRunnableLocalModels(section).some(([id]) => id === modelId)
  );
}
export interface LlmSelection {
  mode: InferenceMode;
  provider: string;
  model?: string;
}

export const ASSEMBLYAI_DICTATION_MODEL = "dictation";
export interface TranscriptionSelection {
  mode: InferenceMode;
  provider: string;
  model?: string;
}

export type TranscriptionPolicyContext = "dictation" | "meeting" | "upload";

export function getLocalTranscriptionModel(
  settings: SettingsState,
  context: TranscriptionPolicyContext
): string {
  const prefix = context === "dictation" ? "" : context;
  const read = (
    key: "localTranscriptionProvider" | "whisperModel" | "parakeetModel" | "cohereModel"
  ): string => {
    const contextKey = prefix ? `${prefix}${key[0].toUpperCase()}${key.slice(1)}` : key;
    return (settings[contextKey as keyof SettingsState] as string) || settings[key];
  };
  const provider = read("localTranscriptionProvider");
  return read(
        provider === "whisper"
          ? "whisperModel"
          : provider === "cohere"
            ? "cohereModel"
            : "parakeetModel"
      );
}

export function getTranscriptionSelection(
  settings: SettingsState,
  context: TranscriptionPolicyContext
): TranscriptionSelection {
  const localModel = getLocalTranscriptionModel(settings, context);
  if (context === "meeting") {
    return {
      model:
        settings.meetingTranscriptionMode === "providers"
          ? settings.meetingCloudTranscriptionModel || settings.cloudTranscriptionModel
          : localModel,
      mode: settings.meetingTranscriptionMode,
      provider: settings.meetingCloudTranscriptionProvider || settings.cloudTranscriptionProvider,
    };
  }
  if (context === "upload") {
    return {
      model:
        settings.uploadTranscriptionMode === "providers"
          ? settings.uploadCloudTranscriptionModel
          : localModel,
      mode: settings.uploadTranscriptionMode,
      provider: settings.uploadCloudTranscriptionProvider || settings.cloudTranscriptionProvider,
    };
  }
  return {
    model:
      settings.transcriptionMode === "providers" ? settings.cloudTranscriptionModel : localModel,
    mode: settings.transcriptionMode,
    provider: settings.cloudTranscriptionProvider,
  };
}

export function reconcileProviderSelection<T extends { id: string; disabled?: boolean }>(
  selectedProvider: string,
  allowedProviders: readonly T[]
): string | null {
  if (allowedProviders.some((provider) => provider.id === selectedProvider && !provider.disabled)) {
    return null;
  }
  return allowedProviders.find((provider) => !provider.disabled)?.id ?? null;
}

interface CloudProviderOption {
  id: string;
  defaultModel?: string;
  models?: ReadonlyArray<{ id: string }>;
}

// OpenRouter's speech-to-text catalog moves faster than the shortlist we ship,
// so a vendor-prefixed id is a real selection even when the registry does not
// list it; a bare id is another provider's leftover. Shared by the picker, the
// settings store and the request resolver so none of them resets what another
// keeps.
export function acceptsUnlistedTranscriptionModel(providerId: string, modelId: string): boolean {
  return providerId === "openrouter" && modelId.includes("/");
}

export function reconcileCloudProviderSelection({
  selectedProvider,
  selectedModel,
  allowedProviders,
  customAllowed,
  hasCustomUrl,
}: {
  selectedProvider: string;
  selectedModel: string;
  allowedProviders: readonly CloudProviderOption[];
  customAllowed: boolean;
  hasCustomUrl: boolean;
}): { provider: string; model: string } | null {
  if (selectedProvider === "custom" && customAllowed) return null;
  const selected = allowedProviders.find((provider) => provider.id === selectedProvider);
  if (selected) {
    if (
      !selected.models?.length ||
      selected.models.some((model) => model.id === selectedModel) ||
      // An upload-only model is listed, so the unlisted pass-through must not
      // keep it on a screen that leaves it out.
      (acceptsUnlistedTranscriptionModel(selected.id, selectedModel) &&
        !isUploadOnlyTranscriptionModel(selected.id, selectedModel))
    ) {
      return null;
    }
    return { provider: selected.id, model: pickDefaultModelId(selected) };
  }
  if (hasCustomUrl && customAllowed) {
    return { provider: "custom", model: selectedModel || "whisper-1" };
  }
  const first = allowedProviders[0];
  if (!first) {
    return customAllowed ? { provider: "custom", model: selectedModel || "whisper-1" } : null;
  }
  return { provider: first.id, model: pickDefaultModelId(first) };
}
