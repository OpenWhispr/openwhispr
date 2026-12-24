const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// process-anthropic-reasoning's catch block used to return the raw error
// message/messageKey only, so a network failure (proxyFetch rejecting before
// any HTTP response, e.g. DNS/TLS) reached the renderer as a bare, unclassified
// Error instead of a translatable PROVIDER_UNREACHABLE. This exercises the
// real handler closure against a stubbed Electron `net.fetch`, following the
// pattern in test/helpers/retryTranscriptionHandler.test.js.
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const AgentStreamRequestRegistry = require("../../src/helpers/agentStreamRequestRegistry");
const originalLoad = Module._load;

const handlers = new Map();
let fetchBehavior = async () => {
  throw new Error("net::ERR_INTERNET_DISCONNECTED");
};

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
    on: () => {},
    removeHandler: () => {},
  },
  net: {
    fetch: async (...args) => fetchBehavior(...args),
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
  return originalLoad.call(this, request, parent, isMain);
};

// A permissive `this` for setupHandlers: registration only stores closures, so
// any manager not exercised by this handler can be an inert stub.
function anything() {
  return new Proxy(function () {}, {
    get: (t, prop) => {
      if (prop === Symbol.toPrimitive || prop === "toString") return () => "";
      if (prop === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function buildFakeThis() {
  const target = {
    sessionId: "test-session",
    windowManager: { controlPanelWindow: null, mainWindow: null },
    environmentManager: {
      getAnthropicKey: () => "sk-ant-test-key",
    },
    _anthropicReasoningRequests: new AgentStreamRequestRegistry(),
  };
  return new Proxy(target, {
    get: (t, prop) => (prop in t ? t[prop] : anything()),
  });
}

const EVENT = {
  sender: { id: 1, once() {}, removeListener() {}, isDestroyed: () => false },
};

let anthropicHandler;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  Ctor.prototype.setupHandlers.call(withDevicePolicy(buildFakeThis()));
  anthropicHandler = handlers.get("process-anthropic-reasoning");
  assert.ok(anthropicHandler, "process-anthropic-reasoning must be registered");
});

test.after(() => {
  Module._load = originalLoad;
});

// Electron's net.fetch rejects with a plain Error carrying the Chromium net
// error as its message and no code.
test("a network failure (net::ERR_INTERNET_DISCONNECTED) resolves classified instead of a bare error", async () => {
  fetchBehavior = async () => {
    throw new Error("net::ERR_INTERNET_DISCONNECTED");
  };

  const result = await anthropicHandler(EVENT, "hello", "claude-sonnet-5", null, {});

  assert.equal(result.success, false);
  assert.equal(result.code, "PROVIDER_UNREACHABLE");
  assert.equal(result.messageKey, "providerErrors.unreachable");
  assert.equal(result.surface, "llm");
  assert.match(result.error, /Couldn't reach Anthropic/);
});

test("an Anthropic HTTP failure resolves with classified IPC fields", async () => {
  fetchBehavior = async () =>
    new Response(
      '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
      { status: 400, headers: { "request-id": "req_9" } }
    );

  const result = await anthropicHandler(EVENT, "hello", "claude-sonnet-5", null, {});

  assert.equal(result.success, false);
  assert.equal(result.code, "PROVIDER_QUOTA_EXHAUSTED");
  assert.equal(result.messageKey, "providerErrors.quotaExhausted");
  assert.deepEqual(result.messageParams, { provider: "Anthropic" });
  assert.equal(result.settingsTarget, "llms");
  assert.equal(result.status, 400);
  assert.equal(result.technicalDetails.requestId, "req_9");
  assert.equal(result.error, "Your Anthropic account is out of credit.");
});

test("an already-classified failure (missing key) passes through unchanged", async () => {
  const noKeyThis = {
    sessionId: "test-session",
    windowManager: { controlPanelWindow: null, mainWindow: null },
    environmentManager: { getAnthropicKey: () => "" },
    _anthropicReasoningRequests: new AgentStreamRequestRegistry(),
  };
  const proxiedThis = new Proxy(noKeyThis, {
    get: (t, prop) => (prop in t ? t[prop] : anything()),
  });
  const handlersForNoKey = new Map();
  const originalHandle = electronStub.ipcMain.handle;
  electronStub.ipcMain.handle = (channel, fn) => handlersForNoKey.set(channel, fn);
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  Ctor.prototype.setupHandlers.call(withDevicePolicy(proxiedThis));
  electronStub.ipcMain.handle = originalHandle;

  const handler = handlersForNoKey.get("process-anthropic-reasoning");
  const result = await handler(EVENT, "hello", "claude-sonnet-5", null, {});

  assert.equal(result.success, false);
  assert.equal(result.code, "API_KEY_MISSING");
  assert.equal(result.messageKey, "providerErrors.keyMissing");
});

for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-haiku-4-5"]) {
  test(`${model}: short cleanup has room for an answer`, async () => {
    let requestBody;
    fetchBehavior = async (_url, init) => {
      requestBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Cleaned dictation." }],
          stop_reason: "end_turn",
        }),
        { status: 200 }
      );
    };

    const result = await anthropicHandler(EVENT, "a".repeat(73), model, null, {
      requireCompleteOutput: true,
      supportsTemperature: model === "claude-haiku-4-5",
      temperature: 0,
    });

    assert.equal(requestBody.max_tokens, 4096);
    assert.equal(requestBody.temperature, model === "claude-haiku-4-5" ? 0 : undefined);
    assert.equal(requestBody.thinking, undefined);
    assert.equal(requestBody.output_config, undefined);
    assert.deepEqual(result, { success: true, text: "Cleaned dictation." });
  });
}

