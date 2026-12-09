const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SAMPLE_RATE,
  NUM_FRAMES,
  NUM_POWERSET_CLASSES,
  FRAME_STEP_S,
  decodePowersetWindow,
  extractCleanSpeakerAudio,
  extractTurnsFromDecoded,
  assignLocalToGlobalSpeakers,
  clusterEmbeddingsAHC,
} = require("../../src/helpers/pyannoteSegmentation");

function makeLogits(frameClassFn, numFrames = NUM_FRAMES) {
  const logits = new Float32Array(numFrames * NUM_POWERSET_CLASSES);
  logits.fill(-5);
  for (let t = 0; t < numFrames; t += 1) {
    const c = frameClassFn(t);
    logits[t * NUM_POWERSET_CLASSES + c] = 5;
  }
  return logits;
}

test("decodePowersetWindow separates single-speaker frames from overlap frames", () => {
  // 0..99: silence, 100..249: s0 (class 1), 250..299: s0+s1 overlap (class 4), 300..499: s1 (class 2)
  const logits = makeLogits((t) => {
    if (t < 100) return 0;
    if (t < 250) return 1;
    if (t < 300) return 4;
    if (t < 500) return 2;
    return 0;
  });

  const decoded = decodePowersetWindow(logits);
  assert.equal(decoded.cleanCounts[0], 150);
  assert.equal(decoded.cleanCounts[1], 200);
  assert.equal(decoded.cleanCounts[2], 0);
  assert.equal(decoded.activeCounts[0], 200); // 150 clean + 50 overlap
  assert.equal(decoded.activeCounts[1], 250); // 200 clean + 50 overlap
  assert.equal(decoded.overlapMask[260], 1);
  assert.equal(decoded.singleSpeaker[260], -1);
  assert.equal(decoded.singleSpeaker[120], 0);
  assert.equal(decoded.singleSpeaker[350], 1);
});

test("extractCleanSpeakerAudio excludes overlapped frames from speaker audio", () => {
  const samples = new Float32Array(SAMPLE_RATE * 10);
  // Tag every sample with its second index so we can confirm overlap frames are excluded.
  for (let i = 0; i < samples.length; i += 1) samples[i] = i / SAMPLE_RATE;

  // s0 clean: frames 0..199 (~3.37s), overlap s0+s1: frames 200..299 (~1.69s), s1 clean: frames 300..549 (~4.22s)
  const logits = makeLogits((t) => {
    if (t < 200) return 1;
    if (t < 300) return 4;
    if (t < 550) return 2;
    return 0;
  });
  const decoded = decodePowersetWindow(logits);
  const extracted = extractCleanSpeakerAudio(samples, decoded, { minCleanSeconds: 0.5 });

  assert.equal(extracted.size, 2);
  const s0 = extracted.get(0);
  const s1 = extracted.get(1);
  assert.ok(s0.cleanSeconds > 3.0 && s0.cleanSeconds < 3.6);
  assert.ok(s1.cleanSeconds > 4.0 && s1.cleanSeconds < 4.5);
  // Every sample in s0 must precede overlap start (~200 * FRAME_STEP_S)
  const overlapStartSec = 200 * FRAME_STEP_S;
  const overlapEndSec = 300 * FRAME_STEP_S;
  assert.ok(s0.samples[s0.samples.length - 1] <= overlapStartSec + 0.01);
  assert.ok(s1.samples[0] >= overlapEndSec - 0.01);
});

test("extractTurnsFromDecoded detects back-to-back speaker change with 0ms silence", () => {
  // s0 speaks frames 0..249 (~4.2s), s1 immediately starts at frame 250..549 (~5.0s) — ZERO silence!
  const logits = makeLogits((t) => (t < 250 ? 1 : t < 550 ? 2 : 0));
  const decoded = decodePowersetWindow(logits);
  const { turns, boundaries } = extractTurnsFromDecoded(decoded, 10.0, {
    sliceStartSec: 10.0,
    sliceEndSec: 20.0,
  });

  assert.equal(turns.length, 2);
  assert.equal(turns[0].localSpeaker, 0);
  assert.equal(turns[1].localSpeaker, 1);
  assert.equal(boundaries.length, 1);
  assert.equal(boundaries[0].reason, "speaker_change");
  assert.equal(boundaries[0].prevLocalSpeaker, 0);
  assert.equal(boundaries[0].nextLocalSpeaker, 1);
  const expectedBoundary = 10.0 + 250 * FRAME_STEP_S;
  assert.ok(Math.abs(boundaries[0].boundarySec - expectedBoundary) < 0.05);
});

