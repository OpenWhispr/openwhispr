const test = require("node:test");
const assert = require("node:assert/strict");

const {
  DEFAULT_CLUSTER_THRESHOLD,
  LONG_AUDIO_CLUSTER_THRESHOLD,
  THRESHOLD_RAMP_START_SECONDS,
  THRESHOLD_RAMP_END_SECONDS,
  MIN_CLUSTER_TOTAL_SECONDS,
  clusterThresholdForDuration,
  resolveClusterThreshold,
  dropNegligibleClusters,
  isCollapsedDiarization,
  cutRemoteEcho,
  mergeClustersByVoice,
  matchVoiceToProfile,
  assignProfilesToVoices,
  dropVoicelessClustersOverCap,
  capSpeakerClustersByVoice,
} = require("../../src/helpers/diarizationPolicy");

// The short-audio default is tuned for short recordings; on a 73-minute
// single-mic voice memo one speaker's embeddings spread past it and clustering
// stopped merging at 46 "speakers". The threshold must grow with duration.
test("short audio keeps the sherpa default threshold", () => {
  assert.equal(clusterThresholdForDuration(0), DEFAULT_CLUSTER_THRESHOLD);
  assert.equal(
    clusterThresholdForDuration(THRESHOLD_RAMP_START_SECONDS),
    DEFAULT_CLUSTER_THRESHOLD
  );
});

test("threshold ramps between the boundaries and is monotonic", () => {
  const mid = clusterThresholdForDuration(
    (THRESHOLD_RAMP_START_SECONDS + THRESHOLD_RAMP_END_SECONDS) / 2
  );
  assert.ok(mid > DEFAULT_CLUSTER_THRESHOLD && mid < LONG_AUDIO_CLUSTER_THRESHOLD);
  assert.ok(
    clusterThresholdForDuration(THRESHOLD_RAMP_START_SECONDS + 60) <= mid,
    "threshold must not decrease with duration"
  );
});

test("hour-plus audio is clamped to the long-audio threshold", () => {
  assert.equal(
    clusterThresholdForDuration(THRESHOLD_RAMP_END_SECONDS),
    LONG_AUDIO_CLUSTER_THRESHOLD
  );
  assert.equal(clusterThresholdForDuration(3 * 3600), LONG_AUDIO_CLUSTER_THRESHOLD);
});

// Too high a threshold is the opposite failure: at 0.72 and above, a
// 20-minute two-person call (#2021) came back as one speaker plus phantoms.
test("the long-audio threshold stays below where #2021's two speakers merged", () => {
  assert.ok(clusterThresholdForDuration(3 * 3600) < 0.72);
});

test("unknown duration falls back to the default threshold", () => {
  assert.equal(clusterThresholdForDuration(NaN), DEFAULT_CLUSTER_THRESHOLD);
  assert.equal(clusterThresholdForDuration(undefined), DEFAULT_CLUSTER_THRESHOLD);
  assert.equal(clusterThresholdForDuration(-5), DEFAULT_CLUSTER_THRESHOLD);
});

test("explicit thresholds accept zero, clamp bounds, and reject non-finite values", () => {
  assert.equal(resolveClusterThreshold(3600, 0), 0);
  assert.equal(resolveClusterThreshold(3600, 2), 1);
  assert.equal(resolveClusterThreshold(3600, -1), 0);
  assert.equal(resolveClusterThreshold(3600, ""), clusterThresholdForDuration(3600));
  assert.equal(resolveClusterThreshold(3600, "not-a-number"), clusterThresholdForDuration(3600));
  assert.equal(resolveClusterThreshold(3600, Infinity), clusterThresholdForDuration(3600));
});

// Every cluster — however tiny — wins at least one sentence in the character-
// proportional merge, so a stray blip becomes a phantom [Speaker N].
test("clusters below the minimum total speaking time are dropped", () => {
  const segments = [
    { start: 0, end: 30, speaker: "speaker_0" },
    { start: 30, end: 30.4, speaker: "speaker_7" },
    { start: 31, end: 60, speaker: "speaker_1" },
    { start: 60, end: 60.3, speaker: "speaker_7" },
  ];
  const kept = dropNegligibleClusters(segments);
  assert.deepEqual(
    kept.map((s) => s.speaker),
    ["speaker_0", "speaker_1"]
  );
});

