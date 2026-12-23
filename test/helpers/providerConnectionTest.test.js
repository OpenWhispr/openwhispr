const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const providerTest = require("../../src/helpers/providerConnectionTest.js");

const { describeCortiTokenFailure, resolveProviderRequest, testProviderConnection } = providerTest;

test("builds provider tests without placing credentials in the URL", () => {
  const request = resolveProviderRequest({ provider: "openai", apiKey: "secret" });
  assert.equal(request.endpoint, "https://api.openai.com/v1/models");
  assert.equal(request.endpoint.includes("secret"), false);
  assert.equal(request.headers.Authorization, "Bearer secret");
});

test("honors OpenAI base URL overrides from the environment", () => {
  process.env.OPENAI_BASE_URL = "https://proxy.example.com/v1/";
  try {
    const request = resolveProviderRequest({ provider: "openai", apiKey: "secret" });
    assert.deepEqual(request.endpoints, ["https://proxy.example.com/v1/models"]);
    assert.equal(request.redirect, "follow");
  } finally {
    delete process.env.OPENAI_BASE_URL;
  }
});

test("the realtime STT providers use their own auth schemes, not Bearer", () => {
  const deepgram = resolveProviderRequest({ provider: "deepgram", apiKey: "dg-secret" });
  assert.equal(deepgram.endpoint, "https://api.deepgram.com/v1/auth/token");
  assert.equal(deepgram.endpoint.includes("dg-secret"), false);
  assert.equal(deepgram.headers.Authorization, "Token dg-secret");

  const assemblyai = resolveProviderRequest({ provider: "assemblyai", apiKey: "aai-secret" });
  assert.equal(assemblyai.endpoint, "https://api.assemblyai.com/v2/transcript?limit=1");
  assert.equal(assemblyai.endpoint.includes("aai-secret"), false);
  assert.equal(assemblyai.headers.Authorization, "aai-secret");
});

// AssemblyAI's payload is not OpenAI-shaped, so responseOffersModel would report
// modelNotFound for a perfectly valid key.
test("a 200 is the whole signal for providers with no OpenAI-shaped model list", async () => {
  for (const [provider, model, payload] of [
    ["assemblyai", "universal-streaming-english", { transcripts: [], page_details: {} }],
  ]) {
    assert.deepEqual(
      await testProviderConnection({ provider, apiKey: "k", model }, async () => ({
        ok: true,
        status: 200,
        json: async () => payload,
      })),
      { success: true },
      provider
    );

    assert.deepEqual(
      await testProviderConnection({ provider, apiKey: "bad", model }, async () => ({
        ok: false,
        status: 401,
      })),
      {
        success: false,
        errorCode: "credentialsRejected",
        error: "The provider rejected these credentials.",
        status: 401,
      },
      provider
    );
  }
});

test("a transcription test checks the OpenRouter key, not its public catalog", () => {
  // OpenRouter's catalogs list every model for any caller, so only its key
  // endpoint can tell a valid key from a mistyped one, whichever scope asks.
  for (const scope of ["transcription", "reasoning", undefined]) {
    assert.equal(
      resolveProviderRequest({ provider: "openrouter", scope, apiKey: "secret" }).endpoint,
      "https://openrouter.ai/api/v1/key",
      String(scope)
    );
  }
});

test("the OpenRouter transcription test passes a valid key and rejects a bad one", async () => {
  // Mirrors OpenRouter: the catalog answers 200 whatever the key, while the key
  // endpoint answers 401 to a key it doesn't recognise.
  const openRouter = (keyStatus) => async (url) =>
    url === "https://openrouter.ai/api/v1/key"
      ? { ok: keyStatus === 200, status: keyStatus, json: async () => ({ data: {} }) }
      : { ok: true, status: 200, json: async () => ({ data: [{ id: "openai/gpt-transcribe" }] }) };
  const config = { provider: "openrouter", scope: "transcription", model: "openai/gpt-transcribe" };

  assert.deepEqual(await testProviderConnection({ ...config, apiKey: "valid" }, openRouter(200)), {
    success: true,
  });
  assert.deepEqual(await testProviderConnection({ ...config, apiKey: "typo" }, openRouter(401)), {
    success: false,
    errorCode: "credentialsRejected",
    error: "The provider rejected these credentials.",
    status: 401,
  });
});

test("a transcription test of a Custom endpoint on OpenRouter asks for its STT catalog", () => {
  const custom = (scope, baseUrl = "https://openrouter.ai/api/v1") =>
    resolveProviderRequest({ provider: "custom", scope, baseUrl, apiKey: "" }).endpoints;

  assert.deepEqual(custom("transcription"), [
    "https://openrouter.ai/api/v1/models?output_modalities=transcription",
    "https://openrouter.ai/v1/models?output_modalities=transcription",
  ]);
  // Chat models are in the default catalog, and no other host splits its list.
  assert.deepEqual(custom("reasoning"), [
    "https://openrouter.ai/api/v1/models",
    "https://openrouter.ai/v1/models",
  ]);
  assert.deepEqual(custom("transcription", "https://api.groq.com/openai/v1"), [
    "https://api.groq.com/openai/v1/models",
  ]);
  assert.deepEqual(custom("transcription", "https://notopenrouter.ai/v1"), [
    "https://notopenrouter.ai/v1/models",
  ]);
});

test("a Custom OpenRouter endpoint passes a speech-to-text model it lists", async () => {
  // Mirrors OpenRouter: STT ids appear only under the output-modality filter.
  const openRouter = async (url) => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: url.endsWith("?output_modalities=transcription")
        ? [{ id: "openai/gpt-4o-transcribe" }]
        : [{ id: "openai/gpt-4o" }],
    }),
  });
  const config = {
    provider: "custom",
    scope: "transcription",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-key",
  };

  assert.deepEqual(
    await testProviderConnection({ ...config, model: "openai/gpt-4o-transcribe" }, openRouter),
    { success: true }
  );
  assert.deepEqual(
    await testProviderConnection({ ...config, model: "openai/gpt-4o-transcribe-typo" }, openRouter),
    {
      success: false,
      errorCode: "modelNotFound",
      error: "The selected model is not available from this provider.",
    }
  );

  // The catalog answers any caller, so a blank or made-up key must fail on its own.
  const model = "openai/gpt-4o-transcribe";
  const rejectsKey = async (url) =>
    url === "https://openrouter.ai/api/v1/key" ? { ok: false, status: 401 } : openRouter(url);
  assert.equal(
    (await testProviderConnection({ ...config, apiKey: "", model }, rejectsKey)).errorCode,
    "apiKeyRequired"
  );
  assert.equal(
    (await testProviderConnection({ ...config, apiKey: "made-up", model }, rejectsKey)).errorCode,
    "credentialsRejected"
  );
});

