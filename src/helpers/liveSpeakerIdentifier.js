const fs = require("fs");
const debugLogger = require("./debugLogger");
const speakerEmbeddings = require("./speakerEmbeddings");
const { MAX_EMBEDDING_SECONDS, bufferToFloat32 } = speakerEmbeddings;
const onnxWorkerClient = require("./onnxWorkerClient");
const {
  WINDOW_SAMPLES: PYANNOTE_WINDOW_SAMPLES,
  decodePowersetWindow,
  extractCleanSpeakerAudio,
  extractTurnsFromDecoded,
  assignLocalToGlobalSpeakers,
} = require("./pyannoteSegmentation");
const {
  createDownsample24kTo16kState,
  downsample24kTo16k,
  pcm16ToFloat32,
} = require("../utils/audioUtils");
const { MAX_SPEAKER_COUNT } = require("../constants/speakerDetection.json");
const { normalizeSpeakerIndexBase } = require("./speakerIndexBase");

function clampMaxSpeakers(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return MAX_SPEAKER_COUNT;
  return Math.max(1, Math.min(MAX_SPEAKER_COUNT, Math.floor(n)));
}

// onnxruntime-node ships no darwin/x64 prebuilt binding since 1.24, so the
// require throws on Intel Macs (#1500). A missing binding must degrade live
// speaker identification, never fail the meeting start that triggers it.
let ortLoadFailed = false;

function loadOnnxRuntime() {
  if (ortLoadFailed) return null;
  try {
    return require("onnxruntime-node");
  } catch (error) {
    ortLoadFailed = true;
    debugLogger.warn(
      "onnxruntime-node binding failed to load — live speaker identification disabled",
      { error: error.message, platform: process.platform, arch: process.arch }
    );
    return null;
  }
}

const SAMPLE_RATE = 16000;
const VAD_WINDOW_SIZE = 512;
const MIN_SEGMENT_SECONDS = 1.5;
const MIN_SEGMENT_SAMPLES = Math.round(SAMPLE_RATE * MIN_SEGMENT_SECONDS);
const LIVE_IDENTIFICATION_MIN_SECONDS = 1.6;
const LIVE_IDENTIFICATION_MIN_SAMPLES = Math.round(SAMPLE_RATE * LIVE_IDENTIFICATION_MIN_SECONDS);
const LIVE_IDENTIFICATION_WINDOW_SECONDS = 3.0;
const LIVE_IDENTIFICATION_WINDOW_SAMPLES = Math.round(
  SAMPLE_RATE * LIVE_IDENTIFICATION_WINDOW_SECONDS
);
const LIVE_IDENTIFICATION_INTERVAL_SECONDS = 1.0;
const LIVE_IDENTIFICATION_INTERVAL_SAMPLES = Math.round(
  SAMPLE_RATE * LIVE_IDENTIFICATION_INTERVAL_SECONDS
);
const LIVE_SPEAKER_CHANGE_CONFIRMATIONS = 2;
// A sliding window flips to the new voice once that voice fills a little over half of it, so
// the change sits about this share of a window before the first window that disagreed.
const SPEAKER_CHANGE_WINDOW_SHARE = 0.65;
const MAX_EMBEDDING_SAMPLES = SAMPLE_RATE * MAX_EMBEDDING_SECONDS;
const SPEECH_CHUNKS_MAX_SAMPLES = MAX_EMBEDDING_SAMPLES * 4;
const SPEECH_THRESHOLD = 0.25;
const SILENCE_THRESHOLD = 0.15;
const SILENCE_WINDOWS_TO_END = 12;
// Minimum cosine to treat a live segment as an existing speaker (a voice already
// heard in this meeting, or a stored profile). Calibrated for the zh-en "advanced"
// CAM++ with Kaldi fbank: on real meetings, 0.60 kept wrong profile matches near
// 2% while matching ~99% of segments to the right in-meeting voice. The old 0.65
// was tuned to the previous model, whose embeddings sat in such a narrow cone that
// most different speakers still cleared it.
const MATCH_THRESHOLD = 0.6;
// Stricter bar for ad-hoc calls without calendar attendee filtering (larger search pool).
const AD_HOC_PROFILE_MATCH_THRESHOLD = 0.68;
const AD_HOC_PROFILE_MATCH_MARGIN = 0.06;
// Merging two in-meeting voices has no runner-up margin to lean on, so it needs a
// stricter bar: at 0.70 fewer than 1% of voices had a different speaker that close.
const RECLUSTER_THRESHOLD = 0.7;
const MATCH_MARGIN = 0.03;
// A meeting that can have more than one remote speaker gates new voices: one
// that matches no confirmed speaker is held as a candidate until it has 3
// segments totalling 8 s, or one segment of 12 s. On real meetings a voice drifts below 0.60
// against its own earlier segments in 20% of segments, which splits one person
// into several; matching at 0.45 while gated drops that to 2%. Stored profiles
// keep MATCH_THRESHOLD.
const CANDIDATE_MIN_SEGMENTS = 3;
const CANDIDATE_MIN_SECONDS = 8;
const CANDIDATE_SOLO_SECONDS = 12;
const MAX_CANDIDATES = 8;
const AUTO_MATCH_THRESHOLD = 0.45;
const DEFAULT_CANDIDATE_RULE = Object.freeze({
  minSegments: CANDIDATE_MIN_SEGMENTS,
  minSeconds: CANDIDATE_MIN_SECONDS,
  soloSeconds: CANDIDATE_SOLO_SECONDS,
  matchThreshold: AUTO_MATCH_THRESHOLD,
});
// Diart-style streaming pyannote segmentation parameters. Running pyannote
// on a rolling 10 s ring buffer separates speakers even during continuous
// overlapping panels with 0 ms of silence.
const PYANNOTE_GPU_STEP_SECONDS = 1.5;
const PYANNOTE_CPU_STEP_SECONDS = 2.0;
const PYANNOTE_GPU_STEP_SAMPLES = Math.round(SAMPLE_RATE * PYANNOTE_GPU_STEP_SECONDS);
const PYANNOTE_CPU_STEP_SAMPLES = Math.round(SAMPLE_RATE * PYANNOTE_CPU_STEP_SECONDS);
const PYANNOTE_RIGHT_CONTEXT_SECONDS = 0.5;
const PYANNOTE_MIN_CLEAN_SECONDS = 0.75;
const PYANNOTE_MIN_CLEAN_SAMPLES = Math.round(SAMPLE_RATE * PYANNOTE_MIN_CLEAN_SECONDS);
const PYANNOTE_CENTROID_MIN_CLEAN_SECONDS = 1.5;
const PYANNOTE_CENTROID_MIN_SIMILARITY = 0.68;
const PYANNOTE_AUTO_MATCH_THRESHOLD = 0.58;
const PYANNOTE_CANDIDATE_MATCH_THRESHOLD = 0.52;
const PYANNOTE_CANDIDATE_RULE = Object.freeze({
  minSegments: 2,
  minSeconds: 3.0,
  soloSeconds: 4.5,
  matchThreshold: PYANNOTE_AUTO_MATCH_THRESHOLD,
});
const SILENCE_BOUNDARY_WINDOWS = 14; // ~448 ms pause triggers a clean local ASR boundary
const SEGMENTATION_IDLE_UNLOAD_MS = 5 * 60 * 1000;
const LIVE_WINDOW_PADDING_SECONDS = 0.75;
// The 24 kHz -> 16 kHz resampler restarts on every buffer and only divides
// evenly on whole groups of 3 input samples (6 bytes). Capture buffers come in
// arbitrary sizes (PipeWire quantum, coalesced pipe reads, renderer loopback
// frames, recovery silence), so a partial group is carried into the next
// buffer; dropping it pulls the identifier clock behind real time.
const RESAMPLE_GROUP_BYTES = 6;
const DEFAULT_VAD_STATE_SHAPE = [2, 1, 64];
// The VAD graph is tiny (~64 ops per 512-sample window at ~31 Hz); ORT's
// default thread pool spins one worker per core for no throughput gain.
const VAD_SESSION_OPTIONS = {
  intraOpNumThreads: 1,
  interOpNumThreads: 1,
  executionMode: "sequential",
};

function appendFloat32(existing, next) {
  if (!existing.length) return next;
  if (!next.length) return existing;

  const merged = new Float32Array(existing.length + next.length);
  merged.set(existing, 0);
  merged.set(next, existing.length);
  return merged;
}

function totalSampleCount(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  return total;
}

function concatFloat32Arrays(chunks) {
  if (chunks.length === 0) return new Float32Array(0);
  if (chunks.length === 1) return chunks[0];

  const merged = new Float32Array(totalSampleCount(chunks));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }

  return merged;
}

function trimChunksToMaxSamples(chunks, maxSamples) {
  let total = totalSampleCount(chunks);
  while (total > maxSamples && chunks.length > 0) {
    total -= chunks[0].length;
    chunks.shift();
  }
}

function selectBestEmbeddingWindow(samples) {
  if (samples.length <= MAX_EMBEDDING_SAMPLES) return samples;

  const stride = SAMPLE_RATE;
  let bestStart = 0;
  let bestEnergy = -Infinity;

  for (let start = 0; start + MAX_EMBEDDING_SAMPLES <= samples.length; start += stride) {
    let energy = 0;
    for (let i = start; i < start + MAX_EMBEDDING_SAMPLES; i++) {
      energy += Math.abs(samples[i]);
    }
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestStart = start;
    }
  }

  return samples.subarray(bestStart, bestStart + MAX_EMBEDDING_SAMPLES);
}

function cloneFloat32Array(value) {
  return new Float32Array(value);
}

