const test = require("node:test");
const assert = require("node:assert/strict");

const { killProcess } = require("../../src/utils/process");

function makeChild() {
  const child = { exitCode: null, killCalls: [] };
  child.kill = (...args) => {
    child.killCalls.push(args);
    return true;
  };
  return child;
}

test("sends the requested signal", () => {
  const child = makeChild();
  killProcess(child, "SIGKILL");
  assert.deepEqual(child.killCalls, [["SIGKILL"]]);
});

test("leaves an already-exited process alone", () => {
  const child = makeChild();
  child.exitCode = 0;
  killProcess(child, "SIGKILL");
  assert.deepEqual(child.killCalls, []);
});
