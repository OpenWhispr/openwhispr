const { withHandlerState } = require("./harness/handlerState");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const http = require("node:http");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const listeners = new Map();
const generateCalls = [];
let generateBehavior = async () => ({ text: "hello", finishReason: "stop" });
let handlerContext;

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => listeners.set(channel, fn),
    removeHandler: () => {},
  },
  net: {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => "{}",
    }),
  },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./debugLogger") {
      return new Proxy({}, { get: () => () => {} });
    }
    if (request === "ai") {
      return {
        generateText: async (options) => {
          generateCalls.push(options);
          return generateBehavior(options);
        },
      };
    }
    if (request === "./enterpriseAiProviders") {
      return {
        getEnterpriseAIModel: async () => ({ provider: "bedrock-test-model" }),
      };
    }
    if (request === "./cortiTranscription") {
      return { transcribeAudio: async () => ({ text: "corti text" }) };
    }
    if (request === "./tinfoilTranscription") {
      return {
        transcribeWithTinfoil: async () => ({ text: "tinfoil text", model: "tinfoil-model" }),
        getTinfoilChatModels: () => [],
      };
    }
    if (request === "./windowBroadcast") {
      return { broadcastToWindows: () => {} };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function buildFakeThis() {
  const AgentStreamRequestRegistry = require("../../src/helpers/agentStreamRequestRegistry");
  const target = {
    sessionId: "test-session",
    _enterpriseReasoningRequests: new AgentStreamRequestRegistry(),
  };
  return new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
}

function sender(id) {
  const eventListeners = new Map();
  let destroyed = false;
  return {
    id,
    once: (event, listener) => eventListeners.set(event, listener),
    removeListener: (event, listener) => {
      if (eventListeners.get(event) === listener) eventListeners.delete(event);
    },
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
      eventListeners.get("destroyed")?.();
    },
  };
}

function retryable503() {
  return Object.assign(new Error("Bedrock overloaded"), {
    name: "ServiceUnavailableException",
    statusCode: 503,
    responseHeaders: { "x-amzn-requestid": "aws-request-503" },
  });
}

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  handlerContext = buildFakeThis();
  Ctor.prototype.setupHandlers.call(withHandlerState(handlerContext));
  assert.ok(handlers.get("test-enterprise-connection"));
  assert.ok(handlers.get("process-enterprise-reasoning"));
  assert.ok(listeners.get("enterprise-reasoning-cancel"));
});

test.after(() => {
  Module._load = originalLoad;
});

test.beforeEach(() => {
  generateCalls.length = 0;
});

test("Bedrock catalog lists text models with the real SDK", { timeout: 5000 }, async (t) => {
  const endpoint = process.env.AWS_ENDPOINT_URL_BEDROCK;
  const requests = [];
  const payload = {
    modelSummaries: [
      {
        modelId: "test-model",
        outputModalities: ["TEXT"],
        inferenceTypesSupported: ["ON_DEMAND"],
      },
    ],
    inferenceProfileSummaries: [],
  };
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(payload));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    if (endpoint === undefined) delete process.env.AWS_ENDPOINT_URL_BEDROCK;
    else process.env.AWS_ENDPOINT_URL_BEDROCK = endpoint;
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  process.env.AWS_ENDPOINT_URL_BEDROCK = `http://127.0.0.1:${server.address().port}`;
  const result = await handlers.get("bedrock-list-models")(
    { sender: sender(99) },
    {
      bedrockRegion: "us-west-2",
      bedrockAccessKeyId: "AKIAEXAMPLE",
      bedrockSecretAccessKey: "example-secret",
    }
  );
  assert.deepEqual(result, {
    success: true,
    models: [{ value: "test-model", label: "test-model", vendor: "" }],
  });
  assert.equal(requests.length, 2);
});