test("normalizes custom compatible endpoints", () => {
  assert.equal(
    resolveProviderRequest({ provider: "custom", baseUrl: "localhost:11434/v1", apiKey: "" })
      .endpoint,
    "https://localhost:11434/v1/models"
  );
});

test("probes the /v1 sibling for bare custom origins", () => {
  assert.deepEqual(
    resolveProviderRequest({ provider: "custom", baseUrl: "http://localhost:1234", apiKey: "" })
      .endpoints,
    ["http://localhost:1234/models", "http://localhost:1234/v1/models"]
  );
  // LM Studio's native REST base maps to its OpenAI-compatible /v1 sibling.
  assert.deepEqual(
    resolveProviderRequest({ provider: "custom", baseUrl: "http://localhost:1234/api/v0" })
      .endpoints,
    ["http://localhost:1234/api/v0/models", "http://localhost:1234/v1/models"]
  );
});

// The runtime (isSecureHttpEndpoint in src/utils/urlUtils.ts) refuses plain
// HTTP on public hosts, so the test must refuse the same URLs — a passing test
// would otherwise commit a config every real request rejects.
test("rejects public HTTP endpoints but allows private hosts", async () => {
  assert.deepEqual(
    await testProviderConnection({ provider: "custom", baseUrl: "http://myserver.example.com/v1" }),
    {
      success: false,
      errorCode: "httpsRequired",
      error: "Public endpoints must use HTTPS. HTTP is only allowed on private addresses.",
    }
  );

  for (const baseUrl of [
    "http://localhost:1234",
    "http://192.168.1.10:8080/v1",
    "http://100.101.102.103/v1",
    "http://ollama.ts.net/v1",
  ]) {
    assert.equal(
      resolveProviderRequest({ provider: "custom", baseUrl }).endpoints.length > 0,
      true
    );
  }

  // A public DNS name that merely starts with a private prefix is still public.
  assert.equal(
    (await testProviderConnection({ provider: "custom", baseUrl: "http://10.example.com/v1" }))
      .errorCode,
    "httpsRequired"
  );
});

test("rejects invalid custom endpoints with error codes", async () => {
  assert.deepEqual(await testProviderConnection({ provider: "custom", baseUrl: "" }), {
    success: false,
    errorCode: "endpointRequired",
    error: "Enter an endpoint URL before testing.",
  });

  assert.deepEqual(await testProviderConnection({ provider: "custom", baseUrl: "ftp://x" }), {
    success: false,
    errorCode: "invalidUrl",
    error: "The endpoint must use HTTP or HTTPS.",
  });

  assert.deepEqual(await testProviderConnection({ provider: "unknown", apiKey: "k" }), {
    success: false,
    errorCode: "unsupportedProvider",
    error: "Connection testing is not available for this provider.",
  });

  assert.deepEqual(await testProviderConnection({ provider: "openai", apiKey: "" }), {
    success: false,
    errorCode: "apiKeyRequired",
    error: "Add an API key before testing.",
  });
});

test("maps authentication and transport failures to safe messages", async () => {
  assert.deepEqual(
    await testProviderConnection({ provider: "openai", apiKey: "bad" }, async () => ({
      ok: false,
      status: 401,
    })),
    {
      success: false,
      errorCode: "credentialsRejected",
      error: "The provider rejected these credentials.",
      status: 401,
    }
  );

  assert.deepEqual(
    await testProviderConnection({ provider: "openai", apiKey: "bad" }, async () => {
      throw new Error("secret upstream detail");
    }),
    {
      success: false,
      errorCode: "network",
      error: "The provider could not be reached.",
      unverified: true,
    }
  );

  assert.deepEqual(
    await testProviderConnection({ provider: "openai", apiKey: "k" }, async () => ({
      ok: false,
      status: 500,
    })),
    {
      success: false,
      errorCode: "providerStatus",
      error: "The provider returned status 500.",
      status: 500,
      unverified: true,
    }
  );
});

test("a provider that is slow, busy or down gives no verdict, so the failure is unverified", async () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    const result = await testProviderConnection({ provider: "openai", apiKey: "k" }, async () => ({
      ok: false,
      status,
    }));
    assert.equal(result.success, false, String(status));
    assert.equal(result.errorCode, "providerStatus", String(status));
    assert.equal(result.unverified, true, String(status));
  }
  const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  for (const [error, errorCode] of [
    [aborted, "timeout"],
    [new TypeError("fetch failed"), "network"],
  ]) {
    const result = await testProviderConnection({ provider: "openai", apiKey: "k" }, async () => {
      throw error;
    });
    assert.equal(result.errorCode, errorCode);
    assert.equal(result.unverified, true, errorCode);
  }
});

test("an answer that faults the key or the setup is never unverified", async () => {
  const cases = [
    [
      { provider: "openai", apiKey: "bad" },
      () => ({ ok: false, status: 401 }),
      "credentialsRejected",
    ],
    [
      { provider: "openai", apiKey: "bad" },
      () => ({ ok: false, status: 403 }),
      "credentialsRejected",
    ],
    [{ provider: "openai", apiKey: "k" }, () => ({ ok: false, status: 400 }), "providerStatus"],
    [{ provider: "openai", apiKey: "k" }, () => ({ ok: false, status: 402 }), "providerStatus"],
    [{ provider: "openai", apiKey: "k" }, () => ({ ok: false, status: 404 }), "providerStatus"],
    [
      { provider: "openai", apiKey: "k", model: "gone" },
      () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "other" }] }) }),
      "modelNotFound",
    ],
    [
      { provider: "custom", baseUrl: "http://localhost:1234" },
      () => ({ ok: false, status: 404 }),
      "endpointNotFound",
    ],
    [
      { provider: "gemini", apiKey: "made-up" },
      () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: { details: [{ reason: "API_KEY_INVALID" }] } }),
      }),
      "credentialsRejected",
    ],
  ];
  for (const [config, answer, errorCode] of cases) {
    const result = await testProviderConnection(config, async () => answer());
    assert.equal(result.errorCode, errorCode, `${config.provider} ${errorCode}`);
    assert.equal(result.unverified, undefined, `${config.provider} ${errorCode}`);
  }
});

