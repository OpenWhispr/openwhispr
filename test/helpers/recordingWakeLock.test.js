const test = require("node:test");
const assert = require("node:assert/strict");

const { RecordingWakeLock } = require("../../src/helpers/recordingWakeLock.js");

function fakeBlocker() {
  const started = new Set();
  let next = 1;
  const calls = [];
  return {
    calls,
    started,
    start(type) {
      calls.push(["start", type]);
      const id = next++;
      started.add(id);
      return id;
    },
    stop(id) {
      calls.push(["stop", id]);
      started.delete(id);
    },
    isStarted(id) {
      return started.has(id);
    },
  };
}

test("dictation holds the display awake until it ends", () => {
  const blocker = fakeBlocker();
  const lock = new RecordingWakeLock({ powerSaveBlocker: blocker });

  lock.setActive("dictation", true);
  assert.deepEqual(blocker.calls, [["start", "prevent-display-sleep"]]);
  assert.equal(lock.isHeld(), true);

  lock.setActive("dictation", false);
  assert.deepEqual(blocker.calls.at(-1), ["stop", 1]);
  assert.equal(lock.isHeld(), false);
  assert.equal(blocker.started.size, 0);
});

test("repeated reports start one blocker and stop it once", () => {
  const blocker = fakeBlocker();
  const lock = new RecordingWakeLock({ powerSaveBlocker: blocker });

  lock.setActive("dictation", true);
  lock.setActive("dictation", true);
  lock.setActive("dictation", false);
  lock.setActive("dictation", false);

  assert.deepEqual(blocker.calls, [
    ["start", "prevent-display-sleep"],
    ["stop", 1],
  ]);
});

test("overlapping dictation and meeting keep the lock until both end", () => {
  const blocker = fakeBlocker();
  const lock = new RecordingWakeLock({ powerSaveBlocker: blocker });

  lock.setActive("meeting", true);
  lock.setActive("dictation", true);
  lock.setActive("dictation", false);
  assert.equal(lock.isHeld(), true);
  assert.equal(blocker.started.size, 1);

  lock.setActive("meeting", false);
  assert.equal(lock.isHeld(), false);
  assert.equal(blocker.started.size, 0);
});

test("releaseAll drops every source", () => {
  const blocker = fakeBlocker();
  const lock = new RecordingWakeLock({ powerSaveBlocker: blocker });

  lock.setActive("meeting", true);
  lock.setActive("dictation", true);
  lock.releaseAll();
  assert.equal(lock.isHeld(), false);
  assert.equal(blocker.started.size, 0);
});

test("a blocker failure never throws into a recording", () => {
  const warnings = [];
  const lock = new RecordingWakeLock({
    powerSaveBlocker: {
      start() {
        throw new Error("boom");
      },
      stop() {},
      isStarted: () => false,
    },
    logger: { warn: (msg) => warnings.push(msg) },
  });

  assert.doesNotThrow(() => lock.setActive("dictation", true));
  assert.equal(lock.isHeld(), false);
  assert.deepEqual(warnings, ["Recording wake lock failed"]);
});
