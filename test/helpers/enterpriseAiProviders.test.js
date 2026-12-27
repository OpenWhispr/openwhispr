const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const {
  getEnterpriseAIModel,
  toAzureOpenAIBaseUrl,
} = require("../../src/helpers/enterpriseAiProviders.js");
const { bedrockRegion, vertexLocation } = require("../../src/helpers/cloudRegions.js");
const { mapEnterpriseError } = require("../../src/helpers/enterpriseProviderErrors.js");

const bedrockPrompt = [{ role: "user", content: [{ type: "text", text: "Hello" }] }];
const staticBedrock = {
  bedrockRegion: "us-west-2",
  bedrockAccessKeyId: "AKIAEXAMPLE",
  bedrockSecretAccessKey: "example-secret",
};

function bedrockStreamBytes(events) {
  const bedrockRequire = createRequire(require.resolve("@ai-sdk/amazon-bedrock"));
  const { EventStreamCodec } = bedrockRequire("@smithy/eventstream-codec");
  const { toUtf8, fromUtf8 } = bedrockRequire("@smithy/util-utf8");
  const codec = new EventStreamCodec(toUtf8, fromUtf8);
  return Buffer.concat(
    events.map(([eventType, payload]) =>
      codec.encode({
        headers: {
          ":message-type": { type: "string", value: "event" },
          ":event-type": { type: "string", value: eventType },
        },
        body: fromUtf8(JSON.stringify(payload)),
      })
    )
  );
}

function defaultBedrockResponse() {
  return Response.json({
    output: { message: { role: "assistant", content: [{ text: "Hello" }] } },
    stopReason: "end_turn",
    usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
    metrics: { latencyMs: 1 },
  });
}

function stubBedrockTransport(t, respond = defaultBedrockResponse) {
  const environmentKeys = [
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "AWS_BEARER_TOKEN_BEDROCK",
  ];
  const originalEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
  const originalFetch = global.fetch;
  const requests = [];
  for (const key of environmentKeys) delete process.env[key];
  global.fetch = async (url, init) => {
    const request = {
      url: String(url),
      headers: Object.fromEntries(new Headers(init.headers)),
      body: JSON.parse(init.body),
      signal: init.signal,
    };
    requests.push(request);
    return respond(request);
  };
  t.after(() => {
    global.fetch = originalFetch;
    for (const [key, value] of originalEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return requests;
}

test("Bedrock models support the core SDK used by connection checks and cleanup", async (t) => {
  const { generateText } = require("ai");
  const requests = stubBedrockTransport(t);
  for (const enterprise of [
    {
      bedrockAccessKeyId: "AKIAEXAMPLE",
      bedrockSecretAccessKey: "example-secret",
    },
    {
      managedCredentialProvider: async () => ({
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "example-secret",
        sessionToken: "example-session-token",
      }),
    },
  ]) {
    const model = await getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
      bedrockRegion: "us-west-2",
      ...enterprise,
    });
    const result = await generateText({
      model,
      system: "Return the cleaned text.",
      prompt: "Hello",
      maxOutputTokens: 16,
      maxRetries: 0,
    });
    assert.equal(result.text, "Hello");
    assert.equal(result.finishReason, "stop");
    assert.equal(result.usage.totalTokens, 5);
  }
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body.system, [{ text: "Return the cleaned text." }]);
  assert.deepEqual(requests[0].body.messages, [{ role: "user", content: [{ text: "Hello" }] }]);
});

