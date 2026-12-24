const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createTurnEndpointer,
  createSampleRing,
  withPreRoll,
} = require("../../src/helpers/voiceTurnEndpointer");

const RATE = 16000;
const ms = (value) => (value * RATE) / 1000;
const segment = (startMs, lengthMs, fill = 0.1) => ({
  startSample: ms(startMs),
  samples: new Float32Array(ms(lengthMs)).fill(fill),
});

test("silence-only mode commits every VAD segment as its own turn", () => {
  const endpointer = createTurnEndpointer({ smartTurn: false });
  const actions = endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2300) });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, "commit");
  assert.equal(actions[0].reason, "silence");
  assert.equal(actions[0].samples.length, ms(800));
  assert.equal(actions[0].speechEndSample, ms(1800));
});

test("smart mode asks the classifier about the turn so far on each short pause", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  const actions = endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  assert.deepEqual(actions, [
    { type: "classify", requestId: 1, fromSample: ms(500), toSample: ms(2000) },
  ]);
});

test("over a held reply, a word or two commits at its first pause; more is still classified", () => {
  const short = createTurnEndpointer({ smartTurn: true });
  const [commit] = short.onSegment({ ...segment(1000, 500), nowSample: ms(1700), quick: true });
  assert.equal(commit.type, "commit");
  assert.equal(commit.reason, "silence");

  const long = createTurnEndpointer({ smartTurn: true });
  const [action] = long.onSegment({ ...segment(1000, 1800), nowSample: ms(3000), quick: true });
  assert.equal(action.type, "classify");
});

test("the classifier window never starts before sample 0 or reaches back more than 8 s", () => {
  const early = createTurnEndpointer({ smartTurn: true });
  assert.equal(early.onSegment({ ...segment(100, 500), nowSample: ms(800) })[0].fromSample, 0);

  const long = createTurnEndpointer({ smartTurn: true });
  const [action] = long.onSegment({ ...segment(1000, 12000), nowSample: ms(13200) });
  assert.equal(action.fromSample, ms(13200) - ms(8000));
});

test("a complete prediction commits the turn with every segment joined", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  const first = endpointer.onSegment({ ...segment(1000, 800, 0.1), nowSample: ms(2000) })[0];
  assert.deepEqual(endpointer.onPrediction({ requestId: first.requestId, probability: 0.2 }), []);
  endpointer.onSpeechStart();
  const second = endpointer.onSegment({ ...segment(2400, 600, 0.2), nowSample: ms(3200) })[0];
  const [commit] = endpointer.onPrediction({
    requestId: second.requestId,
    probability: 0.9,
    nowSample: ms(3230),
  });

  assert.equal(commit.type, "commit");
  assert.equal(commit.reason, "smart-turn");
  assert.equal(commit.samples.length, ms(1400));
  assert.equal(commit.samples[0], Math.fround(0.1));
  assert.equal(commit.samples[commit.samples.length - 1], Math.fround(0.2));
  assert.equal(commit.speechEndSample, ms(3000));
  assert.equal(commit.commitSample, ms(3230));
});

test("a brief note preface stays with the question, without delaying a short reply", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  function predict(start, length) {
    const [action] = endpointer.onSegment({
      ...segment(start, length),
      nowSample: ms(start + length + 200),
    });
    return endpointer.onPrediction({
      requestId: action.requestId,
      probability: 0.95,
      nowSample: ms(start + length + 270),
    });
  }
  assert.deepEqual(predict(0, 942), []);
  assert.deepEqual(endpointer.advance(ms(1250), true), []);
  endpointer.onSpeechStart();
  const [question] = predict(1210, 1150);
  assert.equal(question.turnStartSample, 0);
  assert.equal(question.samples.length, ms(2092));
  assert.equal(predict(3000, 600)[0].reason, "smart-turn");
  assert.deepEqual(predict(4100, 900), []);
  assert.equal(endpointer.advance(ms(5450))[0].reason, "smart-turn");
});

