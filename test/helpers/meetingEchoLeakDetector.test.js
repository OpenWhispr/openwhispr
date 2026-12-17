const test = require("node:test");
const assert = require("node:assert/strict");

const MeetingEchoLeakDetector = require("../../src/helpers/meetingEchoLeakDetector");

test("shouldSuppressMicSegment keeps bleed evidence even when share stays below render-bleed gate", () => {
  const detector = new MeetingEchoLeakDetector();
  const nowMs = 10_000;

  detector.systemHistory = [
    {
      timestampMs: nowMs - 250,
      durationMs: 120,
      rms: 0.02,
      samples: new Float32Array(2400),
    },
  ];

  detector.micHistory = [
    {
      timestampMs: nowMs - 420,
      durationMs: 120,
      rms: 0.02,
      correlation: 0.77,
      residualRatio: 0.4,
      explainedRatio: 0.6,
      systemRms: 0.02,
      micToSystemRatio: 1.1,
      state: "double_talk",
    },
    {
      timestampMs: nowMs - 300,
      durationMs: 120,
      rms: 0.02,
      correlation: 0.15,
      residualRatio: 0.9,
      explainedRatio: 0.1,
      systemRms: 0.02,
      micToSystemRatio: 1.1,
      state: "clean_local",
    },
    {
      timestampMs: nowMs - 180,
      durationMs: 120,
      rms: 0.02,
      correlation: 0.1,
      residualRatio: 0.95,
      explainedRatio: 0.05,
      systemRms: 0.02,
      micToSystemRatio: 1.1,
      state: "clean_local",
    },
    {
      timestampMs: nowMs - 60,
      durationMs: 120,
      rms: 0.02,
      correlation: 0.2,
      residualRatio: 0.85,
      explainedRatio: 0.15,
      systemRms: 0.02,
      micToSystemRatio: 1.1,
      state: "clean_local",
    },
  ];

  const result = detector.shouldSuppressMicSegment(nowMs - 500, nowMs);

  assert.equal(result.suppress, false);
  assert.equal(result.reason, "double_talk");
  assert.equal(result.hasBleedEvidence, true);
  assert.equal(result.likelyRenderBleed, false);
  assert.equal(result.bleedMatchCount, 1);
  assert.equal(result.sampleCount, 4);
});

const fx = require("./harness/pcmFixtures");

const CHUNK = 800; // renderer mic chunk = 800 samples @ 24 kHz ≈ 33 ms
const REF_MS = 1200; // ≥ 800 + 12000 samples so the lag search has a full window

// Feeds `reference` to the detector as system chunks and returns the sample index of the window end.
function feedReference(detector, reference, startMs = 0) {
  const chunks = fx.chunkBuffer(fx.toInt16Buffer(reference), CHUNK);
  chunks.forEach((chunk, i) =>
    detector.recordSystemChunk(chunk, startMs + Math.round((i * CHUNK * 1000) / 24000))
  );
  return reference.length;
}

// Mic chunk that "hears" the reference `delayMs` late: the reference slice that
// ends `delayMs` before the window end.
function delayedReferenceSlice(reference, delayMs, gain) {
  const delaySamples = Math.round((delayMs / 1000) * 24000);
  const end = reference.length - delaySamples;
  return fx.scale(reference.subarray(end - CHUNK, end), gain);
}

test("PCM: a −12 dB copy of the reference delayed 100 ms reads as render bleed and mutes", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 11 });
  feedReference(detector, reference);
  const mic = delayedReferenceSlice(reference, 100, fx.dbToGain(-12));

  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(mic), REF_MS);

  assert.ok(analysis.rms >= 0.006, `mic rms ${analysis.rms} must clear MIN_RMS`);
  assert.equal(analysis.state, "suspected_render_bleed");
  assert.ok(analysis.correlation > 0.95, `corr ${analysis.correlation}`);
  assert.ok(analysis.residualRatio < 0.1, `residual ${analysis.residualRatio}`);
  assert.ok(
    analysis.micToSystemRatio > 0.2 && analysis.micToSystemRatio < 0.3,
    `ratio ${analysis.micToSystemRatio}`
  );
  assert.equal(analysis.shouldMute, true);
});

