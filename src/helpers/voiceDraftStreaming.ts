import {
  buildStreamingSessionOptions,
  evaluateHostedSttLanguageRouting,
  hostedSttDetectedLanguageFields,
  HOSTED_STT_PROVIDER,
  isCloudMeteredStream,
  isElevenLabsRealtimeDictationSelection,
  isGeminiLiveSelection,
  isOpenAiRealtimeSelection,
  isRegistryStreamingModel,
  resolveHostedSttLanguageRoutingMode,
  resolveStreamingProviderName,
} from "./dictationStreamingRouting";
import {
  createLocalSpeechGateState,
  getLocalSpeechGateDecision,
  recordPcm16SpeechWindow,
} from "./localSpeechGate";
import { isHostedSttStreaming, isSelfHostedTranscription } from "./selfHostedTranscription";
import { isByokLiveCaptureStream } from "./transcriptionFallback";
import { isStreamingOnlySelection } from "./transcriptionRoute";
import { getTranscriptionApiKey } from "../services/fileTranscription";
import { isManagedTranscriptionActive } from "../services/managedTranscription";
import { getSettings } from "../stores/settingsStore";
import { createCaptureAudioContext } from "../utils/audioContext";
import { getBaseLanguageCode } from "../utils/languageSupport";
import { getPcmStreamingWorkletUrl } from "../utils/pcmStreamingWorklet";
import { getEffectiveDictionaryWords } from "../utils/snippets";

const SAMPLE_RATE = 16000;
const STT_CONFIG_TTL_MS = 30_000;
const MAX_HELD_FRAMES = 250; // ~12.5s of 50ms PCM16 frames during handshake
const WORKLET_FLUSH_WATCHDOG_MS = 500;
const CONNECT_SETTLE_TIMEOUT_MS = 2500;
const STREAMING_QUIET_MS = 180;
const STREAMING_CEILING_MS = 1200;

type SttConfigSnapshot = NonNullable<
  Awaited<ReturnType<NonNullable<Window["electronAPI"]["getSttConfig"]>>>
>;

interface StreamingAdapter {
  finalizeAcknowledged?: boolean;
  preferStopTranscript?: boolean;
  isCaptureScoped?: boolean;
  start: (
    opts: Record<string, unknown>
  ) => Promise<{ success: boolean; error?: string; code?: string }>;
  send: (buf: ArrayBuffer) => void;
  finalize?: () => Promise<Record<string, unknown>> | void;
  stop: () => Promise<{
    success: boolean;
    text?: string;
    model?: string;
    finalStatus?: "completed" | "failed" | "aborted";
    audioBytesSent?: number;
    asrFinalMs?: number;
  }>;
  abort?: () => Promise<{ success: boolean }> | void;
  onPartial?: (cb: (text: string) => void) => () => void;
  onFinal?: (cb: (text: string) => void) => () => void;
  onError?: (cb: (error: unknown) => void) => () => void;
  onSessionEnd?: (cb: (data: { text?: string }) => void) => () => void;
  release?: () => void;
}

let cachedSttConfig: SttConfigSnapshot | null = null;
let cachedSttConfigAt = 0;
let sttConfigGeneration = 0;
let sttConfigInFlight: Promise<SttConfigSnapshot | null> | null = null;

export function resetVoiceDraftSttConfigCache(): void {
  sttConfigGeneration += 1;
  cachedSttConfig = null;
  cachedSttConfigAt = 0;
  sttConfigInFlight = null;
}

export async function ensureVoiceDraftSttConfig(): Promise<SttConfigSnapshot | null> {
  const getSttConfig = window.electronAPI?.getSttConfig;
  if (!getSttConfig) return null;
  const now = Date.now();
  if (cachedSttConfig && now - cachedSttConfigAt < STT_CONFIG_TTL_MS) {
    return cachedSttConfig;
  }
  if (sttConfigInFlight) return sttConfigInFlight;
  const gen = sttConfigGeneration;
  const request = getSttConfig()
    .then((config) => {
      if (gen === sttConfigGeneration && config?.success) {
        cachedSttConfig = config;
        cachedSttConfigAt = Date.now();
        return config;
      }
      return cachedSttConfig;
    })
    .catch(() => cachedSttConfig)
    .finally(() => {
      if (sttConfigInFlight === request) sttConfigInFlight = null;
    });
  sttConfigInFlight = request;
  return request;
}

