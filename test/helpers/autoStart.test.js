const test = require("node:test");
const assert = require("node:assert/strict");

const calls = {
  get: [],
  set: [],
  nextReadQueue: [],
  defaultRead: { openAtLogin: false },
};

require.cache[require.resolve("electron")] = {
  exports: {
    app: {
      getLoginItemSettings(options) {
        calls.get.push(options);
        if (calls.nextReadQueue.length > 0) return calls.nextReadQueue.shift();
        return calls.defaultRead;
      },
      setLoginItemSettings(options) {
        calls.set.push(options);
      },
    },
  },
};

const autoStart = require("../../src/helpers/autoStart.js");

test("macOS login settings expose approval and use the app login item", () => {
  calls.nextReadQueue.push({ openAtLogin: false, status: "requires-approval" });
  assert.deepEqual(autoStart.getAutoStartState(), { enabled: false, requiresApproval: true });
  autoStart.setAutoStartEnabled(true);
  autoStart.setAutoStartEnabled(false);
  assert.deepEqual(calls.set, [{ openAtLogin: true }, { openAtLogin: false }]);
});

test("only login launches should start hidden", () => {
  calls.nextReadQueue.push({ wasOpenedAtLogin: true }, { wasOpenedAtLogin: false });
  assert.equal(autoStart.wasLaunchedAtLoginHidden(), true);
  assert.equal(autoStart.wasLaunchedAtLoginHidden(), false);
});
