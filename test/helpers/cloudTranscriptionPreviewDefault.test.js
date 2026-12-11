const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { REALTIME_TOKEN_PROVIDERS } = require("../../src/helpers/realtimeTokenProviders");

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

test("gemini-realtime token provider forwards supportsLivePartials and preserves compatibility with older API responses", async () => {
  const streamingToken = await REALTIME_TOKEN_PROVIDERS["gemini-realtime"](
    {
      postServerToken: async () => ({
        token: "gw-token-live",
        websocketUrl: "wss://gw.openwhispr.com/v1/gemini/live",
        model: "gemini-transcribe-live-1",
        routedBackend: "vertex-gemini-live",
        supportsLivePartials: true,
        cleanup: true,
        cleanupModel: "gemma-4-31b",
      }),
    },
    { mode: "openwhispr", purpose: "dictation", gatewayVersion: 1, language: "nl" },
    1
  );
  assert.equal(streamingToken.supportsLivePartials, true);
  assert.equal(streamingToken.routedBackend, "vertex-gemini-live");

  const batchedToken = await REALTIME_TOKEN_PROVIDERS["gemini-realtime"](
    {
      postServerToken: async () => ({
        token: "gw-token-batch",
        websocketUrl: "wss://gw.openwhispr.com/v1/gemini/live",
        model: "gpt-transcribe",
        routedBackend: "openai-gpt-transcribe",
        supportsLivePartials: false,
        cleanup: true,
      }),
    },
    { mode: "openwhispr", purpose: "dictation", gatewayVersion: 1, language: "ru" },
    1
  );
  assert.equal(batchedToken.supportsLivePartials, false);
  assert.equal(batchedToken.routedBackend, "openai-gpt-transcribe");

  const legacyServerToken = await REALTIME_TOKEN_PROVIDERS["gemini-realtime"](
    {
      postServerToken: async () => ({
        token: "gw-token-legacy",
        websocketUrl: "wss://gw.openwhispr.com/v1/gemini/live",
        model: "gpt-transcribe",
        routedBackend: "openai-gpt-transcribe",
        cleanup: false,
      }),
    },
    { mode: "openwhispr", purpose: "dictation", gatewayVersion: 1, language: "ru" },
    1
  );
  assert.equal("supportsLivePartials" in legacyServerToken, false);
  assert.equal(legacyServerToken.routedBackend, "openai-gpt-transcribe");
});