test("the second-largest cluster survives once its short segments pass the minimum", () => {
  const segments = [
    { start: 0, end: 30, speaker: "speaker_0" },
    { start: 30, end: 30.6, speaker: "speaker_1" },
    { start: 40, end: 40.6, speaker: "speaker_1" },
  ];
  assert.equal(dropNegligibleClusters(segments).length, 3);
});

// `count` segments of `seconds` each, so a fixture can reproduce a cluster's
// measured total speech and mean segment length.
function cluster(speaker, count, seconds) {
  return Array.from({ length: count }, (_, i) => ({
    start: i * 20,
    end: i * 20 + seconds,
    speaker,
  }));
}

const speakersOf = (segments) => [...new Set(segments.map((s) => s.speaker))].sort();

// Measured on a 20-minute two-person Spanish call (#2021): four phantom
// clusters of short backchannels and turn starts, each over the 1 s floor.
test("short-utterance phantom clusters are dropped from a two-person call", () => {
  const segments = [
    ...cluster("speaker_06", 79, 6.46),
    ...cluster("speaker_01", 85, 5.44),
    ...cluster("speaker_00", 23, 1.72),
    ...cluster("speaker_02", 20, 1.57),
    ...cluster("speaker_04", 9, 1.49),
    ...cluster("speaker_03", 2, 0.72),
  ];
  assert.deepEqual(speakersOf(dropNegligibleClusters(segments)), ["speaker_01", "speaker_06"]);
});

// The same call clustered at 0.65: the larger phantom held 5.6 % of the speech
// (59.6 s of 1058.4 s) in segments averaging 1.92 s.
test("a short-segment phantom under 10% of the speech is dropped", () => {
  const segments = [
    ...cluster("speaker_0", 94, 5.77),
    ...cluster("speaker_1", 83, 5.44),
    ...cluster("speaker_2", 31, 1.92),
    ...cluster("speaker_3", 3, 1.7),
  ];
  assert.deepEqual(speakersOf(dropNegligibleClusters(segments)), ["speaker_0", "speaker_1"]);
});

test("a minor third speaker with real turns survives", () => {
  const segments = [
    ...cluster("speaker_0", 80, 6),
    ...cluster("speaker_1", 80, 6),
    ...cluster("speaker_2", 7, 6),
    ...cluster("speaker_3", 20, 1.5),
  ];
  assert.deepEqual(speakersOf(dropNegligibleClusters(segments)), [
    "speaker_0",
    "speaker_1",
    "speaker_2",
  ]);
});

test("a short-turn speaker with a real share of the speech survives", () => {
  const segments = [
    ...cluster("speaker_0", 100, 2),
    ...cluster("speaker_1", 100, 2),
    ...cluster("speaker_2", 40, 2),
  ];
  assert.equal(speakersOf(dropNegligibleClusters(segments)).length, 3);
});

test("the second-largest cluster survives even when it looks like a phantom", () => {
  const segments = [
    ...cluster("speaker_0", 200, 6),
    ...cluster("speaker_1", 20, 1.5),
    ...cluster("speaker_2", 10, 1.5),
  ];
  assert.deepEqual(speakersOf(dropNegligibleClusters(segments)), ["speaker_0", "speaker_1"]);
});

// Forcing two clusters on #2021's call put both real speakers in one cluster
// and kept a phantom for the rest.
test("one cluster holding nearly all the speech is a collapsed run", () => {
  const segments = [...cluster("speaker_01", 165, 6.06), ...cluster("speaker_00", 35, 1.72)];
  assert.equal(isCollapsedDiarization(segments), true);
});

test("a balanced run or a single cluster is not a collapsed run", () => {
  const balanced = [...cluster("speaker_06", 79, 6.46), ...cluster("speaker_01", 85, 5.44)];
  assert.equal(isCollapsedDiarization(balanced), false);
  assert.equal(isCollapsedDiarization(cluster("speaker_0", 50, 6)), false);
  assert.equal(isCollapsedDiarization([]), false);
});

