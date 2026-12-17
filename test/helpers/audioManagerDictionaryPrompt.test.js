const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

// The dictionary prompt is built by the real getCustomDictionaryPrompt /
// getWhisperPrompt from settings: personal words and snippet triggers.

const OPENAI_ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";

function dictionarySettings({ personal = [], ...rest } = {}) {
  return {
    useLocalWhisper: false,
    allowLocalFallback: false,
    cloudTranscriptionProvider: "openai",
    customDictionary: personal,
    snippets: [],
    ...rest,
  };
}

function captureRequests(t) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_endpoint, init) => {
    requests.push({
      prompt: init.body.get("prompt"),
      keywords: init.body.getAll("keywords[]"),
    });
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
  return requests;
}

const numberedWords = (prefix, count) =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);

async function setUp(t, cachePrefix) {
  const loaded = await loadAudioManager(t, {
    cachePrefix,
    settingsKey: `__${cachePrefix.replace(/[^a-z]/gi, "")}Settings`,
  });
  const openAIManager = ({ model = "whisper-1", endpoint = OPENAI_ENDPOINT, language = "auto" }) =>
    loaded.createManager({
      getEffectiveSttLanguage: () => language,
      getTranscriptionModel: () => model,
      getTranscriptionEndpoint: () => endpoint,
      getAPIKey: async () => "test-key",
      getKeyterms: () => [],
      shouldStreamTranscription: () => false,
      processTranscription: async (text) => text,
      isReasoningAvailable: async () => false,
    });
  return { ...loaded, openAIManager };
}

const audioBlob = () => new Blob([new ArrayBuffer(8)], { type: "audio/webm" });

test("the OpenAI transcription request carries the formatted prompt", async (t) => {
  const { setSettings, openAIManager } = await setUp(t, "openwhispr-dictionary-prompt-openai-");

  await t.test("whisper-1 ends the prompt with the personal words", async (st) => {
    setSettings(dictionarySettings({ personal: ["Piha", "Biscuit"] }));
    const requests = captureRequests(st);

    const result = await openAIManager({}).processWithOpenAIAPI(audioBlob(), {});

    assert.equal(result.success, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].prompt, "Piha, Biscuit");
    assert.ok(requests[0].prompt.endsWith("Piha, Biscuit"));
  });

  await t.test("gpt-transcribe overflow still carries a long personal list", async (st) => {
    const personal = numberedWords("Mine", 950);
    setSettings(dictionarySettings({ personal }));
    const requests = captureRequests(st);

    await openAIManager({ model: "gpt-transcribe" }).processWithOpenAIAPI(audioBlob(), {});

    const { keywords, prompt } = requests[0];
    assert.deepEqual(keywords, personal.slice(0, 900));
    assert.equal(prompt, personal.slice(900).join(", "));
  });

  await t.test("a personal-only list is sent as it always was", async (st) => {
    setSettings(dictionarySettings({ personal: ["Piha", "Biscuit"] }));
    const requests = captureRequests(st);

    await openAIManager({ model: "gpt-4o-transcribe" }).processWithOpenAIAPI(audioBlob(), {});
    await openAIManager({}).processWithOpenAIAPI(audioBlob(), {});
    await openAIManager({ model: "gpt-transcribe" }).processWithOpenAIAPI(audioBlob(), {});

    assert.equal(requests[0].prompt, "Piha, Biscuit");
    assert.equal(requests[1].prompt, "Piha, Biscuit");
    assert.deepEqual(requests[2].keywords, ["Piha", "Biscuit"]);
    assert.equal(requests[2].prompt, null);
  });

  await t.test("a personal word longer than the budget is sent cut to it", async (st) => {
    const long = "x".repeat(1000);
    setSettings(
      dictionarySettings({
        cloudTranscriptionProvider: "groq",
        personal: [long, "Piha"],
      })
    );
    const requests = captureRequests(st);
    const manager = openAIManager({ model: "whisper-large-v3-turbo", endpoint: GROQ_ENDPOINT });
    let echoPrompts = null;
    manager.isDictionaryEcho = (_text, prompt, personalPrompt) => {
      echoPrompts = [prompt, personalPrompt];
      return false;
    };

    await manager.processWithOpenAIAPI(audioBlob(), {});

    const head = "x".repeat(890);
    assert.equal(requests[0].prompt, head, "the head of the word, nothing after it");
    assert.deepEqual(echoPrompts, [head, head], "echo checks read the prompt that was sent");
  });
});