test("across a custom server's addresses, an answer outranks no answer", async () => {
  const base = "http://localhost:1234";
  const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  const answer = (models, v1) => async (url) => {
    const reply = url.includes("/v1/models") ? v1 : models;
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const check = (config, fetchImpl) =>
    testProviderConnection({ provider: "custom", baseUrl: base, ...config }, fetchImpl);
  const listWithout = {
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: "other" }] }),
  };

  // A busy address never hides a refused key or a missing model on the other one.
  const missing = await check({ model: "m" }, answer({ ok: false, status: 503 }, listWithout));
  assert.equal(missing.errorCode, "modelNotFound");
  assert.equal(missing.unverified, undefined);
  const refused = await check({ apiKey: "bad" }, answer(aborted, { ok: false, status: 401 }));
  assert.equal(refused.errorCode, "credentialsRejected");

  // A real status wins whichever address answered it.
  for (const [first, second] of [
    [400, 503],
    [503, 400],
  ]) {
    const result = await check(
      {},
      answer({ ok: false, status: first }, { ok: false, status: second })
    );
    assert.equal(result.status, 400, `${first} then ${second}`);
    assert.equal(result.unverified, undefined, `${first} then ${second}`);
  }

  // No answer outranks an address without a model list, which the server may not use.
  const busy = await check({}, answer({ ok: false, status: 404 }, { ok: false, status: 503 }));
  assert.equal(busy.status, 503);
  assert.equal(busy.unverified, true);
  const slow = await check({}, answer({ ok: false, status: 404 }, aborted));
  assert.equal(slow.errorCode, "timeout");
  assert.equal(slow.unverified, true);
});

test("succeeds when only the /v1 candidate responds", async () => {
  const attempted = [];
  const result = await testProviderConnection(
    { provider: "custom", baseUrl: "http://localhost:1234" },
    async (url) => {
      attempted.push(url);
      return url.includes("/v1/models") ? { ok: true, status: 200 } : { ok: false, status: 404 };
    }
  );
  assert.deepEqual(result, { success: true });
  assert.deepEqual(attempted, ["http://localhost:1234/models", "http://localhost:1234/v1/models"]);
});

test("rejects a successful model list that omits the selected model", async () => {
  assert.deepEqual(
    await testProviderConnection(
      { provider: "custom", baseUrl: "http://localhost:1234/v1", model: "typo-model" },
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: "real-model" }] }),
      })
    ),
    {
      success: false,
      errorCode: "modelNotFound",
      error: "The selected model is not available from this provider.",
    }
  );
});

test("accepts selected models from OpenAI and Gemini model-list shapes", async () => {
  for (const payload of [
    { data: [{ id: "selected-model" }] },
    { models: [{ name: "models/selected-model" }] },
  ]) {
    assert.deepEqual(
      await testProviderConnection(
        { provider: "custom", baseUrl: "http://localhost:1234/v1", model: "selected-model" },
        async () => ({ ok: true, status: 200, json: async () => payload })
      ),
      { success: true }
    );
  }
});

// Anthropic's model list carries only dated snapshots of the aliases the registry uses.
test("accepts an Anthropic alias by its dated snapshot, but not a prefix", async () => {
  const check = (config, id) =>
    testProviderConnection({ apiKey: "k", ...config }, async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id }] }),
    }));
  const snapshot = "claude-opus-4-5-20251101";
  assert.deepEqual(await check({ provider: "anthropic", model: "claude-opus-4-5" }, snapshot), {
    success: true,
  });
  assert.equal(
    (await check({ provider: "anthropic", model: "claude-opus-4" }, snapshot)).errorCode,
    "modelNotFound"
  );
  // A custom server matches ids exactly, so it would reject the undated id.
  const custom = { provider: "custom", baseUrl: "http://localhost:1234/v1", model: "foo" };
  assert.equal((await check(custom, "foo-20251001")).errorCode, "modelNotFound");
});

test("continues to a compatible candidate when an earlier model list omits the selection", async () => {
  const attempted = [];
  const result = await testProviderConnection(
    { provider: "custom", baseUrl: "http://localhost:1234", model: "selected-model" },
    async (url) => {
      attempted.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: url.includes("/v1/models") ? "selected-model" : "native-model" }],
        }),
      };
    }
  );

  assert.deepEqual(result, { success: true });
  assert.deepEqual(attempted, ["http://localhost:1234/models", "http://localhost:1234/v1/models"]);
});

test("reports endpointNotFound only after every candidate 404s", async () => {
  assert.deepEqual(
    await testProviderConnection(
      { provider: "custom", baseUrl: "http://localhost:1234" },
      async () => ({
        ok: false,
        status: 404,
      })
    ),
    {
      success: false,
      errorCode: "endpointNotFound",
      error: "The endpoint does not expose an OpenAI-compatible model list.",
      status: 404,
    }
  );

  // A credentials failure on any candidate outranks a 404 on another.
  assert.deepEqual(
    await testProviderConnection(
      { provider: "custom", baseUrl: "http://localhost:1234", apiKey: "bad" },
      async (url) => ({ ok: false, status: url.includes("/v1/models") ? 401 : 404 })
    ),
    {
      success: false,
      errorCode: "credentialsRejected",
      error: "The provider rejected these credentials.",
      status: 401,
    }
  );
});

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  // undefined is an empty body; a string is raw text (JSON.parse throws on non-JSON).
  json: async () => {
    if (body === undefined) throw new SyntaxError("Unexpected end of JSON input");
    return typeof body === "string" ? JSON.parse(body) : body;
  },
});

function recordingFetch(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return answer(url, init);
  };
  return { calls, fetchImpl };
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const GEMINI_INVALID_KEY = {
  error: {
    code: 400,
    status: "INVALID_ARGUMENT",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "API_KEY_INVALID",
        domain: "googleapis.com",
      },
    ],
  },
};
const GEMINI_OTHER_REASON = {
  error: { code: 400, details: [{ reason: "API_KEY_SERVICE_BLOCKED" }] },
};
const XAI_BAD_KEY = { code: "invalid-argument", error: "Incorrect API key provided: xa***00." };
const CORTI_MALFORMED_HEADER = { message: "Missing or malformed Authorization header" };

test("any 2xx from Deepgram's key check passes, whatever the body or model", async () => {
  const { calls, fetchImpl } = recordingFetch(() => ({ ok: true, status: 200 }));
  const config = { provider: "deepgram", apiKey: "dg-key", model: "nova-3" };
  assert.deepEqual(await testProviderConnection(config, fetchImpl), { success: true });
  assert.deepEqual(
    calls.map((call) => call.url),
    ["https://api.deepgram.com/v1/auth/token"]
  );
});

test("Deepgram rejects a made-up key without trying the fallback", async () => {
  for (const status of [401, 403]) {
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse(status));
    const config = { provider: "deepgram", apiKey: "made-up" };
    const result = await testProviderConnection(config, fetchImpl);
    assert.equal(result.errorCode, "credentialsRejected");
    assert.equal(result.status, status);
    assert.deepEqual(
      calls.map((call) => call.url),
      ["https://api.deepgram.com/v1/auth/token"]
    );
  }
});

