import React, { Suspense, useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "zustand";
import type { SettingsNavigationStore } from "../stores/settingsNavigationStore";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { cn } from "./lib/utils";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "./ui/BidiInterpolatedText";
import { Download, RefreshCw, Loader2, AlertTriangle } from "./icons";
import PostMigrationOnboarding from "./PostMigrationOnboarding";
import { ConfirmDialog, AlertDialog } from "./ui/dialog";
import { useDialogs } from "../hooks/useDialogs";
import { useHotkey } from "../hooks/useHotkey";
import { useToast } from "./ui/useToast";
import { useUpdater } from "../hooks/useUpdater";
import { recordingRecorderName } from "../utils/noteRecorder";
import { workEmailDomain } from "../utils/personalEmailDomains";
import { useCollapsibleSidebar } from "../hooks/useCollapsibleSidebar";
import {
  useTranscriptions,
  useShowDiscarded,
  initializeTranscriptions,
  removeTranscription as removeFromStore,
  updateTranscription as updateInStore,
  clearTranscriptions as clearStore,
} from "../stores/transcriptionStore";
import { getEffectiveCleanupModel, getSettings, useSettingsStore } from "../stores/settingsStore";
import { startNewChat } from "../stores/chatTurnStore";
import { useChatNeedsAttention } from "./chat/useChatNeedsAttention";
import {
  getDictionaryHintWords,
  getEffectiveDictionaryWords,
  getKeytermDictionaryWords,
  limitBatchKeyterms,
} from "../utils/snippets";
import { sarvamTranscriptLanguage } from "../utils/sarvam";
import { resolveEffectiveGeminiMode } from "../utils/gemini";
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
import ControlPanelTopBar from "./ControlPanelTopBar";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";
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

import { getCachedPlatform } from "../utils/platform";
import { isAccessibilitySkipped } from "../utils/permissions";
import { startRecordingForNote, useCreateNote } from "../hooks/useCreateNote";
import {
  setActiveNoteId,
  setActiveFolderId,
  navigateToContainer,
  ensureNoteLoaded,
  getActiveNoteIdValue,
  getNoteFromStore,
  useActiveNoteId,
  initializeNotes,
  subscribeMeetingNotificationFolders,
} from "../stores/noteStore";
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
import SharedDictionaryArrivalToastListener from "./SharedDictionaryArrivalToastListener";
import logger from "../utils/logger";
import { GpuAccelerationBanner } from "./GpuAccelerationBanner";
import { useModalGate } from "../stores/modalGateStore";
import type { SkillChatRequest, SkillChatStart, SkillOpenRequest } from "../types/skills";
import type { SourceNote } from "./chat/useSourceNote";
import type { MeetingStartSource } from "../types/electron";

const platform = getCachedPlatform();

const SIDEBAR_WIDTH_PX = 192;

const PersonalNotesView = React.lazy(() => import("./notes/PersonalNotesView"));
const InsightsView = React.lazy(() => import("./InsightsView"));
const DictionaryView = React.lazy(() => import("./DictionaryView"));
const UploadAudioView = React.lazy(() => import("./notes/UploadAudioView"));
const IntegrationsView = React.lazy(() => import("./IntegrationsView"));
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
  const [showPostMigration, setShowPostMigration] = useState(false);
  const [postMigrationChecked, setPostMigrationChecked] = useState(platform !== "darwin");
  useModalGate("postMigrationPending", !postMigrationChecked);
  const [aiCTADismissed, setAiCTADismissed] = useState(
    () => localStorage.getItem("aiCTADismissed") === "true"
  );
  const [showSearch, setShowSearch] = useState(false);
  const showDiscarded = useShowDiscarded();
  const [activeView, setActiveView] = useState<ControlPanelView>("home");
  // The chat keeps its turns running behind other views; one that waits on the user marks Chat.
  const chatNeedsAttention = useChatNeedsAttention();
  const [integrationsSection, setIntegrationsSection] = useState<IntegrationsSection>(
    DEFAULT_INTEGRATIONS_SECTION
  );
  const [vocabularyTabRequest, setVocabularyTabRequest] = useState<{
    id: number;
    tab: "dictionary" | "snippets";
  } | null>(null);
  const openCalendarIntegrations = useCallback(() => {
    setIntegrationsSection("calendars");
    setActiveView("integrations");
  }, []);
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
  const updateReadyToastShown = useRef(false);
  const { hotkey } = useHotkey();
  const { toast } = useToast();
  const useCleanupModel = useSettingsStore((settings) => settings.useCleanupModel);
  const canAutoStartMeeting = useCallback(() => true, []);

  const {
    status: updateStatus,
    downloadProgress,
    isDownloading,
    isInstalling,
    downloadUpdate,
    installUpdate,
  } = useUpdater();

  const { createNote } = useCreateNote(canAutoStartMeeting);
  // The note is created before the view switches so Notes mounts with it already open.
  const handleNewNote = useCallback(async () => {
    await createNote();
    setActiveView("personal-notes");
  }, [createNote]);
  const showDictionary = useCallback(() => {
    settingsNavigation.getState().setSettingsOpen(false);
    setActiveView("dictionary");
  }, [settingsNavigation]);

  const {
    confirmDialog,
    alertDialog,
    showConfirmDialog,
    showAlertDialog,
    hideConfirmDialog,
    hideAlertDialog,
  } = useDialogs();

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

  useEffect(() => {
    if (updateStatus.updateDownloaded && !isDownloading) {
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
  }, [updateStatus.updateDownloaded, isDownloading, toast, t]);

  // A ref, not a per-run flag: StrictMode's remount must not cancel the first drain.
  const meetingNavigationMounted = useRef(false);
  const closeOverlays = useCallback(() => {
    settingsNavigation.getState().setSettingsOpen(false);
    setShowSearch(false);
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

  // When accessibility is missing on macOS, open the permissions settings page
  useEffect(() => {
    const cleanup = window.electronAPI?.onAccessibilityMissing?.(async () => {
      if (isAccessibilitySkipped()) return;
      const migration = await window.electronAPI?.getPostMigrationState?.();
      if (migration?.justMigrated) return;
      openSettings("privacyData");
      toast({
        title: t("controlPanel.accessibilityMissing.title"),
        description: t("controlPanel.accessibilityMissing.description"),
        duration: 10000,
      });
    });
    return () => cleanup?.();
  }, [openSettings, toast, t]);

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
  // Integrations is a view, not a Settings section; SettingsHost hands its links over.
  const openIntegrations = useCallback((section: string) => {
    setIntegrationsSection(section as IntegrationsSection);
    setActiveView("integrations");
  }, []);
  const openVocabulary = useCallback((tab: "dictionary" | "snippets") => {
    setVocabularyTabRequest({ id: Date.now(), tab });
    setActiveView("dictionary");
  }, []);
  useEffect(() => {
    settingsNavigation.setState({
      openIntegrations,
      openVocabulary,
    });
    return () =>
      settingsNavigation.setState({
        openIntegrations: null,
        openVocabulary: null,
      });
  }, [settingsNavigation, openIntegrations, openVocabulary]);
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
      description: t("controlPanel.history.clearAllDescriptionDevice"),
      onConfirm: async () => {
        try {
          const result = await window.electronAPI.clearTranscriptions();
          if (result.success) {
            clearStore();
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
  }, [showConfirmDialog, showAlertDialog, toast, t]);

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
        const sameOwner = captureInferenceOwner(DICTATION_INFERENCE_SCOPES);
        const result = await window.electronAPI.retryTranscription(id, {
          useLocalWhisper: s.useLocalWhisper,
          localTranscriptionProvider: s.localTranscriptionProvider,
          cloudTranscriptionMode: s.cloudTranscriptionMode,
          cloudTranscriptionProvider: s.cloudTranscriptionProvider,
          cloudTranscriptionModel: s.cloudTranscriptionModel,
          cloudTranscriptionBaseUrl: s.cloudTranscriptionBaseUrl,
          sarvamMode: s.sarvamMode,
          geminiTranscriptionMode: resolveEffectiveGeminiMode(s, {
            providerLlmAllowed: canUseGeminiSmartCleanup(),
            cleanupReachable: Boolean(getEffectiveCleanupModel() || false),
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
              const [{ default: ReasoningService }, { getEffectiveCleanupModel, getSettings }] =
                await Promise.all([
                  import("../services/ReasoningService"),
                  import("../stores/settingsStore"),
                ]);
              if (!sameOwner()) return;
              const currentSettings = getSettings();
              {
                const model = getEffectiveCleanupModel();

                // A provider's own rewrite stands in for cleanup, as on a fresh dictation.
                const providerCleanedText =
                  result.cleanedText?.trim() &&
                  providerCleanupStandsIn(currentSettings, {
                    cleanupReachable: !!model,
                    providerLlmAllowed: canUseAssemblyAiRewrite(),
                    hasAppRuleStyle: Boolean(ruleToneStyle),
                  })
                    ? result.cleanedText.trim()
                    : "";
                const geminiSmartStandsIn =
                  Boolean(result.geminiSmart) &&
                  providerCleanupStandsIn(currentSettings, {
                    cleanupReachable: !!model,
                    providerLlmAllowed: canUseGeminiSmartCleanup(),
                    hasAppRuleStyle: Boolean(ruleToneStyle),
                  });
                if (providerCleanedText) assertValidCleanupOutput(rawText, providerCleanedText);
                if (!geminiSmartStandsIn) {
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
    [toast, t, useCleanupModel]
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
        toast({
          title: t("controlPanel.update.couldNotDownloadTitle"),
          description: t("controlPanel.update.couldNotDownloadDescription"),
          variant: "destructive",
        });
      }
    }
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

      <PostMigrationOnboarding
        open={showPostMigration}
        onOpenChange={setShowPostMigration}
        onDone={dismissPostMigrationPermanently}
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
            onViewChange={setActiveView}
            onOpenSettings={() => openSettings()}
            onOpenHelp={() => openSettings("help")}
            settingsNavigation={settingsNavigation}
            updateAction={
              !updateStatus.isDevelopment &&
              (updateStatus.updateAvailable ||
                updateStatus.updateDownloaded ||
                isDownloading ||
                isInstalling) ? (
                <Button
                  variant={updateStatus.updateDownloaded ? "default" : "outline"}
                  size="sm"
                  onClick={handleUpdateClick}
                  disabled={isInstalling || isDownloading}
                  className="gap-1.5 text-xs w-full h-7"
                >
                  {getUpdateButtonContent()}
                </Button>
              ) : undefined
            }
          />
        </div>
        <main className="flex-1 flex flex-col overflow-hidden p-2">
          <div className="flex min-h-0 flex-1 flex-col overflow-clip rounded-(--radius-shell) border border-default bg-surface-primary">
            <ControlPanelTopBar
              title={navItems.find((item) => item.id === activeView)?.label ?? ""}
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
                    onNewChat={() => {
                      startNewChat();
                      setActiveView("chat");
                    }}
                  />
                </div>
              }
            />
            <div className="scrollbar-hidden flex-1 overflow-y-auto">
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
                  onOpenSettings={openSettings}
                  onOpenIntegrations={openCalendarIntegrations}
                />
              )}
              {activeView === "insights" && (
                <Suspense fallback={null}>
                  <InsightsView />
                </Suspense>
              )}
              {activeView === "chat" && (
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
                  />
                </Suspense>
              )}
              {activeView === "dictionary" && (
                <Suspense fallback={null}>
                  <DictionaryView requestedTab={vocabularyTabRequest} />
                </Suspense>
              )}
              {activeView === "upload" && (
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
                    section={integrationsSection}
                    onSectionChange={setIntegrationsSection}
                    onStartSkillChat={startSkillChat}
                    openSkillRequest={openSkillRequest}
                    onOpenSkillRequestHandled={handleOpenSkillRequestHandled}
                  />
                </Suspense>
              )}
            </div>
          </div>
        </main>
      </div>
      <BackgroundActionToastListener />
      <AssistantNoteUndoListener />
    </div>
  );
}