test("managed Bedrock requests stay on the configured AWS region despite endpoint overrides", async (t) => {
  const requests = stubBedrockTransport(t);
  for (const key of ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "AWS_ENDPOINT_URL"]) {
    process.env[key] = "http://untrusted.invalid:9000/override";
    for (const region of ["us-west-2", "us-gov-west-1"]) {
      const model = await getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
        bedrockRegion: region,
        managedCredentialProvider: async () => ({
          accessKeyId: "AKIAEXAMPLE",
          secretAccessKey: "example-secret",
          sessionToken: "example-session-token",
        }),
      });
      await model.doGenerate({ prompt: bedrockPrompt });
      const { stream } = await model.doStream({ prompt: bedrockPrompt });
      await stream.cancel();
      for (const request of requests.slice(-2)) {
        assert.equal(
          new URL(request.url).origin,
          `https://bedrock-runtime.${region}.amazonaws.com`
        );
        assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /);
        assert.equal(request.headers["x-amz-security-token"], "example-session-token");
      }
    }
    delete process.env[key];
  }
});

async function captureBedrockGenerationError(model) {
  let error;
  await assert.rejects(model.doGenerate({ prompt: bedrockPrompt }), (caught) => {
    error = caught;
    return true;
  });
  return error;
}

test("Bedrock chat streams preserve text, reasoning signatures, tools, and abort signals", async (t) => {
  const bytes = bedrockStreamBytes([
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Checking." } }],
    ["contentBlockStop", { contentBlockIndex: 0 }],
    ["contentBlockDelta", { contentBlockIndex: 1, delta: { reasoningContent: { text: "Think" } } }],
    [
      "contentBlockDelta",
      { contentBlockIndex: 1, delta: { reasoningContent: { signature: "signed-reasoning" } } },
    ],
    ["contentBlockStop", { contentBlockIndex: 1 }],
    [
      "contentBlockStart",
      { contentBlockIndex: 2, start: { toolUse: { toolUseId: "call_1", name: "lookup" } } },
    ],
    [
      "contentBlockDelta",
      { contentBlockIndex: 2, delta: { toolUse: { input: '{"query":"hello"}' } } },
    ],
    ["contentBlockStop", { contentBlockIndex: 2 }],
    ["messageStop", { stopReason: "tool_use" }],
    [
      "metadata",
      { usage: { inputTokens: 4, outputTokens: 7, totalTokens: 11 }, metrics: { latencyMs: 1 } },
    ],
  ]);
  const requests = stubBedrockTransport(
    t,
    () =>
      new Response(bytes, {
        headers: { "Content-Type": "application/vnd.amazon.eventstream" },
      })
  );
  const model = await getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", staticBedrock);
  const signal = new AbortController().signal;
  const { stream } = await model.doStream({
    prompt: bedrockPrompt,
    abortSignal: signal,
    tools: [
      {
        type: "function",
        name: "lookup",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    ],
    toolChoice: { type: "auto" },
  });
  const parts = [];
  for await (const part of stream) parts.push(part);
  const request = requests[0];
  assert.match(request.url, /\/converse-stream$/);
  assert.equal(request.signal, signal);
  assert.equal(request.body.toolConfig.tools[0].toolSpec.name, "lookup");
  assert.equal(parts.find((part) => part.type === "text-delta").delta, "Checking.");
  assert.equal(
    parts.find((part) => part.type === "reasoning-delta" && part.providerMetadata).providerMetadata
      .bedrock.signature,
    "signed-reasoning"
  );
  assert.deepEqual(
    parts.find((part) => part.type === "tool-call"),
    {
      type: "tool-call",
      toolCallId: "call_1",
      toolName: "lookup",
      input: '{"query":"hello"}',
    }
  );
  assert.deepEqual(parts.at(-1).finishReason, { unified: "tool-calls", raw: "tool_use" });
  assert.equal(parts.at(-1).usage.outputTokens.total, 7);
});

test("builds the Azure SDK base below the public resource origin", () => {
  assert.equal(
    toAzureOpenAIBaseUrl("https://example.openai.azure.com"),
    "https://example.openai.azure.com/openai"
  );
  assert.equal(
    toAzureOpenAIBaseUrl("https://example.openai.azure.com/"),
    "https://example.openai.azure.com/openai"
  );
});

test("rejects unsupported managed Azure endpoint forms", () => {
  for (const endpoint of [
    "https://example.openai.azure.us",
    "https://example.openai.azure.com/openai",
    "https://example.openai.azure.com?api-key=secret",
  ]) {
    assert.throws(() => toAzureOpenAIBaseUrl(endpoint), /public Azure resource origin/);
  }
});

test("managed Bedrock credential failures preserve the original AWS error", async () => {
  const cause = Object.assign(new Error("credential exchange failed"), {
    code: "ECONNRESET",
  });
  const credentialError = Object.assign(new Error("temporary credentials expired"), {
    name: "ExpiredTokenException",
    $metadata: {
      httpStatusCode: 403,
      requestId: "credential-request-123",
    },
    cause,
  });

  await assert.rejects(
    getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
      bedrockRegion: "us-west-2",
      managedCredentialProvider: async () => {
        throw credentialError;
      },
    }),
    (error) => error === credentialError
  );
});

