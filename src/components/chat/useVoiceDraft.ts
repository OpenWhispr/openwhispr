import { useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { getSettings, useSettingsStore } from "../../stores/settingsStore";
import { usePolicyStore } from "../../stores/policyStore";
import {
  resolvePreferredMicrophone,
  TRANSCRIPTION_AUDIO_CONSTRAINTS,
} from "../../helpers/microphoneSelection";
import { getBaseLanguageCode } from "../../utils/languageSupport";
import {
  transcribeFile,
  getTranscriptionApiKey,
  resolveFileTranscriptionRoute,
  type FileTranscriptionConfig,
} from "../../services/fileTranscription";
import {
  isByokTranscriptionModelAllowed,
  isManagedTranscriptionActive,
} from "../../services/managedTranscription";
import i18n from "../../i18n";
import { createCaptureAudioContext } from "../../utils/audioContext";
import { analyserRms } from "../../utils/audioLevel";
import { subscribeAuthBoundary } from "../../lib/authRequestContext";
import { refreshFourierOffer, savedAudioFourierAccount } from "../../helpers/fourierPilotSelection";
import {
  canUseStreamingForByokOnlyProvider,
  ensureVoiceDraftSttConfig,
  resetVoiceDraftSttConfigCache,
  startVoiceDraftStream,
  type ActiveVoiceDraftStream,
} from "../../helpers/voiceDraftStreaming";

export type VoiceDraftStatus = "idle" | "recording" | "transcribing";

interface UseVoiceDraftOptions {
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
  /** Nothing was heard; without it, an empty take is reported through onError. */
  onEmpty?: () => void;
  /** The microphone didn't open; without it, that is reported through onError. */
  onMicError?: (message: string) => void;
  onCaptureEnd?: () => void;
  /**
   * Stream live 16 kHz PCM over main's realtime STT socket when the caller
   * holds exclusive microphone ownership (AgentWindow), falling back to the
   * parallel MediaRecorder take whenever streaming is unavailable or fails.
   */
  allowStreaming?: boolean;
}

// The microphone picked in Settings, with dictation's constraints; the default
// device when that one can't be resolved or opened.
async function openMicrophone(): Promise<MediaStream> {
  try {
    const resolution = await resolvePreferredMicrophone({ settings: getSettings() });
    const deviceId = resolution.device?.deviceId;
    if (deviceId) {
      return await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId }, ...TRANSCRIPTION_AUDIO_CONSTRAINTS },
      });
    }
  } catch {
    // Fall through to the default device.
  }
  return navigator.mediaDevices.getUserMedia({ audio: { ...TRANSCRIPTION_AUDIO_CONSTRAINTS } });
}

/**
 * Records a mic take in the chat input and runs it through the regular
 * transcription pipeline (all providers, no LLM pass). The transcript is
 * handed back for the caller to place into the input.
 */
