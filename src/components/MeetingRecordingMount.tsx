import { lazy, Suspense, useEffect, useRef, type ReactElement } from "react";
import { useMeetingModelRecovery } from "../stores/meetingModelRecovery";
import {
  cancelActiveParticipantNoticePrompt,
  dismissParticipantNoticePrompt,
  showParticipantNoticePrompt,
  updateParticipantNoticeStatus,
  useMeetingParticipantNotice,
} from "../stores/meetingParticipantNotice";
import { useTranslation } from "react-i18next";
import { useToast } from "./ui/useToast";
import {
  acceptMicInput2Suggestion,
  dismissMicInput2Suggestion,
  getActiveRecordingSessionId,
  getMicAnalyser,
  persistLiveTranscript,
  primeMeetingWorklet,
  stopRecording,
  stopRecordingForPolicy,
  useMeetingRecordingStore,
} from "../stores/meetingRecordingStore";
import { requestMeetingRecordingStop } from "../helpers/meetingRecordingSession";
import logger from "../utils/logger";
import { analyserRms } from "../utils/audioLevel";
import { usePolicySnapshot } from "../hooks/usePolicy";
import {
  isAudioFeatureDenied,
  isLocalChoiceRefusal,
  LOCAL_MODEL_REFUSAL_MESSAGE_KEYS,
} from "../stores/policyRules";
import { providerErrorActions } from "../utils/describeProviderError";
import { requestSignIn } from "../utils/requestSignIn";
import type { MeetingStopReason } from "../types/electron";

const MeetingModelRecoveryDialog = lazy(() =>
  import("./notes/MeetingModelRecoveryDialog").then((module) => ({
    default: module.MeetingModelRecoveryDialog,
  }))
);

const MeetingParticipantNoticeDialog = lazy(() =>
  import("./notes/MeetingParticipantNoticeDialog").then((module) => ({
    default: module.MeetingParticipantNoticeDialog,
  }))
);

const MIC_LEVEL_PUBLISH_INTERVAL_MS = 60;
// Preserve the decay of a 0.5 per-frame filter at 60 Hz.
const EMA_PREV = 0.5 ** (MIC_LEVEL_PUBLISH_INTERVAL_MS / (1000 / 60));
const MIC_LEVEL_PUBLISH_EPSILON = 0.005;
const MIC_LEVEL_ZERO_FLOOR = 0.001;

// Sentinel errors set by meetingRecordingStore, translated at display time.
// A sentinel may carry one argument after a colon, e.g. `unsupportedProvider:groq`.
// `managedConfig:<key>` carries a managed-setup translation key as its argument.
// Anything that is not a sentinel reaches the toast unchanged.
const MEETING_ERROR_KEYS: Record<string, string> = {
  policyRestricted: "notes.meeting.restrictedByOrg",
  partialTranscript: "notes.upload.partialWarning",
  sarvamCredentialChanged: "notes.meeting.stoppedSarvamKeyChanged",
  // Record was pressed on a note that was deleted or can't be read any more.
  noteUnavailable: "notes.meeting.noteUnavailable",
  recordingInAnotherNote: "notes.meeting.recordingInAnotherNote",
  // Org-policy refusal codes, from the main process or the server.
  POLICY_MEETING_RECORDING_DISABLED: "notes.meeting.recordingDisabledByOrg",
  POLICY_EXTERNAL_ATTENDEES: "notes.meeting.externalAttendeesBlocked",
  POLICY_ATTENDEES_UNVERIFIABLE: "notes.meeting.externalAttendeesUnverifiable",
  POLICY_PARTICIPANT_NOTIFICATION_REQUIRED: "notes.meeting.participantNoticeRefused",
  POLICY_EXTERNAL_ATTENDEES_STOPPED: "notes.meeting.externalAttendeesStopped",
  AUDIO_PURPOSE_REQUIRED: "notes.meeting.restrictedByOrg",
  POLICY_UNRESOLVABLE: "common.policyUnresolved",
  POLICY_MODEL_BLOCKED: LOCAL_MODEL_REFUSAL_MESSAGE_KEYS.POLICY_MODEL_BLOCKED,
  POLICY_LOCAL_MODE_BLOCKED: LOCAL_MODEL_REFUSAL_MESSAGE_KEYS.POLICY_LOCAL_MODE_BLOCKED,
  POLICY_APP_VERSION_BLOCKED: LOCAL_MODEL_REFUSAL_MESSAGE_KEYS.POLICY_APP_VERSION_BLOCKED,
  // Main ended a running recording because the policy couldn't be checked.
  policyUnresolvedStop: "notes.meeting.stoppedPolicyUnresolved",
  // The main process ended the recording because it belonged to the previous account.
  accountChanged: "notes.meeting.stoppedAccountChanged",
  // An enterprise recording ended because the active workspace changed.
  workspaceChanged: "notes.meeting.stoppedWorkspaceChanged",
  missingSelfHostedUrl: "notes.actions.errors.noEndpoint",
  invalidSelfHostedUrl: "hooks.audioRecording.errorDescriptions.customEndpointInvalid",
  unsupportedProvider: "notes.meeting.unsupportedProvider",
  noProviderSelected: "notes.meeting.noProviderSelected",
  // The connection retries ran out while the note wasn't open to say so in place.
  connectionStartFailed: "notes.editor.connectionStartFailed",
  signInRequired: "notes.meeting.signInRequired",
  // Mid-recording, so no Sign in action: signing in reloads this window and the recording with it.
  signInExpired: "notes.meeting.signInExpired",
  // The API refuses a new OpenWhispr Cloud meeting past the plan's monthly hours.
  meetingLimitReached: "notes.meeting.meetingLimitReached",
};

