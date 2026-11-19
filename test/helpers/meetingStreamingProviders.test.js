const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/meetingStreamingProviders.js");

test("tinfoil-realtime resolves to the Tinfoil client, never the OpenAI default", async () => {
  const { STREAMING_CLIENT_BY_PROVIDER } = await load();
  const { TinfoilRealtimeStreaming } =
    await import("../../src/helpers/tinfoilRealtimeStreaming.js");
  const OpenAIRealtimeStreaming = (await import("../../src/helpers/openaiRealtimeStreaming.js"))
    .default;

  assert.equal(STREAMING_CLIENT_BY_PROVIDER["tinfoil-realtime"], TinfoilRealtimeStreaming);
  assert.notEqual(STREAMING_CLIENT_BY_PROVIDER["tinfoil-realtime"], OpenAIRealtimeStreaming);
});

test("openai-compatible-realtime resolves to its own client, never the OpenAI default", async () => {
  const { STREAMING_CLIENT_BY_PROVIDER, ALLOWED_MEETING_PROVIDERS } = await load();
  const { OpenAICompatibleRealtimeStreaming } =
    await import("../../src/helpers/openaiCompatibleRealtimeStreaming.js");
  const OpenAIRealtimeStreaming = (await import("../../src/helpers/openaiRealtimeStreaming.js"))
    .default;

  const client = STREAMING_CLIENT_BY_PROVIDER["openai-compatible-realtime"];
  assert.equal(client, OpenAICompatibleRealtimeStreaming);
  assert.notEqual(client, OpenAIRealtimeStreaming);
  assert.equal(ALLOWED_MEETING_PROVIDERS.has("openai-compatible-realtime"), true);
});

test("every allowed realtime provider has a streaming client (no silent OpenAI fallback)", async () => {
  const { STREAMING_CLIENT_BY_PROVIDER, ALLOWED_MEETING_PROVIDERS } = await load();

  for (const provider of ALLOWED_MEETING_PROVIDERS) {
    if (provider === "local") continue;
    assert.equal(
      typeof STREAMING_CLIENT_BY_PROVIDER[provider],
      "function",
      `${provider} is allowed but would fall through to the OpenAI default class`
    );
  }
});

test("allow-list accepts tinfoil-realtime and local", async () => {
  const { ALLOWED_MEETING_PROVIDERS } = await load();

  assert.equal(ALLOWED_MEETING_PROVIDERS.has("tinfoil-realtime"), true);
  assert.equal(ALLOWED_MEETING_PROVIDERS.has("local"), true);
});

test("every provider note recording offers is one the main process accepts", async () => {
  const { ALLOWED_MEETING_PROVIDERS } = await load();
  const { MEETING_STREAMING_PROVIDER_IDS } =
    await import("../../src/helpers/meetingTranscriptionRouting.js");

  // Note recording derives its streaming provider id by concatenation
  // (`${provider.id}-realtime`), so an offered catalog id with no client class
  // is rejected at meeting-transcription-prepare with no user-visible message.
  for (const id of MEETING_STREAMING_PROVIDER_IDS) {
    assert.equal(
      ALLOWED_MEETING_PROVIDERS.has(`${id}-realtime`),
      true,
      `${id} is offered for note recording but ${id}-realtime has no streaming client`
    );
  }
});

test("a dictation-only streaming provider is not offered for note recording", async () => {
  const { getStreamingTranscriptionProviders, getMeetingStreamingTranscriptionProviders } =
    await import("../../src/models/ModelRegistry.ts");

  const streamingIds = getStreamingTranscriptionProviders().map((provider) => provider.id);
  const meetingIds = getMeetingStreamingTranscriptionProviders().map((provider) => provider.id);

  assert.ok(streamingIds.includes("gemini"), "gemini ships a streaming dictation model");
  assert.equal(meetingIds.includes("gemini"), false);
});

