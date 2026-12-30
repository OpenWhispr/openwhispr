const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function setup(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { createChatTurnEngine } = await vite.ssrLoadModule("/components/chat/chatTurnEngine.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  (await vite.ssrLoadModule("/stores/policyStore.ts")).usePolicyStore.setState({
    status: "unmanaged",
    policy: null,
  });
  useSettingsStore.setState({
    chatAgentMode: "self-hosted",
    chatAgentProvider: "lan",
    chatAgentModel: "qwen3-4b",
    chatAgentRemoteUrl: "http://127.0.0.1:11434/v1",
    isSignedIn: false,
  });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  let messages = [];
  const engine = createChatTurnEngine(() => ({ userName: null }), {
    setMessages: (update) => {
      messages = update(messages);
    },
    setAgentState() {},
    setToolStatus() {},
    setActiveToolName() {},
  });
  return { engine, service, vite, messages: () => messages };
}

// Records what a voice call hears, in order.
function speechLog() {
  const events = [];
  const speech = {
    onText: (delta, isUnbacked) => events.push(["text", delta, typeof isUnbacked]),
    onTextWithdrawn: (keptLength) => events.push(["withdrawn", keptLength]),
    onToolCalls: (names) => events.push(["tools", names]),
    onEnd: (outcome) => events.push(["end", outcome]),
  };
  return { events, voice: { replyLanguage: "es", speech } };
}

test("a spoken request's reply is heard as it streams, and its end once", async (t) => {
  const fixture = await setup(t);
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "content", text: "Claro. " };
    yield { type: "tool_calls", calls: [{ id: "c1", name: "web_search", arguments: "{}" }] };
    yield { type: "tool_result", callId: "c1", toolName: "web_search", displayText: "Found" };
    yield { type: "content", text: "Hace sol." };
    yield { type: "done", finishReason: "stop" };
  });
  const { events, voice } = speechLog();
  await fixture.engine.send("¿Qué tiempo hace?", [], { voice });

  assert.deepEqual(events, [
    ["text", "Claro. ", "function"],
    ["tools", ["web_search"]],
    ["text", "Hace sol.", "function"],
    ["end", "complete"],
  ]);
});

test("a spoken request is answered for speech in its language, without snippet edits", async (t) => {
  const fixture = await setup(t);
  const requests = [];
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, config, tools) {
      requests.push({ systemPrompt: config.systemPrompt, tools: Object.keys(tools ?? {}) });
      yield { type: "content", text: "Ok." };
      yield { type: "done", finishReason: "stop" };
    }
  );
  await fixture.engine.send("typed", []);
  const { voice } = speechLog();
  await fixture.engine.send("spoken", [], { voice });
  await fixture.engine.send("spoken, any language", [], {
    voice: { ...voice, replyLanguage: null },
  });

  await fixture.engine.send("Draft a thank-you note", [], { voice });

  const [typed, spoken, auto, draft] = requests;
  assert.match(spoken.systemPrompt, /Never write out an email/);
  assert.doesNotMatch(
    draft.systemPrompt,
    /Never write out an email|will be inserted|CARET DELIVERY/
  );
  assert.doesNotMatch(typed.systemPrompt, /read aloud/);
  assert.match(spoken.systemPrompt, /read aloud.*Reply in Spanish\.$/s);
  assert.match(auto.systemPrompt, /Reply in the language the user spoke\.$/);
  assert.ok(typed.tools.includes("update_snippets"));
  assert.equal(spoken.tools.includes("update_snippets"), false);
  assert.ok(spoken.tools.includes("update_dictionary"), "other vocabulary edits stay");
});

test("a spoken request typed at the caret may still send with a tool, which a take's may not", async (t) => {
  const fixture = await setup(t);
  const prompts = [];
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, config) {
      prompts.push(config.systemPrompt);
      yield { type: "content", text: "Ok." };
      yield { type: "done", finishReason: "stop" };
    }
  );
  await fixture.engine.send("email Sam that I'm late", [], { plainTextResponse: true });
  const { voice } = speechLog();
  await fixture.engine.send("email Sam that I'm late", [], { plainTextResponse: true, voice });

  const [take, call] = prompts;
  assert.match(take, /don't draft or send it with a tool/);
  assert.doesNotMatch(call, /don't draft or send it with a tool/);
  assert.match(call, /when the user asks to send or do something, do it with your tools/);
  assert.match(call, /say first what you did/, "an action it takes is still reported first");
  assert.doesNotMatch(call, /Never write out an email/, "a draft for the field is the text itself");
});

