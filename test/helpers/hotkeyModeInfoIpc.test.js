const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }

    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (
    parent?.filename === handlersModulePath &&
    (request.startsWith("./") || request.startsWith("../")) &&
    request !== "./hotkeyList" &&
    request !== "./transformSlots" &&
    request !== "./linuxCliControl"
  ) {
    return anything();
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

// A real HotkeyManager answers for Hold; only its backend and the listener
// probe are faked.
const HotkeyManager = require("../../src/helpers/hotkeyManager");

const inputDenied = () => ({ available: false, reason: "input_access_denied" });
let hotkeyManager;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const target = {
    windowManager: {
      get hotkeyManager() {
        return hotkeyManager;
      },
      isUsingGnomeHotkeys: () => hotkeyManager.isUsingGnome(),
      isUsingHyprlandHotkeys: () => hotkeyManager.isUsingHyprland(),
      isUsingKDEHotkeys: () => hotkeyManager.isUsingKDE(),
      isUsingNativeShortcutHotkeys: () => hotkeyManager.isUsingNativeShortcut(),
      getActivationMode: () => "tap",
      getVoiceAgentActivationMode: () => "push",
      reconcileNativeKeyListeners: () => {},
      resetPushState: () => {},
      _voiceAgentHotkeyCallback: () => {},
      _getTransformHotkeyCallback: () => () => {},
    },
    environmentManager: {
      getActivationMode: () => "push",
      getVoiceAgentActivationMode: () => "tap",
      saveVoiceAgentKey: () => {},
    },
  };
  IPCHandlers.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
});

test.after(() => {
  Module._load = originalLoad;
});

