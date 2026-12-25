const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/services/ai/chatRequestBody.ts");

// Each spec is [status, body]; a fresh Response is minted per call because a
// consumed body can't be re-read. The last spec repeats for later calls.
function jsonResponse(status, body) {
  return [status, body];
}

function fetcher(...specs) {
  const calls = [];
  const doFetch = () => {
    calls.push(1);
    const [status, body] = specs[Math.min(calls.length - 1, specs.length - 1)];
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  doFetch.count = () => calls.length;
  return doFetch;
}

// Rejections are remembered per endpoint for the module's lifetime, so each
// test talks to its own endpoint.
let endpoints = 0;
const nextEndpoint = () => `https://host-${++endpoints}.example/v1/chat/completions`;

test("2xx passes through with a single attempt", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(jsonResponse(200, { ok: true }));
  const body = { reasoning: { effort: "none" } };

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () =>
    assert.fail("no fallback")
  );
  assert.equal(res.status, 200);
  assert.equal(doFetch.count(), 1);
  assert.ok(body.reasoning, "body untouched on success");
});

test("400 with a reasoning object strips it blind and retries (old Ollama proxies)", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(jsonResponse(400, { error: "bad request" }), jsonResponse(200, {}));
  const body = { reasoning: { effort: "none" }, max_tokens: 10 };
  const logged = [];

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, (d) => logged.push(d));
  assert.equal(res.status, 200);
  assert.equal(doFetch.count(), 2);
  assert.ok(!("reasoning" in body));
  assert.deepEqual(logged, [{ status: 400, stripped: ["reasoning"] }]);
});

test("400 naming a shaped param strips exactly that param and retries (#1611 class)", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(
    jsonResponse(400, { error: "Harmony does not support reasoning_effort='none'" }),
    jsonResponse(200, {})
  );
  const body = { reasoning_effort: "none", chat_template_kwargs: {}, max_tokens: 10 };
  const logged = [];

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, (d) => logged.push(d));
  assert.equal(res.status, 200);
  assert.ok(!("reasoning_effort" in body));
  assert.ok("chat_template_kwargs" in body, "unnamed params stay");
  assert.ok("max_tokens" in body, "token cap is never stripped");
  assert.deepEqual(logged, [{ status: 400, stripped: ["reasoning_effort"] }]);
});

test("422 naming temperature strips it (#1417 class)", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(
    jsonResponse(422, { error: "`temperature` is deprecated for this model" }),
    jsonResponse(200, {})
  );
  const body = { temperature: 0.3, max_tokens: 10 };

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => {});
  assert.equal(res.status, 200);
  assert.ok(!("temperature" in body));
});

test("400 naming nothing strippable returns the failure without retrying", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(jsonResponse(400, { error: "model not found" }));
  const body = { max_tokens: 10 };

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () =>
    assert.fail("no fallback")
  );
  assert.equal(res.status, 400);
  assert.equal(doFetch.count(), 1);
});

test("the ladder ends when an error names nothing left to change", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(jsonResponse(400, { error: "reasoning_effort and thinking rejected" }));
  const body = { reasoning: {}, reasoning_effort: "low", thinking: { type: "disabled" } };

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => {});
  assert.equal(res.status, 400);
  assert.equal(doFetch.count(), 3);
});

test("non-4xx server errors never trigger stripping", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(jsonResponse(500, { error: "reasoning_effort exploded" }));
  const body = { reasoning_effort: "low" };

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () =>
    assert.fail("no fallback")
  );
  assert.equal(res.status, 500);
  assert.equal(doFetch.count(), 1);
  assert.ok("reasoning_effort" in body);
});

const REASONING_REJECTED = { error: { message: "Unsupported parameter: 'reasoning.effort'" } };

test("a value the retry proved rejected is left out of later requests", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  const rejecting = fetcher(jsonResponse(400, REASONING_REJECTED), jsonResponse(200, {}));
  await fetchWithParamFallback(
    endpoint,
    rejecting,
    { model: "m", reasoning: { effort: "none" } },
    () => {}
  );

  const doFetch = fetcher(jsonResponse(200, {}));
  const body = { model: "m", reasoning: { effort: "none" }, max_tokens: 10 };
  const logged = [];
  const res = await fetchWithParamFallback(endpoint, doFetch, body, (d) => logged.push(d));
  assert.equal(res.status, 200);
  assert.equal(doFetch.count(), 1);
  assert.ok(!("reasoning" in body));
  assert.ok("max_tokens" in body);
  assert.deepEqual(logged, [{ stripped: ["reasoning"], remembered: true }]);
});