function getStreamingAdapter(
  providerName: string,
  captureId?: string,
  { isLiveCapture = false }: { isLiveCapture?: boolean } = {}
): StreamingAdapter | null {
  const api = window.electronAPI;
  if (!api) return null;

  if (providerName === "gemini") {
    if (!api.geminiStreamingStart || !api.geminiStreamingSend || !api.geminiStreamingStop) {
      return null;
    }
    return {
      finalizeAcknowledged: true,
      preferStopTranscript: true,
      start: (opts) => api.geminiStreamingStart!(opts as never),
      send: (buf) => api.geminiStreamingSend!(buf),
      finalize: () => api.geminiStreamingFinalize?.(),
      stop: () => api.geminiStreamingStop!(),
      onPartial: api.onGeminiPartialTranscript,
      onFinal: api.onGeminiFinalTranscript,
      onError: api.onGeminiError as StreamingAdapter["onError"],
      onSessionEnd: api.onGeminiSessionEnd,
    };
  }

  if (providerName === "deepgram") {
    if (!api.deepgramStreamingStart || !api.deepgramStreamingSend || !api.deepgramStreamingStop) {
      return null;
    }
    return {
      start: (opts) => api.deepgramStreamingStart!(opts as never),
      send: (buf) => api.deepgramStreamingSend!(buf),
      finalize: () => api.deepgramStreamingFinalize?.(),
      stop: () => api.deepgramStreamingStop!(),
      onPartial: api.onDeepgramPartialTranscript,
      onFinal: api.onDeepgramFinalTranscript,
      onError: api.onDeepgramError as StreamingAdapter["onError"],
      onSessionEnd: api.onDeepgramSessionEnd,
    };
  }

  if (providerName === "assemblyai") {
    if (
      !api.assemblyAiStreamingStart ||
      !api.assemblyAiStreamingSend ||
      !api.assemblyAiStreamingStop
    ) {
      return null;
    }
    return {
      start: (opts) => api.assemblyAiStreamingStart!(opts as never),
      send: (buf) => api.assemblyAiStreamingSend!(buf),
      finalize: () => api.assemblyAiStreamingForceEndpoint?.(),
      stop: () => api.assemblyAiStreamingStop!(),
      onPartial: api.onAssemblyAiPartialTranscript,
      onFinal: api.onAssemblyAiFinalTranscript,
      onError: (api as Record<string, unknown>).onAssemblyAiError as StreamingAdapter["onError"],
      onSessionEnd: (api as Record<string, unknown>)
        .onAssemblyAiSessionEnd as StreamingAdapter["onSessionEnd"],
    };
  }

  if (providerName === "corti") {
    if (!api.cortiStreamingStart || !api.cortiStreamingSend || !api.cortiStreamingStop) {
      return null;
    }
    return {
      start: (opts) => api.cortiStreamingStart!(opts as never),
      send: (buf) => api.cortiStreamingSend!(buf),
      finalize: () => api.cortiStreamingFinalize?.(),
      stop: () => api.cortiStreamingStop!(),
      onPartial: api.onCortiPartialTranscript,
      onFinal: api.onCortiFinalTranscript,
      onError: api.onCortiError as StreamingAdapter["onError"],
      onSessionEnd: api.onCortiSessionEnd,
    };
  }

  if (
    providerName === HOSTED_STT_PROVIDER ||
    providerName === "openai-realtime" ||
    providerName === "elevenlabs-realtime" ||
    providerName === "sarvam" ||
    providerName === "tinfoil-realtime"
  ) {
    if (!api.dictationRealtimeStart || !api.dictationRealtimeSend || !api.dictationRealtimeStop) {
      return null;
    }
    const acknowledge = providerName === HOSTED_STT_PROVIDER || providerName === "sarvam";
    return {
      finalizeAcknowledged: acknowledge,
      isCaptureScoped: Boolean(captureId),
      start: (opts) => {
        if (providerName === "sarvam" && captureId) api.reserveSarvamDictation?.(captureId);
        return api.dictationRealtimeStart!({
          ...opts,
          provider: providerName,
          ...(isLiveCapture && captureId
            ? { liveCaptureId: captureId }
            : captureId
              ? { sarvamCaptureId: captureId }
              : {}),
        } as never);
      },
      send: (buf) => api.dictationRealtimeSend!(buf, captureId),
      finalize: acknowledge ? () => api.dictationRealtimeFinalize?.(captureId) : undefined,
      stop: () => api.dictationRealtimeStop!(captureId),
      abort: isLiveCapture && captureId ? () => api.dictationRealtimeAbort?.(captureId) : undefined,
      onPartial: api.onDictationRealtimePartial,
      onFinal: api.onDictationRealtimeFinal,
      onError: api.onDictationRealtimeError as StreamingAdapter["onError"],
      onSessionEnd: api.onDictationRealtimeSessionEnd,
      release:
        providerName === "sarvam" && captureId
          ? () => api.releaseSarvamDictation?.(captureId)
          : undefined,
    };
  }

  return null;
}

