const test = require("node:test");
const assert = require("node:assert/strict");

const {
  partitionPendingMicFinals,
  isWithinRetractWindow,
} = require("../../src/helpers/meetingMicHoldback");

const NOW = 1_000_000;

const entry = (overrides = {}) => ({
  text: "hello there",
  timestamp: NOW - 5000,
  releaseAt: NOW - 1,
  micSuppression: null,
  ...overrides,
});

test("defers entries whose holdback has not elapsed without evaluating them", () => {
  const waiting = entry({ releaseAt: NOW + 2000 });
  const due = entry({ releaseAt: NOW - 500 });
  const evaluated = [];

  const { deferred, duplicates, releases } = partitionPendingMicFinals({
    pending: [waiting, due],
    now: NOW,
    isDuplicate: (candidate) => {
      evaluated.push(candidate);
      return false;
    },
  });

  assert.deepEqual(deferred, [waiting]);
  assert.deepEqual(duplicates, []);
  assert.deepEqual(releases, [due]);
  // The dedupe verdict must be taken at release time, when the system channel
  // has had the full holdback window to produce a matching transcript.
  assert.deepEqual(evaluated, [due]);
});

test("entries due exactly at now are evaluated, not re-deferred", () => {
  // The flush timer fires at exactly releaseAt, so now === releaseAt is the
  // common case; re-deferring would cause a needless 0ms reschedule loop.
  const due = entry({ releaseAt: NOW });

  const { deferred, releases } = partitionPendingMicFinals({
    pending: [due],
    now: NOW,
    isDuplicate: () => false,
  });

  assert.deepEqual(deferred, []);
  assert.deepEqual(releases, [due]);
});

test("force flush evaluates entries still inside the holdback window", () => {
  const waiting = entry({ releaseAt: NOW + 2000 });

  const { deferred, releases } = partitionPendingMicFinals({
    pending: [waiting],
    now: NOW,
    force: true,
    isDuplicate: () => false,
  });

  assert.deepEqual(deferred, []);
  assert.deepEqual(releases, [waiting]);
});

test("force flush still drops confirmed duplicates (meeting-stop path)", () => {
  // flushPendingMicFinals(true) runs at meeting stop; entries inside their
  // holdback window get their one and only dedupe check there.
  const echoed = entry({ releaseAt: NOW + 2000, text: "so that is eight dollars a month" });
  const genuine = entry({ releaseAt: NOW + 2000, text: "thanks for taking the time" });

  const { deferred, duplicates, releases } = partitionPendingMicFinals({
    pending: [echoed, genuine],
    now: NOW,
    force: true,
    isDuplicate: (candidate) => candidate === echoed,
  });

  assert.deepEqual(deferred, []);
  assert.deepEqual(duplicates, [echoed]);
  assert.deepEqual(releases, [genuine]);
});

test("drops entries only when the transcript matcher confirms a duplicate", () => {
  const echoed = entry({ text: "we have our own cloud server" });
  const genuine = entry({ text: "how do you make money off of this" });

  const { duplicates, releases } = partitionPendingMicFinals({
    pending: [echoed, genuine],
    now: NOW,
    isDuplicate: (candidate) => candidate === echoed,
  });

  assert.deepEqual(duplicates, [echoed]);
  assert.deepEqual(releases, [genuine]);
});

test("regression: bleed-flagged speech without a transcript match is released, not dropped", () => {
  // Field logs (2026-07-02, Windows): genuine local speech during double-talk
  // scored correlations of 0.73–0.81 and was silently discarded after holdback
  // even though no system transcript ever matched it.
  const flagged = entry({
    text: "how do you make money off of this one",
    micSuppression: {
      reason: "double_talk",
      hasBleedEvidence: true,
      likelyRenderBleed: false,
      averageCorrelation: 0.742,
      averageResidual: 0.45,
    },
  });

  const { deferred, duplicates, releases } = partitionPendingMicFinals({
    pending: [flagged],
    now: NOW,
    isDuplicate: () => false,
  });

  assert.deepEqual(deferred, []);
  assert.deepEqual(duplicates, []);
  assert.deepEqual(releases, [flagged]);
});