test("paths with no provider limit still send a long personal list whole", async (t) => {
  const { window, setSettings, createManager } = await setUp(
    t,
    "openwhispr-dictionary-prompt-uncapped-"
  );
  const personal = numberedWords("SpecializedTerm", 100);
  const personalPrompt = personal.join(", ");
  assert.ok(personalPrompt.length > 1600, "fixture must exceed the Whisper budget");

  await t.test("personal-only is today's string", () => {
    setSettings(dictionarySettings({ personal }));
    assert.equal(createManager().getCustomDictionaryPrompt(), personalPrompt);
  });

  await t.test("local whisper is sent the same string the echo check reads", async () => {
    setSettings(
      dictionarySettings({
        useLocalWhisper: true,
        localTranscriptionProvider: "whisper",
        personal: ["Biscuit", "Piha"],
      })
    );
    const seen = [];
    window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
      seen.push(options.initialPrompt);
      return { success: true, text: "transcribed text" };
    };
    const manager = createManager({ getEffectiveSttLanguage: () => "auto" });

    const result = await manager.processWithLocalWhisper(audioBlob(), "base", {});

    assert.equal(result.success, true);
    assert.equal(seen[0], manager.getCustomDictionaryPrompt());
    assert.ok(seen[0].endsWith(", Piha"));
  });
});

test("Mistral's contextBias carries the personal words", async (t) => {
  const { window, setSettings, createManager } = await setUp(t, "openwhispr-dictionary-mistral-");
  const payloads = [];
  window.electronAPI.proxyMistralTranscription = async (payload) => {
    payloads.push(payload);
    return { text: "transcribed text" };
  };
  const manager = () =>
    createManager({
      getEffectiveSttLanguage: () => "auto",
      getTranscriptionModel: () => "voxtral-mini-latest",
      getAPIKey: async () => "test-key",
      getKeyterms: () => [],
      shouldStreamTranscription: () => false,
      processTranscription: async (text) => text,
      isReasoningAvailable: async () => false,
    });

  setSettings(
    dictionarySettings({ cloudTranscriptionProvider: "mistral", personal: ["Piha", "Gizmo Labs"] })
  );
  await manager().processWithOpenAIAPI(audioBlob(), {});
  assert.deepEqual(payloads[0].contextBias, ["Piha", "Gizmo", "Labs"]);
});

test("echoes of the personal words are caught", async (t) => {
  const { setSettings, createManager } = await setUp(t, "openwhispr-dictionary-echo-personal-");
  setSettings(dictionarySettings({ personal: ["Piha", "Biscuit"] }));
  const manager = createManager({ getEffectiveSttLanguage: () => "auto" });

  assert.equal(manager.isDictionaryEcho("Piha, Biscuit."), true, "an echo of the personal words");
  assert.equal(manager.isDictionaryEcho("Piha said the biscuit was great."), false);
  assert.equal(manager.getPersonalDictionaryPrompt(), manager.getCustomDictionaryPrompt());
});

test("local whisper discards an echo of the personal words", async (t) => {
  const { window, setSettings, createManager } = await setUp(
    t,
    "openwhispr-dictionary-local-echo-personal-"
  );
  setSettings(
    dictionarySettings({
      useLocalWhisper: true,
      localTranscriptionProvider: "whisper",
      personal: ["Piha", "Biscuit"],
    })
  );
  const calls = [];
  window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
    calls.push(options);
    return { success: true, text: calls.length === 1 ? "Piha, Biscuit." : "real speech here" };
  };
  const manager = createManager({ getEffectiveSttLanguage: () => "auto" });

  const result = await manager.processWithLocalWhisper(audioBlob(), "base", {});

  assert.equal(calls.length, 2, "the echo triggers the prompt-free retry");
  assert.equal(calls[1].initialPrompt, undefined);
  assert.equal(result.rawText, "real speech here");
});