test("managed Bedrock credentials are resolved once before the real SDK reaches fetch", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  let request;
  global.fetch = async (url, init) => {
    request = {
      url: String(url),
      headers: Object.fromEntries(new Headers(init.headers)),
    };
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  let credentialCalls = 0;
  const model = await getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
    bedrockRegion: "us-west-2",
    managedCredentialProvider: async () => {
      credentialCalls += 1;
      return {
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "example-secret",
        sessionToken: "example-session-token",
      };
    },
  });

  assert.equal(credentialCalls, 1);
  await assert.rejects(
    model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
  );
  assert.equal(credentialCalls, 1);
  assert.match(request.url, /^https:\/\/bedrock-runtime\.us-west-2\.amazonaws\.com\//);
  assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /);
  assert.equal(request.headers["x-amz-security-token"], "example-session-token");
});

test("real Bedrock provider maps header-only AWS exception identities", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });

  for (const scenario of [
    {
      label: "authentication",
      status: 403,
      exceptionHeader: "InvalidClientTokenId:client",
      requestId: "auth-request-123",
      body: { message: "The security token included in the request is invalid" },
      expectedMessage:
        "AWS credentials were rejected. Check the access key ID, secret, and session token.",
      expectedExceptionType: "InvalidClientTokenId",
      expectedRetryable: undefined,
    },
    {
      label: "model not found",
      status: 404,
      exceptionHeader: "com.amazon.bedrock#ResourceNotFoundException",
      requestId: "model-request-123",
      body: { message: "The requested model was not found" },
      expectedMessage:
        "AWS Bedrock could not find the selected model in region us-west-2. Check the model ID and whether it is available in that region.",
      expectedExceptionType: "ResourceNotFoundException",
      expectedRetryable: undefined,
    },
    {
      label: "service unavailable",
      status: 503,
      exceptionHeader: "com.amazon.bedrock#ServiceUnavailableException:retry",
      requestId: "unavailable-request-123",
      body: { message: "Service unavailable" },
      expectedMessage:
        "AWS Bedrock is temporarily unavailable due to high demand. This is an AWS service issue, not an OpenWhispr outage. Please try again in a few minutes.",
      expectedExceptionType: "ServiceUnavailableException",
      expectedRetryable: true,
    },
  ]) {
    global.fetch = async () =>
      new Response(JSON.stringify(scenario.body), {
        status: scenario.status,
        headers: {
          "Content-Type": "application/json",
          "X-Amzn-ErrorType": scenario.exceptionHeader,
          "X-Amzn-RequestId": scenario.requestId,
        },
      });
    const model = await getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
      bedrockRegion: "us-west-2",
      bedrockAccessKeyId: "AKIAEXAMPLE",
      bedrockSecretAccessKey: "example-secret",
    });

    const error = await captureBedrockGenerationError(model);
    const mapped = mapEnterpriseError("bedrock", error, { bedrockRegion: "us-west-2" });

    assert.equal(error.name, "AI_APICallError", scenario.label);
    assert.equal(mapped.message, scenario.expectedMessage, scenario.label);
    assert.equal(mapped.retryable, scenario.expectedRetryable, scenario.label);
    assert.deepEqual(
      mapped.technicalDetails,
      {
        status: scenario.status,
        exceptionType: scenario.expectedExceptionType,
        requestId: scenario.requestId,
        underlyingError: scenario.body.message,
      },
      scenario.label
    );
  }
});