test("a dominant speaker beside someone with real turns is not a collapsed run", () => {
  const lecture = [...cluster("speaker_0", 550, 6), ...cluster("speaker_1", 5, 6)];
  assert.equal(isCollapsedDiarization(lecture), false);
});

test("dropping never empties the result or touches a clean input", () => {
  const allTiny = [
    { start: 0, end: 0.3, speaker: "speaker_0" },
    { start: 1, end: 1.2, speaker: "speaker_1" },
  ];
  assert.deepEqual(dropNegligibleClusters(allTiny), allTiny);

  const clean = [{ start: 0, end: 10, speaker: "speaker_0" }];
  assert.deepEqual(dropNegligibleClusters(clean), clean);
  assert.deepEqual(dropNegligibleClusters([]), []);
  assert.equal(dropNegligibleClusters(null), null);
});

test("minimum speaking time constant is sane", () => {
  assert.ok(MIN_CLUSTER_TOTAL_SECONDS >= 0.5 && MIN_CLUSTER_TOTAL_SECONDS <= 5);
});

// sherpa numbers clusters by first appearance, and on #2021's call the first
// cluster (speaker_00) was a phantom. Protection must follow size, not order.
test("the protected clusters are the largest, whatever order sherpa lists them in", () => {
  const segments = [
    ...cluster("speaker_00", 23, 1.72),
    ...cluster("speaker_01", 85, 5.44),
    ...cluster("speaker_02", 20, 1.57),
    ...cluster("speaker_06", 79, 6.46),
  ];
  assert.deepEqual(speakersOf(dropNegligibleClusters(segments)), ["speaker_01", "speaker_06"]);
});

test("the 1 s floor applies to the protected second-largest cluster", () => {
  const segments = [...cluster("speaker_0", 5, 6), ...cluster("speaker_1", 2, 0.4)];
  assert.deepEqual(speakersOf(dropNegligibleClusters(segments)), ["speaker_0"]);
});

test("a short-segment cluster at exactly 10% of the speech is kept", () => {
  const segments = [
    ...cluster("speaker_0", 45, 10),
    ...cluster("speaker_1", 45, 10),
    ...cluster("speaker_2", 50, 2),
  ];
  assert.equal(speakersOf(dropNegligibleClusters(segments)).length, 3);
});

test("a small cluster is kept from a 3 s mean segment up and dropped below it", () => {
  const withMean = (seconds, count) => [
    ...cluster("speaker_0", 47, 10),
    ...cluster("speaker_1", 47, 10),
    ...cluster("speaker_2", count, seconds),
  ];
  assert.equal(speakersOf(dropNegligibleClusters(withMean(3, 20))).length, 3);
  assert.equal(speakersOf(dropNegligibleClusters(withMean(4, 15))).length, 3);
  assert.equal(speakersOf(dropNegligibleClusters(withMean(2.5, 20))).length, 2);
});

// Documented cost of the phantom rule when it isn't given voices: by duration
// alone, a real third participant with under 10 % of the speech in short turns
// looks like a phantom.
const QUIET_THIRD_PARTICIPANT = [
  ...cluster("speaker_0", 60, 7.5),
  ...cluster("speaker_1", 60, 7.5),
  ...cluster("speaker_2", 34, 2.8),
];

test("characterization: a quiet third participant in short turns is dropped", () => {
  assert.deepEqual(speakersOf(dropNegligibleClusters(QUIET_THIRD_PARTICIPANT)), [
    "speaker_0",
    "speaker_1",
  ]);
});

test("a quiet third participant with a voice of their own is kept", () => {
  const voiced = new Set(["speaker_0", "speaker_1", "speaker_2"]);
  assert.equal(
    dropNegligibleClusters(QUIET_THIRD_PARTICIPANT, { voiced }),
    QUIET_THIRD_PARTICIPANT
  );
});

