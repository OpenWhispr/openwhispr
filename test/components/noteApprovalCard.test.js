const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");
const { SKILLS_MOCKS, click, findAll, label, settle } = require("../lib/skillsHarness");

const CREATE = {
  kind: "create",
  audience: { kind: "team", spaceName: "Engineering" },
  title: "Q3 planning sync",
  // A right-to-left override and a zero-width space would hide or reorder text on the card.
  content: "Agenda\u202Ehidden\u200Bpart",
  folder: { label: "Plans", isNew: true },
};
const UPDATE = {
  kind: "update",
  audience: { kind: "shared" },
  title: "Retro",
  noteId: 4,
  changes: [{ field: "content", before: "Line one\nLine two", after: "Line one\nLine 2" }],
};

// The card on its store entry, as ToolCallItem shows it, with the write behind it faked.
async function mountCard(t, request = CREATE) {
  let root = null;
  let approvals = null;
  const key = "m1::call-1";
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  t.after(() => {
    if (approvals?.useNoteApprovalStore.getState().entries[key]?.state === "pending") {
      approvals.declineNoteApproval(key);
    }
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const { createRoot } = require("react-dom/client");
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-note-approval-card-test-",
    noExternal: ["react-i18next"],
    mockModules: SKILLS_MOCKS,
  });
  approvals = await vite.ssrLoadModule("/stores/noteApprovalStore.ts");
  const { NoteApprovalCard } = await vite.ssrLoadModule("/components/chat/NoteApprovalCard.tsx");
  approvals.useNoteApprovalStore.setState({ entries: {} });
  const commits = [];
  const outcome = approvals.requestNoteApproval(
    {
      messageId: "m1",
      toolCallId: "call-1",
      signal: new AbortController().signal,
      onApprovalRequested() {},
    },
    request,
    async () => {
      commits.push(request.title);
      return { ok: true };
    }
  );
  function Harness() {
    const entry = approvals.useNoteApprovalStore((state) => state.entries[key]);
    return entry ? React.createElement(NoteApprovalCard, { entry }) : null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const buttonLabelled = (text) =>
    findAll(container, (node) => node.tagName === "BUTTON" && label(node) === text)[0];
  return { container, approvals, key, outcome, commits, buttonLabelled };
}

test("the create card names the teamspace, shows the note and offers Create / Cancel", async (t) => {
  const { container, buttonLabelled } = await mountCard(t);
  const text = container.textContent;
  assert.match(text, /agentMode\.noteApproval\.createHeader/);
  assert.match(text, /"title":"Q3 planning sync"/);
  assert.match(text, /"space":"Engineering"/);
  assert.match(text, /agentMode\.noteApproval\.audienceTeam/);
  assert.match(text, /agentMode\.noteApproval\.newFolder\{"folder":"Plans"\}/);
  for (const name of ["agentMode.noteApproval.create", "common.cancel"]) {
    assert.ok(buttonLabelled(name), name);
  }
});

test("the note's text wraps and shows characters that would hide or reorder it", async (t) => {
  const { container } = await mountCard(t);
  const content = findElement(
    container,
    (node) => node.getAttribute?.("data-note-content") != null
  );
  assert.equal(content.textContent, "Agenda⟨U+202E⟩hidden⟨U+200B⟩part");
  const classes = content.getAttribute("class").split(/\s+/);
  for (const name of ["whitespace-pre-wrap", "break-words"]) assert.ok(classes.includes(name));
});

test("Create runs the write once and settles the card; nothing runs before it", async (t) => {
  const { container, buttonLabelled, commits, outcome, approvals, key } = await mountCard(t);
  assert.deepEqual(commits, []);
  await click(buttonLabelled("agentMode.noteApproval.create"));
  await settle();
  assert.deepEqual(commits, ["Q3 planning sync"]);
  assert.deepEqual(await outcome, { state: "saved" });
  assert.equal(approvals.useNoteApprovalStore.getState().entries[key].state, "saved");
  assert.match(container.textContent, /agentMode\.noteApproval\.created/);
  assert.ok(!buttonLabelled("agentMode.noteApproval.create"), "no second Create");
});

test("Cancel writes nothing and says so", async (t) => {
  const { container, buttonLabelled, commits, outcome } = await mountCard(t);
  await click(buttonLabelled("common.cancel"));
  await settle();
  assert.deepEqual(commits, []);
  assert.deepEqual(await outcome, { state: "declined" });
  assert.match(container.textContent, /agentMode\.noteApproval\.declinedCreate/);
});

test("the edit card shows each changed field's lines and offers Save", async (t) => {
  const { container, buttonLabelled } = await mountCard(t, UPDATE);
  assert.match(container.textContent, /agentMode\.noteApproval\.updateHeader/);
  assert.match(container.textContent, /agentMode\.noteApproval\.audienceShared/);
  const part = findElement(
    container,
    (node) => node.getAttribute?.("data-note-change") === "content"
  );
  const lines = (kind) =>
    findAll(part, (node) => node.getAttribute?.("data-diff") === kind).map((node) =>
      node.textContent.replace(/agentMode\.noteApproval\.(added|removed)/, "").slice(1)
    );
  assert.deepEqual(lines("-"), ["Line two"]);
  assert.deepEqual(lines("+"), ["Line 2"]);
  assert.ok(buttonLabelled("agentMode.noteApproval.save"));
});

test("a note card renders in place of its step, and a reopened chat rebuilds it from metadata", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const { createRoot } = require("react-dom/client");
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-chat-message-note-card-test-",
  });
  const store = await vite.ssrLoadModule("/stores/noteApprovalStore.ts");
  const { ChatMessage } = await vite.ssrLoadModule("/components/chat/ChatMessage.tsx");
  const key = "msg-new::call-1";
  store.useNoteApprovalStore.setState({
    entries: {
      [key]: {
        ...CREATE,
        key,
        messageId: "msg-new",
        toolCallId: "call-1",
        state: "pending",
      },
    },
  });
  root = createRoot(container);
  const render = (messageId, toolCall) =>
    React.act(async () =>
      root.render(
        React.createElement(ChatMessage, {
          messageId,
          role: "assistant",
          content: "",
          isStreaming: false,
          toolCalls: [toolCall],
        })
      )
    );
  const liveCard = () =>
    findElement(container, (node) => node.getAttribute?.("data-approval-card") === key);
  const summary = () =>
    findElement(container, (node) => node.getAttribute?.("data-note-card-record") === "create");

  await render("msg-new", {
    id: "call-1",
    name: "create_note",
    arguments: "{}",
    status: "executing",
  });
  assert.ok(liveCard(), "the card stands in for the tool step");
  assert.doesNotMatch(container.textContent, /create_note/);

  // A reloaded message gets a new id, so no live card matches it: its saved outcome does.
  await render("msg-reloaded", {
    id: "call-1",
    name: "create_note",
    arguments: "{}",
    status: "completed",
    result: "",
    metadata: {
      card: "note",
      kind: "create",
      status: "declined",
      title: "Q3 planning sync",
      audience: "team",
      spaceName: "Engineering",
      message: "The user declined the note on the card.",
    },
  });
  assert.ok(!liveCard());
  assert.ok(summary(), "the settled card is rebuilt");
  assert.equal(summary().getAttribute("data-state"), "declined");
  assert.match(container.textContent, /agentMode\.noteApproval\.declinedCreate/);
  assert.doesNotMatch(container.textContent, /create_note/, "no bare step beside it");
  const partial = {
    id: "call-1",
    name: "create_note",
    arguments: "{}",
    status: "completed",
    metadata: {
      card: "note",
      kind: "create",
      status: "failed",
      title: "Plan",
      audience: "team",
      spaceName: "Engineering",
      createdFolder: "Plans",
    },
  };
  await render("msg-reloaded", partial);
  assert.equal(summary().getAttribute("data-state"), "failed");
  assert.match(container.textContent, /agentMode\.noteApproval\.folderCreated/);
});
