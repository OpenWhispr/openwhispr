import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { ArrowRight, Check, Info, Minus, Monitor, Wand2 } from "../icons";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import { Tooltip } from "../ui/tooltip";
import { cn } from "../lib/utils";
import { PAGE_CONTENT_WIDTH_CLASS } from "../ui/pageWidth";
import { HotkeyListInput } from "../ui/HotkeyListInput";
import LanguageSelector from "../ui/LanguageSelector";
import PermissionCard from "../ui/PermissionCard";
import WaylandShortcutSetupInfo from "../ui/WaylandShortcutSetupInfo";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { AlertDialog } from "../ui/dialog";
import { useToast } from "../ui/useToast";
import { useAuth } from "../../hooks/useAuth";
import { useDialogs } from "../../hooks/useDialogs";
import { useComputerProfile } from "../../hooks/useComputerProfile";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import { useTransformModelIssue } from "../../hooks/useTransformModelIssue";
import type { HotkeyModeInfo } from "../../hooks/useHotkeyModeInfo";
import type { FinishSetupScreenPermission } from "../../hooks/useFinishSetup";
import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { isScreenContextAllowed } from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import { useSettingsStore, MAX_TRANSLATION_TARGETS } from "../../stores/settingsStore";
import { getCachedPlatform } from "../../utils/platform";
import { validateHotkeyForSlot, type LabeledHotkeySlot } from "../../utils/hotkeyValidation";
import { buildTransformConflictSlots } from "../../helpers/transforms";
import registry from "../../config/languageRegistry.json";
import ConnectCalendarCard from "../ConnectCalendarCard";
import { ScreenContextControlWarning } from "../WindowsControlWarning";
import FinishSetupPrerequisiteCard from "./FinishSetupPrerequisiteCard";
import {
  getNextPendingStep,
  resolveFinishSetupPrerequisite,
  type FinishSetupStepId,
  type FinishSetupStepSpec,
  type FinishSetupStepStatus,
} from "./finishSetupState";
import type { ControlPanelView } from "../controlPanelNav";
import type { IntegrationsSection } from "../integrations/integrationsSections";

const TRANSLATION_TARGET_OPTIONS = registry.languages
  .filter((lang) => lang.code !== "auto")
  .map(({ code, label, flag }) => ({ value: code, label, flag }));

interface FinishSetupViewProps {
  visibleSteps: FinishSetupStepSpec[];
  statuses: Record<FinishSetupStepId, FinishSetupStepStatus>;
  resolvedCount: number;
  totalCount: number;
  allResolved: boolean;
  screenPermission: FinishSetupScreenPermission;
  hotkeyModeInfo: HotkeyModeInfo;
  initialStepId?: FinishSetupStepId | null;
  onInitialStepHandled?: () => void;
  onSkipStep: (stepId: FinishSetupStepId) => void;
  onDismissGuide: () => void;
  onCompleteGuide?: () => void;
  onNavigateGuidedStep: (
    stepId: FinishSetupStepId,
    targetView: Exclude<ControlPanelView, "finish-setup">,
    integrationsSection?: IntegrationsSection
  ) => void;
  onOpenSettings: (section?: string, subTab?: string) => void;
}

function StepStatusCircle({
  status,
  hasPrerequisite,
  prereqLabel,
  doneLabel,
  skippedLabel,
}: {
  status: FinishSetupStepStatus;
  hasPrerequisite: boolean;
  prereqLabel: string;
  doneLabel: string;
  skippedLabel: string;
}) {
  if (status === "done") {
    return (
      <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-green-solid text-on-solid">
        <Check size={10} strokeWidth={3} aria-hidden="true" />
        <span className="sr-only">{doneLabel}</span>
      </span>
    );
  }
  if (status === "skipped") {
    return (
      <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-surface-tertiary text-secondary">
        <Minus size={10} strokeWidth={2.5} aria-hidden="true" />
        <span className="sr-only">{skippedLabel}</span>
      </span>
    );
  }
  if (hasPrerequisite) {
    return (
      <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border border-amber-solid text-[11px] font-bold text-amber">
        <span aria-hidden="true">!</span>
        <span className="sr-only">{prereqLabel}</span>
      </span>
    );
  }
  return <span className="size-[18px] shrink-0 rounded-full border border-hover" />;
}