test("Check connection asks for at least 16 output tokens, the Azure Responses API minimum", async () => {
  // Live 2026-09-07: Azure rejected the probe with "Invalid 'max_output_tokens':
  // integer below minimum value. Expected a value >= 16, but got 10 instead."
  const probes = [
    ["bedrock", { model: "anthropic.claude-haiku", bedrockRegion: "eu-west-1" }],
    ["azure", { model: "gpt-4.1-mini", azureEndpoint: "https://acme.openai.azure.com" }],
  ];
  for (const [provider, config] of probes) {
    const result = await handlers.get("test-enterprise-connection")(
      { sender: sender(3) },
      provider,
      config
    );
    assert.deepEqual(result, { success: true }, provider);
  }
  assert.equal(generateCalls.length, probes.length);
  for (const call of generateCalls) {
    assert.ok(
      call.maxOutputTokens >= 16,
      `maxOutputTokens ${call.maxOutputTokens} is below Azure's minimum of 16`
    );
  }
});

test("Check connection uses the Bedrock retry policy and disables nested AI SDK retries", async () => {
  let attempts = 0;
  generateBehavior = async () => {
    attempts += 1;
    if (attempts === 1) throw retryable503();
    return { text: "hello", finishReason: "stop" };
  };
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const result = await handlers.get("test-enterprise-connection")(
      { sender: sender(2) },
      "bedrock",
      {
        model: "anthropic.claude-haiku",
        bedrockRegion: "eu-west-1",
      }
    );

    assert.deepEqual(result, { success: true });
    assert.equal(generateCalls.length, 2);
    assert.ok(generateCalls.every((call) => call.maxRetries === 0));
  } finally {
    Math.random = originalRandom;
  }
});

test("Check connection retries timed-out Bedrock attempts with the existing timeout message", async () => {
  let attempts = 0;
  generateBehavior = async (options) => {
    attempts += 1;
    await new Promise((resolve, reject) => {
      options.abortSignal.addEventListener("abort", () => reject(options.abortSignal.reason), {
        once: true,
      });
    });
  };
  const originalRandom = Math.random;
  Math.random = () => 0;
  let watchdog;
  try {
    const request = handlers.get("test-enterprise-connection")({ sender: sender(1) }, "bedrock", {
      model: "anthropic.claude-haiku",
      bedrockRegion: "eu-west-1",
      timeoutMs: 5,
    });
    const result = await Promise.race([
      request,
      new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("Bedrock timeout did not settle")), 250);
      }),
    ]);

    assert.equal(attempts, 6);
    assert.equal(
      result.error,
      "AWS Bedrock did not respond in time. Please try again. If this continues, check your internet connection and AWS Bedrock service status."
    );
  } finally {
    clearTimeout(watchdog);
    Math.random = originalRandom;
  }
});

test("dictation cleanup uses the Bedrock retry policy and returns the eventual text", async () => {
  let attempts = 0;
  generateBehavior = async () => {
    attempts += 1;
    if (attempts === 1) throw retryable503();
    return { text: "cleaned dictation", finishReason: "stop" };
  };
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const result = await handlers.get("process-enterprise-reasoning")(
      { sender: sender(3) },
      "raw dictation",
      "anthropic.claude-haiku",
      null,
      {
        provider: "bedrock",
        inferenceScope: "dictationCleanup",
        bedrockRegion: "eu-west-1",
        systemPrompt: "Clean the dictation",
      }
    );

    assert.deepEqual(result, { success: true, text: "cleaned dictation" });
    assert.equal(generateCalls.length, 2);
    assert.ok(generateCalls.every((call) => call.maxRetries === 0));
  } finally {
    Math.random = originalRandom;
  }
});

test("non-cleanup Bedrock scopes preserve the AI SDK retry policy", async () => {
  generateBehavior = async () => {
    throw retryable503();
  };
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const result = await handlers.get("process-enterprise-reasoning")(
      { sender: sender(6) },
      "translate this",
      "anthropic.claude-haiku",
      null,
      {
        provider: "bedrock",
        inferenceScope: "dictationTranslation",
        bedrockRegion: "eu-west-1",
        systemPrompt: "Translate it",
      }
    );

    assert.equal(result.success, false);
    assert.equal(generateCalls.length, 1);
    assert.equal("maxRetries" in generateCalls[0], false);
  } finally {
    Math.random = originalRandom;
  }
});

