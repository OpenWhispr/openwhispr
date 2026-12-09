const fs = require("fs");
const debugLogger = require("./debugLogger");
const onnxWorkerClient = require("./onnxWorkerClient");
const speakerEmbeddings = require("./speakerEmbeddings");
const {
  SAMPLE_RATE,
  WINDOW_SAMPLES,
  FRAME_STEP_S,
  FRAME_OFFSET_S,
  POWERSET_MEMBERS,
  decodePowersetWindow,
  extractCleanSpeakerAudio,
  clusterEmbeddingsAHC,
} = require("./pyannoteSegmentation");
const { DEFAULT_CLUSTER_THRESHOLD } = require("./diarizationPolicy");

const STEP_SECONDS = 5.0;
const STEP_SAMPLES = Math.round(SAMPLE_RATE * STEP_SECONDS);
const GPU_SEGMENTATION_BATCH_SIZE = 6;
const CPU_SEGMENTATION_BATCH_SIZE = 1;
const EMBEDDING_BATCH_SIZE = 32;
const MIN_CLEAN_SECONDS = 0.75;
const MIN_CLEAN_SAMPLES = Math.round(SAMPLE_RATE * MIN_CLEAN_SECONDS);
const MIN_DURATION_ON = 0.2;
const MIN_DURATION_OFF = 0.5;
const BYTES_PER_SAMPLE = 2;
const WAV_HEADER_SCAN_BYTES = 64 * 1024;