for (const maxTokens of [128, 8192]) {
  test(`an explicit ${maxTokens}-token cap is preserved`, async () => {
    let requestBody;
    fetchBehavior = async (_url, init) => {
      requestBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Incomplete" }],
          stop_reason: "max_tokens",
        }),
        { status: 200 }
      );
    };

    const result = await anthropicHandler(EVENT, "short dictation", "claude-sonnet-5-5", null, {
      maxTokens,
      requireCompleteOutput: true,
    });

    assert.equal(requestBody.max_tokens, maxTokens);
    assert.equal(result.success, false);
    assert.equal(result.messageKey, "hooks.audioRecording.errorDescriptions.cleanupTruncated");
  });
}

for (const [model, disableThinking, expected] of [
  ["claude-sonnet-5-5", true, { type: "between_tools" }],
  ["claude-haiku-5-5", true, { type: "disabled" }],
  ["claude-opus-5", true, { type: "disabled" }],
  ["claude-sonnet-5", true, { type: "disabled" }],
  ["claude-sonnet-5-5", false, undefined],
  ["claude-haiku-5-5", undefined, undefined],
  // Sonnet 5.6 rejects the "between_tools" that Sonnet 5.5 takes.
  ["claude-sonnet-5-6", true, undefined],
  // Opus 5.5 and 5.6 reject any way of turning thinking off.
  ["claude-opus-5-6", true, undefined],
  ["claude-opus-5-5", true, undefined],
  // Older models don't think unless asked.
  ["claude-opus-4-8", true, undefined],
  ["claude-haiku-4-5", true, undefined],
]) {
  test(`${model} with disableThinking=${disableThinking}: thinking is ${JSON.stringify(expected) ?? "left out"}`, async () => {
    let requestBody;
    fetchBehavior = async (_url, init) => {
      requestBody = JSON.parse(init.body);
      return Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    };

    const result = await anthropicHandler(EVENT, "short dictation", model, null, {
      disableThinking,
    });

    assert.equal(result.success, true);
    assert.equal(requestBody.max_tokens, 4096);
    assert.deepEqual(requestBody.thinking, expected);
  });
}

test("a Claude model added through the catalog brings its own thinking-off value", async (t) => {
  const store = require("../../src/models/registryData.js");
  const old = store.getRegistrySnapshot();
  const data = structuredClone(old.data);
  data.cloudProviders
    .find((provider) => provider.id === "anthropic")
    .models.push({
      id: "claude-fixture",
      name: "Claude Fixture",
      description: "Fixture",
      thinkingOff: { type: "between_tools" },
    });
  store.replaceRegistryData({ data, manifestVersion: old.manifestVersion + 1 });
  t.after(() =>
    store.replaceRegistryData({ data: old.data, manifestVersion: old.manifestVersion + 2 })
  );
  let requestBody;
  fetchBehavior = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
  };

  const result = await anthropicHandler(EVENT, "short dictation", "claude-fixture", null, {
    disableThinking: true,
  });

  assert.equal(result.success, true);
  assert.deepEqual(requestBody.thinking, { type: "between_tools" });
});

