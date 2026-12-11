const test = require("node:test");
const assert = require("node:assert/strict");
const { createMeetingCaptureClock } = require("../../src/helpers/meetingCaptureClock");

// Per-line speaker assignment reads each line's voice out of the recording, so it
// needs the position of a captured moment, with the pauses in capture taken out.
test("offsetMs takes capture pauses back out of a line's time", () => {
  const clock = createMeetingCaptureClock();
  const second = Buffer.alloc(48_000);
  clock.append(second, 0);
  // Nothing was captured from 1 s to 11 s, and again from 12 s to 15 s.
  clock.append(second, 11_000);
  clock.append(second, 15_000);

  assert.equal(clock.offsetMs(500), 500);
  assert.equal(clock.offsetMs(11_500), 1_500);
  assert.equal(clock.offsetMs(15_500), 2_500);
  assert.equal(clock.offsetMs(6_000), 1_000);
  assert.equal(clock.offsetMs(13_000), 2_000);
  for (const offset of [0, 400, 1_000, 1_700, 2_000, 2_900]) {
    assert.equal(clock.offsetMs(clock.elapsedMs(offset)), offset);
  }
});