export function useVoiceDraft({
  onTranscript,
  onError,
  onEmpty,
  onMicError,
  onCaptureEnd,
  allowStreaming = false,
}: UseVoiceDraftOptions) {
  // The settings copy, not useAuth(): a sandboxed window (the agent window)
  // can't resolve a session, and would send Cloud users down the BYOK route.
  const isSignedIn = useSettingsStore((s) => s.isSignedIn);
  const settings = useSettingsStore(
    useShallow((state) => ({
      useLocalWhisper: state.useLocalWhisper,
      whisperModel: state.whisperModel,
      localTranscriptionProvider: state.localTranscriptionProvider,
      parakeetModel: state.parakeetModel,
      cohereModel: state.cohereModel,
      cloudTranscriptionMode: state.cloudTranscriptionMode,
      cloudTranscriptionProvider: state.cloudTranscriptionProvider,
      cloudTranscriptionBaseUrl: state.cloudTranscriptionBaseUrl,
      cloudTranscriptionModel: state.cloudTranscriptionModel,
      preferredLanguage: state.preferredLanguage,
      transcriptionMode: state.transcriptionMode,
      remoteTranscriptionUrl: state.remoteTranscriptionUrl,
      remoteTranscriptionModel: state.remoteTranscriptionModel,
      remoteTranscriptionConvertToWav: state.remoteTranscriptionConvertToWav,
      customTranscriptionConvertToWav: state.customTranscriptionConvertToWav,
      cortiEnvironment: state.cortiEnvironment,
      cortiTenant: state.cortiTenant,
      cortiClientId: state.cortiClientId,
      cortiClientSecret: state.cortiClientSecret,
      openaiApiKey: state.openaiApiKey,
      groqApiKey: state.groqApiKey,
      xaiApiKey: state.xaiApiKey,
      mistralApiKey: state.mistralApiKey,
      sarvamApiKey: state.sarvamApiKey,
      geminiApiKey: state.geminiApiKey,
      tinfoilApiKey: state.tinfoilApiKey,
      deepgramApiKey: state.deepgramApiKey,
      assemblyaiApiKey: state.assemblyaiApiKey,
      elevenlabsApiKey: state.elevenlabsApiKey,
      cohereApiKey: state.cohereApiKey,
      zoomScribeApiKey: state.zoomScribeApiKey,
      openrouterApiKey: state.openrouterApiKey,
      customTranscriptionApiKey: state.customTranscriptionApiKey,
    }))
  );
  const {
    useLocalWhisper,
    whisperModel,
    localTranscriptionProvider,
    parakeetModel,
    cohereModel,
    cloudTranscriptionMode,
    cloudTranscriptionProvider,
    cloudTranscriptionBaseUrl,
    cloudTranscriptionModel,
    preferredLanguage,
    transcriptionMode,
    remoteTranscriptionUrl,
    remoteTranscriptionModel,
    remoteTranscriptionConvertToWav,
    customTranscriptionConvertToWav,
    cortiEnvironment,
    cortiTenant,
  } = settings;

  const [status, setStatus] = useState<VoiceDraftStatus>("idle");
  const [elapsed, setElapsed] = useState(0);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const levelBufRef = useRef<Float32Array<ArrayBuffer> | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordingStartedAt = useRef(0);
  const discardRef = useRef(false);
  // A start still opening the microphone: a stop or cancel meanwhile abandons it.
  const openingRef = useRef<{ abandoned: boolean } | null>(null);
  const transcriptionRef = useRef<AbortController | null>(null);
  const activeStreamRef = useRef<ActiveVoiceDraftStream | null>(null);
  const streamOnlyActiveRef = useRef(false);

  const buildConfig = (): FileTranscriptionConfig => ({
    useLocalWhisper,
    localTranscriptionProvider: localTranscriptionProvider as string,
    whisperModel,
    parakeetModel,
    cohereModel,
    isOpenWhisprCloud: isSignedIn && cloudTranscriptionMode === "openwhispr" && !useLocalWhisper,
    getApiKey: () => getTranscriptionApiKey(cloudTranscriptionProvider as string, settings),
    cloudTranscriptionProvider: cloudTranscriptionProvider as string,
    cloudTranscriptionBaseUrl: cloudTranscriptionBaseUrl || "",
    cloudTranscriptionModel,
    // Empty = auto-detect; the resolver supplies a default where one is required.
    language: getBaseLanguageCode(preferredLanguage) || "",
    cortiEnvironment,
    cortiTenant,
    transcriptionMode,
    remoteTranscriptionUrl,
    remoteTranscriptionModel,
    remoteTranscriptionConvertToWav,
    customTranscriptionConvertToWav,
  });

  // The chat mic always takes the batch file path, which a realtime-only
  // provider cannot serve; the caller disables the mic rather than letting a
  // take record straight into that failure.
  const config = buildConfig();
  const route =
    config.isOpenWhisprCloud || config.useLocalWhisper
      ? null
      : resolveFileTranscriptionRoute(config);
  const assemblyAiDictationModel =
    route?.transport === "proxied" && route.provider === "assemblyai" ? route.model : null;
  const batchStreamingOnlyProvider =
    route?.transport === "error" && route.code === "STREAMING_ONLY_PROVIDER";
  const canStreamRealtimeOnly =
    allowStreaming &&
    batchStreamingOnlyProvider &&
    canUseStreamingForByokOnlyProvider(getSettings());
  const streamingOnlyProvider = batchStreamingOnlyProvider && !canStreamRealtimeOnly;

  // Latest-value refs so the recorder's onstop (bound at start time) uses
  // current settings and callbacks.
  const buildConfigRef = useRef(buildConfig);
  buildConfigRef.current = buildConfig;
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onEmptyRef = useRef(onEmpty);
  onEmptyRef.current = onEmpty;
  const onMicErrorRef = useRef(onMicError);
  onMicErrorRef.current = onMicError;
  const onCaptureEndRef = useRef(onCaptureEnd);
  onCaptureEndRef.current = onCaptureEnd;

  useEffect(() => {
    if (
      !allowStreaming ||
      !isSignedIn ||
      useLocalWhisper ||
      cloudTranscriptionMode !== "openwhispr"
    ) {
      return;
    }
    void ensureVoiceDraftSttConfig();
  }, [allowStreaming, isSignedIn, useLocalWhisper, cloudTranscriptionMode]);

  useEffect(() => {
    if (status === "idle") {
      setElapsed(0);
      return;
    }
    if (status !== "recording") return;
    setElapsed(0);
    const id = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [status]);

  const readLevel = useCallback(() => {
    const analyser = analyserRef.current;
    if (!analyser) return 0;
    if (contextRef.current?.state === "suspended") {
      void contextRef.current.resume().catch(() => {});
      return 0;
    }
    return analyserRms(analyser, levelBufRef);
  }, []);

  const teardownCapture = useCallback(() => {
    recorderRef.current = null;
    streamOnlyActiveRef.current = false;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    analyserRef.current = null;
    contextRef.current?.close().catch(() => {});
    contextRef.current = null;
    onCaptureEndRef.current?.();
  }, []);

  const finishRecording = useCallback(async () => {
    const durationSeconds = (performance.now() - recordingStartedAt.current) / 1000;
    const liveStream = activeStreamRef.current;
    activeStreamRef.current = null;
    const blob =
      chunksRef.current.length > 0 ? new Blob(chunksRef.current, { type: "audio/webm" }) : null;
    chunksRef.current = [];
    teardownCapture();

    if (discardRef.current || (!blob?.size && !liveStream)) {
      liveStream?.abort();
      setStatus("idle");
      return;
    }

    const transcription = new AbortController();
    transcriptionRef.current = transcription;
    const { signal } = transcription;
    if (liveStream) {
      signal.addEventListener("abort", () => liveStream.abort(), { once: true });
    }
    setStatus("transcribing");
    let tempPath: string | null = null;
    try {
      if (liveStream) {
        const streamed = await liveStream.finish(durationSeconds, {
          hasFallbackBlob: Boolean(blob?.size),
        });
        if (signal.aborted) return;
        if (streamed !== null) {
          const text = streamed.text.trim();
          if (!text) {
            (onEmptyRef.current ?? (() => onErrorRef.current("")))();
          } else {
            onTranscriptRef.current(text);
          }
          return;
        }
      }

      if (!blob?.size) {
        (onEmptyRef.current ?? (() => onErrorRef.current("")))();
        return;
      }

      const buffer = await blob.arrayBuffer();
      if (signal.aborted) return;
      const saved = await window.electronAPI.saveTempAudio(buffer);
      tempPath = saved.path;
      if (signal.aborted) return;
      const requestId = crypto.randomUUID();
      signal.onabort = () => void window.electronAPI.cancelUploadTranscription?.(requestId);
      const config = buildConfigRef.current();
      const fourierAccount =
        config.isOpenWhisprCloud && config.language === "en"
          ? savedAudioFourierAccount(getSettings(), usePolicyStore.getState().accountId)
          : undefined;
      const result = await transcribeFile(tempPath, config, false, {
        purpose: "dictation",
        ...(fourierAccount ? { fourierAccount, language: config.language } : {}),
        durationSeconds,
        requestId,
        signal,
      });
      const text = result.text?.trim();
      if (signal.aborted) return;
      if (!result.success) {
        onErrorRef.current(result.error || "");
      } else if (!text) {
        (onEmptyRef.current ?? (() => onErrorRef.current("")))();
      } else {
        onTranscriptRef.current(text);
      }
    } catch (error) {
      if (!signal.aborted)
        onErrorRef.current(error instanceof Error ? error.message : String(error));
    } finally {
      if (tempPath) void window.electronAPI.deleteTempAudio(tempPath);
      if (!signal.aborted) {
        transcriptionRef.current = null;
        setStatus("idle");
      }
    }
  }, [teardownCapture]);

  /** Resolves once the take is recording (true), or failed to start (false). */
  const start = useCallback(async (): Promise<boolean> => {
    // One take at a time: the last one may still be transcribing.
    if (
      recorderRef.current ||
      streamOnlyActiveRef.current ||
      openingRef.current ||
      transcriptionRef.current
    ) {
      return false;
    }
    if (
      assemblyAiDictationModel &&
      !isManagedTranscriptionActive() &&
      !isByokTranscriptionModelAllowed("assemblyai", assemblyAiDictationModel)
    ) {
      onErrorRef.current(i18n.t("common.policyTranscriptionRestricted"));
      return false;
    }
    const opening = { abandoned: false };
    openingRef.current = opening;
    try {
      const stream = await openMicrophone();
      streamRef.current = stream;
      if (opening.abandoned) {
        teardownCapture();
        return false;
      }
      const context = createCaptureAudioContext();
      contextRef.current = context;
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      // Chrome's pull-based renderer only fills the analyser when the graph
      // reaches the destination; route through a muted gain.
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(analyser);
      analyser.connect(sink);
      sink.connect(context.destination);

      chunksRef.current = [];
      discardRef.current = false;
      recordingStartedAt.current = performance.now();

      const liveStream = allowStreaming ? startVoiceDraftStream(stream, getSettings()) : null;
      activeStreamRef.current = liveStream;

      if (canStreamRealtimeOnly && liveStream) {
        streamOnlyActiveRef.current = true;
      } else {
        const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunksRef.current.push(e.data);
        };
        recorder.onstop = () => void finishRecording();
        recorder.start(1000);
        recorderRef.current = recorder;
      }

      analyserRef.current = analyser;
      setStatus("recording");
      // Ready main's view of the hosted pilot before this take uploads.
      void refreshFourierOffer(getSettings(), usePolicyStore.getState().accountId);
      return true;
    } catch (error) {
      activeStreamRef.current?.abort();
      activeStreamRef.current = null;
      teardownCapture();
      if (!opening.abandoned) {
        (onMicErrorRef.current ?? onErrorRef.current)(
          error instanceof Error ? error.message : String(error)
        );
      }
      return false;
    } finally {
      openingRef.current = null;
    }
  }, [
    allowStreaming,
    assemblyAiDictationModel,
    canStreamRealtimeOnly,
    finishRecording,
    teardownCapture,
  ]);

  const stop = useCallback(() => {
    if (openingRef.current) openingRef.current.abandoned = true;
    if (recorderRef.current) {
      if (recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
      }
    } else if (streamOnlyActiveRef.current) {
      streamOnlyActiveRef.current = false;
      void finishRecording();
    }
  }, [finishRecording]);

  // Discards a take that is recording, and abandons one that is transcribing.
  const cancel = useCallback(() => {
    discardRef.current = true;
    activeStreamRef.current?.abort();
    activeStreamRef.current = null;
    stop();
    if (!transcriptionRef.current) return;
    transcriptionRef.current.abort();
    transcriptionRef.current = null;
    setStatus("idle");
  }, [stop]);

  // Discard silently if the surface unmounts mid-take.
  useEffect(() => cancel, [cancel]);
  useEffect(
    () =>
      subscribeAuthBoundary(() => {
        resetVoiceDraftSttConfigCache();
        cancel();
      }),
    [cancel]
  );

  return { status, elapsed, readLevel, start, stop, cancel, streamingOnlyProvider };
}
