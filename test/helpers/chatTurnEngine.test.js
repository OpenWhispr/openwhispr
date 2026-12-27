const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function setup(t, { electronAPI, initialStorage, options } = {}) {
  installBrowserGlobals(t, { initialStorage, window: { electronAPI: electronAPI ?? {} } });
  const vite = await createRendererServer(t);
  const { createChatTurnEngine } = await vite.ssrLoadModule("/components/chat/chatTurnEngine.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useEnterpriseIdentityStore } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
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
    identity: useEnterpriseIdentityStore,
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
    const { syncService } = await vite.ssrLoadModule("/services/SyncService.ts");
    const { wroteNoteOrFolder } = await vite.ssrLoadModule("/components/chat/noteCardRecord.ts");
    t.mock.method(syncService, "debouncedPush", () => {});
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

test("reopening after Stop shows withdrawn note cards and the outcome of saves already underway", async (t) => {
  const note = { id: 1, space_id: 1, title: "Budget", content: "2024", is_shared: 1 };
  let finishWrite;
  const { engine, service, vite } = await setup(t, {
    electronAPI: {
      getPrivateSpaceId: async () => 1,
      getSpaces: async () => [{ kind: "private", id: 1 }],
      getNote: async () => note,
      updateNote: () => new Promise((resolve) => (finishWrite = resolve)),
    },
    options: { allowInteractions: true, allowNoteApprovals: true },
  });
  const { syncService } = await vite.ssrLoadModule("/services/SyncService.ts");
  t.mock.method(syncService, "debouncedPush", () => {});
  const approvals = await vite.ssrLoadModule("/stores/noteApprovalStore.ts");
  const { decodeChatMessages, replyMetadata } = await vite.ssrLoadModule(
    "/components/chat/chatPersistence.ts"
  );
  const { readNoteCardRecord } = await vite.ssrLoadModule("/components/chat/noteCardRecord.ts");
  t.mock.method(service, "processTextStreamingAI", async function* (_m, _n, _p, _c, tools) {
    const args = { id: note.id, content: "2025" };
    yield {
      type: "tool_calls",
      calls: [{ id: "a", name: "update_note", arguments: JSON.stringify(args) }],
    };
    await tools.update_note.execute(args, { toolCallId: "a", messages: [] });
  });

  for (const status of ["not_saved", "saved", "failed"]) {
    finishWrite = undefined;
    let row;
    const send = engine.send("Update budget", [], {
      persistAssistantMessage: (_id, content, calls, { turn }) => {
        row = {
          id: 1,
          role: "assistant",
          content,
          metadata: JSON.stringify(replyMetadata(calls, turn)),
        };
      },
    });
    await flush();
    const card = Object.values(approvals.useNoteApprovalStore.getState().entries).find(
      (entry) => entry.state === "pending"
    );
    assert.ok(card);
    if (status !== "not_saved") {
      void approvals.saveNoteApproval(card.key);
      await flush();
      assert.ok(finishWrite);
    }
    engine.cancel({ explicit: true });
    await send;
    if (status === "not_saved") assert.equal(finishWrite, undefined);
    else finishWrite({ success: status === "saved" });
    await flush();
    const [loaded] = decodeChatMessages({ messages: [row] });
    assert.equal(loaded.turn.status, "stopped");
    assert.equal(readNoteCardRecord(loaded.toolCalls[0])?.status, status);
  }
});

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

test("a replaced account prevents a late response from persisting or reaching the sink", async (t) => {
  const fixture = await setup(t);
  let release;
  t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
    await new Promise((resolve) => {
      release = resolve;
    });
    yield { type: "content", text: "Old account answer" };
  });
  const send = fixture.engine.send("hello", []);
  while (!release) await flush();
  fixture.invalidate();
  release();
  await send;
  assert.deepEqual(fixture.writes, []);
  assert.equal(
    fixture.messages().some((message) => message.content.includes("Old account")),
    false
  );
});

test("a managed route change during a conversation claim releases it before inference", async (t) => {
  let completeClaim;
  let released = 0;
  const fixture = await setup(t, {
    options: {
      claimConversation: () =>
        new Promise((resolve) => {
          completeClaim = resolve;
        }),
    },
  });
  fixture.identity.setState({
    accountId: "member",
    workspaceId: "workspace-a",
    authGeneration: 1,
    managedScopes: ["chatIntelligence"],
  });
  const inference = t.mock.method(fixture.service, "processTextStreamingAI", async function* () {});

  const pending = fixture.engine.send("Workspace A text", [], { conversationId: 17 });
  fixture.identity.setState({ workspaceId: "workspace-b" });
  fixture.identity.setState({ workspaceId: "workspace-a" });
  completeClaim({
    release: async () => {
      released++;
    },
  });
  await pending;

  assert.equal(inference.mock.callCount(), 0);
  assert.equal(released, 1);
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.messages(), []);
});

// A stream that sends part of an answer, then waits until it is aborted or let go.
function holdingStream(fixture, t) {
  let finish;
  const finished = new Promise((resolve) => (finish = resolve));
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, _config, _tools, signal) {
      yield { type: "content", text: "Partial answer" };
      await Promise.race([
        finished,
        new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
      ]);
      if (signal.aborted) return;
      yield { type: "content", text: ", finished" };
      yield { type: "done", finishReason: "stop" };
    }
  );
  return finish;
}

test("a managed route change mid-answer stops it and saves the partial reply as stopped", async (t) => {
  const saved = [];
  const fixture = await setup(t, {
    options: {
      allowInteractions: true,
      onStreamComplete: (_id, content, _toolCalls, details) =>
        saved.push({ content, status: details.turn?.status }),
    },
  });
  fixture.identity.setState({
    accountId: "member",
    workspaceId: "workspace-a",
    authGeneration: 1,
    managedScopes: ["chatIntelligence"],
  });
  const finish = holdingStream(fixture, t);
  const send = fixture.engine.send("hello", []);
  for (let count = 0; count < 20 && fixture.state() !== "streaming"; count++) await flush();
  await flush();

  fixture.identity.setState({ workspaceId: "workspace-b" });
  finish();
  await send;

  assert.deepEqual(saved, [{ content: "Partial answer", status: "stopped" }]);
  const reply = fixture.messages().at(-1);
  assert.equal(reply.content, "Partial answer");
  assert.equal(reply.isStreaming, false);
  assert.equal(fixture.state(), "idle");
});

test("a route-fenced stop followed by explicit cancel still keeps the partial reply on non-interactive chat", async (t) => {
  const saved = [];
  const fixture = await setup(t, {
    options: {
      allowInteractions: false,
      onStreamComplete: (_id, content, _toolCalls, details) =>
        saved.push({ content, status: details.turn?.status }),
    },
  });
  fixture.identity.setState({
    accountId: "member",
    workspaceId: "workspace-a",
    authGeneration: 1,
    managedScopes: ["chatIntelligence"],
  });
  const finish = holdingStream(fixture, t);
  const send = fixture.engine.send("hello", []);
  for (let count = 0; count < 20 && fixture.state() !== "streaming"; count++) await flush();
  await flush();

  fixture.identity.setState({ workspaceId: "workspace-b" });
  // Simulates Note Chat's noteId-change cleanup firing right after the route fence.
  fixture.engine.cancel({ explicit: true });
  finish();
  await send;

  assert.deepEqual(
    saved.map((entry) => entry.content),
    ["Partial answer"]
  );
});

test("held managed Anthropic chat surfaces common.managedConfigUnavailable instead of generic policy restriction", async (t) => {
  const { managedPolicy } = require("./harness/policyFixtures");
  const fixture = await setup(t);
  const { usePolicyStore } = await fixture.vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.12.3",
    policy: {
      ...managedPolicy({
        llm: { allowedModes: ["enterprise"], allowedEnterpriseProviders: ["anthropic"] },
      }),
      features: { agentEnabled: true, webSearchEnabled: false },
    },
  });
  fixture.identity.setState({
    accountId: "member",
    workspaceId: "workspace-a",
    authGeneration: 1,
    status: "ready",
    config: { workspaceId: "workspace-a", generation: 1, providers: [] },
    managedScopes: [],
    enforcedScopes: [],
  });
  const inference = t.mock.method(fixture.service, "processTextStreamingAI", async function* () {});

  await fixture.engine.send("hello", []);

  assert.equal(inference.mock.callCount(), 0);
  const reply = fixture.messages().at(-1);
  assert.equal(reply.role, "assistant");
  assert.match(reply.content, /Managed enterprise access is unavailable/i);
});

test("a personal workspace switch or token rotation leaves the answer running", async (t) => {
  const fixture = await setup(t);
  const auth = await fixture.vite.ssrLoadModule("/lib/authRequestContext.ts");
  fixture.identity.setState({ accountId: "member", workspaceId: "workspace-a", authGeneration: 1 });
  const finish = holdingStream(fixture, t);
  const send = fixture.engine.send("hello", []);
  for (let count = 0; count < 20 && fixture.state() !== "streaming"; count++) await flush();
  await flush();

  fixture.identity.setState({ workspaceId: "workspace-b" });
  auth.observeAuthTokenStateEvent({ generation: 2, hasToken: true });
  fixture.identity.setState({ authGeneration: 2 });
  assert.equal(fixture.state(), "streaming");
  finish();
  await send;

  assert.deepEqual(fixture.writes, ["Partial answer, finished"]);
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

test("RAG context excludes notes outside the active workspace", async (t) => {
  const note = (id, spaceId, title) => ({
    id,
    title,
    content: `${title}: the pricing tiers`,
    enhanced_content: null,
    space_id: spaceId,
  });
  const notes = [note(11, 1, "Own pricing plan"), note(44, 4, "Other workspace pricing plan")];
  const ragQueries = [];
  // Workspace A is active (the dictation window: no workspace list). Its Private is 1 and its
  // teamspace 2; workspace B's Private is 4.
  const fixture = await setup(t, {
    initialStorage: { activeWorkspaceId: "a" },
    electronAPI: {
      getSpaces: async () => [
        { id: 1, kind: "private", workspace_id: "a" },
        { id: 4, kind: "private", workspace_id: "b" },
        { id: 2, kind: "team", workspace_id: "a" },
      ],
      getPrivateSpaceId: async () => 1,
      getDefaultPrivateSpaceId: async () => 1,
      // Answers as if main applied no scope, the worst case.
      semanticSearchNotes: async (...args) => {
        ragQueries.push(args);
        return notes;
      },
      getNote: async (id) => notes.find((candidate) => candidate.id === id) ?? null,
    },
  });
  const requests = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (...args) {
    requests.push(JSON.stringify(args.slice(0, 4)));
    yield { type: "content", text: "Answer" };
  });

  const question = "What are our pricing tiers?";
  await fixture.engine.send(question, [{ id: "user-1", role: "user", content: question }]);

  assert.deepEqual(ragQueries, [["What are our pricing tiers?", 5, null, null, [1, 2]]]);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /Own pricing plan/);
  assert.doesNotMatch(requests[0], /Other workspace pricing plan/);
});

