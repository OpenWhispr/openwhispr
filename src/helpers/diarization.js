const fs = require("fs");
const fsPromises = require("fs").promises;
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { pipeline } = require("node:stream/promises");
const debugLogger = require("./debugLogger");
const onnxOfflineDiarizer = require("./onnxOfflineDiarizer");
const { runSystemTar } = require("./systemTar");
const { removeExtractDir, resetExtractDir } = require("./extractDirReset");
const { downloadFile, createDownloadSignal, checkDiskSpace } = require("./downloadUtils");
const { resolveBinaryPath, gracefulStopProcess } = require("../utils/serverUtils");
const { getModelsDirForService } = require("./modelDirUtils");
const { convertToWav } = require("./ffmpegUtils");
const { getSafeTempDir } = require("./safeTempDir");
const { applyConfirmedSpeaker, isSpeakerLocked } = require("./speakerAssignmentPolicy");
const { pickSpeakerForWindow, splitMultiSpeakerTurn } = require("./diarizationTurnSplit");
const { buildSpeakerRenumber } = require("./speakerIndexBase");
const sidecarPidFile = require("./sidecarPidFile");
const {
  transcriptsOverlap,
  transcriptsLooselyOverlap,
  buildMergedCandidates,
  hasMultiWordEchoPhrase,
  transcriptEchoesSystem,
} = require("./transcriptText");
const {
  computeTranscriptionTimeoutMs,
  PCM16_MONO_16K_BYTES_PER_SECOND,
} = require("./transcriptionTimeout");

const DIARIZATION_TIMEOUT_MS = 3600000; // 60 minutes
// splitMicEchoDuplicates runs on timestamps already normalized to seconds from
// the start of the recording, so this window is in seconds too, though
// buildMergedCandidates calls it windowMs.
const ECHO_DUPLICATE_WINDOW_S = 6;
const ECHO_DUPLICATE_MERGE_LIMIT = 3;
// A transcript row lasts about as long as its words take to say (meeting
// speech runs near 2.5 words a second).
const SECONDS_PER_SPOKEN_WORD = 0.4;
const MIN_ROW_SECONDS = 1;
// Maximum distance (seconds) for nearest-speaker fallback when a transcript row
// falls in a gap between diarization clusters; prevents snapping across long silences.
const MAX_NEAREST_SPEAKER_DISTANCE_SECONDS = 5.0;
const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });

function spokenSeconds(text) {
  let words = 0;
  for (const part of wordSegmenter.segment(text ?? "")) if (part.isWordLike) words += 1;
  return Math.max(MIN_ROW_SECONDS, words * SECONDS_PER_SPOKEN_WORD);
}

const {
  EMBEDDING_MODEL_FILE: EMBEDDING_ONNX,
  EMBEDDING_MODEL_URL,
} = require("../constants/speakerDetection.json");
const { DEFAULT_CLUSTER_THRESHOLD } = require("./diarizationPolicy");
// Embedding model shipped before the switch to the zh-en "advanced" CAM++; removed once
// the current model is in place so upgrades don't leave ~30 MB behind.
const LEGACY_EMBEDDING_ONNX = "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx";

const SEGMENTATION_MODEL_URL =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2";
const SILERO_VAD_MODEL_URL =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx";

const SEGMENTATION_DIR = "sherpa-onnx-pyannote-segmentation-3-0";
const SEGMENTATION_ONNX = path.join(SEGMENTATION_DIR, "model.onnx");
const SILERO_VAD_ONNX = "silero_vad.onnx";

class DiarizationManager {
  constructor() {
    // Meeting post-processing and upload/batch diarization can overlap, so
    // track every live process, not a single slot.
    this._processes = new Set();
    this.currentDownloadProcess = null;
    this.cachedBinaryPath = null;
  }

  getBinaryPath() {
    if (this.cachedBinaryPath) return this.cachedBinaryPath;

    const platformArch = `${process.platform}-${process.arch}`;
    const binaryName =
      process.platform === "win32"
        ? `sherpa-onnx-diarize-${platformArch}.exe`
        : `sherpa-onnx-diarize-${platformArch}`;

    const resolved = resolveBinaryPath(binaryName);
    if (resolved) this.cachedBinaryPath = resolved;
    return resolved;
  }

  isAvailable() {
    return this.getBinaryPath() !== null && this.isModelDownloaded();
  }

