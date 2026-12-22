import CreatorLinkField from "./CreatorLinkField";
import { EnterpriseAudioSettings } from "./settings/EnterpriseAudioSettings";
import { useRegistryVersion } from "../hooks/useRegistryVersion";
import React, { useState, useCallback, useEffect, useRef, useId, useMemo } from "react";
import { useStore } from "zustand";
import type { SettingsNavigationStore } from "../stores/settingsNavigationStore";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import {
  Mic,
  Shield,
  FolderOpen,
  LogOut,
  UserCircle,
  Sun,
  Moon,
  Monitor,
  Cloud,
  Key,
  Cpu,
  Network,
  ShieldCheck,
  Sparkles,
  AlertTriangle,
  Loader2,
  CircleCheck,
  CircleX,
  RotateCw,
  BookOpen,
  Copy,
  Trash2,
} from "./icons";
import { useAuth } from "../hooks/useAuth";
import { resetForAccountChange as resetChatForAccountChange } from "../stores/chatTurnStore";
import { AUTH_URL, signOut, signOutDeletedAccount } from "../lib/auth";
import { deleteAccount } from "../lib/accountDeletionRequest";
import { executeAccountDeletion, reloadAfterAccountDeletion } from "../lib/accountDeletionFlow";
import { getBoundSessionGeneration, getValidatedAuthGeneration } from "../lib/authRequestContext";
import { checkoutErrorDescriptionKey } from "../lib/billingPortalError";
import { useBillingPortal } from "../hooks/useBillingPortal";
import { usePersonalPlanBilling } from "../hooks/usePersonalPlanBilling";
import MicPermissionWarning from "./ui/MicPermissionWarning";
import MicrophoneSettings from "./ui/MicrophoneSettings";
import PermissionCard from "./ui/PermissionCard";
import PasteToolsInfo from "./ui/PasteToolsInfo";
import NixOsPasteInfo from "./ui/NixOsPasteInfo";
import TranscriptionModelPicker from "./TranscriptionModelPicker";
import SelfHostedPanel from "./SelfHostedPanel";
import {
  ConfirmDialog,
  AlertDialog,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import { Alert, AlertTitle, AlertDescription } from "./ui/alert";
import { useAutoLearnCorrections } from "../hooks/useSettings";
import { useDialogs } from "../hooks/useDialogs";
import { useSignOut } from "../hooks/useSignOut";
import { useInsightsSyncOptIn } from "../hooks/useInsightsSyncOptIn";
import { useLeaderboardParticipation } from "../hooks/useLeaderboardParticipation";
import { clearInsightsCache } from "../lib/insightsCache";
import { usePermissions } from "../hooks/usePermissions";
import { useSystemAudioPermission } from "../hooks/useSystemAudioPermission";
import SystemUpdates from "./settings/SystemUpdates";
import HotkeysSection from "./settings/HotkeysSection";
import { getCachedPlatform } from "../utils/platform";
import {
  getLinuxPasteInstallCommands,
  needsLinuxPasteToolGuidance,
} from "../utils/linuxPasteTools";
import { Toggle } from "./ui/toggle";
import { FourierPilotOption } from "./settings/FourierPilotOption";
import DeveloperSection from "./DeveloperSection";
import GpuDeviceSelector from "./settings/GpuDeviceSelector";
import LlmsKeepAlive from "./settings/LlmsSection";
import SpeechToTextTabs from "./settings/SpeechToTextTabs";
import { KeepAlive } from "./settings/KeepAlive";
import { MeetingTranscriptionPanel } from "./settings/MeetingSettings";
import { UploadTranscriptionPanel } from "./settings/UploadSettings";
import LanguageSelector from "./ui/LanguageSelector";
import { UI_LANGUAGE_OPTIONS } from "../locales/uiLanguages";
import { Skeleton } from "./ui/skeleton";
import { useToast } from "./ui/useToast";
import { useTheme } from "../hooks/useTheme";
import type {
  ChineseScriptPreference,
  EnglishVariantPreference,
  InferenceMode,
} from "../types/electron";
import logger from "../utils/logger";
import {
  SettingsRow,
  SettingsPanel,
  SettingsPanelRow,
  SectionHeader,
  InferenceModeSelector,
} from "./ui/SettingsSection";
import type { InferenceModeOption } from "./ui/SettingsSection";
import { useSettingsLayout } from "./ui/useSettingsLayout";
import { useUsage } from "../hooks/useUsage";
import { cn } from "./lib/utils";
import { GRADIENT_CIRCLE } from "./ui/gradientCircle";
import WhisperVadSettings from "./settings/WhisperVadSettings";
import {
  startMigration,
  useMigration,
  loadFolders,
  initializeNotesTree,
} from "../stores/noteStore.js";
import { syncService } from "../services/SyncService.js";
import { formatBytes } from "../utils/formatBytes";
import { discardPendingLocalSetup } from "./onboarding/pendingLocalModels";
import {
  clearMissingLocalModelSelections,
  reconcileLocalModelSelections,
  selectedLocalSpeechModelIds,
  TRANSCRIPTION_ENTERPRISE_POLICY_PROVIDER_IDS,
  TRANSCRIPTION_POLICY_PROVIDER_IDS,
  useSettingsStore,
} from "../stores/settingsStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import {
  canChangeCloudBackupPreference,
  effectiveAudioRetentionDays,
  effectiveLocalHistoryEnabled,
  isCloudBackupAllowed,
  isEnterpriseTranscriptionOfferable,
  lockedLocalHistoryValue,
  maxAudioRetentionDays,
} from "../stores/policyRules";
import { usePolicyModeOptions, usePolicySnapshot } from "../hooks/usePolicy";
import { requestSignIn } from "../utils/requestSignIn";
import { canManageSystemAudioInApp } from "../utils/systemAudioAccess";
import { usesAppControlPicker } from "../utils/macAppControl";
import WorkspaceGeneralSection from "./settings/WorkspaceGeneralSection";
import WorkspacePeopleSection from "./settings/WorkspacePeopleSection";
import WorkspaceTeamspacesSection from "./settings/WorkspaceTeamspacesSection";
import WorkspaceDeveloperSection from "./settings/WorkspaceDeveloperSection";
import HelpSection from "./settings/HelpSection";
import type { PlansBillingRequest, SettingsSectionType } from "../lib/settingsNav";
import {
  resolveBillingView,
  settleBillingRequest,
  workspacePlanView,
} from "../lib/plansBillingView";
import {
  businessDowngradeAction,
  businessTileAction,
  enterpriseManageAction,
  enterpriseTileAction,
  coveringWorkspaces,
  entitledWorkspacePlans,
} from "../lib/workspaceBilling";
import { settingsWorkspace } from "../lib/workspaceSwitcher";
import { showsCreatorLink, type PersonalAction } from "../lib/personalPlanState";
import { PersonalPlanView } from "./settings/billing/PersonalPlanView";
import { formatBillingDate } from "./settings/billing/billingFormat";
import { PlansGrid } from "./settings/billing/PlansGrid";
import {
  billingIntervalChoice,
  personalBusyAction,
  personalPlanGridCards,
  runBusinessTileAction,
  runEnterpriseTileAction,
  runPersonalAction,
  type BillingIntervalChoice,
  type PersonalPlanHandlers,
} from "./settings/billing/personalGridHandlers";
import { PlansBillingPicker } from "./settings/billing/PlansBillingPicker";
import { WorkspaceBillingView } from "./settings/billing/WorkspaceBillingView";
import CreateWorkspaceDialog from "./CreateWorkspaceDialog";
import ProfileSection from "./settings/ProfileSection";
import ToneStyleSection from "./settings/ToneStyleSection";
import { formatAmount } from "../utils/formatAmount";
import { enterpriseProviderName, getTranscriptionProvider } from "../models/ModelRegistry";
import { useManagedScopeResolution } from "../stores/enterpriseIdentityStore";
import { supportsLiveTranscriptionPreview } from "../utils/transcriptionPreview";

export type { SettingsSectionType };

interface SettingsPageProps {
  navigation: SettingsNavigationStore;
  /** The section SettingsModal shows, once corrected for pages that no longer exist. */
  activeSection?: SettingsSectionType;
  onNavigateToSection?: (section: SettingsSectionType, subTab?: string) => void;
  /** Sub-tab for a section opened from another page (e.g. People → Members). */
  initialSubTab?: string;
  /** Takes the user to a teamspace in Notes (owned by the control panel, which closes Settings). */
  onOpenTeamspace?: (localSpaceId: number) => void;
  /** Which plan Plans & Billing shows; owned by the modal so a link can name it. */
  billingRequest?: PlansBillingRequest;
  onBillingRequestChange?: (request: PlansBillingRequest) => void;
}

const PERSONAL_BILLING_REQUEST: PlansBillingRequest = { kind: "personal" };

const RETENTION_DAY_OPTIONS = [1, 7, 14, 30, 60, 90];

const RETENTION_SELECT_CLASS =
  "h-7 rounded border border-default/70 bg-surface-secondary/80 px-2.5 text-xs font-medium text-primary shadow-sm hover:border-hover hover:bg-surface-primary/70 focus:outline-none focus:ring-2 focus:ring-focus/30 focus:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50 transition-colors duration-200";

const noop = () => {};

interface GranolaImportPreview {
  total: number;
  newCount: number;
  duplicateCount: number;
  sampleTitles: string[];
  warningCount: number;
}

type GranolaImportState =
  | { phase: "idle" }
  | { phase: "picking" }
  | { phase: "preview"; preview: GranolaImportPreview }
  | { phase: "importing"; preview: GranolaImportPreview }
  | { phase: "done"; imported: number; skipped: number };

