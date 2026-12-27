const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");
const { SKILLS_MOCKS, ariaLabel, click, findAll, settle } = require("../lib/skillsHarness");

async function mountChat(t, { messages, ...electronAPI } = {}) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: { getAgentConversation: async (id) => ({ id, messages: [] }), ...electronAPI },
    },
  });
  const container = installInteractiveDom(t);
  const calls = { sends: [], regenerated: [], rewrites: [], streaming: null, messages };
  globalThis.__agentSkillCalls = calls;
  t.after(() => delete globalThis.__agentSkillCalls);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-agent-skills-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": SKILLS_MOCKS["react-i18next"],
      "/chat/useChatPersistence": `
        const messages = globalThis.__agentSkillCalls.messages ?? [
          { id: "u1", role: "user", content: "Prep my meeting", isStreaming: false, dbId: 7 },
          { id: "a1", role: "assistant", content: "Your prep", isStreaming: false },
        ];
        export function useChatPersistence() { return {
          messages, conversationId: 1, noteId: null, forkOrigin: null,
          setMessages(update) { globalThis.__agentSkillCalls.rewrites.push(update(messages)); },
          async createConversation() { return 1; },
          async loadConversation(id, beforeOpen) { beforeOpen?.(); return { id }; },
          getSessionVersion: () => globalThis.__agentSkillCalls.sessionVersion ?? 1,
          handleNewChat() {}, async forkConversation() { return 2; },
          saveAssistantMessage() {},
          async claimConversation(id) {
            return globalThis.__agentSkillCalls.claim?.(id) ?? { release() {} };
          },
          async resolveMessageDbId(id) {
            return globalThis.__agentSkillCalls.resolveDbId?.(id) ?? null;
          },
        }; }
      `,
      "/chat/useChatStreaming": `
        export function useChatStreaming(options) {
          globalThis.__agentSkillCalls.streaming = options;
          return { agentState: "idle", cancelStream() {},
            async sendToAI(text, messages, options) {
              globalThis.__agentSkillCalls.regenerated.push({ text, messages, options });
            },
          };
        }
      `,
      "/chat/useChatMessageSender": `
        export function useChatMessageSender() { return async (text, options) => {
          globalThis.__agentSkillCalls.sends.push({ text, options });
          return globalThis.__agentSkillCalls.hold ?? true;
        }; }
      `,
      "/chat/useInterruptedInteractions": `export function useInterruptedInteractions(_host, send) {
        globalThis.__agentSkillCalls.restoredSend = send;
      }`,
    },
  });
  const [{ useAgentChat }, { AgentComposer }, { SkillChip }] = await Promise.all([
    vite.ssrLoadModule("/components/agent/useAgentChat.ts"),
    vite.ssrLoadModule("/components/agent/AgentComposer.tsx"),
    vite.ssrLoadModule("/components/chat/SkillChip.tsx"),
  ]);
  let chat;
  function Harness() {
    chat = useAgentChat({ onResponseContent() {}, onRegenerateFailed() {} });
    return React.createElement(AgentComposer, {
      draft: "",
      onDraftChange() {},
      onSubmit: chat.send,
      placeholder: "Ask",
      busy: false,
      onStop() {},
      micDisabled: false,
      focused: false,
      header:
        chat.pickedSkill &&
        React.createElement(SkillChip, {
          name: chat.pickedSkill.displayName,
          onRemove: chat.removePickedSkill,
        }),
    });
  }
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const send = async (text, options) => {
    await React.act(async () => chat.send(text, options));
    await settle();
    return calls.sends.at(-1).options;
  };
  const pick = async () => {
    const options = await send("Prep my meeting");
    await React.act(async () =>
      options.onSkillPicked({ name: "meeting-prep", displayName: "Meeting prep" })
    );
  };
  return { calls, container, send, pick, chat: () => chat };
}

test("the assistant offers skills, keeps its picked skill, and lets the user remove its chip", async (t) => {
  const view = await mountChat(t);
  assert.equal(view.calls.streaming.skillsEnabled, true);
  await view.pick();
  const chip = findAll(view.container, (node) =>
    ariaLabel(node).startsWith("skills.chat.chipRemove")
  )[0];
  assert.ok(chip);
  const options = await view.send("And tomorrow?", {
    selectedContext: { text: "Agenda", sourceMessageId: "u1" },
  });
  assert.deepEqual(options.attachedSkill, { name: "meeting-prep" });
  assert.equal(options.selectedContext.text, "Agenda");
  await click(chip);
  const afterRemove = await view.send("And Friday?");
  assert.equal(afterRemove.attachedSkill, undefined);
  assert.equal(afterRemove.allowSkillPick, false);
});