test("explicit Bedrock credential sources cannot fall through to populated AWS environment", async (t) => {
  const environmentKeys = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
  const originalEnvironment = new Map(
    environmentKeys.map((key) => [
      key,
      {
        present: Object.prototype.hasOwnProperty.call(process.env, key),
        value: process.env[key],
      },
    ])
  );
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  process.env.AWS_ACCESS_KEY_ID = "AKIAENVIRONMENT";
  process.env.AWS_SECRET_ACCESS_KEY = "environment-secret";
  process.env.AWS_SESSION_TOKEN = "environment-session-token";
  global.fetch = async () => {
    fetchCalls += 1;
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  t.after(() => {
    global.fetch = originalFetch;
    for (const [key, original] of originalEnvironment) {
      if (original.present) process.env[key] = original.value;
      else delete process.env[key];
    }
  });

  for (const [label, enterprise] of [
    ["null managed result", { managedCredentialProvider: async () => null }],
    [
      "missing managed access key",
      { managedCredentialProvider: async () => ({ secretAccessKey: "managed-secret" }) },
    ],
    [
      "missing managed secret",
      { managedCredentialProvider: async () => ({ accessKeyId: "AKIAMANAGED" }) },
    ],
    ["partial manual static keys", { bedrockAccessKeyId: "AKIAEXPLICIT" }],
  ]) {
    await assert.rejects(
      getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
        bedrockRegion: "us-west-2",
        ...enterprise,
      }),
      (error) =>
        error?.name === "CredentialsProviderError" &&
        /accessKeyId and secretAccessKey/.test(error.message),
      label
    );
  }
  assert.equal(fetchCalls, 0);
});

test("Bedrock environment fallback remains available without an explicit credential source", async (t) => {
  const environmentKeys = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
  const originalEnvironment = new Map(
    environmentKeys.map((key) => [
      key,
      {
        present: Object.prototype.hasOwnProperty.call(process.env, key),
        value: process.env[key],
      },
    ])
  );
  const originalFetch = global.fetch;
  let request;
  process.env.AWS_ACCESS_KEY_ID = "AKIAENVIRONMENT";
  process.env.AWS_SECRET_ACCESS_KEY = "environment-secret";
  process.env.AWS_SESSION_TOKEN = "environment-session-token";
  global.fetch = async (url, init) => {
    request = {
      url: String(url),
      headers: Object.fromEntries(new Headers(init.headers)),
    };
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  t.after(() => {
    global.fetch = originalFetch;
    for (const [key, original] of originalEnvironment) {
      if (original.present) process.env[key] = original.value;
      else delete process.env[key];
    }
  });

  const model = await getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
    bedrockRegion: "us-west-2",
  });
  await assert.rejects(
    model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
  );

  assert.match(request.url, /^https:\/\/bedrock-runtime\.us-west-2\.amazonaws\.com\//);
  assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /);
  assert.equal(request.headers["x-amz-security-token"], "environment-session-token");
});

test("the pinned Azure SDK requests the deployment below /openai/v1 with bearer auth", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  let request;
  global.fetch = async (url, init) => {
    request = {
      url: String(url),
      headers: Object.fromEntries(new Headers(init.headers)),
      body: JSON.parse(init.body),
    };
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const model = await getEnterpriseAIModel("azure", "deployment-a", "", {
    azureEndpoint: "https://example.openai.azure.com",
    azureApiVersion: "v1",
    managedTokenProvider: async () => "temporary-bearer-token",
  });
  await assert.rejects(
    model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
  );
  assert.equal(request.url, "https://example.openai.azure.com/openai/v1/responses?api-version=v1");
  assert.equal(request.headers.authorization, "Bearer temporary-bearer-token");
  assert.equal(request.body.model, "deployment-a");
});

