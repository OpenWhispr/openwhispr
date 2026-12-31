const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

async function loadModules(t) {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-preferences-section-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = (key) => key; export const useTranslation = () => ({ t });`,
      "/ui/LanguageSelector": `export default function LanguageSelector() { return null; }`,
      "/ui/MicrophoneSettings": `export default function MicrophoneSettings() { return null; }`,
    },
  });
  const prefs = await vite.ssrLoadModule("/components/settings/PreferencesSection.tsx");
  const paste = await vite.ssrLoadModule("/utils/pasteReadiness.ts");
  return { PreferencesSection: prefs.default, ...paste };
}

function baseProps(overrides = {}) {
  return {
    theme: "auto",
    setTheme: () => {},
    uiLanguage: "en",
    setUiLanguage: () => {},
    autoStartEnabled: true,
    autoStartNeedsApproval: false,
    autoStartLoading: false,
    onAutoStartChange: () => {},
    startMinimized: false,
    setStartMinimized: () => {},
    preferredLanguage: "auto",
    englishVariantPreference: "as-transcribed",
    chineseScriptPreference: "as-transcribed",
    onUpdateTranscriptionSettings: () => {},
    autoPasteEnabled: true,
    setAutoPasteEnabled: () => {},
    keepTranscriptionInClipboard: false,
    setKeepTranscriptionInClipboard: () => {},
    autoLearnCorrections: true,
    setAutoLearnCorrections: () => {},
    floatingIconAutoHide: false,
    setFloatingIconAutoHide: () => {},
    panelStartPosition: "bottom-right",
    setPanelStartPosition: () => {},
    dictationErrorDuration: "auto",
    setDictationErrorDuration: () => {},
    microphoneSelectionMode: "system",
    selectedMicDeviceId: "",
    selectedMicDeviceLabel: "",
    micWarmHoldSeconds: 0,
    setMicrophoneSelectionMode: () => {},
    setSelectedMicDevice: () => {},
    setMicWarmHoldSeconds: () => {},
    audioCuesEnabled: true,
    setAudioCuesEnabled: () => {},
    pauseMediaOnDictation: true,
    setPauseMediaOnDictation: () => {},
    notificationsEnabled: true,
    setNotificationsEnabled: () => {},
    notifyMeetingDetection: true,
    setNotifyMeetingDetection: () => {},
    meetingDetectionIgnoredApps: [{ id: "zoom", name: "Zoom" }],
    setMeetingDetectionIgnoredApps: () => {},
    notifyCalendarReminders: true,
    setNotifyCalendarReminders: () => {},
    platform: "darwin",
    accessibilityPermissionGranted: true,
    pasteToolsInfo: null,
    ydotoolStatus: null,
    onOpenPermissions: () => {},
    onOpenDictionary: () => {},
    ...overrides,
  };
}

test("the dictation error duration selector reads and updates the preference", async (t) => {
  const { dom, container, render } = await mountAuditDom(t);
  const { PreferencesSection } = await loadModules(t);
  const changes = [];
  await render(
    React.createElement(
      PreferencesSection,
      baseProps({
        dictationErrorDuration: "10s",
        setDictationErrorDuration: (duration) => changes.push(duration),
      })
    )
  );
  const select = container.querySelector(
    'select[aria-label="settingsPage.general.dictation.errorDuration"]'
  );
  assert.equal(select.value, "10s");
  await React.act(async () => {
    select.value = "until-closed";
    select.dispatchEvent(new dom.Event("change", { bubbles: true }));
  });
  assert.deepEqual(changes, ["until-closed"]);
});

test("After dictation maps bijectively onto autoPasteEnabled + keepTranscriptionInClipboard and gates Auto-learn", async (t) => {
  const { container, render } = await mountAuditDom(t);
  const { PreferencesSection } = await loadModules(t);

  let autoPaste = true;
  let keepClipboard = false;
  let permissionsOpened = 0;

  const rerender = (extra = {}) =>
    render(
      React.createElement(
        PreferencesSection,
        baseProps({
          autoPasteEnabled: autoPaste,
          setAutoPasteEnabled: (v) => {
            autoPaste = v;
          },
          keepTranscriptionInClipboard: keepClipboard,
          setKeepTranscriptionInClipboard: (v) => {
            keepClipboard = v;
          },
          accessibilityPermissionGranted: false,
          onOpenPermissions: () => {
            permissionsOpened++;
          },
          ...extra,
        })
      )
    );

  await rerender();

  // Paste mode shows Keep in clipboard toggle + macOS Accessibility readiness banner
  assert.ok(
    container.querySelector('[aria-label="settingsPage.general.clipboard.keepInClipboard"]'),
    "Paste mode shows Keep in clipboard toggle"
  );
  assert.match(container.textContent, /pasteNeedsAccessibility/);
  const fixButton = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes("fixInPermissions")
  );
  assert.ok(fixButton);
  await React.act(async () => fixButton.click());
  assert.equal(permissionsOpened, 1);

  // Switch to Copy to clipboard -> autoPaste=false, keepClipboard=true
  const copyButton = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes("modeCopy")
  );
  await React.act(async () => copyButton.click());
  assert.deepEqual([autoPaste, keepClipboard], [false, true]);
  await rerender();

  assert.equal(
    container.querySelector('[aria-label="settingsPage.general.clipboard.keepInClipboard"]'),
    null,
    "Copy mode hides redundant Keep in clipboard toggle"
  );
  assert.equal(
    container.querySelector('[aria-label="settingsPage.dictionary.autoLearnTitle"]').disabled,
    false,
    "already-enabled Auto-learn stays clickable to turn off when not auto-pasting"
  );
  assert.match(container.textContent, /autoLearnRequiresPaste/);

  // Switch to History only -> autoPaste=false, keepClipboard=false
  const historyButton = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes("modeHistory")
  );
  await React.act(async () => historyButton.click());
  assert.deepEqual([autoPaste, keepClipboard], [false, false]);
  await rerender();

  // Switch back to Paste at cursor -> autoPaste=true, keepClipboard=false
  const pasteButton = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes("modePaste")
  );
  await React.act(async () => pasteButton.click());
  assert.deepEqual([autoPaste, keepClipboard], [true, false]);
});

test("Notifications uses positive master switch while keeping Ignored apps chips removable when muted", async (t) => {
  const { container, render } = await mountAuditDom(t);
  const { PreferencesSection } = await loadModules(t);

  let enabled = false;
  let ignored = [
    { id: "zoom", name: "Zoom" },
    { id: "discord", name: "Discord" },
  ];

  await render(
    React.createElement(
      PreferencesSection,
      baseProps({
        notificationsEnabled: enabled,
        setNotificationsEnabled: (v) => {
          enabled = v;
        },
        meetingDetectionIgnoredApps: ignored,
        setMeetingDetectionIgnoredApps: (apps) => {
          ignored = apps;
        },
      })
    )
  );

  const master = container.querySelector(
    '[aria-label="settingsPage.general.notifications.allowAll"]'
  );
  assert.equal(master.getAttribute("aria-checked"), "false");
  assert.equal(
    container.querySelector('[aria-label="settingsPage.general.notifications.meetingDetection"]')
      .disabled,
    true
  );

  // Ignored apps remain removable even while notifications are muted
  const removeZoom = container.querySelector(
    'button[aria-label="settingsPage.general.notifications.stopIgnoringApp Zoom"]'
  );
  assert.ok(removeZoom, "Ignored app chip remove button stays rendered when notifications are off");
  await React.act(async () => removeZoom.click());
  assert.deepEqual(ignored, [{ id: "discord", name: "Discord" }]);

  // Turning master ON sets notificationsEnabled = true (positive polarity)
  await React.act(async () => master.click());
  assert.equal(enabled, true);
});

test("Regional spelling & script disclosure collapses by default and expands when clicked", async (t) => {
  const { container, render } = await mountAuditDom(t);
  const { PreferencesSection } = await loadModules(t);

  await render(React.createElement(PreferencesSection, baseProps()));
  assert.equal(
    container.querySelector('[aria-label="settings.language.englishVariantLabel"]'),
    null,
    "collapsed by default when settings are at default"
  );

  const disclosure = container.querySelector('button[aria-expanded="false"]');
  assert.ok(disclosure);
  assert.equal(
    disclosure.getAttribute("aria-controls"),
    null,
    "collapsed disclosure does not reference an unmounted panel"
  );
  await React.act(async () => disclosure.click());
  const expandedPanelId = disclosure.getAttribute("aria-controls");
  assert.ok(expandedPanelId && container.ownerDocument.getElementById(expandedPanelId));
  assert.ok(
    container.querySelector('[aria-label="settings.language.englishVariantLabel"]'),
    "expanding disclosure reveals English spelling selector"
  );
});

test("History only shows data-retention warning and respects org policy lock", async (t) => {
  const { container, render } = await mountAuditDom(t);
  const { PreferencesSection } = await loadModules(t);
  let openedPrivacy = 0;

  await render(
    React.createElement(
      PreferencesSection,
      baseProps({
        autoPasteEnabled: false,
        keepTranscriptionInClipboard: false,
        effectiveDataRetentionEnabled: false,
        historyLockedByPolicy: false,
        onOpenPrivacyData: () => {
          openedPrivacy += 1;
        },
      })
    )
  );
  assert.match(container.textContent, /settingsPage\.general\.dictation\.historyDisabledWarning/);
  const openBtn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "settingsPage.general.dictation.openPrivacyData"
  );
  assert.ok(openBtn);
  await React.act(async () => openBtn.click());
  assert.equal(openedPrivacy, 1);

  await render(
    React.createElement(
      PreferencesSection,
      baseProps({
        autoPasteEnabled: false,
        keepTranscriptionInClipboard: false,
        effectiveDataRetentionEnabled: false,
        historyLockedByPolicy: true,
        onOpenPrivacyData: () => {
          openedPrivacy += 1;
        },
      })
    )
  );
  assert.match(container.textContent, /settingsPage\.general\.dictation\.historyLockedByOrg/);
  assert.equal(
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "settingsPage.general.dictation.openPrivacyData"
    ),
    undefined,
    "org-locked policy hides the Privacy & Data button"
  );
});

test("Auto-learn can still be turned off when global auto-paste is off and Open Dictionary navigates", async (t) => {
  const { container, render } = await mountAuditDom(t);
  const { PreferencesSection } = await loadModules(t);
  let autoLearn = true;
  let openedDictionary = 0;

  await render(
    React.createElement(
      PreferencesSection,
      baseProps({
        autoPasteEnabled: false,
        keepTranscriptionInClipboard: true,
        autoLearnCorrections: autoLearn,
        setAutoLearnCorrections: (v) => {
          autoLearn = v;
        },
      })
    )
  );
  const autoLearnToggle = () =>
    container.querySelector('button[aria-label="settingsPage.dictionary.autoLearnTitle"]');
  assert.equal(
    autoLearnToggle().disabled,
    false,
    "allows disabling an already-enabled Auto-learn toggle (e.g. for per-app paste rules)"
  );
  await React.act(async () => autoLearnToggle().click());
  assert.equal(autoLearn, false);

  await render(
    React.createElement(
      PreferencesSection,
      baseProps({
        autoPasteEnabled: false,
        keepTranscriptionInClipboard: true,
        autoLearnCorrections: false,
      })
    )
  );
  assert.equal(
    autoLearnToggle().disabled,
    true,
    "disables turning Auto-learn on while global auto-paste is off"
  );

  await render(
    React.createElement(
      PreferencesSection,
      baseProps({
        autoPasteEnabled: true,
        onOpenDictionary: () => {
          openedDictionary += 1;
        },
      })
    )
  );
  const dictBtn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "settingsPage.general.dictation.openDictionary"
  );
  assert.ok(dictBtn);
  await React.act(async () => dictBtn.click());
  assert.equal(openedDictionary, 1);
});

test("getPasteReadinessWarning reports accurate cross-platform setup messages", async (t) => {
  const { getPasteReadinessWarning } = await loadModules(t);
  const id = (k) => k;

  assert.equal(
    getPasteReadinessWarning({
      platform: "darwin",
      accessibilityPermissionGranted: false,
      t: id,
    }),
    "settingsPage.general.dictation.pasteNeedsAccessibility"
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "darwin",
      accessibilityPermissionGranted: true,
      t: id,
    }),
    null
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: true,
        isCosmic: false,
        isKde: false,
        isNixOS: false,
        requiresWlCopy: false,
        hasWtype: false,
        hasYdotool: false,
        hasYdotoold: false,
        hasWlCopy: false,
        hasUinput: false,
        hasUdevRule: false,
        hasGroup: false,
        hasService: false,
        daemonRunning: false,
      },
      t: id,
    }),
    "settingsPage.general.dictation.pasteNeedsWtype"
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: false,
        isCosmic: false,
        isKde: false,
        isNixOS: false,
        requiresWlCopy: false,
        hasWtype: false,
        hasYdotool: true,
        hasYdotoold: true,
        hasWlCopy: true,
        hasUinput: true,
        hasUdevRule: true,
        hasGroup: true,
        hasService: true,
        daemonRunning: true,
      },
      t: id,
    }),
    null
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "darwin",
      accessibilityPermissionGranted: undefined,
      t: id,
    }),
    null,
    "unverified accessibility status does not flash a false warning"
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: false,
        isCosmic: false,
        isKde: false,
        isNixOS: true,
        requiresWlCopy: false,
        hasWtype: true,
        hasYdotool: false,
        hasYdotoold: false,
        hasWlCopy: false,
        hasUinput: false,
        hasUdevRule: false,
        hasGroup: false,
        hasService: false,
        daemonRunning: false,
      },
      t: id,
    }),
    "settingsPage.general.dictation.pasteNeedsNixOs",
    "NixOS GNOME/KDE does not falsely pass because wtype is present"
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      pasteToolsInfo: {
        platform: "linux",
        isWayland: false,
        available: false,
        method: null,
        requiresPermission: false,
        recommendedInstall: "xdotool",
      },
      t: id,
    }),
    "settingsPage.general.dictation.pasteNeedsX11"
  );

  // COSMIC uses uinput/ydotool, not wtype (pop-os/cosmic-comp#2945)
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: false,
        isCosmic: true,
        isKde: false,
        isNixOS: false,
        requiresWlCopy: false,
        hasWtype: false,
        hasYdotool: true,
        hasYdotoold: true,
        hasWlCopy: false,
        hasUinput: true,
        hasUdevRule: true,
        hasGroup: false,
        hasService: false,
        daemonRunning: true,
      },
      t: id,
    }),
    null,
    "COSMIC with working ydotool + uinput does not require wtype, input group, or systemd unit"
  );

  // KDE bridges XWayland clipboard natively and does not require wl-copy
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: false,
        isCosmic: false,
        isKde: true,
        isNixOS: false,
        requiresWlCopy: false,
        hasWtype: false,
        hasYdotool: true,
        hasYdotoold: true,
        hasWlCopy: false,
        hasUinput: true,
        hasUdevRule: true,
        hasGroup: true,
        hasService: true,
        daemonRunning: true,
      },
      t: id,
    }),
    null,
    "KDE does not require wl-copy"
  );

  // GNOME RemoteDesktop portal or native uinput binary is ready even without ydotoold
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      pasteToolsInfo: {
        platform: "linux",
        isWayland: true,
        available: true,
        method: "portal",
        requiresPermission: true,
      },
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: false,
        isCosmic: false,
        isKde: false,
        isNixOS: false,
        requiresWlCopy: false,
        hasWtype: false,
        hasYdotool: false,
        hasYdotoold: false,
        hasWlCopy: false,
        hasUinput: false,
        hasUdevRule: false,
        hasGroup: false,
        hasService: false,
        daemonRunning: false,
      },
      t: id,
    }),
    null,
    "GNOME portal paste does not show a false ydotool warning"
  );

  // NixOS + wlroots missing wtype or wl-copy reports the actual missing tool instead of ydotool
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: true,
        isCosmic: false,
        isKde: false,
        isNixOS: true,
        requiresWlCopy: true,
        hasWtype: true,
        hasYdotool: false,
        hasYdotoold: false,
        hasWlCopy: false,
        hasUinput: false,
        hasUdevRule: false,
        hasGroup: false,
        hasService: false,
        daemonRunning: false,
      },
      t: id,
    }),
    "settingsPage.general.dictation.pasteNeedsWlCopy"
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "linux",
      ydotoolStatus: {
        isLinux: true,
        isWayland: true,
        isWlroots: true,
        isCosmic: false,
        isKde: false,
        isNixOS: true,
        requiresWlCopy: true,
        hasWtype: false,
        hasYdotool: false,
        hasYdotoold: false,
        hasWlCopy: true,
        hasUinput: false,
        hasUdevRule: false,
        hasGroup: false,
        hasService: false,
        daemonRunning: false,
      },
      t: id,
    }),
    "settingsPage.general.dictation.pasteNeedsWtype"
  );

  assert.equal(getPasteReadinessWarning({ platform: "win32", t: id }), null);

  // macOS 27.3+ readiness warning points to System & App Protection Override, not Accessibility
  const prevWindow = globalThis.window;
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });
  globalThis.window = {
    electronAPI: {
      getPlatform: () => "darwin",
      getSystemInfo: () => ({ osVersion: "27.3" }),
    },
  };
  assert.equal(
    getPasteReadinessWarning({
      platform: "darwin",
      accessibilityPermissionGranted: false,
      t: id,
    }),
    "settingsPage.general.dictation.pasteNeedsAppControl"
  );
  assert.equal(
    getPasteReadinessWarning({
      platform: "darwin",
      accessibilityPermissionGranted: true,
      t: id,
    }),
    null
  );
});
