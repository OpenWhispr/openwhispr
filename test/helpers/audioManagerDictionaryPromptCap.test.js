const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager: loadSharedAudioManager } = require("./harness/audioManager");

// Every case drives a prototype-only manager through the shared renderer
// harness; only the model, endpoint and dictionary prompt differ per case.
async function loadAudioManager(t, opts) {
  const loaded = await loadSharedAudioManager(t, opts);
  return {
    ...loaded,
    createManager: (overrides = {}) =>
      loaded.createManager({
        getEffectiveSttLanguage: () => "auto",
        getTranscriptionModel: () => "whisper-1",
        getAPIKey: async () => "test-key",
        getKeyterms: () => [],
        shouldStreamTranscription: () => false,
        isDictionaryEcho: () => false,
        processTranscription: async (text) => text,
        isReasoningAvailable: async () => false,
        ...overrides,
      }),
  };
}

// Captures the prompt field each transcription request actually sent.
function capturePrompts(t) {
  const originalFetch = globalThis.fetch;
  const prompts = [];
  globalThis.fetch = async (endpoint, init) => {
    prompts.push(init.body.get("prompt"));
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ text: "transcribed text" }),
    };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return prompts;
}

// A ~100-term custom dictionary, mirroring the 1633-char report in #CUS-49
// (1633 -> 899 at maxChars 900). The real getCustomDictionaryPrompt builds the
// prompt from it, so the joined string is what an uncut request would carry.
function buildLongDictionary(count = 100) {
  const words = [];
  for (let i = 0; i < count; i++) {
    words.push(`SpecializedTerm${String(i).padStart(3, "0")}`);
  }
  return words;
}

function buildLongDictionaryPrompt(count = 100) {
  return buildLongDictionary(count).join(", ");
}

