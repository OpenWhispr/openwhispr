const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  parseLinuxControlArgv,
  dispatchLinuxControlAction,
  resolveLinuxCompositorBindCommand,
} = require("../../src/helpers/linuxCliControl");
const { buildLinuxWrapperScript } = require("../../scripts/lib/linux-launcher");
const CliBridge = require("../../src/helpers/cliBridge");

test("parseLinuxControlArgv and dispatchLinuxControlAction cover all control flags without touching window focus", () => {
  assert.deepEqual(parseLinuxControlArgv(["--toggle-dictation"]), {
    flag: "--toggle-dictation",
    action: "toggle-dictation",
    dbusMethod: "Toggle",
  });
  assert.deepEqual(parseLinuxControlArgv(["--toggle"]), {
    flag: "--toggle",
    action: "toggle-dictation",
    dbusMethod: "Toggle",
  });
  assert.deepEqual(parseLinuxControlArgv(["--start-dictation"]), {
    flag: "--start-dictation",
    action: "start-dictation",
    dbusMethod: "StartDictation",
  });
  assert.deepEqual(parseLinuxControlArgv(["--stop-dictation"]), {
    flag: "--stop-dictation",
    action: "stop-dictation",
    dbusMethod: "StopDictation",
  });
  assert.deepEqual(parseLinuxControlArgv(["--cancel-dictation"]), {
    flag: "--cancel-dictation",
    action: "cancel-dictation",
    dbusMethod: "CancelDictation",
  });
  assert.equal(parseLinuxControlArgv(["openwhispr://callback"]), null);

  const actions = [];
  const fakeWm = {
    showControlPanel() {
      actions.push("FOCUS_STOLEN");
    },
    sendToggleDictation: () => actions.push("toggle-dictation"),
    startDictationExternal: () => actions.push("start-dictation"),
    stopDictationExternal: () => actions.push("stop-dictation"),
    cancelDictationExternal: () => actions.push("cancel-dictation"),
    sendToggleVoiceAgent: () => actions.push("toggle-voice-agent"),
    sendToggleTranslation: () => actions.push("toggle-translation"),
    startManualMeeting: (opts) => {
      actions.push(`meeting:${opts.activate}:${opts.startSource}`);
      return Promise.resolve();
    },
    toggleManualMeeting: (opts) => {
      actions.push(`toggle-recording:${opts.activate}:${opts.startSource}`);
      return Promise.resolve();
    },
    stopManualMeeting: () => {
      actions.push("stop-meeting");
      return true;
    },
  };

  for (const flag of [
    "--toggle-dictation",
    "--start-dictation",
    "--stop-dictation",
    "--cancel-dictation",
    "--toggle-voice-agent",
    "--toggle-translation",
    "--toggle-meeting",
    "--toggle-meeting-recording",
    "--start-meeting",
    "--stop-meeting",
  ]) {
    const parsed = parseLinuxControlArgv([flag]);
    assert.equal(dispatchLinuxControlAction(parsed.action, fakeWm), true);
  }

  assert.deepEqual(actions, [
    "toggle-dictation",
    "start-dictation",
    "stop-dictation",
    "cancel-dictation",
    "toggle-voice-agent",
    "toggle-translation",
    "meeting:false:hotkey",
    "toggle-recording:false:hotkey",
    "meeting:false:hotkey",
    "stop-meeting",
  ]);
  assert.equal(actions.includes("FOCUS_STOLEN"), false);

  const prevAppImage = process.env.APPIMAGE;
  try {
    process.env.APPIMAGE = "/home/user/Apps/OpenWhispr 1.13.0.AppImage";
    assert.equal(
      resolveLinuxCompositorBindCommand("--toggle-dictation"),
      "'/home/user/Apps/OpenWhispr 1.13.0.AppImage' --toggle-dictation"
    );
  } finally {
    if (prevAppImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = prevAppImage;
  }
});

test("linux-launcher.js bash wrapper intercepts control flags via dbus-send without spawning Electron", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-launcher-fastpath-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const dbusLog = path.join(dir, "dbus.log");
  const electronLog = path.join(dir, "electron.log");

  const fakeDbusSend = path.join(binDir, "dbus-send");
  fs.writeFileSync(
    fakeDbusSend,
    `#!/usr/bin/env bash\nif [ "$FAIL_DBUS" = "1" ]; then exit 1; fi\necho "$@" >> "${dbusLog}"\nexit 0\n`,
    { mode: 0o755 }
  );

  const launcherPath = path.join(dir, "open-whispr");
  fs.writeFileSync(launcherPath, buildLinuxWrapperScript("open-whispr"), { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, "open-whispr-app"),
    `#!/usr/bin/env bash\necho "$@" >> "${electronLog}"\nexit 0\n`,
    { mode: 0o755 }
  );

  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` };

  const ok = spawnSync("/bin/bash", [launcherPath, "--toggle-dictation"], {
    env,
    encoding: "utf8",
  });
  assert.equal(ok.status, 0);
  assert.equal(fs.existsSync(electronLog), false, "Electron binary must not spawn on fast-path");
  assert.match(fs.readFileSync(dbusLog, "utf8"), /com\.openwhispr\.App\.Toggle\b/);

  // AppImage AppRun and NixOS wrappers prepend --no-sandbox before user flags.
  fs.unlinkSync(dbusLog);
  const appImageFastPath = spawnSync(
    "/bin/bash",
    [launcherPath, "--no-sandbox", "--start-dictation"],
    {
      env,
      encoding: "utf8",
    }
  );
  assert.equal(appImageFastPath.status, 0);
  assert.equal(fs.existsSync(electronLog), false);
  assert.match(fs.readFileSync(dbusLog, "utf8"), /com\.openwhispr\.App\.StartDictation\b/);

  // Distros without dbus-send or gdbus (e.g. minimal Fedora/NixOS) fall back to busctl.
  const busctlDir = path.join(dir, "busctl-only");
  fs.mkdirSync(busctlDir);
  const busctlLog = path.join(dir, "busctl.log");
  fs.writeFileSync(
    path.join(busctlDir, "busctl"),
    `#!/bin/sh\necho "$@" >> "${busctlLog}"\nexit 0\n`,
    { mode: 0o755 }
  );
  const busctlRes = spawnSync("/bin/bash", [launcherPath, "--cancel-dictation"], {
    env: { ...process.env, PATH: `${busctlDir}:/nonexistent` },
    encoding: "utf8",
  });
  assert.equal(busctlRes.status, 0);
  assert.match(fs.readFileSync(busctlLog, "utf8"), /com\.openwhispr\.App CancelDictation\b/);

  const notRunning = spawnSync("/bin/bash", [launcherPath, "--stop-dictation"], {
    env: { ...env, FAIL_DBUS: "1", PATH: `${binDir}:/nonexistent` },
    encoding: "utf8",
  });
  assert.equal(notRunning.status, 1);
  assert.match(notRunning.stderr, /OpenWhispr is not running/);
  assert.equal(fs.existsSync(electronLog), false);
});

