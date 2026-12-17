import { ASSEMBLYAI_DICTATION_MODEL, resolveByokModel } from "../helpers/transcriptionRoute";
import { useRegistryVersion } from "./useRegistryVersion";
import { useCallback, useMemo, useRef } from "react";
import { getAuthRequestContextSnapshot, hasUsableCredential } from "../lib/authRequestContext";
import { useShallow } from "zustand/react/shallow";
import { usePolicyStore } from "../stores/policyStore";
import { useManagedScopeResolution } from "../stores/enterpriseIdentityStore";
import {
  getSettings,
  selectPolicyEffectiveSettings,
  useSettingsStore,
} from "../stores/settingsStore";
import {
  apiAccessRestriction,
  canChooseMeetingModel,
  filterModeOptionsByPolicy,
  getTranscriptionSelection,
  isByokTranscriptionAllowed,
  isGeminiSmartCleanupAllowedByPolicy,
  isModeAllowedByPolicy,
  isTranscriptionSelectionAllowed,
  isAudioFeatureAllowed,
  isMeetingAutoTranscriptionAllowed,
  isMeetingTranscriptionStartManual,
  isTranscriptionContextAllowed,
  reconcilePolicyModeSelection,
  isCloudModeUnavailable,
  transcriptionChoiceRefusal,
  type ApiAccessRestriction,
  type LocalModelRefusal,
  type PolicyDecisionSnapshot,
  type TranscriptionPolicyContext,
} from "../stores/policyRules";
import type { InferenceMode } from "../types/electron";
import type { PolicyScope } from "../types/policy";

/** The minimal reactive snapshot consumed by the pure policy rules. */
export function usePolicySnapshot(): PolicyDecisionSnapshot {
  const status = usePolicyStore((state) => state.status);
  const policy = usePolicyStore((state) => state.policy);
  const appVersion = usePolicyStore((state) => state.appVersion);
  return useMemo(() => ({ status, policy, appVersion }), [status, policy, appVersion]);
}

export function useApiAccessRestriction(): ApiAccessRestriction | null {
  return usePolicyStore(apiAccessRestriction);
}

export function useByokTranscriptionModelAllowed(
  policy: PolicyDecisionSnapshot
): (provider: string, model: string) => boolean {
  const manualCleanup = useManagedScopeResolution("dictationCleanup", "manual").kind === "manual";
  return useCallback(
    (provider, model) => isByokTranscriptionAllowed(policy, provider, model, () => manualCleanup),
    [policy, manualCleanup]
  );
}

/** Whether the selected dictation route can use AssemblyAI's own standard cleanup. */
export function useAssemblyAiDictationCleanup(): boolean {
  useRegistryVersion();
  const policy = usePolicySnapshot();
  const { batch, sttSetup, cleanupSetup } = useSettingsStore(
    useShallow((state) => {
      const s = selectPolicyEffectiveSettings(state, policy);
      return {
        batch:
          s.transcriptionMode === "providers" &&
          !s.useLocalWhisper &&
          s.cloudTranscriptionMode === "byok" &&
          s.cloudTranscriptionProvider === "assemblyai" &&
          resolveByokModel("assemblyai", s.cloudTranscriptionModel) ===
            ASSEMBLYAI_DICTATION_MODEL &&
          isAudioFeatureAllowed(policy, "dictation") &&
          isByokTranscriptionAllowed(policy, "assemblyai", ASSEMBLYAI_DICTATION_MODEL),
        sttSetup: s.enterpriseTranscriptionSetupMode,
        cleanupSetup: s.enterpriseSetupMode,
      };
    })
  );
  const stt = useManagedScopeResolution("transcription", sttSetup);
  const cleanup = useManagedScopeResolution("dictationCleanup", cleanupSetup);
  return batch && stt.kind === "manual" && cleanup.kind === "manual";
}

/** Whether enterprise policy and managed-cleanup scope allow selecting Gemini Smart mode. */
export function useGeminiSmartModeAllowed(): boolean {
  const policy = usePolicySnapshot();
  const cleanupSetup = useSettingsStore((state) => state.enterpriseSetupMode);
  const cleanup = useManagedScopeResolution("dictationCleanup", cleanupSetup);
  return isGeminiSmartCleanupAllowedByPolicy(policy) && cleanup.kind === "manual";
}

/** Whether the selected dictation route uses Gemini Smart mode to stand in for standard cleanup. */
export function useGeminiSmartDictationCleanup(): boolean {
  useRegistryVersion();
  const policy = usePolicySnapshot();
  const { smartGemini, sttSetup, cleanupSetup } = useSettingsStore(
    useShallow((state) => {
      const s = selectPolicyEffectiveSettings(state, policy);
      return {
        smartGemini:
          s.transcriptionMode === "providers" &&
          !s.useLocalWhisper &&
          s.cloudTranscriptionMode === "byok" &&
          s.cloudTranscriptionProvider === "gemini" &&
          s.geminiTranscriptionMode === "smart" &&
          isAudioFeatureAllowed(policy, "dictation") &&
          isByokTranscriptionAllowed(policy, "gemini", s.cloudTranscriptionModel) &&
          isGeminiSmartCleanupAllowedByPolicy(policy),
        sttSetup: s.enterpriseTranscriptionSetupMode,
        cleanupSetup: s.enterpriseSetupMode,
      };
    })
  );
  const stt = useManagedScopeResolution("transcription", sttSetup);
  const cleanup = useManagedScopeResolution("dictationCleanup", cleanupSetup);
  return smartGemini && stt.kind === "manual" && cleanup.kind === "manual";
}

