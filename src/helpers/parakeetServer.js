const { runLocalModelOperation, localModelOperationSignal } = require("./localModelPolicyGate");
const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const { getModelsDirForService } = require("./modelDirUtils");
const {
  getFFmpegPath,
  isWavFormat,
  parseWavFormat,
  isPcm16Mono16kWav,
  convertBufferToWav,
  wavToFloat32Samples,
  computeFloat32RMS,
} = require("./ffmpegUtils");
const { createAbortError } = require("./abortError");
const ParakeetWsServer = require("./parakeetWsServer");
const ParakeetCoreMlServer = require("./parakeetCoreMlServer");
const CohereOnnxServer = require("./cohereOnnxServer");
const {
  isAppleSiliconMac,
  getCoreMlModelSpec,
  getCoreMlModelDir,
  isCoreMlBundleDownloaded,
} = require("./parakeetCoreMlCatalog");
const { splitAtPauses } = require("./parakeetSegmentation");
const { buildSentenceTimingsFromTokens } = require("./parakeetWsResult");
const {
  getModelRuntime,
  getModelType,
  isCohereModelType,
  getRequiredModelFiles,
  resolveModelLanguage,
} = require("./parakeetModelInfo");
const { getSherpaHotwordsScore, buildSherpaHotwords } = require("../utils/sherpaHotwords");

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 4; // float32
const MAX_SEGMENT_SECONDS = 15;
// Cohere Transcribe accepts clips up to ~35s; longer segments mean fewer
// mid-word cuts at chunk boundaries.
const COHERE_MAX_SEGMENT_SECONDS = 30;
// Cache-aware streaming models take arbitrarily long audio in one stream; the
// bound only caps memory when transcribing very long files.
const ONLINE_MAX_SEGMENT_SECONDS = 600;
const SILENCE_RMS_THRESHOLD = 0.001;
// Dictionary edits arrive in bursts (imports, auto-learn), and each reload
// costs a model load, so a running server waits for them to settle.
const HOTWORDS_REFRESH_DELAY_MS = 2000;

// GigaAM can decode steady mic noise as letters. At low levels, look for speech
// in 100 ms windows: voiced samples tend to correlate with their neighbours,
// whereas the measured broadband noise does not. Loud recordings use the normal path.
const GIGAAM_NOISE_CHECK_RMS = 0.01;
const GIGAAM_MIN_LAG_ONE_CORRELATION = 0.35;

function hasGigaamSpeech(window) {
  let power = 0;
  let lagOne = 0;
  let previous = 0;
  for (let offset = 0; offset < window.length; offset += BYTES_PER_SAMPLE) {
    const sample = window.readFloatLE(offset);
    power += sample * sample;
    lagOne += previous * sample;
    previous = sample;
  }
  const rms = Math.sqrt(power / (window.length / BYTES_PER_SAMPLE));
  return (
    rms >= GIGAAM_NOISE_CHECK_RMS ||
    (rms >= SILENCE_RMS_THRESHOLD && lagOne >= GIGAAM_MIN_LAG_ONE_CORRELATION * power)
  );
}

function isSilentAudio(modelType, samples, rms) {
  if (modelType !== "gigaam-ctc") return rms < SILENCE_RMS_THRESHOLD;
  if (rms >= GIGAAM_NOISE_CHECK_RMS) return false;
  const windowBytes = (SAMPLE_RATE / 10) * BYTES_PER_SAMPLE;
  if (samples.length < windowBytes) return rms < SILENCE_RMS_THRESHOLD;
  for (let offset = 0; offset < samples.length; offset += windowBytes) {
    // Use a full final window even if the recording ends between two boundaries.
    const start = Math.min(offset, samples.length - windowBytes);
    if (hasGigaamSpeech(samples.subarray(start, start + windowBytes))) return false;
  }
  return true;
}

function throwIfTranscriptionAborted(signal) {
  if (signal?.aborted) throw createAbortError("Parakeet transcription cancelled");
}

function isBackendActive(backend) {
  return Boolean(backend.process || backend.child || backend.startupPromise);
}

