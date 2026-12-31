const test = require("node:test");
const assert = require("node:assert/strict");

// Exhaustive settings-state × context matrix for dictation/notes realtime STT:
// which provider each state resolves to, the FULL session options object it
// sends over IPC (presence and absence), and the cross-boundary closure that
// every emittable provider id is accepted on the main-process side. #1624
// shipped because no test looked at the whole renderer→main contract: the
// openai-realtime path never sent `provider` and the token allowlist rejected
// undefined, while every per-module test stayed green.

const loadRouting = () => import("../../src/helpers/dictationStreamingRouting.js");
const loadTokens = () => import("../../src/helpers/realtimeTokenProviders.js");
const loadMeeting = () => import("../../src/helpers/meetingStreamingProviders.js");

// Keys of audioManager's STREAMING_PROVIDERS channel-binding table. audioManager
// imports window APIs so it can't load under node:test; this list is the
// renderer-side contract the resolver must stay within.
const RENDERER_STREAMING_PROVIDERS = [
  "deepgram",
  "assemblyai",
  "openai-realtime",
  "hosted-stt",
  "elevenlabs-realtime",
  "gemini",
  "sarvam",
  "corti",
  "tinfoil-realtime",
  "custom-realtime",
];

// Providers that share the dictation-realtime-* IPC channels and therefore
// need a fetchRealtimeToken entry under exactly their renderer name.
const SHARED_CHANNEL_PROVIDERS = [
  "openai-realtime",
  "elevenlabs-realtime",
  "tinfoil-realtime",
  "custom-realtime",
];

const SETTINGS_DEFAULTS = {
  cloudTranscriptionProvider: "openai",
  cloudTranscriptionModel: "gpt-4o-mini-transcribe",
  cloudTranscriptionMode: "openwhispr",
  cortiEnvironment: undefined,
  cortiTenant: undefined,
};

const settingsWith = (overrides) => ({ ...SETTINGS_DEFAULTS, ...overrides });