test("a sentence followed by a breath and another clause stays a single turn", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  const [first] = endpointer.onSegment({ ...segment(0, 2300), nowSample: ms(2500) });
  assert.deepEqual(
    endpointer.onPrediction({ requestId: first.requestId, probability: 0.99, nowSample: ms(2555) }),
    []
  );
  assert.deepEqual(endpointer.advance(ms(2700)), []);
  // Silero saw the first positive frame but still needs 150 ms to confirm speech.
  assert.deepEqual(endpointer.advance(ms(2820), true), []);
  endpointer.onSpeechStart();
  assert.deepEqual(endpointer.advance(ms(3100)), []);
  const [second] = endpointer.onSegment({ ...segment(2700, 1300), nowSample: ms(4200) });
  const [commit] = endpointer.onPrediction({
    requestId: second.requestId,
    probability: 0.99,
    nowSample: ms(4255),
  });
  assert.equal(commit.turnStartSample, 0);
  assert.equal(commit.speechEndSample, ms(4000));
});

test("the sentence wait is bounded and drops on reset", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  function predict(quick = false) {
    const [action] = endpointer.onSegment({ ...segment(0, 2300), nowSample: ms(2500), quick });
    return endpointer.onPrediction({
      requestId: action.requestId,
      probability: 0.99,
      nowSample: ms(2555),
    });
  }
  assert.deepEqual(predict(), []);
  assert.equal(endpointer.advance(ms(2760))[0].reason, "smart-turn");
  assert.deepEqual(endpointer.advance(ms(3200)), []);
  predict();
  endpointer.reset();
  assert.deepEqual(endpointer.advance(ms(3300)), []);
  assert.deepEqual(predict(true), []);
  assert.equal(endpointer.advance(ms(2760))[0].reason, "smart-turn");
});

for (const quick of [false, true]) {
  test(`a spelling stays intact across short pauses ${quick ? "during" : "after"} playback`, () => {
    const endpointer = createTurnEndpointer({ smartTurn: true });
    const word = (start, length) => {
      endpointer.onSpeechStart();
      return endpointer.onSegment({
        ...segment(start, length),
        nowSample: ms(start + length + 200),
        quick,
      })[0];
    };

    // “I mean Romeo, Alpha, Golf” with pauses between the code words.
    const first = word(0, 1470);
    const predict = (action, now) =>
      endpointer.onPrediction({
        requestId: action.requestId,
        probability: 0.99,
        nowSample: ms(now),
      });
    assert.equal(predict(first, 1738).length, 0);
    assert.deepEqual(endpointer.advance(ms(1930), true), []);
    assert.equal(predict(word(1840, 420), 2520).length, 0);
    assert.equal(predict(word(2630, 520), 3420).length, 0);
    const [commit] = endpointer.advance(ms(3600));
    assert.equal(commit.turnStartSample, 0);
    assert.equal(commit.samples.length, ms(2410));
    if (quick) assert.equal(word(4000, 1000).reason, "silence");
    else assert.equal(predict(word(4000, 600), 4870)[0].reason, "smart-turn");
  });
}

test("the classifier window for a later pause starts at the first segment of the turn", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  endpointer.onSpeechStart();
  const [action] = endpointer.onSegment({ ...segment(2400, 600), nowSample: ms(3200) });
  assert.equal(action.fromSample, ms(500));
});

test("an incomplete prediction waits, then max silence commits the turn", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true, maxSilenceMs: 1200 });
  const [action] = endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  assert.deepEqual(endpointer.onPrediction({ requestId: action.requestId, probability: 0.3 }), []);
  assert.deepEqual(endpointer.advance(ms(2999)), []);

  const [commit] = endpointer.advance(ms(3000));
  assert.equal(commit.reason, "max-silence");
  assert.equal(commit.commitSample, ms(3000));
  assert.deepEqual(endpointer.advance(ms(4000)), []);
});

test("max silence commits even when the classifier has not answered", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true, maxSilenceMs: 1200 });
  const [action] = endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  const [commit] = endpointer.advance(ms(3000));
  assert.equal(commit.reason, "max-silence");
  assert.deepEqual(endpointer.onPrediction({ requestId: action.requestId, probability: 0.99 }), []);
});

test("a prediction that lands after speech resumed is ignored", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  const [action] = endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  endpointer.onSpeechStart();
  assert.deepEqual(endpointer.onPrediction({ requestId: action.requestId, probability: 0.99 }), []);
});

test("max silence never fires while the user is speaking again", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true, maxSilenceMs: 1200 });
  endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  endpointer.onSpeechStart();
  assert.deepEqual(endpointer.advance(ms(9000)), []);
});

