const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

// A realtime-only BYOK provider reaches the batch path only when streaming was
// skipped (no key) — the route guard must speak first, because the key read
// that used to run ahead of it falls into the OpenAI branch and blames a key
// the provider never uses.

function loadManager(t) {
  return loadAudioManager(t, {
    cachePrefix: "openwhispr-batch-route-guard-test-",
    settingsKey: "__batchRouteGuardSettings",
  });
}

function setSettings(overrides = {}) {
  globalThis.__batchRouteGuardSettings = {
    useLocalWhisper: false,
    transcriptionMode: "providers",
    remoteTranscriptionUrl: "",
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "deepgram",
    cloudTranscriptionModel: "nova-3",
    deepgramApiKey: "",
    openaiApiKey: "",
    allowLocalFallback: false,
    preferredLanguage: "en",
    customDictionary: [],
    ...overrides,
  };
}

const audioBlob = () => new Blob([new Uint8Array(1600)], { type: "audio/webm" });

test("batch dictation on a keyless realtime-only provider reports the missing key, not OpenAI's", async (t) => {
  const { createManager } = await loadManager(t);
  const manager = createManager();
  setSettings();
  let openAiKeyReads = 0;
  globalThis.window.electronAPI.getOpenAIKey = async () => {
    openAiKeyReads += 1;
    return "";
  };

  await assert.rejects(manager.processWithOpenAIAPI(audioBlob()), (error) => {
    assert.equal(error.code, "API_KEY_MISSING");
    assert.equal(error.messageKey, "hooks.audioRecording.errorDescriptions.providerKeyMissing");
    assert.doesNotMatch(error.message, /OpenAI/);
    return true;
  });
  assert.equal(openAiKeyReads, 0, "the route guard runs before any key read");
});

test("batch dictation on a keyed realtime-only provider fails closed on the transport", async (t) => {
  const { createManager } = await loadManager(t);
  const manager = createManager();
  setSettings({ deepgramApiKey: "dg-test" });
  globalThis.window.electronAPI.getOpenAIKey = async () => {
    throw new Error("must not read the OpenAI key");
  };

  await assert.rejects(manager.processWithOpenAIAPI(audioBlob()), (error) => {
    assert.equal(error.code, "STREAMING_ONLY_PROVIDER");
    assert.equal(error.messageKey, "hooks.audioRecording.errorDescriptions.streamingOnlyProvider");
    return true;
  });
});

for (const savedKey of ["assemblyai-test", null]) {
  test(`first AssemblyAI Dictation before key hydration ${savedKey ? "uses the saved key" : "reports a missing key"}`, async (t) => {
    const { createManager, window } = await loadManager(t);
    setSettings({
      cloudTranscriptionProvider: "assemblyai",
      cloudTranscriptionModel: "dictation",
      assemblyaiApiKey: "",
    });
    const keyRead = t.mock.fn(async () => savedKey);
    window.electronAPI.getAssemblyAIKey = keyRead;
    const proxy = t.mock.fn(async () => ({ text: "First dictation." }));
    window.electronAPI.proxyAssemblyAiTranscription = proxy;
    const manager = createManager({
      processTranscription: async (text) => text,
      isReasoningAvailable: async () => false,
    });

    const result = manager.processWithOpenAIAPI(audioBlob());
    if (savedKey) {
      assert.equal((await result).text, "First dictation.");
      assert.equal(proxy.mock.callCount(), 1);
    } else {
      await assert.rejects(result, {
        code: "API_KEY_MISSING",
        messageKey: "hooks.audioRecording.errorDescriptions.providerKeyMissing",
      });
      assert.equal(proxy.mock.callCount(), 0);
    }
    assert.equal(keyRead.mock.callCount(), 1);
  });
}

// Main raises the same error for Retry and Upload, so one missing key shows one card.
test("ElevenLabs dictation without a key reports the classified missing-key error", async (t) => {
  const { createManager, window } = await loadManager(t);
  setSettings({
    cloudTranscriptionProvider: "elevenlabs",
    cloudTranscriptionModel: "scribe_v3",
    elevenlabsApiKey: "",
  });
  window.electronAPI.getElevenlabsKey = async () => null;
  const proxy = t.mock.fn(async () => ({ text: "late", acceptedKeyterms: [] }));
  window.electronAPI.proxyElevenlabsTranscription = proxy;

  await assert.rejects(createManager().processWithOpenAIAPI(audioBlob()), {
    code: "API_KEY_MISSING",
    messageKey: "hooks.audioRecording.errorDescriptions.providerKeyMissing",
    settingsTarget: "speechToText",
  });
  assert.equal(proxy.mock.callCount(), 0);
});

for (const [localProvider, ipc] of [
  ["whisper", "transcribeLocalWhisper"],
  ["nvidia", "transcribeLocalParakeet"],
]) {
  test(`Escape during ${localProvider} prevents a later AssemblyAI cloud fallback`, async (t) => {
    const { createManager, window } = await loadManager(t);
    setSettings({
      useLocalWhisper: true,
      transcriptionMode: "local",
      localTranscriptionProvider: localProvider,
      whisperModel: "base",
      allowOpenAIFallback: true,
      cloudTranscriptionProvider: "assemblyai",
      cloudTranscriptionModel: "dictation",
      assemblyaiApiKey: "fixture",
    });
    const started = Promise.withResolvers();
    const local = Promise.withResolvers();
    window.electronAPI[ipc] = () => {
      started.resolve();
      return local.promise;
    };
    const proxy = t.mock.fn(async () => ({ text: "cloud result" }));
    window.electronAPI.proxyAssemblyAiTranscription = proxy;
    const manager = createManager({
      isProcessing: true,
      _streamingCancellationGeneration: 0,
      onError: t.mock.fn(),
      onTranscriptionComplete: t.mock.fn(),
    });
    const completed = manager.processAudio(audioBlob());
    await Promise.race([
      started.promise,
      completed.then(() => assert.fail("Local transcription did not start")),
    ]);
    assert.equal(manager.cancelProcessing(), true);
    local.resolve({ success: false, error: "worker failed" });
    await completed;
    assert.equal(proxy.mock.callCount(), 0);
    assert.equal(manager.onTranscriptionComplete.mock.callCount(), 0);
    assert.equal(manager.onError.mock.callCount(), 0);
  });
}
