const DEFAULT_MIN_HOLD_DURATION_MS = 150;
const DEFAULT_POST_STOP_COOLDOWN_MS = 300;
const DEFAULT_MAX_PUSH_DURATION_MS = 300000;

/**
 * Shared macOS native key push-to-talk controller for Globe/Fn, right-side
 * modifiers, and side mouse buttons across both "dictation" and "voiceAgent".
 * Enforces cross-slot mutual exclusion, hold threshold, cooldown, max hold
 * ceiling, Fn+key interruption, and clean reset on hotkey/mode changes.
 */
function createMacNativePushController({
  windowManager,
  textEditMonitor = null,
  debugLogger = null,
  isMainWindowLive = () =>
    Boolean(windowManager.mainWindow && !windowManager.mainWindow.isDestroyed()),
  minHoldDurationMs = DEFAULT_MIN_HOLD_DURATION_MS,
  postStopCooldownMs = DEFAULT_POST_STOP_COOLDOWN_MS,
  maxPushDurationMs = DEFAULT_MAX_PUSH_DURATION_MS,
  now = () => Date.now(),
} = {}) {
  let active = null;
  const lastStopTime = {
    dictation: 0,
    voiceAgent: 0,
  };

  const clearTimers = (session) => {
    if (session.holdTimerId) {
      clearTimeout(session.holdTimerId);
      session.holdTimerId = null;
    }
    if (session.safetyTimeoutId) {
      clearTimeout(session.safetyTimeoutId);
      session.safetyTimeoutId = null;
    }
  };

  const finishActive = ({ reason = "release", interrupted = false } = {}) => {
    if (!active) return false;
    const session = active;
    active = null;
    clearTimers(session);
    lastStopTime[session.slotName] = now();

    if (
      !interrupted &&
      reason !== "release" &&
      (session.slotName === "dictation" || windowManager._onboardingActive)
    ) {
      windowManager._notifyPushForceStopped?.(reason);
    }

    if (session.isRecording) {
      if (interrupted) {
        if (session.slotName === "voiceAgent") {
          windowManager.sendCancelVoiceAgent();
        } else {
          windowManager.sendCancelDictation();
        }
      } else if (session.slotName === "voiceAgent") {
        debugLogger?.debug(`[MacNativePush:${session.source}] Stopping voice agent (push release)`);
        windowManager.sendStopVoiceAgent();
      } else {
        debugLogger?.debug(`[MacNativePush:${session.source}] Stopping dictation (push release)`);
        windowManager.sendStopDictation();
      }
    } else if (session.slotName === "voiceAgent") {
      windowManager.sendCancelVoiceAgentPreparation();
    } else {
      windowManager.sendCancelDictationPreparation();
      windowManager.hideDictationPanel();
    }
    return true;
  };

  const handleDown = ({ source, key = null, slotName }) => {
    if (slotName !== "dictation" && slotName !== "voiceAgent") return false;
    const activationMode = windowManager.getSlotActivationMode(slotName);

    if (slotName === "dictation") {
      if (!isMainWindowLive()) {
        debugLogger?.debug(`[MacNativePush:${source}] Ignored — mainWindow not live`);
        return false;
      }
      if (windowManager.isDictationProcessing() || windowManager._shouldBlockDictationInput()) {
        debugLogger?.debug(
          `[MacNativePush:${source}] Ignored — dictation processing or aux overlay active`
        );
        return false;
      }
    }

    // Mutual exclusion across all active push holds (native + compound), including
    // blocking Tap on another slot while a push hold is active.
    if (
      active ||
      windowManager.hasActivePushSession?.() ||
      windowManager.macCompoundPushState?.active ||
      windowManager.winPushState?.active
    ) {
      debugLogger?.debug(`[MacNativePush:${source}] Ignored — another push hold is active`, {
        slotName,
        activeSlot: active?.slotName ?? null,
      });
      return false;
    }

    if (activationMode !== "push") {
      if (slotName === "voiceAgent") {
        windowManager.sendToggleVoiceAgent();
      } else {
        windowManager.sendToggleDictation();
      }
      return true;
    }

    if (!windowManager.canStartSlotPush(slotName)) {
      debugLogger?.debug(`[MacNativePush:${source}] Ignored — slot push blocked`, { slotName });
      return false;
    }

    const pressTime = now();
    if (pressTime - (lastStopTime[slotName] || 0) < postStopCooldownMs) {
      debugLogger?.debug(`[MacNativePush:${source}] Ignored — cooldown active`, { slotName });
      return false;
    }

    if (slotName === "voiceAgent") {
      if (!windowManager.sendPrepareVoiceAgent()) {
        return false;
      }
    } else {
      const targetPidPromise = textEditMonitor?.captureTargetPid?.();
      windowManager.showDictationPanel({ reposition: true, targetPidPromise });
      windowManager.sendPrepareDictation();
    }

    const session = {
      source,
      key,
      slotName,
      downTime: pressTime,
      isRecording: false,
      holdTimerId: null,
      safetyTimeoutId: null,
    };
    active = session;

    session.holdTimerId = setTimeout(() => {
      if (active !== session || session.isRecording) return;
      session.holdTimerId = null;
      debugLogger?.debug(`[MacNativePush:${source}] Starting ${slotName} (push hold)`);
      const started =
        slotName === "voiceAgent"
          ? windowManager.sendStartVoiceAgent()
          : windowManager.sendStartDictation();
      if (started === false) {
        if (active === session) {
          active = null;
          clearTimers(session);
        }
        return;
      }
      session.isRecording = true;
    }, minHoldDurationMs);

    session.safetyTimeoutId = setTimeout(() => {
      if (active !== session) return;
      debugLogger?.warn(`[MacNativePush:${source}] Push safety timeout`, { slotName }, "ptt");
      finishActive({ reason: "timeout" });
    }, maxPushDurationMs);

    return true;
  };

  const handleUp = ({ source, key = null, slotName = null }) => {
    if (!active) {
      debugLogger?.debug(`[MacNativePush:${source}] Release without a registered press — ignored`, {
        key,
        slotName,
      });
      return false;
    }
    if (active.source !== source) return false;
    if (slotName && active.slotName !== slotName) return false;
    if (key && active.key && active.key !== key) return false;
    return finishActive({ reason: "release" });
  };

  const handleInterrupted = (source = "globe") => {
    if (!active || active.source !== source) return false;
    debugLogger?.debug(`[MacNativePush:${source}] Key interrupted push-to-talk`, {
      slotName: active.slotName,
      wasRecording: active.isRecording,
    });
    return finishActive({ reason: "interrupt", interrupted: true });
  };

  const stopExternal = (slotName = null) => {
    if (!active || (slotName && active.slotName !== slotName)) return false;
    return finishActive({ reason: "external" });
  };

  const cancelExternal = (slotName = null) => {
    if (!active || (slotName && active.slotName !== slotName)) {
      return { hadActivePush: false, wasPushRecording: false };
    }
    const session = active;
    active = null;
    clearTimers(session);
    lastStopTime[session.slotName] = now();
    return { hadActivePush: true, wasPushRecording: Boolean(session.isRecording) };
  };

  const cancelActive = (slotName = null) => {
    if (!active || (slotName && active.slotName !== slotName)) return false;
    return finishActive({ reason: "cancel", interrupted: true });
  };

  const reset = (slotName = null) => {
    if (active && (!slotName || active.slotName === slotName)) {
      finishActive({ reason: "reset" });
    }
    if (!slotName || slotName === "dictation") lastStopTime.dictation = 0;
    if (!slotName || slotName === "voiceAgent") lastStopTime.voiceAgent = 0;
  };

  const getState = () => (active ? { ...active } : null);

  return {
    handleDown,
    handleUp,
    handleInterrupted,
    stopExternal,
    cancelExternal,
    cancelActive,
    reset,
    getState,
  };
}

module.exports = {
  createMacNativePushController,
  DEFAULT_MIN_HOLD_DURATION_MS,
  DEFAULT_POST_STOP_COOLDOWN_MS,
  DEFAULT_MAX_PUSH_DURATION_MS,
};
