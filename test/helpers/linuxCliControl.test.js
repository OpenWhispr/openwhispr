const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseLinuxControlArgv,
  dispatchLinuxControlAction,
  resolveLinuxCompositorBindCommand,
} = require("../../src/helpers/linuxCliControl");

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
  };

  for (const flag of [
    "--toggle-dictation",
    "--start-dictation",
    "--stop-dictation",
    "--cancel-dictation",
    "--toggle-voice-agent",
    "--toggle-translation",
    "--toggle-meeting",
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