// [description, { settings, context, sttConfig }, expected provider name]
const RESOLUTION_MATRIX = [
  ...["saaras:v4", "saaras:v3"].map((model) => [
    `Sarvam BYOK dictation with ${model}`,
    {
      settings: settingsWith({
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "sarvam",
        cloudTranscriptionModel: model,
      }),
    },
    "sarvam",
  ]),
  ["default config (the #1624 repro) resolves to openai-realtime", {}, "openai-realtime"],
  [
    "custom provider with realtime toggle streams to the custom endpoint",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionMode: "byok",
        cloudTranscriptionBaseUrl: "http://127.0.0.1:8792/v1",
        cloudTranscriptionCustomRealtime: true,
        cloudTranscriptionModel: "whisper-1",
      }),
    },
    "custom-realtime",
  ],
  [
    "custom provider with a -realtime model suffix streams without the toggle",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionMode: "byok",
        cloudTranscriptionBaseUrl: "http://127.0.0.1:8792/v1",
        cloudTranscriptionModel: "my-asr-realtime",
      }),
    },
    "custom-realtime",
  ],
  [
    "custom provider with the toggle off keeps the batch path (no streaming name)",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionMode: "byok",
        cloudTranscriptionBaseUrl: "http://127.0.0.1:8792/v1",
        cloudTranscriptionCustomRealtime: false,
        cloudTranscriptionModel: "whisper-1",
      }),
    },
    "openai-realtime",
  ],
  [
    "custom realtime without a usable URL falls back to the dictation default",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionMode: "byok",
        cloudTranscriptionBaseUrl: "",
        cloudTranscriptionCustomRealtime: true,
        cloudTranscriptionModel: "whisper-1",
      }),
    },
    "openai-realtime",
  ],
  [
    "gpt-4o-transcribe also resolves to openai-realtime",
    { settings: settingsWith({ cloudTranscriptionModel: "gpt-4o-transcribe" }) },
    "openai-realtime",
  ],
  [
    "tinfoil provider wins regardless of model",
    { settings: settingsWith({ cloudTranscriptionProvider: "tinfoil" }) },
    "tinfoil-realtime",
  ],
  [
    "corti byok streams over corti's own channels",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "corti",
        cloudTranscriptionMode: "byok",
      }),
    },
    "corti",
  ],
  [
    "corti on openwhispr cloud is not corti streaming; realtime model still wins",
    { settings: settingsWith({ cloudTranscriptionProvider: "corti" }) },
    "openai-realtime",
  ],
  [
    "gemini's live model routes to its own channels",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "gemini",
        cloudTranscriptionModel: "gemini-3.5-transcribe-live",
      }),
    },
    "gemini",
  ],
  [
    "gemini-transcribe-live-1 routes to gemini in managed mode",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "gemini",
        cloudTranscriptionModel: "gemini-transcribe-live-1",
      }),
    },
    "gemini",
  ],
  [
    "gemini-transcribe-live-1 routes to gemini in BYOK mode",
    {
      settings: settingsWith({
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "gemini",
        cloudTranscriptionModel: "gemini-transcribe-live-1",
      }),
    },
    "gemini",
  ],
  [
    "gemini's batch model keeps the dictation default (HTTP, not streaming)",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "gemini",
        cloudTranscriptionModel: "gemini-3.5-transcribe",
      }),
    },
    "openai-realtime",
  ],
  [
    "gemini-transcribe-1 batch model stays off gemini streaming in managed mode",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "gemini",
        cloudTranscriptionModel: "gemini-transcribe-1",
      }),
    },
    "openai-realtime",
  ],
  [
    "gemini-transcribe-1 batch model stays off gemini streaming in BYOK mode",
    {
      settings: settingsWith({
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "gemini",
        cloudTranscriptionModel: "gemini-transcribe-1",
      }),
    },
    "openai-realtime",
  ],
  [
    "elevenlabs Scribe v3 Live in BYOK mode streams over elevenlabs-realtime",
    {
      settings: settingsWith({
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "elevenlabs",
        cloudTranscriptionModel: "scribe_v3_live",
      }),
    },
    "elevenlabs-realtime",
  ],
  [
    "elevenlabs batch Scribe v3 stays off elevenlabs-realtime",
    {
      settings: settingsWith({
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "elevenlabs",
        cloudTranscriptionModel: "scribe_v3",
      }),
    },
    "openai-realtime",
  ],
  [
    "elevenlabs Scribe v3 Live on OpenWhispr Cloud stays on the managed path",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "elevenlabs",
        cloudTranscriptionModel: "scribe_v3_live",
      }),
    },
    "openai-realtime",
  ],
  [
    "deepgram byok streams over deepgram's own channels",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "deepgram",
        cloudTranscriptionModel: "nova-3",
        cloudTranscriptionMode: "byok",
      }),
    },
    "deepgram",
  ],
  [
    "assemblyai byok streams over assemblyai's own channels",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "assemblyai",
        cloudTranscriptionModel: "universal-streaming-english",
        cloudTranscriptionMode: "byok",
      }),
    },
    "assemblyai",
  ],
  [
    "a stale OpenAI realtime model cannot hijack a byok streaming-only provider",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "deepgram",
        cloudTranscriptionModel: "gpt-4o-mini-transcribe",
        cloudTranscriptionMode: "byok",
      }),
    },
    "deepgram",
  ],
  [
    "deepgram on openwhispr cloud stays on the managed path",
    { settings: settingsWith({ cloudTranscriptionProvider: "deepgram" }) },
    "openai-realtime",
  ],
  [
    "batch model in notes context defaults to deepgram",
    { settings: settingsWith({ cloudTranscriptionModel: "whisper-1" }), context: "notes" },
    "deepgram",
  ],
  [
    "batch model in dictation context defaults to openai-realtime",
    { settings: settingsWith({ cloudTranscriptionModel: "whisper-1" }) },
    "openai-realtime",
  ],
  [
    "server sttConfig picks the streaming provider for batch models",
    {
      settings: settingsWith({ cloudTranscriptionModel: "whisper-1" }),
      sttConfig: { streamingProvider: "assemblyai" },
    },
    "assemblyai",
  ],
  [
    "managed gemini rollout overrides stale OpenAI realtime model",
    {
      settings: settingsWith({ cloudTranscriptionModel: "gpt-4o-mini-transcribe" }),
      sttConfig: { dictation: { mode: "streaming" }, streamingProvider: "gemini" },
    },
    "gemini",
  ],
];