test("a retired Deepgram key route falls back to the key's project list", async () => {
  const { calls, fetchImpl } = recordingFetch((url) =>
    url.endsWith("/v1/auth/token") ? jsonResponse(404) : jsonResponse(200, { projects: [] })
  );
  const config = { provider: "deepgram", apiKey: "dg-key" };
  assert.deepEqual(await testProviderConnection(config, fetchImpl), { success: true });
  assert.deepEqual(
    calls.map((call) => [call.url, call.init.headers.Authorization, call.init.redirect]),
    [
      ["https://api.deepgram.com/v1/auth/token", "Token dg-key", "error"],
      ["https://api.deepgram.com/v1/projects", "Token dg-key", "error"],
    ]
  );
});

test("the project-list fallback passes only with its project list", async () => {
  const afterRetiredRoute = (answer) =>
    recordingFetch((url) => (url.endsWith("/v1/auth/token") ? jsonResponse(404) : answer))
      .fetchImpl;
  const config = { provider: "deepgram", apiKey: "dg-key" };
  assert.deepEqual(
    await testProviderConnection(config, afterRetiredRoute(jsonResponse(200, { data: [] }))),
    { success: false }
  );
  const rejected = await testProviderConnection(config, afterRetiredRoute(jsonResponse(401)));
  assert.equal(rejected.errorCode, "credentialsRejected");
});

test("a network failure on Deepgram's key check does not try the fallback", async () => {
  const { calls, fetchImpl } = recordingFetch(() => {
    throw new TypeError("fetch failed");
  });
  const result = await testProviderConnection({ provider: "deepgram", apiKey: "k" }, fetchImpl);
  assert.equal(result.errorCode, "network");
  assert.deepEqual(
    calls.map((call) => call.url),
    ["https://api.deepgram.com/v1/auth/token"]
  );
});

test("Deepgram's other failures keep their status and skip the fallback", async () => {
  for (const status of [400, 429, 500]) {
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse(status));
    const result = await testProviderConnection({ provider: "deepgram", apiKey: "k" }, fetchImpl);
    assert.equal(result.errorCode, "providerStatus", String(status));
    assert.equal(calls.length, 1, String(status));
  }
});

test("Anthropic and Gemini are asked for their largest page of models", () => {
  assert.equal(
    resolveProviderRequest({ provider: "anthropic", apiKey: "k" }).endpoint,
    "https://api.anthropic.com/v1/models?limit=1000"
  );
  assert.equal(
    resolveProviderRequest({ provider: "gemini", apiKey: "k" }).endpoint,
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"
  );
});

test("Gemini, xAI and Corti rejections are read from the provider's error body", async () => {
  const cases = [
    ["gemini", 400, GEMINI_INVALID_KEY, "credentialsRejected"],
    ["gemini", 400, { error: { status: "FAILED_PRECONDITION" } }, "providerStatus"],
    ["gemini", 400, GEMINI_OTHER_REASON, "providerStatus"],
    ["gemini", 400, undefined, "providerStatus"],
    ["xai", 400, XAI_BAD_KEY, "credentialsRejected"],
    ["xai", 400, { error: "incorrect api KEY provided." }, "credentialsRejected"],
    ["xai", 400, { error: "Model grok-x does not exist" }, "providerStatus"],
    ["xai", 400, "Bad Request", "providerStatus"],
    ["xai", 500, XAI_BAD_KEY, "providerStatus"],
    ["corti", 400, undefined, "credentialsRejected"],
    ["corti", 400, "Bad Request", "credentialsRejected"],
    ["corti", 400, { message: "Unsupported model" }, "providerStatus"],
    ["corti", 401, CORTI_MALFORMED_HEADER, "credentialsRejected"],
    ["corti", 500, undefined, "providerStatus"],
  ];
  for (const [provider, status, body, errorCode] of cases) {
    const fetchImpl = async () => jsonResponse(status, body);
    const result = await testProviderConnection({ provider, apiKey: "made-up" }, fetchImpl);
    assert.equal(result.errorCode, errorCode, `${provider} ${status} ${JSON.stringify(body)}`);
    assert.equal(result.status, status);
  }
});

test("an error body that never arrives is a timeout or a network failure", async () => {
  const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  for (const [error, errorCode] of [
    [aborted, "timeout"],
    [new TypeError("terminated"), "network"],
  ]) {
    for (const provider of ["gemini", "xai", "corti", "elevenlabs"]) {
      const fetchImpl = async () => ({
        ok: false,
        status: 400,
        json: async () => {
          throw error;
        },
      });
      const result = await testProviderConnection({ provider, apiKey: "made-up" }, fetchImpl);
      assert.equal(result.errorCode, errorCode, `${provider} ${error.name}`);
    }
  }
});

test("a 401 or 403 is a rejection whatever its body does", async () => {
  let reads = 0;
  for (const provider of ["gemini", "xai", "corti"]) {
    for (const status of [401, 403]) {
      const fetchImpl = async () => ({
        ok: false,
        status,
        json: async () => {
          reads += 1;
          throw new TypeError("terminated");
        },
      });
      const result = await testProviderConnection({ provider, apiKey: "made-up" }, fetchImpl);
      assert.equal(result.errorCode, "credentialsRejected", `${provider} ${status}`);
    }
  }
  assert.equal(reads, 0, "the status alone decides");
});

test("the 12 s cap covers the whole answer, body included", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  // Like fetch's own promises, these settle only when the probe's signal aborts.
  const whenAborted = (signal) =>
    new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(aborted)));
  const stalls = {
    headers: (url, init) => whenAborted(init.signal),
    body: async (url, init) => ({ ok: false, status: 400, json: () => whenAborted(init.signal) }),
  };
  for (const [stage, fetchImpl] of Object.entries(stalls)) {
    const pending = testProviderConnection({ provider: "gemini", apiKey: "made-up" }, fetchImpl);
    await new Promise(setImmediate);
    t.mock.timers.tick(12000);
    const settled = await Promise.race([
      pending,
      new Promise((resolve) => setImmediate(resolve, { errorCode: "still pending" })),
    ]);
    assert.equal(settled.errorCode, "timeout", stage);
  }
});

test("other providers' error bodies are never read", async () => {
  let reads = 0;
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    json: async () => {
      reads += 1;
      return { error: { message: "Incorrect API key provided: sk-ma****" } };
    },
  });
  for (const provider of ["openai", "groq", "mistral", "anthropic", "assemblyai", "deepgram"]) {
    const result = await testProviderConnection({ provider, apiKey: "k" }, fetchImpl);
    assert.equal(result.errorCode, "providerStatus", provider);
  }
  assert.equal(reads, 0);
});

