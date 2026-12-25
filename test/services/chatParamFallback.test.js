const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// The assistant and note chat send their turns through the AI SDK, which must
// recover from a rejected param as dictation cleanup does.

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

const UNSUPPORTED = (param, other) =>
  `Unsupported parameter: '${param}' is not supported with this model.` +
  (other ? ` Use '${other}' instead.` : "");

const MESSAGES = {
  max_tokens: UNSUPPORTED("max_tokens", "max_completion_tokens"),
  max_completion_tokens: UNSUPPORTED("max_completion_tokens", "max_tokens"),
  temperature: UNSUPPORTED("temperature"),
  reasoning_effort: UNSUPPORTED("reasoning_effort"),
};

const sse = (delta, finishReason = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

/** Asks for the tool until its result is in the conversation, then answers. */
function answerStep(res, body) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (body.messages.at(-1).role === "tool") {
    res.write(sse({ content: "do" }));
    res.write(sse({ content: "ne" }));
    res.write(sse({}, "stop"));
  } else {
    const call = { index: 0, id: "call_1", type: "function" };
    res.write(
      sse(
        { tool_calls: [{ ...call, function: { name: "observe", arguments: "{}" } }] },
        "tool_calls"
      )
    );
  }
  res.end("data: [DONE]\n\n");
}

const rejecting =
  (rejected, status = 400) =>
  (res, body) => {
    const param = rejected.find((name) => name in body);
    if (!param) return answerStep(res, body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: MESSAGES[param] } }));
  };

