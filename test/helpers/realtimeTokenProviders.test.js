const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/realtimeTokenProviders.js");

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const deps = (overrides = {}) => ({
  environmentManager: {
    getOpenAIKey: () => "sk-openai",
    getTinfoilKey: () => "tk-tinfoil",
    getDeepgramKey: () => "dg-key",
    getAssemblyAIKey: () => "aai-key",
    getGeminiKey: () => "gm-key",
    getElevenlabsKey: () => "xi-key",
    ...overrides.environmentManager,
  },
  proxyFetch: overrides.proxyFetch || (async () => jsonResponse(200, { token: "aai-token" })),
  postServerToken: overrides.postServerToken || (async () => ({ token: "server-token" })),
  mintCortiToken: overrides.mintCortiToken || (async () => ({ token: "corti-token" })),
});

test("provider-less and unknown providers fail closed with the exact #1480 message", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  for (const provider of [undefined, "grok-realtime", "openai"]) {
    await assert.rejects(
      fetchRealtimeTokenForProvider(provider, deps(), { mode: "byok" }),
      new Error(`Unsupported realtime token provider: ${provider}`)
    );
  }
});

test("openai byok returns the key; dual-stream duplicates it", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  assert.equal(
    await fetchRealtimeTokenForProvider("openai-realtime", deps(), { mode: "byok" }),
    "sk-openai"
  );
  assert.deepEqual(
    await fetchRealtimeTokenForProvider(
      "openai-realtime",
      deps(),
      { mode: "byok" },
      { streams: 2 }
    ),
    ["sk-openai", "sk-openai"]
  );
});

test("openai cloud mints per-stream client secrets and validates the dual pair", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  const calls = [];
  const cloudDeps = deps({
    postServerToken: async (path, body) => {
      calls.push({ path, body });
      return { clientSecret: "cs-single", clientSecrets: ["cs-a", "cs-b"] };
    },
  });
  const options = {
    mode: "openwhispr",
    model: "gpt-4o-mini-transcribe",
    language: "en",
    purpose: "dictation",
  };

  assert.equal(
    await fetchRealtimeTokenForProvider("openai-realtime", cloudDeps, options),
    "cs-single"
  );
  assert.deepEqual(
    await fetchRealtimeTokenForProvider("openai-realtime", cloudDeps, options, { streams: 2 }),
    ["cs-a", "cs-b"]
  );
  assert.deepEqual(calls[0], {
    path: "/api/openai-realtime-token",
    body: { model: "gpt-4o-mini-transcribe", language: "en", streams: 1, purpose: "dictation" },
  });
  assert.equal(calls[1].body.streams, 2);

  await assert.rejects(
    fetchRealtimeTokenForProvider(
      "openai-realtime",
      deps({ postServerToken: async () => ({ clientSecrets: ["only-one"] }) }),
      options,
      { streams: 2 }
    ),
    /Expected two client secrets/
  );
});

test("tinfoil missing key carries the NO_API code the renderer's fallback keys on", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  const noKey = deps({ environmentManager: { getTinfoilKey: () => "" } });
  await assert.rejects(
    fetchRealtimeTokenForProvider("tinfoil-realtime", noKey, { mode: "byok" }),
    (err) => err.code === "NO_API"
  );
});

test("assemblyai byok mints one live token per stream", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  let mints = 0;
  const liveDeps = deps({
    proxyFetch: async () => jsonResponse(200, { token: `aai-${++mints}` }),
  });
  assert.deepEqual(
    await fetchRealtimeTokenForProvider(
      "assemblyai-realtime",
      liveDeps,
      { mode: "byok" },
      { streams: 2 }
    ),
    ["aai-1", "aai-2"]
  );
});