test("PCM: the field double-talk profile (corr 0.76–0.83, mic louder than reference) reads as double_talk and does NOT mute", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 21 });
  feedReference(detector, reference);
  // mic = 1.2·delayed reference + 0.9·independent local speech ⇒ corr = 1.2/√(1.44+0.81) = 0.8
  const bleed = delayedReferenceSlice(reference, 100, 1.2);
  const local = fx.scale(
    fx.makeSeededNoise({ durationMs: (CHUNK * 1000) / 24000, amplitude: 0.2, seed: 99 }),
    0.9
  );
  const mic = fx.mix(bleed, local);

  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(mic), REF_MS);

  assert.equal(analysis.state, "double_talk");
  assert.ok(
    analysis.correlation >= 0.72 && analysis.correlation <= 0.88,
    `corr ${analysis.correlation}`
  );
  assert.ok(
    analysis.residualRatio > 0.25 && analysis.residualRatio < 0.5,
    `residual ${analysis.residualRatio}`
  );
  assert.ok(
    analysis.micToSystemRatio > 1.3,
    `ratio ${analysis.micToSystemRatio} (louder than reference)`
  );
  assert.equal(analysis.shouldMute, false);
});

test("PCM: uncorrelated local speech reads clean_local with low correlation", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 31 });
  feedReference(detector, reference);
  const mic = fx.makeSeededNoise({ durationMs: (CHUNK * 1000) / 24000, amplitude: 0.2, seed: 77 });

  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(mic), REF_MS);

  assert.equal(analysis.state, "clean_local");
  assert.ok(analysis.correlation < 0.3, `corr ${analysis.correlation}`);
  assert.equal(analysis.shouldMute, false);
});

test("PCM: a bleed copy whose delay falls off the 5 ms lag grid is detected and mutes", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 41 });
  feedReference(detector, reference);
  const mic = delayedReferenceSlice(reference, 102.5, fx.dbToGain(-12)); // 2460 samples: 60 off the 120-sample grid

  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(mic), REF_MS);

  assert.equal(analysis.state, "suspected_render_bleed");
  assert.ok(analysis.correlation > 0.95, `corr ${analysis.correlation}`);
  assert.equal(analysis.shouldMute, true);
});

test("PCM: room-filtered bleed with scrambled high-frequency phase still registers via voice-band correlation", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.25, seed: 61 });
  feedReference(detector, reference);
  const rawSlice = delayedReferenceSlice(reference, 87.3, fx.dbToGain(-10));
  // 4-tap moving-average low-pass simulates laptop speaker->room high-frequency rolloff.
  const filtered = new Float32Array(rawSlice.length);
  for (let i = 0; i < rawSlice.length; i++) {
    let acc = 0;
    let count = 0;
    for (let k = 0; k < 4 && i - k >= 0; k++) {
      acc += rawSlice[i - k];
      count++;
    }
    filtered[i] = acc / count;
  }

  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(filtered), REF_MS);

  assert.equal(analysis.state, "suspected_render_bleed");
  assert.ok(analysis.correlation >= 0.62, `corr ${analysis.correlation}`);
});

test("PCM (limitation): a bleed copy below MIN_RMS is returned unanalyzed as clean_local", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 51 });
  feedReference(detector, reference);
  const mic = delayedReferenceSlice(reference, 100, 0.04); // rms ≈ 0.0046 < 0.006

  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(mic), REF_MS);

  assert.ok(analysis.rms < 0.006, `rms ${analysis.rms}`);
  assert.equal(analysis.state, "clean_local");
  assert.equal(analysis.correlation, 0);
  assert.equal(analysis.shouldMute, false);
});

// Speech-like amplitude-modulated signal (syllable envelope over carrier noise)
// that reflects real voice dynamics across 5 ms RMS envelope frames.
function makeSpeechLike({ durationMs, amplitude = 0.25, seed = 1, envelopeFreqHz = 6, phase = 0 }) {
  const noise = fx.makeSeededNoise({ durationMs, amplitude, seed });
  const out = new Float32Array(noise.length);
  for (let i = 0; i < noise.length; i += 1) {
    const t = i / 24000;
    const syllable = Math.max(0, Math.sin(2 * Math.PI * envelopeFreqHz * t + phase));
    const modulation = 0.05 + 0.95 * syllable * syllable;
    out[i] = noise[i] * modulation;
  }
  return out;
}

function feedMicSpeechSeries(detector, reference, { delayMs, gain, startMs = REF_MS, chunks = 8 }) {
  const delaySamples = Math.round((delayMs / 1000) * 24000);
  const seriesStart = reference.length - delaySamples - chunks * CHUNK;
  let lastAnalysis = null;
  for (let i = 0; i < chunks; i += 1) {
    const start = seriesStart + i * CHUNK;
    const slice = fx.scale(reference.subarray(start, start + CHUNK), gain);
    lastAnalysis = detector.analyzeMicChunk(
      fx.toInt16Buffer(slice),
      startMs + Math.round((i * CHUNK * 1000) / 24000)
    );
  }
  return lastAnalysis;
}