test("cloud->local Whisper fallback sends the dictionary prompt and retries prompt/VAD-free on echo", async (t) => {
  const { window, setSettings, createManager } = await setUp(
    t,
    "openwhispr-dictionary-local-fallback-"
  );
  setSettings(
    dictionarySettings({
      useLocalWhisper: false,
      allowLocalFallback: true,
      fallbackWhisperModel: "base",
      personal: ["OpenWhispr", "Parakeet"],
    })
  );
  const calls = [];
  window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
    calls.push(options);
    return {
      success: true,
      text: calls.length === 1 ? "OpenWhispr, Parakeet." : "recovered fallback speech",
    };
  };
  const manager = createManager({
    getEffectiveSttLanguage: () => "auto",
    getAPIKey: async () => {
      throw new Error("cloud transcription unavailable");
    },
  });

  const result = await manager.processWithOpenAIAPI(audioBlob(), {});
  assert.equal(result.success, true);
  assert.equal(result.source, "local-fallback");
  assert.equal(result.text, "recovered fallback speech");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].initialPrompt, "OpenWhispr, Parakeet");
  assert.equal(calls[1].initialPrompt, undefined);
  assert.equal(calls[1].skipVad, true);

  // Unrecoverable echo on fallback surfaces DICTIONARY_ECHO instead of wrapping cloud error.
  window.electronAPI.transcribeLocalWhisper = async () => ({
    success: true,
    text: "OpenWhispr, Parakeet.",
  });
  await assert.rejects(manager.processWithOpenAIAPI(audioBlob(), {}), {
    code: "DICTIONARY_ECHO",
  });

  // Prompt-free retry output is not stripped against pass 1's prompt.
  const retryStripCalls = [];
  window.electronAPI.transcribeLocalWhisper = async (_buf, options) => {
    retryStripCalls.push(options);
    return {
      success: true,
      text:
        retryStripCalls.length === 1
          ? "OpenWhispr, Parakeet"
          : "Compare the two builds. OpenWhispr, Parakeet.",
    };
  };
  const retriedResult = await manager.processWithOpenAIAPI(audioBlob(), {});
  assert.equal(retriedResult.text, "Compare the two builds. OpenWhispr, Parakeet.");

  // Single-term personal dictionary preserves real spoken word on fallback instead
  // of discarding it as DICTIONARY_ECHO or losing spelling on split retry.
  setSettings(
    dictionarySettings({
      useLocalWhisper: false,
      allowLocalFallback: true,
      fallbackWhisperModel: "base",
      personal: ["OpenWhispr"],
    })
  );
  let singleCalls = 0;
  window.electronAPI.transcribeLocalWhisper = async () => {
    singleCalls += 1;
    return { success: true, text: singleCalls === 1 ? "OpenWhispr" : "Open Whisper" };
  };
  assert.equal((await manager.processWithOpenAIAPI(audioBlob(), {})).text, "OpenWhispr");

  // Non-silence retry failure surfaces the cloud failure rather than DICTIONARY_ECHO.
  let errorCalls = 0;
  window.electronAPI.transcribeLocalWhisper = async () => {
    errorCalls += 1;
    return errorCalls === 1
      ? { success: true, text: "OpenWhispr" }
      : { success: false, error: "invalid_response" };
  };
  await assert.rejects(manager.processWithOpenAIAPI(audioBlob(), {}), (err) => {
    assert.notEqual(err.code, "DICTIONARY_ECHO");
    assert.match(err.message, /cloud transcription unavailable/);
    return true;
  });
});

