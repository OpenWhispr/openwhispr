const test = require("node:test");
const assert = require("node:assert/strict");
const { createMeetingPartialEchoTracker } = require("../../src/helpers/meetingPartialEchoTracker");

test("suppresses live mic partial when it echoes the active system partial and records confirmed text echo", () => {
  let confirmedCount = 0;
  let recentBleed = false;
  const tracker = createMeetingPartialEchoTracker({
    getRecentSystemSegments: () => [],
    isRecentBleed: () => recentBleed,
    onConfirmedTextEcho: () => {
      confirmedCount += 1;
      recentBleed = true;
    },
  });

  const t0 = 1_700_000_000_000;
  const sysResult = tracker.onSystemPartial(
    "believe that. They say like slaves built the pyramids. that and the other. He hears the first stories of how Khufu",
    t0
  );
  assert.equal(sysResult.shouldClearMicPartial, false);

  const micResult = tracker.onMicPartial(
    "They say like slaves built the pyramids, this, that, and the other. Um, he hears the the first stories of how",
    t0 + 100
  );
  assert.equal(micResult.suppress, true);
  assert.equal(confirmedCount, 1);
  assert.equal(recentBleed, true);

  // Subsequent 2-3 word verbatim echo fragments are also suppressed while bleed is active.
  assert.equal(tracker.onMicPartial("first stories of", t0 + 200).suppress, true);

  // User interrupting with genuinely different words still displays live.
  assert.equal(tracker.onMicPartial("Wait pause that video", t0 + 300).suppress, false);
});

test("clears an already-displayed mic partial when system partial or system final catches up", () => {
  const tracker = createMeetingPartialEchoTracker({
    getRecentSystemSegments: () => [],
  });

  const t0 = 1_700_000_000_000;
  // Mic arrived 200ms before system partial.
  assert.equal(tracker.onMicPartial("They say like slaves built the pyramids", t0).suppress, false);

  // System partial catches up -> tells caller to clear the duplicate mic partial.
  const sysResult = tracker.onSystemPartial(
    "believe that. They say like slaves built the pyramids",
    t0 + 200
  );
  assert.equal(sysResult.shouldClearMicPartial, true);

  // Second turn: mic partial arrives, then system final lands directly.
  assert.equal(
    tracker.onMicPartial("discovering something for the first time", t0 + 1000).suppress,
    false
  );
  const finalResult = tracker.onSystemFinal(
    "To them they are discovering something for the first time",
    t0 + 500,
    t0 + 1500,
    t0 + 1500
  );
  assert.equal(finalResult.shouldClearMicPartial, true);
});

test("defers a pending mic final while an echoing system partial is still open, up to the cap", () => {
  const tracker = createMeetingPartialEchoTracker({
    getRecentSystemSegments: () => [],
  });

  const t0 = 1_700_000_000_000;
  tracker.onSystemPartial(
    "To them, they're discovering something for the first time and decoding existence",
    t0
  );

  const micFinal = tracker.onMicFinal(
    "they're discovering something for the first time and decoding existence",
    t0 + 500
  );
  assert.equal(micFinal.echoesActiveSystemPartial, true);

  const pendingEntry = {
    text: "they're discovering something for the first time and decoding existence",
    queuedAt: t0 + 500,
    releaseAt: t0 + 3500,
  };
  // Still inside 25s cap and system partial is active -> defers instead of flashing blue You.
  tracker.onSystemPartial(
    "To them, they're discovering something for the first time and decoding existence itself",
    t0 + 3400
  );
  assert.equal(tracker.shouldDeferPendingMicFinal(pendingEntry, t0 + 3500), true);
  assert.equal(pendingEntry.releaseAt, t0 + 5500);

  // Past the 25s cap -> stops deferring so real speech is never stuck.
  tracker.onSystemPartial(
    "To them, they're discovering something for the first time and decoding existence itself",
    t0 + 25_000
  );
  assert.equal(tracker.shouldDeferPendingMicFinal(pendingEntry, t0 + 26_000), false);
});

test("never suppresses or defers independent headphone double-talk", () => {
  const tracker = createMeetingPartialEchoTracker({
    getRecentSystemSegments: () => [
      {
        text: "We should review the quarterly numbers before the board meeting",
        timestamp: 1000,
        endTimestamp: 5000,
      },
    ],
  });

  tracker.onSystemPartial("and also confirm the launch date with marketing", 5500);
  assert.equal(tracker.onMicPartial("Yeah I will send the deck tonight", 5600).suppress, false);
  assert.equal(
    tracker.onMicFinal("Yeah I will send the deck tonight", 5800).echoesActiveSystemPartial,
    false
  );
});
