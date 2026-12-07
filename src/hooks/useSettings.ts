import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  useSettingsStore,
  initializeSettings,
  selectLocalServerPrefs,
} from "../stores/settingsStore";
import logger from "../utils/logger";
import { subscribeAgentNameChanges } from "../utils/agentName";
import { getCleanupSystemPrompt } from "../config/prompts";
import { getCleanupLanguageContext } from "../utils/chineseScript";
import { getLlmDictionaryWords, type Snippet } from "../utils/snippets";
import { useLocalStorage } from "./useLocalStorage";
import type {
  ChineseScriptPreference,
  LocalTranscriptionProvider,
  InferenceMode,
  SelfHostedType,
} from "../types/electron";
import type { SharedHintWords } from "../utils/sharedDictionaryHints";
import {
  effectiveAudioRetentionDays,
  effectiveLocalHistoryEnabled,
  isLocalHistoryPolicyResolved,
  isPolicySettled,
} from "../stores/policyRules";
import { useEnterpriseIdentityStore } from "../stores/enterpriseIdentityStore";
import { usePolicyStore } from "../stores/policyStore";
import { usePolicySnapshot } from "./usePolicy";

export interface TranscriptionSettings {
  uiLanguage: string;
  useLocalWhisper: boolean;
  whisperModel: string;
  localTranscriptionProvider: LocalTranscriptionProvider;
  parakeetModel: string;
  cohereModel: string;
  allowOpenAIFallback: boolean;
  allowLocalFallback: boolean;
  fallbackWhisperModel: string;
  preferredLanguage: string;
  /** When transcription language is Auto, force Chinese output script. See #975. */
  chineseScriptPreference: ChineseScriptPreference;
  cloudTranscriptionProvider: string;
  cloudTranscriptionModel: string;
  cloudTranscriptionBaseUrl?: string;
  cloudTranscriptionMode: string;
  transcriptionMode: InferenceMode;
  remoteTranscriptionType: SelfHostedType;
  remoteTranscriptionUrl: string;
  remoteTranscriptionModel: string;
  customDictionary: string[];
  snippets: Snippet[];
  // Teammates' words, already filtered to what may reach the prompt (see selectSharedHintWords).
  sharedDictionaryHints: SharedHintWords;
  assemblyAiStreaming: boolean;
  showTranscriptionPreview: boolean;
}

export interface CleanupSettings {
  autoGenerateNoteTitle: boolean;
  useCleanupModel: boolean;
  useDictationAgent: boolean;
  cleanupModel: string;
  cleanupProvider: string;
  cleanupCloudBaseUrl?: string;
  cleanupCloudMode: string;
  cleanupMode: InferenceMode;
  cleanupRemoteUrl: string;
}

export interface HotkeySettings {
  dictationKey: string;
  /** Hotkeys actually registered by the main process (may be a subset of
   * dictationKey, e.g. primary-only on GNOME/KDE/Hyprland). Display-only. */
  activeDictationKey: string | null;
  meetingKey: string;
  voiceAgentKey: string;
  meetingHotkeyLayoutMode: "side-panel" | "full-width";
  activationMode: "tap" | "push";
}

export interface OnboardingSettings {
  onboardingUseCases: string[];
  onboardingUseCaseNote: string;
  spokenLanguages: string[];
}

export interface MicrophoneSettings {
  microphoneSelectionMode: "system" | "built-in" | "specific";
  preferBuiltInMic: boolean;
  selectedMicDeviceId: string;
  selectedMicDeviceLabel: string;
  micWarmHoldSeconds: number;
}

export interface ApiKeySettings {
  openaiApiKey: string;
  anthropicApiKey: string;
  geminiApiKey: string;
  groqApiKey: string;
  xaiApiKey: string;
  mistralApiKey: string;
  sarvamApiKey: string;
  openrouterApiKey: string;
  cortiClientId: string;
  cortiClientSecret: string;
  cortiApiKey: string;
  tinfoilApiKey: string;
  deepgramApiKey: string;
  assemblyaiApiKey: string;
  elevenlabsApiKey: string;
  cohereApiKey: string;
  customTranscriptionApiKey: string;
  cleanupCustomApiKey: string;
}

export interface PrivacySettings {
  cloudBackupEnabled: boolean;
  insightsSyncEnabled: boolean;
  telemetryEnabled: boolean;
  audioRetentionDays: number;
  transcriptRetentionDays: number;
  dataRetentionEnabled: boolean;
  saveDiscardedTranscriptions: boolean;
}

export interface ThemeSettings {
  theme: "light" | "dark" | "auto";
}

export interface ChatAgentSettings {
  chatAgentModel: string;
  chatAgentProvider: string;
  chatAgentCloudMode: string;
  chatAgentMode: InferenceMode;
  chatAgentCloudBaseUrl: string;
  chatAgentRemoteUrl: string;
  chatAgentCustomApiKey: string;
}