for (const [
  name,
  { settings = settingsWith({}), context = "dictation", sttConfig = null },
  expected,
] of RESOLUTION_MATRIX) {
  test(`resolution: ${name}`, async () => {
    const { resolveStreamingProviderName } = await loadRouting();
    assert.equal(resolveStreamingProviderName({ settings, context, sttConfig }), expected);
  });
}

test("resolution: every matrix outcome is a renderer channel binding", async () => {
  const { resolveStreamingProviderName } = await loadRouting();
  for (const [
    ,
    { settings = settingsWith({}), context = "dictation", sttConfig = null },
  ] of RESOLUTION_MATRIX) {
    const name = resolveStreamingProviderName({ settings, context, sttConfig });
    assert.ok(
      RENDERER_STREAMING_PROVIDERS.includes(name),
      `resolver emitted "${name}", which has no STREAMING_PROVIDERS entry`
    );
  }
});

const GEMINI_LIVE = {
  cloudTranscriptionProvider: "gemini",
  cloudTranscriptionModel: "gemini-3.5-transcribe-live",
};

// [description, { settings, sttConfig }, resolved provider, counts toward Cloud usage]
const METERING_MATRIX = [
  ["managed openai-realtime", {}, "openai-realtime", true],
  [
    "openai-realtime on the user's key",
    { settings: settingsWith({ cloudTranscriptionMode: "byok" }) },
    "openai-realtime",
    false,
  ],
  ["managed gemini live", { settings: settingsWith(GEMINI_LIVE) }, "gemini", true],
  [
    "gemini live on the user's key (#2558)",
    { settings: settingsWith({ ...GEMINI_LIVE, cloudTranscriptionMode: "byok" }) },
    "gemini",
    false,
  ],
  [
    "tinfoil left selected in Cloud mode still streams on the user's key",
    { settings: settingsWith({ cloudTranscriptionProvider: "tinfoil" }) },
    "tinfoil-realtime",
    false,
  ],
  [
    "corti on the user's credentials",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "corti",
        cloudTranscriptionMode: "byok",
      }),
    },
    "corti",
    false,
  ],
  [
    "deepgram on the user's key",
    {
      settings: settingsWith({
        cloudTranscriptionProvider: "deepgram",
        cloudTranscriptionModel: "nova-3",
        cloudTranscriptionMode: "byok",
      }),
    },
    "deepgram",
    false,
  ],
  [
    "managed hosted-stt",
    { sttConfig: { dictation: { mode: "streaming" }, streamingProvider: "hosted-stt" } },
    "hosted-stt",
    true,
  ],
  [
    "managed gemini rollout",
    { sttConfig: { dictation: { mode: "streaming" }, streamingProvider: "gemini" } },
    "gemini",
    true,
  ],
  [
    "self-hosted hosted-stt",
    {
      settings: settingsWith({
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionModel: "orukeet-v0.1.0",
        cloudTranscriptionBaseUrl: "http://localhost:9000",
      }),
    },
    "hosted-stt",
    false,
  ],
];

for (const [
  name,
  { settings = settingsWith({}), sttConfig = null },
  provider,
  metered,
] of METERING_MATRIX) {
  test(`metering: ${name}`, async () => {
    const { resolveStreamingProviderName, buildStreamingSessionOptions, isCloudMeteredStream } =
      await loadRouting();
    const providerName = resolveStreamingProviderName({
      settings,
      context: "dictation",
      sttConfig,
    });
    assert.equal(providerName, provider);
    const options = buildStreamingSessionOptions({ providerName, settings, language: "auto" });
    assert.equal(isCloudMeteredStream(options), metered);
  });
}