test("new chat and switching conversations reset the assistant's skill choice", async (t) => {
  const view = await mountChat(t);
  await view.pick();
  await React.act(async () => view.chat().newChat());
  assert.equal(view.chat().pickedSkill, null);
  assert.equal((await view.send("A new task")).allowSkillPick, true);
  await view.pick();
  await React.act(async () => view.chat().switchChat(2));
  assert.equal(view.chat().pickedSkill, null);
});

test("an account change resets the assistant's skill choice", async (t) => {
  let scopeChanged;
  const view = await mountChat(t, {
    getActiveAccountScope: async () => ({ accountId: "account-a", authGeneration: 1 }),
    onActiveAccountScopeChanged: (listener) => {
      scopeChanged = listener;
      return () => {};
    },
  });
  await view.pick();
  await React.act(async () => scopeChanged({ accountId: "account-b", authGeneration: 2 }));
  assert.equal(view.chat().pickedSkill, null);
  await view.pick();
  await React.act(async () => view.chat().removePickedSkill());
  await React.act(async () => scopeChanged(null));
  assert.equal((await view.send("The next account's task")).allowSkillPick, true);
});

test("regenerating an assistant answer keeps the skill it was using", async (t) => {
  const view = await mountChat(t);
  await view.pick();
  await React.act(async () => view.chat().regenerate(view.chat().messages[1]));
  assert.equal(view.calls.regenerated.length, 1);
  assert.deepEqual(view.calls.regenerated[0].options.attachedSkill, { name: "meeting-prep" });
});

test("a request a pause cut short replaces its first half and answers in place of its reply", async (t) => {
  const view = await mountChat(t);
  const updates = [];
  globalThis.window.electronAPI.updateAgentMessage = async (...args) => updates.push(args);
  const voice = { replyLanguage: null };
  await React.act(async () => view.chat().sendJoined("Prep my meeting with Dana", { voice }));
  const [answered] = view.calls.regenerated;
  assert.equal(answered.text, "Prep my meeting with Dana");
  assert.deepEqual(
    answered.messages.map((message) => message.content),
    ["Prep my meeting with Dana"]
  );
  assert.equal(answered.options.replaceMessage.id, "a1");
  assert.equal(answered.options.voice, voice);
  assert.deepEqual(
    view.calls.rewrites[0].map((message) => message.content),
    ["Prep my meeting with Dana", "Your prep"]
  );
  assert.deepEqual(updates, [[7, "Prep my meeting with Dana", undefined]]);
  assert.equal(view.calls.sends.length, 0, "no second request is added");

  await React.act(async () => view.chat().sendJoined("Plan my week", { voice }));
  assert.equal(view.calls.sends.at(-1).text, "Plan my week", "anything else is sent as it is");
});

test("a request a pause cut short leaves a conversation another window holds as saved", async (t) => {
  const view = await mountChat(t);
  const updates = [];
  globalThis.window.electronAPI.updateAgentMessage = async (...args) => updates.push(args);
  view.calls.claim = async () => false;
  let sent;
  await React.act(async () => {
    sent = await view
      .chat()
      .sendJoined("Prep my meeting with Dana", { voice: { replyLanguage: null } });
  });
  assert.equal(sent, false);
  assert.deepEqual(view.calls.rewrites, []);
  assert.deepEqual(updates, []);
  assert.equal(view.calls.regenerated.length, 0);
});

test("a request a pause cut short is sent as new once the saved chat moved on, its claim given back first", async (t) => {
  const view = await mountChat(t);
  const order = [];
  const sends = view.calls.sends;
  view.calls.sends = { push: (entry) => (order.push("send"), sends.push(entry)) };
  view.calls.claim = async () => ({
    release: async () => void order.push("release"),
    // Another window ran a turn after this one let go.
    messages: [
      { id: "u1", role: "user", content: "Prep my meeting", isStreaming: false, dbId: 7 },
      { id: "a1", role: "assistant", content: "Your prep", isStreaming: false },
      { id: "u2", role: "user", content: "Plan my week", isStreaming: false, dbId: 8 },
      { id: "a2", role: "assistant", content: "Your week", isStreaming: false },
    ],
  });
  await React.act(async () =>
    view.chat().sendJoined("Prep my meeting with Dana", { voice: { replyLanguage: null } })
  );
  assert.deepEqual(order, ["release", "send"]);
  assert.equal(sends.at(-1).text, "Prep my meeting with Dana");
  assert.deepEqual(view.calls.rewrites, []);
});

