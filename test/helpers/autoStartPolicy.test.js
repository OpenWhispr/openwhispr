const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolveAutoStartState,
  getRelaunchOptions,
} = require("../../src/helpers/autoStartPolicy.js");

test("an item awaiting approval reads as off, with the reason surfaced", () => {
  const state = resolveAutoStartState({ openAtLogin: false, status: "requires-approval" });
  assert.deepEqual(state, { enabled: false, requiresApproval: true });
});

test("macOS reports an approved item without prompting for approval", () => {
  const state = resolveAutoStartState({ openAtLogin: true, status: "enabled" });
  assert.deepEqual(state, { enabled: true, requiresApproval: false });
});

test("a disabled macOS item is neither enabled nor awaiting approval", () => {
  const state = resolveAutoStartState({ openAtLogin: false, status: "not-registered" });
  assert.deepEqual(state, { enabled: false, requiresApproval: false });
});

test("a relaunch drops the hidden-launch flag and keeps every other arg", () => {
  assert.deepEqual(
    getRelaunchOptions({
      argv: ["LocalWhispr", "--hidden", "--log-level=debug"],
      protocol: "localwhispr",
    }),
    { args: ["--log-level=debug"] }
  );
});

test("a relaunch drops the deep link that cold-started the app", () => {
  assert.deepEqual(
    getRelaunchOptions({
      argv: [
        "LocalWhispr",
        "localwhispr://auth/callback?bearer_token=stale",
        "--proxy-server=http://proxy:8080",
      ],
      protocol: "localwhispr",
    }),
    { args: ["--proxy-server=http://proxy:8080"] }
  );
});