test("bleed-flagged speech that matches a system transcript is still dropped", () => {
  const echoed = entry({
    text: "we are very early and so i am still trying to figure out the best",
    micSuppression: { hasBleedEvidence: true, averageCorrelation: 0.81 },
  });

  const { duplicates, releases } = partitionPendingMicFinals({
    pending: [echoed],
    now: NOW,
    isDuplicate: () => true,
  });

  assert.deepEqual(duplicates, [echoed]);
  assert.deepEqual(releases, []);
});

test("preserves queue order within each partition", () => {
  const first = entry({ text: "first", releaseAt: NOW - 30 });
  const second = entry({ text: "second", releaseAt: NOW - 20 });
  const third = entry({ text: "third", releaseAt: NOW - 10 });

  const { releases } = partitionPendingMicFinals({
    pending: [first, second, third],
    now: NOW,
    isDuplicate: () => false,
  });

  assert.deepEqual(
    releases.map((candidate) => candidate.text),
    ["first", "second", "third"]
  );
});

test("handles an empty queue", () => {
  const { deferred, duplicates, releases } = partitionPendingMicFinals({
    pending: [],
    now: NOW,
    isDuplicate: () => false,
  });

  assert.deepEqual(deferred, []);
  assert.deepEqual(duplicates, []);
  assert.deepEqual(releases, []);
});

test("retract window matches on capture timestamps for segments committed on arrival", () => {
  const candidate = { timestamp: NOW, committedAt: NOW };

  assert.equal(
    isWithinRetractWindow({ candidate, systemTimestamp: NOW + 3000, windowMs: 6000 }),
    true
  );
  assert.equal(
    isWithinRetractWindow({ candidate, systemTimestamp: NOW + 6001, windowMs: 6000 }),
    false
  );
});

test("regression: late confirmation races commit time for held-back segments", () => {
  // Local mode stamps segments at transcription completion and releases them
  // holdback ms later, so a confirming next-cycle system transcript is always
  // more than `holdback` past the capture timestamp. On capture timestamps
  // alone this candidate could categorically never be retracted.
  const holdback = 6000;
  const released = { timestamp: NOW, committedAt: NOW + holdback };

  assert.equal(
    isWithinRetractWindow({ candidate: released, systemTimestamp: NOW + 6500, windowMs: 6000 }),
    true
  );
  assert.equal(
    isWithinRetractWindow({
      candidate: released,
      systemTimestamp: NOW + holdback + 6001,
      windowMs: 6000,
    }),
    false
  );
});

test("commit-time race never matches system transcripts from before the segment was spoken", () => {
  const released = { timestamp: NOW, committedAt: NOW + 6000 };

  assert.equal(
    isWithinRetractWindow({ candidate: released, systemTimestamp: NOW - 6500, windowMs: 6000 }),
    false
  );
});

test("segments without a commit time fall back to the capture window only", () => {
  const legacy = { timestamp: NOW, committedAt: null };

  assert.equal(
    isWithinRetractWindow({ candidate: legacy, systemTimestamp: NOW + 6500, windowMs: 6000 }),
    false
  );
  assert.equal(
    isWithinRetractWindow({ candidate: legacy, systemTimestamp: NOW + 5000, windowMs: 6000 }),
    true
  );
});

const {
  isRiskyMicDuplicateProfile,
  isDuplicateMicSegment,
  selectRacingMicEntryIndices,
  partitionOverlappingPendingMicFinals,
} = require("../../src/helpers/meetingMicHoldback");

const DUPLICATE_WINDOW = 6000;
const RETRACT_WINDOW = 4000;