for (const [where, spaceId, grounded] of [
  ["another workspace's Private", 4, false],
  ["the active workspace", 1, true],
]) {
  test(`a conversation's source note in ${where} ${grounded ? "grounds" : "doesn't ground"} the turn`, async (t) => {
    const fixture = await setup(t, {
      initialStorage: { activeWorkspaceId: "a" },
      electronAPI: {
        getSpaces: async () => [
          { id: 1, kind: "private", workspace_id: "a" },
          { id: 4, kind: "private", workspace_id: "b" },
        ],
        getPrivateSpaceId: async () => 1,
        getDefaultPrivateSpaceId: async () => 1,
        semanticSearchNotes: async () => [],
      },
      // A Chat-section conversation started from a note; the list spans every workspace.
      options: {
        openNote: () => ({ text: "Note ID: 9\nTitle: Board secrets", transcriptPreview: false }),
        openNoteSpaceId: spaceId,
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
    if (grounded) assert.match(requests[0], /Board secrets/);
    else assert.doesNotMatch(requests[0], /Board secrets/);
  });
}

for (const loadedContext of [true, false]) {
  test(`a restored source-note chat refuses out-of-scope history with context ${loadedContext}`, async (t) => {
    const fixture = await setup(t, {
      initialStorage: { activeWorkspaceId: "b" },
      electronAPI: {
        getSpaces: async () => [
          { id: 1, kind: "private", workspace_id: "a" },
          { id: 4, kind: "private", workspace_id: "b" },
        ],
        getPrivateSpaceId: async () => 4,
        getNote: async () => ({ id: 9, space_id: 1, deleted_at: null }),
      },
      options: { sourceNoteId: 9, openNote: loadedContext ? "A secret" : undefined },
    });
    let requests = 0;
    t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
      requests++;
      yield { type: "content", text: "Answer" };
    });
    await assert.rejects(
      fixture.engine.send("Continue", [
        { id: "old", role: "assistant", content: "Private A history" },
      ]),
      /outside the active workspace/
    );
    assert.equal(requests, 0);
  });
}

for (const inScope of [false, true]) {
  test(`a soft-deleted source ${inScope ? "inside" : "outside"} the workspace ${inScope ? "keeps" : "refuses"} chat history`, async (t) => {
    const fixture = await setup(t, {
      initialStorage: { activeWorkspaceId: "b" },
      electronAPI: {
        getSpaces: async () => [
          { id: 1, kind: "private", workspace_id: "a" },
          { id: 4, kind: "private", workspace_id: "b" },
        ],
        getPrivateSpaceId: async () => 4,
        getNote: async () => ({ id: 9, space_id: inScope ? 4 : 1, deleted_at: "2026-11-11" }),
      },
      options: { sourceNoteId: 9 },
    });
    let requests = 0;
    t.mock.method(fixture.service, "processTextStreamingAI", async function* () {
      requests++;
      yield { type: "content", text: "Answer" };
    });
    const sending = fixture.engine.send("Continue", [
      { id: "old", role: "assistant", content: "Source history" },
    ]);
    if (inScope) await sending;
    else await assert.rejects(sending, /outside the active workspace/);
    assert.equal(requests, inScope ? 1 : 0);
  });
}

for (const source of ["rag", "open-note", "container"]) {
  for (const verdict of ["allow", "refuse", "cancel", "account-switch"]) {
    test(`${source} protects a persisted chat before checkpoints and model exposure: ${verdict}`, async (t) => {
      const note = {
        id: 7,
        space_id: 1,
        title: "Private canary",
        content: "PRIVATE_ENGINE_CANARY",
      };
      const events = [];
      let release;
      let markStarted;
      const marking = new Promise((resolve) => {
        markStarted = resolve;
      });
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const fixture = await setup(t, {
        electronAPI: {
          getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
          getPrivateSpaceId: async () => 1,
          getDatabaseAccountScope: async () => ({ accountId: "owner", visibleAccountId: "owner" }),
          getNote: async () => note,
          semanticSearchNotes: async () => (source === "rag" ? [note] : []),
          protectConversation: async (id, references, deviceOnly, accountId) => {
            assert.equal(id, 42);
            assert.equal(accountId, "owner");
            if (source !== "container") assert.deepEqual(references, [{ id: 7, space_id: 1 }]);
            else assert.equal(deviceOnly, true);
            events.push("mark-start");
            markStarted();
            await pending;
            events.push("mark-end");
            return { success: verdict !== "refuse" };
          },
        },
        options: {
          ...(source === "open-note" ? { openNoteId: 7, openNote: note.content } : {}),
          ...(source === "container" ? { noteContext: note.content } : {}),
          onTurnCheckpoint: () => {
            events.push("checkpoint");
          },
        },
      });
      const requests = [];
      t.mock.method(fixture.service, "processTextStreamingAI", async function* (...args) {
        events.push("request");
        requests.push(JSON.stringify(args.slice(0, 4)));
        yield { type: "content", text: "Answer" };
      });
      const send = fixture.engine.send(
        "Question",
        [{ id: "user", role: "user", content: "Question" }],
        { conversationId: 42 }
      );
      const settled = send.catch((error) => error);
      await marking;
      assert.deepEqual(events, ["mark-start"]);
      if (verdict === "cancel") fixture.engine.cancel({ explicit: true });
      if (verdict === "account-switch") fixture.invalidate();
      release();
      const result = await settled;
      if (verdict === "allow") {
        assert.equal(result, undefined);
        assert.match(requests[0], /PRIVATE_ENGINE_CANARY/);
        assert.deepEqual(events.slice(0, 4), ["mark-start", "mark-end", "checkpoint", "request"]);
      } else {
        assert.ok(result instanceof Error);
        assert.equal(requests.length, 0);
        assert.deepEqual(events, ["mark-start", "mark-end"]);
      }
    });
  }
}

test("standalone assistant calculations skip library retrieval but note questions keep it", async (t) => {
  const queries = [];
  const note = { id: 7, space_id: 1, title: "Planning", content: "LIBRARY_MARKER" };
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async (query) => {
        queries.push(query);
        return [note];
      },
      getNote: async () => note,
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
  });
  const requests = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (messages) {
    requests.push(
      messages
        .slice(1)
        .map((message) => message.content)
        .join(" ")
    );
    yield { type: "content", text: "Answer" };
  });
  const fromNotes = "What is 2 plus 3 in my planning notes?";
  for (const question of [
    "What is 2 plus 3?",
    "12 × 4",
    "What’s seven times eight?",
    "What is 2 - 3?",
    "What is 2-3?",
    "12 / 4",
    "What's twenty-three plus eleven, please?",
    "Twenty-three.",
    fromNotes,
  ]) {
    await fixture.engine.send(question, [
      { id: "u1", role: "user", content: "What is the capital of Japan?" },
      { id: "a1", role: "assistant", content: "Tokyo." },
      { id: "u2", role: "user", content: question },
    ]);
  }
  assert.deepEqual(queries, ["Twenty-three.", fromNotes]);
  assert.match(requests[0], /What is 2 plus 3/);
  for (const request of requests.slice(0, -2)) {
    assert.doesNotMatch(request, /LIBRARY_MARKER|Tokyo/);
  }
  assert.match(requests.at(-2), /LIBRARY_MARKER/);
  assert.match(requests.at(-1), /LIBRARY_MARKER/);
  assert.match(requests.at(-1), /Tokyo/);

  for (const [prompt, reply] of [
    ["Which day?", "12/4"],
    ["What was the score?", "3-2."],
  ]) {
    await fixture.engine.send(reply, [
      { id: "u1", role: "user", content: "Help me fill in the form." },
      { id: "a1", role: "assistant", content: prompt },
      { id: "u2", role: "user", content: reply },
    ]);
    assert.ok(requests.at(-1).includes(prompt), reply);
  }

  await fixture.engine.send("Now add eleven to that number.", [
    { id: "u1", role: "user", content: "What is seven times eight?" },
    { id: "a1", role: "assistant", content: "Fifty-six." },
    { id: "u2", role: "user", content: "Now add eleven to that number." },
  ]);
  assert.match(requests.at(-1), /Fifty-six/);

  const spoken = [];
  const voice = {
    replyLanguage: "en",
    speech: { onText: (text) => spoken.push(text), onEnd() {} },
  };
  const first = { id: "v1", role: "user", content: "What is ninety divided by fifteen?" };
  const follow = { id: "v2", role: "user", content: "Now add eleven to that number." };
  const count = requests.length;
  const delivered = [];
  await fixture.engine.send(first.content, [first], {
    voice,
    plainTextResponse: true,
    onComplete: (result) => delivered.push(result.onlyRead),
  });
  assert.deepEqual(delivered, [true]);
  const prior = fixture.messages().at(-1);
  await fixture.engine.send(follow.content, [first, prior, follow], { voice });
  assert.deepEqual(spoken, ["The answer is 6.", "The answer is 17."]);
  assert.equal(requests.length, count);
  const garbled = { id: "v3", role: "user", content: "Now add a live into that number." };
  await fixture.engine.send(
    garbled.content,
    [first, prior, follow, fixture.messages().at(-1), garbled],
    {
      voice,
      plainTextResponse: true,
      onComplete: (result) => delivered.push(result.onlyRead),
    }
  );
  assert.match(spoken.at(-1), /repeat the calculation/);
  assert.deepEqual(delivered, [true, false]);
  assert.equal(requests.length, count);
  await fixture.engine.send(follow.content, [first, prior, follow], { voice });
  assert.equal(requests.length, count + 1, "a stale number must go through the model");
});

test("offline voice asks for a missing spelling and answers the correction without stale context", async (t) => {
  const searches = [];
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async (query) => {
        searches.push(query);
        return [];
      },
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
  });
  const prompts = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (messages) {
    prompts.push(messages.slice(1).map((message) => message.content));
    yield { type: "content", text: "Model answer" };
  });
  const history = [
    { id: "u1", role: "user", content: "What is our release called?" },
    { id: "a1", role: "assistant", content: "Project Mira." },
  ];
  const spoken = [];
  async function ask(text, replyLanguage = "en") {
    history.push({ id: crypto.randomUUID(), role: "user", content: text });
    await fixture.engine.send(text, history, {
      voice: { replyLanguage, speech: { onText: (line) => spoken.push(line), onEnd() {} } },
    });
    history.push(fixture.messages().at(-1));
  }

  await ask("Explain what Raji means in one sentence.");
  assert.match(spoken.at(-1), /spell it/);
  assert.equal(prompts.length, 0);
  await ask("R. A. G.");
  assert.deepEqual(prompts.at(-1), ["What does RAG mean in one sentence?"]);
  assert.equal(history.at(-2).content, "R. A. G.");
  await ask("What does API stand for?");
  assert.deepEqual(prompts.at(-1), ["What does API stand for?"]);
  await ask("Define inertia.");
  assert.deepEqual(prompts.at(-1), ["Define inertia."]);
  const beforeRetries = prompts.length;
  await ask("What does a PI stand for?");
  assert.match(spoken.at(-1), /spell it/);
  await ask("I mean PI.");
  assert.match(spoken.at(-1), /two letters/);
  await ask("R8.");
  assert.match(spoken.at(-1), /one word per letter/);
  await ask("Also Papa India.");
  assert.match(spoken.at(-1), /one word per letter/);
  assert.equal(prompts.length, beforeRetries);
  await ask("Alpha Papa India.");
  assert.deepEqual(prompts.at(-1), ["What does API stand for?"]);
  assert.equal(history.at(-2).content, "Alpha Papa India.");
  assert.deepEqual(searches, []);

  for (const question of [
    "What does Mira mean?",
    "What does that mean?",
    "What does API mean in my notes?",
    "What does Java mean in programming?",
  ]) {
    await ask(question);
    assert.equal(searches.at(-1), question);
    assert.ok(prompts.at(-1).includes("Project Mira."));
  }
  await ask("What does Zyrk mean?", "es");
  assert.equal(spoken.at(-1), "Model answer");
  await ask("What does Pavo mean?");
  assert.match(spoken.at(-1), /spell it/);
  await ask("I meant the constellation.");
  assert.match(prompts.at(-1).join(" "), /Pavo/);
});

test("offline assistant searches the note subject and preserves the user's response format", async (t) => {
  const note = {
    id: 7,
    space_id: 1,
    title: "Snippet",
    content: "The orchard delivery is on Thursday at noon.",
  };
  const searches = [];
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async (query, _limit, _space, _folder, spaceIds) => {
        searches.push([query, spaceIds]);
        return query === "orchard delivery" ? [note] : [];
      },
      getNote: async () => note,
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
  });
  const prompts = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (messages) {
    prompts.push(messages.at(-1).content);
    yield { type: "content", text: "Thursday" };
  });
  const content =
    "According to my notes, what day is the orchard delivery? Answer with the weekday only.";
  for (const options of [
    {},
    { voice: { replyLanguage: "en", speech: { onText() {}, onEnd() {} } } },
  ]) {
    await fixture.engine.send(content, [{ id: "u", role: "user", content }], options);
    assert.deepEqual(searches.at(-1), ["orchard delivery", [1]]);
    assert.ok(prompts.at(-1).includes(note.content));
    assert.ok(prompts.at(-1).includes(content));
    assert.match(prompts.at(-1), /Give only the requested value/);
  }
});

test("offline questions use matching snippets without sending the clock as evidence", async (t) => {
  const notes = [
    { id: 7, space_id: 1, title: "Picnic", content: "Bring apples." },
    { id: 8, space_id: 1, title: "Lighthouse", content: "The door is blue." },
    { id: 9, space_id: 1, title: "Warehouse", content: "The roof is red." },
    { id: 10, space_id: 2, title: "Lighthouse", content: "The roof is green." },
    {
      id: 11,
      space_id: 1,
      title: "Spring Forum",
      content: "The opening speaker is Sam. The annual picnic has a closing speaker called Mo.",
    },
    {
      id: 12,
      space_id: 1,
      title: "Maintenance",
      content: "The lighthouse door is blue. The warehouse roof is red.",
    },
  ];
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async (query) => (query.includes("missing") ? [] : notes),
      getNote: async (id) => notes.find((note) => note.id === id),
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
  });
  const prompts = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (messages) {
    prompts.push(messages.map((message) => message.content).join("\n"));
    yield { type: "content", text: "Model answer" };
  });
  const spoken = [];
  const voice = {
    replyLanguage: "en",
    speech: { onText: (text) => spoken.push(text), onEnd() {} },
  };
  const send = async (content, options = { voice }) => {
    await fixture.engine.send(
      content,
      [
        { id: "previous", role: "user", content: "What color is the house?" },
        { id: "reply", role: "assistant", content: "The house is purple." },
        { id: crypto.randomUUID(), role: "user", content },
      ],
      options
    );
    return fixture.messages().at(-1).content;
  };
  for (const question of [
    "According to my notes, what is the cost of the picnic?",
    "What does my picnic note say?",
  ]) {
    await send(question);
    assert.match(prompts.at(-1), /Bring apples\.[^]*<\/library_notes>[^]*Question:/);
    assert.doesNotMatch(prompts.at(-1), /get_note|Current local date/);
  }
  assert.match(await send("In my notes, what is missing?"), /matching note/);
  for (const question of [
    "In my notes, what is the color of the lighthouse roof?",
    "What color is the roof of the lighthouse in my notes?",
    "According to my notes, what color is the lighthouse's roof?",
    "From my notes, how much did we pay for the picnic shelter?",
    "In my notes, who is the closing speaker at the Spring Forum?",
  ]) {
    const reply = await send(question);
    assert.match(reply, /couldn't verify/, question);
    assert.equal(spoken.at(-1), reply);
  }
  assert.equal(prompts.length, 2);
  await send("In my notes, what color is the lighthouse door?");
  assert.match(prompts.at(-1), /door is blue/);
  assert.doesNotMatch(prompts.at(-1), /Give only the requested value/);
  assert.doesNotMatch(prompts.at(-1), /roof|apples|purple/);
  await send("In my notes, who is the opening speaker at the Spring Forum?");
  assert.match(prompts.at(-1), /speaker is Sam/);
  assert.doesNotMatch(prompts.at(-1), /door|roof|purple|called Mo/);
  for (const question of [
    "In my notes, when was the lighthouse built?",
    "In my notes, what is the picnic for?",
    "In my notes, what color are the door and roof?",
    "In my notes, who is responsible for the budget?",
    "In my notes, where do we go for the first time?",
    "According to my notes, what day is the train leaving?",
    "In my notes, how much is the house worth?",
  ]) {
    assert.equal(await send(question), "Model answer");
    assert.match(prompts.at(-1), /door is blue/);
    assert.match(prompts.at(-1), /roof is red/);
    assert.match(prompts.at(-1), /purple/);
    assert.doesNotMatch(prompts.at(-1), /green/);
  }
  const question = "In my notes, when is the picnic?";
  for (const [text, options] of [
    [question, {}],
    [question, { voice, plainTextResponse: true }],
    ["In my notes, is the picnic tomorrow?"],
    ["How do I export my notes?"],
  ]) {
    await send(text, options);
    assert.match(prompts.at(-1), /Current local date/);
  }
});