function parseWavDataInfo(fd) {
  const stat = fs.fstatSync(fd);
  const scanLen = Math.min(stat.size, WAV_HEADER_SCAN_BYTES);
  const headerBuf = Buffer.alloc(scanLen);
  fs.readSync(fd, headerBuf, 0, scanLen, 0);

  let offset = 12;
  let sampleRate = SAMPLE_RATE;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = 44;
  let dataBytes = Math.max(0, stat.size - 44);

  while (offset + 8 <= headerBuf.length) {
    const chunkId = headerBuf.toString("ascii", offset, offset + 4);
    const chunkSize = headerBuf.readUInt32LE(offset + 4);
    if (chunkId === "fmt " && offset + 24 <= headerBuf.length) {
      channels = headerBuf.readUInt16LE(offset + 10);
      sampleRate = headerBuf.readUInt32LE(offset + 12);
      bitsPerSample = headerBuf.readUInt16LE(offset + 22);
    } else if (chunkId === "data") {
      dataOffset = offset + 8;
      dataBytes = Math.min(chunkSize, Math.max(0, stat.size - dataOffset));
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  const bytesPerFrame = Math.max(1, channels * (bitsPerSample / 8));
  const totalSamples = Math.floor(dataBytes / bytesPerFrame);
  return { sampleRate, channels, bitsPerSample, dataOffset, dataBytes, totalSamples };
}

function readWavWindowFloat32(fd, wavInfo, startSample, numSamples) {
  const out = new Float32Array(numSamples);
  const available = Math.max(0, Math.min(numSamples, wavInfo.totalSamples - startSample));
  if (available <= 0) return { samples: out, validSamples: 0 };

  const bytesToRead = available * BYTES_PER_SAMPLE;
  const buf = Buffer.alloc(bytesToRead);
  const bytesRead = fs.readSync(
    fd,
    buf,
    0,
    bytesToRead,
    wavInfo.dataOffset + startSample * BYTES_PER_SAMPLE
  );
  const samplesRead = Math.floor(bytesRead / BYTES_PER_SAMPLE);
  for (let i = 0; i < samplesRead; i += 1) {
    out[i] = buf.readInt16LE(i * BYTES_PER_SAMPLE) / 32768;
  }
  return { samples: out, validSamples: samplesRead };
}

/**
 * Stitch overlapping 10 s decoded windows onto a unified global frame timeline
 * using majority voting across overlapping frames, then smooth short pauses
 * (< minDurationOff) and drop micro-turns (< minDurationOn).
 */
function stitchGlobalSpeakerTimeline(
  windowRecords,
  totalDurationSec,
  numClusters,
  { minDurationOn = MIN_DURATION_ON, minDurationOff = MIN_DURATION_OFF } = {}
) {
  if (numClusters <= 0 || totalDurationSec <= 0 || !windowRecords.length) return [];

  const totalFrames = Math.max(1, Math.ceil(totalDurationSec / FRAME_STEP_S));
  const votes = new Float32Array(totalFrames * numClusters);

  for (const rec of windowRecords) {
    const { windowStartSec, classes, numFrames, localToCluster } = rec;
    for (let f = 0; f < numFrames; f += 1) {
      const members = POWERSET_MEMBERS[classes[f]];
      if (!members || members.length === 0) continue;
      const frameCenterSec = windowStartSec + FRAME_OFFSET_S + f * FRAME_STEP_S;
      const gFrame = Math.floor(frameCenterSec / FRAME_STEP_S);
      if (gFrame < 0 || gFrame >= totalFrames) continue;

      // Center of window carries slightly higher weight than edges (Hanning-like triangle).
      const rel = numFrames > 1 ? f / (numFrames - 1) : 0.5;
      const weight = 0.5 + (1 - Math.abs(2 * rel - 1)) * 0.5;
      const gBase = gFrame * numClusters;
      for (let m = 0; m < members.length; m += 1) {
        const clusterIdx = localToCluster.get(members[m]);
        if (clusterIdx == null || clusterIdx < 0 || clusterIdx >= numClusters) continue;
        votes[gBase + clusterIdx] += weight;
      }
    }
  }

  // Argmax per global frame (silence if no votes).
  const frameLabels = new Int32Array(totalFrames).fill(-1);
  for (let g = 0; g < totalFrames; g += 1) {
    const gBase = g * numClusters;
    let bestCluster = -1;
    let bestVote = 0;
    for (let c = 0; c < numClusters; c += 1) {
      const v = votes[gBase + c];
      if (v > bestVote) {
        bestVote = v;
        bestCluster = c;
      }
    }
    frameLabels[g] = bestCluster;
  }

  // Smooth short silent gaps (< minDurationOff) between identical speakers.
  const maxGapFrames = Math.round(minDurationOff / FRAME_STEP_S);
  let i = 0;
  while (i < totalFrames) {
    if (frameLabels[i] >= 0) {
      i += 1;
      continue;
    }
    const gapStart = i;
    while (i < totalFrames && frameLabels[i] < 0) i += 1;
    const gapLen = i - gapStart;
    if (
      gapStart > 0 &&
      i < totalFrames &&
      gapLen <= maxGapFrames &&
      frameLabels[gapStart - 1] === frameLabels[i]
    ) {
      const spk = frameLabels[gapStart - 1];
      for (let k = gapStart; k < i; k += 1) frameLabels[k] = spk;
    }
  }

  // Build segments and drop micro-turns shorter than minDurationOn.
  const minOnFrames = Math.max(1, Math.round(minDurationOn / FRAME_STEP_S));
  const rawSegments = [];
  let t = 0;
  while (t < totalFrames) {
    const c = frameLabels[t];
    if (c < 0) {
      t += 1;
      continue;
    }
    const startFrame = t;
    while (t < totalFrames && frameLabels[t] === c) t += 1;
    if (t - startFrame < minOnFrames) continue;
    rawSegments.push({
      start: Math.max(0, startFrame * FRAME_STEP_S),
      end: Math.min(totalDurationSec, t * FRAME_STEP_S),
      speaker: `speaker_${String(c).padStart(2, "0")}`,
      clusterIdx: c,
    });
  }

  // Merge adjacent segments of the same speaker separated by <= minDurationOff.
  const merged = [];
  for (const seg of rawSegments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speaker === seg.speaker && seg.start - prev.end <= minDurationOff) {
      prev.end = seg.end;
    } else {
      merged.push({ start: seg.start, end: seg.end, speaker: seg.speaker });
    }
  }

  return merged;
}

function isAvailable() {
  try {
    return Boolean(speakerEmbeddings.isAvailable());
  } catch {
    return false;
  }
}

async function diarizeWavWithOnnx(
  wavPath,
  {
    threshold = DEFAULT_CLUSTER_THRESHOLD,
    segModelPath,
    signal = null,
    onProgress = null,
    workerClient = onnxWorkerClient,
    speakerEmb = speakerEmbeddings,
  } = {}
) {
  if (signal?.aborted) return { segments: [], centroids: new Map(), provider: "cpu" };
  if (!segModelPath || !fs.existsSync(segModelPath)) {
    throw new Error(`Pyannote segmentation model not found at ${segModelPath}`);
  }
  if (!wavPath || !fs.existsSync(wavPath)) {
    throw new Error(`Diarization WAV not found at ${wavPath}`);
  }

  const fd = fs.openSync(wavPath, "r");
  try {
    const wavInfo = parseWavDataInfo(fd);
    if (
      wavInfo.channels !== 1 ||
      wavInfo.sampleRate !== SAMPLE_RATE ||
      wavInfo.bitsPerSample !== 16
    ) {
      throw new Error(
        `Unsupported WAV format for ONNX diarizer (${wavInfo.sampleRate}Hz ${wavInfo.channels}ch ${wavInfo.bitsPerSample}bit)`
      );
    }
    if (wavInfo.totalSamples === 0) {
      return { segments: [], centroids: new Map(), provider: "cpu" };
    }

    const totalDurationSec = wavInfo.totalSamples / SAMPLE_RATE;
    const windowStarts = [];
    for (let s = 0; s < wavInfo.totalSamples; s += STEP_SAMPLES) {
      windowStarts.push(s);
      if (s + WINDOW_SAMPLES >= wavInfo.totalSamples) break;
    }

    onProgress?.({ stage: "segmenting", percent: 0 });
    const loadResult = await workerClient.request(
      "segmentation.load",
      { modelPath: segModelPath },
      undefined,
      { timeoutMs: 120_000 }
    );
    const provider = loadResult?.provider || workerClient.getActiveProvider?.() || "cpu";
    const batchSize =
      provider !== "cpu" ? GPU_SEGMENTATION_BATCH_SIZE : CPU_SEGMENTATION_BATCH_SIZE;

    const windowRecords = [];
    const snippets = []; // { windowRecordIdx, localSpeaker, samples, cleanSeconds }

    // Stage 1: Batched Pyannote segmentation (0% -> 45%)
    for (let wIdx = 0; wIdx < windowStarts.length; wIdx += batchSize) {
      if (signal?.aborted) return { segments: [], centroids: new Map(), provider };

      const batchStarts = windowStarts.slice(wIdx, wIdx + batchSize);
      const windows = batchStarts.map((startSample) =>
        readWavWindowFloat32(fd, wavInfo, startSample, WINDOW_SAMPLES)
      );
      let batchLogits;
      let numFrames;
      if (batchStarts.length === 1) {
        const { samples } = windows[0];
        const samplesBuffer = samples.buffer.slice(
          samples.byteOffset,
          samples.byteOffset + samples.byteLength
        );
        const res = await workerClient.request("segmentation.run", { samplesBuffer }, undefined, {
          timeoutMs: 120_000,
        });
        numFrames = res.numFrames || res.dims?.[1] || 0;
        batchLogits = [new Float32Array(res.logitsBuffer)];
      } else {
        const packed = new Float32Array(batchStarts.length * WINDOW_SAMPLES);
        for (let b = 0; b < batchStarts.length; b += 1) {
          packed.set(windows[b].samples, b * WINDOW_SAMPLES);
        }
        const res = await workerClient.request(
          "segmentation.runBatch",
          {
            batchBuffer: packed.buffer,
            batchSize: batchStarts.length,
            numSamples: WINDOW_SAMPLES,
          },
          undefined,
          { timeoutMs: 180_000 }
        );
        numFrames = res.numFrames || res.dims?.[1] || 0;
        const flat = new Float32Array(res.logitsBuffer);
        const numClasses = res.numClasses || res.dims?.[2] || 7;
        const stride = numFrames * numClasses;
        batchLogits = batchStarts.map((_, b) => flat.subarray(b * stride, (b + 1) * stride));
      }

      for (let b = 0; b < batchStarts.length; b += 1) {
        const decoded = decodePowersetWindow(batchLogits[b], numFrames);
        const { samples, validSamples } = windows[b];
        const cleanSpeakers = extractCleanSpeakerAudio(samples.subarray(0, validSamples), decoded, {
          minCleanSeconds: MIN_CLEAN_SECONDS,
        });

        const recIdx = windowRecords.length;
        windowRecords.push({
          windowStartSec: batchStarts[b] / SAMPLE_RATE,
          classes: decoded.classes,
          numFrames: decoded.numFrames,
          localToCluster: new Map(),
        });

        for (const [localSpeaker, info] of cleanSpeakers.entries()) {
          snippets.push({
            windowRecordIdx: recIdx,
            localSpeaker,
            samples: info.samples,
            cleanSeconds: info.cleanSeconds,
          });
        }
      }

      const segProgress = Math.min(
        45,
        Math.round(((wIdx + batchStarts.length) / windowStarts.length) * 45)
      );
      onProgress?.({ stage: "segmenting", percent: segProgress });
    }

    if (snippets.length === 0) {
      onProgress?.({ stage: "clustering", percent: 100 });
      return { segments: [], centroids: new Map(), provider };
    }

    // Stage 2: Batched overlap-excluded CAM++ extraction (45% -> 85%)
    const validSnippets = [];
    const embeddings = [];
    for (let i = 0; i < snippets.length; i += EMBEDDING_BATCH_SIZE) {
      if (signal?.aborted) return { segments: [], centroids: new Map(), provider };
      const batch = snippets.slice(i, i + EMBEDDING_BATCH_SIZE);
      const batchEmbeddings = await speakerEmb.extractEmbeddingsBatch(
        batch.map((item) => item.samples),
        { minSamples: MIN_CLEAN_SAMPLES, timeoutMs: 120_000 }
      );
      for (let j = 0; j < batch.length; j += 1) {
        const emb = batchEmbeddings?.[j];
        if (emb) {
          validSnippets.push(batch[j]);
          embeddings.push(emb);
        }
        // Release raw audio immediately to keep peak RSS small on long meetings.
        batch[j].samples = null;
      }
      const embProgress =
        45 + Math.min(40, Math.round(((i + batch.length) / snippets.length) * 40));
      onProgress?.({ stage: "embedding", percent: embProgress });
    }

    if (embeddings.length === 0) {
      onProgress?.({ stage: "clustering", percent: 100 });
      return { segments: [], centroids: new Map(), provider };
    }

    // Stage 3: Global AHC clustering & timeline stitching (85% -> 100%)
    onProgress?.({ stage: "clustering", percent: 88 });
    const clusterLabels = clusterEmbeddingsAHC(embeddings, { threshold });
    let numClusters = 0;
    const clusterEmbeddings = new Map();

    for (let i = 0; i < validSnippets.length; i += 1) {
      const cIdx = clusterLabels[i];
      if (cIdx + 1 > numClusters) numClusters = cIdx + 1;
      const { windowRecordIdx, localSpeaker } = validSnippets[i];
      windowRecords[windowRecordIdx].localToCluster.set(localSpeaker, cIdx);

      const speakerId = `speaker_${String(cIdx).padStart(2, "0")}`;
      if (!clusterEmbeddings.has(speakerId)) clusterEmbeddings.set(speakerId, []);
      clusterEmbeddings.get(speakerId).push(embeddings[i]);
    }

    // Track cluster pairs that Pyannote repeatedly observed as distinct clean
    // voices in the same 10 s windows (cannot-link acoustic evidence).
    const cooccurrenceCounts = new Map();
    const snippetsByWindow = new Map();
    for (let i = 0; i < validSnippets.length; i += 1) {
      const snip = validSnippets[i];
      if (snip.cleanSeconds < 1.0) continue;
      const cIdx = clusterLabels[i];
      if (!snippetsByWindow.has(snip.windowRecordIdx)) {
        snippetsByWindow.set(snip.windowRecordIdx, new Set());
      }
      snippetsByWindow.get(snip.windowRecordIdx).add(cIdx);
    }
    for (const clusterSet of snippetsByWindow.values()) {
      if (clusterSet.size < 2) continue;
      const ids = [...clusterSet].sort((a, b) => a - b);
      for (let i = 0; i < ids.length; i += 1) {
        for (let j = i + 1; j < ids.length; j += 1) {
          const spkA = `speaker_${String(ids[i]).padStart(2, "0")}`;
          const spkB = `speaker_${String(ids[j]).padStart(2, "0")}`;
          const key = `${spkA}|${spkB}`;
          cooccurrenceCounts.set(key, (cooccurrenceCounts.get(key) || 0) + 1);
        }
      }
    }
    const cannotLinkPairs = new Set();
    for (const [key, count] of cooccurrenceCounts.entries()) {
      if (count >= 2) cannotLinkPairs.add(key);
    }

    const segments = stitchGlobalSpeakerTimeline(windowRecords, totalDurationSec, numClusters);
    const centroids = new Map();
    for (const [speakerId, embs] of clusterEmbeddings.entries()) {
      centroids.set(speakerId, speakerEmb.computeCentroid(embs));
    }

    onProgress?.({ stage: "clustering", percent: 100 });
    debugLogger.info("ONNX offline diarization complete", {
      provider,
      durationSeconds: Number(totalDurationSec.toFixed(1)),
      windows: windowStarts.length,
      snippets: embeddings.length,
      clusters: numClusters,
      cannotLinkPairs: cannotLinkPairs.size,
      segmentCount: segments.length,
    });

    return { segments, centroids, cannotLinkPairs, provider };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  isAvailable,
  diarizeWavWithOnnx,
  parseWavDataInfo,
  stitchGlobalSpeakerTimeline,
};