test("CliBridge exposes local /v1/dictation/* and mode toggle routes", async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "ow-clibridge-dictation-"));
  const prevHome = process.env.HOME;
  process.env.HOME = tempHome;

  let state = "idle";
  const calls = [];
  const fakeWindowManager = {
    getDictationLifecycleState: () => state,
    sendToggleDictation: () => {
      state = state === "recording" ? "idle" : "recording";
      calls.push("toggle");
    },
    startDictationExternal: () => {
      state = "recording";
      calls.push("start");
    },
    stopDictationExternal: () => {
      state = "idle";
      calls.push("stop");
    },
    cancelDictationExternal: () => {
      state = "idle";
      calls.push("cancel");
    },
    sendToggleVoiceAgent: () => calls.push("voice-agent"),
    sendToggleTranslation: () => calls.push("translation"),
    startManualMeeting: async () => {
      calls.push("meeting");
    },
    stopManualMeeting: () => {
      calls.push("stop-meeting");
      return true;
    },
  };

  const bridge = new CliBridge({
    databaseManager: {},
    windowManager: fakeWindowManager,
  });
  bridge.bridgeFilePath = path.join(tempHome, "cli-bridge.json");
  await bridge.start();
  t.after(async () => {
    await bridge.stop();
    process.env.HOME = prevHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  const request = async (method, routePath) => {
    const res = await fetch(`http://127.0.0.1:${bridge.port}${routePath}`, {
      method,
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  assert.deepEqual(await request("GET", "/v1/dictation/status"), {
    data: { state: "idle", recording: false },
  });
  assert.deepEqual(await request("POST", "/v1/dictation/toggle"), {
    data: { action: "toggle", state: "recording" },
  });
  assert.deepEqual(await request("GET", "/v1/dictation/status"), {
    data: { state: "recording", recording: true },
  });
  assert.deepEqual(await request("POST", "/v1/dictation/stop"), {
    data: { action: "stop", state: "idle" },
  });
  assert.deepEqual(await request("POST", "/v1/dictation/start"), {
    data: { action: "start", state: "recording" },
  });
  assert.deepEqual(await request("POST", "/v1/dictation/cancel"), {
    data: { action: "cancel", state: "idle" },
  });
  assert.deepEqual(await request("POST", "/v1/voice-agent/toggle"), {
    data: { action: "toggle", target: "voice-agent" },
  });
  assert.deepEqual(await request("POST", "/v1/translation/toggle"), {
    data: { action: "toggle", target: "translation" },
  });
  assert.deepEqual(await request("POST", "/v1/meeting/toggle"), {
    data: { action: "toggle", target: "meeting" },
  });
  assert.deepEqual(await request("POST", "/v1/meeting/stop"), {
    data: { action: "stop", target: "meeting", stopped: true },
  });
  assert.deepEqual(calls, [
    "toggle",
    "stop",
    "start",
    "cancel",
    "voice-agent",
    "translation",
    "meeting",
    "stop-meeting",
  ]);
});
