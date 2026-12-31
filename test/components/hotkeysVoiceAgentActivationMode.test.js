const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { mountSettingsPageOwner } = require("../lib/settingsPageOwnerHarness");

test("HotkeysSection toggles Dictation and Voice Assistant Tap/Hold independently and scopes Linux denial", async (t) => {
  let root = null;
  let initialRoot = null;
  t.after(async () => {
    if (root && root !== initialRoot) await React.act(async () => root.unmount());
    root = null;
  });

  const mounted = await mountSettingsPageOwner(t, {
    section: "hotkeys",
    speech: true,
    extraMocks: {
      "/settings/ProfileSection": "export default function Stub() { return null; }",
      "/stores/noteStore.js": `export const useMigration = () => ({}); export const startMigration = () => {}; export const loadFolders = () => {}; export const initializeNotesTree = () => {};`,
      "/lib/usageStore": `export const highestPlan = () => "free";`,
    },
  });
  const { dom, container, observed, SettingsPage, vite } = mounted;
  root = initialRoot = mounted.root;

  const modeCalls = [];
  dom.electronAPI.getHotkeyModeInfo = async (hotkey, slotName = "dictation") => {
    modeCalls.push({ hotkey, slotName });
    if (slotName === "voiceAgent" && hotkey === "F8") {
      return {
        isUsingNativeShortcut: false,
        isUsingHyprland: false,
        supportsPushToTalk: false,
        pushToTalkUnavailableReason: "Hold needs a modifier chord for F8",
        linuxInputAccessDenied: false,
      };
    }
    return {
      isUsingNativeShortcut: false,
      isUsingHyprland: false,
      supportsPushToTalk: true,
      pushToTalkUnavailableReason: null,
      linuxInputAccessDenied: false,
    };
  };
  dom.electronAPI.getEffectiveDefaultHotkey = async () => "Control+Super";
  dom.electronAPI.onLinuxPttPermissionDenied = (listener) => {
    observed.onDenial = listener;
    return () => {
      if (observed.onDenial === listener) observed.onDenial = null;
    };
  };

  const { createSettingsNavigationStore } = await vite.ssrLoadModule(
    "/stores/settingsNavigationStore.ts"
  );
  const navigation = createSettingsNavigationStore();
  navigation.getState().openSettings("hotkeys");

  await React.act(async () => {
    root.render(React.createElement(SettingsPage, { navigation }));
  });

  // Both Dictation and Voice Assistant query getHotkeyModeInfo with their own slotName
  assert.ok(modeCalls.some((c) => c.slotName === "dictation"));
  assert.ok(modeCalls.some((c) => c.slotName === "voiceAgent"));

  // Two ActivationModeSelector controls are rendered (2 Hold buttons)
  const holdButtons = [...container.querySelectorAll("button")].filter((btn) =>
    (btn.textContent || "").includes("common.hold")
  );
  assert.equal(holdButtons.length, 2, "Dictation and Voice Assistant each render a Hold toggle");

  // Toggle Voice Assistant to Hold -> Dictation stays on Tap
  await React.act(async () => {
    holdButtons[1].click();
  });
  assert.equal(observed.store.getState().voiceAgentActivationMode, "push");
  assert.equal(observed.store.getState().activationMode, "tap");

  // Toggle Dictation to Hold too
  await React.act(async () => {
    holdButtons[0].click();
  });
  assert.equal(observed.store.getState().activationMode, "push");
  assert.equal(observed.store.getState().voiceAgentActivationMode, "push");

  // Scoped Linux permission denial for voiceAgent only drops voiceAgentActivationMode
  await React.act(async () => {
    observed.onDenial({ slots: ["voiceAgent"] });
  });
  assert.equal(observed.store.getState().voiceAgentActivationMode, "tap");
  assert.equal(
    observed.store.getState().activationMode,
    "push",
    "GNOME portal Dictation Hold stays enabled when only Voice Assistant evdev is denied"
  );

  // Setting an unsupported Voice Assistant hotkey disables only Voice Assistant's Hold button
  await React.act(async () => {
    observed.store.setState({ voiceAgentKey: "F8" });
  });
  const updatedHoldButtons = [...container.querySelectorAll("button")].filter((btn) =>
    (btn.textContent || "").includes("common.hold")
  );
  assert.equal(updatedHoldButtons[0].disabled, false);
  assert.equal(updatedHoldButtons[1].disabled, true);
  assert.equal(updatedHoldButtons[1].getAttribute("title"), "Hold needs a modifier chord for F8");

  // Help evidence gives distinct labels for Dictation vs Voice Assistant activation mode
  const { helpFactLabel } = await vite.ssrLoadModule("/components/chat/helpEvidenceText.ts");
  const translate = (key) => key;
  assert.notEqual(
    helpFactLabel("voiceAgentActivationMode", translate),
    helpFactLabel("activationMode", translate)
  );
  assert.equal(
    helpFactLabel("voiceAgentActivationMode", translate),
    "settingsPage.general.voiceAgentHotkey.title (settingsPage.general.hotkey.activationMode)"
  );
});
