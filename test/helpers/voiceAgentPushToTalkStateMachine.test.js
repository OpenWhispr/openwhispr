const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const originalLoad = Module._load;
Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { on: () => undefined },
      screen: { on: () => undefined, getPrimaryDisplay: () => ({}) },
      BrowserWindow: class {},
      Menu: {},
      shell: {},
      dialog: {},
    };
  }
  if (request === "./debugLogger") {
    return { warn: () => undefined, debug: () => undefined, log: () => undefined };
  }
  if (request === "./hotkeyManager") {
    const FakeHotkeyManager = class {};
    FakeHotkeyManager.isGlobeLikeHotkey = (key) => key === "GLOBE" || key === "Fn";
    return FakeHotkeyManager;
  }
  if (request === "./dragManager") return class {};
  if (request === "./menuManager") return {};
  if (request === "./devServerManager") {
    return {
      DEV_SERVER_PORT: 5173,
      DEV_SERVER_URL: "http://localhost:5173",
      getAppFilePath: () => ({ path: "/app/index.html", query: {} }),
      waitForDevServer: async () => undefined,
    };
  }
  if (request === "./dockManager") return {};
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  if (request === "./windowConfig") {
    return {
      MAIN_WINDOW_CONFIG: {},
      CONTROL_PANEL_CONFIG: {},
      NOTIFICATION_WINDOW_CONFIG: {},
      WINDOW_SIZES: { BASE: { width: 96, height: 96 } },
      ONBOARDING_WINDOW_SIZES: { COMPACT: {}, EXPANDED: {} },
      WindowPositionUtil: {
        setupAlwaysOnTop: () => undefined,
        clampToWorkArea: (b) => b,
        getMainWindowPosition: () => ({ x: 0, y: 0 }),
        getNotificationPosition: () => ({ x: 0, y: 0 }),
      },
      fitAssistantWindowToWorkArea: (s) => s,
      fitAssistantContentWindowToWorkArea: (h) => ({ width: 466, height: h }),
      fitDictationErrorWindowToWorkArea: (s) => s,
      fitDictationErrorContentWindowToWorkArea: (h) => ({ width: 466, height: h }),
      resolveHorizontalWindowDirection: () => "right",
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require("../../src/helpers/windowManager");
const { createMacNativePushController } = require("../../src/helpers/macNativePushController");
Module._load = originalLoad;

function makeHarness({ onboarding = false } = {}) {
  const mainSent = [];
  const agentCalls = [];
  const hides = [];
  const manager = new WindowManager();
  manager.hotkeyManager = {
    isInListeningMode: () => false,
    getSlotHotkeys: () => [],
    getSlotHotkey: () => null,
    logHotkeyEvent: () => {},
  };
  manager.setOnboardingActive(onboarding);
  if (onboarding) manager._onboardingDemoKind = "assistant";
  manager.mainWindow = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => mainSent.push({ channel, payload }) },
  };
  manager.showDictationPanel = () => undefined;
  manager.hideDictationPanel = () => hides.push(true);
  manager.isDictationProcessing = () => false;
  manager.agentWindow = {
    busy: false,
    recording: false,
    isRecording() {
      return this.recording;
    },
    isVoiceBusy() {
      return this.busy || this.recording;
    },
    preparePushToTalk() {
      if (this.busy || this.recording) return false;
      agentCalls.push("prepare");
      return true;
    },
    startPushToTalk() {
      agentCalls.push("start");
      return true;
    },
    stopPushToTalk() {
      agentCalls.push("stop");
      return true;
    },
    cancelPushToTalkPreparation() {
      agentCalls.push("cancel-preparation");
    },
    cancelPushToTalk() {
      agentCalls.push("cancel");
    },
    handleHotkey() {
      agentCalls.push("toggle");
    },
    dismiss() {},
    prewarm() {},
  };
  return {
    manager,
    mainSent,
    agentCalls,
    hides,
    mainChannels: () => mainSent.map((e) => e.channel),
  };
}

