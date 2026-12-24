const { EventEmitter } = require("events");
const path = require("path");
const { app, ipcMain, shell } = require("electron");
const debugLogger = require("./debugLogger");
const voiceWorker = require("./voiceWorkerClient");
const voiceModels = require("./voiceModels");
const { pcm16ToWav } = require("../utils/audioUtils");
const {
  VAD_SAMPLE_RATE,
  CALL_LANGUAGES,
  buildVoiceWorkerConfig,
  float32ToPcm16Buffer,
  resolveCallRecognizer,
  toSpeechProfile,
} = require("./voiceConversationConfig");
const { checkVoiceConversationReadiness } = require("./voiceConversationReadiness");
const { BYOK_API_KEYS } = require("../config/secretKeys");
const { createDownloadSignal } = require("./downloadUtils");
const { getRunnableSpeechModel, listRunnableLocalModels } = require("../models/registryData.js");
const { getParakeetCapability } = require("./parakeetCapability");
const { getModelRuntime } = require("./parakeetModelInfo");

const WORKER_IDLE_STOP_MS = 5 * 60 * 1000;
const VOICE_LICENSE_FILE = path.join("assets", "licenses", "supertonic-3-LICENSE.txt");
// Whisper for a language no Parakeet model here knows: the larger, the better it hears.
const WHISPER_PREFERENCE = [
  "turbo",
  "turbo-q5",
  "large",
  "large-q5",
  "medium",
  "small",
  "base",
  "tiny",
];

const isNoSpeech = (result) =>
  result?.success === false &&
  (result.code === "NO_SPEECH_DETECTED" || result.message === "No audio detected");

