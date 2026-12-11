const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { downsample24kTo16k, pcm16ToFloat32 } = require("../../src/utils/audioUtils");
const { bufferToFloat32 } = require("../../src/helpers/speakerEmbeddings");

const identifierModulePath = require.resolve("../../src/helpers/liveSpeakerIdentifier");
const originalLoad = Module._load;

function cosineSimilarity(a, b) {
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

function loadIdentifier(options = {}) {
  delete require.cache[identifierModulePath];
  const warnings = [];
  const interceptsOrt = "ort" in options;

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "./debugLogger") {
      return {
        info() {},
        warn(message, data) {
          warnings.push({ message, data });
        },
        debug() {},
        error() {},
      };
    }
    if (request === "./speakerEmbeddings") {
      return {
        MAX_EMBEDDING_SECONDS: 8,
        isAvailable: () => true,
        cosineSimilarity,
        bufferToFloat32,
        extractEmbeddingFromSamples: options.extractEmbeddingFromSamples || (async () => null),
      };
    }
    if (options.onnxWorkerClient && request === "./onnxWorkerClient") {
      return options.onnxWorkerClient;
    }
    if (interceptsOrt && request === "onnxruntime-node") {
      return options.ort();
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const restore = () => {
    Module._load = originalLoad;
  };

  try {
    const mod = require(identifierModulePath);
    return {
      LiveSpeakerIdentifier: mod.LiveSpeakerIdentifier,
      readInputMetadata: mod.readInputMetadata,
      matchVadStateOutput: mod.matchVadStateOutput,
      warnings,
      restore,
    };
  } finally {
    // The ort hook must outlive module load: the identifier requires
    // onnxruntime-node lazily, from inside the test body.
    if (!interceptsOrt) restore();
  }
}

const unit = (values) => {
  const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  return new Float32Array(values.map((v) => v / norm));
};

const voiceA = unit([1, 0, 0]);
const voiceB = unit([0, 1, 0]);
// ~0.706 similar to both A and B (0.707 is the most a vector can be to two
// orthogonal ones): fails the match margin, so it mints a cluster that the next
// recluster pass (threshold 0.70) merges back into A.
const ambiguousVoice = unit([1, 1, 0.05]);
const voiceC = unit([0.05, 0.05, 0.99]);

function seedMergedSession(identifier) {
  identifier.setMaxSpeakers(3);
  identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  identifier._resolveSpeakerForEmbedding(ambiguousVoice, { updateCentroid: true });
  const merges = identifier._performRecluster();
  assert.equal(merges.length, 1, "expected the ambiguous cluster to merge away");
  return merges[0];
}

test("new voice after a recluster merge gets a fresh id — freed ids are never reused", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  const merge = seedMergedSession(identifier);
  assert.equal(merge.remove, "speaker_2");

  // Durable state (note speaker mappings, NoteEditor's name map) may still
  // reference the retired id, so recycling it would let a new voice inherit
  // the previous person's identity.
  const resolved = identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });
  assert.equal(resolved.speakerId, "speaker_3", "ids must stay monotonic within a meeting");
});

test("manual identification sticks for a voice that appeared after a merge", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedMergedSession(identifier);
  const resolved = identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });

  // With no remapper layer, the id the transcript shows IS the cluster id, so
  // naming it must reach the right cluster.
  const mapped = identifier.mapSpeaker(resolved.speakerId, 42, "Carol", 7);
  assert.equal(mapped, true, "mapSpeaker must recognize the id shown in the transcript");

  const embedding = identifier.getSpeakerEmbedding(resolved.speakerId);
  assert.ok(embedding, "profile persistence needs the cluster embedding");

  const again = identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });
  assert.equal(again.displayName, "Carol", "the manual name must carry to later speech");
});

test("stop() state keys match the resolved speaker ids", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedMergedSession(identifier);
  identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });

  const state = identifier.getTransientState();
  assert.deepEqual(
    Object.keys(state).sort(),
    ["speaker_0", "speaker_1", "speaker_3"],
    "post-meeting reconciliation looks mappings up by these keys"
  );
});

test("mapSpeaker on an unknown id fails loudly during a live session", () => {
  const { LiveSpeakerIdentifier, warnings } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  identifier.setMaxSpeakers(3);
  identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  identifier.running = true;

  const mapped = identifier.mapSpeaker("speaker_9", 1, "Alice", null);
  assert.equal(mapped, false);
  const warning = warnings.find((w) => /speaker/i.test(w.message));
  assert.ok(warning, "a dropped manual identification must leave a trace in the logs");
  assert.ok(
    !JSON.stringify(warning.data ?? {}).includes("Alice"),
    "the participant's name must not be written to the logs"
  );
});

// Labeling a speaker in a past note, or editing that note's participants, routes
// through mapSpeaker with no live session and no transient clusters. Nothing was
// dropped, so warning there would put noise in every user's production log file.
test("mapSpeaker stays quiet when no session is running", () => {
  const { LiveSpeakerIdentifier, warnings } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  assert.equal(identifier.mapSpeaker("speaker_0", 1, "Alice", 42), false);
  assert.deepEqual(warnings, []);
});

// Plants exactly two clusters ~0.706 similar (above the 0.70 recluster
// threshold) — creating them via resolution would just match them together.
function seedSimilarIdentifiedPair(identifier) {
  identifier.setMaxSpeakers(3);
  identifier._assignSpeakerId(voiceA);
  identifier._assignSpeakerId(ambiguousVoice);
}

test("clusters mapped to different profiles never merge on similarity alone", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedSimilarIdentifiedPair(identifier);
  assert.equal(identifier.mapSpeaker("speaker_0", 1, "Alice", null), true);
  assert.equal(identifier.mapSpeaker("speaker_1", 2, "Bob", null), true);

  const merges = identifier._performRecluster();
  assert.deepEqual(merges, [], "two confirmed-distinct people must not be merged");
  assert.ok(identifier.getSpeakerEmbedding("speaker_1"), "Bob's cluster must survive");
});

test("clusters with different manual names never merge on similarity alone", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedSimilarIdentifiedPair(identifier);
  assert.equal(identifier.mapSpeaker("speaker_0", null, "Alice", null), true);
  assert.equal(identifier.mapSpeaker("speaker_1", null, "Bob", null), true);

  const merges = identifier._performRecluster();
  assert.deepEqual(merges, [], "differing user-set names assert distinct identities");
});

test("an unidentified cluster still merges into an identified one", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedSimilarIdentifiedPair(identifier);
  assert.equal(identifier.mapSpeaker("speaker_0", 1, "Alice", null), true);

  const merges = identifier._performRecluster();
  assert.equal(merges.length, 1, "the guard must not block ordinary convergence");
  assert.equal(merges[0].displayName, "Alice");
});

test("a voice force-merged at the cap becomes its own speaker once the cap rises", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.setMaxSpeakers(1);

  const first = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  const folded = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.equal(folded.speakerId, first.speakerId, "at the cap the voice is folded");

  // Participants added mid-meeting raise the cap; the folded voice must not
  // stay captured by a centroid polluted during the at-cap period.
  identifier.setMaxSpeakers(3);
  const recovered = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.notEqual(
    recovered.speakerId,
    first.speakerId,
    "after the cap rises the folded voice must get its own cluster"
  );
});

test("an at-cap fold never steals the cluster's identity for a profile-matched voice", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.setMaxSpeakers(1);
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: voiceA },
    { id: 2, display_name: "Bob", embedding: voiceB },
  ];

  const alice = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(alice.displayName, "Alice");

  // Bob overflows the cap: his utterance is folded into Alice's cluster, but
  // the cluster must keep Alice's identity — retagging it as Bob would both
  // mislabel Alice and re-capture Bob through the profile lookup later.
  const bobAtCap = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.equal(bobAtCap.speakerId, alice.speakerId);
  assert.equal(bobAtCap.displayName, "Alice");

  identifier.setMaxSpeakers(3);
  const bobAfter = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.notEqual(bobAfter.speakerId, alice.speakerId, "Bob must get his own cluster");
  assert.equal(bobAfter.displayName, "Bob");

  const aliceAgain = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(aliceAgain.speakerId, alice.speakerId);
  assert.equal(aliceAgain.displayName, "Alice", "Alice's cluster must still be hers");
});