test("custom dictionary prompt caps follow the provider's real limit", async (t) => {
  const { setSettings, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-dictionary-prompt-cap-test-",
    settingsKey: "__dictionaryPromptCapSettings",
  });

  const audioBlob = new Blob([new ArrayBuffer(8)], { type: "audio/webm" });
  const longPrompt = buildLongDictionaryPrompt();
  assert.ok(longPrompt.length > 1600, "fixture must exceed the historical 900-char cap");

  await t.test("gpt-4o-mini-transcribe sends the dictionary whole", async () => {
    setSettings({
      useLocalWhisper: false,
      allowLocalFallback: false,
      cloudTranscriptionProvider: "openai",
      customDictionary: buildLongDictionary(),
    });
    const prompts = capturePrompts(t);
    const manager = createManager({
      getTranscriptionModel: () => "gpt-4o-mini-transcribe",
      getTranscriptionEndpoint: () => "https://api.openai.com/v1/audio/transcriptions",
    });

    const result = await manager.processWithOpenAIAPI(audioBlob, {});
    assert.equal(result.success, true);
    assert.equal(prompts.length, 1);
    assert.equal(
      prompts[0],
      longPrompt,
      "16k-context transcribe models must not lose dictionary words to the Groq-era cap"
    );
  });

  await t.test("groq stays under its documented 896-char limit", async () => {
    setSettings({
      useLocalWhisper: false,
      allowLocalFallback: false,
      cloudTranscriptionProvider: "groq",
      customDictionary: buildLongDictionary(),
    });
    const prompts = capturePrompts(t);
    const manager = createManager({
      getTranscriptionModel: () => "whisper-large-v3-turbo",
      getTranscriptionEndpoint: () => "https://api.groq.com/openai/v1/audio/transcriptions",
    });

    await manager.processWithOpenAIAPI(audioBlob, {});
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].length <= 890, `groq prompt must stay capped, got ${prompts[0].length}`);
    assert.ok(longPrompt.startsWith(prompts[0]), "truncation must keep the head of the list");
    assert.equal(
      longPrompt[prompts[0].length],
      ",",
      "truncation must end on a whole dictionary entry"
    );
  });

  await t.test("groq caps multi-byte prompts by UTF-8 bytes", async () => {
    const cyrillicTerms = Array.from(
      { length: 50 },
      (_, i) => `СловникТермін${String(i).padStart(2, "0")}`
    );
    const fullPrompt = cyrillicTerms.join(", ");
    assert.ok(fullPrompt.length < 890 && Buffer.byteLength(fullPrompt, "utf8") > 896);

    setSettings({
      useLocalWhisper: false,
      allowLocalFallback: false,
      cloudTranscriptionProvider: "groq",
      customDictionary: cyrillicTerms,
    });
    const prompts = capturePrompts(t);
    const manager = createManager({
      getTranscriptionModel: () => "whisper-large-v3-turbo",
      getTranscriptionEndpoint: () => "https://api.groq.com/openai/v1/audio/transcriptions",
    });

    await manager.processWithOpenAIAPI(audioBlob, {});
    assert.equal(prompts.length, 1);
    assert.ok(Buffer.byteLength(prompts[0], "utf8") <= 890);
    assert.ok(fullPrompt.startsWith(prompts[0]));
    assert.equal(fullPrompt[prompts[0].length], ",");
  });

  await t.test("groq counts the script bias and the shared window in bytes", async () => {
    const { getChineseScriptPromptBias } = await import("../../src/utils/chineseScript.js");
    const bias = getChineseScriptPromptBias("simplified");
    const biasOverhead = Buffer.byteLength(bias, "utf8") + 1;
    const personal = Array.from({ length: 10 }, (_, i) => `个人术语${i}`);
    const space = Array.from({ length: 40 }, (_, i) => `团队术语${String(i).padStart(2, "0")}`);
    setSettings({
      useLocalWhisper: false,
      allowLocalFallback: false,
      cloudTranscriptionProvider: "groq",
      customDictionary: personal,
      sharedDictionaryHints: { space, workspace: [] },
    });
    const prompts = capturePrompts(t);
    const manager = createManager({
      getEffectiveSttLanguage: () => "zh-CN",
      getTranscriptionModel: () => "whisper-large-v3",
      getTranscriptionEndpoint: () => "https://api.groq.com/openai/v1/audio/transcriptions",
    });

    await manager.processWithOpenAIAPI(audioBlob, {});
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].startsWith(`${bias} `), "the script bias leads the prompt");
    const dictionary = prompts[0].slice(bias.length + 1);
    assert.ok(dictionary.endsWith(personal.join(", ")), "every personal word is kept, last");
    const sentShared = dictionary.split(", ").filter((word) => word.startsWith("团队"));
    assert.ok(sentShared.length > 0 && sentShared.length < space.length);
    assert.deepEqual(sentShared, space.slice(0, sentShared.length), "shared words in order");
    // Counted in characters, the 550 window would fill to Groq's whole 890 bytes.
    assert.ok(Buffer.byteLength(dictionary, "utf8") <= 550 - biasOverhead);
  });

  await t.test("a custom endpoint on api.groq.com is capped in bytes too", async () => {
    const terms = Array.from(
      { length: 50 },
      (_, i) => `СловникТермін${String(i).padStart(2, "0")}`
    );
    setSettings({
      useLocalWhisper: false,
      allowLocalFallback: false,
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: "https://api.groq.com/openai/v1",
      customDictionary: terms,
    });
    const prompts = capturePrompts(t);
    const manager = createManager({
      getTranscriptionModel: () => "whisper-large-v3",
      getTranscriptionEndpoint: () => "https://api.groq.com/openai/v1/audio/transcriptions",
    });

    await manager.processWithOpenAIAPI(audioBlob, {});
    assert.equal(prompts.length, 1);
    assert.ok(Buffer.byteLength(prompts[0], "utf8") <= 890);
    assert.ok(terms.join(", ").startsWith(prompts[0]), "whole terms from the head");
  });

  await t.test("whisper-1 keeps the ~224-token (900-char) cap", async () => {
    setSettings({
      useLocalWhisper: false,
      allowLocalFallback: false,
      cloudTranscriptionProvider: "openai",
      customDictionary: buildLongDictionary(),
    });
    const prompts = capturePrompts(t);
    const manager = createManager({
      getTranscriptionModel: () => "whisper-1",
      getTranscriptionEndpoint: () => "https://api.openai.com/v1/audio/transcriptions",
    });

    await manager.processWithOpenAIAPI(audioBlob, {});
    assert.equal(prompts.length, 1);
    assert.ok(
      prompts[0].length <= 900,
      `whisper-1 prompt must stay capped, got ${prompts[0].length}`
    );
    assert.ok(longPrompt.startsWith(prompts[0]), "truncation must keep the head of the list");
  });

  await t.test(
    "a self-hosted server with a free-text model name is treated as Whisper",
    async () => {
      setSettings({
        useLocalWhisper: false,
        allowLocalFallback: false,
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionBaseUrl: "https://stt.internal.example/v1",
        customDictionary: buildLongDictionary(),
      });
      const prompts = capturePrompts(t);
      // Self-hosted and custom endpoints take whatever model name the user typed;
      // most such servers are Whisper-family under a name that never says so.
      const manager = createManager({
        getTranscriptionModel: () => "Systran/faster-distil-large-v3",
        getTranscriptionEndpoint: () => "https://stt.internal.example/v1/audio/transcriptions",
      });

      await manager.processWithOpenAIAPI(audioBlob, {});
      assert.equal(prompts.length, 1);
      assert.ok(
        prompts[0].length <= 900,
        `an unrecognized model must not get the 4o budget, got ${prompts[0].length}`
      );
    }
  );

  await t.test("4o transcribe still gets a context guard on absurd lists", async () => {
    setSettings({
      useLocalWhisper: false,
      allowLocalFallback: false,
      cloudTranscriptionProvider: "openai",
      customDictionary: buildLongDictionary(700),
    });
    const hugePrompt = buildLongDictionaryPrompt(700); // ~13k chars
    assert.ok(hugePrompt.length > 12000);
    const prompts = capturePrompts(t);
    const manager = createManager({
      getTranscriptionModel: () => "gpt-4o-transcribe",
      getTranscriptionEndpoint: () => "https://api.openai.com/v1/audio/transcriptions",
    });

    await manager.processWithOpenAIAPI(audioBlob, {});
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].length <= 8000, `4o guard must hold, got ${prompts[0].length}`);
    assert.ok(prompts[0].length > 7000, "guard must be generous, not the Groq-era 900");
    assert.ok(hugePrompt.startsWith(prompts[0]), "truncation must keep the head of the list");
  });
});