// A voice call: the agent window streams echo-cancelled 16 kHz mic frames in; the
// worker's VAD + Smart Turn cut turns, a local speech model transcribes them here,
// and Supertonic TTS audio streams back out.
function registerVoiceConversationIpc({
  parakeetManager,
  whisperManager,
  isFromCallWindow,
  warmSemanticSearch,
  isMeetingRecording,
}) {
  let sender = null;
  let session = null;
  let nextSessionId = 1;
  let detachSessionRenderer = null;
  let workerIdleTimer = null;
  let workerStopping = null;
  let configuredKey = null;
  let configuredSampleRate = null;
  let configuredSmartTurn = false;
  let configuring = null;
  const conversationEvents = new EventEmitter();

  // A model the organization's policy refuses would refuse every turn; `onPolicy`
  // hears each fitting model's refusal code (null when allowed, downloaded or not),
  // so readiness can tell a refused model from one that a download would bring.
  const recognizerFor = ({ language, preferredParakeet, preferredWhisper } = {}, onPolicy) => {
    const usable = (manager, name) => {
      const refusal = manager.localModelPolicy?.failure("transcription", name);
      onPolicy?.(refusal?.code ?? null);
      return !refusal && manager.isModelDownloaded(name);
    };
    return resolveCallRecognizer(language, {
      parakeetModels: listRunnableLocalModels("parakeetModels").map(([id, model]) => ({
        id,
        supportedLanguages: model.supportedLanguages,
        modelType: model.modelType,
      })),
      preferredParakeet,
      // Below macOS 15.5 sherpa-onnx refuses every decode, and some models (such as
      // Cohere ONNX on Intel Macs) lack a runnable runtime even when files exist on disk.
      isParakeetDownloaded: (name) =>
        getParakeetCapability().supported &&
        (parakeetManager.serverManager?.isAvailable?.(getModelRuntime(name), name) ?? true) &&
        usable(parakeetManager, name),
      whisperModels: [preferredWhisper, ...WHISPER_PREFERENCE].filter(
        (name) => Boolean(name) && Boolean(getRunnableSpeechModel("whisperModels", name))
      ),
      isWhisperDownloaded: (name) => usable(whisperManager, name),
    });
  };

  // One way out of a session, whoever ends it: the renderer's stop, a worker crash,
  // a meeting, or the renderer reloading or crashing. The last never reaches stop.
  const endSession = () => {
    detachSessionRenderer?.();
    detachSessionRenderer = null;
    if (!session) return;
    session = null;
    // The worker holds the VAD, Smart Turn and Supertonic TTS in memory; like the ONNX
    // worker, it goes once idle, and the next session respawns and reconfigures it.
    clearTimeout(workerIdleTimer);
    workerIdleTimer = setTimeout(() => {
      if (session) return;
      workerStopping = voiceWorker.stop().finally(() => {
        workerStopping = null;
      });
    }, WORKER_IDLE_STOP_MS);
    workerIdleTimer.unref?.();
  };

  const beginSession = (webContents, fields) => {
    detachSessionRenderer?.();
    clearTimeout(workerIdleTimer);
    const rendererEvents = ["did-navigate", "render-process-gone", "destroyed"];
    for (const name of rendererEvents) webContents.once(name, endSession);
    detachSessionRenderer = () => {
      for (const name of rendererEvents) webContents.removeListener(name, endSession);
    };
    // Turns decode one at a time, so they reach the renderer in the order they were spoken.
    const id = nextSessionId++;
    session = { id, inputId: id, turns: Promise.resolve(), inputPaused: false, ...fields };
    return session;
  };

  const send = (payload) => {
    if (!sender || sender.isDestroyed()) return;
    sender.send("voice-conversation:event", payload);
  };

  const transcribe = async (wav, recognizer) => {
    const result =
      recognizer.engine === "whisper"
        ? await whisperManager.transcribeLocalWhisper(wav, {
            model: recognizer.model,
            language: recognizer.language,
          })
        : await parakeetManager.transcribeLocalParakeet(wav, {
            model: recognizer.model,
            ...(recognizer.language ? { language: recognizer.language } : {}),
          });
    // "No speech" is a cough or a noise: an empty transcript, which resumes a paused answer.
    if (isNoSpeech(result)) return "";
    if (result?.success === false) {
      throw new Error(result.error || result.message || "transcription failed");
    }
    // A partial transcript can omit the correction that cancels an action.
    if (result?.warning === "truncated") throw new Error("Incomplete voice transcription");
    return result?.text?.trim() || "";
  };

  // The worker's input ID changes on resume. The renderer keeps its call ID.
  const currentInput = (id) => session && !session.inputPaused && session.inputId === id;
  voiceWorker.on("speech-start", ({ sessionId } = {}) => {
    if (currentInput(sessionId)) {
      send({ type: "speech-start", sessionId: session.id, at: Date.now() });
    }
  });

  voiceWorker.on("speech-segment", ({ samples, endpoint, sessionId }) => {
    const turnSession = session;
    if (!currentInput(sessionId)) return;
    // Heard by the model of the language it was spoken in, even if the language changes while it waits.
    const { recognizer } = turnSession;
    const endedAt = Date.now();
    const speechMs = Math.round((samples.length / VAD_SAMPLE_RATE) * 1000);
    turnSession.turns = turnSession.turns.then(async () => {
      if (!currentInput(sessionId)) return;
      try {
        const wav = pcm16ToWav(float32ToPcm16Buffer(samples), VAD_SAMPLE_RATE);
        const text = await transcribe(wav, recognizer);
        if (!currentInput(sessionId)) return;
        send({
          type: "transcript",
          sessionId: turnSession.id,
          text,
          speechMs,
          sttMs: Date.now() - endedAt,
          endedAt,
          endpoint: endpoint || null,
        });
      } catch (error) {
        debugLogger.error("voice conversation transcription failed", { error: error?.message });
        if (currentInput(sessionId)) {
          send({
            type: "error",
            stage: "stt",
            endedAt,
            sessionId: turnSession.id,
            message: error?.message || String(error),
          });
        }
      }
    });
  });

  voiceWorker.on("tts-audio", ({ utteranceId, samples }) => {
    send({ type: "tts-audio", utteranceId, samples });
  });

  voiceWorker.on("exit", ({ code, killedForTimeout }) => {
    configuredKey = null;
    configuring = null;
    if (!session) return;
    const endedSessionId = session.id;
    // Mic frames would otherwise go nowhere while the renderer keeps listening.
    endSession();
    // Exit code 0 is our own shutdown (app quit), not a crash worth a notice, unless we
    // killed a hung worker: a kill can report 0 too (it always does on Windows).
    if (code !== 0 || killedForTimeout) {
      send({
        type: "error",
        stage: "worker",
        sessionId: endedSessionId,
        message: `voice worker exited (${code})`,
      });
    }
  });

  // End-to-end harness: the renderer reports each finished turn; the runner
  // (voiceHarnessRunner.js) waits on these to score scripted conversations.
  const harnessEnabled = !app?.isPackaged && process.env.OPENWHISPR_VOICE_HARNESS === "1";
  ipcMain.handle("voice-conversation:harness-enabled", (event) =>
    isFromCallWindow(event) ? harnessEnabled : false
  );
  if (harnessEnabled) {
    ipcMain.on("voice-conversation:turn-report", (event, report) => {
      if (!isFromCallWindow(event)) return;
      conversationEvents.emit("turn-report", report);
    });
    ipcMain.on("voice-conversation:turn-event", (event, turnEvent) => {
      if (!isFromCallWindow(event)) return;
      conversationEvents.emit("turn-event", turnEvent);
    });
    require("./voiceHarnessRunner")
      .runVoiceHarness({
        voiceWorker,
        conversationEvents,
        getSession: () => session,
        sendToRenderer: (channel) => {
          if (sender && !sender.isDestroyed()) sender.send(channel);
        },
      })
      .catch((error) => debugLogger.error("voice harness failed", { error: error?.message }));
  }

  ipcMain.handle("voice-conversation:start", async (event, options = {}) => {
    if (!isFromCallWindow(event)) throw new Error("not-call-window");
    if (!voiceModels.getVoiceModelStatus().ready) throw new Error("voice-models-missing");
    await parakeetManager.localModelPolicy?.resolve().catch(() => {});
    const recognizer = recognizerFor(options);
    if (!recognizer) throw new Error("speech-model-missing");
    // A worker still shutting down would take the new session down with it when it exits.
    if (workerStopping) await workerStopping;
    // Checked again here: the call window may have crashed/closed or a meeting may have started.
    if (!isFromCallWindow(event) || event.sender.isDestroyed()) throw new Error("not-call-window");
    if (isMeetingRecording?.()) throw new Error("meeting-recording");
    sender = event.sender;
    const config = buildVoiceWorkerConfig({ modelPaths: voiceModels.getVoiceModelPaths() });
    const configKey = JSON.stringify([config.vad.sileroVad.model, config.smartTurn]);
    // The session begins before the worker loads; a stop during the load ends it and wins.
    const starting = beginSession(event.sender, {
      recognizer,
      sampleRate: configuredSampleRate,
      // Named in the harness report.
      brainModel: typeof options.brainModel === "string" ? options.brainModel : null,
    });
    const sessionId = starting.id;
    let loadMs = 0;
    if (configuredKey !== configKey || !voiceWorker.running) {
      let result;
      let shared = false;
      try {
        if (configuring && configuring.configKey === configKey) {
          shared = true;
          result = await configuring.promise;
        } else {
          if (configuring) await configuring.promise.catch(() => {});
          if (configuredKey === configKey && voiceWorker.running) {
            shared = true;
            result = {
              sampleRate: configuredSampleRate,
              loadMs: 0,
              smartTurn: configuredSmartTurn,
            };
          } else {
            const pending = voiceWorker.request("configure", { ...config, sessionId });
            configuring = { configKey, promise: pending };
            try {
              result = await pending;
            } finally {
              if (configuring?.promise === pending) configuring = null;
            }
          }
        }
      } catch (error) {
        if (session === starting) endSession();
        throw error;
      }
      configuredKey = configKey;
      configuredSmartTurn = result.smartTurn;
      loadMs = shared ? 0 : result.loadMs;
      starting.sampleRate = result.sampleRate;
      configuredSampleRate = result.sampleRate;
      if (shared && session === starting) {
        voiceWorker.notify("vad-reset", { sessionId });
      }
    } else {
      voiceWorker.notify("vad-reset", { sessionId });
    }
    const { sampleRate } = starting;
    const info = { sessionId, sampleRate, loadMs, smartTurn: configuredSmartTurn };
    if (session !== starting) return info;
    conversationEvents.emit("session-started", session);
    // Warm the speech model now: a cold server start (~3 s) would otherwise land on the first turn.
    const warm =
      recognizer.engine === "whisper"
        ? whisperManager.startServer(recognizer.model, whisperManager.resolveGpuStartOptions())
        : parakeetManager.startServer(recognizer.model, recognizer.language);
    Promise.resolve(warm).catch((error) => {
      debugLogger.warn("voice conversation speech model warm-up failed", { error: error?.message });
    });
    // Turns look up notes by meaning; a cold index would answer the first ones by keyword.
    Promise.resolve(warmSemanticSearch?.()).catch((error) => {
      debugLogger.warn("voice conversation semantic search warm-up failed", {
        error: error?.message,
      });
    });
    debugLogger.info("voice conversation started", {
      smartTurn: configuredSmartTurn,
      minSilenceMs: Math.round(config.vad.sileroVad.minSilenceDuration * 1000),
      maxSilenceMs: config.smartTurn?.maxSilenceMs ?? null,
      loadMs,
      sampleRate,
      recognizer,
    });
    return info;
  });

  // Starts the voice model if needed; on a running server this resets llama-server's
  // 5-minute idle timer. Called at session start (so the first turn skips the cold
  // start) and every minute after.
  ipcMain.handle("voice-conversation:keep-model-warm", async (event, modelId) => {
    if (!isFromCallWindow(event)) return { warmed: false };
    const modelManager = require("./modelManagerBridge").default;
    return { warmed: await modelManager.prewarmServer(modelId) };
  });

  ipcMain.on("voice-conversation:mic", (event, samples) => {
    // One Silero window per message; anything else isn't our session's mic.
    if (!session || session.inputPaused || !isFromCallWindow(event) || event.sender !== sender)
      return;
    if (!(samples instanceof Float32Array) || samples.length > VAD_SAMPLE_RATE) return;
    voiceWorker.notify("vad-feed", { samples });
  });

  // Microphone off, or a card asking for a secret: nothing heard meanwhile becomes a
  // turn, and speech cut off by the pause doesn't commit later.
  ipcMain.handle("voice-conversation:pause-input", (event, sessionId, paused) => {
    if (!session || !isFromCallWindow(event) || event.sender !== sender || sessionId !== session.id)
      return false;
    if (session.inputPaused === (paused === true)) return true;
    session.inputPaused = paused === true;
    if (!session.inputPaused) session.inputId = nextSessionId++;
    voiceWorker.notify("vad-reset", { sessionId: session.inputId });
    return true;
  });

  // A reply paused for the user's speech: a word or two ends the turn at its first pause,
  // so a backchannel or a stop word doesn't wait out the end-of-turn silence.
  ipcMain.on("voice-conversation:hold-reply", (event, sessionId, held) => {
    if (!session || !isFromCallWindow(event) || event.sender !== sender || sessionId !== session.id)
      return;
    voiceWorker.notify("reply-held", { held: held === true });
  });

  // The call's language changed: later turns are heard by a model that knows it.
  ipcMain.handle("voice-conversation:set-language", async (event, sessionId, request = {}) => {
    if (!session || !isFromCallWindow(event) || event.sender !== sender || sessionId !== session.id)
      return false;
    await parakeetManager.localModelPolicy?.resolve().catch(() => {});
    if (!session || event.sender !== sender || sessionId !== session.id) return false;
    const recognizer = recognizerFor(request);
    if (!recognizer) return false;
    session.recognizer = recognizer;
    const warm =
      recognizer.engine === "whisper"
        ? whisperManager.startServer(recognizer.model, whisperManager.resolveGpuStartOptions())
        : parakeetManager.startServer(recognizer.model, recognizer.language);
    Promise.resolve(warm).catch((error) => {
      debugLogger.warn("voice conversation speech model warm-up failed", { error: error?.message });
    });
    debugLogger.info("voice conversation language changed", { recognizer });
    return true;
  });

  ipcMain.handle("voice-conversation:speak", (event, request = {}) => {
    if (!session || !isFromCallWindow(event) || event.sender !== sender) return { cancelled: true };
    return voiceWorker.request("speak", {
      utteranceId: request.utteranceId,
      text: request.text,
      profile: toSpeechProfile(request.profile),
    });
  });

  // A handful of short, fixed lines; anything else isn't what this is for.
  ipcMain.handle("voice-conversation:prepare-speech", (event, request = {}) => {
    if (!session || !isFromCallWindow(event) || event.sender !== sender || !voiceWorker.running)
      return { queued: 0 };
    if (!Array.isArray(request.texts)) return { queued: 0 };
    const lines = request.texts.filter((text) => typeof text === "string" && text.length <= 200);
    return voiceWorker.request("prepare-speech", {
      texts: lines.slice(0, 16),
      profile: toSpeechProfile(request.profile),
    });
  });

  ipcMain.handle("voice-conversation:get-readiness", async (event, request = {}) => {
    if (!isFromCallWindow(event)) return { ready: false, reason: "language-unsupported" };
    // The settled verdict, so readiness picks the model a turn will be allowed to use.
    await parakeetManager.localModelPolicy?.resolve().catch(() => {});
    const brain = request.brain || {};
    let brainDownloaded = false;
    if (brain.mode === "local" && brain.model) {
      const modelManager = require("./modelManagerBridge").default;
      modelManager.ensureInitialized();
      brainDownloaded = await modelManager.isModelDownloaded(brain.model).catch(() => false);
    }
    // The standard BYOK providers keep their key in the environment; custom and
    // enterprise providers have their own credentials, so they aren't checked here.
    const byokKey = BYOK_API_KEYS.find((entry) => entry.base === brain.provider);
    // Refused only when no model that fits is allowed: an allowed one can still be downloaded.
    let refusal = null;
    let allowed = false;
    const trackPolicy = (code) => {
      if (code) refusal ??= code;
      else allowed = true;
    };
    const recognizer = recognizerFor(request, trackPolicy);
    const otherLanguageHeard =
      !recognizer &&
      request.language === "auto" &&
      CALL_LANGUAGES.some(
        (language) => language !== "auto" && recognizerFor({ ...request, language })
      );
    // On macOS < 15.5 with Auto, Parakeet is skipped before policy runs; check fixed-language
    // models so an org-wide local transcription refusal still reports before any download.
    if (!recognizer && !allowed && !refusal && request.language === "auto") {
      for (const language of CALL_LANGUAGES) {
        if (language !== "auto") recognizerFor({ ...request, language }, trackPolicy);
      }
    }
    return checkVoiceConversationReadiness({
      meetingRecording: Boolean(isMeetingRecording?.()),
      modelStatus: voiceModels.getVoiceModelStatus(),
      recognizer,
      refusal: allowed ? null : refusal,
      language: request.language,
      otherLanguageHeard,
      brain: {
        mode: brain.mode,
        model: brain.model,
        downloaded: brainDownloaded,
        signedIn: Boolean(brain.signedIn),
        keyMissing: brain.mode === "providers" && Boolean(byokKey) && !process.env[byokKey.env],
      },
    });
  });

  // Which call languages a downloaded speech model can hear now, for the language picker.
  ipcMain.handle("voice-conversation:languages", async (event, request = {}) => {
    if (!isFromCallWindow(event)) return [];
    await parakeetManager.localModelPolicy?.resolve().catch(() => {});
    return CALL_LANGUAGES.map((language) => ({
      language,
      engine: recognizerFor({ ...request, language })?.engine ?? null,
    }));
  });

  let modelDownload = null;
  let previousDownload = Promise.resolve();
  ipcMain.handle("voice-conversation:download-models", async (event) => {
    if (!isFromCallWindow(event)) throw new Error("not-call-window");
    if (modelDownload) return modelDownload.promise;
    // downloadFile takes this { aborted, onAbort } signal, not an AbortSignal.
    const { signal, abort } = createDownloadSignal();
    const waitForPrevious = previousDownload;
    const entry = { abort, promise: null };
    const promise = (async () => {
      // Wait for an aborted download's file cleanup before reusing the same .tmp/archive paths.
      await waitForPrevious;
      if (signal.aborted) throw Object.assign(new Error("Download cancelled"), { isAbort: true });
      return voiceModels.downloadVoiceModels({
        signal,
        onProgress: (progress) => {
          if (!event.sender.isDestroyed())
            event.sender.send("voice-conversation:download-progress", progress);
        },
      });
    })().finally(() => {
      if (modelDownload === entry) modelDownload = null;
    });
    entry.promise = promise;
    modelDownload = entry;
    return promise;
  });

  ipcMain.handle("voice-conversation:cancel-download", (event) => {
    if (!isFromCallWindow(event)) return { cancelled: false };
    const current = modelDownload;
    modelDownload = null;
    if (current) {
      previousDownload = current.promise.catch(() => {});
      current.abort();
    }
    return { cancelled: Boolean(current) };
  });

  ipcMain.handle("voice-conversation:open-voice-license", async (event) => {
    if (!isFromCallWindow(event)) return { opened: false };
    const assetsRoot = app.isPackaged
      ? path.join(process.resourcesPath, "src")
      : path.join(__dirname, "..");
    const failure = await shell.openPath(path.join(assetsRoot, VOICE_LICENSE_FILE));
    return { opened: !failure };
  });

  ipcMain.handle("voice-conversation:cancel-speech", (event, { utteranceId } = {}) => {
    if (!isFromCallWindow(event)) return { cancelled: false };
    return voiceWorker.running
      ? voiceWorker.request("cancel", { utteranceId })
      : { cancelled: true };
  });

  // A late stop from an earlier session (stop, then start again quickly) must not end
  // the new one, so it names the session it means.
  ipcMain.handle("voice-conversation:stop", (event, sessionId) => {
    if (!session || !isFromCallWindow(event) || event.sender !== sender) return { stopped: false };
    if (sessionId != null && sessionId !== session.id) return { stopped: false };
    endSession();
    voiceWorker.notify("vad-reset", {});
    return { stopped: true };
  });

  return {
    // A meeting recording takes the mic, and the assistant would answer the meeting.
    endSessionForMeeting() {
      if (!session) return;
      const endedSessionId = session.id;
      endSession();
      send({ type: "ended", reason: "meeting", sessionId: endedSessionId });
    },
  };
}

module.exports = { registerVoiceConversationIpc };