// Runs fn over items with at most `limit` in flight; results keep item order.
// Once one item rejects, no further items are started.
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index).catch((error) => {
        failed = true;
        throw error;
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function buildSegmentSentenceTimings(text, results, segments) {
  const spoken = results
    .map((result, index) => ({ result, segment: segments[index] }))
    .filter(({ result }) => Boolean(result.text?.trim()));
  if (!spoken.every(({ result }) => Array.isArray(result.tokenTimings))) return null;

  // The splitter returns contiguous views. Anchor timings even if the first
  // segment was silent or returned no text.
  const startByte = segments[0].byteOffset;
  const tokens = spoken.flatMap(({ result, segment }) => {
    const offsetSeconds = (segment.byteOffset - startByte) / BYTES_PER_SAMPLE / SAMPLE_RATE;
    return result.tokenTimings.map(({ token, startTime, endTime }) => ({
      token,
      startTime: Number(startTime) + offsetSeconds,
      endTime: Number(endTime) + offsetSeconds,
    }));
  });
  return buildSentenceTimingsFromTokens(text, tokens);
}

class ParakeetServerManager {
  constructor() {
    this.wsServer = new ParakeetWsServer();
    this.coreMlServer = new ParakeetCoreMlServer();
    this.cohereOnnxServer = new CohereOnnxServer();
    this.stopController = new AbortController();
    this.dictionaryProvider = () => [];
    this.hotwordsRefreshTimer = null;
    this.coreMlReloadTimer = null;
  }

  _backendFor(modelName) {
    if (getModelType(modelName) === "cohere-transcribe-v2") return this.cohereOnnxServer;
    return this.shouldUseCoreMl(modelName) ? this.coreMlServer : this.wsServer;
  }

  isCoreMlDownloaded(modelName) {
    const modelDir = path.join(this.getModelsDir(), modelName);
    return isCoreMlBundleDownloaded(modelName, modelDir);
  }

  shouldUseCoreMl(modelName) {
    return (
      isAppleSiliconMac() &&
      getModelRuntime(modelName) === "offline" &&
      this.coreMlServer.isAvailable() &&
      Boolean(getCoreMlModelSpec(modelName)) &&
      this.isCoreMlDownloaded(modelName)
    );
  }

  // provider returns the dictionary, highest priority first.
  setDictionaryProvider(provider) {
    this.dictionaryProvider = provider;
  }

  _hotwordsFor(modelName) {
    const score = getSherpaHotwordsScore(modelName);
    if (score === null) return null;
    const words = buildSherpaHotwords(this.dictionaryProvider());
    return words.length > 0 ? { score, words } : null;
  }

  // Reloads a running server with the current dictionary in the background, so
  // the next dictation does not wait for the model to load.
  refreshHotwordsSoon() {
    clearTimeout(this.hotwordsRefreshTimer);
    this.hotwordsRefreshTimer = setTimeout(() => {
      this.hotwordsRefreshTimer = null;
      // Busy servers keep their words until idle; trying again later spares the
      // next dictation the reload.
      if (this.wsServer.startupPromise || this.wsServer.activeTranscriptions.size > 0) {
        this.refreshHotwordsSoon();
        return;
      }
      const { ready, modelName, modelDir, modelRuntime, language } = this.wsServer;
      if (!ready || getSherpaHotwordsScore(modelName) === null) return;
      const stopSignal = this.wsServer.stopSignal;
      this.wsServer
        .start(modelName, modelDir, modelRuntime, language, this._hotwordsFor(modelName))
        .then((reloaded) => {
          // A dictation may have arrived while the reload waited for policy.
          if (reloaded === false && !stopSignal.aborted) this.refreshHotwordsSoon();
        })
        .catch((error) => {
          if (stopSignal.aborted) return;
          debugLogger.warn("Failed to reload parakeet-ws with the new dictionary", {
            error: error.message,
          });
        });
    }, HOTWORDS_REFRESH_DELAY_MS);
  }

  // Reloads a running CoreML server in the background once idle after an in-place
  // bundle upgrade, so active dictations are never interrupted.
  reloadCoreMlSoon(modelName) {
    clearTimeout(this.coreMlReloadTimer);
    this.coreMlReloadTimer = setTimeout(() => {
      this.coreMlReloadTimer = null;
      if (
        this.coreMlServer.startupPromise ||
        this.coreMlServer.stoppingPromise ||
        this.coreMlServer.activeTranscriptions.size > 0
      ) {
        this.reloadCoreMlSoon(modelName);
        return;
      }
      if (!this.coreMlServer.ready || this.coreMlServer.modelName !== modelName) return;
      const coreMlDir = getCoreMlModelDir(path.join(this.getModelsDir(), modelName));
      const stopSignal = this.coreMlServer.stopSignal;
      this.coreMlServer
        .reload(modelName, coreMlDir)
        .then((reloaded) => {
          if (reloaded === false && !stopSignal.aborted) this.reloadCoreMlSoon(modelName);
        })
        .catch((error) => {
          if (stopSignal.aborted) return;
          debugLogger.warn("Failed to reload parakeet-coreml with upgraded bundle", {
            modelName,
            error: error.message,
          });
        });
    }, HOTWORDS_REFRESH_DELAY_MS);
    this.coreMlReloadTimer.unref?.();
  }

  getBinaryPath(runtime) {
    const wsPath = this.wsServer.getWsBinaryPath(runtime);
    if (wsPath) return wsPath;
    if (runtime === "offline") return this.coreMlServer.getBinaryPath();
    return null;
  }

  isAvailable(runtime, modelName) {
    return this._backendFor(modelName).isAvailable(runtime);
  }

  hasAnyWsBinary() {
    return this.wsServer.hasAnyWsBinary() || this.coreMlServer.isAvailable();
  }

  getModelsDir() {
    return getModelsDirForService("parakeet");
  }

  isModelDownloaded(modelName, fileExists = fs.existsSync) {
    const modelDir = path.join(this.getModelsDir(), modelName);
    if (this.shouldUseCoreMl(modelName)) return true;
    return getRequiredModelFiles(modelName).every((file) => fileExists(path.join(modelDir, file)));
  }

  async _ensureWav(audioBuffer, { signal } = {}) {
    if (isPcm16Mono16kWav(audioBuffer)) return audioBuffer;
    const format = parseWavFormat(audioBuffer);
    if (format) debugLogger.debug("WAV input needs normalization", { format });

    const ffmpegPath = getFFmpegPath();
    if (!ffmpegPath) {
      throw new Error(
        "FFmpeg not found - required for audio conversion. Please ensure FFmpeg is installed."
      );
    }

    debugLogger.debug("Converting audio to WAV", { inputSize: audioBuffer.length });
    return convertBufferToWav(audioBuffer, { signal });
  }

  async transcribe(audioBuffer, options = {}) {
    const { modelName = "parakeet-tdt-0.6b-v3" } = options;
    const backend = this._backendFor(modelName);
    const stopSignal =
      backend === this.coreMlServer ? this.stopController.signal : backend.stopSignal;
    const signal = options.signal ? AbortSignal.any([options.signal, stopSignal]) : stopSignal;
    return runLocalModelOperation(
      this,
      "transcription",
      options.modelName ?? "",
      () =>
        this._policyAllowedTranscribe(audioBuffer, {
          ...options,
          modelName,
          backend,
          signal: localModelOperationSignal(this, signal),
        }),
      { onAbort: () => !stopSignal.aborted && this.stopServer() }
    );
  }

  async _policyAllowedTranscribe(audioBuffer, options = {}) {
    const { modelName, language, backend, signal, onProgress } = options;
    const modelDir = path.join(this.getModelsDir(), modelName);
    if (!this.isModelDownloaded(modelName)) {
      throw new Error(`Parakeet model "${modelName}" not downloaded`);
    }

    debugLogger.debug("Parakeet transcription request", {
      modelName,
      audioSize: audioBuffer?.length || 0,
      isWavFormat: isWavFormat(audioBuffer),
    });

    // An already-cancelled upload skips the ffmpeg conversion entirely.
    throwIfTranscriptionAborted(signal);

    const releaseTranscription = backend.reserveTranscription();
    try {
      const wavBuffer = await this._ensureWav(audioBuffer, { signal });
      throwIfTranscriptionAborted(signal);
      await this._startBackend(backend, modelName, modelDir, language, {
        transcription: releaseTranscription,
        signal,
      });
      throwIfTranscriptionAborted(signal);

      const samples = wavToFloat32Samples(wavBuffer);
      const useCoreMl = backend === this.coreMlServer;
      return await this._decodeAudio(samples, {
        backend,
        modelName,
        signal: useCoreMl ? AbortSignal.any([signal, backend.stopSignal]) : signal,
        language: backend === this.wsServer ? undefined : language,
        onProgress,
      });
    } finally {
      releaseTranscription();
    }
  }

  async _decodeAudio(samples, { backend, modelName, signal, language, onProgress }) {
    const runtime = getModelRuntime(modelName);
    const modelType = getModelType(modelName);
    const decode = (segment) => backend.transcribe(segment, SAMPLE_RATE, { signal, language });
    const durationSeconds = samples.length / BYTES_PER_SAMPLE / SAMPLE_RATE;

    const rms = computeFloat32RMS(samples);
    debugLogger.debug("Parakeet audio analysis", { durationSeconds, rms });
    if (isSilentAudio(modelType, samples, rms)) {
      return { text: "", elapsed: 0 };
    }

    const maxSegmentSeconds =
      runtime === "online"
        ? ONLINE_MAX_SEGMENT_SECONDS
        : isCohereModelType(modelType)
          ? COHERE_MAX_SEGMENT_SECONDS
          : MAX_SEGMENT_SECONDS;
    const segments = splitAtPauses(samples, { sampleRate: SAMPLE_RATE, maxSegmentSeconds });
    if (segments.length === 1) {
      const { tokenTimings, ...result } = await this._decodeSingle(
        samples,
        rms,
        durationSeconds,
        signal,
        decode
      );
      const sentenceTimings = buildSentenceTimingsFromTokens(result.text, tokenTimings);
      return sentenceTimings ? { ...result, sentenceTimings } : result;
    }
    return this._decodeSegments(segments, durationSeconds, {
      modelType,
      signal,
      decode,
      concurrency: backend.maxConcurrentDecodes,
      onProgress,
    });
  }

  async _decodeSingle(samples, rms, durationSeconds, signal, decode) {
    const result = await decode(samples);
    if (result.text?.trim()) return result;
    throwIfTranscriptionAborted(signal);
    // The RMS gate above already established audible audio, so an empty
    // decode here loses the whole dictation — retry once before giving up.
    debugLogger.warn("Parakeet returned empty text for non-silent audio, retrying", {
      durationSeconds,
      rms,
      samplesBytes: samples.length,
    });
    const retry = await decode(samples);
    return { ...retry, elapsed: (result.elapsed || 0) + (retry.elapsed || 0) };
  }

  async _decodeSegments(
    segments,
    durationSeconds,
    { modelType, signal, decode, concurrency, onProgress }
  ) {
    const shortestSegmentBytes = Math.min(...segments.map((segment) => segment.length));
    debugLogger.debug("Parakeet segmenting long audio", {
      durationSeconds,
      segmentCount: segments.length,
      shortestSegmentSeconds: shortestSegmentBytes / BYTES_PER_SAMPLE / SAMPLE_RATE,
    });

    const decodeSegment = async (segment, segmentIndex) => {
      throwIfTranscriptionAborted(signal);
      // GigaAM can emit text for a silent segment within an otherwise audible recording.
      const isGigaam = modelType === "gigaam-ctc";
      if (isGigaam && isSilentAudio(modelType, segment, computeFloat32RMS(segment))) {
        return { text: "", elapsed: 0 };
      }
      const first = await decode(segment);
      if (first.text || (!isGigaam && computeFloat32RMS(segment) < SILENCE_RMS_THRESHOLD)) {
        return first;
      }
      throwIfTranscriptionAborted(signal);
      // An empty decode of audible audio silently amputates the transcript
      // (#1435: dictation openings dropped); retry once before conceding.
      debugLogger.warn("Parakeet segment returned empty text, retrying", {
        segmentIndex,
        segmentDuration: segment.length / BYTES_PER_SAMPLE / SAMPLE_RATE,
      });
      const retry = await decode(segment);
      if (!retry.text) {
        debugLogger.warn("Parakeet segment still empty after retry; transcript truncated", {
          segmentIndex,
        });
      }
      // Only the retry's truncation counts; the discarded attempt's dies with it.
      return {
        ...retry,
        elapsed: (first.elapsed || 0) + (retry.elapsed || 0),
        truncated: !!retry.truncated || !retry.text,
      };
    };

    // Segments are independent, so a minute of dictation decodes on the
    // server's work threads side by side instead of in four serial passes.
    let chunksCompleted = 0;
    const chunksTotal = segments.length;
    onProgress?.({ chunksCompleted, chunksTotal });
    const results = await mapWithConcurrency(segments, concurrency, async (segment, index) => {
      const result = await decodeSegment(segment, index);
      chunksCompleted++;
      onProgress?.({ chunksCompleted, chunksTotal });
      return result;
    });
    const text = results
      .map((result) => result.text)
      .filter(Boolean)
      .join(" ");
    const elapsed = results.reduce((sum, result) => sum + (result.elapsed || 0), 0);
    const sentenceTimings = buildSegmentSentenceTimings(text, results, segments);
    return {
      text,
      elapsed,
      ...(results.some((result) => result.truncated) ? { truncated: true } : {}),
      ...(sentenceTimings ? { sentenceTimings } : {}),
    };
  }

  async _startCoreMlBackend(modelName, modelDir, signal) {
    const backend = this.coreMlServer;
    // CoreML start captures its stop signal; finish a model switch before it does.
    const currentModel = backend.starting?.modelName ?? backend.modelName;
    if (currentModel && currentModel !== modelName) await backend.stop();
    throwIfTranscriptionAborted(signal);
    await backend.start(modelName, getCoreMlModelDir(modelDir));
  }

  async _startBackend(
    backend,
    modelName,
    modelDir,
    language,
    { transcription, signal = this.stopController.signal } = {}
  ) {
    // With no backend to stop, call start before yielding so another request sees it starting.
    for (const other of [this.wsServer, this.coreMlServer, this.cohereOnnxServer]) {
      if (other !== backend && isBackendActive(other)) {
        await other.stop();
      }
    }

    if (backend === this.coreMlServer) {
      return this._startCoreMlBackend(modelName, modelDir, signal);
    }
    throwIfTranscriptionAborted(signal);
    if (backend === this.cohereOnnxServer) {
      await backend.start(modelName, modelDir);
      return;
    }
    // Awaiting unconditionally also covers a startup's warm-up completion.
    await backend.start(
      modelName,
      modelDir,
      getModelRuntime(modelName),
      resolveModelLanguage(modelName, language),
      this._hotwordsFor(modelName),
      ...(transcription ? [{ transcription }] : [])
    );
  }

  async startServer(modelName, language) {
    const runtime = getModelRuntime(modelName);
    const modelDir = path.join(this.getModelsDir(), modelName);
    const backend = this._backendFor(modelName);

    if (!backend.isAvailable(runtime)) {
      const reason =
        backend === this.cohereOnnxServer
          ? "Cohere Transcribe 2 requires ONNX Runtime, which is unavailable on this architecture."
          : "parakeet WS server binary not found";
      return { success: false, reason };
    }
    if (!this.isModelDownloaded(modelName)) {
      return { success: false, reason: `Model "${modelName}" not downloaded` };
    }

    try {
      await this._startBackend(backend, modelName, modelDir, language);
      if (backend === this.cohereOnnxServer) {
        return { success: true, port: null, backend: "onnx-runtime" };
      }
      if (backend === this.coreMlServer) {
        return { success: true, port: backend.port, backend: "coreml-ane" };
      }
      return { success: true, port: backend.port };
    } catch (error) {
      debugLogger.error("Failed to start parakeet server", { modelName, error: error.message });
      return { success: false, reason: error.message, code: error.code };
    }
  }

  async stopServer() {
    this.stopController.abort(createAbortError("Parakeet server stopped"));
    this.stopController = new AbortController();
    clearTimeout(this.hotwordsRefreshTimer);
    this.hotwordsRefreshTimer = null;
    clearTimeout(this.coreMlReloadTimer);
    this.coreMlReloadTimer = null;
    await Promise.all([
      this.wsServer.stop(),
      this.coreMlServer.stop(),
      this.cohereOnnxServer.stop(),
    ]);
  }

  getServerStatus() {
    if (
      (this.cohereOnnxServer.ready && this.cohereOnnxServer.child !== null) ||
      this.cohereOnnxServer.startupPromise !== null
    ) {
      return this.cohereOnnxServer.getStatus();
    }
    if (
      (this.coreMlServer.ready && this.coreMlServer.process !== null) ||
      this.coreMlServer.startupPromise !== null
    ) {
      return this.coreMlServer.getStatus();
    }
    return this.wsServer.getStatus();
  }

  createOnlineStream(options) {
    return this.wsServer.createOnlineStream(options);
  }
}

module.exports = ParakeetServerManager;