test("local whisper caps custom dictionary prompts to 900 UTF-8 bytes and aligns echo checks", async (t) => {
  const { window, setSettings, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-dictionary-prompt-cap-local-test-",
    settingsKey: "__dictionaryPromptCapLocalSettings",
  });
  const audioBlob = new Blob([new ArrayBuffer(8)], { type: "audio/webm" });

  await t.test("caps huge ASCII dictionaries on term boundaries", async () => {
    const personal = buildLongDictionary(150);
    const fullPrompt = personal.join(", ");
    assert.ok(Buffer.byteLength(fullPrompt, "utf8") > 2000);
    setSettings({
      useLocalWhisper: true,
      localTranscriptionProvider: "whisper",
      customDictionary: personal,
    });

    const seen = [];
    window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
      seen.push(options.initialPrompt);
      return { success: true, text: "transcribed text" };
    };
    const manager = createManager();

    const result = await manager.processWithLocalWhisper(audioBlob, "base", {});
    assert.equal(result.success, true);
    assert.equal(seen.length, 1);
    assert.ok(Buffer.byteLength(seen[0], "utf8") <= 900);
    assert.ok(fullPrompt.startsWith(seen[0]));
    assert.equal(fullPrompt[seen[0].length], ",", "must cut cleanly between terms");
  });

  await t.test("caps huge German/multi-byte dictionaries by UTF-8 bytes", async () => {
    const germanTerms = Array.from(
      { length: 120 },
      (_, i) => `ÜberweisungStraßeÄpfel${String(i).padStart(3, "0")}`
    );
    const fullPrompt = germanTerms.join(", ");
    assert.ok(Buffer.byteLength(fullPrompt, "utf8") > 2500);
    setSettings({
      useLocalWhisper: true,
      localTranscriptionProvider: "whisper",
      customDictionary: germanTerms,
    });

    const seen = [];
    window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
      seen.push(options.initialPrompt);
      return { success: true, text: "transcribed text" };
    };
    const manager = createManager({ getEffectiveSttLanguage: () => "de" });

    await manager.processWithLocalWhisper(audioBlob, "base", {});
    assert.equal(seen.length, 1);
    assert.ok(Buffer.byteLength(seen[0], "utf8") <= 900);
    assert.ok(fullPrompt.startsWith(seen[0]));
    assert.equal(fullPrompt[seen[0].length], ",");
  });

  await t.test(
    "accounts for Chinese script bias overhead within the 900 UTF-8 byte cap",
    async () => {
      const { getChineseScriptPromptBias } = await import("../../src/utils/chineseScript.js");
      const bias = getChineseScriptPromptBias("simplified");
      const personal = Array.from(
        { length: 100 },
        (_, i) => `中文专业术语${String(i).padStart(3, "0")}`
      );
      setSettings({
        useLocalWhisper: true,
        localTranscriptionProvider: "whisper",
        customDictionary: personal,
      });

      const seen = [];
      window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
        seen.push(options.initialPrompt);
        return { success: true, text: "正常语音内容" };
      };
      const manager = createManager({ getEffectiveSttLanguage: () => "zh-CN" });

      await manager.processWithLocalWhisper(audioBlob, "base", {});
      assert.equal(seen.length, 1);
      assert.ok(seen[0].startsWith(`${bias} `), "script bias leads the prompt");
      assert.ok(
        Buffer.byteLength(seen[0], "utf8") <= 900,
        `bias plus dictionary must stay <= 900 UTF-8 bytes, got ${Buffer.byteLength(seen[0], "utf8")}`
      );
    }
  );

  await t.test("echo recovery aligns with the capped prompt sent to whisper-server", async () => {
    const personal = buildLongDictionary(150);
    setSettings({
      useLocalWhisper: true,
      localTranscriptionProvider: "whisper",
      customDictionary: personal,
    });

    const calls = [];
    window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
      calls.push(options);
      if (calls.length === 1) {
        return { success: true, text: options.initialPrompt };
      }
      return { success: true, text: "recovered real speech" };
    };
    const manager = createManager();

    const result = await manager.processWithLocalWhisper(audioBlob, "base", {});
    assert.equal(calls.length, 2, "echo of the capped prompt must trigger retry");
    assert.ok(Buffer.byteLength(calls[0].initialPrompt, "utf8") <= 900);
    assert.equal(calls[1].initialPrompt, undefined);
    assert.equal(result.rawText, "recovered real speech");
  });

  await t.test(
    "cloud->local Whisper fallback caps prompts and keeps echo checks aligned",
    async () => {
      const germanTerms = Array.from(
        { length: 120 },
        (_, i) => `GeschäftsführerÜbersicht${String(i).padStart(3, "0")}`
      );
      setSettings({
        useLocalWhisper: false,
        allowLocalFallback: true,
        fallbackWhisperModel: "base",
        cloudTranscriptionProvider: "openai",
        customDictionary: germanTerms,
      });

      const calls = [];
      window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
        calls.push(options);
        if (calls.length === 1) {
          return { success: true, text: options.initialPrompt };
        }
        return { success: true, text: "recovered fallback speech" };
      };
      // Use real isDictionaryEcho (not the stub in createManager) so echo alignment is exercised.
      const manager = createManager({
        isDictionaryEcho: Object.getPrototypeOf(createManager()).isDictionaryEcho,
        getAPIKey: async () => {
          throw new Error("cloud unavailable");
        },
      });

      const result = await manager.processWithOpenAIAPI(audioBlob, {});
      assert.equal(result.success, true);
      assert.equal(result.source, "local-fallback");
      assert.equal(result.text, "recovered fallback speech");
      assert.equal(calls.length, 2);
      assert.ok(Buffer.byteLength(calls[0].initialPrompt, "utf8") <= 900);
      assert.equal(calls[1].initialPrompt, undefined);
    }
  );
});