// onnxruntime-node ships no darwin/x64 prebuilt binding since 1.24, so on Intel
// Macs the lazy require throws MODULE_NOT_FOUND (#1500). Speaker identification
// must degrade to "unavailable" — never take the whole meeting start down.
function missingBindingRequire() {
  const error = new Error(
    "Cannot find module '../bin/napi-v6/darwin/x64/onnxruntime_binding.node'"
  );
  error.code = "MODULE_NOT_FOUND";
  throw error;
}

function stubDownloadedModels(identifier) {
  identifier.setDiarizationManager({
    isVadModelDownloaded: () => true,
    getVadModelPath: () => __filename,
  });
}

test("isAvailable() is false when the onnxruntime binding cannot load", (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({ ort: missingBindingRequire });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(identifier.isAvailable(), false);
});

test("start() resolves false instead of rejecting when the binding is missing", async (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({ ort: missingBindingRequire });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  const started = await identifier.start(() => {}, {});
  assert.equal(started, false, "a missing native binding must not fail meeting start");
});

test("the binding failure is logged once, not on every availability check", (t) => {
  const { LiveSpeakerIdentifier, warnings, restore } = loadIdentifier({
    ort: missingBindingRequire,
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  identifier.isAvailable();
  identifier.isAvailable();

  const bindingWarnings = warnings.filter((w) => /onnxruntime/i.test(w.message));
  assert.equal(bindingWarnings.length, 1, "repeated checks must not spam the logs");
});

test("isAvailable() stays true when the binding loads", (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({ ort: () => ({}) });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(Boolean(identifier.isAvailable()), true);
});

// A resumed note already holds earlier sessions' speaker ids, so a session
// started with a base mints past them; the next plain start begins at 0 again.
test("start() mints cluster ids from the session's speaker index base", async (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({
    ort: () => ({
      InferenceSession: { create: async () => ({ inputNames: [], outputNames: [] }) },
    }),
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(await identifier.start({ speakerIndexBase: 3 }), true);
  assert.equal(identifier._assignSpeakerId(voiceA), "speaker_3");
  assert.equal(identifier._assignSpeakerId(ambiguousVoice), "speaker_4");
  await identifier.stop();

  assert.equal(await identifier.start(() => {}, {}), true);
  assert.equal(identifier._assignSpeakerId(voiceA), "speaker_0");
});

// onnxruntime-node defaults intra-op threads to every core with spinning
// workers — absurd for the tiny VAD graph running ~31x/sec, and a CPU
// regression during every meeting recording.
test("the VAD session caps ORT to a single sequential thread", async (t) => {
  let createArgs = null;
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({
    ort: () => ({
      InferenceSession: {
        create: async (...args) => {
          createArgs = args;
          return { inputNames: [], outputNames: [] };
        },
      },
    }),
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(await identifier.start(() => {}, {}), true);
  assert.deepEqual(createArgs, [
    __filename,
    { intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: "sequential" },
  ]);
});

// _identifyActiveSpeechSegment runs on every speech window (~31x/sec), so its
// gates must reject cheaply — before any chunk concat or embedding work — and
// force must bypass only the interval gate, never the minimum-samples check.
const LIVE_ID_MIN_SAMPLES = Math.round(16000 * 1.6);
const LIVE_ID_INTERVAL_SAMPLES = 16000;
const LIVE_ID_WINDOW_SAMPLES = 16000 * 3;

function loadIdentifierCapturingEmbeddings() {
  const embeddingInputs = [];
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async (samples) => {
      embeddingInputs.push(samples);
      return voiceA;
    },
  });
  return { identifier: new LiveSpeakerIdentifier(), embeddingInputs };
}

test("live identification below the minimum sample count never embeds, even forced", async () => {
  const { identifier, embeddingInputs } = loadIdentifierCapturingEmbeddings();
  identifier.speechChunks = [new Float32Array(LIVE_ID_MIN_SAMPLES - 1)];
  identifier.segmentEndSample = LIVE_ID_MIN_SAMPLES - 1;

  await identifier._identifyActiveSpeechSegment();
  await identifier._identifyActiveSpeechSegment(true);

  assert.equal(embeddingInputs.length, 0);
});

test("the interval gate throttles repeat identification; force bypasses it", async () => {
  const { identifier, embeddingInputs } = loadIdentifierCapturingEmbeddings();
  identifier.speechChunks = [new Float32Array(LIVE_ID_MIN_SAMPLES)];
  identifier.lastLiveIdentificationSample = 50000;
  identifier.segmentEndSample = 50000 + LIVE_ID_INTERVAL_SAMPLES - 1;

  await identifier._identifyActiveSpeechSegment();
  assert.equal(embeddingInputs.length, 0, "within the interval, identification is throttled");

  await identifier._identifyActiveSpeechSegment(true);
  assert.equal(embeddingInputs.length, 1, "force must bypass the interval gate");
  assert.equal(identifier.lastLiveIdentificationSample, identifier.segmentEndSample);

  identifier.segmentEndSample += LIVE_ID_INTERVAL_SAMPLES;
  await identifier._identifyActiveSpeechSegment();
  assert.equal(embeddingInputs.length, 2, "once the interval elapses, identification resumes");
});

test("identification embeds the exact tail of the concatenated speech chunks", async () => {
  const { identifier, embeddingInputs } = loadIdentifierCapturingEmbeddings();
  const chunks = [1, 2, 3, 4].map((value) => new Float32Array(40000).fill(value));
  identifier.speechChunks = chunks;
  identifier.segmentEndSample = 160000;

  await identifier._identifyActiveSpeechSegment();

  const flat = new Float32Array(160000);
  chunks.forEach((chunk, i) => flat.set(chunk, i * 40000));
  assert.deepEqual(
    embeddingInputs[0],
    flat.subarray(flat.length - LIVE_ID_WINDOW_SAMPLES),
    "live identification embeds the trailing 3 s window so mid-turn speaker changes are not diluted"
  );
});

// Speaker A (amplitude 0.1) talks for `aSeconds`, then B (0.2) takes over with no VAD pause.
async function runContinuousTwoSpeakerTurn(aSeconds, bSeconds) {
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async (samples) => {
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i];
      return sum / samples.length < 0.15 ? voiceA : voiceB;
    },
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.setSpeakerLimit({ maxSpeakers: 4, gated: true });
  // Pre-confirm two speakers so both are known in-meeting voices.
  identifier._resolveSpeakerForEmbedding(voiceA, {
    updateCentroid: true,
    segment: { seconds: 4, startTime: 0, endTime: 4 },
  });
  identifier._resolveSpeakerForEmbedding(voiceB, {
    updateCentroid: true,
    segment: { seconds: 12, startTime: 5, endTime: 17 },
  });

  identifier._getVadProbability = async () => 1;
  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);

  const turnStart = 20;
  let cursor = 16000 * turnStart;
  for (const [seconds, amplitude] of [
    [aSeconds, 0.1],
    [bSeconds, 0.2],
  ]) {
    for (let i = 0; i < Math.ceil((16000 * seconds) / 512); i++) {
      identifier.sampleCursor = cursor + 512;
      await identifier._processWindow(new Float32Array(512).fill(amplitude), cursor, cursor + 512);
      cursor += 512;
    }
  }
  return { emitted, turnStart, changeAt: turnStart + aSeconds };
}

for (const aSeconds of [4, 40]) {
  test(`a ${aSeconds} s turn splits at the speaker change without a VAD pause`, async () => {
    const { emitted, turnStart, changeAt } = await runContinuousTwoSpeakerTurn(aSeconds, 5);

    const finalA = emitted.find((e) => e.speakerId === "speaker_0" && !e.tentative);
    const speakerBEvents = emitted.filter((e) => e.speakerId === "speaker_1");
    assert.ok(finalA, "Speaker A's prefix is finalized at the mid-stream split");
    assert.ok(speakerBEvents.length >= 1, "Speaker B is identified mid-turn without a silence gap");

    assert.equal(finalA.speechStartTime, turnStart);
    assert.ok(
      Math.abs(finalA.speechEndTime - changeAt) <= 1,
      `the split (${finalA.speechEndTime}) lands at the change (${changeAt}), however long A spoke`
    );
    for (const event of speakerBEvents) {
      assert.equal(event.speechStartTime, finalA.speechEndTime, "B starts where A's prefix ended");
    }
    assert.ok(
      emitted.every((e) => e.speakerId === "speaker_0" || e.speakerId === "speaker_1"),
      "no third speaker is minted from the tail"
    );
  });
}

test("gated mode does not split a turn on two consecutive unrelated unrecognized live windows", async () => {
  const voiceA = new Float32Array([1, 0, 0, 0]);
  const noise1 = new Float32Array([0, 1, 0, 0]);
  const noise2 = new Float32Array([0, 0, 1, 0]);
  let probe = 0;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => {
      probe += 1;
      if (probe <= 2) return voiceA;
      if (probe === 3) return noise1;
      if (probe === 4) return noise2;
      return voiceA;
    },
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.enabled = true;
  identifier.gated = true;
  identifier.maxSpeakers = 4;
  identifier._getVadProbability = async () => 1.0;

  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);

  let cursor = 16000 * 10;
  for (let i = 0; i < Math.ceil((16000 * 6) / 512); i++) {
    identifier.sampleCursor = cursor + 512;
    await identifier._processWindow(new Float32Array(512).fill(0.1), cursor, cursor + 512);
    cursor += 512;
  }

  assert.equal(
    emitted.filter((e) => e.finalized).length,
    0,
    "orthogonal unrecognized probes must not split Speaker A's turn"
  );
});

test("a short-prefix split advances segmentStartSample past Speaker A instead of stealing their range", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.enabled = true;
  identifier.speechActive = true;
  identifier.currentSegmentSpeakerId = "speaker_0";
  identifier.segmentStartSample = 0;
  identifier.segmentEndSample = 16000 * 4;
  identifier.firstDivergentSample = 16000 * 1; // 1.0 s < MIN_SEGMENT_SAMPLES (1.5 s)
  const allSamples = new Float32Array(16000 * 4).fill(0.2);

  await identifier._splitActiveSpeechSegment(allSamples);

  assert.equal(identifier.segmentStartSample, 16000 * 1);
  assert.equal(identifier.segmentEndSample, 16000 * 4);
  assert.equal(identifier.speechChunks[0].length, 16000 * 3);
  assert.equal(identifier.currentSegmentSpeakerId, null);
});

