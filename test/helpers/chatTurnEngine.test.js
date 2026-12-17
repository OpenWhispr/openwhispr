const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function setup(t, { electronAPI, initialStorage, options } = {}) {
  installBrowserGlobals(t, { initialStorage, window: { electronAPI: electronAPI ?? {} } });
  const vite = await createRendererServer(t);
  const { createChatTurnEngine } = await vite.ssrLoadModule("/components/chat/chatTurnEngine.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    chatAgentMode: "self-hosted",
    chatAgentProvider: "lan",
    chatAgentModel: "qwen3-4b",
    chatAgentRemoteUrl: "http://127.0.0.1:11434/v1",
  });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  let messages = [];
  let state = "idle";
  let ownerCurrent = true;
  const writes = [];
  const engine = createChatTurnEngine(
    () => ({
      userName: null,
      isOwnerCurrent: () => ownerCurrent,
      onStreamComplete: (_id, content) => writes.push(content),
      ...options,
    }),
    {
      setMessages: (update) => {
        messages = update(messages);
      },
      setAgentState: (value) => {
        state = value;
      },
      setToolStatus() {},
      setActiveToolName() {},
    }
  );
  return {
    engine,
    service,
    vite,
    writes,
    messages: () => messages,
    state: () => state,
    invalidate: () => {
      ownerCurrent = false;
    },
  };
}

for (const stage of ["folder", "note"]) {
  test(`Stop during a private ${stage} write records only what committed`, async (t) => {
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const writes = [];
    async function commit(kind) {
      if (stage === kind) {
        entered.resolve();
        await released.promise;
      }
      writes.push(kind);
    }
    const { engine, service, vite } = await setup(t, {
      electronAPI: {
        getPrivateSpaceId: async () => 1,
        getSpaces: async () => [{ id: 1, kind: "private" }],
        getFolders: async () => [],
        createFolder: async () => {
          await commit("folder");
          return { success: true, folder: { id: 7 } };
        },
        saveNote: async () => {
          await commit("note");
          return { success: true, note: { title: "Plan", space_id: 1, id: 5 } };
        },
      },
      options: { allowInteractions: true },
    });
    const { wroteNoteOrFolder } = await vite.ssrLoadModule("/components/chat/noteWrites.ts");
    t.mock.method(service, "processTextStreamingAI", async function* (_m, _n, _p, _c, tools) {
      const args = { title: "Plan", folder: "Project", content: "Draft" };
      yield {
        type: "tool_calls",
        calls: [{ id: "c", name: "create_note", arguments: JSON.stringify(args) }],
      };
      await tools.create_note.execute(args, { toolCallId: "c", messages: [] });
    });
    let recorded;
    const sending = engine.send("Create a note", [], {
      persistAssistantMessage: (_id, _content, calls) => {
        recorded = calls;
      },
    });
    await entered.promise;
    engine.cancel({ explicit: true });
    await sending;
    released.resolve();
    await flush();
    assert.deepEqual(writes, stage === "folder" ? ["folder"] : ["folder", "note"]);
    const [call] = recorded;
    assert.equal(wroteNoteOrFolder(call), true);
    if (stage === "folder") {
      assert.equal(call.failed, true);
      assert.deepEqual(call.metadata, { createdFolder: "Project" });
      const { toolTrace } = await vite.ssrLoadModule("/components/chat/historyMessages.ts");
      assert.match(toolTrace(recorded), /not saved, folder created/);
    } else {
      assert.equal(call.metadata.id, 5);
      assert.equal(call.status, "completed");
    }
  });
}

for (const explicit of [true, false]) {
  test(`${explicit ? "explicit" : "implicit"} cancellation preserves its partial persistence contract`, async (t) => {
    const fixture = await setup(t);
    t.mock.method(
      fixture.service,
      "processTextStreamingAI",
      async function* (_messages, _model, _provider, _config, _tools, signal) {
        yield { type: "content", text: "Partial answer" };
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      }
    );
    const send = fixture.engine.send("hello", []);
    for (let count = 0; count < 20 && fixture.state() !== "streaming"; count++) await flush();
    await flush();
    fixture.engine.cancel({ explicit });
    await send;
    assert.deepEqual(fixture.writes, explicit ? [] : ["Partial answer"]);
    assert.equal(fixture.state(), "idle");
  });
}

