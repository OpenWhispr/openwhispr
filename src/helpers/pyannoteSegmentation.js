// Pure, Electron-free pyannote-segmentation-3.0 powerset decoding,
// overlap-excluded clean speech extraction, turn boundary detection,
// constrained 1-to-1 (cannot-link) local-to-global speaker matching,
// and average-linkage cosine AHC clustering.

const SAMPLE_RATE = 16000;
const WINDOW_SECONDS = 10.0;
const WINDOW_SAMPLES = SAMPLE_RATE * WINDOW_SECONDS;
const NUM_LOCAL_SPEAKERS = 3;
const NUM_POWERSET_CLASSES = 7;
const NUM_FRAMES = 589;
// Exact pyannote/segmentation-3.0 SincNet receptive field timing (270 samples/frame).
const FRAME_STEP_S = 270 / SAMPLE_RATE; // 0.016875s
const FRAME_DURATION_S = 0.0619375;
const FRAME_OFFSET_S = FRAME_DURATION_S / 2;

// Powerset classes: 0=silence, 1=s0, 2=s1, 3=s2, 4=s0+s1, 5=s0+s2, 6=s1+s2
const POWERSET_MEMBERS = Object.freeze([
  Object.freeze([]),
  Object.freeze([0]),
  Object.freeze([1]),
  Object.freeze([2]),
  Object.freeze([0, 1]),
  Object.freeze([0, 2]),
  Object.freeze([1, 2]),
]);

function frameToStartSec(frameIndex, windowStartSec = 0) {
  return windowStartSec + frameIndex * FRAME_STEP_S;
}

function frameToCenterSec(frameIndex, windowStartSec = 0) {
  return windowStartSec + FRAME_OFFSET_S + frameIndex * FRAME_STEP_S;
}

function frameToEndSec(frameIndex, windowStartSec = 0) {
  return windowStartSec + (frameIndex + 1) * FRAME_STEP_S;
}

function secToFrameIndex(sec, windowStartSec = 0, numFrames = NUM_FRAMES) {
  const rel = sec - windowStartSec;
  if (rel <= 0) return 0;
  return Math.min(numFrames, Math.max(0, Math.round(rel / FRAME_STEP_S)));
}

function l2Normalize(vec) {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] / norm;
  }
  return out;
}

function defaultCosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Decode a single 10s pyannote-segmentation-3.0 output slice of shape [numFrames, 7]
 * (flattened Float32Array) into per-frame speaker classes and overlap masks.
 */
function decodePowersetWindow(logits, numFrames = NUM_FRAMES, offset = 0) {
  const classes = new Uint8Array(numFrames);
  const singleSpeaker = new Int8Array(numFrames);
  const overlapMask = new Uint8Array(numFrames);
  const activeCounts = [0, 0, 0];
  const cleanCounts = [0, 0, 0];

  for (let t = 0; t < numFrames; t += 1) {
    const base = offset + t * NUM_POWERSET_CLASSES;
    let bestClass = 0;
    let bestVal = logits[base];
    for (let c = 1; c < NUM_POWERSET_CLASSES; c += 1) {
      const v = logits[base + c];
      if (v > bestVal) {
        bestVal = v;
        bestClass = c;
      }
    }
    classes[t] = bestClass;
    if (bestClass >= 1 && bestClass <= 3) {
      const spk = bestClass - 1;
      singleSpeaker[t] = spk;
      activeCounts[spk] += 1;
      cleanCounts[spk] += 1;
    } else if (bestClass >= 4) {
      singleSpeaker[t] = -1;
      overlapMask[t] = 1;
      const members = POWERSET_MEMBERS[bestClass];
      for (let m = 0; m < members.length; m += 1) {
        activeCounts[members[m]] += 1;
      }
    } else {
      singleSpeaker[t] = -1;
    }
  }

  return {
    classes,
    singleSpeaker,
    overlapMask,
    activeCounts,
    cleanCounts,
    numFrames,
    frameStepSec: FRAME_STEP_S,
    frameOffsetSec: FRAME_OFFSET_S,
  };
}

