const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the production method without Electron, a GPU, or real clock changes.
// Virtual timers advance elapsed time independently of the adjustable wall clock.
const source = fs.readFileSync(
  path.join(__dirname, "../../src/helpers/whisperServer.js"),
  "utf8"
);
const method = source.slice(
  source.indexOf("  async waitForReady("),
  source.indexOf("\n  checkHealth()", source.indexOf("  async waitForReady("))
);

function startup({ jump = 0, healthyAfter = 3, stop = false, dead = false } = {}) {
  let elapsed = 0;
  let wall = 1000000;
  let polls = 0;
  let logged;
  const Manager = vm.runInNewContext(`(class { ${method} })`, {
    STARTUP_TIMEOUT_MS: 30000,
    Date: { now: () => wall },
    performance: { now: () => elapsed },
    debugLogger: { debug: (_message, data) => (logged = data) },
    setTimeout: (resolve, delay) => {
      elapsed += delay;
      wall += delay;
      resolve();
    },
  });
  const manager = new Manager();
  manager.process = dead ? null : { killed: false };
  manager._stopRequested = stop;
  manager.checkHealth = async () => {
    polls++;
    if (polls === 1) wall += jump;
    return polls >= healthyAfter;
  };
  return {
    manager,
    run: (timeout = 30000) =>
      manager.waitForReady(() => ({ stderr: "", exitCode: 1 }), timeout),
    state: () => ({ elapsed, polls, logged }),
  };
}

test("startup survives an 11-hour forward wall-clock correction", async () => {
  const scenario = startup({ jump: 11 * 60 * 60 * 1000 });
  await scenario.run();
  assert.equal(scenario.manager.ready, true);
  assert.equal(scenario.state().polls, 3);
  assert.equal(scenario.state().logged.startupTimeMs, 200);
});

test("startup duration ignores a backward wall-clock correction", async () => {
  const scenario = startup({ jump: -11 * 60 * 60 * 1000 });
  await scenario.run();
  assert.equal(scenario.state().logged.startupTimeMs, 200);
});

test("a genuinely unready server still times out after 30 elapsed seconds", async () => {
  const scenario = startup({ healthyAfter: Infinity });
  await assert.rejects(scenario.run(), /failed to start within 30000ms/);
  assert.equal(scenario.state().elapsed, 30000);
  assert.equal(scenario.manager.ready, undefined);
});

test("a backward clock correction does not extend the real startup deadline", async () => {
  const scenario = startup({ jump: -60000, healthyAfter: Infinity });
  await assert.rejects(scenario.run(), /failed to start within 30000ms/);
  assert.equal(scenario.state().elapsed, 30000);
});

test("startup still respects a requested stop", async () => {
  const scenario = startup({ stop: true });
  await assert.rejects(scenario.run(), { isStopped: true });
});

test("startup still detects an exited process", async () => {
  const scenario = startup({ dead: true });
  await assert.rejects(scenario.run(), /process died during startup: exit code: 1/);
});
