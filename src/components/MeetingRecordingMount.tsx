import { lazy, Suspense, useEffect, useRef, type ReactElement } from "react";
import { useMeetingModelRecovery } from "../stores/meetingModelRecovery";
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
  useMeetingRecordingStore,
} from "../stores/meetingRecordingStore";
import { requestMeetingRecordingStop } from "../helpers/meetingRecordingSession";
import logger from "../utils/logger";
import { providerErrorActions } from "../utils/describeProviderError";
import type { MeetingStopReason } from "../types/electron";

const MeetingModelRecoveryDialog = lazy(() =>
  import("./notes/MeetingModelRecoveryDialog").then((module) => ({
    default: module.MeetingModelRecoveryDialog,
  }))
);

const EMA_PREV = 0.5;
const EMA_NEXT = 0.5;
const MIC_LEVEL_PUBLISH_INTERVAL_MS = 60;
const MIC_LEVEL_PUBLISH_EPSILON = 0.005;
const MIC_LEVEL_ZERO_FLOOR = 0.001;

// Sentinel errors set by meetingRecordingStore, translated at display time.
// A sentinel may carry one argument after a colon, e.g. `unsupportedProvider:groq`.
// `managedConfig:<key>` carries a translation key as its argument.
// Anything that is not a sentinel reaches the toast unchanged.
const MEETING_ERROR_KEYS: Record<string, string> = {
  partialTranscript: "notes.upload.partialWarning",
  sarvamCredentialChanged: "notes.meeting.stoppedSarvamKeyChanged",
  // Record was pressed on a note that was deleted or can't be read any more.
  noteUnavailable: "notes.meeting.noteUnavailable",
  recordingInAnotherNote: "notes.meeting.recordingInAnotherNote",
  missingSelfHostedUrl: "notes.actions.errors.noEndpoint",
  invalidSelfHostedUrl: "hooks.audioRecording.errorDescriptions.customEndpointInvalid",
  unsupportedProvider: "notes.meeting.unsupportedProvider",
  noProviderSelected: "notes.meeting.noProviderSelected",
  // The connection retries ran out while the note wasn't open to say so in place.
  connectionStartFailed: "notes.editor.connectionStartFailed",
};

// Whether the Input 2 prompt is on screen (see the effect that shows it).
let micInput2PromptOpen = false;

export default function MeetingRecordingMount(): ReactElement | null {
  const request = useMeetingModelRecovery((state) => state.request);
  const { t } = useTranslation();
  const { toast, dismiss } = useToast();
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

    const interval = setInterval(() => void persistLiveTranscript(), 30_000);

    return () => clearInterval(interval);
  }, [isTranscribing]);

  useEffect(() => {
    if (!error || errorNonce === lastDeliveredErrorNonce.current) return;
    lastDeliveredErrorNonce.current = errorNonce;
    const [sentinel, argument] = error.split(":");
    const errorKey = sentinel === "managedConfig" ? argument : MEETING_ERROR_KEYS[sentinel];
    const isBusyNotice = sentinel === "recordingInAnotherNote";
    const message = errorKey ? t(errorKey, { provider: argument }) : error;
    toast({
      title: isBusyNotice ? message : t("notes.meeting.title"),
      description: isBusyNotice ? undefined : message,
      variant: isBusyNotice ? "default" : "destructive",
    });
    // errorNonce re-fires this toast when the same error repeats back-to-back.
  }, [error, errorNonce, toast, t]);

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

    let rafId = 0;
    let smoothed = 0;
    let lastPublishedLevel = 0;
    let lastPublishedAt = 0;
    let buf = new Float32Array(256);

    const tick = (now: number) => {
      const analyser = getMicAnalyser();
      if (analyser) {
        if (buf.length !== analyser.fftSize) {
          buf = new Float32Array(analyser.fftSize);
        }
        analyser.getFloatTimeDomainData(buf);
        let sumSquares = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = buf[i];
          sumSquares += v * v;
        }
        const rms = Math.sqrt(sumSquares / buf.length);
        smoothed = EMA_PREV * smoothed + EMA_NEXT * rms;
        const clamped = smoothed < MIC_LEVEL_ZERO_FLOOR ? 0 : smoothed > 1 ? 1 : smoothed;
        if (
          now - lastPublishedAt >= MIC_LEVEL_PUBLISH_INTERVAL_MS &&
          (Math.abs(clamped - lastPublishedLevel) >= MIC_LEVEL_PUBLISH_EPSILON ||
            (clamped === 0 && lastPublishedLevel !== 0))
        ) {
          lastPublishedAt = now;
          lastPublishedLevel = clamped;
          useMeetingRecordingStore.setState({ currentMicLevel: clamped });
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      useMeetingRecordingStore.setState({ currentMicLevel: 0 });
    };
  }, [isRecording]);

  return request ? (
    <Suspense fallback={null}>
      <MeetingModelRecoveryDialog key={request.sessionId} request={request} />
    </Suspense>
  ) : null;
}
