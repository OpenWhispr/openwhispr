import { hasEnabledAppRules, type AppDictationRule } from "../../config/toneStyle";
import {
  buildLocalSetupPlan,
  rowSizeLabel,
  type LocalSetupDownload,
  type LocalSetupPlan,
  type LocalSetupRow,
} from "../../config/localSetup";
import { runsOnlyDictationCleanup } from "../../config/cleanupPromptProfiles";
import type { InferenceScope } from "../../config/inferenceScopes";
import { resolveDictationAgentVisionInference } from "../../helpers/dictationAgentInference.js";
import { resolveModeProvider, resolveModeReachability } from "../../helpers/dictationRouting.js";
import { getCloudModel, modelRegistry } from "../../models/ModelRegistry";
import { providerSupportsImages } from "../../services/ai/inferenceProviders";
import { getManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import {
  isAgentAllowed,
  isLlmSelectionAllowed,
  isModeAllowedByPolicy,
  type PolicyDecisionSnapshot,
} from "../../stores/policyRules";
import {
  selectIsCloudCleanupMode,
  selectIsCloudDictationAgentMode,
  selectIsCloudTranslationMode,
  selectPolicyEffectiveSettings,
  selectResolvedLLMConfig,
  setResolvedLLMConfig,
  useSettingsStore,
  type ResolvedLLMConfig,
  type SettingsState,
} from "../../stores/settingsStore";
import { getTransformModelIssue } from "../toneStyle/dictationCleanup";
import type { ComputerProfile } from "../../types/electron";
import type { ControlPanelView } from "../controlPanelNav";
import type { IntegrationsSection } from "../integrations/integrationsSections";

export type FinishSetupStepId =
  | "calendar"
  | "toneStyle"
  | "dictionary"
  | "snippets"
  | "translation"
  | "transforms"
  | "screenContext"
  | "skills";

export type FinishSetupStepStatus = "pending" | "done" | "skipped";

export type FinishSetupSettingsSubTab =
  "dictationCleanup" | "dictationTranslation" | "dictationAgent";

export interface FinishSetupStepSpec {
  id: FinishSetupStepId;
  /** Target main view when the step guides the user into the real screen. */
  targetView?: Exclude<ControlPanelView, "finish-setup">;
  /** Optional Integrations sub-section when targetView === "integrations". */
  integrationsSection?: IntegrationsSection;
}

export const FINISH_SETUP_STEPS: readonly FinishSetupStepSpec[] = [
  { id: "calendar" },
  { id: "toneStyle", targetView: "toneStyle" },
  { id: "dictionary", targetView: "dictionary" },
  { id: "snippets", targetView: "snippets" },
  { id: "translation" },
  { id: "transforms", targetView: "transforms" },
  { id: "screenContext" },
  { id: "skills", targetView: "integrations", integrationsSection: "skills" },
];

export const FINISH_SETUP_SKIPPED_KEY = "finishSetupSkippedSteps";
export const FINISH_SETUP_RETIRED_KEY = "finishSetupRetired";
export const FINISH_SETUP_OPENED_KEY = "finishSetupOpened";

const VALID_STEP_IDS = new Set<string>(FINISH_SETUP_STEPS.map((step) => step.id));

const VISION_BYOK_PROVIDERS = ["openai", "anthropic", "gemini", "openrouter", "custom"] as const;

const BYOK_PROVIDER_KEY_FIELDS: Readonly<Record<string, keyof SettingsState>> = {
  openai: "openaiApiKey",
  anthropic: "anthropicApiKey",
  gemini: "geminiApiKey",
  groq: "groqApiKey",
  mistral: "mistralApiKey",
  openrouter: "openrouterApiKey",
  tinfoil: "tinfoilApiKey",
  corti: "cortiApiKey",
};

export interface ManagedScopeLike {
  kind: "manual" | "managed" | "error";
  provider?: string;
}

export interface FinishSetupManagedScopes {
  dictationCleanup?: ManagedScopeLike;
  dictationTranslation?: ManagedScopeLike;
  dictationAgent?: ManagedScopeLike;
}

export type FinishSetupPrerequisite =
  | { kind: "cleanupOff" }
  | { kind: "agentOff" }
  | {
      kind: "managedError";
      settingsSubTab: FinishSetupSettingsSubTab;
    }
  | {
      kind: "needsVisionModel";
      settingsSubTab: "dictationAgent";
      cloudAllowed: boolean;
    }
  | {
      kind: "downloadLocalModel";
      rowKind: "cleanup" | "assistant";
      modelId: string;
      modelName: string;
      sizeLabel: string;
      speedLabel: "fast" | "slower" | null;
      cloudAllowed: boolean;
      settingsSubTab: FinishSetupSettingsSubTab;
      replaceCleanup: boolean;
      graphicsPack: LocalSetupDownload | null;
      cleanupOnlyReason?: boolean;
    }
  | {
      kind: "machineTooSmallForLocal";
      rowKind: "cleanup" | "assistant";
      modelName: string;
      cloudAllowed: boolean;
      settingsSubTab: FinishSetupSettingsSubTab;
      reason: "tooSlow" | "memory" | "memoryUnread";
    }
  | {
      kind: "configureModel";
      settingsSubTab: FinishSetupSettingsSubTab;
      signedOutCloud?: boolean;
      cleanupOnlyReason?: boolean;
    };

export interface FinishSetupSnapshot {
  isMac: boolean;
  screenRecordingGranted: boolean;
  gcalCount: number;
  mcalCount: number;
  appleCalendarConnected: boolean;
  toneStyleEnabled: boolean;
  appDictationRules: AppDictationRule[];
  customDictionaryCount: number;
  snippetsCount: number;
  useDictationTranslation: boolean;
  translationTargetLanguage: string;
  translationKey: string;
  transformHotkeyCount: number;
  customTransformsCount?: number;
  waylandXWaylandOnly?: boolean;
  voiceAgentScreenContext: boolean;
  annotateEnabled?: boolean;
  annotateKey?: string;
  skillsCount: number;
}

export function finishSetupStorageKey(baseKey: string, accountScope?: string | null): string {
  const scope = accountScope?.trim() || "guest";
  return `${baseKey}:${scope}`;
}

export function readSkippedSteps(
  storage: Pick<Storage, "getItem"> = localStorage,
  accountScope?: string | null
): FinishSetupStepId[] {
  try {
    const raw = storage.getItem(finishSetupStorageKey(FINISH_SETUP_SKIPPED_KEY, accountScope));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is FinishSetupStepId => typeof item === "string" && VALID_STEP_IDS.has(item)
    );
  } catch {
    return [];
  }
}

