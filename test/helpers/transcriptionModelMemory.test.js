const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("per-provider transcription model memory", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionModel: "parasail-whisper-v3",
      cloudTranscriptionBaseUrl: "https://stt.parasail.example.com/v1",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-model-memory-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = () => useSettingsStore.getState();

  await t.test("switch-and-return restores the custom model (Parasail scenario)", () => {
    state().switchCloudTranscriptionProvider("dictation", "tinfoil");
    assert.equal(state().cloudTranscriptionProvider, "tinfoil");
    assert.notEqual(state().cloudTranscriptionModel, "parasail-whisper-v3");
    assert.equal(
      state().cloudTranscriptionBaseUrl,
      "https://stt.parasail.example.com/v1",
      "the custom URL slot must never be touched by a provider switch"
    );

    state().switchCloudTranscriptionProvider("dictation", "custom");
    assert.equal(state().cloudTranscriptionProvider, "custom");
    assert.equal(state().cloudTranscriptionModel, "parasail-whisper-v3");
  });

  await t.test("reselecting the current provider keeps the current model", () => {
    state().setCloudTranscriptionModel("parasail-tuned");
    state().switchCloudTranscriptionProvider("dictation", "custom");
    assert.equal(state().cloudTranscriptionModel, "parasail-tuned");
  });

  await t.test("a remembered model that no longer matches the provider falls back", () => {
    state().switchCloudTranscriptionProvider("dictation", "groq");
    state().setCloudTranscriptionModel("retired-groq-model");
    state().switchCloudTranscriptionProvider("dictation", "custom");
    state().switchCloudTranscriptionProvider("dictation", "groq");
    assert.notEqual(
      state().cloudTranscriptionModel,
      "retired-groq-model",
      "an unknown remembered model must degrade to the provider default"
    );
    assert.match(state().cloudTranscriptionModel, /^whisper-large-v3/);
  });

  await t.test("scopes have independent memory and writes", () => {
    state().switchCloudTranscriptionProvider("dictation", "custom");
    const dictationModel = state().cloudTranscriptionModel;

    state().switchCloudTranscriptionProvider("upload", "groq");
    assert.equal(state().uploadCloudTranscriptionProvider, "groq");
    assert.match(state().uploadCloudTranscriptionModel, /^whisper-large-v3/);
    assert.equal(state().cloudTranscriptionProvider, "custom", "base scope untouched");
    assert.equal(state().cloudTranscriptionModel, dictationModel, "base scope untouched");
  });

  await t.test("memory persists to localStorage as JSON", () => {
    const persisted = JSON.parse(localStorage.getItem("transcriptionModelByProvider"));
    assert.equal(typeof persisted, "object");
    assert.ok(Object.keys(persisted).some((key) => key.startsWith("dictation:")));
  });

  await t.test("meeting scope restores only streaming-capable models", () => {
    state().switchCloudTranscriptionProvider("meeting", "openai");
    // A remembered batch-only model must not survive into the streaming-filtered
    // meeting scope; the streaming default wins instead.
    const restored = state().meetingCloudTranscriptionModel;
    assert.equal(
      restored,
      "gpt-4o-mini-transcribe",
      "the batch-only gpt-transcribe default must not leak into the streaming scope"
    );
    state().setMeetingCloudTranscriptionModel("gpt-4o-mini-transcribe");
    state().switchCloudTranscriptionProvider("meeting", "groq");
    state().switchCloudTranscriptionProvider("meeting", "openai");
    assert.notEqual(state().meetingCloudTranscriptionModel, "");
  });

  // The picker no longer writes the provider itself — switchCloudTranscriptionProvider
  // is the single writer for both keys, so it must land the provider on its own.
  await t.test("the switch writes the provider key for every scope", () => {
    state().switchCloudTranscriptionProvider("dictation", "groq");
    assert.equal(state().cloudTranscriptionProvider, "groq");
    state().switchCloudTranscriptionProvider("meeting", "openai");
    assert.equal(state().meetingCloudTranscriptionProvider, "openai");
    state().switchCloudTranscriptionProvider("upload", "custom");
    assert.equal(state().uploadCloudTranscriptionProvider, "custom");
  });

  await t.test("a first switch to openai lands the registry's batch default", () => {
    state().switchCloudTranscriptionProvider("dictation", "openai");
    assert.equal(state().cloudTranscriptionModel, "gpt-transcribe");
  });

  await t.test("an unknown context is a no-op, not a crash", () => {
    const before = { ...state() };
    state().switchCloudTranscriptionProvider("nonexistent", "groq");
    assert.equal(state().cloudTranscriptionProvider, before.cloudTranscriptionProvider);
    assert.equal(state().cloudTranscriptionModel, before.cloudTranscriptionModel);
  });

  await t.test("OpenRouter remembers ids outside the shipped shortlist", () => {
    state().switchCloudTranscriptionProvider("dictation", "openrouter");
    assert.equal(state().cloudTranscriptionModel, "mistralai/voxtral-mini-transcribe-3-0");

    // The registry lists a handful of OpenRouter models; the catalog holds far
    // more. A vendor-prefixed id the user reached must survive a tab round-trip
    // instead of being swapped back to our default.
    state().setCloudTranscriptionModel("qwen/qwen3-asr-flash-2026-02-10");
    state().switchCloudTranscriptionProvider("dictation", "groq");
    state().switchCloudTranscriptionProvider("dictation", "openrouter");
    assert.equal(state().cloudTranscriptionModel, "qwen/qwen3-asr-flash-2026-02-10");

    // A bare id is another provider's leftover — OpenRouter rejects those.
    state().setCloudTranscriptionModel("whisper-large-v3-turbo");
    state().switchCloudTranscriptionProvider("dictation", "groq");
    state().switchCloudTranscriptionProvider("dictation", "openrouter");
    assert.equal(state().cloudTranscriptionModel, "mistralai/voxtral-mini-transcribe-3-0");
  });

  await t.test(
    "a reconciled dictation provider preserves an explicit meeting provider's inherited model",
    () => {
      state().setCloudTranscriptionProvider("openai");
      state().setCloudTranscriptionModel("gpt-4o-transcribe");
      state().setMeetingCloudTranscriptionProvider("openai");
      state().setMeetingCloudTranscriptionModel("");

      // The picker reconciles via the individual setters when the saved choice is unavailable.
      state().setCloudTranscriptionProvider("groq");
      state().setCloudTranscriptionModel("whisper-large-v3-turbo");

      assert.equal(state().meetingCloudTranscriptionProvider, "openai");
      assert.equal(state().meetingCloudTranscriptionModel, "gpt-4o-transcribe");
    }
  );

  await t.test("setCloudTranscriptionForAllScopes seeds memory in every scope", () => {
    state().setCloudTranscriptionForAllScopes({
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "corti",
      cloudTranscriptionModel: "corti-transcribe",
    });
    const memory = state().transcriptionModelByProvider;
    for (const context of ["dictation", "meeting", "upload"]) {
      assert.equal(memory[`${context}:corti`], "corti-transcribe");
    }
  });

  await t.test(
    "setCloudTranscriptionForAllScopes keeps the selected provider model when no model is passed",
    () => {
      state().setCloudTranscriptionProvider("openai");
      state().setCloudTranscriptionModel("gpt-4o-transcribe");

      state().setCloudTranscriptionForAllScopes({
        useLocalWhisper: false,
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "openai",
      });

      assert.equal(state().cloudTranscriptionProvider, "openai");
      assert.equal(state().cloudTranscriptionModel, "gpt-4o-transcribe");
      assert.equal(state().meetingCloudTranscriptionModel, "gpt-4o-transcribe");
      assert.equal(state().uploadCloudTranscriptionModel, "gpt-4o-transcribe");
      assert.equal(state().transcriptionModelByProvider["dictation:openai"], "gpt-4o-transcribe");
    }
  );

  await t.test("onboarding assigns GPT-Live-Transcribe to dictation and note recording", () => {
    state().setCloudTranscriptionForAllScopes({
      useLocalWhisper: false,
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-live-transcribe",
    });

    assert.equal(state().cloudTranscriptionModel, "gpt-live-transcribe");
    assert.equal(state().meetingCloudTranscriptionModel, "gpt-live-transcribe");
    assert.equal(state().uploadCloudTranscriptionModel, "gpt-transcribe");
    const memory = state().transcriptionModelByProvider;
    assert.equal(memory["dictation:openai"], "gpt-live-transcribe");
    assert.equal(memory["meeting:openai"], "gpt-live-transcribe");
    assert.equal(memory["upload:openai"], "gpt-transcribe");
  });

  await t.test(
    "onboarding assigns Scribe v3 Live to dictation and meeting and Scribe v3 to upload",
    () => {
      state().setCloudTranscriptionForAllScopes({
        useLocalWhisper: false,
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "elevenlabs",
        cloudTranscriptionModel: "scribe_v3_live",
      });

      assert.equal(state().cloudTranscriptionModel, "scribe_v3_live");
      assert.equal(state().meetingCloudTranscriptionModel, "scribe_v3_live");
      assert.equal(state().uploadCloudTranscriptionModel, "scribe_v3");
      const memory = state().transcriptionModelByProvider;
      assert.equal(memory["dictation:elevenlabs"], "scribe_v3_live");
      assert.equal(memory["meeting:elevenlabs"], "scribe_v3_live");
      assert.equal(memory["upload:elevenlabs"], "scribe_v3");
    }
  );
});

