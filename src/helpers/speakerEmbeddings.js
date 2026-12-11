const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const { getModelsDirForService } = require("./modelDirUtils");
const onnxWorkerClient = require("./onnxWorkerClient");
const {
  EMBEDDING_DIM,
  EMBEDDING_MODEL_FILE: MODEL_FILE,
} = require("../constants/speakerDetection.json");

const SAMPLE_RATE = 16000;
const MIN_SEGMENT_SECONDS = 1.5;
const MIN_SEGMENT_SAMPLES = SAMPLE_RATE * MIN_SEGMENT_SECONDS;
const MAX_EMBEDDING_SECONDS = 8;
const MAX_EMBEDDING_SAMPLES = SAMPLE_RATE * MAX_EMBEDDING_SECONDS;
const BYTES_PER_SAMPLE = 2;
// Same as the meeting path's per-speaker centroids.
const CENTROID_SEGMENTS_PER_CLUSTER = 3;
// Enough for the RIFF, fmt and metadata chunks ffmpeg writes before "data".
const WAV_HEADER_READ_BYTES = 64 * 1024;
// Live meetings extract during remote speech, so this normally fires once a meeting and its
// post-meeting diarization are done (a longer silence mid-meeting costs one reload). The
// unload lets the idle ONNX worker exit.
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

class SpeakerEmbeddings {
  constructor() {
    this.loadPromise = null;
    this.loadedGeneration = null;
    this.operationQueue = Promise.resolve();
    this.idleTimer = null;
  }

  getModelPath() {
    if (process.resourcesPath) {
      const bundledPath = path.join(process.resourcesPath, "bin", "diarization-models", MODEL_FILE);
      if (fs.existsSync(bundledPath)) {
        return bundledPath;
      }
    }

    return path.join(getModelsDirForService("diarization"), MODEL_FILE);
  }

  isAvailable() {
    return fs.existsSync(this.getModelPath());
  }

  _ensureLoaded() {
    if (this.loadPromise && this.loadedGeneration === onnxWorkerClient.generation) {
      return this.loadPromise;
    }
    if (!this.isAvailable()) {
      return Promise.reject(
        new Error(`Speaker embedding model not found at ${this.getModelPath()}`)
      );
    }
    const modelPath = this.getModelPath();
    debugLogger.debug("speaker-embeddings loading model", { modelPath });
    this.loadedGeneration = onnxWorkerClient.generation;
    this.loadPromise = onnxWorkerClient
      .request("speaker.load", { modelPath })
      .then(() => debugLogger.debug("speaker-embeddings model loaded"))
      .catch((err) => {
        this.loadPromise = null;
        throw err;
      });
    return this.loadPromise;
  }

  _enqueue(operation) {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.catch(() => {});
    return result;
  }