test("Envelope: off-grid 102.5 ms delayed speech bleed is detected via RMS energy envelopes", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = makeSpeechLike({ durationMs: 1800, seed: 101, envelopeFreqHz: 5 });
  feedReference(detector, reference);

  const analysis = feedMicSpeechSeries(detector, reference, {
    delayMs: 102.5,
    gain: fx.dbToGain(-12),
    startMs: 1800,
    chunks: 9,
  });

  assert.equal(analysis.state, "suspected_render_bleed");
  assert.ok(
    analysis.correlation > 0.85,
    `expected high envelope corr, got ${analysis.correlation}`
  );
  assert.equal(detector.hasRecentBleed(1800 + 300), true);
  assert.equal(detector.hasProbedSystemAudio(1000), true);
});

test("Envelope: phase-inverted off-grid speech bleed is still detected", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = makeSpeechLike({ durationMs: 1800, seed: 103, envelopeFreqHz: 4.5 });
  feedReference(detector, reference);

  const analysis = feedMicSpeechSeries(detector, reference, {
    delayMs: 137.5,
    gain: -fx.dbToGain(-10),
    startMs: 1800,
    chunks: 9,
  });

  assert.equal(analysis.state, "suspected_render_bleed");
  assert.ok(analysis.correlation > 0.85, `corr ${analysis.correlation}`);
});

test("Envelope: uncorrelated speech reads clean_local and does not set bleedObserved", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = makeSpeechLike({ durationMs: 1800, seed: 201, envelopeFreqHz: 5 });
  const local = makeSpeechLike({ durationMs: 400, seed: 303, envelopeFreqHz: 8.3, phase: 1.7 });
  feedReference(detector, reference);

  const chunks = fx.chunkBuffer(fx.toInt16Buffer(local), CHUNK);
  let lastAnalysis = null;
  chunks.forEach((chunk, i) => {
    lastAnalysis = detector.analyzeMicChunk(chunk, 1800 + Math.round((i * CHUNK * 1000) / 24000));
  });

  assert.equal(lastAnalysis.state, "clean_local");
  assert.equal(detector.hasRecentBleed(2200), false);
});

test("hasRecentBleed decays after 15 s of clean system speech (switching from speakers to headphones)", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = makeSpeechLike({ durationMs: 1800, seed: 501, envelopeFreqHz: 5 });
  feedReference(detector, reference);
  feedMicSpeechSeries(detector, reference, { delayMs: 100, gain: 0.4, startMs: 1800, chunks: 9 });
  assert.equal(detector.hasRecentBleed(2200), true);

  // User puts on headphones at t=2200 ms; remote keeps speaking cleanly for 16 seconds.
  const cleanRemote = makeSpeechLike({ durationMs: 16_000, seed: 502, envelopeFreqHz: 5 });
  feedReference(detector, cleanRemote, 2200);
  assert.equal(detector.hasRecentBleed(18_300), false);
});

test("stale system ring buffer is cleared after system audio stops so later mic speech never false-matches", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = makeSpeechLike({ durationMs: 1800, seed: 601, envelopeFreqHz: 5 });
  feedReference(detector, reference);

  // 10 seconds later with no further system chunks, even an identical waveform is awaiting_reference.
  const copy = delayedReferenceSlice(reference, 100, fx.dbToGain(-12));
  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(copy), 12_000);
  assert.equal(analysis.state, "awaiting_reference");
  assert.equal(analysis.shouldMute, false);
});

test("reset clears ring buffers and session bleed tracking", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = makeSpeechLike({ durationMs: 1800, seed: 401, envelopeFreqHz: 5 });
  feedReference(detector, reference);
  feedMicSpeechSeries(detector, reference, { delayMs: 100, gain: 0.4, startMs: 1800, chunks: 9 });
  assert.equal(detector.hasRecentBleed(2100), true);
  assert.equal(detector.hasProbedSystemAudio(1000), true);

  detector.reset();
  assert.equal(detector.hasRecentBleed(2200), false);
  assert.equal(detector.hasProbedSystemAudio(100), false);
});

test("M13: low-volume speaker bleed in [0.003, 0.006) trips lastBleedObservedAtMs while system is speaking", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 55 });
  feedReference(detector, reference);
  const lowBleed = delayedReferenceSlice(reference, 100, 0.04); // rms ≈ 0.0046 in [0.003, 0.006)

  const analysis = detector.analyzeMicChunk(fx.toInt16Buffer(lowBleed), REF_MS);

  assert.ok(analysis.rms >= 0.003 && analysis.rms < 0.006, `rms ${analysis.rms}`);
  assert.equal(detector.lastBleedObservedAtMs, REF_MS);
  assert.equal(detector.hasRecentBleed(REF_MS + 500), true);
});