/** An OpenAI-compatible gateway on a port of its own, so no test sees another's remembered rejections. */
async function startGateway(t, respond) {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    bodies.push(body);
    respond(res, body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { bodies, base: `http://127.0.0.1:${server.address().port}/v1` };
}

async function loadChat(t) {
  installBrowserGlobals(t, {
    window: { electronAPI: { getOpenrouterKey: async () => "test-key" } },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-chat-param-fallback-" });
  const { default: service } = await vite.ssrLoadModule("/services/ReasoningService.ts");
  t.after(() => service.destroy());
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  const { jsonSchema } = await vite.ssrLoadModule("ai");

  return function startTurn({ provider, model, base, config }) {
    const turn = { ran: 0, text: "", finishReason: undefined };
    const tools = {
      observe: {
        inputSchema: jsonSchema({ type: "object" }),
        execute: async () => {
          turn.ran += 1;
          return "ready";
        },
      },
    };
    const endpoint =
      provider === "lan" ? { lanUrl: base } : { baseUrl: base, customApiKey: "test-key" };
    const stream = service.processTextStreamingAI(
      [{ role: "user", content: "Check status" }],
      model,
      provider,
      { systemPrompt: "Answer", ...endpoint, ...config },
      tools
    );
    turn.finished = (async () => {
      for await (const chunk of stream) {
        if (chunk.type === "content") turn.text += chunk.text;
        if (chunk.type === "done") turn.finishReason = chunk.finishReason;
      }
      return turn;
    })();
    turn.finished.catch(() => {});
    turn.cancel = () => service.cancelAllRequests();
    return turn;
  };
}

const omit = (body, ...params) =>
  Object.fromEntries(Object.entries(body).filter(([key]) => !params.includes(key)));

for (const [name, { provider, model, config, rejected, status, expected }] of Object.entries({
  "Custom: max_tokens": {
    provider: "custom",
    model: "gpt-4o",
    rejected: ["max_tokens"],
    expected: { max_completion_tokens: 4096, temperature: 0.3 },
  },
  "Custom: max_completion_tokens": {
    provider: "custom",
    model: "gpt-5.5",
    rejected: ["max_completion_tokens"],
    status: 422,
    expected: { max_tokens: 4096 },
  },
  "Custom: temperature": {
    provider: "custom",
    model: "gpt-4o",
    rejected: ["temperature"],
    expected: { max_tokens: 4096 },
  },
  "Custom: reasoning_effort": {
    provider: "custom",
    model: "gpt-5.5",
    config: { disableThinking: false, reasoningEffort: "low" },
    rejected: ["reasoning_effort"],
    expected: { max_completion_tokens: 4096 },
  },
  "self-hosted: max_tokens": {
    provider: "lan",
    model: "relay-model",
    rejected: ["max_tokens"],
    expected: { max_completion_tokens: 4096, temperature: 0.3 },
  },
  "self-hosted: max_completion_tokens": {
    provider: "lan",
    model: "gpt-5.5",
    rejected: ["max_completion_tokens"],
    status: 422,
    expected: { max_tokens: 4096 },
  },
  "self-hosted: temperature": {
    provider: "lan",
    model: "relay-model",
    rejected: ["temperature"],
    status: 422,
    expected: { max_tokens: 4096 },
  },
})) {
  test(`${name} rejected by the server is retried once and left out of the next step`, async (t) => {
    const startTurn = await loadChat(t);
    const gateway = await startGateway(t, rejecting(rejected, status));
    const turn = await startTurn({ provider, model, base: gateway.base, config }).finished;

    assert.equal(turn.text, "done");
    assert.equal(turn.finishReason, "stop");
    assert.equal(turn.ran, 1, "the tool runs once");

    const [first, retried, nextStep, ...rest] = gateway.bodies;
    assert.deepEqual(rest, []);
    for (const param of rejected) assert.ok(param in first, `${param} was sent`);
    // The retry holds the expected params, and everything else is as first sent.
    const shaped = ["max_tokens", "max_completion_tokens", "temperature", "reasoning_effort"];
    assert.deepEqual(retried, { ...omit(first, ...shaped), ...expected });
    assert.deepEqual(omit(nextStep, "messages"), omit(retried, "messages"));
    assert.equal(nextStep.messages.at(-1).role, "tool");
  });
}

test("a server that rejects one param at a time still answers", async (t) => {
  const startTurn = await loadChat(t);
  const gateway = await startGateway(t, rejecting(["max_tokens", "temperature"]));
  const turn = await startTurn({ provider: "custom", model: "gpt-4o", base: gateway.base })
    .finished;

  assert.equal(turn.text, "done");
  assert.equal(gateway.bodies.length, 4);
});

test("OpenRouter recovers, and every step starts from the user's own reasoning choice", async (t) => {
  const startTurn = await loadChat(t);
  const gateway = await startGateway(t, rejecting(["temperature"]));
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = (url, init) =>
    realFetch(String(url).replace(OPENROUTER_BASE, gateway.base), init);

  const turn = await startTurn({
    provider: "openrouter",
    model: "z-ai/glm-5.3",
    config: { disableThinking: false, reasoningEffort: "high" },
  }).finished;

  assert.equal(turn.text, "done");
  assert.equal(turn.ran, 1);
  // Its rejections are never remembered: the next step may reach another upstream.
  const firstTries = gateway.bodies.filter((body) => body.reasoning);
  assert.equal(firstTries.length, 2);
  for (const body of firstTries) {
    assert.deepEqual(body.reasoning, { effort: "high" });
    assert.equal(body.temperature, 0.3);
  }
});

test("a server that takes every param gets one unchanged request per step", async (t) => {
  const startTurn = await loadChat(t);
  for (const provider of ["custom", "lan"]) {
    const gateway = await startGateway(t, answerStep);
    const turn = await startTurn({ provider, model: "gpt-4o", base: gateway.base }).finished;

    assert.equal(turn.text, "done");
    assert.equal(gateway.bodies.length, 2);
    for (const body of gateway.bodies) {
      assert.equal(body.max_tokens, 4096);
      assert.equal(body.temperature, 0.3);
    }
  }
});

test("an error naming no param fails the turn after one request", async (t) => {
  const startTurn = await loadChat(t);
  const gateway = await startGateway(t, (res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "tools are not enabled" } }));
  });
  const turn = startTurn({ provider: "custom", model: "gpt-4o", base: gateway.base });

  await assert.rejects(turn.finished);
  assert.equal(gateway.bodies.length, 1);
});

test("a reply that has started is never requested again", async (t) => {
  const startTurn = await loadChat(t);
  const gateway = await startGateway(t, (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ content: "par" }));
    res.end(`data: ${JSON.stringify({ error: { message: MESSAGES.max_tokens } })}\n\n`);
  });
  const turn = startTurn({ provider: "custom", model: "gpt-4o", base: gateway.base });

  await assert.rejects(turn.finished);
  assert.equal(turn.text, "par");
  assert.equal(gateway.bodies.length, 1);
});

test("a turn stopped while the rejection arrives sends no retry", async (t) => {
  const startTurn = await loadChat(t);
  let arrived;
  const rejection = new Promise((resolve) => (arrived = resolve));
  const gateway = await startGateway(t, (res) => {
    res.writeHead(400, { "content-type": "application/json" });
    // The rest of the error body never comes.
    res.write(`{"error":{"message":"${MESSAGES.max_tokens}`);
    arrived();
  });
  const turn = startTurn({ provider: "custom", model: "gpt-4o", base: gateway.base });
  await rejection;
  await new Promise((resolve) => setTimeout(resolve, 50));
  turn.cancel();

  assert.equal((await turn.finished).finishReason, "abort");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(gateway.bodies.length, 1);
});