test("options: openai-realtime sends provider explicitly and no preview (#1624)", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const options = buildStreamingSessionOptions({
    providerName: "openai-realtime",
    settings: settingsWith({}),
    language: "en",
    keyterms: ["OpenWhispr"],
  });
  assert.deepEqual(options, {
    provider: "openai-realtime",
    sampleRate: 16000,
    language: "en",
    keyterms: ["OpenWhispr"],
    model: "gpt-4o-mini-transcribe",
    mode: "openwhispr",
    environment: undefined,
    tenant: undefined,
  });
});

test("options: a language only Sarvam transcribes reaches only Sarvam's socket", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  for (const providerName of ["deepgram", "assemblyai", "openai-realtime", "gemini", "sarvam"]) {
    const options = buildStreamingSessionOptions({
      providerName,
      settings: settingsWith({}),
      language: "brx",
    });
    assert.equal(options.language, providerName === "sarvam" ? "brx" : undefined, providerName);
  }
});

test("options: tinfoil-realtime keeps its always-on preview (#1120)", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const options = buildStreamingSessionOptions({
    providerName: "tinfoil-realtime",
    settings: settingsWith({
      cloudTranscriptionProvider: "tinfoil",
      cloudTranscriptionModel: "kyutai-stt",
      cloudTranscriptionMode: "byok",
    }),
    language: "auto",
    keyterms: [],
  });
  assert.deepEqual(options, {
    provider: "tinfoil-realtime",
    sampleRate: 16000,
    language: undefined,
    keyterms: [],
    model: "kyutai-stt",
    mode: "byok",
    environment: undefined,
    tenant: undefined,
    preview: true,
  });
});

test("tinfoil realtime does not request the main-side preview for a voice-assistant recording", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const options = buildStreamingSessionOptions({
    providerName: "tinfoil-realtime",
    settings: { cloudTranscriptionModel: "m", cloudTranscriptionMode: "byok" },
    language: "en",
    keyterms: [],
    voiceAgentRequested: true,
  });
  assert.equal(options.preview, undefined);
});

test("options: corti carries environment and tenant; auto language is omitted", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const options = buildStreamingSessionOptions({
    providerName: "corti",
    settings: settingsWith({
      cloudTranscriptionProvider: "corti",
      cloudTranscriptionMode: "byok",
      cloudTranscriptionModel: "corti-stt",
      cortiEnvironment: "eu",
      cortiTenant: "acme",
    }),
    language: "auto",
    keyterms: ["hba1c"],
  });
  assert.equal(options.provider, "corti");
  assert.equal(options.mode, "byok");
  assert.equal(options.environment, "eu");
  assert.equal(options.tenant, "acme");
  assert.equal(options.language, undefined);
});

test("options: provider is stamped for every renderer channel binding", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  for (const providerName of RENDERER_STREAMING_PROVIDERS) {
    const options = buildStreamingSessionOptions({
      providerName,
      settings: settingsWith({}),
      language: "en",
      keyterms: [],
    });
    assert.equal(options.provider, providerName);
  }
});

test("closure: shared-channel dictation providers have token entries under their own names", async () => {
  const { REALTIME_TOKEN_PROVIDERS } = await loadTokens();
  for (const provider of SHARED_CHANNEL_PROVIDERS) {
    assert.equal(
      typeof REALTIME_TOKEN_PROVIDERS[provider],
      "function",
      `${provider} reaches fetchRealtimeToken but has no token entry`
    );
  }
});

test("closure: every personal meeting provider has a token entry", async () => {
  const { REALTIME_TOKEN_PROVIDERS } = await loadTokens();
  const { ALLOWED_MEETING_PROVIDERS } = await loadMeeting();
  for (const provider of ALLOWED_MEETING_PROVIDERS) {
    // Local, self-hosted HTTP batch, and enterprise profiles open no token-minted socket.
    if (provider === "local" || provider === "self-hosted" || provider === "enterprise-realtime")
      continue;
    assert.equal(
      typeof REALTIME_TOKEN_PROVIDERS[provider],
      "function",
      `${provider} is meeting-allowed but has no token entry`
    );
  }
});