/**
 * Extract overlap-excluded clean 16 kHz audio for each locally active speaker k in {0, 1, 2}.
 * Excluding frames where 2+ speakers overlap prevents multi-voice centroid collapse.
 */
function extractCleanSpeakerAudio(
  samples16k,
  decoded,
  { minCleanSeconds = 0.5, maxSeconds = 8.0, sampleRate = SAMPLE_RATE } = {}
) {
  const result = new Map();
  const minCleanSamples = Math.round(minCleanSeconds * sampleRate);
  const maxSamples = Math.round(maxSeconds * sampleRate);
  const { singleSpeaker, numFrames, activeCounts, cleanCounts } = decoded;

  for (let spk = 0; spk < NUM_LOCAL_SPEAKERS; spk += 1) {
    if (cleanCounts[spk] === 0) continue;

    // Collect contiguous clean frame runs for this local speaker.
    const runs = [];
    let runStart = -1;
    for (let t = 0; t <= numFrames; t += 1) {
      const match = t < numFrames && singleSpeaker[t] === spk;
      if (match && runStart < 0) {
        runStart = t;
      } else if (!match && runStart >= 0) {
        const startSample = Math.max(0, Math.round(runStart * FRAME_STEP_S * sampleRate));
        const endSample = Math.min(samples16k.length, Math.round(t * FRAME_STEP_S * sampleRate));
        if (endSample > startSample) {
          runs.push({ startSample, endSample, len: endSample - startSample });
        }
        runStart = -1;
      }
    }

    let totalCleanSamples = 0;
    for (const r of runs) totalCleanSamples += r.len;
    if (totalCleanSamples < minCleanSamples) continue;

    // Prefer longest contiguous runs first when capping at maxSeconds, then keep chronological order.
    let selected = runs;
    if (totalCleanSamples > maxSamples) {
      const byLen = [...runs].sort((a, b) => b.len - a.len);
      selected = [];
      let kept = 0;
      for (const r of byLen) {
        if (kept >= maxSamples) break;
        const take = Math.min(r.len, maxSamples - kept);
        selected.push({ startSample: r.startSample, endSample: r.startSample + take, len: take });
        kept += take;
      }
      selected.sort((a, b) => a.startSample - b.startSample);
    }

    let outLen = 0;
    for (const r of selected) outLen += r.len;
    const merged = new Float32Array(outLen);
    let offset = 0;
    for (const r of selected) {
      merged.set(samples16k.subarray(r.startSample, r.endSample), offset);
      offset += r.len;
    }

    result.set(spk, {
      samples: merged,
      cleanSeconds: totalCleanSamples / sampleRate,
      totalSeconds: activeCounts[spk] * FRAME_STEP_S,
      runs: selected.length,
    });
  }

  return result;
}

/**
 * Convert frame-level decoded powerset output into smoothed single-speaker turns
 * and turn-change / silence boundaries within [sliceStartSec, sliceEndSec].
 */
