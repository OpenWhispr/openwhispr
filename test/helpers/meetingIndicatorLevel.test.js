const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createMeetingIndicatorLevel,
  MEETING_INDICATOR_LEVEL_HOLD_MS,
} = require("../../src/helpers/meetingIndicatorLevel");

const START = 1_000_000;

// A constant-amplitude s16le buffer whose RMS is `rms` (to 1/32768).
function pcmAtRms(rms, sampleCount = 800) {
  const buffer = Buffer.alloc(sampleCount * 2);
  const amplitude = Math.round(rms * 32768);
  for (let i = 0; i < sampleCount; i += 1) {
    buffer.writeInt16LE(amplitude, i * 2);
  }
  return buffer;
}

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-4, `${actual}`);

test("the level is the loudest raw RMS of either channel within the window", () => {
  const level = createMeetingIndicatorLevel();

  level.recordChunk("mic", pcmAtRms(0.02));
  level.recordChunk("mic", pcmAtRms(0.05));
  level.recordChunk("system", pcmAtRms(0.03));
  close(level.take(START, false), 0.05);

  level.recordChunk("mic", pcmAtRms(0.01));
  level.recordChunk("system", pcmAtRms(0.2));
  close(level.take(START + 50, false), 0.2);
});

test("a window without chunks holds each channel's last level until the hold runs out", () => {
  const level = createMeetingIndicatorLevel();

  level.recordChunk("system", pcmAtRms(0.1));
  close(level.take(START, false), 0.1);
  close(level.take(START + 50, false), 0.1);
  close(level.take(START + MEETING_INDICATOR_LEVEL_HOLD_MS - 1, false), 0.1);
  assert.equal(level.take(START + MEETING_INDICATOR_LEVEL_HOLD_MS, false), 0);
});

test("silence is reported once, then nothing until a channel speaks again", () => {
  const level = createMeetingIndicatorLevel();

  assert.equal(level.take(START, false), 0);
  assert.equal(level.take(START + 50, false), null);
  level.recordChunk("mic", pcmAtRms(0));
  assert.equal(level.take(START + 100, false), null);

  level.recordChunk("mic", pcmAtRms(0.04));
  close(level.take(START + 150, false), 0.04);
});

test("a muted microphone contributes nothing, the system channel still does", () => {
  const level = createMeetingIndicatorLevel();

  level.recordChunk("mic", pcmAtRms(0.3));
  level.recordChunk("system", pcmAtRms(0.02));
  close(level.take(START, true), 0.02);

  level.recordChunk("mic", pcmAtRms(0.3));
  assert.equal(level.take(START + MEETING_INDICATOR_LEVEL_HOLD_MS, true), 0);
});

test("chunks from unknown sources are ignored and reset forgets held levels", () => {
  const level = createMeetingIndicatorLevel();

  level.recordChunk("other", pcmAtRms(0.5));
  assert.equal(level.take(START, false), 0);

  level.recordChunk("mic", pcmAtRms(0.1));
  close(level.take(START + 50, false), 0.1);
  level.reset();
  assert.equal(level.take(START + 100, false), 0);
});