test("distinct voices are folded into one cluster when the session cap is 1", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.setMaxSpeakers(1);

  const first = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  const second = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });

  assert.equal(cosineSimilarity(voiceA, voiceB), 0);
  assert.equal(
    second.speakerId,
    first.speakerId,
    "at the cap, new voices are force-merged into the nearest cluster by design"
  );
});

// Runs utterances through the real VAD loop: speech windows identify the voice
// while it speaks (interimVoice), then silence finalizes the segment
// (finalVoice), the only pass that may update a centroid.
function loadIdentifierHearingVoices() {
  let voice = null;
  let probability = 0;
  let cursor = 0;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voice,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier._getVadProbability = async () => probability;

  const feed = async (windows, vadProbability) => {
    probability = vadProbability;
    for (let i = 0; i < windows; i++) {
      identifier.sampleCursor = cursor + 512;
      await identifier._processWindow(new Float32Array(512), cursor, cursor + 512);
      cursor += 512;
    }
  };
  const speak = async (interimVoice, finalVoice = interimVoice) => {
    voice = interimVoice;
    await feed(Math.ceil((16000 * 3) / 512), 1);
    voice = finalVoice;
    await feed(24, 0);
  };
  return { identifier, speak };
}

test("a voice folded at the cap stays out of the cluster's centroid", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  identifier.setMaxSpeakers(1);

  await speak(voiceA);
  for (let i = 0; i < 4; i++) await speak(voiceB);

  assert.deepEqual([...identifier.transientEmbeddings.keys()], ["speaker_0"]);
  assert.equal(
    cosineSimilarity(identifier.getSpeakerEmbedding("speaker_0"), voiceA),
    1,
    "the folded voice must not be averaged into the first speaker's voice"
  );

  identifier.setMaxSpeakers(3);
  await speak(voiceB);
  assert.equal(
    identifier.transientEmbeddings.size,
    2,
    "once the cap rises the folded voice gets its own cluster"
  );
});

test("a folded segment whose whole audio matches the cluster still updates it", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  identifier.setMaxSpeakers(1);
  const sameVoiceLater = unit([1, 0.4, 0]);

  await speak(voiceA);
  // The first seconds sound like nobody known, so the segment is folded; the
  // whole segment is the first speaker after all.
  await speak(voiceB, sameVoiceLater);

  assert.ok(
    cosineSimilarity(identifier.getSpeakerEmbedding("speaker_0"), sameVoiceLater) >
      cosineSimilarity(voiceA, sameVoiceLater)
  );
});

// Pins the calibrated values: a segment joins a voice from 0.60, two voices
// merge only from 0.70.
const similarToVoiceA = (similarity) =>
  unit([similarity, Math.sqrt(1 - similarity * similarity), 0]);

test("a segment joins an existing voice at 0.65 and starts a new one at 0.55", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.setMaxSpeakers(3);

  const first = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: false });
  const close = identifier._resolveSpeakerForEmbedding(similarToVoiceA(0.65), {
    updateCentroid: false,
  });
  const far = identifier._resolveSpeakerForEmbedding(similarToVoiceA(0.55), {
    updateCentroid: false,
  });

  assert.equal(close.speakerId, first.speakerId);
  assert.notEqual(far.speakerId, first.speakerId);
});

test("two voices merge at 0.75 and stay apart at 0.65", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const apart = new LiveSpeakerIdentifier();
  apart.setMaxSpeakers(3);
  apart._assignSpeakerId(voiceA);
  apart._assignSpeakerId(similarToVoiceA(0.65));
  assert.deepEqual(apart._performRecluster(), []);

  const merged = new LiveSpeakerIdentifier();
  merged.setMaxSpeakers(3);
  merged._assignSpeakerId(voiceA);
  merged._assignSpeakerId(similarToVoiceA(0.75));
  assert.equal(merged._performRecluster().length, 1);
});

// Every 16 kHz sample the identifier produced, in order: the VAD windows it
// processed plus what is still buffered.
async function collect16kStream(identifier, chunks) {
  const windows = [];
  identifier.session = {}; // loaded: skip _ensureLoaded
  identifier._processWindow = async (window) => windows.push(Float32Array.from(window));
  for (const chunk of chunks) await identifier._processAudio(chunk);

  const stream = new Float32Array(identifier.sampleCursor + identifier.audioRemainder.length);
  windows.forEach((window, index) => stream.set(window, index * window.length));
  stream.set(identifier.audioRemainder, identifier.sampleCursor);
  return stream;
}

// Capture buffers come in arbitrary sizes: the Linux helper's 485 then 512
// samples, coalesced pipe reads, samples split across reads, and one buffer at
// an odd byteOffset.
function irregularChunks(source) {
  const sizes = [970, 1024, 1023, 1025, 1, 5, 4800, 1024];
  const chunks = [];
  for (let offset = 0, i = 0; offset < source.length; i++) {
    const size = sizes[i % sizes.length];
    chunks.push(source.subarray(offset, offset + size));
    offset += size;
  }
  const odd = Buffer.alloc(chunks[1].length + 1).subarray(1);
  chunks[1].copy(odd);
  chunks[1] = odd;
  return chunks;
}

// assert.deepEqual on 70k-sample arrays builds an enormous diff on failure.
function firstMismatch(a, b) {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return i;
  return -1;
}

function makePcm(samples) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(((i * 7919) % 60000) - 30000, i * 2);
  return pcm;
}