export function canUseStreamingForByokOnlyProvider(
  settings: ReturnType<typeof getSettings>
): boolean {
  if (settings.useLocalWhisper || isManagedTranscriptionActive()) return false;
  if (settings.cloudTranscriptionMode !== "byok") return false;
  if (
    !isStreamingOnlySelection(settings.cloudTranscriptionProvider, settings.cloudTranscriptionModel)
  ) {
    return false;
  }
  const hasKey =
    settings.cloudTranscriptionProvider === "corti"
      ? Boolean(settings.cortiClientId && settings.cortiClientSecret)
      : Boolean(getTranscriptionApiKey(settings.cloudTranscriptionProvider, settings));
  if (!hasKey) return false;
  const providerName = resolveStreamingProviderName({
    settings,
    context: "dictation",
    sttConfig: null,
    language: getBaseLanguageCode(settings.preferredLanguage) || "auto",
  });
  return Boolean(getStreamingAdapter(providerName));
}

function resolveEligibleStreamingProvider(
  settings: ReturnType<typeof getSettings>,
  sttConfig: SttConfigSnapshot | null
): string | null {
  if (typeof AudioWorkletNode === "undefined") return null;
  if (settings.useLocalWhisper || isManagedTranscriptionActive()) return null;

  if (isSelfHostedTranscription(settings)) {
    return isHostedSttStreaming(settings) && getStreamingAdapter(HOSTED_STT_PROVIDER)
      ? HOSTED_STT_PROVIDER
      : null;
  }

  const language = getBaseLanguageCode(settings.preferredLanguage) || "auto";

  if (
    settings.cloudTranscriptionProvider === "corti" &&
    settings.cloudTranscriptionMode === "byok"
  ) {
    return settings.cortiClientId && settings.cortiClientSecret && getStreamingAdapter("corti")
      ? "corti"
      : null;
  }

  if (settings.cloudTranscriptionProvider === "tinfoil") {
    return isRegistryStreamingModel("tinfoil", settings.cloudTranscriptionModel) &&
      Boolean(settings.tinfoilApiKey) &&
      getStreamingAdapter("tinfoil-realtime")
      ? "tinfoil-realtime"
      : null;
  }

  if (settings.cloudTranscriptionProvider === "gemini" && isGeminiLiveSelection(settings)) {
    const allowed =
      settings.cloudTranscriptionMode === "byok"
        ? Boolean(settings.geminiApiKey)
        : Boolean(settings.isSignedIn);
    return allowed && getStreamingAdapter("gemini") ? "gemini" : null;
  }

  if (isElevenLabsRealtimeDictationSelection(settings)) {
    return settings.elevenlabsApiKey && getStreamingAdapter("elevenlabs-realtime")
      ? "elevenlabs-realtime"
      : null;
  }

  if (
    settings.cloudTranscriptionMode === "byok" &&
    isStreamingOnlySelection(settings.cloudTranscriptionProvider, settings.cloudTranscriptionModel)
  ) {
    if (!getTranscriptionApiKey(settings.cloudTranscriptionProvider, settings)) return null;
    const providerName = resolveStreamingProviderName({
      settings,
      context: "dictation",
      sttConfig,
      language,
    });
    return getStreamingAdapter(providerName) ? providerName : null;
  }

  if (settings.cloudTranscriptionMode === "openwhispr") {
    if (!settings.isSignedIn) return null;
    if (sttConfig?.dictation?.mode === "batch") return null;
    if (sttConfig?.dictation?.mode === "streaming") {
      const providerName = resolveStreamingProviderName({
        settings,
        context: "dictation",
        sttConfig,
        language,
      });
      return getStreamingAdapter(providerName) ? providerName : null;
    }
    if (isGeminiLiveSelection(settings)) {
      return getStreamingAdapter("gemini") ? "gemini" : null;
    }
    return null;
  }

  if (
    isOpenAiRealtimeSelection(settings) &&
    (settings.cloudTranscriptionProvider || "openai") === "openai"
  ) {
    return settings.openaiApiKey && getStreamingAdapter("openai-realtime")
      ? "openai-realtime"
      : null;
  }

  return null;
}

