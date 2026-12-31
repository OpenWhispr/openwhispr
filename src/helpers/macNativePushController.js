const POST_STOP_COOLDOWN_MS = 300;

/**
 * Push-to-talk for the macOS keys only the native listener reports (Globe/Fn,
 * right-side modifiers, side mouse buttons), for the "dictation" and
 * "voiceAgent" slots. It holds the session and the post-stop cooldown;
 * WindowManager's preparePush/armPush/settlePush do the rest, as they do for
 * its other push sources.
 */
function createMacNativePushController({
  windowManager,
  textEditMonitor = null,
  debugLogger = null,
  now = () => Date.now(),
}) {
  let active = null;
  const lastStopTime = { dictation: 0, voiceAgent: 0 };

  // Lets go of the session without telling the renderer; the caller settles it.
  const take = (slotName = null) => {
    if (!active || (slotName && active.slotName !== slotName)) return null;
    const session = active;
    active = null;
    lastStopTime[session.slotName] = now();
    return session;
  };

  const finish = (reason, slotName = null) => {
    const session = take(slotName);
    if (!session) return false;
    windowManager.settlePush(session, reason);
    return true;
  };

  const handleDown = ({ source, key = null, slotName }) => {
    if (slotName === "dictation") {
      if (!windowManager.mainWindow || windowManager.mainWindow.isDestroyed()) return false;
      if (windowManager.isDictationProcessing() || windowManager._shouldBlockDictationInput()) {
        debugLogger?.debug(
          `[MacNativePush:${source}] Ignored — dictation processing or aux overlay active`
        );
        return false;
      }
    }

    // One hold at a time across every source, which also keeps a tap on the
    // other slot from firing while a key is held.
    if (active || windowManager.hasActivePushSession()) {
      debugLogger?.debug(`[MacNativePush:${source}] Ignored — another push hold is active`, {
        slotName,
      });
      return false;
    }

    if (windowManager.getSlotActivationMode(slotName) !== "push") {
      if (slotName === "voiceAgent") {
        windowManager.sendToggleVoiceAgent();
      } else {
        windowManager.sendToggleDictation();
      }
      return true;
    }

    if (!windowManager.canStartSlotPush(slotName)) return false;

    const downTime = now();
    if (downTime - lastStopTime[slotName] < POST_STOP_COOLDOWN_MS) {
      debugLogger?.debug(`[MacNativePush:${source}] Ignored — cooldown active`, { slotName });
      return false;
    }

    if (!windowManager.preparePush(slotName, textEditMonitor?.captureTargetPid?.())) return false;

    const session = {
      source,
      key,
      slotName,
      downTime,
      isRecording: false,
      holdTimerId: null,
      safetyTimeoutId: null,
    };
    active = session;
    windowManager.armPush(session, {
      isCurrent: () => active === session,
      drop: () => {
        active = null;
      },
      onTimeout: () => {
        debugLogger?.warn(`[MacNativePush:${source}] Push safety timeout`, { slotName }, "ptt");
        finish("timeout");
      },
    });
    return true;
  };

  const handleUp = ({ source, key = null, slotName = null }) => {
    if (!active || active.source !== source) return false;
    if (key && active.key && active.key !== key) return false;
    return finish("release", slotName);
  };

  // Another key pressed while Fn is held makes Fn a navigation modifier.
  const handleInterrupted = (source) => {
    if (!active || active.source !== source) return false;
    return finish("cancel");
  };

  const clearCooldown = (slotName = null) => {
    if (!slotName || slotName === "dictation") lastStopTime.dictation = 0;
    if (!slotName || slotName === "voiceAgent") lastStopTime.voiceAgent = 0;
  };

  return {
    handleDown,
    handleUp,
    handleInterrupted,
    take,
    clearCooldown,
    getState: () => active,
  };
}

module.exports = { createMacNativePushController };