// The handler decides everything before its first await, so the patched
// platform covers the whole answer.
function hotkeyModeInfo(backend, platform = "linux", hotkey = "F8") {
  hotkeyManager = Object.assign(new HotkeyManager(), {
    isInitialized: true,
    nativeListenerProbe: inputDenied,
    ...backend,
  });
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return handlers.get("get-hotkey-mode-info")({}, hotkey);
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

// GNOME (portal), KDE and Hyprland deliver press and release themselves, so a
// user without /dev/input access can still hold, and the setup box would send
// them to run sudo for nothing.
const DESKTOP_BACKENDS = {
  GNOME: { useGnome: true, gnomeManager: { supportsPushToTalk: () => true } },
  KDE: { useKDE: true },
  Hyprland: { useHyprland: true },
};

for (const [desktop, backend] of Object.entries(DESKTOP_BACKENDS)) {
  test(`${desktop} holds without the evdev listener, so no input setup is shown`, async () => {
    const info = await hotkeyModeInfo(backend);

    assert.equal(info.supportsPushToTalk, true);
    assert.equal(info.linuxInputAccessDenied, false);
  });
}

// Desktop backends can't hold a modifier-only chord, so the reason must ask for
// a regular key rather than blame a conflict (#1977).
for (const [desktop, backend] of Object.entries(DESKTOP_BACKENDS)) {
  test(`${desktop} says Hold needs a regular key for a modifier-only hotkey`, async () => {
    const info = await hotkeyModeInfo(backend, "linux", "Control+Super");

    assert.equal(info.supportsPushToTalk, false);
    assert.match(info.pushToTalkUnavailableReason, /regular key/);
    assert.doesNotMatch(info.pushToTalkUnavailableReason, /reserved/);
  });
}

// GNOME holds only through its GlobalShortcuts portal, which has nothing to do
// with OpenWhispr's own key listener.
test("GNOME without the shortcuts portal names the portal, not the key listener", async () => {
  const info = await hotkeyModeInfo({
    useGnome: true,
    gnomeManager: { supportsPushToTalk: () => false },
  });

  assert.equal(info.supportsPushToTalk, false);
  assert.match(info.pushToTalkUnavailableReason, /GNOME 48/);
  assert.doesNotMatch(info.pushToTalkUnavailableReason, /listener/);
});

test("GNOME without the portal names the portal even for a modifier-only hotkey", async () => {
  const info = await hotkeyModeInfo(
    { useGnome: true, gnomeManager: { supportsPushToTalk: () => false } },
    "linux",
    "Control+Super"
  );

  assert.match(info.pushToTalkUnavailableReason, /GNOME 48/);
  assert.doesNotMatch(info.pushToTalkUnavailableReason, /regular key/);
});

test("without a desktop backend, denied input access reaches the renderer", async () => {
  const info = await hotkeyModeInfo({});

  assert.equal(info.supportsPushToTalk, false);
  assert.equal(info.linuxInputAccessDenied, true);
  assert.match(info.pushToTalkUnavailableReason, /usermod/);
});

// Windows holds only through windows-key-listener.exe, which a build can lack
// (#2005). The Linux input-access setup box never applies there.
test("Windows without its key listener reports Hold unavailable", async () => {
  const info = await hotkeyModeInfo(
    { nativeListenerProbe: () => ({ available: false, reason: "binary_missing" }) },
    "win32"
  );

  assert.equal(info.supportsPushToTalk, false);
  assert.equal(info.pushToTalkUnavailableReason, "OpenWhispr's key listener isn't available.");
  assert.equal(info.linuxInputAccessDenied, false);
});

test("Windows with its key listener still offers Hold", async () => {
  const info = await hotkeyModeInfo({ nativeListenerProbe: () => ({ available: true }) }, "win32");

  assert.equal(info.supportsPushToTalk, true);
  assert.equal(info.pushToTalkUnavailableReason, null);
});

// Startup may fall back to Tap for the session while keeping a saved Hold for
// the next launch. A window that syncs afterwards must show the mode in effect.
test("renderers read the activation mode in effect, not the saved preference", async () => {
  assert.equal(await handlers.get("get-activation-mode")({}), "tap");
});

test("Hold reports a rejected alternate and preserves a comma-key shortcut", async () => {
  const keys = [];
  const info = await hotkeyModeInfo(
    {
      nativeListenerProbe(key) {
        keys.push(key);
        return key === "Control+Plus"
          ? { available: false, reason: "unrecognized_key" }
          : { available: true };
      },
    },
    "linux",
    "Control+,,Control+Plus"
  );

  assert.deepEqual(keys, ["Control+,", "Control+Plus"]);
  assert.equal(info.supportsPushToTalk, false);
  assert.match(info.pushToTalkUnavailableReason, /Control\+Plus/);
  assert.equal(info.linuxInputAccessDenied, false);
});

test("a usable standalone media device does not prompt for keyboard access", async () => {
  const info = await hotkeyModeInfo(
    {
      nativeListenerProbe: (key) =>
        key === "MediaPlayPause" ? { available: true } : inputDenied(),
    },
    "linux",
    "MediaPlayPause"
  );

  assert.equal(info.supportsPushToTalk, true);
  assert.equal(info.linuxInputAccessDenied, false);
});

// Mutter sends no Deactivated when a modifier is released before the hotkey's
// own key. The evdev listener kept on the dictation hotkey in Hold reports that
// release, so the hint and the input setup appear only when it can't run.
const GNOME = DESKTOP_BACKENDS.GNOME;

test("GNOME Hold names the key to release first when the listener can't read the keyboard", async () => {
  const info = await hotkeyModeInfo(GNOME, "linux", "Control+Shift+D");

  assert.equal(info.supportsPushToTalk, true);
  assert.equal(info.gnomeHoldReleaseKey, "D");
  assert.equal(info.gnomeHoldInputAccessDenied, true);
  assert.equal(info.linuxInputAccessDenied, false, "Hold works, so not the blocking setup box");
});

test("GNOME Hold needs no hint while the listener can read the keyboard", async () => {
  const info = await hotkeyModeInfo(
    { ...GNOME, nativeListenerProbe: () => ({ available: true }) },
    "linux",
    "Control+Shift+D"
  );

  assert.equal(info.gnomeHoldReleaseKey, null);
  assert.equal(info.gnomeHoldInputAccessDenied, false);
});

// The input group can't help when the listener binary is missing.
test("GNOME Hold keeps the hint but offers no input setup without the listener binary", async () => {
  const info = await hotkeyModeInfo(
    { ...GNOME, nativeListenerProbe: () => ({ available: false, reason: "binary_missing" }) },
    "linux",
    "Control+Shift+D"
  );

  assert.equal(info.gnomeHoldReleaseKey, "D");
  assert.equal(info.gnomeHoldInputAccessDenied, false);
});

test("GNOME Hold shows the release hint without input setup when the listener doesn't recognize the key", async () => {
  const info = await hotkeyModeInfo(
    {
      ...GNOME,
      nativeListenerProbe: (key) =>
        key === "Control+Plus"
          ? { available: false, reason: "unrecognized_key" }
          : { available: true },
    },
    "linux",
    "Control+Plus"
  );

  assert.equal(info.supportsPushToTalk, true);
  assert.equal(info.gnomeHoldReleaseKey, "Plus");
  assert.equal(info.gnomeHoldInputAccessDenied, false);
});

test("the GNOME Hold hint answers for the first of several requested hotkeys", async () => {
  const info = await hotkeyModeInfo(GNOME, "linux", "Alt+Space, F9");

  assert.equal(info.gnomeHoldReleaseKey, "Space");
});

// The comma key is a valid hotkey, so a plain split on "," would ask about "Control+".
test("the comma key survives the requested hotkey list", async () => {
  const info = await hotkeyModeInfo(GNOME, "linux", "Control+,");

  assert.equal(info.gnomeHoldReleaseKey, ",");
  assert.equal(info.gnomeHoldInputAccessDenied, true);
});

for (const [label, backend, hotkey] of [
  ["a single key, which has no release order", GNOME, "F8"],
  ["a modifier-only hotkey, which GNOME can't hold", GNOME, "Control+Super"],
  [
    "GNOME without the shortcuts portal",
    { useGnome: true, gnomeManager: { supportsPushToTalk: () => false } },
    "Control+Shift+D",
  ],
  ["KDE, which reports the release itself", DESKTOP_BACKENDS.KDE, "Control+Shift+D"],
]) {
  test(`no GNOME Hold hint for ${label}`, async () => {
    const info = await hotkeyModeInfo(backend, "linux", hotkey);

    assert.equal(info.gnomeHoldReleaseKey, null);
    assert.equal(info.gnomeHoldInputAccessDenied, false);
  });
}

test("a transform rename relabels its slot without rebinding the key or emitting hotkey-loaded", async () => {
  const bindings = [];
  hotkeyManager = Object.assign(new HotkeyManager(), {
    useKDE: true,
    kdeManager: {
      registerKeybinding: async (hotkey, slotName) => bindings.push([slotName, hotkey]) > 0,
    },
  });
  const loaded = [];
  hotkeyManager.on("hotkey-loaded", () => loaded.push(true));
  const update = (label, options) =>
    handlers.get("update-transform-hotkey")({}, "custom_1", "F7", label, options);

  assert.deepEqual(await update("Formal"), { success: true });
  assert.deepEqual(await update("Very formal", { labelOnly: true }), { success: true });

  assert.deepEqual(bindings, [["transform:custom_1", "F7"]]);
  assert.equal(loaded.length, 0, "transform updates never consume the startup hotkey-loaded event");
  assert.equal(hotkeyManager.slots.get("transform:custom_1").label, "Very formal");
});

test("get-hotkey-mode-info scopes Hold availability and compositor command to voiceAgent", async () => {
  hotkeyManager = Object.assign(new HotkeyManager(), {
    isInitialized: true,
    useGnome: true,
    gnomeManager: { supportsPushToTalk: () => true },
    nativeListenerProbe: inputDenied,
  });
  hotkeyManager.currentHotkey = "Control+Shift+D";

  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    const dictationInfo = await handlers.get("get-hotkey-mode-info")(
      {},
      "Control+Shift+D",
      "dictation"
    );
    const voiceAgentInfo = await handlers.get("get-hotkey-mode-info")({}, "Alt+V", "voiceAgent");
    const emptyVoiceAgentInfo = await handlers.get("get-hotkey-mode-info")({}, "", "voiceAgent");

    assert.equal(dictationInfo.supportsPushToTalk, true);
    assert.equal(dictationInfo.linuxInputAccessDenied, false);
    assert.equal(voiceAgentInfo.supportsPushToTalk, false);
    assert.equal(voiceAgentInfo.linuxInputAccessDenied, true);
    assert.equal(voiceAgentInfo.gnomeHoldReleaseKey, null);
    assert.match(voiceAgentInfo.compositorBindCommand, /--toggle-voice-agent$/);
    assert.equal(emptyVoiceAgentInfo.supportsPushToTalk, false);
    assert.equal(emptyVoiceAgentInfo.linuxInputAccessDenied, true);
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

test("get-voice-agent-activation-mode returns runtime mode and update-voice-agent-hotkey enforces Hold rules", async () => {
  assert.equal(await handlers.get("get-voice-agent-activation-mode")({}), "push");

  hotkeyManager = Object.assign(new HotkeyManager(), {
    isInitialized: true,
    voiceAgentActivationMode: "push",
  });
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  try {
    const rejected = await handlers.get("update-voice-agent-hotkey")({}, "F8");
    assert.equal(rejected.success, false);
    assert.match(rejected.message, /Hold-to-talk needs a key macOS can see you release/);
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});