test("Hosted STT options mark only a configured Self-Hosted route for custom headers", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const settings = {
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionModel: "orukeet-v0.1.0",
    cloudTranscriptionBaseUrl: "https://custom.example.com/v1",
  };
  for (const transcriptionMode of ["providers", "self-hosted"]) {
    const options = buildStreamingSessionOptions({
      providerName: "hosted-stt",
      settings: { ...settings, transcriptionMode },
      language: "auto",
    });
    assert.equal(
      options.transcriptionMode,
      undefined,
      "a legacy custom route with no remote URL is not Self-Hosted"
    );
  }
  const options = buildStreamingSessionOptions({
    providerName: "hosted-stt",
    settings: {
      ...settings,
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: "https://own.example.com/v1",
    },
    language: "auto",
  });
  assert.equal(options.transcriptionMode, "self-hosted");
});

test("options: sarvam resolves a model left by another provider before connecting", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const build = (cloudTranscriptionModel) =>
    buildStreamingSessionOptions({
      providerName: "sarvam",
      settings: settingsWith({
        cloudTranscriptionProvider: "sarvam",
        cloudTranscriptionMode: "byok",
        cloudTranscriptionModel,
        sarvamMode: "translate",
        customDictionary: ["OpenWhispr"],
      }),
      language: "hi",
    });
  const stale = build("gpt-4o-mini-transcribe");
  assert.equal(stale.sarvamMode, "translate");
  assert.equal(stale.model, "saaras:v4");
  assert.deepEqual(stale.keyterms, ["OpenWhispr"]);
  const v3 = build("saaras:v3");
  assert.equal(v3.model, "saaras:v3");
  assert.equal(v3.keyterms, undefined);
});

test("options: managed gemini forwards pipelineOptions while BYOK gemini omits them", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const pipelineOptions = { language: "en", customDictionary: ["OpenWhispr"] };
  const managed = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: settingsWith({ cloudTranscriptionMode: "openwhispr" }),
    language: "en",
    pipelineOptions,
  });
  assert.deepEqual(managed.pipelineOptions, pipelineOptions);

  const byok = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: settingsWith({ cloudTranscriptionMode: "byok" }),
    language: "en",
    pipelineOptions,
  });
  assert.equal(byok.pipelineOptions, undefined);
});

test("options: BYOK gemini forwards geminiMode for dictation and forces verbatim for assistant, translation, and managed", async () => {
  const { buildStreamingSessionOptions } = await loadRouting();
  const smartSettings = settingsWith({
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "gemini",
    cloudTranscriptionModel: "gemini-transcribe-live-1",
    geminiTranscriptionMode: "smart",
  });

  const normal = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: smartSettings,
    language: "zh",
  });
  assert.equal(normal.geminiMode, "smart");

  const assistant = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: smartSettings,
    language: "zh",
    voiceAgentRequested: true,
  });
  assert.equal(assistant.geminiMode, "verbatim");

  const translation = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: smartSettings,
    language: "zh",
    translationRequested: true,
  });
  assert.equal(translation.geminiMode, "verbatim");

  const managed = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: settingsWith({
      cloudTranscriptionMode: "openwhispr",
      geminiTranscriptionMode: "smart",
    }),
    language: "zh",
  });
  assert.equal(managed.geminiMode, undefined);

  const policyBlocked = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: smartSettings,
    language: "zh",
    geminiSmartAllowed: false,
  });
  assert.equal(policyBlocked.geminiMode, "verbatim");

  const customCleanup = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: {
      ...smartSettings,
      useCleanupModel: true,
      customPrompts: { cleanup: "Bullet points only." },
    },
    language: "zh",
    cleanupReachable: true,
  });
  assert.equal(customCleanup.geminiMode, "verbatim");

  const toneCleanup = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: { ...smartSettings, useCleanupModel: true, toneStyleEnabled: true },
    language: "zh",
    cleanupReachable: true,
  });
  assert.equal(toneCleanup.geminiMode, "verbatim");

  // When no separate cleanup model is reachable, Smart mode still runs even with Tone & Style toggled.
  const unreachableOwnCleanup = buildStreamingSessionOptions({
    providerName: "gemini",
    settings: { ...smartSettings, useCleanupModel: true, toneStyleEnabled: true },
    language: "zh",
    cleanupReachable: false,
  });
  assert.equal(unreachableOwnCleanup.geminiMode, "smart");
});