function l2NormalizeEmbedding(value) {
  const out = new Float32Array(value.length);
  let sumSq = 0;
  for (let i = 0; i < value.length; i += 1) {
    sumSq += value[i] * value[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0 && Number.isFinite(norm)) {
    for (let i = 0; i < value.length; i += 1) {
      out[i] = value[i] / norm;
    }
    return out;
  }
  out.set(value);
  return out;
}

function addToRunningMean(mean, count, embedding) {
  const normalized = l2NormalizeEmbedding(embedding);
  const next = new Float32Array(normalized.length);
  for (let i = 0; i < normalized.length; i += 1) {
    next[i] = (mean[i] * count + normalized[i]) / (count + 1);
  }
  return l2NormalizeEmbedding(next);
}

function normalizeVadShape(shape) {
  if (!Array.isArray(shape) || shape.length === 0) {
    return DEFAULT_VAD_STATE_SHAPE;
  }

  return shape.map((dim) => (typeof dim === "number" && dim > 0 ? dim : 1));
}

function normalizeVadStateName(name) {
  return String(name || "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
}

function readInputMetadata(session, name) {
  const meta = session?.inputMetadata;
  if (!meta) return null;
  if (Array.isArray(meta)) {
    return meta.find((entry) => entry?.name === name) || null;
  }
  return meta[name] || null;
}

function matchVadStateOutput(inputName, outputNames) {
  if (!Array.isArray(outputNames)) return null;
  const expected = normalizeVadStateName(inputName);
  if (!expected) return null;
  return (
    outputNames.find((out) => {
      const norm = normalizeVadStateName(out);
      return (
        norm === expected ||
        norm === `new${expected}` ||
        norm === `out${expected}` ||
        norm === `${expected}out` ||
        norm === `${expected}n` ||
        norm.startsWith(expected)
      );
    }) || null
  );
}

function getBufferFloat32View(buffer) {
  return bufferToFloat32(buffer);
}

function mergeContiguousWindows(windows, maxGapSec = 0.6) {
  if (!Array.isArray(windows) || windows.length <= 1) return windows || [];
  const sorted = windows.slice().sort((a, b) => a.startTime - b.startTime);
  const merged = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (
      curr.startTime - prev.endTime <= maxGapSec &&
      Boolean(prev.rejudged) === Boolean(curr.rejudged)
    ) {
      prev.endTime = Math.max(prev.endTime, curr.endTime);
      if (prev.speechStartTime != null && curr.speechStartTime != null) {
        prev.speechStartTime = Math.min(prev.speechStartTime, curr.speechStartTime);
      }
      if (prev.speechEndTime != null && curr.speechEndTime != null) {
        prev.speechEndTime = Math.max(prev.speechEndTime, curr.speechEndTime);
      }
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

class LiveSpeakerIdentifier {
  constructor() {
    this.session = null;
    this.running = false;
    this.queue = Promise.resolve();
    this.onSpeakerIdentified = null;
    this.onSpeakerBoundary = null;
    this.getSpeakerProfiles = null;
    this.pcmRemainder = Buffer.alloc(0);
    this.resampleState = createDownsample24kTo16kState();
    this.audioRemainder = new Float32Array(0);
    this.vadStateInputs = [];
    this.vadStateOutputs = [];
    this.vadStates = new Map();
    this.speechChunks = [];
    this.speechActive = false;
    this.silenceWindows = 0;
    this.sampleCursor = 0;
    this.segmentStartSample = 0;
    this.segmentEndSample = 0;
    this.transientEmbeddings = new Map();
    this.transientCounts = new Map();
    this.transientDisplayNames = new Map();
    this.transientProfileIds = new Map();
    this.transientNoteIds = new Map();
    this.nextLiveIndex = 0;
    this.currentSegmentSpeakerId = null;
    this.currentSegmentForced = false;
    this.divergentLiveWindows = 0;
    this.firstDivergentSample = 0;
    this.divergentSpeakerId = null;
    this.divergentEmbedding = null;
    this.lastSplitSample = 0;
    this.lastLiveIdentificationSample = 0;
    this._diarizationManager = null;
    this.maxSpeakers = MAX_SPEAKER_COUNT;
    this.gated = false;
    this.candidateRule = DEFAULT_CANDIDATE_RULE;
    this._candidates = [];
    this.enabled = true;
    this.stopping = false;

    this.enabledFromSample = 0;
    this._customCandidateRule = false;
    this._ringBuffer = new Float32Array(PYANNOTE_WINDOW_SAMPLES);
    this._ringWritePos = 0;
    this._ringFilled = 0;
    this._samplesSincePyannoteStep = 0;
    this._stepHasSpeech = false;
    this._pyannoteLoadedGeneration = null;
    this._pyannoteLoadPromise = null;
    this._segmentationFailed = false;
    this._segmentationIdleTimer = null;
    this._lastSettledEndSec = 0;
    this._lastSpeechSec = 0;
    this._lastTurnEndSec = null;
    this._lastTurnSpeakerId = null;
    this._lastLocalTurnSpeakerKey = null;
    this._nextCandidateId = 1;
    this._consecutiveSilenceWindows = 0;
    this._seenSpeechSinceSilence = false;
    this._silenceBoundaryEmitted = false;
  }

  getSettledTimeSec() {
    if (!this._isPyannoteLiveEnabled() || this._lastSettledEndSec <= 0) return null;
    return this._lastSettledEndSec;
  }

  setDiarizationManager(manager) {
    this._diarizationManager = manager;
  }

  isAvailable() {
    return (
      this._diarizationManager?.isVadModelDownloaded() &&
      speakerEmbeddings.isAvailable() &&
      loadOnnxRuntime() !== null
    );
  }

  getTransientState() {
    const state = {};

    for (const [speakerId, embedding] of this.transientEmbeddings.entries()) {
      state[speakerId] = {
        embedding: Array.from(embedding),
        displayName: this.transientDisplayNames.get(speakerId) || null,
        profileId: this.transientProfileIds.get(speakerId) ?? null,
        noteId: this.transientNoteIds.get(speakerId) ?? null,
      };
    }

    return state;
  }

  getSpeakerEmbedding(speakerId) {
    const embedding = this.transientEmbeddings.get(speakerId);
    return embedding ? cloneFloat32Array(embedding) : null;
  }

  async start(options = {}, extraOptions = {}) {
    const resolvedOptions =
      typeof options === "function" ? { onSpeakerIdentified: options, ...extraOptions } : options;
    const {
      onSpeakerIdentified = null,
      onSpeakerBoundary = null,
      getSpeakerProfiles = null,
      maxSpeakers = MAX_SPEAKER_COUNT,
      enabled = true,
      speakerIndexBase = 0,
      gated = false,
      candidateRule = null,
    } = resolvedOptions;

    this.onSpeakerIdentified =
      typeof onSpeakerIdentified === "function" ? onSpeakerIdentified : null;
    this.onSpeakerBoundary = typeof onSpeakerBoundary === "function" ? onSpeakerBoundary : null;
    this.getSpeakerProfiles = typeof getSpeakerProfiles === "function" ? getSpeakerProfiles : null;
    this.maxSpeakers = clampMaxSpeakers(maxSpeakers);
    this.gated = gated === true;
    this._customCandidateRule = Boolean(candidateRule);
    this.candidateRule = { ...DEFAULT_CANDIDATE_RULE, ...candidateRule };
    this.enabled = enabled !== false;
    this._resetMeetingState();
    // A resumed note already holds earlier sessions' ids; see speakerIndexBase.js.
    this.nextLiveIndex = normalizeSpeakerIndexBase(speakerIndexBase);

    if (!this.isAvailable()) {
      debugLogger.warn("Live speaker identifier unavailable", {
        vadModelPath: this._diarizationManager?.getVadModelPath(),
        embeddingModelAvailable: speakerEmbeddings.isAvailable(),
      });
      return false;
    }

    await this._ensureLoaded();
    this.running = !!this.session;
    return this.running;
  }

  async stop() {
    this.running = false;
    this.stopping = true;
    try {
      await this.queue;

      if (this._isPyannoteLiveEnabled()) {
        if (this.audioRemainder.length > 0) {
          this._appendToRing(this.audioRemainder);
          this.sampleCursor += this.audioRemainder.length;
          this._samplesSincePyannoteStep += this.audioRemainder.length;
          this.audioRemainder = new Float32Array(0);
        }
        if (
          this.enabled &&
          this.sampleCursor >= MIN_SEGMENT_SAMPLES &&
          (this._stepHasSpeech || this._samplesSincePyannoteStep > 0)
        ) {
          await this._runPyannoteStep({ flushTail: true });
        }
      } else {
        if (this.speechActive && this.audioRemainder.length > 0) {
          this.speechChunks.push(this.audioRemainder);
          this.audioRemainder = new Float32Array(0);
        }

        if (this.speechActive) {
          await this._finalizeSpeechSegment();
        }
      }

      const transientState = this.getTransientState();
      this._resetMeetingState();
      this.onSpeakerIdentified = null;
      this.onSpeakerBoundary = null;
      this.getSpeakerProfiles = null;
      return transientState;
    } finally {
      this.stopping = false;
    }
  }

  recluster() {
    return new Promise((resolve) => {
      this.queue = this.queue
        .then(() => resolve(this._performRecluster()))
        .catch(() => resolve([]));
    });
  }

  _performRecluster() {
    const speakers = this._eligibleSpeakers();
    if (speakers.length < 2) return [];

    const merges = [];
    const removed = new Set();

    for (let i = 0; i < speakers.length; i += 1) {
      if (removed.has(speakers[i][0])) continue;
      for (let j = i + 1; j < speakers.length; j += 1) {
        if (removed.has(speakers[j][0])) continue;

        const similarity = speakerEmbeddings.cosineSimilarity(speakers[i][1], speakers[j][1]);
        if (similarity < RECLUSTER_THRESHOLD) continue;

        // Confirmed-distinct identities (different profiles, or different
        // user-set names) must never merge on embedding similarity alone.
        const profileI = this.transientProfileIds.get(speakers[i][0]);
        const profileJ = this.transientProfileIds.get(speakers[j][0]);
        if (profileI != null && profileJ != null && profileI !== profileJ) continue;
        const nameI = this.transientDisplayNames.get(speakers[i][0]);
        const nameJ = this.transientDisplayNames.get(speakers[j][0]);
        if (nameI && nameJ && nameI !== nameJ) continue;

        const countI = this.transientCounts.get(speakers[i][0]) || 1;
        const countJ = this.transientCounts.get(speakers[j][0]) || 1;
        const hasNameI = !!this.transientDisplayNames.get(speakers[i][0]);
        const hasNameJ = !!this.transientDisplayNames.get(speakers[j][0]);
        const keepFirst =
          hasNameI && !hasNameJ ? true : hasNameJ && !hasNameI ? false : countI >= countJ;
        const [keepId, removeId] = keepFirst
          ? [speakers[i][0], speakers[j][0]]
          : [speakers[j][0], speakers[i][0]];
        const keepCount = this.transientCounts.get(keepId) || 1;
        const removeCount = this.transientCounts.get(removeId) || 1;
        const keepEmb = this.transientEmbeddings.get(keepId);
        const removeEmb = this.transientEmbeddings.get(removeId);
        const totalCount = keepCount + removeCount;

        const merged = new Float32Array(keepEmb.length);
        for (let k = 0; k < keepEmb.length; k += 1) {
          merged[k] = (keepEmb[k] * keepCount + removeEmb[k] * removeCount) / totalCount;
        }

        this.transientEmbeddings.set(keepId, l2NormalizeEmbedding(merged));
        this.transientCounts.set(keepId, totalCount);
        this.transientEmbeddings.delete(removeId);
        this.transientCounts.delete(removeId);

        if (!this.transientDisplayNames.get(keepId) && this.transientDisplayNames.get(removeId)) {
          this.transientDisplayNames.set(keepId, this.transientDisplayNames.get(removeId));
        }
        this.transientDisplayNames.delete(removeId);

        if (!this.transientProfileIds.get(keepId) && this.transientProfileIds.get(removeId)) {
          this.transientProfileIds.set(keepId, this.transientProfileIds.get(removeId));
        }
        this.transientProfileIds.delete(removeId);

        if (!this.transientNoteIds.get(keepId) && this.transientNoteIds.get(removeId)) {
          this.transientNoteIds.set(keepId, this.transientNoteIds.get(removeId));
        }
        this.transientNoteIds.delete(removeId);

        if (this.currentSegmentSpeakerId === removeId) {
          this.currentSegmentSpeakerId = keepId;
        }
        if (this.divergentSpeakerId === removeId) {
          this.divergentSpeakerId = keepId;
        }

        removed.add(removeId);
        merges.push({
          keep: keepId,
          remove: removeId,
          displayName: this.transientDisplayNames.get(keepId) || null,
          similarity,
        });

        debugLogger.info("Speaker recluster merge", {
          keep: keepId,
          remove: removeId,
          similarity: similarity.toFixed(3),
          keepCount,
          removeCount,
        });
      }
    }

    return merges;
  }

  feedAudio(pcmBuffer) {
    if (!this.running || !pcmBuffer?.length) {
      return Promise.resolve();
    }

    this.queue = this.queue
      .then(() => this._processAudio(pcmBuffer))
      .catch((error) => {
        debugLogger.warn("Live speaker identification failed", { error: error.message });
      });

    return this.queue;
  }

  setMaxSpeakers(n) {
    this.maxSpeakers = clampMaxSpeakers(n);
    if (
      this.currentSegmentSpeakerId &&
      !this._eligibleSpeakers().some(([id]) => id === this.currentSegmentSpeakerId)
    ) {
      this.currentSegmentSpeakerId = null;
      this.currentSegmentForced = false;
    }
  }

  // Retain older rows' identities for naming, post-call reconciliation and a
  // later increase. Only the first N surviving voices may own new speech.
  _eligibleSpeakers() {
    return Array.from(this.transientEmbeddings.entries()).slice(0, this.maxSpeakers);
  }

  setSpeakerLimit({ maxSpeakers, gated }) {
    if (this.stopping) return;
    this.setMaxSpeakers(maxSpeakers);
    this.gated = gated === true;
    if (!this.gated) this._candidates = [];
  }

  getConfirmedSpeakerCount() {
    return this.transientEmbeddings.size;
  }

  setEnabled(enabled) {
    // A debounced UI toggle can arrive after stop has begun draining the queue.
    if (this.stopping) return;
    const apply = () => {
      const next = enabled !== false;
      if (next === this.enabled) return;
      this.enabled = next;
      this.sampleCursor += this.audioRemainder.length;
      this.audioRemainder = new Float32Array(0);
      this.enabledFromSample = this.sampleCursor;
      this.speechActive = false;
      this.speechChunks = [];
      this.currentSegmentSpeakerId = null;
      this.currentSegmentForced = false;
      this._ringWritePos = 0;
      this._ringFilled = 0;
      this._samplesSincePyannoteStep = 0;
      this._stepHasSpeech = false;
      this._lastSettledEndSec = this.sampleCursor / SAMPLE_RATE;
      this._lastTurnSpeakerId = null;
      this._lastLocalTurnSpeakerKey = null;
      this._consecutiveSilenceWindows = 0;
      this._seenSpeechSinceSilence = false;
      this._silenceBoundaryEmitted = false;
      this._lowSimilarityChecks = 0;
      this.divergentLiveWindows = 0;
      this.firstDivergentSample = 0;
      this.divergentSpeakerId = null;
      this.divergentEmbedding = null;
      this.lastSplitSample = 0;
      this._resetVadRuntimeState();
      if (!next) {
        // Padding on the last enabled turn must not take the first disabled line.
        for (const candidate of this._candidates) {
          for (const window of candidate.windows) {
            window.endTime = Math.min(window.endTime, this.sampleCursor / SAMPLE_RATE);
          }
        }
      }
    };
    // Capture and toggles share a queue. An embedding that finishes late still
    // belongs to the setting in effect when its audio arrived.
    if (this.running) this.queue = this.queue.then(apply);
    else apply();
  }

  mapSpeaker(liveId, profileId, displayName, noteId) {
    if (!liveId || !this.transientEmbeddings.has(liveId)) {
      // Labeling a speaker in a past note routes here with no live session, so
      // only an active session losing a mapping is worth flagging.
      if (this.running) {
        debugLogger.warn("Live speaker mapping dropped: unknown speaker id", {
          liveId,
          hasDisplayName: !!displayName,
          knownSpeakers: [...this.transientEmbeddings.keys()],
        });
      }
      return false;
    }

    if (profileId != null) {
      this.transientProfileIds.set(liveId, profileId);
    }

    if (displayName) {
      this.transientDisplayNames.set(liveId, displayName);
    }

    if (noteId != null) {
      this.transientNoteIds.set(liveId, noteId);
    }

    return true;
  }

  async _ensureLoaded() {
    if (this.session) return;

    const vadModelPath = this._diarizationManager?.getVadModelPath();
    if (!fs.existsSync(vadModelPath)) {
      return;
    }

    const ort = loadOnnxRuntime();
    if (!ort) return;

    this.session = await ort.InferenceSession.create(vadModelPath, VAD_SESSION_OPTIONS);
    this.vadStateInputs = (this.session.inputNames || []).filter((name) => /state|h|c/i.test(name));
    this.vadStateOutputs = (this.session.outputNames || []).filter((name) =>
      /state|h|c/i.test(name)
    );
    this._resetVadRuntimeState();
  }

  _resetMeetingState() {
    this.enabledFromSample = 0;
    this.queue = Promise.resolve();
    this.pcmRemainder = Buffer.alloc(0);
    this.resampleState = createDownsample24kTo16kState();
    this.audioRemainder = new Float32Array(0);
    this.speechChunks = [];
    this.speechActive = false;
    this.silenceWindows = 0;
    this.sampleCursor = 0;
    this.segmentStartSample = 0;
    this.segmentEndSample = 0;
    this.transientEmbeddings = new Map();
    this.transientCounts = new Map();
    this.transientDisplayNames = new Map();
    this.transientProfileIds = new Map();
    this.transientNoteIds = new Map();
    this._candidates = [];
    this.nextLiveIndex = 0;
    this.currentSegmentSpeakerId = null;
    this.currentSegmentForced = false;
    this.divergentLiveWindows = 0;
    this.firstDivergentSample = 0;
    this.divergentSpeakerId = null;
    this.divergentEmbedding = null;
    this.lastSplitSample = 0;
    this.lastLiveIdentificationSample = 0;
    this._ringBuffer = new Float32Array(PYANNOTE_WINDOW_SAMPLES);
    this._ringWritePos = 0;
    this._ringFilled = 0;
    this._samplesSincePyannoteStep = 0;
    this._stepHasSpeech = false;
    this._segmentationFailed = false;
    this._lastSettledEndSec = 0;
    this._lastSpeechSec = 0;
    this._lastTurnEndSec = null;
    this._lastTurnSpeakerId = null;
    this._lastLocalTurnSpeakerKey = null;
    this._nextCandidateId = 1;
    this._consecutiveSilenceWindows = 0;
    this._seenSpeechSinceSilence = false;
    this._silenceBoundaryEmitted = false;
    this._resetVadRuntimeState();
  }

  _resetVadRuntimeState() {
    this.vadStates = new Map();

    if (!this.session) {
      return;
    }

    for (const name of this.vadStateInputs) {
      const metadata = readInputMetadata(this.session, name);
      const shape = normalizeVadShape(metadata?.dimensions || metadata?.shape);
      const size = shape.reduce((total, dim) => total * dim, 1);
      this.vadStates.set(name, new Float32Array(size));
    }
  }

  async _processAudio(pcmBuffer) {
    await this._ensureLoaded();
    if (!this.session) return;

    // Carry the bytes past the last whole resample group into the next buffer.
    // The concat copies into a new buffer, so the Int16 view never inherits the
    // caller's byteOffset.
    const incoming = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    const pending = Buffer.concat([this.pcmRemainder, incoming]);
    const usableBytes = pending.length - (pending.length % RESAMPLE_GROUP_BYTES);
    this.pcmRemainder = Buffer.from(pending.subarray(usableBytes));
    if (!usableBytes) return;

    const downsampled = downsample24kTo16k(pending.subarray(0, usableBytes), this.resampleState);
    if (!downsampled.length) return;

    this.audioRemainder = appendFloat32(this.audioRemainder, pcm16ToFloat32(downsampled));

    while (this.audioRemainder.length >= VAD_WINDOW_SIZE) {
      const window = this.audioRemainder.subarray(0, VAD_WINDOW_SIZE);
      this.audioRemainder = this.audioRemainder.slice(VAD_WINDOW_SIZE);

      const windowStartSample = this.sampleCursor;
      this.sampleCursor += window.length;

      await this._processWindow(window, windowStartSample, this.sampleCursor);
    }
  }

  _isPyannoteLiveEnabled() {
    if (this._segmentationFailed) return false;
    return Boolean(
      this._diarizationManager?.isSegmentationModelDownloaded?.() &&
      this._diarizationManager?.getSegmentationModelPath?.()
    );
  }

  _appendToRing(samples) {
    const cap = PYANNOTE_WINDOW_SAMPLES;
    if (samples.length >= cap) {
      const tail = samples.subarray(samples.length - cap);
      this._ringBuffer.set(tail, 0);
      this._ringWritePos = 0;
      this._ringFilled = cap;
      return;
    }
    const firstPart = Math.min(samples.length, cap - this._ringWritePos);
    this._ringBuffer.set(samples.subarray(0, firstPart), this._ringWritePos);
    const remaining = samples.length - firstPart;
    if (remaining > 0) {
      this._ringBuffer.set(samples.subarray(firstPart), 0);
    }
    this._ringWritePos = (this._ringWritePos + samples.length) % cap;
    this._ringFilled = Math.min(cap, this._ringFilled + samples.length);
  }

  _readRingWindow() {
    const cap = PYANNOTE_WINDOW_SAMPLES;
    const validLen = this._ringFilled;
    const windowSamples = new Float32Array(cap);
    if (validLen === 0) return { windowSamples, validLen: 0 };
    if (validLen < cap) {
      windowSamples.set(this._ringBuffer.subarray(0, validLen), 0);
      return { windowSamples, validLen };
    }
    const firstPart = cap - this._ringWritePos;
    windowSamples.set(this._ringBuffer.subarray(this._ringWritePos, cap), 0);
    if (this._ringWritePos > 0) {
      windowSamples.set(this._ringBuffer.subarray(0, this._ringWritePos), firstPart);
    }
    return { windowSamples, validLen: cap };
  }

  _clearSegmentationIdleTimer() {
    if (this._segmentationIdleTimer !== null) {
      clearTimeout(this._segmentationIdleTimer);
      this._segmentationIdleTimer = null;
    }
  }

  _armSegmentationIdleTimer() {
    this._clearSegmentationIdleTimer();
    this._segmentationIdleTimer = setTimeout(() => {
      this._segmentationIdleTimer = null;
      this._pyannoteLoadPromise = null;
      this._pyannoteLoadedGeneration = null;
      onnxWorkerClient
        .request("segmentation.unload", {})
        .then(() => onnxWorkerClient.releaseIfIdle())
        .catch((err) =>
          debugLogger.warn("Live pyannote segmentation idle unload failed", {
            error: err?.message,
          })
        );
    }, SEGMENTATION_IDLE_UNLOAD_MS);
    this._segmentationIdleTimer.unref?.();
  }

  async _ensurePyannoteLoaded() {
    if (
      this._pyannoteLoadPromise &&
      this._pyannoteLoadedGeneration === onnxWorkerClient.generation
    ) {
      return this._pyannoteLoadPromise;
    }
    const modelPath = this._diarizationManager?.getSegmentationModelPath?.();
    if (!modelPath || !fs.existsSync(modelPath)) {
      throw new Error(`Pyannote segmentation model not found at ${modelPath}`);
    }
    this._pyannoteLoadedGeneration = onnxWorkerClient.generation;
    this._pyannoteLoadPromise = onnxWorkerClient
      .request("segmentation.load", { modelPath })
      .catch((err) => {
        this._pyannoteLoadPromise = null;
        this._pyannoteLoadedGeneration = null;
        throw err;
      });
    return this._pyannoteLoadPromise;
  }

  _pyannoteStepSamples() {
    return onnxWorkerClient.getActiveProvider?.() !== "cpu"
      ? PYANNOTE_GPU_STEP_SAMPLES
      : PYANNOTE_CPU_STEP_SAMPLES;
  }

  _pyannoteCandidateRule() {
    return this._customCandidateRule ? this.candidateRule : PYANNOTE_CANDIDATE_RULE;
  }

  async _runPyannoteStep({ flushTail = false } = {}) {
    if (!this.enabled || this._ringFilled < MIN_SEGMENT_SAMPLES) return;

    this._clearSegmentationIdleTimer();
    try {
      await this._ensurePyannoteLoaded();
      const { windowSamples, validLen } = this._readRingWindow();
      const windowEndSample = this.sampleCursor;
      const windowStartSample = Math.max(0, windowEndSample - validLen);
      const windowStartSec = windowStartSample / SAMPLE_RATE;
      const windowEndSec = windowEndSample / SAMPLE_RATE;

      const samplesBuffer = windowSamples.buffer.slice(
        windowSamples.byteOffset,
        windowSamples.byteOffset + windowSamples.byteLength
      );
      const response = await onnxWorkerClient.request("segmentation.run", { samplesBuffer });
      const numFrames = response?.numFrames || response?.dims?.[1] || 0;
      if (!this.enabled || !response?.logitsBuffer || !numFrames) return;

      const decoded = decodePowersetWindow(new Float32Array(response.logitsBuffer), numFrames);

      const rightContextSec = flushTail ? 0 : PYANNOTE_RIGHT_CONTEXT_SECONDS;
      const sliceEndSec = Math.max(windowStartSec, windowEndSec - rightContextSec);
      const sliceStartSec = Math.max(windowStartSec, this._lastSettledEndSec);
      if (sliceEndSec <= sliceStartSec) return;

      const { turns: settledTurns } = extractTurnsFromDecoded(decoded, windowStartSec, {
        minDurationOn: 0.3,
        minDurationOff: 0.25,
        sliceStartSec,
        sliceEndSec,
      });

      const cleanSpeakers = extractCleanSpeakerAudio(windowSamples.subarray(0, validLen), decoded, {
        minCleanSeconds: PYANNOTE_MIN_CLEAN_SECONDS,
      });

      const localEmbeddings = new Map();
      const cleanSecondsByLocal = new Map();
      for (const [localIdx, info] of cleanSpeakers.entries()) {
        const embedding = await speakerEmbeddings.extractEmbeddingFromSamples(info.samples, {
          minSamples: PYANNOTE_MIN_CLEAN_SAMPLES,
        });
        if (!this.enabled) return;
        if (embedding) {
          localEmbeddings.set(localIdx, embedding);
          cleanSecondsByLocal.set(localIdx, info.cleanSeconds);
        }
      }

      // Accumulate newly settled duration per local speaker inside [sliceStartSec, sliceEndSec]
      // so overlapping 10 s rolling windows never double-count speech for candidate promotion.
      const stepDurationByLocal = new Map();
      const stepWindowsByLocal = new Map();
      for (const turn of settledTurns) {
        const dur = Math.max(0, turn.endSec - turn.startSec);
        stepDurationByLocal.set(
          turn.localSpeaker,
          (stepDurationByLocal.get(turn.localSpeaker) || 0) + dur
        );
        if (!stepWindowsByLocal.has(turn.localSpeaker)) {
          stepWindowsByLocal.set(turn.localSpeaker, []);
        }
        stepWindowsByLocal.get(turn.localSpeaker).push({
          startTime: Math.max(this.enabledFromSample / SAMPLE_RATE, turn.startSec),
          endTime: turn.endSec,
          speechStartTime: turn.startSec,
          speechEndTime: turn.endSec,
        });
      }

      const globalCentroids = new Map(this._eligibleSpeakers());
      const pyannoteRule = this._pyannoteCandidateRule();
      const matchThreshold = this.gated ? pyannoteRule.matchThreshold : MATCH_THRESHOLD;
      const assignmentMap = assignLocalToGlobalSpeakers(
        localEmbeddings,
        globalCentroids,
        speakerEmbeddings.cosineSimilarity,
        { matchThreshold, margin: MATCH_MARGIN }
      );

      const assignments = new Map();
      const unmatched = [];
      for (const [localIdx, match] of assignmentMap.entries()) {
        if (match?.speakerId) {
          assignments.set(localIdx, match);
        } else {
          unmatched.push(localIdx);
        }
      }

      const localToGlobal = new Map();
      const usedGlobalIds = new Set();
      const matchedLocals = [];

      for (const [localIdx, match] of assignments.entries()) {
        const embedding = localEmbeddings.get(localIdx);
        const cleanSec = cleanSecondsByLocal.get(localIdx) || 0;
        let speakerId = match.speakerId;
        let similarity = match.similarity;
        let displayName = this.transientDisplayNames.get(speakerId) || null;
        let forced = false;

        // If gated match was weak (< MATCH_THRESHOLD), let an enrolled stored profile take precedence.
        if (this.gated && similarity < MATCH_THRESHOLD) {
          const matchedProfile = this._findStoredProfileMatch(embedding);
          if (matchedProfile) {
            const profileSpeakerId = this._findTransientSpeakerForProfile(matchedProfile.id);
            if (profileSpeakerId && !usedGlobalIds.has(profileSpeakerId)) {
              speakerId = profileSpeakerId;
              displayName = matchedProfile.display_name;
              similarity = MATCH_THRESHOLD;
            } else if (!profileSpeakerId && this.transientEmbeddings.size < this.maxSpeakers) {
              speakerId = this._assignSpeakerId(embedding);
              this.transientProfileIds.set(speakerId, matchedProfile.id);
              this.transientDisplayNames.set(speakerId, matchedProfile.display_name);
              displayName = matchedProfile.display_name;
              similarity = 1;
            }
          }
        }

        usedGlobalIds.add(speakerId);
        // Centroid purity guard: only update centroid from clean, high-confidence spans.
        const labelOnly =
          this.gated &&
          similarity < MATCH_THRESHOLD &&
          this.transientEmbeddings.size >= this.maxSpeakers;
        if (
          !labelOnly &&
          cleanSec >= PYANNOTE_CENTROID_MIN_CLEAN_SECONDS &&
          similarity >= PYANNOTE_CENTROID_MIN_SIMILARITY
        ) {
          this._updateCentroid(speakerId, embedding);
        }

        const entry = { speakerId, displayName, forced, backfill: [] };
        localToGlobal.set(localIdx, entry);
        matchedLocals.push(entry);
      }

      // Process unmatched local speakers before candidate backfill so a candidate
      // actively accumulating evidence in this window is never absorbed by a
      // co-occurring global speaker before its own turn is counted.
      const activeUnmatchedEmbeddings = [];
      for (const localIdx of unmatched) {
        const embedding = localEmbeddings.get(localIdx);
        const stepSec = stepDurationByLocal.get(localIdx) || 0;
        const stepWindows = stepWindowsByLocal.get(localIdx) || [];

        // Pyannote occasionally splits one speaker into two local slots in the same
        // 10 s window. If the unmatched slot reaches RECLUSTER_THRESHOLD (>= 0.70)
        // against a co-occurring global speaker, label it directly instead of
        // spawning a phantom candidate.
        if (usedGlobalIds.size > 0) {
          let splitSpeakerId = null;
          let splitSim = -Infinity;
          for (const gid of usedGlobalIds) {
            const centroid = this.transientEmbeddings.get(gid);
            if (!centroid) continue;
            const sim = speakerEmbeddings.cosineSimilarity(embedding, centroid);
            if (sim > splitSim) {
              splitSim = sim;
              splitSpeakerId = gid;
            }
          }
          if (splitSpeakerId && splitSim >= RECLUSTER_THRESHOLD) {
            localToGlobal.set(localIdx, {
              speakerId: splitSpeakerId,
              displayName: this.transientDisplayNames.get(splitSpeakerId) || null,
              forced: false,
              backfill: [],
            });
            continue;
          }
        }

        const matchedProfile = this._findStoredProfileMatch(embedding);
        if (matchedProfile) {
          let speakerId = this._findTransientSpeakerForProfile(matchedProfile.id);
          let forced = false;
          if (speakerId && usedGlobalIds.has(speakerId)) {
            speakerId = null;
          }
          if (!speakerId) {
            ({ speakerId, forced } = this._assignOrForceClusterExcluding(embedding, usedGlobalIds));
          } else if (cleanSecondsByLocal.get(localIdx) >= PYANNOTE_CENTROID_MIN_CLEAN_SECONDS) {
            this._updateCentroid(speakerId, embedding);
          }
          usedGlobalIds.add(speakerId);
          if (!forced) {
            this.transientProfileIds.set(speakerId, matchedProfile.id);
            this.transientDisplayNames.set(speakerId, matchedProfile.display_name);
          }
          const backfill =
            this._candidates.length > 0
              ? this._takePyannoteCandidatesMatching(speakerId, matchThreshold, [])
              : [];
          localToGlobal.set(localIdx, {
            speakerId,
            displayName: forced
              ? this.transientDisplayNames.get(speakerId) || null
              : matchedProfile.display_name,
            forced,
            backfill,
          });
          continue;
        }

        if (
          this.gated &&
          this.transientEmbeddings.size > 0 &&
          this.transientEmbeddings.size < this.maxSpeakers
        ) {
          activeUnmatchedEmbeddings.push(embedding);
          if (stepSec > 0 && stepWindows.length > 0) {
            const firstWin = stepWindows[0];
            const lastWin = stepWindows[stepWindows.length - 1];
            const resolved = this._holdPyannoteCandidate(
              embedding,
              {
                seconds: stepSec,
                startTime: firstWin.startTime,
                endTime: lastWin.endTime,
                speechStartTime: firstWin.speechStartTime,
                speechEndTime: lastWin.speechEndTime,
              },
              pyannoteRule,
              usedGlobalIds
            );
            if (resolved?.speakerId) {
              usedGlobalIds.add(resolved.speakerId);
              localToGlobal.set(localIdx, resolved);
            } else if (resolved?.candidateId) {
              localToGlobal.set(localIdx, resolved);
            }
          }
          continue;
        }

        const { speakerId, forced } = this._assignOrForceClusterExcluding(embedding, usedGlobalIds);
        usedGlobalIds.add(speakerId);
        const backfill =
          this._candidates.length > 0
            ? forced
              ? this._takeCandidateWindows(embedding)
              : this._takePyannoteCandidatesMatching(speakerId, matchThreshold, [])
            : [];
        localToGlobal.set(localIdx, {
          speakerId,
          displayName: this.transientDisplayNames.get(speakerId) || null,
          forced,
          backfill,
        });
      }

      if (this._candidates.length > 0) {
        for (const entry of matchedLocals) {
          const backfill = this._takePyannoteCandidatesMatching(
            entry.speakerId,
            matchThreshold,
            activeUnmatchedEmbeddings
          );
          if (backfill.length > 0) {
            entry.backfill = backfill;
          }
        }
      }

      // Emit settled turns and speaker-change boundaries in chronological order.
      for (const turn of settledTurns) {
        const mapped = localToGlobal.get(turn.localSpeaker);
        const turnKey = mapped?.speakerId || mapped?.candidateId || `local_${turn.localSpeaker}`;
        const samePromotedSpeaker =
          Boolean(mapped?.promotedFromCandidateId) &&
          mapped.promotedFromCandidateId === this._lastLocalTurnSpeakerKey;

        if (
          this._lastLocalTurnSpeakerKey &&
          this._lastLocalTurnSpeakerKey !== turnKey &&
          !samePromotedSpeaker
        ) {
          const gap = this._lastTurnEndSec != null ? turn.startSec - this._lastTurnEndSec : 0;
          const boundarySec =
            this._lastTurnEndSec != null && gap > 0 && gap <= 2.0
              ? (this._lastTurnEndSec + turn.startSec) / 2
              : turn.startSec;
          this.onSpeakerBoundary?.({
            boundarySec,
            reason: "speaker_change",
            speakerId: mapped?.speakerId || null,
            prevSpeakerId: this._lastTurnSpeakerId,
          });
        }
        this._lastLocalTurnSpeakerKey = turnKey;
        this._lastTurnEndSec = turn.endSec;

        if (!mapped?.speakerId) continue;

        if (mapped.backfill?.length) {
          const earlierWindows = mergeContiguousWindows(mapped.backfill);
          mapped.backfill = [];
          for (const earlier of earlierWindows) {
            this.onSpeakerIdentified?.({
              speakerId: mapped.speakerId,
              displayName: mapped.displayName || null,
              ...earlier,
              retroactive: true,
            });
          }
        }

        this.onSpeakerIdentified?.({
          speakerId: mapped.speakerId,
          displayName: mapped.displayName || null,
          startTime: Math.max(this.enabledFromSample / SAMPLE_RATE, turn.startSec),
          endTime: turn.endSec,
          speechStartTime: turn.startSec,
          speechEndTime: turn.endSec,
          finalized: true,
        });
        this._lastTurnSpeakerId = mapped.speakerId;
      }

      this._lastSettledEndSec = Math.max(this._lastSettledEndSec, sliceEndSec);
    } catch (error) {
      this._segmentationFailed = true;
      debugLogger.warn("Live pyannote segmentation failed — falling back to VAD-only speaker ID", {
        error: error.message,
      });
    } finally {
      this._armSegmentationIdleTimer();
    }
  }

  _assignOrForceClusterExcluding(embedding, excludedIds) {
    if (this.transientEmbeddings.size >= this.maxSpeakers) {
      let bestId = null;
      let bestSim = -Infinity;
      for (const [speakerId, centroid] of this._eligibleSpeakers()) {
        if (excludedIds?.has(speakerId)) continue;
        const sim = speakerEmbeddings.cosineSimilarity(embedding, centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestId = speakerId;
        }
      }
      if (!bestId) bestId = this._findNearestTransient(embedding);
      if (bestId) return { speakerId: bestId, forced: true };
    }
    return { speakerId: this._assignSpeakerId(embedding), forced: false };
  }

  _takePyannoteCandidatesMatching(speakerId, matchThreshold, activeUnmatchedEmbeddings = []) {
    const windows = [];
    const candidateGroupThreshold = this._customCandidateRule
      ? matchThreshold
      : Math.min(matchThreshold, PYANNOTE_CANDIDATE_MATCH_THRESHOLD);

    for (const candidate of [...this._candidates]) {
      // Never absorb a candidate that matches a co-occurring unmatched speaker in
      // the current Pyannote window.
      let activeInWindow = false;
      for (const emb of activeUnmatchedEmbeddings) {
        if (
          speakerEmbeddings.cosineSimilarity(emb, candidate.centroid) >= candidateGroupThreshold
        ) {
          activeInWindow = true;
          break;
        }
      }
      if (activeInWindow) continue;

      let bestSpeakerId = null;
      let bestSim = 0;
      let secondSim = 0;
      for (const [gid, centroid] of this._eligibleSpeakers()) {
        const sim = speakerEmbeddings.cosineSimilarity(candidate.centroid, centroid);
        if (sim > bestSim) {
          secondSim = bestSim;
          bestSim = sim;
          bestSpeakerId = gid;
        } else if (sim > secondSim) {
          secondSim = sim;
        }
      }
      if (bestSpeakerId !== speakerId) continue;

      // A candidate previously separated by Pyannote in the same window as speakerId
      // can only be absorbed back into speakerId if it reaches RECLUSTER_THRESHOLD.
      const requiredThreshold = candidate.cannotLinkSpeakers?.has(speakerId)
        ? RECLUSTER_THRESHOLD
        : matchThreshold;
      if (bestSim < requiredThreshold || bestSim - secondSim < MATCH_MARGIN) continue;

      this._removeCandidate(candidate);
      this._logGate("absorbed", { speakerId, lines: candidate.windows.length });
      windows.push(...candidate.windows);
    }
    return windows;
  }

  _holdPyannoteCandidate(embedding, segment, rule, excludedGlobalIds) {
    const candidateGroupThreshold = this._customCandidateRule
      ? rule.matchThreshold
      : Math.min(rule.matchThreshold, PYANNOTE_CANDIDATE_MATCH_THRESHOLD);
    let bestCandidate = null;
    let bestSimilarity = -Infinity;
    for (const candidate of this._candidates) {
      const similarity = speakerEmbeddings.cosineSimilarity(embedding, candidate.centroid);
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestCandidate = candidate;
      }
    }
    let candidate = bestSimilarity >= candidateGroupThreshold ? bestCandidate : null;

    if (candidate) {
      candidate.centroid = addToRunningMean(candidate.centroid, candidate.count, embedding);
      candidate.count += 1;
      if (!candidate.cannotLinkSpeakers) candidate.cannotLinkSpeakers = new Set();
    } else {
      if (this._candidates.length >= MAX_CANDIDATES) this._dropWeakestCandidate();
      candidate = {
        id: `cand_${this._nextCandidateId++}`,
        centroid: l2NormalizeEmbedding(embedding),
        count: 1,
        seconds: 0,
        windows: [],
        cannotLinkSpeakers: new Set(),
      };
      this._candidates.push(candidate);
    }
    if (!candidate.id) candidate.id = `cand_${this._nextCandidateId++}`;
    if (excludedGlobalIds) {
      for (const gid of excludedGlobalIds) candidate.cannotLinkSpeakers.add(gid);
    }
    candidate.seconds += segment.seconds;

    // Check if settled candidate centroid now clearly matches a non-conflicting global speaker.
    let bestGlobal = null;
    let bestGlobalSim = 0;
    let secondGlobalSim = 0;
    for (const [speakerId, centroid] of this._eligibleSpeakers()) {
      if (excludedGlobalIds?.has(speakerId)) continue;
      const sim = speakerEmbeddings.cosineSimilarity(candidate.centroid, centroid);
      if (sim > bestGlobalSim) {
        secondGlobalSim = bestGlobalSim;
        bestGlobalSim = sim;
        bestGlobal = speakerId;
      } else if (sim > secondGlobalSim) {
        secondGlobalSim = sim;
      }
    }
    const requiredAbsorbThreshold =
      bestGlobal && candidate.cannotLinkSpeakers?.has(bestGlobal)
        ? RECLUSTER_THRESHOLD
        : rule.matchThreshold;
    if (
      bestGlobal &&
      bestGlobalSim >= requiredAbsorbThreshold &&
      bestGlobalSim - secondGlobalSim >= MATCH_MARGIN
    ) {
      if (bestGlobalSim >= PYANNOTE_CENTROID_MIN_SIMILARITY) {
        this._updateCentroid(bestGlobal, candidate.centroid);
      }
      this._removeCandidate(candidate);
      this._logGate("absorbed", { speakerId: bestGlobal, lines: candidate.windows.length });
      return {
        speakerId: bestGlobal,
        displayName: this.transientDisplayNames.get(bestGlobal) || null,
        forced: false,
        backfill: candidate.windows,
        promotedFromCandidateId: candidate.id,
      };
    }

    if (
      (candidate.count >= rule.minSegments && candidate.seconds >= rule.minSeconds) ||
      segment.seconds >= rule.soloSeconds ||
      candidate.seconds >= rule.soloSeconds
    ) {
      const speakerId = this._assignSpeakerId(candidate.centroid, candidate.count);
      this._removeCandidate(candidate);
      this._logGate("promoted", {
        speakerId,
        segments: candidate.count,
        seconds: candidate.seconds.toFixed(1),
        lines: candidate.windows.length,
      });
      return {
        speakerId,
        displayName: null,
        forced: false,
        backfill: candidate.windows,
        promotedFromCandidateId: candidate.id,
      };
    }

    const { seconds: _seconds, ...window } = segment;
    candidate.windows.push(window);
    this._logGate("held", {
      segments: candidate.count,
      seconds: candidate.seconds.toFixed(1),
      nearest: this._nearestTransientSimilarity(embedding),
    });
    return {
      speakerId: null,
      candidateId: candidate.id,
      displayName: null,
      forced: false,
      backfill: [],
    };
  }

  async _processWindow(window, windowStartSample, windowEndSample) {
    if (!this.enabled) return;
    const probability = await this._getVadProbability(window);

    if (this._isPyannoteLiveEnabled()) {
      this._appendToRing(window);
      this._samplesSincePyannoteStep += window.length;

      if (probability >= SPEECH_THRESHOLD) {
        this._stepHasSpeech = true;
        this._lastSpeechSec = Math.max(this._lastSpeechSec, windowEndSample / SAMPLE_RATE);
        this._seenSpeechSinceSilence = true;
        this._consecutiveSilenceWindows = 0;
        this._silenceBoundaryEmitted = false;
      } else if (probability < SILENCE_THRESHOLD) {
        this._consecutiveSilenceWindows += 1;
        if (
          this._seenSpeechSinceSilence &&
          !this._silenceBoundaryEmitted &&
          this._consecutiveSilenceWindows >= SILENCE_BOUNDARY_WINDOWS
        ) {
          this._silenceBoundaryEmitted = true;
          this._seenSpeechSinceSilence = false;
          // Settle any pending pre-pause speech first so a speaker change right
          // before the pause splits the buffer before the silence boundary flushes.
          if (
            this._ringFilled >= MIN_SEGMENT_SAMPLES &&
            this._lastSettledEndSec < this._lastSpeechSec
          ) {
            this._samplesSincePyannoteStep = 0;
            this._stepHasSpeech = false;
            await this._runPyannoteStep({ flushTail: true });
          }
          this.onSpeakerBoundary?.({
            boundarySec: windowEndSample / SAMPLE_RATE,
            reason: "silence",
            speakerId: this._lastTurnSpeakerId,
            prevSpeakerId: this._lastTurnSpeakerId,
          });
        }
      }

      if (
        this._samplesSincePyannoteStep >= this._pyannoteStepSamples() &&
        this.sampleCursor >= MIN_SEGMENT_SAMPLES
      ) {
        this._samplesSincePyannoteStep = 0;
        if (this._stepHasSpeech || this._lastSettledEndSec < this._lastSpeechSec) {
          this._stepHasSpeech = false;
          await this._runPyannoteStep({ flushTail: false });
        } else {
          // Advance the settled horizon across pure silence so local ASR never
          // stalls waiting on Pyannote while nobody is speaking.
          const silentHorizon = Math.max(
            0,
            this.sampleCursor / SAMPLE_RATE - PYANNOTE_RIGHT_CONTEXT_SECONDS
          );
          this._lastSettledEndSec = Math.max(this._lastSettledEndSec, silentHorizon);
        }
      }
      return;
    }

    if (this.speechActive) {
      this.speechChunks.push(cloneFloat32Array(window));
      trimChunksToMaxSamples(this.speechChunks, SPEECH_CHUNKS_MAX_SAMPLES);
      this.segmentEndSample = windowEndSample;

      if (probability >= SILENCE_THRESHOLD) {
        this.silenceWindows = 0;
        await this._identifyActiveSpeechSegment();
        return;
      }

      this.silenceWindows += 1;
      if (this.silenceWindows >= SILENCE_WINDOWS_TO_END) {
        const boundarySec = windowEndSample / SAMPLE_RATE;
        const prevSpeakerId = this.currentSegmentSpeakerId;
        await this._finalizeSpeechSegment();
        this.onSpeakerBoundary?.({
          boundarySec,
          reason: "silence",
          speakerId: null,
          prevSpeakerId,
        });
      }
      return;
    }

    if (probability < SPEECH_THRESHOLD) {
      return;
    }

    this.speechActive = true;
    this.segmentStartSample = windowStartSample;
    this.segmentEndSample = windowEndSample;
    this.speechChunks = [cloneFloat32Array(window)];
    this.silenceWindows = 0;
    this.currentSegmentSpeakerId = null;
    this.currentSegmentForced = false;
    this.divergentLiveWindows = 0;
    this.firstDivergentSample = 0;
    this.divergentSpeakerId = null;
    this.divergentEmbedding = null;
    this.lastSplitSample = 0;
    this.lastLiveIdentificationSample = 0;
  }

  async _getVadProbability(window) {
    if (!this.session) return 0;

    const ort = loadOnnxRuntime();
    if (!ort) return 0;
    const feeds = {};
    const audioInputName = (this.session.inputNames || []).find(
      (name) => !this.vadStateInputs.includes(name) && !/sr|sample.?rate/i.test(name)
    );

    if (!audioInputName) {
      return 0;
    }

    feeds[audioInputName] = new ort.Tensor("float32", window, [1, window.length]);

    const sampleRateInputName = (this.session.inputNames || []).find((name) =>
      /sr|sample.?rate/i.test(name)
    );
    if (sampleRateInputName) {
      feeds[sampleRateInputName] = new ort.Tensor(
        "int64",
        BigInt64Array.from([BigInt(SAMPLE_RATE)]),
        [1]
      );
    }

    for (const stateName of this.vadStateInputs) {
      const metadata = readInputMetadata(this.session, stateName);
      const shape = normalizeVadShape(metadata?.dimensions || metadata?.shape);
      const state =
        this.vadStates.get(stateName) || new Float32Array(shape.reduce((a, b) => a * b, 1));

      this.vadStates.set(stateName, state);
      feeds[stateName] = new ort.Tensor("float32", state, shape);
    }

    const results = await this.session.run(feeds);
    this._updateVadState(results);

    const outputName = (this.session.outputNames || []).find(
      (name) => !this.vadStateOutputs.includes(name)
    );
    const output = (outputName && results[outputName]) || Object.values(results)[0];
    const value = output?.data?.[0];
    return typeof value === "number" ? value : 0;
  }

  _updateVadState(results) {
    if (!results) {
      return;
    }

    for (const inputName of this.vadStateInputs) {
      const matchingOutput = matchVadStateOutput(inputName, this.vadStateOutputs);
      const output = (matchingOutput && results[matchingOutput]) || results[inputName];

      if (output?.data) {
        this.vadStates.set(inputName, new Float32Array(output.data));
      }
    }
  }

  async _identifyActiveSpeechSegment(force = false) {
    // Runs on every speech window (~31x/sec), so the cheap gates must come
    // first — concatenating up to 32s of float32 per window is ~64 MB/s of
    // wasted main-thread memcpy during continuous speech.
    if (totalSampleCount(this.speechChunks) < LIVE_IDENTIFICATION_MIN_SAMPLES) {
      return;
    }

    if (
      !force &&
      this.lastLiveIdentificationSample > 0 &&
      this.segmentEndSample - this.lastLiveIdentificationSample <
        LIVE_IDENTIFICATION_INTERVAL_SAMPLES
    ) {
      return;
    }

    const allSamples = concatFloat32Arrays(this.speechChunks);
    const currentSamples =
      allSamples.length > LIVE_IDENTIFICATION_WINDOW_SAMPLES
        ? allSamples.subarray(allSamples.length - LIVE_IDENTIFICATION_WINDOW_SAMPLES)
        : allSamples;

    const embedding = await speakerEmbeddings.extractEmbeddingFromSamples(currentSamples);
    if (!embedding || !this.enabled) {
      return;
    }

    const resolved = this._resolveSpeakerForEmbedding(embedding, { updateCentroid: false });
    // A voice held as a candidate gets no live label, but its windows still
    // count toward the throttle, or every VAD window re-extracts an embedding.
    this.lastLiveIdentificationSample = this.segmentEndSample;

    const speakerChanged =
      this.currentSegmentSpeakerId !== null && resolved?.speakerId !== this.currentSegmentSpeakerId;

    if (speakerChanged && allSamples.length > LIVE_IDENTIFICATION_WINDOW_SAMPLES) {
      const divergentSpeakerId = resolved?.speakerId ?? null;
      const sameDivergentSpeaker =
        this.divergentLiveWindows > 0 &&
        divergentSpeakerId === this.divergentSpeakerId &&
        (divergentSpeakerId !== null ||
          (this.divergentEmbedding !== null &&
            speakerEmbeddings.cosineSimilarity(embedding, this.divergentEmbedding) >=
              AUTO_MATCH_THRESHOLD));
      // The confirming windows must agree on who took over, or one noisy window after
      // another would split a single speaker's turn.
      if (!sameDivergentSpeaker) {
        this.divergentLiveWindows = 1;
        this.divergentSpeakerId = divergentSpeakerId;
        this.divergentEmbedding = divergentSpeakerId === null ? embedding : null;
        this.firstDivergentSample =
          this.segmentEndSample -
          Math.round(LIVE_IDENTIFICATION_WINDOW_SAMPLES * SPEAKER_CHANGE_WINDOW_SHARE);
      } else {
        this.divergentLiveWindows += 1;
      }
      if (this.divergentLiveWindows < LIVE_SPEAKER_CHANGE_CONFIRMATIONS) {
        return;
      }
      await this._splitActiveSpeechSegment(allSamples);
    } else {
      this.divergentLiveWindows = 0;
      this.firstDivergentSample = 0;
      this.divergentSpeakerId = null;
      this.divergentEmbedding = null;
    }
    if (!resolved?.speakerId) {
      return;
    }

    this.currentSegmentSpeakerId = resolved.speakerId;
    this.currentSegmentForced = resolved.forced;

    this.onSpeakerIdentified?.({
      speakerId: resolved.speakerId,
      ...(this.gated && !resolved.forced && { tentative: true }),
      displayName: resolved.displayName || null,
      startTime: Math.max(
        this.enabledFromSample / SAMPLE_RATE,
        this.lastSplitSample / SAMPLE_RATE,
        this.segmentStartSample / SAMPLE_RATE - LIVE_WINDOW_PADDING_SECONDS
      ),
      endTime: this.segmentEndSample / SAMPLE_RATE + LIVE_WINDOW_PADDING_SECONDS,
      ...this._segmentSpeechRange(),
    });
  }

  async _splitActiveSpeechSegment(allSamples) {
    // The buffer keeps only the latest audio of a long segment, so its first sample is not
    // the segment's start.
    const prevSpeakerId = this.currentSegmentSpeakerId;
    const bufferStartSample = this.segmentEndSample - allSamples.length;
    const prefixLength = Math.max(
      0,
      Math.min(allSamples.length, this.firstDivergentSample - bufferStartSample)
    );
    const splitSample = bufferStartSample + prefixLength;
    const savedEndSample = this.segmentEndSample;
    const tailSamples = cloneFloat32Array(allSamples.subarray(prefixLength));

    if (prefixLength >= MIN_SEGMENT_SAMPLES) {
      this.speechChunks = [allSamples.subarray(0, prefixLength)];
      this.segmentEndSample = splitSample;
      await this._finalizeSpeechSegment();
    }

    this.onSpeakerBoundary?.({
      boundarySec: splitSample / SAMPLE_RATE,
      reason: "speaker_change",
      speakerId: this.divergentSpeakerId || null,
      prevSpeakerId,
    });

    // Even when the prefix is too short to finalize on its own (or embedding returns null),
    // advance the segment start past the previous speaker's audio so the new speaker never
    // steals earlier rows or absorbs the old speaker's voice into its centroid.
    this.currentSegmentSpeakerId = null;
    this.currentSegmentForced = false;
    this.divergentLiveWindows = 0;
    this.firstDivergentSample = 0;
    this.divergentSpeakerId = null;
    this.divergentEmbedding = null;
    this.speechActive = true;
    this.lastSplitSample = splitSample;
    this.segmentStartSample = splitSample;
    this.segmentEndSample = savedEndSample;
    this.speechChunks = [tailSamples];
    this.lastLiveIdentificationSample = savedEndSample;
  }

  // The window an identification covers is padded on both sides, so it reaches
  // into the neighbouring speakers' audio. The speech range is the part that is
  // this segment's own.
  _segmentSpeechRange() {
    return {
      speechStartTime: this.segmentStartSample / SAMPLE_RATE,
      speechEndTime: this.segmentEndSample / SAMPLE_RATE,
    };
  }

  async _finalizeSpeechSegment() {
    const samples = concatFloat32Arrays(this.speechChunks);
    this.speechChunks = [];
    this.speechActive = false;
    this.silenceWindows = 0;

    if (samples.length < MIN_SEGMENT_SAMPLES) {
      return;
    }

    const embedding = await speakerEmbeddings.extractEmbeddingFromSamples(
      selectBestEmbeddingWindow(samples)
    );
    if (!embedding || !this.enabled) {
      return;
    }

    const startTime = Math.max(
      this.enabledFromSample / SAMPLE_RATE,
      this.lastSplitSample / SAMPLE_RATE,
      this.segmentStartSample / SAMPLE_RATE - LIVE_WINDOW_PADDING_SECONDS
    );
    const endTime = this.segmentEndSample / SAMPLE_RATE + LIVE_WINDOW_PADDING_SECONDS;
    const window = { startTime, endTime, ...this._segmentSpeechRange() };
    const resolved = this._resolveSpeakerForEmbedding(embedding, {
      updateCentroid: true,
      segment: {
        seconds: (this.segmentEndSample - this.segmentStartSample) / SAMPLE_RATE,
        ...window,
      },
    });

    const speakerId = resolved?.speakerId;
    if (speakerId && this.enabled) {
      const displayName = resolved.displayName;

      // A promoted or absorbed candidate's earlier lines go out first, so the
      // renderer can relabel them without taking them for the current speaker.
      for (const earlier of resolved.backfill || []) {
        this.onSpeakerIdentified?.({ speakerId, displayName, ...earlier, retroactive: true });
      }
      const rejudged = this.currentSegmentSpeakerId && this.currentSegmentSpeakerId !== speakerId;
      this.onSpeakerIdentified?.({
        speakerId,
        displayName,
        ...window,
        finalized: true,
        ...(rejudged && { rejudged: true }),
      });
    }

    this.currentSegmentSpeakerId = null;
    this.currentSegmentForced = false;
    this.divergentLiveWindows = 0;
    this.firstDivergentSample = 0;
    this.divergentSpeakerId = null;
    this.divergentEmbedding = null;
    this.lastSplitSample = 0;
    this.lastLiveIdentificationSample = 0;
  }

  _findTransientMatch(embedding) {
    let bestSpeakerId = null;
    let bestSimilarity = 0;
    let secondBestSimilarity = 0;

    for (const [speakerId, centroid] of this._eligibleSpeakers()) {
      const similarity = speakerEmbeddings.cosineSimilarity(embedding, centroid);
      if (similarity > bestSimilarity) {
        secondBestSimilarity = bestSimilarity;
        bestSimilarity = similarity;
        bestSpeakerId = speakerId;
      } else if (similarity > secondBestSimilarity) {
        secondBestSimilarity = similarity;
      }
    }

    return bestSimilarity >= this._inMeetingMatchThreshold() &&
      bestSimilarity - secondBestSimilarity >= MATCH_MARGIN
      ? bestSpeakerId
      : null;
  }

  _inMeetingMatchThreshold() {
    return this.gated ? this.candidateRule.matchThreshold : MATCH_THRESHOLD;
  }

  _findStoredProfileMatch(embedding) {
    let profiles = [];

    try {
      profiles = this.getSpeakerProfiles?.() || [];
    } catch (error) {
      debugLogger.debug("Live speaker profile lookup failed", { error: error.message });
      return null;
    }

    let bestProfile = null;
    let bestSimilarity = 0;
    let secondBestSimilarity = 0;

    for (const profile of profiles) {
      if (!profile?.embedding) continue;

      const profileEmbedding =
        profile.embedding instanceof Float32Array
          ? profile.embedding
          : Array.isArray(profile.embedding)
            ? new Float32Array(profile.embedding)
            : getBufferFloat32View(profile.embedding);

      if (!profileEmbedding?.length) continue;

      const similarity = speakerEmbeddings.cosineSimilarity(embedding, profileEmbedding);
      if (similarity > bestSimilarity) {
        secondBestSimilarity = bestSimilarity;
        bestSimilarity = similarity;
        bestProfile = profile;
      } else if (similarity > secondBestSimilarity) {
        secondBestSimilarity = similarity;
      }
    }

    if (!bestProfile) return null;
    const threshold = bestProfile.strictMatch ? AD_HOC_PROFILE_MATCH_THRESHOLD : MATCH_THRESHOLD;
    const margin = bestProfile.strictMatch ? AD_HOC_PROFILE_MATCH_MARGIN : MATCH_MARGIN;
    return bestSimilarity >= threshold && bestSimilarity - secondBestSimilarity >= margin
      ? bestProfile
      : null;
  }

  _resolveSpeakerForEmbedding(embedding, options = {}) {
    const resolved = this._matchOrCreateSpeaker(embedding, options);
    if (
      options.segment &&
      this.currentSegmentSpeakerId &&
      resolved.speakerId !== this.currentSegmentSpeakerId
    ) {
      this._logGate("rejudged", { liveWindowSpeaker: this.currentSegmentSpeakerId });
    }
    // A held voice can turn out to be a speaker confirmed without it: by a
    // stored profile, or once that speaker's centroid has moved. Only a finished
    // segment can send its lines along.
    if (options.segment && resolved.speakerId && this._candidates.length > 0) {
      resolved.backfill = [
        ...resolved.backfill,
        ...(resolved.forced
          ? this._takeCandidateWindows(embedding)
          : this._takeWindowsOfCandidatesMatching(resolved.speakerId)),
      ].sort((left, right) => left.startTime - right.startTime);
    }
    return resolved;
  }

  _matchOrCreateSpeaker(embedding, options) {
    const { updateCentroid = false, segment = null } = options;

    // Live windows and finished segments both evaluate the current embedding so
    // back-to-back speakers without a long VAD pause can switch mid-stream.
    // Only an ungated live turn whose active speaker still clears AUTO_MATCH_THRESHOLD
    // stays sticky against minor intra-turn drift.
    let speakerId = this._findTransientMatch(embedding);
    let forced = false;
    let stickyMatch = false;
    if (
      !speakerId &&
      !segment &&
      !this.gated &&
      this.currentSegmentSpeakerId &&
      !this.currentSegmentForced
    ) {
      const activeCentroid = this.transientEmbeddings.get(this.currentSegmentSpeakerId);
      if (
        activeCentroid &&
        speakerEmbeddings.cosineSimilarity(embedding, activeCentroid) >= AUTO_MATCH_THRESHOLD
      ) {
        speakerId = this.currentSegmentSpeakerId;
        stickyMatch = true;
      }
    }
    const weakMatch =
      !stickyMatch &&
      speakerId &&
      this.gated &&
      speakerEmbeddings.cosineSimilarity(embedding, this.transientEmbeddings.get(speakerId)) <
        MATCH_THRESHOLD;
    const matchedProfile = !speakerId || weakMatch ? this._findStoredProfileMatch(embedding) : null;
    if (matchedProfile) {
      speakerId = this._findTransientSpeakerForProfile(matchedProfile.id);
      if (!speakerId) {
        ({ speakerId, forced } = this._assignOrForceCluster(embedding));
      } else if (updateCentroid) {
        this._updateCentroid(speakerId, embedding);
      }

      // A forced at-cap fold lands on someone else's cluster — retagging it
      // with the overflow speaker's profile would erase the original identity
      // and keep capturing this voice via the profile lookup even after the
      // cap rises.
      if (forced) {
        return {
          speakerId,
          displayName: this.transientDisplayNames.get(speakerId) || null,
          forced,
          backfill: [],
        };
      }

      this.transientProfileIds.set(speakerId, matchedProfile.id);
      this.transientDisplayNames.set(speakerId, matchedProfile.display_name);
      return {
        speakerId,
        displayName: matchedProfile.display_name,
        forced,
        backfill: [],
      };
    }

    if (speakerId) {
      // At the cap the label is only a fallback until the final embedding
      // actually matches it; otherwise the next cap increase inherits a mixed voice.
      // A weak match there is as likely an overflow voice as the same one drifting.
      const labelOnly = forced || (weakMatch && this.transientEmbeddings.size >= this.maxSpeakers);
      if (updateCentroid && (!labelOnly || this._foldedVoiceMatches(embedding, speakerId))) {
        this._updateCentroid(speakerId, embedding);
      }
      return {
        speakerId,
        displayName: this.transientDisplayNames.get(speakerId) || null,
        forced,
        backfill: [],
      };
    }

    // The first voice needs no gate, and at the cap there is no new speaker to
    // hold a voice for: it is folded onto the nearest one, as without the gate.
    if (
      this.gated &&
      this.transientEmbeddings.size > 0 &&
      this.transientEmbeddings.size < this.maxSpeakers
    ) {
      // Live windows are too short to judge a new voice, so only finished
      // segments add evidence.
      return segment
        ? this._holdAsCandidate(embedding, segment)
        : { speakerId: null, displayName: null, forced: false, backfill: [] };
    }

    ({ speakerId, forced } = this._assignOrForceCluster(embedding));

    return {
      speakerId,
      displayName: this.transientDisplayNames.get(speakerId) || null,
      forced,
      backfill: [],
    };
  }

  // Joining a speaker from the cap takes the ungated threshold: the gate's looser
  // one is for a voice drifting from itself, not for one folded onto another.
  _foldedVoiceMatches(embedding, speakerId) {
    if (this._findTransientMatch(embedding) !== speakerId) return false;
    const similarity = speakerEmbeddings.cosineSimilarity(
      embedding,
      this.transientEmbeddings.get(speakerId)
    );
    if (similarity < MATCH_THRESHOLD) return false;
    const profile = this._findStoredProfileMatch(embedding);
    return !profile || this.transientProfileIds.get(speakerId) === profile.id;
  }

  _takeCandidateWindows(embedding) {
    const candidate = this._findCandidateMatch(embedding);
    if (!candidate) return [];
    this._removeCandidate(candidate);
    this._logGate("folded at the cap", { lines: candidate.windows.length });
    return candidate.windows;
  }

  _takeWindowsOfCandidatesMatching(speakerId) {
    const windows = [];
    for (const candidate of this._candidates) {
      if (this._findTransientMatch(candidate.centroid) !== speakerId) continue;
      this._removeCandidate(candidate);
      this._logGate("absorbed", { speakerId, lines: candidate.windows.length });
      windows.push(...candidate.windows);
    }
    return windows;
  }

  _holdAsCandidate(embedding, segment) {
    let candidate = this._findCandidateMatch(embedding);
    if (candidate) {
      candidate.centroid = addToRunningMean(candidate.centroid, candidate.count, embedding);
      candidate.count += 1;
    } else {
      if (this._candidates.length >= MAX_CANDIDATES) this._dropWeakestCandidate();
      candidate = {
        centroid: l2NormalizeEmbedding(embedding),
        count: 1,
        seconds: 0,
        windows: [],
      };
      this._candidates.push(candidate);
    }
    candidate.seconds += segment.seconds;

    const absorbedInto = this._findTransientMatch(candidate.centroid);
    if (absorbedInto) {
      this._updateCentroid(absorbedInto, candidate.centroid);
      this._removeCandidate(candidate);
      this._logGate("absorbed", { speakerId: absorbedInto, lines: candidate.windows.length });
      return {
        speakerId: absorbedInto,
        displayName: this.transientDisplayNames.get(absorbedInto) || null,
        forced: false,
        backfill: candidate.windows,
      };
    }

    if (this._candidateHasEnoughEvidence(candidate, segment.seconds)) {
      // The centroid is the mean of every segment heard, and is weighted as such.
      const speakerId = this._assignSpeakerId(candidate.centroid, candidate.count);
      this._removeCandidate(candidate);
      this._logGate("promoted", {
        speakerId,
        segments: candidate.count,
        seconds: candidate.seconds.toFixed(1),
        lines: candidate.windows.length,
      });
      return { speakerId, displayName: null, forced: false, backfill: candidate.windows };
    }

    const { seconds: _seconds, ...window } = segment;
    candidate.windows.push(this.currentSegmentSpeakerId ? { ...window, rejudged: true } : window);
    this._logGate("held", {
      segments: candidate.count,
      seconds: candidate.seconds.toFixed(1),
      nearest: this._nearestTransientSimilarity(embedding),
    });
    return { speakerId: null, displayName: null, forced: false, backfill: [] };
  }

  _findCandidateMatch(embedding) {
    let bestCandidate = null;
    let bestSimilarity = -Infinity;
    for (const candidate of this._candidates) {
      const similarity = speakerEmbeddings.cosineSimilarity(embedding, candidate.centroid);
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestCandidate = candidate;
      }
    }
    return bestSimilarity >= this.candidateRule.matchThreshold ? bestCandidate : null;
  }

  _candidateHasEnoughEvidence(candidate, segmentSeconds) {
    const { minSegments, minSeconds, soloSeconds } = this.candidateRule;
    return (
      (candidate.count >= minSegments && candidate.seconds >= minSeconds) ||
      segmentSeconds >= soloSeconds
    );
  }

  _dropWeakestCandidate() {
    let weakest = this._candidates[0];
    for (const candidate of this._candidates) {
      if (candidate.seconds < weakest.seconds) weakest = candidate;
    }
    this._removeCandidate(weakest);
    this._logGate("dropped", { segments: weakest.count, lines: weakest.windows.length });
  }

  // The gate decides who a line belongs to and says nothing on screen while it
  // holds a voice, so its decisions are the only trace of a wrong label.
  _logGate(decision, details) {
    debugLogger.debug("Live speaker gate", {
      decision,
      ...details,
      candidates: this._candidates.length,
      speakers: this.transientEmbeddings.size,
    });
  }

  _nearestTransientSimilarity(embedding) {
    const nearest = this._findNearestTransient(embedding);
    if (!nearest) return null;
    const centroid = this.transientEmbeddings.get(nearest);
    return `${nearest} ${speakerEmbeddings.cosineSimilarity(embedding, centroid).toFixed(3)}`;
  }

  _removeCandidate(candidate) {
    this._candidates = this._candidates.filter((other) => other !== candidate);
  }

  _assignOrForceCluster(embedding) {
    if (this.transientEmbeddings.size >= this.maxSpeakers) {
      const nearest = this._findNearestTransient(embedding);
      if (nearest) {
        // Label only — never fold the embedding into the centroid. At-cap
        // overflow is usually a different voice, and a polluted centroid would
        // keep capturing it even after the cap rises (participants added
        // mid-meeting).
        return { speakerId: nearest, forced: true };
      }
    }
    return { speakerId: this._assignSpeakerId(embedding), forced: false };
  }

  _findNearestTransient(embedding) {
    let bestSpeakerId = null;
    let bestSimilarity = -Infinity;
    for (const [speakerId, centroid] of this._eligibleSpeakers()) {
      const similarity = speakerEmbeddings.cosineSimilarity(embedding, centroid);
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestSpeakerId = speakerId;
      }
    }
    return bestSpeakerId;
  }

  _findTransientSpeakerForProfile(profileId) {
    for (const [speakerId] of this._eligibleSpeakers()) {
      if (this.transientProfileIds.get(speakerId) === profileId) {
        return speakerId;
      }
    }

    return null;
  }

  // Cluster ids double as the transcript's speaker labels. Ids freed by a
  // recluster merge are never reused: durable state (note speaker mappings,
  // the renderer's name map) may still reference them, and a recycled id would
  // let a new voice inherit the previous person's identity.
  _assignSpeakerId(embedding, count = 1) {
    const speakerId = `speaker_${this.nextLiveIndex}`;
    this.nextLiveIndex += 1;
    this.transientEmbeddings.set(speakerId, l2NormalizeEmbedding(embedding));
    this.transientCounts.set(speakerId, count);
    return speakerId;
  }

  _updateCentroid(speakerId, embedding) {
    const centroid = this.transientEmbeddings.get(speakerId);
    if (!centroid) {
      return;
    }

    const count = this.transientCounts.get(speakerId) || 1;
    this.transientEmbeddings.set(speakerId, addToRunningMean(centroid, count, embedding));
    this.transientCounts.set(speakerId, count + 1);
  }
}

const instance = new LiveSpeakerIdentifier();
module.exports = instance;
module.exports.LiveSpeakerIdentifier = LiveSpeakerIdentifier;
module.exports.readInputMetadata = readInputMetadata;
module.exports.matchVadStateOutput = matchVadStateOutput;
module.exports.CANDIDATE_MIN_SEGMENTS = CANDIDATE_MIN_SEGMENTS;
module.exports.CANDIDATE_MIN_SECONDS = CANDIDATE_MIN_SECONDS;
module.exports.CANDIDATE_SOLO_SECONDS = CANDIDATE_SOLO_SECONDS;
module.exports.MAX_CANDIDATES = MAX_CANDIDATES;
module.exports.AUTO_MATCH_THRESHOLD = AUTO_MATCH_THRESHOLD;
