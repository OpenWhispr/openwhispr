import {
  captureInferenceOwner,
  DICTATION_INFERENCE_SCOPES,
  getManagedScopeResolution,
  inferenceRoutingKey,
  refreshEnterpriseIdentityForUse,
  subscribeInferenceRouteChange,
  useEnterpriseIdentityStore,
} from "../stores/enterpriseIdentityStore";
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { hasEnabledAppRules, toMainProcessRuleMatchers } from "../config/toneStyle";
import AudioManager from "../helpers/audioManager";
import logger from "../utils/logger";
import { playStartCue, playStopCue } from "../utils/dictationCues";
import { getSettings } from "../stores/settingsStore";
import { expandSnippetsWithRuntimeContext } from "../utils/snippetRuntimeContext";
import { standaloneSnippetTrigger } from "../utils/snippets";
import { getRecordingErrorTitle, getRecordingErrorDescription } from "../utils/recordingErrors";
import { providerErrorActions, providerErrorToastProps } from "../utils/describeProviderError";
import {
  findTransformById,
  getTransformDisplayName,
  mapTransformCaptureFailure,
} from "../helpers/transforms";
import { runTransformOnText } from "../services/runTransform";
import {
  clearAccessibilitySkipped,
  isAccessibilitySkipped,
  isPastePermissionNoticeDismissed,
  dismissPastePermissionNotice,
} from "../utils/permissions";
import { getCachedPlatform } from "../utils/platform";
import { usesAppControlPicker } from "../utils/macAppControl";
import { UPGRADE_PROMPT_TARGET } from "../helpers/settingsTargets.js";
import { needsSttConfigBeforeStart } from "../helpers/sttConfigPolicy";
import { FOURIER_PREFERENCE_PREFIX } from "../helpers/fourierPilotSelection";
import { holdsAudioUntilConnected, isByokAssemblyAiStream } from "../helpers/transcriptionFallback";
import {
  effectiveLocalHistoryEnabled,
  isAgentAllowed,
  isLocalChoiceRefusal,
  isScreenContextAllowed,
  isTranscriptionContextAllowed,
  transcriptionChoiceRefusal,
} from "../stores/policyRules";
import {
  allowsPersonalDictationCleanup,
  getManagedTranscriptionResolution,
  isManagedTranscriptionActive,
} from "../services/managedTranscription";
import { usePolicyStore } from "../stores/policyStore";
import { getOnboardingDemoKind } from "../utils/onboardingDemo";
import {
  buildLiveTranscriptionPreview,
  shouldShowStreamingPreview,
} from "../utils/transcriptionPreview";
import { canStartDictation as isManagerReady } from "../utils/dictationReadiness";
import { recordCleanupFailure } from "../stores/cleanupFailureStore";
import { describeTransformError } from "../utils/describeTransformError";
import { subscribeAccountBoundary, subscribeAuthBoundary } from "../lib/authRequestContext";
import { readStoredAccountScopeUserId } from "../lib/authAccountScope";
import { executeRetrySavedTranscription } from "../helpers/retrySavedTranscription";

// Maps a failed selection-replacement code to its `selectionEditing.*` toast
// detail key; unlisted codes fall back to the generic "unavailable" message.
const SELECTION_EDIT_DETAIL_KEY_BY_CODE = {
  target_changed: "changed",
  selection_changed: "changed",
  session_expired: "expired",
  paste_failed: "pasteFailed",
  wl_copy_missing: "wlCopyMissing",
  wl_copy_failed: "wlCopyFailed",
};
// Pastes held back because Wayland apps can't read the text yet (#2621).
const WAYLAND_CLIPBOARD_REASON_KEYS = {
  "wl-copy-missing": "wlCopyMissing",
  "wl-copy-failed": "wlCopyFailed",
};
// `transforms.errors.*` copy for a selection a transform couldn't read.
const TRANSFORM_CAPTURE_KEYS = {
  empty_selection: "selectTextFirst",
  too_large: "selectionTooLarge",
  target_changed: "targetChanged",
  accessibility_unavailable: "accessibilityUnavailable",
  modifiers_held: "modifiersHeld",
  capture_failed: "captureFailed",
};
// Why a finished rewrite didn't replace the selection. Retry pastes it again where
// what held it back can clear.
const REWRITE_NOT_PASTED = {
  target_changed: { messageKey: "transforms.errors.targetChanged" },
  selection_changed: { messageKey: "transforms.errors.targetChanged" },
  modifiers_held: { messageKey: "transforms.errors.heldKeys", canRetry: true },
  wl_copy_missing: {
    messageKey: "hooks.audioRecording.selectionEditing.wlCopyMissing",
    canRetry: true,
  },
  wl_copy_failed: {
    messageKey: "hooks.audioRecording.selectionEditing.wlCopyFailed",
    canRetry: true,
  },
};
const DEMO_AUDIO_LEVEL_INTERVAL_MS = 80;
const EXCLUSIVE_MODE_STEPS_DURATION_MS = 15000;

function isDictationRecordingAllowed(policyState = usePolicyStore.getState()) {
  return (
    isManagedTranscriptionActive() ||
    isTranscriptionContextAllowed(
      policyState,
      getSettings(),
      "dictation",
      allowsPersonalDictationCleanup
    )
  );
}

// Fetches the STT config for whoever is signed in now. An answer that arrives
// after invalidateSttConfig (an auth change, or a FEATURE_NOT_ENABLED refusal)
// may be out of date, so it is dropped. Resolves true when the config was
// installed; a failed fetch is logged and resolves false.
async function loadSttConfig(manager) {
  const generation = manager.sttConfigGeneration;
  try {
    const config = await window.electronAPI.getSttConfig?.();
    if (!config?.success || manager.sttConfigGeneration !== generation) return false;
    manager.setSttConfig(config);
    return true;
  } catch (error) {
    logger.warn("STT config fetch failed", { error: error?.message });
    return false;
  }
}

// Short enough that a dictation which goes ahead still keeps the opening words
// buffered while it waited (PRE_ROLL_MAX_AGE_MS, 2 s from the mic opening).
const CLOUD_LIMIT_CHECK_TIMEOUT_MS = 1200;

// Transcription on OpenWhispr Cloud, routed as processAudio routes a recording.
function usesOpenWhisprCloudTranscription() {
  const settings = getSettings();
  return (
    !getManagedTranscriptionResolution() &&
    !settings.useLocalWhisper &&
    settings.cloudTranscriptionMode === "openwhispr" &&
    settings.isSignedIn
  );
}

