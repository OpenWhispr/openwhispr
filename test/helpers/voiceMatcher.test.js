const test = require("node:test");
const assert = require("node:assert/strict");

const {
  meanVoice,
  pickSelfCluster,
  reviewOutcome,
  reviewScore,
  scorePersonVoice,
  voiceState,
} = require("../../src/helpers/voiceMatcher.js");

const axis = (index, dim = 4) => {
  const vector = new Float32Array(dim);
  vector[index] = 1;
  return vector;
};
const blend = (pairs, dim = 4) => {
  const vector = new Float32Array(dim);
  for (const [index, weight] of pairs) vector[index] = weight;
  return vector;
};

test("a person with clips is scored by the mean of their three closest clips", () => {
  const voice = axis(0);
  const fakeSimilarity = (_voice, clip) => clip.score;
  const person = {
    embedding: axis(1),
    clipEmbeddings: [{ score: 0.9 }, { score: 0.2 }, { score: 0.8 }, { score: 0.7 }, { score: 0.1 }],
  };
  const score = scorePersonVoice(voice, person, fakeSimilarity);
  assert.ok(Math.abs(score - 0.8) < 1e-9);
});

test("a person without clips falls back to their averaged voiceprint", () => {
  const person = { embedding: blend([[0, 1], [1, 1]]), clipEmbeddings: [] };
  const score = scorePersonVoice(axis(0), person);
  assert.ok(Math.abs(score - Math.SQRT1_2) < 1e-6);
});

test("meanVoice normalizes before averaging and ignores empty vectors", () => {
  const mean = meanVoice([blend([[0, 10]]), axis(1), null]);
  assert.ok(Math.abs(mean[0] - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(mean[1] - Math.SQRT1_2) < 1e-6);
});

test("review outcomes follow the spec", () => {
  assert.equal(reviewOutcome({ app_profile_id: 7, answer_profile_id: 7 }, 7), "right");
  assert.equal(reviewOutcome({ app_profile_id: 7, answer_profile_id: 3 }, 7), "wrong");
  assert.equal(reviewOutcome({ app_profile_id: null, answer_profile_id: 7 }, 7), "wrong");
  assert.equal(reviewOutcome({ app_profile_id: 3, answer_profile_id: 7 }, 7), "wrong");
  assert.equal(reviewOutcome({ app_profile_id: 3, answer_profile_id: 4 }, 7), null);
});

test("review score covers the last three meetings with a reviewed line only", () => {
  const reviews = [
    { note_id: 1, app_profile_id: 7, answer_profile_id: 3, created_at: "2026-12-01 10:00:00" },
    { note_id: 2, app_profile_id: 7, answer_profile_id: 7, created_at: "2026-12-05 10:00:00" },
    { note_id: 3, app_profile_id: 7, answer_profile_id: 7, created_at: "2026-12-06 10:00:00" },
    { note_id: 3, app_profile_id: null, answer_profile_id: 7, created_at: "2026-12-06 10:01:00" },
    { note_id: 4, app_profile_id: 7, answer_profile_id: 7, created_at: "2026-12-07 10:00:00" },
    { note_id: 5, app_profile_id: 2, answer_profile_id: 3, created_at: "2026-12-08 10:00:00" },
  ];
  const score = reviewScore(reviews, 7);
  assert.equal(score.meetings, 3);
  assert.equal(score.right, 3);
  assert.equal(score.wrong, 1);
  assert.equal(score.lines, 4);
  assert.equal(score.score, 0.75);
});

test("review score is null with no reviews", () => {
  assert.equal(reviewScore([], 7).score, null);
});

test("voice states: none, learning and confident", () => {
  assert.equal(voiceState({ clipCount: 0 }), "none");
  assert.equal(voiceState({ clipCount: 0, hasLegacyVoice: true }), "learning");
  assert.equal(
    voiceState({ clipCount: 6, clipMeetingCount: 2, review: { lines: 20, score: 1 } }),
    "learning"
  );
  assert.equal(
    voiceState({ clipCount: 6, clipMeetingCount: 3, review: { lines: 10, score: 0.9 } }),
    "confident"
  );
  assert.equal(
    voiceState({ clipCount: 6, clipMeetingCount: 3, review: { lines: 9, score: 8 / 9 } }),
    "learning"
  );
  assert.equal(
    voiceState({ clipCount: 6, clipMeetingCount: 3, review: { lines: 3, score: 1 } }),
    "learning"
  );
});

test("pickSelfCluster takes the closest mic cluster above the bar with a clear margin", () => {
  const self = { clipEmbeddings: [axis(0)] };
  const clusters = new Map([
    ["speaker_3", blend([[0, 0.9], [1, 0.1]])],
    ["speaker_4", axis(1)],
  ]);
  assert.equal(pickSelfCluster(clusters, self).speakerId, "speaker_3");
  assert.equal(pickSelfCluster(new Map([["speaker_4", axis(1)]]), self), null);
  const tied = new Map([
    ["a", blend([[0, 1], [1, 0.1]])],
    ["b", blend([[0, 1], [1, 0.11]])],
  ]);
  assert.equal(pickSelfCluster(tied, self), null);
  assert.equal(pickSelfCluster(clusters, null), null);
});