test("another value, model or endpoint is still sent after a rejection", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, REASONING_REJECTED), jsonResponse(200, {})),
    { model: "m", reasoning: { effort: "none" } },
    () => {}
  );

  for (const [target, body] of [
    [endpoint, { model: "m", reasoning: { effort: "low" } }],
    [endpoint, { model: "other", reasoning: { effort: "none" } }],
    [nextEndpoint(), { model: "m", reasoning: { effort: "none" } }],
  ]) {
    await fetchWithParamFallback(target, fetcher(jsonResponse(200, {})), body, () => {});
    assert.ok("reasoning" in body, JSON.stringify(body));
  }
});

test("a named param is remembered once the retry without it succeeds", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  await fetchWithParamFallback(
    endpoint,
    fetcher(
      jsonResponse(400, { error: "Unrecognized request argument: chat_template_kwargs" }),
      jsonResponse(200, {})
    ),
    { model: "m", reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } },
    () => {}
  );

  const body = {
    model: "m",
    reasoning_effort: "none",
    chat_template_kwargs: { enable_thinking: false },
  };
  const doFetch = fetcher(jsonResponse(200, {}));
  const logged = [];
  await fetchWithParamFallback(endpoint, doFetch, body, (d) => logged.push(d));
  assert.equal(doFetch.count(), 1);
  assert.deepEqual(logged, [{ stripped: ["chat_template_kwargs"], remembered: true }]);
  assert.ok(!("chat_template_kwargs" in body));
  assert.equal(body.reasoning_effort, "none", "only the rejected param is left out");
});

test("a rejection that doesn't name reasoning is not remembered", async () => {
  // It may have come from one of several backends behind the same endpoint.
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, { error: "bad request" }), jsonResponse(200, {})),
    { model: "m", reasoning: { effort: "none" } },
    () => {}
  );

  const body = { model: "m", reasoning: { effort: "none" } };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), body, () => {});
  assert.ok("reasoning" in body);
});

test("an error naming Reasoning in any case is remembered", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  await fetchWithParamFallback(
    endpoint,
    fetcher(
      jsonResponse(400, { error: "Reasoning is not supported for this model" }),
      jsonResponse(200, {})
    ),
    { model: "m", reasoning: { effort: "none" } },
    () => {}
  );

  const body = { model: "m", reasoning: { effort: "none" } };
  const doFetch = fetcher(jsonResponse(200, {}));
  await fetchWithParamFallback(endpoint, doFetch, body, () => {});
  assert.ok(!("reasoning" in body));
  assert.equal(doFetch.count(), 1);
});

test("OpenRouter rejections are never remembered: each request may reach another upstream", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = "https://openrouter.ai/api/v1/chat/completions";
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, REASONING_REJECTED), jsonResponse(200, {})),
    { model: "m", reasoning: { effort: "high" } },
    () => {}
  );

  const body = { model: "m", reasoning: { effort: "high" } };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), body, () => {});
  assert.deepEqual(body.reasoning, { effort: "high" });
});

test("a remembered rejection expires after ten minutes", async (t) => {
  const { fetchWithParamFallback } = await load();
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const endpoint = nextEndpoint();
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, REASONING_REJECTED), jsonResponse(200, {})),
    { model: "m", reasoning: { effort: "none" } },
    () => {}
  );

  t.mock.timers.tick(10 * 60 * 1000 - 1);
  const stillRemembered = { model: "m", reasoning: { effort: "none" } };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), stillRemembered, () => {});
  assert.ok(!("reasoning" in stillRemembered));

  t.mock.timers.tick(1);
  const expired = { model: "m", reasoning: { effort: "none" } };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), expired, () => {});
  assert.ok("reasoning" in expired);
});

test("nothing is remembered when the retry fails too", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, REASONING_REJECTED)),
    { model: "m", reasoning: { effort: "none" } },
    () => {}
  );

  const body = { model: "m", reasoning: { effort: "none" } };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), body, () => {});
  assert.ok("reasoning" in body);
});

const MAX_TOKENS_REJECTED = {
  error: {
    message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
  },
};