test("audio in irregular buffers resamples to the same 16 kHz stream as one buffer", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  // A whole number of resample groups, so nothing is left carried at the end.
  const source = makePcm(485 + 512 * 200);
  const expected = pcm16ToFloat32(downsample24kTo16k(source));

  const stream = await collect16kStream(new LiveSpeakerIdentifier(), irregularChunks(source));

  assert.equal(stream.length, expected.length, "no 16 kHz sample is lost or gained");
  assert.equal(firstMismatch(stream, expected), -1, "same samples, in order");
});

test("a new meeting never inherits the previous meeting's partial resample group", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const reused = new LiveSpeakerIdentifier();
  reused.session = {};
  await reused._processAudio(Buffer.alloc(4, 0x7f));
  reused._resetMeetingState();

  const chunks = irregularChunks(makePcm(512 * 30));
  const afterReset = await collect16kStream(reused, chunks);
  const fresh = await collect16kStream(new LiveSpeakerIdentifier(), chunks);

  assert.equal(firstMismatch(afterReset, fresh), -1);
});

// The gate (automatic mode): a voice that matches no confirmed speaker is held
// as a candidate until it has been heard enough, so one person drifting below
// the match threshold doesn't split into several speakers.
const bea = { id: 7, display_name: "Bea", embedding: voiceB };

function gatedIdentifier({ profiles = [] } = {}) {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const id = new LiveSpeakerIdentifier();
  id.setSpeakerLimit({ maxSpeakers: 7, gated: true });
  id.getSpeakerProfiles = () => profiles;
  return { id, LiveSpeakerIdentifier };
}

const hear = (identifier, voice, startTime, seconds) =>
  identifier._resolveSpeakerForEmbedding(voice, {
    updateCentroid: true,
    segment: { seconds, startTime, endTime: startTime + seconds },
  });

const pick = (result, ...keys) =>
  Object.fromEntries(
    (keys.length ? keys : ["speakerId", "backfill"]).map((key) => [key, result[key]])
  );

const oneHot = (axis) => {
  const values = new Array(12).fill(0);
  values[axis] = 1;
  return new Float32Array(values);
};

test("gated: the first voice is a speaker at once", () => {
  const { id } = gatedIdentifier();
  assert.equal(hear(id, voiceA, 0, 2).speakerId, "speaker_0");
});

test("gated: a voice heard once creates no speaker and uses no label number", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, voiceB, 10, 2).speakerId, null);
  assert.equal(id._resolveSpeakerForEmbedding(voiceB, { updateCentroid: false }).speakerId, null);
  assert.equal(id.getConfirmedSpeakerCount(), 1);
  // One 12 s stretch is enough on its own; the next real speaker is Speaker 2.
  assert.equal(hear(id, voiceC, 20, 12).speakerId, "speaker_1");
});

test("gated: a third stretch totalling 8 s promotes the voice and hands back its earlier windows", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 3);
  hear(id, voiceB, 20, 3);
  const result = hear(id, voiceB, 30, 3);
  assert.equal(result.speakerId, "speaker_1");
  assert.deepEqual(result.backfill, [
    { startTime: 10, endTime: 13 },
    { startTime: 20, endTime: 23 },
  ]);
});

test("gated: three stretches under 8 s in total are not enough", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  hear(id, voiceB, 20, 2);
  assert.equal(hear(id, voiceB, 30, 2).speakerId, null);
});

test("gated: two long stretches are not enough short of 12 s each", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 5);
  assert.equal(hear(id, voiceB, 20, 5).speakerId, null);
});

test("gated: one stretch of 12 s is enough", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  assert.deepEqual(pick(hear(id, voiceB, 10, 12)), { speakerId: "speaker_1", backfill: [] });
});

test("gated: a voice 0.5 like a confirmed speaker joins it; ungated it does not", () => {
  const { id, LiveSpeakerIdentifier } = gatedIdentifier();
  const near = unit([0.5, 0.866, 0]); // 0.5 to A: above 0.45, below 0.6
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, near, 10, 3).speakerId, "speaker_0");

  const open = new LiveSpeakerIdentifier();
  open.setSpeakerLimit({ maxSpeakers: 3, gated: false });
  hear(open, voiceA, 0, 2);
  assert.equal(hear(open, near, 10, 3).speakerId, "speaker_1");
});

test("gated: a stored profile still needs 0.6", () => {
  const { id } = gatedIdentifier({ profiles: [bea] });
  hear(id, voiceA, 0, 2);
  const result = hear(id, unit([0, 0.5, 0.866]), 10, 3); // 0.5 to Bea's profile
  assert.equal(result.displayName ?? null, null);
  assert.equal(result.speakerId, null, "held as a candidate, not matched to Bea or to A");
});

test("gated: a candidate that settles onto a confirmed speaker is absorbed", () => {
  const { id } = gatedIdentifier();
  const drift = unit([0.42, 0.907, 0]); // 0.42 to A: below 0.45
  const settle = unit([0.42, 0.45, 0.788]); // 0.42 to A, 0.58 to drift; the pair's mean is 0.47 to A
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, drift, 10, 2).speakerId, null);
  const result = hear(id, settle, 20, 2);
  assert.equal(result.speakerId, "speaker_0");
  assert.deepEqual(result.backfill, [{ startTime: 10, endTime: 12 }]);
  assert.equal(id.getConfirmedSpeakerCount(), 1);
});

test("gated: a voice matching a stored profile is a speaker at once, with its name", () => {
  const { id } = gatedIdentifier({ profiles: [bea] });
  hear(id, voiceA, 0, 2);
  assert.deepEqual(pick(hear(id, voiceB, 10, 2), "speakerId", "displayName"), {
    speakerId: "speaker_1",
    displayName: "Bea",
  });
});

test("gated: at the cap a new voice is folded onto the nearest speaker, as without the gate", () => {
  const { id } = gatedIdentifier();
  id.setSpeakerLimit({ maxSpeakers: 1, gated: true });
  hear(id, voiceA, 0, 2);
  assert.deepEqual(pick(hear(id, voiceB, 10, 4), "speakerId", "forced"), {
    speakerId: "speaker_0",
    forced: true,
  });
  assert.equal(id._candidates.length, 0);
  assert.equal(id.getConfirmedSpeakerCount(), 1);
});

test("gated: at the cap a weak match labels the speaker but stays out of its voice", () => {
  const { id } = gatedIdentifier();
  id.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, voiceB, 10, 12).speakerId, "speaker_1");

  const overflow = unit([0.5, 0, Math.sqrt(0.75)]);
  assert.equal(hear(id, overflow, 30, 3).speakerId, "speaker_0");
  assert.deepEqual(id.getSpeakerEmbedding("speaker_0"), voiceA);

  hear(id, similarToVoiceA(0.9), 40, 3);
  assert.ok(
    cosineSimilarity(id.getSpeakerEmbedding("speaker_0"), voiceA) < 1,
    "a match on the ungated threshold still trains the speaker at the cap"
  );
});

test("turning the gate off drops candidates and behaves as before", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  id.setSpeakerLimit({ maxSpeakers: 3, gated: false });
  assert.equal(id._candidates.length, 0);
  assert.deepEqual(pick(hear(id, voiceB, 20, 2)), { speakerId: "speaker_1", backfill: [] });
});

test("candidates are not in the stop state, recluster or mapSpeaker", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  assert.deepEqual(Object.keys(id.getTransientState()), ["speaker_0"]);
  assert.deepEqual(id._performRecluster(), []);
  assert.equal(id.getSpeakerEmbedding("speaker_1"), null, "no speaker exists for the candidate");
  assert.equal(id.mapSpeaker("speaker_1", 3, "Bea", 9), false);

  // speaker_1 is exactly the id a promotion gives this candidate.
  assert.equal(hear(id, voiceB, 20, 12).speakerId, "speaker_1");
  assert.equal(id.mapSpeaker("speaker_1", 3, "Bea", 9), true);
});

