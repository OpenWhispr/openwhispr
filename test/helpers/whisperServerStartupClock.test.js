const test = require("node:test");
const assert = require("node:assert/strict");

const WhisperServerManager = require("../../src/helpers/whisperServer");
const debugLogger = require("../../src/helpers/debugLogger");

// waitForReady's deadline while the wall clock is corrected under it (network
// time sync at login). The mocked timers move Date; elapsed time is separate.
const HOUR = 60 * 60 * 1000;
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function startUp(t, { wallJumpMs, healthyAtPoll = Infinity }) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100 * HOUR });
  let elapsedMs = 0;
  t.mock.method(performance, "now", () => elapsedMs);
  const debug = t.mock.method(debugLogger, "debug", () => {});

  const manager = new WhisperServerManager();
  manager.process = { pid: 1234, exitCode: null, signalCode: null };
  manager.port = 8178;
  let polls = 0;
  manager.checkHealth = async () => {
    polls++;
    // The correction lands during the first poll
    if (polls === 1) t.mock.timers.setTime(Date.now() + wallJumpMs);
    return polls >= healthyAtPoll;
  };
  manager.checkPortOwner = async () => "child";

  let outcome;
  manager
    .waitForReady(() => ({}))
    .then(
      () => (outcome = { ready: true }),
      (error) => (outcome = { error })
    );
  // Each turn is one 100 ms poll interval; the cap ends a wait that never does
  for (let turn = 0; turn < 2000 && !outcome; turn++) {
    await settle();
    if (outcome) break;
    elapsedMs += 100;
    t.mock.timers.tick(100);
  }
  assert.ok(outcome, "waitForReady never settled");

  const readyLog = debug.mock.calls.find((call) => call.arguments[0] === "whisper-server ready");
  return { ...outcome, elapsedMs, startupTimeMs: readyLog?.arguments[1].startupTimeMs };
}

test("a wall clock set forward during startup does not time the server out", async (t) => {
  const result = await startUp(t, { wallJumpMs: 11 * HOUR, healthyAtPoll: 3 });

  assert.equal(result.ready, true);
  assert.equal(result.startupTimeMs, 200);
});

test("a wall clock set back during startup does not extend the deadline", async (t) => {
  const result = await startUp(t, { wallJumpMs: -HOUR });

  assert.match(result.error.message, /failed to start within 30000ms/);
  assert.equal(result.elapsedMs, 30000);
});

test("the logged startup time is the time that passed, not the wall clock's", async (t) => {
  const result = await startUp(t, { wallJumpMs: -HOUR, healthyAtPoll: 3 });

  assert.equal(result.ready, true);
  assert.equal(result.startupTimeMs, 200);
});