interface MeetingAutoTranscriptionAuth {
  isLoaded: boolean;
  isSignedIn: boolean;
}

/** Pending navigation must read current policy and auth, not its original render. */
export function useMeetingAutoTranscriptionCheck({
  isLoaded,
  isSignedIn,
}: MeetingAutoTranscriptionAuth): () => boolean {
  // A settled guest's session refetch reports not-loaded with nothing having
  // changed. A signed-in account stays gated, since that is how a switch reads.
  const settledGuest = useRef(false);
  if (isLoaded) settledGuest.current = !isSignedIn;
  const auth = useRef({ isLoaded, isSignedIn });
  auth.current = { isLoaded, isSignedIn };
  return useCallback(() => {
    const policy = usePolicyStore.getState();
    // Nobody asked for this recording, so there is no refusal to explain.
    if (isMeetingTranscriptionStartManual(policy)) return false;
    // A recording these checks refuse never captures. Let it reach startRecording,
    // which tells the member why and restores the layout.
    const settings = getSettings();
    if (
      !isTranscriptionContextAllowed(policy, settings, "meeting") &&
      !canChooseMeetingModel(policy, settings)
    )
      return true;
    // A sign-in in progress or a stale offline profile also reads as a guest, but
    // holds a credential whose policy hasn't resolved yet.
    const hasCredential = hasUsableCredential();
    if (
      hasCredential &&
      (!policy.accountId ||
        policy.authGeneration !== getAuthRequestContextSnapshot().observedGeneration)
    )
      return false;
    const hasAccount = auth.current.isSignedIn || hasCredential;
    return (
      (auth.current.isLoaded || settledGuest.current) &&
      isMeetingAutoTranscriptionAllowed(policy, hasAccount)
    );
  }, []);
}

/** Reactive to both stores — updates when the policy or the relevant settings change. */
export function useTranscriptionContextAllowed(context: TranscriptionPolicyContext): boolean {
  const snapshot = usePolicySnapshot();
  const setupMode = useSettingsStore((settings) => settings.enterpriseTranscriptionSetupMode);
  const managed = useManagedScopeResolution(
    "transcription",
    setupMode,
    context === "meeting" ? "realtime" : "batch"
  );
  // Managed audio outranks the personal selection, which a restricted model list
  // may refuse. A meeting's setup error still reaches the start, which reports it.
  const usesManagedRoute =
    managed.kind === "managed" || (context === "meeting" && managed.kind === "error");
  const featureAllowed = isAudioFeatureAllowed(snapshot, context);
  return useSettingsStore((settings) => {
    if (!featureAllowed) return false;
    if (usesManagedRoute) return true;
    const effective = selectPolicyEffectiveSettings(settings, snapshot);
    return (
      (context === "meeting" && canChooseMeetingModel(snapshot, effective)) ||
      isTranscriptionSelectionAllowed(snapshot, getTranscriptionSelection(effective, context))
    );
  });
}

/** Why the personal selection is refused, when choosing another local model would fix it. */
export function useTranscriptionChoiceRefusal(
  context: TranscriptionPolicyContext
): LocalModelRefusal | null {
  const snapshot = usePolicySnapshot();
  return useSettingsStore(
    useShallow((settings) =>
      transcriptionChoiceRefusal(
        snapshot,
        selectPolicyEffectiveSettings(settings, snapshot),
        context
      )
    )
  );
}

interface PolicyModeOptions<T> {
  modes: T[];
  effectiveMode: InferenceMode | null;
  /**
   * Selection handlers still enforce policy in case a stale renderer event
   * arrives after an option disappears.
   */
  isModeAllowed: (mode: InferenceMode) => boolean;
}

/** Visible mode options and a deterministic replacement for a denied managed selection. */
export function usePolicyModeOptions<T extends { id: InferenceMode; disabled?: boolean }>(
  options: T[],
  scope: PolicyScope,
  selectedMode: InferenceMode,
  providerCatalog?: {
    byokProviders: readonly string[];
    enterpriseProviders?: readonly string[];
  }
): PolicyModeOptions<T> {
  const snapshot = usePolicySnapshot();
  const modes = filterModeOptionsByPolicy(options, scope, snapshot, providerCatalog);
  const selectionIsVisible = modes.some((option) => option.id === selectedMode && !option.disabled);
  const preservesRawSelection =
    (snapshot.status === "idle" || snapshot.status === "unmanaged") &&
    !isCloudModeUnavailable(selectedMode);
  return {
    modes,
    effectiveMode:
      preservesRawSelection || selectionIsVisible
        ? selectedMode
        : reconcilePolicyModeSelection(options, scope, snapshot, selectedMode, providerCatalog),
    isModeAllowed: (mode: InferenceMode) => isModeAllowedByPolicy(snapshot, scope, mode),
  };
}