test("self-hosted Parakeet omits the prompt across variants and Whisper still gets it", async (t) => {
  const { setSettings, createManager } = await setUp(t, "openwhispr-self-hosted-parakeet-");
  const baseUrl = "https://stt.example.com/v1";
  const realManager = () =>
    createManager({
      getEffectiveSttLanguage: () => "auto",
      getAPIKey: async () => "",
      getKeyterms: () => [],
      shouldStreamTranscription: () => false,
      processTranscription: async (text) => text,
      isReasoningAvailable: async () => false,
    });

  for (const [label, settings, expectedPrompt] of [
    [
      "self-hosted nvidia/parakeet-tdt-0.6b-v3",
      {
        transcriptionMode: "self-hosted",
        cloudTranscriptionProvider: "openai",
        remoteTranscriptionUrl: baseUrl,
        remoteTranscriptionModel: "nvidia/parakeet-tdt-0.6b-v3",
      },
      null,
    ],
    [
      "self-hosted parakeet-tdt-0.6b-v3",
      {
        transcriptionMode: "self-hosted",
        cloudTranscriptionProvider: "openai",
        remoteTranscriptionUrl: baseUrl,
        remoteTranscriptionModel: "parakeet-tdt-0.6b-v3",
      },
      null,
    ],
    [
      "custom provider nvidia/parakeet-tdt_ctc-1.1b",
      {
        transcriptionMode: "providers",
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionBaseUrl: baseUrl,
        cloudTranscriptionModel: "nvidia/parakeet-tdt_ctc-1.1b",
      },
      null,
    ],
    [
      "self-hosted sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
      {
        transcriptionMode: "self-hosted",
        cloudTranscriptionProvider: "custom",
        remoteTranscriptionUrl: baseUrl,
        remoteTranscriptionModel: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
      },
      null,
    ],
    [
      "self-hosted whisper-1",
      {
        transcriptionMode: "self-hosted",
        cloudTranscriptionProvider: "openai",
        remoteTranscriptionUrl: baseUrl,
        remoteTranscriptionModel: "whisper-1",
      },
      "Piha",
    ],
  ]) {
    await t.test(label, async (st) => {
      setSettings(dictionarySettings({ personal: ["Piha"], ...settings }));
      const requests = captureRequests(st);

      const result = await realManager().processWithOpenAIAPI(audioBlob());

      assert.equal(result.success, true);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].prompt, expectedPrompt);
      assert.deepEqual(requests[0].keywords, []);
    });
  }

  await t.test(
    "dictionary-only utterance survives when Parakeet never got the prompt",
    async (st) => {
      setSettings(
        dictionarySettings({
          personal: ["OpenWhispr"],
          transcriptionMode: "self-hosted",
          remoteTranscriptionUrl: baseUrl,
          remoteTranscriptionModel: "nvidia/parakeet-tdt-0.6b-v3",
        })
      );
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ text: "OpenWhispr." }),
      });
      st.after(() => {
        globalThis.fetch = originalFetch;
      });

      const result = await realManager().processWithOpenAIAPI(audioBlob());
      assert.equal(result.success, true);
      assert.equal(result.rawText, "OpenWhispr.");
    }
  );

  await t.test(
    "aliased self-hosted model retries once without prompt on 400 rejection and caches it",
    async (st) => {
      setSettings(
        dictionarySettings({
          personal: ["OpenWhispr"],
          transcriptionMode: "self-hosted",
          remoteTranscriptionUrl: baseUrl,
          remoteTranscriptionModel: "local-stt",
        })
      );
      const seenPrompts = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (_endpoint, init) => {
        const prompt = init.body.get("prompt");
        seenPrompts.push(prompt);
        if (prompt) {
          return {
            ok: false,
            status: 400,
            statusText: "Bad Request",
            headers: { get: () => "application/json" },
            text: async () =>
              JSON.stringify({
                error: { message: "Parakeet TDT does not take a text prompt or hotwords." },
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          text: async () => JSON.stringify({ text: "OpenWhispr." }),
        };
      };
      st.after(() => {
        globalThis.fetch = originalFetch;
      });

      const manager = realManager();
      const first = await manager.processWithOpenAIAPI(audioBlob());
      assert.equal(first.success, true);
      assert.equal(first.rawText, "OpenWhispr.");
      assert.deepEqual(seenPrompts, ["OpenWhispr", null]);

      // Subsequent dictation on the same endpoint/model skips prompt upfront.
      const second = await manager.processWithOpenAIAPI(audioBlob());
      assert.equal(second.success, true);
      assert.deepEqual(seenPrompts, ["OpenWhispr", null, null]);
    }
  );

  await t.test("unrelated 400 on self-hosted endpoint does not retry", async (st) => {
    setSettings(
      dictionarySettings({
        personal: ["OpenWhispr"],
        transcriptionMode: "self-hosted",
        remoteTranscriptionUrl: baseUrl,
        remoteTranscriptionModel: "local-stt",
      })
    );
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ error: { message: "Invalid audio file" } }),
      };
    };
    st.after(() => {
      globalThis.fetch = originalFetch;
    });

    await assert.rejects(realManager().processWithOpenAIAPI(audioBlob()));
    assert.equal(calls, 1);
  });

  // Answers each request from `reply(prompt, requestNumber)` and records the prompts sent.
  const answerRequests = (st, reply) => {
    const prompts = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_endpoint, init) => {
      const prompt = init.body.get("prompt");
      prompts.push(prompt);
      const { status, body } = reply(prompt, prompts.length);
      return {
        ok: status === 200,
        status,
        statusText: "",
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify(body),
      };
    };
    st.after(() => {
      globalThis.fetch = originalFetch;
    });
    return prompts;
  };
  const transcript = { status: 200, body: { text: "hello there" } };
  const promptRejection = {
    status: 400,
    body: { error: { message: "Parakeet TDT does not take a text prompt or hotwords." } },
  };
  const aliasSettings = (rest) =>
    dictionarySettings({
      personal: ["OpenWhispr"],
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: baseUrl,
      remoteTranscriptionModel: "local-stt",
      ...rest,
    });

  await t.test("a retry that also fails keeps the prompt for the next dictation", async (st) => {
    setSettings(aliasSettings());
    const prompts = answerRequests(st, (_prompt, request) => {
      if (request === 1) return promptRejection;
      if (request === 2) return { status: 503, body: { error: { message: "overloaded" } } };
      return transcript;
    });

    const manager = realManager();
    await assert.rejects(manager.processWithOpenAIAPI(audioBlob()), { status: 503 });
    const next = await manager.processWithOpenAIAPI(audioBlob());

    assert.equal(next.success, true);
    assert.deepEqual(prompts, ["OpenWhispr", null, "OpenWhispr"]);
  });

  await t.test(
    "one server's rejection leaves other servers and models their prompt",
    async (st) => {
      const prompts = answerRequests(st, (prompt, request) =>
        request === 1 && prompt ? promptRejection : transcript
      );

      const manager = realManager();
      for (const rest of [
        {},
        { remoteTranscriptionModel: "other-stt" },
        { remoteTranscriptionUrl: "https://other.example.com/v1" },
      ]) {
        setSettings(aliasSettings(rest));
        await manager.processWithOpenAIAPI(audioBlob());
      }

      assert.deepEqual(prompts, ["OpenWhispr", null, "OpenWhispr", "OpenWhispr"]);
    }
  );

  await t.test("a cloud provider's prompt rejection is not retried", async (st) => {
    setSettings(
      dictionarySettings({
        personal: ["OpenWhispr"],
        transcriptionMode: "providers",
        cloudTranscriptionModel: "whisper-1",
      })
    );
    const prompts = answerRequests(st, () => promptRejection);

    await assert.rejects(realManager().processWithOpenAIAPI(audioBlob()));
    assert.deepEqual(prompts, ["OpenWhispr"]);
  });
});
