const test = require("node:test");
const assert = require("node:assert/strict");

const { killProcess } = require("../../src/utils/process");

// No pid on purpose: a real pid on the win32 path would run taskkill against it.
function makeChild() {
  const child = { exitCode: null, killCalls: [] };
  child.kill = (...args) => {
    child.killCalls.push(args);
    return true;
  };
  return child;
}

test("signals with the injected platform instead of the host platform", () => {
  const child = makeChild();
  killProcess(child, "SIGKILL", "linux");
  assert.deepEqual(child.killCalls, [["SIGKILL"]]);
});

test("falls back to kill() on Windows when SIGKILL has no pid for taskkill", () => {
  const child = makeChild();
  killProcess(child, "SIGKILL", "win32");
  assert.deepEqual(child.killCalls, [[]]);
});

test("uses kill() without a signal for SIGTERM on Windows", () => {
  const child = makeChild();
  killProcess(child, "SIGTERM", "win32");
  assert.deepEqual(child.killCalls, [[]]);
});

test("leaves an already-exited process alone", () => {
  const child = makeChild();
  child.exitCode = 0;
  killProcess(child, "SIGKILL", "linux");
  assert.deepEqual(child.killCalls, []);
});