test("note recording sends a language only Sarvam transcribes to Sarvam alone", async () => {
  const { getMeetingStreamingTranscriptionProviders } =
    await import("../../src/models/ModelRegistry.ts");
  const { resolveMeetingTranscriptionOptions } =
    await import("../../src/helpers/meetingTranscriptionRouting.js");
  const byokProviders = getMeetingStreamingTranscriptionProviders();
  for (const selectedProvider of ["deepgram", "assemblyai", "elevenlabs", "sarvam"]) {
    const route = resolveMeetingTranscriptionOptions({
      transcriptionMode: "providers",
      byokProviders,
      selectedProvider,
      language: "or",
    });
    assert.equal(route.language, selectedProvider === "sarvam" ? "or" : undefined);
  }
  const cloud = resolveMeetingTranscriptionOptions({
    transcriptionMode: "openwhispr",
    language: "or",
  });
  assert.equal(cloud.language, undefined);
  const local = resolveMeetingTranscriptionOptions({
    transcriptionMode: "local",
    localProvider: "whisper",
    language: "or",
  });
  // Local engines fall back on their own (Whisper detects, Cohere uses English).
  assert.equal(local.language, "or");
});

test("note recording routes both Saaras models through the personal Sarvam account", async () => {
  const { getMeetingStreamingTranscriptionProviders } =
    await import("../../src/models/ModelRegistry.ts");
  const { resolveMeetingTranscriptionOptions } =
    await import("../../src/helpers/meetingTranscriptionRouting.js");
  const { fetchRealtimeTokenForProvider } =
    await import("../../src/helpers/realtimeTokenProviders.js");
  const { getMeetingStreamingClient, getMeetingConnectionKey } = await load();
  const { SarvamMeetingStreaming } = require("../../src/helpers/sarvamRealtimeStreaming");
  const providers = getMeetingStreamingTranscriptionProviders();
  const sarvam = providers.find((provider) => provider.id === "sarvam");
  assert.deepEqual(
    sarvam.models.map(({ id }) => id),
    ["saaras:v4", "saaras:v3"]
  );
  for (const selectedModel of [undefined, "saaras:v3"]) {
    const route = resolveMeetingTranscriptionOptions({
      transcriptionMode: "providers",
      byokProviders: providers,
      selectedProvider: "sarvam",
      selectedModel,
      sarvamMode: "verbatim",
      language: "hi",
      keyterms: ["OpenWhispr"],
    });
    assert.equal(route.model, selectedModel ?? "saaras:v4");
    assert.equal(route.language, "hi");
    assert.notEqual(
      getMeetingConnectionKey(route),
      getMeetingConnectionKey({ ...route, sarvamMode: "translate" })
    );
    assert.equal(route.sarvamMode, "verbatim");
    assert.deepEqual(route.keyterms, selectedModel ? undefined : ["OpenWhispr"]);
    assert.equal(getMeetingStreamingClient(route.provider), SarvamMeetingStreaming);
    const credentials = { environmentManager: { getSarvamKey: () => "personal" } };
    assert.deepEqual(
      await fetchRealtimeTokenForProvider(route.provider, credentials, route, { streams: 2 }),
      ["personal", "personal"]
    );
    await assert.rejects(
      fetchRealtimeTokenForProvider(
        route.provider,
        { environmentManager: { getSarvamKey: () => "" } },
        route
      ),
      { code: "NO_API" }
    );
  }
});

// The intersection is an allow-list, so a new streaming provider is silently
// excluded from note recording unless it is listed. Deepgram and AssemblyAI are
// the managed note-recording providers and must stay admitted.
test("deepgram and assemblyai are offered for note recording", async () => {
  const { getMeetingStreamingTranscriptionProviders } =
    await import("../../src/models/ModelRegistry.ts");

  const meetingIds = getMeetingStreamingTranscriptionProviders().map((provider) => provider.id);
  assert.ok(meetingIds.includes("deepgram"));
  assert.ok(meetingIds.includes("assemblyai"));
});

test("allow-list rejects unknown and batch-only providers", async () => {
  const { ALLOWED_MEETING_PROVIDERS } = await load();

  // The bare ids are live settings values now, so they must not be mistaken for
  // meeting provider ids (which always carry the "-realtime" suffix).
  for (const provider of [
    "tinfoil",
    "openai",
    "deepgram",
    "assemblyai",
    "mistral-realtime",
    "grok-stt",
    "",
    undefined,
  ]) {
    assert.equal(ALLOWED_MEETING_PROVIDERS.has(provider), false, `${provider} must be rejected`);
  }
});