test("a <thinking> block leaked with thinking off is not returned", async () => {
  fetchBehavior = async () =>
    Response.json({
      content: [{ type: "text", text: "<thinking>tidy it up</thinking>Cleaned dictation." }],
      stop_reason: "end_turn",
    });

  const result = await anthropicHandler(EVENT, "short dictation", "claude-opus-5", null, {
    disableThinking: true,
  });

  assert.deepEqual(result, { success: true, text: "Cleaned dictation." });
});

test("a reply that is only a leaked <thinking> block fails as an empty reply", async () => {
  fetchBehavior = async () =>
    Response.json({
      content: [{ type: "text", text: "<thinking>tidy it up</thinking>" }],
      stop_reason: "end_turn",
    });

  const result = await anthropicHandler(EVENT, "short dictation", "claude-opus-5", null, {
    disableThinking: true,
  });

  assert.equal(result.success, false);
  assert.equal(result.messageKey, "hooks.audioRecording.errorDescriptions.cleanupEmptyReply");
});

// The deadline comes from AbortSignal.timeout; swapping it for a controller's
// signal lets a test expire it at once instead of waiting 30 seconds.
function stubDeadline(t) {
  const controller = new AbortController();
  const requestedMs = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    requestedMs.push(ms);
    return controller.signal;
  });
  return {
    requestedMs,
    expire: () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
  };
}

// Electron's net.fetch rejects an aborted request with an AbortError.
function rejectWhenAborted(init) {
  return new Promise((_resolve, reject) => {
    init.signal.addEventListener(
      "abort",
      () => reject(new DOMException("The operation was aborted.", "AbortError")),
      { once: true }
    );
  });
}

// Without a deadline the handler waits forever, so fail fast instead of hanging.
test("a request that never answers times out as PROVIDER_TIMEOUT", { timeout: 5000 }, async (t) => {
  const deadline = stubDeadline(t);
  fetchBehavior = async (_url, init) => {
    setImmediate(deadline.expire);
    return rejectWhenAborted(init);
  };

  const result = await anthropicHandler(EVENT, "hello", "claude-sonnet-5-5", null, {
    inferenceScope: "dictationCleanup",
  });

  assert.equal(result.success, false);
  assert.equal(result.code, "PROVIDER_TIMEOUT");
  assert.equal(result.messageKey, "providerErrors.timeout");
});

for (const [scope, expectedMs] of [
  ["dictationCleanup", 30_000],
  ["noteFormatting", 600_000],
  [undefined, 30_000],
]) {
  test(`the ${scope ?? "default"} scope gets a ${expectedMs / 1000}s deadline`, async (t) => {
    const deadline = stubDeadline(t);
    let sentSignal;
    fetchBehavior = async (_url, init) => {
      sentSignal = init.signal;
      return Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    };

    const result = await anthropicHandler(EVENT, "hello", "claude-sonnet-5-5", null, {
      inferenceScope: scope,
    });

    assert.equal(result.success, true);
    assert.deepEqual(deadline.requestedMs, [expectedMs]);
    assert.ok(sentSignal instanceof AbortSignal, "the request must carry an abort signal");
  });
}

test("an abort before the deadline is not reported as a timeout", async (t) => {
  stubDeadline(t);
  fetchBehavior = async () => {
    throw new DOMException("The operation was aborted.", "AbortError");
  };

  const result = await anthropicHandler(EVENT, "hello", "claude-sonnet-5-5", null, {
    inferenceScope: "dictationCleanup",
  });

  assert.equal(result.success, false);
  assert.notEqual(result.code, "PROVIDER_TIMEOUT");
});

for (const content of [[], [{ type: "thinking", thinking: "Synthetic reasoning" }]]) {
  test(`no text at max_tokens carries the notes retry code: ${JSON.stringify(content)}`, async () => {
    fetchBehavior = async () => Response.json({ content, stop_reason: "max_tokens" });
    const result = await anthropicHandler(EVENT, "Synthetic input", "claude-haiku-5-5", null, {});
    assert.equal(result.success, false);
    assert.equal(result.code, "OUTPUT_LIMIT_BEFORE_ANSWER");
    assert.equal(result.messageKey, "hooks.audioRecording.errorDescriptions.cleanupEmptyReply");
  });
}