test("400 rejecting max_tokens swaps to max_completion_tokens and remembers per (endpoint, model)", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  const body = { model: "proxy-gpt5", max_tokens: 4096 };
  const logged = [];
  const doFetch = fetcher(jsonResponse(400, MAX_TOKENS_REJECTED), jsonResponse(200, {}));

  const res = await fetchWithParamFallback(endpoint, doFetch, body, (d) => logged.push(d));
  assert.equal(res.status, 200);
  assert.equal(doFetch.count(), 2);
  assert.equal(body.max_completion_tokens, 4096);
  assert.ok(!("max_tokens" in body));
  assert.deepEqual(logged, [{ status: 400, stripped: [], swapped: "max_tokens" }]);

  // Subsequent request for the same (endpoint, model) swaps up front even with a different cap.
  const nextBody = { model: "proxy-gpt5", max_tokens: 8192 };
  const nextFetch = fetcher(jsonResponse(200, {}));
  const nextLogged = [];
  const nextRes = await fetchWithParamFallback(endpoint, nextFetch, nextBody, (d) =>
    nextLogged.push(d)
  );
  assert.equal(nextRes.status, 200);
  assert.equal(nextFetch.count(), 1);
  assert.equal(nextBody.max_completion_tokens, 8192);
  assert.ok(!("max_tokens" in nextBody));
  assert.deepEqual(nextLogged, [{ stripped: [], swapped: "max_tokens", remembered: true }]);

  // Another model or endpoint still starts with its original param.
  for (const [target, otherBody] of [
    [endpoint, { model: "other-model", max_tokens: 4096 }],
    [nextEndpoint(), { model: "proxy-gpt5", max_tokens: 4096 }],
  ]) {
    await fetchWithParamFallback(target, fetcher(jsonResponse(200, {})), otherBody, () => {});
    assert.equal(otherBody.max_tokens, 4096);
    assert.ok(!("max_completion_tokens" in otherBody));
  }
});

test("422 rejecting max_completion_tokens swaps back to max_tokens and remembers it", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  const body = { model: "legacy-local", max_completion_tokens: 2048 };
  const doFetch = fetcher(
    jsonResponse(422, { error: "Extra inputs are not permitted: max_completion_tokens" }),
    jsonResponse(200, {})
  );

  const res = await fetchWithParamFallback(endpoint, doFetch, body, () => {});
  assert.equal(res.status, 200);
  assert.equal(doFetch.count(), 2);
  assert.equal(body.max_tokens, 2048);
  assert.ok(!("max_completion_tokens" in body));

  const nextBody = { model: "legacy-local", max_completion_tokens: 1024 };
  const nextFetch = fetcher(jsonResponse(200, {}));
  await fetchWithParamFallback(endpoint, nextFetch, nextBody, () => {});
  assert.equal(nextFetch.count(), 1);
  assert.equal(nextBody.max_tokens, 1024);
  assert.ok(!("max_completion_tokens" in nextBody));
});

test("sequential 400s for max_tokens then temperature recover and remember both", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  const body = { model: "relay-gpt5", max_tokens: 4096, temperature: 0 };
  const doFetch = fetcher(
    jsonResponse(400, MAX_TOKENS_REJECTED),
    jsonResponse(400, {
      error: { message: "Unsupported value: 'temperature' does not support 0 with this model." },
    }),
    jsonResponse(200, {})
  );

  const res = await fetchWithParamFallback(endpoint, doFetch, body, () => {});
  assert.equal(res.status, 200);
  assert.equal(doFetch.count(), 3);
  assert.equal(body.max_completion_tokens, 4096);
  assert.ok(!("max_tokens" in body));
  assert.ok(!("temperature" in body));

  const nextBody = { model: "relay-gpt5", max_tokens: 4096, temperature: 0 };
  const nextFetch = fetcher(jsonResponse(200, {}));
  const logged = [];
  await fetchWithParamFallback(endpoint, nextFetch, nextBody, (d) => logged.push(d));
  assert.equal(nextFetch.count(), 1);
  assert.equal(nextBody.max_completion_tokens, 4096);
  assert.ok(!("max_tokens" in nextBody));
  assert.ok(!("temperature" in nextBody));
  assert.deepEqual(logged, [
    {
      stripped: ["temperature"],
      swapped: "max_tokens",
      remembered: true,
    },
  ]);
});