function extractTurnsFromDecoded(
  decoded,
  windowStartSec = 0,
  {
    sliceStartSec = windowStartSec,
    sliceEndSec = windowStartSec + WINDOW_SECONDS,
    minDurationOn = 0.25,
    minDurationOff = 0.35,
    silenceBoundarySeconds = 0.45,
  } = {}
) {
  const { singleSpeaker, overlapMask, numFrames } = decoded;
  const startFrame = secToFrameIndex(sliceStartSec, windowStartSec, numFrames);
  const endFrame = secToFrameIndex(sliceEndSec, windowStartSec, numFrames);
  if (endFrame <= startFrame) return { turns: [], boundaries: [] };

  // Work on a local copy of frame labels for [startFrame, endFrame).
  const len = endFrame - startFrame;
  const labels = new Int8Array(len);
  const overlaps = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    labels[i] = singleSpeaker[startFrame + i];
    overlaps[i] = overlapMask[startFrame + i];
  }

  // Step 1: Fill brief non-single-speaker gaps (< minDurationOff) between identical speakers.
  const maxGapFrames = Math.round(minDurationOff / FRAME_STEP_S);
  let i = 0;
  while (i < len) {
    if (labels[i] >= 0) {
      i += 1;
      continue;
    }
    const gapStart = i;
    while (i < len && labels[i] < 0) i += 1;
    const gapLen = i - gapStart;
    if (gapStart > 0 && i < len && gapLen <= maxGapFrames && labels[gapStart - 1] === labels[i]) {
      const spk = labels[gapStart - 1];
      for (let k = gapStart; k < i; k += 1) labels[k] = spk;
    }
  }

  // Step 2: Build raw contiguous runs and drop micro-blips (< minDurationOn).
  const minOnFrames = Math.max(1, Math.round(minDurationOn / FRAME_STEP_S));
  const rawTurns = [];
  let t = 0;
  while (t < len) {
    const spk = labels[t];
    if (spk < 0) {
      t += 1;
      continue;
    }
    const runStart = t;
    let hasOverlap = false;
    let cleanFrames = 0;
    while (t < len && labels[t] === spk) {
      if (overlaps[t]) hasOverlap = true;
      else cleanFrames += 1;
      t += 1;
    }
    if (t - runStart < minOnFrames) continue;
    rawTurns.push({
      startFrame: startFrame + runStart,
      endFrame: startFrame + t,
      localSpeaker: spk,
      hasOverlap,
      cleanSeconds: cleanFrames * FRAME_STEP_S,
    });
  }

  // Step 3: Merge adjacent turns of the same speaker separated by <= minDurationOff.
  const merged = [];
  for (const turn of rawTurns) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.localSpeaker === turn.localSpeaker &&
      (turn.startFrame - prev.endFrame) * FRAME_STEP_S <= minDurationOff
    ) {
      prev.endFrame = turn.endFrame;
      prev.hasOverlap = prev.hasOverlap || turn.hasOverlap;
      prev.cleanSeconds += turn.cleanSeconds;
    } else {
      merged.push({ ...turn });
    }
  }

  const turns = merged.map((turn) => ({
    startSec: Math.max(sliceStartSec, frameToStartSec(turn.startFrame, windowStartSec)),
    endSec: Math.min(sliceEndSec, frameToEndSec(turn.endFrame - 1, windowStartSec)),
    localSpeaker: turn.localSpeaker,
    hasOverlap: turn.hasOverlap,
    cleanSeconds: turn.cleanSeconds,
  }));

  // Step 4: Extract turn boundaries (speaker switches or notable silence gaps).
  const boundaries = [];
  for (let idx = 1; idx < turns.length; idx += 1) {
    const prev = turns[idx - 1];
    const next = turns[idx];
    const gapSec = Math.max(0, next.startSec - prev.endSec);
    if (prev.localSpeaker !== next.localSpeaker) {
      boundaries.push({
        boundarySec: (prev.endSec + next.startSec) / 2,
        reason: "speaker_change",
        prevLocalSpeaker: prev.localSpeaker,
        nextLocalSpeaker: next.localSpeaker,
      });
    } else if (gapSec >= silenceBoundarySeconds) {
      boundaries.push({
        boundarySec: prev.endSec + gapSec / 2,
        reason: "silence",
        prevLocalSpeaker: prev.localSpeaker,
        nextLocalSpeaker: next.localSpeaker,
      });
    }
  }

  return { turns, boundaries };
}

/**
 * Exact 1-to-1 optimal assignment (cannot-link constraint) mapping K <= 3 local speakers
 * to distinct global speaker centroids. Two local speakers in the same window are never
 * assigned to the same global speaker ID.
 */