test("a voice held before the cap was reached takes its earlier lines along when folded", () => {
  const { id } = gatedIdentifier();
  id.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  hear(id, oneHot(0), 0, 2);
  assert.equal(hear(id, oneHot(1), 10, 2).speakerId, null);
  assert.equal(hear(id, oneHot(2), 20, 12).speakerId, "speaker_1");

  assert.deepEqual(pick(hear(id, oneHot(1), 40, 2), "forced", "backfill"), {
    forced: true,
    backfill: [{ startTime: 10, endTime: 12 }],
  });
  assert.equal(id._candidates.length, 0);
});

test("a promoted speaker is weighted by the segments it was heard in", () => {
  const { id } = gatedIdentifier();
  hear(id, oneHot(0), 0, 2);
  hear(id, oneHot(1), 10, 3);
  hear(id, oneHot(1), 20, 3);
  assert.equal(hear(id, oneHot(1), 30, 3).speakerId, "speaker_1");
  assert.equal(id.transientCounts.get("speaker_1"), 3);
});

// A live window matches at the gated threshold on about 1.6 s of audio.
test("gated: a finished segment that doesn't match its live window's speaker is judged again", () => {
  const { id } = gatedIdentifier();
  hear(id, oneHot(0), 0, 2);
  const centroid = Array.from(id.getSpeakerEmbedding("speaker_0"));

  id.currentSegmentSpeakerId = "speaker_0";
  assert.equal(hear(id, oneHot(1), 10, 2).speakerId, null);
  assert.equal(id._candidates.length, 1);
  assert.deepEqual(Array.from(id.getSpeakerEmbedding("speaker_0")), centroid);

  id.currentSegmentSpeakerId = "speaker_0";
  assert.equal(hear(id, oneHot(0), 20, 2).speakerId, "speaker_0");
});

test("gated: a held voice's lines go to the speaker a stored profile then confirms", () => {
  const { id } = gatedIdentifier({
    profiles: [{ id: 7, display_name: "Bea", embedding: oneHot(1) }],
  });
  hear(id, oneHot(0), 0, 2);

  // 0.55 like the profile: under its 0.6, so the voice is held.
  const drifted = oneHot(2);
  drifted[1] = 0.55;
  drifted[2] = Math.sqrt(1 - 0.55 ** 2);
  assert.equal(hear(id, drifted, 10, 2).speakerId, null);

  assert.deepEqual(pick(hear(id, oneHot(1), 20, 2), "speakerId", "displayName", "backfill"), {
    speakerId: "speaker_1",
    displayName: "Bea",
    backfill: [{ startTime: 10, endTime: 12 }],
  });
  assert.equal(id._candidates.length, 0);
});

// Feeds 5 s of a new voice's live windows beside one confirmed speaker and
// counts the embeddings extracted.
async function countLiveExtractions({ gated }) {
  let extractions = 0;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => {
      extractions += 1;
      return voiceB;
    },
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.setSpeakerLimit({ maxSpeakers: 7, gated });
  identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  identifier._getVadProbability = async () => 1;
  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);

  for (let cursor = 0; cursor < 16000 * 5; cursor += 512) {
    await identifier._processWindow(new Float32Array(512), cursor, cursor + 512);
  }
  return { extractions, emitted, identifier };
}

test("a held voice's live windows are throttled like any other voice's", async () => {
  const ungated = await countLiveExtractions({ gated: false });
  const gated = await countLiveExtractions({ gated: true });

  assert.equal(ungated.extractions, 4, "about one extraction per second of speech");
  assert.equal(gated.extractions, ungated.extractions);
  assert.deepEqual(gated.emitted, [], "a held voice is never identified live");
  assert.equal(gated.identifier.currentSegmentSpeakerId, null);
});

test("at most 8 candidates are kept, the weakest dropped first", () => {
  const { id } = gatedIdentifier();
  hear(id, oneHot(0), 0, 2);
  for (let i = 1; i <= 9; i += 1) hear(id, oneHot(i), i * 10, i === 1 ? 1.6 : 3);
  assert.equal(id._candidates.length, 8);
  // The 1.6 s one was dropped, so this starts again.
  assert.equal(hear(id, oneHot(1), 200, 3).speakerId, null);
  const restarted = id._candidates.find((candidate) =>
    candidate.windows.some((window) => window.startTime === 200)
  );
  assert.equal(restarted.windows.length, 1);
});

test("start() resets candidates with the rest of the meeting state", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  id._resetMeetingState();
  assert.equal(id._candidates.length, 0);
});

test("a promotion emits the earlier windows first, flagged retroactive", async () => {
  let voice = null;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voice,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.setSpeakerLimit({ maxSpeakers: 7, gated: true });
  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);

  const finishSegment = async (segmentVoice, startSeconds) => {
    voice = segmentVoice;
    identifier.speechActive = true;
    identifier.speechChunks = [new Float32Array(16000 * 3)];
    identifier.segmentStartSample = 16000 * startSeconds;
    identifier.segmentEndSample = 16000 * (startSeconds + 3);
    await identifier._finalizeSpeechSegment();
  };

  await finishSegment(voiceA, 0);
  for (const startSeconds of [10, 20, 30]) await finishSegment(voiceB, startSeconds);

  assert.deepEqual(
    emitted.map((e) => [e.speakerId, !!e.retroactive]),
    [
      ["speaker_0", false],
      ["speaker_1", true],
      ["speaker_1", true],
      ["speaker_1", false],
    ]
  );
  assert.deepEqual(
    emitted.map((e) => e.startTime),
    [0, 9.25, 19.25, 29.25],
    "the earlier windows go out oldest first, before the current one"
  );
});

test("the gate's evidence rule and thresholds are pinned", () => {
  loadIdentifier();
  assert.deepEqual(
    pick(
      require(identifierModulePath),
      "CANDIDATE_MIN_SEGMENTS",
      "CANDIDATE_MIN_SECONDS",
      "CANDIDATE_SOLO_SECONDS",
      "MAX_CANDIDATES",
      "AUTO_MATCH_THRESHOLD"
    ),
    {
      CANDIDATE_MIN_SEGMENTS: 3,
      CANDIDATE_MIN_SECONDS: 8,
      CANDIDATE_SOLO_SECONDS: 12,
      MAX_CANDIDATES: 8,
      AUTO_MATCH_THRESHOLD: 0.45,
    }
  );
});

test("lowering the live limit excludes surplus profiles and the active speaker until raised", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  identifier.setSpeakerLimit({ maxSpeakers: 3, gated: true });
  identifier.getSpeakerProfiles = () => [bea, { id: 8, display_name: "Cam", embedding: voiceC }];
  await speak(voiceA);
  await speak(voiceB);
  await speak(voiceC);

  const events = [];
  identifier.onSpeakerIdentified = (event) => {
    events.push(event);
    if (events.length === 1) identifier.setSpeakerLimit({ maxSpeakers: 1, gated: false });
  };
  await speak(voiceB);
  await speak(voiceC);
  assert.equal(events[0].speakerId, "speaker_1");
  assert.ok(events.length > 2);
  assert.ok(events.slice(1).every((event) => event.speakerId === "speaker_0"));
  assert.deepEqual(Object.keys(identifier.getTransientState()), [
    "speaker_0",
    "speaker_1",
    "speaker_2",
  ]);

  identifier.setSpeakerLimit({ maxSpeakers: 3, gated: true });
  await speak(voiceB);
  assert.equal(events.at(-1).speakerId, "speaker_1");
  assert.equal(events.at(-1).displayName, "Bea");
});

test("an enrolled attendee wins over a weak transient match, including at final rejudgment", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  const enrolledVoice = similarToVoiceA(0.5);
  identifier.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  identifier.getSpeakerProfiles = () => [{ ...bea, embedding: enrolledVoice }];
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  await speak(voiceA);
  await speak(voiceA, enrolledVoice);
  assert.equal(events.at(-2).tentative, true);
  assert.equal(events.at(-1).tentative, undefined);
  assert.equal(events.at(-1).displayName, "Bea");
  assert.equal(events.at(-1).speakerId, "speaker_1");
  assert.equal(events.at(-1).rejudged, true);
  assert.deepEqual(identifier.getSpeakerEmbedding("speaker_0"), voiceA);
});