test("isRiskyMicDuplicateProfile: warmup alone is risky, even with no suppression", () => {
  assert.equal(isRiskyMicDuplicateProfile({ suppression: null, inStartupWarmup: true }), true);
});

test("isRiskyMicDuplicateProfile: bare systemSpeaking without bleed evidence is not risky (headphone calls)", () => {
  assert.equal(
    isRiskyMicDuplicateProfile({ suppression: { systemSpeaking: true, reason: "clean_local" } }),
    false
  );
  assert.equal(
    isRiskyMicDuplicateProfile({
      suppression: { systemSpeaking: true, reason: "clean_local" },
      recentBleedObserved: true,
    }),
    true
  );
});

test("isRiskyMicDuplicateProfile: active AEC skips holdback unless residual bleed exists", () => {
  assert.equal(
    isRiskyMicDuplicateProfile({
      suppression: { systemSpeaking: true, reason: "clean_local" },
      inStartupWarmup: true,
      aecEnabled: true,
      recentBleedObserved: true,
    }),
    false
  );
  assert.equal(
    isRiskyMicDuplicateProfile({
      suppression: { hasBleedEvidence: true, reason: "render_bleed" },
      aecEnabled: true,
    }),
    true
  );
});

test("isRiskyMicDuplicateProfile: bleed evidence, render bleed, or double_talk are risky; clean is not", () => {
  assert.equal(isRiskyMicDuplicateProfile({ suppression: { reason: "double_talk" } }), true);
  assert.equal(isRiskyMicDuplicateProfile({ suppression: { hasBleedEvidence: true } }), true);
  assert.equal(isRiskyMicDuplicateProfile({ suppression: { likelyRenderBleed: true } }), true);
  // Today's closure yields `undefined` here (last operand of the `||` chain), not `false`;
  // callers only test truthiness. Phase 1 may normalize the return to a strict boolean.
  assert.equal(!!isRiskyMicDuplicateProfile({ suppression: { reason: "clean_local" } }), false);
  assert.equal(isRiskyMicDuplicateProfile({ suppression: null }), false);
  assert.equal(isRiskyMicDuplicateProfile({}), false);
});

test("isDuplicateMicSegment: bleed evidence uses the strict matcher; double_talk uses the relaxed matcher", () => {
  const calls = [];
  const matcher = (source, text, timestamp, options) => {
    calls.push({ source, text, timestamp, options });
    return true;
  };
  assert.equal(
    isDuplicateMicSegment({
      text: "hi",
      timestamp: 10,
      suppression: { hasBleedEvidence: true },
      hasNearbyTranscriptMatch: matcher,
    }),
    true
  );
  assert.deepEqual(calls[0], { source: "system", text: "hi", timestamp: 10, options: undefined });

  assert.equal(
    isDuplicateMicSegment({
      text: "hi",
      timestamp: 10,
      suppression: { reason: "double_talk" },
      hasNearbyTranscriptMatch: matcher,
    }),
    true
  );
  assert.deepEqual(calls[1].options, { relaxed: true });
});

test("isDuplicateMicSegment: bleed evidence without a strict match falls through to double_talk only if flagged", () => {
  const strictFalseRelaxedTrue = (source, text, timestamp, options) => !!options?.relaxed;
  assert.equal(
    isDuplicateMicSegment({
      text: "hi",
      timestamp: 10,
      suppression: { hasBleedEvidence: true, reason: "render_bleed" },
      hasNearbyTranscriptMatch: strictFalseRelaxedTrue,
    }),
    false
  );
  assert.equal(
    isDuplicateMicSegment({
      text: "hi",
      timestamp: 10,
      suppression: { hasBleedEvidence: true, reason: "double_talk" },
      hasNearbyTranscriptMatch: strictFalseRelaxedTrue,
    }),
    true
  );
});