test("a Corti key of only spaces is never sent", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
  };
  const result = await testProviderConnection({ provider: "corti", apiKey: "   " }, fetchImpl);
  assert.equal(result.errorCode, "apiKeyRequired");
  assert.equal(calls, 0);
});

test("hosted providers refuse redirects; custom servers keep following them", async () => {
  const hosted = [
    "openai",
    "groq",
    "xai",
    "mistral",
    "anthropic",
    "gemini",
    "openrouter",
    "corti",
    "tinfoil",
    "deepgram",
    "assemblyai",
    "elevenlabs",
  ];
  for (const provider of hosted) {
    assert.equal(resolveProviderRequest({ provider, apiKey: "k" }).redirect, "error", provider);
  }
  const custom = resolveProviderRequest({ provider: "custom", baseUrl: "http://localhost:1234" });
  assert.equal(custom.redirect, "follow");

  const { calls, fetchImpl } = recordingFetch(() => jsonResponse(200, { data: [{ id: "m" }] }));
  await testProviderConnection({ provider: "openai", apiKey: "k", model: "m" }, fetchImpl);
  assert.equal(calls[0].init.redirect, "error");
});

test("a hosted provider's redirect fails before the key reaches another host", async (t) => {
  const received = [];
  const target = await listen(t, (request, response) => {
    received.push(request.headers["x-api-key"]);
    response.end("{}");
  });
  const origin = await listen(t, (request, response) => {
    response.writeHead(302, { location: `${target}/v1/models` }).end();
  });
  const inits = [];
  // Only the host changes: the real request, headers and redirect mode go to the local origin.
  const viaOrigin = (url, init) => {
    inits.push(init);
    return fetch(`${origin}${new URL(url).pathname}`, init);
  };
  const config = { provider: "anthropic", apiKey: "sk-ant-test", model: "claude-test" };
  assert.equal((await testProviderConnection(config, viaOrigin)).errorCode, "network");
  assert.deepEqual(received, []);
  // The same request allowed to follow would hand the key over, so this test can fail.
  await fetch(`${origin}/v1/models`, { ...inits[0], redirect: "follow", signal: undefined });
  assert.deepEqual(received, ["sk-ant-test"]);
});

test("a custom server can still redirect within itself", async (t) => {
  const base = await listen(t, (request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(308, { location: "/v1/models/" }).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "local-model" }] }));
  });
  const config = { provider: "custom", baseUrl: `${base}/v1`, model: "local-model" };
  assert.deepEqual(await testProviderConnection(config), { success: true });
});

test("OpenRouter is checked at its key route, which a made-up key cannot pass", async () => {
  const request = resolveProviderRequest({ provider: "openrouter", apiKey: "sk-or-made-up" });
  assert.equal(request.endpoint, "https://openrouter.ai/api/v1/key");
  assert.equal(request.headers.Authorization, "Bearer sk-or-made-up");
  assert.equal(request.redirect, "error");
  for (const status of [401, 403]) {
    const fetchImpl = async () => jsonResponse(status, { error: { message: "User not found." } });
    const config = { provider: "openrouter", apiKey: "sk-or-made-up" };
    const result = await testProviderConnection(config, fetchImpl);
    assert.equal(result.errorCode, "credentialsRejected", String(status));
  }
});

test("an OpenRouter management key is refused, since it cannot run requests", async () => {
  for (const flag of ["is_management_key", "is_provisioning_key"]) {
    const fetchImpl = async () => jsonResponse(200, { data: { label: "admin", [flag]: true } });
    const config = { provider: "openrouter", apiKey: "k" };
    const result = await testProviderConnection(config, fetchImpl);
    assert.equal(result.errorCode, "credentialsRejected", flag);
  }
});

const ORDINARY_KEY = { data: { label: "laptop", is_free_tier: true, limit_remaining: null } };

test("any other OpenRouter key passes, with no model check", async () => {
  const { calls, fetchImpl } = recordingFetch(() => jsonResponse(200, ORDINARY_KEY));
  const config = { provider: "openrouter", apiKey: "sk-or-key", model: "anthropic/claude-test" };
  assert.deepEqual(await testProviderConnection(config, fetchImpl), { success: true });
  assert.deepEqual(
    calls.map((call) => call.url),
    ["https://openrouter.ai/api/v1/key"]
  );
  const unreadable = async () => jsonResponse(200, "not json");
  assert.deepEqual(await testProviderConnection(config, unreadable), { success: true });
  const outage = await testProviderConnection(config, async () => jsonResponse(503));
  assert.equal(outage.errorCode, "providerStatus");
});

// The key route answers 200 with the key's description. Any other 2xx carries no key to
// read, so an empty 204 must not pass as an ordinary key.
test("only a 200 from the OpenRouter key route can pass", async () => {
  const config = { provider: "openrouter", apiKey: "sk-or-key" };
  for (const status of [204, 202]) {
    const result = await testProviderConnection(config, async () => jsonResponse(status));
    assert.deepEqual(
      result,
      {
        success: false,
        errorCode: "providerStatus",
        error: `The provider returned status ${status}.`,
        status,
      },
      String(status)
    );
  }
});

// A stand-in speech server with no model list. Its transcription address answers `status`,
// and every request it gets is recorded with its body.
async function speechServer(t, status) {
  const received = [];
  const base = await listen(t, (request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push({ method: request.method, url: request.url, headers: request.headers, body });
      response.writeHead(request.method === "POST" ? status : 404).end("{}");
    });
  });
  return { base, received };
}

const speech = (baseUrl, extra = {}) => ({
  scope: "transcription",
  provider: "custom",
  baseUrl,
  model: "whisper-large-v3",
  ...extra,
});

test("a speech server with no model list is checked at its transcription address", async (t) => {
  for (const status of [400, 422]) {
    const { base, received } = await speechServer(t, status);
    const result = await testProviderConnection(speech(base, { apiKey: "sk-local" }));
    assert.deepEqual(result, { success: true }, String(status));
    assert.deepEqual(
      received.map((entry) => `${entry.method} ${entry.url}`),
      ["GET /models", "GET /v1/models", "POST /audio/transcriptions"]
    );
    const post = received[2];
    assert.match(post.headers["content-type"], /^multipart\/form-data; boundary=/);
    assert.equal(post.headers.authorization, "Bearer sk-local");
    assert.match(post.body, /name="model"\r\n\r\nwhisper-large-v3\r\n/);
    assert.doesNotMatch(post.body, /filename=/, "no audio is sent");
  }
});