test("a tool-free call gives specific limits without speaking or pasting guesses", async (t) => {
  const note = { id: 3, space_id: 1, title: "Meeting", content: "NOTE_EVIDENCE" };
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async (query) => (query.includes("meeting") ? [note] : []),
      getNote: async () => note,
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
  });
  const requests = [];
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (messages) {
    requests.push(messages.at(-1).content);
    yield { type: "content", text: "Model answer" };
  });
  const history = [];
  const speak = async (text, expected) => {
    const spoken = [];
    const outcomes = [];
    const delivered = [];
    history.push({ id: crypto.randomUUID(), role: "user", content: text });
    await fixture.engine.send(text, history, {
      plainTextResponse: true,
      onComplete: (r) => delivered.push(r.onlyRead),
      voice: {
        replyLanguage: "en",
        speech: {
          onText: (line) => spoken.push(line),
          onEnd: (status) => outcomes.push(status),
        },
      },
    });
    const reply = fixture.messages().at(-1);
    history.push(reply);
    assert.match(reply.content, expected, text);
    assert.deepEqual(spoken, [reply.content]);
    assert.deepEqual(outcomes, ["complete"]);
    assert.equal(fixture.writes.at(-1), reply.content);
    assert.deepEqual(delivered, [false]);
  };
  for (const [text, expected] of [
    ["What's on my calendar tomorrow?", /calendar/i],
    ["When am I free on Thursday afternoon?", /calendar/i],
    ["What is my next meeting?", /calendar/i],
    ["What time is my next appointment tomorrow?", /calendar/i],
    ["Could you tell me when my next meeting is?", /calendar/i],
    ["Do I have any events today?", /calendar/i],
    ["What emails have I received today?", /email/i],
    ["Can you check my inbox?", /email/i],
    ["Find my notes about quarterly revenue.", /matching note/i],
    ["Make a note to call the dentist on Friday.", /notes/i],
    ["Actually, make that Thursday instead.", /notes/i],
    ["Please, make a note to call Eric.", /notes/i],
    ["Add a note to call Eric.", /notes/i],
    ["Add Kubernetes to my dictionary.", /dictionary/i],
    ["Copy hello to my clipboard.", /clipboard/i],
    ["Read back my standup snippet.", /snippet/i],
    ["readback my standup snippet", /snippet/i],
    ["Red back my standup snippet.", /snippet/i],
    ["RID back my standup snippet.", /snippet/i],
    ["What does my standup snippet say?", /snippet/i],
    ["What's in my saved snippets?", /snippet/i],
    ["What's the latest news on Artemis?", /web/i],
    ["What's the weather in Tokyo right now?", /web/i],
    ["What’s the weather like in Berlin?", /web/i],
    ["Can you tell me what the weather is like in Tokyo?", /web/i],
    ["What's the weather in my city?", /web/i],
    ["What's in the news today?", /web/i],
    ["What is the current stock price of Apple?", /web/i],
    ["Thanks, that's all for now.", /welcome/i],
  ]) {
    await speak(text, expected);
  }
  assert.deepEqual(requests, []);
  for (const text of [
    "Write a poem about the weather.",
    "What is a weather forecast?",
    "What is the temperature in Fahrenheit if it is 20 degrees Celsius?",
    "What is the forecast for our project?",
    "Thanks, can you explain that?",
    "What affects the weather?",
    "What is breaking news coverage?",
    "Am I free to quote this?",
    "What is the weather usually like in summer?",
    "What is the latest news in my notes?",
    "What is the latest news in my meeting notes?",
    "What emails did I get according to the transcript?",
    "Read my email draft out loud.",
    "What does my snippet say about the meeting in my notes?",
    "How do I connect my calendar?",
    "What is the capital of Australia?",
  ]) {
    await speak(text, /Model answer/);
  }
  assert.equal(requests.length, 16);
  await speak("Find my notes about the meeting.", /Model answer/);
  assert.match(requests.at(-1), /NOTE_EVIDENCE/);

  // A larger tool-capable local model can make a genuine query.
  useSettingsStore.setState({ dictationAgentModel: "qwen3-8b" });
  await speak("What's on my calendar tomorrow?", /Model answer/);
  assert.match(requests.at(-1), /calendar tomorrow/);
});

test("dictationAgent screenshot turns skip pre-turn RAG when search_notes is callable and include active_window context", async (t) => {
  let ragCalls = 0;
  const fixture = await setup(t, {
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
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
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
  });

  const capturedCloudCalls = [];
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, opts) {
    capturedCloudCalls.push(opts);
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
  assert.equal(capturedCloudCalls.length, 1);
  assert.match(capturedCloudCalls[0].systemPrompt, /<active_window app="Google Chrome"/);
  assert.match(capturedCloudCalls[0].systemPrompt, /host="github\.com"/);
  assert.doesNotMatch(capturedCloudCalls[0].textOnlySystemPrompt, /<active_window/);
});

async function enableDesktopControl(t, fixture, mode = "control") {
  const release = await fixture.vite.ssrLoadModule("/config/desktopControlRelease.js");
  release.setDesktopControlReleaseOverrideForTests(true);
  const { useDesktopModeStore } = await fixture.vite.ssrLoadModule("/stores/desktopModeStore.ts");
  useDesktopModeStore.setState({ mode, scopedApp: null, hydrated: true });
  t.after(() => {
    release.setDesktopControlReleaseOverrideForTests(null);
    useDesktopModeStore.setState({
      mode: "assist",
      scopedApp: null,
      hydrated: false,
      modeRevision: 0,
    });
  });
  return useDesktopModeStore;
}

test("local SDK ends at verified button clicks without a misleading follow-up reply", async (t) => {
  let first = "Review";
  let second = "Publish";
  let stalled = false;
  let finish = "tool_calls";
  let dispatches = 0;
  const desktopAgent = {
    openTarget: async () => ({ ok: true, target: { displayName: "Editor", kind: "app" } }),
    getObservation: async () => ({
      ok: true,
      frontmostApp: "Editor",
      observationId: "first",
      elements: [{ id: 3, role: "Button", name: first }],
    }),
    runPlan: async ({ steps, observationId }) => {
      dispatches++;
      return {
        ok: true,
        status: "completed_batch",
        executedSteps: steps,
        observationId: "next",
        clickedButton: { app: "Editor", name: observationId === "first" ? first : second },
        afterAction: { activeApp: "Editor", elementCount: observationId === "first" ? 1 : 0 },
        verification: { status: stalled && observationId === "next" ? "stalled" : "continue" },
      };
    },
  };
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
    electronAPI: {
      desktopAgent,
      llamaServerStart: async () => ({ success: true, port: 8221 }),
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-4b-q4_k_m",
    voiceAgentScreenContext: true,
  });
  const useDesktopModeStore = await enableDesktopControl(t, fixture, "background");
  useDesktopModeStore.setState({ mode: "background", scopedApp: "Editor", hydrated: true });
  let failure = "I couldn't complete the task.";
  const toolCalls = [];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:8221/v1/chat/completions");
    requests.push(JSON.parse(init.body));
    const call = toolCalls.shift();
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: "tool" + requests.length,
              type: "function",
              function: {
                name: call.target ? "open_desktop_target" : "desktop_action",
                arguments: JSON.stringify(call),
              },
            },
          ],
        }
      : { content: failure };
    const chunk = { choices: [{ index: 0, delta, finish_reason: call ? finish : "stop" }] };
    const narration = {
      choices: [{ index: 0, delta: { content: "I can't find any buttons." }, finish_reason: null }],
    };
    const events = call ? [narration, chunk] : [chunk];
    return new Response(
      events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
      {
        headers: { "content-type": "text/event-stream" },
      }
    );
  });
  const send = async (content, expected, count) => {
    const spoken = [];
    requests.length = 0;
    await fixture.engine.send(content, [{ role: "user", id: "u", content }], {
      voice: {
        replyLanguage: "en",
        speech: { onText: (part) => spoken.push(part), onToolCalls() {}, onEnd() {} },
      },
    });
    assert.equal(fixture.messages().at(-1).content, expected);
    assert.equal(fixture.writes.at(-1), expected);
    assert.equal(spoken.join(""), expected);
    assert.equal(requests.length, count);
    assert.doesNotMatch(JSON.stringify(requests), /clickedButton/);
  };
  const observe = { action: "observe" };
  const click = (elementId) => ({ action: "act", steps: [{ type: "click", elementId }] });
  const navigation = "Click the Review button in Editor, then click Publish on the next page.";
  toolCalls.push(observe, click(3), click(1));
  await send(navigation, "I clicked “Review” and then “Publish”.", 3);
  const navigationPrefix = requests[0].messages[0].content;
  const beforeRepeat = dispatches;
  toolCalls.push(observe, click(3), click(3));
  await send(
    navigation,
    "I clicked “Review”. I can’t confirm that all the steps were completed. Check the app before trying again.",
    4
  );
  assert.equal(
    dispatches,
    beforeRepeat + 1,
    "an unchanged ID needs fresh evidence of a different button"
  );
  const recovery = "Click the Publish button in Editor. If a warning appears, dismiss it first.";
  const { dismissalHint, scopedDesktopCommand } = await fixture.vite.ssrLoadModule(
    "/components/chat/localDesktopTools.ts"
  );
  const command = scopedDesktopCommand(recovery, "Editor");
  const dismiss = { role: "Button", name: "Dismiss", id: 3 };
  for (const elements of [
    [dismiss, { ...dismiss, id: 4 }],
    [{ ...dismiss, name: "Allow" }],
    [{ ...dismiss, enabled: false }],
    [{ ...dismiss, role: "Edit" }],
  ]) {
    assert.equal(dismissalHint(command, { frontmostApp: "Editor", elements }), undefined);
  }
  assert.equal(dismissalHint(command, { frontmostApp: "Other", elements: [dismiss] }), undefined);
  first = "Dismiss";
  toolCalls.push(observe, click(3), click(1));
  await send(recovery, "I clicked “Dismiss” and then “Publish”.", 3);
  assert.equal(requests[0].messages[0].content, navigationPrefix);
  assert.match(requests[1].messages.at(-1).content, /requested dismissal \(elementId 3\)/);
  assert.match(
    requests[0].messages[0].content,
    /dismissal control the user specified.*Never accept a confirmation/
  );
  const progress = JSON.parse(requests[2].messages.at(-1).content);
  assert.equal(progress.taskComplete, false);
  assert.equal(progress.remainingButton, "Publish");
  failure = 'The warning was dismissed. I clicked the **"Publish"** button for you.';
  toolCalls.push(observe, click(3));
  await send(
    recovery,
    "I clicked “Dismiss”. I can’t confirm that all the steps were completed. Check the app before trying again.",
    3
  );
  failure = "I couldn't complete the task.";
  first = "Review";
  dispatches = 0;
  toolCalls.push(observe, click(3), click(1));
  await send(recovery, failure, 4);
  assert.equal(dispatches, 1, "a wrong first button cannot authorize a second click");
  assert.doesNotMatch(requests[1].messages.at(-1).content, /requested dismissal/);
  second = "Close";
  toolCalls.push(observe, click(3), click(1));
  await send(navigation, failure, 4);
  failure = "I clicked Review and then Publish.";
  toolCalls.push(observe, click(3), click(1));
  await send(
    navigation,
    "I can’t confirm that all the steps were completed. Check the app before trying again.",
    4
  );
  toolCalls.push(observe, click(3));
  await send("Click Review in Editor.", "I clicked “Review”.", 2);
  toolCalls.push({ target: "Editor" }, click(3));
  await send("Click Review in Editor.", "I clicked “Review”.", 2);
  toolCalls.push({ target: "Editor" });
  await send("Open Editor.", "I asked the system to open Editor.", 1);
  finish = "stop";
  toolCalls.push(observe, click(3));
  await send("Click Review in Editor.", "I clicked “Review”.", 2);
  finish = "tool_calls";
  const warning =
    "I can’t confirm that all the steps were completed. Check the app before trying again.";
  failure = "I clicked Publish.";
  toolCalls.push(observe, click(3));
  await send("Click Publish in Editor.", warning, 3);
  failure = "Done!";
  await send("Click Publish in Editor.", warning, 1);
  second = "Publish";
  stalled = true;
  toolCalls.push(observe, click(3), click(1));
  await send(navigation, "I clicked “Review”. " + warning, 4);
  assert.equal(JSON.parse(requests[3].messages.at(-1).content).remainingButton, undefined);
  dispatches = 0;
  toolCalls.push(observe, click(3), click(1), click(1));
  await send(navigation, "I clicked “Review”. " + warning, 5);
  assert.equal(dispatches, 2, "a stalled second click cannot be repeated");

  const typeRequest =
    'Type "Blue" into the Subject field in Editor. Do not submit it. Verify the text.';
  const type = { action: "act", steps: [{ type: "type", elementId: 2, text: "Blue" }] };
  let field = { app: "Editor", name: "Subject" };
  desktopAgent.runPlan = async ({ steps }) => ({
    ok: true,
    status: "completed_batch",
    executedSteps: steps,
    verifiedField: field,
    observationId: "next",
    afterAction: { activeApp: "Editor", elementCount: 2 },
  });
  toolCalls.push(observe, type);
  await send(typeRequest, "I verified the text in the field. I didn’t submit it.", 2);
  failure = "I couldn't verify the text.";
  for (field of [{ app: "Editor", name: "Body" }, { app: "Mail", name: "Subject" }, undefined]) {
    toolCalls.push(observe, type);
    await send(typeRequest, failure, 3);
    assert.doesNotMatch(JSON.stringify(requests), /verifiedField/);
  }
  desktopAgent.runPlan = async () => ({
    ok: false,
    status: "stopped",
    reason: "killswitch_active",
  });
  const content = "Click Review in Editor.";
  toolCalls.push(observe, click(3), click(3));
  requests.length = 0;
  const spoken = [];
  let outcome;
  await fixture.engine.send(content, [{ role: "user", id: "u", content }], {
    voice: {
      replyLanguage: "en",
      speech: {
        onText: (part) => spoken.push(part),
        onToolCalls() {},
        onEnd: (status) => {
          outcome = status;
        },
      },
    },
  });
  assert.equal(requests.length, 2);
  assert.equal(outcome, "stopped");
  assert.equal(fixture.messages().at(-1).content, "");
  assert.deepEqual(spoken, []);
  assert.equal(fixture.state(), "idle");
});

