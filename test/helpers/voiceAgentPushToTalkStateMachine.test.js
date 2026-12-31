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
  controller.reset("voiceAgent");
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