test("deepgram byok duplicates the key; cloud mints per stream", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  assert.deepEqual(
    await fetchRealtimeTokenForProvider(
      "deepgram-realtime",
      deps(),
      { mode: "byok" },
      { streams: 2 }
    ),
    ["dg-key", "dg-key"]
  );
  let mints = 0;
  const cloudDeps = deps({ postServerToken: async () => ({ token: `dg-${++mints}` }) });
  assert.deepEqual(
    await fetchRealtimeTokenForProvider(
      "deepgram-realtime",
      cloudDeps,
      { mode: "openwhispr", purpose: "meeting" },
      { streams: 2 }
    ),
    ["dg-1", "dg-2"]
  );
});

test("gemini byok duplicates the raw key; cloud mints one token per stream", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  // The raw key opens the Live socket itself and survives any number of
  // handshakes, so both streams share it.
  assert.deepEqual(
    await fetchRealtimeTokenForProvider(
      "gemini-realtime",
      deps(),
      { mode: "byok" },
      { streams: 2 }
    ),
    ["gm-key", "gm-key"]
  );
  // Managed tokens are minted with uses:1 — a shared token would be rejected
  // at the second handshake with close code 1011.
  let mints = 0;
  const cloudDeps = deps({ postServerToken: async () => ({ token: `gm-${++mints}` }) });
  assert.deepEqual(
    await fetchRealtimeTokenForProvider(
      "gemini-realtime",
      cloudDeps,
      { mode: "openwhispr", purpose: "dictation" },
      { streams: 2 }
    ),
    ["gm-1", "gm-2"]
  );
  await assert.rejects(
    fetchRealtimeTokenForProvider("gemini-realtime", deps({ postServerToken: async () => ({}) }), {
      mode: "openwhispr",
      purpose: "dictation",
    }),
    /No Gemini token received/
  );

  // Regional gateway v1 mint forwards language + cleanupOptions and returns routed model info.
  const gwBodies = [];
  const gwDeps = deps({
    postServerToken: async (_path, body) => {
      gwBodies.push(body);
      return {
        token: "gw-jwt",
        model: "gpt-transcribe",
        routedBackend: "openai-gpt-transcribe",
        websocketUrl: "wss://openwhispr-gemini-stt-eu-123.europe-west1.run.app/v1/gemini/live",
        cleanup: true,
        cleanupModel: "gemma-4-31b",
      };
    },
  });
  const gwSession = await fetchRealtimeTokenForProvider("gemini-realtime", gwDeps, {
    mode: "openwhispr",
    purpose: "dictation",
    gatewayVersion: 1,
    language: "nl",
    cleanupOptions: { language: "nl", customDictionary: ["OpenWhispr"] },
  });
  assert.deepEqual(gwSession, {
    token: "gw-jwt",
    model: "gpt-transcribe",
    routedBackend: "openai-gpt-transcribe",
    websocketUrl: "wss://openwhispr-gemini-stt-eu-123.europe-west1.run.app/v1/gemini/live",
    cleanup: true,
    cleanupModel: "gemma-4-31b",
  });
  assert.deepEqual(gwBodies[0], {
    purpose: "dictation",
    gatewayVersion: 1,
    language: "nl",
    cleanup: true,
    cleanupOptions: { language: "nl", customDictionary: ["OpenWhispr"] },
  });
});

test("corti mints one token and shares it across both streams", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  let mints = 0;
  const cortiDeps = deps({ mintCortiToken: async () => ({ token: `corti-${++mints}` }) });
  assert.deepEqual(
    await fetchRealtimeTokenForProvider("corti-realtime", cortiDeps, {}, { streams: 2 }),
    ["corti-1", "corti-1"]
  );
  assert.equal(mints, 1);
});

test("missing byok keys throw configuration errors, not token errors", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  const empty = {
    getOpenAIKey: () => "",
    getDeepgramKey: () => "",
    getAssemblyAIKey: () => "",
    getGeminiKey: () => "",
  };
  for (const provider of [
    "openai-realtime",
    "deepgram-realtime",
    "assemblyai-realtime",
    "gemini-realtime",
  ]) {
    await assert.rejects(
      fetchRealtimeTokenForProvider(provider, deps({ environmentManager: empty }), {
        mode: "byok",
      }),
      /key configured/
    );
  }
});