interface AutoLearnCorrectionsValue {
  autoLearnCorrections: boolean;
  setAutoLearnCorrections: (enabled: boolean) => void;
}

const AutoLearnCorrectionsContext = createContext<AutoLearnCorrectionsValue | null>(null);

function useSettingsLifecycle(): AutoLearnCorrectionsValue {
  const applyCustomDictionaryFromExternal = useSettingsStore(
    (settings) => settings.applyCustomDictionaryFromExternal
  );
  const applySnippetsFromExternal = useSettingsStore(
    (settings) => settings.applySnippetsFromExternal
  );

  // One-time initialization: sync API keys, dictation key, activation mode,
  // UI language, and dictionary from the main process / SQLite.
  useEffect(() => {
    initializeSettings().catch((err) => {
      logger.warn(
        "Failed to initialize settings store",
        { error: (err as Error).message },
        "settings"
      );
    });
  }, []);

  useEffect(subscribeAgentNameChanges, []);

  // Refresh the in-memory store from main-process broadcasts (auto-learn, sync
  // pulls) without re-triggering a sync — that would loop, since pulls emit the
  // broadcast. Writes that must sync go through setCustomDictionary instead.
  useEffect(() => {
    if (typeof window === "undefined" || !window.electronAPI?.onDictionaryUpdated) return;
    return window.electronAPI.onDictionaryUpdated((words: string[]) => {
      if (Array.isArray(words)) applyCustomDictionaryFromExternal(words);
    });
  }, [applyCustomDictionaryFromExternal]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.electronAPI?.onSnippetsUpdated) return;
    return window.electronAPI.onSnippetsUpdated((snippets: Snippet[]) => {
      if (Array.isArray(snippets)) applySnippetsFromExternal(snippets);
    });
  }, [applySnippetsFromExternal]);

  // Auto-learn corrections from user edits in external apps
  const [autoLearnCorrections, setAutoLearnCorrectionsRaw] = useLocalStorage(
    "autoLearnCorrections",
    true,
    {
      serialize: String,
      deserialize: (value: string) => value !== "false",
    }
  );
  useEffect(() => {
    window.electronAPI?.setAutoLearnEnabled?.(autoLearnCorrections);
  }, [autoLearnCorrections]);

  // Retention periods are enforced by the main process cleanup sweep
  const audioRetentionDays = useSettingsStore((settings) => settings.audioRetentionDays);
  const transcriptRetentionDays = useSettingsStore((settings) => settings.transcriptRetentionDays);
  const dataRetentionEnabled = useSettingsStore((settings) => settings.dataRetentionEnabled);
  const enforcedAudioRetentionDays = usePolicyStore((policyState) =>
    effectiveAudioRetentionDays(policyState, audioRetentionDays)
  );
  // Sent alongside the periods because the main process reconstructs Insights
  // history from stored transcripts, and that must answer to the same switch.
  const enforcedDataRetentionEnabled = usePolicyStore((policyState) =>
    effectiveLocalHistoryEnabled(policyState, dataRetentionEnabled)
  );
  // Reported alongside the value because history reconstruction reads that
  // switch as consent, and until the policy settles it is only a default.
  const localHistoryPolicyResolved = usePolicyStore(isLocalHistoryPolicyResolved);
  useEffect(() => {
    window.electronAPI?.syncRetentionSettings?.({
      audioRetentionDays: enforcedAudioRetentionDays,
      transcriptRetentionDays,
      dataRetentionEnabled: enforcedDataRetentionEnabled,
      localHistoryPolicyResolved,
    });
  }, [
    enforcedAudioRetentionDays,
    transcriptRetentionDays,
    enforcedDataRetentionEnabled,
    localHistoryPolicyResolved,
  ]);

  // Sync startup pre-warming preferences to main process. Every window sends
  // policy-effective local models for all scopes before main decides to stop the shared server.
  const useLocalWhisper = useSettingsStore((settings) => settings.useLocalWhisper);
  const localTranscriptionProvider = useSettingsStore(
    (settings) => settings.localTranscriptionProvider
  );
  const whisperModel = useSettingsStore((settings) => settings.whisperModel);
  const parakeetModel = useSettingsStore((settings) => settings.parakeetModel);
  const cohereModel = useSettingsStore((settings) => settings.cohereModel);
  const preferredLanguage = useSettingsStore((settings) => settings.preferredLanguage);
  const keepLocalModelLoaded = useSettingsStore((settings) => settings.keepLocalModelLoaded);
  const policySnapshot = usePolicySnapshot();
  const localServerPrefs = useSettingsStore(
    useShallow((state) => selectLocalServerPrefs(state, policySnapshot))
  );
  // Also observe managed route changes, which change these prefs without a settings
  // write, so assigning or removing a managed provider updates the main process.
  useEnterpriseIdentityStore(
    useShallow(() => selectLocalServerPrefs(useSettingsStore.getState(), policySnapshot))
  );
  const localCleanupPrompt = useSettingsStore((state) => {
    if (
      !localServerPrefs.useCleanupModel ||
      localServerPrefs.cleanupMode !== "local" ||
      !localServerPrefs.cleanupModel
    ) {
      return undefined;
    }
    const sourceLanguage =
      state.useDictationTranslation && state.translationTargetLanguage?.trim()
        ? state.translationSourceLanguage
        : state.preferredLanguage;
    const { language, cleanupScript } = getCleanupLanguageContext(
      sourceLanguage,
      state.chineseScriptPreference
    );
    return getCleanupSystemPrompt(
      state.agentName,
      getLlmDictionaryWords(state, { includeTriggers: true }),
      language,
      state.uiLanguage || "en",
      null,
      cleanupScript
    );
  });
  const policySettled = isPolicySettled(policySnapshot);
  // A sign-out before the policy fetch starts leaves the policy idle, so only
  // the cleared account scope says this window's deferred sync can now apply.
  const [signOuts, setSignOuts] = useState(0);
  useEffect(
    () =>
      window.electronAPI?.onActiveAccountScopeChanged?.((scope) => {
        if (!scope) setSignOuts((count) => count + 1);
      }),
    []
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.electronAPI?.syncStartupPreferences) return;

    const model =
      localTranscriptionProvider === "nvidia"
        ? parakeetModel
        : localTranscriptionProvider === "cohere"
          ? cohereModel
          : whisperModel;
    window.electronAPI
      .syncStartupPreferences({
        useLocalWhisper,
        localTranscriptionProvider,
        model: model || undefined,
        language: preferredLanguage || undefined,
        ...localServerPrefs,
        localCleanupPrompt,
        keepLocalModelLoaded,
        policySettled,
      })
      .catch((err) =>
        logger.warn(
          "Failed to sync startup preferences",
          { error: (err as Error).message },
          "settings"
        )
      );
  }, [
    useLocalWhisper,
    localTranscriptionProvider,
    whisperModel,
    parakeetModel,
    cohereModel,
    preferredLanguage,
    localServerPrefs,
    localCleanupPrompt,
    keepLocalModelLoaded,
    policySettled,
    signOuts,
  ]);

  return useMemo(
    () => ({ autoLearnCorrections, setAutoLearnCorrections: setAutoLearnCorrectionsRaw }),
    [autoLearnCorrections, setAutoLearnCorrectionsRaw]
  );
}

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const autoLearnCorrections = useSettingsLifecycle();
  return React.createElement(
    AutoLearnCorrectionsContext.Provider,
    { value: autoLearnCorrections },
    children
  );
}

