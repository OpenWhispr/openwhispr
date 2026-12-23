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
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");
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
// FluidAudio's CoreML managers natively decode long audio via overlapping 15s
// windows; the 5-minute cap stays well inside the sidecar's 128 MB body limit
// while preserving upload progress and mid-file cancellation on long meetings.
const COREML_MAX_SEGMENT_SECONDS = 300;
// Cache-aware streaming models take arbitrarily long audio in one stream; the
// bound only caps memory when transcribing very long files.
const ONLINE_MAX_SEGMENT_SECONDS = 600;
const SILENCE_RMS_THRESHOLD = 0.0001;
const EMPTY_DECODE_RETRY_RMS_THRESHOLD = 0.001;
// Dictionary edits arrive in bursts (imports, auto-learn), and each reload
// costs a model load, so a running server waits for them to settle.
const HOTWORDS_REFRESH_DELAY_MS = 2000;

function getWavDataByteLength(wavBuffer) {
  if (!isWavFormat(wavBuffer)) return null;
  let offset = 12;
  while (offset <= wavBuffer.length - 8) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;
    if (chunkId === "data") {
      return Math.max(0, Math.min(chunkSize, wavBuffer.length - payloadOffset));
    }
    offset = payloadOffset + chunkSize + (chunkSize % 2);
  }
  return null;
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

  shouldUseCohereOnnx(modelName) {
    return getModelType(modelName) === "cohere-transcribe-v2";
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
    if (modelName && this.shouldUseCohereOnnx(modelName)) {
      return this.cohereOnnxServer.isAvailable();
    }
    if (runtime === "offline" && this.coreMlServer.isAvailable()) return true;
    return this.wsServer.isAvailable(runtime);
  }

  hasAnyWsBinary() {
    return this.wsServer.hasAnyWsBinary() || this.coreMlServer.isAvailable();
  }

  getModelsDir() {
    return getModelsDirForService("parakeet");
  }

  isModelDownloaded(modelName, fileExists = fs.existsSync) {
    const modelDir = path.join(this.getModelsDir(), modelName);
    if (
      isAppleSiliconMac() &&
      this.coreMlServer.isAvailable() &&
      isCoreMlBundleDownloaded(modelName, modelDir)
    ) {
      return true;
    }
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

  get stopSignal() {
    return this.stopController.signal;
  }

  async transcribe(audioBuffer, options = {}) {
    const stopSignal = this.stopSignal;
    const signal = options.signal ? AbortSignal.any([options.signal, stopSignal]) : stopSignal;
    return runLocalModelOperation(
      this,
      "transcription",
      options.modelName ?? "",
      () =>
        this._policyAllowedTranscribe(audioBuffer, {
          ...options,
          signal: localModelOperationSignal(this, signal),
        }),
      { onAbort: () => !stopSignal.aborted && this.stopServer() }
    );
  }

  async _policyAllowedTranscribe(audioBuffer, options = {}) {
    // Aborting stops scheduling further segments — the in-flight one finishes server-side.
    const {
      modelName = "parakeet-tdt-0.6b-v3",
      language,
      signal,
      onProgress,
      includeTimings = true,
      session,
      closeSession = false,
      cacheOnly = false,
    } = options;
    let effectiveSignal = signal;
    const throwIfAborted = () => {
      if (effectiveSignal?.aborted) throw createAbortError("Parakeet transcription cancelled");
    };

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
    throwIfAborted();

    const useCohereOnnx = this.shouldUseCohereOnnx(modelName);
    const useCoreMl = !useCohereOnnx && this.shouldUseCoreMl(modelName);
    if (cacheOnly) {
      if (!useCoreMl || this.coreMlServer.activeTranscriptions.size > 0) {
        return { text: "", elapsed: 0, skipped: !useCoreMl };
      }
    }
    const activeServer = useCohereOnnx
      ? this.cohereOnnxServer
      : useCoreMl
        ? this.coreMlServer
        : this.wsServer;
    if (activeServer?.stopSignal) {
      effectiveSignal = effectiveSignal
        ? AbortSignal.any([effectiveSignal, activeServer.stopSignal])
        : activeServer.stopSignal;
    }
    const releaseTranscription = activeServer.reserveTranscription();
    try {
      const wavBuffer = await this._ensureWav(audioBuffer, { signal: effectiveSignal });
      throwIfAborted();
      const runtime = getModelRuntime(modelName);
      if (useCohereOnnx) {
        if (this.wsServer.process || this.wsServer.startupPromise) await this.wsServer.stop();
        if (this.coreMlServer.process || this.coreMlServer.startupPromise)
          await this.coreMlServer.stop();
        await this.cohereOnnxServer.start(modelName, modelDir);
      } else if (useCoreMl) {
        if (this.wsServer.process || this.wsServer.startupPromise) await this.wsServer.stop();
        if (
          this.cohereOnnxServer.child ||
          this.cohereOnnxServer.startupPromise ||
          this.cohereOnnxServer.stoppingPromise
        )
          await this.cohereOnnxServer.stop();
        await this.coreMlServer.start(modelName, getCoreMlModelDir(modelDir));
      } else {
        if (this.coreMlServer.process || this.coreMlServer.startupPromise)
          await this.coreMlServer.stop();
        if (
          this.cohereOnnxServer.child ||
          this.cohereOnnxServer.startupPromise ||
          this.cohereOnnxServer.stoppingPromise
        )
          await this.cohereOnnxServer.stop();
        // Awaiting unconditionally also covers a startup's warm-up completion.
        await this.wsServer.start(
          modelName,
          modelDir,
          runtime,
          resolveModelLanguage(modelName, language),
          this._hotwordsFor(modelName),
          { transcription: releaseTranscription }
        );
      }
      throwIfAborted();

      const attachSentenceTimings = (decoded) => {
        if (!decoded) return decoded;
        const { tokenTimings, ...rest } = decoded;
        if (!includeTimings) return rest;
        const sentenceTimings = tokenTimings
          ? buildSentenceTimingsFromTokens(rest.text, tokenTimings)
          : null;
        return sentenceTimings ? { ...rest, sentenceTimings } : rest;
      };

      if (useCoreMl && typeof this.coreMlServer.transcribeWav === "function") {
        const wavDataBytes = getWavDataByteLength(wavBuffer);
        const maxSinglePassWavBytes = (COREML_MAX_SEGMENT_SECONDS + 0.5) * SAMPLE_RATE * 2;
        if (wavDataBytes !== null && wavDataBytes <= maxSinglePassWavBytes) {
          const decoded = await this.coreMlServer.transcribeWav(wavBuffer, {
            signal: effectiveSignal,
            language,
            includeTimings,
            session,
            closeSession,
            cacheOnly,
          });
          return cacheOnly ? decoded : attachSentenceTimings(decoded);
        }
      }

      const samples = wavToFloat32Samples(wavBuffer);
      const durationSeconds = samples.length / BYTES_PER_SAMPLE / SAMPLE_RATE;

      const rms = computeFloat32RMS(samples);
      debugLogger.debug("Parakeet audio analysis", {
        durationSeconds,
        rms,
        backend: useCohereOnnx ? "onnx-runtime" : useCoreMl ? "coreml-ane" : "sherpa-onnx",
      });
      if (rms < SILENCE_RMS_THRESHOLD) {
        return { text: "", elapsed: 0 };
      }

      const maxSegmentSeconds =
        runtime === "online"
          ? ONLINE_MAX_SEGMENT_SECONDS
          : useCoreMl
            ? COREML_MAX_SEGMENT_SECONDS
            : isCohereModelType(getModelType(modelName))
              ? COHERE_MAX_SEGMENT_SECONDS
              : MAX_SEGMENT_SECONDS;
      const segments = splitAtPauses(samples, { sampleRate: SAMPLE_RATE, maxSegmentSeconds });
      const transcribeOpts = useCoreMl
        ? { signal: effectiveSignal, language, includeTimings, session, closeSession }
        : useCohereOnnx
          ? { signal: effectiveSignal, language }
          : { signal: effectiveSignal };

      if (segments.length === 1) {
        const result = await activeServer.transcribe(samples, SAMPLE_RATE, transcribeOpts);
        if (result.text?.trim() || rms < EMPTY_DECODE_RETRY_RMS_THRESHOLD) {
          return attachSentenceTimings(result);
        }
        throwIfAborted();
        // The RMS gate above already established audible audio, so an empty
        // decode here loses the whole dictation — retry once before giving up.
        debugLogger.warn("Parakeet returned empty text for non-silent audio, retrying", {
          durationSeconds,
          rms,
          samplesBytes: samples.length,
        });
        const retry = await activeServer.transcribe(samples, SAMPLE_RATE, transcribeOpts);
        return attachSentenceTimings({
          ...retry,
          elapsed: (result.elapsed || 0) + (retry.elapsed || 0),
        });
      }

      const shortestSegmentBytes = Math.min(...segments.map((segment) => segment.length));
      debugLogger.debug("Parakeet segmenting long audio", {
        durationSeconds,
        segmentCount: segments.length,
        shortestSegmentSeconds: shortestSegmentBytes / BYTES_PER_SAMPLE / SAMPLE_RATE,
      });

      let completedSegments = 0;
      onProgress?.({ chunksCompleted: 0, chunksTotal: segments.length });

      const decodeSegment = async (segment, segmentIndex) => {
        throwIfAborted();
        const first = await activeServer.transcribe(segment, SAMPLE_RATE, transcribeOpts);
        if (first.text || computeFloat32RMS(segment) < EMPTY_DECODE_RETRY_RMS_THRESHOLD) {
          onProgress?.({ chunksCompleted: ++completedSegments, chunksTotal: segments.length });
          return first;
        }
        throwIfAborted();
        // An empty decode of audible audio silently amputates the transcript
        // (#1435: dictation openings dropped); retry once before conceding.
        debugLogger.warn("Parakeet segment returned empty text, retrying", {
          segmentIndex,
          segmentDuration: segment.length / BYTES_PER_SAMPLE / SAMPLE_RATE,
        });
        const retry = await activeServer.transcribe(segment, SAMPLE_RATE, transcribeOpts);
        if (!retry.text) {
          debugLogger.warn("Parakeet segment still empty after retry; transcript truncated", {
            segmentIndex,
          });
        }
        onProgress?.({ chunksCompleted: ++completedSegments, chunksTotal: segments.length });
        // Only the retry's truncation counts; the discarded attempt's dies with it.
        return {
          ...retry,
          elapsed: (first.elapsed || 0) + (retry.elapsed || 0),
          truncated: !!retry.truncated || !retry.text,
        };
      };

      // Segments are independent, so a minute of dictation decodes on the
      // server's work threads side by side instead of in four serial passes.
      const results = await mapWithConcurrency(
        segments,
        activeServer.maxConcurrentDecodes,
        decodeSegment
      );
      const text = joinTranscriptSegments(results.map((result) => result.text));
      const elapsed = results.reduce((sum, result) => sum + (result.elapsed || 0), 0);
      const nonEmptyResults = results
        .map((result, idx) => ({ result, segment: segments[idx] }))
        .filter(({ result }) => Boolean(result.text?.trim()));
      const canCombineTokens =
        nonEmptyResults.length > 0 &&
        nonEmptyResults.every(({ result }) => Array.isArray(result.tokenTimings));
      const combinedTokens = canCombineTokens
        ? nonEmptyResults.flatMap(({ result, segment }) => {
            const offsetSec =
              Math.max(0, segment.byteOffset - samples.byteOffset) / BYTES_PER_SAMPLE / SAMPLE_RATE;
            return result.tokenTimings.map((tok) => ({
              token: tok.token,
              startTime: Number(tok.startTime) + offsetSec,
              endTime: Number(tok.endTime) + offsetSec,
            }));
          })
        : null;
      const sentenceTimings = combinedTokens
        ? buildSentenceTimingsFromTokens(text, combinedTokens)
        : null;
      return {
        text,
        elapsed,
        ...(results.some((result) => result.truncated) ? { truncated: true } : {}),
        ...(sentenceTimings ? { sentenceTimings } : {}),
      };
    } finally {
      releaseTranscription();
    }
  }

  async startServer(modelName, language) {
    const runtime = getModelRuntime(modelName);
    const modelDir = path.join(this.getModelsDir(), modelName);

    if (this.shouldUseCohereOnnx(modelName)) {
      if (!this.cohereOnnxServer.isAvailable()) {
        return {
          success: false,
          reason:
            "Cohere Transcribe 2 requires ONNX Runtime, which is unavailable on this architecture.",
        };
      }
      if (!this.isModelDownloaded(modelName)) {
        return { success: false, reason: `Model "${modelName}" not downloaded` };
      }
      try {
        if (this.wsServer.process || this.wsServer.startupPromise) await this.wsServer.stop();
        if (this.coreMlServer.process || this.coreMlServer.startupPromise)
          await this.coreMlServer.stop();
        await this.cohereOnnxServer.start(modelName, modelDir);
        return { success: true, port: null, backend: "onnx-runtime" };
      } catch (error) {
        debugLogger.error("Failed to start Cohere ONNX worker", { error: error.message });
        return { success: false, reason: error.message, code: error.code };
      }
    }

    if (this.shouldUseCoreMl(modelName)) {
      try {
        if (this.wsServer.process || this.wsServer.startupPromise) await this.wsServer.stop();
        if (
          this.cohereOnnxServer.child ||
          this.cohereOnnxServer.startupPromise ||
          this.cohereOnnxServer.stoppingPromise
        )
          await this.cohereOnnxServer.stop();
        await this.coreMlServer.start(modelName, getCoreMlModelDir(modelDir));
        return { success: true, port: this.coreMlServer.port, backend: "coreml-ane" };
      } catch (error) {
        debugLogger.error("Failed to start parakeet CoreML server", { error: error.message });
        return { success: false, reason: error.message, code: error.code };
      }
    }

    if (!this.wsServer.isAvailable(runtime)) {
      return { success: false, reason: "parakeet WS server binary not found" };
    }

    if (!this.isModelDownloaded(modelName)) {
      return { success: false, reason: `Model "${modelName}" not downloaded` };
    }

    try {
      if (this.coreMlServer.process || this.coreMlServer.startupPromise)
        await this.coreMlServer.stop();
      if (
        this.cohereOnnxServer.child ||
        this.cohereOnnxServer.startupPromise ||
        this.cohereOnnxServer.stoppingPromise
      )
        await this.cohereOnnxServer.stop();
      await this.wsServer.start(
        modelName,
        modelDir,
        runtime,
        resolveModelLanguage(modelName, language),
        this._hotwordsFor(modelName)
      );
      return { success: true, port: this.wsServer.port };
    } catch (error) {
      debugLogger.error("Failed to start parakeet WS server", { error: error.message });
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

  warmUp(modelName) {
    if (
      !modelName ||
      !this.shouldUseCoreMl(modelName) ||
      !this.coreMlServer.ready ||
      this.coreMlServer.modelName !== modelName
    ) {
      return Promise.resolve(false);
    }
    return this.coreMlServer.warmUp();
  }
}

module.exports = ParakeetServerManager;
