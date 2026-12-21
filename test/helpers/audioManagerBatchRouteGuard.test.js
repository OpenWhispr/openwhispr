const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

// A realtime-only BYOK provider reaches the batch path only when streaming was
// skipped (no key) — the route guard must speak first, because the key read
// that used to run ahead of it falls into the OpenAI branch and blames a key
// the provider never uses.

async function loadManager(t) {
  const harness = await loadAudioManager(t, {
    cachePrefix: "openwhispr-batch-route-guard-test-",
    settingsKey: "__batchRouteGuardSettings",
  });
  const { usePolicyStore } = await harness.vite.ssrLoadModule("/stores/policyStore.ts");
  return { ...harness, usePolicyStore };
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

for (const provider of ["openai", "groq"]) {
  for (const restriction of ["mode", "provider"]) {
    for (const stage of ["key loading", "request", "response body", "postprocessing"]) {
      test(`batch policy revocation during ${stage} stops ${provider} ${restriction}`, async (t) => {
        const { createManager, usePolicyStore, window } = await loadManager(t);
        setSettings({
          cloudTranscriptionProvider: provider,
          cloudTranscriptionModel: provider === "groq" ? "whisper-large-v3-turbo" : "whisper-1",
          allowLocalFallback: true,
        });
        const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
        usePolicyStore.setState({ status: "managed", policy, appVersion: "1.11.1" });
        const revoke = () => {
          const next = structuredClone(policy);
          if (restriction === "mode") next.transcription.allowedModes = ["local"];
          else next.transcription.allowedByokProviders = [];
          usePolicyStore.setState({ policy: next });
        };
        let fallbackCalls = 0;
        window.electronAPI.transcribeLocalWhisper = async () => {
          fallbackCalls++;
          return { success: true, text: "fallback output" };
        };
        const manager = createManager({
          getWhisperPrompt: () => null,
          shouldStreamTranscription: () => false,
          isDictionaryEcho: () => false,
          isReasoningAvailable: async () => false,
          getAPIKey: async () => {
            if (stage === "key loading") revoke();
            return "saved-key";
          },
          processTranscription: async (text) => {
            if (stage === "postprocessing") revoke();
            return text;
          },
        });
        let requestSignal;
        const request = t.mock.method(globalThis, "fetch", async (_url, init) => {
          requestSignal = init.signal;
          if (stage === "request") {
            await Promise.resolve();
            revoke();
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "Content-Type": "application/json" }),
            text: async () => {
              if (stage === "response body") revoke();
              return JSON.stringify({ text: "revoked output" });
            },
          };
        });
        await assert.rejects(manager.processWithOpenAIAPI(audioBlob()), { name: "AbortError" });
        assert.equal(request.mock.callCount(), stage === "key loading" ? 0 : 1);
        if (requestSignal) assert.equal(requestSignal.aborted, true);
        assert.equal(fallbackCalls, 0);
      });
    }
  }

  test(`batch policy updates retain permitted ${provider} requests`, async (t) => {
    const { createManager, usePolicyStore } = await loadManager(t);
    setSettings({
      cloudTranscriptionProvider: provider,
      cloudTranscriptionModel: provider === "groq" ? "whisper-large-v3-turbo" : "whisper-1",
    });
    const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
    usePolicyStore.setState({ status: "managed", policy, appVersion: "1.11.1" });
    const manager = createManager({
      getAPIKey: async () => "saved-key",
      getWhisperPrompt: () => null,
      shouldStreamTranscription: () => false,
      isDictionaryEcho: () => false,
      processTranscription: async (text) => text,
      isReasoningAvailable: async () => false,
    });
    let requestSignal;
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      requestSignal = init.signal;
      usePolicyStore.setState({
        policy: { ...policy, features: { ...policy.features, webSearchEnabled: false } },
      });
      return Response.json({ text: "permitted output" });
    });
    assert.equal((await manager.processWithOpenAIAPI(audioBlob())).text, "permitted output");
    assert.equal(requestSignal.aborted, false);
  });
}

