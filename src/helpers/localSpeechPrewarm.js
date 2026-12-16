const debugLogger = require("./debugLogger");
const { DICTATION_LIFECYCLE } = require("./dictationLifecycle");

// Starts a cold local speech server when dictation recording begins so model loading
// overlaps with speech capture (e.g. after Cohere ONNX idle unload or an engine switch),
// without interrupting a server already serving or starting another model.
function createLocalSpeechPrewarm({ parakeetManager, whisperManager, startWhisper }) {
  let active = false;
  let route = null;

  function maybeWarm() {
    if (!active || !route) return;
    const current = route;
    const manager = current.engine === "parakeet" ? parakeetManager : whisperManager;
    let downloaded = false;
    try {
      downloaded = Boolean(manager?.isModelDownloaded?.(current.model));
    } catch {
      return;
    }
    if (!downloaded) return;
    if (current.engine === "whisper" && manager.isRewarmingAfterWake?.()) return;
    const status = manager.getServerStatus?.();
    if (!status || status.running || status.starting || manager.serverManager?.startupPromise) {
      return;
    }

    const promise =
      current.engine === "parakeet"
        ? manager.startServer(current.model, current.language)
        : startWhisper
          ? startWhisper(current.model)
          : manager.startServer(current.model);
    promise?.catch((error) => {
      debugLogger.debug("Local speech dictation pre-warm failed", {
        engine: current.engine,
        model: current.model,
        error: error.message,
      });
    });
  }

  return {
    setRoute(nextRoute) {
      const normalized =
        nextRoute && typeof nextRoute.model === "string" && nextRoute.model
          ? {
              engine: nextRoute.engine,
              model: nextRoute.model,
              language: nextRoute.language || undefined,
            }
          : null;
      if (
        route?.engine === normalized?.engine &&
        route?.model === normalized?.model &&
        route?.language === normalized?.language
      ) {
        return;
      }
      route = normalized;
      maybeWarm();
    },
    setLifecycleState(state) {
      if (state !== DICTATION_LIFECYCLE.RECORDING && state !== DICTATION_LIFECYCLE.IDLE) return;
      const isRecording = state === DICTATION_LIFECYCLE.RECORDING;
      if (active === isRecording) return;
      active = isRecording;
      whisperManager?.serverManager?.setIdleHold?.("dictation", isRecording);
      maybeWarm();
    },
  };
}

module.exports = { createLocalSpeechPrewarm };