test("wire bodies identify dictation and meetings explicitly, including single-stream meetings", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  const wire = [];
  const cloudDeps = deps({
    // `body = {}` mirrors ipcHandlers' postServerToken default, so an entry that
    // posts no body at all is recorded as the `{}` it really sends.
    postServerToken: async (path, body = {}) => {
      // JSON.stringify drops undefined keys exactly like the real fetch does.
      wire.push({ path, json: JSON.stringify(body) });
      return { clientSecret: "cs-single", clientSecrets: ["cs-a", "cs-b"], token: "gm-token" };
    },
  });

  // Dictation: ipcHandlers' connectDictationStreaming passes { mode, provider, language }
  // (base ISO-639-1, undefined for Auto) and never a model — the server owns it (#2050).
  await fetchRealtimeTokenForProvider("openai-realtime", cloudDeps, {
    mode: "openwhispr",
    language: "de",
    purpose: "dictation",
  });
  await fetchRealtimeTokenForProvider("openai-realtime", cloudDeps, {
    mode: "openwhispr",
    language: undefined,
    purpose: "dictation",
  });
  await fetchRealtimeTokenForProvider("openai-realtime", cloudDeps, {
    mode: "openwhispr",
    language: "brx",
    purpose: "dictation",
  });
  // Meeting with system audio.
  await fetchRealtimeTokenForProvider(
    "openai-realtime",
    cloudDeps,
    { mode: "openwhispr", model: "gpt-4o-mini-transcribe", language: "en", purpose: "meeting" },
    { streams: 2 }
  );
  // Meeting whose system audio is unsupported (connectRealtimeStreaming's single-stream
  // branch) — still carries model+language; streams defaults to 1.
  await fetchRealtimeTokenForProvider(
    "openai-realtime",
    cloudDeps,
    {
      mode: "openwhispr",
      model: "gpt-4o-mini-transcribe",
      language: "brx",
      purpose: "meeting",
    },
    { streams: 1 }
  );

  // Gemini is dictation-only and carries the same explicit purpose.
  await fetchRealtimeTokenForProvider("gemini-realtime", cloudDeps, {
    mode: "openwhispr",
    purpose: "dictation",
  });

  assert.deepEqual(
    wire.map(({ path, json }) => ({ path, body: JSON.parse(json) })),
    [
      {
        path: "/api/openai-realtime-token",
        body: { language: "de", streams: 1, purpose: "dictation" },
      },
      { path: "/api/openai-realtime-token", body: { streams: 1, purpose: "dictation" } },
      { path: "/api/openai-realtime-token", body: { streams: 1, purpose: "dictation" } },
      {
        path: "/api/openai-realtime-token",
        body: {
          model: "gpt-4o-mini-transcribe",
          language: "en",
          streams: 2,
          purpose: "meeting",
          includeLogprobs: true,
        },
      },
      {
        path: "/api/openai-realtime-token",
        body: {
          model: "gpt-4o-mini-transcribe",
          streams: 1,
          purpose: "meeting",
          includeLogprobs: true,
        },
      },
      { path: "/api/gemini-live-token", body: { purpose: "dictation" } },
    ]
  );
});