test("managed Azure text never sends the dated transcription version to the v1 surface", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  for (const azureApiVersion of ["2025-03-01-preview", "preview", "v1", ""]) {
    const model = await getEnterpriseAIModel("azure", "deployment-a", "", {
      azureEndpoint: "https://example.openai.azure.com",
      azureApiVersion,
      managedTokenProvider: async () => "temporary-bearer-token",
    });
    await assert.rejects(
      model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
    );
  }
  assert.deepEqual(
    urls.map((url) => new URL(url).searchParams.get("api-version")),
    ["preview", "preview", "v1", "v1"]
  );
});

test("manual Azure setup preserves legacy endpoints and API-key auth", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  let request;
  global.fetch = async (url, init) => {
    request = {
      url: String(url),
      headers: Object.fromEntries(new Headers(init.headers)),
    };
    return new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const model = await getEnterpriseAIModel("azure", "legacy-deployment", "legacy-api-key", {
    azureEndpoint: "https://legacy.example.com/custom/openai",
    azureApiVersion: "2024-10-21",
  });
  await assert.rejects(
    model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
  );
  assert.equal(request.url, "https://legacy.example.com/custom/openai/responses");
  assert.equal(request.headers["api-key"], "legacy-api-key");
});

test("workspace Anthropic streams local tool calls and submits their results with the SDK", async (t) => {
  const previousKey = process.env.ANTHROPIC_API_KEY;
  const previousHost = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_API_KEY = "personal-for-test";
  process.env.ANTHROPIC_BASE_URL = "https://personal.invalid";
  t.after(() => {
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
    if (previousHost === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previousHost;
  });
  t.mock.method(global, "fetch", () => assert.fail("workspace requests must use the relay"));
  const calls = [];
  const start = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 0 },
  };
  const model = await getEnterpriseAIModel("anthropic", "claude-test", "ignored", {
    anthropicRelay: {
      baseURL: "https://api.example.test/workspace/enterprise-providers/anthropic",
      send: async (body) => {
        calls.push(body);
        if (!body.stream)
          return Response.json({
            ...start,
            content: [{ type: "text", text: "Resolved." }],
            stop_reason: "end_turn",
          });
        const events = [
          { type: "message_start", message: start },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "t1", name: "note", input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"id":"n1"}' },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 6 },
          },
          { type: "message_stop" },
        ];
        return new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          {
            headers: { "content-type": "text/event-stream" },
          }
        );
      },
    },
  });
  const tools = [
    {
      type: "function",
      name: "note",
      description: "Look up a local note",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
        $schema: "https://json-schema.org/draft/2020-12/schema",
      },
    },
  ];
  const prompt = [{ role: "user", content: [{ type: "text", text: "Look up the note" }] }];
  const { stream } = await model.doStream({ prompt, tools });
  const parts = await Array.fromAsync(stream);
  assert.equal(parts.find((part) => part.type === "tool-call").toolCallId, "t1");
  assert.equal(parts.at(-1).finishReason.unified, "tool-calls");
  assert.equal(calls[0].thinking, undefined, "chat keeps the model's default thinking");
  assert.deepEqual(calls[0].tools, [
    {
      name: "note",
      description: tools[0].description,
      input_schema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    },
  ]);
  const result = await model.doGenerate({
    prompt: [
      ...prompt,
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "Look the note up first.",
            providerOptions: { anthropic: { signature: "signature-1" } },
          },
          {
            type: "reasoning",
            text: "",
            providerOptions: { anthropic: { redactedData: "redacted-1" } },
          },
          { type: "tool-call", toolCallId: "t1", toolName: "note", input: { id: "n1" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "note",
            output: { type: "text", value: "local result" },
          },
        ],
      },
    ],
    tools,
  });
  assert.equal(result.content[0].text, "Resolved.");
  // Thinking models replay their earlier reasoning in a tool loop.
  assert.deepEqual(calls[1].messages.at(-2).content.slice(0, 2), [
    { type: "thinking", thinking: "Look the note up first.", signature: "signature-1" },
    { type: "redacted_thinking", data: "redacted-1" },
  ]);
  assert.deepEqual(calls[1].messages.at(-1).content[0], {
    type: "tool_result",
    tool_use_id: "t1",
    content: "local result",
  });
  await assert.rejects(
    getEnterpriseAIModel("anthropic", "test", "personal-for-test", {}),
    /active workspace/
  );
});

