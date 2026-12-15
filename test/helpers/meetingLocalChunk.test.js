const test = require("node:test");
const assert = require("node:assert/strict");

const {
  bufferDurationMs,
  localBufferEntry,
  describeLocalChunk,
  takeReadyLocalChunk,
  deduplicateChunkSeam,
} = require("../../src/helpers/meetingLocalChunk");
const fx = require("./harness/pcmFixtures");

const T = 1_700_000_000_000;
const FRAME_SAMPLES = fx.SAMPLE_RATE / 10;

const silence = (durationMs) =>
  fx.toInt16Buffer(new Float32Array((durationMs / 1000) * fx.SAMPLE_RATE));
const tone = (durationMs) => fx.toInt16Buffer(fx.makeSine({ durationMs }));

const tone100ms = tone(100);
const tone1s = tone(1000);
const silence2s = silence(2000);
const silenceToneSilence = Buffer.concat([silence(2000), tone(1000), silence(2000)]);

function entriesFrom(buffer, startAt) {
  return fx
    .chunkBuffer(buffer, FRAME_SAMPLES)
    .map((slice, index) => ({ buffer: slice, startAt: startAt + index * 100 }));
}

test("bufferDurationMs reads PCM16 mono length at the sample rate", () => {
  assert.equal(bufferDurationMs(tone100ms), 100);
  assert.equal(bufferDurationMs(tone1s), 1000);
});

test("a capture time is used as the buffer's start", () => {
  assert.equal(localBufferEntry(tone100ms, { capturedAt: T }).startAt, T);
});

test("with no capture time the start is the receipt time minus the buffer's length", () => {
  assert.equal(localBufferEntry(tone100ms, { receivedAt: T }).startAt, T - 100);
  assert.equal(localBufferEntry(tone100ms, { now: () => T }).startAt, T - 100);
});

test("speech bounds are the first and last audible frames", () => {
  const chunk = describeLocalChunk(entriesFrom(silenceToneSilence, T));
  assert.equal(chunk.startAt, T);
  assert.equal(chunk.endAt, T + 5000);
  assert.equal(chunk.speechStartAt, T + 2000);
  assert.equal(chunk.speechEndAt, T + 3000);
  assert.equal(chunk.pcm.length, silenceToneSilence.length);
});

test("a hole in the chunk doesn't pull later speech earlier", () => {
  const entries = [...entriesFrom(tone1s, T), ...entriesFrom(tone1s, T + 4000)];
  const chunk = describeLocalChunk(entries);
  assert.equal(chunk.endAt, T + 5000);
  assert.equal(chunk.speechEndAt, T + 5000);
});

test("a chunk with nothing audible uses the chunk's own bounds", () => {
  const chunk = describeLocalChunk(entriesFrom(silence2s, T));
  assert.deepEqual([chunk.speechStartAt, chunk.speechEndAt], [T, T + 2000]);
  assert.equal(chunk.audibleRms, null);
});

test("audibleRms measures speech frames without dilution from surrounding silence", () => {
  const onlySpeech = describeLocalChunk(entriesFrom(tone1s, T));
  const padded = describeLocalChunk(entriesFrom(silenceToneSilence, T));
  assert.ok(onlySpeech.audibleRms > 0.02);
  assert.ok(Math.abs(padded.audibleRms - onlySpeech.audibleRms) < 1e-4);
});

test("an empty chunk is null", () => assert.equal(describeLocalChunk([]), null));

test("takeReadyLocalChunk cuts cleanly in a natural pause >= 240 ms without carrying overlap", () => {
  // 3.4s speech + 300ms pause + 1.0s next phrase => cuts inside the 300ms pause with zero overlap
  const buf = Buffer.concat([tone(3400), silence(300), tone(1000)]);
  const entries = entriesFrom(buf, T);
  const belowMin = takeReadyLocalChunk(entriesFrom(tone(2500), T));
  assert.equal(belowMin, null, "holds when buffered fresh audio is below minFreshMs");

  const ready = takeReadyLocalChunk(entries);
  assert.ok(ready);
  assert.equal(ready.chunk.overlapMs, 0);
  assert.ok(ready.chunk.endAt >= T + 3450 && ready.chunk.endAt <= T + 3650);
  assert.equal(
    ready.remainingEntries.some((e) => e.isOverlapPrefix),
    false,
    "clean pause cut carries no overlap prefix"
  );
});