test("Bedrock cleanup cancellation aborts only the requesting renderer without retrying", async () => {
  const requestingSender = sender(10);
  const otherSender = sender(11);
  let attempts = 0;
  let requestSignal;
  let releaseRequest;
  const started = new Promise((resolve) => (releaseRequest = resolve));
  generateBehavior = async (options) => {
    attempts += 1;
    requestSignal = options.abortSignal;
    releaseRequest();
    await new Promise((resolve, reject) => {
      options.abortSignal.addEventListener("abort", () => reject(options.abortSignal.reason), {
        once: true,
      });
    });
  };

  const request = handlers.get("process-enterprise-reasoning")(
    { sender: requestingSender },
    "raw dictation",
    "anthropic.claude-haiku",
    null,
    {
      provider: "bedrock",
      inferenceScope: "dictationCleanup",
      bedrockRegion: "eu-west-1",
      systemPrompt: "Clean the dictation",
    }
  );
  await started;
  listeners.get("enterprise-reasoning-cancel")({ sender: otherSender });
  assert.equal(requestSignal.aborted, false);
  listeners.get("enterprise-reasoning-cancel")({ sender: requestingSender });
  await request;

  assert.equal(requestSignal.aborted, true);
  assert.equal(attempts, 1);
});

test("Bedrock failures name the configured region in actionable copy", async () => {
  for (const { label, error } of [
    {
      label: "permission",
      error: Object.assign(new Error("Not allowed to invoke model"), {
        name: "AccessDeniedException",
        $metadata: { httpStatusCode: 403, requestId: "permission-request" },
      }),
    },
    {
      label: "model",
      error: Object.assign(new Error("Selected model does not exist"), {
        name: "ResourceNotFoundException",
        $metadata: { httpStatusCode: 404, requestId: "model-request" },
      }),
    },
    {
      label: "configuration",
      error: Object.assign(new Error("Invalid inference profile"), {
        name: "ValidationException",
        $metadata: { httpStatusCode: 400, requestId: "config-request" },
      }),
    },
  ]) {
    generateBehavior = async () => {
      throw error;
    };
    const result = await handlers.get("test-enterprise-connection")(
      { sender: sender(20) },
      "bedrock",
      { model: "anthropic.claude-haiku", bedrockRegion: "us-west-2" }
    );

    assert.equal(result.success, false, label);
    assert.match(result.error, /us-west-2/, label);
  }
});

test("Check connection returns AWS diagnostics without a dictation fallback status", async () => {
  generateBehavior = async () => {
    throw Object.assign(new Error("Bad signature"), {
      name: "UnrecognizedClientException",
      statusCode: 401,
      responseHeaders: { "x-amzn-requestid": "connection-request-id" },
    });
  };

  const result = await handlers.get("test-enterprise-connection")(
    { sender: sender(4) },
    "bedrock",
    {
      model: "anthropic.claude-haiku",
      bedrockRegion: "eu-west-1",
    }
  );

  assert.equal(result.success, false);
  assert.match(result.error, /credentials were rejected/i);
  assert.deepEqual(result.technicalDetails, {
    status: 401,
    exceptionType: "UnrecognizedClientException",
    requestId: "connection-request-id",
    underlyingError: "Bad signature",
  });
  assert.equal("fallbackStatus" in result, false);
});

test("dictation cleanup returns preserved AWS diagnostics to the renderer", async () => {
  generateBehavior = async () => {
    throw Object.assign(new Error("Not allowed to invoke model"), {
      name: "AccessDeniedException",
      statusCode: 403,
      responseHeaders: { "x-amzn-requestid": "cleanup-request-id" },
    });
  };

  const result = await handlers.get("process-enterprise-reasoning")(
    { sender: sender(5) },
    "raw dictation",
    "anthropic.claude-haiku",
    null,
    {
      provider: "bedrock",
      inferenceScope: "dictationCleanup",
      bedrockRegion: "eu-west-1",
      systemPrompt: "Clean it",
    }
  );

  assert.equal(result.success, false);
  assert.match(result.error, /denied this request/i);
  assert.deepEqual(result.technicalDetails, {
    status: 403,
    exceptionType: "AccessDeniedException",
    requestId: "cleanup-request-id",
    underlyingError: "Not allowed to invoke model",
  });
});

test("bedrock-list-models refuses an invalid AWS region", async () => {
  const result = await handlers.get("bedrock-list-models")(
    { sender: sender(6) },
    { bedrockRegion: "attacker.example/x?" }
  );
  assert.deepEqual(result, {
    success: false,
    error: "AWS Bedrock error: Invalid AWS region",
  });
});