// Whether the Input 2 prompt is on screen (see the effect that shows it).
let micInput2PromptOpen = false;

const openPlansBilling = () => void window.electronAPI?.openSettingsSection?.("plansBilling");

export default function MeetingRecordingMount(): ReactElement | null {
  const request = useMeetingModelRecovery((state) => state.request);
  const participantNoticePrompt = useMeetingParticipantNotice((state) => state.prompt);
  const { t } = useTranslation();
  const { toast, dismiss } = useToast();
  const policy = usePolicySnapshot();
  const meetingDenied = isAudioFeatureDenied(policy, "meeting");
  const isRecording = useMeetingRecordingStore((s) => s.isRecording);
  const isTranscribing = useMeetingRecordingStore((s) => s.isTranscribing);
  const error = useMeetingRecordingStore((s) => s.error);
  const errorNonce = useMeetingRecordingStore((s) => s.errorNonce);
  const systemAudioSilentWarning = useMeetingRecordingStore((s) => s.systemAudioSilentWarning);
  const localTranscriptionLaggingWarning = useMeetingRecordingStore(
    (s) => s.localTranscriptionLaggingWarning
  );
  const systemAudioInterrupted = useMeetingRecordingStore((s) => s.systemAudioInterrupted);
  const systemAudioInterruptedNonce = useMeetingRecordingStore(
    (s) => s.systemAudioInterruptedNonce
  );
  const micCaptureStatus = useMeetingRecordingStore((s) => s.micCaptureStatus);
  const micInput2Suggested = useMeetingRecordingStore((s) => s.micInput2Suggested);
  useEffect(() => {
    if (isRecording && meetingDenied) void stopRecordingForPolicy();
  }, [isRecording, meetingDenied]);
  const wasMicUnavailable = useRef(false);
  const wasSystemAudioSilent = useRef(false);
  const lastDeliveredErrorNonce = useRef(0);

  useEffect(() => {
    primeMeetingWorklet();
  }, []);

  useEffect(() => {
    // Main stops a recording when its meeting ends, and when a start for
    // another meeting takes over.
    const stopOnRequest = (reason: MeetingStopReason) => (request: { sessionId?: unknown }) => {
      requestMeetingRecordingStop(
        request,
        (sessionId) => stopRecording(sessionId, reason),
        (error, sessionId) => {
          logger.error(
            "Requested meeting stop failed; recording is still running",
            { error: error instanceof Error ? error.message : String(error), sessionId, reason },
            "meeting"
          );
        }
      );
    };
    const unsubscribeAutoEnd = window.electronAPI?.onMeetingAutoEndRequested?.(
      stopOnRequest("auto-end")
    );
    const unsubscribeStop = window.electronAPI?.onMeetingStopRequested?.(stopOnRequest("user"));

    return () => {
      unsubscribeAutoEnd?.();
      unsubscribeStop?.();
    };
  }, []);

  // Crash-safety net moved out of the notes view: it must keep running when
  // the user switches views mid-recording.
  useEffect(() => {
    if (!isTranscribing) return;

    const interval = setInterval(() => void persistLiveTranscript({ periodic: true }), 30_000);

    return () => clearInterval(interval);
  }, [isTranscribing]);

  useEffect(() => {
    if (!error || errorNonce === lastDeliveredErrorNonce.current) return;
    lastDeliveredErrorNonce.current = errorNonce;
    const [sentinel, argument] = error.split(":");
    const errorKey = sentinel === "managedConfig" ? argument : MEETING_ERROR_KEYS[sentinel];
    const needsSignIn = sentinel === "signInRequired";
    const isBusyNotice = sentinel === "recordingInAnotherNote";
    const overMeetingLimit = sentinel === "meetingLimitReached";
    const message = errorKey ? t(errorKey, { provider: argument }) : error;
    toast({
      title: isBusyNotice ? message : t("notes.meeting.title"),
      description: isBusyNotice ? undefined : message,
      variant: isBusyNotice ? "default" : "destructive",
      duration: needsSignIn || overMeetingLimit || sentinel === "signInExpired" ? 8000 : undefined,
      actions: needsSignIn
        ? [{ label: t("common.signIn"), onClick: requestSignIn }]
        : overMeetingLimit
          ? [{ label: t("sidebar.viewPlans"), onClick: openPlansBilling }]
          : isLocalChoiceRefusal(sentinel)
            ? providerErrorActions({ settingsTarget: "noteRecording" }, t)
            : undefined,
    });
    // errorNonce re-fires this toast when the same error repeats back-to-back.
  }, [error, errorNonce, toast, t]);

  // The limit never cuts a meeting off; main says so once the meeting that used
  // up the month's cloud hours has stopped.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onMeetingLimitReached?.(() => {
      toast({
        title: t("notes.meeting.meetingHoursUsedUp.title"),
        description: t("notes.meeting.meetingHoursUsedUp.description"),
        duration: 8000,
        actions: [{ label: t("sidebar.viewPlans"), onClick: openPlansBilling }],
      });
    });
    return () => unsubscribe?.();
  }, [toast, t]);

  // The store latches this once per recording; the ref keeps dependency
  // changes (e.g. a language switch recreating `t`) from re-firing the toast.
  useEffect(() => {
    if (!systemAudioSilentWarning) {
      wasSystemAudioSilent.current = false;
      return;
    }
    if (wasSystemAudioSilent.current) return;
    wasSystemAudioSilent.current = true;
    toast({
      title: t("notes.meeting.systemAudioSilent.title"),
      description: t("notes.meeting.systemAudioSilent.description"),
      duration: 8000,
    });
  }, [systemAudioSilentWarning, toast, t]);

  // The store latches this once per recording, and only while Note Recording
  // streams Input 1 and the user hasn't turned the suggestion down. It stays
  // until the user answers, closes it, switches channel, or the recording
  // stops: nothing switches on its own. Only the store closes it, never this
  // effect's cleanup, and the open flag lives outside the component so route
  // remounts keep the prompt up without duplicating it.
  useEffect(() => {
    if (!isRecording || !micInput2Suggested || micInput2PromptOpen) return;
    micInput2PromptOpen = true;
    const toastId = toast({
      title: t("notes.meeting.micInput2.title"),
      description: t("notes.meeting.micInput2.description"),
      duration: 0,
      actions: [
        { label: t("notes.meeting.micInput2.switch"), onClick: acceptMicInput2Suggestion },
        { label: t("notes.meeting.micInput2.keep"), onClick: dismissMicInput2Suggestion },
      ],
      onClose: () => useMeetingRecordingStore.setState({ micInput2Suggested: false }),
    });
    const unsubscribe = useMeetingRecordingStore.subscribe((next) => {
      if (next.isRecording && next.micInput2Suggested) return;
      unsubscribe();
      micInput2PromptOpen = false;
      dismiss(toastId);
    });
  }, [isRecording, micInput2Suggested, toast, dismiss, t]);

  useEffect(() => {
    const deliverInterruption = (): void => {
      const state = useMeetingRecordingStore.getState();
      if (!state.isRecording || !state.systemAudioInterrupted) {
        return;
      }
      if (
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        state.systemAudioInterruptedDeliveredNonce === state.systemAudioInterruptedNonce
      )
        return;

      const interruption = state.systemAudioInterrupted;
      let key = "notes.meeting.systemAudioStopped";
      if (interruption.recovering) {
        key = "notes.meeting.systemAudioInterrupted";
      } else if (interruption.reason === "gone_quiet") {
        key = "notes.meeting.systemAudioQuiet";
      }
      const sessionId = getActiveRecordingSessionId();
      const toastId = toast({
        title: t(`${key}.title`),
        description: t(`${key}.description`),
        duration: interruption.recovering ? 8000 : 0,
        actions:
          key === "notes.meeting.systemAudioStopped" && sessionId
            ? [
                {
                  label: t("notes.editor.stop"),
                  // The warning closes once the recording stops, below.
                  dismissOnClick: false,
                  onClick: async (): Promise<void> => {
                    await stopRecording(sessionId);
                  },
                },
              ]
            : undefined,
      });
      // The provider survives route changes. Keep its warning until the
      // recording stops or a newer interruption supersedes it, even unmounted.
      const unsubscribe = useMeetingRecordingStore.subscribe((next) => {
        if (
          !next.isRecording ||
          !next.systemAudioInterrupted ||
          next.systemAudioInterruptedNonce !== state.systemAudioInterruptedNonce
        ) {
          dismiss(toastId);
          unsubscribe();
        }
      });
      // Keep delivery state outside this component: routes may unmount it
      // while the recording and interruption listener continue running.
      useMeetingRecordingStore.setState({
        systemAudioInterruptedDeliveredNonce: state.systemAudioInterruptedNonce,
      });
    };
    const deliverLocalLagWarning = (): void => {
      const state = useMeetingRecordingStore.getState();
      if (
        !state.isRecording ||
        !state.localTranscriptionLaggingWarning ||
        state.localTranscriptionLaggingWarningDelivered
      ) {
        return;
      }
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;

      let unsubscribe: (() => void) | undefined;
      const toastId = toast({
        title: t("notes.meeting.localTranscriptionLagging.title"),
        description: t("notes.meeting.localTranscriptionLagging.description"),
        duration: 8000,
        actions: providerErrorActions({ settingsTarget: "noteRecording" }, t),
        onSettled: () => unsubscribe?.(),
      });
      unsubscribe = useMeetingRecordingStore.subscribe((next) => {
        if (!next.isRecording || !next.localTranscriptionLaggingWarning) {
          unsubscribe?.();
          dismiss(toastId);
        }
      });
      useMeetingRecordingStore.setState({ localTranscriptionLaggingWarningDelivered: true });
    };
    const deliverVisibleWarnings = (): void => {
      deliverInterruption();
      deliverLocalLagWarning();
    };
    deliverVisibleWarnings();
    document.addEventListener("visibilitychange", deliverVisibleWarnings);
    window.addEventListener("focus", deliverVisibleWarnings);
    return (): void => {
      document.removeEventListener("visibilitychange", deliverVisibleWarnings);
      window.removeEventListener("focus", deliverVisibleWarnings);
    };
  }, [
    isRecording,
    systemAudioInterrupted,
    systemAudioInterruptedNonce,
    localTranscriptionLaggingWarning,
    toast,
    dismiss,
    t,
  ]);

  useEffect(() => {
    if (micCaptureStatus === "unavailable" && !wasMicUnavailable.current) {
      wasMicUnavailable.current = true;
      toast({
        title: t("hooks.audioRecording.micDisconnected.title"),
        description: t("hooks.audioRecording.micDisconnected.meetingDescription"),
        variant: "default",
      });
    } else if (micCaptureStatus === "active" && wasMicUnavailable.current) {
      wasMicUnavailable.current = false;
      toast({
        title: t("hooks.audioRecording.micRestored.title"),
        description: t("hooks.audioRecording.micRestored.description"),
        variant: "default",
      });
    } else if (micCaptureStatus === "inactive") {
      wasMicUnavailable.current = false;
    }
  }, [micCaptureStatus, toast, t]);

  useEffect(() => {
    if (!isRecording) return;

    const buf = { current: null };
    let timer: ReturnType<typeof setInterval> | undefined;
    let smoothed = 0;
    let lastPublishedLevel = 0;
    const sample = () => {
      const analyser = getMicAnalyser();
      const rms = analyser ? analyserRms(analyser, buf, { windowSeconds: 0 }) : 0;
      smoothed = EMA_PREV * smoothed + (1 - EMA_PREV) * rms;
      const level = smoothed < MIC_LEVEL_ZERO_FLOOR ? 0 : Math.min(1, smoothed);
      if (
        Math.abs(level - lastPublishedLevel) >= MIC_LEVEL_PUBLISH_EPSILON ||
        (level === 0 && lastPublishedLevel !== 0)
      ) {
        lastPublishedLevel = level;
        useMeetingRecordingStore.setState({ currentMicLevel: level });
      }
    };

    // Only the meter needs these samples. Capture and transcription continue
    // independently while the control panel is hidden.
    const stop = () => {
      clearInterval(timer);
      smoothed = lastPublishedLevel = 0;
      useMeetingRecordingStore.setState({ currentMicLevel: 0 });
    };
    let panelVisible = true;
    const syncVisibility = () => {
      stop();
      if (!panelVisible || document.visibilityState === "hidden") return;
      timer = setInterval(sample, MIC_LEVEL_PUBLISH_INTERVAL_MS);
    };
    syncVisibility();
    const unsubscribe = window.electronAPI?.onControlPanelVisibilityChanged?.((visible) => {
      panelVisible = visible;
      syncVisibility();
    });
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      unsubscribe?.();
      document.removeEventListener("visibilitychange", syncVisibility);
      stop();
    };
  }, [isRecording]);

  const toastRef = useRef(toast);
  toastRef.current = toast;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    const api = window.electronAPI;
    const unsubscribePrompt = api?.onMeetingParticipantNoticePrompt?.((prompt) => {
      showParticipantNoticePrompt(prompt);
    });
    const unsubscribeDismiss = api?.onMeetingParticipantNoticeDismiss?.(({ sessionId }) => {
      dismissParticipantNoticePrompt(sessionId);
    });
    const unsubscribeStatus = api?.onMeetingParticipantNoticeStatus?.((status) => {
      updateParticipantNoticeStatus(status);
    });
    const unsubscribePosted = api?.onMeetingParticipantNoticePosted?.(({ client }) => {
      const clientLabel =
        client === "zoom" ? "Zoom" : client === "teams" ? "Microsoft Teams" : null;
      toastRef.current({
        title: clientLabel
          ? tRef.current("notes.meeting.participantNoticePostedInClient", { client: clientLabel })
          : tRef.current("notes.meeting.participantNoticePosted"),
        variant: "default",
      });
    });
    return () => {
      unsubscribePrompt?.();
      unsubscribeDismiss?.();
      unsubscribeStatus?.();
      unsubscribePosted?.();
      cancelActiveParticipantNoticePrompt();
    };
  }, []);

  return (
    <>
      {request ? (
        <Suspense fallback={null}>
          <MeetingModelRecoveryDialog key={request.sessionId} request={request} />
        </Suspense>
      ) : null}
      {participantNoticePrompt ? (
        <Suspense fallback={null}>
          <MeetingParticipantNoticeDialog
            key={`${participantNoticePrompt.sessionId}:${participantNoticePrompt.reason}`}
            prompt={participantNoticePrompt}
          />
        </Suspense>
      ) : null}
    </>
  );
}