test("a cluster under the 1 s floor is dropped even with a voice", () => {
  const segments = [...cluster("speaker_0", 10, 10), { start: 500, end: 500.5, speaker: "blip" }];
  const kept = dropNegligibleClusters(segments, { voiced: new Set(["speaker_0", "blip"]) });
  assert.deepEqual(speakersOf(kept), ["speaker_0"]);
});

test("with one protected cluster, a sliver beside the main voice is dropped", () => {
  const sliver = [...cluster("speaker_0", 24, 12), ...cluster("speaker_1", 6, 2.5)];
  assert.deepEqual(speakersOf(dropNegligibleClusters(sliver)), ["speaker_0", "speaker_1"]);
  assert.deepEqual(speakersOf(dropNegligibleClusters(sliver, { protectedCount: 1 })), [
    "speaker_0",
  ]);

  const realSecondVoice = [...cluster("speaker_0", 24, 12), ...cluster("speaker_1", 6, 6)];
  assert.equal(dropNegligibleClusters(realSecondVoice, { protectedCount: 1 }), realSecondVoice);
});

test("a collapsed run is found whatever order sherpa lists its clusters in", () => {
  const segments = [...cluster("speaker_00", 35, 1.72), ...cluster("speaker_01", 165, 6.06)];
  assert.equal(isCollapsedDiarization(segments), true);
});

test("a run is collapsed only above 93% for the largest cluster", () => {
  const withTop = (seconds) => [
    ...cluster("speaker_0", 1, seconds),
    ...cluster("speaker_1", 35, 2),
  ];
  assert.equal(isCollapsedDiarization(withTop(930)), false);
  assert.equal(isCollapsedDiarization(withTop(931)), true);
});

// Short turns alone don't make a collapse: someone holding 15 % of the speech
// in quick replies is a real second speaker.
test("a lopsided conversation in short turns on both sides is not collapsed", () => {
  const segments = [...cluster("speaker_0", 425, 2), ...cluster("speaker_1", 75, 2)];
  assert.equal(isCollapsedDiarization(segments), false);
});

test("a run is not collapsed while any other cluster averages 2.2 s segments or more", () => {
  const beside = (seconds) => [
    ...cluster("speaker_0", 100, 10),
    ...cluster("speaker_1", 1, seconds),
  ];
  assert.equal(isCollapsedDiarization(beside(2.2)), false);
  assert.equal(isCollapsedDiarization(beside(2.19)), true);

  const oneRealBesidePhantom = [
    ...cluster("speaker_0", 91, 10),
    ...cluster("speaker_1", 10, 5),
    ...cluster("speaker_2", 20, 2),
  ];
  assert.equal(isCollapsedDiarization(oneRealBesidePhantom), false);
});

// The 1 s floor exists for these blips; a monologue must keep its label.
test("a single speaker beside a sub-second blip is not collapsed", () => {
  const monologue = [...cluster("speaker_0", 100, 6), ...cluster("speaker_1", 1, 0.45)];
  assert.equal(isCollapsedDiarization(monologue), false);

  const blips = [
    ...cluster("speaker_0", 100, 6),
    ...cluster("speaker_1", 1, 0.5),
    ...cluster("speaker_2", 2, 0.4),
  ];
  assert.equal(isCollapsedDiarization(blips), false);
});

test("interviews, podcasts and lectures dominated by one voice keep their labels", () => {
  const oralHistory = [...cluster("speaker_0", 40, 60), ...cluster("speaker_1", 40, 2.5)];
  const podcast = [...cluster("speaker_0", 60, 20), ...cluster("speaker_1", 40, 2.9)];
  const lecture = [...cluster("speaker_0", 500, 6), ...cluster("speaker_1", 6, 2.8)];
  for (const run of [oralHistory, podcast, lecture]) {
    assert.equal(isCollapsedDiarization(run), false);
  }
});

test("characterization: a listener who only backchannels beside a dominant speaker reads as collapsed", () => {
  const segments = [...cluster("speaker_0", 100, 10), ...cluster("speaker_1", 30, 1.8)];
  assert.equal(isCollapsedDiarization(segments), true);
});

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