test("a live forced match backfills the candidate's earlier rejudged turn on finalization", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  identifier.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  await speak(voiceA);
  await speak(voiceA, voiceB);
  identifier.getSpeakerProfiles = () => [{ ...bea, embedding: voiceC }];
  await speak(voiceC);
  await speak(voiceB);
  const backfilled = events.filter((event) => event.retroactive);
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0].speakerId, events.at(-1).speakerId);
  assert.equal(backfilled[0].rejudged, true);
  assert.ok(backfilled[0].speechEndTime < 8);
  assert.equal(identifier._candidates.length, 0);
});

test("re-enabling identification only backfills turns heard while enabled", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  identifier.setSpeakerLimit({ maxSpeakers: 3, gated: true });
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  await speak(voiceA);
  await speak(voiceB);
  identifier.setEnabled(false);
  await speak(voiceB);
  await speak(voiceB);
  identifier.setEnabled(true);
  await speak(voiceB);
  await speak(voiceB);
  const replayedStarts = events
    .filter((event) => event.retroactive)
    .map((event) => event.speechStartTime);
  assert.ok(
    replayedStarts.some((start) => start < 4),
    "retains evidence from the enabled turn"
  );
  assert.ok(
    replayedStarts.every((start) => start < 4 || start > 15),
    "excludes both disabled turns"
  );
  assert.equal(events.at(-1).speakerId, "speaker_1");
});

test("queued audio keeps its position and toggle state when the identifier is behind", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voiceA,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.running = true;
  identifier.session = {};
  identifier._getVadProbability = async () => 1;
  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);
  const fiveSeconds = Buffer.alloc(24000 * 2 * 5);
  const first = identifier.feedAudio(fiveSeconds);
  identifier.setEnabled(false);
  const disabled = identifier.feedAudio(fiveSeconds);
  identifier.setEnabled(true);
  const last = identifier.feedAudio(fiveSeconds);
  const stopping = identifier.stop();
  identifier.setEnabled(false); // A debounced toggle left over from the recording.
  const [, , , finalState] = await Promise.all([first, disabled, last, stopping]);
  assert.deepEqual(Object.keys(finalState), ["speaker_0"]);
  assert.ok(emitted.some((event) => event.speechStartTime === 0));
  assert.ok(emitted.some((event) => event.startTime >= 10));
  assert.ok(emitted.every((event) => event.speechEndTime < 5 || event.startTime >= 10));
});

test("an enrolled overflow voice cannot train the weakly matching speaker it is folded onto", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  const enrolledVoice = similarToVoiceA(0.5);
  identifier.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  identifier.getSpeakerProfiles = () => [
    { ...bea, embedding: enrolledVoice },
    { id: 8, display_name: "Cam", embedding: voiceC },
  ];
  await speak(voiceA);
  await speak(voiceC);
  await speak(enrolledVoice);
  assert.deepEqual(identifier.getSpeakerEmbedding("speaker_0"), voiceA);
  assert.equal(identifier.getConfirmedSpeakerCount(), 2);
});

test("Silero VAD metadata helper supports ORT 1.27 Array inputMetadata and object maps", () => {
  const { readInputMetadata, matchVadStateOutput } = loadIdentifier();
  const arraySession = {
    inputMetadata: [
      { name: "input", shape: [1, 512] },
      { name: "h", shape: [2, 1, 64] },
      { name: "c", shape: [2, 1, 64] },
    ],
  };
  assert.deepEqual(readInputMetadata(arraySession, "h"), { name: "h", shape: [2, 1, 64] });
  assert.deepEqual(readInputMetadata(arraySession, "c"), { name: "c", shape: [2, 1, 64] });
  assert.equal(readInputMetadata(arraySession, "missing"), null);

  const mapSession = { inputMetadata: { state: { dimensions: [2, 1, 128] } } };
  assert.deepEqual(readInputMetadata(mapSession, "state"), { dimensions: [2, 1, 128] });

  assert.equal(matchVadStateOutput("h", ["output", "new_h", "new_c"]), "new_h");
  assert.equal(matchVadStateOutput("c", ["output", "new_h", "new_c"]), "new_c");
  assert.equal(matchVadStateOutput("state", ["output", "stateN"]), "stateN");
  assert.equal(matchVadStateOutput("h", ["output", "h_out", "c_out"]), "h_out");
});

test("Silero VAD carries new_h and new_c LSTM state across frames with Array inputMetadata", async (t) => {
  const seenH = [];
  const seenC = [];
  let frame = 0;

  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  }

  const fakeSession = {
    inputNames: ["input", "sr", "h", "c"],
    outputNames: ["output", "new_h", "new_c"],
    inputMetadata: [
      { name: "input", shape: [1, 512] },
      { name: "sr", shape: [1] },
      { name: "h", shape: [2, 1, 4] },
      { name: "c", shape: [2, 1, 4] },
    ],
    run: async (feeds) => {
      seenH.push(feeds.h.data[0]);
      seenC.push(feeds.c.data[0]);
      frame += 1;
      return {
        output: { data: new Float32Array([0.9]) },
        new_h: { data: new Float32Array(8).fill(frame * 10) },
        new_c: { data: new Float32Array(8).fill(frame * 100) },
      };
    },
  };

  const { LiveSpeakerIdentifier, restore } = loadIdentifier({
    ort: () => ({
      Tensor: FakeTensor,
      InferenceSession: { create: async () => fakeSession },
    }),
  });
  t.after(restore);

  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);
  await identifier.start(() => {}, {});

  await identifier._getVadProbability(new Float32Array(512));
  await identifier._getVadProbability(new Float32Array(512));
  await identifier._getVadProbability(new Float32Array(512));

  assert.deepEqual(seenH, [0, 10, 20], "new_h must carry into the next frame's h tensor");
  assert.deepEqual(seenC, [0, 100, 200], "new_c must carry into the next frame's c tensor");
});

test("rolling pyannote segmentation separates 2 continuous speakers with 0ms silence and emits boundaries", async () => {
  const NUM_FRAMES = 589;
  const NUM_CLASSES = 7;
  // Build synthetic logits for any 10s window based on absolute timeline:
  // [0..4s) -> speaker 0 (amplitude +0.5), [4..10s) -> speaker 1 (amplitude -0.5).
  function makeLogitsForWindow(samples) {
    const logits = new Float32Array(NUM_FRAMES * NUM_CLASSES).fill(-5);
    for (let f = 0; f < NUM_FRAMES; f++) {
      const center = Math.min(samples.length - 1, Math.round((0.03097 + f * 0.016875) * 16000));
      const val = samples[center];
      const cls = val > 0.1 ? 1 : val < -0.1 ? 2 : 0;
      logits[f * NUM_CLASSES + cls] = 5;
    }
    return logits;
  }

  const workerStub = {
    generation: 1,
    getActiveProvider: () => "cuda",
    request: async (method, payload) => {
      if (method === "segmentation.load" || method === "segmentation.unload") return { ok: true };
      if (method === "segmentation.run") {
        const samples = new Float32Array(payload.samplesBuffer);
        const logits = makeLogitsForWindow(samples);
        return { logitsBuffer: logits.buffer, numFrames: NUM_FRAMES };
      }
      return {};
    },
    releaseIfIdle: async () => {},
  };

  const { LiveSpeakerIdentifier } = loadIdentifier({
    onnxWorkerClient: workerStub,
    extractEmbeddingFromSamples: async (samples) => {
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i];
      return sum / samples.length >= 0 ? voiceA : voiceB;
    },
  });

  const identifier = new LiveSpeakerIdentifier();
  identifier.setDiarizationManager({
    isVadModelDownloaded: () => true,
    getVadModelPath: () => __filename,
    isSegmentationModelDownloaded: () => true,
    getSegmentationModelPath: () => __filename,
  });
  identifier.session = {};
  identifier.running = true;
  identifier.setSpeakerLimit({ maxSpeakers: 7, gated: true });
  identifier._getVadProbability = async () => 0.95; // Continuous speech: 0 ms silence!

  const identified = [];
  const boundaries = [];
  identifier.onSpeakerIdentified = (ev) => identified.push(ev);
  identifier.onSpeakerBoundary = (ev) => boundaries.push(ev);

  // Feed 9 seconds of 16 kHz audio: 0..4s speaker A (+0.5), 4..9s speaker B (-0.5)
  const totalWindows = Math.ceil((16000 * 9) / 512);
  let cursor = 0;
  for (let i = 0; i < totalWindows; i++) {
    const val = cursor < 16000 * 4 ? 0.5 : -0.5;
    const win = new Float32Array(512).fill(val);
    identifier.sampleCursor = cursor + 512;
    await identifier._processWindow(win, cursor, cursor + 512);
    cursor += 512;
  }
  await identifier.stop();

  const speakerIds = new Set(identified.map((ev) => ev.speakerId));
  assert.ok(speakerIds.has("speaker_0"), "first speaker must be identified");
  assert.ok(
    speakerIds.has("speaker_1"),
    "second speaker must be promoted during continuous speech with 0ms silence"
  );
  assert.ok(
    boundaries.some(
      (b) => b.reason === "speaker_change" && b.boundarySec >= 3.5 && b.boundarySec <= 4.5
    ),
    "onSpeakerBoundary must fire near the 4s speaker transition"
  );
});

