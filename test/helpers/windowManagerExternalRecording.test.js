const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// The microphone and screen guards the annotate overlay shares with the agent
// window: one edge-tracked broadcast, dictation blocked while either records or
// the overlay is open, and Ask assistant refused while the overlay is open.
const originalLoad = Module._load;
Module._load = function loadWindowManagerWithStubs(request, parent, isMain) {
  if (request === "electron")
    return {
      app: { on: () => undefined },
      screen: { on: () => undefined },
      BrowserWindow: class {},
      Menu: {},
      nativeImage: {},
      systemPreferences: {},
    };
  if (request === "./debugLogger")
    return { debug() {}, info() {}, warn() {}, error() {}, log() {} };
  if (request === "./hotkeyManager") return class {};
  if (request === "./dragManager") return class {};
  if (request === "./menuManager") return {};
  if (request === "./devServerManager") return {};
  if (request === "./dockManager") return { setControlPanelVisible() {} };
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  if (request === "./windowConfig")
    return {
      MAIN_WINDOW_CONFIG: {},
      CONTROL_PANEL_CONFIG: {},
      NOTIFICATION_WINDOW_CONFIG: {},
      WINDOW_SIZES: { BASE: { width: 96, height: 96 } },
      ONBOARDING_WINDOW_SIZES: { COMPACT: {}, EXPANDED: {} },
      WindowPositionUtil: {},
    };
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require("../../src/helpers/windowManager");
Module._load = originalLoad;

function createManager() {
  const manager = new WindowManager();
  const sent = [];
  const protection = [];
  const userRecording = [];
  const recorders = { agent: false, annotate: false, overlayOpen: false };
  manager._onboardingActive = false;
  manager.hotkeyManager = { isInListeningMode: () => false };
  manager.mainWindow = {
    isDestroyed: () => false,
    setContentProtection: (value) => protection.push(value),
    webContents: { send: (channel, value) => sent.push([channel, value]) },
  };
  manager.agentWindow = {
    isRecording: () => recorders.agent,
    opened: 0,
    open() {
      this.opened += 1;
    },
    dismiss() {},
  };
  manager.annotateOverlay = {
    isRecording: () => recorders.annotate,
    isOpen: () => recorders.overlayOpen,
    cancels: 0,
    cancelOptions: [],
    cancel(event, options) {
      this.cancels += 1;
      this.cancelOptions.push(options);
    },
  };
  manager.meetingDetectionEngine = { setUserRecording: (value) => userRecording.push(value) };
  return { manager, sent, protection, userRecording, recorders };
}

test("agent-recording-changed carries the OR of both recorders, only on an edge", () => {
  const { manager, sent, recorders } = createManager();

  manager._notifyExternalRecordingChanged();
  assert.deepEqual(sent, [], "no edge at idle");

  recorders.agent = true;
  manager._notifyExternalRecordingChanged();
  recorders.annotate = true;
  manager._notifyExternalRecordingChanged();
  recorders.agent = false;
  manager._notifyExternalRecordingChanged();
  assert.deepEqual(sent, [["agent-recording-changed", true]], "still recording: no repeat");

  recorders.annotate = false;
  manager._notifyExternalRecordingChanged();
  manager._notifyExternalRecordingChanged();
  assert.deepEqual(sent, [
    ["agent-recording-changed", true],
    ["agent-recording-changed", false],
  ]);
});

test("a gone dictation window misses no edge once it is back", () => {
  const { manager, sent, recorders } = createManager();
  const live = manager.mainWindow;
  manager.mainWindow = null;
  recorders.annotate = true;
  manager._notifyExternalRecordingChanged();
  manager.mainWindow = live;
  manager._notifyExternalRecordingChanged();
  assert.deepEqual(sent, [["agent-recording-changed", true]]);
});

test("blocking and syncUserRecording follow either recorder", () => {
  const { manager, userRecording, recorders } = createManager();

  assert.equal(manager.isExternalVoiceRecording(), false);
  assert.equal(manager._shouldBlockDictationInput(), false);
  manager.syncUserRecording();

  recorders.annotate = true;
  assert.equal(manager.isExternalVoiceRecording(), true);
  assert.equal(manager._shouldBlockDictationInput(), true);
  manager.syncUserRecording();

  recorders.annotate = false;
  recorders.agent = true;
  assert.equal(manager._shouldBlockDictationInput(), true);
  manager.syncUserRecording();
  assert.deepEqual(userRecording, [false, true, true]);
});

test("a dictation take cannot start while the annotate overlay records", () => {
  const { manager, recorders } = createManager();
  recorders.annotate = true;
  assert.equal(manager.setDictationLifecycleState("preparing", "take-1"), false);
  assert.equal(manager.isDictationActive(), false);

  recorders.annotate = false;
  assert.equal(manager.setDictationLifecycleState("preparing", "take-1"), true);
  assert.equal(manager.isDictationActive(), true);
});

test("a dictation take cannot start while the overlay is open, even with its take idle", () => {
  const { manager, recorders } = createManager();
  recorders.overlayOpen = true;
  assert.equal(manager.setDictationLifecycleState("preparing", "take-1"), false);
  assert.equal(manager.isDictationActive(), false);

  recorders.overlayOpen = false;
  assert.equal(manager.setDictationLifecycleState("preparing", "take-1"), true);
});

test("an open overlay blocks dictation hotkeys and Ask assistant", () => {
  const { manager, sent, recorders } = createManager();
  recorders.overlayOpen = true;

  manager.sendToggleDictation();
  manager.sendStartDictation();
  manager.sendPrepareDictation();
  manager.sendToggleTranslation();
  manager.openAgentWindow();
  assert.deepEqual(sent, []);
  assert.equal(manager.agentWindow.opened, 0);

  recorders.overlayOpen = false;
  manager.openAgentWindow();
  assert.equal(manager.agentWindow.opened, 1);
});

test("hiding the normal app surfaces cancels the overlay", () => {
  const { manager } = createManager();
  manager.hideDictationPanel = () => undefined;
  manager.hideTranscriptionPreview = () => undefined;
  manager.dismissMeetingNotification = () => undefined;
  manager._hideNormalAppSurfaces();
  assert.equal(manager.annotateOverlay.cancels, 1);
  // Main is about to show a window of its own, so the press's app is not raised.
  assert.deepEqual(manager.annotateOverlay.cancelOptions, [{ restoreFocus: false }]);
});

test("the pill is content-protected while screen context or an annotate key is on", () => {
  const { manager, protection } = createManager();
  manager.setAnnotateProtection(true);
  manager.setScreenContextProtection(false);
  manager.setAnnotateProtection(false);
  manager.setScreenContextProtection(true);
  manager.setAnnotateProtection(false);
  assert.deepEqual(protection, [true, true, false, true, true]);
});
