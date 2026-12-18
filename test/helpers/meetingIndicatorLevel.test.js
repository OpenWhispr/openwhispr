const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createMeetingIndicatorLevel,
  isStartupBacklogChunk,
  MEETING_INDICATOR_LEVEL_HOLD_MS,
} = require("../../src/helpers/meetingIndicatorLevel");

const START = 1_000_000;

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-4, `${actual}`);

test("the level is the loudest raw RMS of either channel within the window", () => {
  const level = createMeetingIndicatorLevel();

  level.recordRms("mic", 0.02);
  level.recordRms("mic", 0.05);
  level.recordRms("system", 0.03);
  close(level.take(START, false), 0.05);

  level.recordRms("mic", 0.01);
  level.recordRms("system", 0.2);
  close(level.take(START + 50, false), 0.2);
});

test("a window without chunks holds each channel's last level until the hold runs out", () => {
  const level = createMeetingIndicatorLevel();

  level.recordRms("system", 0.1);
  close(level.take(START, false), 0.1);
  close(level.take(START + 50, false), 0.1);
  close(level.take(START + MEETING_INDICATOR_LEVEL_HOLD_MS - 1, false), 0.1);
  assert.equal(level.take(START + MEETING_INDICATOR_LEVEL_HOLD_MS, false), 0);
});

test("silence is reported once, then nothing until a channel speaks again", () => {
  const level = createMeetingIndicatorLevel();

  assert.equal(level.take(START, false), 0);
  assert.equal(level.take(START + 50, false), null);
  level.recordRms("mic", 0);
  assert.equal(level.take(START + 100, false), null);

  level.recordRms("mic", 0.04);
  close(level.take(START + 150, false), 0.04);
});

test("a muted microphone contributes nothing, the system channel still does", () => {
  const level = createMeetingIndicatorLevel();

  level.recordRms("mic", 0.3);
  level.recordRms("system", 0.02);
  close(level.take(START, true), 0.02);

  level.recordRms("mic", 0.3);
  assert.equal(level.take(START + MEETING_INDICATOR_LEVEL_HOLD_MS, true), 0);
});

test("chunks from unknown sources are ignored and reset forgets held levels", () => {
  const level = createMeetingIndicatorLevel();

  level.recordRms("other", 0.5);
  assert.equal(level.take(START, false), 0);

  level.recordRms("mic", 0.1);
  close(level.take(START + 50, false), 0.1);
  level.reset();
  assert.equal(level.take(START + 100, false), 0);
});

test("only renderer audio held through the connect counts as startup backlog", () => {
  const renderer = { id: "control-panel" };

  assert.equal(isStartupBacklogChunk(renderer, null), false, "live renderer chunk");
  assert.equal(isStartupBacklogChunk(renderer, START), true, "held renderer chunk");
  assert.equal(isStartupBacklogChunk(null, START), false, "native chunk");
});