export default function FinishSetupView({
  visibleSteps,
  statuses,
  resolvedCount,
  totalCount,
  allResolved,
  screenPermission,
  hotkeyModeInfo,
  initialStepId,
  onInitialStepHandled,
  onSkipStep,
  onDismissGuide,
  onCompleteGuide,
  onNavigateGuidedStep,
  onOpenSettings,
}: FinishSetupViewProps): ReactElement {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { isSignedIn, isOfflineAccount } = useAuth();
  const { alertDialog, showAlertDialog, hideAlertDialog } = useDialogs();
  const computerProfile = useComputerProfile();
  const policy = usePolicySnapshot();
  const localOnly = usePolicyStore((s) => s.localOnly);
  const transformModelIssue = useTransformModelIssue(true);

  const settingsSlice = useSettingsStore(
    useShallow((s) => ({
      isSignedIn: s.isSignedIn,
      enterpriseSetupMode: s.enterpriseSetupMode,
      spokenLanguages: s.spokenLanguages,
      useCleanupModel: s.useCleanupModel,
      useDictationAgent: s.useDictationAgent,
      voiceAgentScreenContext: s.voiceAgentScreenContext,
      annotateEnabled: s.annotateEnabled,
      annotateKey: s.annotateKey,
      pasteLastKey: s.pasteLastKey,
      useDictationAgentVisionModel: s.useDictationAgentVisionModel,
      useDictationTranslation: s.useDictationTranslation,
      translationTargetLanguage: s.translationTargetLanguage,
      translationTargets: s.translationTargets,
      translationKey: s.translationKey,
      dictationKey: s.dictationKey,
      meetingKey: s.meetingKey,
      voiceAgentKey: s.voiceAgentKey,
      transformHotkeys: s.transformHotkeys,
      customTransforms: s.customTransforms,
      // Subscribe to LLM selection & credential fields so prerequisites recompute reactively.
      cleanupMode: s.cleanupMode,
      cleanupProvider: s.cleanupProvider,
      cleanupModel: s.cleanupModel,
      cleanupCloudMode: s.cleanupCloudMode,
      cleanupCloudBaseUrl: s.cleanupCloudBaseUrl,
      cleanupRemoteUrl: s.cleanupRemoteUrl,
      translationMode: s.translationMode,
      translationProvider: s.translationProvider,
      translationModel: s.translationModel,
      translationCloudMode: s.translationCloudMode,
      translationCloudBaseUrl: s.translationCloudBaseUrl,
      translationRemoteUrl: s.translationRemoteUrl,
      dictationAgentMode: s.dictationAgentMode,
      dictationAgentProvider: s.dictationAgentProvider,
      dictationAgentModel: s.dictationAgentModel,
      dictationAgentCloudMode: s.dictationAgentCloudMode,
      dictationAgentCloudBaseUrl: s.dictationAgentCloudBaseUrl,
      dictationAgentRemoteUrl: s.dictationAgentRemoteUrl,
      dictationAgentVisionMode: s.dictationAgentVisionMode,
      dictationAgentVisionProvider: s.dictationAgentVisionProvider,
      dictationAgentVisionModel: s.dictationAgentVisionModel,
      dictationAgentVisionCloudMode: s.dictationAgentVisionCloudMode,
      dictationAgentVisionCloudBaseUrl: s.dictationAgentVisionCloudBaseUrl,
      openaiApiKey: s.openaiApiKey,
      anthropicApiKey: s.anthropicApiKey,
      geminiApiKey: s.geminiApiKey,
      groqApiKey: s.groqApiKey,
      mistralApiKey: s.mistralApiKey,
      openrouterApiKey: s.openrouterApiKey,
      tinfoilApiKey: s.tinfoilApiKey,
      cortiApiKey: s.cortiApiKey,
      setTranslationTargetLanguage: s.setTranslationTargetLanguage,
      setTranslationTargets: s.setTranslationTargets,
      setTranslationKey: s.setTranslationKey,
      setUseDictationTranslation: s.setUseDictationTranslation,
      setVoiceAgentScreenContext: s.setVoiceAgentScreenContext,
      setAnnotateEnabled: s.setAnnotateEnabled,
      setAnnotateKey: s.setAnnotateKey,
    }))
  );

  const managedCleanup = useManagedScopeResolution(
    "dictationCleanup",
    settingsSlice.enterpriseSetupMode
  );
  const managedTranslation = useManagedScopeResolution(
    "dictationTranslation",
    settingsSlice.enterpriseSetupMode
  );
  const managedAgent = useManagedScopeResolution(
    "dictationAgent",
    settingsSlice.enterpriseSetupMode
  );

  const {
    isMacOS,
    granted: screenGranted,
    needsRelaunch: screenNeedsRelaunch,
    request: requestScreenAccess,
  } = screenPermission;

  const {
    isUsingNativeShortcut,
    isUsingHyprland,
    hyprlandConfigStatus,
    waylandXWaylandOnly,
    compositorBindCommand,
  } = hotkeyModeInfo;

  const [committingTranslationKey, setCommittingTranslationKey] = useState(false);
  const [committingAnnotateKey, setCommittingAnnotateKey] = useState(false);

  const defaultSelected = useMemo<FinishSetupStepId>(() => {
    if (initialStepId && visibleSteps.some((step) => step.id === initialStepId)) {
      return initialStepId;
    }
    return (
      visibleSteps.find((step) => statuses[step.id] === "pending")?.id ??
      visibleSteps[0]?.id ??
      "calendar"
    );
  }, [initialStepId, visibleSteps, statuses]);

  const [selectedStepId, setSelectedStepId] = useState<FinishSetupStepId>(defaultSelected);

  // Sync if the caller asks to focus a specific step (e.g. clicking "Next step" from coach bar).
  useEffect(() => {
    if (!initialStepId) return;
    if (visibleSteps.some((step) => step.id === initialStepId)) {
      setSelectedStepId(initialStepId);
    }
    onInitialStepHandled?.();
  }, [initialStepId, visibleSteps, onInitialStepHandled]);

  // Keep selection valid if policy hides the currently selected step.
  const activeStep =
    visibleSteps.find((step) => step.id === selectedStepId) ?? visibleSteps[0] ?? null;

  const prerequisitesByStep = useMemo(() => {
    const fullSettings = { ...useSettingsStore.getState(), ...settingsSlice };
    const managedScopes = {
      dictationCleanup: managedCleanup,
      dictationTranslation: managedTranslation,
      dictationAgent: managedAgent,
    };
    const map = {} as Record<FinishSetupStepId, ReturnType<typeof resolveFinishSetupPrerequisite>>;
    for (const step of visibleSteps) {
      map[step.id] = resolveFinishSetupPrerequisite({
        stepId: step.id,
        settings: fullSettings,
        policy,
        computerProfile,
        managedScopes,
        transformModelIssue,
        localOnly,
      });
    }
    return map;
  }, [
    visibleSteps,
    settingsSlice,
    policy,
    computerProfile,
    managedCleanup,
    managedTranslation,
    managedAgent,
    transformModelIssue,
    localOnly,
  ]);

  const progressPct = totalCount > 0 ? Math.round((resolvedCount / totalCount) * 100) : 0;

  const advanceAfter = (stepId: FinishSetupStepId) => {
    const next = getNextPendingStep(stepId, visibleSteps, statuses);
    if (next) setSelectedStepId(next);
  };

  const handleSkip = (stepId: FinishSetupStepId) => {
    onSkipStep(stepId);
    advanceAfter(stepId);
  };

  const transformConflictSlots: LabeledHotkeySlot[] = useMemo(
    () =>
      buildTransformConflictSlots(
        settingsSlice.transformHotkeys,
        settingsSlice.customTransforms,
        t
      ),
    [settingsSlice.transformHotkeys, settingsSlice.customTransforms, t]
  );

  const screenContextAllowedByPolicy = isScreenContextAllowed(policy);
  const annotateSupportedAndAllowed = screenContextAllowedByPolicy && screenPermission.supported;
  const annotateActive = settingsSlice.annotateEnabled && annotateSupportedAndAllowed;
  const activeAnnotateKey = annotateActive ? settingsSlice.annotateKey : "";

  const validateTranslationHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": settingsSlice.dictationKey,
        "settingsPage.general.meetingHotkey.title": settingsSlice.meetingKey,
        "settingsPage.general.voiceAgentHotkey.title": settingsSlice.voiceAgentKey,
        "settingsPage.general.annotateHotkey.title": activeAnnotateKey,
        "settingsPage.general.pasteLastHotkey.title": settingsSlice.pasteLastKey,
      },
      t,
      transformConflictSlots
    );

  const validateAnnotateHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": settingsSlice.dictationKey,
        "settingsPage.general.meetingHotkey.title": settingsSlice.meetingKey,
        "settingsPage.general.voiceAgentHotkey.title": settingsSlice.voiceAgentKey,
        "settingsPage.general.translationHotkey.title": settingsSlice.translationKey,
        "settingsPage.general.pasteLastHotkey.title": settingsSlice.pasteLastKey,
      },
      t,
      transformConflictSlots
    );

  const handleCommitAnnotateHotkey = async (hotkey: string): Promise<boolean> => {
    setCommittingAnnotateKey(true);
    try {
      const result = await settingsSlice.setAnnotateKey(hotkey);
      if (!result.success) {
        showAlertDialog({
          title: t("hooks.hotkeyRegistration.titles.notRegistered"),
          description: result.message || t("hooks.hotkeyRegistration.errors.failedToRegister"),
        });
      }
      return result.success;
    } finally {
      setCommittingAnnotateKey(false);
    }
  };

  const handleToggleAnnotate = async (enabled: boolean): Promise<void> => {
    if (!enabled) {
      if (settingsSlice.annotateKey) {
        const cleared = await handleCommitAnnotateHotkey("");
        if (!cleared) return;
      }
      settingsSlice.setAnnotateEnabled(false);
      return;
    }
    settingsSlice.setAnnotateEnabled(true);
    if (isMacOS && !screenGranted) {
      void requestScreenAccess();
    }
  };

  const handleTranslationTargetChange = (code: string) => {
    if (!code) return;
    settingsSlice.setTranslationTargetLanguage(code);
    if (!settingsSlice.translationTargets.includes(code)) {
      const nextTargets =
        settingsSlice.translationTargets.length >= MAX_TRANSLATION_TARGETS
          ? [...settingsSlice.translationTargets.slice(0, MAX_TRANSLATION_TARGETS - 1), code]
          : [...settingsSlice.translationTargets, code];
      settingsSlice.setTranslationTargets(nextTargets);
    }
  };

  const handleCommitTranslationHotkey = async (hotkey: string): Promise<boolean> => {
    setCommittingTranslationKey(true);
    try {
      const result = await settingsSlice.setTranslationKey(hotkey);
      if (!result.success) {
        showAlertDialog({
          title: t("hooks.hotkeyRegistration.titles.notRegistered"),
          description: result.message || t("hooks.hotkeyRegistration.errors.failedToRegister"),
        });
      }
      return result.success;
    } finally {
      setCommittingTranslationKey(false);
    }
  };

  const handleEnableTranslation = () => {
    const target = settingsSlice.translationTargetLanguage.trim();
    if (!target) return;
    handleTranslationTargetChange(target);
    settingsSlice.setUseDictationTranslation(true);
    toast({ title: t("finishSetup.steps.translation.enabledToast"), variant: "success" });
    if (settingsSlice.translationKey.trim()) {
      advanceAfter("translation");
    }
  };

  const handleDisableScreenContext = () => {
    settingsSlice.setVoiceAgentScreenContext(false);
    void window.electronAPI?.setScreenContextEnabled?.(false);
    toast({ title: t("finishSetup.steps.screenContext.disabledToast") });
  };

  const handleEnableScreenContext = async () => {
    settingsSlice.setVoiceAgentScreenContext(true);
    void window.electronAPI?.setScreenContextEnabled?.(true);
    if (isMacOS && !screenGranted) {
      const grantedNow = await requestScreenAccess();
      if (!grantedNow) return;
    }
    toast({
      title: t("finishSetup.steps.screenContext.enabledToast"),
      variant: "success",
      duration: 5000,
      actions: [
        {
          label: t("finishSetup.undo"),
          onClick: () => {
            settingsSlice.setVoiceAgentScreenContext(false);
            void window.electronAPI?.setScreenContextEnabled?.(false);
          },
        },
      ],
    });
  };

  const showReferralSnippetExample = isSignedIn && !isOfflineAccount && !localOnly;
  const isLinux = getCachedPlatform() === "linux";
  const translationCompositorCommand = compositorBindCommand.includes("--toggle-dictation")
    ? compositorBindCommand.replace("--toggle-dictation", "--toggle-translation")
    : `${compositorBindCommand} --toggle-translation`;

  const renderStepHeader = (stepId: FinishSetupStepId) => (
    <div>
      <h2 className="text-lg font-medium text-primary">{t(`finishSetup.steps.${stepId}.title`)}</h2>
      <p className="mt-1.5 text-sm leading-relaxed text-secondary">
        {t(`finishSetup.steps.${stepId}.description`)}
      </p>
    </div>
  );

  const renderSkipButton = (stepId: FinishSetupStepId, status: FinishSetupStepStatus) =>
    status !== "done" ? (
      <Button
        variant="ghost"
        size="sm"
        className="h-9 px-3 text-xs font-normal text-secondary hover:text-primary"
        onClick={() => handleSkip(stepId)}
      >
        {t("finishSetup.skip")}
      </Button>
    ) : null;

  const renderStepDetail = (step: FinishSetupStepSpec) => {
    const status = statuses[step.id];
    const prerequisite = prerequisitesByStep[step.id];
    const blocked = Boolean(prerequisite);
    const hasNextPending = getNextPendingStep(step.id, visibleSteps, statuses) !== null;

    if (step.id === "calendar") {
      return (
        <div className="space-y-5">
          {renderStepHeader("calendar")}

          {status === "done" ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-green bg-green-surface px-4 py-3 text-xs font-medium text-green">
              <span>{t("finishSetup.steps.calendar.connectedNotice")}</span>
              {hasNextPending && (
                <Button
                  size="sm"
                  className="h-7 gap-1 px-3 text-xs"
                  onClick={() => advanceAfter("calendar")}
                >
                  {t("finishSetup.coach.nextStep")}
                  <ArrowRight size={12} className="rtl:rotate-180" />
                </Button>
              )}
            </div>
          ) : (
            <>
              <ConnectCalendarCard embedded />
              <div className="flex items-center gap-2.5">
                {renderSkipButton("calendar", status)}
              </div>
            </>
          )}
        </div>
      );
    }

    if (step.id === "toneStyle") {
      return (
        <div className="space-y-5">
          {renderStepHeader("toneStyle")}

          {prerequisite && (
            <FinishSetupPrerequisiteCard
              key={step.id}
              prerequisite={prerequisite}
              onOpenSettings={onOpenSettings}
            />
          )}

          <div
            className={cn(
              "overflow-hidden rounded-2xl border border-default/70 bg-surface-secondary/40 text-xs",
              blocked && "opacity-50"
            )}
          >
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-default/60 bg-surface-secondary/80 px-4 py-2 text-[11px] font-medium text-secondary">
              <span>{t("finishSetup.steps.toneStyle.tableWhere")}</span>
              <span>{t("finishSetup.steps.toneStyle.tableStyle")}</span>
            </div>
            <div className="divide-y divide-default/60">
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-medium text-primary">
                    {t("toneStyle.categories.personal.title")}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-secondary">
                    {t("finishSetup.steps.toneStyle.examplePersonalSample")}
                  </p>
                </div>
                <span className="shrink-0 text-xs text-secondary">
                  {t("toneStyle.tones.very_casual")}
                </span>
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-medium text-primary">{t("toneStyle.categories.work.title")}</p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-secondary">
                    {t("finishSetup.steps.toneStyle.exampleWorkSample")}
                  </p>
                </div>
                <span className="shrink-0 text-xs text-secondary">
                  {t("toneStyle.tones.casual")}
                </span>
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-medium text-primary">
                    {t("toneStyle.categories.email.title")}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-secondary">
                    {t("finishSetup.steps.toneStyle.exampleEmailSample")}
                  </p>
                </div>
                <span className="shrink-0 text-xs text-secondary">
                  {t("toneStyle.tones.formal")}
                </span>
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-medium text-primary">
                    {t("finishSetup.steps.toneStyle.exampleAppRule")}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-secondary">
                    {t("finishSetup.steps.toneStyle.exampleAppRuleSample")}
                  </p>
                </div>
                <span className="shrink-0 text-xs text-secondary">
                  {t("finishSetup.steps.toneStyle.exampleAppRuleBadge")}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              className="h-9 gap-1.5 px-4 text-xs"
              disabled={blocked}
              onClick={() => onNavigateGuidedStep("toneStyle", "toneStyle")}
            >
              {t("finishSetup.steps.toneStyle.action")}
              <ArrowRight size={13} className="rtl:rotate-180" />
            </Button>
            {renderSkipButton("toneStyle", status)}
          </div>
        </div>
      );
    }

    if (step.id === "dictionary") {
      return (
        <div className="space-y-5">
          {renderStepHeader("dictionary")}

          <div className="flex items-center justify-center gap-3 rounded-2xl border border-default/70 bg-surface-secondary/40 px-4 py-5 text-xs">
            <span className="rounded-lg bg-surface-tertiary px-3 py-1.5 text-secondary line-through">
              <bdi dir="ltr">{t("finishSetup.steps.dictionary.exampleBefore")}</bdi>
            </span>
            <ArrowRight size={13} className="shrink-0 text-brand-solid rtl:rotate-180" />
            <span className="rounded-lg bg-brand-solid/12 px-3 py-1.5 font-semibold text-brand">
              <bdi dir="ltr">OpenWhispr</bdi>
            </span>
          </div>

          {!settingsSlice.useCleanupModel && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-default/70 bg-surface-secondary/40 px-3.5 py-2.5 text-xs text-secondary">
              <span>{t("finishSetup.steps.dictionary.cleanupTip")}</span>
              <button
                type="button"
                onClick={() => setSelectedStepId("toneStyle")}
                className="shrink-0 rounded-sm font-medium text-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30"
              >
                {t("finishSetup.steps.dictionary.cleanupTipAction")}
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              className="h-9 gap-1.5 px-4 text-xs"
              onClick={() => onNavigateGuidedStep("dictionary", "dictionary")}
            >
              {t("finishSetup.steps.dictionary.action")}
              <ArrowRight size={13} className="rtl:rotate-180" />
            </Button>
            {renderSkipButton("dictionary", status)}
          </div>
        </div>
      );
    }

    if (step.id === "snippets") {
      return (
        <div className="space-y-5">
          {renderStepHeader("snippets")}

          <div className="rounded-2xl border border-default/70 bg-surface-secondary/40 p-4 space-y-1.5 text-xs">
            <p className="flex flex-wrap items-center gap-1.5 text-secondary">
              <span>{t("finishSetup.steps.snippets.exampleTriggerLabel")}</span>
              <span className="rounded-md bg-surface-tertiary px-2 py-0.5 font-medium text-primary">
                {t(
                  showReferralSnippetExample
                    ? "dictionary.snippets.presets.referralTrigger"
                    : "dictionary.snippets.presets.signoffTrigger"
                )}
              </span>
            </p>
            <p className="flex items-center gap-1.5 font-medium text-brand">
              <ArrowRight size={12} aria-hidden="true" className="shrink-0 rtl:rotate-180" />
              <span>
                {t(
                  showReferralSnippetExample
                    ? "finishSetup.steps.snippets.exampleOutput"
                    : "finishSetup.steps.snippets.exampleOutputSignoff"
                )}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              className="h-9 gap-1.5 px-4 text-xs"
              onClick={() => onNavigateGuidedStep("snippets", "snippets")}
            >
              {t("finishSetup.steps.snippets.action")}
              <ArrowRight size={13} className="rtl:rotate-180" />
            </Button>
            {renderSkipButton("snippets", status)}
          </div>
        </div>
      );
    }

    if (step.id === "translation") {
      const hasTarget = settingsSlice.translationTargetLanguage.trim().length > 0;
      const hasShortcut = settingsSlice.translationKey.trim().length > 0;
      const translationEnabledWithTarget = settingsSlice.useDictationTranslation && hasTarget;

      return (
        <div className="space-y-5">
          {renderStepHeader("translation")}

          {prerequisite && (
            <FinishSetupPrerequisiteCard
              key={step.id}
              prerequisite={prerequisite}
              onOpenSettings={onOpenSettings}
            />
          )}

          {isUsingHyprland && hyprlandConfigStatus && !hyprlandConfigStatus.canWrite && (
            <Alert>
              <Info className="h-4 w-4" />
              <AlertTitle>
                {t("settingsPage.general.hotkey.hyprlandConfigWriteWarningTitle")}
              </AlertTitle>
              <AlertDescription>
                <BidiInterpolatedText
                  text={t("settingsPage.general.hotkey.hyprlandConfigWriteWarningDescription", {
                    path: BIDI_VALUE_TOKEN,
                  })}
                  value={hyprlandConfigStatus.path}
                />
              </AlertDescription>
            </Alert>
          )}

          <div
            inert={blocked || undefined}
            className={cn(
              "space-y-4 rounded-2xl border border-default/70 bg-surface-secondary/40 p-4",
              blocked && "pointer-events-none opacity-50"
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-medium text-primary">
                  {t("finishSetup.steps.translation.targetLabel")}
                </p>
                <p className="text-xs text-secondary">
                  {t("finishSetup.steps.translation.targetDescription")}
                </p>
              </div>
              <LanguageSelector
                ariaLabel={t("finishSetup.steps.translation.targetLabel")}
                value={settingsSlice.translationTargetLanguage || ""}
                onChange={handleTranslationTargetChange}
                options={TRANSLATION_TARGET_OPTIONS}
                placeholder={t("dictationTranslation.addTarget")}
                className="min-w-40"
              />
            </div>

            <div className="border-t border-default/60 pt-4 space-y-2">
              <div>
                <p className="text-xs font-medium text-primary">
                  {t("settingsPage.general.translationHotkey.title")}
                </p>
                <p className="text-xs text-secondary">
                  {t("settingsPage.general.translationHotkey.description")}
                </p>
              </div>
              <HotkeyListInput
                ariaLabel={t("settingsPage.general.translationHotkey.title")}
                value={settingsSlice.translationKey}
                onChange={(list) => handleCommitTranslationHotkey(list)}
                onClear={() => handleCommitTranslationHotkey("")}
                validate={validateTranslationHotkey}
                disabled={committingTranslationKey || blocked}
                maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
              />
              {isLinux && waylandXWaylandOnly && (
                <WaylandShortcutSetupInfo command={translationCompositorCommand} />
              )}
              {translationEnabledWithTarget && !hasShortcut && !waylandXWaylandOnly && (
                <p className="text-xs text-amber">
                  {t("finishSetup.steps.translation.shortcutHint")}
                </p>
              )}
            </div>
          </div>

          {status === "done" ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-green bg-green-surface px-4 py-3 text-xs font-medium text-green">
              <span>{t("finishSetup.steps.translation.savedAction")}</span>
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2.5 text-xs font-normal text-secondary hover:text-primary"
                  onClick={() => onOpenSettings("llms", "dictationTranslation")}
                >
                  {t("finishSetup.steps.translation.moreOptions")}
                </Button>
                {hasNextPending && (
                  <Button
                    size="sm"
                    className="h-7 gap-1 px-3 text-xs"
                    onClick={() => advanceAfter("translation")}
                  >
                    {t("finishSetup.coach.nextStep")}
                    <ArrowRight size={12} aria-hidden="true" className="rtl:rotate-180" />
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              <Button
                size="sm"
                className="h-9 px-4 text-xs"
                disabled={blocked || !hasTarget || translationEnabledWithTarget}
                onClick={handleEnableTranslation}
              >
                {translationEnabledWithTarget
                  ? t("finishSetup.steps.translation.savedAction")
                  : t("finishSetup.steps.translation.enableAction")}
              </Button>
              {renderSkipButton("translation", status)}
              <Button
                variant="ghost"
                size="sm"
                className="h-9 px-3 text-xs text-secondary hover:text-primary"
                onClick={() => onOpenSettings("llms", "dictationTranslation")}
              >
                {t("finishSetup.steps.translation.moreOptions")}
              </Button>
            </div>
          )}
        </div>
      );
    }

    if (step.id === "transforms") {
      return (
        <div className="space-y-5">
          {renderStepHeader("transforms")}

          {prerequisite && (
            <FinishSetupPrerequisiteCard
              key={step.id}
              prerequisite={prerequisite}
              onOpenSettings={onOpenSettings}
            />
          )}

          <div className={cn("grid grid-cols-1 gap-2.5 sm:grid-cols-3", blocked && "opacity-50")}>
            {(["polish", "promptEngineer", "concise"] as const).map((presetKey) => (
              <div
                key={presetKey}
                className="rounded-xl border border-default/70 bg-surface-secondary/40 p-3 space-y-1"
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                  <Wand2 size={12} className="shrink-0 text-brand-solid" />
                  <span className="truncate">{t(`transforms.presets.${presetKey}.name`)}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-secondary">
                  {t(`transforms.presets.${presetKey}.description`)}
                </p>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              className="h-9 gap-1.5 px-4 text-xs"
              disabled={blocked}
              onClick={() => onNavigateGuidedStep("transforms", "transforms")}
            >
              {t("finishSetup.steps.transforms.action")}
              <ArrowRight size={13} className="rtl:rotate-180" />
            </Button>
            {renderSkipButton("transforms", status)}
          </div>
        </div>
      );
    }

    if (step.id === "screenContext") {
      const needsMacPermissionCard = isMacOS && !screenGranted;
      const assistantScreenReady =
        settingsSlice.voiceAgentScreenContext && (!isMacOS || screenGranted);

      return (
        <div className="space-y-5">
          {renderStepHeader("screenContext")}

          {!assistantScreenReady && !prerequisite && managedAgent.kind === "manual" && (
            <ScreenContextControlWarning />
          )}

          {prerequisite && (
            <FinishSetupPrerequisiteCard
              key={step.id}
              prerequisite={prerequisite}
              onOpenSettings={onOpenSettings}
            />
          )}

          {needsMacPermissionCard && (
            <PermissionCard
              icon={Monitor}
              title={t("dictationAgent.screenContext.permissionTitle")}
              description={t("dictationAgent.screenContext.permissionDescription")}
              granted={false}
              onRequest={() => void requestScreenAccess()}
              buttonText={t("onboarding.permissions.grantAccess")}
            />
          )}

          {isMacOS && screenNeedsRelaunch && (
            <p className="text-xs text-amber">{t("dictationAgent.screenContext.relaunchHint")}</p>
          )}

          {assistantScreenReady ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-green bg-green-surface px-4 py-3 text-xs font-medium text-green">
              <span>{t("finishSetup.steps.screenContext.enabledLabel")}</span>
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2.5 text-xs font-normal text-secondary hover:text-primary"
                  onClick={handleDisableScreenContext}
                >
                  {t("finishSetup.steps.screenContext.disableAction")}
                </Button>
                {hasNextPending && (
                  <Button
                    size="sm"
                    className="h-7 gap-1 px-3 text-xs"
                    onClick={() => advanceAfter("screenContext")}
                  >
                    {t("finishSetup.coach.nextStep")}
                    <ArrowRight size={12} className="rtl:rotate-180" />
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              {!needsMacPermissionCard && (
                <Button
                  size="sm"
                  className="h-9 px-4 text-xs"
                  disabled={blocked}
                  onClick={() => void handleEnableScreenContext()}
                >
                  {t("finishSetup.steps.screenContext.action")}
                </Button>
              )}
              {settingsSlice.voiceAgentScreenContext && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-9 px-3 text-xs font-normal text-secondary hover:text-primary"
                  onClick={handleDisableScreenContext}
                >
                  {t("finishSetup.steps.screenContext.disableAction")}
                </Button>
              )}
              {renderSkipButton("screenContext", status)}
            </div>
          )}

          {annotateSupportedAndAllowed && (
            <div className="rounded-2xl border border-default/70 bg-surface-secondary/40 p-4 space-y-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-primary">
                      {t("finishSetup.steps.screenContext.annotateTitle")}
                    </span>
                    <Badge
                      variant="secondary"
                      className="shrink-0 text-[10px] uppercase tracking-wide"
                    >
                      {t("common.beta")}
                    </Badge>
                  </div>
                  <p className="text-[11px] leading-relaxed text-secondary">
                    {t("finishSetup.steps.screenContext.annotateDescription")}
                  </p>
                </div>
                <Toggle
                  ariaLabel={t("finishSetup.steps.screenContext.annotateTitle")}
                  checked={annotateActive}
                  disabled={committingAnnotateKey || !annotateSupportedAndAllowed}
                  onChange={(checked) => void handleToggleAnnotate(checked)}
                />
              </div>

              {annotateActive && (
                <div className="space-y-2 border-t border-default/60 pt-3">
                  <span className="block text-xs font-medium text-primary">
                    {t("finishSetup.steps.screenContext.annotateShortcutLabel")}
                  </span>
                  <HotkeyListInput
                    ariaLabel={t("finishSetup.steps.screenContext.annotateShortcutLabel")}
                    value={settingsSlice.annotateKey}
                    onChange={handleCommitAnnotateHotkey}
                    onClear={() => handleCommitAnnotateHotkey("")}
                    validate={validateAnnotateHotkey}
                    disabled={committingAnnotateKey}
                    maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
                  />
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => onOpenSettings("hotkeys")}
                      className="rounded-sm text-[11px] font-medium text-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30"
                    >
                      {t("finishSetup.steps.screenContext.annotateMoreOptions")}
                    </button>
                    {status === "done" && !assistantScreenReady && hasNextPending && (
                      <Button
                        size="sm"
                        className="h-7 gap-1 px-3 text-xs"
                        onClick={() => advanceAfter("screenContext")}
                      >
                        {t("finishSetup.coach.nextStep")}
                        <ArrowRight size={12} aria-hidden="true" className="rtl:rotate-180" />
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      );
    }

    // skills
    return (
      <div className="space-y-5">
        {renderStepHeader("skills")}

        {prerequisite && (
          <FinishSetupPrerequisiteCard
            key={step.id}
            prerequisite={prerequisite}
            onOpenSettings={onOpenSettings}
          />
        )}

        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            size="sm"
            className="h-9 gap-1.5 px-4 text-xs"
            disabled={blocked}
            onClick={() => onNavigateGuidedStep("skills", "integrations", "skills")}
          >
            {t("finishSetup.steps.skills.action")}
            <ArrowRight size={13} className="rtl:rotate-180" />
          </Button>
          {renderSkipButton("skills", status)}
        </div>
      </div>
    );
  };

  return (
    <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-7")}>
      <AlertDialog
        open={alertDialog.open}
        onOpenChange={(open) => {
          if (!open) hideAlertDialog();
        }}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={() => {}}
      />

      <div className="flex flex-col gap-8 md:flex-row md:items-start md:gap-10">
        {/* Left column: quiet single-line checklist */}
        <div className="w-full shrink-0 md:w-64">
          <div className="mb-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium tabular-nums text-secondary">
                {t("finishSetup.progressCount", { done: resolvedCount, total: totalCount })}
              </span>
            </div>
            <div
              role="progressbar"
              aria-valuenow={progressPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuetext={t("finishSetup.progressCount", {
                done: resolvedCount,
                total: totalCount,
              })}
              aria-label={t("finishSetup.title")}
              className="mt-2 h-1 w-full overflow-hidden rounded-full bg-surface-tertiary"
            >
              <div
                className="h-full rounded-full bg-brand-solid transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>

          <ul className="space-y-1">
            {visibleSteps.map((step) => {
              const status = statuses[step.id];
              const isSelected = activeStep?.id === step.id;
              const hasPrereq = status === "pending" && Boolean(prerequisitesByStep[step.id]);
              const skippedLabel = t("finishSetup.status.skipped");
              const rowButton = (
                <button
                  type="button"
                  onClick={() => setSelectedStepId(step.id)}
                  aria-current={isSelected ? "step" : undefined}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-[13px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30",
                    isSelected
                      ? "bg-surface-tertiary font-medium text-primary"
                      : status === "pending"
                        ? "text-primary/80 hover:bg-text-primary/4 hover:text-primary"
                        : "text-secondary hover:bg-text-primary/4 hover:text-primary"
                  )}
                >
                  <StepStatusCircle
                    status={status}
                    hasPrerequisite={hasPrereq}
                    prereqLabel={t("finishSetup.prereq.neededSrLabel")}
                    doneLabel={t("finishSetup.status.done")}
                    skippedLabel={skippedLabel}
                  />
                  <span className="truncate">{t(`finishSetup.steps.${step.id}.navLabel`)}</span>
                </button>
              );

              return (
                <li key={step.id}>
                  {status === "skipped" ? (
                    <Tooltip content={skippedLabel} className="flex w-full">
                      {rowButton}
                    </Tooltip>
                  ) : (
                    rowButton
                  )}
                </li>
              );
            })}
          </ul>

          <div className="mt-5 pt-4 border-t border-default/60">
            <button
              type="button"
              onClick={onDismissGuide}
              className="rounded-sm text-xs text-secondary transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30"
            >
              {t("finishSetup.dismissGuide")}
            </button>
          </div>
        </div>

        {/* Right column: one focused step at a time */}
        <div className="min-w-0 flex-1 border-t border-default/60 pt-6 md:border-s md:border-t-0 md:ps-8 md:pt-1 space-y-5">
          {allResolved && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-green bg-green-surface px-4 py-3 text-xs">
              <div className="min-w-0">
                <p className="font-semibold text-green">{t("finishSetup.allCompleteTitle")}</p>
                <p className="mt-0.5 text-secondary">{t("finishSetup.allCompleteBody")}</p>
              </div>
              <Button
                size="sm"
                className="h-8 shrink-0 text-xs"
                onClick={onCompleteGuide ?? onDismissGuide}
              >
                {t("finishSetup.allCompleteAction")}
              </Button>
            </div>
          )}
          {activeStep && renderStepDetail(activeStep)}
        </div>
      </div>
    </div>
  );
}