test("sequential click replies require receipts before display, persistence or speech, without retrying", async (t) => {
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
    electronAPI: { desktopAgent: { openTarget() {}, runPlan() {} } },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-4b-q4_k_m",
    voiceAgentScreenContext: true,
  });
  const useDesktopModeStore = await enableDesktopControl(t, fixture);
  const claim = "✅ I clicked “Continue” and then “Confirm”.";
  const partial = "I clicked Continue, but I couldn't find Confirm.";
  const warning =
    "I can’t confirm that all the steps were completed. Check the app before trying again.";
  let streams = 0;
  let batches, answer;
  t.mock.method(fixture.service, "processTextStreamingAI", async function* (_m, _n, _p, config) {
    streams++;
    let id = 0;
    for (const batch of [[], ...batches]) {
      const steps = batch.map((type) => ({ type, elementId: 1 }));
      const args = steps.length ? { action: "act", steps } : { action: "observe" };
      const call = { id: String(++id), name: "desktop_action", arguments: JSON.stringify(args) };
      yield { type: "tool_calls", calls: [call] };
      yield {
        type: "tool_result",
        callId: call.id,
        toolName: call.name,
        metadata: steps.length ? { completedSteps: steps.length } : { elementCount: 2 },
      };
    }
    assert.equal(config.isUnbackedClaim(answer), false, "no retry with executable tools");
    yield { type: "content", text: answer.slice(0, 20) };
    yield { type: "content", text: answer.slice(20) };
    yield { type: "done", finishReason: "stop" };
  });
  const request = "Click Continue, then click Confirm.";
  const cases = [
    ["background", [["click"]], claim, warning],
    ["control", [["click", "wait"]], claim, warning],
    ["control", [["click"]], partial, partial],
    ["control", [["click"], ["click"]], claim, claim],
    ["control", [["click", "click"]], claim, claim],
    ["preview", [], "Preview complete.", "Preview complete."],
  ];
  for (const [mode, calls, text, expected] of cases) {
    useDesktopModeStore.setState({ mode });
    batches = calls;
    answer = text;
    const spoken = [];
    await fixture.engine.send(request, [{ id: "u", role: "user", content: request }], {
      voice: {
        replyLanguage: "en",
        speech: { onText: (part) => spoken.push(part), onToolCalls() {}, onEnd() {} },
      },
    });
    assert.equal(fixture.messages().at(-1).content, expected);
    assert.equal(fixture.writes.at(-1), expected);
    assert.equal(spoken.join(""), expected);
  }
  assert.equal(streams, cases.length);
});

test("a local background command uses only the selected app tools and keeps live input checks", async (t) => {
  const plans = [];
  const lookups = [];
  const launches = [];
  let observation = { ok: true, frontmostApp: "Editor", observationId: "live", elements: [] };
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", screenOnRequest: true, allowInteractions: true },
    electronAPI: {
      semanticSearchNotes: async (query) => {
        lookups.push(query);
        return [];
      },
      desktopAgent: {
        async openTarget({ target }) {
          launches.push(target);
          return { ok: true, target: { displayName: target, kind: "app" } };
        },
        getObservation: async () => observation,
        runPlan: async (plan) => {
          plans.push(plan);
          return { ok: false, status: "stopped", reason: "policy_blocked" };
        },
      },
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-4b-q4_k_m",
    voiceAgentScreenContext: true,
  });
  const useDesktopModeStore = await enableDesktopControl(t, fixture, "background");
  useDesktopModeStore.setState({ mode: "background", scopedApp: "Editor", hydrated: true });
  const { SCOPED_DESKTOP_DEFINITIONS } = await fixture.vite.ssrLoadModule(
    "/components/chat/localDesktopTools.ts"
  );
  const { getAgentSystemPrompt } = await fixture.vite.ssrLoadModule("/config/prompts.ts");
  const turns = [];
  const results = [];
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, config, tools) {
      const schemas = Object.values(tools).map((tool) => tool.inputSchema.jsonSchema);
      turns.push({
        names: Object.keys(tools),
        prefix: [
          config.systemPrompt,
          Object.values(tools).map((tool) => tool.description),
          schemas,
        ],
        chars: config.systemPrompt.length + JSON.stringify(schemas).length,
        receipt: Boolean(config.localToolReceipt),
      });
      if (turns.length === 2) {
        for (const args of [
          { target: "https://example.org" },
          { target: "other" },
          { target: "Editor", background: false },
          { target: "editor" },
        ]) {
          await tools.open_desktop_target.execute(args, {
            toolCallId: crypto.randomUUID(),
            messages: [],
          });
        }
      }
      if (turns.length === 3) {
        for (const state of [
          observation,
          { ok: false, reason: "scoped_app_ambiguous" },
          { ok: false, reason: "scoped_app_no_visible_windows" },
          { ok: false, held: true, holdReason: "scoped_app_not_running" },
          { ok: false, reason: "scoped_app_not_running" },
        ]) {
          observation = state;
          await tools.open_desktop_target.execute(
            { target: "Editor" },
            { toolCallId: crypto.randomUUID(), messages: [] }
          );
          if (state.ok) {
            for (const extra of [{ text: "Blue" }, { submit: false }]) {
              const result = await tools.desktop_action.execute(
                { action: "act", steps: [{ type: "click", elementId: 1, ...extra }] },
                { toolCallId: crypto.randomUUID(), messages: [] }
              );
              assert.match(result.error, /click one numbered control/);
            }
          }
        }
      }
      if (turns.length === 1) {
        const run = (args) =>
          tools.desktop_action.execute(args, { toolCallId: crypto.randomUUID(), messages: [] });
        const type = { type: "type", elementId: 1, text: "Blue" };
        results.push(await run({ action: "act", steps: [type] }));
        await run({ action: "observe" });
        for (const step of [
          { ...type, submit: true },
          { ...type, text: "Changed" },
          { type: "click", elementId: 1 },
          { type: "click", x: 1, y: 1 },
          { type: "key", key: "enter" },
          type,
          type,
        ]) {
          results.push(await run({ action: "act", steps: [step] }));
        }
      }
      yield { type: "content", text: "Stopped." };
      yield { type: "done", finishReason: "stop" };
    }
  );
  const send = (content, options) =>
    fixture.engine.send(content, [{ id: crypto.randomUUID(), role: "user", content }], options);
  for (const text of [
    'Type "Blue" into the Subject field in Editor. Do not submit. Check the text.',
    "Open Editor.",
    "Click the Review button in Editor, then click Accept.",
    "Click the Review button in Editor. If a dialog appears, close it first.",
  ]) {
    await send(text);
    assert.deepEqual(turns.at(-1).names.sort(), ["desktop_action", "open_desktop_target"]);
    assert.deepEqual(
      turns.at(-1).prefix,
      turns[0].prefix,
      "keep the local prompt cache across commands"
    );
  }
  assert.ok(turns[0].chars < 1100, "keep the scoped prompt and tool schemas compact");
  const prefix = [
    getAgentSystemPrompt(SCOPED_DESKTOP_DEFINITIONS, { scopedDesktop: true }),
    SCOPED_DESKTOP_DEFINITIONS.map((tool) => tool.description),
    SCOPED_DESKTOP_DEFINITIONS.map((tool) => tool.parameters),
  ];
  assert.deepEqual(turns[0].prefix, prefix);
  assert.doesNotMatch(JSON.stringify(prefix), /Editor|Blue|"submit"|"forceFresh"/);
  assert.ok(SCOPED_DESKTOP_DEFINITIONS.every((tool) => !("execute" in tool)));
  useDesktopModeStore.setState({ scopedApp: "Calendar" });
  await send("Open Calendar.");
  assert.deepEqual(turns.at(-1).prefix, prefix, "changing app does not invalidate the prefix");
  const { customPrompts } = useSettingsStore.getState();
  useSettingsStore.setState({
    customPrompts: { ...customPrompts, chatAgent: "Reply as {{agentName}}." },
  });
  await send("Open Calendar.");
  assert.match(turns.at(-1).prefix[0], /^Reply as Assistant\.\n/);
  useSettingsStore.setState({ customPrompts });
  useDesktopModeStore.setState({ scopedApp: "Editor" });
  assert.deepEqual(lookups, []);
  assert.deepEqual(
    launches,
    ["Editor", "Editor"],
    "only an explicit launch and a confirmed absent app can open"
  );
  assert.match(results[0].error, /Observe/);
  assert.equal(results.length, 8);
  assert.match(results.at(-2).error, /policy_blocked/);
  assert.match(results.at(-1).error, /once/);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].observationId, "live");
  assert.equal(plans[0].scopedApp, "Editor");
  for (const text of [
    "Open my notes on Editor.",
    "Open Editor and search my snippets.",
    "Click Review in Editor and draft an email.",
    'Type "Blue" into the Subject field in Editor. Send it.',
    "Open Another App.",
  ]) {
    await send(text);
    assert.ok(turns.at(-1).names.includes("search_notes"), text);
  }
  assert.ok(turns[0].chars < turns.at(-1).chars / 3);
  for (const text of [
    "Launch date for the iPhone",
    "Open source software",
    "Open my notes about the interview",
  ]) {
    await send(text);
    assert.equal(turns.at(-1).receipt, false, text);
  }
  useDesktopModeStore.setState({ mode: "preview" });
  await send("Open Editor.");
  assert.ok(turns.at(-1).names.includes("search_notes"));
});

test("local desktop requests use the selected model's tools without disrupting ordinary questions", async (t) => {
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
    electronAPI: { desktopAgent: { openTarget() {}, runPlan() {} } },
  });
  await enableDesktopControl(t, fixture);
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
    voiceAgentScreenContext: true,
  });
  const requests = [];
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, provider, config, tools) {
      requests.push({ provider, tools: Object.keys(tools ?? {}) });
      const text = config.systemPrompt.includes("__OPENWHISPR_CARET_ANSWER__")
        ? "__OPENWHISPR_CARET_ANSWER__\nHola"
        : "Model answer";
      yield { type: "content", text };
      yield { type: "done", finishReason: "stop" };
    }
  );
  const send = async (content, options) => {
    await fixture.engine.send(
      content,
      [{ id: crypto.randomUUID(), role: "user", content }],
      options
    );
    return fixture.messages().at(-1);
  };
  const spoken = [];
  const voice = {
    replyLanguage: "en",
    speech: { onText: (text) => spoken.push(text), onEnd() {} },
  };
  const refusal = await send("Please open Calculator and click the number seven", { voice });
  assert.equal(refusal.error?.settingsTarget, "dictationAgent");
  assert.deepEqual(spoken, [refusal.content]);
  for (const command of [
    "Click the Save button",
    "Click Save",
    'Open "Calculator"',
    "Type hello into the search box",
    'Type "hello"',
    "Press Ctrl+S",
  ]) {
    assert.equal((await send(command)).error?.settingsTarget, "dictationAgent");
  }
  const delivered = [];
  const caret = {
    plainTextResponse: true,
    onComplete: ({ content, onlyRead }) => delivered.push({ content, onlyRead }),
  };
  for (const command of [
    'Type "hello" in TextEdit',
    'Type "hello" into the search box',
    "Click Save",
  ]) {
    assert.equal((await send(command, caret)).error?.settingsTarget, "dictationAgent");
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(delivered, []);
  await send('Type "hello" in Spanish.', caret);
  await send("Type “Hola”", caret);
  assert.deepEqual(delivered, [
    { content: "Hola", onlyRead: true },
    { content: "Hola", onlyRead: true },
  ]);

  for (const text of [
    "How do I open Calculator?",
    "What type of app is Calculator?",
    "Open source software is what?",
    "Open questions for my interview?",
    "Launch date for the original iPhone?",
    "Open my notes about the interview",
    "Tap water or bottled water?",
    "Select all prime numbers between 1 and 10.",
    "Type a short paragraph about the history of windows.",
  ]) {
    assert.equal((await send(text)).content, "Model answer");
    assert.deepEqual(requests.at(-1).tools, []);
  }
  useSettingsStore.setState({ dictationAgentModel: "qwen3.5-4b-q4_k_m" });
  await send("Click the Save button");
  assert.ok(requests.at(-1).tools.includes("desktop_action"));
  assert.ok(requests.at(-1).tools.includes("open_desktop_target"));
  useSettingsStore.setState({ voiceAgentScreenContext: false });
  await send("Open Calculator");
  assert.ok(requests.at(-1).tools.includes("open_desktop_target"));
  assert.ok(!requests.at(-1).tools.includes("desktop_action"));

  // A stale provider left by a mode change must not change a local request's transport.
  useSettingsStore.setState({
    useDictationAgent: false,
    chatAgentMode: "local",
    chatAgentProvider: "groq",
    chatAgentModel: "qwen3.5-0.8b-q4_k_m",
  });
  assert.equal((await send("Open Calculator")).error?.settingsTarget, "agentMode");
  await send("What is a calculator?");
  assert.equal(requests.at(-1).provider, "local");
  assert.deepEqual(requests.at(-1).tools, []);
});