test("an explicitly saved GPT-Live Note Recording model survives a provider switch and return", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      meetingFollowsTranscription: "false",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-transcribe",
      meetingTranscriptionMode: "providers",
      meetingCloudTranscriptionMode: "byok",
      meetingCloudTranscriptionProvider: "openai",
      meetingCloudTranscriptionModel: "gpt-live-transcribe",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-model-memory-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = () => useSettingsStore.getState();

  assert.equal(state().meetingCloudTranscriptionModel, "gpt-live-transcribe");
  state().switchCloudTranscriptionProvider("meeting", "assemblyai");
  state().switchCloudTranscriptionProvider("meeting", "openai");
  assert.equal(state().meetingCloudTranscriptionModel, "gpt-live-transcribe");
  assert.equal(state().cloudTranscriptionModel, "gpt-transcribe");
});

test("unset upload/meeting local providers inherit dictation, and onboarding mirrors them", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      localTranscriptionProvider: "nvidia",
      parakeetModel: "parakeet-tdt-0.6b-v3",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-upload-provider-inherit-test-",
  });
  const {
    useSettingsStore,
    selectResolvedUploadTranscription,
    selectResolvedMeetingTranscription,
  } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = () => useSettingsStore.getState();

  await t.test("a missing scoped key inherits the dictation local provider", () => {
    assert.equal(state().localTranscriptionProvider, "nvidia");
    assert.equal(state().uploadLocalTranscriptionProvider, "nvidia");
    assert.equal(state().meetingLocalTranscriptionProvider, "nvidia");
    assert.equal(selectResolvedUploadTranscription(state()).localTranscriptionProvider, "nvidia");
    assert.equal(selectResolvedMeetingTranscription(state()).localTranscriptionProvider, "nvidia");
  });

  await t.test(
    "setCloudTranscriptionForAllScopes writes the dictation local provider into upload and meeting",
    () => {
      state().setLocalTranscriptionProvider("cohere");
      state().setCloudTranscriptionForAllScopes({ useLocalWhisper: true });
      assert.equal(state().uploadLocalTranscriptionProvider, "cohere");
      assert.equal(state().meetingLocalTranscriptionProvider, "cohere");
      assert.equal(localStorage.getItem("uploadLocalTranscriptionProvider"), "cohere");
      assert.equal(localStorage.getItem("meetingLocalTranscriptionProvider"), "cohere");
    }
  );
});