test("the transcription address is the one the app sends audio to", async (t) => {
  const { base, received } = await speechServer(t, 422);
  assert.deepEqual(await testProviderConnection(speech(`${base}/v1`)), { success: true });
  assert.deepEqual(
    received.map((entry) => `${entry.method} ${entry.url}`),
    ["GET /v1/models", "POST /v1/audio/transcriptions"]
  );
  assert.equal(received[1].headers.authorization, undefined, "no key, no header");

  // The full address with a trailing slash: the slash hides the suffix from one pass of
  // normalizeBaseUrl, and the app's second pass is what strips it.
  const typedInFull = await speechServer(t, 422);
  const fullAddress = `${typedInFull.base}/v1/audio/transcriptions/`;
  assert.deepEqual(await testProviderConnection(speech(fullAddress)), { success: true });
  assert.deepEqual(
    typedInFull.received
      .filter((entry) => entry.method === "POST")
      .map((entry) => `${entry.method} ${entry.url}`),
    ["POST /v1/audio/transcriptions"]
  );
});

test("the transcription address's answers keep their meaning", async (t) => {
  const nothingHere = "Nothing takes transcriptions at this address.";
  for (const [status, errorCode, error] of [
    [401, "credentialsRejected", "The provider rejected these credentials."],
    [403, "credentialsRejected", "The provider rejected these credentials."],
    [404, "transcriptionEndpointNotFound", nothingHere],
    [405, "transcriptionEndpointNotFound", nothingHere],
    [500, "providerStatus", "The provider returned status 500."],
    [200, "providerStatus", "The provider returned status 200."],
  ]) {
    const { base } = await speechServer(t, status);
    const result = await testProviderConnection(speech(base));
    assert.equal(result.errorCode, errorCode, String(status));
    assert.equal(result.status, status);
    assert.equal(result.error, error, String(status));
  }
  const flaky = recordingFetch((url, init) => {
    if (init.method === "POST") throw new TypeError("fetch failed");
    return jsonResponse(404);
  });
  const offline = await testProviderConnection(speech("http://127.0.0.1:9"), flaky.fetchImpl);
  assert.equal(offline.errorCode, "network");
  assert.deepEqual([flaky.calls[2].init.method, flaky.calls[2].init.redirect], ["POST", "follow"]);
});

test("only a speech check with every model list missing asks that address", async (t) => {
  const { base, received } = await speechServer(t, 422);
  // A language-model server keeps today's answer.
  const reasoning = await testProviderConnection({ ...speech(base), scope: "reasoning" });
  assert.equal(reasoning.errorCode, "endpointNotFound");
  assert.equal(
    received.some((entry) => entry.method === "POST"),
    false
  );

  const keyed = recordingFetch((url) => jsonResponse(url.endsWith("/v1/models") ? 401 : 404));
  const config = speech("http://127.0.0.1:9", { apiKey: "k" });
  const rejected = await testProviderConnection(config, keyed.fetchImpl);
  assert.equal(rejected.errorCode, "credentialsRejected");
  assert.equal(keyed.calls.length, 2, "a list that answered anything but 404 already said why");

  const down = recordingFetch(() => {
    throw new TypeError("fetch failed");
  });
  const unreachable = await testProviderConnection(speech("http://127.0.0.1:9"), down.fetchImpl);
  assert.equal(unreachable.errorCode, "network");
  assert.equal(down.calls.length, 2);
});

const TINFOIL_MODELS = { data: [{ id: "voxtral-small-24b" }, { id: "gpt-oss-120b" }] };
const TINFOIL_KEY_ROUTE = "https://inference.tinfoil.sh/v1/embeddings";

function tinfoilFetch(keyAnswer, models = jsonResponse(200, TINFOIL_MODELS)) {
  return recordingFetch((url) => (url === TINFOIL_KEY_ROUTE ? keyAnswer() : models));
}

test("a made-up Tinfoil key is refused, though Tinfoil's model list is public", async () => {
  const { calls, fetchImpl } = tinfoilFetch(() => jsonResponse(401));
  const result = await testProviderConnection(
    { provider: "tinfoil", apiKey: " made-up ", model: "voxtral-small-24b" },
    fetchImpl
  );
  assert.equal(result.errorCode, "credentialsRejected");
  assert.deepEqual(
    calls.map((call) => [call.url, call.init.method]),
    [
      ["https://inference.tinfoil.sh/v1/models", "GET"],
      [TINFOIL_KEY_ROUTE, "POST"],
    ]
  );
  const keyCheck = calls[1].init;
  assert.equal(keyCheck.headers.Authorization, "Bearer made-up");
  assert.equal(keyCheck.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(keyCheck.body), { model: "nomic-embed-text", input: "." });
  assert.equal(keyCheck.redirect, "error");
});

test("Tinfoil's key check spends a token, so it runs through runPaidCheck", async () => {
  const paid = [];
  const runPaidCheck = async (key, check) => {
    paid.push(key);
    return check();
  };
  const { fetchImpl } = tinfoilFetch(() => jsonResponse(200, { data: [] }));
  assert.deepEqual(
    await testProviderConnection(
      { provider: "tinfoil", apiKey: " tf-key ", model: "gpt-oss-120b" },
      fetchImpl,
      runPaidCheck
    ),
    { success: true }
  );
  assert.deepEqual(paid, ["tf-key"], "keyed by the trimmed key");

  // A key the caller already paid for is not checked again.
  const { calls, fetchImpl: remembered } = tinfoilFetch(() => assert.fail("paid twice"));
  assert.deepEqual(
    await testProviderConnection(
      { provider: "tinfoil", apiKey: "tf-key", model: "gpt-oss-120b" },
      remembered,
      async () => ({ success: true })
    ),
    { success: true }
  );
  assert.equal(calls.length, 1, "the free model list still runs");
});

test("Tinfoil's model is checked on its public list before anything is paid for", async () => {
  for (const [models, errorCode] of [
    [jsonResponse(200, TINFOIL_MODELS), "modelNotFound"],
    [jsonResponse(503), "providerStatus"],
  ]) {
    const { calls, fetchImpl } = tinfoilFetch(() => assert.fail("paid"), models);
    const result = await testProviderConnection(
      { provider: "tinfoil", apiKey: "tf-key", model: "retired-model" },
      fetchImpl,
      () => assert.fail("paid")
    );
    assert.equal(result.errorCode, errorCode);
    assert.equal(calls.length, 1);
  }
});

test("a busy Tinfoil, or a retired check model, gives no verdict on the key", async () => {
  for (const status of [404, 429, 503]) {
    const { fetchImpl } = tinfoilFetch(() => jsonResponse(status));
    const result = await testProviderConnection(
      { provider: "tinfoil", apiKey: "tf-key", model: "gpt-oss-120b" },
      fetchImpl
    );
    assert.equal(result.errorCode, "providerStatus", String(status));
    assert.equal(result.unverified, true, String(status));
  }
  const { fetchImpl } = tinfoilFetch(() => jsonResponse(402));
  const unpaid = await testProviderConnection(
    { provider: "tinfoil", apiKey: "tf-key", model: "gpt-oss-120b" },
    fetchImpl
  );
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.unverified, undefined, "an account Tinfoil refuses is an answer");
});