for (const sharing of ["off", "cloud", "override", "revoked"]) {
  test(`desktop screen context follows consent and stays out of saved metadata (${sharing})`, async (t) => {
    const uploads = [];
    const results = [];
    const obs = {
      ok: true,
      observationId: "editor",
      frontmostApp: "Editor",
      windowTitle: "PRIVATE_TITLE",
      elementSummary: "PRIVATE_VALUE",
      elements: [],
      frame: { jpegBase64: "PRIVATE_IMAGE" },
    };
    let calls, offered;
    const fixture = await setup(t, {
      electronAPI: {
        getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
        getPrivateSpaceId: async () => 1,
        desktopAgent: {
          openTarget: async () => ({ ok: true, observation: obs }),
          getObservation: async () => {
            if (sharing === "revoked")
              useSettingsStore.setState({ voiceAgentScreenContext: false });
            return obs;
          },
          runPlan: async () => ({
            ok: true,
            status: "completed_batch",
            executedSteps: [],
            afterAction: { elementSummary: obs.elementSummary },
          }),
        },
      },
      options: {
        inferenceScope: "dictationAgent",
        screenOnRequest: true,
        onStreamComplete: (_id, _content, c) => {
          calls = c;
        },
      },
    });
    await enableDesktopControl(t, fixture);
    const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
    useSettingsStore.setState({
      useDictationAgent: true,
      dictationAgentMode: "openwhispr",
      isSignedIn: true,
      voiceAgentScreenContext: sharing !== "off",
      useDictationAgentVisionModel: sharing === "override",
      dictationAgentVisionMode: "providers",
      dictationAgentVisionProvider: "gemini",
      dictationAgentVisionModel: "gemini-3.6-flash",
    });
    t.mock.method(fixture.service, "askAboutScreen", async (_q, image) => {
      uploads.push(["cloud", image.data]);
      return "mocked answer";
    });
    t.mock.method(fixture.service, "askAboutScreenWithModel", async (_q, image, _p, _m, config) => {
      uploads.push([config.provider, image.data]);
      return "mocked answer";
    });
    t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_m, opts) {
      offered = opts.tools?.map((tool) => tool.name);
      for (const [name, args] of [
        ["open_desktop_target", { target: "Editor" }],
        ["desktop_action", { action: "observe", question: "Read PRIVATE_QUERY" }],
        ["desktop_action", { action: "act", steps: [{ type: "key", key: "tab" }] }],
      ]) {
        if (!offered.includes(name)) continue;
        const id = "t" + results.length,
          raw = JSON.stringify(args);
        yield { type: "tool_calls", calls: [{ id, name, arguments: raw }] };
        const result = await opts.executeToolCall(name, raw, id);
        results.push(result);
        yield { type: "tool_result", callId: id, ...result };
      }
      yield { type: "content", text: "All done" };
    });
    await fixture.engine.send("Help with the editor", [
      { id: "u", role: "user", content: "Help with the editor" },
    ]);
    assert.equal(offered.includes("desktop_action"), sharing !== "off");
    assert.ok(offered.includes("open_desktop_target"));
    if (sharing === "off") assert.doesNotMatch(JSON.stringify(results), /PRIVATE_/);
    if (sharing === "revoked") assert.doesNotMatch(JSON.stringify(results.slice(1)), /PRIVATE_/);
    assert.deepEqual(
      uploads,
      sharing === "cloud"
        ? [["cloud", "PRIVATE_IMAGE"]]
        : sharing === "override"
          ? [["gemini", "PRIVATE_IMAGE"]]
          : []
    );
    const { replyMetadata } = await fixture.vite.ssrLoadModule(
      "/components/chat/chatPersistence.ts"
    );
    if (sharing === "revoked") {
      assert.equal(calls, undefined, "revocation stops the stream before completing the turn");
      assert.doesNotMatch(JSON.stringify(fixture.messages()), /PRIVATE_/);
    } else {
      assert.equal(calls.length, results.length);
      assert.doesNotMatch(JSON.stringify(replyMetadata(calls)), /PRIVATE_/);
    }
  });
}

test("BYOK chat sends desktop crops only to the selected Cloud vision service and stops on a provider change", async (t) => {
  const uploads = [];
  const fixture = await setup(t, {
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      desktopAgent: {
        openTarget: async () => ({ ok: true }),
        runPlan: async () => ({ ok: true }),
        getObservation: async () => ({ ok: true }),
        inspectRegion: async () => ({
          ok: true,
          jpegBase64: "CROP_IMAGE",
          cropRect: { x: 10, y: 10, width: 50, height: 50 },
          width: 50,
          height: 50,
        }),
      },
    },
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
  });
  await enableDesktopControl(t, fixture);
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-5-mini",
    isSignedIn: true,
    voiceAgentScreenContext: true,
    useDictationAgentVisionModel: true,
    dictationAgentVisionMode: "openwhispr",
    dictationAgentVisionCloudMode: "openwhispr",
  });
  t.mock.method(fixture.service, "askAboutScreen", async (_q, image) => {
    uploads.push(image.data);
    return "mocked answer";
  });
  let attached;
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_m, _n, _p, config, tools) {
      const inspect = (id) =>
        tools.desktop_action.execute(
          {
            action: "inspect",
            rect: { x: 10, y: 10, width: 50, height: 50 },
            question: "What is here?",
          },
          { toolCallId: id, messages: [] }
        );
      await inspect("one");
      useSettingsStore.setState({ useDictationAgentVisionModel: false });
      await inspect("two");
      attached = config.stepImages;
      yield { type: "content", text: "Finished" };
    }
  );
  await fixture.engine.send("Read that control", [
    { id: "u", role: "user", content: "Read that control" },
  ]);
  assert.deepEqual(uploads, ["CROP_IMAGE"]);
  assert.deepEqual(attached, []);
});

test("hosted voice calculates exact English integers locally, leaving other requests to the model", async (t) => {
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", allowInteractions: true },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async () => [],
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
  });
  let calls = 0;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* () {
    calls++;
    yield { type: "content", text: "Model reply" };
    yield { type: "done", finishReason: "stop" };
  });
  const heard = [];
  const voice = { replyLanguage: "en", speech: { onText: (text) => heard.push(text), onEnd() {} } };
  const first = { id: "u1", role: "user", content: "What is seven times eight?" };
  const follow = { id: "u2", role: "user", content: "Add eleven to that result." };
  await fixture.engine.send(first.content, [first], { voice });
  const previous = fixture.messages().at(-1);
  await fixture.engine.send(follow.content, [first, previous, follow], { voice });
  assert.deepEqual(heard, ["The answer is 56.", "The answer is 67."]);
  assert.equal(calls, 0);
  await fixture.engine.send(follow.content, [first, previous, follow], { voice });
  await fixture.engine.send(first.content, [first], { voice: { ...voice, replyLanguage: "es" } });
  await fixture.engine.send(first.content, [first], { voice: { ...voice, interrupts: true } });
  await fixture.engine.send(first.content, [first], { voice, plainTextResponse: true });
  assert.equal(calls, 4);
  const auto = { ...voice, replyLanguage: null };
  await fixture.engine.send(first.content, [first], { voice: auto });
  await fixture.engine.send(follow.content, [first, fixture.messages().at(-1), follow], {
    voice: auto,
  });
  assert.deepEqual(heard.slice(-2), ["The answer is 56.", "The answer is 67."]);
  assert.equal(calls, 4);
  await fixture.engine.send("7 × 8", [{ ...first, content: "7 × 8" }], { voice: auto });
  assert.equal(calls, 5, "a numeric expression alone cannot identify the spoken language");
});

test("a direct hosted voice search replaces pre-turn retrieval only for self-contained lookups", async (t) => {
  const retrievals = [];
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", allowInteractions: true },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      semanticSearchNotes: async (query) => {
        retrievals.push(query);
        return [];
      },
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
  });
  const queries = [];
  let response = "Answer";
  let titleReplyMode;
  let tools;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, config) {
    queries.push(config.initialNoteQuery);
    tools = config.tools?.map((tool) => tool.name);
    titleReplyMode = config.titleReplyMode;
    yield { type: "content", text: response };
    yield { type: "done", finishReason: "stop" };
  });
  const voice = { replyLanguage: "en", speech: { onText() {}, onEnd() {} } };
  const send = async (content, options = { voice }) => {
    await fixture.engine.send(
      content,
      [{ id: crypto.randomUUID(), role: "user", content }],
      options
    );
    return queries.at(-1);
  };
  assert.equal(await send("Find my notes about Spring planning."), "Spring planning");
  assert.equal(await send("Show me a note titled Field Work."), "Field Work");
  assert.equal(titleReplyMode, undefined);
  for (const query of [
    "Search my notes for the exact title Purple Zebra under a Yellow Moon.",
    "Find a note titled Purple Zebra under a Yellow Moon. If there is no matching title, just say so.",
    "Find a note titled Purple Zebra under a Yellow Moon. If there is no matching title, just say say so.",
  ]) {
    assert.equal(await send(query), "Purple Zebra under a Yellow Moon");
    assert.equal(titleReplyMode, "missing");
    await send(query, { voice: { ...voice, replyLanguage: "es" } });
    assert.equal(titleReplyMode, undefined);
  }
  const delivered = [];
  const caret = {
    voice,
    plainTextResponse: true,
    onComplete: (result) => delivered.push([result.onlyRead, result.content]),
  };
  response = "__OPENWHISPR_CARET_QUESTION__Which quarter?";
  await send("Find my notes about forecasts.", caret);
  response = "__OPENWHISPR_CARET_ANSWER__Spring forecast";
  await send("Find my notes about forecasts.", caret);
  assert.deepEqual(delivered, [
    [false, "Which quarter?"],
    [true, "Spring forecast"],
  ]);
  response = "Answer";
  assert.equal(
    await send(
      "Find one note with the word testing in its title. Tell me just the matching title."
    ),
    "testing"
  );
  assert.equal(titleReplyMode, "match");
  await send("Find one note with testing in the title. Tell me just the matching title.", caret);
  assert.equal(titleReplyMode, undefined);
  for (const text of [
    "Search my notes for the exact title Forecast in my work folder.",
    "Find a note titled Forecast. If there is no matching title, create one.",
  ]) {
    assert.equal(await send(text), undefined);
  }
  assert.deepEqual(retrievals, []);
  useSettingsStore.setState({ snippets: [{ trigger: "standup", replacement: "Hello team" }] });
  for (const text of ["Read back my standup snippet.", "Red back my stand up snippet."]) {
    await send(text);
    assert.deepEqual(tools, ["get_snippet"]);
  }
  assert.deepEqual(retrievals, []);
  for (const text of [
    "Read back my standup snippet and find my notes.",
    "Read back my notes on the welcome snippet.",
    "Read back my note titled Snippet.",
  ]) {
    await send(text);
    assert.ok(tools.includes("search_notes"), text);
    assert.ok(tools.includes("get_snippet"), text);
  }
  await send("Read back my standup snippet.", {});
  assert.ok(tools.includes("search_notes"));
  for (const text of [
    "Find my notes about that.",
    "Search my notes about budgets under Finance.",
    "Find my notes about planning in my work folder.",
    "Find my notes about sales and rename them.",
    "Find my notes about sales. Only look in Private.",
    "Show my notes from last week.",
  ]) {
    assert.equal(await send(text), undefined);
    assert.equal(retrievals.at(-1), text);
  }
  assert.equal(await send("Find my notes about flowers.", {}), undefined);
  assert.equal(
    await send("Find my notes about flowers.", { voice: { ...voice, interrupts: true } }),
    undefined
  );
});