test("workspace Anthropic resets stream idle timer on raw SSE bytes including ping events", async () => {
  const modelId = "claude-haiku-4-5";
  let activityCalls = 0;
  let capturedBody;
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "m2",
        type: "message",
        role: "assistant",
        model: modelId,
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    })}\n\n`,
    `event: ping\ndata: {"type":"ping"}\n\n`,
    `event: ping\ndata: {"type":"ping"}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Done" },
    })}\n\n`,
    `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    })}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
  ];
  const model = await getEnterpriseAIModel("anthropic", modelId, "", {
    onStreamActivity: () => {
      activityCalls += 1;
    },
    anthropicRelay: {
      baseURL: "https://api.example.com/api/workspaces/w/enterprise-providers/anthropic",
      send: async (body) => {
        capturedBody = body;
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            for (const frame of sse) controller.enqueue(encoder.encode(frame));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    },
  });
  const { stream } = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "Think long" }] }],
  });
  const parts = await Array.fromAsync(stream);
  assert.ok(parts.some((part) => part.type === "text-delta" && part.delta === "Done"));
  assert.ok(activityCalls >= sse.length, "every raw SSE frame including ping refreshes activity");
  assert.equal(Number.isNaN(capturedBody.max_tokens), false);
});

test("Bedrock refuses a region that isn't one before any credential lookup", async () => {
  for (const region of [
    "attacker.example/x?",
    "us-east-1.attacker.example",
    "us-east-1/",
    "US-EAST-1",
    "us-east-1\n",
    "us-east",
    "east-1",
    "us--east-1",
    "us-east-1-",
    "us.east-1",
    "u-east-1",
    42,
  ]) {
    let credentialsRequested = false;
    await assert.rejects(
      getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", {
        bedrockRegion: region,
        managedCredentialProvider: async () => {
          credentialsRequested = true;
          return { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "example-secret" };
        },
      }),
      { code: "INVALID_CLOUD_REGION" },
      JSON.stringify(region)
    );
    assert.equal(credentialsRequested, false);
  }
});

test("every Bedrock region the settings offer is accepted", async () => {
  const { BEDROCK_REGIONS } = await import("../../src/utils/bedrockRegions.ts");
  for (const region of [...BEDROCK_REGIONS, "us-gov-west-1", "us-gov-east-1"]) {
    assert.equal(bedrockRegion(region), region);
  }
  assert.equal(bedrockRegion(undefined), "us-east-1");
});

// The Bedrock SDK always calls bedrock-runtime.<region>.amazonaws.com, which only the
// aws and aws-us-gov partitions serve.
test("Bedrock refuses regions outside the aws and aws-us-gov partitions", () => {
  for (const region of [
    "us-iso-east-1",
    "us-isob-east-1",
    "eusc-de-east-1",
    "cn-north-1",
    "cn-northwest-1",
  ]) {
    assert.throws(() => bedrockRegion(region), { code: "INVALID_CLOUD_REGION" }, region);
  }
});

test("Vertex refuses a location that isn't one", async () => {
  for (const location of [
    "attacker.example/x?",
    "attacker.example#",
    "us-central1.attacker.example",
    "us-central1/",
    "US-CENTRAL1",
  ]) {
    await assert.rejects(
      getEnterpriseAIModel("vertex", "gemini-2.5-flash", "", {
        vertexProject: "project",
        vertexLocation: location,
      }),
      { code: "INVALID_CLOUD_REGION" },
      location
    );
  }
  for (const location of [
    "us-central1",
    "northamerica-northeast1",
    "europe-west12",
    "global",
    "eu",
    "us",
  ]) {
    assert.equal(vertexLocation(location), location);
  }
  assert.equal(vertexLocation(undefined), "us-central1");
});