export function writeSkippedSteps(
  steps: FinishSetupStepId[],
  storage: Pick<Storage, "setItem"> = localStorage,
  accountScope?: string | null
): void {
  try {
    storage.setItem(
      finishSetupStorageKey(FINISH_SETUP_SKIPPED_KEY, accountScope),
      JSON.stringify(steps)
    );
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

export function isFinishSetupRetired(
  storage: Pick<Storage, "getItem"> = localStorage,
  accountScope?: string | null
): boolean {
  try {
    return (
      storage.getItem(finishSetupStorageKey(FINISH_SETUP_RETIRED_KEY, accountScope)) === "true"
    );
  } catch {
    return false;
  }
}

export function setFinishSetupRetired(
  retired: boolean,
  storage: Pick<Storage, "setItem" | "removeItem"> = localStorage,
  accountScope?: string | null
): void {
  const key = finishSetupStorageKey(FINISH_SETUP_RETIRED_KEY, accountScope);
  try {
    if (retired) storage.setItem(key, "true");
    else storage.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}

export function hasOpenedFinishSetup(
  storage: Pick<Storage, "getItem"> = localStorage,
  accountScope?: string | null
): boolean {
  try {
    return storage.getItem(finishSetupStorageKey(FINISH_SETUP_OPENED_KEY, accountScope)) === "true";
  } catch {
    return false;
  }
}

export function setFinishSetupOpened(
  opened: boolean,
  storage: Pick<Storage, "setItem" | "removeItem"> = localStorage,
  accountScope?: string | null
): void {
  const key = finishSetupStorageKey(FINISH_SETUP_OPENED_KEY, accountScope);
  try {
    if (opened) storage.setItem(key, "true");
    else storage.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Counts user-added personal dictionary words (excluding the auto-seeded agent name)
 * plus any visible shared workspace dictionary entries.
 */
export function countUserDictionaryEntries(
  customDictionary: readonly string[],
  agentName: string,
  sharedEntriesCount = 0
): number {
  const agentWord = agentName.trim().toLowerCase();
  const personalCount = customDictionary.filter(
    (word) => word.trim().length > 0 && word.trim().toLowerCase() !== agentWord
  ).length;
  return personalCount + Math.max(0, sharedEntriesCount);
}

/**
 * Whether enterprise/device policy permits any vision-capable route for Screen Context.
 * Local models and Bedrock/Azure managed providers cannot carry screenshots; if neither
 * OpenWhispr Cloud nor an image-capable BYOK provider is permitted, Screen Context is hidden.
 */
export function canUseVisionByPolicy(
  policy: PolicyDecisionSnapshot,
  managedAgent: ManagedScopeLike,
  localOnly = false
): boolean {
  if (managedAgent.kind === "managed") {
    return managedAgent.provider === "anthropic";
  }
  if (managedAgent.kind === "error") {
    return true;
  }
  if (localOnly) {
    return false;
  }
  if (isModeAllowedByPolicy(policy, "llm", "openwhispr")) {
    return true;
  }
  if (isModeAllowedByPolicy(policy, "llm", "providers")) {
    return VISION_BYOK_PROVIDERS.some((provider) =>
      isLlmSelectionAllowed(policy, { mode: "providers", provider })
    );
  }
  return false;
}

export function getVisibleFinishSetupSteps(input: {
  agentAllowed: boolean;
  screenContextAllowed: boolean;
  screenContextSupported: boolean;
  screenContextVisionPossible?: boolean;
  isMac?: boolean;
  localOnly?: boolean;
}): FinishSetupStepSpec[] {
  return FINISH_SETUP_STEPS.filter((step) => {
    // Google and Microsoft calendar OAuth are blocked on local-only devices;
    // only macOS retains Apple Calendar locally.
    if (step.id === "calendar" && input.localOnly && !input.isMac) return false;
    if (step.id === "skills") return input.agentAllowed;
    if (step.id === "screenContext") {
      return (
        input.agentAllowed &&
        input.screenContextAllowed &&
        input.screenContextSupported &&
        (input.screenContextVisionPossible ?? true)
      );
    }
    return true;
  });
}

export function isFinishSetupStepCompleted(
  stepId: FinishSetupStepId,
  snapshot: FinishSetupSnapshot
): boolean {
  switch (stepId) {
    case "calendar":
      return (
        snapshot.gcalCount > 0 ||
        snapshot.mcalCount > 0 ||
        (snapshot.isMac && snapshot.appleCalendarConnected)
      );
    case "toneStyle":
      return snapshot.toneStyleEnabled || hasEnabledAppRules(snapshot.appDictationRules);
    case "dictionary":
      return snapshot.customDictionaryCount > 0;
    case "snippets":
      return snapshot.snippetsCount > 0;
    case "translation":
      return (
        snapshot.useDictationTranslation &&
        snapshot.translationTargetLanguage.trim().length > 0 &&
        (snapshot.translationKey.trim().length > 0 || Boolean(snapshot.waylandXWaylandOnly))
      );
    case "transforms":
      return (
        snapshot.transformHotkeyCount > 0 ||
        (Boolean(snapshot.waylandXWaylandOnly) && (snapshot.customTransformsCount ?? 0) > 0)
      );
    case "screenContext": {
      const annotateReady =
        Boolean(snapshot.annotateEnabled) && (snapshot.annotateKey?.trim().length ?? 0) > 0;
      return (
        (!snapshot.isMac || snapshot.screenRecordingGranted) &&
        (snapshot.voiceAgentScreenContext || annotateReady)
      );
    }
    case "skills":
      return snapshot.skillsCount > 0;
  }
}

export function getFinishSetupStepStatus(
  stepId: FinishSetupStepId,
  snapshot: FinishSetupSnapshot,
  skippedSteps: ReadonlySet<FinishSetupStepId>
): FinishSetupStepStatus {
  if (isFinishSetupStepCompleted(stepId, snapshot)) return "done";
  if (skippedSteps.has(stepId)) return "skipped";
  return "pending";
}

export function getNextPendingStep(
  currentId: FinishSetupStepId,
  visibleSteps: readonly FinishSetupStepSpec[],
  statuses: Readonly<Record<FinishSetupStepId, FinishSetupStepStatus>>
): FinishSetupStepId | null {
  if (visibleSteps.length === 0) return null;
  const startIndex = visibleSteps.findIndex((step) => step.id === currentId);
  const offset = startIndex >= 0 ? startIndex : 0;
  for (let i = 1; i < visibleSteps.length; i += 1) {
    const candidate = visibleSteps[(offset + i) % visibleSteps.length];
    if (statuses[candidate.id] === "pending") return candidate.id;
  }
  return null;
}

function hasByokCredentials(
  settings: SettingsState,
  cfg: Pick<ResolvedLLMConfig, "mode" | "provider" | "cloudBaseUrl">
): boolean {
  if (cfg.mode !== "providers") return true;
  if (cfg.provider === "custom") return Boolean(cfg.cloudBaseUrl?.trim());
  const keyField = BYOK_PROVIDER_KEY_FIELDS[cfg.provider];
  if (!keyField) return true;
  const value = settings[keyField];
  return typeof value === "string" && value.trim().length > 0;
}

function isScopeReachable(
  settings: SettingsState,
  policy: PolicyDecisionSnapshot,
  scope: FinishSetupSettingsSubTab,
  localOnly: boolean
): boolean {
  const cfg = selectResolvedLLMConfig(settings, scope);
  if (localOnly && cfg.mode !== "local") return false;
  if (
    !isLlmSelectionAllowed(policy, {
      mode: cfg.mode,
      provider: cfg.provider,
      model: cfg.model,
    })
  ) {
    return false;
  }
  const isCloud =
    scope === "dictationCleanup"
      ? selectIsCloudCleanupMode(settings)
      : scope === "dictationTranslation"
        ? selectIsCloudTranslationMode(settings)
        : selectIsCloudDictationAgentMode(settings);
  if (isCloud) return true;
  const isSelfHosted = cfg.mode === "self-hosted" && !!cfg.remoteUrl?.trim();
  return (
    hasByokCredentials(settings, cfg) &&
    resolveModeReachability({
      mode: cfg.mode,
      provider: cfg.provider,
      model: cfg.model,
      isCloud: false,
      isSelfHosted,
    })
  );
}

function isScreenContextVisionReady(
  effectiveSettings: SettingsState,
  policy: PolicyDecisionSnapshot,
  managedAgent: ManagedScopeLike,
  localOnly: boolean
): boolean {
  if (managedAgent.kind === "managed") {
    return managedAgent.provider === "anthropic";
  }
  if (localOnly) return false;

  const vision = resolveDictationAgentVisionInference(effectiveSettings, {
    isSignedIn: Boolean(effectiveSettings.isSignedIn),
  });
  if (vision.active) {
    const visionProvider = vision.config.provider ?? "";
    const visionMode = vision.mode as ResolvedLLMConfig["mode"];
    return (
      providerSupportsImages(visionProvider) &&
      isLlmSelectionAllowed(policy, {
        mode: visionMode,
        provider: visionProvider,
        model: vision.model,
      }) &&
      hasByokCredentials(effectiveSettings, {
        mode: visionMode,
        provider: visionProvider,
        cloudBaseUrl: vision.config.baseUrl ?? "",
      })
    );
  }

  const cfg = selectResolvedLLMConfig(effectiveSettings, "dictationAgent");
  const isCloud = selectIsCloudDictationAgentMode(effectiveSettings);
  const baseProvider = resolveModeProvider({
    isCloud,
    mode: cfg.mode,
    provider: cfg.provider,
  });
  if (!providerSupportsImages(baseProvider)) return false;
  if (isCloud) return true;
  return Boolean(getCloudModel(cfg.model, cfg.provider)?.supportsVision);
}

function buildRecommendedLocalOffer(input: {
  rowKind: "cleanup" | "assistant";
  localPlan: LocalSetupPlan | null;
  policy: PolicyDecisionSnapshot;
  localOnly: boolean;
  replaceCleanup: boolean;
  cleanupOnlyReason?: boolean;
  settingsSubTab: FinishSetupSettingsSubTab;
}): FinishSetupPrerequisite {
  const {
    rowKind,
    localPlan,
    policy,
    localOnly,
    replaceCleanup,
    cleanupOnlyReason,
    settingsSubTab,
  } = input;
  const localAllowed = isModeAllowedByPolicy(policy, "llm", "local");
  const cloudAllowed = !localOnly && isModeAllowedByPolicy(policy, "llm", "openwhispr");

  if (localAllowed && localPlan) {
    const row: LocalSetupRow | undefined = localPlan.rows.find((entry) => entry.id === rowKind);
    if (row) {
      if (row.label === "unavailable") {
        const reason =
          row.reason === "tooSlow"
            ? "tooSlow"
            : row.reason === "memoryUnread"
              ? "memoryUnread"
              : "memory";
        return {
          kind: "machineTooSmallForLocal",
          rowKind,
          modelName: row.modelName,
          cloudAllowed,
          settingsSubTab,
          reason,
        };
      }
      return {
        kind: "downloadLocalModel",
        rowKind,
        modelId: row.modelId,
        modelName: row.modelName,
        sizeLabel: rowSizeLabel(row, localPlan.graphicsPack),
        speedLabel: row.label,
        cloudAllowed,
        settingsSubTab,
        replaceCleanup,
        graphicsPack: localPlan.graphicsPack,
        cleanupOnlyReason,
      };
    }
  }

  return {
    kind: "configureModel",
    settingsSubTab,
    cleanupOnlyReason,
  };
}

export function resolveFinishSetupPrerequisite(input: {
  stepId: FinishSetupStepId;
  settings: SettingsState;
  policy: PolicyDecisionSnapshot;
  computerProfile: ComputerProfile | null;
  managedScopes?: FinishSetupManagedScopes;
  transformModelIssue?: string | null;
  localOnly?: boolean;
}): FinishSetupPrerequisite | null {
  const { stepId, settings, policy, computerProfile, managedScopes, localOnly = false } = input;
  if (stepId === "calendar" || stepId === "dictionary" || stepId === "snippets") {
    return null;
  }

  const effectiveSettings = selectPolicyEffectiveSettings(settings, policy);
  const cloudAllowed = !localOnly && isModeAllowedByPolicy(policy, "llm", "openwhispr");

  const getManaged = (scope: FinishSetupSettingsSubTab): ManagedScopeLike =>
    managedScopes?.[scope] ??
    getManagedScopeResolution(scope, effectiveSettings.enterpriseSetupMode);

  const buildPlan = (): LocalSetupPlan | null => {
    if (!computerProfile || policy.status === "loading" || policy.status === "error") return null;
    return buildLocalSetupPlan({
      profile: computerProfile,
      spokenLanguages: effectiveSettings.spokenLanguages,
      policy,
    });
  };

  if (stepId === "toneStyle") {
    const managed = getManaged("dictationCleanup");
    if (managed.kind === "error") {
      return { kind: "managedError", settingsSubTab: "dictationCleanup" };
    }
    if (managed.kind === "managed") {
      return effectiveSettings.useCleanupModel ? null : { kind: "cleanupOff" };
    }
    const reachable = isScopeReachable(effectiveSettings, policy, "dictationCleanup", localOnly);
    if (reachable) {
      return effectiveSettings.useCleanupModel ? null : { kind: "cleanupOff" };
    }
    const cfg = selectResolvedLLMConfig(effectiveSettings, "dictationCleanup");
    if (cfg.mode === "openwhispr" && !effectiveSettings.isSignedIn && cloudAllowed) {
      return {
        kind: "configureModel",
        settingsSubTab: "dictationCleanup",
        signedOutCloud: true,
      };
    }
    if (cfg.mode === "local") {
      return buildRecommendedLocalOffer({
        rowKind: "cleanup",
        localPlan: buildPlan(),
        policy,
        localOnly,
        replaceCleanup: true,
        settingsSubTab: "dictationCleanup",
      });
    }
    return { kind: "configureModel", settingsSubTab: "dictationCleanup" };
  }

  if (stepId === "transforms") {
    const managed = getManaged("dictationCleanup");
    if (managed.kind === "error") {
      return { kind: "managedError", settingsSubTab: "dictationCleanup" };
    }
    const issue =
      input.transformModelIssue !== undefined
        ? input.transformModelIssue
        : getTransformModelIssue();
    if (managed.kind === "managed") {
      return issue ? { kind: "configureModel", settingsSubTab: "dictationCleanup" } : null;
    }
    const cfg = selectResolvedLLMConfig(effectiveSettings, "dictationCleanup");
    const cleanupOnly = cfg.mode === "local" && runsOnlyDictationCleanup(cfg.model);
    const reachable =
      isScopeReachable(effectiveSettings, policy, "dictationCleanup", localOnly) && !cleanupOnly;
    if (reachable && !issue) return null;
    if (cfg.mode === "openwhispr" && !effectiveSettings.isSignedIn && cloudAllowed) {
      return {
        kind: "configureModel",
        settingsSubTab: "dictationCleanup",
        signedOutCloud: true,
      };
    }
    if (cfg.mode === "local" || cleanupOnly || issue === "transforms.errors.cleanupOnlyModel") {
      return buildRecommendedLocalOffer({
        rowKind: "assistant",
        localPlan: buildPlan(),
        policy,
        localOnly,
        replaceCleanup: true,
        cleanupOnlyReason: cleanupOnly || issue === "transforms.errors.cleanupOnlyModel",
        settingsSubTab: "dictationCleanup",
      });
    }
    return { kind: "configureModel", settingsSubTab: "dictationCleanup" };
  }

  if (stepId === "translation") {
    const managed = getManaged("dictationTranslation");
    if (managed.kind === "error") {
      return { kind: "managedError", settingsSubTab: "dictationTranslation" };
    }
    if (managed.kind === "managed") return null;
    if (isScopeReachable(effectiveSettings, policy, "dictationTranslation", localOnly)) {
      return null;
    }
    const cfg = selectResolvedLLMConfig(effectiveSettings, "dictationTranslation");
    if (cfg.mode === "openwhispr" && !effectiveSettings.isSignedIn && cloudAllowed) {
      return {
        kind: "configureModel",
        settingsSubTab: "dictationTranslation",
        signedOutCloud: true,
      };
    }
    if (cfg.mode === "local") {
      const cleanupCfg = selectResolvedLLMConfig(effectiveSettings, "dictationCleanup");
      return buildRecommendedLocalOffer({
        rowKind: "assistant",
        localPlan: buildPlan(),
        policy,
        localOnly,
        replaceCleanup: cleanupCfg.mode === "local" && !cleanupCfg.model?.trim(),
        settingsSubTab: "dictationTranslation",
      });
    }
    return { kind: "configureModel", settingsSubTab: "dictationTranslation" };
  }

  if (stepId === "screenContext") {
    if (!isAgentAllowed(policy)) return null;
    const managed = getManaged("dictationAgent");
    if (managed.kind === "error") {
      return { kind: "managedError", settingsSubTab: "dictationAgent" };
    }
    if (managed.kind === "managed") {
      if (!isScreenContextVisionReady(effectiveSettings, policy, managed, localOnly)) {
        return {
          kind: "needsVisionModel",
          settingsSubTab: "dictationAgent",
          cloudAllowed,
        };
      }
      return effectiveSettings.useDictationAgent ? null : { kind: "agentOff" };
    }
    const cfg = selectResolvedLLMConfig(effectiveSettings, "dictationAgent");
    if (cfg.mode === "openwhispr" && !effectiveSettings.isSignedIn && cloudAllowed) {
      return {
        kind: "configureModel",
        settingsSubTab: "dictationAgent",
        signedOutCloud: true,
      };
    }
    const reachable = isScopeReachable(effectiveSettings, policy, "dictationAgent", localOnly);
    if (!reachable || !isScreenContextVisionReady(effectiveSettings, policy, managed, localOnly)) {
      return {
        kind: "needsVisionModel",
        settingsSubTab: "dictationAgent",
        cloudAllowed,
      };
    }
    return effectiveSettings.useDictationAgent ? null : { kind: "agentOff" };
  }

  if (stepId === "skills") {
    if (!isAgentAllowed(policy)) return null;
    const managed = getManaged("dictationAgent");
    if (managed.kind === "error") {
      return { kind: "managedError", settingsSubTab: "dictationAgent" };
    }
    if (managed.kind === "managed") {
      return effectiveSettings.useDictationAgent ? null : { kind: "agentOff" };
    }
    if (isScopeReachable(effectiveSettings, policy, "dictationAgent", localOnly)) {
      return effectiveSettings.useDictationAgent ? null : { kind: "agentOff" };
    }
    const cfg = selectResolvedLLMConfig(effectiveSettings, "dictationAgent");
    if (cfg.mode === "openwhispr" && !effectiveSettings.isSignedIn && cloudAllowed) {
      return {
        kind: "configureModel",
        settingsSubTab: "dictationAgent",
        signedOutCloud: true,
      };
    }
    if (cfg.mode === "local") {
      const cleanupCfg = selectResolvedLLMConfig(effectiveSettings, "dictationCleanup");
      return buildRecommendedLocalOffer({
        rowKind: "assistant",
        localPlan: buildPlan(),
        policy,
        localOnly,
        replaceCleanup: cleanupCfg.mode === "local" && !cleanupCfg.model?.trim(),
        settingsSubTab: "dictationAgent",
      });
    }
    return { kind: "configureModel", settingsSubTab: "dictationAgent" };
  }

  return null;
}

/**
 * Activates a local LLM downloaded or already on disk from Finish Setup across
 * the exact scopes it powers, mirroring onboarding's localSetupSettings behavior
 * without overwriting an existing tuned cleanup model unless requested.
 */
export function applyDownloadedFinishSetupModel(
  rowKind: "cleanup" | "assistant",
  modelId: string,
  options?: { replaceCleanup?: boolean }
): boolean {
  const provider = modelRegistry.getModel(modelId)?.provider.id;
  if (!provider) return false;

  const config = { mode: "local" as const, provider, model: modelId };
  const settings = useSettingsStore.getState();

  if (rowKind === "cleanup") {
    const scopes: InferenceScope[] = runsOnlyDictationCleanup(modelId)
      ? ["dictationCleanup"]
      : ["dictationCleanup", "noteFormatting", "dictationTranslation"];
    for (const scope of scopes) setResolvedLLMConfig(scope, config);
    settings.setUseCleanupModel(true);
    return true;
  }

  const cleanupCfg = selectResolvedLLMConfig(settings, "dictationCleanup");
  const replaceCleanup =
    options?.replaceCleanup ?? (cleanupCfg.mode === "local" && !cleanupCfg.model?.trim());

  const scopes: InferenceScope[] = [
    "dictationAgent",
    "chatIntelligence",
    "noteFormatting",
    "dictationTranslation",
    ...(replaceCleanup ? (["dictationCleanup"] as const) : []),
  ];
  for (const scope of scopes) setResolvedLLMConfig(scope, config);
  settings.setUseDictationAgent(true);
  if (replaceCleanup) settings.setUseCleanupModel(true);
  return true;
}
