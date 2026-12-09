const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const load = () => import("../../src/helpers/meetingTranscriptionRouting.js");
const modelRegistryData = require("../../src/models/modelRegistryData.json");
const { transcriptionModelsForContext } = require("../../src/models/appTranscriptionProviders.js");

// Sentinels this module throws, paired with the MEETING_ERROR_KEYS translation
// key that MeetingRecordingMount looks up. A healed legacy profile can reach
// any of them, so an untranslated one would show a bare sentinel in the toast.
const SENTINEL_KEYS = {
  missingSelfHostedUrl: "notes.actions.errors.noEndpoint",
  invalidSelfHostedUrl: "hooks.audioRecording.errorDescriptions.customEndpointInvalid",
  unsupportedProvider: "notes.meeting.unsupportedProvider",
  noProviderSelected: "notes.meeting.noProviderSelected",
};

const byokProviders = [
  {
    id: "openai",
    models: [{ id: "gpt-4o-mini-transcribe" }, { id: "gpt-4o-transcribe" }],
  },
  { id: "corti", models: [{ id: "corti-transcribe" }] },
  { id: "tinfoil", models: [{ id: "voxtral-mini-4b-realtime" }] },
  { id: "deepgram", models: [{ id: "nova-3", default: true }] },
  {
    id: "assemblyai",
    models: [{ id: "universal-streaming-english", default: true }],
  },
  { id: "elevenlabs", models: [{ id: "scribe_v3_live" }] },
];

const baseOptions = {
  transcriptionMode: "providers",
  language: "en",
  localProvider: "whisper",
  whisperModel: "small",
  parakeetModel: "parakeet-tdt-0.6b-v3",
  selectedProvider: "tinfoil",
  selectedModel: "voxtral-mini-4b-realtime",
  byokProviders,
  managedProviders: [
    {
      id: "assemblyai",
      models: [{ id: "universal-streaming", default: true }],
    },
  ],
  cortiEnvironment: "us",
  cortiTenant: "tenant",
  keyterms: ["OpenWhispr"],
};

test("providers mode routes Tinfoil through its realtime client", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  assert.deepEqual(resolveMeetingTranscriptionOptions(baseOptions), {
    provider: "tinfoil-realtime",
    model: "voxtral-mini-4b-realtime",
    mode: "byok",
    language: "en",
  });
});

test("BYOK Deepgram and AssemblyAI route to their own realtime clients", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  for (const [selectedProvider, model] of [
    ["deepgram", "nova-3"],
    ["assemblyai", "universal-streaming-english"],
  ]) {
    assert.deepEqual(
      resolveMeetingTranscriptionOptions({ ...baseOptions, selectedProvider, selectedModel: "" }),
      { provider: `${selectedProvider}-realtime`, model, mode: "byok", language: "en" }
    );
  }
});

test("BYOK OpenAI never downgrades to managed cloud when its key is unavailable", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      selectedProvider: "openai",
      selectedModel: "gpt-4o-mini-transcribe",
    }),
    {
      provider: "openai-realtime",
      model: "gpt-4o-mini-transcribe",
      mode: "byok",
      language: "en",
    }
  );
});

test("self-hosted mode routes to configured self-hosted server and ignores stale BYOK provider", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: "http://192.168.1.50:4000/v1",
      remoteTranscriptionModel: "self-hosted-asr",
    }),
    {
      provider: "self-hosted",
      mode: "self-hosted",
      baseUrl: "http://192.168.1.50:4000/v1",
      model: "self-hosted-asr",
      language: "en",
    }
  );

  // An empty model stays empty and never borrows a stale BYOK or custom provider model.
  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      transcriptionMode: "self-hosted",
      selectedProvider: "custom",
      selectedModel: "whisper-1",
      remoteTranscriptionUrl: "https://stt.example.com/v1",
      remoteTranscriptionModel: "",
      language: "en",
    }),
    {
      provider: "self-hosted",
      mode: "self-hosted",
      baseUrl: "https://stt.example.com/v1",
      model: "",
      language: "en",
    }
  );

  // Never falls back to cloudTranscriptionBaseUrl (which defaults to OpenAI) when
  // remoteTranscriptionUrl is empty, and rejects cleartext public HTTP up front.
  assert.throws(
    () =>
      resolveMeetingTranscriptionOptions({
        ...baseOptions,
        transcriptionMode: "self-hosted",
        remoteTranscriptionUrl: "",
        cloudTranscriptionBaseUrl: "https://api.openai.com/v1",
      }),
    { message: "missingSelfHostedUrl" }
  );
  for (const invalidUrl of ["http://stt.example.com/v1", "not-a-url"]) {
    assert.throws(
      () =>
        resolveMeetingTranscriptionOptions({
          ...baseOptions,
          transcriptionMode: "self-hosted",
          remoteTranscriptionUrl: invalidUrl,
        }),
      { message: "invalidSelfHostedUrl" },
      invalidUrl
    );
  }
});