test("value-range error mentioning max_tokens does not swap to max_completion_tokens", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(
    jsonResponse(400, { error: "max_tokens is too large: 32000 (maximum is 4096)" })
  );
  const body = { model: "m", max_tokens: 32000 };

  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () =>
    assert.fail("no fallback")
  );
  assert.equal(res.status, 400);
  assert.equal(doFetch.count(), 1);
  assert.equal(body.max_tokens, 32000);
});

test("token-param swap never ping-pongs and does not remember failed swaps", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  const doFetch = fetcher(
    jsonResponse(400, MAX_TOKENS_REJECTED),
    jsonResponse(400, { error: "Unsupported parameter: max_completion_tokens. Use max_tokens." })
  );
  const body = { model: "broken", max_tokens: 100 };

  const res = await fetchWithParamFallback(endpoint, doFetch, body, () => {});
  assert.equal(res.status, 400);
  assert.equal(doFetch.count(), 2);

  const nextBody = { model: "broken", max_tokens: 100 };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), nextBody, () => {});
  assert.equal(nextBody.max_tokens, 100);
});

test("remembered token-param swap expires after ten minutes and is skipped on OpenRouter", async (t) => {
  const { fetchWithParamFallback } = await load();
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  const endpoint = nextEndpoint();
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, MAX_TOKENS_REJECTED), jsonResponse(200, {})),
    { model: "m", max_tokens: 100 },
    () => {}
  );

  t.mock.timers.tick(10 * 60 * 1000 - 1);
  const stillRemembered = { model: "m", max_tokens: 100 };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), stillRemembered, () => {});
  assert.equal(stillRemembered.max_completion_tokens, 100);

  t.mock.timers.tick(1);
  const expired = { model: "m", max_tokens: 100 };
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), expired, () => {});
  assert.equal(expired.max_tokens, 100);

  const openrouter = "https://openrouter.ai/api/v1/chat/completions";
  await fetchWithParamFallback(
    openrouter,
    fetcher(jsonResponse(400, MAX_TOKENS_REJECTED), jsonResponse(200, {})),
    { model: "m", max_tokens: 100 },
    () => {}
  );
  const orNext = { model: "m", max_tokens: 100 };
  await fetchWithParamFallback(openrouter, fetcher(jsonResponse(200, {})), orNext, () => {});
  assert.equal(orNext.max_tokens, 100);
});

// FastAPI servers (vLLM) report Pydantic errors as multi-line text, so in the raw
// JSON body the param name follows an escaped newline: "...\\nmax_tokens\\n  Extra...".
test("a param named right after an escaped newline is still stripped or swapped", async () => {
  const { fetchWithParamFallback } = await load();
  const pydantic = (param) =>
    jsonResponse(400, {
      error: { message: `1 validation error\n${param}\nExtra inputs are not permitted` },
    });
  for (const param of ["reasoning_effort", "chat_template_kwargs", "temperature"]) {
    const doFetch = fetcher(pydantic(param), jsonResponse(200, {}));
    const body = { model: "m", max_tokens: 100, [param]: 1 };
    const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => {});
    assert.equal(res.status, 200, param);
    assert.deepEqual(body, { model: "m", max_tokens: 100 });
  }

  const swapped = { model: "m", max_tokens: 100 };
  const doFetch = fetcher(pydantic("max_tokens"), jsonResponse(200, {}));
  await fetchWithParamFallback(nextEndpoint(), doFetch, swapped, () => {});
  assert.deepEqual(swapped, { model: "m", max_completion_tokens: 100 });
});

test("a range error naming both token params is returned without a swap", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(
    jsonResponse(400, { error: "max_tokens or max_completion_tokens is too large: 32000" })
  );
  const body = { model: "m", max_tokens: 32000 };
  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () =>
    assert.fail("no fallback")
  );
  assert.equal(res.status, 400);
  assert.equal(doFetch.count(), 1);
  assert.equal(body.max_tokens, 32000);
});

test("a server that only asks for the other token param gets it", async () => {
  const { fetchWithParamFallback } = await load();
  const doFetch = fetcher(
    jsonResponse(422, { detail: "max_completion_tokens: Field required" }),
    jsonResponse(200, {})
  );
  const body = { model: "m", max_tokens: 100 };
  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => {});
  assert.equal(res.status, 200);
  assert.deepEqual(body, { model: "m", max_completion_tokens: 100 });
});