test("managed meeting mints name their recording so the API can meter it", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  const wire = [];
  const cloudDeps = deps({
    postServerToken: async (path, body = {}) => {
      wire.push({ path, body });
      return { clientSecret: "cs-single", clientSecrets: ["cs-a", "cs-b"], token: "token" };
    },
  });
  const meeting = { mode: "openwhispr", purpose: "meeting", sessionId: "recording-1" };

  await fetchRealtimeTokenForProvider("assemblyai-realtime", cloudDeps, meeting, { streams: 2 });
  await fetchRealtimeTokenForProvider("deepgram-realtime", cloudDeps, meeting);
  await fetchRealtimeTokenForProvider("openai-realtime", cloudDeps, meeting, { streams: 2 });
  // A dictation mint never names one, even when its caller holds a session id.
  await fetchRealtimeTokenForProvider("openai-realtime", cloudDeps, {
    ...meeting,
    purpose: "dictation",
  });

  assert.deepEqual(
    wire.map(({ path, body }) => [path, body.meetingSessionId]),
    [
      ["/api/streaming-token", "recording-1"],
      ["/api/streaming-token", "recording-1"],
      ["/api/deepgram-streaming-token", "recording-1"],
      ["/api/openai-realtime-token", "recording-1"],
      ["/api/openai-realtime-token", undefined],
    ]
  );
});

test("a managed mint without an audio purpose is refused before it reaches the server", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  const posted = [];
  const cloudDeps = deps({
    postServerToken: async (path) => {
      posted.push(path);
      return { token: "server-token", clientSecret: "cs" };
    },
  });
  for (const provider of [
    "assemblyai-realtime",
    "deepgram-realtime",
    "gemini-realtime",
    "openai-realtime",
  ]) {
    for (const purpose of [undefined, "upload"]) {
      await assert.rejects(
        fetchRealtimeTokenForProvider(provider, cloudDeps, { mode: "openwhispr", purpose }),
        { code: "AUDIO_PURPOSE_REQUIRED" },
        `${provider} (${purpose})`
      );
    }
  }
  assert.deepEqual(posted, []);
});

// A Cloud note recording whose token request is refused used to toast the API's
// bare "Invalid session" / "Not authenticated"; these codes let it offer sign-in (#2427).
const serverTokenPoster = async (overrides = {}) => {
  const { createServerTokenPoster } = await load();
  return createServerTokenPoster({
    getApiUrl: () => "https://api.example",
    getAuthHeader: async () => ({ Authorization: "Bearer stale" }),
    proxyFetch: async () => jsonResponse(200, { clientSecret: "secret" }),
    withPolicyHeaders: (headers) => headers,
    classifyAndLog: () => ({ isNetworkError: false }),
    ...overrides,
  });
};

test("server tokens: a code-less 401 is AUTH_EXPIRED and keeps the server's message", async () => {
  const post = await serverTokenPoster({
    proxyFetch: async () => jsonResponse(401, { error: "Invalid session" }),
  });
  await assert.rejects(post("/api/openai-realtime-token"), {
    message: "Invalid session",
    code: "AUTH_EXPIRED",
    status: 401,
  });
});

test("server tokens: a missing credential is AUTH_REQUIRED and never reaches the API", async () => {
  let fetched = false;
  const post = await serverTokenPoster({
    getAuthHeader: async () => ({}),
    proxyFetch: async () => {
      fetched = true;
      return jsonResponse(200, {});
    },
  });
  await assert.rejects(post("/api/openai-realtime-token"), {
    message: "Not authenticated",
    code: "AUTH_REQUIRED",
  });
  assert.equal(fetched, false);
});

test("server tokens: codes the API sends are kept, and other refusals stay untagged", async () => {
  const refuse = async (status, body) =>
    (await serverTokenPoster({ proxyFetch: async () => jsonResponse(status, body) }))(
      "/api/openai-realtime-token"
    );
  await assert.rejects(refuse(401, { error: "Session expired", code: "SESSION_REVOKED" }), {
    code: "SESSION_REVOKED",
  });
  await assert.rejects(refuse(403, { error: "Blocked", code: "POLICY_BLOCKED" }), {
    code: "POLICY_BLOCKED",
  });
  await assert.rejects(refuse(500, null), (error) => {
    assert.equal(error.message, "Token request failed: 500");
    assert.equal(error.code, undefined);
    return true;
  });
});