test("local mode wins over stale cloud provider state", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      transcriptionMode: "local",
      localProvider: "nvidia",
      parakeetModel: "nemotron-speech-streaming-en-0.6b",
    }),
    {
      provider: "local",
      localProvider: "nvidia",
      localModel: "nemotron-speech-streaming-en-0.6b",
      language: "en",
    }
  );
});

test("managed mode ignores stale BYOK state", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      transcriptionMode: "openwhispr",
    }),
    {
      provider: "assemblyai-realtime",
      model: "universal-streaming",
      mode: "openwhispr",
      language: "en",
    }
  );
});

test("managed mode keeps its established OpenAI default before the catalog loads", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      transcriptionMode: "openwhispr",
      managedProviders: null,
    }),
    {
      provider: "openai-realtime",
      model: "gpt-4o-mini-transcribe",
      mode: "openwhispr",
      language: "en",
    }
  );
});

test("Corti keeps the meeting-specific connection settings", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      selectedProvider: "corti",
      selectedModel: "corti-transcribe",
    }),
    {
      provider: "corti-realtime",
      model: "corti-transcribe",
      mode: "byok",
      language: "en",
      environment: "us",
      tenant: "tenant",
      keyterms: ["OpenWhispr"],
    }
  );
});

test("unknown and custom providers fail closed", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();

  // Sentinels, translated at display time by MeetingRecordingMount. The named
  // provider rides after the colon so the toast can say which one failed.
  for (const [selectedProvider, message] of [
    ["custom", "unsupportedProvider:custom"],
    ["groq", "unsupportedProvider:groq"],
    ["", "noProviderSelected"],
    [undefined, "noProviderSelected"],
  ]) {
    assert.throws(
      () =>
        resolveMeetingTranscriptionOptions({
          ...baseOptions,
          selectedProvider,
        }),
      { message },
      `provider ${JSON.stringify(selectedProvider)}`
    );
  }
});

test("every thrown sentinel is translated and rendered by the mount", () => {
  const translation = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../src/locales/en/translation.json"), "utf8")
  );
  const mount = fs.readFileSync(
    path.join(__dirname, "../../src/components/MeetingRecordingMount.tsx"),
    "utf8"
  );

  const readKey = (obj, dotted) => dotted.split(".").reduce((cur, part) => cur?.[part], obj);

  for (const [sentinel, key] of Object.entries(SENTINEL_KEYS)) {
    assert.equal(
      typeof readKey(translation, key),
      "string",
      `${key} missing from en/translation.json`
    );
    assert.ok(mount.includes(`${sentinel}: "${key}"`), `MEETING_ERROR_KEYS is missing ${sentinel}`);
  }

  // The provider sentinel carries its argument after a colon, so its copy has to
  // have somewhere to put it.
  assert.match(translation.notes.meeting.unsupportedProvider, /\{\{provider\}\}/);
});

// gpt-live-transcribe has no server VAD and only completes a turn when the client
// commits, which dictation does on stop and a long-running meeting stream never
// does. Until that guard exists, the desktop must not be able to route a meeting
// onto it: the picker filters it out, and a stale selection falls back to the default.
test("gpt-live-transcribe is never offered for Note Recording", async () => {
  const { resolveMeetingTranscriptionOptions } = await load();
  // Mirrors getStreamingTranscriptionProviders(): the meeting BYOK picker.
  const registryStreamingProviders = modelRegistryData.transcriptionProviders
    .map((provider) => ({
      ...provider,
      models: transcriptionModelsForContext(provider.id, provider.models, "meeting"),
    }))
    .filter((provider) => provider.models.length > 0);
  for (const provider of registryStreamingProviders) {
    for (const model of provider.models) {
      assert.equal(model.id.startsWith("gpt-live-transcribe"), false, model.id);
    }
  }

  assert.equal(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      selectedProvider: "openai",
      selectedModel: "gpt-live-transcribe",
      byokProviders: registryStreamingProviders,
    }).model,
    "gpt-4o-mini-transcribe"
  );
  const managedCatalogs = [
    null,
    [{ id: "openai", models: [{ id: "gpt-4o-mini-transcribe", default: true }] }],
  ];
  for (const managedProviders of managedCatalogs) {
    assert.equal(
      resolveMeetingTranscriptionOptions({
        ...baseOptions,
        transcriptionMode: "openwhispr",
        managedProviders,
        selectedModel: "gpt-live-transcribe",
      }).model,
      "gpt-4o-mini-transcribe"
    );
  }
});

test("BYOK ElevenLabs streams Scribe Realtime with the dictionary as keyterms", async () => {
  const { resolveMeetingTranscriptionOptions, MEETING_STREAMING_PROVIDER_IDS } = await load();

  assert.ok(MEETING_STREAMING_PROVIDER_IDS.includes("elevenlabs"));
  assert.deepEqual(
    resolveMeetingTranscriptionOptions({
      ...baseOptions,
      selectedProvider: "elevenlabs",
      selectedModel: "scribe_v2",
    }),
    {
      provider: "elevenlabs-realtime",
      model: "scribe_v3_live",
      mode: "byok",
      language: "en",
      keyterms: ["OpenWhispr"],
    }
  );
});
