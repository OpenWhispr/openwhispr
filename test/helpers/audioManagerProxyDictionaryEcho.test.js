const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");
const { ELEVENLABS_KEYTERM_REFUSALS } = require("./harness/elevenLabsAnswers");
const { transcribeWithElevenLabs } = require("../../src/helpers/elevenLabsTranscription");

// #2581 through the proxied providers: a model recites the dictionary in the
// order it was sent, so each recital is recognised only against the list in its
// own sent order.

const SPEECH = "We agreed to ship the release on Friday after the review.";

const PROVIDERS = {
  tinfoil: "proxyTinfoilTranscription",
  mistral: "proxyMistralTranscription",
  xai: "proxyXaiTranscription",
  gemini: "proxyGeminiTranscription",
  sarvam: "proxySarvamTranscription",
  elevenlabs: "proxyElevenlabsTranscription",
};

const KEYTERM_PROVIDERS = ["xai", "gemini", "elevenlabs"];

async function setUp(t) {
  const loaded = await loadAudioManager(t, {
    cachePrefix: "openwhispr-proxy-dictionary-echo-",
    settingsKey: "__proxyDictionaryEchoSettings",
  });
  const transcribe = async (
    provider,
    text,
    {
      customDictionary = ["Piha", "Biscuit"],
      rejectHints = false,
      allowLocalFallback = false,
      model = provider === "mistral" ? "voxtral-mini-latest" : "model",
    } = {}
  ) => {
    loaded.setSettings({
      useLocalWhisper: false,
      allowLocalFallback,
      cloudTranscriptionProvider: provider,
      transcriptionMode: "providers",
      customDictionary,
      snippets: [],
    });
    let payload;
    const submittedKeyterms = [];
    loaded.window.electronAPI[PROVIDERS[provider]] = async (data) => {
      payload = data;
      if (typeof text !== "string") return text;
      if (provider !== "elevenlabs") return { text };
      return transcribeWithElevenLabs({ ...data, apiKey: "fixture" }, async (_url, init) => {
        const terms = init.body.getAll("keyterms");
        submittedKeyterms.push(terms);
        if (rejectHints && terms.length) {
          return Response.json(ELEVENLABS_KEYTERM_REFUSALS[0], { status: 400 });
        }
        return Response.json({ text });
      });
    };
    // The real getKeyterms and getWhisperPrompt build what each payload carries.
    const result = await loaded
      .createManager({
        getEffectiveSttLanguage: () => "auto",
        getTranscriptionModel: () => model,
        getAPIKey: async () => "test-key",
        shouldStreamTranscription: () => false,
        processTranscription: async (value) => value,
        isReasoningAvailable: async () => false,
      })
      .processWithOpenAIAPI(new Blob([new ArrayBuffer(8)], { type: "audio/webm" }), {});
    return { result, payload, submittedKeyterms };
  };
  return { transcribe };
}

const FOUR_TERMS = ["Piha", "Biscuit", "Qdrant", "Zentrum"];
const SENT_ORDER = "Piha, Biscuit, Qdrant, Zentrum.";
const OUT_OF_ORDER = "Zentrum, Qdrant, Piha, Biscuit.";

test("Sarvam preserves a spoken keyterm and filters recitals only of terms sent", async (t) => {
  const { transcribe } = await setUp(t);
  const v4 = { model: "saaras:v4", customDictionary: ["PhonePe"] };
  const single = await transcribe("sarvam", "PhonePe.", v4);
  assert.equal(single.result.rawText, "PhonePe.");
  assert.deepEqual(single.payload.keyterms, ["PhonePe"]);

  const terms = { ...v4, customDictionary: ["PhonePe", "Razorpay"] };
  await assert.rejects(transcribe("sarvam", "PhonePe, Razorpay.", terms), {
    code: "DICTIONARY_ECHO",
  });
  const tail = await transcribe("sarvam", `${SPEECH} PhonePe, Razorpay.`, terms);
  assert.equal(tail.result.rawText, SPEECH);

  const tooLong = ["a".repeat(65), "b".repeat(65)];
  const unsent = await transcribe("sarvam", tooLong.join(", "), {
    ...v4,
    customDictionary: [...tooLong, "Bengaluru"],
  });
  assert.deepEqual(unsent.payload.keyterms, ["Bengaluru"]);
  assert.equal(unsent.result.rawText, tooLong.join(", "));

  const v3 = await transcribe("sarvam", "PhonePe, Razorpay.", {
    ...terms,
    model: "saaras:v3",
  });
  assert.equal(v3.payload.keyterms, undefined);
  assert.equal(v3.result.rawText, "PhonePe, Razorpay.");
});