test("isDuplicateMicSegment: short backchannels with systemSpeaking-only never call the matcher, while multi-word echoed sentences do", () => {
  let calls = 0;
  const matcher = () => ((calls += 1), true);
  assert.equal(
    isDuplicateMicSegment({
      text: "hi",
      timestamp: 10,
      suppression: { systemSpeaking: true },
      hasNearbyTranscriptMatch: matcher,
    }),
    false
  );
  assert.equal(
    isDuplicateMicSegment({
      text: "sounds good",
      timestamp: 10,
      suppression: { systemSpeaking: true },
      hasNearbyTranscriptMatch: matcher,
    }),
    false
  );
  assert.equal(
    isDuplicateMicSegment({
      text: "hi",
      timestamp: 10,
      suppression: null,
      hasNearbyTranscriptMatch: matcher,
    }),
    false
  );
  assert.equal(calls, 0);

  let options = null;
  assert.equal(
    isDuplicateMicSegment({
      text: "we should ship the pricing page on friday",
      timestamp: 10,
      suppression: { systemSpeaking: true },
      hasNearbyTranscriptMatch: (source, text, timestamp, matchOptions) => {
        options = matchOptions;
        return matcher();
      },
    }),
    true
  );
  assert.equal(calls, 1);
  assert.deepEqual(options, { unflaggedEcho: true }, "no audio evidence: near-verbatim match only");
});

test("isDuplicateMicSegment: a mic line clearly louder than the system audio is never matched on text alone", () => {
  let calls = 0;
  assert.equal(
    isDuplicateMicSegment({
      text: "we should ship the pricing page on friday",
      timestamp: 10,
      suppression: { systemSpeaking: true, averageMicToSystemRatio: 1.36 },
      hasNearbyTranscriptMatch: () => ((calls += 1), true),
    }),
    false
  );
  assert.equal(calls, 0);
});

const micSeg = (overrides) => ({
  source: "mic",
  text: "we should ship on friday",
  timestamp: NOW - 1000,
  committedAt: NOW - 900,
  suppressionReason: null,
  hasBleedEvidence: false,
  likelyRenderBleed: false,
  ...overrides,
});

test("selectRacingMicEntryIndices removes bleed-flagged mic entries that overlap the arriving system final, newest first", () => {
  const segments = [
    { source: "system", text: "unrelated", timestamp: NOW - 5000 },
    micSeg({ hasBleedEvidence: true, timestamp: NOW - 3000, committedAt: NOW - 2900 }),
    micSeg({
      text: "clean speech",
      suppressionReason: null,
      timestamp: NOW - 2000,
      committedAt: NOW - 1900,
    }),
    micSeg({ suppressionReason: "double_talk", timestamp: NOW - 1000, committedAt: NOW - 900 }),
  ];
  const seen = [];
  const matcher = (source, text, timestamp, options) => {
    seen.push({ text, relaxed: !!options?.relaxed, extra: options?.extraSegment });
    return true;
  };
  const indices = selectRacingMicEntryIndices({
    segments,
    systemText: "we should ship on friday",
    systemTimestamp: NOW,
    hasNearbyTranscriptMatch: matcher,
    duplicateWindowMs: DUPLICATE_WINDOW,
    retractWindowMs: RETRACT_WINDOW,
  });
  assert.deepEqual(
    indices,
    [3, 1],
    "descending; the non-risky clean entry (index 2) is never removed"
  );
  assert.deepEqual(
    seen.map((s) => s.relaxed),
    [true, false, false],
    "double_talk candidates use the relaxed matcher"
  );
  assert.deepEqual(seen[0].extra, { text: "we should ship on friday", timestamp: NOW });
});

test("selectRacingMicEntryIndices skips candidates outside their per-candidate window (6 s bleed / 4 s otherwise)", () => {
  const segments = [
    micSeg({ hasBleedEvidence: true, timestamp: NOW - 5500, committedAt: NOW - 5400 }), // within 6 s
    micSeg({ suppressionReason: "double_talk", timestamp: NOW - 4500, committedAt: NOW - 4400 }), // outside 4 s
  ];
  const indices = selectRacingMicEntryIndices({
    segments,
    systemText: "x",
    systemTimestamp: NOW,
    hasNearbyTranscriptMatch: () => true,
    duplicateWindowMs: DUPLICATE_WINDOW,
    retractWindowMs: RETRACT_WINDOW,
  });
  assert.deepEqual(indices, [0]);
});