test("M13: uncorrelated low-volume mic noise or system silence does not trip lastBleedObservedAtMs", () => {
  // Uncorrelated mic noise in [0.003, 0.006) while system is speaking (headphone call).
  const headphoneDetector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 57 });
  feedReference(headphoneDetector, reference);
  const ambientNoise = fx.scale(
    fx.makeSeededNoise({ durationMs: (CHUNK * 1000) / 24000, amplitude: 0.2, seed: 88 }),
    0.04
  );
  const ambientAnalysis = headphoneDetector.analyzeMicChunk(fx.toInt16Buffer(ambientNoise), REF_MS);
  assert.ok(ambientAnalysis.rms >= 0.003 && ambientAnalysis.rms < 0.006);
  assert.equal(headphoneDetector.lastBleedObservedAtMs, null);
  assert.equal(headphoneDetector.hasRecentBleed(REF_MS + 500), false);

  // Low-volume mic chunk when system audio is silent does not trip bleed tracking.
  const silentSysDetector = new MeetingEchoLeakDetector();
  const silentRef = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.001, seed: 59 });
  feedReference(silentSysDetector, silentRef);
  const quietMic = fx.scale(
    fx.makeSeededNoise({ durationMs: (CHUNK * 1000) / 24000, amplitude: 0.2, seed: 59 }),
    0.04
  );
  const silentSysAnalysis = silentSysDetector.analyzeMicChunk(fx.toInt16Buffer(quietMic), REF_MS);
  assert.ok(silentSysAnalysis.rms >= 0.003 && silentSysAnalysis.rms < 0.006);
  assert.equal(silentSysDetector.lastBleedObservedAtMs, null);

  // Ultra-quiet bleed below 0.003 floor does not trip bleed tracking.
  const ultraQuietDetector = new MeetingEchoLeakDetector();
  feedReference(ultraQuietDetector, reference);
  const ultraQuiet = delayedReferenceSlice(reference, 100, 0.015); // rms ≈ 0.0017 < 0.003
  const ultraQuietAnalysis = ultraQuietDetector.analyzeMicChunk(
    fx.toInt16Buffer(ultraQuiet),
    REF_MS
  );
  assert.ok(ultraQuietAnalysis.rms < 0.003, `rms ${ultraQuietAnalysis.rms}`);
  assert.equal(ultraQuietDetector.lastBleedObservedAtMs, null);
});

test("PCM: un-AGC'd near-end speech (0.009–0.014 RMS) over loudspeaker bleed arms hangover and clears on pure bleed", () => {
  const gate = require("../../src/helpers/meetingMicGate");
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: 2400, amplitude: 0.14, seed: 701 });
  feedReference(detector, reference);

  const actionAt = (buf, at) => {
    const echoAnalysis = detector.analyzeMicChunk(buf, at);
    return gate.resolveMicChunkAction({
      mode: "streaming",
      source: "mic",
      ...gate.computeChunkStats(buf),
      isSystemSpeaking: () => true,
      bleedObserved: detector.hasRecentBleed(at),
      echoAnalysis,
      localSpeechActive: detector.hasRecentLocalSpeech(at),
    });
  };

  const bleedBuf = fx.toInt16Buffer(delayedReferenceSlice(reference, 95, 0.12));
  assert.equal(actionAt(bleedBuf, 2400).action, "zero");
  assert.equal(detector.hasRecentBleed(2400), true);
  assert.equal(detector.hasRecentLocalSpeech(2400), false);

  const faintBleed = delayedReferenceSlice(reference, 95, 0.035);
  const userVoice = fx.makeSeededNoise({
    durationMs: (CHUNK * 1000) / 24000,
    amplitude: 0.019,
    seed: 702,
  });
  const overlapBuf = fx.toInt16Buffer(fx.mix(faintBleed, userVoice));
  const overlapStats = gate.computeChunkStats(overlapBuf);
  assert.ok(overlapStats.rms >= 0.008 && overlapStats.rms < gate.MEETING_MIC_BLEED_RMS_CEILING);
  assert.equal(actionAt(overlapBuf, 2433).action, "send");
  assert.equal(detector.hasRecentLocalSpeech(2433), true);

  const dipBuf = fx.toInt16Buffer(
    fx.makeSeededNoise({ durationMs: (CHUNK * 1000) / 24000, amplitude: 0.007, seed: 703 })
  );
  assert.ok(gate.computeChunkStats(dipBuf).rms < 0.006);
  assert.equal(actionAt(dipBuf, 2533).action, "send");

  assert.equal(actionAt(bleedBuf, 2600).action, "zero");
  assert.equal(detector.hasRecentLocalSpeech(2600), false);
});

