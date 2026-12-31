import React, { Suspense, useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "zustand";
import type { SettingsNavigationStore } from "../stores/settingsNavigationStore";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "./ui/BidiInterpolatedText";
import { Download, RefreshCw, Loader2, AlertTriangle } from "./icons";
import UpgradePrompt from "./UpgradePrompt";
import PostMigrationOnboarding from "./PostMigrationOnboarding";
import { RequiredModelsBanner } from "./RequiredModelsBanner";
import { ConfirmDialog, AlertDialog } from "./ui/dialog";
import { useDialogs } from "../hooks/useDialogs";
import { useSignOut } from "../hooks/useSignOut";
import { useHotkey } from "../hooks/useHotkey";
import { useToast } from "./ui/useToast";
import { useHasOpenDialog } from "./ui/useDismissGuard";
import { useUpdater } from "../hooks/useUpdater";
import { updatePolicyMessageKey } from "../utils/updatePolicyMessage";
import { SKIPPED_UPDATE_VERSION_KEY, canSkipUpdate, isUpdateSkipped } from "../utils/skippedUpdate";
import { recordingRecorderName } from "../utils/noteRecorder";
import { useAuth } from "../hooks/useAuth";
import { useJoinableWorkspaces } from "../hooks/useJoinableWorkspaces";
import { workEmailDomain } from "../utils/personalEmailDomains";
import { useUsage } from "../hooks/useUsage";
import { decideUpsell } from "../lib/upsell";
import { useCollapsibleSidebar } from "../hooks/useCollapsibleSidebar";
import {
  useTranscriptions,
  useShowDiscarded,
  initializeTranscriptions,
  removeTranscription as removeFromStore,
  updateTranscription as updateInStore,
  clearTranscriptions as clearStore,
} from "../stores/transcriptionStore";
import { clearInsightsCache } from "../lib/insightsCache";
import {
  getEffectiveCleanupModel,
  getSettings,
  isCloudCleanupMode,
  useSettingsStore,
} from "../stores/settingsStore";
import {
  startNewChat,
  subscribeChatAccountScope,
  subscribeChatPolicy,
} from "../stores/chatTurnStore";
import { useChatNeedsAttention } from "./chat/useChatNeedsAttention";
import { usePolicyStore } from "../stores/policyStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { startWorkspaceScopeBridge } from "../stores/workspaceScopeBridge";
import { useEnsureDefaultWorkspace } from "../hooks/useWorkspace";
import type { EnterpriseAudioTestLink } from "../types/enterpriseAudio";
import { useMeetingAutoTranscriptionCheck } from "../hooks/usePolicy";
import {
  getDictionaryHintWords,
  getEffectiveDictionaryWords,
  getKeytermDictionaryWords,
  limitBatchKeyterms,
} from "../utils/snippets";
import { sarvamTranscriptLanguage } from "../utils/sarvam";
import { resolveEffectiveGeminiMode } from "../utils/gemini";
import { refreshFourierOffer, savedAudioFourierAccount } from "../helpers/fourierPilotSelection";
import { providerCleanupStandsIn } from "../helpers/dictationRouting";
import {
  applyAppRuleOverrides,
  findAppRuleById,
  hasEnabledAppRules,
  resolveDictationToneStyle,
} from "../config/toneStyle";
import { handleMeetingRecordingRequest } from "../helpers/meetingRecordingRequest";
import { useMeetingNoteSession } from "../hooks/useMeetingNoteSession";
import {
  isAgentAllowed,
  isAudioFeatureAllowed,
  isControlPanelViewAllowed,
  isPolicyActionAllowed,
  isTranscriptionContextAllowed,
  isUpdateRequiredByOrg,
  transcriptionChoiceRefusal,
} from "../stores/policyRules";
import {
  allowsPersonalDictationCleanup,
  canUseAssemblyAiRewrite,
  canUseGeminiSmartCleanup,
  getManagedTranscriptionResolution,
} from "../services/managedTranscription";
import {
  cancelPreparedTranscription,
  getActiveRecordingSessionId,
  prepareTranscription,
  useIsMeetingMode,
  useIsNarrowWindow,
  useMeetingRecordingStore,
} from "../stores/meetingRecordingStore";
import { extractAttendeeKeytermNames } from "../utils/noteAttendees";
import {
  captureInferenceOwner,
  DICTATION_INFERENCE_SCOPES,
  getManagedScopeResolution,
} from "../stores/enterpriseIdentityStore";
import ControlPanelSidebar from "./ControlPanelSidebar";
import SidebarUpdateButton from "./SidebarUpdateButton";
import ControlPanelTopBar from "./ControlPanelTopBar";
import {
  useControlPanelNavItems,
  type ControlPanelView,
  type VocabularyView,
} from "./controlPanelNav";
import {
  DEFAULT_INTEGRATIONS_SECTION,
  type IntegrationsSection,
} from "./integrations/integrationsSections";
import {
  navigateAndLoadMeetingNote,
  navigateMeetingNotification,
} from "./meetingNotificationNavigation";
import MeetingRecordingMount from "./MeetingRecordingMount";
import MeetingRecordingPill from "./notes/MeetingRecordingPill";
import NewNoteMenu from "./notes/NewNoteMenu";
import ProfileMenu from "./ProfileMenu";

import { getCachedPlatform } from "../utils/platform";
import { isAccessibilitySkipped } from "../utils/permissions";
import { usesAppControlPicker } from "../utils/macAppControl";
import { startRecordingForNote, useCreateNote } from "../hooks/useCreateNote";
import { useSignInCloudNudge } from "../hooks/useSignInCloudNudge";
import {
  setActiveNoteId,
  setActiveFolderId,
  navigateToContainer,
  ensureNoteLoaded,
  getActiveNoteIdValue,
  getNoteFromStore,
  useActiveNoteId,
  initializeNotes,
  registerOpenNoteHandler,
  subscribeMeetingNotificationFolders,
} from "../stores/noteStore";
import {
  registerDetachedSaveFailureHandler,
  retryFailedNoteCopies,
} from "../lib/unsavedNoteWrites";
import { fetchProviders as fetchStreamingProviders } from "../stores/streamingProvidersStore";
import {
  executeTranslationChain,
  hasTextContent,
  shouldRunTranslateStep,
} from "../helpers/translationChain";
import {
  applyChineseScript,
  applyChineseScriptAfterCleanup,
  getCleanupLanguageContext,
  resolveChineseScriptTarget,
} from "../utils/chineseScript";
import {
  applyEnglishSpelling,
  resolveDetectedEnglishOutputLanguage,
  resolveEnglishVariantTarget,
} from "../utils/englishSpelling";
import { getAgentName } from "../utils/agentName";
import HistoryView from "./HistoryView";
import BackgroundActionToastListener from "./notes/BackgroundActionToastListener";
import AssistantNoteUndoListener from "./notes/AssistantNoteUndoListener";
import { assertValidCleanupOutput } from "../utils/cleanupOutput";
import { providerErrorActions, providerErrorToastProps } from "../utils/describeProviderError";
import SpaceSyncToastListener from "./notes/SpaceSyncToastListener";
import SharedDictionaryArrivalToastListener from "./SharedDictionaryArrivalToastListener";
import { syncService } from "../services/SyncService.js";
import logger from "../utils/logger";
import AcceptInvitationModal from "./AcceptInvitationModal";
import JoinYourTeamModal from "./JoinYourTeamModal";
import { GpuAccelerationBanner } from "./GpuAccelerationBanner";
import { useModalGate } from "../stores/modalGateStore";
import { useInvitationNotesEntry } from "../hooks/useInvitationNotesEntry";
import {
  consumePendingInvitationToken,
  clearPendingInvitationToken,
} from "../utils/pendingInvitationToken";
import type { SkillChatRequest, SkillChatStart, SkillOpenRequest } from "../types/skills";
import type { SourceNote } from "./chat/useSourceNote";
import type { MeetingStartSource } from "../types/electron";
import { useFinishSetup } from "../hooks/useFinishSetup";
import FinishSetupCoachBar from "./finishSetup/FinishSetupCoachBar";
import type { FinishSetupStepId } from "./finishSetup/finishSetupState";

const platform = getCachedPlatform();

const SIDEBAR_WIDTH_PX = 192;

const ReferralModal = React.lazy(() => import("./ReferralModal"));
const PersonalNotesView = React.lazy(() => import("./notes/PersonalNotesView"));
const InsightsView = React.lazy(() => import("./InsightsView"));
const DictionaryView = React.lazy(() => import("./DictionaryView"));
const SnippetsView = React.lazy(() => import("./SnippetsView"));
const TransformsView = React.lazy(() => import("./TransformsView"));
const ToneStyleSection = React.lazy(() => import("./settings/ToneStyleSection"));
const UploadAudioView = React.lazy(() => import("./notes/UploadAudioView"));
const IntegrationsView = React.lazy(() => import("./IntegrationsView"));
const FinishSetupView = React.lazy(() => import("./finishSetup/FinishSetupView"));
const ChatView = React.lazy(() => import("./chat/ChatView"));
const CommandSearch = React.lazy(() => import("./CommandSearch"));

export default function ControlPanel({
  settingsNavigation,
}: {
  settingsNavigation: SettingsNavigationStore;
}) {
  const { t } = useTranslation();
  useEffect(subscribeMeetingNotificationFolders, []);
  const history = useTranscriptions();
  const [isLoading, setIsLoading] = useState(true);
  const openSettings = useStore(settingsNavigation, (state) => state.openSettings);
  const [showUpgradePrompt, setShowUpgradePrompt] = useState(false);
  const [showPostMigration, setShowPostMigration] = useState(false);
  const [postMigrationChecked, setPostMigrationChecked] = useState(platform !== "darwin");
  useModalGate("postMigrationPending", !postMigrationChecked);
  const [limitData, setLimitData] = useState<{ wordsUsed: number; limit: number } | null>(null);
  const hasShownUpgradePrompt = useRef(false);
  const [aiCTADismissed, setAiCTADismissed] = useState(
    () => localStorage.getItem("aiCTADismissed") === "true"
  );
  const [showReferrals, setShowReferrals] = useState(false);
  const [invitationToken, setInvitationToken] = useState<string | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const showDiscarded = useShowDiscarded();
  const [activeView, setActiveView] = useState<ControlPanelView>("home");
  const mainScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
  }, [activeView]);
  // The chat keeps its turns running behind other views; one that waits on the user marks Chat.
  const chatNeedsAttention = useChatNeedsAttention();
  useModalGate("invitation", invitationToken !== null);
  // Accepting an invitation or joining a workspace routes to Notes, which may open its structure
  // intro. Notes is lazy, so it can mount late; this holds the gate until it has taken over.
  const [notesHandOff, setNotesHandOff] = useState(false);
  const finishNotesHandOff = useCallback(() => setNotesHandOff(false), []);
  useModalGate("notesHandOff", notesHandOff && activeView === "personal-notes");
  const [invitationNotesEntry, setInvitationNotesEntry] = useInvitationNotesEntry(
    activeView === "personal-notes"
  );
  const [integrationsSection, setIntegrationsSection] = useState<IntegrationsSection>(
    DEFAULT_INTEGRATIONS_SECTION
  );
  const openCalendarIntegrations = useCallback(() => {
    setIntegrationsSection("calendars");
    setActiveView("integrations");
  }, []);
  const { toast } = useToast();
  const { isSignedIn, isOfflineAccount, isLoaded: authLoaded, user } = useAuth();
  const finishSetupAccountScope = user?.id ?? "guest";
  const hasOpenDialog = useHasOpenDialog();
  const finishSetup = useFinishSetup({ pauseAutoRetire: activeView === "finish-setup" });
  const {
    setGuidedStepId,
    markOpened: markFinishSetupOpened,
    retirePermanently: retireFinishSetup,
    reopenGuide: reopenFinishSetup,
    getNextPending: getNextFinishSetupPending,
  } = finishSetup;
  const [finishSetupFocusStep, setFinishSetupFocusStep] = useState<FinishSetupStepId | null>(null);
  const [mutedGuidedStepId, setMutedGuidedStepId] = useState<FinishSetupStepId | null>(null);
  const clearFinishSetupFocusStep = useCallback(() => setFinishSetupFocusStep(null), []);

  const accountScopeRef = useRef(finishSetupAccountScope);
  accountScopeRef.current = finishSetupAccountScope;
  const reopenFinishSetupRef = useRef(reopenFinishSetup);
  reopenFinishSetupRef.current = reopenFinishSetup;

  useEffect(() => {
    setMutedGuidedStepId(null);
  }, [finishSetupAccountScope]);

  useEffect(() => {
    if (finishSetup.isRetired && activeView === "finish-setup") {
      setActiveView("home");
    }
  }, [finishSetup.isRetired, activeView]);

  useEffect(() => {
    if (activeView === "finish-setup" && !finishSetup.isRetired && !finishSetup.hasOpened) {
      markFinishSetupOpened();
    }
  }, [activeView, finishSetup.isRetired, finishSetup.hasOpened, markFinishSetupOpened]);

  const handleSelectControlPanelView = useCallback(
    (nextView: ControlPanelView) => {
      if (nextView === "finish-setup") {
        setGuidedStepId(null);
        setMutedGuidedStepId(null);
      }
      setActiveView(nextView);
    },
    [setGuidedStepId]
  );

  const handleNavigateGuidedStep = useCallback(
    (
      stepId: FinishSetupStepId,
      targetView: Exclude<ControlPanelView, "finish-setup">,
      section?: IntegrationsSection
    ) => {
      setMutedGuidedStepId(null);
      setGuidedStepId(stepId);
      if (targetView === "integrations" && section) {
        setIntegrationsSection(section);
      }
      setActiveView(targetView);
    },
    [setGuidedStepId]
  );

  const handleReturnToFinishSetup = useCallback(() => {
    if (finishSetup.guidedStepId) {
      setFinishSetupFocusStep(finishSetup.guidedStepId);
    }
    setGuidedStepId(null);
    setMutedGuidedStepId(null);
    setActiveView("finish-setup");
  }, [finishSetup.guidedStepId, setGuidedStepId]);

  const advanceAfterGuidedStep = useCallback(
    (completedStepId: FinishSetupStepId | null) => {
      setGuidedStepId(null);
      setMutedGuidedStepId(null);
      const next = completedStepId ? getNextFinishSetupPending(completedStepId) : null;
      if (next && !finishSetup.isRetired) {
        setFinishSetupFocusStep(next);
        setActiveView("finish-setup");
      } else {
        if (finishSetup.allResolved) {
          retireFinishSetup();
        }
        setActiveView("home");
      }
    },
    [
      setGuidedStepId,
      getNextFinishSetupPending,
      finishSetup.isRetired,
      finishSetup.allResolved,
      retireFinishSetup,
    ]
  );
  const advanceAfterGuidedStepRef = useRef(advanceAfterGuidedStep);
  advanceAfterGuidedStepRef.current = advanceAfterGuidedStep;

  const handleNextStepFromCoach = useCallback(() => {
    advanceAfterGuidedStep(finishSetup.guidedStepId);
  }, [advanceAfterGuidedStep, finishSetup.guidedStepId]);

  const handleHideCoachTip = useCallback(() => {
    const current = finishSetup.guidedStepId;
    if (current && finishSetup.statuses[current] !== "done") {
      setMutedGuidedStepId(current);
    }
    setGuidedStepId(null);
  }, [finishSetup.guidedStepId, finishSetup.statuses, setGuidedStepId]);

  const handleDismissFinishSetup = useCallback(
    (options?: { undoable?: boolean }) => {
      const dismissedScope = accountScopeRef.current;
      setMutedGuidedStepId(null);
      retireFinishSetup();
      setActiveView("home");
      if (options?.undoable) {
        toast({
          title: t("finishSetup.dismissedToastTitle"),
          description: t("finishSetup.dismissedToastDescription"),
          duration: 6000,
          actions: [
            {
              label: t("finishSetup.undo"),
              onClick: () => {
                if (accountScopeRef.current !== dismissedScope) return;
                reopenFinishSetupRef.current();
                setActiveView("finish-setup");
              },
            },
          ],
        });
      }
    },
    [retireFinishSetup, t, toast]
  );

  const finishSetupSidebarProp = useMemo(
    () =>
      finishSetup.isRetired || finishSetup.totalCount === 0
        ? undefined
        : {
            resolvedCount: finishSetup.resolvedCount,
            totalCount: finishSetup.totalCount,
            hasOpened: finishSetup.hasOpened,
          },
    [
      finishSetup.isRetired,
      finishSetup.resolvedCount,
      finishSetup.totalCount,
      finishSetup.hasOpened,
    ]
  );
  const navItems = useControlPanelNavItems();
  const {
    collapsed: sidebarCollapsed,
    peek: sidebarPeek,
    toggle: toggleSidebar,
    showPeek: showSidebarPeek,
    hidePeek: hideSidebarPeek,
    leaveToggle: leaveSidebarToggle,
  } = useCollapsibleSidebar();
  const isMeetingMode = useIsMeetingMode();
  const isNarrowWindow = useIsNarrowWindow();
  const activeNoteId = useActiveNoteId();
  const isSidePanelLayout =
    isMeetingMode || (isNarrowWindow && activeView === "personal-notes" && activeNoteId != null);

  // Scope the floating Finish Setup coach bar strictly to the guided step's target view/tab.
  const guidedStepSpec = useMemo(
    () =>
      finishSetup.guidedStepId
        ? (finishSetup.visibleSteps.find((step) => step.id === finishSetup.guidedStepId) ?? null)
        : null,
    [finishSetup.guidedStepId, finishSetup.visibleSteps]
  );
  const guidedStepOnTargetScreen =
    Boolean(guidedStepSpec) &&
    !isSidePanelLayout &&
    activeView === guidedStepSpec?.targetView &&
    (!guidedStepSpec?.integrationsSection ||
      integrationsSection === guidedStepSpec.integrationsSection);
  const showFinishSetupCoachBar =
    Boolean(finishSetup.guidedStepId) &&
    !finishSetup.isRetired &&
    guidedStepOnTargetScreen &&
    !hasOpenDialog;

  useEffect(() => {
    if (finishSetup.guidedStepId && (!guidedStepOnTargetScreen || finishSetup.isRetired)) {
      setGuidedStepId(null);
    }
  }, [finishSetup.guidedStepId, finishSetup.isRetired, guidedStepOnTargetScreen, setGuidedStepId]);

  // If the user hid the floating tip, still confirm completion with a toast once they finish the step on that screen.
  const mutedStepSpec = useMemo(
    () =>
      mutedGuidedStepId
        ? (finishSetup.visibleSteps.find((step) => step.id === mutedGuidedStepId) ?? null)
        : null,
    [mutedGuidedStepId, finishSetup.visibleSteps]
  );
  const mutedStepOnTargetScreen =
    Boolean(mutedStepSpec) &&
    !isSidePanelLayout &&
    activeView === mutedStepSpec?.targetView &&
    (!mutedStepSpec?.integrationsSection ||
      integrationsSection === mutedStepSpec.integrationsSection);

  useEffect(() => {
    if (!mutedGuidedStepId) return;
    if (finishSetup.isRetired || !mutedStepOnTargetScreen) {
      setMutedGuidedStepId(null);
      return;
    }
    if (finishSetup.statuses[mutedGuidedStepId] === "done") {
      const completedId = mutedGuidedStepId;
      const completedScope = accountScopeRef.current;
      const hasNext = getNextFinishSetupPending(completedId) !== null;
      setMutedGuidedStepId(null);
      toast({
        title: t(`finishSetup.coach.${completedId}.done`),
        variant: "success",
        duration: 6000,
        actions: [
          {
            label: hasNext ? t("finishSetup.coach.nextStep") : t("finishSetup.coach.allDone"),
            onClick: () => {
              if (accountScopeRef.current !== completedScope) return;
              advanceAfterGuidedStepRef.current(completedId);
            },
          },
        ],
      });
    }
  }, [
    mutedGuidedStepId,
    mutedStepOnTargetScreen,
    finishSetup.isRetired,
    finishSetup.statuses,
    getNextFinishSetupPending,
    t,
    toast,
  ]);
  const recordingNoteId = useMeetingRecordingStore((s) => s.recordingNoteId);
  const recordingFolderId = useMeetingRecordingStore((s) => s.recordingFolderId);
  const [meetingRecordingRequest, setMeetingRecordingRequest] = useState<{
    noteId: number;
    folderId: number | null;
    event: any;
    startSource?: MeetingStartSource;
    trigger?: string;
    noteSessionId?: string;
  } | null>(null);
  // Try now and Create with assistant open a chat; Open skill on a chat's card opens the skill.
  const [skillChatRequest, setSkillChatRequest] = useState<SkillChatRequest | null>(null);
  const [openSkillRequest, setOpenSkillRequest] = useState<SkillOpenRequest | null>(null);
  const [skippedUpdateVersion, setSkippedUpdateVersion] = useState(() =>
    localStorage.getItem(SKIPPED_UPDATE_VERSION_KEY)
  );
  const updateReadyToastShown = useRef(false);
  const { hotkey } = useHotkey();
  const useCleanupModel = useSettingsStore((settings) => settings.useCleanupModel);
  const canAutoStartMeeting = useMeetingAutoTranscriptionCheck({
    isLoaded: authLoaded,
    isSignedIn,
  });
  // Derived values only, so a workspace list refresh doesn't re-render the whole panel.
  const { workspacesLoaded, workspacesReady, activeWorkspaceId, suppressDomainAutoPrompt } =
    useWorkspaceStore(
      useShallow((state) => ({
        workspacesLoaded: state.loaded,
        // Wait for a post-validation refresh if we only have an offline-cached error snapshot.
        workspacesReady: state.loaded && !(state.error && state.loading),
        activeWorkspaceId: state.activeWorkspaceId,
        // Already in a team (or membership unknown): domain matches wait for the switcher entry.
        suppressDomainAutoPrompt:
          state.error || state.workspaces.some((workspace) => !workspace.is_account_default),
      }))
    );
  const memberWorkspaceIds = useWorkspaceStore(
    useShallow((state) => state.workspaces.map((workspace) => workspace.id))
  );
  const [manualJoinOpen, setManualJoinOpen] = useState(false);
  // Suppressed until auth is validated, email is verified, and no deep-linked invitation is open.
  const {
    joinable,
    allJoinable,
    actionableCount: actionableJoinableCount,
    pending: joinablePending,
    dismiss: dismissJoinable,
    closePrompt: closeJoinPrompt,
    markRequested,
    removeEntry: removeJoinableEntry,
    reload: reloadJoinable,
  } = useJoinableWorkspaces(
    user?.id ?? null,
    isSignedIn && !isOfflineAccount && !invitationToken && user?.emailVerified !== false,
    {
      suppressDomainAutoPrompt,
      workspacesReady,
      memberWorkspaceIds,
    }
  );
  // The dialog closes without a dismissal when its list empties (an invitation link opened,
  // the account changed, the last entry was joined), so the manual flag must follow, or the
  // dialog would reopen on its own once the list comes back.
  const hasJoinable = allJoinable.length > 0;
  useEffect(() => {
    if (!hasJoinable) setManualJoinOpen(false);
  }, [hasJoinable]);
  useEffect(() => {
    setManualJoinOpen(false);
  }, [isSignedIn, user?.id]);
  useModalGate("joinYourTeamPending", joinablePending);
  const usage = useUsage();
  const upsell = decideUpsell({
    authLoaded,
    isSignedIn,
    hasPaidAccess: usage?.hasPaidAccess ?? null,
    isPastDue: usage?.isPastDue ?? false,
  });

  const {
    status: updateStatus,
    info: updateInfo,
    downloadProgress,
    isDownloading,
    isInstalling,
    downloadUpdate,
    installUpdate,
  } = useUpdater();
  const sidebarUpdate = {
    updateAvailable: updateStatus.updateAvailable,
    updateDownloaded: updateStatus.updateDownloaded,
    isDownloading,
    isInstalling,
    version: updateInfo?.version,
  };
  const updateSkippable = canSkipUpdate(sidebarUpdate);
  const updateSkipped = isUpdateSkipped(sidebarUpdate, skippedUpdateVersion);

  const openTranscriptionSettings = useCallback(
    () => openSettings("transcription"),
    [openSettings]
  );
  useSignInCloudNudge(isSignedIn, openTranscriptionSettings);
  const [audioTestLink, setAudioTestLink] = useState<EnterpriseAudioTestLink | null>(null);
  useEffect(() => {
    const claim = (): void => {
      void window.electronAPI?.claimEnterpriseAudioTest?.().then((link) => {
        if (link) setAudioTestLink(link);
      });
    };
    claim();
    return window.electronAPI?.onEnterpriseAudioTestRequested?.(claim);
  }, []);
  // Settings consumes a link for the active workspace; any other one is dropped here.
  useEffect(() => {
    if (!audioTestLink || !authLoaded || (isSignedIn && !workspacesLoaded)) return;
    setAudioTestLink(null);
    if (isSignedIn && audioTestLink.workspaceId === activeWorkspaceId) {
      openTranscriptionSettings();
      return;
    }
    void window.electronAPI?.getPendingEnterpriseAudioTest?.(true);
    toast({ description: t("enterprise.audio.testLinkOtherWorkspace") });
  }, [
    audioTestLink,
    authLoaded,
    isSignedIn,
    workspacesLoaded,
    activeWorkspaceId,
    openTranscriptionSettings,
    toast,
    t,
  ]);

  const agentAllowedByPolicy = usePolicyStore(isAgentAllowed);
  useEffect(subscribeChatPolicy, []);
  useEffect(subscribeChatAccountScope, []);
  // Main resolves where new private notes go from the workspace this window has active.
  useEffect(startWorkspaceScopeBridge, []);
  useEnsureDefaultWorkspace();
  const { createNote } = useCreateNote(canAutoStartMeeting);
  // The note is created before the view switches so Notes mounts with it already open.
  const handleNewNote = useCallback(async () => {
    await createNote();
    setActiveView("personal-notes");
  }, [createNote]);
  const showDictionary = useCallback(() => {
    settingsNavigation.getState().setSettingsOpen(false);
    setShowSearch(false);
    setShowReferrals(false);
    setActiveView("dictionary");
  }, [settingsNavigation]);
  const policyActionsAllowed = usePolicyStore((state) => isPolicyActionAllowed(state));
  useEffect(() => {
    if (!isControlPanelViewAllowed(activeView, agentAllowedByPolicy, policyActionsAllowed)) {
      setActiveView("home");
    }
  }, [activeView, agentAllowedByPolicy, policyActionsAllowed]);
  const updateRequiredByOrg = usePolicyStore(isUpdateRequiredByOrg);
  const policyMinAppVersion = usePolicyStore((s) => s.policy?.minAppVersion ?? null);

  const {
    confirmDialog,
    alertDialog,
    showConfirmDialog,
    showAlertDialog,
    hideConfirmDialog,
    hideAlertDialog,
  } = useDialogs();
  const { requestSignOut } = useSignOut({ showConfirmDialog, showAlertDialog });

  const loadTranscriptions = useCallback(
    async (includeDiscarded?: boolean) => {
      try {
        setIsLoading(true);
        await initializeTranscriptions(undefined, includeDiscarded);
      } catch {
        showAlertDialog({
          title: t("controlPanel.history.couldNotLoadTitle"),
          description: t("controlPanel.history.couldNotLoadDescription"),
        });
      } finally {
        setIsLoading(false);
      }
    },
    [showAlertDialog, t]
  );

  useEffect(() => {
    loadTranscriptions();
  }, [loadTranscriptions]);

  useEffect(() => {
    if (platform !== "darwin") return;
    const check = window.electronAPI?.getPostMigrationState?.();
    if (!check) {
      setPostMigrationChecked(true);
      return;
    }
    check
      .then((state) => {
        if (state?.justMigrated) setShowPostMigration(true);
      })
      .finally(() => setPostMigrationChecked(true));
  }, []);

  const dismissPostMigrationPermanently = useCallback(async () => {
    await window.electronAPI?.markBundleMigrated?.();
    setShowPostMigration(false);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = platform === "darwin" ? e.metaKey : e.ctrlKey;
      if (mod && e.key === "k") {
        e.preventDefault();
        setShowSearch(true);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const updateReadyToInstall =
    updateStatus.updateDownloaded && (platform !== "darwin" || updateStatus.stagedUpdate === true);

  useEffect(() => {
    if (updateReadyToInstall && !isDownloading) {
      if (!updateReadyToastShown.current) {
        updateReadyToastShown.current = true;
        toast({
          title: t("controlPanel.update.readyTitle"),
          description: t("controlPanel.update.readyDescription"),
          variant: "success",
        });
      }
    } else {
      updateReadyToastShown.current = false;
    }
  }, [updateReadyToInstall, isDownloading, toast, t]);

  useEffect(() => {
    const dispose = window.electronAPI?.onLimitReached?.(
      (data: { wordsUsed: number; limit: number }) => {
        if (!hasShownUpgradePrompt.current) {
          hasShownUpgradePrompt.current = true;
          setLimitData(data);
          setShowUpgradePrompt(true);
        } else {
          toast({
            title: t("controlPanel.limit.weeklyTitle"),
            description: t("controlPanel.limit.weeklyDescription"),
            duration: 5000,
          });
        }
      }
    );

    return () => {
      dispose?.();
    };
  }, [toast, t]);

  useEffect(() => {
    if (!usage?.isPastDue) return;
    if (sessionStorage.getItem("pastDueNotified")) return;
    sessionStorage.setItem("pastDueNotified", "true");
    toast({
      title: t("controlPanel.billing.pastDueTitle"),
      description: t("controlPanel.billing.pastDueDescription"),
      variant: "destructive",
      duration: 8000,
    });
  }, [usage?.isPastDue, toast, t]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onWorkspaceInvitationToken?.((token) => {
      setInvitationToken(token);
      // Consume the main-process stash so a handled push isn't re-pulled on a
      // later remount.
      void window.electronAPI?.getPendingInvitationToken?.();
    });
    window.electronAPI?.getPendingInvitationToken?.().then((token) => {
      if (token) setInvitationToken(token);
    });
    return () => unsubscribe?.();
  }, []);

  useEffect(() => {
    // Also when signed out (the modal's "Sign in to accept" handles auth);
    // isSignedIn stays in the deps so a stored token resurfaces after sign-in.
    if (!authLoaded) return;
    const pending = consumePendingInvitationToken();
    if (pending) {
      setInvitationToken(pending);
      clearPendingInvitationToken();
    }
  }, [authLoaded, isSignedIn]);

  // A ref, not a per-run flag: StrictMode's remount must not cancel the first drain.
  const meetingNavigationMounted = useRef(false);
  const closeOverlays = useCallback(() => {
    settingsNavigation.getState().setSettingsOpen(false);
    setShowSearch(false);
    setShowReferrals(false);
  }, [settingsNavigation]);
  const meetingNoteSession = useMeetingNoteSession(activeView, activeNoteId);
  const recordingIdentityRef = useRef({ user, t });
  recordingIdentityRef.current = { user, t };
  useEffect(() => {
    meetingNavigationMounted.current = true;
    const isCurrent = () => meetingNavigationMounted.current;
    const drain = async () => {
      const data = await window.electronAPI?.getPendingMeetingNoteNavigation?.();
      if (!data) return;
      if (data.navigationId) {
        if (!isCurrent() || data.spaceId == null) {
          await window.electronAPI.confirmMeetingNoteNavigation(data.navigationId, "cancel");
          return;
        }
        closeOverlays();
        setActiveView("personal-notes");
        await navigateMeetingNotification(
          { ...data, navigationId: data.navigationId, spaceId: data.spaceId },
          isCurrent,
          () => import("./notes/PersonalNotesView"),
          (note) => {
            const { user: recordingUser, t: translate } = recordingIdentityRef.current;
            if (data.noteSessionId)
              meetingNoteSession.current = { id: data.noteSessionId, noteId: note.id };
            void handleMeetingRecordingRequest({
              args: {
                noteId: note.id,
                noteTitle: note.title,
                folderId: note.folder_id,
                autoEndEligible: true,
              },
              canAutoStart: canAutoStartMeeting,
              startRecording: (args) =>
                startRecordingForNote(
                  note,
                  recordingRecorderName(note, recordingUser, translate),
                  "prompt",
                  args.canAutoStart,
                  data.noteSessionId
                ),
              restoreFromMeetingMode: () => window.electronAPI?.restoreFromMeetingMode?.(),
              onSuppressed: () =>
                data.noteSessionId
                  ? window.electronAPI?.meetingNoteOpenedWithoutRecording?.(data.noteSessionId)
                  : undefined,
              onHandled: () => {},
            }).catch((error) =>
              logger.warn(
                "Failed to start notification recording",
                { error: String(error) },
                "meeting"
              )
            );
          }
        );
        return;
      }
      if (!isCurrent()) {
        // Main already gave this navigation away, so nothing else can end its session.
        if (data.noteSessionId) void window.electronAPI?.meetingNoteClosed?.(data.noteSessionId);
        return;
      }
      if (data.noteSessionId)
        meetingNoteSession.current = { id: data.noteSessionId, noteId: data.noteId };
      const prewarming = !useMeetingRecordingStore.getState().isRecording;
      let prepareGen: number | null = null;
      if (prewarming) {
        const attendeeNames = extractAttendeeKeytermNames(
          getNoteFromStore(data.noteId)?.participants ?? data.event?.attendees
        );
        prepareGen = prepareTranscription(attendeeNames)?.generation ?? null;
      }
      closeOverlays();
      setActiveView("personal-notes");
      await navigateAndLoadMeetingNote(data.noteId, data.spaceId, data.folderId);
      if (
        !isCurrent() ||
        getActiveNoteIdValue() !== data.noteId ||
        !getNoteFromStore(data.noteId) ||
        (data.noteSessionId && meetingNoteSession.current?.id !== data.noteSessionId)
      ) {
        if (prewarming && isCurrent() && prepareGen !== null) {
          cancelPreparedTranscription(prepareGen);
        }
        if (data.noteSessionId) void window.electronAPI?.meetingNoteClosed?.(data.noteSessionId);
        return;
      }
      setMeetingRecordingRequest({
        noteId: data.noteId,
        folderId: data.folderId,
        event: data.event,
        startSource: data.startSource,
        trigger: data.trigger,
        noteSessionId: data.noteSessionId,
      });
      const recordingState = useMeetingRecordingStore.getState();
      if (
        data.trigger === "hotkey" &&
        useSettingsStore.getState().meetingHotkeyLayoutMode === "side-panel" &&
        !(recordingState.isRecording && recordingState.recordingNoteId !== data.noteId)
      ) {
        window.electronAPI?.snapToMeetingMode?.();
      }
    };
    const safeDrain = () => {
      void drain().catch((error) =>
        logger.warn("Failed to open meeting note", { error: String(error) }, "meeting")
      );
    };
    safeDrain();
    const cleanup = window.electronAPI?.onMeetingNoteNavigationPending?.(safeDrain);
    return () => {
      meetingNavigationMounted.current = false;
      cleanup?.();
    };
  }, [canAutoStartMeeting, closeOverlays, meetingNoteSession]);

  useEffect(() => {
    const drain = async () => {
      const data = await window.electronAPI?.getPendingNoteNavigation?.();
      if (!data) return;
      if (data.folderId) {
        setActiveFolderId(data.folderId);
        initializeNotes(null, 50, data.folderId);
      }
      // A recording can move to a recovery copy if its original note disappears.
      const noteId =
        data.recordingSessionId && data.recordingSessionId === getActiveRecordingSessionId()
          ? (useMeetingRecordingStore.getState().recordingNoteId ?? data.noteId)
          : data.noteId;
      setActiveNoteId(noteId);
      void ensureNoteLoaded(noteId);
      closeOverlays();
      setActiveView("personal-notes");
    };
    drain();
    const cleanup = window.electronAPI?.onNoteNavigationPending?.(drain);
    return () => cleanup?.();
  }, [closeOverlays]);

  useEffect(() => {
    return registerOpenNoteHandler(() => {
      closeOverlays();
      setActiveView("personal-notes");
    });
  }, [closeOverlays]);

  // When accessibility is missing on macOS, open the permissions settings page
  useEffect(() => {
    const cleanup = window.electronAPI?.onAccessibilityMissing?.(async () => {
      if (isAccessibilitySkipped()) return;
      const migration = await window.electronAPI?.getPostMigrationState?.();
      if (migration?.justMigrated) return;
      openSettings("privacyData", "permissions");
      const appControl = usesAppControlPicker();
      toast({
        title: appControl
          ? t("settingsPage.permissions.appControlTitle")
          : t("controlPanel.accessibilityMissing.title"),
        description: appControl
          ? t("settingsPage.general.dictation.pasteNeedsAppControl")
          : t("controlPanel.accessibilityMissing.description"),
        duration: 10000,
      });
    });
    return () => cleanup?.();
  }, [openSettings, toast, t]);

  // The config is refused while the org has meetings off, so it's fetched again
  // whenever they become allowed.
  const meetingAllowedByPolicy = usePolicyStore((state) => isAudioFeatureAllowed(state, "meeting"));
  useEffect(() => {
    if (meetingAllowedByPolicy) fetchStreamingProviders();
  }, [meetingAllowedByPolicy]);

  const handleMeetingRecordingRequestHandled = useCallback(
    () => setMeetingRecordingRequest(null),
    []
  );

  const startSkillChat = useCallback((start: SkillChatStart) => {
    setSkillChatRequest({ ...start, id: Date.now() });
    setActiveView("chat");
  }, []);
  const handleSkillChatRequestHandled = useCallback(() => setSkillChatRequest(null), []);
  const openSkill = useCallback((name: string) => {
    setIntegrationsSection("skills");
    setOpenSkillRequest({ id: Date.now(), name });
    setActiveView("integrations");
  }, []);
  const handleOpenSkillRequestHandled = useCallback(() => setOpenSkillRequest(null), []);
  // Settings sits over the notes view, so a teamspace opens by closing it and landing the tree there.
  const openTeamspace = useCallback(
    (spaceId: number) => {
      settingsNavigation.getState().setSettingsOpen(false);
      navigateToContainer(spaceId, null);
      setActiveView("personal-notes");
    },
    [settingsNavigation]
  );
  // Integrations is a view, not a Settings section; SettingsHost hands its links over.
  const openIntegrations = useCallback((section: string) => {
    setIntegrationsSection(section as IntegrationsSection);
    setActiveView("integrations");
  }, []);
  const openVocabulary = useCallback((view: VocabularyView) => {
    setShowSearch(false);
    setShowReferrals(false);
    setActiveView(view);
  }, []);
  // The dictation panel's Upgrade: the limit dialog, whether or not it showed this session.
  const openUpgradePrompt = useCallback(() => {
    hasShownUpgradePrompt.current = true;
    setShowUpgradePrompt(true);
  }, []);
  const openExploreGuide = useCallback(() => {
    settingsNavigation.getState().setSettingsOpen(false);
    reopenFinishSetup();
    setGuidedStepId(null);
    setMutedGuidedStepId(null);
    setActiveView("finish-setup");
  }, [settingsNavigation, reopenFinishSetup, setGuidedStepId]);
  useEffect(() => {
    settingsNavigation.setState({
      openTeamspace,
      openIntegrations,
      openVocabulary,
      openUpgradePrompt,
      openExploreGuide: finishSetup.totalCount > 0 ? openExploreGuide : null,
    });
    return () =>
      settingsNavigation.setState({
        openTeamspace: null,
        openIntegrations: null,
        openVocabulary: null,
        openUpgradePrompt: null,
        openExploreGuide: null,
      });
  }, [
    settingsNavigation,
    openTeamspace,
    openIntegrations,
    openVocabulary,
    openUpgradePrompt,
    openExploreGuide,
    finishSetup.totalCount,
  ]);
  const openNoteInNotes = useCallback(
    (noteId: number, folderId: number | null, spaceId?: number | null) => {
      if (folderId != null) setActiveFolderId(folderId);
      else if (spaceId != null) navigateToContainer(spaceId, null);
      setActiveNoteId(noteId);
      void ensureNoteLoaded(noteId);
      closeOverlays();
      setActiveView("personal-notes");
    },
    [closeOverlays]
  );
  const openChatSourceNote = useCallback(
    (note: SourceNote) => openNoteInNotes(note.id, note.folderId, note.spaceId),
    [openNoteInNotes]
  );

  // The side-panel layout is shared by meeting mode and by a note opened in a
  // narrow window, so leaving it means different things in each case.
  const handleExitSidePanel = useCallback(() => {
    if (isMeetingMode) window.electronAPI?.restoreFromMeetingMode?.();
    else setActiveNoteId(null);
  }, [isMeetingMode]);

  const copyToClipboard = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast({
          title: t("controlPanel.history.copiedTitle"),
          description: t("controlPanel.history.copiedDescription"),
          variant: "success",
          duration: 2000,
        });
      } catch (err) {
        toast({
          title: t("controlPanel.history.couldNotCopyTitle"),
          description: t("controlPanel.history.couldNotCopyDescription"),
          variant: "destructive",
        });
      }
    },
    [toast, t]
  );

  useEffect(() => {
    return registerDetachedSaveFailureHandler((text) => {
      toast({
        title: t("notes.editor.lostNoteCopy.failedTitle"),
        description: t("notes.editor.lostNoteCopy.failedDescription"),
        variant: "destructive",
        duration: 30000,
        actions: [
          {
            label: t("notes.editor.lostNoteCopy.copyText"),
            icon: "copy",
            dismissOnClick: false,
            onClick: () => void copyToClipboard(text),
          },
          {
            label: t("common.retry"),
            icon: "retry",
            onClick: () => retryFailedNoteCopies(),
          },
        ],
      });
    });
  }, [copyToClipboard, t, toast]);

  const deleteTranscription = useCallback(
    async (id: number) => {
      showConfirmDialog({
        title: t("controlPanel.history.deleteTitle"),
        description: t("controlPanel.history.deleteDescription"),
        onConfirm: async () => {
          try {
            const result = await window.electronAPI.deleteTranscription(id);
            if (result.success) {
              removeFromStore(id);
              syncService.requestSyncAll("manual");
            } else {
              showAlertDialog({
                title: t("controlPanel.history.couldNotDeleteTitle"),
                description: t("controlPanel.history.couldNotDeleteDescription"),
              });
            }
          } catch {
            showAlertDialog({
              title: t("controlPanel.history.couldNotDeleteTitle"),
              description: t("controlPanel.history.couldNotDeleteDescriptionGeneric"),
            });
          }
        },
        variant: "destructive",
      });
    },
    [showConfirmDialog, showAlertDialog, t]
  );

  const clearAllTranscriptions = useCallback(() => {
    showConfirmDialog({
      title: t("controlPanel.history.clearAllTitle"),
      description: t(
        isSignedIn
          ? "controlPanel.history.clearAllDescription"
          : "controlPanel.history.clearAllDescriptionDevice"
      ),
      onConfirm: async () => {
        try {
          const result = await window.electronAPI.clearTranscriptions();
          if (result.success) {
            clearStore();
            // Insights is unmounted here, and would otherwise paint the cleared totals.
            clearInsightsCache();
            syncService.requestSyncAll("manual");
            toast({
              title: t("controlPanel.history.clearAllSuccess"),
              variant: "success",
              duration: 2000,
            });
          } else {
            showAlertDialog({
              title: t("controlPanel.history.clearAllErrorTitle"),
              description: t("controlPanel.history.clearAllErrorDescription"),
            });
          }
        } catch {
          showAlertDialog({
            title: t("controlPanel.history.clearAllErrorTitle"),
            description: t("controlPanel.history.clearAllErrorDescription"),
          });
        }
      },
      variant: "destructive",
    });
  }, [isSignedIn, showConfirmDialog, showAlertDialog, toast, t]);

  const showAudioInFolder = useCallback(
    async (id: number) => {
      try {
        const result = await window.electronAPI.showAudioInFolder(id);
        if (!result?.success) {
          toast({
            title: t("controlPanel.history.audioNotFound"),
            variant: "destructive",
          });
        }
      } catch {
        toast({
          title: t("controlPanel.history.audioNotFound"),
          variant: "destructive",
        });
      }
    },
    [toast, t]
  );

  const retryTranscription = useCallback(
    async (id: number, options?: { isRecover?: boolean }) => {
      try {
        const savedSettings = getSettings();
        // The app rule the dictation ran with applies again: its language, style
        // and translation.
        const saved = hasEnabledAppRules(savedSettings.appDictationRules)
          ? await window.electronAPI.getTranscriptionById?.(id)
          : null;
        const rule = findAppRuleById(savedSettings.appDictationRules, saved?.app_rule_id);
        const ruleStopsTranslation = rule?.overrides?.translationTarget === "off";
        const withRule = (settings: typeof savedSettings) =>
          applyAppRuleOverrides(
            settings,
            rule,
            saved?.route_kind === "translation" && !rule?.overrides?.translationTarget
          ).settings;
        const ruleToneStyle = rule
          ? resolveDictationToneStyle(savedSettings.toneStyles, null, rule, false)
          : null;
        const cleansUp = useCleanupModel && rule?.style.mode !== "raw";
        const s = withRule(savedSettings);
        const managed = getManagedTranscriptionResolution();
        if (managed?.kind === "error") {
          toast({
            title: managed.messageKey ? t(managed.messageKey) : managed.message,
            variant: "destructive",
          });
          return;
        }
        if (
          !managed &&
          !isTranscriptionContextAllowed(
            usePolicyStore.getState(),
            s,
            "dictation",
            allowsPersonalDictationCleanup
          )
        ) {
          const refusal = transcriptionChoiceRefusal(usePolicyStore.getState(), s, "dictation");
          toast({
            title: t(refusal?.messageKey ?? "common.managedByOrg"),
            variant: "default",
            ...(refusal ? { actions: providerErrorActions(refusal, t) } : {}),
          });
          return;
        }
        const sameOwner = captureInferenceOwner(DICTATION_INFERENCE_SCOPES);
        await refreshFourierOffer(s, user?.id);
        const result = await window.electronAPI.retryTranscription(id, {
          managed,
          fourierAccount: savedAudioFourierAccount(s, user?.id),
          useLocalWhisper: s.useLocalWhisper,
          localTranscriptionProvider: s.localTranscriptionProvider,
          cloudTranscriptionMode: s.cloudTranscriptionMode,
          cloudTranscriptionProvider: s.cloudTranscriptionProvider,
          cloudTranscriptionModel: s.cloudTranscriptionModel,
          cloudTranscriptionBaseUrl: s.cloudTranscriptionBaseUrl,
          sarvamMode: s.sarvamMode,
          geminiTranscriptionMode: resolveEffectiveGeminiMode(s, {
            providerLlmAllowed: canUseGeminiSmartCleanup(),
            cleanupReachable: Boolean(getEffectiveCleanupModel() || isCloudCleanupMode()),
            hasAppRuleStyle: Boolean(ruleToneStyle),
          }),
          cortiEnvironment: s.cortiEnvironment,
          cortiTenant: s.cortiTenant,
          parakeetModel: s.parakeetModel,
          cohereModel: s.cohereModel,
          whisperModel: s.whisperModel,
          preferredLanguage: s.preferredLanguage,
          translationSourceLanguage: ruleStopsTranslation
            ? s.preferredLanguage
            : s.translationSourceLanguage,
          keyterms:
            s.cloudTranscriptionProvider === "sarvam"
              ? getEffectiveDictionaryWords(s)
              : limitBatchKeyterms(getKeytermDictionaryWords(s)),
          transcriptionMode: s.transcriptionMode,
          remoteTranscriptionType: s.remoteTranscriptionType,
          remoteTranscriptionUrl: s.remoteTranscriptionUrl,
          remoteTranscriptionModel: s.remoteTranscriptionModel,
          remoteTranscriptionConvertToWav: s.remoteTranscriptionConvertToWav,
          customTranscriptionConvertToWav: s.customTranscriptionConvertToWav,
        });
        if (result.success && result.transcription) {
          const rawText = result.transcription.text;
          const translationRequested =
            result.transcription.route_kind === "translation" && !ruleStopsTranslation;
          if (!sameOwner() && (translationRequested || cleansUp)) return;
          const requestedLanguage =
            (translationRequested ? s.translationSourceLanguage : s.preferredLanguage) || "auto";
          const transcriptLanguage =
            sarvamTranscriptLanguage(
              result.transcription.provider,
              s.sarvamMode,
              requestedLanguage
            ) ?? requestedLanguage;
          let finalTranscription = result.transcription;

          // A translation dictation must re-run cleanup-then-translate on retry, not plain cleanup.
          let handledTranslation = false;
          let outputLanguage = transcriptLanguage;
          let scriptHandledText: string | undefined;
          let cleanupHandledScript = false;
          const markScriptHandled = (): void => {
            cleanupHandledScript = true;
          };
          if (translationRequested && sameOwner()) {
            handledTranslation = true;
            try {
              const [
                { default: ReasoningService },
                { resolveReasoningRoute },
                { getEffectiveCleanupModel, getSettings: getEffectiveSettings },
              ] = await Promise.all([
                import("../services/ReasoningService"),
                import("../helpers/audioManager"),
                import("../stores/settingsStore"),
              ]);
              if (!sameOwner()) return;
              const settings = withRule(getEffectiveSettings());
              const agentName = getAgentName();
              const route = resolveReasoningRoute(rawText, settings, agentName, false, true);
              if (route.kind === "translation") {
                if (settings.useCleanupModel && !route.cleanupReachable) {
                  const managedCleanup = getManagedScopeResolution(
                    "dictationCleanup",
                    settings.enterpriseSetupMode
                  );
                  if (managedCleanup.kind === "error") {
                    toast({
                      title: t("app.toasts.cleanupFailed.title"),
                      ...providerErrorToastProps(managedCleanup, t),
                      variant: "destructive",
                    });
                  }
                }
                const { text, translated, cleanupRetained } = await executeTranslationChain({
                  text: rawText,
                  cleanupReachable: route.cleanupReachable,
                  runCleanup: (currentText: string) => {
                    if (!sameOwner())
                      throw new DOMException("Transcription cancelled", "AbortError");
                    return ReasoningService.processText(
                      currentText,
                      getEffectiveCleanupModel(),
                      agentName,
                      {
                        ...route.cleanupConfig,
                        ...getCleanupLanguageContext(
                          transcriptLanguage,
                          settings.chineseScriptPreference,
                          settings.englishVariantPreference
                        ),
                        toneStyle: ruleToneStyle,
                      },
                      markScriptHandled
                    );
                  },
                  runTranslate: (currentText: string) => {
                    if (!sameOwner())
                      throw new DOMException("Transcription cancelled", "AbortError");
                    return ReasoningService.processText(
                      currentText,
                      route.model,
                      agentName,
                      route.config
                    );
                  },
                  shouldTranslate: shouldRunTranslateStep(
                    transcriptLanguage,
                    settings.translationTargetLanguage
                  ),
                  onCleanupError: (cleanupError: unknown) => {
                    if (!sameOwner()) return;
                    logger.warn(
                      "Cleanup step failed in translation chain, translating raw transcript",
                      { error: (cleanupError as Error).message },
                      "transcription"
                    );
                    // The chain still translates the raw transcript, so say why cleanup
                    // was dropped rather than reporting a clean success (#2091).
                    toast({
                      title: t("app.toasts.cleanupFailed.title"),
                      ...providerErrorToastProps(cleanupError, t),
                      variant: "destructive",
                    });
                  },
                  onEmptyTranslate: () =>
                    logger.warn(
                      "Translation step returned empty text, keeping previous text",
                      {},
                      "transcription"
                    ),
                  onUnchangedTranslate: () =>
                    logger.warn(
                      "Translation step returned unchanged text, keeping source text",
                      {},
                      "transcription"
                    ),
                });
                if (!sameOwner()) return;
                if (cleanupRetained && cleanupHandledScript) scriptHandledText = text;
                if (text !== rawText) {
                  const updated = await window.electronAPI.updateTranscriptionText(
                    id,
                    text,
                    rawText
                  );
                  if (updated.success && updated.transcription) {
                    finalTranscription = updated.transcription;
                  }
                }
                if (translated && finalTranscription.text === text) {
                  outputLanguage = settings.translationTargetLanguage || "auto";
                }
              } else {
                // Translation disabled/unreachable since recording — fall through to cleanup.
                handledTranslation = false;
              }
            } catch (translationError) {
              if (!sameOwner()) return;
              // Surface managed/policy refusals rather than swallowing them silently.
              if ((translationError as { messageKey?: string })?.messageKey) {
                toast({
                  title: t("hooks.audioRecording.translationFallback.failedTitle"),
                  ...providerErrorToastProps(translationError, t),
                  variant: "destructive",
                });
              }
            }
          }

          // Apply AI reasoning if enabled
          if (!handledTranslation && cleansUp && sameOwner()) {
            try {
              const [
                { default: ReasoningService },
                { getEffectiveCleanupModel, isCloudCleanupMode, getSettings },
              ] = await Promise.all([
                import("../services/ReasoningService"),
                import("../stores/settingsStore"),
              ]);
              if (!sameOwner()) return;
              const currentSettings = getSettings();
              const managedCleanup = getManagedScopeResolution(
                "dictationCleanup",
                currentSettings.enterpriseSetupMode
              );
              if (managedCleanup.kind === "error") {
                toast({
                  title: t("app.toasts.cleanupFailed.title"),
                  ...providerErrorToastProps(managedCleanup, t),
                  variant: "destructive",
                });
              } else {
                const model = getEffectiveCleanupModel();
                const isCloud = isCloudCleanupMode();
                // A provider's own rewrite stands in for cleanup, as on a fresh dictation.
                const providerCleanedText =
                  result.cleanedText?.trim() &&
                  providerCleanupStandsIn(currentSettings, {
                    cleanupReachable: !!model || isCloud,
                    providerLlmAllowed: canUseAssemblyAiRewrite(),
                    hasAppRuleStyle: Boolean(ruleToneStyle),
                  })
                    ? result.cleanedText.trim()
                    : "";
                const geminiSmartStandsIn =
                  Boolean(result.geminiSmart) &&
                  providerCleanupStandsIn(currentSettings, {
                    cleanupReachable: !!model || isCloud,
                    providerLlmAllowed: canUseGeminiSmartCleanup(),
                    hasAppRuleStyle: Boolean(ruleToneStyle),
                  });
                if (providerCleanedText) assertValidCleanupOutput(rawText, providerCleanedText);
                if (!geminiSmartStandsIn && (providerCleanedText || model || isCloud)) {
                  const reasonedText =
                    providerCleanedText ||
                    (await ReasoningService.processText(
                      rawText,
                      model,
                      getAgentName(),
                      {
                        ...getCleanupLanguageContext(
                          transcriptLanguage,
                          currentSettings.chineseScriptPreference,
                          currentSettings.englishVariantPreference
                        ),
                        disableThinking: currentSettings.cleanupDisableThinking,
                        reasoningEffort: currentSettings.cleanupReasoningEffort,
                        requireCompleteOutput: true,
                        toneStyle: ruleToneStyle,
                      },
                      markScriptHandled
                    ));
                  if (!sameOwner()) return;
                  if (cleanupHandledScript) scriptHandledText = reasonedText;
                  if (hasTextContent(reasonedText) && reasonedText !== rawText) {
                    const updated = await window.electronAPI.updateTranscriptionText(
                      id,
                      reasonedText,
                      rawText
                    );
                    if (updated.success && updated.transcription) {
                      finalTranscription = updated.transcription;
                    }
                  }
                }
              }
            } catch (cleanupError) {
              if (!sameOwner()) return;
              // The row keeps its raw transcript, so the retry must not look like it
              // cleaned anything — report why, the way dictation does (#2091).
              toast({
                title: t("app.toasts.cleanupFailed.title"),
                ...providerErrorToastProps(cleanupError, t),
                variant: "destructive",
              });
            }
          }

          // An accepted cleanup reply keeps its script unless characters of the other
          // script remain. Other text uses the same source or target fallback as live
          // dictation, including a raw row retained after a failed write.
          // Same rule as audioManager.getEffectiveOutputLanguage: only a completed
          // translate step moves the text into the target language, so anything else
          // still has to be scripted as the language that was dictated.
          try {
            const latestSettings = getSettings();
            const target = resolveChineseScriptTarget(
              outputLanguage,
              latestSettings.chineseScriptPreference,
              finalTranscription.text
            );
            const scripted =
              finalTranscription.text === scriptHandledText
                ? await applyChineseScriptAfterCleanup(finalTranscription.text, target)
                : await applyChineseScript(finalTranscription.text, target);
            const englishOutputLanguage = resolveDetectedEnglishOutputLanguage(
              outputLanguage,
              result.sttLanguage
            );
            const englishTarget = resolveEnglishVariantTarget(
              englishOutputLanguage,
              latestSettings.englishVariantPreference,
              scripted
            );
            const normalized = englishTarget
              ? applyEnglishSpelling(scripted, englishTarget, {
                  preserveWords: getDictionaryHintWords(latestSettings),
                })
              : scripted;
            if (normalized !== finalTranscription.text) {
              const updated = await window.electronAPI.updateTranscriptionText(
                id,
                normalized,
                rawText
              );
              if (updated.success && updated.transcription) {
                finalTranscription = updated.transcription;
              }
            }
          } catch {
            // Conversion failed — keep the text as transcribed
          }

          updateInStore(finalTranscription);
          toast({
            title: t(
              options?.isRecover
                ? "controlPanel.history.discarded.recovered"
                : "controlPanel.history.retrySuccess"
            ),
            // A partial result still replaced the row; say so, as dictation does.
            ...(result.warning
              ? { description: t("hooks.audioRecording.partialTranscription.description") }
              : {}),
          });
        } else {
          toast({
            title: t("controlPanel.history.retryError"),
            ...providerErrorToastProps({ ...result, message: result.error }, t),
            variant: "destructive",
          });
        }
      } catch {
        toast({
          title: t("controlPanel.history.retryError"),
          variant: "destructive",
        });
      }
    },
    [toast, t, useCleanupModel, user?.id]
  );

  const toggleShowDiscarded = useCallback(() => {
    loadTranscriptions(!showDiscarded);
  }, [loadTranscriptions, showDiscarded]);

  const handleUpdateClick = async () => {
    if (updateStatus.updateDownloaded) {
      showConfirmDialog({
        title: t("controlPanel.update.installTitle"),
        description: t("controlPanel.update.installDescription"),
        onConfirm: async () => {
          try {
            await installUpdate();
          } catch (error) {
            const policyMessage = updatePolicyMessageKey(error);
            if (policyMessage) {
              toast({ title: t(policyMessage) });
              return;
            }
            toast({
              title: t("controlPanel.update.couldNotInstallTitle"),
              description: t("controlPanel.update.couldNotInstallDescription"),
              variant: "destructive",
            });
          }
        },
      });
    } else if (updateStatus.updateAvailable && !isDownloading) {
      try {
        await downloadUpdate();
      } catch (error) {
        const policyMessage = updatePolicyMessageKey(error);
        if (policyMessage) {
          toast({ title: t(policyMessage) });
          return;
        }
        toast({
          title: t("controlPanel.update.couldNotDownloadTitle"),
          description: t("controlPanel.update.couldNotDownloadDescription"),
          variant: "destructive",
        });
      }
    }
  };

  const handleSkipUpdate = () => {
    const version = updateInfo?.version;
    if (!version) return;
    localStorage.setItem(SKIPPED_UPDATE_VERSION_KEY, version);
    setSkippedUpdateVersion(version);
    toast({
      title: t("controlPanel.update.skippedTitle", { version }),
      description: t("controlPanel.update.skippedDescription"),
    });
  };

  const getUpdateButtonContent = () => {
    if (isInstalling) {
      return (
        <>
          <Loader2 size={14} className="animate-spin" />
          <span>{t("controlPanel.update.installing")}</span>
        </>
      );
    }
    if (isDownloading) {
      return (
        <>
          <Loader2 size={14} className="animate-spin" />
          <span>{Math.round(downloadProgress)}%</span>
        </>
      );
    }
    if (updateStatus.updateDownloaded) {
      return (
        <>
          <RefreshCw size={14} />
          <span>{t("controlPanel.update.installButton")}</span>
        </>
      );
    }
    if (updateStatus.updateAvailable) {
      return (
        <>
          <Download size={14} />
          <span>{t("controlPanel.update.availableButton")}</span>
        </>
      );
    }
    return null;
  };

  return (
    <div className="h-screen bg-surface-secondary flex flex-col">
      <MeetingRecordingMount />
      <MeetingRecordingPill
        activeView={activeView}
        activeNoteId={activeNoteId}
        onReturnToNote={() => {
          setActiveView("personal-notes");
          setActiveFolderId(recordingFolderId);
          setActiveNoteId(recordingNoteId);
        }}
      />
      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={hideConfirmDialog}
        title={confirmDialog.title}
        description={confirmDialog.description}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
      />

      <AlertDialog
        open={alertDialog.open}
        onOpenChange={hideAlertDialog}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={() => {}}
      />

      <UpgradePrompt
        open={showUpgradePrompt}
        onOpenChange={setShowUpgradePrompt}
        onViewPlans={() => openSettings("plansBilling")}
        wordsUsed={limitData?.wordsUsed}
        limit={limitData?.limit}
      />

      <PostMigrationOnboarding
        open={showPostMigration}
        onOpenChange={setShowPostMigration}
        onDone={dismissPostMigrationPermanently}
      />

      {showReferrals && (
        <Suspense fallback={null}>
          <ReferralModal open={showReferrals} onOpenChange={setShowReferrals} />
        </Suspense>
      )}

      <AcceptInvitationModal
        token={invitationToken}
        onClose={() => setInvitationToken(null)}
        onAccepted={(entry) => {
          setInvitationNotesEntry(entry);
          setNotesHandOff(true);
          setActiveView("personal-notes");
        }}
      />

      <JoinYourTeamModal
        joinable={manualJoinOpen ? allJoinable : joinable}
        domain={workEmailDomain(user?.email)}
        manual={manualJoinOpen}
        onDismiss={() => {
          if (manualJoinOpen) {
            setManualJoinOpen(false);
            if (joinable.length > 0) dismissJoinable();
          } else {
            dismissJoinable();
          }
        }}
        onRequested={markRequested}
        onReload={reloadJoinable}
        onJoined={({ workspaceId }) => {
          removeJoinableEntry(workspaceId);
          closeJoinPrompt();
          setManualJoinOpen(false);
          setNotesHandOff(true);
          setActiveView("personal-notes");
        }}
      />

      {/* Always mounted so the palette chunk is warm and Radix can play its exit animation. */}
      <Suspense fallback={null}>
        <CommandSearch
          open={showSearch}
          onOpenChange={setShowSearch}
          transcriptions={history}
          onNoteSelect={openNoteInNotes}
          onContainerSelect={(spaceId, folderId) => {
            navigateToContainer(spaceId, folderId);
            setActiveView("personal-notes");
          }}
          onTranscriptSelect={() => {
            setActiveView("home");
          }}
        />
      </Suspense>

      <div className="flex flex-1 overflow-hidden relative">
        <div
          className="shrink-0 transition-[width] duration-300 ease-out"
          style={{ width: sidebarCollapsed || isSidePanelLayout ? 0 : SIDEBAR_WIDTH_PX }}
        />
        <div
          className={`absolute inset-y-0 start-0 z-30 transition-transform duration-300 ease-out ${
            !isSidePanelLayout && (!sidebarCollapsed || sidebarPeek)
              ? "translate-x-0"
              : "ltr:-translate-x-full rtl:translate-x-full"
          }${
            sidebarCollapsed && sidebarPeek && !isSidePanelLayout
              ? " shadow-[10px_0_40px_-18px_rgba(0,0,0,0.2)] rtl:shadow-[-10px_0_40px_-18px_rgba(0,0,0,0.2)]"
              : ""
          }`}
          onMouseEnter={sidebarCollapsed ? showSidebarPeek : undefined}
          onMouseLeave={sidebarCollapsed ? hideSidebarPeek : undefined}
        >
          <ControlPanelSidebar
            activeView={activeView}
            chatNeedsAttention={activeView !== "chat" && chatNeedsAttention}
            onViewChange={handleSelectControlPanelView}
            finishSetup={finishSetupSidebarProp}
            onOpenSettings={() => openSettings()}
            onOpenHelp={() => openSettings("help")}
            onOpenReferrals={() => setShowReferrals(true)}
            onUpgrade={() => openSettings("plansBilling")}
            isOverLimit={usage?.isOverLimit ?? false}
            isSignedIn={isSignedIn}
            upsell={upsell}
            settingsNavigation={settingsNavigation}
            // The side-panel layout (a meeting, or a narrow window with a note open) has no room for it.
            workspaceIntroAllowed={!isSidePanelLayout}
            joinableCount={allJoinable.length}
            actionableJoinableCount={actionableJoinableCount}
            onOpenJoinWorkspaces={() => {
              reloadJoinable();
              setManualJoinOpen(true);
            }}
            updateAction={
              updateStatus.updateMode !== "it_managed" &&
              !updateStatus.isDevelopment &&
              !updateSkipped &&
              (updateStatus.updateAvailable ||
                updateStatus.updateDownloaded ||
                isDownloading ||
                isInstalling) ? (
                <SidebarUpdateButton
                  downloaded={updateStatus.updateDownloaded}
                  onClick={handleUpdateClick}
                  disabled={isInstalling || isDownloading}
                  onSkipVersion={updateSkippable ? handleSkipUpdate : undefined}
                >
                  {getUpdateButtonContent()}
                </SidebarUpdateButton>
              ) : undefined
            }
          />
        </div>
        <main className="flex-1 flex flex-col overflow-hidden p-2">
          <div className="relative flex min-h-0 flex-1 flex-col overflow-clip rounded-(--radius-shell) border border-default bg-surface-primary">
            <ControlPanelTopBar
              title={
                activeView === "finish-setup"
                  ? t("finishSetup.title")
                  : (navItems.find((item) => item.id === activeView)?.label ?? "")
              }
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={toggleSidebar}
              onToggleMouseEnter={sidebarCollapsed ? showSidebarPeek : undefined}
              onToggleMouseLeave={sidebarCollapsed ? leaveSidebarToggle : undefined}
              onOpenSearch={() => setShowSearch(true)}
              isSidePanelLayout={isSidePanelLayout}
              onExitSidePanel={handleExitSidePanel}
              actions={
                <div className="flex items-center gap-2">
                  <NewNoteMenu
                    onNewNote={handleNewNote}
                    onNewChat={
                      agentAllowedByPolicy
                        ? () => {
                            startNewChat();
                            setActiveView("chat");
                          }
                        : undefined
                    }
                  />
                  <ProfileMenu
                    onOpenSettings={openSettings}
                    onOpenReferrals={() => setShowReferrals(true)}
                    onSignOut={requestSignOut}
                  />
                </div>
              }
            />
            <div
              ref={mainScrollRef}
              className={cn(
                "scrollbar-hidden flex-1 overflow-y-auto",
                showFinishSetupCoachBar &&
                  activeView !== "integrations" &&
                  activeView !== "dictionary" &&
                  "pb-20"
              )}
            >
              {updateRequiredByOrg && (
                <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 mb-3")}>
                  <div className="rounded-lg border border-amber bg-amber-surface p-3">
                    <div className="flex items-start gap-3">
                      <div className="shrink-0 w-8 h-8 rounded-md bg-amber-solid/15 flex items-center justify-center">
                        <AlertTriangle size={16} className="text-amber-solid" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-amber mb-0.5">
                          {t("controlPanel.updateRequiredByOrg.title")}
                        </p>
                        <p className="text-xs text-amber">
                          <BidiInterpolatedText
                            text={t(
                              updateStatus.updateMode === "it_managed"
                                ? "controlPanel.updateRequiredByOrg.contactIT"
                                : "controlPanel.updateRequiredByOrg.description",
                              {
                                version: BIDI_VALUE_TOKEN,
                              }
                            )}
                            value={policyMinAppVersion}
                          />
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              )}
              <RequiredModelsBanner />
              {usage?.isPastDue && activeView === "home" && (
                <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 mb-3")}>
                  <div className="rounded-lg border border-amber bg-amber-surface p-3">
                    <div className="flex items-start gap-3">
                      <div className="shrink-0 w-8 h-8 rounded-md bg-amber-solid/15 flex items-center justify-center">
                        <AlertTriangle size={16} className="text-amber-solid" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-amber mb-0.5">
                          {t("controlPanel.billing.pastDueTitle")}
                        </p>
                        <p className="text-xs text-amber mb-2">
                          {t("controlPanel.billing.bannerDescription", {
                            limit: usage.limit.toLocaleString(),
                          })}
                        </p>
                        <Button
                          variant="default"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => openSettings("account")}
                        >
                          {t("controlPanel.billing.updatePayment")}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
              <GpuAccelerationBanner
                navigation={settingsNavigation}
                visible={activeView === "home"}
              />
              {activeView === "home" && (
                <HistoryView
                  history={history}
                  isLoading={isLoading}
                  hotkey={hotkey}
                  aiCTADismissed={aiCTADismissed}
                  setAiCTADismissed={setAiCTADismissed}
                  useCleanupModel={useCleanupModel}
                  copyToClipboard={copyToClipboard}
                  deleteTranscription={deleteTranscription}
                  clearAllTranscriptions={clearAllTranscriptions}
                  onShowAudioInFolder={showAudioInFolder}
                  onRetryTranscription={retryTranscription}
                  showDiscarded={showDiscarded}
                  onToggleDiscarded={toggleShowDiscarded}
                  userName={user?.name}
                  onOpenSettings={openSettings}
                  onOpenIntegrations={openCalendarIntegrations}
                />
              )}
              {activeView === "insights" && (
                <Suspense fallback={null}>
                  <InsightsView onSignIn={() => openSettings("account")} />
                </Suspense>
              )}
              {activeView === "chat" && agentAllowedByPolicy && (
                <Suspense fallback={null}>
                  <ChatView
                    skillRequest={skillChatRequest}
                    onSkillRequestHandled={handleSkillChatRequestHandled}
                    onOpenSkill={openSkill}
                    onOpenNote={openChatSourceNote}
                  />
                </Suspense>
              )}
              {activeView === "personal-notes" && (
                <Suspense fallback={null}>
                  <PersonalNotesView
                    onOpenSettings={openSettings}
                    meetingRecordingRequest={meetingRecordingRequest}
                    canAutoStartMeeting={canAutoStartMeeting}
                    onMeetingRecordingRequestHandled={handleMeetingRecordingRequestHandled}
                    invitationEntry={invitationNotesEntry}
                    onInvitationEntryHandled={() => setInvitationNotesEntry(null)}
                    notesHandOff={notesHandOff}
                    onNotesHandOffDone={finishNotesHandOff}
                  />
                </Suspense>
              )}
              {activeView === "dictionary" && (
                <Suspense fallback={null}>
                  <DictionaryView
                    onUpgrade={() => openSettings("plansBilling")}
                    guided={finishSetup.guidedStepId === "dictionary"}
                  />
                </Suspense>
              )}
              {activeView === "snippets" && (
                <Suspense fallback={null}>
                  <SnippetsView guided={finishSetup.guidedStepId === "snippets"} />
                </Suspense>
              )}
              {activeView === "toneStyle" && (
                <Suspense fallback={null}>
                  <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 py-5")}>
                    <ToneStyleSection
                      onOpenCleanupSettings={() => openSettings("llms", "dictationCleanup")}
                    />
                  </div>
                </Suspense>
              )}
              {activeView === "transforms" && (
                <Suspense fallback={null}>
                  <TransformsView
                    onOpenCleanupSettings={() => openSettings("llms", "dictationCleanup")}
                    guided={finishSetup.guidedStepId === "transforms"}
                  />
                </Suspense>
              )}
              {activeView === "upload" && policyActionsAllowed && (
                <Suspense fallback={null}>
                  <UploadAudioView
                    onNoteCreated={(noteId, folderId) => {
                      setActiveNoteId(noteId);
                      if (folderId) setActiveFolderId(folderId);
                      setActiveView("personal-notes");
                    }}
                    onOpenSettings={openSettings}
                  />
                </Suspense>
              )}
              {activeView === "integrations" && (
                <Suspense fallback={null}>
                  <IntegrationsView
                    isPaid={usage?.hasPaidAccessOptimistic ?? false}
                    onUpgrade={() => openSettings("plansBilling")}
                    section={integrationsSection}
                    onSectionChange={setIntegrationsSection}
                    onStartSkillChat={agentAllowedByPolicy ? startSkillChat : undefined}
                    openSkillRequest={openSkillRequest}
                    onOpenSkillRequestHandled={handleOpenSkillRequestHandled}
                    guidedSkills={finishSetup.guidedStepId === "skills"}
                  />
                </Suspense>
              )}
              {activeView === "finish-setup" && !finishSetup.isRetired && (
                <Suspense fallback={null}>
                  <FinishSetupView
                    visibleSteps={finishSetup.visibleSteps}
                    statuses={finishSetup.statuses}
                    resolvedCount={finishSetup.resolvedCount}
                    totalCount={finishSetup.totalCount}
                    allResolved={finishSetup.allResolved}
                    screenPermission={finishSetup.screenPermission}
                    hotkeyModeInfo={finishSetup.hotkeyModeInfo}
                    initialStepId={finishSetupFocusStep}
                    onInitialStepHandled={clearFinishSetupFocusStep}
                    onSkipStep={finishSetup.skipStep}
                    onDismissGuide={() => handleDismissFinishSetup({ undoable: true })}
                    onCompleteGuide={() => handleDismissFinishSetup({ undoable: false })}
                    onNavigateGuidedStep={handleNavigateGuidedStep}
                    onOpenSettings={openSettings}
                  />
                </Suspense>
              )}
            </div>
            {showFinishSetupCoachBar && finishSetup.guidedStepId && (
              <FinishSetupCoachBar
                stepId={finishSetup.guidedStepId}
                isDone={finishSetup.statuses[finishSetup.guidedStepId] === "done"}
                hasNextStep={finishSetup.getNextPending(finishSetup.guidedStepId) !== null}
                userName={user?.name}
                waylandXWaylandOnly={finishSetup.hotkeyModeInfo.waylandXWaylandOnly}
                onReturnToGuide={handleReturnToFinishSetup}
                onNextStep={handleNextStepFromCoach}
                onDismiss={handleHideCoachTip}
              />
            )}
          </div>
        </main>
      </div>
      <BackgroundActionToastListener />
      <AssistantNoteUndoListener />
      <SpaceSyncToastListener />
      <SharedDictionaryArrivalToastListener onViewWords={showDictionary} />
    </div>
  );
}
