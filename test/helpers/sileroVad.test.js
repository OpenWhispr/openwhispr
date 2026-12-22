const test = require("node:test");
const assert = require("node:assert/strict");

const { createSampleBuffer, createVoiceActivityDetector } = require("../../src/workers/sileroVad");

const WINDOW = 512;
const CONFIG = {
  threshold: 0.5,
  minSilenceDuration: 0.2,
  minSpeechDuration: 0.15,
  maxSpeechDuration: 20,
  windowSize: WINDOW,
};

/** A detector that reads one scripted probability per window. */
function scripted(probabilities, config = CONFIG) {
  let index = 0;
  return createVoiceActivityDetector({
    config,
    readProbability: async () => probabilities[index++] ?? 0,
  });
}

async function feed(detector, windows) {
  for (let index = 0; index < windows; index += 1) {
    await detector.acceptWaveform(new Float32Array(WINDOW));
  }
}

const repeat = (value, count) => new Array(count).fill(value);

test("a burst shorter than the minimum speech time is not speech", async () => {
  const detector = scripted([...repeat(0, 10), ...repeat(0.9, 4), ...repeat(0, 20)]);
  await feed(detector, 34);
  assert.equal(detector.isDetected(), false);
  assert.equal(detector.isEmpty(), true);
});

test("five 32 ms windows confirm a short word without trimming its ending", async () => {
  const detector = scripted([...repeat(0.9, 5), ...repeat(0, 8)]);
  await feed(detector, 4);
  assert.equal(detector.isDetected(), false);
  await feed(detector, 1);
  assert.equal(detector.isDetected(), true);
  await feed(detector, 7);
  assert.equal(detector.isDetected(), true);
  await feed(detector, 1);
  assert.equal(detector.isDetected(), false);
  assert.equal(detector.front().start, 0);
  assert.ok(detector.front().samples.length >= 6 * WINDOW);
});

test("quiet windows separated by ongoing speech do not count as one pause", async () => {
  const detector = scripted([
    ...repeat(0.9, 10),
    ...repeat(0, 4),
    // Above the speech release threshold, below the onset threshold.
    ...repeat(0.4, 4),
    ...repeat(0, 4),
    ...repeat(0.9, 10),
    ...repeat(0, 10),
  ]);
  await feed(detector, 22);
  assert.equal(detector.isDetected(), true);
  assert.equal(detector.isEmpty(), true);
  await feed(detector, 20);
  assert.ok(detector.front().samples.length >= 32 * WINDOW);
});

test("segment boundaries and samples are independent of input chunk size", async () => {
  const probabilities = [
    ...repeat(0, 12),
    ...repeat(0.9, 10),
    ...repeat(0, 10),
    ...repeat(0.9, 10),
    ...repeat(0, 10),
  ];
  const audio = Float32Array.from({ length: probabilities.length * WINDOW }, (_, index) => index);
  async function segments(chunkSize) {
    const detector = scripted(probabilities);
    for (let index = 0; index < audio.length; index += chunkSize) {
      await detector.acceptWaveform(audio.subarray(index, index + chunkSize));
    }
    const result = [];
    while (!detector.isEmpty()) {
      result.push(detector.front());
      detector.pop();
    }
    return result;
  }
  const expected = await segments(WINDOW);
  assert.equal(expected.length, 2);
  assert.deepEqual(await segments(WINDOW * 3 + 20), expected);
});

test("a potential speech onset clears on noise, reset or confirmation", async () => {
  const detector = scripted([0.9, 0, ...repeat(0.9, 10)]);
  await feed(detector, 1);
  assert.equal(detector.hasPendingSpeech(), true);
  await feed(detector, 1);
  assert.equal(detector.hasPendingSpeech(), false);
  await feed(detector, 1);
  detector.reset();
  assert.equal(detector.hasPendingSpeech(), false);
  await feed(detector, 7);
  assert.equal(detector.isDetected(), true);
  assert.equal(detector.hasPendingSpeech(), false);
});

test("speech is detected, then ends as one segment after the minimum silence", async () => {
  const detector = scripted([...repeat(0, 20), ...repeat(0.9, 30), ...repeat(0, 20)]);
  await feed(detector, 40);
  assert.equal(detector.isDetected(), true);
  await feed(detector, 30);
  assert.equal(detector.isDetected(), false);

  const segment = detector.front();
  // It reaches back over the time speech needed to be confirmed.
  assert.ok(segment.start < 20 * WINDOW);
  assert.equal(segment.samples.length > 30 * WINDOW * 0.5, true);
  detector.pop();
  assert.equal(detector.isEmpty(), true);
});

test("a pause shorter than the minimum silence keeps one segment", async () => {
  const detector = scripted([
    ...repeat(0.9, 20),
    ...repeat(0, 3),
    ...repeat(0.9, 20),
    ...repeat(0, 20),
  ]);
  await feed(detector, 63);
  assert.equal(detector.isEmpty(), false);
  detector.pop();
  assert.equal(detector.isEmpty(), true);
});

test("frames of any size are read in whole windows", async () => {
  let reads = 0;
  const detector = createVoiceActivityDetector({
    config: CONFIG,
    readProbability: async () => {
      reads += 1;
      return 0;
    },
  });
  await detector.acceptWaveform(new Float32Array(300));
  assert.equal(reads, 0);
  await detector.acceptWaveform(new Float32Array(300));
  assert.equal(reads, 1);
  await detector.acceptWaveform(new Float32Array(WINDOW * 2));
  assert.equal(reads, 3);
});

test("a reset during a read drops that read and everything before it", async () => {
  let release;
  const detector = createVoiceActivityDetector({
    config: CONFIG,
    readProbability: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  const reading = detector.acceptWaveform(new Float32Array(WINDOW));
  detector.reset();
  release(0.9);
  await reading;
  assert.equal(detector.isDetected(), false);
  assert.equal(detector.isEmpty(), true);
});

test("the sample buffer keeps stream positions across wrap-around and growth", () => {
  const buffer = createSampleBuffer(8);
  buffer.push(Float32Array.from([1, 2, 3, 4, 5, 6]));
  buffer.pop(4);
  buffer.push(Float32Array.from([7, 8, 9, 10]));
  assert.deepEqual([...buffer.get(4, 6)], [5, 6, 7, 8, 9, 10]);

  buffer.push(Float32Array.from([11, 12, 13, 14, 15]));
  assert.equal(buffer.head, 4);
  assert.equal(buffer.tail, 15);
  assert.deepEqual([...buffer.get(4, 11)], [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
});