test("Scribe dictation filters echoes only against hints accepted with the transcript", async (t) => {
  const { transcribe } = await setUp(t);
  const phrase = "take one tablet by mouth daily";
  const dictation = await transcribe("elevenlabs", phrase, {
    customDictionary: ["OpenWhispr", phrase],
  });
  assert.deepEqual(dictation.submittedKeyterms, [["OpenWhispr"]]);
  assert.equal(dictation.result.rawText, phrase);

  const stripped = await transcribe("elevenlabs", `${SPEECH} Piha, Biscuit.`, {
    customDictionary: [phrase, "Piha", "Biscuit"],
  });
  assert.equal(stripped.result.rawText, SPEECH);

  const normalized = await transcribe("elevenlabs", "Los Angeles County.", {
    customDictionary: [
      "OpenWhispr",
      "Los  Angeles County",
      "Qdrant",
      "Biscuit",
      "Zentrum",
      "Dublin",
    ],
  });
  assert.equal(normalized.result.rawText, "Los Angeles County.");

  for (const text of ["Piha, Biscuit.", `${SPEECH} Piha, Biscuit.`]) {
    const retried = await transcribe("elevenlabs", text, { rejectHints: true });
    assert.deepEqual(retried.submittedKeyterms, [["Piha", "Biscuit"], []]);
    assert.equal(retried.result.rawText, text);
  }

  // A result that names no accepted keyterms is filtered against none.
  const unnamed = await transcribe("elevenlabs", { text: `${SPEECH} Piha, Biscuit.` });
  assert.equal(unnamed.result.rawText, `${SPEECH} Piha, Biscuit.`);
});

test("Scribe keeps dictation that uses only one accepted keyterm", async (t) => {
  const { transcribe } = await setUp(t);
  const phrase = "review the draft today";
  const customDictionary = [phrase, "take one tablet by mouth daily"];
  for (const extra of [[], ["Qdrant"]]) {
    for (const text of [
      "Review the draft.",
      "Review the draft today.",
      "Review, review the draft today.",
    ]) {
      const { result, submittedKeyterms } = await transcribe("elevenlabs", text, {
        customDictionary: [...customDictionary, ...extra],
      });
      assert.deepEqual(submittedKeyterms, [[phrase, ...extra]]);
      assert.equal(result.text, text);
      assert.equal(result.rawText, text);
    }
  }

  const dictation = await transcribe("elevenlabs", "Los Angeles County.", {
    customDictionary: ["Los Angeles", "County", "Los Angeles County"],
  });
  assert.equal(dictation.result.rawText, "Los Angeles County.");

  await assert.rejects(transcribe("elevenlabs", "Piha, Biscuit."), {
    code: "DICTIONARY_ECHO",
  });
});

test("Scribe receives exact-limit dictionary terms and drops longer originals", async (t) => {
  const { transcribe } = await setUp(t);
  const valid = "a".repeat(50);
  const tooLong = "b".repeat(51);
  const wide = "𠮷".repeat(50);
  const { submittedKeyterms } = await transcribe("elevenlabs", SPEECH, {
    customDictionary: [valid, tooLong, wide],
  });
  assert.deepEqual(submittedKeyterms, [[valid, wide]]);
});

test("Scribe's no-speech IPC result bypasses local fallback", async (t) => {
  const { transcribe } = await setUp(t);
  const silence = { code: "NO_SPEECH_DETECTED", error: "No speech detected in audio" };
  await assert.rejects(transcribe("elevenlabs", silence, { allowLocalFallback: true }), {
    code: silence.code,
    message: silence.error,
  });
});

test("cancelling while Scribe audio is read never starts the IPC upload", async (t) => {
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-scribe-cancel-",
    settingsKey: "__scribeCancelSettings",
    settings: { transcriptionMode: "providers", cloudTranscriptionProvider: "elevenlabs" },
  });
  const upload = t.mock.fn(async () => ({ text: "late", acceptedKeyterms: [] }));
  window.electronAPI.proxyElevenlabsTranscription = upload;
  const manager = createManager({
    isProcessing: true,
    getAPIKey: async () => "fixture",
    getTranscriptionModel: () => "scribe_v3",
  });
  const reading = deferred();
  const bytes = deferred();
  const audio = new Blob(["sample"], { type: "audio/webm" });
  t.mock.method(audio, "arrayBuffer", () => {
    reading.resolve();
    return bytes.promise;
  });
  const pending = manager.processWithOpenAIAPI(audio);
  await reading.promise;
  assert.equal(manager.cancelProcessing(), true);
  bytes.resolve(new ArrayBuffer(6));
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(upload.mock.callCount(), 0);
});

