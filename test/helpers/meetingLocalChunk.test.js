const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MIN_BOUNDARY_CHUNK_MS,
  MIN_SPEAKER_CHANGE_CHUNK_MS,
  MAX_LOCAL_CHUNK_MS,
  HARD_MAX_LOCAL_CHUNK_MS,
  bufferDurationMs,
  bufferedDurationMs,
  entriesHaveAudibleAudio,
  describeLocalChunk,
  splitLocalBuffersAtTime,
  findQuietSplitPointMs,
  coalesceLocalChunkQueue,
} = require("../../src/helpers/meetingLocalChunk");

const SAMPLE_RATE = 24000;

function makePcmMs(durationMs, amplitude = 0) {
  const samples = Math.round((durationMs / 1000) * SAMPLE_RATE);
  const buf = Buffer.alloc(samples * 2);
  const val = Math.round(amplitude * 32767);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

test("splitLocalBuffersAtTime slices sample-accurately across entry boundaries", () => {
  const e1 = { buffer: makePcmMs(2000, 0.2), startAt: 1000 };
  const e2 = { buffer: makePcmMs(2000, 0.4), startAt: 3000 };
  const { before, after } = splitLocalBuffersAtTime([e1, e2], 3500);

  assert.equal(bufferedDurationMs(before), 2500);
  assert.equal(bufferedDurationMs(after), 1500);
  assert.equal(before[0].startAt, 1000);
  assert.equal(before[1].startAt, 3000);
  assert.equal(after[0].startAt, 3500);
  assert.equal(before[1].buffer.length % 2, 0, "must never split mid-Int16 sample");
  assert.equal(after[0].buffer.length % 2, 0, "must never split mid-Int16 sample");
  assert.equal(
    before.reduce((n, e) => n + e.buffer.length, 0) +
      after.reduce((n, e) => n + e.buffer.length, 0),
    e1.buffer.length + e2.buffer.length,
    "zero samples lost or duplicated"
  );
});

test("findQuietSplitPointMs selects the quiet pause inside the trailing search window", () => {
  const entries = [
    { buffer: makePcmMs(5000, 0.5), startAt: 10_000 }, // loud speech 10..15s
    { buffer: makePcmMs(300, 0.5), startAt: 15_000 }, // loud 15.0..15.3s
    { buffer: makePcmMs(200, 0.001), startAt: 15_300 }, // quiet dip 15.3..15.5s
    { buffer: makePcmMs(500, 0.5), startAt: 15_500 }, // loud 15.5..16.0s
  ];

  const splitMs = findQuietSplitPointMs(entries, {
    minChunkMs: MIN_BOUNDARY_CHUNK_MS,
    searchWindowMs: 1000,
  });

  assert.ok(
    splitMs >= 15_300 && splitMs <= 15_500,
    `expected split inside quiet dip [15300, 15500], got ${splitMs}`
  );
});

test("coalesceLocalChunkQueue merges consecutive same-speaker chunks under Cohere 2B backpressure without crossing speaker turns", () => {
  const mkItem = (source, speakerId, startAt, durMs, boundarySplit = false) => ({
    source,
    speakerId,
    boundarySplit,
    chunk: describeLocalChunk([{ buffer: makePcmMs(durMs, 0.3), startAt }]),
  });

  const queue = [
    mkItem("system", "speaker_0", 0, 2000),
    mkItem("system", "speaker_0", 2000, 2000),
    mkItem("system", "speaker_1", 4000, 2000, true),
    mkItem("system", "speaker_1", 6000, 2000),
    mkItem("system", "speaker_0", 8000, 2000, true),
    mkItem("mic", null, 9000, 2000),
  ];

  const coalesced = coalesceLocalChunkQueue(queue, { maxDepth: 4 });
  assert.equal(coalesced.length, 4);
  assert.equal(coalesced[0].speakerId, "speaker_0");
  assert.equal(bufferDurationMs(coalesced[0].chunk.pcm), 4000);
  assert.equal(coalesced[1].speakerId, "speaker_1");
  assert.equal(bufferDurationMs(coalesced[1].chunk.pcm), 4000);
  assert.equal(coalesced[2].speakerId, "speaker_0");
  assert.equal(bufferDurationMs(coalesced[2].chunk.pcm), 2000);
  assert.equal(coalesced[3].source, "mic");
});

test("coalesceLocalChunkQueue leaves fast-draining Cohere Nano queues untouched below maxDepth", () => {
  const mkItem = (speakerId, startAt) => ({
    source: "system",
    speakerId,
    boundarySplit: true,
    chunk: describeLocalChunk([{ buffer: makePcmMs(1800, 0.3), startAt }]),
  });

  const queue = [mkItem("speaker_0", 0), mkItem("speaker_1", 1800)];
  const coalesced = coalesceLocalChunkQueue(queue, { maxDepth: 4 });
  assert.equal(coalesced.length, 2);
  assert.equal(coalesced[0].speakerId, "speaker_0");
  assert.equal(coalesced[1].speakerId, "speaker_1");
  assert.equal(MAX_LOCAL_CHUNK_MS, 6000);
});

test("findQuietSplitPointMs respects maxSplitMs so unsettled audio is never included", () => {
  const entries = [
    { buffer: makePcmMs(4200, 0.5), startAt: 10_000 }, // loud speech 10.0..14.2s
    { buffer: makePcmMs(200, 0.02), startAt: 14_200 }, // quiet dip inside settled range 14.2..14.4s
    { buffer: makePcmMs(700, 0.5), startAt: 14_400 }, // loud speech 14.4..15.1s
    { buffer: makePcmMs(400, 0.0001), startAt: 15_100 }, // quieter dip AFTER settled horizon 15.1..15.5s
    { buffer: makePcmMs(1000, 0.5), startAt: 15_500 }, // new speaker starts at 15.5..16.5s (unsettled)
  ];

  const splitMs = findQuietSplitPointMs(entries, {
    minChunkMs: MIN_BOUNDARY_CHUNK_MS,
    maxSplitMs: 15_000,
    searchWindowMs: 1000,
  });

  assert.ok(splitMs != null && splitMs <= 15_000, `split ${splitMs} must not exceed maxSplitMs`);
  assert.ok(
    splitMs >= 14_200 && splitMs <= 14_400,
    `expected split inside settled quiet dip [14200, 14400], got ${splitMs}`
  );
  assert.equal(MIN_SPEAKER_CHANGE_CHUNK_MS, 350);
  assert.equal(HARD_MAX_LOCAL_CHUNK_MS, 9000);
});

test("entriesHaveAudibleAudio distinguishes silent padding from speech", () => {
  assert.equal(entriesHaveAudibleAudio([{ buffer: makePcmMs(500, 0.0002), startAt: 0 }]), false);
  assert.equal(entriesHaveAudibleAudio([{ buffer: makePcmMs(500, 0.1), startAt: 0 }]), true);
});