// "reached" or "clear", or "unknown" when the API gave no answer in time. Only
// "reached" holds a dictation back.
async function readCloudLimit() {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, CLOUD_LIMIT_CHECK_TIMEOUT_MS, null);
  });
  try {
    const usage = await Promise.race([window.electronAPI?.cloudUsage?.(), timeout]);
    if (!usage?.success) return "unknown";
    return !usage.isSubscribed && usage.limit > 0 && usage.wordsUsed >= usage.limit
      ? "reached"
      : "clear";
  } catch (error) {
    logger.warn("Cloud usage check failed", { error: error?.message });
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

export const useAudioRecording = (toast, options = {}) => {
  // A new translator must not tear down a live mic or detach a pending transcript.
  const { t: translate } = useTranslation();
  const translateRef = useRef(translate);
  useLayoutEffect(() => {
    translateRef.current = translate;
  }, [translate]);
  const t = useCallback((...args) => translateRef.current(...args), []);

  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  // The audio manager settles processing before the transcript is pasted; the
  // hook keeps the pill in processing until the paste attempt has settled (a
  // Linux paste can wait up to 1.5 s for held modifier keys). Main is never told:
  // it drops dictation hotkeys while processing, and the next dictation may start
  // while a paste is still waiting.
  const [isPasting, setIsPasting] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isAssistantVoice, setIsAssistantVoice] = useState(false);
  const [isPreparing, setIsPreparing] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [micCaptureStatus, setMicCaptureStatus] = useState("inactive");
  const [transcript, setTranscript] = useState("");
  const [partialTranscript, setPartialTranscript] = useState("");
  const audioManagerRef = useRef(null);
  const startLockRef = useRef(false);
  // The transform reading the selection or waiting for its rewrite:
  // `{ getName, attempt, controller, sessionId }`.
  const activeTransformRef = useRef(null);
  // The agent window holds the microphone while it records. Starts from the
  // pill or its menu never pass main's hotkey guard, so they check this.
  const agentRecordingRef = useRef(false);
  const stopRequestedDuringStartRef = useRef(false);
  const startEffectsOnReportRef = useRef(false);
  const startCuePendingRef = useRef(false);
  const pushForceStoppedRef = useRef(false);
  const stopLockRef = useRef(false);
  const preparationGenerationRef = useRef(0);
  const mediaSessionIdRef = useRef(null);
  const dictationErrorGenerationRef = useRef(0);
  const wasRecordingRef = useRef(false);
  const pastesInFlightRef = useRef(0);
  const clipboardNoticeShownRef = useRef(false);
  const notifiedUnauthorizedAppsRef = useRef(new Set());
  const wasMicUnavailableRef = useRef(false);
  const demoKindRef = useRef("dictation");
  const onDemoEventRef = useRef(options.onDemoEvent);
  const reportedLifecycleRef = useRef(null);
  const recordingAttemptRef = useRef(null);
  // This window has seen the weekly Cloud limit used up, so a batch dictation
  // checks before recording one the API would refuse.
  const cloudLimitSeenRef = useRef(false);
  const lastStartOptionsRef = useRef({
    voiceAgentRequested: false,
    translationRequested: false,
  });
  const {
    onToggle,
    onOnboardingAssistantCommand,
    dismissDictationError,
    onDictationError,
    onShowTranscript,
    onDemoEvent,
  } = options;

  useEffect(
    () => () => {
      dictationErrorGenerationRef.current += 1;
    },
    []
  );

  useEffect(() => {
    onDemoEventRef.current = onDemoEvent;
  }, [onDemoEvent]);

  useEffect(
    () =>
      window.electronAPI?.onAgentRecordingChanged?.((recording) => {
        agentRecordingRef.current = recording;
      }),
    []
  );

  // Read through a ref so a re-render never tears down the AudioManager
  // (the mount effect below must not depend on this callback).
  const onOnboardingAssistantCommandRef = useRef(onOnboardingAssistantCommand);
  useEffect(() => {
    onOnboardingAssistantCommandRef.current = onOnboardingAssistantCommand;
  });
  const onShowTranscriptRef = useRef(onShowTranscript);
  useEffect(() => {
    onShowTranscriptRef.current = onShowTranscript;
  });

  const reportLifecycle = useCallback((state, attempt = recordingAttemptRef.current) => {
    if (
      !attempt ||
      attempt !== recordingAttemptRef.current ||
      (attempt.abandoned && state === "recording")
    ) {
      return Promise.resolve(false);
    }
    if (reportedLifecycleRef.current === state) return attempt.admission;
    reportedLifecycleRef.current = state;
    const voiceAgentRequested = audioManagerRef.current?.voiceAgentRequested === true;
    const reply = Promise.resolve()
      .then(() =>
        window.electronAPI?.dictationLifecycleStateChanged?.(state, attempt.id, voiceAgentRequested)
      )
      .then((accepted) => accepted === true)
      .catch((error) => {
        logger.warn("Dictation lifecycle request failed", { error: error?.message });
        return false;
      });
    if (state === "idle") recordingAttemptRef.current = null;
    return reply;
  }, []);

  const startMediaPauseSession = useCallback(() => {
    if (mediaSessionIdRef.current || !getSettings().pauseMediaOnDictation) return;
    const sessionId = crypto.randomUUID();
    mediaSessionIdRef.current = sessionId;
    window.electronAPI?.pauseMediaPlayback?.(sessionId);
  }, []);

  const endMediaPauseSession = useCallback(() => {
    const sessionId = mediaSessionIdRef.current;
    if (!sessionId) return;
    mediaSessionIdRef.current = null;
    window.electronAPI?.resumeMediaPlayback?.(sessionId, getSettings().pauseMediaOnDictation);
  }, []);

  const reserveRecording = useCallback(() => {
    if (recordingAttemptRef.current) {
      // Main keeps a cancelled attempt until its mic open settles and refuses
      // any other id, so a new press takes it over. The cancelled flow stays
      // stale through its preparation generation, while the takeover captures
      // the current inference route owner.
      recordingAttemptRef.current.abandoned = false;
      recordingAttemptRef.current.sameOwner = captureInferenceOwner(DICTATION_INFERENCE_SCOPES);
      return recordingAttemptRef.current;
    }
    const attempt = {
      id: crypto.randomUUID(),
      abandoned: false,
      admission: null,
      sameOwner: captureInferenceOwner(DICTATION_INFERENCE_SCOPES),
    };
    recordingAttemptRef.current = attempt;
    reportedLifecycleRef.current = null;
    attempt.admission = reportLifecycle("preparing", attempt);
    return attempt;
  }, [reportLifecycle]);

  const reportManagerLifecycle = useCallback(
    (manager, attempt = recordingAttemptRef.current) => {
      const state = manager.getState();
      return reportLifecycle(
        state.isRecording
          ? "recording"
          : state.isProcessing
            ? "processing"
            : startLockRef.current || state.isPreparing
              ? "preparing"
              : "idle",
        attempt
      );
    },
    [reportLifecycle]
  );

  const settleTransform = useCallback(() => {
    const { attempt } = activeTransformRef.current;
    activeTransformRef.current = null;
    window.electronAPI?.unregisterCancelHotkey?.();
    setIsProcessing(false);
    reportLifecycle("idle", attempt);
  }, [reportLifecycle]);

  const cancelTransform = useCallback(() => {
    const transform = activeTransformRef.current;
    if (!transform) return false;
    transform.controller.abort();
    transform.attempt.abandoned = true;
    settleTransform();
    return true;
  }, [settleTransform]);

  // Every weekly Cloud limit pill: a notice rather than a failure, offering the
  // limit dialog where the user is in place of a Retry the limit would refuse.
  const showCloudLimitPill = useCallback(
    (description) => {
      dictationErrorGenerationRef.current += 1;
      toast({
        title: t("upgradePrompt.weeklyLimit"),
        description,
        variant: "default",
        presentation: "dictation-error",
        actions: [
          {
            label: t("hooks.audioRecording.errorActions.upgrade"),
            onClick: () => void window.electronAPI?.openSettingsSection?.(UPGRADE_PROMPT_TARGET),
          },
        ],
      });
    },
    [t, toast]
  );

  // A replacement manager is idle even if its predecessor is still stopping
  // the shared provider. Apply the same guard to warmup, preparation and start.
  const canStartDictation = useCallback(
    (state) => !stopLockRef.current && isManagerReady(state),
    []
  );

  const performStartRecording = useCallback(
    async ({ voiceAgentRequested = false, translationRequested = false } = {}) => {
      if (startLockRef.current || activeTransformRef.current) return false;
      lastStartOptionsRef.current = { voiceAgentRequested, translationRequested };
      startLockRef.current = true;
      stopRequestedDuringStartRef.current = false;
      pushForceStoppedRef.current = false;
      let recordingStarted = false;
      const manager = audioManagerRef.current;
      let attempt = null;
      try {
        if (!manager || agentRecordingRef.current) return false;
        let policyState = usePolicyStore.getState();
        if (!isDictationRecordingAllowed(policyState)) {
          const refusal = transcriptionChoiceRefusal(policyState, getSettings(), "dictation");
          toast({
            title: t(refusal?.messageKey ?? "common.managedByOrg"),
            variant: "default",
            ...(refusal ? { actions: providerErrorActions(refusal, t) } : {}),
          });
          return false;
        }
        if (voiceAgentRequested && !isAgentAllowed(policyState)) {
          toast({ title: t("common.managedByOrg"), variant: "default" });
          return false;
        }

        if (!canStartDictation(manager.getState())) return false;

        const preparationGeneration = ++preparationGenerationRef.current;
        attempt = reserveRecording();
        const current = () =>
          recordingAttemptRef.current === attempt &&
          audioManagerRef.current === manager &&
          preparationGeneration === preparationGenerationRef.current &&
          attempt.sameOwner() &&
          !attempt.abandoned;
        setIsStopping(false);
        setIsPreparing(true);
        // Preserve the requested identity while Windows is still opening the
        // microphone; AudioManager confirms the same value once recording.
        setIsAssistantVoice(voiceAgentRequested);
        if (!(await attempt.admission) || !current()) return false;
        const refresh = refreshEnterpriseIdentityForUse();
        if (refresh) {
          try {
            await refresh;
          } catch (error) {
            if (error?.name === "AbortError") return false;
            throw error;
          }
          policyState = usePolicyStore.getState();
          if (
            !current() ||
            !isDictationRecordingAllowed(policyState) ||
            (voiceAgentRequested && !isAgentAllowed(policyState))
          )
            return false;
        }

        // Both routes reuse the prepared mic. Batch dictation buffers pre-roll
        // once audio arrives, and streaming starts collecting PCM in its worklet.
        void Promise.resolve(manager.prepareMicCapture?.())
          .catch((error) => logger.warn("Mic preparation failed", { error: error?.message }))
          .finally(() => reportManagerLifecycle(manager, attempt));

        // The floating dictation panel never takes focus, so the foreground app
        // is still the user's actual editing target here. Refresh it for
        // recordings started from the pill itself as well as from global
        // hotkeys; otherwise paste can reactivate a stale target from the
        // preceding dictation.
        try {
          await window.electronAPI.captureDictationTarget?.();
        } catch (error) {
          logger.warn("Failed to refresh dictation target", { error: error?.message });
        }
        if (!current()) return false;

        demoKindRef.current = getOnboardingDemoKind(voiceAgentRequested);
        audioManagerRef.current.setVoiceAgentRequested(voiceAgentRequested);
        audioManagerRef.current.setTranslationRequested(translationRequested);
        if (voiceAgentRequested) {
          logger.info(
            "Voice agent recording start",
            { screenContextEnabled: !!getSettings().voiceAgentScreenContext },
            "reasoning"
          );
        }
        // getSettings() already reflects a managed policy that forces the
        // setting off; the predicate additionally fails closed while the
        // policy is still loading or errored.
        if (
          voiceAgentRequested &&
          getSettings().voiceAgentScreenContext &&
          isScreenContextAllowed(policyState)
        ) {
          audioManagerRef.current.beginScreenContextCapture();
        }

        // The selection to edit is whatever was highlighted at press time, so
        // read it now: it resolves while the user speaks instead of adding a
        // round trip after transcription.
        if (voiceAgentRequested) {
          audioManagerRef.current.beginSelectionCapture();
        }

        // Tone & Style / app rules identify the focused app while the user speaks,
        // for cleanup, per-app overrides, and in-place selection edits.
        const toneSettings = getSettings();
        const hasRules = hasEnabledAppRules(toneSettings.appDictationRules);
        if ((toneSettings.toneStyleEnabled && !translationRequested) || hasRules) {
          audioManagerRef.current.beginToneStyleCapture();
        }

        // Retry STT config fetch if it wasn't loaded on mount (e.g. auth wasn't ready),
        // and refresh a copy older than its TTL so a server-side rollout change
        // reaches a long-running app. Await it only when it can change the start
        // decision (no config yet, signed-in OpenWhispr-cloud streaming); for
        // local STT or a signed-out session the fetch stalls on auth resolution
        // and would delay the mic open (#1673). A stale-but-present copy is
        // refreshed in the background and this recording keeps the old decision.
        if (audioManagerRef.current.isSttConfigStale()) {
          const hadConfig = Boolean(audioManagerRef.current.sttConfig);
          const configFetch = loadSttConfig(audioManagerRef.current);
          if (!hadConfig && needsSttConfigBeforeStart(getSettings())) {
            await configFetch;
          }
        }
        if (!current()) return false;

        if (hasRules && manager.appRuleMayChangeStart()) {
          const remainingMs = Math.max(0, manager.toneStyleStartDeadline - performance.now());
          await manager.resolveActiveDictationTarget(remainingMs);
          if (!current()) return false;
        }

        const usesStreaming = manager.shouldUseStreaming();
        // At the weekly limit a streaming start is refused before the user speaks,
        // a batch upload only after the whole dictation, so batch asks first.
        if (cloudLimitSeenRef.current && !usesStreaming && usesOpenWhisprCloudTranscription()) {
          const limit = await readCloudLimit();
          if (!current()) return false;
          if (limit === "reached") {
            showCloudLimitPill(t("controlPanel.limit.weeklyDescription"));
            return false;
          }
          if (limit === "clear") cloudLimitSeenRef.current = false;
        }
        const providerName = usesStreaming ? manager.getStreamingProviderName?.() : null;
        if (
          (providerName === "sarvam" || providerName === "gemini") &&
          stopRequestedDuringStartRef.current
        ) {
          return false;
        }
        const settings = getSettings();
        const streamRoute = {
          providerName,
          cloudTranscriptionMode: settings.cloudTranscriptionMode,
          cloudTranscriptionModel: settings.cloudTranscriptionModel,
        };
        const connectsPerRecording =
          usesStreaming &&
          (holdsAudioUntilConnected(streamRoute) || isByokAssemblyAiStream(streamRoute));
        startEffectsOnReportRef.current = connectsPerRecording;
        startCuePendingRef.current = connectsPerRecording;
        const didStart = usesStreaming
          ? await manager.startStreamingRecording(false, attempt.sameOwner)
          : await manager.startRecording(false, attempt.sameOwner);
        if (!current()) {
          if (manager.getState().isStreaming || manager.getState().isStreamingStartInProgress) {
            await manager.cancelStreamingRecording();
          } else {
            manager.cancelRecording();
          }
          return false;
        }
        recordingStarted = didStart;
        // A stop during the connect can finish the dictation inside the start;
        // its result pill stays.
        if (didStart && (manager.getState().isRecording || !stopRequestedDuringStartRef.current)) {
          dictationErrorGenerationRef.current += 1;
          dismissDictationError?.();
        }

        // A stop that landed while the start was still awaiting the mic open was
        // dropped (isRecording was still false), leaving a runaway recording
        // until the next hotkey press. Honor it now that we started.
        if (didStart && stopRequestedDuringStartRef.current && manager.getState().isRecording) {
          window.electronAPI?.unregisterCancelHotkey?.();
          endMediaPauseSession();
          // Cue semantics mirror performStopRecording: unconditional for
          // streaming, gated on the stop landing for batch.
          if (audioManagerRef.current.getState().isStreaming) {
            void playStopCue();
            await audioManagerRef.current.stopStreamingRecording();
          } else if (audioManagerRef.current.stopRecording()) {
            void playStopCue();
          }
          return didStart;
        }

        // A quick tap can end the recording inside the start call itself (deferred
        // streaming stop) — don't pause media for a recording that already ended. See #1060.
        if (
          !startEffectsOnReportRef.current &&
          didStart &&
          audioManagerRef.current.getState().isRecording
        ) {
          startMediaPauseSession();
          window.electronAPI?.registerCancelHotkey?.("Escape");
          void playStartCue();
        }

        return didStart;
      } finally {
        startLockRef.current = false;
        startEffectsOnReportRef.current = false;
        startCuePendingRef.current = false;
        // A stop that landed mid-start set isStopping expecting the started
        // recording's state change to clear it; if the recording never began,
        // no state change will ever arrive.
        if (stopRequestedDuringStartRef.current && !recordingStarted) setIsStopping(false);
        stopRequestedDuringStartRef.current = false;
        if (!recordingStarted) {
          setIsPreparing(false);
          setIsAssistantVoice(false);
          manager?.cancelPreparedMicCapture?.();
          // A start refused while another dictation runs leaves that one's app rule alone.
          if (attempt) manager._clearDictationTargetState?.();
        }
        if (manager && !stopLockRef.current)
          reportManagerLifecycle(manager, attempt ?? recordingAttemptRef.current);
      }
    },
    [
      t,
      toast,
      dismissDictationError,
      canStartDictation,
      reserveRecording,
      reportManagerLifecycle,
      showCloudLimitPill,
      startMediaPauseSession,
      endMediaPauseSession,
    ]
  );

  const finishStop = useCallback(
    (attempt) => {
      stopLockRef.current = false;
      setIsStopping(false);
      if (attempt?.abandoned) reportLifecycle("idle", attempt);
    },
    [reportLifecycle]
  );

  const performStopRecording = useCallback(async () => {
    if (startLockRef.current) {
      if (stopRequestedDuringStartRef.current) return true;
      stopRequestedDuringStartRef.current = true;
      setIsPreparing(false);
      setIsStopping(true);
      const manager = audioManagerRef.current;
      const state = manager?.getState();
      const activeProvider = manager?.getActiveStreamingProviderName?.();
      if (
        state?.isStreamingStartInProgress &&
        (activeProvider === "sarvam" || activeProvider === "gemini")
      ) {
        if (!state.isRecording) return manager.cancelStreamingRecording();
        endMediaPauseSession();
        void playStopCue();
        return manager.stopStreamingRecording();
      }
      const wasRecording = wasRecordingRef.current;
      if (audioManagerRef.current?.stopStreamingCaptureDuringStart?.() && wasRecording) {
        void playStopCue();
      }
      return true;
    }
    if (stopLockRef.current) return false;
    const attempt = recordingAttemptRef.current;
    stopLockRef.current = true;
    try {
      if (!audioManagerRef.current) return false;

      const currentState = audioManagerRef.current.getState();
      if (!currentState.isRecording && !currentState.isStreamingStartInProgress) return false;

      window.electronAPI?.unregisterCancelHotkey?.();
      setIsPreparing(false);
      setIsStopping(true);
      // The thinking state paints alongside finalization rather than ahead of
      // it, so a busy GPU never holds up the transcript.
      endMediaPauseSession();

      if (currentState.isStreaming || currentState.isStreamingStartInProgress) {
        void playStopCue();
        return await audioManagerRef.current.stopStreamingRecording();
      }

      const didStop = audioManagerRef.current.stopRecording();

      if (didStop) {
        void playStopCue();
      }

      return didStop;
    } finally {
      finishStop(attempt);
    }
  }, [endMediaPauseSession, finishStop]);

  useEffect(() => {
    if (audioManagerRef.current) {
      // The previous manager shut down without a final state report.
      setIsRecording(false);
      setIsStreaming(false);
      setIsProcessing(false);
      setIsPreparing(false);
      // A previous stop can still be finalizing on the shared provider.
      setIsStopping(stopLockRef.current);
      setIsAssistantVoice(false);
      setMicCaptureStatus("inactive");
      wasMicUnavailableRef.current = false;
      setPartialTranscript("");
    }
    audioManagerRef.current = new AudioManager();

    // Resolve and pin the input device now: the first hotkey press won't wait for
    // the device lookup, so it would open Chromium's default device instead.
    void audioManagerRef.current.cacheMicrophoneDeviceId?.();

    // Keep this at mount: it opens the recording spool, which a hung main process would block.
    void audioManagerRef.current.recoverInterruptedRecordings?.(
      t("hooks.audioRecording.interruptedRecordingRecovered")
    );

    const getRecoverableTranscript = (fallback = "") =>
      buildLiveTranscriptionPreview(
        audioManagerRef.current?.streamingFinalText,
        audioManagerRef.current?.streamingPartialText
      ).trim() || fallback.trim();

    // Saved-audio recovery reads from `handleCompletedTranscription` once defined below.
    let handleCompletedTranscription = async () => {};

    // `onRetry` replaces the default Retry (a new recording) for a pill whose
    // transcript is already kept and only needs delivering again.
    const showDictationError = ({
      title,
      description,
      transcript = "",
      duration,
      code,
      settingsLaunchFailed = false,
      clipboardFallback = false,
      targetAppName,
      onRetry,
      retryable = true,
      settingsTarget,
      technicalDetails,
      offerTranscript = true,
      savedRecordingPromise,
      savedRecordingId,
    }) => {
      const errorGeneration = ++dictationErrorGenerationRef.current;
      const isCurrent = () => errorGeneration === dictationErrorGenerationRef.current;
      const onClose = () => {
        if (isCurrent()) dictationErrorGenerationRef.current += 1;
      };
      onDictationError?.();
      if (code === "ACCESSIBILITY_PERMISSION_REQUIRED") {
        let settingsOpening = false;
        const actions = [
          {
            label: t("hooks.audioRecording.pastePermission.openSettings"),
            icon: "settings",
            dismissOnClick: false,
            onClick: async () => {
              if (settingsOpening || !isCurrent()) return;
              settingsOpening = true;
              let opened = false;
              try {
                const result = await window.electronAPI?.openAccessibilitySettings?.();
                opened = result?.success === true;
              } catch {
                // Keep the manual path available if System Settings cannot open.
              } finally {
                settingsOpening = false;
              }
              // A recording that is starting owns the pill; re-showing the card now would
              // dismiss that recording's live transcript.
              if (!opened && isCurrent() && !startLockRef.current) {
                showDictationError({
                  title,
                  description,
                  transcript,
                  code,
                  settingsLaunchFailed: true,
                  clipboardFallback,
                  targetAppName,
                });
              }
            },
          },
        ];
        if (clipboardFallback) {
          actions.push({
            label: t("hooks.audioRecording.pastePermission.dontShowAgain"),
            onClick: dismissPastePermissionNotice,
          });
        } else if (transcript.trim()) {
          actions.push({
            label: t("hooks.audioRecording.pastePermission.copyToClipboard"),
            icon: "copy",
            dismissOnClick: false,
            feedback: {
              successLabel: t("common.copied"),
              failureLabel: t("hooks.audioRecording.pastePermission.copyFailed"),
            },
            onClick: async () => {
              if (!isCurrent()) return;
              let copied;
              try {
                const result = await window.electronAPI?.writeClipboard?.(transcript);
                copied = result?.success === true;
              } catch {
                copied = false;
              }
              if (isCurrent()) return copied;
            },
          });
        }
        const appControl = usesAppControlPicker();
        const settingsFailure = appControl
          ? t("hooks.audioRecording.errorActions.soundSettingsFailed")
          : t("hooks.audioRecording.pastePermission.settingsFailed");
        const guidance = appControl
          ? clipboardFallback
            ? targetAppName
              ? t("hooks.audioRecording.pastePermission.appControlTargetCopied", {
                  shortcut: "Cmd+V",
                  appName: targetAppName,
                })
              : t("hooks.audioRecording.pastePermission.appControlCopied", { shortcut: "Cmd+V" })
            : targetAppName
              ? t("hooks.audioRecording.pastePermission.appControlTargetDenied", {
                  appName: targetAppName,
                })
              : t("onboarding.permissionGuide.selectApp")
          : description;
        toast({
          title,
          description: [
            settingsLaunchFailed ? settingsFailure : "",
            !settingsLaunchFailed || clipboardFallback || appControl ? guidance : "",
            transcript.trim() && !clipboardFallback
              ? t("hooks.audioRecording.pastePermission.manualPaste", { shortcut: "Cmd+V" })
              : "",
          ]
            .filter(Boolean)
            .join(" "),
          descriptionHotkey: transcript.trim() ? "Cmd+V" : undefined,
          variant: clipboardFallback ? "default" : "destructive",
          presentation: "dictation-error",
          duration: 0,
          dismissible: true,
          onClose,
          actions,
        });
        return;
      }
      const recoverableTranscript = offerTranscript ? getRecoverableTranscript(transcript) : "";
      // A retried paste can wait on held keys with no visible progress, so a
      // second click is ignored until it settles, and a paste that lands after
      // a newer pill or recording leaves that one alone.
      let retrying = false;
      const retry = async () => {
        if (retrying || !isCurrent()) return;
        retrying = true;
        try {
          if ((await onRetry()) && isCurrent()) dismissDictationError?.();
        } finally {
          retrying = false;
        }
      };
      const hasSavedAudio = savedRecordingId != null || savedRecordingPromise != null;
      const retranscribeSavedAudio = async () => {
        if (retrying || !isCurrent() || startLockRef.current) return;
        retrying = true;
        try {
          const resolvedId =
            savedRecordingId ?? (await Promise.resolve(savedRecordingPromise))?.id ?? null;
          if (!isCurrent() || startLockRef.current) return;
          if (resolvedId == null) {
            showDictationError({
              title: t("controlPanel.history.retryError"),
              description: t("controlPanel.history.audioNotFound"),
            });
            return;
          }
          const outcome = await executeRetrySavedTranscription({
            id: resolvedId,
            userId: readStoredAccountScopeUserId(),
            useCleanupModel: getSettings().useCleanupModel,
            t,
            shouldCommit: () => isCurrent() && !startLockRef.current,
            onNotice: ({ titleKey, props }) => {
              toast({
                title: t(titleKey),
                ...props,
                variant: "destructive",
              });
            },
          });
          if (!isCurrent() || startLockRef.current || outcome.status === "aborted") return;
          if (outcome.status === "managed-error") {
            showDictationError({
              title: t("controlPanel.history.retryError"),
              description: outcome.managed.messageKey
                ? t(outcome.managed.messageKey)
                : outcome.managed.message,
              savedRecordingId: resolvedId,
            });
            return;
          }
          if (outcome.status === "policy-refusal") {
            showDictationError({
              title: getRecordingErrorTitle(outcome.refusal, t),
              description: getRecordingErrorDescription(outcome.refusal, t),
              code: outcome.refusal?.code,
              settingsTarget: outcome.refusal?.settingsTarget,
              savedRecordingId: resolvedId,
            });
            return;
          }
          if (outcome.status === "error") {
            const { failure } = outcome;
            if (failure?.code === "NO_SPEECH_DETECTED") {
              showDictationError({
                title: t("hooks.audioRecording.noAudio.title"),
                description: t("hooks.audioRecording.noAudio.description"),
                savedRecordingId: resolvedId,
              });
              return;
            }
            if (!failure?.code && failure?.error === "Audio file not found") {
              showDictationError({
                title: t("controlPanel.history.retryError"),
                description: t("controlPanel.history.audioNotFound"),
              });
              return;
            }
            const failureError = {
              ...failure,
              message: failure?.message || failure?.error,
            };
            showDictationError({
              title: getRecordingErrorTitle(failureError, t),
              description: getRecordingErrorDescription(failureError, t),
              duration: failureError.code === "AUTH_EXPIRED" ? 8000 : undefined,
              code: failureError.code,
              settingsTarget:
                failureError.settingsTarget ??
                (isLocalChoiceRefusal(failureError.code) ? "speechToText" : undefined),
              technicalDetails: failureError.technicalDetails,
              savedRecordingId: resolvedId,
            });
            return;
          }
          if (!outcome.transcription?.text?.trim()) {
            showDictationError({
              title: t("hooks.audioRecording.noAudio.title"),
              description: t("hooks.audioRecording.noAudio.description"),
              savedRecordingId: resolvedId,
            });
            return;
          }
          await handleCompletedTranscription({
            success: true,
            text: outcome.transcription.text,
            rawText: outcome.rawText,
            source: outcome.transcription.provider || "retry",
            ...(outcome.warning ? { warning: outcome.warning } : {}),
            ...(outcome.deliveryOverrides ? { deliveryOverrides: outcome.deliveryOverrides } : {}),
            skipHistorySave: true,
          });
        } catch {
          if (isCurrent() && !startLockRef.current) {
            showDictationError({
              title: t("controlPanel.history.retryError"),
              savedRecordingId,
              savedRecordingPromise,
            });
          }
        } finally {
          retrying = false;
        }
      };
      const actions = [];
      if (onRetry) {
        actions.push({
          label: t("common.retry"),
          icon: "retry",
          dismissOnClick: false,
          onClick: retry,
        });
      } else if (retryable && hasSavedAudio) {
        actions.push({
          label: t("hooks.audioRecording.errorActions.transcribeAgain"),
          pendingLabel: t("controlPanel.history.retrying"),
          icon: "retry",
          dismissOnClick: false,
          onClick: retranscribeSavedAudio,
        });
        actions.push({
          label: t("hooks.audioRecording.errorActions.recordAgain"),
          icon: "mic",
          onClick: () => performStartRecording(lastStartOptionsRef.current),
        });
      } else if (retryable) {
        actions.push({
          label: t("common.retry"),
          icon: "retry",
          dismissOnClick: false,
          onClick: () => performStartRecording(lastStartOptionsRef.current),
        });
      }

      actions.push(...providerErrorActions({ settingsTarget, technicalDetails }, t, isCurrent));

      // The Recording tab is where a mic's exclusive-mode checkbox lives (#1138).
      const showsExclusiveModeSteps = code === "MIC_IN_USE" && getCachedPlatform() === "win32";
      if (showsExclusiveModeSteps) {
        actions.push({
          label: t("hooks.audioRecording.errorActions.openSoundSettings"),
          icon: "settings",
          // Opening the dialog leaves the pill and its steps up.
          dismissOnClick: false,
          feedback: {
            successLabel: t("hooks.audioRecording.errorActions.openSoundSettings"),
            failureLabel: t("hooks.audioRecording.errorActions.soundSettingsFailed"),
          },
          onClick: async () =>
            (await window.electronAPI?.openRecordingDevicesSettings?.())?.success === true,
        });
      }

      if (recoverableTranscript) {
        actions.push({
          label: t("hooks.audioRecording.errorActions.viewTranscript"),
          icon: "transcript",
          onClick: () => {
            onShowTranscriptRef.current?.(recoverableTranscript);
          },
        });
      }

      toast({
        title,
        description,
        variant: "destructive",
        presentation: "dictation-error",
        // Long enough to follow the steps into the Sound dialog, still timed.
        duration: showsExclusiveModeSteps ? EXCLUSIVE_MODE_STEPS_DURATION_MS : duration,
        onClose,
        actions,
      });
    };

    const whilePasting = async (attempt) => {
      pastesInFlightRef.current += 1;
      setIsPasting(true);
      try {
        return await attempt();
      } finally {
        pastesInFlightRef.current -= 1;
        if (pastesInFlightRef.current === 0) setIsPasting(false);
      }
    };

    // A dictation on a managed route ends when the route is left; it says so instead of vanishing.
    const reportWorkspaceChanged = (saved = false, kind = saved ? "transcript" : "none") => {
      window.electronAPI?.dismissDictationPreview?.();
      const setupMode = getSettings().enterpriseSetupMode;
      const managedError = DICTATION_INFERENCE_SCOPES.map((scope) =>
        getManagedScopeResolution(scope, setupMode)
      ).find((resolution) => resolution.kind === "error");
      if (managedError) {
        toast({
          title: t("hooks.audioRecording.workspaceChanged.title"),
          ...providerErrorToastProps(managedError, t),
          variant: "destructive",
        });
        return;
      }
      const canShowSaved =
        saved &&
        effectiveLocalHistoryEnabled(usePolicyStore.getState(), getSettings().dataRetentionEnabled);
      toast({
        title: t("hooks.audioRecording.workspaceChanged.title"),
        description: t(
          !canShowSaved
            ? "hooks.audioRecording.workspaceChanged.description"
            : kind === "audio"
              ? "hooks.audioRecording.workspaceChanged.descriptionAudioSaved"
              : "hooks.audioRecording.workspaceChanged.descriptionSaved"
        ),
        variant: "destructive",
      });
    };

    const syncStreamingPreview = (partialText = "") => {
      const settings = getSettings();
      const activeProvider =
        audioManagerRef.current?.getActiveStreamingProviderName?.() ??
        audioManagerRef.current?.getStreamingProviderName?.();
      if (
        activeProvider !== "tinfoil-realtime" &&
        shouldShowStreamingPreview(
          settings.showTranscriptionPreview,
          settings.cloudTranscriptionMode,
          !!audioManagerRef.current?.voiceAgentRequested,
          audioManagerRef.current?.streamingSupportsLivePartials !== false
        )
      ) {
        const previewText = buildLiveTranscriptionPreview(
          audioManagerRef.current?.streamingFinalText,
          partialText
        );
        window.electronAPI
          ?.updateDictationPreview?.(previewText)
          ?.catch((error) =>
            logger.warn("Failed to update transcription preview", { error: error?.message })
          );
      }
    };

    audioManagerRef.current.setCallbacks({
      onStateChange: ({
        isRecording,
        isProcessing,
        isStreaming,
        isPreparing,
        micCaptureStatus,
      }) => {
        // A cancelled start may finish opening the mic just before its caller disposes it.
        if (isRecording && recordingAttemptRef.current?.abandoned) return;
        if (
          isRecording &&
          stopRequestedDuringStartRef.current &&
          audioManagerRef.current?.stopStreamingCaptureDuringStart?.()
        ) {
          return;
        }
        reportLifecycle(
          isRecording
            ? "recording"
            : isProcessing
              ? "processing"
              : startLockRef.current || isPreparing
                ? "preparing"
                : "idle"
        );
        // These routes act at capture start. A fallback can report recording again
        // after releasing media and Escape, but the cue still plays once per start.
        if (
          isRecording &&
          !wasRecordingRef.current &&
          startEffectsOnReportRef.current &&
          !stopRequestedDuringStartRef.current
        ) {
          startMediaPauseSession();
          window.electronAPI?.registerCancelHotkey?.("Escape");
          if (startCuePendingRef.current) {
            startCuePendingRef.current = false;
            void playStartCue();
          }
        }
        if (isRecording) {
          onDemoEventRef.current?.({ kind: demoKindRef.current, status: "listening" });
        } else if (isProcessing) {
          onDemoEventRef.current?.({ kind: demoKindRef.current, status: "processing" });
        }
        if (!isRecording) {
          window.electronAPI?.unregisterCancelHotkey?.();
          // End the media session the instant recording ends, not after transcription.
          if (wasRecordingRef.current) endMediaPauseSession();
        }
        wasRecordingRef.current = isRecording;
        setIsRecording(isRecording);
        setIsProcessing(isProcessing);
        setIsStreaming(isStreaming ?? false);
        if (isRecording) setIsPreparing(false);
        if (!startLockRef.current && !isPreparing) setIsPreparing(false);
        if (!isRecording) setIsStopping(false);
        // Only an assistant-routed recording (the onboarding demo's) shows as
        // the assistant's; a plain dictation takes the paste route.
        setIsAssistantVoice(!!audioManagerRef.current?.voiceAgentRequested);
        if (micCaptureStatus) {
          setMicCaptureStatus(micCaptureStatus);
          const unavailable = micCaptureStatus === "unavailable";
          if (unavailable && !wasMicUnavailableRef.current) {
            wasMicUnavailableRef.current = true;
            toast({
              title: t("hooks.audioRecording.micDisconnected.title"),
              description: t("hooks.audioRecording.micDisconnected.description"),
              variant: "default",
            });
          } else if (micCaptureStatus === "active" && wasMicUnavailableRef.current) {
            wasMicUnavailableRef.current = false;
            toast({
              title: t("hooks.audioRecording.micRestored.title"),
              description: t("hooks.audioRecording.micRestored.description"),
              variant: "default",
            });
          } else if (micCaptureStatus === "inactive") {
            wasMicUnavailableRef.current = false;
          }
        }
        if (!isStreaming) {
          setPartialTranscript("");
        }
      },
      onError: (error) => {
        setIsPreparing(false);
        setIsStopping(false);
        if (error?.code === "TRANSCRIPTION_CANCELLED" || error?.code === "REASON_CANCELLED") return;
        onDemoEventRef.current?.({
          kind: demoKindRef.current,
          status: "error",
          message: error?.message,
        });
        if (error?.title !== "Paste Error") {
          window.electronAPI?.hideDictationPreview?.();
        }
        const savedRecordingPromise = audioManagerRef.current?.takeLastFailedRecordingSave?.();
        const title = getRecordingErrorTitle(error, t);
        const description = getRecordingErrorDescription(error, t);
        if (error?.code === "LIMIT_REACHED") {
          cloudLimitSeenRef.current = true;
          showCloudLimitPill(description);
        } else if (error?.variant === "default") {
          // Informational outcomes (SCREEN_CONTEXT_SKIPPED after a successful
          // text-only retry) are notices, not failures: no card, no Retry.
          toast({ title, description, variant: "default" });
        } else {
          showDictationError({
            title,
            description,
            duration: error?.code === "AUTH_EXPIRED" ? 8000 : undefined,
            code: error?.code,
            transcript: error?.transcript,
            targetAppName: error?.targetAppName,
            // Main's refusals name the model, not where to choose another.
            settingsTarget:
              error?.settingsTarget ??
              (isLocalChoiceRefusal(error?.code) ? "speechToText" : undefined),
            technicalDetails: error?.technicalDetails,
            savedRecordingPromise,
          });
        }
        endMediaPauseSession();
      },
      onNoAudio: () => {
        const savedRecordingPromise = audioManagerRef.current?.takeLastFailedRecordingSave?.();
        setIsPreparing(false);
        setIsStopping(false);
        onDemoEventRef.current?.({
          kind: demoKindRef.current,
          status: "error",
          message: t("hooks.audioRecording.noAudio.title"),
        });
        window.electronAPI?.hideDictationPreview?.();
        endMediaPauseSession();
        showDictationError({
          title: t("hooks.audioRecording.noAudio.title"),
          description: t("hooks.audioRecording.noAudio.description"),
          savedRecordingPromise,
        });
      },
      onPartialTranscript: (text) => {
        onDemoEventRef.current?.({ kind: demoKindRef.current, status: "partial", text });
        setPartialTranscript(text);
        syncStreamingPreview(text);
      },
      onStreamingCommit: () => {
        setPartialTranscript("");
        syncStreamingPreview("");
      },
      onTranscriptionComplete: (handleCompletedTranscription = async (result, sameOwner) => {
        if (result.success) {
          dictationErrorGenerationRef.current += 1;
          dismissDictationError?.();
          const transcribedText = result.text?.trim();

          if (!transcribedText) {
            const savedRecordingPromise = audioManagerRef.current?.takeLastFailedRecordingSave?.();
            window.electronAPI?.hideDictationPreview?.();
            showDictationError({
              title: t("hooks.audioRecording.noAudio.title"),
              description: t("hooks.audioRecording.noAudio.description"),
              savedRecordingPromise,
            });
            return;
          }

          // Spoken under an account that has since been replaced. Its row is saved
          // as that account's, so the snippets now loaded (the next account's)
          // must not expand into it, and neither the agent window nor the
          // onboarding demo may answer it for the next account.
          const outlivedAccount =
            (result.assistantConversation || getSettings().snippets?.length > 0) &&
            (await window.electronAPI?.accountChangedSince?.(result.analyticsOccurredAt));

          if (sameOwner && !sameOwner()) {
            // Its managed route was left, so it is neither pasted nor answered on
            // another one. The transcript stays on this device, as any dictation's does.
            const persisted = await audioManagerRef.current
              .saveTranscription(result.text, result.rawText ?? result.text, {
                clientTranscriptionId: result.clientTranscriptionId,
                ...(result.historyRoute ? { historyRoute: result.historyRoute } : {}),
                ...(result.analyticsOccurredAt
                  ? { analyticsOccurredAt: result.analyticsOccurredAt }
                  : {}),
              })
              .catch(() => false);
            reportWorkspaceChanged(
              persisted &&
                effectiveLocalHistoryEnabled(
                  usePolicyStore.getState(),
                  getSettings().dataRetentionEnabled
                )
            );
            return;
          }

          // A selection edit must replace the model's exact result. Snippet
          // expansion is a dictation convenience and can otherwise mutate a
          // legitimate replacement that happens to contain a snippet trigger.
          let pasteExactly = false;
          if (!result.selectionEdit?.sessionId && !outlivedAccount) {
            const { snippets, uiLanguage } = getSettings();
            const standaloneTrigger = standaloneSnippetTrigger(result.text, snippets);
            pasteExactly = standaloneTrigger !== null;
            result.text = await expandSnippetsWithRuntimeContext(
              standaloneTrigger ?? result.text,
              snippets,
              uiLanguage
            );
          }

          setTranscript(result.text);
          if (result.assistantConversation && outlivedAccount) {
            onDemoEventRef.current?.({
              kind: demoKindRef.current,
              status: "error",
              message: t("hooks.audioRecording.commandAccountChanged.title"),
            });
            window.electronAPI?.hideDictationPreview?.();
            // The save below files it under the account it was spoken under, so
            // the pill points there and never shows it to the account now signed in.
            const keptInHistory = effectiveLocalHistoryEnabled(
              usePolicyStore.getState(),
              getSettings().dataRetentionEnabled
            );
            showDictationError({
              title: t("hooks.audioRecording.commandAccountChanged.title"),
              description: t(
                keptInHistory
                  ? "hooks.audioRecording.commandAccountChanged.description"
                  : "hooks.audioRecording.commandAccountChanged.descriptionNotSaved"
              ),
              offerTranscript: false,
            });
          } else if (result.assistantConversation) {
            window.electronAPI?.hideDictationPreview?.();
            const { screenContext, transcript, selectedContext } = result.assistantConversation;
            const command = {
              text: await expandSnippetsWithRuntimeContext(
                transcript,
                getSettings().snippets,
                getSettings().uiLanguage
              ),
              attachment:
                screenContext &&
                audioManagerRef.current?.isScreenRouteCurrent(screenContext.screenRoute)
                  ? {
                      image: screenContext.data,
                      mediaType: screenContext.mediaType,
                      screenRoute: screenContext.screenRoute,
                    }
                  : null,
            };
            if (localStorage.getItem("onboardingCompleted") !== "true") {
              // The agent window would cover the onboarding flow, so a headless
              // responder answers and streams the reply back as demo events.
              onDemoEventRef.current?.({
                kind: demoKindRef.current,
                status: "processing",
                text: command.text,
              });
              onOnboardingAssistantCommandRef.current?.(command);
            } else {
              // A conversational wake-word command is answered in the agent window.
              // Main and the agent window both verify the originating workspace before dispatch.
              const inferenceRoute = inferenceRoutingKey("dictationAgent");
              const workspaceId = useEnterpriseIdentityStore.getState().workspaceId;
              void Promise.resolve(
                window.electronAPI?.submitAgentCommand?.({
                  ...command,
                  spokenAt: result.analyticsOccurredAt,
                  inferenceRoute,
                  workspaceId,
                  selectedContext: selectedContext
                    ? { text: selectedContext.text, source: "external" }
                    : null,
                })
              )
                .then((delivered) => {
                  if (delivered !== false) return;
                  toast({
                    title: t("hooks.audioRecording.commandWorkspaceChanged.title"),
                    description: t("hooks.audioRecording.commandWorkspaceChanged.description"),
                    variant: "destructive",
                  });
                })
                .catch(() => {});
            }
          } else {
            onDemoEventRef.current?.({
              kind: demoKindRef.current,
              status: "success",
              text: result.text,
            });
            window.electronAPI?.completeDictationPreview?.({ text: result.text });
          }

          if (result.warning) {
            toast({
              title: t("hooks.audioRecording.partialTranscription.title"),
              description: t("hooks.audioRecording.partialTranscription.description"),
              variant: "default",
            });
          }

          const isStreaming = result.source?.includes("streaming");
          const {
            autoPasteEnabled: globalAutoPasteEnabled,
            keepTranscriptionInClipboard: globalKeepTranscriptionInClipboard,
          } = getSettings();
          const deliveryOverrides = result.selectionEdit?.sessionId
            ? undefined
            : result.deliveryOverrides;
          const autoPasteEnabled =
            typeof deliveryOverrides?.autoPaste === "boolean"
              ? deliveryOverrides.autoPaste
              : globalAutoPasteEnabled;
          // Copy-only rules always write to clipboard even when global keep-in-clipboard is off.
          const keepTranscriptionInClipboard =
            deliveryOverrides?.autoPaste === false
              ? true
              : typeof deliveryOverrides?.keepInClipboard === "boolean"
                ? deliveryOverrides.keepInClipboard
                : globalKeepTranscriptionInClipboard;

          const persistencePromise = result.skipHistorySave
            ? Promise.resolve(true)
            : audioManagerRef.current
                .saveTranscription(result.text, result.rawText ?? result.text, {
                  clientTranscriptionId: result.clientTranscriptionId,
                  ...(result.historyRoute ? { historyRoute: result.historyRoute } : {}),
                  // Spread rather than set: a result with no analytics timestamp
                  // must not gain the key as undefined, matching how audioManager
                  // carries this field and keeping the options object exactly what
                  // callers without Insights data expect.
                  ...(result.analyticsOccurredAt
                    ? { analyticsOccurredAt: result.analyticsOccurredAt }
                    : {}),
                })
                .then(
                  (persisted) => {
                    if (!persisted) {
                      logger.error(
                        "Failed to persist transcription",
                        {
                          clientTranscriptionId: result.clientTranscriptionId,
                          source: result.source,
                        },
                        "audio"
                      );
                    }
                    return persisted;
                  },
                  (error) => {
                    logger.error(
                      "Failed to persist transcription",
                      {
                        clientTranscriptionId: result.clientTranscriptionId,
                        error: error?.message,
                        source: result.source,
                      },
                      "audio"
                    );
                    return false;
                  }
                );

          const keepInClipboard = async (delivery) => {
            try {
              const clipboardResult = await window.electronAPI.writeClipboard(result.text);
              if (clipboardResult?.success === false) {
                throw new Error("clipboard-write-failed");
              }
              return true;
            } catch (error) {
              logger.warn(
                "Failed to keep transcription in clipboard",
                { delivery, error: error?.message },
                "clipboard"
              );
              return false;
            }
          };

          const pasteOptions = {
            restoreClipboard: !keepTranscriptionInClipboard,
            allowClipboardFallback: isAccessibilitySkipped(),
            ...(pasteExactly ? { raw: true } : {}),
          };

          // A paste held back (keys still down, or no Wayland clipboard written) keeps
          // the transcript and says why it did not land. `onRetry`, when given, replaces the
          // pill's record-again Retry. `generation` is the pill
          // generation when the attempt began: if the next dictation started while
          // it waited, that recording owns the pill (and would dismiss this one at
          // once) and its live preview, so the transcript only stays on the clipboard.
          let heldBehindNewerDictation = false;
          const reportHeldBackPaste = async (
            delivery,
            { title, description, descriptionClipboardFailed, onRetry },
            generation = dictationErrorGenerationRef.current
          ) => {
            const keptInClipboard = await keepInClipboard(delivery);
            if (generation !== dictationErrorGenerationRef.current) {
              logger.info(
                "Held-back paste kept on the clipboard behind a newer dictation",
                { delivery, keptInClipboard },
                "clipboard"
              );
              heldBehindNewerDictation = true;
              return;
            }
            window.electronAPI?.hideDictationPreview?.();
            showDictationError({
              title,
              // Never promise a clipboard that rejected the write; the transcript
              // action on this pill is the recovery path either way.
              description: keptInClipboard ? description : descriptionClipboardFailed,
              transcript: result.rawText ?? result.text,
              onRetry,
            });
          };

          const clearSkippedAccessibilityOnPasteSuccess = () => {
            if (!isAccessibilitySkipped()) return;
            clearAccessibilitySkipped();
            clipboardNoticeShownRef.current = false;
          };

          const pasteTranscript = async () => {
            const generation = dictationErrorGenerationRef.current;
            const pasteOutcome = await whilePasting(() =>
              audioManagerRef.current.safePaste(result.text, {
                ...(isStreaming ? { fromStreaming: true } : {}),
                ...pasteOptions,
              })
            );
            if (pasteOutcome.pasted) {
              clearSkippedAccessibilityOnPasteSuccess();
            } else if (
              pasteOutcome.reason === "accessibility-missing" &&
              generation === dictationErrorGenerationRef.current &&
              !startLockRef.current &&
              !isPastePermissionNoticeDismissed()
            ) {
              const scopedTarget = pasteOutcome.appControlScoped
                ? pasteOutcome.targetAppName
                : null;
              const alreadyShown = scopedTarget
                ? notifiedUnauthorizedAppsRef.current.has(scopedTarget)
                : clipboardNoticeShownRef.current;
              if (!alreadyShown) {
                // Once per launch (or once per unauthorized target app under per-app
                // macOS 27.3 grants): clipboard-only can be deliberate, and the card
                // would otherwise cover the screen after every dictation.
                if (scopedTarget) {
                  notifiedUnauthorizedAppsRef.current.add(scopedTarget);
                } else {
                  clipboardNoticeShownRef.current = true;
                }
                window.electronAPI?.hideDictationPreview?.();
                showDictationError({
                  title: t("hooks.audioRecording.pastePermission.copiedTitle"),
                  description: t("hooks.audioRecording.pastePermission.copiedDescription", {
                    shortcut: "Cmd+V",
                  }),
                  transcript: result.text,
                  code: "ACCESSIBILITY_PERMISSION_REQUIRED",
                  clipboardFallback: true,
                  targetAppName: pasteOutcome.targetAppName,
                });
              }
            } else if (pasteOutcome.reason === "modifiers-held") {
              await reportHeldBackPaste(
                "modifiers-held",
                {
                  title: t("hooks.audioRecording.modifiersHeld.title"),
                  description: t("hooks.audioRecording.modifiersHeld.description"),
                  descriptionClipboardFailed: t(
                    "hooks.audioRecording.modifiersHeld.descriptionClipboardFailed"
                  ),
                  // The modifier wait runs again, so the kept text is safe to re-paste.
                  onRetry: pasteTranscript,
                },
                generation
              );
            } else if (WAYLAND_CLIPBOARD_REASON_KEYS[pasteOutcome.reason]) {
              // Wayland apps may not read the clipboard copy here either, so the text
              // never claims to be on it. Retry writes and pastes the kept text again.
              const description = t(
                `hooks.audioRecording.waylandClipboard.${WAYLAND_CLIPBOARD_REASON_KEYS[pasteOutcome.reason]}`
              );
              await reportHeldBackPaste(
                pasteOutcome.reason,
                {
                  title: t("hooks.audioRecording.waylandClipboard.title"),
                  description,
                  descriptionClipboardFailed: description,
                  onRetry: pasteTranscript,
                },
                generation
              );
            }
            return pasteOutcome.pasted;
          };

          let pasted = false;
          if (pushForceStoppedRef.current && autoPasteEnabled && !result.assistantConversation) {
            // The push hit its safety ceiling while the trigger keys were still
            // down. Injecting the paste shortcut into those held modifiers is
            // what silently loses the transcript, so keep it instead. Only macOS
            // and Windows force-stop, and neither waits for held modifiers, so
            // Retry records again rather than pasting.
            await reportHeldBackPaste("push-force-stopped", {
              title: t("hooks.audioRecording.pushForceStopped.title"),
              description: t("hooks.audioRecording.pushForceStopped.description"),
              descriptionClipboardFailed: t(
                "hooks.audioRecording.pushForceStopped.descriptionClipboardFailed"
              ),
            });
          } else if (autoPasteEnabled && !result.assistantConversation) {
            const pasteStart = performance.now();
            let pasteSucceeded;
            if (result.selectionEdit?.sessionId) {
              const generation = dictationErrorGenerationRef.current;
              const replacement = await whilePasting(() =>
                window.electronAPI?.replaceSelectedText?.(
                  result.selectionEdit.sessionId,
                  result.text,
                  pasteOptions
                )
              );
              pasteSucceeded = replacement?.success === true;
              if (replacement?.code === "modifiers_held") {
                await reportHeldBackPaste(
                  "selection-edit-modifiers-held",
                  {
                    title: t("hooks.audioRecording.selectionEditing.notAppliedTitle"),
                    description: t("hooks.audioRecording.selectionEditing.modifiersHeld"),
                    descriptionClipboardFailed: t(
                      "hooks.audioRecording.selectionEditing.modifiersHeldClipboardFailed"
                    ),
                    onRetry: pasteTranscript,
                  },
                  generation
                );
              } else if (!pasteSucceeded) {
                window.electronAPI?.hideDictationPreview?.();
                if (keepTranscriptionInClipboard) {
                  await keepInClipboard("selection-edit-fallback");
                }
                const detailKey =
                  SELECTION_EDIT_DETAIL_KEY_BY_CODE[replacement?.code] || "unavailable";
                showDictationError({
                  title: t("hooks.audioRecording.selectionEditing.notAppliedTitle"),
                  description: t(`hooks.audioRecording.selectionEditing.${detailKey}`),
                  transcript: result.rawText ?? result.text,
                });
              }
            } else {
              pasteSucceeded = await pasteTranscript();
            }
            logger.info(
              "Paste timing",
              {
                pasteMs: Math.round(performance.now() - pasteStart),
                source: result.source,
                textLength: result.text.length,
                selectionEdit: !!result.selectionEdit,
                success: pasteSucceeded,
              },
              "streaming"
            );
            // The text has landed at the cursor; a preview lingering with the
            // final transcript after the paste reads as a stray surface. A
            // failed paste keeps the final flash so the transcript stays
            // visible somewhere.
            if (pasteSucceeded) {
              clearSkippedAccessibilityOnPasteSuccess();
              window.electronAPI?.hideDictationPreview?.();
            }
            pasted = pasteSucceeded;
          } else if (keepTranscriptionInClipboard && !result.assistantConversation) {
            await keepInClipboard("clipboard-only");
          }

          // Cleanup can be missing or can fail whether or not the paste landed
          // (#2631, #1003), so the toast is told which. The onboarding demo's
          // paste is a no-op into its own text box, so it reports nothing there.
          // A paste held back behind a newer dictation stays quiet too: that
          // recording owns the pill, and an unconfigured warning stays unspent.
          if (
            result.cleanupFailure &&
            !heldBehindNewerDictation &&
            localStorage.getItem("onboardingCompleted") === "true"
          ) {
            recordCleanupFailure({ ...result.cleanupFailure, pasted });
            audioManagerRef.current.markCleanupNoticeShown(result.cleanupFailure);
          }

          if (result.source === "openai" && getSettings().useLocalWhisper) {
            toast({
              title: t("hooks.audioRecording.fallback.title"),
              description: t("hooks.audioRecording.fallback.description"),
              variant: "default",
            });
          }

          // Each Cloud upload's answer says whether the weekly limit is now used up.
          if (result.source === "openwhispr") cloudLimitSeenRef.current = !!result.limitReached;
          if (result.source === "openwhispr" && result.limitReached) {
            // Notify control panel to show UpgradePrompt dialog
            window.electronAPI?.notifyLimitReached?.({
              wordsUsed: result.wordsUsed,
              limit:
                result.wordsRemaining !== undefined
                  ? result.wordsUsed + result.wordsRemaining
                  : 2000,
            });
            // The control panel may be hidden or not yet open, so the pill says it here.
            showCloudLimitPill(t("upgradePrompt.limitDescription"));
          }

          if (audioManagerRef.current.shouldUseStreaming()) {
            audioManagerRef.current.warmupStreamingConnection();
          }

          await persistencePromise;
        }
      }),
      onTranslationFallback: ({ reason, error }) => {
        // Fail-open: the raw text was still pasted; the toast removes the silence.
        if (error?.messageKey) {
          toast({
            title: t("hooks.audioRecording.translationFallback.failedTitle"),
            ...providerErrorToastProps(error, t),
            variant: "destructive",
          });
          return;
        }
        toast({
          title:
            reason === "unreachable"
              ? t("hooks.audioRecording.translationFallback.unreachableTitle")
              : t("hooks.audioRecording.translationFallback.failedTitle"),
          description:
            reason === "unreachable"
              ? t("hooks.audioRecording.translationFallback.unreachableDescription")
              : t("hooks.audioRecording.translationFallback.failedDescription"),
          variant: "destructive",
        });
      },
      onRouteFenced: ({ saved, kind }) => {
        reportWorkspaceChanged(saved, kind);
      },
    });

    // Keep overlay content protection in sync with the screen-context setting
    // so the dictation pill stays out of captures (survives window recreation).
    window.electronAPI.setScreenContextEnabled?.(getSettings().voiceAgentScreenContext);
    // A policy refresh can flip the effective screen-context value mid-session;
    // re-sync overlay content protection when it does.
    const unsubscribePolicy = usePolicyStore.subscribe(() => {
      window.electronAPI.setScreenContextEnabled?.(getSettings().voiceAgentScreenContext);
    });
    const stopTransformForNewOwner = () => {
      const transform = activeTransformRef.current;
      if (!cancelTransform()) return;
      toast({
        title: t("transforms.errors.didntRunTitle", { name: transform.getName() }),
        description: t("transforms.errors.workspaceChanged"),
        variant: "destructive",
      });
    };

    const stopIfRecordingOwnerChanged = () => {
      if (activeTransformRef.current) {
        if (!activeTransformRef.current.attempt.sameOwner()) stopTransformForNewOwner();
        return;
      }
      const attempt = recordingAttemptRef.current;
      if (!attempt || attempt.abandoned || attempt.sameOwner()) return;
      attempt.abandoned = true;
      const manager = audioManagerRef.current;
      const state = manager.getState();
      if (state.isProcessing) {
        const defersNoticeToPipeline =
          typeof manager._keepRouteFencedDictation === "function" &&
          Boolean(
            manager._activeProcessingPipeline ||
            (manager._streamingStopPromise && manager._streamingStopMode === "finalize")
          );
        manager.cancelProcessing();
        // Real AudioManager reports the actual save outcome via onRouteFenced once
        // _keepRouteFencedDictation finishes; connecting/early-stop paths and stubs toast now.
        if (defersNoticeToPipeline) return;
      } else if (state.isStreaming || state.isStreamingStartInProgress) {
        void manager.cancelStreamingRecording().catch((error) => {
          logger.warn("Failed to stop the previous recording session", { error: error?.message });
        });
      } else if (state.isRecording) {
        // Cancelling releases the microphone and keeps the audio as a discarded
        // recording where retention allows, instead of transcribing it.
        manager.cancelRecording();
      } else {
        manager.cancelPreparedMicCapture?.();
      }
      reportWorkspaceChanged(false);
    };
    const unsubscribeRecordingOwner = subscribeInferenceRouteChange(
      stopIfRecordingOwnerChanged,
      DICTATION_INFERENCE_SCOPES
    );
    const loadAndWarmSttConfig = (warmOptions) => {
      const manager = audioManagerRef.current;
      loadSttConfig(manager).then((installed) => {
        // A warm redials the stream, so it is skipped while a dictation runs or
        // starts; the warm after a finished (not cancelled) recording covers it.
        const state = manager.getState();
        if (
          installed &&
          audioManagerRef.current === manager &&
          canStartDictation(state) &&
          !startLockRef.current &&
          !state.isPreparing &&
          manager.shouldUseStreaming()
        ) {
          manager.warmupStreamingConnection(warmOptions);
        }
      });
    };
    loadAndWarmSttConfig();
    // The config is per account (the Hosted STT rollout and its combined cleanup
    // pipeline pick accounts), so a sign-in, sign-out or account switch fetches it again
    // instead of keeping the previous account's copy for the rest of its TTL.
    // An account change is no reason to open the mic.
    const unsubscribeAuthBoundary = subscribeAuthBoundary(() => {
      cloudLimitSeenRef.current = false;
      audioManagerRef.current.invalidateSttConfig();
      loadAndWarmSttConfig({ warmMic: false });
    });
    const unsubscribeAccountBoundary = subscribeAccountBoundary(stopTransformForNewOwner);
    const onFourierPreferenceChange = (event) => {
      if (event.newValue === "1" && event.key?.startsWith(FOURIER_PREFERENCE_PREFIX)) {
        audioManagerRef.current.invalidateSttConfig();
      }
    };
    window.addEventListener("storage", onFourierPreferenceChange);

    const handleToggle = async ({
      voiceAgentRequested = false,
      translationRequested = false,
    } = {}) => {
      if (!audioManagerRef.current || activeTransformRef.current) return;
      const currentState = audioManagerRef.current.getState();

      // A start still awaiting the mic open leaves isRecording false, so without
      // the lock check this toggle-off would take the start branch and be lost.
      if (startLockRef.current || currentState.isRecording) {
        await performStopRecording();
      } else if (canStartDictation(currentState)) {
        await performStartRecording({ voiceAgentRequested, translationRequested });
      }
    };

    const handleStart = async () => {
      await performStartRecording();
    };

    const handleStop = async () => {
      await performStopRecording();
    };

    const disposeToggle = window.electronAPI.onToggleDictation(() => {
      handleToggle();
      onToggle?.();
    });

    const disposeVoiceAgentToggle = window.electronAPI.onToggleVoiceAgent?.(() => {
      handleToggle({ voiceAgentRequested: true });
      onToggle?.();
    });

    const disposeTranslationToggle = window.electronAPI.onToggleTranslation?.(() => {
      handleToggle({ translationRequested: true });
      onToggle?.();
    });

    // History has no row for a rewrite, so one that can't replace its selection
    // goes to the clipboard, or stays on the pill when that fails too.
    const pasteRewrite = async (sessionId, rewrite) => {
      const generation = dictationErrorGenerationRef.current;
      const pasteOptions = {
        restoreClipboard: getSettings().keepTranscriptionInClipboard !== true,
      };
      const outcome = await whilePasting(async () => {
        try {
          return await window.electronAPI.replaceSelectedText(sessionId, rewrite, pasteOptions);
        } catch (error) {
          logger.warn("Transform paste failed", { error: error?.message }, "clipboard");
          return null;
        }
      });
      if (outcome?.success) {
        if (isAccessibilitySkipped()) {
          clearAccessibilitySkipped();
          clipboardNoticeShownRef.current = false;
        }
        return;
      }

      let copied = false;
      try {
        const result = await window.electronAPI.writeClipboard(rewrite);
        copied = result?.success === true && !result.xwaylandOnly;
      } catch (error) {
        logger.warn("Failed to keep a rewrite on the clipboard", { error: error?.message });
      }
      // A dictation or transform started meanwhile owns the pill.
      if (generation !== dictationErrorGenerationRef.current) return;

      const { messageKey, canRetry } = REWRITE_NOT_PASTED[outcome?.code] ?? {};
      showDictationError({
        title: t("transforms.errors.replaceFailedTitle"),
        description: [
          messageKey && t(messageKey),
          copied && t("transforms.errors.copiedToClipboard"),
          !messageKey && !copied && t("transforms.errors.replaceFailed"),
        ]
          .filter(Boolean)
          .join("\n"),
        transcript: rewrite,
        duration: copied ? undefined : 0,
        retryable: false,
        onRetry: canRetry
          ? async () =>
              (
                await whilePasting(() =>
                  audioManagerRef.current.safePaste(rewrite, { ...pasteOptions, raw: true })
                )
              ).pasted
          : undefined,
      });
    };

    const handleRunTransform = async ({ transformId }) => {
      const state = audioManagerRef.current?.getState();
      if (
        startLockRef.current ||
        activeTransformRef.current ||
        !canStartDictation(state) ||
        state.isPreparing
      ) {
        if (getSettings().floatingIconAutoHide) {
          window.electronAPI.hideWindow?.({ onlyIfIdle: true });
        }
        return;
      }
      const settings = getSettings();
      const transform = findTransformById(transformId, settings.customTransforms);
      if (!transform) {
        if (settings.floatingIconAutoHide) window.electronAPI.hideWindow?.({ onlyIfIdle: true });
        return;
      }

      const run = {
        getName: () => getTransformDisplayName(transformId, settings.customTransforms, t),
        attempt: reserveRecording(),
        controller: new AbortController(),
        sessionId: null,
      };
      activeTransformRef.current = run;
      const isActive = () =>
        activeTransformRef.current === run && !run.attempt.abandoned && run.attempt.sameOwner();

      dictationErrorGenerationRef.current += 1;
      dismissDictationError?.();
      setIsProcessing(true);

      let sessionId;
      let rewrite;
      try {
        if (!(await run.attempt.admission) || !isActive()) return;
        window.electronAPI.registerCancelHotkey?.("Escape");
        reportLifecycle("processing", run.attempt);

        const capture = await window.electronAPI.captureSelectedText({ fallbackToClipboard: true });
        run.sessionId = capture?.sessionId ?? null;
        if (!isActive()) return;
        if (capture?.status !== "selected") {
          const { kind, maxCharacters } = mapTransformCaptureFailure(capture);
          const needsAccessibility =
            kind === "accessibility_unavailable" && getCachedPlatform() === "darwin";
          const copyKey =
            kind === "accessibility_unavailable" && !needsAccessibility
              ? "captureFailed"
              : TRANSFORM_CAPTURE_KEYS[kind];
          showDictationError({
            title: t("transforms.errors.didntRunTitle", { name: run.getName() }),
            description: t(`transforms.errors.${copyKey}`, { max: maxCharacters }),
            code: needsAccessibility ? "ACCESSIBILITY_PERMISSION_REQUIRED" : undefined,
            retryable: false,
            offerTranscript: false,
          });
          return;
        }

        const target =
          transform.respectToneStyle &&
          (settings.toneStyleEnabled || hasEnabledAppRules(settings.appDictationRules))
            ? await window.electronAPI
                .resolveDictationTarget(toMainProcessRuleMatchers(settings.appDictationRules))
                .catch(() => null)
            : null;
        if (!isActive()) return;

        rewrite = await runTransformOnText({
          transformId,
          selectedText: capture.text,
          target,
          signal: run.controller.signal,
        });
        if (!isActive()) return;
        sessionId = run.sessionId;
        run.sessionId = null;
      } catch (error) {
        if (!isActive()) return;
        if (error?.code === "LIMIT_REACHED") {
          cloudLimitSeenRef.current = true;
          showCloudLimitPill(getRecordingErrorDescription(error, t));
          return;
        }
        showDictationError({
          ...describeTransformError(error, run.getName(), t),
          retryable: false,
          offerTranscript: false,
        });
        return;
      } finally {
        if (run.sessionId) void window.electronAPI.cancelSelectionEdit?.(run.sessionId);
        // Settled before the paste, as a dictation is, so hotkeys and Escape are
        // free again while the clipboard is being restored.
        if (activeTransformRef.current === run) settleTransform();
      }
      await pasteRewrite(sessionId, rewrite);
    };

    const disposeRunTransform = window.electronAPI.onRunTransform?.((payload) => {
      void handleRunTransform(payload);
    });

    const disposeStart = window.electronAPI.onStartDictation?.(() => {
      handleStart();
      onToggle?.();
    });

    const disposePrepare = window.electronAPI.onPrepareDictation?.(async () => {
      if (!audioManagerRef.current || startLockRef.current || activeTransformRef.current) return;
      if (!canStartDictation(audioManagerRef.current.getState())) return;
      const manager = audioManagerRef.current;
      const generation = ++preparationGenerationRef.current;
      const attempt = reserveRecording();
      setIsAssistantVoice(false);
      setIsPreparing(true);
      if (!(await attempt.admission) || !attempt.sameOwner()) {
        if (generation === preparationGenerationRef.current) setIsPreparing(false);
        reportManagerLifecycle(manager, attempt);
        return;
      }
      if (
        generation !== preparationGenerationRef.current ||
        startLockRef.current ||
        attempt.abandoned
      )
        return;
      try {
        if (!isDictationRecordingAllowed()) return;
        await manager.prepareMicCapture?.();
      } catch (error) {
        logger.warn("Mic preparation failed", { error: error?.message });
      } finally {
        reportManagerLifecycle(manager, attempt);
        if (
          generation === preparationGenerationRef.current &&
          !manager.getState().isPreparing &&
          !startLockRef.current
        )
          setIsPreparing(false);
      }
    });

    const disposeCancelPreparation = window.electronAPI.onCancelDictationPreparation?.(() => {
      if (activeTransformRef.current) return;
      preparationGenerationRef.current += 1;
      if (recordingAttemptRef.current) recordingAttemptRef.current.abandoned = true;
      setIsPreparing(false);
      audioManagerRef.current?.cancelPreparedMicCapture?.();
      if (audioManagerRef.current) reportManagerLifecycle(audioManagerRef.current);
    });

    const disposeStop = window.electronAPI.onStopDictation?.(() => {
      handleStop();
      onToggle?.();
    });

    const disposeForceStopped = window.electronAPI.onDictationForceStopped?.((payload) => {
      // Listed rather than negated: a future renderer-initiated stop would not
      // leave the keys down, and must not be swept in here.
      if (payload?.reason === "timeout" || payload?.reason === "reset") {
        pushForceStoppedRef.current = true;
      }
    });

    // Cleanup
    return () => {
      preparationGenerationRef.current += 1;
      if (recordingAttemptRef.current) recordingAttemptRef.current.abandoned = true;
      unsubscribePolicy();
      unsubscribeAuthBoundary();
      unsubscribeAccountBoundary();
      window.removeEventListener("storage", onFourierPreferenceChange);
      unsubscribeRecordingOwner();
      disposeToggle?.();
      disposeVoiceAgentToggle?.();
      disposeTranslationToggle?.();
      disposeRunTransform?.();
      cancelTransform();
      disposeStart?.();
      disposePrepare?.();
      disposeCancelPreparation?.();
      disposeStop?.();
      disposeForceStopped?.();
      // cleanup() ends recording without a state report, so release these here.
      if (wasRecordingRef.current) {
        wasRecordingRef.current = false;
        window.electronAPI?.unregisterCancelHotkey?.();
      }
      endMediaPauseSession();
      if (audioManagerRef.current) {
        const manager = audioManagerRef.current;
        manager.cleanup();
        if (stopLockRef.current) return;
        // Releasing during connection defers the stop to AudioManager, outside
        // performStopRecording. Keep its reservation until that stop settles.
        if (manager._streamingStopPromise) {
          const attempt = recordingAttemptRef.current;
          stopLockRef.current = true;
          const release = () => finishStop(attempt);
          manager._streamingStopPromise.then(release, release);
          return;
        }
        if (!startLockRef.current && !manager.getState().isPreparing) {
          reportLifecycle("idle");
        } else {
          reportManagerLifecycle(manager);
        }
      }
    };
  }, [
    toast,
    onToggle,
    canStartDictation,
    performStartRecording,
    performStopRecording,
    finishStop,
    dismissDictationError,
    onDictationError,
    reportLifecycle,
    reportManagerLifecycle,
    reserveRecording,
    settleTransform,
    cancelTransform,
    showCloudLimitPill,
    startMediaPauseSession,
    endMediaPauseSession,
    t,
  ]);

  const cancelRecording = useCallback(async () => {
    if (audioManagerRef.current) {
      preparationGenerationRef.current += 1;
      if (recordingAttemptRef.current) recordingAttemptRef.current.abandoned = true;
      setIsPreparing(false);
      setIsStopping(false);
      audioManagerRef.current.cancelPreparedMicCapture?.();
      window.electronAPI?.unregisterCancelHotkey?.();
      const state = audioManagerRef.current.getState();
      endMediaPauseSession();
      // A streaming start in its mic-open phase is not yet `isStreaming`;
      // only the streaming cancel knows how to abandon it.
      if (state.isStreaming || state.isStreamingStartInProgress) {
        return await audioManagerRef.current.cancelStreamingRecording();
      }
      const cancelled = audioManagerRef.current.cancelRecording();
      reportManagerLifecycle(audioManagerRef.current);
      return cancelled;
    }
    return false;
  }, [endMediaPauseSession, reportManagerLifecycle]);

  const cancelProcessing = useCallback(() => {
    if (cancelTransform()) return true;
    if (audioManagerRef.current) {
      return audioManagerRef.current.cancelProcessing();
    }
    return false;
  }, [cancelTransform]);

  const getAudioLevel = useCallback(
    () => audioManagerRef.current?.getRecordingAudioLevel() ?? null,
    []
  );

  useEffect(() => {
    if (!isRecording) return undefined;

    const reportAudioLevel = () => {
      const level = getAudioLevel();
      if (level === null) return;
      // The onboarding demo's pill draws its waveform from these levels.
      onDemoEventRef.current?.({ kind: demoKindRef.current, status: "level", level });
    };
    reportAudioLevel();
    const interval = setInterval(reportAudioLevel, DEMO_AUDIO_LEVEL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [getAudioLevel, isRecording]);

  const toggleListening = async ({
    voiceAgentRequested = false,
    translationRequested = false,
  } = {}) => {
    if (!isRecording && !isProcessing && !isPasting) {
      await performStartRecording({ voiceAgentRequested, translationRequested });
    } else if (isRecording) {
      await performStopRecording();
    }
  };

  return {
    isRecording,
    // A paste still waiting when the next recording starts must not paint that
    // recording's pill as processing.
    isProcessing: isProcessing || (isPasting && !isRecording),
    isStreaming,
    isAssistantVoice,
    isPreparing,
    isStopping,
    micCaptureStatus,
    transcript,
    partialTranscript,
    startRecording: performStartRecording,
    stopRecording: performStopRecording,
    cancelRecording,
    cancelProcessing,
    cancelTransform,
    toggleListening,
    getAudioLevel,
  };
};
