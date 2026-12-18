const test = require("node:test");
const assert = require("node:assert/strict");

const { createMeetingCaptureClock } = require("../../src/helpers/meetingCaptureClock.js");
const {
  daysLeft,
  lineEpochRange,
  lineRangeKey,
  recordingExpiresAt,
  streamOffsetForElapsed,
  trackRange,
} = require("../../src/helpers/meetingRecordingTimeline.js");

const T0 = 1_765_900_000_000;
const chunk = (ms) => Buffer.alloc(ms * 48);

test("gap mapping matches the capture clock it was taken from", () => {
  const clock = createMeetingCaptureClock();
  clock.append(chunk(1000), T0);
  clock.append(chunk(1000), T0 + 1000);
  clock.append(chunk(1000), T0 + 7000);
  clock.append(chunk(1000), T0 + 8000);
  const { gaps, firstSampleAt } = clock.snapshot();
  assert.equal(firstSampleAt, T0);
  assert.equal(gaps.length, 1);
  for (const elapsed of [0, 500, 1999, 2000, 4000, 7000, 7500, 8999]) {
    assert.equal(streamOffsetForElapsed(gaps, elapsed), clock.streamOffsetMs(elapsed));
  }
});

test("line times may be epoch ms or seconds after the recording start", () => {
  const manifest = { startMs: T0, lineRanges: {} };
  assert.deepEqual(lineEpochRange(manifest, { timestamp: 2, text: "one two three" }, 3), {
    start: T0 + 2000,
    end: T0 + 3000,
  });
  assert.deepEqual(lineEpochRange(manifest, { timestamp: T0 + 5000, text: "hi" }, null), {
    start: T0 + 5000,
    end: T0 + 5000 + 1200,
  });
  assert.equal(lineEpochRange({ startMs: null }, { timestamp: 2, text: "x" }), null);
});

test("a known line range beats the word estimate", () => {
  const manifest = {
    startMs: T0,
    lineRanges: { [lineRangeKey("system", 2)]: 6.5 },
  };
  assert.deepEqual(lineEpochRange(manifest, { source: "system", timestamp: 2, text: "a" }, 3), {
    start: T0 + 2000,
    end: T0 + 6500,
  });
});

test("a long line is capped at fifteen seconds without a next line", () => {
  const words = Array.from({ length: 80 }, () => "word").join(" ");
  const range = lineEpochRange({ startMs: T0 }, { timestamp: 0, text: words });
  assert.equal(range.end - range.start, 15000);
});

test("trackRange maps capture time through gaps and the track's own start", () => {
  const manifest = {
    tracks: {
      system: {
        firstSampleAt: T0,
        gaps: [{ offsetMs: 2000, skippedMs: 5000 }],
        durationMs: 4000,
      },
    },
  };
  assert.deepEqual(trackRange(manifest, "system", T0 + 500, T0 + 1500), {
    offsetMs: 500,
    durationMs: 1000,
  });
  assert.deepEqual(trackRange(manifest, "system", T0 + 7500, T0 + 8500), {
    offsetMs: 2500,
    durationMs: 1000,
  });
  assert.deepEqual(trackRange(manifest, "system", T0 + 8500, T0 + 20000), {
    offsetMs: 3500,
    durationMs: 500,
  });
  assert.equal(trackRange(manifest, "mic", T0, T0 + 1000), null);
  assert.equal(trackRange(manifest, "system", T0 + 1000, T0 + 1000), null);
});

test("expiry dates and days left", () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(recordingExpiresAt(T0, 30), T0 + 30 * day);
  assert.equal(recordingExpiresAt(T0, 0), T0 + 30 * day);
  assert.equal(recordingExpiresAt(null, 30), null);
  assert.equal(daysLeft(T0 + 30 * day, T0 + 0.5 * day), 30);
  assert.equal(daysLeft(T0, T0 + day), 0);
});