function GranolaImportSection({
  showAlertDialog,
}: {
  showAlertDialog: (options: { title: string; description?: string }) => void;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<GranolaImportState>({ phase: "idle" });
  // Guards double-clicks: handlers read stale closure state, so state alone
  // can't prevent a second dialog/run being started in the same frame.
  const requestInFlightRef = useRef(false);

  const errorDescription = (code?: string) => {
    switch (code) {
      case "EMPTY_FILE":
        return t("settings.granolaImport.error.EMPTY_FILE");
      case "HEADERS_UNRECOGNIZED":
        return t("settings.granolaImport.error.HEADERS_UNRECOGNIZED");
      case "NO_DATA_ROWS":
        return t("settings.granolaImport.error.NO_DATA_ROWS");
      case "FILE_TOO_LARGE":
        return t("settings.granolaImport.error.FILE_TOO_LARGE");
      default:
        return t("settings.granolaImport.error.generic");
    }
  };

  const showImportError = (code?: string) => {
    showAlertDialog({
      title: t("settings.granolaImport.error.title"),
      description: errorDescription(code),
    });
  };

  const handleChooseFile = async () => {
    if (requestInFlightRef.current) return;
    requestInFlightRef.current = true;
    setState({ phase: "picking" });
    try {
      let result:
        | Awaited<ReturnType<NonNullable<typeof window.electronAPI.granolaImportPickAndPreview>>>
        | undefined;
      try {
        result = await window.electronAPI?.granolaImportPickAndPreview?.();
      } catch {
        setState({ phase: "idle" });
        showImportError();
        return;
      }
      if (!result || result.canceled) {
        setState({ phase: "idle" });
        return;
      }
      if (!result.success) {
        setState({ phase: "idle" });
        showImportError(result.error);
        return;
      }
      setState({
        phase: "preview",
        preview: {
          total: result.total ?? 0,
          newCount: result.newCount ?? 0,
          duplicateCount: result.duplicateCount ?? 0,
          sampleTitles: result.sampleTitles ?? [],
          warningCount: result.rowIssueCount ?? 0,
        },
      });
    } finally {
      requestInFlightRef.current = false;
    }
  };

  const handleConfirm = async () => {
    if (state.phase !== "preview" || requestInFlightRef.current) return;
    requestInFlightRef.current = true;
    setState({ phase: "importing", preview: state.preview });
    try {
      let result:
        Awaited<ReturnType<NonNullable<typeof window.electronAPI.granolaImportRun>>> | undefined;
      try {
        result = await window.electronAPI?.granolaImportRun?.();
      } catch {
        result = undefined;
      }
      if (!result?.success) {
        setState({ phase: "idle" });
        showImportError(result?.error);
        return;
      }
      const imported = result.imported ?? 0;
      setState({ phase: "done", imported, skipped: result.skipped ?? 0 });
      if (imported > 0) {
        // One refresh + one batched sync pass — never per-note pushes.
        void loadFolders();
        void initializeNotesTree();
        void syncService.requestSyncAll("manual");
      }
    } finally {
      requestInFlightRef.current = false;
    }
  };

  const dialogOpen =
    state.phase === "preview" || state.phase === "importing" || state.phase === "done";
  const preview = state.phase === "preview" || state.phase === "importing" ? state.preview : null;

  return (
    <div>
      <SectionHeader
        title={t("settings.granolaImport.title")}
        description={t("settings.granolaImport.howTo")}
      />
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("settings.granolaImport.title")}
            description={t("settings.granolaImport.description")}
          >
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              disabled={state.phase === "picking"}
              onClick={handleChooseFile}
            >
              {state.phase === "picking" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                t("settings.granolaImport.chooseFile")
              )}
            </Button>
          </SettingsRow>
        </SettingsPanelRow>
      </SettingsPanel>

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open && state.phase !== "importing") setState({ phase: "idle" });
        }}
      >
        <DialogContent className="sm:max-w-90">
          <DialogHeader>
            <DialogTitle>
              {state.phase === "done"
                ? t("settings.granolaImport.done.title")
                : t("settings.granolaImport.preview.title")}
            </DialogTitle>
            {state.phase === "done" ? (
              <DialogDescription>
                {t("settings.granolaImport.done.summary", {
                  imported: state.imported,
                  skipped: state.skipped,
                })}
              </DialogDescription>
            ) : (
              preview && (
                <DialogDescription>
                  {preview.newCount === 0
                    ? t("settings.granolaImport.preview.nothingNew")
                    : t("settings.granolaImport.preview.summary", {
                        total: preview.total,
                        newCount: preview.newCount,
                        duplicateCount: preview.duplicateCount,
                      })}
                </DialogDescription>
              )
            )}
          </DialogHeader>
          {preview && (
            <div className="space-y-2">
              {preview.sampleTitles.length > 0 && (
                <ul className="text-xs text-secondary space-y-1">
                  {preview.sampleTitles.map((title, index) => (
                    <li key={`${index}-${title}`} className="truncate">
                      {title}
                    </li>
                  ))}
                </ul>
              )}
              {preview.warningCount > 0 && (
                <p className="text-xs text-secondary/80">
                  {t("settings.granolaImport.preview.warnings", {
                    warningCount: preview.warningCount,
                  })}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            {state.phase === "done" ? (
              <Button size="sm" onClick={() => setState({ phase: "idle" })}>
                {t("common.close")}
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={state.phase === "importing"}
                  onClick={() => setState({ phase: "idle" })}
                >
                  {t("common.cancel")}
                </Button>
                <Button size="sm" disabled={state.phase === "importing"} onClick={handleConfirm}>
                  {state.phase === "importing" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    t("settings.granolaImport.preview.confirm", {
                      newCount: preview?.newCount ?? 0,
                    })
                  )}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function TranscriptionSection({
  accountId,
  isSignedIn,
}: {
  accountId?: string;
  isSignedIn: boolean;
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const {
    setCloudTranscriptionMode,
    useLocalWhisper,
    setUseLocalWhisper,
    updateTranscriptionSettings,
    cloudTranscriptionProvider,
    setCloudTranscriptionProvider,
    cloudTranscriptionModel,
    setCloudTranscriptionModel,
    localTranscriptionProvider,
    setLocalTranscriptionProvider,
    whisperModel,
    setWhisperModel,
    parakeetModel,
    setParakeetModel,
    cohereModel,
    setCohereModel,
    cloudTranscriptionBaseUrl,
    setCloudTranscriptionBaseUrl,
    transcriptionMode,
    setTranscriptionMode,
    remoteTranscriptionUrl,
    setRemoteTranscriptionUrl,
    remoteTranscriptionModel,
    setRemoteTranscriptionModel,
    showTranscriptionPreview,
    setShowTranscriptionPreview,
  } = useSettingsStore(
    useShallow((s) => ({
      setCloudTranscriptionMode: s.setCloudTranscriptionMode,
      useLocalWhisper: s.useLocalWhisper,
      setUseLocalWhisper: s.setUseLocalWhisper,
      updateTranscriptionSettings: s.updateTranscriptionSettings,
      cloudTranscriptionProvider: s.cloudTranscriptionProvider,
      setCloudTranscriptionProvider: s.setCloudTranscriptionProvider,
      cloudTranscriptionModel: s.cloudTranscriptionModel,
      setCloudTranscriptionModel: s.setCloudTranscriptionModel,
      localTranscriptionProvider: s.localTranscriptionProvider,
      setLocalTranscriptionProvider: s.setLocalTranscriptionProvider,
      whisperModel: s.whisperModel,
      setWhisperModel: s.setWhisperModel,
      parakeetModel: s.parakeetModel,
      setParakeetModel: s.setParakeetModel,
      cohereModel: s.cohereModel,
      setCohereModel: s.setCohereModel,
      cloudTranscriptionBaseUrl: s.cloudTranscriptionBaseUrl,
      setCloudTranscriptionBaseUrl: s.setCloudTranscriptionBaseUrl,
      transcriptionMode: s.transcriptionMode,
      setTranscriptionMode: s.setTranscriptionMode,
      remoteTranscriptionUrl: s.remoteTranscriptionUrl,
      setRemoteTranscriptionUrl: s.setRemoteTranscriptionUrl,
      remoteTranscriptionModel: s.remoteTranscriptionModel,
      setRemoteTranscriptionModel: s.setRemoteTranscriptionModel,
      showTranscriptionPreview: s.showTranscriptionPreview,
      setShowTranscriptionPreview: s.setShowTranscriptionPreview,
    }))
  );
  const policySnapshot = usePolicySnapshot();
  const enterpriseTranscriptionSetupMode = useSettingsStore(
    (s) => s.enterpriseTranscriptionSetupMode
  );
  const setEnterpriseTranscriptionSetupMode = useSettingsStore(
    (s) => s.setEnterpriseTranscriptionSetupMode
  );
  const selfHostedHeaders = useSettingsStore((s) => s.selfHostedSttHeaders.dictation);
  const setSelfHostedSttHeaders = useSettingsStore((s) => s.setSelfHostedSttHeaders);
  const managed = useManagedScopeResolution("transcription", enterpriseTranscriptionSetupMode);
  const managedAvailable = useManagedScopeResolution("transcription", "managed");
  const {
    modes: transcriptionModes,
    effectiveMode: effectiveTranscriptionMode,
    isModeAllowed,
  } = usePolicyModeOptions<InferenceModeOption>(
    [
      {
        id: "openwhispr",
        label: t("settingsPage.transcription.modes.openwhispr"),
        description: t("settingsPage.transcription.modes.openwhisprDesc"),
        icon: <Cloud className="w-4 h-4" />,
        disabled: !isSignedIn,
        signInRequired: !isSignedIn,
      },
      {
        id: "providers",
        label: t("settingsPage.transcription.modes.providers"),
        description: t("settingsPage.transcription.modes.providersDesc"),
        icon: <Key className="w-4 h-4" />,
      },
      {
        id: "local",
        label: t("settingsPage.transcription.modes.local"),
        description: t("settingsPage.transcription.modes.localDesc"),
        icon: <Cpu className="w-4 h-4" />,
      },
      {
        id: "self-hosted",
        label: t("settingsPage.transcription.modes.selfHosted"),
        description: t("settingsPage.transcription.modes.selfHostedDesc"),
        icon: <Network className="w-4 h-4" />,
      },
      ...(isEnterpriseTranscriptionOfferable(policySnapshot)
        ? [
            {
              id: "enterprise" as const,
              label: t("settingsPage.transcription.modes.enterprise"),
              description: t("settingsPage.transcription.modes.enterpriseDesc"),
              icon: <ShieldCheck className="w-4 h-4" />,
            },
          ]
        : []),
    ],
    "transcription",
    transcriptionMode,
    {
      byokProviders: TRANSCRIPTION_POLICY_PROVIDER_IDS,
      enterpriseProviders: TRANSCRIPTION_ENTERPRISE_POLICY_PROVIDER_IDS,
    }
  );
  const handleTranscriptionModeSelect = (mode: InferenceMode) => {
    if (!isModeAllowed(mode)) return;
    if (mode === "openwhispr" && !isSignedIn) {
      requestSignIn();
      return;
    }
    // Only the explicit enterprise controls change the shared setup mode. Managed setup
    // outranks the personal mode, which stays as the user left it so "Use personal
    // setup" returns to it.
    if (mode === "enterprise") {
      if (enterpriseTranscriptionSetupMode === "managed") return;
      setEnterpriseTranscriptionSetupMode("managed");
    } else {
      if (mode === effectiveTranscriptionMode) return;
      setTranscriptionMode(mode);
      setUseLocalWhisper(mode === "local");
      updateTranscriptionSettings({ useLocalWhisper: mode === "local" });
      setCloudTranscriptionMode(mode === "openwhispr" ? "openwhispr" : "byok");
    }

    const toastKey = {
      openwhispr: "switchedCloud",
      providers: "switchedProviders",
      local: "switchedLocal",
      "self-hosted": "switchedSelfHosted",
      enterprise: "switchedEnterprise",
    }[mode];
    toast({
      title: t(`settingsPage.transcription.toasts.${toastKey}.title`),
      description: t(`settingsPage.transcription.toasts.${toastKey}.description`),
      variant: "success",
      duration: 3000,
    });
  };

  const handleLocalModelSelect = useCallback(
    (modelId: string, providerId?: string) => {
      const provider = providerId ?? localTranscriptionProvider;
      if (provider === "nvidia") {
        setParakeetModel(modelId);
      } else if (provider === "cohere") {
        setCohereModel(modelId);
      } else {
        setWhisperModel(modelId);
      }
    },
    [localTranscriptionProvider, setParakeetModel, setCohereModel, setWhisperModel]
  );

  const selectedCloudModelStreams = Boolean(
    getTranscriptionProvider(cloudTranscriptionProvider)?.models.some(
      (model) => model.id === cloudTranscriptionModel && model.streaming
    )
  );
  const previewAvailable = supportsLiveTranscriptionPreview(
    effectiveTranscriptionMode,
    selectedCloudModelStreams
  );

  const renderPreviewToggle = () => (
    <SettingsPanel>
      <SettingsPanelRow>
        <SettingsRow
          label={t("settingsPage.transcription.transcriptionPreview")}
          description={t("settingsPage.transcription.transcriptionPreviewDescription")}
        >
          <Toggle
            ariaLabel={t("settingsPage.transcription.transcriptionPreview")}
            checked={showTranscriptionPreview}
            onChange={setShowTranscriptionPreview}
          />
        </SettingsRow>
      </SettingsPanelRow>
    </SettingsPanel>
  );

  const renderTranscriptionPicker = (
    mode?: "cloud" | "local",
    afterLocalModels?: React.ReactNode
  ) => (
    <TranscriptionModelPicker
      selectedCloudProvider={cloudTranscriptionProvider}
      onCloudProviderSelect={setCloudTranscriptionProvider}
      selectedCloudModel={cloudTranscriptionModel}
      onCloudModelSelect={setCloudTranscriptionModel}
      selectedLocalModel={
        localTranscriptionProvider === "nvidia"
          ? parakeetModel
          : localTranscriptionProvider === "cohere"
            ? cohereModel
            : whisperModel
      }
      onLocalModelSelect={handleLocalModelSelect}
      selectedLocalProvider={localTranscriptionProvider}
      onLocalProviderSelect={setLocalTranscriptionProvider}
      useLocalWhisper={mode === "local" || (!mode && useLocalWhisper)}
      onModeChange={
        mode
          ? noop
          : (isLocal) => {
              setUseLocalWhisper(isLocal);
              updateTranscriptionSettings({ useLocalWhisper: isLocal });
              if (isLocal) setCloudTranscriptionMode("byok");
            }
      }
      mode={mode}
      afterLocalModels={afterLocalModels}
      cloudTranscriptionBaseUrl={cloudTranscriptionBaseUrl}
      setCloudTranscriptionBaseUrl={setCloudTranscriptionBaseUrl}
      variant="settings"
    />
  );

  // Local decoding still serves meetings and uploads under a managed-config
  // error, so this stays a card alongside the rest of the section (including
  // the GPU selector below) instead of an early return that hides it.
  const errorCard =
    managed.kind === "error" ? (
      <div className="rounded-lg border border-red-solid/30 bg-red-solid/5 p-3" role="alert">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-solid" />
          <div>
            <p className="text-sm font-medium">
              {t("settingsPage.aiModels.managedEnterprise.errorTitle")}
            </p>
            <p className="mt-0.5 text-xs text-secondary">
              {managed.messageKey ? t(managed.messageKey) : managed.message}
            </p>
          </div>
        </div>
      </div>
    ) : null;

  const managedCard =
    managed.kind === "managed" ? (
      <div className="space-y-3 rounded-lg border border-brand-solid/20 bg-brand-solid/[0.03] p-3">
        <div className="flex items-start gap-2.5">
          <div className="rounded-md bg-brand-solid/10 p-1.5 text-brand-solid">
            <ShieldCheck className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              {t("settingsPage.aiModels.managedEnterprise.title")}
            </p>
            <p className="mt-0.5 text-xs text-secondary">
              {enterpriseProviderName(managed.provider)} ·{" "}
              <span className="font-mono">{managed.model}</span>
            </p>
            <p className="mt-1 text-xs text-secondary">
              {t("settingsPage.aiModels.managedEnterprise.description")}
            </p>
          </div>
        </div>
        {managed.mode !== "managed_required" && managed.allowManualSetup && (
          <div className="flex flex-wrap items-center gap-2 border-t border-default/70 pt-3">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEnterpriseTranscriptionSetupMode("manual")}
            >
              {t("settingsPage.aiModels.managedEnterprise.usePersonalSetup")}
            </Button>
          </div>
        )}
      </div>
    ) : null;

  return (
    <div className="space-y-4">
      {errorCard}
      {managedCard}
      <EnterpriseAudioSettings />
      {!errorCard && !managedCard && (
        <>
          {enterpriseTranscriptionSetupMode === "manual" && managedAvailable.kind === "managed" && (
            <div className="flex items-center justify-between gap-3 rounded-lg border bg-surface-secondary/30 p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {t("settingsPage.aiModels.managedEnterprise.availableTitle")}
                </p>
                <p className="text-xs text-secondary">
                  {t("settingsPage.aiModels.managedEnterprise.availableDescription", {
                    provider: enterpriseProviderName(managedAvailable.provider),
                  })}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={() => setEnterpriseTranscriptionSetupMode("managed")}
              >
                {t("settingsPage.aiModels.managedEnterprise.useManaged")}
              </Button>
            </div>
          )}
          <InferenceModeSelector
            modes={transcriptionModes}
            activeMode={effectiveTranscriptionMode}
            onSelect={handleTranscriptionModeSelect}
          />

          {effectiveTranscriptionMode === "openwhispr" && accountId && (
            <FourierPilotOption key={accountId} account={accountId} />
          )}
          {effectiveTranscriptionMode === "providers" && renderTranscriptionPicker("cloud")}
          {effectiveTranscriptionMode === "local" &&
            renderTranscriptionPicker(
              "local",
              previewAvailable ? renderPreviewToggle() : undefined
            )}
          {previewAvailable && effectiveTranscriptionMode !== "local" && renderPreviewToggle()}

          {effectiveTranscriptionMode === "self-hosted" && (
            <SelfHostedPanel
              service="transcription"
              url={remoteTranscriptionUrl}
              onUrlChange={setRemoteTranscriptionUrl}
              model={remoteTranscriptionModel}
              onModelChange={setRemoteTranscriptionModel}
              headers={selfHostedHeaders}
              onHeadersChange={(rows) => setSelfHostedSttHeaders("dictation", rows)}
            />
          )}
        </>
      )}

      {/* Local decoding still serves meetings and uploads, so the GPU choice stays reachable. */}
      <GpuDeviceSelector purpose="transcription" />
    </div>
  );
}

// Only validated auth comes from SettingsPage; settings/policy/locale updates
// belong to the retained children. Avoid mounting a second auth sync owner.
const DictationPanel = React.memo(function DictationPanel({
  accountId,
  isSignedIn,
}: {
  accountId?: string;
  isSignedIn: boolean;
}) {
  return (
    <div className="space-y-6">
      <TranscriptionSection accountId={accountId} isSignedIn={isSignedIn} />
      <WhisperVadSettings context="dictation" />
    </div>
  );
});

// "Gabriel Stein" → "GS"; single names fall back to their first letter.
function nameInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1][0] ?? "") : "";
  return (first + last).toUpperCase();
}

export function AccountAvatar({ image, name }: { image?: string | null; name: string }) {
  // Same stale-URL fallback as MemberAvatar: OAuth-hosted images expire, and a
  // bare <img> would render the broken-image glyph instead of the initials.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const initials = nameInitials(name);
  return (
    <div
      className={cn(
        "w-10 h-10 rounded-full flex items-center justify-center shrink-0 overflow-hidden",
        GRADIENT_CIRCLE
      )}
    >
      {image && image !== failedSrc ? (
        <img
          src={image}
          alt={name}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailedSrc(image)}
          className="w-10 h-10 rounded-full object-cover"
        />
      ) : initials ? (
        <span className="text-[13px] font-semibold leading-none select-none">{initials}</span>
      ) : (
        <UserCircle className="w-5 h-5" />
      )}
    </div>
  );
}

export default function SettingsPage({
  navigation,
  activeSection: shownSection,
  onNavigateToSection,
  initialSubTab,
  onOpenTeamspace,
  billingRequest = PERSONAL_BILLING_REQUEST,
  onBillingRequestChange,
}: SettingsPageProps) {
  const registryVersion = useRegistryVersion();
  const navigationSection = useStore(navigation, (state) => state.section ?? "general");
  const activeSection = shownSection ?? navigationSection;
  // Stable children still isolate hidden panels from unrelated page renders.
  const speechPanels = useMemo(
    () => ({
      noteRecording: (
        <div className="space-y-6">
          <MeetingTranscriptionPanel />
          <WhisperVadSettings context="meeting" />
        </div>
      ),
      upload: (
        <div className="space-y-6">
          <UploadTranscriptionPanel />
        </div>
      ),
    }),
    []
  );
  const settingsId = useId();
  const { isCompact } = useSettingsLayout();
  const {
    confirmDialog,
    alertDialog,
    showConfirmDialog,
    showAlertDialog,
    hideConfirmDialog,
    hideAlertDialog,
  } = useDialogs();

  const { autoLearnCorrections, setAutoLearnCorrections } = useAutoLearnCorrections();
  const {
    uiLanguage,
    preferredLanguage,
    chineseScriptPreference,
    englishVariantPreference,
    microphoneSelectionMode,
    selectedMicDeviceId,
    selectedMicDeviceLabel,
    micWarmHoldSeconds,
    setMicrophoneSelectionMode,
    setSelectedMicDevice,
    setMicWarmHoldSeconds,
    setUiLanguage,
    updateTranscriptionSettings,
    notificationsEnabled,
    setNotificationsEnabled,
    notifyMeetingDetection,
    setNotifyMeetingDetection,
    notifyCalendarReminders,
    setNotifyCalendarReminders,
    audioCuesEnabled,
    setAudioCuesEnabled,
    pauseMediaOnDictation,
    setPauseMediaOnDictation,
    autoPasteEnabled,
    setAutoPasteEnabled,
    keepTranscriptionInClipboard,
    setKeepTranscriptionInClipboard,
    floatingIconAutoHide,
    setFloatingIconAutoHide,
    startMinimized,
    setStartMinimized,
    panelStartPosition,
    setPanelStartPosition,
    cloudBackupEnabled,
    setCloudBackupEnabled,
    insightsSyncEnabled,
    telemetryEnabled,
    setTelemetryEnabled,
    audioRetentionDays,
    setAudioRetentionDays,
    transcriptRetentionDays,
    setTranscriptRetentionDays,
    dataRetentionEnabled,
    setDataRetentionEnabled,
    saveDiscardedTranscriptions,
    setSaveDiscardedTranscriptions,
    noteFilesEnabled,
    setNoteFilesEnabled,
    noteFilesPath,
    setNoteFilesPath,
  } = useSettingsStore(
    useShallow((settings) => ({
      uiLanguage: settings.uiLanguage,
      preferredLanguage: settings.preferredLanguage,
      chineseScriptPreference: settings.chineseScriptPreference,
      englishVariantPreference: settings.englishVariantPreference,
      microphoneSelectionMode: settings.microphoneSelectionMode,
      selectedMicDeviceId: settings.selectedMicDeviceId,
      selectedMicDeviceLabel: settings.selectedMicDeviceLabel,
      micWarmHoldSeconds: settings.micWarmHoldSeconds,
      setMicrophoneSelectionMode: settings.setMicrophoneSelectionMode,
      setSelectedMicDevice: settings.setSelectedMicDevice,
      setMicWarmHoldSeconds: settings.setMicWarmHoldSeconds,
      setUiLanguage: settings.setUiLanguage,
      updateTranscriptionSettings: settings.updateTranscriptionSettings,
      notificationsEnabled: settings.notificationsEnabled,
      setNotificationsEnabled: settings.setNotificationsEnabled,
      notifyMeetingDetection: settings.notifyMeetingDetection,
      setNotifyMeetingDetection: settings.setNotifyMeetingDetection,
      notifyCalendarReminders: settings.notifyCalendarReminders,
      setNotifyCalendarReminders: settings.setNotifyCalendarReminders,
      audioCuesEnabled: settings.audioCuesEnabled,
      setAudioCuesEnabled: settings.setAudioCuesEnabled,
      pauseMediaOnDictation: settings.pauseMediaOnDictation,
      setPauseMediaOnDictation: settings.setPauseMediaOnDictation,
      autoPasteEnabled: settings.autoPasteEnabled,
      setAutoPasteEnabled: settings.setAutoPasteEnabled,
      keepTranscriptionInClipboard: settings.keepTranscriptionInClipboard,
      setKeepTranscriptionInClipboard: settings.setKeepTranscriptionInClipboard,
      floatingIconAutoHide: settings.floatingIconAutoHide,
      setFloatingIconAutoHide: settings.setFloatingIconAutoHide,
      startMinimized: settings.startMinimized,
      setStartMinimized: settings.setStartMinimized,
      panelStartPosition: settings.panelStartPosition,
      setPanelStartPosition: settings.setPanelStartPosition,
      cloudBackupEnabled: settings.cloudBackupEnabled,
      setCloudBackupEnabled: settings.setCloudBackupEnabled,
      insightsSyncEnabled: settings.insightsSyncEnabled,
      telemetryEnabled: settings.telemetryEnabled,
      setTelemetryEnabled: settings.setTelemetryEnabled,
      audioRetentionDays: settings.audioRetentionDays,
      setAudioRetentionDays: settings.setAudioRetentionDays,
      transcriptRetentionDays: settings.transcriptRetentionDays,
      setTranscriptRetentionDays: settings.setTranscriptRetentionDays,
      dataRetentionEnabled: settings.dataRetentionEnabled,
      setDataRetentionEnabled: settings.setDataRetentionEnabled,
      saveDiscardedTranscriptions: settings.saveDiscardedTranscriptions,
      setSaveDiscardedTranscriptions: settings.setSaveDiscardedTranscriptions,
      noteFilesEnabled: settings.noteFilesEnabled,
      setNoteFilesEnabled: settings.setNoteFilesEnabled,
      noteFilesPath: settings.noteFilesPath,
      setNoteFilesPath: settings.setNoteFilesPath,
    }))
  );

  // The Settings-wide Linux denial listener must work before Hotkeys is visited.
  const setActivationMode = useSettingsStore((s) => s.setActivationMode);
  const meetingDetectionIgnoredApps = useSettingsStore(
    (state) => state.meetingDetectionIgnoredApps
  );
  const setMeetingDetectionIgnoredApps = useSettingsStore(
    (state) => state.setMeetingDetectionIgnoredApps
  );

  const settingsPolicyState = usePolicySnapshot();
  const historyLockedByPolicy = lockedLocalHistoryValue(settingsPolicyState) !== null;
  const effectiveDataRetentionEnabled = effectiveLocalHistoryEnabled(
    settingsPolicyState,
    dataRetentionEnabled
  );
  const cloudBackupPolicyAllowed = isCloudBackupAllowed(settingsPolicyState);
  const audioRetentionCap = maxAudioRetentionDays(settingsPolicyState);
  const enforcedAudioRetentionDays = effectiveAudioRetentionDays(
    settingsPolicyState,
    audioRetentionDays
  );

  const { t, i18n } = useTranslation();
  const { toast } = useToast();

  const [isRemovingModels, setIsRemovingModels] = useState(false);
  const [retiredLocalModels, setRetiredLocalModels] = useState<Array<{ name: string }>>([]);
  const [cachePathHint, setCachePathHint] = useState(
    typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent)
      ? "%USERPROFILE%\\.cache\\openwhispr"
      : "~/.cache/openwhispr"
  );
  useEffect(() => {
    if (activeSection !== "system") return;
    let active = true;
    window.electronAPI
      ?.getModelCacheRoot?.()
      .then((root) => {
        if (active && root) setCachePathHint(root);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeSection]);

  const migration = useMigration();

  const permissionsHook = usePermissions(showAlertDialog);
  const systemAudio = useSystemAudioPermission();
  const [audioStorageUsage, setAudioStorageUsage] = useState<{
    fileCount: number;
    totalBytes: number;
  }>({ fileCount: 0, totalBytes: 0 });
  const audioUsageRequest = useRef(0);

  useEffect(() => {
    if (activeSection !== "privacyData") return;
    const request = ++audioUsageRequest.current;
    let active = true;
    window.electronAPI
      ?.getAudioStorageUsage?.()
      .then((usage: { fileCount: number; totalBytes: number }) => {
        if (active && usage && request === audioUsageRequest.current) setAudioStorageUsage(usage);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeSection]);

  const handleClearAllAudio = async () => {
    if (!window.electronAPI?.deleteAllAudio) return;
    let failed = true;
    try {
      failed = !!(await window.electronAPI.deleteAllAudio())?.failed;
    } catch {}
    // A read issued while the delete ran may hold the count from before it.
    const request = ++audioUsageRequest.current;
    if (failed) {
      const usage = await window.electronAPI.getAudioStorageUsage?.().catch(() => null);
      if (usage && request === audioUsageRequest.current) setAudioStorageUsage(usage);
    } else {
      setAudioStorageUsage({ fileCount: 0, totalBytes: 0 });
    }
    const title = t("settingsPage.privacy.clearHistoryAudio");
    toast(
      failed
        ? { title, description: t("common.error"), variant: "destructive" }
        : { title, variant: "default" }
    );
  };

  // Wayland paste tool status for diagnostics.
  const [ydotoolStatus, setYdotoolStatus] = useState<{
    isLinux: boolean;
    isWayland: boolean;
    hasYdotool: boolean;
    hasYdotoold: boolean;
    hasWtype: boolean;
    hasWlCopy: boolean;
    daemonRunning: boolean;
    hasService: boolean;
    hasUinput: boolean;
    hasUdevRule: boolean;
    hasGroup: boolean;
    isKde: boolean;
    isWlroots: boolean;
    isCosmic: boolean;
    requiresWlCopy: boolean;
    isNixOS: boolean;
  } | null>(null);
  const [ydotoolGuideKey, setYdotoolGuideKey] = useState<string | null>(null);

  const ydotoolRequest = useRef(0);
  const refreshYdotoolStatus = useCallback(async () => {
    const request = ++ydotoolRequest.current;
    try {
      const status = await window.electronAPI?.getYdotoolStatus?.();
      if (status && request === ydotoolRequest.current) setYdotoolStatus(status);
    } catch {}
  }, []);

  useEffect(() => {
    if (activeSection === "general" && getCachedPlatform() === "linux") {
      void refreshYdotoolStatus();
    }
    const requests = ydotoolRequest;
    return () => {
      ++requests.current;
    };
  }, [activeSection, refreshYdotoolStatus]);

  const { theme, setTheme } = useTheme();
  const usage = useUsage();
  const billingWorkspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const billingWorkspacesLoaded = useWorkspaceStore((s) => s.loaded);
  const billingWorkspacesError = useWorkspaceStore((s) => s.error);
  const defaultWorkspaceId = useWorkspaceStore((s) => s.defaultWorkspaceId);
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
  const billingView = resolveBillingView(billingRequest, {
    loaded: billingWorkspacesLoaded,
    error: billingWorkspacesError,
    workspaces: billingWorkspaces,
  });
  useEffect(() => {
    if (!onBillingRequestChange) return;
    const settled = settleBillingRequest(billingRequest, {
      loaded: billingWorkspacesLoaded,
      error: billingWorkspacesError,
      workspaces: billingWorkspaces,
    });
    if (settled !== billingRequest) onBillingRequestChange(settled);
  }, [
    billingRequest,
    billingWorkspaces,
    billingWorkspacesError,
    billingWorkspacesLoaded,
    onBillingRequestChange,
  ]);
  // The grid's Pro badge is the personal plan; these mark what workspaces provide.
  const workspacePlans = billingWorkspacesLoaded
    ? entitledWorkspacePlans(billingWorkspaces)
    : new Set<string>();
  const enterpriseAction = billingWorkspacesLoaded
    ? enterpriseManageAction(billingWorkspaces, activeWorkspaceId)
    : null;
  const businessAction = billingWorkspacesLoaded
    ? businessDowngradeAction(billingWorkspaces, activeWorkspaceId)
    : null;
  const businessTile = businessTileAction({
    // Until usage loads, its covering ids read as none, which would offer a covered member a workspace.
    listLoaded: billingWorkspacesLoaded && usage?.status === "success",
    listError: billingWorkspacesError,
    entitledWorkspaceIds: usage?.entitledWorkspaceIds,
    workspaces: billingWorkspaces,
    defaultWorkspaceId,
  });
  const enterpriseTile = enterpriseTileAction({
    // Until usage loads, its covering ids read as none, which would ask a covered member to contact sales.
    listLoaded: billingWorkspacesLoaded && usage?.status === "success",
    listError: billingWorkspacesError,
    entitledWorkspaceIds: usage?.entitledWorkspaceIds,
    workspaces: billingWorkspaces,
    defaultWorkspaceId,
    activeWorkspaceId,
  });
  const hasShownApproachingToast = useRef(false);
  useEffect(() => {
    if (usage?.isApproachingLimit && !hasShownApproachingToast.current) {
      hasShownApproachingToast.current = true;
      toast({
        title: t("settingsPage.account.toasts.approachingLimit.title"),
        description: t("settingsPage.account.toasts.approachingLimit.description", {
          used: usage.wordsUsed.toLocaleString(i18n.language),
          limit: usage.limit.toLocaleString(i18n.language),
        }),
        duration: 6000,
      });
    }
  }, [usage?.isApproachingLimit, usage?.wordsUsed, usage?.limit, toast, t, i18n.language]);

  const [linuxPttAvailable, setLinuxPttAvailable] = useState(true);

  const platform = getCachedPlatform();
  const appControl = activeSection === "privacyData" && usesAppControlPicker();

  const [modelListUpdates, setModelListUpdates] = useState(true);
  // The toggle shows the default until the saved value is read, so it stays off limits until then.
  const [modelListUpdatesLoaded, setModelListUpdatesLoaded] = useState(false);
  const modelListUpdatesRequest = useRef(0);
  useEffect(() => {
    if (activeSection !== "privacyData") return;
    const request = ++modelListUpdatesRequest.current;
    (window.electronAPI?.getModelRegistryUpdates?.() ?? Promise.resolve(true))
      .then((enabled) => {
        if (request === modelListUpdatesRequest.current) setModelListUpdates(enabled);
      })
      .catch(() => {})
      .finally(() => {
        if (request === modelListUpdatesRequest.current) setModelListUpdatesLoaded(true);
      });
    const requests = modelListUpdatesRequest;
    return () => {
      ++requests.current;
    };
  }, [activeSection]);
  const updateModelListUpdates = async (enabled: boolean) => {
    const request = ++modelListUpdatesRequest.current;
    setModelListUpdates(enabled);
    try {
      const result = await window.electronAPI?.setModelRegistryUpdates?.(enabled);
      if (request !== modelListUpdatesRequest.current) return;
      if (!result?.success) {
        setModelListUpdates(!enabled);
        logger.error("Failed to save model list updates", { error: result?.error }, "settings");
      }
    } catch (error) {
      if (request !== modelListUpdatesRequest.current) return;
      setModelListUpdates(!enabled);
      logger.error("Failed to save model list updates", { error }, "settings");
    }
  };

  const [autoStartEnabled, setAutoStartEnabled] = useState(false);
  const [autoStartNeedsApproval, setAutoStartNeedsApproval] = useState(false);
  const [autoStartLoading, setAutoStartLoading] = useState(true);

  const autoStartRequest = useRef(0);
  const autoStartAction = useRef(0);
  const readAutoStartState = useCallback(async () => {
    const request = ++autoStartRequest.current;
    if (!window.electronAPI?.getAutoStartEnabled) {
      setAutoStartLoading(false);
      return;
    }
    setAutoStartLoading(true);
    try {
      const state = await window.electronAPI.getAutoStartEnabled();
      if (request !== autoStartRequest.current) return;
      setAutoStartEnabled(state.enabled);
      setAutoStartNeedsApproval(state.requiresApproval);
    } catch (error) {
      if (request === autoStartRequest.current)
        logger.error("Failed to get auto-start status", error, "settings");
    } finally {
      if (request === autoStartRequest.current) setAutoStartLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeSection !== "general") return;
    void readAutoStartState();
    const requests = autoStartRequest;
    return () => {
      ++requests.current;
    };
  }, [activeSection, readAutoStartState]);

  useEffect(
    () => () => {
      ++autoStartAction.current;
      ++autoStartRequest.current;
    },
    []
  );

  const handleAutoStartChange = async (enabled: boolean) => {
    if (!window.electronAPI?.setAutoStartEnabled) return;
    const action = ++autoStartAction.current;
    const request = ++autoStartRequest.current;
    try {
      setAutoStartLoading(true);
      const result = await window.electronAPI.setAutoStartEnabled(enabled);
      // A completed OS write still needs read-back while Settings is mounted,
      // even if General was hidden meanwhile. Closing Settings ends this owner.
      if (result.success && action === autoStartAction.current) await readAutoStartState();
    } catch (error) {
      if (action === autoStartAction.current)
        logger.error("Failed to set auto-start", error, "settings");
    } finally {
      if (action === autoStartAction.current && request === autoStartRequest.current)
        setAutoStartLoading(false);
    }
  };

  const [noteFilesDefaultPath, setNoteFilesDefaultPath] = useState("");
  const [noteFilesRebuilding, setNoteFilesRebuilding] = useState(false);

  useEffect(() => {
    if (activeSection !== "general" || !noteFilesEnabled) return;
    let active = true;
    window.electronAPI
      ?.noteFilesGetDefaultPath?.()
      .then((p) => {
        if (active && p) setNoteFilesDefaultPath(p);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeSection, noteFilesEnabled]);

  const handleNoteFilesToggle = async (enabled: boolean) => {
    setNoteFilesEnabled(enabled);
    await window.electronAPI?.noteFilesSetEnabled?.(enabled, noteFilesPath || undefined);
  };

  const handleNoteFilesChangePath = async () => {
    const result = await window.electronAPI?.noteFilesPickFolder?.();
    if (result?.canceled || !result?.path) return;
    setNoteFilesPath(result.path);
    await window.electronAPI?.noteFilesSetPath?.(result.path);
  };

  const handleNoteFilesRebuild = async () => {
    setNoteFilesRebuilding(true);
    try {
      const result = await window.electronAPI?.noteFilesRebuild?.();
      if (result && !result.success) {
        toast({
          title: t("settings.noteFiles.rebuildError.title"),
          description: result.error || t("settings.noteFiles.rebuildError.description"),
          variant: "destructive",
        });
      }
    } finally {
      setNoteFilesRebuilding(false);
    }
  };

  useEffect(() => {
    const cleanup = window.electronAPI?.onLinuxPttPermissionDenied?.(() => {
      setLinuxPttAvailable(false);
      toast({
        title: t("settingsPage.general.hotkey.linuxPttPermissionTitle"),
        description: t("settingsPage.general.hotkey.linuxPttPermissionDescription"),
        variant: "destructive",
        duration: 15000,
      });
      setActivationMode("tap");
    });
    return () => cleanup?.();
  }, [toast, t, setActivationMode]);

  const resetAccessibilityPermissions = () => {
    const message = t("settingsPage.permissions.resetAccessibility.description");

    showConfirmDialog({
      title: t("settingsPage.permissions.resetAccessibility.title"),
      description: message,
      onConfirm: () => {
        permissionsHook.requestAccessibilityPermission();
      },
    });
  };

  const retiredModelsRequest = useRef(0);
  const refreshRetiredLocalModels = useCallback(async () => {
    const request = ++retiredModelsRequest.current;
    try {
      const models = await window.electronAPI?.listRetiredLocalModels?.(
        selectedLocalSpeechModelIds()
      );
      if (request === retiredModelsRequest.current) {
        setRetiredLocalModels(models ?? []);
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (activeSection !== "system") return;
    void refreshRetiredLocalModels();
    const requests = retiredModelsRequest;
    return () => {
      ++requests.current;
    };
  }, [activeSection, refreshRetiredLocalModels, registryVersion]);

  const handleRemoveRetiredModels = useCallback(() => {
    showConfirmDialog({
      title: t("settingsPage.developer.retiredModels.confirmTitle"),
      description: t("settingsPage.developer.retiredModels.confirmDescription"),
      confirmText: t("settingsPage.developer.removeModels.confirmText"),
      variant: "destructive",
      onConfirm: async () => {
        const result = await window.electronAPI?.deleteRetiredLocalModels?.(
          selectedLocalSpeechModelIds()
        );
        await refreshRetiredLocalModels();
        if (!result?.success) {
          showAlertDialog({
            title: t("settingsPage.developer.removeModels.failedTitle"),
            description: t("settingsPage.developer.retiredModels.failedDescription"),
          });
        }
      },
    });
  }, [refreshRetiredLocalModels, showConfirmDialog, showAlertDialog, t]);

  const handleRemoveModels = () => {
    if (isRemovingModels) return;

    showConfirmDialog({
      title: t("settingsPage.developer.removeModels.title"),
      description: t("settingsPage.developer.removeModels.description", { path: cachePathHint }),
      confirmText: t("settingsPage.developer.removeModels.confirmText"),
      variant: "destructive",
      onConfirm: async () => {
        setIsRemovingModels(true);
        try {
          const result = await window.electronAPI.modelDeleteAll({ includeSpeech: true });
          if (!result.success) {
            if (result.code !== "MEETING_MODEL_IN_USE") {
              // A partial deletion must refresh inventory without declaring every model gone.
              window.dispatchEvent(new Event("openwhispr-models-cleared"));
              await reconcileLocalModelSelections();
            }
            showAlertDialog({
              title: t("settingsPage.developer.removeModels.failedTitle"),
              description: t(
                result.code === "MEETING_MODEL_IN_USE"
                  ? "transcription.deleteModel.recordingInProgress"
                  : "settingsPage.developer.removeModels.failedDescription"
              ),
            });
          } else {
            // Every local model is gone, so no local selection can still resolve.
            clearMissingLocalModelSelections(() => false);
            discardPendingLocalSetup();
            window.dispatchEvent(new Event("openwhispr-models-cleared"));
            showAlertDialog({
              title: t("settingsPage.developer.removeModels.successTitle"),
              description: t("settingsPage.developer.removeModels.successDescription"),
            });
          }
        } catch {
          showAlertDialog({
            title: t("settingsPage.developer.removeModels.failedTitle"),
            description: t("settingsPage.developer.removeModels.failedDescriptionShort"),
          });
        } finally {
          setIsRemovingModels(false);
        }
      },
    });
  };

  const { isSignedIn, isLoaded, user, refetch, isOfflineAccount } = useAuth();
  const {
    canToggleSync: canToggleInsightsSync,
    disableInsightsSync,
    enableInsightsSync,
    optInDialog: insightsOptInDialog,
    syncAllowedByPolicy: insightsSyncAllowedByPolicy,
  } = useInsightsSyncOptIn();
  const {
    enabled: leaderboardParticipationEnabled,
    error: leaderboardParticipationError,
    join: joinLeaderboard,
    leave: leaveLeaderboard,
    leavePending: leaderboardLeavePending,
    ready: leaderboardParticipationReady,
    updating: leaderboardParticipationUpdating,
  } = useLeaderboardParticipation({ autoRefresh: activeSection === "privacyData" });
  const [leaderboardPreferencePending, setLeaderboardPreferencePending] = useState(false);
  const updateLeaderboardParticipation = useCallback(
    async (enabled: boolean) => {
      if (!isSignedIn || !leaderboardParticipationReady || leaderboardPreferencePending) return;
      setLeaderboardPreferencePending(true);
      try {
        if (enabled) {
          if (
            !effectiveDataRetentionEnabled ||
            !insightsSyncAllowedByPolicy ||
            (!insightsSyncEnabled && !(await enableInsightsSync({ confirmWhenEmpty: true })))
          )
            return;
          if (!(await joinLeaderboard())) {
            toast({
              title: t("insights.leaderboard.activationError"),
              variant: "destructive",
            });
          }
          return;
        }

        if (!(await leaveLeaderboard())) {
          toast({ title: t("insights.leaderboard.leavePending") });
        }
      } finally {
        setLeaderboardPreferencePending(false);
      }
    },
    [
      effectiveDataRetentionEnabled,
      enableInsightsSync,
      insightsSyncAllowedByPolicy,
      insightsSyncEnabled,
      isSignedIn,
      joinLeaderboard,
      leaderboardParticipationReady,
      leaderboardPreferencePending,
      leaveLeaderboard,
      t,
      toast,
    ]
  );
  const formatPersonalBillingDate = useCallback(
    (iso: string): string => formatBillingDate(iso, i18n.language),
    [i18n.language]
  );
  const { requestSignOut, isSigningOut } = useSignOut({ showConfirmDialog, showAlertDialog });
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [isDeleteAccountDialogOpen, setIsDeleteAccountDialogOpen] = useState(false);
  const [eraseDeviceData, setEraseDeviceData] = useState(false);
  const [yearlyBilling, setYearlyBilling] = useState(true);
  const [proCheckoutOpening, setProCheckoutOpening] = useState(false);
  // The portal opens for several actions; only the one clicked should spin.
  const [portalAction, setPortalAction] = useState<PersonalAction["kind"] | null>(null);
  const [switchPreview, setSwitchPreview] = useState<{
    plan: "monthly" | "annual";
    tier: "pro" | "business";
    immediateAmount: number;
    currency: string;
    newPriceAmount: number;
    newInterval: string;
    nextBillingDate: string | null;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const handleSwitchPlan = useCallback(
    async (plan: "monthly" | "annual", tier: "pro" | "business") => {
      setPreviewLoading(true);
      try {
        const preview = await usage.previewSwitchPlan({ plan, tier });
        if (!preview.success) {
          toast({
            title: t("settingsPage.account.checkout.couldNotOpenTitle"),
            description: preview.error || t(checkoutErrorDescriptionKey(preview.code)),
          });
          return;
        }
        if (preview.alreadyOnPlan) {
          toast({ title: t("settingsPage.account.pricing.planSwitched") });
          return;
        }
        setSwitchPreview({
          plan,
          tier,
          immediateAmount: preview.immediateAmount ?? 0,
          currency: preview.currency ?? "usd",
          newPriceAmount: preview.newPriceAmount ?? 0,
          newInterval: preview.newInterval ?? "month",
          nextBillingDate: preview.nextBillingDate ?? null,
        });
      } finally {
        setPreviewLoading(false);
      }
    },
    [usage, toast, t]
  );

  const confirmSwitchPlan = useCallback(async () => {
    if (!switchPreview) return;
    const { plan, tier } = switchPreview;
    setSwitchPreview(null);
    const result = await usage.switchPlan({ plan, tier });
    if (result.success) {
      toast({ title: t("settingsPage.account.pricing.planSwitched") });
    } else {
      toast({
        title: t("settingsPage.account.checkout.couldNotOpenTitle"),
        description: result.error || t(checkoutErrorDescriptionKey(result.code)),
      });
    }
  }, [switchPreview, usage, toast, t]);

  const subscribePro = useCallback(
    async (interval?: BillingIntervalChoice) => {
      if (!usage) return;
      setProCheckoutOpening(true);
      try {
        const result = await usage.openCheckout({
          plan: interval ?? billingIntervalChoice(yearlyBilling),
          tier: "pro",
        });
        if (!result.success) {
          toast({
            title: t("settingsPage.account.checkout.couldNotOpenTitle"),
            description: t(checkoutErrorDescriptionKey(result.code)),
            variant: "destructive",
          });
        }
      } finally {
        setProCheckoutOpening(false);
      }
    },
    [usage, yearlyBilling, toast, t]
  );

  // One plan per workspace: the active workspace's plan, in place of the Personal view and picker.
  const planView = isSignedIn
    ? workspacePlanView(
        billingWorkspacesLoaded,
        settingsWorkspace(billingWorkspaces, activeWorkspaceId)
      )
    : null;
  const billingEnabled =
    Boolean(AUTH_URL) && activeSection === "plansBilling" && isLoaded && !planView;
  const covering = coveringWorkspaces(usage?.entitledWorkspaceIds, billingWorkspaces);
  const coveredByEnterprise = covering.some((workspace) => workspace.plan === "enterprise");
  const { state: personalState, refreshSummary: refreshPersonalSummary } = usePersonalPlanBilling({
    enabled: billingEnabled,
    view: billingView.kind,
    signedIn: Boolean(isSignedIn),
    usage: usage ?? null,
    coveringWorkspaceNames: covering.map((workspace) => workspace.name),
    businessAction: businessTile,
    hasWorkspacePlanAction:
      !coveredByEnterprise &&
      Boolean(businessAction || enterpriseAction || enterpriseTile.kind === "viewWorkspace"),
  });
  const { openBillingPortal, isOpening: isOpeningBilling } = useBillingPortal(
    usage,
    billingEnabled &&
      billingView.kind === "personal" &&
      personalState.kind === "ready" &&
      personalState.actions.some((action) => action.kind === "manageBilling")
  );
  const showCreatorLink = showsCreatorLink(usage ?? null);
  const personalHandlers: PersonalPlanHandlers = {
    subscribePro: () => void subscribePro(),
    openBillingPortal: () => void openBillingPortal(refreshPersonalSummary),
    openExternal: (url) => void window.electronAPI?.openExternal?.(url),
    signIn: requestSignIn,
    retry: () => void usage?.retry(),
    viewWorkspace: (workspaceId) => onBillingRequestChange?.({ kind: "workspace", workspaceId }),
    createWorkspace: () => setCreateWorkspaceOpen(true),
  };
  const handlePersonalAction = (action: PersonalAction): void => {
    setPortalAction(action.kind);
    runPersonalAction(action, personalHandlers);
  };
  const busyAction = personalBusyAction({
    proCheckoutOpening,
    isRetrying: Boolean(usage?.isRetrying),
    isOpeningBilling,
    portalAction,
  });
  const personalGrid = personalPlanGridCards({
    signedIn: Boolean(isSignedIn),
    state: personalState,
    usage: usage ?? null,
    businessTile,
    busyAction,
    proCheckoutOpening,
    previewLoading,
    t,
    formatDate: formatPersonalBillingDate,
    onPersonalAction: handlePersonalAction,
    onSubscribePro: (interval) => void subscribePro(interval),
    onDowngradePro: (interval) => void handleSwitchPlan(interval, "pro"),
  });

  const deletionGeneration = useRef<number | null>(null);
  const handleDeleteAccount = useCallback(() => {
    deletionGeneration.current = user?.id ? getBoundSessionGeneration(user.id) : null;
    setEraseDeviceData(false);
    setIsDeleteAccountDialogOpen(true);
  }, [user?.id]);

  const confirmDeleteAccount = useCallback(async () => {
    const accountId = user?.id;
    const authGeneration = getValidatedAuthGeneration();
    if (
      !accountId ||
      authGeneration == null ||
      deletionGeneration.current !== authGeneration ||
      getBoundSessionGeneration(accountId) !== authGeneration
    ) {
      showAlertDialog({
        title: t("settingsPage.account.deleteAccount.failedTitle"),
        description: t("settingsPage.account.deleteAccount.failedDescription"),
      });
      return;
    }

    // A background answer must not write under an account whose data is about to go.
    resetChatForAccountChange();
    setIsDeletingAccount(true);
    try {
      const result = await executeAccountDeletion({
        authGeneration,
        eraseDeviceData,
        dependencies: {
          deleteRemoteAccount: deleteAccount,
          deleteLocalAccountData: async () => {
            const cleanup = await window.electronAPI?.deleteAccountData?.(
              accountId,
              authGeneration,
              { erasingDevice: eraseDeviceData }
            );
            if (!cleanup?.success) {
              throw new Error(cleanup?.error ?? "Could not remove local account data");
            }
            syncService.forgetAccount(accountId);
          },
          clearWorkspaceSessionState: (generation) =>
            syncService.purgeTeamSpacesForSignOut(generation),
          signOut: signOutDeletedAccount,
          eraseDeviceData: (generation) => window.electronAPI.cleanupApp(generation),
        },
      });

      showAlertDialog({
        title: t("settingsPage.account.deleteAccount.successTitle"),
        description:
          result.localCleanupFailures.length > 0
            ? t("settingsPage.account.deleteAccount.partialCleanupDescription")
            : t("settingsPage.account.deleteAccount.successDescription"),
      });
      // cleanup-app leaves the database closed; only a relaunch reopens it.
      setTimeout(() => {
        void reloadAfterAccountDeletion(result.signedOutGeneration, eraseDeviceData).catch(
          (error) => logger.error("Could not reload after account deletion", error, "auth")
        );
      }, 1000);
    } catch (error) {
      logger.error("Account deletion failed", error, "auth");
      showAlertDialog({
        title: t("settingsPage.account.deleteAccount.failedTitle"),
        description: t("settingsPage.account.deleteAccount.failedDescription"),
      });
    } finally {
      setIsDeletingAccount(false);
    }
  }, [eraseDeviceData, showAlertDialog, t, user?.id]);

  const renderSectionContent = () => {
    switch (activeSection) {
      case "account":
        return (
          <div className="space-y-5">
            {!AUTH_URL ? (
              <>
                <SectionHeader
                  title={t("settingsPage.account.title")}
                  description={t("settingsPage.account.notConfigured")}
                />
                <SettingsPanel>
                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.account.featuresDisabled")}
                      description={t("settingsPage.account.featuresDisabledDescription")}
                    >
                      <Badge variant="warning">{t("settingsPage.account.disabled")}</Badge>
                    </SettingsRow>
                  </SettingsPanelRow>
                </SettingsPanel>
              </>
            ) : isLoaded && isSignedIn && user ? (
              <>
                <SectionHeader title={t("settingsPage.account.title")} />
                <div className="flex items-center gap-3">
                  <AccountAvatar
                    image={user.image}
                    name={user.name || t("settingsPage.account.user")}
                  />
                  <div className="min-w-0">
                    <p dir="auto" className="truncate text-[13px] font-semibold text-primary">
                      {user.name || t("settingsPage.account.user")}
                    </p>
                    <p className="truncate text-xs text-secondary">
                      <bdi dir="ltr">{user.email}</bdi>
                    </p>
                  </div>
                </div>
                {isOfflineAccount && (
                  <SettingsPanel>
                    <SettingsPanelRow>
                      <SettingsRow
                        label={t("settingsPage.account.offlineAccount.title")}
                        description={t("settingsPage.account.offlineAccount.description")}
                      >
                        <Badge variant="outline">{t("settingsPage.account.offline")}</Badge>
                      </SettingsRow>
                    </SettingsPanelRow>
                  </SettingsPanel>
                )}
                <ProfileSection
                  name={user.name || ""}
                  readOnly={isOfflineAccount}
                  onSessionRefresh={() => {
                    void refetch();
                  }}
                />

                <div className="flex justify-end">
                  <Button
                    onClick={requestSignOut}
                    variant="outline"
                    disabled={isSigningOut}
                    size="sm"
                    className="text-red border-red-solid/30 hover:bg-red-solid/10 dark:hover:bg-red-solid/10 hover:border-red-solid/50"
                  >
                    <LogOut className="me-1.5 h-3.5 w-3.5" />
                    {isSigningOut
                      ? t("settingsPage.account.signOut.signingOut")
                      : t("settingsPage.account.signOut.signOut")}
                  </Button>
                </div>

                <SettingsPanel>
                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.account.deleteAccount.label")}
                      description={t("settingsPage.account.deleteAccount.labelDescription")}
                    >
                      <Button
                        onClick={handleDeleteAccount}
                        variant="outline"
                        disabled={isDeletingAccount || isOfflineAccount}
                        size="sm"
                        className="text-red border-red-solid/30 hover:bg-red-solid/10 dark:hover:bg-red-solid/10 hover:border-red-solid"
                      >
                        <Trash2 className="me-1.5 h-3.5 w-3.5" />
                        {isDeletingAccount
                          ? t("settingsPage.account.deleteAccount.deleting")
                          : t("settingsPage.account.deleteAccount.button")}
                      </Button>
                    </SettingsRow>
                  </SettingsPanelRow>
                </SettingsPanel>
              </>
            ) : isLoaded ? (
              <>
                <SectionHeader title={t("settingsPage.account.title")} />
                <SettingsPanel>
                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.account.notSignedIn")}
                      description={t("settingsPage.account.notSignedInDescription")}
                    >
                      <Badge variant="outline">{t("settingsPage.account.offline")}</Badge>
                    </SettingsRow>
                  </SettingsPanelRow>
                </SettingsPanel>

                <div className="rounded-lg border border-brand-solid/20 dark:border-brand-solid/15 bg-brand-solid/3 dark:bg-brand-solid/6 p-4">
                  <div className="flex items-start gap-3">
                    <div className="w-8 h-8 rounded-md bg-brand-solid/10 dark:bg-brand-solid/15 flex items-center justify-center shrink-0 mt-0.5">
                      <Sparkles className="w-4 h-4 text-brand-solid" />
                    </div>
                    <div className="min-w-0 flex-1 space-y-2.5">
                      <div>
                        <p className="text-xs font-medium text-primary">
                          {t("settingsPage.account.trialCta.title")}
                        </p>
                        <p className="text-xs text-secondary leading-relaxed mt-0.5">
                          {t("settingsPage.account.trialCta.description")}
                        </p>
                      </div>
                      <Button onClick={requestSignIn} size="sm" className="w-full">
                        <UserCircle className="me-1.5 h-3.5 w-3.5" />
                        {t("settingsPage.account.trialCta.button")}
                      </Button>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <>
                <SectionHeader title={t("settingsPage.account.title")} />
                <SettingsPanel>
                  <SettingsPanelRow>
                    <div className="flex items-center justify-between">
                      <Skeleton className="h-4 w-32" />
                      <Skeleton className="h-5 w-16 rounded-full" />
                    </div>
                  </SettingsPanelRow>
                </SettingsPanel>
              </>
            )}
          </div>
        );

      case "plansBilling":
        return (
          <div className="space-y-5">
            <header className="space-y-1">
              <h2 className="text-lg font-medium text-primary">
                {t("settingsModal.sections.plansBilling.label")}
              </h2>
              <p className="text-sm text-secondary">
                {t("settingsModal.sections.plansBilling.description")}
              </p>
            </header>
            {!AUTH_URL ? (
              <>
                <SectionHeader
                  title={t("settingsPage.account.pricing.title")}
                  description={t("settingsPage.account.notConfigured")}
                />
                <SettingsPanel>
                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.account.featuresDisabled")}
                      description={t("settingsPage.account.featuresDisabledDescription")}
                    >
                      <Badge variant="warning">{t("settingsPage.account.disabled")}</Badge>
                    </SettingsRow>
                  </SettingsPanelRow>
                </SettingsPanel>
              </>
            ) : isLoaded && planView ? (
              <WorkspaceBillingView
                view={planView}
                yearly={yearlyBilling}
                onYearlyChange={setYearlyBilling}
                onRefreshEntitlement={usage?.refetch}
              />
            ) : isLoaded ? (
              <>
                {isSignedIn && (
                  <PlansBillingPicker
                    request={billingRequest}
                    onChange={onBillingRequestChange ?? noop}
                    personalPlanLabel={
                      personalState.kind === "ready" && personalState.tier
                        ? t(`settingsPage.account.planLabels.${personalState.tier}`)
                        : null
                    }
                  />
                )}
                {isSignedIn && billingView.kind !== "personal" ? (
                  <WorkspaceBillingView
                    view={billingView}
                    yearly={yearlyBilling}
                    onYearlyChange={setYearlyBilling}
                    onViewPersonal={() => onBillingRequestChange?.(PERSONAL_BILLING_REQUEST)}
                    onRefreshEntitlement={usage?.refetch}
                  />
                ) : (
                  <>
                    <PersonalPlanView
                      state={personalState}
                      onAction={handlePersonalAction}
                      busyAction={busyAction}
                      formatDate={formatPersonalBillingDate}
                      creatorLink={showCreatorLink && <CreatorLinkField />}
                      grid={
                        <PlansGrid
                          isSignedIn={isSignedIn}
                          onSignIn={requestSignIn}
                          currentTier={personalGrid.currentTier}
                          currentBadge={personalGrid.currentBadge}
                          free={personalGrid.free}
                          yearly={yearlyBilling}
                          onYearlyChange={setYearlyBilling}
                          pro={personalGrid.pro}
                          business={personalGrid.business}
                          businessDowngrade={businessAction}
                          onBusinessAction={(action) =>
                            runBusinessTileAction(action, personalHandlers)
                          }
                          enterprise={{
                            action: enterpriseTile,
                            manage: enterpriseAction,
                            entitled: workspacePlans.has("enterprise"),
                          }}
                          onEnterprise={(action) =>
                            runEnterpriseTileAction(action, personalHandlers)
                          }
                          onRefreshEntitlement={usage?.refetch}
                          columns={isCompact ? 2 : 4}
                        />
                      }
                    />
                    <Dialog
                      open={!!switchPreview}
                      onOpenChange={(open) => !open && setSwitchPreview(null)}
                    >
                      <DialogContent className="sm:max-w-90">
                        <DialogHeader>
                          <DialogTitle>
                            {t("settingsPage.account.pricing.confirmSwitch.title")}
                          </DialogTitle>
                          <DialogDescription>
                            {switchPreview &&
                              t("settingsPage.account.pricing.confirmSwitch.description", {
                                plan: switchPreview.tier === "pro" ? "Pro" : "Business",
                                interval:
                                  switchPreview.plan === "annual"
                                    ? t("settingsPage.account.pricing.confirmSwitch.yearly")
                                    : t("settingsPage.account.pricing.confirmSwitch.monthly"),
                              })}
                          </DialogDescription>
                        </DialogHeader>
                        {switchPreview && (
                          <div className="rounded-lg border border-default/70 dark:border-default/60 overflow-hidden">
                            <div className="flex justify-between items-center px-3 py-2.5 bg-surface-secondary/40">
                              <span className="text-xs text-secondary">
                                {switchPreview.immediateAmount < 0
                                  ? t("settingsPage.account.pricing.confirmSwitch.accountCredit")
                                  : t("settingsPage.account.pricing.confirmSwitch.chargeToday")}
                              </span>
                              <span
                                className={cn(
                                  "text-sm font-semibold",
                                  switchPreview.immediateAmount < 0 ? "text-green" : "text-primary"
                                )}
                              >
                                {formatAmount(
                                  Math.abs(switchPreview.immediateAmount),
                                  switchPreview.currency
                                )}
                              </span>
                            </div>
                            <div className="divide-y divide-default/60">
                              <div className="flex justify-between items-center px-3 py-2">
                                <span className="text-xs text-secondary">
                                  {t("settingsPage.account.pricing.confirmSwitch.newPrice")}
                                </span>
                                <span className="text-xs font-medium text-primary">
                                  {formatAmount(
                                    switchPreview.newPriceAmount,
                                    switchPreview.currency
                                  )}
                                  /
                                  {switchPreview.newInterval === "year"
                                    ? t("settingsPage.account.pricing.confirmSwitch.yr")
                                    : t("settingsPage.account.pricing.confirmSwitch.mo")}
                                </span>
                              </div>
                              {switchPreview.nextBillingDate && (
                                <div className="flex justify-between items-center px-3 py-2">
                                  <span className="text-xs text-secondary">
                                    {t("settingsPage.account.pricing.confirmSwitch.nextBilling")}
                                  </span>
                                  <span className="text-xs font-medium text-primary">
                                    {new Date(switchPreview.nextBillingDate).toLocaleDateString()}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                        <DialogFooter>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setSwitchPreview(null)}
                          >
                            {t("settingsPage.account.pricing.confirmSwitch.cancel")}
                          </Button>
                          <Button
                            size="sm"
                            onClick={confirmSwitchPlan}
                            disabled={usage?.checkoutLoading}
                          >
                            {usage?.checkoutLoading ? (
                              <Loader2 size={14} className="animate-spin" />
                            ) : (
                              t("settingsPage.account.pricing.confirmSwitch.confirm")
                            )}
                          </Button>
                        </DialogFooter>
                      </DialogContent>
                    </Dialog>
                  </>
                )}

                {/* Outside the view switch, so a new workspace's view can replace the grid. */}
                <CreateWorkspaceDialog
                  open={createWorkspaceOpen}
                  onOpenChange={setCreateWorkspaceOpen}
                  onCreated={(workspaceId) =>
                    onBillingRequestChange?.({ kind: "workspace", workspaceId })
                  }
                />
              </>
            ) : (
              <>
                <SectionHeader title={t("settingsPage.account.pricing.title")} />
                <SettingsPanel>
                  <SettingsPanelRow>
                    <div className="flex items-center justify-between">
                      <Skeleton className="h-4 w-32" />
                      <Skeleton className="h-5 w-16 rounded-full" />
                    </div>
                  </SettingsPanelRow>
                </SettingsPanel>
              </>
            )}
          </div>
        );

      case "workspaceGeneral":
        return <WorkspaceGeneralSection onNavigateToSection={onNavigateToSection} />;

      case "workspacePeople":
        return (
          <WorkspacePeopleSection initialSubTab={initialSubTab} onOpenTeamspace={onOpenTeamspace} />
        );

      case "workspaceTeamspaces":
        return <WorkspaceTeamspacesSection onOpenTeamspace={onOpenTeamspace} />;

      case "workspaceDeveloper":
        return <WorkspaceDeveloperSection />;

      case "help":
        return <HelpSection />;

      case "toneStyle":
        return (
          <ToneStyleSection
            onOpenCleanupSettings={() => navigation.getState().openSettings("intelligence")}
          />
        );

      case "general":
        return (
          <div className="space-y-6">
            {/* Appearance */}
            <div>
              <SectionHeader
                title={t("settingsPage.general.appearance.title")}
                description={t("settingsPage.general.appearance.description")}
              />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.appearance.theme")}
                    description={t("settingsPage.general.appearance.themeDescription")}
                  >
                    <div className="inline-flex items-center gap-px p-0.5 bg-surface-secondary/60 rounded-md">
                      {(
                        [
                          {
                            value: "light",
                            icon: Sun,
                            label: t("settingsPage.general.appearance.light"),
                          },
                          {
                            value: "dark",
                            icon: Moon,
                            label: t("settingsPage.general.appearance.dark"),
                          },
                          {
                            value: "auto",
                            icon: Monitor,
                            label: t("settingsPage.general.appearance.auto"),
                          },
                        ] as const
                      ).map((option) => {
                        const Icon = option.icon;
                        const isSelected = theme === option.value;
                        return (
                          <button
                            key={option.value}
                            onClick={() => setTheme(option.value)}
                            className={`
                              flex items-center gap-1 px-2.5 py-1 rounded-[5px] text-xs font-medium
                              transition-colors duration-100
                              ${
                                isSelected
                                  ? "bg-surface-primary dark:bg-surface-tertiary text-primary shadow-sm"
                                  : "text-secondary hover:text-primary"
                              }
                            `}
                          >
                            <Icon className={`w-3 h-3 ${isSelected ? "text-brand-solid" : ""}`} />
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Sound Effects */}
            <div>
              <SectionHeader title={t("settingsPage.general.soundEffects.title")} />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.soundEffects.dictationSounds")}
                    description={t("settingsPage.general.soundEffects.dictationSoundsDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.soundEffects.dictationSounds")}
                      checked={audioCuesEnabled}
                      onChange={setAudioCuesEnabled}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.soundEffects.pauseMedia")}
                    description={t("settingsPage.general.soundEffects.pauseMediaDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.soundEffects.pauseMedia")}
                      checked={pauseMediaOnDictation}
                      onChange={setPauseMediaOnDictation}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Notifications */}
            <div>
              <SectionHeader
                title={t("settingsPage.general.notifications.title")}
                description={t("settingsPage.general.notifications.description")}
              />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.notifications.disableAll")}
                    description={t("settingsPage.general.notifications.disableAllDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.notifications.disableAll")}
                      checked={!notificationsEnabled}
                      onChange={(v) => setNotificationsEnabled(!v)}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.notifications.meetingDetection")}
                    description={t(
                      "settingsPage.general.notifications.meetingDetectionDescription"
                    )}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.notifications.meetingDetection")}
                      checked={notifyMeetingDetection}
                      onChange={setNotifyMeetingDetection}
                      disabled={!notificationsEnabled}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                {meetingDetectionIgnoredApps.length > 0 && (
                  // Dimmed like the toggles above while detection is off, but
                  // Stop ignoring stays usable so the list can still be tidied.
                  <SettingsPanelRow
                    className={notificationsEnabled && notifyMeetingDetection ? "" : "opacity-60"}
                  >
                    <p className="text-xs font-medium text-primary">
                      {t("settingsPage.general.notifications.ignoredApps")}
                    </p>
                    <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
                      {t("settingsPage.general.notifications.ignoredAppsDescription")}
                    </p>
                    <ul className="mt-2 space-y-1">
                      {meetingDetectionIgnoredApps.map((app) => (
                        <li key={app.id} className="flex items-center justify-between gap-3">
                          <span className="min-w-0 truncate text-xs text-primary" title={app.name}>
                            {app.name}
                          </span>
                          <Button
                            onClick={() =>
                              setMeetingDetectionIgnoredApps(
                                meetingDetectionIgnoredApps.filter(
                                  (ignored) => ignored.id !== app.id
                                )
                              )
                            }
                            variant="ghost"
                            size="sm"
                            className="shrink-0 text-primary/70 hover:text-primary"
                          >
                            {t("settingsPage.general.notifications.stopIgnoringApp")}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </SettingsPanelRow>
                )}
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.notifications.calendarReminders")}
                    description={t(
                      "settingsPage.general.notifications.calendarRemindersDescription"
                    )}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.notifications.calendarReminders")}
                      checked={notifyCalendarReminders}
                      onChange={setNotifyCalendarReminders}
                      disabled={!notificationsEnabled}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Clipboard */}
            <div>
              <SectionHeader title={t("settingsPage.general.clipboard.title")} />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.clipboard.autoPaste")}
                    description={t("settingsPage.general.clipboard.autoPasteDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.clipboard.autoPaste")}
                      checked={autoPasteEnabled}
                      onChange={setAutoPasteEnabled}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.clipboard.keepInClipboard")}
                    description={t("settingsPage.general.clipboard.keepInClipboardDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.clipboard.keepInClipboard")}
                      checked={keepTranscriptionInClipboard}
                      onChange={setKeepTranscriptionInClipboard}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Save Notes as Files */}
            <div>
              <SectionHeader title={t("settings.noteFiles.title")} />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settings.noteFiles.title")}
                    description={t("settings.noteFiles.description")}
                  >
                    <Toggle
                      ariaLabel={t("settings.noteFiles.title")}
                      checked={noteFilesEnabled}
                      onChange={handleNoteFilesToggle}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                {noteFilesEnabled && (
                  <>
                    <SettingsPanelRow>
                      <SettingsRow
                        label={t("settings.noteFiles.path")}
                        description={
                          <span dir="ltr" className="block break-all">
                            {noteFilesPath || noteFilesDefaultPath || "..."}
                          </span>
                        }
                      >
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={handleNoteFilesChangePath}
                        >
                          {t("settings.noteFiles.changePath")}
                        </Button>
                      </SettingsRow>
                    </SettingsPanelRow>
                    <SettingsPanelRow>
                      <SettingsRow
                        label={t("settings.noteFiles.rebuild")}
                        description={t("settings.noteFiles.rebuildDescription")}
                      >
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={noteFilesRebuilding}
                          onClick={handleNoteFilesRebuild}
                        >
                          {noteFilesRebuilding ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            t("settings.noteFiles.rebuild")
                          )}
                        </Button>
                      </SettingsRow>
                    </SettingsPanelRow>
                  </>
                )}
              </SettingsPanel>
            </div>

            {/* Import from Granola */}
            <GranolaImportSection showAlertDialog={showAlertDialog} />

            {/* Floating Icon */}
            <div>
              <SectionHeader
                title={t("settingsPage.general.floatingIcon.title")}
                description={t("settingsPage.general.floatingIcon.description")}
              />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.floatingIcon.autoHide")}
                    description={t("settingsPage.general.floatingIcon.autoHideDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.floatingIcon.autoHide")}
                      checked={floatingIconAutoHide}
                      onChange={setFloatingIconAutoHide}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.floatingIcon.startPosition")}
                    htmlFor={`${settingsId}-start-position`}
                    description={t("settingsPage.general.floatingIcon.startPositionDescription")}
                  >
                    <select
                      id={`${settingsId}-start-position`}
                      value={panelStartPosition}
                      onChange={(e) =>
                        setPanelStartPosition(
                          e.target.value as "bottom-right" | "center" | "bottom-left"
                        )
                      }
                      className="h-7 rounded border border-default/70 bg-surface-secondary/80 px-2.5 text-xs font-medium text-primary shadow-sm hover:border-hover hover:bg-surface-primary/70 focus:outline-none focus:ring-2 focus:ring-focus/30 focus:ring-offset-1 transition-colors duration-200"
                    >
                      <option value="bottom-right">
                        {t("settingsPage.general.floatingIcon.bottomRight")}
                      </option>
                      <option value="center">
                        {t("settingsPage.general.floatingIcon.center")}
                      </option>
                      <option value="bottom-left">
                        {t("settingsPage.general.floatingIcon.bottomLeft")}
                      </option>
                    </select>
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Language */}
            <div>
              <SectionHeader
                title={t("settings.language.sectionTitle")}
                description={t("settings.language.sectionDescription")}
              />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settings.language.uiLabel")}
                    description={t("settings.language.uiDescription")}
                  >
                    <LanguageSelector
                      ariaLabel={t("settings.language.uiLabel")}
                      value={uiLanguage}
                      onChange={setUiLanguage}
                      options={UI_LANGUAGE_OPTIONS}
                      className="min-w-32"
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settings.language.transcriptionLabel")}
                    description={t("settings.language.transcriptionDescription")}
                  >
                    <LanguageSelector
                      ariaLabel={t("settings.language.transcriptionLabel")}
                      value={preferredLanguage}
                      onChange={(value) =>
                        updateTranscriptionSettings({ preferredLanguage: value })
                      }
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                {preferredLanguage === "auto" && (
                  <>
                    <SettingsPanelRow>
                      <SettingsRow
                        label={t("settings.language.englishVariantLabel")}
                        description={t("settings.language.englishVariantDescription")}
                      >
                        <select
                          className={`${RETENTION_SELECT_CLASS} w-44`}
                          aria-label={t("settings.language.englishVariantLabel")}
                          value={englishVariantPreference}
                          onChange={(event) =>
                            updateTranscriptionSettings({
                              englishVariantPreference: event.target
                                .value as EnglishVariantPreference,
                            })
                          }
                        >
                          <option value="as-transcribed">
                            {t("settings.language.englishVariantAsTranscribed")}
                          </option>
                          <option value="en-GB">
                            {t("settings.language.englishVariantBritish")}
                          </option>
                          <option value="en-US">
                            {t("settings.language.englishVariantAmerican")}
                          </option>
                        </select>
                      </SettingsRow>
                    </SettingsPanelRow>
                    <SettingsPanelRow>
                      <SettingsRow
                        label={t("settings.language.chineseScriptLabel")}
                        description={t("settings.language.chineseScriptDescription")}
                      >
                        <select
                          className={`${RETENTION_SELECT_CLASS} w-44`}
                          aria-label={t("settings.language.chineseScriptLabel")}
                          value={chineseScriptPreference}
                          onChange={(event) =>
                            updateTranscriptionSettings({
                              chineseScriptPreference: event.target
                                .value as ChineseScriptPreference,
                            })
                          }
                        >
                          <option value="as-transcribed">
                            {t("settings.language.chineseScriptAsTranscribed")}
                          </option>
                          <option value="simplified">
                            {t("settings.language.chineseScriptSimplified")}
                          </option>
                          <option value="traditional">
                            {t("settings.language.chineseScriptTraditional")}
                          </option>
                        </select>
                      </SettingsRow>
                    </SettingsPanelRow>
                  </>
                )}
              </SettingsPanel>
            </div>

            {/* Startup */}
            <div>
              <SectionHeader
                title={t("settingsPage.general.startup.title")}
                description={t("settingsPage.general.startup.description")}
              />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.startup.launchAtLogin")}
                    description={t("settingsPage.general.startup.launchAtLoginDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.startup.launchAtLogin")}
                      checked={autoStartEnabled}
                      onChange={(checked: boolean) => handleAutoStartChange(checked)}
                      disabled={autoStartLoading}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                {autoStartNeedsApproval && (
                  <SettingsPanelRow>
                    <Alert variant="warning">
                      <AlertTriangle className="h-4 w-4" />
                      <AlertTitle>
                        {t("settingsPage.general.startup.needsApproval.title")}
                      </AlertTitle>
                      <AlertDescription className="space-y-2">
                        <p>{t("settingsPage.general.startup.needsApproval.description")}</p>
                        <Button
                          onClick={() => void window.electronAPI?.openLoginItemsSettings?.()}
                          variant="outline"
                          size="sm"
                        >
                          {t("settingsPage.general.startup.needsApproval.action")}
                        </Button>
                      </AlertDescription>
                    </Alert>
                  </SettingsPanelRow>
                )}
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.general.startup.startMinimized")}
                    description={t("settingsPage.general.startup.startMinimizedDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.startup.startMinimized")}
                      checked={startMinimized}
                      onChange={setStartMinimized}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Microphone */}
            <div>
              <SectionHeader
                title={t("settingsPage.general.microphone.title")}
                description={t("settingsPage.general.microphone.description")}
              />
              <SettingsPanel>
                <SettingsPanelRow>
                  <MicrophoneSettings
                    microphoneSelectionMode={microphoneSelectionMode}
                    selectedMicDeviceId={selectedMicDeviceId}
                    selectedMicDeviceLabel={selectedMicDeviceLabel}
                    micWarmHoldSeconds={micWarmHoldSeconds}
                    onSelectionModeChange={setMicrophoneSelectionMode}
                    onDeviceSelect={setSelectedMicDevice}
                    onMicWarmHoldSecondsChange={setMicWarmHoldSeconds}
                  />
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Dictionary */}
            <div>
              <SectionHeader
                title={t("settingsPage.dictionary.autoLearnTitle", {
                  defaultValue: "Auto-learn from corrections",
                })}
              />
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.dictionary.autoLearnTitle", {
                      defaultValue: "Auto-learn from corrections",
                    })}
                    description={t("settingsPage.dictionary.autoLearnDescription", {
                      defaultValue:
                        "When you correct a transcription in the target app, the corrected word is automatically added to your dictionary.",
                    })}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.dictionary.autoLearnTitle")}
                      checked={autoLearnCorrections}
                      onChange={setAutoLearnCorrections}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Wayland Paste Diagnostics — only on Linux + Wayland */}
            {ydotoolStatus?.isLinux && ydotoolStatus?.isWayland && (
              <div>
                <SectionHeader
                  title={t("settingsPage.general.waylandPaste.title", {
                    defaultValue: "Wayland Paste Setup",
                  })}
                  description={t("settingsPage.general.waylandPaste.description", {
                    defaultValue:
                      "Auto-paste on Wayland uses ydotool or wtype. wtype is preferred on wlroots compositors.",
                  })}
                />
                {(() => {
                  if (ydotoolStatus.isNixOS) {
                    return (
                      <NixOsPasteInfo status={ydotoolStatus} onRecheck={refreshYdotoolStatus} />
                    );
                  }
                  const checks = [
                    {
                      key: "hasWtype",
                      label: "wtype",
                      ok: ydotoolStatus.hasWtype,
                      required: ydotoolStatus.isWlroots || ydotoolStatus.isCosmic,
                      desc: t("settingsPage.general.waylandPaste.wtypeDesc"),
                      steps: [
                        {
                          title: t("settingsPage.general.waylandPaste.guide.wtype.step1Title"),
                          desc: t("settingsPage.general.waylandPaste.guide.wtype.step1Desc"),
                          cmds: getLinuxPasteInstallCommands(t, "wtype"),
                        },
                        {
                          title: t("settingsPage.general.waylandPaste.guide.wtype.step2Title"),
                          cmds: [{ cmd: "which wtype" }],
                        },
                      ],
                    },
                    {
                      key: "hasYdotool",
                      label: "ydotool",
                      ok: ydotoolStatus.hasYdotool,
                      required: !ydotoolStatus.isWlroots,
                      desc: t("settingsPage.general.waylandPaste.ydotoolDesc", {
                        defaultValue: "Input automation tool for Wayland",
                      }),
                      steps: [
                        {
                          title: t("settingsPage.general.waylandPaste.guide.ydotool.step1Title", {
                            defaultValue: "Install ydotool",
                          }),
                          desc: t("settingsPage.general.waylandPaste.guide.ydotool.step1Desc", {
                            defaultValue:
                              "Use your distribution's package manager to install ydotool.",
                          }),
                          cmds: getLinuxPasteInstallCommands(t, "ydotool"),
                        },
                        {
                          title: t("settingsPage.general.waylandPaste.guide.ydotool.step2Title", {
                            defaultValue: "Verify installation",
                          }),
                          desc: t("settingsPage.general.waylandPaste.guide.ydotool.step2Desc", {
                            defaultValue: "Check that ydotool is available in your PATH.",
                          }),
                          cmds: [{ cmd: "which ydotool" }],
                        },
                      ],
                    },
                    {
                      key: "hasYdotoold",
                      label: "ydotoold",
                      ok: ydotoolStatus.hasYdotoold,
                      required: !ydotoolStatus.isWlroots,
                      desc: t("settingsPage.general.waylandPaste.ydotooldDesc", {
                        defaultValue: "Daemon for ydotool (separate package on Ubuntu/Pop!_OS)",
                      }),
                      steps: [
                        {
                          title: t("settingsPage.general.waylandPaste.guide.ydotoold.step1Title", {
                            defaultValue: "Install ydotoold",
                          }),
                          desc: t("settingsPage.general.waylandPaste.guide.ydotoold.step1Desc", {
                            defaultValue:
                              "On Ubuntu and Pop!_OS, ydotoold is a separate package. On Fedora, it's included with ydotool.",
                          }),
                          cmds: [
                            {
                              label: "Ubuntu / Pop!_OS / Debian",
                              cmd: "sudo apt install ydotoold",
                            },
                            { label: "Fedora", cmd: "# Already included in the ydotool package" },
                            { label: "Arch Linux", cmd: "# Included in the ydotool package" },
                          ],
                        },
                      ],
                    },
                    {
                      key: "hasUinput",
                      label: "/dev/uinput",
                      ok: ydotoolStatus.hasUinput,
                      required: !ydotoolStatus.isWlroots,
                      desc: t("settingsPage.general.waylandPaste.uinputDesc", {
                        defaultValue: "Kernel input device access",
                      }),
                      note: !ydotoolStatus.hasUinput
                        ? ydotoolStatus.hasUdevRule
                          ? t("settingsPage.general.waylandPaste.uinputRuleFound", {
                              defaultValue: "Rule present but not active. A reboot should fix it.",
                            })
                          : t("settingsPage.general.waylandPaste.uinputRuleMissing", {
                              defaultValue: "no udev rule found",
                            })
                        : undefined,
                      steps:
                        ydotoolStatus.hasUdevRule && !ydotoolStatus.hasUinput
                          ? [
                              {
                                title: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.ruleFoundTitle",
                                  {
                                    defaultValue: "udev rule already configured",
                                  }
                                ),
                                desc: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.ruleFoundDesc",
                                  {
                                    defaultValue:
                                      "The udev rule for /dev/uinput is already on your system but hasn't taken effect. Try reloading:",
                                  }
                                ),
                                cmds: [
                                  {
                                    cmd: "sudo udevadm control --reload-rules && sudo udevadm trigger /dev/uinput",
                                  },
                                ],
                              },
                              {
                                title: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.rebootTitle",
                                  {
                                    defaultValue: "If reloading didn't help, reboot",
                                  }
                                ),
                                desc: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.rebootDesc",
                                  {
                                    defaultValue:
                                      "On some distros, udev changes only apply after a full reboot. Restart your computer and come back to re-check.",
                                  }
                                ),
                              },
                            ]
                          : [
                              {
                                title: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.step1Title",
                                  {
                                    defaultValue: "Create a udev rule",
                                  }
                                ),
                                desc: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.step1Desc",
                                  {
                                    defaultValue:
                                      "This rule grants access to /dev/uinput for users in the input group.",
                                  }
                                ),
                                cmds: [
                                  {
                                    cmd: 'echo \'KERNEL=="uinput", GROUP="input", MODE="0660", TAG+="uaccess"\' | sudo tee /etc/udev/rules.d/70-uinput.rules',
                                  },
                                ],
                              },
                              {
                                title: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.step2Title",
                                  {
                                    defaultValue: "Reload udev rules",
                                  }
                                ),
                                desc: t(
                                  "settingsPage.general.waylandPaste.guide.uinput.step2Desc",
                                  {
                                    defaultValue: "Apply the new rule without rebooting.",
                                  }
                                ),
                                cmds: [
                                  {
                                    cmd: "sudo udevadm control --reload-rules && sudo udevadm trigger /dev/uinput",
                                  },
                                ],
                              },
                            ],
                    },
                    {
                      key: "hasGroup",
                      label: t("settingsPage.general.waylandPaste.inputGroup", {
                        defaultValue: "input group",
                      }),
                      ok: ydotoolStatus.hasGroup,
                      required: !ydotoolStatus.isWlroots,
                      desc: t("settingsPage.general.waylandPaste.inputGroupDesc", {
                        defaultValue: "User must be in the input group (requires re-login)",
                      }),
                      steps: [
                        {
                          title: t("settingsPage.general.waylandPaste.guide.group.step1Title", {
                            defaultValue: "Add your user to the input group",
                          }),
                          cmds: [{ cmd: "sudo usermod -aG input $USER" }],
                        },
                        {
                          title: t("settingsPage.general.waylandPaste.guide.group.step2Title", {
                            defaultValue: "Log out and back in",
                          }),
                          desc: t("settingsPage.general.waylandPaste.guide.group.step2Desc", {
                            defaultValue:
                              "Group changes only take effect after a new login session. Log out of your desktop and log back in, then reopen OpenWhispr.",
                          }),
                        },
                      ],
                    },
                    {
                      key: "hasService",
                      label: t("settingsPage.general.waylandPaste.service", {
                        defaultValue: "systemd service",
                      }),
                      ok: ydotoolStatus.hasService,
                      required: !ydotoolStatus.isWlroots,
                      desc: t("settingsPage.general.waylandPaste.serviceDesc", {
                        defaultValue: "User service file for auto-starting ydotoold",
                      }),
                      steps: [
                        {
                          title: t("settingsPage.general.waylandPaste.guide.service.step1Title", {
                            defaultValue: "Create the service directory",
                          }),
                          cmds: [{ cmd: "mkdir -p ~/.config/systemd/user" }],
                        },
                        {
                          title: t("settingsPage.general.waylandPaste.guide.service.step2Title", {
                            defaultValue: "Create the service file",
                          }),
                          desc: t("settingsPage.general.waylandPaste.guide.service.step2Desc", {
                            defaultValue:
                              "This creates a user-level systemd service that starts ydotoold automatically when you log in.",
                          }),
                          cmds: [
                            {
                              cmd: `cat > ~/.config/systemd/user/ydotoold.service << 'EOF'
[Unit]
Description=ydotoold - ydotool daemon
After=graphical-session.target
PartOf=graphical-session.target

[Service]
ExecStart=/usr/bin/ydotoold
Restart=on-failure
RestartSec=1s

[Install]
WantedBy=graphical-session.target
EOF`,
                            },
                          ],
                        },
                        {
                          title: t("settingsPage.general.waylandPaste.guide.service.step3Title", {
                            defaultValue: "Reload and enable",
                          }),
                          cmds: [
                            {
                              cmd: "systemctl --user daemon-reload && systemctl --user enable ydotoold",
                            },
                          ],
                        },
                      ],
                    },
                    {
                      key: "daemonRunning",
                      label: t("settingsPage.general.waylandPaste.daemon", {
                        defaultValue: "ydotoold daemon",
                      }),
                      ok: ydotoolStatus.daemonRunning,
                      required: !ydotoolStatus.isWlroots,
                      desc: t("settingsPage.general.waylandPaste.daemonDesc", {
                        defaultValue: "Background service must be running",
                      }),
                      steps: [
                        {
                          title: t("settingsPage.general.waylandPaste.guide.daemon.step1Title", {
                            defaultValue: "Start the daemon",
                          }),
                          desc: t("settingsPage.general.waylandPaste.guide.daemon.step1Desc", {
                            defaultValue: "Start ydotoold and enable it so it runs on every login.",
                          }),
                          cmds: [
                            {
                              cmd: "systemctl --user enable ydotoold && systemctl --user start ydotoold",
                            },
                            {
                              label: "Arch Linux (service is named ydotool.service)",
                              cmd: "systemctl --user enable --now ydotool.service",
                            },
                          ],
                        },
                        {
                          title: t("settingsPage.general.waylandPaste.guide.daemon.step2Title", {
                            defaultValue: "Verify it's running",
                          }),
                          cmds: [
                            { cmd: "systemctl --user status ydotoold" },
                            {
                              label: "Arch Linux",
                              cmd: "systemctl --user status ydotool.service",
                            },
                          ],
                        },
                      ],
                    },
                  ];

                  if (ydotoolStatus.requiresWlCopy || ydotoolStatus.isKde) {
                    checks.push({
                      key: "hasWlCopy",
                      label: "wl-copy",
                      ok: ydotoolStatus.hasWlCopy,
                      required: ydotoolStatus.requiresWlCopy || ydotoolStatus.isKde,
                      desc: t("settingsPage.general.waylandPaste.wlCopyDesc"),
                      steps: [
                        {
                          title: t("settingsPage.general.waylandPaste.guide.wlCopy.step1Title"),
                          cmds: getLinuxPasteInstallCommands(t, "wl-clipboard"),
                        },
                        {
                          title: t("settingsPage.general.waylandPaste.guide.wlCopy.step2Title"),
                          cmds: [{ cmd: "which wl-copy" }],
                        },
                      ],
                    });
                  }

                  const allOk = checks.filter((c) => c.required).every((c) => c.ok);
                  const activeGuide = checks.find((c) => c.key === ydotoolGuideKey);

                  return (
                    <>
                      {allOk ? (
                        <SettingsPanel>
                          <SettingsPanelRow>
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <CircleCheck className="h-4 w-4 text-green-solid" />
                                <span className="text-sm">
                                  {t("settingsPage.general.waylandPaste.allGoodDesc", {
                                    defaultValue: "Auto-paste is ready to go.",
                                  })}
                                </span>
                              </div>
                              <button
                                onClick={refreshYdotoolStatus}
                                aria-label={t("settingsPage.general.waylandPaste.recheck")}
                                className="shrink-0 text-secondary hover:text-primary transition-colors"
                              >
                                <RotateCw className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </SettingsPanelRow>
                        </SettingsPanel>
                      ) : (
                        <>
                          <div className="rounded-xl border border-default overflow-hidden">
                            <div className="divide-y divide-default">
                              {checks.map((item) => (
                                <div key={item.key} className="px-4 py-3">
                                  <div className="flex items-center gap-2.5">
                                    {item.ok ? (
                                      <CircleCheck className="h-4 w-4 shrink-0 text-green-solid" />
                                    ) : (
                                      <CircleX className="h-4 w-4 shrink-0 text-red-solid" />
                                    )}
                                    <div className="flex-1 min-w-0">
                                      <span className="text-sm font-medium">{item.label}</span>
                                      <span className="text-xs text-secondary ms-2">
                                        {item.desc}
                                      </span>
                                      {item.note && (
                                        <p className="text-[11px] text-amber mt-0.5">{item.note}</p>
                                      )}
                                    </div>
                                    {!item.ok && (
                                      <button
                                        onClick={() => setYdotoolGuideKey(item.key)}
                                        className="shrink-0 flex items-center gap-1 text-xs px-2.5 py-1 rounded-md border border-default hover:bg-surface-secondary transition-colors text-primary"
                                      >
                                        <BookOpen className="w-3 h-3" />
                                        {t("settingsPage.general.waylandPaste.guide.open", {
                                          defaultValue: "Guide",
                                        })}
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                          <button
                            onClick={refreshYdotoolStatus}
                            className="flex items-center gap-1.5 mt-3 text-xs text-secondary hover:text-primary transition-colors"
                          >
                            <RotateCw className="w-3 h-3" />
                            {t("settingsPage.general.waylandPaste.recheck", {
                              defaultValue: "Re-check",
                            })}
                          </button>
                        </>
                      )}

                      {/* Step-by-step guide dialog */}
                      <Dialog
                        open={!!activeGuide}
                        onOpenChange={(open) => !open && setYdotoolGuideKey(null)}
                      >
                        <DialogContent className="sm:max-w-lg max-h-[80vh] overflow-y-auto">
                          {activeGuide && (
                            <>
                              <DialogHeader>
                                <DialogTitle className="flex items-center gap-2">
                                  <BookOpen className="w-4 h-4" />
                                  {activeGuide.label}
                                </DialogTitle>
                                <DialogDescription>{activeGuide.desc}</DialogDescription>
                              </DialogHeader>
                              <div className="space-y-5 mt-2">
                                {activeGuide.steps.map((step, i) => (
                                  <div key={i}>
                                    <div className="flex items-start gap-3">
                                      <span className="shrink-0 w-6 h-6 rounded-full bg-brand-solid text-on-solid flex items-center justify-center text-xs font-semibold">
                                        {i + 1}
                                      </span>
                                      <div className="flex-1 min-w-0">
                                        <p className="text-sm font-medium">{step.title}</p>
                                        {step.desc && (
                                          <p className="text-xs text-secondary mt-0.5">
                                            {step.desc}
                                          </p>
                                        )}
                                        {step.cmds && step.cmds.length > 0 && (
                                          <div className="mt-2 space-y-2">
                                            {step.cmds.map((c, j) => (
                                              <div key={j}>
                                                {c.label && (
                                                  <p className="text-[11px] text-secondary mb-1">
                                                    {c.label}
                                                  </p>
                                                )}
                                                <div className="flex items-start gap-1.5">
                                                  <pre
                                                    dir="ltr"
                                                    className="flex-1 text-[11px] bg-surface-secondary/60 rounded-md px-3 py-2 font-mono whitespace-pre-wrap break-all select-all overflow-x-auto"
                                                  >
                                                    {c.cmd}
                                                  </pre>
                                                  <button
                                                    onClick={() =>
                                                      navigator.clipboard.writeText(c.cmd)
                                                    }
                                                    className="shrink-0 p-1.5 rounded-md hover:bg-surface-secondary transition-colors text-secondary hover:text-primary"
                                                    title={t(
                                                      "settingsPage.general.waylandPaste.copy",
                                                      { defaultValue: "Copy" }
                                                    )}
                                                  >
                                                    <Copy className="w-3.5 h-3.5" />
                                                  </button>
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </>
                          )}
                        </DialogContent>
                      </Dialog>
                    </>
                  );
                })()}
              </div>
            )}
          </div>
        );

      case "hotkeys":
      case "speechToText":
      case "llms":
        return null;

      case "privacyData":
        return (
          <div className="space-y-6">
            {/* Privacy */}
            <div>
              <SectionHeader
                title={t("settingsPage.privacy.title")}
                description={t("settingsPage.privacy.description")}
              />

              {isSignedIn && (
                <div className="mb-4">
                  <SettingsPanel className="mb-2">
                    <SettingsPanelRow>
                      <SettingsRow
                        label={t("settingsPage.privacy.cloudBackup")}
                        description={
                          cloudBackupPolicyAllowed
                            ? t("settingsPage.privacy.cloudBackupDescription")
                            : t("common.managedByOrg")
                        }
                      >
                        <Toggle
                          ariaLabel={t("settingsPage.privacy.cloudBackup")}
                          checked={cloudBackupEnabled}
                          disabled={
                            !canChangeCloudBackupPreference(
                              cloudBackupPolicyAllowed,
                              cloudBackupEnabled
                            )
                          }
                          onChange={(v) => {
                            setCloudBackupEnabled(v);
                            if (v) {
                              startMigration().catch(console.error);
                              syncService.requestSyncAll("manual");
                            }
                          }}
                        />
                      </SettingsRow>
                    </SettingsPanelRow>
                  </SettingsPanel>
                  <p className="mt-1 text-xs text-secondary">
                    {t("settingsPage.privacy.cloudBackupTeamCaveat")}
                  </p>
                  {migration && (
                    <div className="mt-2 space-y-1">
                      <div className="flex items-center justify-between text-xs text-secondary">
                        <span className="flex items-center gap-1.5">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {t("settingsPage.privacy.cloudNotesMigration", {
                            done: migration.done,
                            total: migration.total,
                          })}
                        </span>
                        <span>{Math.round((migration.done / migration.total) * 100)}%</span>
                      </div>
                      <div className="h-1 w-full rounded-full bg-surface-secondary overflow-hidden">
                        <div
                          className="h-full bg-brand-solid transition-all duration-300 ease-out"
                          style={{ width: `${(migration.done / migration.total) * 100}%` }}
                        />
                      </div>
                    </div>
                  )}
                  {cloudBackupEnabled &&
                    isSignedIn &&
                    (() => {
                      const lastSyncedAt = localStorage.getItem("lastSyncedAt");
                      if (!lastSyncedAt) return null;
                      const date = new Date(lastSyncedAt);
                      const now = new Date();
                      const diffMs = now.getTime() - date.getTime();
                      const diffMin = Math.floor(diffMs / 60000);
                      const diffHr = Math.floor(diffMs / 3600000);
                      let relative: string;
                      if (diffMin < 1) relative = t("settingsPage.privacy.justNow");
                      else if (diffMin < 60)
                        relative = t("settingsPage.privacy.minutesAgo", { count: diffMin });
                      else if (diffHr < 24)
                        relative = t("settingsPage.privacy.hoursAgo", { count: diffHr });
                      else
                        relative = date.toLocaleDateString(undefined, {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        });
                      return (
                        <p className="mt-1 text-xs text-secondary">
                          {t("settingsPage.privacy.lastSynced", { time: relative })}
                        </p>
                      );
                    })()}
                </div>
              )}

              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.insightsSync")}
                    description={
                      !isSignedIn
                        ? t("settingsPage.privacy.insightsSyncRequiresAccount")
                        : !insightsSyncAllowedByPolicy
                          ? t("common.managedByOrg")
                          : effectiveDataRetentionEnabled
                            ? t("settingsPage.privacy.insightsSyncDescription")
                            : t("settingsPage.privacy.insightsSyncRequiresHistory")
                    }
                  >
                    {/* With history off nothing is counted anywhere: this
                        device records no counter, and the cloud writes none
                        either, because analyticsSyncEnabled withholds the
                        localDate its analytics write requires. Turning this on
                        could therefore only promise a sync that never happens —
                        but an already-on toggle must stay switchable off. */}
                    <Toggle
                      ariaLabel={t("settingsPage.privacy.insightsSync")}
                      checked={insightsSyncEnabled}
                      disabled={
                        !isSignedIn ||
                        !canToggleInsightsSync ||
                        (!effectiveDataRetentionEnabled && !insightsSyncEnabled)
                      }
                      onChange={(enabled) => {
                        if (enabled) void enableInsightsSync();
                        else disableInsightsSync();
                      }}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("insights.leaderboard.title")}
                    description={
                      !isSignedIn
                        ? t("settingsPage.privacy.leaderboardRequiresAccount")
                        : leaderboardParticipationError === "read"
                          ? t("insights.leaderboard.activationError")
                          : leaderboardLeavePending
                            ? t("insights.leaderboard.leavePending")
                            : !insightsSyncAllowedByPolicy
                              ? t("common.managedByOrg")
                              : !effectiveDataRetentionEnabled
                                ? t("settingsPage.privacy.leaderboardRequiresHistory")
                                : t("settingsPage.privacy.leaderboardDescription")
                    }
                  >
                    <Toggle
                      ariaLabel={t("insights.leaderboard.title")}
                      checked={isSignedIn && leaderboardParticipationEnabled}
                      disabled={
                        !isSignedIn ||
                        !leaderboardParticipationReady ||
                        leaderboardPreferencePending ||
                        leaderboardParticipationUpdating ||
                        leaderboardParticipationError === "read" ||
                        (!leaderboardParticipationEnabled &&
                          (!effectiveDataRetentionEnabled ||
                            !insightsSyncAllowedByPolicy ||
                            (!insightsSyncEnabled && !canToggleInsightsSync)))
                      }
                      onChange={(enabled) => void updateLeaderboardParticipation(enabled)}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.usageAnalytics")}
                    description={t("settingsPage.privacy.usageAnalyticsDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.privacy.usageAnalytics")}
                      checked={telemetryEnabled}
                      onChange={setTelemetryEnabled}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.modelListUpdates")}
                    description={t("settingsPage.privacy.modelListUpdatesDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.privacy.modelListUpdates")}
                      checked={modelListUpdates}
                      disabled={!modelListUpdatesLoaded}
                      onChange={(enabled) => void updateModelListUpdates(enabled)}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Audio Retention */}
            <div className="border-t border-default/70 pt-6">
              <SectionHeader
                title={t("settingsPage.privacy.audioRetention")}
                description={t("settingsPage.privacy.audioRetentionDescription")}
              />

              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.audioRetention")}
                    htmlFor={`${settingsId}-audio-retention`}
                    description={t("settingsPage.privacy.audioRetentionDescription")}
                  >
                    <select
                      id={`${settingsId}-audio-retention`}
                      value={enforcedAudioRetentionDays}
                      onChange={(e) => {
                        const days = parseInt(e.target.value, 10);
                        if (audioRetentionCap !== null && days > audioRetentionCap) return;
                        setAudioRetentionDays(days);
                      }}
                      className={RETENTION_SELECT_CLASS}
                    >
                      <option value={0}>{t("settingsPage.privacy.audioRetentionDisabled")}</option>
                      {enforcedAudioRetentionDays > 0 &&
                        !RETENTION_DAY_OPTIONS.includes(enforcedAudioRetentionDays) && (
                          <option value={enforcedAudioRetentionDays}>
                            {t("settingsPage.privacy.retentionDays", {
                              count: enforcedAudioRetentionDays,
                            })}
                          </option>
                        )}
                      {RETENTION_DAY_OPTIONS.map((days) => (
                        <option
                          key={days}
                          value={days}
                          disabled={audioRetentionCap !== null && days > audioRetentionCap}
                        >
                          {t("settingsPage.privacy.retentionDays", { count: days })}
                        </option>
                      ))}
                    </select>
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.audioStorageUsage")}
                    description={
                      audioStorageUsage.fileCount > 0
                        ? t("settingsPage.privacy.audioStorageHistoryFiles", {
                            count: audioStorageUsage.fileCount,
                            size: formatBytes(audioStorageUsage.totalBytes),
                          })
                        : t("settingsPage.privacy.audioStorageHistoryEmpty")
                    }
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs"
                      disabled={audioStorageUsage.fileCount === 0}
                      onClick={handleClearAllAudio}
                    >
                      {t("settingsPage.privacy.clearHistoryAudio")}
                    </Button>
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Data Retention */}
            <div className="border-t border-default/70 pt-6">
              <SettingsPanel>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.dataRetention")}
                    description={
                      historyLockedByPolicy
                        ? t("common.managedByOrg")
                        : t("settingsPage.privacy.dataRetentionDescription")
                    }
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.privacy.dataRetention")}
                      checked={effectiveDataRetentionEnabled}
                      disabled={historyLockedByPolicy}
                      onChange={setDataRetentionEnabled}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.transcriptRetention")}
                    htmlFor={`${settingsId}-transcript-retention`}
                    description={t("settingsPage.privacy.transcriptRetentionDescription")}
                  >
                    <select
                      id={`${settingsId}-transcript-retention`}
                      value={transcriptRetentionDays}
                      disabled={!effectiveDataRetentionEnabled}
                      onChange={(e) => {
                        setTranscriptRetentionDays(parseInt(e.target.value, 10));
                        // A shorter period may remove counters, and Insights would otherwise
                        // open on the kept totals that still count them.
                        clearInsightsCache();
                      }}
                      className={RETENTION_SELECT_CLASS}
                    >
                      <option value={0}>
                        {t("settingsPage.privacy.transcriptRetentionForever")}
                      </option>
                      {RETENTION_DAY_OPTIONS.map((days) => (
                        <option key={days} value={days}>
                          {t("settingsPage.privacy.retentionDays", { count: days })}
                        </option>
                      ))}
                    </select>
                  </SettingsRow>
                </SettingsPanelRow>
                <SettingsPanelRow>
                  <SettingsRow
                    label={t("settingsPage.privacy.saveDiscarded")}
                    description={t("settingsPage.privacy.saveDiscardedDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.privacy.saveDiscarded")}
                      checked={saveDiscardedTranscriptions}
                      disabled={!effectiveDataRetentionEnabled || enforcedAudioRetentionDays === 0}
                      onChange={setSaveDiscardedTranscriptions}
                    />
                  </SettingsRow>
                </SettingsPanelRow>
              </SettingsPanel>
            </div>

            {/* Permissions */}
            <div className="border-t border-default/70 pt-6">
              <SectionHeader
                title={t("settingsPage.permissions.title")}
                description={t("settingsPage.permissions.description")}
              />

              <div className="space-y-3">
                <PermissionCard
                  icon={Mic}
                  title={t("settingsPage.permissions.microphoneTitle")}
                  description={t("settingsPage.permissions.microphoneDescription")}
                  granted={permissionsHook.micPermissionGranted}
                  onRequest={permissionsHook.requestMicPermission}
                  buttonText={t("settingsPage.permissions.grantAccess")}
                />

                {(platform === "darwin" || canManageSystemAudioInApp(systemAudio)) && (
                  <>
                    {platform === "darwin" && (
                      <PermissionCard
                        icon={Shield}
                        title={
                          appControl
                            ? t("settingsPage.permissions.appControlTitle")
                            : t("settingsPage.permissions.accessibilityTitle")
                        }
                        description={t("settingsPage.permissions.accessibilityDescription")}
                        granted={permissionsHook.accessibilityPermissionGranted}
                        onRequest={permissionsHook.requestAccessibilityPermission}
                        buttonText={t("settingsPage.permissions.grantAccess")}
                        hint={
                          appControl
                            ? t("settingsPage.permissions.appControlHint", {
                                grantAccess: t("settingsPage.permissions.grantAccess"),
                              })
                            : undefined
                        }
                      />
                    )}
                    {canManageSystemAudioInApp(systemAudio) && (
                      <PermissionCard
                        icon={Monitor}
                        title={t("settingsPage.permissions.systemAudioTitle")}
                        description={t("settingsPage.permissions.systemAudioDescription")}
                        granted={systemAudio.granted}
                        onRequest={systemAudio.request}
                        buttonText={t("settingsPage.permissions.grantAccess")}
                        badge={t("settingsPage.permissions.optional")}
                      />
                    )}
                  </>
                )}
              </div>

              {!permissionsHook.micPermissionGranted && permissionsHook.micPermissionError && (
                <MicPermissionWarning
                  error={permissionsHook.micPermissionError}
                  onOpenSoundSettings={permissionsHook.openSoundInputSettings}
                  onOpenPrivacySettings={permissionsHook.openMicPrivacySettings}
                />
              )}

              {platform === "linux" &&
                permissionsHook.pasteToolsInfo &&
                needsLinuxPasteToolGuidance(permissionsHook.pasteToolsInfo) && (
                  <PasteToolsInfo
                    pasteToolsInfo={permissionsHook.pasteToolsInfo}
                    isChecking={permissionsHook.isCheckingPasteTools}
                    onCheck={permissionsHook.checkPasteToolsAvailability}
                  />
                )}

              {platform === "darwin" && (
                <div className="mt-5">
                  <p className="text-xs font-medium text-primary mb-3">
                    {t("settingsPage.permissions.troubleshootingTitle")}
                  </p>
                  <SettingsPanel>
                    <SettingsPanelRow>
                      <SettingsRow
                        label={
                          appControl
                            ? t("settingsPage.permissions.appControlTitle")
                            : t("settingsPage.permissions.resetAccessibility.label")
                        }
                        description={
                          appControl
                            ? t("settingsPage.permissions.appControlReview")
                            : t("settingsPage.permissions.resetAccessibility.rowDescription")
                        }
                      >
                        <Button
                          onClick={
                            appControl
                              ? permissionsHook.openAccessibilitySettings
                              : resetAccessibilityPermissions
                          }
                          variant="ghost"
                          size="sm"
                          className="text-primary/70 hover:text-primary"
                        >
                          {appControl
                            ? t("onboarding.permissions.openSystemSettings")
                            : t("settingsPage.permissions.troubleshoot")}
                        </Button>
                      </SettingsRow>
                    </SettingsPanelRow>
                  </SettingsPanel>
                </div>
              )}
            </div>
          </div>
        );

      case "system":
        return (
          <div className="space-y-6">
            {/* Developer Tools */}
            <div className="mt-6 border-t border-default/70 pt-6">
              <DeveloperSection />
            </div>

            {/* Data Management */}
            <div className="border-t border-default/70 pt-6">
              <SectionHeader
                title={t("settingsPage.developer.dataManagementTitle")}
                description={t("settingsPage.developer.dataManagementDescription")}
              />

              <div className="space-y-4">
                <SettingsPanel>
                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.developer.modelCache")}
                      description={
                        <span dir="ltr" className="block break-all">
                          {cachePathHint}
                        </span>
                      }
                    >
                      <div className="flex items-center gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => window.electronAPI?.openWhisperModelsFolder?.()}
                        >
                          <FolderOpen className="me-1.5 h-3.5 w-3.5" />
                          {t("settingsPage.developer.open")}
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          onClick={handleRemoveModels}
                          disabled={isRemovingModels}
                        >
                          {isRemovingModels
                            ? t("settingsPage.developer.removing")
                            : t("settingsPage.developer.clearCache")}
                        </Button>
                      </div>
                    </SettingsRow>
                  </SettingsPanelRow>
                  {retiredLocalModels.length > 0 && (
                    <SettingsPanelRow>
                      <SettingsRow
                        label={t("settingsPage.developer.retiredModels.label")}
                        description={t("settingsPage.developer.retiredModels.description", {
                          models: retiredLocalModels.map(({ name }) => name).join(", "),
                        })}
                      >
                        <Button variant="destructive" size="sm" onClick={handleRemoveRetiredModels}>
                          {t("settingsPage.developer.retiredModels.remove")}
                        </Button>
                      </SettingsRow>
                    </SettingsPanelRow>
                  )}
                </SettingsPanel>

                <SettingsPanel>
                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.developer.resetAppData")}
                      description={t("settingsPage.developer.resetAppDataDescription")}
                    >
                      <Button
                        onClick={() => {
                          showConfirmDialog({
                            title: t("settingsPage.developer.resetAll.title"),
                            description: t("settingsPage.developer.resetAll.description"),
                            onConfirm: async () => {
                              resetChatForAccountChange();
                              try {
                                try {
                                  await signOut();
                                } catch {}
                                const cleanup = await window.electronAPI?.cleanupApp();
                                if (cleanup && !cleanup.success) {
                                  showAlertDialog({
                                    title: t("settingsPage.developer.resetAll.failedTitle"),
                                    description: t(
                                      "settingsPage.developer.resetAll.failedDescription"
                                    ),
                                  });
                                } else {
                                  showAlertDialog({
                                    title: t("settingsPage.developer.resetAll.successTitle"),
                                    description: t(
                                      "settingsPage.developer.resetAll.successDescription"
                                    ),
                                  });
                                }
                                // cleanup-app closes the database before removing files; relaunch reopens it.
                                setTimeout(() => window.electronAPI?.relaunchApp(), 1000);
                              } catch {
                                showAlertDialog({
                                  title: t("settingsPage.developer.resetAll.failedTitle"),
                                  description: t(
                                    "settingsPage.developer.resetAll.failedDescription"
                                  ),
                                });
                              }
                            },
                            variant: "destructive",
                            confirmText: t("settingsPage.developer.resetAll.confirmText"),
                          });
                        }}
                        variant="outline"
                        size="sm"
                        className="text-red border-red-solid/30 hover:bg-red-solid/10 dark:hover:bg-red-solid/10 hover:border-red-solid"
                      >
                        {t("common.reset")}
                      </Button>
                    </SettingsRow>
                  </SettingsPanelRow>
                </SettingsPanel>
              </div>
            </div>
          </div>
        );

      default:
        return null;
    }
  };

  return (
    <>
      {insightsOptInDialog}

      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={(open) => !open && hideConfirmDialog()}
        title={confirmDialog.title}
        description={confirmDialog.description}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
      />

      <ConfirmDialog
        open={isDeleteAccountDialogOpen}
        onOpenChange={(open) => {
          setIsDeleteAccountDialogOpen(open);
          if (!open) setEraseDeviceData(false);
        }}
        title={t("settingsPage.account.deleteAccount.title")}
        description={t("settingsPage.account.deleteAccount.description")}
        onConfirm={() => void confirmDeleteAccount()}
        variant="destructive"
        confirmText={t("settingsPage.account.deleteAccount.confirmText")}
        confirmDisabled={isDeletingAccount}
      >
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-default p-3">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 rounded border-default accent-red-solid"
            checked={eraseDeviceData}
            onChange={(event) => setEraseDeviceData(event.target.checked)}
          />
          <span className="space-y-1">
            <span className="block text-sm font-medium">
              {t("settingsPage.account.deleteAccount.eraseDeviceLabel")}
            </span>
            <span className="block text-xs text-secondary">
              {t("settingsPage.account.deleteAccount.eraseDeviceDescription")}
            </span>
            {eraseDeviceData && (
              <span className="block text-xs font-medium text-red">
                {t("settingsPage.account.deleteAccount.eraseDeviceWarning")}
              </span>
            )}
          </span>
        </label>
      </ConfirmDialog>

      <AlertDialog
        open={alertDialog.open}
        onOpenChange={(open) => !open && hideAlertDialog()}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={() => {}}
      />

      {/* Mounted on first visit and kept alive so model-download progress and IPC listeners survive section switches. */}
      <KeepAlive active={activeSection === "speechToText"}>
        <SpeechToTextTabs
          navigation={navigation}
          dictation={
            <DictationPanel
              accountId={isSignedIn && !isOfflineAccount ? user?.id : undefined}
              isSignedIn={isSignedIn ?? false}
            />
          }
          noteRecording={speechPanels.noteRecording}
          upload={speechPanels.upload}
        />
      </KeepAlive>
      <HotkeysSection
        active={activeSection === "hotkeys"}
        linuxPttAvailable={linuxPttAvailable}
        showAlertDialog={showAlertDialog}
        onOpenTransforms={() => {
          const { openVocabulary, setSettingsOpen } = navigation.getState();
          openVocabulary?.("transforms");
          setSettingsOpen(false);
        }}
      />
      <LlmsKeepAlive navigation={navigation} />
      <SystemUpdates
        active={activeSection === "system"}
        showAlertDialog={showAlertDialog}
        showConfirmDialog={showConfirmDialog}
      />
      {renderSectionContent()}
    </>
  );
}