test("client lookup fails closed instead of defaulting to OpenAI", async () => {
  const { getMeetingStreamingClient } = await load();

  assert.throws(() => getMeetingStreamingClient("unknown-realtime"), /Unsupported meeting/);
});

test("OpenAI-derived streaming clients carry their own provider log label", async () => {
  const { STREAMING_CLIENT_BY_PROVIDER } = await load();
  const OpenAIRealtimeStreaming = (await import("../../src/helpers/openaiRealtimeStreaming.js"))
    .default;
  const baseLabel = new OpenAIRealtimeStreaming().providerLabel;

  assert.equal(typeof baseLabel, "string");
  assert.ok(baseLabel.length > 0, "the base class must define a provider log label");

  for (const [provider, StreamingClient] of Object.entries(STREAMING_CLIENT_BY_PROVIDER)) {
    if (StreamingClient === OpenAIRealtimeStreaming) continue;
    if (!(StreamingClient.prototype instanceof OpenAIRealtimeStreaming)) continue;
    assert.notEqual(
      new StreamingClient().providerLabel,
      baseLabel,
      `${provider} inherits the OpenAI log label and would misreport where audio goes`
    );
  }
});

test("connection identity includes every provider-specific option", async () => {
  const { getMeetingConnectionKey } = await load();
  const options = {
    provider: "corti-realtime",
    model: "corti-transcribe",
    language: "en",
    mode: "byok",
    environment: "us",
    tenant: "tenant-a",
    keyterms: ["OpenWhispr"],
  };

  assert.equal(getMeetingConnectionKey(options), getMeetingConnectionKey({ ...options }));
  assert.notEqual(
    getMeetingConnectionKey(options),
    getMeetingConnectionKey({ ...options, provider: "tinfoil-realtime" })
  );
  assert.notEqual(
    getMeetingConnectionKey(options),
    getMeetingConnectionKey({ ...options, tenant: "tenant-b" })
  );

  // A warm self-hosted connection must not be reused for a different server.
  const selfHosted = {
    provider: "openai-compatible-realtime",
    url: "ws://192.168.1.20:9000/v1/realtime",
    model: "whisper",
    mode: "self-hosted",
  };
  assert.notEqual(
    getMeetingConnectionKey(selfHosted),
    getMeetingConnectionKey({ ...selfHosted, url: "ws://192.168.1.21:9000/v1/realtime" })
  );
});

test("connection identity follows key saves exactly when the token comes from a saved key", async () => {
  const { STREAMING_CLIENT_BY_PROVIDER, getMeetingConnectionKey } = await load();
  const { fetchRealtimeTokenForProvider } =
    await import("../../src/helpers/realtimeTokenProviders.js");

  for (const provider of Object.keys(STREAMING_CLIENT_BY_PROVIDER).filter(
    (id) => id !== "enterprise-realtime"
  )) {
    for (const mode of ["byok", "openwhispr", "self-hosted"]) {
      let readsSavedKey = false;
      const savedKey = () => {
        readsSavedKey = true;
        return "key";
      };
      // The self-hosted entry releases its key only for a connection naming its server.
      const options = {
        provider,
        mode,
        purpose: "meeting",
        url: "ws://127.0.0.1:9000/v1/realtime",
      };
      const token = fetchRealtimeTokenForProvider(
        provider,
        {
          environmentManager: new Proxy({}, { get: () => savedKey }),
          proxyFetch: async () => ({ ok: true, json: async () => ({ token: "token" }) }),
          postServerToken: async () => ({ token: "token", clientSecret: "token" }),
          mintCortiToken: async () => ({ token: savedKey() }),
        },
        options
      );
      if (provider === "sarvam-realtime" && mode !== "byok") {
        await assert.rejects(token, /personal API key/);
      } else {
        await token;
      }
      assert.equal(
        getMeetingConnectionKey(options, 1) !== getMeetingConnectionKey(options, 2),
        readsSavedKey,
        `${provider} (${mode})`
      );
    }
  }
});

