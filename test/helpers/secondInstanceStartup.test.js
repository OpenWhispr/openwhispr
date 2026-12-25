const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const autoStartPolicy = require("../../src/helpers/autoStartPolicy");
const {
  parseLinuxControlArgv,
  dispatchLinuxControlAction,
} = require("../../src/helpers/linuxCliControl");
const { readSource } = require("./harness/sourceText");

async function dispatchSecondInstance(
  args,
  { platform = "win32", controlPanelWindow = null, mainWindow = {} } = {}
) {
  const source = readSource("main.js");
  const start = source.indexOf('  app.on("second-instance"');
  const endMarker = "\n  });";
  const endIndex = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && endIndex > start, 'Could not locate app.on("second-instance") in main.js');
  const end = endIndex + endMarker.length;

  const calls = [];
  let handler;
  vm.runInNewContext(source.slice(start, end), {
    process: { platform },
    app: {
      whenReady: async () => {},
      on(event, callback) {
        assert.equal(event, "second-instance");
        handler = callback;
      },
    },
    startupFailed: false,
    OAUTH_PROTOCOL: "openwhispr",
    parseLinuxControlArgv,
    dispatchLinuxControlAction,
    autoStart: {
      wasSecondInstanceLaunchedHidden: (commandLine) =>
        autoStartPolicy.wasSecondInstanceHidden({ platform, argv: commandLine }),
    },
    windowManager: {
      controlPanelWindow,
      mainWindow,
      showControlPanel: () => calls.push("show"),
      loadControlPanel: () => calls.push("reload"),
      createControlPanelWindow: () => calls.push("open"),
      enforceMainWindowOnTop: () => calls.push("restore"),
      createMainWindow: () => calls.push("create-main"),
      sendToggleDictation: () => calls.push("toggle-dictation"),
    },
    isLiveWindow: (window) => Boolean(window),
    handleAffiliateDeepLink: (url) => {
      calls.push(url);
      return true;
    },
  });
  assert.equal(typeof handler, "function", "Expected second-instance listener to be registered");
  const executable = platform === "win32" ? "OpenWhispr.exe" : "open-whispr";
  await handler({}, [executable, ...args]);
  return calls;
}

for (const platform of ["win32", "linux"]) {
  test(`a second login launch keeps the existing OpenWhispr session hidden (${platform})`, async () => {
    assert.deepEqual(await dispatchSecondInstance(["--hidden"], { platform }), []);
  });

  test(`a second login launch leaves a live control panel untouched (${platform})`, async () => {
    const liveControlPanel = { webContents: { isCrashed: () => false } };
    assert.deepEqual(
      await dispatchSecondInstance(["--hidden"], {
        platform,
        controlPanelWindow: liveControlPanel,
      }),
      []
    );
  });

  test(`a second interactive launch opens the control panel (${platform})`, async () => {
    assert.deepEqual(await dispatchSecondInstance([], { platform }), ["open", "restore"]);
  });

  test(`a deep link still reaches the existing session with the hidden flag present (${platform})`, async () => {
    const url = "openwhispr://test";
    assert.deepEqual(await dispatchSecondInstance(["--hidden", url], { platform }), [
      "open",
      "restore",
      url,
    ]);
  });

  test(`non-protocol args alongside --hidden stay hidden (${platform})`, async () => {
    assert.deepEqual(
      await dispatchSecondInstance(["--hidden", "https://example.com"], { platform }),
      []
    );
  });
}

test("an uppercase protocol deep link still reaches the existing session with --hidden", async () => {
  const url = "OPENWHISPR://test";
  assert.deepEqual(await dispatchSecondInstance(["--hidden", url], { platform: "win32" }), [
    "open",
    "restore",
    url,
  ]);
});

test("a Linux login launch with wrapper flags stays hidden", async () => {
  assert.deepEqual(
    await dispatchSecondInstance(["--no-sandbox", "--hidden"], { platform: "linux" }),
    []
  );
});

test("an explicit Linux control action still runs when --hidden is present", async () => {
  assert.deepEqual(
    await dispatchSecondInstance(["--hidden", "--toggle-dictation"], { platform: "linux" }),
    ["toggle-dictation"]
  );
});

test("a macOS second launch ignores --hidden and opens the control panel", async () => {
  assert.deepEqual(await dispatchSecondInstance(["--hidden"], { platform: "darwin" }), [
    "open",
    "restore",
  ]);
});
