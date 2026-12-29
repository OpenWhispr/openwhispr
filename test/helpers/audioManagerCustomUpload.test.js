const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");

async function loadCustomManager(t, decode, settingsOverrides = {}) {
  const originalContext = globalThis.OfflineAudioContext;
  globalThis.OfflineAudioContext = class {
    decodeAudioData() {
      return decode();
    }
  };
  t.after(() => {
    if (originalContext === undefined) delete globalThis.OfflineAudioContext;
    else globalThis.OfflineAudioContext = originalContext;
  });
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-custom-upload-test-",
    settingsKey: "__customUploadSettings",
    settings: {
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: "https://stt.example.com/v1",
      cloudTranscriptionModel: "whisper-1",
      allowLocalFallback: false,
      ...settingsOverrides,
    },
  });
  return createManager({
    isProcessing: true,
    _processingCancellationGeneration: 0,
    _streamingCancellationGeneration: 0,
    _streamingStopPromise: null,
    _activeTranscriptionAbortController: null,
    _localSpeechGateState: null,
    getEffectiveSttLanguage: () => "auto",
    getTranscriptionModel: () => "whisper-1",
    getAPIKey: async () => "test-key",
    getTranscriptionEndpoint: () => "https://stt.example.com/v1/audio/transcriptions",
    getWhisperPrompt: () => null,
    isDictionaryEcho: () => false,
    processTranscription: async (text) => text,
    isReasoningAvailable: async () => false,
    onStateChange() {},
  });
}

function decodedAudio(frameCount = 8) {
  const samples = new Float32Array(frameCount);
  return { sampleRate: 16000, numberOfChannels: 1, getChannelData: () => samples };
}

test("custom dictation preserves the original when WAV would exceed the upload limit", async (t) => {
  const originalAudio = new Blob(["original recording"], { type: "audio/webm" });
  for (const { wavBytes, expectedType } of [
    { wavBytes: 60, expectedType: "audio/wav" },
    { wavBytes: 25 * 1024 * 1024, expectedType: "audio/wav" },
    { wavBytes: 25 * 1024 * 1024 + 2, expectedType: "audio/webm" },
  ]) {
    await t.test(`${wavBytes} byte WAV uploads as ${expectedType}`, async (t) => {
      const manager = await loadCustomManager(t, async () => decodedAudio((wavBytes - 44) / 2));
      let uploadedPart;
      t.mock.method(globalThis, "fetch", async (_url, init) => {
        uploadedPart = init.body.get("file");
        return new Response(JSON.stringify({ text: "transcribed" }), { status: 200 });
      });

      const result = await manager.processWithOpenAIAPI(originalAudio);

      assert.equal(result.text, "transcribed");
      assert.equal(uploadedPart.type, expectedType);
      assert.equal(uploadedPart.name, expectedType === "audio/wav" ? "audio.wav" : "audio.webm");
      if (expectedType === "audio/webm") {
        assert.deepEqual(await uploadedPart.arrayBuffer(), await originalAudio.arrayBuffer());
      } else {
        assert.equal(uploadedPart.size, wavBytes);
        assert.equal(await uploadedPart.slice(0, 4).text(), "RIFF");
      }
    });
  }
});

for (const conversionFails of [false, true]) {
  test(`cancelled conversion cannot upload or replace a newer request (${conversionFails ? "failure" : "success"})`, async (t) => {
    const conversionStarted = deferred();
    const finishConversion = deferred();
    let decodeCalls = 0;
    const manager = await loadCustomManager(t, async () => {
      if (++decodeCalls === 1) {
        conversionStarted.resolve();
        await finishConversion.promise;
        if (conversionFails) throw new Error("Cannot decode recording");
      }
      return decodedAudio();
    });
    const requestStarted = deferred();
    const requests = [];
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      requests.push(init);
      requestStarted.resolve();
      if (requests.length > 1) {
        return new Response(JSON.stringify({ text: "cancelled recording" }), { status: 200 });
      }
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(new DOMException("Cancelled", "AbortError"))
        );
      });
    });
    const firstRun = manager.processAudio(new Blob(["first"], { type: "audio/webm" }));
    await conversionStarted.promise;
    assert.equal(manager.cancelProcessing(), true);
    manager.isProcessing = true;
    const secondRun = manager.processAudio(new Blob(["second"], { type: "audio/webm" }));
    await requestStarted.promise;
    const secondController = manager._activeTranscriptionAbortController;

    finishConversion.resolve();
    await firstRun;
    const requestCount = requests.length;
    const currentController = manager._activeTranscriptionAbortController;
    manager.cancelProcessing();
    const secondRequestAborted = requests[0].signal.aborted;
    secondController.abort();
    await Promise.all([firstRun, secondRun]);

    assert.equal(requestCount, 1, "cancelled audio must not be uploaded");
    assert.equal(
      currentController,
      secondController,
      "the newer request must retain cancellation ownership"
    );
    assert.equal(secondRequestAborted, true);
  });
}