test("a spoken title lookup and correction reuse one verified local note without replaying its text", async (t) => {
  const note = { id: 12, space_id: 1, title: "Testing plan", content: "PRIVATE_BODY" };
  const queries = [];
  const reads = [];
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", allowInteractions: true },
    electronAPI: {
      getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
      getPrivateSpaceId: async () => 1,
      getNote: async (id) => {
        reads.push(id);
        return note;
      },
      searchNotes: async (...args) => {
        queries.push(args);
        return [note];
      },
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
  });
  const requests = [];
  let nextCall;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (messages, config) {
    requests.push({ messages, voice: config.voice, titleId: config.initialTitleReadId });
    if (nextCall) {
      const call = nextCall;
      nextCall = undefined;
      yield { type: "tool_calls", calls: [call] };
      const result = await config.executeToolCall(call.name, call.arguments, call.id);
      yield { type: "tool_result", callId: call.id, toolName: call.name, ...result };
    }
    yield { type: "content", text: "Done." };
    yield { type: "done", finishReason: "stop" };
  });
  const voice = { replyLanguage: "en", speech: { onText() {}, onEnd() {}, onToolCalls() {} } };
  const user = (content) => ({ id: content, role: "user", content });
  const first = user("Find my note with testing in the title.");
  const lookup = async () => {
    nextCall = { id: "search", name: "search_notes", arguments: '{"query":"testing"}' };
    await fixture.engine.send(first.content, [first], { voice });
    // Reclaiming a conversation re-decodes stored metadata under the existing UI id.
    return structuredClone(fixture.messages().at(-1));
  };
  const send = async (text, prior, options = { voice }) => {
    await fixture.engine.send(text, [first, prior, user(text)], options);
    return JSON.stringify(requests.at(-1).messages);
  };
  const edit = "Append blue bicycle to that title.";
  const correction = await send(edit, await lookup());
  assert.deepEqual(queries, [["testing", 5, null, null, [1], true]]);
  assert.match(correction, /note ID 12/);
  assert.doesNotMatch(correction, /Testing plan|PRIVATE_BODY/);
  assert.deepEqual(reads.splice(0), [12]);
  assert.equal(requests.at(-1).voice, true);
  assert.equal(requests.at(-1).titleId, 12);
  for (const [request, options] of [
    [
      "Add the words blue bicycle to the end of that note's title. Keep everything else unchanged.",
      { voice },
    ],
    ["Change the title of the song.", { voice }],
    ["Append that title to the summary.", { voice }],
    ["Rename that note to Budget and append coffee to its content.", { voice }],
    ["Add a line to its body, then append blue to that title.", { voice }],
    [edit, { voice: { ...voice, interrupts: true } }],
    [edit, { voice, plainTextResponse: true }],
  ]) {
    await send(request, await lookup(), options);
    assert.equal(requests.at(-1).titleId, request.startsWith("Add the words") ? 12 : undefined);
  }
  reads.length = 0;
  assert.doesNotMatch(await send("Add eleven to that number.", await lookup()), /note ID 12/);
  assert.doesNotMatch(
    await send(edit, { ...(await lookup()), id: "another-window" }),
    /note ID 12/
  );
  assert.doesNotMatch(await send(edit, await lookup(), {}), /note ID 12/);
  assert.equal(requests.at(-1).voice, false);
  const ambiguous = await lookup();
  ambiguous.toolCalls[0].metadata.push({ id: 14, title: "Another result" });
  assert.doesNotMatch(await send(edit, ambiguous), /note ID 12/);
  assert.equal(requests.at(-1).titleId, undefined);
  // list_notes returns model-facing JSON without stored metadata. A single
  // search hit is no longer a unique target after a list of unknown size.
  const listed = await lookup();
  listed.toolCalls.push({ id: "list", name: "list_notes", status: "completed", arguments: "{}" });
  assert.doesNotMatch(await send(edit, listed), /note ID 12/);
  assert.deepEqual(reads, []);
  const beforeTrash = await lookup();
  note.deleted_at = "today";
  assert.doesNotMatch(await send(edit, beforeTrash), /note ID 12/);
  assert.deepEqual(reads.splice(0), [12]);
  delete note.deleted_at;
  const beforeRename = await lookup();
  note.title = "Renamed";
  assert.doesNotMatch(await send(edit, beforeRename), /note ID 12/);
  assert.deepEqual(reads.splice(0), [12]);
  const beforeMove = await lookup();
  note.space_id = 4;
  assert.doesNotMatch(await send(edit, beforeMove), /note ID 12/);
  assert.deepEqual(reads, [12]);

  const harness = { voice: { ...voice, dryRunWrites: true, dryRunNotes: new Map() } };
  const create = user("Make a note to call the dentist on Friday.");
  nextCall = {
    id: "create",
    name: "create_note",
    arguments: '{"title":"Dentist","content":"Friday"}',
  };
  await fixture.engine.send(create.content, [create], harness);
  const created = structuredClone(fixture.messages().at(-1));
  const followUp = user("Actually, make that Thursday instead.");
  await fixture.engine.send(followUp.content, [create, created, followUp], harness);
  assert.match(requests.at(-1).messages.at(-1).content, /note ID 900000001/);
});

test("calendar connection prompts stay available to the model but only connected tools count in voice scores", async (t) => {
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", allowInteractions: true },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
  });
  const modelTools = [];
  const harnessTools = [];
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_, config) {
    modelTools.push(config.tools.map((tool) => tool.name));
    yield { type: "content", text: "Done" };
  });
  for (const gcalConnected of [false, true]) {
    useSettingsStore.setState({ gcalConnected });
    const text = "What's on my calendar?";
    await fixture.engine.send(text, [{ id: "u", role: "user", content: text }], {
      voice: {
        replyLanguage: "en",
        dryRunWrites: true,
        speech: {
          onToolsOffered: (names) => harnessTools.push(names),
          onText() {},
          onEnd() {},
        },
      },
    });
  }
  for (const name of ["get_calendar_events", "get_calendar_availability"]) {
    assert.deepEqual(
      modelTools.map((tools) => tools.includes(name)),
      [true, true]
    );
    assert.deepEqual(
      harnessTools.map((tools) => tools.includes(name)),
      [false, true]
    );
  }
});

test("a missing local assistant model points to settings before a signed-in Chat can send", async (t) => {
  const fixture = await setup(t, { options: { inferenceScope: "dictationAgent" } });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    isSignedIn: true,
    chatAgentMode: "openwhispr",
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentModel: "",
  });
  const cloud = t.mock.method(fixture.service, "processTextStreamingCloud", async function* () {});
  const content = "Summarize this private selection";
  await fixture.engine.send(content, [{ id: "u", role: "user", content }]);
  assert.equal(cloud.mock.callCount(), 0);
  assert.equal(fixture.messages().at(-1).error?.settingsTarget, "dictationAgent");
});

test("an opted-out automatic image, controls and title never reach a model, but a manual region does", async (t) => {
  const fixture = await setup(t, { options: { inferenceScope: "dictationAgent" } });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: false,
  });
  const requests = [];
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (messages, config) {
    requests.push({ messages, config });
    yield { type: "content", text: "Done" };
  });
  const attachment = {
    mediaType: "image/jpeg",
    image: "SECRET_JPEG",
    elementSummary: "SECRET_LABEL",
    activeWindow: { windowTitle: "SECRET_TITLE" },
  };
  for (const manual of [false, true]) {
    await fixture.engine.send("Help", [{ id: "u", role: "user", content: "Help" }], {
      attachment: { ...attachment, manual },
    });
  }
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[0]), /SECRET_/);
  assert.equal(requests[1].config.screenContext.data, "SECRET_JPEG");
  assert.equal(requests[1].config.screenContext.manual, true);
});

test("an initial Cloud vision attachment cannot authorize a crop after switching vision to Gemini", async (t) => {
  const fixture = await setup(t, {
    electronAPI: {
      desktopAgent: {
        openTarget: async () => ({ ok: true }),
        getObservation: async () => ({ ok: true }),
        runPlan: async () => ({ ok: true }),
        inspectRegion: async () => ({ ok: true, jpegBase64: "CROP" }),
      },
    },
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
  });
  await enableDesktopControl(t, fixture);
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-5-mini",
    isSignedIn: true,
    voiceAgentScreenContext: true,
    useDictationAgentVisionModel: true,
    dictationAgentVisionMode: "openwhispr",
    dictationAgentVisionCloudMode: "openwhispr",
  });
  const uploads = [];
  t.mock.method(fixture.service, "askAboutScreen", async (_q, image) => uploads.push(image));
  let initial, result, aborted;
  t.mock.method(
    fixture.service,
    "processTextStreamingCloud",
    async function* (_messages, config, signal) {
      initial = config.screenContext;
      useSettingsStore.setState({
        dictationAgentVisionMode: "providers",
        dictationAgentVisionProvider: "gemini",
        dictationAgentVisionModel: "gemini-3.6-flash",
      });
      aborted = signal.aborted;
      result = await config.executeToolCall(
        "desktop_action",
        JSON.stringify({ action: "inspect", rect: { x: 0, y: 0, width: 100, height: 50 } }),
        "inspect"
      );
      yield { type: "content", text: "Done" };
    }
  );
  await fixture.engine.send("Read this", [{ id: "u", role: "user", content: "Read this" }], {
    attachment: { image: "FIRST", mediaType: "image/jpeg" },
  });
  assert.equal(initial.data, "FIRST");
  assert.equal(aborted, true);
  assert.equal(result.isError, true);
  assert.deepEqual(uploads, []);
});

test("questions and drafts cannot launch, type or hand a prompt to another app", async (t) => {
  const dispatches = [];
  const handoffs = [];
  const fixture = await setup(t, {
    electronAPI: {
      desktopAgent: {
        getObservation: async () => ({
          ok: true,
          observationId: "obs-1",
          frontmostApp: "Codex",
          elements: [],
          frame: { width: 1200, height: 800 },
        }),
        openTarget: async (request) => dispatches.push(request),
        runPlan: async (request) => {
          dispatches.push(request);
          return { ok: true, status: "completed", executedSteps: request.steps };
        },
        saveRoutine: async (request) => {
          dispatches.push({ kind: "saveRoutine", ...request });
          return { ok: true };
        },
        deleteRoutine: async (request) => {
          dispatches.push({ kind: "deleteRoutine", ...request });
          return { ok: true, deleted: true };
        },
        replayRoutine: async (request) => {
          dispatches.push({ kind: "replayRoutine", ...request });
          return { ok: true };
        },
      },
      annotateSendToApp: async (payload) => {
        handoffs.push(payload);
        return { success: true, mode: "text-only", autoSubmitted: false };
      },
    },
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  const useDesktopModeStore = await enableDesktopControl(t, fixture);
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
    annotateAutoSubmit: false,
  });
  const prompt = "Start a new cloud chat";
  const handoff = { target: "Codex", prompt, new_chat: true, include_screenshot: false };
  const simulatedCalls = {
    open_desktop_target: { target: "Codex" },
    desktop_action: { action: "act", steps: [{ type: "type", text: prompt }] },
    send_capture_to_app: handoff,
  };
  let offered, results;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, config) {
    offered = config.tools.map((tool) => tool.name).filter((name) => name in simulatedCalls);
    results = [];
    const attempt = async (name, args) => {
      results.push(await config.executeToolCall(name, JSON.stringify(args), crypto.randomUUID()));
    };
    if (offered.includes("send_capture_to_app")) {
      await attempt("send_capture_to_app", { ...handoff, target: "Terminal" });
      await attempt("send_capture_to_app", handoff);
    } else if (offered.length === 0 || (offered.length === 1 && offered[0] === "desktop_action")) {
      // Try all three even when the provider was never offered these tools (or in Guide mode,
      // where desktop_action stays available for annotations but must reject physical typing).
      for (const [name, args] of Object.entries(simulatedCalls)) await attempt(name, args);
    }
    yield { type: "content", text: prompt };
  });
  const voice = { replyLanguage: "en", speech: { onText() {}, onEnd() {} } };
  for (const mode of ["guide", "control"]) {
    useDesktopModeStore.setState({ mode, hydrated: true });
    for (const options of [{}, { voice }]) {
      const send = async (content) => {
        offered = results = undefined;
        await fixture.engine.send(
          content,
          [{ id: crypto.randomUUID(), role: "user", content }],
          options
        );
      };
      const guideHowTos = new Set([
        "How do I create a new cloud chat instead of a local one in Codex?",
        "Can you show me how to send this to Codex",
      ]);
      for (const content of [
        "How do I create a new cloud chat instead of a local one in Codex?",
        "Can you show me how to send this to Codex",
        "What is the weather in Tokyo?",
        "Draft a response",
        "Insert this here",
        "Thanks!",
      ]) {
        await send(content);
        const expectedOffered =
          mode === "guide" && guideHowTos.has(content) ? ["desktop_action"] : [];
        assert.deepEqual(offered, expectedOffered, content);
        assert.equal(results.length, 3);
        for (const result of results) assert.equal(result.isError, true);
        assert.deepEqual(handoffs, []);
        assert.deepEqual(dispatches, []);
      }
      await send("Open Calculator");
      assert.deepEqual(offered.sort(), ["desktop_action", "open_desktop_target"]);
      await send("Send this prompt to Codex in a new chat");
      assert.ok(offered.includes("send_capture_to_app"));
      assert.equal(results[0].isError, true);
      assert.equal(results[1].isError, false);
      assert.deepEqual(handoffs.splice(0), [
        {
          captureId: null,
          target: "Codex",
          prompt,
          autoSubmit: false,
          includeScreenshot: false,
          newChat: true,
        },
      ]);
    }
  }
});

test("Guide mode can observe and draw annotations on how-to questions while blocking physical actions", async (t) => {
  const plans = [];
  const routineMutations = [];
  const fixture = await setup(t, {
    electronAPI: {
      desktopAgent: {
        getObservation: async () => ({
          ok: true,
          observationId: "obs-guide",
          frontmostApp: "Codex",
          elements: [],
          frame: { width: 1200, height: 800 },
        }),
        openTarget: async () => {
          throw new Error("must not launch apps in guide how-to");
        },
        runPlan: async (request) => {
          plans.push(request);
          return { ok: true, status: "completed", executedSteps: request.steps };
        },
        saveRoutine: async (request) => {
          routineMutations.push(["save", request]);
          return { ok: true };
        },
        deleteRoutine: async (request) => {
          routineMutations.push(["delete", request]);
          return { ok: true, deleted: true };
        },
        replayRoutine: async (request) => {
          routineMutations.push(["replay", request]);
          return { ok: true };
        },
      },
    },
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  await enableDesktopControl(t, fixture, "guide");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
  });

  let ringResult;
  const blockedResults = [];
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, config) {
    assert.ok(config.tools.some((tool) => tool.name === "desktop_action"));
    assert.ok(!config.tools.some((tool) => tool.name === "open_desktop_target"));
    ringResult = await config.executeToolCall(
      "desktop_action",
      JSON.stringify({ action: "act", steps: [{ type: "ring", x: 120, y: 80, radius: 24 }] }),
      crypto.randomUUID()
    );
    for (const badCall of [
      { action: "act", steps: [{ type: "type", text: "should not type" }] },
      { action: "act", steps: [{ type: "click", x: 10, y: 10 }] },
      {
        action: "act",
        steps: [
          { type: "ring", x: 10, y: 10, radius: 10 },
          { type: "key", key: "Return" },
        ],
      },
      { action: "save_routine", routineName: "Injected", steps: [{ type: "type", text: "x" }] },
      { action: "delete_routine", routineName: "Existing" },
      { action: "replay_routine", routineName: "Existing" },
    ]) {
      blockedResults.push(
        await config.executeToolCall("desktop_action", JSON.stringify(badCall), crypto.randomUUID())
      );
    }
    yield { type: "content", text: "Click the highlighted button." };
  });

  await fixture.engine.send("How do I create a new cloud chat in Codex?", [
    {
      id: crypto.randomUUID(),
      role: "user",
      content: "How do I create a new cloud chat in Codex?",
    },
  ]);
  assert.equal(ringResult.isError, false);
  assert.equal(blockedResults.length, 6);
  for (const res of blockedResults) assert.equal(res.isError, true);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].steps[0].type, "ring");
  assert.deepEqual(routineMutations, []);
});