  _clearIdleTimer() {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  _armIdleTimer() {
    this._clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.unload().catch((err) =>
        debugLogger.warn("speaker-embeddings idle unload failed", { error: err?.message })
      );
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref();
  }

  _extractEmbeddingFromSamples(samples) {
    // A timer armed by an earlier extract must not queue an unload behind this one.
    this._clearIdleTimer();
    return this._enqueue(async () => {
      try {
        await this._ensureLoaded();

        const samplesBuffer = samples.buffer.slice(
          samples.byteOffset,
          samples.byteOffset + samples.byteLength
        );

        // No transfer-list: MessagePortMain can't transfer ArrayBuffers, so the samples are cloned.
        const { embeddingBuffer } = await onnxWorkerClient.request("speaker.extract", {
          samplesBuffer,
        });

        if (!embeddingBuffer) return null;
        return new Float32Array(embeddingBuffer);
      } finally {
        this._armIdleTimer();
      }
    });
  }

  unload() {
    return this._enqueue(async () => {
      try {
        await onnxWorkerClient.request("speaker.unload", {});
      } finally {
        this.loadPromise = null;
        this.loadedGeneration = null;
        await onnxWorkerClient.releaseIfIdle();
      }
    });
  }

  async extractEmbeddingFromSamples(samples, { minSamples = MIN_SEGMENT_SAMPLES } = {}) {
    if (!samples || samples.length < minSamples) return null;
    const capped =
      samples.length > MAX_EMBEDDING_SAMPLES
        ? samples.subarray(samples.length - MAX_EMBEDDING_SAMPLES)
        : samples;
    return this._extractEmbeddingFromSamples(capped);
  }

  extractEmbeddingsBatch(
    sampleArrays,
    { minSamples = Math.round(SAMPLE_RATE * 0.5), timeoutMs = 120_000 } = {}
  ) {
    if (!Array.isArray(sampleArrays) || sampleArrays.length === 0) {
      return Promise.resolve([]);
    }
    this._clearIdleTimer();
    return this._enqueue(async () => {
      try {
        await this._ensureLoaded();
        const validIndices = [];
        const samplesBuffers = [];
        for (let i = 0; i < sampleArrays.length; i += 1) {
          const raw = sampleArrays[i];
          if (!raw || raw.length < minSamples) continue;
          const capped =
            raw.length > MAX_EMBEDDING_SAMPLES
              ? raw.subarray(raw.length - MAX_EMBEDDING_SAMPLES)
              : raw;
          validIndices.push(i);
          samplesBuffers.push(
            capped.buffer.slice(capped.byteOffset, capped.byteOffset + capped.byteLength)
          );
        }
        const results = new Array(sampleArrays.length).fill(null);
        if (samplesBuffers.length === 0) return results;

        const { embeddingBuffers } = await onnxWorkerClient.request(
          "speaker.extractBatch",
          { samplesBuffers },
          undefined,
          { timeoutMs }
        );
        for (let i = 0; i < validIndices.length; i += 1) {
          const buf = embeddingBuffers?.[i];
          results[validIndices[i]] = buf ? new Float32Array(buf) : null;
        }
        return results;
      } finally {
        this._armIdleTimer();
      }
    });
  }

  // Subtracts intervals overlapped by any other speaker so cluster centroids are
  // extracted from clean solo speech whenever possible.
  _subtractOtherSpeakerOverlaps(segment, allSegments) {
    let intervals = [{ start: segment.start, end: segment.end }];
    for (const other of allSegments) {
      if (other.speaker === segment.speaker) continue;
      if (other.end <= segment.start || other.start >= segment.end) continue;
      const next = [];
      for (const cur of intervals) {
        if (other.end <= cur.start || other.start >= cur.end) {
          next.push(cur);
          continue;
        }
        if (other.start > cur.start) next.push({ start: cur.start, end: other.start });
        if (other.end < cur.end) next.push({ start: other.end, end: cur.end });
      }
      intervals = next;
      if (intervals.length === 0) break;
    }
    return intervals.filter((iv) => iv.end - iv.start >= MIN_SEGMENT_SECONDS);
  }

  // One voice per diarized cluster, from its longest segments. Reads only the
  // audio each embedding uses: an upload's WAV runs about 115 MB an hour. A
  // cluster whose extraction fails goes without a voice; the others keep theirs.
  async extractClusterCentroids(wavPath, segments, { signal = null } = {}) {
    const soloBySpeaker = new Map();
    const rawBySpeaker = new Map();
    for (const segment of segments) {
      if (segment.end - segment.start < MIN_SEGMENT_SECONDS) continue;
      if (!rawBySpeaker.has(segment.speaker)) rawBySpeaker.set(segment.speaker, []);
      rawBySpeaker.get(segment.speaker).push(segment);

      const soloSpans = this._subtractOtherSpeakerOverlaps(segment, segments);
      if (soloSpans.length > 0) {
        if (!soloBySpeaker.has(segment.speaker)) soloBySpeaker.set(segment.speaker, []);
        for (const span of soloSpans) {
          soloBySpeaker.get(segment.speaker).push({ ...segment, start: span.start, end: span.end });
        }
      }
    }

    const bySpeaker = new Map();
    for (const [speaker, rawSegments] of rawBySpeaker) {
      const soloSegments = soloBySpeaker.get(speaker);
      bySpeaker.set(speaker, soloSegments?.length ? soloSegments : rawSegments);
    }

    const centroids = new Map();
    const fd = fs.openSync(wavPath, "r");
    try {
      const header = this._parseWavHeader(this._readBytes(fd, 0, WAV_HEADER_READ_BYTES));
      for (const [speaker, speakerSegments] of bySpeaker) {
        if (signal?.aborted) break;
        const longest = speakerSegments
          .sort((a, b) => b.end - b.start - (a.end - a.start))
          .slice(0, CENTROID_SEGMENTS_PER_CLUSTER);
        try {
          const embeddings = [];
          for (const segment of longest) {
            const { byteOffset, numSamples } = this._embeddingWindow(
              header,
              segment.start,
              segment.end
            );
            const pcm = this._readBytes(fd, byteOffset, numSamples * BYTES_PER_SAMPLE);
            const embedding = await this._extractEmbeddingFromSamples(
              this._decodePcm16(pcm, 0, numSamples)
            );
            if (embedding) embeddings.push(embedding);
          }
          if (embeddings.length > 0) centroids.set(speaker, this.computeCentroid(embeddings));
        } catch (error) {
          debugLogger.warn("speaker-embeddings cluster voice unavailable", {
            speaker,
            error: error.message,
          });
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return centroids;
  }

  _readBytes(fd, position, length) {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, position);
    return buf.subarray(0, bytesRead);
  }

  // The last MAX_EMBEDDING_SECONDS of the segment, as a byte offset into the WAV.
  _embeddingWindow({ sampleRate, dataOffset }, startSec, endSec) {
    const cappedSeconds = Math.min(endSec - startSec, MAX_EMBEDDING_SECONDS);
    const startSample = Math.floor((endSec - cappedSeconds) * sampleRate);
    const numSamples = Math.floor(endSec * sampleRate) - startSample;
    return { byteOffset: dataOffset + startSample * BYTES_PER_SAMPLE, numSamples };
  }

  // Samples past the end of buf stay silent.
  _decodePcm16(buf, offset, numSamples) {
    const samples = new Float32Array(numSamples);
    for (let i = 0; i < numSamples; i++) {
      const bytePos = offset + i * BYTES_PER_SAMPLE;
      if (bytePos + 1 >= buf.length) break;
      samples[i] = buf.readInt16LE(bytePos) / 32768;
    }
    return samples;
  }

  _parseWavHeader(buf) {
    let offset = 12;
    let sampleRate = 16000;
    let dataOffset = 44;

    while (offset < buf.length - 8) {
      const chunkId = buf.toString("ascii", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);

      if (chunkId === "fmt ") {
        sampleRate = buf.readUInt32LE(offset + 12);
      } else if (chunkId === "data") {
        dataOffset = offset + 8;
        break;
      }

      offset += 8 + chunkSize + (chunkSize & 1);
    }

    return { sampleRate, dataOffset };
  }

  computeCentroid(embeddings) {
    if (embeddings.length === 0) return new Float32Array(EMBEDDING_DIM);

    const centroid = new Float32Array(EMBEDDING_DIM);
    for (const emb of embeddings) {
      for (let i = 0; i < EMBEDDING_DIM; i++) {
        centroid[i] += emb[i];
      }
    }
    for (let i = 0; i < EMBEDDING_DIM; i++) {
      centroid[i] /= embeddings.length;
    }
    return centroid;
  }

  cosineSimilarity(a, b) {
    // Vectors from different embedding models (e.g. a profile stored before a model
    // change) are not comparable; treat them as unrelated instead of reading past the end.
    if (a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
  }
}

const MIN_EMBEDDING_NORM = 1e-8;

function bufferToFloat32(buf) {
  if (!buf) return null;
  if (buf instanceof Float32Array) {
    return buf.length > 0 ? buf : null;
  }
  if (!ArrayBuffer.isView(buf) || buf.BYTES_PER_ELEMENT !== 1) return null;
  if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  }
  const aligned = new Uint8Array(buf.byteLength);
  aligned.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  return new Float32Array(aligned.buffer);
}

function normalizeEmbedding(vec) {
  if (!vec || typeof vec.length !== "number" || vec.length === 0) return null;
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const value = vec[i];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    sumSq += value * value;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= MIN_EMBEDDING_NORM) return null;
  const unit = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    unit[i] = vec[i] / norm;
  }
  return unit;
}

const instance = new SpeakerEmbeddings();
module.exports = instance;
module.exports.SpeakerEmbeddings = SpeakerEmbeddings;
module.exports.MAX_EMBEDDING_SECONDS = MAX_EMBEDDING_SECONDS;
module.exports.bufferToFloat32 = bufferToFloat32;
module.exports.normalizeEmbedding = normalizeEmbedding;