test("live dictation honors Custom opt-out and Self-Hosted opt-in without a 25 MB WAV cap", async (t) => {
  const originalAudio = new Blob(["original recording"], { type: "audio/webm" });

  await t.test("Custom opt-out skips WAV conversion and uploads WebM", async (t) => {
    let decoded = 0;
    const manager = await loadCustomManager(
      t,
      async () => {
        decoded += 1;
        return decodedAudio();
      },
      { customTranscriptionConvertToWav: false }
    );
    let uploadedPart;
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      uploadedPart = init.body.get("file");
      return new Response(JSON.stringify({ text: "custom raw" }), { status: 200 });
    });

    const result = await manager.processWithOpenAIAPI(originalAudio);
    assert.equal(result.text, "custom raw");
    assert.equal(decoded, 0);
    assert.equal(uploadedPart.type, "audio/webm");
    assert.equal(uploadedPart.name, "audio.webm");
  });

  await t.test(
    "Self-Hosted resolves from route.provider (not stale Custom) and keeps >25 MB WAV",
    async (t) => {
      const selfHostedBase = {
        transcriptionMode: "self-hosted",
        remoteTranscriptionUrl: "http://127.0.0.1:8178",
        remoteTranscriptionModel: "whisper-1",
        // Stale Custom provider must not force WAV conversion on Self-Hosted by default.
        cloudTranscriptionProvider: "custom",
      };

      let decoded = 0;
      const offManager = await loadCustomManager(
        t,
        async () => {
          decoded += 1;
          return decodedAudio();
        },
        selfHostedBase
      );
      let offPart;
      t.mock.method(globalThis, "fetch", async (_url, init) => {
        offPart = init.body.get("file");
        return new Response(JSON.stringify({ text: "self-hosted webm" }), { status: 200 });
      });

      const offResult = await offManager.processWithOpenAIAPI(originalAudio);
      assert.equal(offResult.text, "self-hosted webm");
      assert.equal(decoded, 0);
      assert.equal(offPart.type, "audio/webm");
      assert.equal(offPart.name, "audio.webm");

      const largeWavBytes = 25 * 1024 * 1024 + 64;
      const onManager = await loadCustomManager(
        t,
        async () => decodedAudio((largeWavBytes - 44) / 2),
        { ...selfHostedBase, remoteTranscriptionConvertToWav: true }
      );
      let onPart;
      t.mock.method(globalThis, "fetch", async (_url, init) => {
        onPart = init.body.get("file");
        return new Response(JSON.stringify({ text: "self-hosted wav" }), { status: 200 });
      });

      const onResult = await onManager.processWithOpenAIAPI(originalAudio);
      assert.equal(onResult.text, "self-hosted wav");
      assert.equal(onPart.type, "audio/wav");
      assert.equal(onPart.name, "audio.wav");
      assert.equal(onPart.size, largeWavBytes);
    }
  );
});

