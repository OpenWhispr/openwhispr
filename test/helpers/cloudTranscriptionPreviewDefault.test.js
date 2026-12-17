const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function loadSettingsWithStorage(t, initialStorage = {}) {
  const { storage } = installBrowserGlobals(t, {
    initialStorage: { customDictionary: '["OpenWhispr"]', ...initialStorage },
    window: {
      electronAPI: {
        getOpenAIKey: async () => "",
        setDictionary: async () => {},
        syncNotificationPreferences: async () => {},
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-preview-default-test-",
  });
  const { initializeTranscriptionPreviewDefault, useSettingsStore } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  return { storage, initializeTranscriptionPreviewDefault, useSettingsStore };
}

test("showTranscriptionPreview defaults on for fresh installs and can be toggled off", async (t) => {
  const { storage, useSettingsStore } = await loadSettingsWithStorage(t, {});
  assert.equal(storage.getItem("showTranscriptionPreview"), "true");
  assert.equal(useSettingsStore.getState().showTranscriptionPreview, true);

  useSettingsStore.getState().setShowTranscriptionPreview(false);
  assert.equal(storage.getItem("showTranscriptionPreview"), "false");
  assert.equal(useSettingsStore.getState().showTranscriptionPreview, false);
});

test("showTranscriptionPreview defaults off for existing installs that completed onboarding", async (t) => {
  const { storage, useSettingsStore } = await loadSettingsWithStorage(t, {
    onboardingCompleted: "true",
  });
  assert.equal(storage.getItem("showTranscriptionPreview"), "false");
  assert.equal(useSettingsStore.getState().showTranscriptionPreview, false);
});

test("showTranscriptionPreview preserves an existing user's explicit preference", async (t) => {
  const { storage, initializeTranscriptionPreviewDefault, useSettingsStore } =
    await loadSettingsWithStorage(t, {
      onboardingCompleted: "true",
      showTranscriptionPreview: "true",
    });
  initializeTranscriptionPreviewDefault();
  assert.equal(storage.getItem("showTranscriptionPreview"), "true");
  assert.equal(useSettingsStore.getState().showTranscriptionPreview, true);
});