test("an extra cluster is relabelled to the kept speaker it sounds like", () => {
  const segments = [
    ...cluster("speaker_0", 10, 10),
    ...cluster("speaker_1", 8, 10),
    ...cluster("speaker_2", 6, 10),
  ];
  const centroids = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0, 1]],
    ["speaker_2", [0.1, 0.9]],
  ]);
  const capped = capSpeakerClustersByVoice(segments, 2, centroids, dot);
  assert.deepEqual(speakersOf(capped), ["speaker_0", "speaker_1"]);
  assert.equal(capped.filter((s) => s.speaker === "speaker_1").length, 14);
  assert.deepEqual(
    capped.slice(0, 18).map((s) => s.speaker),
    segments.slice(0, 18).map((s) => s.speaker)
  );
});

test("an extra cluster without a usable voice folds into the largest", () => {
  const segments = [
    ...cluster("speaker_0", 10, 10),
    ...cluster("speaker_1", 8, 10),
    ...cluster("speaker_2", 6, 10),
  ];
  const noExtraVoice = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0, 1]],
  ]);
  const capped = capSpeakerClustersByVoice(segments, 2, noExtraVoice, dot);
  assert.equal(capped.filter((s) => s.speaker === "speaker_0").length, 16);

  // A kept speaker without a voice can't be matched, so the extra goes to the
  // closest kept speaker that has one.
  const onlySecondVoice = new Map([
    ["speaker_1", [0, 1]],
    ["speaker_2", [1, 0]],
  ]);
  const matched = capSpeakerClustersByVoice(segments, 2, onlySecondVoice, dot);
  assert.equal(matched.filter((s) => s.speaker === "speaker_1").length, 14);
});

test("the voice cap leaves a run within the cap untouched and can fold everything into one", () => {
  const segments = [...cluster("speaker_0", 10, 10), ...cluster("speaker_1", 8, 10)];
  assert.equal(capSpeakerClustersByVoice(segments, 2, new Map(), dot), segments);
  assert.deepEqual(speakersOf(capSpeakerClustersByVoice(segments, 1, new Map(), dot)), [
    "speaker_0",
  ]);
});

// Clustering splits one voice into several clusters on meeting audio; their
// voices still match, while different people's don't (#2641).
test("clusters with the same voice merge into the larger one", () => {
  const segments = [
    ...cluster("speaker_0", 10, 10),
    ...cluster("speaker_1", 4, 10),
    ...cluster("speaker_2", 8, 10),
  ];
  const centroids = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0.8, 0.6]],
    ["speaker_2", [0, 1]],
  ]);
  const merged = mergeClustersByVoice(segments, centroids, dot);
  assert.deepEqual(speakersOf(merged), ["speaker_0", "speaker_2"]);
  assert.equal(merged.filter((s) => s.speaker === "speaker_0").length, 14);
});

test("a voice between two others joins the closer one without chaining them together", () => {
  // speaker_1 matches both, speaker_2 more closely. Once merged, the pair's
  // speech-weighted voice no longer matches speaker_0.
  const segments = [
    ...cluster("speaker_0", 9, 10),
    ...cluster("speaker_1", 1, 10),
    ...cluster("speaker_2", 5, 10),
  ];
  const centroids = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0.6, 0.8]],
    ["speaker_2", [0, 1]],
  ]);
  const merged = mergeClustersByVoice(segments, centroids, dot);
  assert.deepEqual(speakersOf(merged), ["speaker_0", "speaker_2"]);
  assert.equal(merged[9].speaker, "speaker_2");
});

test("voice merging leaves distinct voices and clusters without a voice alone", () => {
  const segments = [...cluster("speaker_0", 10, 10), ...cluster("speaker_1", 8, 10)];
  const distinct = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0, 1]],
  ]);
  assert.equal(mergeClustersByVoice(segments, distinct, dot), segments);
  assert.equal(mergeClustersByVoice(segments, new Map([["speaker_0", [1, 0]]]), dot), segments);
  assert.deepEqual(mergeClustersByVoice([], distinct, dot), []);
});