test("only Corti's own answer refuses its credentials; no answer is unverified", () => {
  const cortiError = (message, status) => Object.assign(new Error(message), { status });
  const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  for (const [error, errorCode, unverified] of [
    [aborted, "timeout", true],
    [new TypeError("fetch failed"), "network", true],
    [
      cortiError("Corti authentication failed: 503 Service Unavailable", 503),
      "providerStatus",
      true,
    ],
    [cortiError("Corti authentication failed: 429", 429), "providerStatus", true],
    [cortiError("Corti authentication failed: 401 invalid_client", 401), "credentialsRejected"],
    [
      cortiError("Corti authentication failed: 400 unauthorized_client", 400),
      "credentialsRejected",
    ],
    [cortiError("Corti authentication failed: no access token in response"), "credentialsRejected"],
    [cortiError("Invalid Corti tenant name"), "credentialsRejected"],
  ]) {
    const result = describeCortiTokenFailure(error);
    assert.equal(result.success, false, error.message);
    assert.equal(result.errorCode, errorCode, error.message);
    assert.equal(result.unverified, unverified, error.message);
    assert.doesNotMatch(result.error, /invalid_client|unauthorized_client/, "no upstream detail");
  }
});

test("a model list whose body never arrives is no verdict, not a missing model", async () => {
  const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  for (const [error, errorCode] of [
    [aborted, "timeout"],
    [new TypeError("terminated"), "network"],
  ]) {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw error;
      },
    });
    const result = await testProviderConnection(
      { provider: "openai", apiKey: "k", model: "gpt-test" },
      fetchImpl
    );
    assert.equal(result.errorCode, errorCode);
    assert.equal(result.unverified, true);
  }
  const unreadable = await testProviderConnection(
    { provider: "openai", apiKey: "k", model: "gpt-test" },
    async () => jsonResponse(200, "not json")
  );
  assert.equal(unreadable.errorCode, "modelNotFound", "a list that can't be read offers nothing");
});

test("Sarvam checks a subscription key with a file-less transcription request", async () => {
  for (const [status, error, success] of [
    [400, { code: "invalid_request_error", message: "body.file : Field required" }, true],
    [422, { detail: [{ loc: ["body", "file"], msg: "Field required" }] }, true],
    [402, { code: "insufficient_quota_error" }, false],
    [403, { code: "invalid_api_key_error" }, false],
  ]) {
    const result = await testProviderConnection(
      { provider: "sarvam", apiKey: "supplied", model: "saaras:v3" },
      async (url, request) => {
        assert.equal(url, "https://api.sarvam.ai/speech-to-text");
        assert.equal(request.headers["api-subscription-key"], "supplied");
        assert.equal(request.redirect, "error");
        assert.deepEqual([...request.body], [["model", "saaras:v3"]]);
        return Response.json({ error }, { status });
      }
    );
    assert.equal(result.success, success);
    if (status === 403) assert.equal(result.errorCode, "credentialsRejected");
  }
});

test("Sarvam setup distinguishes an exhausted seat budget from a temporary rate limit", async () => {
  const check = (code) =>
    testProviderConnection({ provider: "sarvam", apiKey: "supplied" }, async () =>
      Response.json({ error: { code } }, { status: 429 })
    );
  const spent = await check("seat_budget_exhausted_error");
  assert.equal(spent.success, false);
  assert.equal(spent.errorCode, "sarvamSeatBudgetExhausted");
  assert.ok(!spent.unverified);
  assert.equal((await check("rate_limit_exceeded_error")).unverified, true);
});

test("Sarvam setup says an accepted key's account has no credits", async () => {
  const result = await testProviderConnection(
    { provider: "sarvam", apiKey: "supplied" },
    async () => Response.json({ error: { code: "insufficient_quota_error" } }, { status: 402 })
  );
  assert.equal(result.success, false);
  assert.equal(result.errorCode, "sarvamNoCredits");
  assert.ok(!result.unverified);
});
// What ElevenLabs answers a request that carries no audio, once it has accepted the key.
const ELEVENLABS_NO_AUDIO = {
  detail: {
    type: "validation_error",
    code: "invalid_parameters",
    message: "Must provide either file or a URL parameter.",
    status: "invalid_parameters",
    param: "file",
  },
};

test("ElevenLabs is checked by a transcription request that carries no audio", async () => {
  const request = resolveProviderRequest({ provider: "elevenlabs", apiKey: "xi-secret" });
  assert.equal(request.endpoint, "https://api.elevenlabs.io/v1/speech-to-text");
  assert.equal(request.endpoint.includes("xi-secret"), false);
  assert.equal(request.headers["xi-api-key"], "xi-secret");
  assert.equal(request.headers.Authorization, undefined);

  // 402 is a key with no credit left: still the user's key.
  for (const status of [400, 402, 422]) {
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse(status, ELEVENLABS_NO_AUDIO));
    const result = await testProviderConnection({ provider: "elevenlabs", apiKey: "k" }, fetchImpl);
    assert.deepEqual(result, { success: true }, String(status));
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.body.get("model_id"), "scribe_v3");
    assert.equal(calls[0].init.body.has("file"), false);
  }
});

test("ElevenLabs: a refused key fails the check, an exhausted quota does not", async () => {
  const refused = recordingFetch(() =>
    jsonResponse(401, { detail: { status: "invalid_api_key", message: "Invalid API key" } })
  );
  const result = await testProviderConnection(
    { provider: "elevenlabs", apiKey: "made-up" },
    refused.fetchImpl
  );
  assert.equal(result.errorCode, "credentialsRejected");

  // Other made-up keys get the 400 of the missing audio, and only the error's code says the
  // key was the reason.
  for (const [reason, message] of [
    ["invalid_api_key", "API key is invalid."],
    ["invalid_api_key_prefix", "API key must start with 'sk_'."],
    ["invalid_api_key_length", "API key must be exactly 51 characters, got 13."],
  ]) {
    const detail = {
      type: "authentication_error",
      code: "invalid_api_key",
      message,
      status: reason,
      param: "api_key",
    };
    for (const status of [400, 422]) {
      const fetchImpl = async () => jsonResponse(status, { detail });
      assert.deepEqual(
        await testProviderConnection({ provider: "elevenlabs", apiKey: "made-up" }, fetchImpl),
        {
          success: false,
          errorCode: "credentialsRejected",
          error: "The provider rejected these credentials.",
          status,
        },
        `${status} ${reason}`
      );
    }
  }

  const quota = recordingFetch(() =>
    jsonResponse(401, { detail: { status: "quota_exceeded", message: "quota" } })
  );
  assert.deepEqual(
    await testProviderConnection({ provider: "elevenlabs", apiKey: "k" }, quota.fetchImpl),
    { success: true }
  );

  const busy = recordingFetch(() => jsonResponse(503, {}));
  const unverified = await testProviderConnection(
    { provider: "elevenlabs", apiKey: "k" },
    busy.fetchImpl
  );
  assert.equal(unverified.errorCode, "providerStatus");
  assert.equal(unverified.unverified, true);
});

