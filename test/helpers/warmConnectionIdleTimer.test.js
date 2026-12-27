const test = require("node:test");
const assert = require("node:assert/strict");
const {
  WARM_IDLE_TIMEOUT_MS,
  WarmConnectionIdleTimer,
} = require("../../src/helpers/warmConnectionIdleTimer");

test("start arms the timer without mutating the instance default timeout", async () => {
  let timedOut = 0;
  const idle = new WarmConnectionIdleTimer({
    defaultTimeoutMs: WARM_IDLE_TIMEOUT_MS,
    onTimeout: () => {
      timedOut += 1;
    },
  });

  try {
    idle.start(40);
    assert.equal(idle.defaultTimeoutMs, WARM_IDLE_TIMEOUT_MS);
    assert.notEqual(idle.timer, null);
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(timedOut, 1);
    assert.equal(idle.timer, null);
    assert.equal(idle.expiresAt, null);
  } finally {
    idle.stop();
  }
});

test("armUntil keeps an explicit deadline and fires immediately if already elapsed", () => {
  let now = 1000;
  let timedOut = 0;
  const idle = new WarmConnectionIdleTimer({
    defaultTimeoutMs: 5000,
    now: () => now,
    onTimeout: () => {
      timedOut += 1;
    },
  });

  try {
    idle.armUntil(2000);
    assert.equal(idle.expiresAt, 2000);
    assert.equal(idle.hasExpired(), false);

    now = 2000;
    assert.equal(idle.hasExpired(), true);
    idle.armUntil(1500);
    assert.equal(timedOut, 1);
    assert.equal(idle.expiresAt, null);
  } finally {
    idle.stop();
  }
});

test("hasExpired treats unset or null deadlines as non-expired", () => {
  const idle = new WarmConnectionIdleTimer();
  assert.equal(idle.hasExpired(), false);
  assert.equal(idle.hasExpired(null), false);
  assert.equal(idle.hasExpired(undefined), false);

  idle.start(null);
  assert.equal(idle.timer, null);
  assert.equal(idle.expiresAt, null);
  assert.equal(idle.hasExpired(), false);
});