  getModelsDir() {
    return getModelsDirForService("diarization");
  }

  getBundledModelsDir() {
    if (!process.resourcesPath) {
      return null;
    }

    return path.join(process.resourcesPath, "bin", "diarization-models");
  }

  _resolveModelPath(relativePath) {
    const bundledModelsDir = this.getBundledModelsDir();
    if (bundledModelsDir) {
      const bundledPath = path.join(bundledModelsDir, relativePath);
      if (fs.existsSync(bundledPath)) {
        return bundledPath;
      }
    }

    return path.join(this.getModelsDir(), relativePath);
  }

  isModelDownloaded() {
    const segPath = this._resolveModelPath(SEGMENTATION_ONNX);
    const embPath = this._resolveModelPath(EMBEDDING_ONNX);
    return fs.existsSync(segPath) && fs.existsSync(embPath);
  }

  getSegmentationModelPath() {
    return this._resolveModelPath(SEGMENTATION_ONNX);
  }

  isSegmentationModelDownloaded() {
    return fs.existsSync(this.getSegmentationModelPath());
  }

  getVadModelPath() {
    return this._resolveModelPath(SILERO_VAD_ONNX);
  }

  isVadModelDownloaded() {
    return fs.existsSync(this.getVadModelPath());
  }

  async downloadModels(progressCallback = null) {
    const modelsDir = this.getModelsDir();
    await fsPromises.mkdir(modelsDir, { recursive: true });

    const segArchivePath = path.join(modelsDir, `${SEGMENTATION_DIR}.tar.bz2`);
    const segModelPath = path.join(modelsDir, SEGMENTATION_ONNX);
    // A previous run may have quit after moving the model but before deleting its archive.
    if (fs.existsSync(segModelPath)) await fsPromises.unlink(segArchivePath).catch(() => {});

    const modelsReady = this.isModelDownloaded();
    const vadReady = this.isVadModelDownloaded();

    if (modelsReady && vadReady) {
      return { success: true, path: modelsDir };
    }

    const requiredBytes = modelsReady ? 2 * 1_000_000 : 37 * 1_000_000;
    const spaceCheck = await checkDiskSpace(modelsDir, requiredBytes * 2.5);
    if (!spaceCheck.ok) {
      throw new Error(
        `Not enough disk space. Need ~${Math.round((requiredBytes * 2.5) / 1_000_000)}MB, ` +
          `only ${Math.round(spaceCheck.availableBytes / 1_000_000)}MB available.`
      );
    }

    const { signal, abort } = createDownloadSignal();
    this.currentDownloadProcess = { abort };

    try {
      // Download segmentation model (tar.bz2)
      if (!fs.existsSync(segModelPath)) {
        await downloadFile(SEGMENTATION_MODEL_URL, segArchivePath, {
          timeout: 600000,
          signal,
          onProgress: (downloadedBytes, totalBytes) => {
            if (progressCallback) {
              progressCallback({
                type: "progress",
                stage: "segmentation",
                downloaded_bytes: downloadedBytes,
                total_bytes: totalBytes,
                percentage: totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0,
              });
            }
          },
        });

        // Extract tar.bz2
        if (progressCallback) {
          progressCallback({ type: "progress", stage: "extracting", percentage: 100 });
        }

        await this._extractTarBz2(segArchivePath, modelsDir);
        await fsPromises.unlink(segArchivePath).catch(() => {});

        if (!fs.existsSync(segModelPath)) {
          throw new Error("Segmentation model extraction failed: model.onnx not found");
        }
      }

      // Download embedding model (.onnx directly)
      const embModelPath = path.join(modelsDir, EMBEDDING_ONNX);

      if (!fs.existsSync(embModelPath)) {
        await downloadFile(EMBEDDING_MODEL_URL, embModelPath, {
          timeout: 600000,
          signal,
          onProgress: (downloadedBytes, totalBytes) => {
            if (progressCallback) {
              progressCallback({
                type: "progress",
                stage: "embedding",
                downloaded_bytes: downloadedBytes,
                total_bytes: totalBytes,
                percentage: totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0,
              });
            }
          },
        });
      }
      await fsPromises.unlink(path.join(modelsDir, LEGACY_EMBEDDING_ONNX)).catch(() => {});

      if (!this.isVadModelDownloaded()) {
        try {
          await downloadFile(SILERO_VAD_MODEL_URL, this.getVadModelPath(), {
            timeout: 600000,
            signal,
            onProgress: (downloadedBytes, totalBytes) => {
              if (progressCallback) {
                progressCallback({
                  type: "progress",
                  stage: "vad",
                  downloaded_bytes: downloadedBytes,
                  total_bytes: totalBytes,
                  percentage: totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0,
                });
              }
            },
          });
        } catch (error) {
          if (error.isAbort) {
            throw new Error("Download interrupted by user", { cause: error });
          }
          debugLogger.warn("Silero VAD model download failed", {
            error: error.message,
            modelsDir,
          });
        }
      }

      if (progressCallback) {
        progressCallback({ type: "complete", percentage: 100 });
      }

      debugLogger.info("Diarization models downloaded", { modelsDir });
      return { success: true, path: modelsDir };
    } catch (error) {
      if (error.isAbort) {
        throw new Error("Download interrupted by user", { cause: error });
      }
      if (progressCallback) {
        progressCallback({ type: "error", error: error.message });
      }
      throw error;
    } finally {
      this.currentDownloadProcess = null;
    }
  }