test("rolling pyannote emits a silence boundary after ~450ms pause following speech", async () => {
  const workerStub = {
    generation: 1,
    getActiveProvider: () => "cuda",
    request: async () => ({ ok: true }),
    releaseIfIdle: async () => {},
  };
  const { LiveSpeakerIdentifier } = loadIdentifier({ onnxWorkerClient: workerStub });
  const identifier = new LiveSpeakerIdentifier();
  identifier.setDiarizationManager({
    isVadModelDownloaded: () => true,
    getVadModelPath: () => __filename,
    isSegmentationModelDownloaded: () => true,
    getSegmentationModelPath: () => __filename,
  });
  identifier.session = {};
  identifier.running = true;

  let prob = 0.95;
  identifier._getVadProbability = async () => prob;
  const boundaries = [];
  identifier.onSpeakerBoundary = (ev) => boundaries.push(ev);

  let cursor = 0;
  for (let i = 0; i < 10; i++) {
    identifier.sampleCursor = cursor + 512;
    await identifier._processWindow(new Float32Array(512), cursor, cursor + 512);
    cursor += 512;
  }
  prob = 0.01;
  for (let i = 0; i < 16; i++) {
    identifier.sampleCursor = cursor + 512;
    await identifier._processWindow(new Float32Array(512), cursor, cursor + 512);
    cursor += 512;
  }

  assert.equal(
    boundaries.filter((b) => b.reason === "silence").length,
    1,
    "a single silence boundary must fire after >= 14 silent windows following speech"
  );
});

test("rolling pyannote promotes a similar second co-host instead of absorbing their candidate every step", async () => {
  const NUM_FRAMES = 589;
  const NUM_CLASSES = 7;
  // Two similar male co-hosts with cosine ~0.52 (below PYANNOTE_AUTO_MATCH_THRESHOLD 0.58,
  // but above legacy VAD AUTO_MATCH_THRESHOLD 0.45 that previously caused a candidate death loop).
  const hostA = new Float32Array([1, 0, 0, 0]);
  const hostB = new Float32Array([0.52, Math.sqrt(1 - 0.52 * 0.52), 0, 0]);

  function makeLogitsForWindow(samples) {
    const logits = new Float32Array(NUM_FRAMES * NUM_CLASSES).fill(-5);
    for (let f = 0; f < NUM_FRAMES; f++) {
      const center = Math.min(samples.length - 1, Math.round((0.03097 + f * 0.016875) * 16000));
      const val = samples[center];
      const cls = val > 0.1 ? 1 : val < -0.1 ? 2 : 0;
      logits[f * NUM_CLASSES + cls] = 5;
    }
    return logits;
  }

  const workerStub = {
    generation: 1,
    getActiveProvider: () => "cuda",
    request: async (method, payload) => {
      if (method === "segmentation.load" || method === "segmentation.unload") return { ok: true };
      if (method === "segmentation.run") {
        const samples = new Float32Array(payload.samplesBuffer);
        const logits = makeLogitsForWindow(samples);
        return { logitsBuffer: logits.buffer, numFrames: NUM_FRAMES };
      }
      return {};
    },
    releaseIfIdle: async () => {},
  };

  const { LiveSpeakerIdentifier } = loadIdentifier({
    onnxWorkerClient: workerStub,
    extractEmbeddingFromSamples: async (samples) => {
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i];
      return sum / samples.length >= 0 ? hostA : hostB;
    },
  });

  const identifier = new LiveSpeakerIdentifier();
  identifier.setDiarizationManager({
    isVadModelDownloaded: () => true,
    getVadModelPath: () => __filename,
    isSegmentationModelDownloaded: () => true,
    getSegmentationModelPath: () => __filename,
  });
  identifier.session = {};
  identifier.running = true;
  identifier.setSpeakerLimit({ maxSpeakers: 6, gated: true });
  identifier._getVadProbability = async () => 0.95;

  const identified = [];
  identifier.onSpeakerIdentified = (ev) => identified.push(ev);

  // 0..3.5s host A, then 3.5..9.5s host B (overlapping in the rolling 10s window with host A)
  const totalWindows = Math.ceil((16000 * 9.5) / 512);
  let cursor = 0;
  for (let i = 0; i < totalWindows; i++) {
    const val = cursor < 16000 * 3.5 ? 0.5 : -0.5;
    const win = new Float32Array(512).fill(val);
    identifier.sampleCursor = cursor + 512;
    await identifier._processWindow(win, cursor, cursor + 512);
    cursor += 512;
  }
  await identifier.stop();

  const speakerIds = new Set(identified.map((ev) => ev.speakerId));
  assert.ok(speakerIds.has("speaker_0"), "host A must be speaker_0");
  assert.ok(
    speakerIds.has("speaker_1"),
    "similar co-host B (cos 0.52) must promote to speaker_1 instead of being absorbed"
  );
});

test("rolling pyannote maps high-similarity self-splits (>= 0.70) back to the active speaker without phantom candidates", async () => {
  const NUM_FRAMES = 589;
  const NUM_CLASSES = 7;
  // Same person split by pyannote into two local slots with cosine 0.80 >= RECLUSTER_THRESHOLD (0.70)
  const voiceMain = new Float32Array([1, 0, 0, 0]);
  const voiceSplit = new Float32Array([0.8, 0.6, 0, 0]);

  function makeLogitsForWindow(samples) {
    const logits = new Float32Array(NUM_FRAMES * NUM_CLASSES).fill(-5);
    for (let f = 0; f < NUM_FRAMES; f++) {
      const center = Math.min(samples.length - 1, Math.round((0.03097 + f * 0.016875) * 16000));
      const val = samples[center];
      const cls = val > 0.1 ? 1 : val < -0.1 ? 2 : 0;
      logits[f * NUM_CLASSES + cls] = 5;
    }
    return logits;
  }

  const workerStub = {
    generation: 1,
    getActiveProvider: () => "cuda",
    request: async (method, payload) => {
      if (method === "segmentation.load" || method === "segmentation.unload") return { ok: true };
      if (method === "segmentation.run") {
        const samples = new Float32Array(payload.samplesBuffer);
        const logits = makeLogitsForWindow(samples);
        return { logitsBuffer: logits.buffer, numFrames: NUM_FRAMES };
      }
      return {};
    },
    releaseIfIdle: async () => {},
  };

  const { LiveSpeakerIdentifier } = loadIdentifier({
    onnxWorkerClient: workerStub,
    extractEmbeddingFromSamples: async (samples) => {
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i];
      return sum / samples.length >= 0 ? voiceMain : voiceSplit;
    },
  });

  const identifier = new LiveSpeakerIdentifier();
  identifier.setDiarizationManager({
    isVadModelDownloaded: () => true,
    getVadModelPath: () => __filename,
    isSegmentationModelDownloaded: () => true,
    getSegmentationModelPath: () => __filename,
  });
  identifier.session = {};
  identifier.running = true;
  identifier.setSpeakerLimit({ maxSpeakers: 6, gated: true });
  identifier._getVadProbability = async () => 0.95;

  const identified = [];
  identifier.onSpeakerIdentified = (ev) => identified.push(ev);

  const totalWindows = Math.ceil((16000 * 9.5) / 512);
  let cursor = 0;
  for (let i = 0; i < totalWindows; i++) {
    const val = cursor < 16000 * 3.5 ? 0.5 : -0.5;
    const win = new Float32Array(512).fill(val);
    identifier.sampleCursor = cursor + 512;
    await identifier._processWindow(win, cursor, cursor + 512);
    cursor += 512;
  }
  await identifier.stop();

  const speakerIds = new Set(identified.map((ev) => ev.speakerId));
  assert.deepEqual([...speakerIds], ["speaker_0"], "self-split at cos 0.80 must stay speaker_0");
});