test("selectRacingMicEntryIndices without a system timestamp evaluates every risky candidate", () => {
  const segments = [
    micSeg({ hasBleedEvidence: true, timestamp: NOW - 50_000, committedAt: NOW - 49_000 }),
    micSeg({ timestamp: NOW - 100 }),
  ];
  const indices = selectRacingMicEntryIndices({
    segments,
    systemText: "x",
    systemTimestamp: null,
    hasNearbyTranscriptMatch: () => true,
    duplicateWindowMs: DUPLICATE_WINDOW,
    retractWindowMs: RETRACT_WINDOW,
  });
  assert.deepEqual(indices, [0]);
});

test("regression: backward scan continues past a non-bleed entry to retract an older bleed-flagged entry whose commit time still races", () => {
  // Array is committedAt-ordered, windows are per-candidate.
  const E = micSeg({ hasBleedEvidence: true, timestamp: NOW - 8300, committedAt: NOW - 5300 }); // commit race passes the 6 s window
  const C = micSeg({ timestamp: NOW - 7500, committedAt: NOW - 4500 }); // non-bleed: fails 4 s on both races
  const indices = selectRacingMicEntryIndices({
    segments: [E, C],
    systemText: "x",
    systemTimestamp: NOW,
    hasNearbyTranscriptMatch: () => true,
    duplicateWindowMs: DUPLICATE_WINDOW,
    retractWindowMs: RETRACT_WINDOW,
  });
  assert.deepEqual(indices, [0]);
});

test("selectRacingMicEntryIndices retracts multi-word systemSpeaking mic entries even when raw waveform bleed missed", () => {
  const echoed = micSeg({
    text: "we should ship the pricing page on friday",
    systemSpeaking: true,
    hasBleedEvidence: false,
    timestamp: NOW - 2000,
    committedAt: NOW - 1000,
  });
  const shortBackchannel = micSeg({
    text: "yes totally",
    systemSpeaking: true,
    hasBleedEvidence: false,
    timestamp: NOW - 1500,
    committedAt: NOW - 900,
  });
  const indices = selectRacingMicEntryIndices({
    segments: [echoed, shortBackchannel],
    systemText: "we should ship the pricing page on friday",
    systemTimestamp: NOW,
    hasNearbyTranscriptMatch: (source, text, timestamp, options) => {
      assert.equal(options.unflaggedEcho, true);
      assert.equal(options.relaxed, false);
      return true;
    },
    duplicateWindowMs: DUPLICATE_WINDOW,
    retractWindowMs: RETRACT_WINDOW,
  });
  assert.deepEqual(
    indices,
    [0],
    "retracts the 8-word echoed sentence while keeping the 2-word backchannel"
  );
});

test("partitionOverlappingPendingMicFinals splits pending finals by system overlap, preserving order and using relaxed matching for double_talk", () => {
  const pending = [
    entry({ text: "a", micSuppression: { reason: "double_talk" } }),
    entry({ text: "b", micSuppression: null }),
    entry({ text: "c", micSuppression: { hasBleedEvidence: true } }),
  ];
  const seen = [];
  const matcher = (source, text, timestamp, options) => {
    seen.push({ text, relaxed: !!options?.relaxed });
    return text !== "b";
  };
  const { kept, removed } = partitionOverlappingPendingMicFinals({
    pending,
    systemText: "sys",
    systemTimestamp: NOW,
    hasNearbyTranscriptMatch: matcher,
  });
  assert.deepEqual(
    kept.map((p) => p.text),
    ["b"]
  );
  assert.deepEqual(
    removed.map((p) => p.text),
    ["a", "c"]
  );
  assert.deepEqual(seen, [
    { text: "a", relaxed: true },
    { text: "b", relaxed: false },
    { text: "c", relaxed: false },
  ]);
});