test("a first half stopped before its reply started is still replaced, never left as a fragment", async (t) => {
  const view = await mountChat(t, {
    messages: [{ id: "u1", role: "user", content: "Prep my meeting", isStreaming: false }],
  });
  await React.act(async () =>
    view.chat().sendJoined("Prep my meeting with Dana", { voice: { replyLanguage: null } })
  );
  const [answered] = view.calls.regenerated;
  assert.deepEqual(
    answered.messages.map((message) => message.content),
    ["Prep my meeting with Dana"]
  );
  assert.equal(answered.options.replaceMessage, undefined);
  assert.deepEqual(
    view.calls.rewrites[0].map((message) => message.content),
    ["Prep my meeting with Dana"]
  );
  assert.equal(view.calls.sends.length, 0, "no second request is added");
});

test("a spoken turn waits for a restored card's answer to finish sending", async (t) => {
  const view = await mountChat(t);
  let release;
  view.calls.hold = new Promise((resolve) => (release = resolve));
  void view.calls.restoredSend("Thursday");
  let settled = false;
  void view
    .chat()
    .settled()
    .then(() => (settled = true));
  await settle();
  assert.equal(settled, false, "the answer's send still holds the chat");
  release(true);
  await settle();
  assert.equal(settled, true);
});

test("sendJoined aborts without rewriting or updating SQLite if the call ended during claim", async (t) => {
  const view = await mountChat(t);
  const updates = [];
  let released = 0;
  let resolveClaim;
  globalThis.window.electronAPI.updateAgentMessage = async (...args) => updates.push(args);
  view.calls.claim = () =>
    new Promise((resolve) => {
      resolveClaim = () => resolve({ release: async () => (released += 1) });
    });
  let current = true;
  let sending;
  await React.act(async () => {
    sending = view.chat().sendJoined("Prep my meeting with Dana", {
      voice: { replyLanguage: null, isCurrent: () => current },
    });
    await settle();
  });
  current = false;
  resolveClaim();
  const sent = await React.act(async () => sending);

  assert.equal(sent, false);
  assert.equal(released, 1, "the claim is released when the call ended");
  assert.deepEqual(view.calls.rewrites, []);
  assert.deepEqual(updates, []);
  assert.equal(view.calls.regenerated.length, 0);
});

test("sendJoined resolves a pending user message dbId before updating SQLite", async (t) => {
  const view = await mountChat(t, {
    messages: [{ id: "u1", role: "user", content: "Prep my meeting", isStreaming: false }],
  });
  const updates = [];
  globalThis.window.electronAPI.updateAgentMessage = async (...args) => updates.push(args);
  view.calls.resolveDbId = async (id) => (id === "u1" ? 42 : null);

  await React.act(async () =>
    view.chat().sendJoined("Prep my meeting with Dana", { voice: { replyLanguage: null } })
  );
  assert.deepEqual(updates, [[42, "Prep my meeting with Dana", undefined]]);
});

test("sendJoined aborts and releases its claim if sessionVersion changes during resolveMessageDbId", async (t) => {
  const view = await mountChat(t, {
    messages: [{ id: "u1", role: "user", content: "Prep my meeting", isStreaming: false }],
  });
  const updates = [];
  let released = 0;
  let resolveDbId;
  globalThis.window.electronAPI.updateAgentMessage = async (...args) => updates.push(args);
  view.calls.claim = async () => ({ release: async () => (released += 1) });
  view.calls.resolveDbId = () => new Promise((resolve) => (resolveDbId = resolve));
  view.calls.sessionVersion = 1;

  let sending;
  await React.act(async () => {
    sending = view
      .chat()
      .sendJoined("Prep my meeting with Dana", { voice: { replyLanguage: null } });
    await settle();
  });
  view.calls.sessionVersion = 2;
  resolveDbId(42);
  const sent = await React.act(async () => sending);

  assert.equal(sent, false);
  assert.equal(released, 1);
  assert.deepEqual(view.calls.rewrites, []);
  assert.deepEqual(updates, []);
  assert.equal(view.calls.regenerated.length, 0);
});

test("sendJoined does not fall back to send when sessionVersion changes while releasing a stale claim", async (t) => {
  const view = await mountChat(t);
  let resolveRelease;
  view.calls.claim = async () => ({
    messages: [{ id: "other", role: "user", content: "Another message", isStreaming: false }],
    release: () => new Promise((resolve) => (resolveRelease = resolve)),
  });
  view.calls.sessionVersion = 1;

  let sending;
  await React.act(async () => {
    sending = view
      .chat()
      .sendJoined("Prep my meeting with Dana", { voice: { replyLanguage: null } });
    await settle();
  });
  view.calls.sessionVersion = 2;
  resolveRelease();
  const sent = await React.act(async () => sending);

  assert.equal(sent, false);
  assert.deepEqual(view.calls.sends, []);
  assert.equal(view.calls.regenerated.length, 0);
});