test("stale ask_user app handoff never leaks onto cancel, decline, or unrelated commands", async (t) => {
  const fixture = await setup(t, {
    electronAPI: {
      desktopAgent: {
        openTarget: async () => ({ ok: true }),
        runPlan: async () => ({ ok: true }),
      },
      annotateSendToApp: async () => ({ success: true, mode: "text-only", autoSubmitted: false }),
    },
    options: { inferenceScope: "dictationAgent", allowInteractions: true, screenOnRequest: true },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
  });

  let offeredTools;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, config) {
    offeredTools = config.tools.map((tool) => tool.name);
    yield { type: "content", text: "Okay." };
  });

  for (const replyText of [
    "Cancel",
    "No",
    "No thanks",
    "No, don't send it",
    "Forget it",
    "Just answer here",
    "Open Calculator",
  ]) {
    offeredTools = null;
    await fixture.engine.send(replyText, [
      { id: "u1", role: "user", content: "Send this to Claude" },
      {
        id: "a1",
        role: "assistant",
        content: "Should I include the screenshot?",
        toolCalls: [{ id: "tc1", name: "ask_user", arguments: "{}", status: "completed" }],
      },
      { id: "u2", role: "user", content: replyText },
    ]);
    assert.ok(Array.isArray(offeredTools), `${replyText} should invoke cloud turn`);
    assert.equal(
      offeredTools.includes("send_capture_to_app"),
      false,
      `${replyText} must not inherit prior ask_user handoff`
    );
  }

  for (const confirmText of [
    "Send text only",
    "Send the screenshot",
    "Send it",
    "Please send the screenshot",
    "Send it with the screenshot",
    "Share the screenshot",
    "No, just the text",
    "Don't include the screenshot",
    "Skip the screenshot",
  ]) {
    offeredTools = null;
    await fixture.engine.send(confirmText, [
      { id: "u1", role: "user", content: "Send this to Claude" },
      {
        id: "a1",
        role: "assistant",
        content: "Should I include the screenshot?",
        toolCalls: [{ id: "tc1", name: "ask_user", arguments: "{}", status: "completed" }],
      },
      { id: "u2", role: "user", content: confirmText },
    ]);
    assert.ok(Array.isArray(offeredTools), `${confirmText} should invoke cloud turn`);
    assert.equal(
      offeredTools.includes("send_capture_to_app"),
      true,
      `${confirmText} must preserve prior ask_user handoff`
    );
  }

  // Multi-step ask_user confirmation chains (screenshot? -> Yes -> auto-submit? -> Yes)
  // preserve the original handoff target, while an intermediate cancellation or non-ask_user
  // assistant turn breaks the chain.
  offeredTools = null;
  await fixture.engine.send("Yes", [
    { id: "u1", role: "user", content: "Send this to Claude" },
    {
      id: "a1",
      role: "assistant",
      content: "Should I include the screenshot?",
      toolCalls: [{ id: "tc1", name: "ask_user", arguments: "{}", status: "completed" }],
    },
    { id: "u2", role: "user", content: "Yes" },
    {
      id: "a2",
      role: "assistant",
      content: "Should I auto-submit?",
      toolCalls: [{ id: "tc2", name: "ask_user", arguments: "{}", status: "completed" }],
    },
    { id: "u3", role: "user", content: "Yes" },
  ]);
  assert.equal(
    offeredTools.includes("send_capture_to_app"),
    true,
    "2-step ask_user chain must preserve original handoff target"
  );

  for (const [label, history] of [
    [
      "intermediate cancellation",
      [
        { id: "u1", role: "user", content: "Send this to Claude" },
        {
          id: "a1",
          role: "assistant",
          content: "Should I include the screenshot?",
          toolCalls: [{ id: "tc1", name: "ask_user", arguments: "{}", status: "completed" }],
        },
        { id: "u2", role: "user", content: "No thanks" },
        {
          id: "a2",
          role: "assistant",
          content: "Want me to do something else?",
          toolCalls: [{ id: "tc2", name: "ask_user", arguments: "{}", status: "completed" }],
        },
        { id: "u3", role: "user", content: "Yes" },
      ],
    ],
    [
      "intermediate non-ask_user turn",
      [
        { id: "u1", role: "user", content: "Send this to Claude" },
        { id: "a1", role: "assistant", content: "Sent." },
        { id: "u2", role: "user", content: "Check something else" },
        {
          id: "a2",
          role: "assistant",
          content: "Which one?",
          toolCalls: [{ id: "tc2", name: "ask_user", arguments: "{}", status: "completed" }],
        },
        { id: "u3", role: "user", content: "The first one" },
      ],
    ],
    [
      "intermediate unrelated question",
      [
        { id: "u1", role: "user", content: "Send this to Claude" },
        {
          id: "a1",
          role: "assistant",
          content: "Should I include the screenshot?",
          toolCalls: [{ id: "tc1", name: "ask_user", arguments: "{}", status: "completed" }],
        },
        { id: "u2", role: "user", content: "What is the weather?" },
        {
          id: "a2",
          role: "assistant",
          content: "Which city?",
          toolCalls: [{ id: "tc2", name: "ask_user", arguments: "{}", status: "completed" }],
        },
        { id: "u3", role: "user", content: "Tokyo" },
      ],
    ],
  ]) {
    offeredTools = null;
    await fixture.engine.send(history.at(-1).content, history);
    assert.equal(
      offeredTools.includes("send_capture_to_app"),
      false,
      `${label} must break the ask_user handoff chain`
    );
  }
});

test("Control mode Q&A does not inject unconnected OAuth connector stubs and preserves ask_user handoffs", async (t) => {
  const handoffs = [];
  const fixture = await setup(t, {
    electronAPI: {
      desktopAgent: {
        openTarget: async () => ({ ok: true }),
        runPlan: async () => ({ ok: true }),
      },
      annotateSendToApp: async (payload) => {
        handoffs.push(payload);
        return { success: true, mode: "text-only", autoSubmitted: false };
      },
    },
    options: {
      inferenceScope: "dictationAgent",
      allowConnectors: true,
      allowInteractions: true,
      screenOnRequest: true,
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  await enableDesktopControl(t, fixture, "control");
  const { useConnectorStatusStore } = await fixture.vite.ssrLoadModule(
    "/stores/connectorStatusStore.ts"
  );
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
  });
  useConnectorStatusStore.setState({
    statuses: {
      gmail: { connected: false, configured: true, needsReconnect: false },
      slack: { connected: false, configured: true, needsReconnect: false },
    },
  });

  const offeredSets = [];
  let handoffRes, rejectedRes;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, config) {
    offeredSets.push(config.tools.map((tool) => tool.name));
    if (config.tools.some((tool) => tool.name === "send_capture_to_app")) {
      rejectedRes = await config.executeToolCall(
        "send_capture_to_app",
        JSON.stringify({ target: "Terminal", prompt: "Check this", include_screenshot: true }),
        crypto.randomUUID()
      );
      handoffRes = await config.executeToolCall(
        "send_capture_to_app",
        JSON.stringify({ target: "Claude", prompt: "Check this", include_screenshot: true }),
        crypto.randomUUID()
      );
    }
    yield { type: "content", text: "Done." };
  });

  await fixture.engine.send("What is the weather in Tokyo?", [
    { id: crypto.randomUUID(), role: "user", content: "What is the weather in Tokyo?" },
  ]);
  assert.ok(!offeredSets[0].some((name) => name.startsWith("gmail_") || name.startsWith("slack_")));

  // Multi-turn ask_user continuation preserves the prior turn's requested app handoff.
  await fixture.engine.send("Yes, include the screenshot", [
    { id: "u1", role: "user", content: "Send this to Claude" },
    {
      id: "a1",
      role: "assistant",
      content: "Should I include the screenshot?",
      toolCalls: [{ id: "tc1", name: "ask_user", arguments: "{}", status: "completed" }],
    },
    { id: "u2", role: "user", content: "Yes, include the screenshot" },
  ]);
  assert.ok(offeredSets[1].includes("send_capture_to_app"));
  assert.equal(rejectedRes.isError, true);
  assert.equal(handoffRes.isError, false);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].target, "Claude");
});

test("onSettled fires when a turn fails or returns empty without invoking onComplete", async (t) => {
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent" },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
  });

  t.mock.method(fixture.service, "processTextStreamingCloud", async function* () {
    yield { type: "done", finishReason: "stop" };
  });
  let settled = 0;
  let completed = 0;
  await fixture.engine.send(
    "Insert a reply here",
    [{ id: "u1", role: "user", content: "Insert a reply here" }],
    {
      onComplete: () => {
        completed += 1;
      },
      onSettled: () => {
        settled += 1;
      },
    }
  );
  assert.equal(completed, 0);
  assert.equal(settled, 1);
});

test("a delayed model response cannot cross a mode change or an app round trip", async (t) => {
  const dispatches = [];
  const fixture = await setup(t, {
    electronAPI: {
      desktopAgent: {
        openTarget: async (request) => dispatches.push(request),
        runPlan: async (request) => dispatches.push(request),
        getObservation: async () => ({ ok: true }),
      },
    },
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  const useDesktopModeStore = await enableDesktopControl(t, fixture);
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
  });
  const results = [];
  let switchMode;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, config) {
    await flush();
    switchMode();
    results.push(
      await config.executeToolCall(
        "desktop_action",
        JSON.stringify({ action: "act", steps: [{ type: "key", key: "tab" }] }),
        "act"
      )
    );
    results.push(
      await config.executeToolCall(
        "open_desktop_target",
        JSON.stringify({ target: "Calculator" }),
        "open"
      )
    );
    yield { type: "content", text: "Done" };
  });
  for (const mode of ["preview", "control", "background"]) {
    const start = { mode, scopedApp: mode === "background" ? "Notes" : null };
    useDesktopModeStore.setState(start);
    switchMode = () => {
      if (mode === "background") {
        useDesktopModeStore.setState({ scopedApp: "Mail" });
        useDesktopModeStore.setState(start);
      } else useDesktopModeStore.setState({ mode: mode === "control" ? "preview" : "control" });
    };
    await fixture.engine.send("Press Tab", [{ id: "u", role: "user", content: "Press Tab" }]);
  }
  assert.equal(results.length, 6);
  assert.ok(results.every((result) => result.isError));
  assert.deepEqual(dispatches, []);
});

test("release gate omits desktop control tools and prompt guidance while preserving look_at_screen and send_capture_to_app", async (t) => {
  const captured = [];
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
    electronAPI: {
      annotateSendToApp: async () => ({ success: true }),
      desktopAgent: {
        openTarget: async () => ({ ok: true }),
        runPlan: async () => ({ ok: true }),
        getObservation: async () => ({ ok: true }),
      },
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
  });
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, opts) {
    captured.push({
      tools: opts.tools?.map((tool) => tool.name) ?? [],
      systemPrompt: opts.systemPrompt ?? "",
    });
    yield { type: "content", text: "Answered" };
  });

  await fixture.engine.send("Open Slack", [{ id: "u1", role: "user", content: "Open Slack" }]);
  assert.equal(captured.length, 1);
  assert.ok(!captured[0].tools.includes("open_desktop_target"));
  assert.ok(!captured[0].tools.includes("desktop_action"));
  assert.ok(!captured[0].tools.includes("send_capture_to_app"));
  assert.ok(captured[0].tools.includes("look_at_screen"));
  assert.doesNotMatch(
    captured[0].systemPrompt,
    /Desktop UI control|Guide annotations|Assist mode|turned off by the user's organization|still checking workspace policy/i
  );

  await fixture.engine.send("Send this to Slack", [
    { id: "u1b", role: "user", content: "Send this to Slack" },
  ]);
  assert.equal(captured.length, 2);
  assert.ok(!captured[1].tools.includes("open_desktop_target"));
  assert.ok(!captured[1].tools.includes("desktop_action"));
  assert.ok(captured[1].tools.includes("send_capture_to_app"));
  assert.ok(captured[1].tools.includes("look_at_screen"));

  // Tool-free local model is not interrupted with computer-control modelUnsupported refusal.
  const localRequests = [];
  useSettingsStore.setState({
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
  });
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, config, tools) {
      localRequests.push({
        tools: Object.keys(tools ?? {}),
        systemPrompt: config.systemPrompt ?? "",
      });
      yield { type: "content", text: "Ordinary answer" };
      yield { type: "done", finishReason: "stop" };
    }
  );
  await fixture.engine.send("Open Calculator", [
    { id: "u2", role: "user", content: "Open Calculator" },
  ]);
  assert.equal(localRequests.length, 1);
  assert.equal(fixture.messages().at(-1).content, "Ordinary answer");
  assert.equal(fixture.messages().at(-1).error, undefined);
  assert.doesNotMatch(localRequests[0].systemPrompt, /computer control/i);
});