test("empty end_turn and complete-output truncation keep their non-retry contracts", async () => {
  fetchBehavior = async () => Response.json({ content: [], stop_reason: "end_turn" });
  const empty = await anthropicHandler(EVENT, "Synthetic input", "claude-haiku-5-5", null, {});
  assert.equal(empty.success, false);
  assert.equal(empty.code, undefined);
  fetchBehavior = async () => Response.json(null);
  const malformed = await anthropicHandler(EVENT, "Synthetic input", "claude-haiku-5-5", null, {});
  assert.equal(malformed.success, false);
  assert.equal(malformed.code, undefined);
  assert.equal(malformed.messageKey, "hooks.audioRecording.errorDescriptions.cleanupEmptyReply");
  fetchBehavior = async () => Response.json({ content: [], stop_reason: "max_tokens" });
  const complete = await anthropicHandler(EVENT, "Synthetic input", "claude-haiku-5-5", null, {
    requireCompleteOutput: true,
  });
  assert.equal(complete.success, false);
  assert.equal(complete.code, undefined);
  assert.equal(complete.messageKey, "hooks.audioRecording.errorDescriptions.cleanupTruncated");
  fetchBehavior = async () =>
    Response.json({
      content: [{ type: "text", text: "partial answer" }],
      stop_reason: "max_tokens",
    });
  const partial = await anthropicHandler(EVENT, "Synthetic input", "claude-haiku-5-5", null, {});
  assert.deepEqual(partial, { success: true, text: "partial answer" });
});

test("the real notes consumer retries an Anthropic IPC empty-limit reply once and saves its answer", async (t) => {
  const bodies = [];
  fetchBehavior = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json(
      bodies.length === 1
        ? {
            content: [{ type: "thinking", thinking: "Synthetic reasoning" }],
            stop_reason: "max_tokens",
          }
        : {
            content: [{ type: "text", text: "# Notes\n- Send the proposal on Friday." }],
            stop_reason: "end_turn",
          }
    );
  };
  const { runAnthropicNoteRetry } = require("./harness/anthropicNoteRetry");
  const result = await runAnthropicNoteRetry(t, (...args) => anthropicHandler(EVENT, ...args));
  assert.equal(bodies.length, 2);
  assert.deepEqual(
    bodies.map((b) => b.max_tokens),
    [4096, 25000]
  );
  assert.equal(bodies[1].system, bodies[0].system);
  assert.deepEqual(bodies[1].messages, bodies[0].messages);
  assert.equal(result.errors.length, 0);
  assert.equal(result.updates.length, 1);
  assert.equal(
    result.updates[0].payload.enhanced_content,
    "# Notes\n- Send the proposal on Friday."
  );
});

test("Anthropic exhausting both budgets stops after its one retry without overwriting notes", async (t) => {
  let requests = 0;
  fetchBehavior = async () => {
    requests++;
    return Response.json({ content: [], stop_reason: "max_tokens" });
  };
  const { runAnthropicNoteRetry } = require("./harness/anthropicNoteRetry");
  const result = await runAnthropicNoteRetry(t, (...args) => anthropicHandler(EVENT, ...args));
  assert.equal(requests, 2);
  assert.deepEqual(result.updates, []);
  assert.equal(result.errors.length, 1);
});

test("requests sent without an id run side by side", { timeout: 5000 }, async () => {
  const replies = [];
  fetchBehavior = () => new Promise((resolve) => replies.push(resolve));
  const send = (text) => anthropicHandler(EVENT, text, "claude-sonnet-5-5", null, {});
  const both = [send("first"), send("second")];
  while (replies.length < 2) await new Promise((resolve) => setImmediate(resolve));
  for (const [index, reply] of replies.entries()) {
    reply(
      Response.json({ content: [{ type: "text", text: `ok ${index}` }], stop_reason: "end_turn" })
    );
  }
  assert.deepEqual(
    (await Promise.all(both)).map((result) => result.success),
    [true, true]
  );
});