test("Windows/Linux voiceAgent push-to-talk prepares, starts after MIN_HOLD_DURATION_MS, and stops on release", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls, mainChannels } = makeHarness();
  manager.startWindowsPushToTalk("Control+Alt+V", "voiceAgent");
  assert.deepEqual(agentCalls, ["prepare"]);
  assert.deepEqual(mainChannels(), []);

  t.mock.timers.tick(150);
  assert.deepEqual(agentCalls, ["prepare", "start"]);

  manager.handleWindowsPushKeyUp("Control+Alt+V", { slotName: "voiceAgent" });
  assert.deepEqual(agentCalls, ["prepare", "start", "stop"]);
  assert.equal(manager.winPushState, null);
});

test("short-tap release before MIN_HOLD_DURATION_MS cancels voiceAgent preparation cleanly", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls } = makeHarness();
  manager.startWindowsPushToTalk("Control+Alt+V", "voiceAgent");
  t.mock.timers.tick(80);
  manager.handleWindowsPushKeyUp("Control+Alt+V", { slotName: "voiceAgent" });

  assert.deepEqual(agentCalls, ["prepare", "cancel-preparation"]);
  t.mock.timers.tick(200);
  assert.deepEqual(agentCalls, ["prepare", "cancel-preparation"]);
});

test("cross-slot mutual exclusion: pressing dictation while holding voiceAgent (and vice versa) is ignored", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls, mainChannels } = makeHarness();
  manager.startWindowsPushToTalk("Alt+V", "voiceAgent");
  t.mock.timers.tick(150);
  assert.deepEqual(agentCalls, ["prepare", "start"]);

  // Pressing dictation mid-hold is ignored, and releasing dictation does not stop voiceAgent
  manager.startWindowsPushToTalk("Control+Super", "dictation");
  manager.handleWindowsPushKeyUp("Control+Super", { slotName: "dictation" });
  assert.deepEqual(mainChannels(), []);
  assert.deepEqual(agentCalls, ["prepare", "start"]);

  // Releasing voiceAgent stops it cleanly
  manager.handleWindowsPushKeyUp("Alt+V", { slotName: "voiceAgent" });
  assert.deepEqual(agentCalls, ["prepare", "start", "stop"]);

  // Reverse direction: holding dictation ignores voiceAgent press and release
  manager.startWindowsPushToTalk("Control+Super", "dictation");
  t.mock.timers.tick(150);
  manager.startWindowsPushToTalk("Alt+V", "voiceAgent");
  manager.handleWindowsPushKeyUp("Alt+V", { slotName: "voiceAgent" });
  assert.deepEqual(agentCalls, ["prepare", "start", "stop"]);
  assert.deepEqual(mainChannels(), ["prepare-dictation", "start-dictation"]);

  manager.handleWindowsPushKeyUp("Control+Super", { slotName: "dictation" });
  assert.deepEqual(mainChannels(), ["prepare-dictation", "start-dictation", "stop-dictation"]);
});

test("voiceAgent max hold safety timeout stops recording cleanly", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls } = makeHarness();
  manager.startWindowsPushToTalk("Alt+V", "voiceAgent");
  t.mock.timers.tick(150);
  t.mock.timers.tick(300_000);

  assert.deepEqual(agentCalls, ["prepare", "start", "stop"]);
  assert.equal(manager.winPushState, null);
});

test("macOS compound push-to-talk supports voiceAgent start, stop, short-tap cancel, and timeout", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls } = makeHarness();
  // Short tap
  manager.startMacCompoundPushToTalk("Control+V", "voiceAgent");
  t.mock.timers.tick(50);
  manager.handleMacPushModifierUp("control");
  assert.deepEqual(agentCalls, ["prepare", "cancel-preparation"]);

  // Full hold + modifier release
  manager.startMacCompoundPushToTalk("Control+V", "voiceAgent");
  t.mock.timers.tick(150);
  manager.handleMacPushModifierUp("shift"); // unrelated modifier ignored
  assert.deepEqual(agentCalls, ["prepare", "cancel-preparation", "prepare", "start"]);
  manager.handleMacPushModifierUp("control");
  assert.deepEqual(agentCalls, ["prepare", "cancel-preparation", "prepare", "start", "stop"]);

  // Timeout
  manager.startMacCompoundPushToTalk("Control+V", "voiceAgent");
  t.mock.timers.tick(150);
  t.mock.timers.tick(300_000);
  assert.deepEqual(agentCalls.slice(-3), ["prepare", "start", "stop"]);
});