  // Unpacks into an emptied directory beside the models and moves its top-level
  // files and directories into destDir. System tar follows links it finds on disk, so
  // it never runs over destDir itself or over what an earlier attempt left behind.
  async _extractTarBz2(archivePath, destDir) {
    const extractDir = path.join(destDir, "temp-extract-diarization");
    try {
      await resetExtractDir(extractDir);
      try {
        await this._runSystemTar(archivePath, extractDir);
      } catch (err) {
        debugLogger.debug("System tar failed, falling back to JS extraction", {
          error: err.message,
        });
        await resetExtractDir(extractDir);
        const { extractBzip2Tar } = require("./bzip2Tar");
        await extractBzip2Tar(archivePath, extractDir);
      }

      for (const entry of await fsPromises.readdir(extractDir)) {
        const from = path.join(extractDir, entry);
        const stat = await fsPromises.lstat(from);
        if (!stat.isDirectory() && !stat.isFile()) continue;
        const to = path.join(destDir, entry);
        await removeExtractDir(to);
        await fsPromises.rename(from, to);
      }
    } finally {
      await removeExtractDir(extractDir).catch((cleanupError) => {
        debugLogger.warn("Could not remove diarization extract directory", {
          extractDir,
          error: cleanupError.message,
        });
      });
    }
  }

  _runSystemTar(archivePath, destDir) {
    return runSystemTar(archivePath, destDir);
  }

  async cancelDownload() {
    if (this.currentDownloadProcess) {
      this.currentDownloadProcess.abort();
      this.currentDownloadProcess = null;
      return { success: true, message: "Download cancelled" };
    }
    return { success: false, error: "No active download to cancel" };
  }

  getOptimalThreadCount() {
    const cpus = os.cpus()?.length || 4;
    return Math.min(4, Math.max(2, Math.floor(cpus / 2)));
  }

