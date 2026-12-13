const test = require("node:test");
const assert = require("node:assert/strict");

const calls = {
  get: [],
  set: [],
  nextReadQueue: [],
  defaultRead: { openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] },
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

function withPlatformAndExecPath(platform, execPath, fn) {
  const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");
  const execPathDesc = Object.getOwnPropertyDescriptor(process, "execPath");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", platformDesc);
    Object.defineProperty(process, "execPath", execPathDesc);
  }
}

test.beforeEach(() => {
  calls.get = [];
  calls.set = [];
  calls.nextReadQueue = [];
  calls.defaultRead = { openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] };
});

test("#3763: Windows reads and writes pass quoted Program Files execPath", () => {
  const exe = "C:\\Program Files\\OpenWhispr\\OpenWhispr.exe";
  withPlatformAndExecPath("win32", exe, () => {
    assert.deepEqual(autoStart.getAutoStartState(), { enabled: false, requiresApproval: false });
    assert.deepEqual(calls.get, [{ path: `"${exe}"`, args: ["--hidden"] }]);

    autoStart.setAutoStartEnabled(true);
    assert.deepEqual(calls.set, [{ openAtLogin: true, path: `"${exe}"`, args: ["--hidden"] }]);
  });
});

test("#3763: disabling on Windows removes both the canonical entry and legacy user Run names", () => {
  const exe = "C:\\Program Files\\OpenWhispr\\OpenWhispr.exe";
  calls.defaultRead = {
    openAtLogin: false,
    executableWillLaunchAtLogin: true,
    launchItems: [
      { name: "OpenWhispr", scope: "user", enabled: true, args: [] },
      { name: "MachineWide", scope: "machine", enabled: true, args: [] },
    ],
  };

  withPlatformAndExecPath("win32", exe, () => {
    autoStart.setAutoStartEnabled(false);
    assert.deepEqual(calls.set, [
      { openAtLogin: false, path: `"${exe}"`, args: ["--hidden"] },
      { openAtLogin: false, path: `"${exe}"`, args: ["--hidden"], name: "OpenWhispr" },
    ]);
  });
});

test("#3763: syncAutoStartEntry migrates a legacy user entry and removes stale duplicate names", () => {
  const exe = "C:\\Program Files\\OpenWhispr\\OpenWhispr.exe";
  calls.nextReadQueue = [
    {
      openAtLogin: false,
      executableWillLaunchAtLogin: true,
      launchItems: [{ name: "OpenWhisprLegacy", scope: "user", enabled: true, args: [] }],
    },
    {
      openAtLogin: true,
      executableWillLaunchAtLogin: true,
      launchItems: [
        { name: "com.gizmolabs.openwhispr", scope: "user", enabled: true, args: ["--hidden"] },
        { name: "OpenWhisprLegacy", scope: "user", enabled: true, args: [] },
      ],
    },
  ];

  withPlatformAndExecPath("win32", exe, () => {
    assert.equal(autoStart.syncAutoStartEntry(), true);
    assert.deepEqual(calls.set, [
      { openAtLogin: true, path: `"${exe}"`, args: ["--hidden"] },
      { openAtLogin: false, path: `"${exe}"`, args: ["--hidden"], name: "OpenWhisprLegacy" },
    ]);
  });
});