function assignLocalToGlobalSpeakers(
  localEmbeddings,
  globalCentroids,
  similarityFn = defaultCosineSimilarity,
  { matchThreshold = 0.52, margin = 0.03, highConfidenceBypassMargin = 0.72 } = {}
) {
  const localIds = [...localEmbeddings.keys()].sort((a, b) => a - b);
  const globalIds = [...globalCentroids.keys()];
  const result = new Map();

  if (localIds.length === 0) return result;
  if (globalIds.length === 0) {
    for (const localId of localIds) {
      result.set(localId, { speakerId: null, similarity: 0, secondBestSimilarity: 0 });
    }
    return result;
  }

  // Compute K x M similarity matrix.
  const K = localIds.length;
  const M = globalIds.length;
  const simMatrix = Array.from({ length: K }, (_, ki) => {
    const emb = localEmbeddings.get(localIds[ki]);
    return globalIds.map((gid) => similarityFn(emb, globalCentroids.get(gid)));
  });

  // For each local speaker, find best and second-best global similarities for margin checks.
  const topStats = simMatrix.map((row) => {
    let best = -Infinity;
    let second = -Infinity;
    for (let j = 0; j < row.length; j += 1) {
      if (row[j] > best) {
        second = best;
        best = row[j];
      } else if (row[j] > second) {
        second = row[j];
      }
    }
    return {
      best: best === -Infinity ? 0 : best,
      second: second === -Infinity ? 0 : second,
    };
  });

  // Exact branch-and-bound / enumeration over K <= 3 local speakers.
  // Each local speaker chooses either an eligible global index j (sim >= matchThreshold)
  // not taken by another local speaker, or -1 (unmatched).
  // Maximize: primary = total matched score (with small bonus per valid match to prefer
  // matching more speakers when scores are valid).
  let bestScore = -1;
  let bestAssignment = new Array(K).fill(-1);
  const current = new Array(K).fill(-1);
  const usedGlobal = new Set();

  // Prune candidate global speakers per local speaker to top K+1 eligible globals (for speed when M is large).
  const candidatesPerLocal = simMatrix.map((row) => {
    const eligible = [];
    for (let j = 0; j < M; j += 1) {
      if (row[j] >= matchThreshold) eligible.push({ j, sim: row[j] });
    }
    eligible.sort((a, b) => b.sim - a.sim);
    return eligible.slice(0, Math.max(K + 1, 4));
  });

  function search(idx, score) {
    if (idx === K) {
      if (score > bestScore) {
        bestScore = score;
        bestAssignment = current.slice();
      }
      return;
    }
    // Option A: assign to an eligible unused global speaker
    for (const { j, sim } of candidatesPerLocal[idx]) {
      if (usedGlobal.has(j)) continue;
      usedGlobal.add(j);
      current[idx] = j;
      search(idx + 1, score + sim);
      usedGlobal.delete(j);
    }
    // Option B: leave unmatched
    current[idx] = -1;
    search(idx + 1, score);
  }

  search(0, 0);

  for (let ki = 0; ki < K; ki += 1) {
    const localId = localIds[ki];
    const assignedJ = bestAssignment[ki];
    if (assignedJ < 0) {
      result.set(localId, {
        speakerId: null,
        similarity: topStats[ki].best,
        secondBestSimilarity: topStats[ki].second,
      });
      continue;
    }

    const sim = simMatrix[ki][assignedJ];
    // For single-speaker windows (K === 1), enforce margin against runner-up unless high confidence.
    if (
      K === 1 &&
      M > 1 &&
      sim < highConfidenceBypassMargin &&
      sim - topStats[ki].second < margin
    ) {
      result.set(localId, {
        speakerId: null,
        similarity: sim,
        secondBestSimilarity: topStats[ki].second,
      });
      continue;
    }

    result.set(localId, {
      speakerId: globalIds[assignedJ],
      similarity: sim,
      secondBestSimilarity: topStats[ki].second,
    });
  }

  return result;
}

/**
 * Agglomerative Hierarchical Clustering using cosine distance d(a, b) = max(0, 1 - cos(a, b)).
 * Defaults to complete linkage (matching sherpa-onnx's FastClustering HCLUST_METHOD_COMPLETE
 * and diarizationPolicy.js's 0.60 - 0.70 threshold calibration).
 * Returns an array of integer cluster IDs [0..C-1] aligned with `embeddings`.
 */