test("elevenlabs-realtime resolves to the ElevenLabs client and Note Recording offers it", async () => {
  const { STREAMING_CLIENT_BY_PROVIDER, ALLOWED_MEETING_PROVIDERS, getMeetingConnectionKey } =
    await load();
  const { default: ElevenLabsStreaming } = await import("../../src/helpers/elevenLabsStreaming.js");
  const {
    getMeetingStreamingTranscriptionProviders,
    getDictationTranscriptionProviders,
    getUploadTranscriptionProviders,
  } = await import("../../src/models/ModelRegistry.ts");

  assert.equal(STREAMING_CLIENT_BY_PROVIDER["elevenlabs-realtime"], ElevenLabsStreaming);
  assert.equal(ALLOWED_MEETING_PROVIDERS.has("elevenlabs-realtime"), true);
  assert.equal(ALLOWED_MEETING_PROVIDERS.has("elevenlabs"), false);

  const meeting = getMeetingStreamingTranscriptionProviders().find((p) => p.id === "elevenlabs");
  assert.deepEqual(
    meeting?.models.map((m) => m.id),
    ["scribe_v3_live"]
  );
  const dictation = getDictationTranscriptionProviders().find((p) => p.id === "elevenlabs");
  assert.deepEqual(
    dictation?.models.map((m) => m.id),
    ["scribe_v3", "scribe_v2"],
    "the realtime model has nothing to run outside Note Recording"
  );
  const upload = getUploadTranscriptionProviders().find((p) => p.id === "elevenlabs");
  assert.deepEqual(
    upload?.models.map((m) => m.id),
    ["scribe_v3", "scribe_v2"]
  );

  // The saved key is the socket's credential, so a key save makes a new connection.
  const options = { provider: "elevenlabs-realtime", mode: "byok", keyterms: ["A"] };
  assert.notEqual(getMeetingConnectionKey(options, 1), getMeetingConnectionKey(options, 2));
  assert.notEqual(
    getMeetingConnectionKey(options, 1),
    getMeetingConnectionKey({ ...options, keyterms: ["B"] }, 1),
    "a dictionary change makes a new connection"
  );
});

test("enterprise meeting reuse is scoped to workspace, profile and credential generation", async () => {
  const { getMeetingConnectionKey } = await load();
  const options = {
    provider: "enterprise-realtime",
    mode: "enterprise",
    managedContext: { workspaceId: "workspace-a", generation: 1 },
    enterpriseConnection: {
      endpoint: "wss://gateway.test/realtime",
      protocol: "openai-transcription-ga",
    },
  };
  const original = getMeetingConnectionKey(options, 1);
  assert.notEqual(original, getMeetingConnectionKey(options, 2));
  assert.notEqual(
    original,
    getMeetingConnectionKey(
      { ...options, managedContext: { workspaceId: "workspace-b", generation: 1 } },
      1
    )
  );
  assert.notEqual(
    original,
    getMeetingConnectionKey(
      { ...options, managedContext: { workspaceId: "workspace-a", generation: 2 } },
      1
    )
  );
});

test("policy never judges a saved-key provider as OpenWhispr cloud, whatever mode the start names", async () => {
  const { SAVED_KEY_PROVIDERS } = await load();
  const { realtimeSelection } = require("../../src/helpers/productPolicy");

  assert.ok(SAVED_KEY_PROVIDERS.has("elevenlabs-realtime"));
  for (const provider of SAVED_KEY_PROVIDERS) {
    // Bring-your-own-key, except a self-hosted server's optional key, which is judged Self-Hosted.
    const expected =
      provider === "openai-compatible-realtime"
        ? { mode: "self-hosted", provider: "openai-compatible" }
        : { mode: "providers", provider: provider.replace(/-realtime$/, "") };
    assert.deepEqual(realtimeSelection({ provider, mode: "openwhispr" }), expected, provider);
  }
});
