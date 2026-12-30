import { useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAuth } from "./useAuth";
import { useHotkeyModeInfo, type HotkeyModeInfo } from "./useHotkeyModeInfo";
import { usePolicySnapshot } from "./usePolicy";
import { useScreenRecordingPermission } from "./useScreenRecordingPermission";
import { dismissToneStyleBanner } from "./useToneStylePrompt";
import { useManagedScopeResolution } from "../stores/enterpriseIdentityStore";
import { usePolicyStore } from "../stores/policyStore";
import { isAgentAllowed, isScreenContextAllowed } from "../stores/policyRules";
import { useSettingsStore } from "../stores/settingsStore";
import { useSharedDictionaryStore } from "../stores/sharedDictionaryStore";
import { refreshSkills, useSkillsStore } from "../stores/skillsStore";
import { getCachedPlatform } from "../utils/platform";
import {
  FINISH_SETUP_OPENED_KEY,
  FINISH_SETUP_RETIRED_KEY,
  FINISH_SETUP_SKIPPED_KEY,
  canUseVisionByPolicy,
  countUserDictionaryEntries,
  finishSetupStorageKey,
  getFinishSetupStepStatus,
  getNextPendingStep,
  getVisibleFinishSetupSteps,
  hasOpenedFinishSetup,
  isFinishSetupRetired,
  readSkippedSteps,
  setFinishSetupOpened,
  setFinishSetupRetired,
  writeSkippedSteps,
  type FinishSetupSnapshot,
  type FinishSetupStepId,
  type FinishSetupStepSpec,
  type FinishSetupStepStatus,
} from "../components/finishSetup/finishSetupState";

const isMac = getCachedPlatform() === "darwin";

export type FinishSetupScreenPermission = ReturnType<typeof useScreenRecordingPermission>;

export interface UseFinishSetupOptions {
  /** Hold auto-retirement while the user is actively viewing Finish Setup. */
  pauseAutoRetire?: boolean;
}

export interface UseFinishSetupReturn {
  visibleSteps: FinishSetupStepSpec[];
  statuses: Record<FinishSetupStepId, FinishSetupStepStatus>;
  resolvedCount: number;
  totalCount: number;
  allResolved: boolean;
  isRetired: boolean;
  hasOpened: boolean;
  guidedStepId: FinishSetupStepId | null;
  setGuidedStepId: (stepId: FinishSetupStepId | null) => void;
  markOpened: () => void;
  skipStep: (stepId: FinishSetupStepId) => void;
  retirePermanently: () => void;
  reopenGuide: () => void;
  getNextPending: (afterStepId: FinishSetupStepId) => FinishSetupStepId | null;
  screenPermission: FinishSetupScreenPermission;
  hotkeyModeInfo: HotkeyModeInfo;
}

interface ScopedFinishSetupState {
  scope: string;
  retired: boolean;
  hasOpened: boolean;
  skippedList: FinishSetupStepId[];
  manuallyReopened: boolean;
}

function readScopedState(scope: string): ScopedFinishSetupState {
  return {
    scope,
    retired: isFinishSetupRetired(localStorage, scope),
    hasOpened: hasOpenedFinishSetup(localStorage, scope),
    skippedList: readSkippedSteps(localStorage, scope),
    manuallyReopened: false,
  };
}