test("leaving after Stop doesn't save the answer the user discarded", async (t) => {
  const fixture = await setup(t);
  let releaseTool;
  const toolReturned = new Promise((resolve) => (releaseTool = resolve));
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    yield { type: "content", text: "Partial answer" };
    // A running tool holds the stream open past the abort.
    await toolReturned;
  });
  const send = fixture.engine.send("hello", []);
  for (let count = 0; count < 20 && fixture.state() !== "streaming"; count++) await flush();
  await flush();
  fixture.engine.cancel({ explicit: true });
  fixture.engine.cancel({ explicit: false });
  releaseTool();
  await send;
  assert.deepEqual(fixture.writes, []);
});

test("a replaced owner prevents a late response from persisting or reaching the sink", async (t) => {
  const fixture = await setup(t);
  let release;
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    await new Promise((resolve) => {
      release = resolve;
    });
    yield { type: "content", text: "Old owner answer" };
  });
  const send = fixture.engine.send("hello", []);
  while (!release) await flush();
  fixture.invalidate();
  release();
  await send;
  assert.deepEqual(fixture.writes, []);
  assert.equal(
    fixture.messages().some((message) => message.content.includes("Old owner")),
    false
  );
});

test("a superseded send cannot set its replacement idle", async (t) => {
  const fixture = await setup(t);
  const releases = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    await new Promise((resolve) => releases.push(resolve));
    yield { type: "content", text: "Answer" };
  });
  const first = fixture.engine.send("one", []);
  while (releases.length < 1) await flush();
  fixture.engine.cancel({ explicit: true });
  const second = fixture.engine.send("two", []);
  while (releases.length < 2) await flush();
  releases[0]();
  await first;
  assert.equal(fixture.state(), "streaming");
  releases[1]();
  await second;
  assert.deepEqual(fixture.writes, ["Answer"]);
});

test("a conversation's source note grounds the turn", async (t) => {
  const fixture = await setup(t, {
    electronAPI: {
      getPrivateSpaceId: async () => 1,
      getDefaultPrivateSpaceId: async () => 1,
      semanticSearchNotes: async () => [],
    },
    options: {
      openNote: () => ({ text: "Note ID: 9\nTitle: Board secrets", transcriptPreview: false }),
    },
  });
  const requests = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (...args) {
    requests.push(JSON.stringify(args.slice(0, 4)));
    yield { type: "content", text: "Answer" };
  });
  const question = "What did we decide?";
  await fixture.engine.send(question, [{ id: "user-1", role: "user", content: question }]);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /Board secrets/);
});

test("a soft-deleted source note keeps chat history", async (t) => {
  const fixture = await setup(t, {
    electronAPI: {
      getPrivateSpaceId: async () => 1,
      getNote: async () => ({ id: 9, space_id: 1, deleted_at: "2026-11-11" }),
    },
    options: { sourceNoteId: 9 },
  });
  let requests = 0;
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    requests++;
    yield { type: "content", text: "Answer" };
  });
  await fixture.engine.send("Continue", [
    { id: "old", role: "assistant", content: "Source history" },
  ]);
  assert.equal(requests, 1);
});

test("dictationAgent screenshot turns skip pre-turn RAG when search_notes is callable and include active_window context", async (t) => {
  let ragCalls = 0;
  const fixture = await setup(t, {
    electronAPI: {
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async () => {
        ragCalls += 1;
        return [{ id: 7, space_id: 1, title: "Slow RAG", content: "SLOW_RAG" }];
      },
    },
    options: { inferenceScope: "dictationAgent" },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-5.5",
    useScreenContext: true,
  });

  const captured = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (messages) {
    captured.push(messages);
    yield { type: "content", text: "Looking at your PR." };
  });

  await fixture.engine.send(
    "Summarize this PR",
    [{ id: "u1", role: "user", content: "Summarize this PR" }],
    {
      attachment: {
        mediaType: "image/jpeg",
        image: "/9j/4AAQSkZJRgABAQAAAQABAAD/2w==",
        activeWindow: {
          appName: "Google Chrome",
          windowTitle: "PR #433 — OpenWhispr",
          urlHost: "github.com",
        },
      },
    }
  );

  assert.equal(ragCalls, 0);
  assert.equal(captured.length, 1);
  const [system, ...rest] = captured[0];
  assert.match(system.content, /<active_window app="Google Chrome"/);
  assert.match(system.content, /host="github\.com"/);
  assert.ok(rest.at(-1).content.some((part) => part.type === "image"));
});