test("a failed classification (null probability) leaves the decision to max silence", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true, maxSilenceMs: 1200 });
  const [action] = endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  assert.deepEqual(endpointer.onPrediction({ requestId: action.requestId, probability: null }), []);
  assert.equal(endpointer.advance(ms(3000))[0].reason, "max-silence");
});

test("a turn holding max-turn worth of speech commits at that pause without the classifier", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true, maxTurnMs: 2000 });
  const [first] = endpointer.onSegment({ ...segment(1000, 1500), nowSample: ms(2700) });
  assert.equal(first.type, "classify");
  endpointer.onPrediction({ requestId: first.requestId, probability: 0.3, nowSample: ms(2750) });
  endpointer.onSpeechStart();

  const [commit] = endpointer.onSegment({ ...segment(3000, 500), nowSample: ms(3700) });
  assert.equal(commit.type, "commit");
  assert.equal(commit.reason, "max-turn");
  assert.equal(commit.samples.length, ms(2000));
  assert.equal(commit.commitSample, ms(3700));
});

test("reset drops a pending turn", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true, maxSilenceMs: 1200 });
  endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  endpointer.reset();
  assert.deepEqual(endpointer.advance(ms(9000)), []);
});

test("a commit says where the turn's first segment started", () => {
  const endpointer = createTurnEndpointer({ smartTurn: true });
  endpointer.onSegment({ ...segment(1000, 800), nowSample: ms(2000) });
  endpointer.onSpeechStart();
  const second = endpointer.onSegment({ ...segment(2400, 600), nowSample: ms(3200) })[0];
  const [commit] = endpointer.onPrediction({
    requestId: second.requestId,
    probability: 0.9,
    nowSample: ms(3230),
  });
  assert.equal(commit.turnStartSample, ms(1000));
});

test("withPreRoll puts the audio just before the turn in front of it", () => {
  const ring = createSampleRing(100);
  ring.push(Float32Array.from({ length: 20 }, (_, index) => index));
  const audio = withPreRoll({
    ring,
    turnStartSample: 10,
    samples: new Float32Array([100, 101]),
    preRollSamples: 3,
  });
  assert.deepEqual(Array.from(audio), [7, 8, 9, 100, 101]);
});

test("withPreRoll takes what exists when the turn starts near the stream start", () => {
  const ring = createSampleRing(100);
  ring.push(Float32Array.from({ length: 20 }, (_, index) => index));
  const audio = withPreRoll({
    ring,
    turnStartSample: 2,
    samples: new Float32Array([100]),
    preRollSamples: 5,
  });
  assert.deepEqual(Array.from(audio), [0, 1, 100]);
});

test("withPreRoll returns the turn alone when the ring no longer holds the pre-roll", () => {
  const ring = createSampleRing(4);
  ring.push(Float32Array.from({ length: 20 }, (_, index) => index));
  const audio = withPreRoll({
    ring,
    turnStartSample: 10,
    samples: new Float32Array([100]),
    preRollSamples: 3,
  });
  assert.deepEqual(Array.from(audio), [100]);
});

test("the recognizer gets the pause between clauses and the already captured word ending", () => {
  const ring = createSampleRing(32);
  ring.push(Float32Array.from([9, 8, 1, 2, 0, 0, 3, 4, 5, 0, 7]));
  const audio = withPreRoll({
    ring,
    turnStartSample: 2,
    samples: new Float32Array([1, 2, 3, 4]),
    preRollSamples: 1,
    speechEndSample: 8,
    postRollSamples: 2,
  });
  assert.deepEqual(Array.from(audio), [8, 1, 2, 0, 0, 3, 4, 5, 0]);
});

test("the sample ring returns absolute-indexed slices across the wrap point", () => {
  const ring = createSampleRing(5);
  ring.push(new Float32Array([1, 2, 3]));
  ring.push(new Float32Array([4, 5, 6, 7]));
  assert.equal(ring.totalSamples, 7);
  assert.deepEqual(Array.from(ring.slice(3, 7)), [4, 5, 6, 7]);
  assert.deepEqual(Array.from(ring.slice(4, 6)), [5, 6]);
});

test("the sample ring clamps slices to the samples it still holds", () => {
  const ring = createSampleRing(4);
  ring.push(new Float32Array([1, 2, 3, 4, 5, 6]));
  assert.deepEqual(Array.from(ring.slice(0, 10)), [3, 4, 5, 6]);
  assert.equal(ring.slice(8, 9).length, 0);
});