test("two of the voices the user counted stay apart unless they are near identical", () => {
  const segments = [...cluster("speaker_0", 10, 10), ...cluster("speaker_1", 8, 10)];
  const alike = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0.55, 0.835]],
  ]);
  assert.deepEqual(speakersOf(mergeClustersByVoice(segments, alike, dot)), ["speaker_0"]);
  assert.equal(mergeClustersByVoice(segments, alike, dot, 2), segments);

  const sameVoice = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0.8, 0.6]],
  ]);
  assert.deepEqual(speakersOf(mergeClustersByVoice(segments, sameVoice, dot, 2)), ["speaker_0"]);
});

test("voices beyond the user's count still merge with the one they sound like", () => {
  const segments = [
    ...cluster("speaker_0", 10, 10),
    ...cluster("speaker_1", 8, 10),
    ...cluster("speaker_2", 3, 10),
  ];
  const centroids = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0, 1]],
    ["speaker_2", [0.55, 0.835]],
  ]);
  const merged = mergeClustersByVoice(segments, centroids, dot, 2);
  assert.deepEqual(speakersOf(merged), ["speaker_0", "speaker_1"]);
  assert.equal(merged.filter((s) => s.speaker === "speaker_1").length, 11);
});

test("voiced clusters take the capped slots before voiceless ones", () => {
  const segments = [
    ...cluster("speaker_0", 25, 12),
    ...cluster("slivers", 60, 1.2),
    ...cluster("speaker_1", 5, 10),
  ];
  const centroids = new Map([
    ["speaker_0", [1, 0]],
    ["speaker_1", [0, 1]],
  ]);
  assert.deepEqual(speakersOf(dropVoicelessClustersOverCap(segments, 2, centroids)), [
    "speaker_0",
    "speaker_1",
  ]);
  assert.equal(dropVoicelessClustersOverCap(segments, 3, centroids), segments);
  assert.equal(dropVoicelessClustersOverCap(segments, 2, new Map()), segments);
});

// Pins the measured rule: the closest profile from above 0.6, leading the next
// by 0.03, names a voice; anything else above 0.5 is only suggested.
const profileVoice = (id, similarity) => ({
  profile: { id },
  voice: [similarity, Math.sqrt(1 - similarity * similarity)],
});
const matchOf = (...profileVoices) => {
  const match = matchVoiceToProfile([1, 0], profileVoices, dot);
  return match && [match.profile.id, match.confirmed];
};

test("a voice takes the name of the one profile it clearly matches", () => {
  assert.deepEqual(matchOf(profileVoice(1, 0.65), profileVoice(2, 0.2)), [1, true]);
  assert.deepEqual(matchOf(profileVoice(1, 0.2), profileVoice(2, 0.65)), [2, true]);
});

test("a profile at 0.55 is suggested, and one at 0.45 is not", () => {
  assert.deepEqual(matchOf(profileVoice(1, 0.55)), [1, false]);
  assert.equal(matchOf(profileVoice(1, 0.45)), null);
  assert.equal(matchOf(), null);
});

test("two profiles within 0.03 of each other only suggest the closer one", () => {
  assert.deepEqual(matchOf(profileVoice(1, 0.8), profileVoice(2, 0.78)), [1, false]);
  assert.deepEqual(matchOf(profileVoice(1, 0.8), profileVoice(2, 0.76)), [1, true]);
});