export function useAutoLearnCorrections(): AutoLearnCorrectionsValue {
  const value = useContext(AutoLearnCorrectionsContext);
  if (!value) throw new Error("useAutoLearnCorrections must be used within SettingsProvider");
  return value;
}

// Temporary compatibility hook for SettingsPage while section extraction lands in a follow-up PR.
// Subscribes in the caller rather than SettingsProvider so unrelated views do not re-render.
export function useSettings() {
  const autoLearn = useAutoLearnCorrections();
  const store = useSettingsStore();

  // Keep the main process' llama-server launch arguments in sync
  // (Settings → LLMs → Server Settings). Debounced like the other env
  // persistence: every save rewrites .env and restarts a running
  // llama-server, so we must not fire one per keystroke. The value also
  // survives restarts because it is persisted to .env (LLAMA_CUSTOM_ARGS)
  // and reloaded by EnvironmentManager at startup.
  const llamaCustomArgs = store.llamaCustomArgs;
  const llamaArgsSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (typeof window === "undefined" || !window.electronAPI?.saveLlamaCustomArgs) return;
    if (llamaArgsSyncTimer.current) clearTimeout(llamaArgsSyncTimer.current);
    llamaArgsSyncTimer.current = setTimeout(() => {
      window.electronAPI
        ?.saveLlamaCustomArgs(llamaCustomArgs)
        .catch((err) =>
          logger.warn(
            "Failed to sync llama custom args",
            { error: (err as Error).message },
            "settings"
          )
        );
    }, 1000);
    return () => {
      if (llamaArgsSyncTimer.current) clearTimeout(llamaArgsSyncTimer.current);
    };
  }, [llamaCustomArgs]);

  return { ...store, ...autoLearn };
}

export type SettingsValue = ReturnType<typeof useSettings>;