for (const restriction of ["mode", "provider", "unrelated"]) {
  test(`proxied batch policy ${restriction} update during postprocessing fences xAI output`, async (t) => {
    const { createManager, usePolicyStore, window } = await loadManager(t);
    setSettings({
      cloudTranscriptionProvider: "xai",
      cloudTranscriptionModel: "grok-stt",
      allowLocalFallback: true,
    });
    const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
    usePolicyStore.setState({ status: "managed", policy, appVersion: "1.11.1" });
    const proxy = t.mock.fn(async () => ({ success: true, text: "provider output" }));
    window.electronAPI.proxyXaiTranscription = proxy;
    const fallback = t.mock.fn(async () => ({ success: true, text: "fallback output" }));
    window.electronAPI.transcribeLocalWhisper = fallback;
    const manager = createManager({
      getAPIKey: async () => "saved-key",
      getWhisperPrompt: () => null,
      getCustomDictionaryPromptTiers: () => [],
      getKeyterms: () => [],
      stripTrailingDictionaryEcho: (text) => text,
      isDictionaryEcho: () => false,
      isReasoningAvailable: async () => false,
      processTranscription: async (text) => {
        const next = structuredClone(policy);
        if (restriction === "mode") next.transcription.allowedModes = ["local"];
        else if (restriction === "provider") next.transcription.allowedByokProviders = [];
        else next.features.webSearchEnabled = false;
        usePolicyStore.setState({ policy: next });
        return text;
      },
    });
    const result = manager.processWithOpenAIAPI(audioBlob());
    if (restriction === "unrelated") assert.equal((await result).text, "provider output");
    else await assert.rejects(result, { name: "AbortError" });
    assert.equal(proxy.mock.callCount(), 1);
    assert.equal(fallback.mock.callCount(), 0);
  });
}

test("a verdict that is still loading doesn't stop a permitted BYOK transcription", async (t) => {
  const { createManager, usePolicyStore } = await loadManager(t);
  setSettings({ cloudTranscriptionProvider: "openai", cloudTranscriptionModel: "whisper-1" });
  const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
  usePolicyStore.setState({ status: "managed", policy, appVersion: "1.11.1" });
  const manager = createManager({
    getAPIKey: async () => "saved-key",
    getWhisperPrompt: () => null,
    shouldStreamTranscription: () => false,
    isDictionaryEcho: () => false,
    processTranscription: async (text) => text,
    isReasoningAvailable: async () => false,
  });
  let requestSignal;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requestSignal = init.signal;
    // A rotated token's verdict on its way, as main broadcasts it.
    usePolicyStore.setState({ status: "loading", policy: null });
    return Response.json({ text: "permitted output" });
  });
  assert.equal((await manager.processWithOpenAIAPI(audioBlob())).text, "permitted output");
  assert.equal(requestSignal.aborted, false);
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

test("revoking only the AssemblyAI LLM after the rewrite prevents result delivery", async (t) => {
  const { createManager, usePolicyStore, window, vite } = await loadManager(t);
  const { assemblyAiPolicy, loadAssemblyAiDictationCatalog } = require("./harness/policyFixtures");
  await loadAssemblyAiDictationCatalog(vite);
  setSettings({
    cloudTranscriptionProvider: "assemblyai",
    cloudTranscriptionModel: "dictation",
    assemblyaiApiKey: "fixture",
    useCleanupModel: true,
    toneStyleEnabled: false,
    customPrompts: { cleanup: "" },
    snippets: [],
  });
  usePolicyStore.setState(assemblyAiPolicy(true, true));
  const finalizing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  window.electronAPI.proxyAssemblyAiTranscription = async () => ({
    text: "uh hello",
    cleanedText: "Hello.",
  });
  const manager = createManager({
    isReasoningAvailable: async () => false,
    finalizeChineseScript: async (text) => {
      finalizing.resolve(text);
      await finish.promise;
      return text;
    },
  });
  const result = manager.processWithOpenAIAPI(audioBlob());
  assert.equal(await finalizing.promise, "Hello.");
  usePolicyStore.setState(assemblyAiPolicy(true, false));
  finish.resolve();
  await assert.rejects(result, { name: "AbortError" });
});

test("FonadaLabs dictation uses the saved key and v3 multipart fields", async (t) => {
  const { createManager } = await loadManager(t);
  const manager = createManager();
  setSettings({
    cloudTranscriptionProvider: "fonadalabs",
    cloudTranscriptionModel: "kapture_v3_1",
    fonadalabsApiKey: "test-key",
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, init });
    return Response.json({ text: "dictated text" });
  });
  // This test covers the V3 request shape. WebM conversion needs browser Web
  // Audio and is covered separately by the audio-container tests.
  const wavBlob = new Blob([new Uint8Array(1600)], { type: "audio/wav" });
  const result = await manager.processWithOpenAIAPI(wavBlob);
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(String(url), "https://api.fonada.ai/v3/asr/transcribe");
  assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-key");
  assert.deepEqual([...init.body.keys()], ["file", "language_id"]);
  assert.equal(init.body.get("language_id"), "en");
  assert.equal(result.text, "dictated text");
});