test("partitionOverlappingPendingMicFinals keeps short or loud unflagged systemSpeaking entries and requires unflaggedEcho for multi-word ones", () => {
  const pending = [
    entry({ text: "Yeah right", micSuppression: { systemSpeaking: true } }),
    entry({
      text: "we should ship the pricing page on friday",
      micSuppression: { systemSpeaking: true, averageMicToSystemRatio: 1.5 },
    }),
    entry({
      text: "we should ship the pricing page on friday",
      micSuppression: { systemSpeaking: true },
    }),
  ];
  const seen = [];
  const { kept, removed } = partitionOverlappingPendingMicFinals({
    pending,
    systemText: "we should ship the pricing page on friday",
    systemTimestamp: NOW,
    hasNearbyTranscriptMatch: (_source, text, _ts, options) => {
      seen.push({ text, unflaggedEcho: !!options?.unflaggedEcho });
      return true;
    },
  });
  assert.deepEqual(
    kept.map((p) => p.text),
    ["Yeah right", "we should ship the pricing page on friday"]
  );
  assert.deepEqual(
    removed.map((p) => p.text),
    ["we should ship the pricing page on friday"]
  );
  assert.deepEqual(seen, [
    { text: "we should ship the pricing page on friday", unflaggedEcho: true },
  ]);
});

// Local rows are stamped from capture times, so a mic row and the system row of
// the same chunk now sit a few hundred ms apart instead of a decode apart.
const LOCAL_CHUNK_START = NOW;
const LOCAL_MIC_TIMESTAMP = LOCAL_CHUNK_START + 200;
const LOCAL_SYSTEM_TIMESTAMP = LOCAL_CHUNK_START + 150;
const overlapMatcher = () => true;

test("local mode: a mic row and a system row from the same chunk are still a racing pair", () => {
  const indices = selectRacingMicEntryIndices({
    segments: [
      micSeg({
        hasBleedEvidence: true,
        timestamp: LOCAL_MIC_TIMESTAMP,
        committedAt: LOCAL_MIC_TIMESTAMP,
      }),
    ],
    systemText: "we should ship on friday",
    systemTimestamp: LOCAL_SYSTEM_TIMESTAMP,
    hasNearbyTranscriptMatch: overlapMatcher,
    duplicateWindowMs: DUPLICATE_WINDOW,
    retractWindowMs: RETRACT_WINDOW,
  });
  assert.deepEqual(indices, [0]);
});

test("local mode: a held mic final is dropped when the same chunk's system row lands", () => {
  const { kept, removed } = partitionOverlappingPendingMicFinals({
    pending: [
      entry({
        timestamp: LOCAL_MIC_TIMESTAMP,
        micSuppression: { hasBleedEvidence: true },
      }),
    ],
    systemText: "we should ship on friday",
    systemTimestamp: LOCAL_SYSTEM_TIMESTAMP,
    hasNearbyTranscriptMatch: overlapMatcher,
  });
  assert.equal(removed.length, 1);
  assert.equal(kept.length, 0);
});

test("local mode: a mic row is a duplicate of the same chunk's system row", () => {
  assert.equal(
    isDuplicateMicSegment({
      text: "we should ship on friday",
      timestamp: LOCAL_MIC_TIMESTAMP,
      suppression: { hasBleedEvidence: true },
      hasNearbyTranscriptMatch: overlapMatcher,
    }),
    true
  );
});