test("assignLocalToGlobalSpeakers enforces cannot-link constraint between concurrent local speakers", () => {
  // Suppose only speaker_0 exists globally, and two local speakers appear in the same window.
  // Both clear 0.52 against speaker_0 (e.g. similar voices 0.85 and 0.58), but cannot-link must
  // assign ONLY the stronger match (local 0) to speaker_0 and leave local 1 unmatched (new voice)!
  const g0 = new Float32Array([1, 0, 0]);
  const l0 = new Float32Array([0.95, 0.31, 0]); // cos ~0.95 with g0
  const l1 = new Float32Array([0.6, 0.8, 0]); // cos = 0.60 with g0

  const result = assignLocalToGlobalSpeakers(
    new Map([
      [0, l0],
      [1, l1],
    ]),
    new Map([["speaker_0", g0]]),
    undefined,
    { matchThreshold: 0.52 }
  );

  assert.equal(result.get(0).speakerId, "speaker_0");
  assert.equal(result.get(1).speakerId, null);
});

test("assignLocalToGlobalSpeakers solves optimal 1-to-1 permutation when speakers swap slots", () => {
  const g0 = new Float32Array([1, 0, 0]);
  const g1 = new Float32Array([0, 1, 0]);
  // In the new rolling window, pyannote permuted local slots: local 0 = g1, local 1 = g0.
  const result = assignLocalToGlobalSpeakers(
    new Map([
      [0, new Float32Array([0.1, 0.99, 0])],
      [1, new Float32Array([0.99, 0.1, 0])],
    ]),
    new Map([
      ["speaker_0", g0],
      ["speaker_1", g1],
    ]),
    undefined,
    { matchThreshold: 0.52 }
  );

  assert.equal(result.get(0).speakerId, "speaker_1");
  assert.equal(result.get(1).speakerId, "speaker_0");
});

test("clusterEmbeddingsAHC separates 3 distinct speaker clusters cleanly", () => {
  const embs = [
    new Float32Array([1.0, 0.05, 0.0]),
    new Float32Array([0.98, 0.1, 0.02]),
    new Float32Array([0.05, 1.0, 0.0]),
    new Float32Array([0.02, 0.99, 0.08]),
    new Float32Array([0.0, 0.05, 1.0]),
    new Float32Array([0.04, 0.0, 0.99]),
  ];

  const labels = clusterEmbeddingsAHC(embs, { threshold: 0.6 });
  assert.equal(new Set(labels).size, 3);
  assert.equal(labels[0], labels[1]);
  assert.equal(labels[2], labels[3]);
  assert.equal(labels[4], labels[5]);
  assert.notEqual(labels[0], labels[2]);
  assert.notEqual(labels[0], labels[4]);
  assert.notEqual(labels[2], labels[4]);
});

test("clusterEmbeddingsAHC uses complete linkage by default so similar same-gender speakers stay separate at 0.60", () => {
  // Two clusters whose average cross-pair cosine similarity is ~0.55 (d ~0.45 < 0.60),
  // while their farthest cross-pair has cosine ~0.35 (d ~0.65 > 0.60).
  // Complete linkage (matching sherpa-onnx HCLUST_METHOD_COMPLETE) keeps them separate,
  // whereas average linkage (UPGMA) collapses both into a single cluster.
  const embs = [
    new Float32Array([1.0, 0.0, 0.0]),
    new Float32Array([0.92, 0.39, 0.0]),
    new Float32Array([0.65, 0.76, 0.0]),
    new Float32Array([0.35, 0.937, 0.0]),
  ];
  const completeLabels = clusterEmbeddingsAHC(embs, { threshold: 0.6 });
  assert.equal(new Set(completeLabels).size, 2);
  assert.equal(completeLabels[0], completeLabels[1]);
  assert.equal(completeLabels[2], completeLabels[3]);
  assert.notEqual(completeLabels[0], completeLabels[2]);

  const averageLabels = clusterEmbeddingsAHC(embs, { threshold: 0.6, linkage: "average" });
  assert.equal(new Set(averageLabels).size, 1);
});
