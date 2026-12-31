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
      recordingQuietStopMinutes: "5",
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
      recordingQuietStopMinutes: 5,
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

test("the quiet limit is saved, sent to main, and kept to the offered choices", async (t) => {
  const storageListeners = [];
  const sent = [];
  const { storage, useSettingsStore } = await startSettings(t, {
    initialStorage: { recordingQuietStopMinutes: "7" },
    storageListeners,
    syncNotificationPreferences: async (prefs) => {
      sent.push(prefs);
    },
  });
  assert.equal(sent[0].recordingQuietStopMinutes, 0, "a hand-edited value reads as off");
  sent.length = 0;

  useSettingsStore.getState().setRecordingQuietStopMinutes(10);
  assert.equal(storage.getItem("recordingQuietStopMinutes"), "10");
  assert.deepEqual(sent, [{ recordingQuietStopMinutes: 10 }]);

  const emit = (newValue) =>
    storageListeners.forEach((listener) =>
      listener({ key: "recordingQuietStopMinutes", newValue, storageArea: storage })
    );
  emit("30");
  assert.equal(useSettingsStore.getState().recordingQuietStopMinutes, 30);
  emit("999");
  assert.equal(useSettingsStore.getState().recordingQuietStopMinutes, 0);
  assert.equal(sent.length, 1);
});