test("a reasoning_effort rejection never marks the reasoning object as rejected", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  const rejected = { error: "Unsupported parameter: 'reasoning_effort'" };
  const request = () => ({ model: "m", reasoning: { effort: "low" }, reasoning_effort: "low" });

  const doFetch = fetcher(
    jsonResponse(400, rejected),
    jsonResponse(400, rejected),
    jsonResponse(200, {})
  );
  await fetchWithParamFallback(endpoint, doFetch, request(), () => {});
  assert.equal(doFetch.count(), 3);

  const next = request();
  await fetchWithParamFallback(endpoint, fetcher(jsonResponse(200, {})), next, () => {});
  assert.deepEqual(next, { model: "m", reasoning: { effort: "low" } });
});

test("a server that changes its mind about the token param is followed, not fought", async () => {
  const { fetchWithParamFallback } = await load();
  const endpoint = nextEndpoint();
  const request = () => ({ model: "m", max_tokens: 100 });
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, MAX_TOKENS_REJECTED), jsonResponse(200, {})),
    request(),
    () => {}
  );

  // The remembered swap is applied up front, then swapped back when refused.
  const refused = { error: "Unsupported parameter: 'max_completion_tokens'" };
  const back = request();
  await fetchWithParamFallback(
    endpoint,
    fetcher(jsonResponse(400, refused), jsonResponse(200, {})),
    back,
    () => {}
  );
  assert.equal(back.max_tokens, 100);

  const next = request();
  const nextFetch = fetcher(jsonResponse(200, {}));
  await fetchWithParamFallback(endpoint, nextFetch, next, () => {});
  assert.equal(next.max_tokens, 100);
});

// A server that denies unknown fields one at a time, listing what it accepts
// (the wording of Rust's serde).
const strictServer = (accepted, body) => {
  const calls = [];
  const doFetch = async () => {
    calls.push(Object.keys(body));
    const unknown = Object.keys(body).find((param) => !accepted.includes(param));
    if (!unknown) return new Response("{}");
    const error = `unknown field \`${unknown}\`, expected one of ${accepted.map((p) => `\`${p}\``).join(", ")}`;
    return new Response(JSON.stringify({ error }), { status: 422 });
  };
  doFetch.count = () => calls.length;
  return doFetch;
};

test("a strict server that lists max_tokens as accepted keeps it", async () => {
  const { fetchWithParamFallback } = await load();
  const body = {
    model: "m",
    max_tokens: 100,
    temperature: 0,
    reasoning: { effort: "none" },
    chat_template_kwargs: { enable_thinking: false },
  };
  const doFetch = strictServer(["model", "max_tokens", "temperature"], body);
  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => {});
  assert.equal(res.status, 200);
  assert.equal(body.max_tokens, 100);
});

test("a gateway to GPT-5 that rejects one param at a time recovers from the default cleanup body", async () => {
  const { fetchWithParamFallback } = await load();
  const body = {
    model: "alias",
    max_tokens: 100,
    temperature: 0,
    reasoning: { effort: "none" },
    chat_template_kwargs: { enable_thinking: false },
  };
  const doFetch = fetcher(
    jsonResponse(400, { error: "Unknown parameter: 'reasoning'" }),
    jsonResponse(400, { error: "Unknown parameter: 'chat_template_kwargs'" }),
    jsonResponse(400, MAX_TOKENS_REJECTED),
    jsonResponse(400, { error: "Unsupported value: 'temperature' does not support 0" }),
    jsonResponse(200, {})
  );
  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => {});
  assert.equal(res.status, 200);
  assert.deepEqual(body, { model: "alias", max_completion_tokens: 100 });
});

test("named retries stop at three", async () => {
  const { fetchWithParamFallback } = await load();
  const body = {
    model: "m",
    reasoning_effort: "low",
    chat_template_kwargs: {},
    thinking: {},
    temperature: 0,
  };
  const doFetch = strictServer(["model"], body);
  const res = await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => {});
  assert.equal(res.status, 422);
  assert.equal(doFetch.count(), 4);
});

test("an output-limit error is returned as it is, not retried under the other name", async () => {
  const { fetchWithParamFallback } = await load();
  for (const error of [
    "Could not finish the message because max_tokens or model output limit was reached.",
    "Range of max_tokens should be [1, 2048]",
  ]) {
    const doFetch = fetcher(jsonResponse(400, { error }));
    const body = { model: "m", max_completion_tokens: 100 };
    await fetchWithParamFallback(nextEndpoint(), doFetch, body, () => assert.fail("no fallback"));
    assert.equal(doFetch.count(), 1);
  }
});