  async diarize(wavPath, options = {}) {
    const {
      threshold = DEFAULT_CLUSTER_THRESHOLD,
      signal = null,
      onProgress = null,
      preferOnnx = true,
    } = options;

    if (signal?.aborted) return [];

    if (!this.isModelDownloaded()) {
      debugLogger.warn("Diarization models not downloaded");
      return [];
    }

    if (!fs.existsSync(wavPath)) {
      debugLogger.warn("Diarization input file not found", { wavPath });
      return [];
    }

    const segPath = this._resolveModelPath(SEGMENTATION_ONNX);
    const embPath = this._resolveModelPath(EMBEDDING_ONNX);

    // Prefer GPU-accelerated (or batched CPU) ONNX offline diarizer when available.
    if (preferOnnx && onnxOfflineDiarizer.isAvailable()) {
      try {
        const result = await onnxOfflineDiarizer.diarizeWavWithOnnx(wavPath, {
          threshold,
          segModelPath: segPath,
          signal,
          onProgress,
        });
        if (signal?.aborted) return [];
        if (Array.isArray(result?.segments) && result.segments.length > 0) {
          Object.defineProperty(result.segments, "centroids", {
            value: result.centroids || new Map(),
            enumerable: false,
          });
          Object.defineProperty(result.segments, "cannotLinkPairs", {
            value: result.cannotLinkPairs || new Set(),
            enumerable: false,
          });
          Object.defineProperty(result.segments, "provider", {
            value: result.provider || "cpu",
            enumerable: false,
          });
          return result.segments;
        }
      } catch (error) {
        debugLogger.warn("ONNX offline diarizer failed — falling back to sherpa-onnx-diarize", {
          error: error.message,
        });
      }
    }

    const binaryPath = this.getBinaryPath();
    if (!binaryPath) {
      debugLogger.warn("Diarization binary not found");
      return [];
    }

    const numThreads = this.getOptimalThreadCount();
    const args = [
      `--segmentation.pyannote-model=${segPath}`,
      `--segmentation.num-threads=${numThreads}`,
      `--embedding.model=${embPath}`,
      `--embedding.num-threads=${numThreads}`,
      // Clustering always picks the count: a forced one splits short utterances
      // from long ones instead of one voice from another (#2021).
      "--clustering.num-clusters=-1",
      `--clustering.cluster-threshold=${threshold}`,
      "--min-duration-on=0.2",
      "--min-duration-off=0.5",
      wavPath,
    ];

    debugLogger.info("Starting diarization (sherpa-onnx fallback)", {
      binaryPath,
      numThreads,
      threshold,
      wavPath,
    });
    onProgress?.({ stage: "segmenting", percent: 5 });

    // Scale with the recording length, but never below the 60-minute floor.
    let timeoutMs = DIARIZATION_TIMEOUT_MS;
    try {
      timeoutMs = Math.max(
        DIARIZATION_TIMEOUT_MS,
        computeTranscriptionTimeoutMs(fs.statSync(wavPath).size / PCM16_MONO_16K_BYTES_PER_SECOND)
      );
    } catch {
      // Unreadable WAV: keep the flat cap.
    }

    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";

      const proc = spawn(binaryPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });

      this._processes.add(proc);
      sidecarPidFile.write("diarization", proc.pid);

      // The single pid-file slot tracks whichever process is still alive; only
      // the reaper consumes it, and the Set is the real shutdown source.
      const untrack = () => {
        this._processes.delete(proc);
        const survivor = this._processes.values().next().value;
        if (survivor) sidecarPidFile.write("diarization", survivor.pid);
        else sidecarPidFile.clear("diarization");
      };

      const timeout = setTimeout(() => {
        debugLogger.warn("Diarization timed out", { timeoutMs });
        gracefulStopProcess(proc);
        resolve([]);
      }, timeoutMs);

      // A cancelled upload kills the child immediately (same stop the timeout
      // path uses); the close handler below still fires and cleans up.
      const onAbort = () => {
        debugLogger.info("Diarization cancelled, stopping process");
        gracefulStopProcess(proc);
        resolve([]);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      proc.stdout.on("data", (data) => {
        stdout += data.toString();
      });

      proc.stderr.on("data", (data) => {
        stderr += data.toString();
      });

      proc.on("close", (code) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        untrack();

        if (code !== 0) {
          debugLogger.warn("Diarization process exited with error", {
            code,
            stderr: stderr.slice(-500).trim(),
          });
          resolve([]);
          return;
        }

        const segments = this._parseOutput(stdout);
        onProgress?.({ stage: "clustering", percent: 100 });
        debugLogger.info("Diarization complete", { segmentCount: segments.length });
        resolve(segments);
      });