test("an answer the claim check asks again is withdrawn from speech before the new one", async (t) => {
  const fixture = await setup(t);
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "content", text: "I've sent it." };
    yield { type: "unbacked_claim", retry: true };
    yield { type: "content", text: "I haven't sent it yet." };
    yield { type: "done", finishReason: "stop" };
  });
  const { events, voice } = speechLog();
  await fixture.engine.send("send it", [], { voice });

  assert.deepEqual(events, [
    ["text", "I've sent it.", "function"],
    ["withdrawn", 0],
    ["text", "I haven't sent it yet.", "function"],
    ["end", "complete"],
  ]);
  assert.equal(fixture.messages().at(-1).content, "I haven't sent it yet.");
});

test("a stopped spoken request ends as stopped, and a failed one says why", async (t) => {
  const fixture = await setup(t);
  let release;
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (...args) {
    const signal = args[5];
    yield { type: "content", text: "Partial" };
    await new Promise((resolve) => {
      release = resolve;
      signal.addEventListener("abort", resolve, { once: true });
    });
  });
  const stopped = speechLog();
  const send = fixture.engine.send("hello", [], { voice: stopped.voice });
  while (!release) await flush();
  fixture.engine.cancel({ explicit: true });
  await send;
  assert.deepEqual(stopped.events.at(-1), ["end", "stopped"]);
  assert.equal(stopped.events.filter(([kind]) => kind === "end").length, 1);

  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "content", text: "Half an answer" };
    throw new Error("socket hang up");
  });
  const failed = speechLog();
  await fixture.engine.send("hello", [], { voice: failed.voice });
  const [, withdrawn, said, end] = failed.events;
  assert.deepEqual(withdrawn, ["withdrawn", 0]);
  assert.equal(said[0], "text");
  assert.ok(said[1].length > 0, "the failure is spoken");
  assert.deepEqual(end, ["end", "error"]);

  // Joined in place of a stopped reply, it fails or is stopped before any text.
  // eslint-disable-next-line require-yield
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (...args) {
    await new Promise((resolve) => {
      release = resolve;
      args[5].addEventListener("abort", resolve, { once: true });
    });
    throw new Error("socket hang up");
  });
  const sendJoined = async (stop) => {
    release = undefined;
    const joined = speechLog();
    const replaceMessage = { id: "a1", role: "assistant", content: "" };
    const sending = fixture.engine.send("hello", [], { voice: joined.voice, replaceMessage });
    while (!release) await flush();
    if (stop) fixture.engine.cancel({ explicit: true });
    else release();
    await sending;
    return joined.events;
  };
  const joinFailed = await sendJoined(false);
  assert.deepEqual(joinFailed.at(-1), ["end", "error"]);
  assert.equal(joinFailed.at(-2)[0], "text", "a joined request's failure is spoken too");
  assert.deepEqual(await sendJoined(true), [["end", "stopped"]], "a stop says nothing");
});

test("a spoken request the call dropped while its message was saved never starts", async (t) => {
  const fixture = await setup(t);
  const stream = t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "done", finishReason: "stop" };
  });
  const { events, voice } = speechLog();
  // End landed while the request was being saved: the turn is no longer the call's.
  await fixture.engine.send("Create a reminder", [], {
    voice: { ...voice, isCurrent: () => false },
  });

  assert.equal(stream.mock.callCount(), 0);
  assert.deepEqual(events, [["end", "stopped"]]);
});

test("a spoken request leaves out an earlier one the call dropped before its reply started", async (t) => {
  const fixture = await setup(t);
  const stream = t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "content", text: "Soleado." };
    yield { type: "done", finishReason: "stop" };
  });
  const { voice } = speechLog();
  const dropped = { id: "u1", role: "user", content: "Create a reminder", isStreaming: false };
  const request = { id: "u2", role: "user", content: "What's the weather?", isStreaming: false };
  await fixture.engine.send(request.content, [dropped, request], { voice });

  const sent = stream.mock.calls[0].arguments[0].map((message) => message.content);
  assert.equal(
    sent.some((content) => String(content).includes("Create a reminder")),
    false
  );
  assert.ok(sent.at(-1).includes("What's the weather?"));
});