// The picker commits a cloud selection only on an explicit model click:
// switchCloudTranscriptionProvider(ctx, browsedProvider) followed by
// setCloudTranscriptionModel(clickedId). Pin that sequence at store level.
test("explicit model click commits the clicked model, not the remembered one", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-4o-transcribe",
      cloudTranscriptionBaseUrl: "https://stt.parasail.example.com/v1",
      transcriptionModelByProvider: JSON.stringify({
        "dictation:groq": "whisper-large-v3",
      }),
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-model-click-commit-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = () => useSettingsStore.getState();

  state().switchCloudTranscriptionProvider("dictation", "groq");
  state().setCloudTranscriptionModel("whisper-large-v3-turbo");

  assert.equal(state().cloudTranscriptionProvider, "groq");
  assert.equal(
    state().cloudTranscriptionModel,
    "whisper-large-v3-turbo",
    "the clicked model must win over the remembered/default one"
  );
  assert.equal(
    state().transcriptionModelByProvider["dictation:openai"],
    "gpt-4o-transcribe",
    "the outgoing provider's model is remembered"
  );
  assert.equal(
    state().cloudTranscriptionBaseUrl,
    "https://stt.parasail.example.com/v1",
    "the custom URL slot must never be touched by the commit sequence (#1459/#1463)"
  );
});

// The rule goes by capability, not by provider: Groq and Mistral have no streaming
// Note Recording models, so switching dictation to them preserves Note Recording's
// inherited provider.
for (const batchOnly of ["groq", "mistral"]) {
  test(`dictation moving to ${batchOnly} leaves Note Recording on the provider it inherited`, async (t) => {
    installBrowserGlobals(t, {
      initialStorage: {
        _providerSettingsMigrated: "1",
        uploadTranscriptionMigrated: "true",
        meetingFollowsTranscription: "false",
        cloudTranscriptionProvider: "deepgram",
        cloudTranscriptionModel: "nova-3",
        meetingTranscriptionMode: "providers",
      },
    });
    const vite = await createRendererServer(t, {
      cachePrefix: "openwhispr-meeting-inherit-test-",
    });
    const { useSettingsStore, selectResolvedMeetingTranscription } = await vite.ssrLoadModule(
      "/stores/settingsStore.ts"
    );
    const state = () => useSettingsStore.getState();
    assert.equal(state().meetingCloudTranscriptionProvider, "");

    state().switchCloudTranscriptionProvider("dictation", batchOnly);

    const meeting = selectResolvedMeetingTranscription(state());
    assert.equal(meeting.cloudTranscriptionProvider, "deepgram");
    assert.equal(meeting.cloudTranscriptionModel, "nova-3");
  });
}

test("corrupt persisted model memory hydrates as empty, not a crash", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      transcriptionModelByProvider: "{not json",
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-model-memory-corrupt-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  assert.deepEqual(useSettingsStore.getState().transcriptionModelByProvider, {});
});