export interface ActiveVoiceDraftStream {
  /**
   * Flushes and finalizes the live stream. Resolves to `{ text }` when the
   * stream succeeded (so batch upload can be skipped), or `null` when the
   * caller should fall back to the parallel MediaRecorder recording.
   */
  finish: (
    durationSeconds: number,
    options?: { hasFallbackBlob?: boolean }
  ) => Promise<{ text: string } | null>;
  abort: () => void;
}

export function startVoiceDraftStream(
  mediaStream: MediaStream,
  initialSettings: ReturnType<typeof getSettings>
): ActiveVoiceDraftStream | null {
  if (typeof AudioWorkletNode === "undefined" || !window.electronAPI) return null;
  if (initialSettings.useLocalWhisper || isManagedTranscriptionActive()) return null;

  const needsCloudSttConfig = Boolean(
    initialSettings.isSignedIn && initialSettings.cloudTranscriptionMode === "openwhispr"
  );

  if (needsCloudSttConfig && !window.electronAPI.getSttConfig) {
    return null;
  }
  if (!needsCloudSttConfig && !resolveEligibleStreamingProvider(initialSettings, cachedSttConfig)) {
    return null;
  }

  let aborted = false;
  let finished = false;
  let failed = false;
  let failureMessage = "";
  let connected = false;
  let adapterTeardownSent = false;
  let workletFlushed = false;
  let flushResolve: (() => void) | null = null;
  let textBump: (() => void) | null = null;
  let finalText = "";
  let partialText = "";
  let activeProviderName: string | null = null;
  let activeAdapter: StreamingAdapter | null = null;
  let activeIsLiveCapture = false;
  let activeSttConfig: SttConfigSnapshot | null = cachedSttConfig;
  let meteredByCloud = false;
  const heldFrames: ArrayBuffer[] = [];
  const cleanupListeners: Array<() => void> = [];
  const speechGateState = createLocalSpeechGateState();

  let audioContext: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;

  const teardownAudio = () => {
    if (workletNode) {
      workletNode.port.onmessage = null;
      try {
        workletNode.disconnect();
      } catch {
        // Ignore already-disconnected worklet
      }
      workletNode = null;
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Ignore
      }
      sourceNode = null;
    }
    if (audioContext) {
      void audioContext.close().catch(() => {});
      audioContext = null;
    }
  };

  const detachListeners = () => {
    while (cleanupListeners.length > 0) {
      try {
        cleanupListeners.pop()?.();
      } catch {
        // Ignore listener cleanup errors
      }
    }
  };

  const teardownAdapter = (
    adapter: StreamingAdapter | null,
    { stopSession = false }: { stopSession?: boolean } = {}
  ) => {
    heldFrames.length = 0;
    if (adapter && activeAdapter === adapter) activeAdapter = null;
    detachListeners();
    adapter?.release?.();
    if (stopSession && adapter && (!adapterTeardownSent || adapter.isCaptureScoped)) {
      adapterTeardownSent = true;
      void Promise.resolve((adapter.abort ?? adapter.stop)()).catch(() => {});
    }
  };

  const setupTask = (async (): Promise<boolean> => {
    let setupAdapter: StreamingAdapter | null = null;
    try {
      audioContext = createCaptureAudioContext({ sampleRate: SAMPLE_RATE });
      if (audioContext.state === "suspended") {
        void audioContext.resume().catch(() => {});
      }
      await audioContext.audioWorklet.addModule(getPcmStreamingWorkletUrl());
      if (aborted || failed) return false;

      sourceNode = audioContext.createMediaStreamSource(mediaStream);
      workletNode = new AudioWorkletNode(audioContext, "pcm-streaming-processor", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      workletNode.port.onmessage = (event: MessageEvent) => {
        if (event.data === "flushed") {
          workletFlushed = true;
          flushResolve?.();
          return;
        }
        if (aborted || failed || workletFlushed || !(event.data instanceof ArrayBuffer)) return;
        recordPcm16SpeechWindow(speechGateState, event.data);
        if (connected && activeAdapter) {
          activeAdapter.send(event.data);
        } else if (heldFrames.length < MAX_HELD_FRAMES) {
          heldFrames.push(event.data);
        } else {
          // Handshake exceeded buffer ceiling; fall back cleanly to MediaRecorder.
          failed = true;
          heldFrames.length = 0;
        }
      };
      sourceNode.connect(workletNode);

      if (
        needsCloudSttConfig &&
        (!cachedSttConfig || Date.now() - cachedSttConfigAt >= STT_CONFIG_TTL_MS)
      ) {
        activeSttConfig = await ensureVoiceDraftSttConfig();
      }
      if (aborted || failed) return false;

      const currentSettings = getSettings();
      const providerName = resolveEligibleStreamingProvider(currentSettings, activeSttConfig);
      if (!providerName) return false;

      const isLiveCapture = isByokLiveCaptureStream({
        providerName,
        cloudTranscriptionMode: currentSettings.cloudTranscriptionMode,
        cloudTranscriptionModel: currentSettings.cloudTranscriptionModel,
      });
      const captureId =
        providerName === "sarvam" || isLiveCapture ? crypto.randomUUID() : undefined;
      const adapter = getStreamingAdapter(providerName, captureId, { isLiveCapture });
      if (!adapter) return false;

      activeProviderName = providerName;
      activeAdapter = adapter;
      setupAdapter = adapter;
      activeIsLiveCapture = isLiveCapture;

      if (adapter.onPartial) {
        cleanupListeners.push(
          adapter.onPartial((text) => {
            if (aborted) return;
            partialText = text;
            textBump?.();
          })
        );
      }
      if (adapter.onFinal) {
        cleanupListeners.push(
          adapter.onFinal((text) => {
            if (aborted) return;
            finalText = text;
            partialText = "";
            textBump?.();
          })
        );
      }
      if (adapter.onError) {
        cleanupListeners.push(
          adapter.onError((err) => {
            if (aborted) return;
            failed = true;
            failureMessage =
              typeof err === "string"
                ? err
                : err && typeof err === "object" && "message" in err
                  ? String((err as { message?: unknown }).message || "")
                  : "Streaming error";
          })
        );
      }
      if (adapter.onSessionEnd) {
        cleanupListeners.push(
          adapter.onSessionEnd((data) => {
            if (aborted) return;
            if (data?.text) finalText = data.text;
          })
        );
      }

      const language = getBaseLanguageCode(currentSettings.preferredLanguage) || "auto";
      const sessionOptions = buildStreamingSessionOptions({
        providerName,
        settings: currentSettings,
        language,
        keyterms: getEffectiveDictionaryWords(currentSettings),
        voiceAgentRequested: true,
        pipelineOptions: undefined,
      });
      meteredByCloud = isCloudMeteredStream(sessionOptions);

      const startRes = await adapter.start(sessionOptions);
      if (aborted || failed || !startRes?.success) {
        failed = true;
        failureMessage = startRes?.error || failureMessage;
        teardownAdapter(adapter, { stopSession: Boolean(startRes?.success) });
        return false;
      }

      connected = true;
      for (const frame of heldFrames) {
        adapter.send(frame);
      }
      heldFrames.length = 0;
      return true;
    } catch (err) {
      failed = true;
      failureMessage = err instanceof Error ? err.message : String(err);
      teardownAdapter(setupAdapter ?? activeAdapter, { stopSession: false });
      teardownAudio();
      return false;
    }
  })();

  const awaitTextSettled = (): Promise<void> =>
    new Promise((resolve) => {
      let debounceTimer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        clearTimeout(ceilingTimer);
        textBump = null;
        resolve();
      };
      const ceilingTimer = setTimeout(done, STREAMING_CEILING_MS);
      const arm = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        if (partialText) return;
        debounceTimer = setTimeout(done, STREAMING_QUIET_MS);
      };
      textBump = arm;
      arm();
    });

  return {
    abort() {
      if (aborted || finished) return;
      aborted = true;
      teardownAudio();
      teardownAdapter(activeAdapter, { stopSession: true });
    },

    async finish(durationSeconds, { hasFallbackBlob = true } = {}) {
      if (aborted || finished) return null;
      const tStopStart = performance.now();

      // 1. Flush any remaining samples in the 50ms worklet ring buffer.
      if (workletNode && !workletFlushed) {
        let flushTimer: ReturnType<typeof setTimeout> | undefined;
        const flushed = await Promise.race([
          new Promise<boolean>((resolve) => {
            flushResolve = () => resolve(true);
            try {
              workletNode?.port.postMessage("stop");
            } catch {
              resolve(false);
            }
          }),
          new Promise<boolean>((resolve) => {
            flushTimer = setTimeout(() => resolve(false), WORKLET_FLUSH_WATCHDOG_MS);
          }),
        ]);
        if (flushTimer) clearTimeout(flushTimer);
        flushResolve = null;
        if (!flushed) failed = true;
      }
      teardownAudio();

      // 2. Ensure the connect task settled within budget.
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let connectTimedOut = false;
      const ready = await Promise.race([
        setupTask,
        new Promise<boolean>((resolve) => {
          connectTimer = setTimeout(() => {
            connectTimedOut = true;
            resolve(false);
          }, CONNECT_SETTLE_TIMEOUT_MS);
        }),
      ]);
      if (connectTimer) clearTimeout(connectTimer);

      const adapter = activeAdapter;
      const providerName = activeProviderName;

      if (aborted || !ready || failed || !connected || !adapter || !providerName) {
        const wasAborted = aborted;
        const timedOut = !wasAborted && connectTimedOut;
        aborted = true;
        finished = true;
        teardownAdapter(adapter, { stopSession: true });
        if (!wasAborted && !hasFallbackBlob) {
          const message =
            failureMessage || (timedOut ? "Streaming transcription connection timed out" : "");
          if (message) throw new Error(message);
        }
        return null;
      }

      // 3. Finalize and collect transcript.
      let finalizeResult: Record<string, unknown> | null = null;
      try {
        if (adapter.finalizeAcknowledged && adapter.finalize) {
          const ack = await adapter.finalize();
          if (ack && typeof ack === "object") {
            finalizeResult = ack;
            if (ack.success === true && typeof ack.text === "string") {
              finalText = ack.text;
            } else if (ack.success === false) {
              failed = true;
            }
          }
        } else {
          await adapter.finalize?.();
          // Live-capture streams finalize inside stop() when buffered audio is committed.
          if (!activeIsLiveCapture) await awaitTextSettled();
        }
      } catch {
        failed = true;
      }

      if (aborted) {
        teardownAdapter(adapter, { stopSession: false });
        finished = true;
        return null;
      }

      adapterTeardownSent = true;
      const stopResult = await adapter.stop().catch(() => ({
        success: false,
        text: undefined,
        model: undefined,
        finalStatus: undefined,
        audioBytesSent: undefined,
        asrFinalMs: undefined,
      }));
      teardownAdapter(adapter, { stopSession: false });
      finished = true;

      if (aborted) return null;

      if (
        activeIsLiveCapture &&
        (stopResult?.success !== true || stopResult.finalStatus !== "completed")
      ) {
        failed = true;
      }

      if (failed) {
        if (!hasFallbackBlob && failureMessage) throw new Error(failureMessage);
        return null;
      }

      if (activeIsLiveCapture) {
        return { text: (stopResult.text || "").trim() };
      }

      const settingsSnapshot = getSettings();
      const requestedLang = getBaseLanguageCode(settingsSnapshot.preferredLanguage) || "auto";

      // Hosted STT auto-language guard: fall back to Cloud batch if an unsupported language was spoken.
      if (
        providerName === HOSTED_STT_PROVIDER &&
        hasFallbackBlob &&
        settingsSnapshot.cloudTranscriptionMode === "openwhispr"
      ) {
        const routing = evaluateHostedSttLanguageRouting({
          language: requestedLang,
          final: finalizeResult,
          mode: resolveHostedSttLanguageRoutingMode(activeSttConfig),
        });
        if (routing.fallback) {
          return null;
        }
      }

      let resolvedText =
        (adapter.preferStopTranscript && stopResult?.text) ||
        finalText ||
        partialText ||
        stopResult?.text ||
        "";
      resolvedText = resolvedText.trim();

      // Safety net: if speech gate saw clear spoken audio and we have a MediaRecorder
      // recording, let batch transcription verify rather than returning an unexpected empty take.
      if (
        !resolvedText &&
        hasFallbackBlob &&
        durationSeconds >= 0.45 &&
        !getLocalSpeechGateDecision(speechGateState).skip
      ) {
        return null;
      }

      if (resolvedText && meteredByCloud && window.electronAPI?.cloudStreamingUsage) {
        const sttProcessingMs = Number.isFinite(finalizeResult?.asrFinalMs)
          ? Math.round(Number(finalizeResult!.asrFinalMs))
          : Math.round(performance.now() - tStopStart);
        const sttModel =
          stopResult?.model ||
          (typeof finalizeResult?.model === "string" ? finalizeResult.model : undefined) ||
          (providerName === "gemini" ? "gemini-3.5-transcribe-live" : "nova-3");
        const audioBytesSent =
          stopResult?.audioBytesSent ||
          (typeof finalizeResult?.audioBytesSent === "number"
            ? finalizeResult.audioBytesSent
            : undefined);
        const detectedLanguageFields = (
          providerName === HOSTED_STT_PROVIDER
            ? hostedSttDetectedLanguageFields(finalizeResult)
            : {}
        ) as Parameters<NonNullable<Window["electronAPI"]["cloudStreamingUsage"]>>[2];

        void window.electronAPI
          .cloudStreamingUsage(resolvedText, durationSeconds, {
            sendLogs: true,
            sttProvider: providerName,
            sttModel,
            sttProcessingMs,
            sttLanguage: requestedLang,
            audioSizeBytes: audioBytesSent || undefined,
            audioFormat: "linear16",
            clientTranscriptionId: crypto.randomUUID(),
            ...detectedLanguageFields,
          })
          .then((res) => {
            if (res?.success) {
              if (window.electronAPI?.emitSyncEvent) {
                void window.electronAPI.emitSyncEvent("usage-changed").catch(() => {});
              } else {
                window.dispatchEvent?.(new Event("usage-changed"));
              }
            }
          })
          .catch(() => {});
      }

      return { text: resolvedText };
    },
  };
}