test("server tokens: a network failure is NETWORK_ERROR, not a sign-in prompt", async () => {
  const post = await serverTokenPoster({
    proxyFetch: async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    },
    classifyAndLog: () => ({
      isNetworkError: true,
      code: "ENOTFOUND",
      messageKey: "streaming.errors.cloudUnreachable.dnsBlocked",
    }),
  });
  await assert.rejects(post("/api/openai-realtime-token"), {
    code: "NETWORK_ERROR",
    networkCode: "ENOTFOUND",
  });
});

test("server tokens: a success posts the body with credential and policy headers", async () => {
  const requests = [];
  const post = await serverTokenPoster({
    proxyFetch: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(200, { clientSecret: "secret" });
    },
    withPolicyHeaders: (headers) => ({ ...headers, "x-policy": "applied" }),
  });
  assert.deepEqual(await post("/api/openai-realtime-token", { streams: 1 }), {
    clientSecret: "secret",
  });
  assert.equal(requests[0].url, "https://api.example/api/openai-realtime-token");
  assert.equal(requests[0].init.headers.Authorization, "Bearer stale");
  assert.equal(requests[0].init.headers["x-policy"], "applied");
  assert.equal(requests[0].init.body, '{"streams":1}');
});

test("server tokens: only session refusals count as sign-in refusals", async () => {
  const { isSignInRefusal } = await load();
  const refusal = async (overrides) => {
    try {
      await (
        await serverTokenPoster(overrides)
      )("/api/openai-realtime-token");
    } catch (error) {
      return error;
    }
    assert.fail("expected the token request to be refused");
  };
  assert.equal(
    isSignInRefusal(await refusal({ proxyFetch: async () => jsonResponse(401, {}) })),
    true
  );
  assert.equal(isSignInRefusal(await refusal({ getAuthHeader: async () => ({}) })), true);
  assert.equal(
    isSignInRefusal(
      await refusal({ proxyFetch: async () => jsonResponse(403, { code: "POLICY_BLOCKED" }) })
    ),
    false
  );
  assert.equal(
    isSignInRefusal(await refusal({ proxyFetch: async () => jsonResponse(500, null) })),
    false
  );
});

test("elevenlabs uses the saved key for both streams and fails without one", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  let minted = 0;
  const counting = deps({
    postServerToken: async () => {
      minted++;
      return { token: "server-token" };
    },
  });
  assert.equal(
    await fetchRealtimeTokenForProvider("elevenlabs-realtime", counting, {
      mode: "byok",
      purpose: "meeting",
    }),
    "xi-key"
  );
  assert.deepEqual(
    await fetchRealtimeTokenForProvider(
      "elevenlabs-realtime",
      counting,
      { mode: "byok", purpose: "meeting" },
      { streams: 2 }
    ),
    ["xi-key", "xi-key"]
  );
  assert.equal(minted, 0, "OpenWhispr Cloud never mints for ElevenLabs");

  await assert.rejects(
    fetchRealtimeTokenForProvider(
      "elevenlabs-realtime",
      deps({ environmentManager: { getElevenlabsKey: () => "" } }),
      { mode: "byok", purpose: "meeting" }
    ),
    /No ElevenLabs API key configured/
  );
});

test("ElevenLabs credentials are read only for BYOK dictation or a meeting", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  let reads = 0;
  const credentials = deps({
    environmentManager: {
      getElevenlabsKey() {
        reads++;
        return "test-key";
      },
    },
  });
  for (const options of [
    { mode: "openwhispr", purpose: "dictation" },
    { mode: "byok", purpose: "upload" },
    { mode: "byok", purpose: undefined },
  ]) {
    await assert.rejects(
      fetchRealtimeTokenForProvider("elevenlabs-realtime", credentials, options),
      /BYOK dictation or meeting/i
    );
  }
  assert.equal(reads, 0);

  assert.equal(
    await fetchRealtimeTokenForProvider("elevenlabs-realtime", credentials, {
      mode: "byok",
      purpose: "dictation",
    }),
    "test-key"
  );
  assert.equal(reads, 1);
});