test("macOS native push controller handles Globe, RightOption, MouseButton4, cooldown, interrupt, and reset", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls, mainChannels } = makeHarness();
  manager._cachedActivationMode = "push";
  manager._cachedVoiceAgentActivationMode = "push";
  let fakeNow = 1000;
  const controller = createMacNativePushController({
    windowManager: manager,
    now: () => fakeNow,
  });
  manager.macNativePush = controller;

  // Press ignored while voiceAgent is busy -> release must be a no-op
  manager.agentWindow.busy = true;
  assert.equal(
    controller.handleDown({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    false
  );
  assert.equal(
    controller.handleUp({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    false
  );
  assert.deepEqual(agentCalls, []);
  manager.agentWindow.busy = false;

  // Normal voiceAgent hold on RightOption
  assert.equal(
    controller.handleDown({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    true
  );
  t.mock.timers.tick(150);
  assert.deepEqual(agentCalls, ["prepare", "start"]);

  // Cross-slot press on MouseButton4 for dictation is ignored while voiceAgent is held
  assert.equal(
    controller.handleDown({ source: "mouseButton", key: "MouseButton4", slotName: "dictation" }),
    false
  );
  assert.equal(
    controller.handleUp({ source: "mouseButton", key: "MouseButton4", slotName: "dictation" }),
    false
  );
  assert.deepEqual(mainChannels(), []);

  // Release stops voiceAgent and starts cooldown
  fakeNow += 500;
  assert.equal(
    controller.handleUp({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    true
  );
  assert.deepEqual(agentCalls, ["prepare", "start", "stop"]);

  // Within 300ms cooldown, re-press is ignored
  fakeNow += 100;
  assert.equal(
    controller.handleDown({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    false
  );

  // After cooldown, Globe voiceAgent hold + Fn+key interruption cancels recording
  fakeNow += 300;
  assert.equal(
    controller.handleDown({ source: "globe", key: "GLOBE", slotName: "voiceAgent" }),
    true
  );
  t.mock.timers.tick(150);
  assert.equal(controller.handleInterrupted("globe"), true);
  assert.deepEqual(agentCalls.slice(-3), ["prepare", "start", "cancel"]);

  // Reset mid-hold cleanly stops active voiceAgent hold
  fakeNow += 400;
  assert.equal(
    controller.handleDown({ source: "mouseButton", key: "MouseButton5", slotName: "voiceAgent" }),
    true
  );
  t.mock.timers.tick(150);
  manager.resetPushState("voiceAgent");
  assert.deepEqual(agentCalls.slice(-3), ["prepare", "start", "stop"]);
  assert.equal(controller.getState(), null);
});

test("onboarding assistant demo routes explicit prepare/start/stop/cancel IPC to mainWindow", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, mainChannels, hides } = makeHarness({ onboarding: true });
  manager.startWindowsPushToTalk("Control+Alt+V", "voiceAgent");
  t.mock.timers.tick(50);
  manager.handleWindowsPushKeyUp("Control+Alt+V", { slotName: "voiceAgent" });
  assert.deepEqual(mainChannels(), ["prepare-voice-agent", "cancel-voice-agent-preparation"]);
  assert.deepEqual(hides, [true]);

  manager.startWindowsPushToTalk("Control+Alt+V", "voiceAgent");
  t.mock.timers.tick(150);
  manager.handleWindowsPushKeyUp("Control+Alt+V", { slotName: "voiceAgent" });
  assert.deepEqual(mainChannels().slice(-3), [
    "prepare-voice-agent",
    "start-voice-agent",
    "stop-voice-agent",
  ]);
});

test("rejected start clears push session across all controllers and avoids spurious stop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls } = makeHarness();
  manager._cachedVoiceAgentActivationMode = "push";
  manager.agentWindow.startPushToTalk = () => {
    agentCalls.push("start-failed");
    return false;
  };

  // Windows/Linux native push
  manager.startWindowsPushToTalk("Control+Alt+V", "voiceAgent");
  t.mock.timers.tick(150);
  assert.equal(manager.winPushState, null, "winPushState cleared when start returns false");
  manager.handleWindowsPushKeyUp("Control+Alt+V", { slotName: "voiceAgent" });
  assert.deepEqual(agentCalls, ["prepare", "start-failed", "cancel-preparation"]);

  // macOS compound push
  agentCalls.length = 0;
  manager.startMacCompoundPushToTalk("Control+Shift+V", "voiceAgent");
  t.mock.timers.tick(150);
  assert.equal(manager.macCompoundPushState, null, "macCompoundPushState cleared on start failure");
  manager.handleMacPushModifierUp("control");
  assert.deepEqual(agentCalls, ["prepare", "start-failed", "cancel-preparation"]);

  // macOS native push controller
  agentCalls.length = 0;
  const controller = createMacNativePushController({ windowManager: manager, now: () => 5000 });
  assert.equal(
    controller.handleDown({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    true
  );
  t.mock.timers.tick(150);
  assert.equal(controller.getState(), null, "macNativePush cleared on start failure");
  assert.equal(
    controller.handleUp({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    false
  );
  assert.deepEqual(agentCalls, ["prepare", "start-failed", "cancel-preparation"]);
});

test("cross-slot mutual exclusion blocks macOS compound & Tap during macNativePush, scopes force-stop, and cancels on onboarding transitions", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls, mainChannels } = makeHarness();
  manager._cachedActivationMode = "tap";
  manager._cachedVoiceAgentActivationMode = "push";
  const controller = createMacNativePushController({ windowManager: manager, now: () => 10_000 });
  manager.macNativePush = controller;

  // Hold RightOption for Voice Assistant -> blocks Tap Dictation and macOS compound Dictation
  assert.equal(
    controller.handleDown({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" }),
    true
  );
  assert.equal(
    controller.handleDown({ source: "globe", key: "GLOBE", slotName: "dictation" }),
    false,
    "Tap dictation must not fire while Voice Assistant push is held"
  );
  manager.startMacCompoundPushToTalk("Control+Shift+Space", "dictation");
  assert.equal(
    manager.macCompoundPushState,
    null,
    "compound push blocked while native push active"
  );
  assert.deepEqual(mainChannels(), []);

  controller.handleUp({ source: "rightModifier", key: "RightOption", slotName: "voiceAgent" });
  assert.deepEqual(agentCalls, ["prepare", "cancel-preparation"]);

  // forceStopMacCompoundPush scoped to dictation does not kill an active voiceAgent compound push
  agentCalls.length = 0;
  manager.startMacCompoundPushToTalk("Control+Shift+V", "voiceAgent");
  t.mock.timers.tick(150);
  manager.forceStopMacCompoundPush("manual", { slotName: "dictation" });
  assert.equal(manager.macCompoundPushState?.slotName, "voiceAgent");
  assert.deepEqual(agentCalls, ["prepare", "start"]);

  // Onboarding transition cancels active push without submitting
  manager.setOnboardingActive(true);
  assert.equal(manager.macCompoundPushState, null);
  assert.equal(agentCalls.at(-1), "cancel");

  // External dictation cancel clears an active macNativePush dictation hold during 150ms prep
  manager.setOnboardingActive(false);
  manager._cachedActivationMode = "push";
  assert.equal(
    controller.handleDown({ source: "globe", key: "GLOBE", slotName: "dictation" }),
    true
  );
  assert.equal(manager.cancelDictationExternal(), true);
  assert.equal(controller.getState(), null);
  const channelsBeforeTick = mainChannels().length;
  t.mock.timers.tick(150);
  assert.equal(mainChannels().length, channelsBeforeTick, "cancelled hold timer must not start");
});

async function withPlatform(platform, run) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

test("the Voice Assistant shortcut toggles in Tap, and an explicit toggle works in Hold", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, agentCalls } = makeHarness();

  // Tap: a press toggles, on every platform
  for (const platform of ["darwin", "win32", "linux"]) {
    agentCalls.length = 0;
    const callback = manager.createVoiceAgentHotkeyCallback();
    await withPlatform(platform, () => callback("Control+Alt+V"));
    assert.deepEqual(agentCalls, ["toggle"], platform);
  }

  // Hold on Linux: down and up hold; a bare press waits for the listener
  manager._cachedVoiceAgentActivationMode = "push";
  agentCalls.length = 0;
  const callback = manager.createVoiceAgentHotkeyCallback();
  await withPlatform("linux", async () => {
    await callback("Control+Alt+V");
    assert.deepEqual(agentCalls, []);

    await callback(undefined, "down");
    t.mock.timers.tick(150);
    await callback(undefined, "up");
    assert.deepEqual(agentCalls, ["prepare", "start", "stop"]);

    // ToggleVoiceAgent over D-Bus toggles whatever the activation mode
    agentCalls.length = 0;
    await callback(undefined, "toggle");
    assert.deepEqual(agentCalls, ["toggle"]);
  });
});

test("a Linux selection read waits for the Voice Assistant hold to end", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager } = makeHarness();
  let released = false;
  await manager.pushReleased("voiceAgent");

  manager.startWindowsPushToTalk("Control+Alt+V", "voiceAgent");
  t.mock.timers.tick(150);
  const waiting = manager.pushReleased("voiceAgent").then(() => {
    released = true;
  });
  await Promise.resolve();
  assert.equal(released, false, "the keys are still down");

  manager.handleWindowsPushKeyUp("Control+Alt+V", { slotName: "voiceAgent" });
  await waiting;
  assert.equal(released, true);
});

test("macOS native-key dictation: a short tap records nothing, and a hold with no release is force-stopped", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, mainSent, mainChannels, hides } = makeHarness();
  manager._cachedActivationMode = "push";
  let fakeNow = 1000;
  const controller = createMacNativePushController({
    windowManager: manager,
    now: () => fakeNow,
  });
  manager.macNativePush = controller;
  const key = { source: "rightModifier", key: "RightOption", slotName: "dictation" };

  assert.equal(controller.handleDown(key), true);
  t.mock.timers.tick(80);
  assert.equal(controller.handleUp(key), true);
  assert.deepEqual(mainChannels(), ["prepare-dictation", "cancel-dictation-preparation"]);
  assert.deepEqual(hides, [true]);

  fakeNow += 1000;
  mainSent.length = 0;
  assert.equal(controller.handleDown(key), true);
  t.mock.timers.tick(150);
  assert.equal(manager.hasActivePushSession("dictation"), true);
  t.mock.timers.tick(300000);
  assert.deepEqual(mainChannels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-force-stopped",
    "stop-dictation",
  ]);
  assert.deepEqual(mainSent.at(-2).payload, { reason: "timeout" });
  assert.equal(controller.getState(), null);
  assert.equal(controller.handleUp(key), false, "the late release finds nothing to stop");
});

test("a dictation start refused at the hold threshold undoes the key-down's preparation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, mainChannels } = makeHarness();
  const hidden = [];
  manager.hideDictationPanel = (options) => hidden.push(options);
  manager.startWindowsPushToTalk("F8", "dictation");
  manager.hotkeyManager.isInListeningMode = () => true;
  t.mock.timers.tick(150);

  assert.equal(manager.winPushState, null);
  assert.deepEqual(mainChannels(), ["prepare-dictation", "cancel-dictation-preparation"]);
  assert.deepEqual(hidden, [{ onlyIfIdle: true }]);
});