test("explicit Bedrock credentials ignore AWS_BEARER_TOKEN_BEDROCK in the environment", async (t) => {
  const requests = stubBedrockTransport(t);
  process.env.AWS_BEARER_TOKEN_BEDROCK = "leaked-env-bearer-token";

  for (const enterprise of [
    staticBedrock,
    {
      bedrockRegion: "us-west-2",
      managedCredentialProvider: async () => ({
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "example-secret",
        sessionToken: "example-session-token",
      }),
    },
  ]) {
    const model = await getEnterpriseAIModel("bedrock", "anthropic.claude-haiku", "", enterprise);
    await model.doGenerate({ prompt: bedrockPrompt });
    const authHeader = requests.at(-1).headers.authorization;
    assert.match(authHeader, /^AWS4-HMAC-SHA256 /);
    assert.ok(!authHeader.includes("leaked-env-bearer-token"));
  }
});

test("Bedrock OpenAI GPT-5.x replies with encrypted reasoning parse in cleanup", async (t) => {
  const { generateText } = require("ai");
  const requests = stubBedrockTransport(t, () =>
    Response.json({
      output: {
        message: {
          role: "assistant",
          content: [
            { reasoningContent: { redactedContent: "ZW5jcnlwdGVkLXJlYXNvbmluZw==" } },
            { text: "Cleaned transcript." },
          ],
        },
      },
      stopReason: "end_turn",
      usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 },
      metrics: { latencyMs: 1 },
    })
  );
  const model = await getEnterpriseAIModel("bedrock", "us.openai.gpt-5.6-luna", "", staticBedrock);
  const result = await generateText({ model, prompt: "clean this", maxRetries: 0 });
  assert.equal(result.text, "Cleaned transcript.");
  assert.equal(new URL(requests[0].url).origin, "https://bedrock-runtime.us-west-2.amazonaws.com");
  assert.match(requests[0].headers.authorization, /^AWS4-HMAC-SHA256 /);
});