test("a withdrawn answer keeps the reply spoken before its step", async (t) => {
  const fixture = await setup(t);
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "content", text: "Claro. " };
    yield { type: "tool_calls", calls: [{ id: "c1", name: "web_search", arguments: "{}" }] };
    yield { type: "tool_result", callId: "c1", toolName: "web_search", displayText: "Found" };
    yield { type: "content", text: "Ya lo envié." };
    yield { type: "unbacked_claim", retry: true };
    yield { type: "content", text: "Todavía no lo envié." };
    yield { type: "done", finishReason: "stop" };
  });
  const { events, voice } = speechLog();
  await fixture.engine.send("envíalo", [], { voice });

  assert.deepEqual(events, [
    ["text", "Claro. ", "function"],
    ["tools", ["web_search"]],
    ["text", "Ya lo envié.", "function"],
    ["withdrawn", "Claro. ".length],
    ["text", "Todavía no lo envié.", "function"],
    ["end", "complete"],
  ]);
});

test("a briefing a tool renders shows in the reply but is never spoken", async (t) => {
  const fixture = await setup(t);
  const { ToolRegistry } = await fixture.vite.ssrLoadModule("/services/tools/ToolRegistry.ts");
  let reportResult;
  t.mock.method(ToolRegistry.prototype, "toAISDKFormat", (_createContext, onDisplayText) => {
    reportResult = onDisplayText;
    return {};
  });
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "content", text: "Let me pull that up. " };
    yield { type: "tool_calls", calls: [{ id: "c1", name: "web_search", arguments: "{}" }] };
    reportResult("c1", "Prepared", {
      success: true,
      data: {},
      displayText: "Prepared",
      renderedAnswer: { key: "acme", content: "## Acme briefing\n\n| Need | Status |" },
    });
    yield { type: "tool_result", callId: "c1", toolName: "web_search", displayText: "Prepared" };
    yield { type: "content", text: "Here is Acme. " };
    yield { type: "content", text: "It renews in May." };
    yield { type: "done", finishReason: "stop" };
  });
  const { events, voice } = speechLog();
  await fixture.engine.send("Brief me on Acme", [], { voice });

  assert.deepEqual(events, [
    ["text", "Let me pull that up. ", "function"],
    ["tools", ["web_search"]],
    ["text", "Here is Acme. ", "function"],
    ["text", "It renews in May.", "function"],
    ["end", "complete"],
  ]);
  assert.match(fixture.messages().at(-1).content, /It renews in May\.\n\n---\n\n## Acme briefing/);
});

test("a spoken request leaves out one stopped before any reply, unless it talked over it", async (t) => {
  const fixture = await setup(t);
  const sent = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (messages) {
    sent.push(JSON.stringify(messages));
    yield { type: "content", text: "Four." };
    yield { type: "done", finishReason: "stop" };
  });
  const history = [
    { id: "u1", role: "user", content: "Write a long poem about the ocean.", isStreaming: false },
    {
      id: "a1",
      role: "assistant",
      content: "",
      isStreaming: false,
      turn: { startedAt: 1, finishedAt: 2, status: "stopped" },
    },
    { id: "u2", role: "user", content: "What is 2 plus 2?", isStreaming: false },
  ];
  const { voice } = speechLog();
  await fixture.engine.send("What is 2 plus 2?", history, { voice });
  await fixture.engine.send("What is 2 plus 2?", history, {
    voice: { ...voice, interrupts: true },
  });
  await fixture.engine.send("What is 2 plus 2?", history);

  const [spoken, talkedOver, typed] = sent;
  assert.doesNotMatch(spoken, /ocean/, "an ended or stopped request isn't asked again");
  assert.match(spoken, /2 plus 2/);
  assert.match(talkedOver, /ocean/, "words said over a turn may finish its request");
  assert.match(typed, /ocean/, "typed chat keeps it, noted");
});