test("keyterm providers drop a recital in the order they sent", async (t) => {
  const { transcribe } = await setUp(t);
  const options = { customDictionary: FOUR_TERMS };

  for (const provider of KEYTERM_PROVIDERS) {
    await t.test(provider, async () => {
      const { result, payload } = await transcribe(provider, `${SPEECH} ${SENT_ORDER}`, options);
      assert.deepEqual(payload.keyterms, FOUR_TERMS);
      assert.equal(result.success, true);
      assert.equal(result.rawText, SPEECH);
    });
  }
});

test("Mistral drops a recital in the order of its contextBias", async (t) => {
  const { transcribe } = await setUp(t);
  const options = { customDictionary: FOUR_TERMS };

  const { result, payload } = await transcribe("mistral", `${SPEECH} ${SENT_ORDER}`, options);

  assert.deepEqual(payload.contextBias, FOUR_TERMS);
  assert.equal(result.rawText, SPEECH);
  await assert.rejects(transcribe("mistral", SENT_ORDER, options), { code: "DICTIONARY_ECHO" });
  const spoken = await transcribe("mistral", OUT_OF_ORDER, options);
  assert.equal(spoken.result.rawText, OUT_OF_ORDER);
});

test("Mistral checks the 100 context-bias tokens actually sent", async (t) => {
  const { transcribe } = await setUp(t);
  const customDictionary = Array.from({ length: 150 }, (_, i) => `Term${i}`);
  const { payload } = await transcribe("mistral", SPEECH, { customDictionary });
  assert.deepEqual(payload.contextBias, customDictionary.slice(0, 100));
  await assert.rejects(
    transcribe("mistral", payload.contextBias.join(", "), { customDictionary }),
    {
      code: "DICTIONARY_ECHO",
    }
  );
});

test("a recital out of the sent order is left in the transcript", async (t) => {
  const { transcribe } = await setUp(t);

  const options = { customDictionary: FOUR_TERMS };

  const xai = await transcribe("xai", `${SPEECH} ${OUT_OF_ORDER}`, options);
  assert.equal(xai.result.rawText, `${SPEECH} ${OUT_OF_ORDER}`);

  const tinfoil = await transcribe("tinfoil", `${SPEECH} ${SENT_ORDER}`, options);
  assert.equal(tinfoil.payload.prompt, "Piha, Biscuit, Qdrant, Zentrum");
  assert.equal(tinfoil.result.rawText, SPEECH);
  const tinfoilOutOfOrder = await transcribe("tinfoil", `${SPEECH} ${OUT_OF_ORDER}`, options);
  assert.equal(tinfoilOutOfOrder.result.rawText, `${SPEECH} ${OUT_OF_ORDER}`);
});

test("keyterm providers preserve a spoken name and reject a recital of the same hints", async (t) => {
  const { transcribe } = await setUp(t);
  const customDictionary = ["General Hospital", "Massachusetts"];
  const name = "Massachusetts General Hospital.";

  for (const provider of KEYTERM_PROVIDERS) {
    await t.test(provider, async () => {
      await assert.rejects(
        transcribe(provider, "General Hospital, Massachusetts.", { customDictionary }),
        { code: "DICTIONARY_ECHO" }
      );
      const { result, payload } = await transcribe(provider, name, { customDictionary });
      assert.deepEqual(payload.keyterms, customDictionary);
      assert.equal(result.rawText, name);
      assert.equal(result.text, name);
    });
  }
});

test("keyterm providers treat a recital of every sent keyterm as an echo", async (t) => {
  const { transcribe } = await setUp(t);
  // More words than the Whisper window holds, all of them sent as keyterms.
  const customDictionary = [
    "Piha",
    "Biscuit",
    ...Array.from({ length: 60 }, (_, i) => `Termword${i}`),
  ];
  const recital = customDictionary.join(", ");

  for (const provider of KEYTERM_PROVIDERS) {
    await t.test(provider, async () => {
      const { payload } = await transcribe(provider, SPEECH, { customDictionary });
      assert.equal(payload.keyterms.length, 62);
      await assert.rejects(
        transcribe(provider, recital, { customDictionary }),
        /No audio detected/
      );
    });
  }
});

test("keyterm providers keep the personal-only echo check", async (t) => {
  const { transcribe } = await setUp(t);

  for (const provider of KEYTERM_PROVIDERS) {
    await t.test(provider, async () => {
      await assert.rejects(transcribe(provider, "Piha, Biscuit."), /No audio detected/);
      const speech = await transcribe(provider, `${SPEECH} Piha`);
      assert.equal(speech.result.rawText, `${SPEECH} Piha`);
    });
  }
});