test("gemini meeting mint sends gatewayVersion:1 + streams + meetingSessionId and unpacks dual gateway tokens", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  const calls = [];
  const gatewayUrl = "wss://openwhispr-gemini-stt-us-123.us-east4.run.app/v1/gemini/live";
  const gwDeps = deps({
    postServerToken: async (path, body) => {
      calls.push({ path, body });
      return {
        gatewayUrl,
        clientSecrets: ["gw_mic_token_1234567890", "gw_sys_token_1234567890"],
        model: "gemini-3.5-transcribe-live",
        speechBackend: "vertex-gemini-live",
        speechBackends: ["vertex-gemini-live", "azure-mai-streaming"],
        targetLanguage: "es",
        omitLanguage: false,
        expiresAt: "2026-12-08T20:00:00Z",
      };
    },
  });

  const pair = await fetchRealtimeTokenForProvider(
    "gemini-realtime",
    gwDeps,
    {
      mode: "openwhispr",
      purpose: "meeting",
      sessionId: "meeting-42",
      language: "es",
    },
    { streams: 2 }
  );

  assert.equal(calls.length, 1, "dual-stream gateway mint takes a single POST");
  assert.deepEqual(calls[0], {
    path: "/api/gemini-live-token",
    body: {
      purpose: "meeting",
      meetingSessionId: "meeting-42",
      gatewayVersion: 1,
      streams: 2,
      language: "es",
    },
  });
  assert.deepEqual(pair, [
    {
      token: "gw_mic_token_1234567890",
      gatewayUrl,
      websocketUrl: gatewayUrl,
      model: "gemini-3.5-transcribe-live",
      targetLanguage: "es",
      omitLanguage: false,
    },
    {
      token: "gw_sys_token_1234567890",
      gatewayUrl,
      websocketUrl: gatewayUrl,
      model: "gemini-3.5-transcribe-live",
      targetLanguage: "es",
      omitLanguage: false,
    },
  ]);

  // Single-stream meeting mint and non-gateway direct fallback (single token -> second mint for stream 2).
  let directCount = 0;
  const directCalls = [];
  const directDeps = deps({
    postServerToken: async (_path, body) => {
      directCalls.push(body);
      return {
        token: `direct-tok-${++directCount}-${body.streams}`,
        model: "gemini-3.5-transcribe-live",
      };
    },
  });
  const directSingle = await fetchRealtimeTokenForProvider("gemini-realtime", directDeps, {
    mode: "openwhispr",
    purpose: "meeting",
    sessionId: "meeting-43",
    language: "auto",
  });
  assert.equal(directSingle, "direct-tok-1-1");

  const directDual = await fetchRealtimeTokenForProvider(
    "gemini-realtime",
    directDeps,
    { mode: "openwhispr", purpose: "meeting", sessionId: "meeting-44" },
    { streams: 2 }
  );
  assert.deepEqual(directDual, ["direct-tok-2-2", "direct-tok-3-1"]);
  assert.equal(directCalls[1].channel, undefined);
  assert.equal(directCalls[2].channel, "system");
  assert.equal(directCalls[2].streams, 1);
});

test("realtime providers use the literal credential returned by the main getter", async () => {
  const { fetchRealtimeTokenForProvider } = await load();
  for (const [provider, getter] of [
    ["elevenlabs-realtime", "getElevenlabsKey"],
    ["deepgram-realtime", "getDeepgramKey"],
    ["assemblyai-realtime", "getAssemblyAIKey"],
  ]) {
    const literal = "${OLD_PASSWORD}";
    const result = await fetchRealtimeTokenForProvider(
      provider,
      deps({
        environmentManager: { [getter]: () => literal },
        proxyFetch: async (_url, init) => {
          assert.equal(init.headers.Authorization, literal);
          return jsonResponse(200, { token: "fixture-token" });
        },
      }),
      { mode: "byok", purpose: "meeting" }
    );
    assert.equal(result, provider === "assemblyai-realtime" ? "fixture-token" : literal);
  }
});