test("L3: partitionOverlappingPendingMicFinals treats suppression.reason === 'render_bleed' as bleed-flagged", () => {
  const seen = [];
  const { kept, removed } = partitionOverlappingPendingMicFinals({
    pending: [
      entry({
        text: "Yeah right",
        micSuppression: { reason: "render_bleed", systemSpeaking: true },
      }),
    ],
    systemText: "Yeah right",
    systemTimestamp: NOW,
    hasNearbyTranscriptMatch: (_source, text, _ts, options) => {
      seen.push({ text, unflaggedEcho: !!options?.unflaggedEcho, relaxed: !!options?.relaxed });
      return true;
    },
  });

  assert.equal(kept.length, 0);
  assert.equal(removed.length, 1);
  assert.deepEqual(seen, [{ text: "Yeah right", unflaggedEcho: false, relaxed: false }]);
});

test("long system turns retract mid-turn and 3-word tail mic echoes via [timestamp, endTimestamp] overlap", () => {
  const {
    buildMergedCandidates,
    transcriptEchoesSystem,
    transcriptsOverlap,
  } = require("../../src/helpers/transcriptText");

  const systemStart = NOW;
  const systemEnd = NOW + 22_000;
  const systemText =
    "To them, they're discovering something for the first time and trying to understand the cycles of the universe and they are discovering divine secrets, right?";

  const segments = [
    entry({
      source: "mic",
      text: "they're discovering something for the first time and trying to understand the cycles of the universe",
      timestamp: NOW + 11_000,
      endTimestamp: NOW + 20_000,
      committedAt: NOW + 20_000,
      systemSpeaking: true,
    }),
    entry({
      source: "mic",
      text: "discovering divine secrets",
      timestamp: NOW + 20_000,
      endTimestamp: NOW + 22_000,
      committedAt: NOW + 22_000,
      systemSpeaking: true,
      recentTextEcho: true,
    }),
  ];

  const hasNearbyTranscriptMatch = (_source, text, timestamp, options = {}) => {
    const candidates = buildMergedCandidates({
      segments: [],
      timestamp,
      endTimestamp: options.endTimestamp ?? null,
      windowMs: DUPLICATE_WINDOW,
      mergeLimit: 3,
      extraSegment: options.extraSegment ?? null,
    });
    const matcher = options.unflaggedEcho
      ? (mic, sys) =>
          transcriptEchoesSystem(mic, sys, {
            allowThreeWordVerbatim: Boolean(options.allowThreeWordVerbatim),
          })
      : transcriptsOverlap;
    return candidates.some((candidateText) => matcher(text, candidateText));
  };

  assert.equal(
    isWithinRetractWindow({
      candidate: segments[0],
      systemTimestamp: systemStart,
      systemEndTimestamp: systemEnd,
      windowMs: DUPLICATE_WINDOW,
    }),
    true
  );

  const indices = selectRacingMicEntryIndices({
    segments,
    systemText,
    systemTimestamp: systemStart,
    systemEndTimestamp: systemEnd,
    recentTextEcho: true,
    hasNearbyTranscriptMatch,
    duplicateWindowMs: DUPLICATE_WINDOW,
    retractWindowMs: RETRACT_WINDOW,
  });

  assert.deepEqual(indices, [1, 0]);
});

test("isRiskyMicDuplicateProfile holds back residual text echoes even when AEC is enabled, without slowing clean AEC", () => {
  assert.equal(
    isRiskyMicDuplicateProfile({
      suppression: { systemSpeaking: true, reason: "clean_local" },
      aecEnabled: true,
      echoesActiveSystemPartial: true,
    }),
    true
  );
  assert.equal(
    isRiskyMicDuplicateProfile({
      suppression: { systemSpeaking: true, reason: "clean_local" },
      aecEnabled: true,
      recentTextEchoObserved: true,
    }),
    true
  );
  assert.equal(
    isRiskyMicDuplicateProfile({
      suppression: { systemSpeaking: true, reason: "clean_local" },
      aecEnabled: true,
      recentTextEchoObserved: false,
      echoesActiveSystemPartial: false,
    }),
    false
  );
});
