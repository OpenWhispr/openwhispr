const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const autoStartPolicy = require("../../src/helpers/autoStartPolicy");
const { readSource } = require("./harness/sourceText");

async function dispatchSecondInstance(args) {
  const source = readSource("main.js");
  const start = source.indexOf('  app.on("second-instance"');
  const end = source.indexOf("\n  });", start) + "\n  });".length;
  assert.ok(start >= 0 && end > start);

  const calls = [];
  let handler;
  vm.runInNewContext(source.slice(start, end), {
    process: { platform: "win32" },
    app: {
      whenReady: async () => {},
      on(event, callback) {
        assert.equal(event, "second-instance");
        handler = callback;
      },
    },
    startupFailed: false,
    OAUTH_PROTOCOL: "openwhispr",
    wasLaunchedHidden: autoStartPolicy.wasLaunchedHidden,
    windowManager: {
      controlPanelWindow: null,
      mainWindow: {},
      createControlPanelWindow: () => calls.push("open"),
      enforceMainWindowOnTop: () => calls.push("restore"),
    },
    isLiveWindow: (window) => Boolean(window),
    handleAffiliateDeepLink: (url) => {
      calls.push(url);
      return true;
    },
  });
  await handler({}, ["OpenWhispr.exe", ...args]);
  return calls;
}

test("a second login launch keeps the existing OpenWhispr session hidden", async () => {
  assert.deepEqual(await dispatchSecondInstance(["--hidden"]), []);
});

test("a second interactive launch opens the control panel", async () => {
  assert.deepEqual(await dispatchSecondInstance([]), ["open", "restore"]);
});

test("a deep link still reaches the existing session with the hidden flag present", async () => {
  const url = "openwhispr://test";
  assert.deepEqual(await dispatchSecondInstance(["--hidden", url]), ["open", "restore", url]);
});