function clusterEmbeddingsAHC(
  embeddings,
  { threshold = 0.6, maxClusters = null, linkage = "complete" } = {}
) {
  const n = embeddings.length;
  if (n === 0) return [];
  if (n === 1) return [0];

  const normed = embeddings.map(l2Normalize);

  // Precompute upper-triangular pairwise cosine distances in a flat Float32Array.
  const dist = new Float32Array(n * n);
  for (let i = 0; i < n; i += 1) {
    const a = normed[i];
    for (let j = i + 1; j < n; j += 1) {
      const b = normed[j];
      let dot = 0;
      for (let d = 0; d < a.length; d += 1) dot += a[d] * b[d];
      const dVal = Math.max(0, 1 - dot);
      dist[i * n + j] = dVal;
      dist[j * n + i] = dVal;
    }
  }

  // Active clusters: each holds its representative index, size, and member indices.
  const active = [];
  for (let i = 0; i < n; i += 1) {
    active.push({ id: i, size: 1, members: [i] });
  }

  // Maintain average linkage distance matrix indexed by active cluster id (reusing slot of merged cluster).
  while (active.length > 1) {
    let bestA = -1;
    let bestB = -1;
    let bestDist = Infinity;

    for (let a = 0; a < active.length; a += 1) {
      const rowOff = active[a].id * n;
      for (let b = a + 1; b < active.length; b += 1) {
        const dVal = dist[rowOff + active[b].id];
        if (dVal < bestDist) {
          bestDist = dVal;
          bestA = a;
          bestB = b;
        }
      }
    }

    const mustStopByThreshold =
      bestDist > threshold && (maxClusters == null || active.length <= maxClusters);
    if (mustStopByThreshold) break;

    const clusterA = active[bestA];
    const clusterB = active[bestB];
    const sizeA = clusterA.size;
    const sizeB = clusterB.size;
    const newSize = sizeA + sizeB;
    const idA = clusterA.id;
    const idB = clusterB.id;

    // Complete linkage (default, matching sherpa-onnx HCLUST_METHOD_COMPLETE):
    // d(A U B, C) = max(d(A, C), d(B, C)); average linkage (UPGMA) when requested.
    const useAverage = linkage === "average";
    for (let c = 0; c < active.length; c += 1) {
      if (c === bestA || c === bestB) continue;
      const idC = active[c].id;
      const dAC = dist[idA * n + idC];
      const dBC = dist[idB * n + idC];
      const updated = useAverage ? (sizeA * dAC + sizeB * dBC) / newSize : Math.max(dAC, dBC);
      dist[idA * n + idC] = updated;
      dist[idC * n + idA] = updated;
    }

    clusterA.size = newSize;
    for (const m of clusterB.members) clusterA.members.push(m);
    active.splice(bestB, 1);
  }

  // Order clusters deterministically by earliest member index.
  active.sort((a, b) => Math.min(...a.members) - Math.min(...b.members));
  const labels = new Array(n);
  for (let cIdx = 0; cIdx < active.length; cIdx += 1) {
    for (const m of active[cIdx].members) labels[m] = cIdx;
  }
  return labels;
}

module.exports = {
  SAMPLE_RATE,
  WINDOW_SECONDS,
  WINDOW_SAMPLES,
  NUM_LOCAL_SPEAKERS,
  NUM_POWERSET_CLASSES,
  NUM_FRAMES,
  FRAME_STEP_S,
  FRAME_DURATION_S,
  FRAME_OFFSET_S,
  POWERSET_MEMBERS,
  frameToStartSec,
  frameToCenterSec,
  frameToEndSec,
  secToFrameIndex,
  l2Normalize,
  defaultCosineSimilarity,
  decodePowersetWindow,
  extractCleanSpeakerAudio,
  extractTurnsFromDecoded,
  assignLocalToGlobalSpeakers,
  clusterEmbeddingsAHC,
};