test("ElevenLabs leaves unrelated or unreadable validation responses unverified", async () => {
  for (const status of [400, 422]) {
    for (const body of [
      "<html>Bad Request</html>",
      "",
      JSON.stringify({ detail: { code: "invalid_parameters", param: "model_id" } }),
      JSON.stringify({
        detail: { code: "invalid_parameters", param: "file", message: "Invalid encoding" },
      }),
      JSON.stringify({ detail: [{ loc: ["body", "file"], type: "invalid_type" }] }),
    ]) {
      const result = await testProviderConnection(
        { provider: "elevenlabs", apiKey: "k" },
        async () => new Response(body, { status })
      );
      assert.equal(result.success, false);
      assert.equal(result.unverified, true);
      assert.equal(result.status, status);
    }
  }
});

test("ElevenLabs recognizes missing-file validation, quota and legacy key refusals", async () => {
  const check = (status, detail) =>
    testProviderConnection({ provider: "elevenlabs", apiKey: "k" }, async () =>
      Response.json({ detail }, { status })
    );
  const missingFile = [{ loc: ["body", "file"], type: "missing" }];
  assert.deepEqual(await check(422, missingFile), { success: true });
  for (const status of [400, 401, 422]) {
    assert.deepEqual(await check(status, { status: "quota_exceeded" }), { success: true });
    assert.equal(
      (await check(status, { status: "invalid_api_key" })).errorCode,
      "credentialsRejected"
    );
  }
});

test("Cohere key check POSTs model without audio using Bearer auth", async () => {
  const request = resolveProviderRequest({ provider: "cohere", apiKey: "co-secret" });
  assert.equal(request.endpoint, "https://api.cohere.com/v2/audio/transcriptions");
  assert.equal(request.headers.Authorization, "Bearer co-secret");
  assert.equal(request.redirect, "error");

  for (const status of [400, 422]) {
    let seen;
    const result = await testProviderConnection(
      { provider: "cohere", apiKey: "co-secret", model: "cohere-transcribe-2.0-nano" },
      async (url, init) => {
        seen = { url, init };
        return new Response(JSON.stringify({ message: "file is required" }), { status });
      }
    );
    assert.deepEqual(result, { success: true });
    assert.equal(seen.url, "https://api.cohere.com/v2/audio/transcriptions");
    assert.equal(seen.init.method, "POST");
    assert.equal(seen.init.body.get("model"), "cohere-transcribe-2.0-nano");
    assert.equal(seen.init.body.get("language"), "auto");
    assert.equal(seen.init.body.has("file"), false);
  }

  for (const [inputModel, expectedModel] of [
    ["transcribe-2.0", "cohere-transcribe-2.0"],
    ["transcribe-2.0-nano", "cohere-transcribe-2.0-nano"],
    [" transcribe-2.0-nano ", "cohere-transcribe-2.0-nano"],
    ["", "cohere-transcribe-2.0"],
    [undefined, "cohere-transcribe-2.0"],
  ]) {
    let seenModel;
    const result = await testProviderConnection(
      { provider: "cohere", apiKey: "co-secret", model: inputModel },
      async (_url, init) => {
        seenModel = init.body.get("model");
        return new Response(JSON.stringify({ message: "file is required" }), { status: 400 });
      }
    );
    assert.deepEqual(result, { success: true });
    assert.equal(seenModel, expectedModel);
  }

  const rejected = await testProviderConnection({ provider: "cohere", apiKey: "bad" }, async () =>
    Response.json({ message: "invalid api token" }, { status: 401 })
  );
  assert.equal(rejected.success, false);
  assert.equal(rejected.errorCode, "credentialsRejected");
});

// The app sends no model to xAI's /v1/stt, and /v1/models never lists grok-stt
// (OpenWhispr's own name for it), so a valid key used to fail as modelNotFound (#3006).
test("an xAI transcription key passes on any model list", async () => {
  const fetchImpl = async () => jsonResponse(200, { data: [{ id: "grok-4" }] });

  const transcription = await testProviderConnection(
    { scope: "transcription", provider: "xai", apiKey: "xai-made-up", model: "grok-stt" },
    fetchImpl
  );
  assert.deepEqual(transcription, { success: true });

  const reasoning = await testProviderConnection(
    { scope: "reasoning", provider: "xai", apiKey: "xai-made-up", model: "grok-missing" },
    fetchImpl
  );
  assert.equal(reasoning.errorCode, "modelNotFound", "a chat model must still be checked");
});

test("Scaleway key check lists models under the optional project and strips the catalog prefix", async () => {
  const request = resolveProviderRequest({ provider: "scaleway", apiKey: "scw-secret" });
  assert.equal(request.endpoint, "https://api.scaleway.ai/v1/models");
  assert.equal(request.headers.Authorization, "Bearer scw-secret");
  assert.equal(request.redirect, "error");

  const project = resolveProviderRequest({
    provider: "scaleway",
    apiKey: "scw-secret",
    projectId: " 0f8a3c1e-2b4d-4e6f-8a1b-3c5d7e9f1a2b ",
  });
  assert.equal(
    project.endpoint,
    "https://api.scaleway.ai/0f8a3c1e-2b4d-4e6f-8a1b-3c5d7e9f1a2b/v1/models"
  );

  const listing = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: "whisper-large-v3" }, { id: "gpt-oss-120b" }] }),
  });
  assert.deepEqual(
    await testProviderConnection(
      {
        scope: "transcription",
        provider: "scaleway",
        apiKey: "scw-secret",
        model: "scaleway-whisper-large-v3",
      },
      listing
    ),
    { success: true }
  );
  assert.deepEqual(
    await testProviderConnection(
      { scope: "reasoning", provider: "scaleway", apiKey: "scw-secret", model: "gpt-oss-120b" },
      listing
    ),
    { success: true }
  );

  const rejected = await testProviderConnection({ provider: "scaleway", apiKey: "bad" }, async () =>
    Response.json({ message: "authentication is denied" }, { status: 401 })
  );
  assert.equal(rejected.success, false);
  assert.equal(rejected.errorCode, "credentialsRejected");
});