test("takeReadyLocalChunk cuts at the quietest energy valley on continuous multi-speaker speech and carries an overlap prefix", () => {
  // Continuous audible audio (5.8s) with a quieter dip around 4.5-4.6s (still audible, simulating cross-talk)
  const loudA = fx.toInt16Buffer(fx.makeSine({ durationMs: 4500, amplitude: 0.4 }));
  const dip = fx.toInt16Buffer(fx.makeSine({ durationMs: 120, amplitude: 0.04 }));
  const loudB = fx.toInt16Buffer(fx.makeSine({ durationMs: 1200, amplitude: 0.4 }));
  const entries = entriesFrom(Buffer.concat([loudA, dip, loudB]), T);

  const first = takeReadyLocalChunk(entries);
  assert.ok(first);
  assert.ok(
    first.chunk.endAt >= T + 4500 && first.chunk.endAt <= T + 4750,
    `expected cut near valley (~4.6s), got ${first.chunk.endAt - T}ms`
  );
  assert.equal(first.remainingEntries[0]?.isOverlapPrefix, true);
  assert.equal(bufferDurationMs(first.remainingEntries[0].buffer), 480);

  // If silence follows the overlap prefix and Stop flushes, the stale overlap prefix is dropped.
  const silentTail = [
    ...first.remainingEntries.slice(0, 1),
    ...entriesFrom(silence(1500), T + 4620),
  ];
  const flushedSilent = takeReadyLocalChunk(silentTail, { force: true });
  assert.equal(flushedSilent.chunk.audibleRms, null);
  assert.equal(flushedSilent.chunk.overlapMs, 0);
});

test("deduplicateChunkSeam strips overlapped boundary words and sub-chunk timings only when overlapMs > 0", () => {
  // No overlap: deliberate word repetition across a natural pause is preserved.
  const noOverlap = deduplicateChunkSeam("No.", "No, I disagree.", { overlapMs: 0 });
  assert.equal(noOverlap.text, "No, I disagree.");

  // Multi-word punctuation-insensitive seam deduplication with overlapMs > 0.
  const multiWord = deduplicateChunkSeam(
    "Would you be just ballpark footprint? It's sort of like a low",
    "like a low millions if the team gets their druthers.",
    { overlapMs: 480 }
  );
  assert.equal(multiWord.text, "millions if the team gets their druthers.");

  // Sentence timings strictly inside overlapMs are pruned cleanly.
  const timed = deduplicateChunkSeam(
    "First sentence ends here.",
    "ends here. Second sentence starts cleanly.",
    {
      overlapMs: 480,
      sentenceTimings: [
        { text: "ends here.", startOffsetMs: 0, endOffsetMs: 400 },
        { text: "Second sentence starts cleanly.", startOffsetMs: 440, endOffsetMs: 2800 },
      ],
    }
  );
  assert.equal(timed.text, "Second sentence starts cleanly.");
  assert.equal(timed.sentenceTimings.length, 1);
  assert.equal(timed.sentenceTimings[0].text, "Second sentence starts cleanly.");

  // Empty previousText (e.g. after a silent/skipped chunk) preserves short <440ms opening spans,
  // and CJK spans join without inserting ASCII spaces.
  const afterSkip = deduplicateChunkSeam("", "好的。我們開始吧。", {
    overlapMs: 480,
    sentenceTimings: [
      { text: "好的。", startOffsetMs: 40, endOffsetMs: 360 },
      { text: "我們開始吧。", startOffsetMs: 420, endOffsetMs: 1800 },
    ],
  });
  assert.equal(afterSkip.text, "好的。我們開始吧。");
  assert.equal(afterSkip.sentenceTimings.length, 2);

  // A short remark clipped by the previous chunk's end (absent from previousText) is kept.
  const recovered = deduplicateChunkSeam("Let's ship Monday.", "Yes. Sounds great.", {
    overlapMs: 480,
    sentenceTimings: [
      { text: "Yes.", startOffsetMs: 80, endOffsetMs: 380 },
      { text: "Sounds great.", startOffsetMs: 450, endOffsetMs: 1600 },
    ],
  });
  assert.equal(recovered.text, "Yes. Sounds great.");
  assert.equal(recovered.sentenceTimings.length, 2);
});
