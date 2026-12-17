const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

async function loadManager(t) {
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-streaming-routing-test-",
    settingsKey: "__streamingRoutingSettings",
  });
  return createManager();
}

function setSettings(overrides = {}) {
  globalThis.__streamingRoutingSettings = {
    useLocalWhisper: false,
    transcriptionMode: "providers",
    remoteTranscriptionUrl: "",
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "openai",
    cloudTranscriptionModel: "gpt-4o-mini-transcribe",
    openaiApiKey: "sk-test",
    ...overrides,
  };
}

test("BYOK OpenAI realtime transcription streams", async (t) => {
  const manager = await loadManager(t);
  setSettings();

  assert.equal(manager.shouldUseStreaming(), true);
});

test("OpenAI dictation realtime requests identify the token provider", async (t) => {
  const manager = await loadManager(t);
  setSettings();
  const calls = [];
  globalThis.window.electronAPI.dictationRealtimeWarmup = async (options) => {
    calls.push(["warmup", options]);
    return { success: true };
  };
  globalThis.window.electronAPI.dictationRealtimeStart = async (options) => {
    calls.push(["start", options]);
    return { success: true };
  };

  const provider = manager.getStreamingProvider(manager.getStreamingProviderName());
  const options = {
    model: "gpt-4o-mini-transcribe",
    mode: "byok",
  };
  await provider.warmup(options);
  await provider.start(options);

  assert.deepEqual(calls, [
    ["warmup", { ...options, provider: "openai-realtime" }],
    ["start", { ...options, provider: "openai-realtime" }],
  ]);
});

test("Gemini's live model routes onto the gemini-streaming-* channels", async (t) => {
  const manager = await loadManager(t);
  setSettings({
    cloudTranscriptionProvider: "gemini",
    cloudTranscriptionModel: "gemini-3.5-transcribe-live",
    geminiApiKey: "gm-test",
  });
  const calls = [];
  globalThis.window.electronAPI.geminiStreamingWarmup = async (options) => {
    calls.push(["warmup", options]);
    return { success: true };
  };
  globalThis.window.electronAPI.geminiStreamingStart = async (options) => {
    calls.push(["start", options]);
    return { success: true };
  };

  assert.equal(manager.getStreamingProviderName(), "gemini");
  const provider = manager.getStreamingProvider("gemini");
  assert.equal(provider.finalizeAcknowledged, true);
  assert.equal(provider.preferStopTranscript, true);

  const options = { provider: "gemini", model: "gemini-3.5-transcribe-live", mode: "byok" };
  await provider.warmup(options);
  await provider.start(options);

  assert.deepEqual(calls, [
    ["warmup", options],
    ["start", options],
  ]);
});

test("Gemini streaming needs a streaming model and a key", async (t) => {
  const manager = await loadManager(t);
  const gemini = (overrides) =>
    setSettings({
      cloudTranscriptionProvider: "gemini",
      cloudTranscriptionModel: "gemini-3.5-transcribe-live",
      ...overrides,
    });

  gemini({ geminiApiKey: "gm-test" });
  assert.equal(manager.shouldUseStreaming(), true);

  gemini({ geminiApiKey: "" });
  assert.equal(manager.shouldUseStreaming(), false);

  // The batch Gemini model on the same provider stays on HTTP.
  gemini({ cloudTranscriptionModel: "gemini-3.5-transcribe", geminiApiKey: "gm-test" });
  assert.equal(manager.shouldUseStreaming(), false);
});

test("deepgram/assemblyai byok stream on the key alone, never on the batch path", async (t) => {
  const manager = await loadManager(t);

  for (const [provider, keyField, model] of [
    ["deepgram", "deepgramApiKey", "nova-3"],
    ["assemblyai", "assemblyaiApiKey", "universal-streaming-english"],
  ]) {
    setSettings({
      cloudTranscriptionProvider: provider,
      cloudTranscriptionModel: model,
      [keyField]: "stt-test",
    });
    assert.equal(manager.shouldUseStreaming(), true, provider);
    assert.equal(manager.getStreamingProviderName(), provider);

    setSettings({
      cloudTranscriptionProvider: provider,
      cloudTranscriptionModel: model,
      [keyField]: "",
    });
    assert.equal(manager.shouldUseStreaming(), false, `${provider} without a key`);
  }
});

test("new BYOK streaming models stream on their own key", async (t) => {
  const { createManager, vite } = await loadAudioManager(t, {
    cachePrefix: "registry-streaming-boundary-",
    settingsKey: "__streamingRoutingSettings",
  });
  const manager = createManager();
  const store = await vite.ssrLoadModule("/models/registryData.js");
  const data = structuredClone(store.getRegistryData());
  for (const provider of ["openai", "gemini"]) {
    data.transcriptionProviders
      .find((p) => p.id === provider)
      .models.push({
        id: `${provider}-future-live`,
        name: "Future",
        description: "Fixture",
        streaming: true,
      });
  }
  store.replaceRegistryData({ data, manifestVersion: store.getRegistryVersion() + 1 });
  for (const provider of ["openai", "gemini"]) {
    setSettings({
      cloudTranscriptionProvider: provider,
      cloudTranscriptionModel: `${provider}-future-live`,
      geminiApiKey: "test",
    });
    assert.equal(manager.shouldUseStreaming(), true, `${provider} BYOK`);
    assert.equal(
      manager.getStreamingProviderName(),
      provider === "openai" ? "openai-realtime" : "gemini"
    );
  }
});

test("explicit Orukeet custom endpoint uses PCM streaming without cloud login", async (t) => {
  const manager = await loadManager(t);
  setSettings({
    transcriptionMode: "self-hosted",
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionModel: "orukeet-v0.1.0",
    cloudTranscriptionBaseUrl: "https://example.com/v1",
    customTranscriptionApiKey: "test-key",
  });
  assert.equal(manager.shouldUseStreaming(), true);
  assert.equal(manager.getStreamingProviderName(), "hosted-stt");
  assert.equal(manager.getStreamingProvider("hosted-stt").finalizeAcknowledged, true);
  setSettings({
    transcriptionMode: "self-hosted",
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionModel: "whisper-1",
    remoteTranscriptionUrl: "https://example.com/v1",
  });
  assert.equal(manager.shouldUseStreaming(), false);
});

test("a missing streaming API still falls back to batch for every provider", async (t) => {
  const manager = await loadManager(t);
  setSettings();
  assert.deepEqual(
    manager.classifyStreamingStartResult(
      { success: false, code: "NO_API" },
      { useLocalWhisper: false }
    ),
    { needsFallback: true }
  );
  assert.equal(manager.streamingFallbackReason, undefined);
});