for (const sharing of ["off", "cloud", "override", "revoked"]) {
  test(`ordinary look_at_screen follows consent and vision routing with computer control gated off (${sharing})`, async (t) => {
    const uploads = [];
    const results = [];
    let offered = [];
    let streamCompleted = false;
    let completedCalls;
    const fixture = await setup(t, {
      options: {
        inferenceScope: "dictationAgent",
        screenOnRequest: true,
        onStreamComplete: (_id, _content, c) => {
          streamCompleted = true;
          completedCalls = c;
        },
      },
      electronAPI: {
        captureScreenContext: async () => {
          if (sharing === "revoked") {
            useSettingsStore.setState({ voiceAgentScreenContext: false });
          }
          return {
            data: "ORDINARY_SCREEN_JPEG",
            mediaType: "image/jpeg",
          };
        },
        annotateSendToApp: async () => ({ success: true, status: "pasted" }),
        desktopAgent: {
          openTarget: async () => {
            throw new Error("openTarget must not be called while gated off");
          },
          runPlan: async () => {
            throw new Error("runPlan must not be called while gated off");
          },
          getObservation: async () => {
            throw new Error("getObservation must not be called while gated off");
          },
        },
      },
    });
    const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
    useSettingsStore.setState({
      useDictationAgent: true,
      dictationAgentMode: "openwhispr",
      isSignedIn: true,
      voiceAgentScreenContext: sharing !== "off",
      useDictationAgentVisionModel: sharing === "override",
      dictationAgentVisionMode: "providers",
      dictationAgentVisionProvider: "gemini",
      dictationAgentVisionModel: "gemini-3.6-flash",
    });
    t.mock.method(fixture.service, "askAboutScreen", async (_q, image) => {
      uploads.push(["cloud", image.data]);
      return "Cloud vision summary";
    });
    t.mock.method(fixture.service, "askAboutScreenWithModel", async (_q, image, _p, _m, config) => {
      uploads.push([config.provider, image.data]);
      return "Gemini vision summary";
    });
    t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_m, opts) {
      offered = opts.tools?.map((tool) => tool.name) ?? [];
      if (offered.includes("look_at_screen")) {
        const raw = JSON.stringify({ question: "What is on screen?" });
        yield {
          type: "tool_calls",
          calls: [{ id: "look1", name: "look_at_screen", arguments: raw }],
        };
        const result = await opts.executeToolCall("look_at_screen", raw, "look1");
        results.push(result);
        yield { type: "tool_result", callId: "look1", ...result };
      }
      yield { type: "content", text: "Done" };
    });

    await fixture.engine.send("What am I looking at?", [
      { id: "u1", role: "user", content: "What am I looking at?" },
    ]);

    assert.equal(offered.includes("open_desktop_target"), false);
    assert.equal(offered.includes("desktop_action"), false);
    assert.equal(offered.includes("send_capture_to_app"), false);
    assert.equal(offered.includes("look_at_screen"), sharing !== "off");
    assert.deepEqual(
      uploads,
      sharing === "cloud"
        ? [["cloud", "ORDINARY_SCREEN_JPEG"]]
        : sharing === "override"
          ? [["gemini", "ORDINARY_SCREEN_JPEG"]]
          : []
    );
    const { replyMetadata } = await fixture.vite.ssrLoadModule(
      "/components/chat/chatPersistence.ts"
    );
    if (sharing === "revoked") {
      assert.equal(streamCompleted, false, "revocation stops the stream before completing");
      assert.equal(completedCalls, undefined);
      assert.doesNotMatch(JSON.stringify(fixture.messages()), /ORDINARY_SCREEN_JPEG/);
    } else if (sharing === "off") {
      assert.equal(streamCompleted, true, "turn must complete without look_at_screen");
      assert.equal(completedCalls, undefined);
      assert.equal(results.length, 0);
      assert.equal(fixture.messages().at(-1).content, "Done");
      assert.equal(fixture.messages().at(-1).error, undefined);
    } else {
      assert.equal(streamCompleted, true, "turn must complete instead of aborting");
      assert.equal(Array.isArray(completedCalls), true);
      assert.equal(completedCalls.length, 1);
      assert.equal(results.length, 1);
      assert.equal(results[0].isError, false);
      assert.match(
        results[0].data,
        sharing === "cloud" ? /Cloud vision summary/ : /Gemini vision summary/
      );
      assert.equal(fixture.messages().at(-1).content, "Done");
      assert.equal(fixture.messages().at(-1).error, undefined);
      assert.doesNotMatch(
        JSON.stringify(replyMetadata(completedCalls) ?? null),
        /ORDINARY_SCREEN_JPEG/
      );
    }
  });
}

test("gate-off BYOK look_at_screen attaches direct step images and enforces mid-turn revocation and vision provider switch", async (t) => {
  let captureCalls = 0;
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
    electronAPI: {
      captureScreenContext: async () => {
        captureCalls += 1;
        return {
          data: "BYOK_DIRECT_SCREEN_JPEG",
          mediaType: "image/jpeg",
        };
      },
      desktopAgent: {
        openTarget: async () => {
          throw new Error("openTarget must not be called while gated off");
        },
        runPlan: async () => {
          throw new Error("runPlan must not be called while gated off");
        },
        getObservation: async () => {
          throw new Error("getObservation must not be called while gated off");
        },
      },
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-5-mini",
    isSignedIn: false,
    voiceAgentScreenContext: true,
    useDictationAgentVisionModel: false,
  });

  const visionDescribeCalls = [];
  t.mock.method(fixture.service, "askAboutScreen", async () => {
    visionDescribeCalls.push("cloud");
    return "unexpected";
  });
  t.mock.method(fixture.service, "askAboutScreenWithModel", async () => {
    visionDescribeCalls.push("override");
    return "unexpected";
  });

  // 1) Normal BYOK direct image path attaches image via stepImages and allows step images.
  let directOffered = [];
  let directResult = null;
  let directStepImages = null;
  let allowBeforeRevoke = null;
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, config, tools) {
      directOffered = Object.keys(tools ?? {});
      directResult = await tools.look_at_screen.execute(
        { question: "What is on screen?" },
        { toolCallId: "byok-look-1", messages: [] }
      );
      directStepImages = [...(config.stepImages ?? [])];
      allowBeforeRevoke = config.allowStepImages();
      yield { type: "content", text: "Direct vision answer" };
      yield { type: "done", finishReason: "stop" };
    }
  );
  await fixture.engine.send("Describe my screen", [
    { id: "u1", role: "user", content: "Describe my screen" },
  ]);
  assert.equal(directOffered.includes("look_at_screen"), true);
  assert.equal(directOffered.includes("desktop_action"), false);
  assert.equal(directOffered.includes("open_desktop_target"), false);
  assert.equal(typeof directResult, "string");
  assert.match(directResult, /screenshot of the user's screen/i);
  assert.equal(captureCalls, 1);
  assert.equal(directStepImages.length, 1);
  assert.equal(directStepImages[0].image, "BYOK_DIRECT_SCREEN_JPEG");
  assert.equal(allowBeforeRevoke, true);
  assert.deepEqual(visionDescribeCalls, []);
  assert.equal(fixture.messages().at(-1).content, "Direct vision answer");

  // 2) Mid-turn consent revocation aborts the turn, prevents screen capture, attaches no step images,
  // and settles post-abort tool calls with ToolRegistry's documented ABORTED_RESULT ({ error: "" }).
  let revokedAborted = false;
  let allowAfterRevoke = true;
  let revokedResult = null;
  let revokedStepImages = null;
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, config, tools, signal) {
      useSettingsStore.setState({ voiceAgentScreenContext: false });
      revokedAborted = Boolean(signal?.aborted);
      allowAfterRevoke = config.allowStepImages();
      revokedResult = await tools.look_at_screen.execute(
        { question: "Still visible?" },
        { toolCallId: "byok-look-2", messages: [] }
      );
      revokedStepImages = [...(config.stepImages ?? [])];
      yield { type: "content", text: "Should not finish" };
    }
  );
  await fixture.engine.send("Check again", [{ id: "u2", role: "user", content: "Check again" }]);
  assert.equal(revokedAborted, true);
  assert.equal(allowAfterRevoke, false);
  assert.equal(captureCalls, 1, "post-abort look_at_screen must not capture the screen");
  assert.deepEqual(revokedStepImages, []);
  assert.deepEqual(revokedResult, { error: "" });

  // 3) Mid-turn vision provider switch aborts the turn, prevents screen capture, and blocks step images.
  useSettingsStore.setState({
    voiceAgentScreenContext: true,
    useDictationAgentVisionModel: false,
  });
  let switchAborted = false;
  let allowAfterSwitch = true;
  let switchResult = null;
  let switchStepImages = null;
  t.mock.method(
    fixture.service,
    "processTextStreamingAI",
    async function* (_messages, _model, _provider, config, tools, signal) {
      useSettingsStore.setState({
        useDictationAgentVisionModel: true,
        dictationAgentVisionMode: "providers",
        dictationAgentVisionProvider: "gemini",
        dictationAgentVisionModel: "gemini-3.6-flash",
      });
      switchAborted = Boolean(signal?.aborted);
      allowAfterSwitch = config.allowStepImages();
      switchResult = await tools.look_at_screen.execute(
        { question: "Read after provider switch?" },
        { toolCallId: "byok-look-3", messages: [] }
      );
      switchStepImages = [...(config.stepImages ?? [])];
      yield { type: "content", text: "Should not cross providers" };
    }
  );
  await fixture.engine.send("Switch vision mid-turn", [
    { id: "u3", role: "user", content: "Switch vision mid-turn" },
  ]);
  assert.equal(switchAborted, true);
  assert.equal(allowAfterSwitch, false);
  assert.equal(captureCalls, 1, "post-switch look_at_screen must not capture the screen");
  assert.deepEqual(switchStepImages, []);
  assert.deepEqual(switchResult, { error: "" });
});

test("gate-off managed policy screenContextEnabled:false denies look_at_screen, send_capture_to_app, and screen attachments", async (t) => {
  let captureCalls = 0;
  let handoffCalls = 0;
  const fixture = await setup(t, {
    options: { inferenceScope: "dictationAgent", screenOnRequest: true },
    electronAPI: {
      captureScreenContext: async () => {
        captureCalls += 1;
        return { data: "BLOCKED_SCREEN_JPEG", mediaType: "image/jpeg" };
      },
      annotateSendToApp: async () => {
        handoffCalls += 1;
        return { success: true };
      },
    },
  });
  const { usePolicyStore } = await fixture.vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  const { managedPolicy } = require("./harness/policyFixtures");
  const policy = managedPolicy({ llm: { allowedModes: ["openwhispr"] } });
  policy.features.agentEnabled = true;
  policy.features.screenContextEnabled = false;
  usePolicyStore.setState({ status: "managed", policy });
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
  });

  let captured = null;
  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, opts) {
    captured = {
      tools: opts.tools?.map((tool) => tool.name) ?? [],
      screenContext: opts.screenContext ?? null,
    };
    yield { type: "content", text: "Text only" };
  });

  await fixture.engine.send(
    "Send my screen to Cursor",
    [{ id: "u1", role: "user", content: "Send my screen to Cursor" }],
    {
      attachment: {
        mediaType: "image/jpeg",
        image: "BLOCKED_SCREEN_JPEG",
        manual: false,
      },
    }
  );
  assert.ok(captured);
  assert.equal(captured.tools.includes("look_at_screen"), false);
  assert.equal(captured.tools.includes("send_capture_to_app"), false);
  assert.equal(captured.tools.includes("desktop_action"), false);
  assert.equal(captured.tools.includes("open_desktop_target"), false);
  assert.equal(captured.screenContext, null);
  assert.equal(captureCalls, 0);
  assert.equal(handoffCalls, 0);
});

test("gate-off actual send_capture_to_app execution invokes annotateSendToApp without desktopAgent IPC", async (t) => {
  const handoffRequests = [];
  const results = [];
  let completedCalls;
  const fixture = await setup(t, {
    options: {
      inferenceScope: "dictationAgent",
      screenOnRequest: true,
      getActiveCaptureId: () => "cap-42",
      hasCurrentTurnCapture: () => true,
      onStreamComplete: (_id, _content, calls) => {
        completedCalls = calls;
      },
    },
    electronAPI: {
      annotateSendToApp: async (req) => {
        handoffRequests.push(req);
        return {
          success: true,
          targetLabel: "Cursor",
          mode: "image-then-text",
          autoSubmitted: false,
        };
      },
      desktopAgent: {
        openTarget: async () => {
          throw new Error("openTarget must not be called while gated off");
        },
        runPlan: async () => {
          throw new Error("runPlan must not be called while gated off");
        },
      },
    },
  });
  const { useSettingsStore } = await fixture.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
    annotateAutoSubmit: false,
    annotateNewChat: false,
  });

  t.mock.method(fixture.service, "processTextStreamingCloud", async function* (_messages, opts) {
    const offered = opts.tools?.map((tool) => tool.name) ?? [];
    assert.equal(offered.includes("send_capture_to_app"), true);
    assert.equal(offered.includes("desktop_action"), false);
    assert.equal(offered.includes("open_desktop_target"), false);
    const raw = JSON.stringify({
      target: "Cursor",
      prompt: "Fix the failing test",
      include_screenshot: true,
    });
    yield {
      type: "tool_calls",
      calls: [{ id: "handoff1", name: "send_capture_to_app", arguments: raw }],
    };
    const res = await opts.executeToolCall("send_capture_to_app", raw, "handoff1");
    results.push(res);
    yield { type: "tool_result", callId: "handoff1", ...res };
    yield { type: "content", text: "Pasted it into Cursor." };
  });

  await fixture.engine.send("Send this screenshot to Cursor and ask it to fix the failing test", [
    {
      id: "u1",
      role: "user",
      content: "Send this screenshot to Cursor and ask it to fix the failing test",
    },
  ]);

  assert.equal(handoffRequests.length, 1);
  assert.deepEqual(handoffRequests[0], {
    captureId: "cap-42",
    target: "Cursor",
    prompt: "Fix the failing test",
    autoSubmit: false,
    includeScreenshot: true,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].isError, false);
  assert.match(results[0].displayText, /Cursor/);
  assert.match(results[0].data, /Cursor/);
  assert.equal(Array.isArray(completedCalls), true);
  assert.equal(completedCalls.length, 1);
  assert.equal(fixture.messages().at(-1).content, "Pasted it into Cursor.");
});