test("OpenRouter learns WAV only from a successful retry, then uses microphone PCM directly", async (t) => {
  const settings = {
    cloudTranscriptionProvider: "openrouter",
    cloudTranscriptionModel: "cohere/transcribe-2",
  };
  const decode = t.mock.fn(async () => decodedAudio());
  const manager = await loadCustomManager(t, decode, settings);
  manager.getTranscriptionModel = () => globalThis.__customUploadSettings.cloudTranscriptionModel;
  manager.getTranscriptionEndpoint = (route) => route.endpoint;
  const files = [];
  let accept = "audio/wav";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://openrouter.ai/api/v1/audio/transcriptions");
    const file = init.body.get("file");
    files.push(file);
    return file.type === accept
      ? Response.json({ text: "ok" })
      : Response.json(
          { error: { message: 'Unsupported audio format "webm" for this model' } },
          { status: 400 }
        );
  });
  const webm = new Blob(["original"], { type: "audio/webm;codecs=opus" });
  await manager.processWithOpenAIAPI(webm);
  assert.equal(await files[0].text(), "original");
  assert.equal(await files[1].slice(0, 4).text(), "RIFF");
  const rawWav = new Blob(["direct PCM"], { type: "audio/wav" });
  const result = await manager.processWithOpenAIAPI(webm, { rawWav });
  assert.equal(result.decodedRawWav, true);
  assert.equal(await files[2].text(), "direct PCM");
  assert.equal(decode.mock.callCount(), 1);

  accept = "audio/webm";
  globalThis.__customUploadSettings.cloudTranscriptionModel = "elevenlabs/scribe-v2";
  await manager.processWithOpenAIAPI(webm);
  globalThis.__customUploadSettings.cloudTranscriptionModel = settings.cloudTranscriptionModel;
  await manager.processWithOpenAIAPI(webm);
  await manager.processWithOpenAIAPI(webm);
  assert.deepEqual(
    files.map((f) => f.name),
    ["audio.webm", "audio.wav", "audio.wav", "audio.webm", "audio.wav", "audio.webm", "audio.webm"]
  );
});

test("Custom remembers the alternative for only that endpoint and leaves unrelated failures alone", async (t) => {
  const manager = await loadCustomManager(t, async () => decodedAudio());
  const sent = [];
  let status = 415;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const file = init.body.get("file");
    sent.push(file.type);
    if (status === 415 && file.type === "audio/webm") return Response.json({ text: "ok" });
    return Response.json(
      { error: { message: status === 400 ? "Invalid prompt" : "Unsupported audio format" } },
      { status }
    );
  });
  const audio = new Blob(["voice"], { type: "audio/webm" });
  await manager.processWithOpenAIAPI(audio);
  await manager.processWithOpenAIAPI(audio);
  globalThis.__customUploadSettings.cloudTranscriptionBaseUrl = "https://other.example.com/v1";
  await manager.processWithOpenAIAPI(audio);
  assert.deepEqual(sent, ["audio/wav", "audio/webm", "audio/webm", "audio/wav", "audio/webm"]);
  for (status of [400, 401, 402, 403, 413, 429, 500]) {
    sent.length = 0;
    await assert.rejects(manager.processWithOpenAIAPI(audio));
    assert.deepEqual(sent, ["audio/webm"]);
  }
});

test("a failed fallback names both formats and the model, without changing the next attempt", async (t) => {
  const manager = await loadCustomManager(t, async () => decodedAudio(), {
    customTranscriptionConvertToWav: false,
  });
  const sent = [];
  let second = 415;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const file = init.body.get("file");
    sent.push(file.type);
    return file.type === "audio/webm"
      ? new Response("Meta transcription requires WAV audio (input is not a RIFF/WAVE container)", {
          status: 400,
        })
      : new Response("Error", { status: second });
  });
  const audio = new Blob(["test"], { type: "audio/webm" });
  await assert.rejects(manager.processWithOpenAIAPI(audio), {
    code: "UNSUPPORTED_AUDIO_FORMAT",
    messageKey: "transcription.audioFormat.rejected",
    messageParams: { model: "whisper-1" },
    message: /whisper-1.*WebM.*16 kHz mono WAV/,
  });
  second = 401;
  await assert.rejects(manager.processWithOpenAIAPI(audio), { code: "PROVIDER_AUTH_FAILED" });
  assert.deepEqual(sent, ["audio/webm", "audio/wav", "audio/webm", "audio/wav"]);
});

test("a rejected WebM never gets resent when WAV conversion fails or exceeds the limit", async (t) => {
  let oversized = false;
  const manager = await loadCustomManager(
    t,
    async () => {
      if (oversized) return decodedAudio(13 * 1024 * 1024);
      throw new Error("bad audio");
    },
    { customTranscriptionConvertToWav: false }
  );
  const send = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response("Provider could not process the audio input (unsupported or malformed audio)", {
        status: 400,
      })
  );
  const original = new Blob(["voice"], { type: "audio/webm" });
  await assert.rejects(manager.processWithOpenAIAPI(original), { code: "AUDIO_CONVERSION_FAILED" });
  oversized = true;
  await assert.rejects(manager.processWithOpenAIAPI(original), {
    code: "PROVIDER_PAYLOAD_TOO_LARGE",
  });
  assert.equal(send.mock.callCount(), 2);
});