test("Bedrock OpenAI models stream encrypted and plain reasoning for chat", async (t) => {
  const { streamText } = require("ai");
  const redactedStream = bedrockStreamBytes([
    ["messageStart", { role: "assistant" }],
    [
      "contentBlockDelta",
      {
        contentBlockIndex: 0,
        delta: { reasoningContent: { redactedContent: "ZW5jcnlwdGVkLXJlYXNvbmluZw==" } },
      },
    ],
    ["contentBlockStop", { contentBlockIndex: 0 }],
    ["contentBlockDelta", { contentBlockIndex: 1, delta: { text: "Streamed answer." } }],
    ["contentBlockStop", { contentBlockIndex: 1 }],
    ["messageStop", { stopReason: "end_turn" }],
    ["metadata", { usage: { inputTokens: 4, outputTokens: 5, totalTokens: 9 }, metrics: {} }],
  ]);
  const plainReasoningStream = bedrockStreamBytes([
    ["messageStart", { role: "assistant" }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Hmm" } } }],
    ["contentBlockStop", { contentBlockIndex: 0 }],
    ["contentBlockDelta", { contentBlockIndex: 1, delta: { text: "Hello there." } }],
    ["contentBlockStop", { contentBlockIndex: 1 }],
    ["messageStop", { stopReason: "end_turn" }],
    ["metadata", { usage: { inputTokens: 4, outputTokens: 5, totalTokens: 9 }, metrics: {} }],
  ]);
  const streamBodies = [redactedStream, redactedStream, plainReasoningStream];
  const requests = stubBedrockTransport(
    t,
    () =>
      new Response(streamBodies.shift(), {
        headers: { "Content-Type": "application/vnd.amazon.eventstream" },
      })
  );

  const gpt5 = await getEnterpriseAIModel("bedrock", "us.openai.gpt-5.6-luna", "", staticBedrock);
  const { stream: gpt5Stream } = await gpt5.doStream({ prompt: bedrockPrompt });
  const gpt5Parts = await Array.fromAsync(gpt5Stream);
  assert.ok(!gpt5Parts.some((part) => part.type === "error"), JSON.stringify(gpt5Parts));
  assert.equal(
    gpt5Parts.find((part) => part.type === "reasoning-end").providerMetadata.bedrock
      .redactedContent,
    "ZW5jcnlwdGVkLXJlYXNvbmluZw=="
  );
  assert.equal(gpt5Parts.find((part) => part.type === "text-delta").delta, "Streamed answer.");

  const gpt5Chat = streamText({ model: gpt5, prompt: "hi", maxRetries: 0 });
  assert.equal(await gpt5Chat.text, "Streamed answer.");
  const replayedReasoning = (await gpt5Chat.response).messages[0].content.find(
    (part) => part.type === "reasoning"
  );
  assert.equal(
    replayedReasoning.providerOptions.bedrock.redactedContent,
    "ZW5jcnlwdGVkLXJlYXNvbmluZw=="
  );

  const gptOss = await getEnterpriseAIModel(
    "bedrock",
    "openai.gpt-oss-120b-1:0",
    "",
    staticBedrock
  );
  const { stream: gptOssStream } = await gptOss.doStream({ prompt: bedrockPrompt });
  const gptOssParts = await Array.fromAsync(gptOssStream);
  assert.ok(!gptOssParts.some((part) => part.type === "error"), JSON.stringify(gptOssParts));
  assert.equal(gptOssParts.find((part) => part.type === "reasoning-delta").delta, "Hmm");
  assert.equal(gptOssParts.find((part) => part.type === "text-delta").delta, "Hello there.");
  assert.deepEqual(gptOssParts.at(-1).finishReason, { unified: "stop", raw: "end_turn" });
  assert.equal(requests.length, 3);
});

test("Bedrock CRIS OpenAI model IDs send reasoning effort in additionalModelRequestFields", async (t) => {
  const requests = stubBedrockTransport(t);
  const gpt5 = await getEnterpriseAIModel("bedrock", "us.openai.gpt-5.6-luna", "", staticBedrock);
  await gpt5.doGenerate({
    prompt: bedrockPrompt,
    providerOptions: { bedrock: { reasoningConfig: { maxReasoningEffort: "high" } } },
  });
  assert.deepEqual(requests.at(-1).body.additionalModelRequestFields, {
    reasoning: { effort: "high" },
  });

  const gptOss = await getEnterpriseAIModel(
    "bedrock",
    "us.openai.gpt-oss-120b-1:0",
    "",
    staticBedrock
  );
  await gptOss.doGenerate({
    prompt: bedrockPrompt,
    providerOptions: { bedrock: { reasoningConfig: { maxReasoningEffort: "high" } } },
  });
  assert.deepEqual(requests.at(-1).body.additionalModelRequestFields, {
    reasoning_effort: "high",
  });
});

test("Bedrock Amazon Ergo omits unsupported sampling parameters in generate and stream", async (t) => {
  const requests = stubBedrockTransport(t);
  const model = await getEnterpriseAIModel("bedrock", "us.amazon.ergo-1.0", "", staticBedrock);
  const options = {
    prompt: bedrockPrompt,
    temperature: 0.3,
    topP: 0.9,
    stopSequences: ["END"],
  };
  await model.doGenerate(options);
  const { stream } = await model.doStream(options);
  await stream.cancel();

  for (const request of requests.slice(-2)) {
    assert.equal(request.body.inferenceConfig?.temperature, undefined);
    assert.equal(request.body.inferenceConfig?.topP, undefined);
    assert.equal(request.body.inferenceConfig?.stopSequences, undefined);
  }
});