test("live Pyannote tracks settled horizon, merges contiguous candidate backfill, and skips fake mid-sentence boundary on promotion", async () => {
  const NUM_FRAMES = 589;
  const NUM_CLASSES = 7;
  const voiceA = new Float32Array([1, 0, 0, 0]);
  const voiceB = new Float32Array([0, 1, 0, 0]);

  function makeLogitsForWindow(samples) {
    const logits = new Float32Array(NUM_FRAMES * NUM_CLASSES).fill(-5);
    for (let f = 0; f < NUM_FRAMES; f++) {
      const center = Math.min(samples.length - 1, Math.round((0.03097 + f * 0.016875) * 16000));
      const val = samples[center];
      const cls = val > 0.1 ? 1 : val < -0.1 ? 2 : 0;
      logits[f * NUM_CLASSES + cls] = 5;
    }
    return logits;
  }

  const workerStub = {
    generation: 1,
    getActiveProvider: () => "cuda",
    request: async (method, payload) => {
      if (method === "segmentation.load" || method === "segmentation.unload") return { ok: true };
      if (method === "segmentation.run") {
        const samples = new Float32Array(payload.samplesBuffer);
        const logits = makeLogitsForWindow(samples);
        return { logitsBuffer: logits.buffer, numFrames: NUM_FRAMES };
      }
      return {};
    },
    releaseIfIdle: async () => {},
  };

  const { LiveSpeakerIdentifier } = loadIdentifier({
    onnxWorkerClient: workerStub,
    extractEmbeddingFromSamples: async (samples) => {
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i];
      return sum / samples.length >= 0 ? voiceA : voiceB;
    },
  });

  const identifier = new LiveSpeakerIdentifier();
  identifier.setDiarizationManager({
    isVadModelDownloaded: () => true,
    getVadModelPath: () => __filename,
    isSegmentationModelDownloaded: () => true,
    getSegmentationModelPath: () => __filename,
  });
  identifier.session = {};
  identifier.running = true;
  identifier.setSpeakerLimit({ maxSpeakers: 6, gated: true });
  identifier._getVadProbability = async () => 0.95;

  const identified = [];
  const boundaries = [];
  identifier.onSpeakerIdentified = (ev) => identified.push(ev);
  identifier.onSpeakerBoundary = (ev) => boundaries.push(ev);

  assert.equal(
    identifier.getSettledTimeSec(),
    null,
    "settled horizon starts null before first step"
  );

  // Speaker A: 0..3.0s (+0.5), brief 0.2s pause 3.0..3.2s (0), Speaker B: 3.2..9.0s (-0.5)
  const totalWindows = Math.ceil((16000 * 9.0) / 512);
  let cursor = 0;
  for (let i = 0; i < totalWindows; i++) {
    const tSec = cursor / 16000;
    const val = tSec < 3.0 ? 0.5 : tSec >= 3.2 ? -0.5 : 0;
    const win = new Float32Array(512).fill(val);
    identifier.sampleCursor = cursor + 512;
    await identifier._processWindow(win, cursor, cursor + 512);
    cursor += 512;
  }
  assert.ok(
    identifier.getSettledTimeSec() >= 7.0,
    `expected settled horizon >= 7.0s, got ${identifier.getSettledTimeSec()}`
  );
  await identifier.stop();

  const speakerChanges = boundaries.filter((b) => b.reason === "speaker_change");
  assert.equal(
    speakerChanges.length,
    1,
    `expected exactly 1 speaker_change boundary (no fake split on candidate promotion), got ${JSON.stringify(speakerChanges)}`
  );
  assert.ok(
    speakerChanges[0].boundarySec >= 2.95 && speakerChanges[0].boundarySec <= 3.25,
    `expected boundary near pause midpoint [2.95, 3.25], got ${speakerChanges[0].boundarySec}`
  );

  const retroSpeaker1 = identified.filter((ev) => ev.speakerId === "speaker_1" && ev.retroactive);
  assert.ok(
    retroSpeaker1.length <= 1,
    "contiguous candidate windows must merge into 1 retroactive backfill range"
  );
  const allSpeakerIds = new Set(identified.map((ev) => ev.speakerId));
  assert.deepEqual([...allSpeakerIds].sort(), ["speaker_0", "speaker_1"]);
});

test("ad-hoc strictMatch profiles require 0.68 similarity and 0.06 margin", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  const query = new Float32Array([1, 0, 0]);

  // 0.65 similarity passes calendar-attendee matching (0.60) but fails strict ad-hoc matching (0.68).
  const borderVoice = new Float32Array([0.65, Math.sqrt(1 - 0.65 * 0.65), 0]);
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: borderVoice, strictMatch: false },
  ];
  assert.equal(identifier._findStoredProfileMatch(query)?.display_name, "Alice");

  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: borderVoice, strictMatch: true },
  ];
  assert.equal(identifier._findStoredProfileMatch(query), null);

  // 0.75 similarity with >= 0.06 margin matches strict ad-hoc profile; narrow 0.04 margin rejects.
  const strongVoice = new Float32Array([0.75, Math.sqrt(1 - 0.75 * 0.75), 0]);
  const runnerUpTight = new Float32Array([0.71, 0, Math.sqrt(1 - 0.71 * 0.71)]);
  const runnerUpFar = new Float32Array([0.65, 0, Math.sqrt(1 - 0.65 * 0.65)]);

  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: strongVoice, strictMatch: true },
    { id: 2, display_name: "Bob", embedding: runnerUpTight, strictMatch: true },
  ];
  assert.equal(identifier._findStoredProfileMatch(query), null);

  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: strongVoice, strictMatch: true },
    { id: 2, display_name: "Bob", embedding: runnerUpFar, strictMatch: true },
  ];
  assert.equal(identifier._findStoredProfileMatch(query)?.display_name, "Alice");
});

test("bufferToFloat32 and stored profile matching handle unaligned SQLite BLOBs without RangeError", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  const query = new Float32Array([1, 0, 0, 0]);

  // Construct a Buffer with byteOffset % 4 === 1 (unaligned).
  const raw = Buffer.from(query.buffer);
  const padded = Buffer.alloc(raw.length + 1);
  raw.copy(padded, 1);
  const unaligned = padded.subarray(1);
  assert.equal(unaligned.byteOffset % 4, 1);

  const decoded = bufferToFloat32(unaligned);
  assert.ok(decoded instanceof Float32Array);
  assert.deepEqual([...decoded], [1, 0, 0, 0]);

  // Invalid / non-multiple-of-4-byte buffers return null safely.
  assert.equal(bufferToFloat32(Buffer.alloc(3)), null);
  assert.equal(bufferToFloat32(Buffer.alloc(0)), null);
  assert.equal(bufferToFloat32(null), null);

  // _findStoredProfileMatch matches unaligned profile BLOBs and skips malformed ones cleanly.
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Corrupt", embedding: Buffer.alloc(3) },
    { id: 2, display_name: "Unaligned Alice", embedding: unaligned },
  ];
  assert.equal(identifier._findStoredProfileMatch(query)?.display_name, "Unaligned Alice");
});
