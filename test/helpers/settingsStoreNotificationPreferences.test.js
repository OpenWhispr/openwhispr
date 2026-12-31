const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function startSettings(
  t,
  { initialStorage = {}, syncNotificationPreferences = async () => {}, storageListeners = [] }
) {
  const { storage } = installBrowserGlobals(t, {
    initialStorage: { customDictionary: '["OpenWhispr"]', ...initialStorage },
    window: {
      addEventListener(type, listener) {
        if (type === "storage") storageListeners.push(listener);
      },
      electronAPI: {
        getOpenAIKey: async () => "",
        setDictionary: async () => {},
        syncNotificationPreferences,
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-notification-preferences-test-",
  });
  const { initializeSettings, useSettingsStore } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  try {
    await initializeSettings();
  } finally {
    const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
    await i18n.changeLanguage("en");
  }
  return { storage, useSettingsStore };
}

test("startup syncs the full saved notification snapshot once", async (t) => {
  const snapshots = [];
  await startSettings(t, {
    initialStorage: {
      notificationsEnabled: "false",
      notifyMeetingDetection: "true",
      notifyCalendarReminders: "false",
      meetingProcessDetection: "false",
      meetingDetectionIgnoredApps: '[{"id":"orca.exe","name":"Orca"}]',
    },
    syncNotificationPreferences: async (prefs) => {
      snapshots.push(prefs);
    },
  });
  assert.deepEqual(snapshots, [
    {
      notificationsEnabled: false,
      notifyMeetingDetection: true,
      notifyCalendarReminders: false,
      meetingProcessDetection: false,
      meetingDetectionIgnoredApps: [{ id: "orca.exe", name: "Orca" }],
    },
  ]);
});

test("a changed preference is sent by the window that changed it, not by one mirroring it", async (t) => {
  const storageListeners = [];
  const sent = [];
  const { storage, useSettingsStore } = await startSettings(t, {
    storageListeners,
    syncNotificationPreferences: async (prefs) => {
      sent.push(prefs);
    },
  });
  sent.length = 0;
  const state = useSettingsStore.getState();
  state.setNotificationsEnabled(false);
  state.setNotifyMeetingDetection(false);
  state.setNotifyCalendarReminders(false);
  state.setMeetingProcessDetection(false);
  assert.deepEqual(sent, [
    { notificationsEnabled: false },
    { notifyMeetingDetection: false },
    { notifyCalendarReminders: false },
    { meetingProcessDetection: false },
  ]);

  storageListeners.forEach((listener) =>
    listener({ key: "notificationsEnabled", newValue: "true", storageArea: storage })
  );
  assert.equal(useSettingsStore.getState().notificationsEnabled, true);
  assert.equal(sent.length, 4);
});

test("apps ignored from another window arrive as a list", async (t) => {
  const storageListeners = [];
  const { storage, useSettingsStore } = await startSettings(t, { storageListeners });
  const apps = [{ id: "orca.exe", name: "Orca" }];
  storageListeners.forEach((listener) =>
    listener({
      key: "meetingDetectionIgnoredApps",
      newValue: JSON.stringify(apps),
      storageArea: storage,
    })
  );
  assert.deepEqual(useSettingsStore.getState().meetingDetectionIgnoredApps, apps);
});

test("dictation error duration persists and follows changes from another window", async (t) => {
  const storageListeners = [];
  const key = "dictationErrorDuration";
  const { storage, useSettingsStore } = await startSettings(t, {
    initialStorage: { [key]: "10s" },
    storageListeners,
  });

  assert.equal(useSettingsStore.getState().dictationErrorDuration, "10s");
  useSettingsStore.getState().setDictationErrorDuration("until-closed");
  assert.equal(storage.getItem(key), "until-closed");

  for (const [newValue, expected] of [
    ["5s", "5s"],
    ["invalid", "auto"],
    [null, "auto"],
  ]) {
    storageListeners.forEach((listener) => listener({ key, newValue, storageArea: storage }));
    assert.equal(useSettingsStore.getState().dictationErrorDuration, expected);
  }
});

// A null entry would crash the Settings rows on `app.id`.
const CORRUPT_IGNORED_APPS = JSON.stringify([
  null,
  "orca.exe",
  { id: "slack" },
  { name: "Nameless" },
  { id: "orca.exe", name: "Orca" },
]);

test("malformed saved ignored apps are dropped at startup", async (t) => {
  const snapshots = [];
  const { useSettingsStore } = await startSettings(t, {
    initialStorage: { meetingDetectionIgnoredApps: CORRUPT_IGNORED_APPS },
    syncNotificationPreferences: async (prefs) => {
      snapshots.push(prefs);
    },
  });
  const valid = [{ id: "orca.exe", name: "Orca" }];
  assert.deepEqual(useSettingsStore.getState().meetingDetectionIgnoredApps, valid);
  assert.deepEqual(snapshots[0].meetingDetectionIgnoredApps, valid);
});

test("malformed ignored apps from another window are dropped", async (t) => {
  const storageListeners = [];
  const { storage, useSettingsStore } = await startSettings(t, { storageListeners });
  storageListeners.forEach((listener) =>
    listener({
      key: "meetingDetectionIgnoredApps",
      newValue: CORRUPT_IGNORED_APPS,
      storageArea: storage,
    })
  );
  assert.deepEqual(useSettingsStore.getState().meetingDetectionIgnoredApps, [
    { id: "orca.exe", name: "Orca" },
  ]);
});