export function useFinishSetup(options: UseFinishSetupOptions = {}): UseFinishSetupReturn {
  const { pauseAutoRetire = false } = options;
  const { user, isSignedIn } = useAuth();
  const accountScope = user?.id ?? "guest";

  const [scopedState, setScopedState] = useState<ScopedFinishSetupState>(() =>
    readScopedState(accountScope)
  );
  const [guidedStepId, setGuidedStepId] = useState<FinishSetupStepId | null>(null);

  // Reload per-account state synchronously when accountScope changes so effects
  // never observe the previous account's retired/skipped state under the new scope.
  let activeState = scopedState;
  if (scopedState.scope !== accountScope) {
    activeState = readScopedState(accountScope);
    setScopedState(activeState);
    if (guidedStepId !== null) setGuidedStepId(null);
  }
  const { retired, hasOpened, skippedList, manuallyReopened } = activeState;

  // Keep multiple windows in sync when Finish Setup state changes in another window.
  useEffect(() => {
    const retiredKey = finishSetupStorageKey(FINISH_SETUP_RETIRED_KEY, accountScope);
    const openedKey = finishSetupStorageKey(FINISH_SETUP_OPENED_KEY, accountScope);
    const skippedKey = finishSetupStorageKey(FINISH_SETUP_SKIPPED_KEY, accountScope);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        const refreshed = readScopedState(accountScope);
        setScopedState(refreshed);
        if (refreshed.retired) setGuidedStepId(null);
        return;
      }
      if (event.key === retiredKey) {
        const nextRetired = isFinishSetupRetired(localStorage, accountScope);
        setScopedState((current) =>
          current.scope === accountScope
            ? {
                ...current,
                retired: nextRetired,
                manuallyReopened: nextRetired ? false : true,
              }
            : readScopedState(accountScope)
        );
        if (nextRetired) setGuidedStepId(null);
      } else if (event.key === openedKey) {
        const nextOpened = hasOpenedFinishSetup(localStorage, accountScope);
        setScopedState((current) =>
          current.scope === accountScope
            ? { ...current, hasOpened: nextOpened }
            : readScopedState(accountScope)
        );
      } else if (event.key === skippedKey) {
        const nextSkipped = readSkippedSteps(localStorage, accountScope);
        setScopedState((current) =>
          current.scope === accountScope
            ? { ...current, skippedList: nextSkipped }
            : readScopedState(accountScope)
        );
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [accountScope]);

  const policy = usePolicySnapshot();
  const policyAccountId = usePolicyStore((s) => s.accountId);
  const localOnly = usePolicyStore((s) => s.localOnly);
  const agentAllowed = usePolicyStore(isAgentAllowed);
  const screenContextAllowed = usePolicyStore(isScreenContextAllowed);
  const skillsCount = useSkillsStore((state) => state.skills.length);
  const skillsLoaded = useSkillsStore((state) => state.loaded);
  const skillsLoadError = useSkillsStore((state) => state.loadError);
  const sharedDictionaryCount = useSharedDictionaryStore(
    (state) => state.snapshot?.entries.length ?? 0
  );
  const screenPermission = useScreenRecordingPermission();

  const settingsSlice = useSettingsStore(
    useShallow((s) => ({
      enterpriseSetupMode: s.enterpriseSetupMode,
      dictationKey: s.dictationKey,
      agentName: s.agentName,
      gcalCount: s.gcalAccounts.length,
      mcalCount: s.mcalAccounts.length,
      appleCalendarConnected: s.appleCalendarConnected,
      toneStyleEnabled: s.toneStyleEnabled,
      appDictationRules: s.appDictationRules,
      customDictionary: s.customDictionary,
      snippetsCount: s.snippets.length,
      useDictationTranslation: s.useDictationTranslation,
      translationTargetLanguage: s.translationTargetLanguage,
      translationKey: s.translationKey,
      transformHotkeyCount: Object.keys(s.transformHotkeys).length,
      customTransformsCount: s.customTransforms.length,
      voiceAgentScreenContext: s.voiceAgentScreenContext,
      annotateEnabled: s.annotateEnabled,
      annotateKey: s.annotateKey,
    }))
  );

  const managedAgent = useManagedScopeResolution(
    "dictationAgent",
    settingsSlice.enterpriseSetupMode
  );
  const hotkeyModeInfo = useHotkeyModeInfo("finish-setup", settingsSlice.dictationKey);

  // Load installed skills once while the guide is active so the Skills step reflects reality.
  useEffect(() => {
    if (retired || !agentAllowed || skillsLoaded || skillsLoadError) return;
    void refreshSkills();
  }, [retired, agentAllowed, skillsLoaded, skillsLoadError]);

  const screenContextVisionPossible = useMemo(
    () => canUseVisionByPolicy(policy, managedAgent, localOnly),
    [policy, managedAgent, localOnly]
  );

  const visibleSteps = useMemo(
    () =>
      getVisibleFinishSetupSteps({
        agentAllowed,
        screenContextAllowed,
        screenContextSupported: screenPermission.supported,
        screenContextVisionPossible,
        isMac,
        localOnly,
      }),
    [
      agentAllowed,
      screenContextAllowed,
      screenPermission.supported,
      screenContextVisionPossible,
      localOnly,
    ]
  );

  const skippedSet = useMemo(() => new Set<FinishSetupStepId>(skippedList), [skippedList]);

  const customDictionaryCount = useMemo(
    () =>
      countUserDictionaryEntries(
        settingsSlice.customDictionary,
        settingsSlice.agentName,
        sharedDictionaryCount
      ),
    [settingsSlice.customDictionary, settingsSlice.agentName, sharedDictionaryCount]
  );

  const snapshot: FinishSetupSnapshot = useMemo(
    () => ({
      isMac,
      screenRecordingGranted: screenPermission.granted,
      gcalCount: settingsSlice.gcalCount,
      mcalCount: settingsSlice.mcalCount,
      appleCalendarConnected: settingsSlice.appleCalendarConnected,
      toneStyleEnabled: settingsSlice.toneStyleEnabled,
      appDictationRules: settingsSlice.appDictationRules,
      customDictionaryCount,
      snippetsCount: settingsSlice.snippetsCount,
      useDictationTranslation: settingsSlice.useDictationTranslation,
      translationTargetLanguage: settingsSlice.translationTargetLanguage,
      translationKey: settingsSlice.translationKey,
      transformHotkeyCount: settingsSlice.transformHotkeyCount,
      customTransformsCount: settingsSlice.customTransformsCount,
      waylandXWaylandOnly: hotkeyModeInfo.waylandXWaylandOnly,
      voiceAgentScreenContext: settingsSlice.voiceAgentScreenContext,
      annotateEnabled: settingsSlice.annotateEnabled,
      annotateKey: settingsSlice.annotateKey,
      skillsCount,
    }),
    [
      screenPermission.granted,
      settingsSlice,
      customDictionaryCount,
      hotkeyModeInfo.waylandXWaylandOnly,
      skillsCount,
    ]
  );

  const statuses = useMemo(() => {
    const map = {} as Record<FinishSetupStepId, FinishSetupStepStatus>;
    for (const step of visibleSteps) {
      map[step.id] = getFinishSetupStepStatus(step.id, snapshot, skippedSet);
    }
    return map;
  }, [visibleSteps, snapshot, skippedSet]);

  const totalCount = visibleSteps.length;
  const resolvedCount = useMemo(
    () => visibleSteps.filter((step) => statuses[step.id] !== "pending").length,
    [visibleSteps, statuses]
  );
  const allResolved = totalCount > 0 && resolvedCount >= totalCount;

  const retirePermanently = useCallback(() => {
    setFinishSetupRetired(true, localStorage, accountScope);
    setScopedState((current) =>
      current.scope === accountScope
        ? { ...current, retired: true, manuallyReopened: false }
        : { ...readScopedState(accountScope), retired: true, manuallyReopened: false }
    );
    setGuidedStepId(null);
  }, [accountScope]);

  const reopenGuide = useCallback(() => {
    setFinishSetupRetired(false, localStorage, accountScope);
    setScopedState((current) =>
      current.scope === accountScope
        ? { ...current, retired: false, manuallyReopened: true }
        : { ...readScopedState(accountScope), retired: false, manuallyReopened: true }
    );
  }, [accountScope]);

  const markOpened = useCallback(() => {
    setFinishSetupOpened(true, localStorage, accountScope);
    setScopedState((current) =>
      current.scope === accountScope
        ? { ...current, hasOpened: true }
        : { ...readScopedState(accountScope), hasOpened: true }
    );
  }, [accountScope]);

  // Automatically retire Finish Setup once every visible step is resolved and all
  // async policy/permission/skills checks have settled — holding off while the user
  // is actively on Finish Setup, viewing a Coach Bar, or explicitly reopened the guide.
  useEffect(() => {
    if (
      scopedState.scope !== accountScope ||
      retired ||
      manuallyReopened ||
      !allResolved ||
      pauseAutoRetire ||
      guidedStepId !== null
    ) {
      return;
    }
    const signedInPolicyMatches =
      !isSignedIn || localOnly || !user?.id || policyAccountId === user.id;
    const policySettled =
      signedInPolicyMatches &&
      (policy.status === "managed" ||
        policy.status === "unmanaged" ||
        (policy.status === "idle" && !isSignedIn));
    if (!policySettled) return;
    if (isMac && !screenPermission.loaded) return;
    if (agentAllowed && !skillsLoaded && !skillsLoadError && !skippedSet.has("skills")) return;
    retirePermanently();
  }, [
    scopedState.scope,
    accountScope,
    retired,
    manuallyReopened,
    allResolved,
    pauseAutoRetire,
    guidedStepId,
    policy.status,
    policyAccountId,
    localOnly,
    user?.id,
    isSignedIn,
    screenPermission.loaded,
    agentAllowed,
    skillsLoaded,
    skillsLoadError,
    skippedSet,
    retirePermanently,
  ]);

  const skipStep = useCallback(
    (stepId: FinishSetupStepId) => {
      if (stepId === "toneStyle") {
        dismissToneStyleBanner();
      }
      setScopedState((current) => {
        const base = current.scope === accountScope ? current : readScopedState(accountScope);
        if (base.skippedList.includes(stepId)) return base;
        const next = [...base.skippedList, stepId];
        writeSkippedSteps(next, localStorage, accountScope);
        return { ...base, skippedList: next };
      });
    },
    [accountScope]
  );

  const getNextPending = useCallback(
    (afterStepId: FinishSetupStepId) => getNextPendingStep(afterStepId, visibleSteps, statuses),
    [visibleSteps, statuses]
  );

  return useMemo(
    () => ({
      visibleSteps,
      statuses,
      resolvedCount,
      totalCount,
      allResolved,
      isRetired: retired,
      hasOpened,
      guidedStepId,
      setGuidedStepId,
      markOpened,
      skipStep,
      retirePermanently,
      reopenGuide,
      getNextPending,
      screenPermission,
      hotkeyModeInfo,
    }),
    [
      visibleSteps,
      statuses,
      resolvedCount,
      totalCount,
      allResolved,
      retired,
      hasOpened,
      guidedStepId,
      markOpened,
      skipStep,
      retirePermanently,
      reopenGuide,
      getNextPending,
      screenPermission,
      hotkeyModeInfo,
    ]
  );
}