test("mergeClustersByVoice keeps distinct stored profiles and distinct live voices apart", () => {
  const segments = [
    ...cluster("speaker_0", 10, 10),
    ...cluster("speaker_1", 4, 10),
    ...cluster("speaker_2", 6, 10),
  ];
  // speaker_0 and speaker_1 are two splits of Profile 1; speaker_2 matches Profile 2
  // even though its centroid has >= 0.50 cosine similarity with speaker_0.
  const centroids = new Map([
    ["speaker_0", [1, 0, 0]],
    ["speaker_1", [0.92, 0.39, 0]],
    ["speaker_2", [0.52, 0, 0.854]],
  ]);
  const profileVoices = [
    { profile: { id: 1, display_name: "Jason" }, voice: [1, 0, 0] },
    { profile: { id: 2, display_name: "Friedberg" }, voice: [0.3, 0, 0.954] },
  ];
  const merged = mergeClustersByVoice(segments, centroids, dot, 0, { profileVoices });
  assert.deepEqual(speakersOf(merged), ["speaker_0", "speaker_2"]);
  assert.equal(merged.filter((s) => s.speaker === "speaker_0").length, 14);
  assert.equal(merged.filter((s) => s.speaker === "speaker_2").length, 6);

  // Named live voices also protect distinct speakers from folding into one at 0.50.
  const liveSegments = [...cluster("speaker_0", 8, 10), ...cluster("speaker_1", 6, 10)];
  const liveCentroids = new Map([
    ["speaker_0", [1, 0, 0]],
    ["speaker_1", [0.55, 0, 0.835]],
  ]);
  const liveVoices = [
    { key: "n:jason", voice: [1, 0, 0] },
    { key: "n:chamath", voice: [0.3, 0, 0.954] },
  ];
  assert.equal(
    mergeClustersByVoice(liveSegments, liveCentroids, dot, 0, { liveVoices }),
    liveSegments
  );
});

test("assignProfilesToVoices awards each profile to at most one cluster and skips pre-claimed identities", () => {
  const profiles = [
    { profile: { id: 10, display_name: "Jason Calacanis" }, voice: [1, 0, 0] },
    { profile: { id: 20, display_name: "David Sacks" }, voice: [0, 1, 0] },
    { profile: { id: 30, display_name: "Rick Smith" }, voice: [0, 0, 1] },
  ];

  // speaker_0 strongly matches Jason (0.90); speaker_1 is an unenrolled speaker
  // whose closest stored voice is also Jason at 0.53 (above suggestion bar) with
  // distractor Rick Smith at 0.51. Jason goes only to speaker_0, and speaker_1
  // neither duplicates Jason nor gets falsely promoted to Rick Smith.
  const assignments = assignProfilesToVoices(
    [
      ["speaker_1", [0.53, 0, 0.51]],
      ["speaker_0", [0.9, 0.1, 0]],
      ["speaker_2", [0.05, 0.85, 0]],
    ],
    profiles,
    dot
  );
  assert.equal(assignments.get("speaker_0")?.profile.id, 10);
  assert.equal(assignments.get("speaker_0")?.confirmed, true);
  assert.equal(assignments.get("speaker_2")?.profile.id, 20);
  assert.equal(assignments.get("speaker_2")?.confirmed, true);
  assert.equal(assignments.has("speaker_1"), false);

  // Pre-claimed live/mapped names and profile IDs are also skipped.
  const preClaimed = assignProfilesToVoices([["speaker_3", [0.55, 0, 0]]], profiles, dot, {
    claimedNames: ["jason calacanis"],
  });
  assert.equal(preClaimed.size, 0);
});

test("remote speech is cut only from mic voices that match a remote one", () => {
  const segments = [
    { start: 0, end: 8, speaker: "room" },
    { start: 9.8, end: 20.3, speaker: "echo" },
    { start: 14, end: 16, speaker: "room" },
    { start: 22, end: 40.2, speaker: "echo" },
  ];
  const centroids = new Map([
    ["room", [0.57, 0.82]],
    ["echo", [0.69, 0.72]],
  ]);
  const remoteTurns = [
    { start: 10, end: 20, speaker: "speaker_0" },
    { start: 30, end: 40, speaker: "speaker_0" },
  ];
  const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

  // The last turn opens with 8 s the remote side never said: someone in the
  // room, clustered together with the echo.
  assert.deepEqual(
    cutRemoteEcho(segments, centroids, { remoteTurns, remoteVoices: [[1, 0]], similarity: dot }),
    [segments[0], segments[2], { start: 22, end: 30, speaker: "echo" }]
  );
  assert.deepEqual(
    cutRemoteEcho(segments, centroids, { remoteTurns, remoteVoices: [], similarity: dot }),
    segments
  );
});
