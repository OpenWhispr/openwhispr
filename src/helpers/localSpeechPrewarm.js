const debugLogger = require("./debugLogger");
const { DICTATION_LIFECYCLE } = require("./dictationLifecycle");

// Starts a cold local speech server when dictation recording begins so model loading
// overlaps with speech capture (e.g. after Cohere ONNX idle unload or an engine switch),
// without interrupting a server already serving or starting another model.
function createLocalSpeechPrewarm({ parakeetManager, whisperManager, startWhisper }) {
  let dictationActive = false;
  let agentVoiceActive = false;
  let route = null;

  // Only speech that uses Whisper keeps its model loaded
  function updateWhisperHolds() {
    const usesWhisper = route?.engine === "whisper";
    const server = whisperManager?.serverManager;
    server?.setIdleHold?.("dictation", usesWhisper && dictationActive);
    server?.setIdleHold?.("agent-voice", usesWhisper && agentVoiceActive);
  }

  function maybeWarm(vadContext = "dictation") {
    if ((!dictationActive && !agentVoiceActive) || !route) return;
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
          ? startWhisper(current.model, vadContext)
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
      updateWhisperHolds();
      maybeWarm(dictationActive ? "dictation" : "noteRecording");
    },
    setLifecycleState(state) {
      if (state !== DICTATION_LIFECYCLE.RECORDING && state !== DICTATION_LIFECYCLE.IDLE) return;
      const isRecording = state === DICTATION_LIFECYCLE.RECORDING;
      if (dictationActive === isRecording) return;
      dictationActive = isRecording;
      updateWhisperHolds();
      if (isRecording) maybeWarm("dictation");
    },
    setAgentVoiceState(state) {
      const isActive = state !== "idle";
      if (agentVoiceActive === isActive) return;
      agentVoiceActive = isActive;
      updateWhisperHolds();
      if (state === "recording") maybeWarm("noteRecording");
    },
  };
}

module.exports = { createLocalSpeechPrewarm };