      proc.on("error", (err) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        untrack();
        debugLogger.warn("Diarization process error", { error: err.message });
        resolve([]);
      });
    });
  }

  _parseOutput(stdout) {
    const segments = [];
    const lineRegex = /^(\d+\.?\d*)\s+--\s+(\d+\.?\d*)\s+(speaker_\d+)$/;

    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(lineRegex);
      if (match) {
        segments.push({
          start: parseFloat(match[1]),
          end: parseFloat(match[2]),
          speaker: match[3],
        });
      }
    }

    return segments;
  }

  // Splits out echo-flagged mic segments whose text matches nearby system audio.
  // `removed` holds the same objects that were passed in, so callers can map
  // them back to their original rows.
  splitMicEchoDuplicates(segments) {
    const systemSegments = segments.filter((seg) => seg.source === "system" && seg.text);
    if (!systemSegments.length) return { kept: segments, removed: [] };

    const checkEcho = (seg, allowThreeWordVerbatim) => {
      const hasSystemSpeakingEchoRisk =
        !!seg.systemSpeaking && hasMultiWordEchoPhrase(seg.text, { allowThreeWordVerbatim });
      if (
        seg.source !== "mic" ||
        !seg.text ||
        (!seg.likelyRenderBleed &&
          !seg.hasBleedEvidence &&
          !hasSystemSpeakingEchoRisk &&
          seg.suppressionReason !== "double_talk")
      ) {
        return false;
      }

      const matcher =
        seg.suppressionReason === "double_talk"
          ? transcriptsLooselyOverlap
          : seg.likelyRenderBleed || seg.hasBleedEvidence
            ? transcriptsOverlap
            : (micText, sysText) =>
                transcriptEchoesSystem(micText, sysText, { allowThreeWordVerbatim });
      const candidates = buildMergedCandidates({
        segments: systemSegments,
        timestamp: seg.timestamp,
        endTimestamp: seg.endTimestamp ?? null,
        windowMs: ECHO_DUPLICATE_WINDOW_S,
        mergeLimit: ECHO_DUPLICATE_MERGE_LIMIT,
      });
      return candidates.some((candidateText) => matcher(seg.text, candidateText));
    };

    const kept = [];
    const removed = [];
    for (const seg of segments) {
      (checkEcho(seg, Boolean(seg.recentTextEcho)) ? removed : kept).push(seg);
    }

    // If this session already had confirmed speaker-bleed echo duplicates, also
    // strip neighboring 3-word verbatim echo tails (e.g. "discovering divine secrets").
    if (removed.length > 0) {
      const finalKept = [];
      for (const seg of kept) {
        if (seg.source === "mic" && seg.systemSpeaking && checkEcho(seg, true)) {
          removed.push(seg);
        } else {
          finalKept.push(seg);
        }
      }
      return { kept: finalKept, removed };
    }
    return { kept, removed };
  }

  // Expects echo duplicates already removed with splitMicEchoDuplicates, so
  // the caller can report them to the renderer.
  mergeWithTranscript(
    transcriptSegments,
    diarizationSegments,
    { diarizedSource = "system", speakerIndexBase = 0 } = {}
  ) {
    if (!transcriptSegments || transcriptSegments.length === 0) return [];
    if (!diarizationSegments || diarizationSegments.length === 0) {
      return transcriptSegments.map((seg) => ({ ...seg }));
    }

    // Renumber clusters (speaker_00 → speaker_0), offset past a resumed note's ids.
    const speakerSet = new Set(diarizationSegments.map((d) => d.speaker));
    const speakerMap = buildSpeakerRenumber(speakerSet, speakerIndexBase);

    // Mic-mode softening: a single cluster on a mic-only session is the user
    // talking alone (e.g. a call where the remote never spoke audibly), so it
    // stays "you" instead of becoming a stranger's speaker_0.
    const micSingleCluster = diarizedSource === "mic" && speakerSet.size === 1;

    const nextTimestampAt = (startIndex, source) => {
      for (let i = startIndex + 1; i < transcriptSegments.length; i += 1) {
        const candidate = transcriptSegments[i];
        if (candidate.source === source && candidate.timestamp != null) {
          return candidate.timestamp;
        }
      }
      return null;
    };

    return transcriptSegments.flatMap((seg, index) => {
      const enriched = { ...seg };

      if (seg.source === "mic" && (diarizedSource !== "mic" || micSingleCluster)) {
        applyConfirmedSpeaker(enriched, {
          speaker: "you",
          speakerIsPlaceholder: false,
        });
        return [enriched];
      }

      if (seg.source === diarizedSource && seg.timestamp != null) {
        const segStart = seg.timestamp;
        const nextStart = nextTimestampAt(index, diarizedSource);
        // Completion times and audio-range starts aren't speech onsets; retain
        // their original matching window until speech-aligned bounds are available.
        let segEnd = nextStart ?? segStart + 2.5;
        // A row that carries its own speech range is matched on exactly that audio.
        const hasOwnRange = seg.endTimestamp != null && seg.endTimestamp > segStart;
        if (hasOwnRange) {
          segEnd = seg.endTimestamp;
        } else if (seg.timestampIsSpeechStart !== false) {
          const spokenEnd = segStart + spokenSeconds(seg.text);
          // Exclude the pause after an onset-timed row from speaker matching.
          segEnd =
            nextStart != null && nextStart > segStart ? Math.min(nextStart, spokenEnd) : spokenEnd;
        }
        // Only a measured range says where in the audio each sentence was spoken.
        const splitParts =
          hasOwnRange &&
          splitMultiSpeakerTurn(enriched, diarizationSegments, {
            segStart,
            segEnd,
            speakerMap,
            maxNearestDistance: MAX_NEAREST_SPEAKER_DISTANCE_SECONDS,
          });
        if (splitParts) {
          return splitParts;
        }
        // Skip segments that ended at or before diarization audio started (e.g.
        // pre-toggle speech) so they don't snap to the first diarized cluster.
        const bestSpeaker =
          segEnd > 0
            ? pickSpeakerForWindow(
                segStart,
                segEnd,
                diarizationSegments,
                MAX_NEAREST_SPEAKER_DISTANCE_SECONDS
              ).speaker
            : null;

        if (bestSpeaker) {
          applyConfirmedSpeaker(enriched, {
            speaker: speakerMap.get(bestSpeaker) || bestSpeaker,
            speakerIsPlaceholder: false,
          });
        } else if (!isSpeakerLocked(enriched)) {
          // Pre-diarization or beyond the nearest-speaker cap: explicitly null out
          // stale live speaker fields so the renderer clears them instead of keeping them.
          enriched.speaker = null;
          enriched.speakerName = null;
          enriched.speakerStatus = null;
          enriched.speakerIsPlaceholder = false;
          enriched.suggestedName = null;
          enriched.suggestedProfileId = null;
        }
      }

      return [enriched];
    });
  }

  async convertRawPcmToWav(rawPcmPath, inputSampleRate) {
    const stat = await fsPromises.stat(rawPcmPath);
    if (stat.size === 0) {
      throw new Error("Raw PCM file is empty");
    }

    const tempDir = getSafeTempDir();
    // Random suffix: concurrent conversions (meeting + upload) must never collide.
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const inputWavPath = path.join(tempDir, `ow-diarize-${runId}-input.wav`);
    const wavPath = path.join(tempDir, `ow-diarize-${runId}.wav`);

    const header = this._createWavHeader(stat.size, inputSampleRate, 1);
    try {
      await pipeline(
        fs.createReadStream(rawPcmPath),
        async function* (pcm) {
          yield header;
          yield* pcm;
        },
        fs.createWriteStream(inputWavPath, { mode: 0o600 })
      );
      await convertToWav(inputWavPath, wavPath, { sampleRate: 16000, channels: 1 });
    } catch (error) {
      await fsPromises.unlink(wavPath).catch(() => {});
      throw error;
    } finally {
      await fsPromises.unlink(inputWavPath).catch(() => {});
    }

    debugLogger.debug("Raw PCM converted to WAV for diarization", {
      wavPath,
      rawPcmBytes: stat.size,
    });

    return wavPath;
  }

  _createWavHeader(dataSize, sampleRate, channels) {
    const bytesPerSample = 2;
    const blockAlign = channels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const header = Buffer.alloc(44);

    header.write("RIFF", 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bytesPerSample * 8, 34);
    header.write("data", 36);
    header.writeUInt32LE(dataSize, 40);

    return header;
  }

  async deleteModels() {
    const modelsDir = this.getModelsDir();
    const segDir = path.join(modelsDir, SEGMENTATION_DIR);
    const embPath = path.join(modelsDir, EMBEDDING_ONNX);
    const vadPath = this.getVadModelPath();

    if (fs.existsSync(segDir)) {
      await fsPromises.rm(segDir, { recursive: true, force: true });
    }
    if (fs.existsSync(embPath)) {
      await fsPromises.unlink(embPath);
    }
    await fsPromises.unlink(path.join(modelsDir, LEGACY_EMBEDDING_ONNX)).catch(() => {});
    if (fs.existsSync(vadPath)) {
      await fsPromises.unlink(vadPath);
    }

    debugLogger.info("Diarization models deleted", { modelsDir });
    return { success: true };
  }

  async shutdown() {
    const procs = [...this._processes];
    this._processes.clear();
    await Promise.all(procs.map((p) => gracefulStopProcess(p)));
  }
}

module.exports = DiarizationManager;