test("isolated double_talk blips separated by sub-floor silence do not latch local-speech hangover", () => {
  const detector = new MeetingEchoLeakDetector();
  const reference = fx.makeSeededNoise({ durationMs: REF_MS, amplitude: 0.2, seed: 21 });
  feedReference(detector, reference);

  const blip = fx.toInt16Buffer(
    fx.mix(
      delayedReferenceSlice(reference, 100, 1.2),
      fx.scale(
        fx.makeSeededNoise({ durationMs: (CHUNK * 1000) / 24000, amplitude: 0.2, seed: 99 }),
        0.9
      )
    )
  );
  const silence = Buffer.alloc(CHUNK * 2);

  assert.equal(detector.analyzeMicChunk(blip, REF_MS).state, "double_talk");
  assert.equal(detector.hasRecentLocalSpeech(REF_MS), false);

  detector.analyzeMicChunk(silence, REF_MS + 33);
  assert.equal(detector.analyzeMicChunk(blip, REF_MS + 66).state, "double_talk");
  assert.equal(detector.hasRecentLocalSpeech(REF_MS + 66), false);

  assert.equal(detector.analyzeMicChunk(blip, REF_MS + 99).state, "double_talk");
  assert.equal(detector.hasRecentLocalSpeech(REF_MS + 99), true);
});

test("shouldSuppressMicSegment preserves bleed-flanked clean_local speech while keeping headphone speech holdback-free", () => {
  const { isRiskyMicDuplicateProfile } = require("../../src/helpers/meetingMicHoldback");
  const detector = new MeetingEchoLeakDetector();
  const nowMs = 20_000;
  const localChunks = [400, 320, 240, 160].map((ago) => ({
    timestampMs: nowMs - ago,
    durationMs: 80,
    rms: 0.012,
    correlation: 0.22,
    residualRatio: 0.95,
    explainedRatio: 0.05,
    systemRms: 0.06,
    micToSystemRatio: 0.2,
    state: "clean_local",
  }));

  detector.systemHistory = [{ timestampMs: nowMs - 400, durationMs: 400, rms: 0.06 }];
  detector.micHistory = localChunks;
  const headphoneResult = detector.shouldSuppressMicSegment(nowMs - 420, nowMs - 60);
  assert.equal(headphoneResult.suppress, false);
  assert.equal(headphoneResult.reason, "mixed_signal");
  assert.equal(
    isRiskyMicDuplicateProfile({ suppression: headphoneResult, recentBleedObserved: false }),
    false
  );

  detector.micHistory = [
    {
      timestampMs: nowMs - 480,
      durationMs: 80,
      rms: 0.01,
      correlation: 0.82,
      residualRatio: 0.32,
      explainedRatio: 0.68,
      systemRms: 0.06,
      micToSystemRatio: 0.16,
      state: "suspected_render_bleed",
    },
    ...localChunks,
    {
      timestampMs: nowMs - 80,
      durationMs: 80,
      rms: 0.01,
      correlation: 0.8,
      residualRatio: 0.36,
      explainedRatio: 0.64,
      systemRms: 0.06,
      micToSystemRatio: 0.16,
      state: "suspected_render_bleed",
    },
  ];

  const speakerResult = detector.shouldSuppressMicSegment(nowMs - 420, nowMs - 60);
  assert.equal(speakerResult.suppress, false);
  assert.equal(speakerResult.hasBleedEvidence, true);
  assert.equal(
    isRiskyMicDuplicateProfile({ suppression: speakerResult, recentBleedObserved: true }),
    true
  );
});

test("history outlives its 30s window while older audio still waits for a decode", () => {
  let pendingSince = 0;
  const detector = new MeetingEchoLeakDetector({ oldestPendingAudioAt: () => pendingSince });
  const reference = fx.makeSeededNoise({ durationMs: 100, amplitude: 0.2, seed: 71 });
  const record = (from, to) => {
    for (let at = from; at < to; at += 100) {
      detector.recordSystemChunk(fx.toInt16Buffer(reference), at);
    }
  };

  record(0, 120_000);
  assert.equal(detector.systemHistory[0].timestampMs, 0);

  pendingSince = 100_000;
  record(120_000, 121_000);
  assert.ok(detector.systemHistory[0].timestampMs >= 90_000, "30s is still the minimum");

  pendingSince = Infinity;
  record(121_000, 160_000);
  assert.ok(detector.systemHistory[0].timestampMs >= 129_000);
});
