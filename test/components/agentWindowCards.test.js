const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

// The agent window mounted for real with its chat and voice hooks stood in
// for (mocks match the import specifiers' ends): the test sets the chat's messages and drives main's messages. The
// interaction store, the cards and the layouts are the real ones, and the
// settings store brings the app's i18n, so labels are in English.
const MOCKS = {
  "/services/editSelectedText": `
    export async function editSelectedText(instruction, selectedText, options) {
      globalThis.__selectionEdits.calls.push({ instruction, selectedText, ...options });
      return globalThis.__selectionEdits.result;
    }
  `,
  "/useAgentChat": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    let state = { messages: [], busy: false };
    globalThis.__chat = {
      set(next) { state = { ...state, ...next }; listeners.forEach((listener) => listener()); },
      sent: [],
      sentOptions: [],
      // How many new chats had started when each request was sent.
      sentAfterNewChats: [],
      cancels: 0,
      newChats: 0,
    };
    export function useAgentChat() {
      const current = useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        () => state
      );
      return {
        messages: current.messages,
        busy: current.busy,
        conversationId: 1,
        forkOrigin: current.forkOrigin ?? null,
        agentState: current.busy ? "streaming" : "idle",
        send: async (text, options) => {
          globalThis.__chat.sentOptions.push(options);
          globalThis.__chat.sent.push(text);
          globalThis.__chat.sentAfterNewChats.push(globalThis.__chat.newChats);
          return globalThis.__chat.sendResult ?? true;
        },
        cancel() { globalThis.__chat.cancels += 1; },
        switchChat: async (_id, beforeOpen) => {
          const result = await ("switchResult" in globalThis.__chat ? globalThis.__chat.switchResult : true);
          if (result === true) beforeOpen?.();
          return result;
        },
        newChat() { globalThis.__chat.newChats += 1; },
        fork: async () => null,
        regenerate() {},
        settled: async () => {},
        sendJoined: async (text, options) => {
          globalThis.__chat.sentOptions.push(options);
          globalThis.__chat.sent.push(text);
          return true;
        },
        recordInstantTurn: async (userText, assistantText, options) => {
          options?.onAssistantId?.("instant-msg-1");
          globalThis.__chat.instantTurns?.push({ userText, assistantText });
          return true;
        },
      };
    }
  `,
  // A call that starts at once: the test speaks its turns through onUserTurn.
  "/useVoiceCall": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    let session = "off";
    const set = (next) => { session = next; listeners.forEach((listener) => listener()); };
    let failure = null;
    globalThis.__call = { starts: 0, ends: 0 };
    const call = {
      readLevel: () => 0,
      start: async (options) => {
        globalThis.__call.starts += 1;
        globalThis.__call.startOptions = options;
        // failWith: the call can't start, and its setup card says why.
        failure = globalThis.__call.failWith ?? null;
        set(failure ? "off" : "active");
        return !failure;
      },
      end: async () => { globalThis.__call.ends += 1; set("off"); },
      stopReply() {}, stopSpeech() {}, announce() {}, setMicMuted() {}, setInputHeld() {},
      clearFailure() { failure = null; },
    };
    export function useVoiceCall(options) {
      globalThis.__call.options = options;
      const current = useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        () => session
      );
      return { ...call, session: current, liveRequest: current === "active" ? globalThis.__call.startOptions?.liveMultimodal : null, micMuted: false, speaking: false, failure, harnessAvailable: false };
    }
  `,
  "/useAgentVoice": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    let status = "idle";
    let opening = false;
    globalThis.__voice = {
      cancels: 0,
      events: [],
      set(next) { status = next; listeners.forEach((listener) => listener()); },
      setOpening(next) { opening = Boolean(next); listeners.forEach((listener) => listener()); },
    };
    export function useAgentVoice(options) { globalThis.__voice.callbacks = options;
      const current = useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        () => status
      );
      const isOpening = useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        () => opening
      );
      return {
        status: current, opening: isOpening,
        getPhase: () => (opening ? "opening" : status),
        getRecordedMs: () => globalThis.__voice.recordedMs ?? 1000,
        readLevel: () => 0,
        streamingOnlyProvider: globalThis.__voice.streamingOnlyProvider ?? false,
        start: async () => {
          globalThis.__voice.events.push("start");
          if (globalThis.__voice.onStartSync) globalThis.__voice.onStartSync();
          return globalThis.__voice.startResult ?? "started";
        },
        stop(intent) { globalThis.__voice.events.push("stop:" + intent); },
        cancel() { globalThis.__voice.cancels++; },
      };
    }
  `,
  "/useReadAloud": `
    export function useReadAloud() {
      return { available: false, speakingId: null, toggle() {},
        stop() { globalThis.__voice.events.push("stopReading"); } };
    }
  `,
  "/lib/accountScopeMirror": `export function mirrorActiveAccountScope() { return () => {}; }`,
  "/notes/AssistantNoteUndoListener": `export default function Listener() { return null; }`,
};

async function mountWindow(t, { platform, desktopControlEnabled = false, desktopAgent } = {}) {
  globalThis.__selectionEdits = { calls: [], result: null };
  let root = null;
  let release = null;
  let desktopModeStore = null;
  // node:test runs t.after hooks in FIFO order: unmount before resetting gate/store state
  // and before installHappyDom(t) closes happyWindow.
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    release?.setDesktopControlReleaseOverrideForTests(null);
    desktopModeStore?.setState({
      mode: "assist",
      scopedApp: null,
      hydrated: false,
      modeRevision: 0,
    });
  });
  // Ends the turn's waits (and their timers) while the DOM still exists. The
  // end of a turn withdraws only a card waiting on the user, so a card a test
  // left sending waits again first, as a Send that didn't go out leaves it.
  const turn = new AbortController();
  let approvalStore = null;
  t.after(() => {
    approvalStore?.setState(({ entries }) => ({
      entries: Object.fromEntries(
        Object.entries(entries).map(([key, entry]) => [
          key,
          entry.state === "committing" ? { ...entry, state: "pending" } : entry,
        ])
      ),
    }));
    turn.abort();
  });
  const happyWindow = await installHappyDom(t);
  const main = { layouts: [], handlers: {}, requestsStarted: 0 };
  const on = (name) => (callback) => {
    main.handlers[name] = callback;
    return () => {};
  };
  happyWindow.electronAPI = {
    agentWindowReady() {},
    agentWindowRequestStarted: () => {
      main.requestsStarted += 1;
    },
    agentWindowSetLayout: async (request) => {
      main.layouts.push(request);
      return true;
    },
    agentWindowHide: async () => true,
    agentWindowSetVoiceState: async () => true,
    captureSelectedText: async () => null,
    onAgentWindowHotkey: on("hotkey"),
    onStartVoiceAgent: on("startVoiceAgent"),
    onStopVoiceAgent: on("stopVoiceAgent"),
    onCancelVoiceAgent: on("cancelVoiceAgent"),
    onAgentWindowOpen: on("open"),
    onAgentWindowCommand: on("command"),
    onAgentWindowDismiss: on("dismiss"),
    onCancelHotkeyPressed: on("cancel"),
    connectorCancel: async () => ({ cancelled: true }),
    ...(platform ? { getPlatform: () => platform } : {}),
    ...(desktopAgent ? { desktopAgent } : {}),
  };
  // Frames as plain timers: the window fades through two of them around each resize.
  globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-agent-window-cards-",
    mockModules: MOCKS,
  });
  if (desktopControlEnabled) {
    release = await vite.ssrLoadModule("/config/desktopControlRelease.js");
    release.setDesktopControlReleaseOverrideForTests(true);
  }
  ({ useDesktopModeStore: desktopModeStore } = await vite.ssrLoadModule(
    "/stores/desktopModeStore.ts"
  ));
  const interactions = await vite.ssrLoadModule("/stores/agentInteractionStore.ts");
  const approvals = await vite.ssrLoadModule("/stores/connectorApprovalStore.ts");
  approvalStore = approvals.useConnectorApprovalStore;
  // A Voice Assistant that can edit selected text.
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-4.1-mini",
  });
  const { default: AgentWindow } = await vite.ssrLoadModule("/components/agent/AgentWindow.tsx");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  interactions.useAgentInteractionStore.setState({ entries: {} });
  approvals.useConnectorApprovalStore.setState({ entries: {} });
  const { createRoot } = require("react-dom/client");
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.append(host);
  root = createRoot(host);
  // As main.jsx mounts every window.
  await React.act(async () =>
    root.render(
      React.createElement(
        SettingsProvider,
        null,
        React.createElement(ToastProvider, null, React.createElement(AgentWindow))
      )
    )
  );

  // Twice: what the first round sets off (a timed commit, a resize) lands in the second.
  const wait = (ms) => React.act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
  const settle = async () => {
    await wait(300);
    await wait(300);
  };
  const chat = (next) => React.act(async () => globalThis.__chat.set(next));
  const button = (label) =>
    [...host.querySelectorAll("button")].find(
      (element) => element.getAttribute("aria-label") === label || element.textContent === label
    );
  const layout = () => main.layouts.at(-1)?.layout;
  const waitForLayout = async (expected) => {
    const shown = () => layout() === expected && host.querySelector('[data-shown="true"]');
    const deadline = Date.now() + 5000;
    while (!shown() && Date.now() < deadline) await wait(20);
    assert.ok(shown(), `the ${expected} layout finished its resize before teardown`);
  };
  // A tool call of the running turn waits on this question or answer card.
  const toolContext = (toolCallId, messageId = "a1") => ({
    messageId,
    toolCallId,
    signal: turn.signal,
    onInteraction() {},
  });
  const ask = async (toolCallId, payload, messageId = "a1") => {
    const results = [];
    await React.act(async () => {
      void interactions
        .requestInteraction(toolContext(toolCallId, messageId), payload)
        .then((result) => results.push(result));
    });
    return results;
  };
  const askApproval = (toolCallId, { connectorId = "slack", preview = SLACK_PREVIEW } = {}) =>
    React.act(async () => {
      void approvals.requestApproval(
        toolContext(toolCallId),
        { actionId: "act-1", connectorId, preview },
        async () => undefined
      );
    });
  return {
    vite,
    happyWindow,
    host,
    main,
    interactions,
    approvals,
    settle,
    chat,
    button,
    layout,
    waitForLayout,
    ask,
    askApproval,
    wait,
    unmount: () =>
      React.act(async () => {
        root.unmount();
        root = null;
      }),
  };
}

const SLACK_PREVIEW = {
  verbKey: "slackPost",
  destinationLabel: "#general",
  accountLabel: "QA Fixture",
  workspaceLabel: "Fixture Co",
  body: "The homepage draft is ready.",
};

const QUESTION = {
  kind: "questions",
  questions: [
    {
      id: "goal",
      kind: "single",
      prompt: "What are you optimizing for?",
      options: [
        { id: "speed", label: "Speed" },
        { id: "cost", label: "Cost" },
      ],
    },
  ],
};

const reply = (toolCalls, content = "") => ({
  id: "a1",
  role: "assistant",
  content,
  isStreaming: true,
  toolCalls,
});
const askUser = { id: "c1", name: "ask_user", arguments: "{}", status: "executing" };

const TEXT_QUESTION = {
  kind: "questions",
  questions: [{ id: "deadline", kind: "text", prompt: "When is it due?" }],
};

// A spoken request whose reply asks a question first.
async function askWhileCompact(view, payload = QUESTION) {
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  assert.equal(view.layout(), "pill");
  await view.chat({
    busy: true,
    messages: [
      { id: "u1", role: "user", content: "Plan it", isStreaming: false },
      reply([askUser]),
    ],
  });
  const results = await view.ask("c1", payload);
  await view.settle();
  return results;
}

for (const input of ["mic", "hotkey"]) {
  test(`${input} stops read-aloud before starting a take, preserving busy and toggle behavior`, async (t) => {
    const view = await mountWindow(t);
    await React.act(async () => view.main.handlers.open({ layout: "modal" }));
    await view.settle();
    const start = () =>
      React.act(async () =>
        input === "mic"
          ? view.button("Speak").click()
          : view.main.handlers.hotkey({ external: false })
      );
    globalThis.__voice.events.length = 0;
    await view.chat({ busy: true });
    await start();
    assert.deepEqual(globalThis.__voice.events, [], "a busy rejection leaves playback alone");
    await view.chat({ busy: false });
    await start();
    const started = [...globalThis.__voice.events];
    globalThis.__voice.events.length = 0;
    await React.act(async () => globalThis.__voice.set("recording"));
    await React.act(async () => view.main.handlers.hotkey({ external: false }));
    assert.deepEqual(globalThis.__voice.events, ["stop:submit"], "a second hotkey stops the take");
    await React.act(async () => globalThis.__voice.set("idle"));
    await view.settle();
    await view.waitForLayout("modal");
    assert.deepEqual(started, ["stopReading", "start"]);
  });
}

test("a question that arrives while compact shows above the waiting pill, then the answer opens the modal", async (t) => {
  const view = await mountWindow(t);
  const results = await askWhileCompact(view);

  assert.equal(view.layout(), "standalone", "the card above the pill, not the modal");
  const sized = view.main.layouts.at(-1);
  assert.equal(typeof sized.contentHeight, "number");
  assert.ok(view.host.querySelector("[data-interaction-card]"));
  assert.match(view.host.textContent, /Waiting for answer/);
  assert.ok(view.button("Expand").className.includes("agent-expand-cue"));
  assert.equal(view.host.querySelector(".agent-modal"), null);

  await React.act(async () => view.host.querySelector('[role="radio"]').click());
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { goal: "speed" } }]);
  assert.equal(view.layout(), "pill", "the pill on its own again");

  // The reply goes on and has something to show: the modal opens to it.
  await view.chat({
    messages: [
      { id: "u1", role: "user", content: "Plan it", isStreaming: false },
      reply([{ ...askUser, status: "completed" }], "Optimizing for speed."),
    ],
  });
  await view.settle();
  assert.equal(view.layout(), "modal");
});

test("minimized with a card waiting, the pill waits; Keyboard reopens it, and the composer answers it", async (t) => {
  const view = await mountWindow(t);
  const results = await askWhileCompact(view);
  await React.act(async () => view.button("Expand").click());
  await view.settle();
  assert.equal(view.layout(), "modal");

  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill", "the waiting pill, not the card above it");
  assert.equal(view.host.querySelector("[data-interaction-card]"), null);
  assert.match(view.host.textContent, /Waiting for answer/);

  await React.act(async () => view.button("Type").click());
  await view.settle();
  assert.equal(view.layout(), "modal");
  const composer = view.host.querySelector("textarea");
  assert.equal(composer.getAttribute("placeholder"), "Answer here…");

  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      view.happyWindow.HTMLTextAreaElement.prototype,
      "value"
    ).set.call(composer, "Whatever is cheapest");
    composer.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });
  const send = view.button("Send");
  assert.equal(send.disabled, false, "Send answers the question while the turn waits");
  await React.act(async () => send.click());
  assert.deepEqual(results, [{ status: "answered", answers: { goal: "Whatever is cheapest" } }]);
  assert.deepEqual(globalThis.__chat.sent, [], "the answer is no new request");
});

test("a reply whose first step is a tool, not a question, opens the modal", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({
    busy: true,
    messages: [reply([{ id: "c2", name: "search_notes", arguments: "{}", status: "executing" }])],
  });
  await view.settle();
  assert.equal(view.layout(), "modal");
});

test("a connector step that asks to connect first keeps its card above the pill", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  const slack = { id: "c3", name: "slack_send_message", arguments: "{}", status: "executing" };
  await view.chat({ busy: true, messages: [reply([slack])] });
  // The connect card registers just after the step starts.
  await view.ask("c3", { kind: "connection", target: "slack" });
  await view.chat({
    messages: [
      reply([
        {
          ...slack,
          interaction: { payload: { kind: "connection", target: "slack" }, state: "pending" },
        },
      ]),
    ],
  });
  await view.settle();
  assert.equal(view.layout(), "standalone");
  assert.match(view.host.textContent, /Connect Slack/);
});

const user = { id: "u1", role: "user", content: "Plan it", isStreaming: false };
// The composer's field, never an answer card's message.
const COMPOSER = "textarea:not([data-approval-card] textarea)";
const KEY_CARD = { kind: "apiKey", provider: "openai", providerName: "OpenAI" };
const KEY_FIELD = '[data-interaction-card] input[type="password"]';

const setDraft = (view, field, text) =>
  React.act(async () => {
    Object.getOwnPropertyDescriptor(
      view.happyWindow.HTMLTextAreaElement.prototype,
      "value"
    ).set.call(field, text);
    field.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });

test("a refused agent submission restores its draft, selected context and screenshot", async (t) => {
  const view = await mountWindow(t);
  (await view.vite.ssrLoadModule("/stores/settingsStore.ts")).useSettingsStore.setState({
    voiceAgentScreenContext: true,
  });
  await view.chat({ busy: true });
  globalThis.__chat.sendResult = false;
  await React.act(async () =>
    view.main.handlers.command({
      text: "Explain this",
      selectedContext: { text: "Original selection", source: "external" },
      attachment: { image: "original-image", mediaType: "image/jpeg" },
    })
  );
  await view.chat({ busy: false });
  await view.settle();
  await React.act(async () => view.button("Send").click());
  await view.settle();
  assert.equal(view.host.querySelector(COMPOSER).value, "Explain this");
  assert.match(view.host.textContent, /Original selection/);
  assert.match(view.host.textContent, /message wasn't sent/);
  globalThis.__chat.sendResult = true;
  await React.act(async () => view.button("Send").click());
  assert.deepEqual(globalThis.__chat.sentOptions.at(-1), {
    selectedContext: { text: "Original selection", sourceMessageId: "", source: "external" },
    attachment: { image: "original-image", mediaType: "image/jpeg" },
  });
  await view.waitForLayout("modal");
});

test("a late agent refusal cannot overwrite newer draft, context or screenshot", async (t) => {
  const view = await mountWindow(t);
  (await view.vite.ssrLoadModule("/stores/settingsStore.ts")).useSettingsStore.setState({
    voiceAgentScreenContext: true,
  });
  let refuse;
  globalThis.__chat.sendResult = new Promise((resolve) => {
    refuse = resolve;
  });
  await React.act(async () =>
    view.main.handlers.command({
      text: "Old request",
      selectedContext: { text: "Old selection" },
      attachment: { image: "old-image", mediaType: "image/jpeg" },
    })
  );
  await view.settle();
  await React.act(async () =>
    view.main.handlers.command({
      text: "New request",
      selectedContext: { text: "New selection" },
      attachment: { image: "new-image", mediaType: "image/jpeg" },
    })
  );
  await React.act(async () => refuse(false));
  assert.equal(view.host.querySelector(COMPOSER).value, "New request");
  assert.match(view.host.textContent, /New selection/);
  assert.doesNotMatch(view.host.textContent, /Old selection/);
  globalThis.__chat.sendResult = true;
  await React.act(async () => view.button("Send").click());
  assert.equal(globalThis.__chat.sentOptions.at(-1).selectedContext.text, "New selection");
  assert.equal(globalThis.__chat.sentOptions.at(-1).attachment.image, "new-image");
  await view.waitForLayout("modal");
});

test("a late agent refusal leaves a newer typed draft in the same chat alone", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  let refuse;
  globalThis.__chat.sendResult = new Promise((resolve) => {
    refuse = resolve;
  });
  await React.act(async () => view.main.handlers.command({ text: "Old request" }));
  await view.settle();
  await setDraft(view, view.host.querySelector(COMPOSER), "Newer typed request");
  await React.act(async () => refuse(false));
  assert.equal(view.host.querySelector(COMPOSER).value, "Newer typed request");
  assert.match(view.host.textContent, /message wasn't sent/);
});

test("a deleted parent chip leaves the agent's take and current chat untouched", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.chat({
    forkOrigin: { parentConversationId: 9, parentTitle: "Deleted parent", copiedMessageCount: 0 },
  });
  await view.settle();
  globalThis.__chat.switchResult = null;
  const cancellations = globalThis.__voice.cancels;
  await React.act(async () => view.button('Forked from "Deleted parent"').click());
  assert.equal(globalThis.__voice.cancels, cancellations);
  assert.equal(globalThis.__chat.cancels, 0);
  assert.match(view.host.textContent, /Deleted parent/);
  assert.match(view.host.textContent, /no longer available/);
});
const pointer = (view, target, type, init = {}) =>
  React.act(async () =>
    target.dispatchEvent(new view.happyWindow.PointerEvent(type, { bubbles: true, ...init }))
  );

// Text fields outside the cards (an answer card edits its message in one).
const composers = (view) =>
  [...view.host.querySelectorAll("textarea")].filter(
    (field) => !field.closest("[data-approval-card]")
  ).length;
const slackCall = { id: "c5", name: "slack_send_message", arguments: "{}", status: "executing" };

test("a card that arrives while typing: a question shows above the pill, an answer card opens the modal", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  // Keyboard on the pill while the request thinks: the typing layout.
  await React.act(async () => view.button("Type").click());
  await view.settle();
  assert.equal(view.layout(), "typing");

  const results = await view.ask("c1", QUESTION);
  await view.settle();
  assert.equal(view.layout(), "standalone");
  assert.ok(view.host.querySelector("[data-interaction-card]"));
  assert.match(view.host.textContent, /Waiting for answer/);
  await React.act(async () => view.host.querySelector('[role="radio"]').click());
  await view.settle();
  assert.equal(results.length, 1);
  assert.equal(view.layout(), "typing", "back to typing once it is answered");

  // An answer card from the typing layout opens in the modal: the keyboard
  // stays with the window instead of going to the app behind.
  await view.chat({ messages: [user, reply([{ ...askUser, status: "completed" }, slackCall])] });
  await view.askApproval("c5");
  await view.waitForLayout("modal");
  assert.equal(view.layout(), "modal");
  assert.equal(view.main.layouts.at(-1).focus, true);
});

test("a question that replaces the typing composer takes the keyboard, so Esc dismisses it", async (t) => {
  const view = await mountWindow(t);
  const { document } = view.happyWindow;
  document.hasFocus = () => true;
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await React.act(async () => view.button("Type").click());
  await view.settle();
  view.host.querySelector("textarea").focus();

  const results = await view.ask("c1", QUESTION);
  await view.settle();
  assert.equal(view.layout(), "standalone");
  assert.ok(
    view.host.querySelector("[data-interaction-card]").contains(document.activeElement),
    "focus in the card, not on the page"
  );
  await React.act(async () =>
    document.activeElement.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  assert.deepEqual(results, [{ status: "cancelled" }]);
  assert.equal(globalThis.__chat.cancels, 0, "the turn goes on");
});

test("the window being given the keyboard doesn't count as starting on the card", async (t) => {
  const view = await mountWindow(t);
  await askWhileCompact(view, TEXT_QUESTION);
  assert.equal(view.layout(), "standalone");
  // Windows and Linux focus the window for a card that needs typing; the card
  // puts that focus in its field.
  await React.act(async () => view.happyWindow.dispatchEvent(new view.happyWindow.Event("focus")));
  assert.ok(view.button("Expand").className.includes("agent-expand-cue"), "still cued");
  await view.wait(4200);
  await view.settle();
  assert.equal(view.layout(), "modal", "and it still opens");
});

test("working on a card in the modal uses up its timed open", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([slackCall])] });
  await view.askApproval("c5");
  await view.settle();
  assert.equal(view.layout(), "modal");
  await React.act(async () =>
    view.host
      .querySelector("[data-approval-card] textarea")
      .dispatchEvent(new view.happyWindow.PointerEvent("pointerdown", { bubbles: true }))
  );
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill");
  assert.ok(!view.button("Expand").className.includes("agent-expand-cue"));
  await view.wait(4500);
  assert.equal(view.layout(), "pill", "no second open");
});

test("the composer answers a restored question, and points at a card only when it shows one", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ messages: [user, { ...reply([askUser]), isStreaming: false }] });
  const answered = [];
  await React.act(async () =>
    view.interactions.restoreInteraction(
      { messageId: "a1", toolCallId: "c1", payload: QUESTION },
      (result) => answered.push(result)
    )
  );
  await view.settle();
  const composer = view.host.querySelector("textarea");
  assert.equal(composer.getAttribute("placeholder"), "Answer here…");
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      view.happyWindow.HTMLTextAreaElement.prototype,
      "value"
    ).set.call(composer, "Whatever is cheapest");
    composer.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });
  await React.act(async () => view.button("Send").click());
  assert.deepEqual(answered, [{ status: "answered", answers: { goal: "Whatever is cheapest" } }]);
  assert.deepEqual(globalThis.__chat.sent, [], "not sent as a new request");
});

// The answer card's Send was pressed: it is sending.
const sendCard = (view, toolCallId) =>
  React.act(async () =>
    view.approvals.useConnectorApprovalStore.setState(({ entries }) => {
      const key = view.approvals.approvalKey("a1", toolCallId);
      return { entries: { ...entries, [key]: { ...entries[key], state: "committing" } } };
    })
  );

test("the composer keeps Stop beside a card with no dismiss control, and never beside one with its own", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  const step = (id) => ({ ...askUser, id });
  await view.chat({
    busy: true,
    messages: [user, reply([step("c1"), step("c2"), step("c3"), slackCall])],
  });
  assert.ok(view.button("Stop"), "a running reply can be stopped");

  const cases = [
    ["c1", QUESTION, true],
    ["c2", KEY_CARD, true],
    ["c3", { kind: "connection", target: "slack" }, false],
  ];
  for (const [toolCallId, payload, stops] of cases) {
    await view.ask(toolCallId, payload);
    await view.settle();
    assert.equal(Boolean(view.button("Stop")), stops, `${payload.kind} card`);
    await React.act(async () =>
      view.interactions.cancelInteraction(view.approvals.approvalKey("a1", toolCallId))
    );
  }

  await view.askApproval("c5");
  await view.settle();
  assert.ok(!view.button("Stop"), "an answer card carries the turn");
  await sendCard(view, "c5");
  assert.ok(!view.button("Stop"), "and while it sends");
});

test("historical and regenerated carried sends cannot hide Stop for a new turn", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([{ ...slackCall, startedAt: 10 }])] });
  await view.askApproval("c5");
  await sendCard(view, "c5");
  assert.ok(!view.button("Stop"), "the current send carries its turn");

  const historical = {
    ...reply([{ ...slackCall, startedAt: 10 }], "Sending."),
    isStreaming: false,
  };
  await view.chat({
    busy: true,
    messages: [
      user,
      historical,
      { ...user, id: "u2", content: "Another task" },
      { ...reply([], "Working."), id: "a2" },
    ],
  });
  assert.ok(view.button("Stop"), "an older reply's send leaves the new turn stoppable");

  await view.chat({
    busy: true,
    messages: [
      user,
      {
        ...reply([{ ...slackCall, startedAt: 10 }], "Trying again."),
        turn: { startedAt: 100, status: "running" },
      },
    ],
  });
  assert.ok(view.button("Stop"), "a regenerated reply's carried send is from its old turn");
});

test("an answer card that waits or sends leaves the pill at rest, in the modal and minimized", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([slackCall], "Drafting it now.")] });
  await view.settle();
  assert.equal(view.layout(), "modal");
  assert.ok(view.button("Stop"), "the voice pill stops a streaming reply");
  await view.askApproval("c5");
  await view.settle();
  assert.ok(!view.button("Stop"), "no Stop while the card waits");
  assert.ok(view.button("Speak") && view.button("Type") && view.button("Close"));

  await sendCard(view, "c5");
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill");
  assert.ok(!view.button("Stop"), "the pill on its own offers no Stop while the card sends");
});

// A card (Slack unless given) waiting on Send after a spoken request, its Send
// recorded and left sending, and every press capture counted.
async function cardWaiting(t, card = {}) {
  const view = await mountWindow(t);
  const commits = [];
  const captures = [];
  Object.assign(view.happyWindow.electronAPI, {
    connectorCommit: (...args) => {
      commits.push(args);
      return new Promise(() => {});
    },
    captureSelectedText: async (options) => {
      captures.push(options);
      return null;
    },
  });
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([slackCall], "Here it is.")] });
  await view.askApproval("c5", card);
  await view.settle();
  const entry = () =>
    view.approvals.useConnectorApprovalStore.getState().entries[
      view.approvals.approvalKey("a1", "c5")
    ];
  // The hotkey while the card waits starts a take, as Speak does, reading
  // nothing from the app it was pressed in.
  const startReply = async () => {
    globalThis.__voice.events.length = 0;
    captures.length = 0;
    await React.act(async () => view.main.handlers.hotkey({ external: true }));
    assert.deepEqual(globalThis.__voice.events, ["stopReading", "start"]);
    assert.deepEqual(captures, [], "a reply take reads no selection or field");
  };
  const say = async (said) => {
    await React.act(async () => globalThis.__voice.callbacks.onTranscript(said, "submit"));
    await view.settle();
  };
  const speak = async (said) => {
    await startReply();
    await say(said);
  };
  // The composer's text, if one shows (never the card's own field).
  const composerText = () =>
    [...view.host.querySelectorAll("textarea")].find(
      (field) => !field.closest("[data-approval-card]")
    )?.value ?? "";
  return { view, commits, card: entry, startReply, say, speak, composerText };
}

test("a spoken yes sends the waiting Slack card, with nothing sent to the chat", async (t) => {
  const { view, commits, card, speak, composerText } = await cardWaiting(t);
  assert.equal(view.button("Speak").disabled, false, "Speak answers the card too");
  await speak("Yes, send it.");
  assert.equal(card().state, "committing");
  assert.deepEqual(commits, [["act-1", { body: SLACK_PREVIEW.body }]]);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(composerText(), "");
  // So main keeps the running request's Slack window, not the answering press's.
  assert.equal(view.main.requestsStarted, 0, "a reply starts no request");
});

test("a spoken no cancels the waiting Slack card", async (t) => {
  const { commits, card, speak } = await cardWaiting(t);
  await speak("No, don't post it.");
  assert.equal(card().state, "cancelled");
  assert.deepEqual(commits, []);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("spoken words that aren't a clear yes or no wait in the composer, and the card keeps waiting", async (t) => {
  const { commits, card, speak, composerText } = await cardWaiting(t);
  await speak("Change the second line to say Friday");
  assert.equal(card().state, "pending");
  assert.deepEqual(commits, []);
  assert.equal(composerText(), "Change the second line to say Friday");
});

test("a voice reply uses up the card's nudge, so a minimize after it never reopens the modal by itself", async (t) => {
  const { view, startReply, say } = await cardWaiting(t);
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.ok(view.button("Expand").className.includes("agent-expand-cue"), "cued while minimized");
  await startReply();
  await say("Change the second line to say Friday");
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.ok(!view.button("Expand").className.includes("agent-expand-cue"));
});

test("a voice notice from a take that answers the card times out while the card still waits", async (t) => {
  const { view, startReply } = await cardWaiting(t);
  await startReply();
  await React.act(async () => globalThis.__voice.callbacks.onEmpty());
  await view.settle();
  assert.match(view.host.textContent, /Didn't catch that/);
  await view.wait(5300);
  await view.settle();
  assert.doesNotMatch(view.host.textContent, /Didn't catch that/);
});

test("minimized, the hotkey opens the waiting card before the take, so a yes never sends it unseen", async (t) => {
  const { view, commits, card, startReply, say } = await cardWaiting(t);
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill");
  assert.equal(view.host.querySelector("[data-approval-card]"), null);
  await startReply();
  // Recording pauses the card's timed open, so only the take itself opens it.
  await React.act(async () => globalThis.__voice.set("recording"));
  await view.settle();
  assert.equal(view.layout(), "modal");
  assert.ok(
    view.host.querySelector("[data-approval-card]"),
    "the card shows while the user speaks"
  );
  await React.act(async () => globalThis.__voice.set("idle"));
  await say("Send it.");
  assert.equal(card().state, "committing");
  assert.equal(commits.length, 1);
});

test("a yes said after the card was minimized waits in the composer, never sent unseen", async (t) => {
  const { view, commits, card, startReply, say, composerText } = await cardWaiting(t);
  await startReply();
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  await say("Send it.");
  assert.equal(card().state, "pending");
  assert.deepEqual(commits, []);
  assert.equal(composerText(), "Send it.");
});

test("a yes whose card settled while it was spoken waits in the composer, never sent", async (t) => {
  const { view, commits, card, startReply, say, composerText } = await cardWaiting(t);
  await startReply();
  await React.act(async () => view.approvals.cancelApproval(card().key));
  await view.chat({
    busy: false,
    messages: [user, { ...reply([slackCall], "Here it is."), isStreaming: false }],
  });
  await say("Yes, send it.");
  assert.equal(card().state, "cancelled");
  assert.deepEqual(commits, []);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(composerText(), "Yes, send it.");
});

test("a yes whose card was prepared again while it was spoken waits in the composer, never sent", async (t) => {
  const { view, commits, card, startReply, say, composerText } = await cardWaiting(t);
  await startReply();
  // What a Send that lost its login, or a Retry, leaves: the same card, waiting on a new action.
  await React.act(async () =>
    view.approvals.useConnectorApprovalStore.setState(({ entries }) => ({
      entries: { ...entries, [card().key]: { ...card(), actionId: "act-2" } },
    }))
  );
  await say("Yes, send it.");
  assert.equal(card().state, "pending");
  assert.deepEqual(commits, []);
  assert.equal(composerText(), "Yes, send it.");
});

test("with a realtime-only provider, the hotkey opens the waiting card with the keyboard, never a take", async (t) => {
  const { view, commits, card } = await cardWaiting(t);
  globalThis.__voice.streamingOnlyProvider = true;
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill");
  globalThis.__voice.events.length = 0;
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();
  assert.equal(view.layout(), "modal");
  assert.ok(view.host.querySelector("[data-approval-card]"), "the card shows");
  assert.ok(
    [...view.host.querySelectorAll("textarea")].some(
      (field) => !field.closest("[data-approval-card]")
    ),
    "the composer shows, to type the answer"
  );
  assert.deepEqual(globalThis.__voice.events, []);
  assert.equal(card().state, "pending");
  assert.deepEqual(commits, []);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("a spoken yes never sends a card whose Send is blocked", async (t) => {
  const fields = { to: [], cc: [], subject: "Notes", body: "Here are the notes." };
  const { commits, card, speak, composerText } = await cardWaiting(t, {
    connectorId: "gmail",
    preview: {
      verbKey: "email",
      destinationLabel: "",
      accountLabel: "me@example.test",
      body: fields.body,
      fields,
    },
  });
  await speak("Send it.");
  assert.equal(card().state, "pending");
  assert.deepEqual(commits, []);
  assert.equal(composerText(), "Send it.");
});

test("a question minimized while the reply was spoken isn't answered unseen", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  const results = await view.ask("c1", TEXT_QUESTION);
  await view.settle();
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill");
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Friday", "submit"));
  await view.settle();
  assert.deepEqual(results, []);
  assert.deepEqual(globalThis.__chat.sent, []);
  // The words wait in the composer, which still answers the question with them.
  assert.equal(view.host.querySelector("textarea").value, "Friday");
  await React.act(async () => view.button("Send").click());
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { deadline: "Friday" } }]);
});

test("a spoken reply answers the question the turn waits on", async (t) => {
  const view = await mountWindow(t);
  const results = await askWhileCompact(view, TEXT_QUESTION);
  globalThis.__voice.events.length = 0;
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  assert.deepEqual(globalThis.__voice.events, ["stopReading", "start"]);
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Friday", "submit"));
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { deadline: "Friday" } }]);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("a spoken answer for a question the card moved past asks the one on screen again", async (t) => {
  const view = await mountWindow(t);
  const questions = [
    ...TEXT_QUESTION.questions,
    { id: "owner", kind: "text", prompt: "Who owns it?" },
  ];
  const results = await askWhileCompact(view, { kind: "questions", questions });
  const store = await view.vite.ssrLoadModule("/stores/agentInteractionStore.ts");
  const [key] = Object.keys(store.useAgentInteractionStore.getState().entries);
  const draft = () => store.useAgentInteractionStore.getState().entries[key].draft;
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  // The user moves the card on while still speaking.
  await React.act(async () => store.goToQuestion(key, 1));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Friday", "submit"));
  await view.settle();
  assert.deepEqual(draft(), {}, "the next question doesn't take the words");
  assert.match(view.host.textContent, /Who owns it\?/);
  assert.match(view.host.textContent, /Answer this question again/);
  assert.equal(view.host.querySelector("textarea")?.value ?? "", "", "nor does the composer");
  // Asked again, the answer goes to the question on screen.
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Sam", "submit"));
  await view.settle();
  assert.deepEqual(draft(), { owner: "Sam" });
  assert.deepEqual(results, []);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("words spoken while the user answered the question on its card wait in the composer", async (t) => {
  const view = await mountWindow(t);
  const results = await askWhileCompact(view, TEXT_QUESTION);
  const store = await view.vite.ssrLoadModule("/stores/agentInteractionStore.ts");
  const [key] = Object.keys(store.useAgentInteractionStore.getState().entries);
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  // The user types the answer on the card while still speaking.
  await React.act(async () => store.updateInteractionDraft(key, { deadline: "Tuesday" }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("um, actually", "submit"));
  await view.settle();
  assert.deepEqual(results, [], "nothing is answered for the user");
  assert.deepEqual(store.useAgentInteractionStore.getState().entries[key].draft, {
    deadline: "Tuesday",
  });
  assert.equal(view.host.querySelector("textarea").value, "um, actually");
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("the modal's glow is full on an empty chat, faint while speaking or working in one, gone at rest or while a card waits", async (t) => {
  const view = await mountWindow(t);
  const glow = () => view.host.querySelector(".agent-modal-glow").getAttribute("data-glow");
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  assert.equal(glow(), "strong");
  await React.act(async () => globalThis.__voice.set("recording"));
  assert.equal(glow(), "strong", "speaking into the empty chat, as the design's empty modal");
  await React.act(async () => globalThis.__voice.set("idle"));
  await view.chat({ busy: true, messages: [user, reply([slackCall])] });
  assert.equal(glow(), "soft");
  await view.askApproval("c5");
  await view.settle();
  assert.equal(glow(), "none");
  await view.chat({ busy: false, messages: [user, { ...reply([], "Done."), isStreaming: false }] });
  assert.equal(glow(), "none");
  await React.act(async () => globalThis.__voice.set("recording"));
  assert.equal(glow(), "soft", "speaking a follow-up in the chat");
});

for (const platform of ["darwin", "win32", "linux"]) {
  test(`the window's opaque surfaces need no backdrop blur on ${platform}`, async (t) => {
    const view = await mountWindow(t, { platform });
    assert.equal(view.host.querySelector(".agent-window").hasAttribute("data-blur"), false);
  });
}

test("a fork with nothing of its own yet shows its chip, not the new-chat prompt", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  assert.match(view.host.textContent, /What can I help with/);
  await view.chat({
    messages: [user, { ...reply([], "Here is the plan."), isStreaming: false }],
    forkOrigin: {
      parentConversationId: 1,
      parentTitle: "Plan",
      context: null,
      copiedMessageCount: 2,
    },
  });
  await view.settle();
  assert.match(view.host.textContent, /Forked from/);
  assert.doesNotMatch(view.host.textContent, /What can I help with|Here is the plan/);
});

test("a fork of a reply left waiting on a question shows it, for the composer to answer", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  const asking = {
    ...askUser,
    status: "stopped",
    interaction: { payload: QUESTION, state: "interrupted" },
  };
  await view.chat({
    messages: [user, { ...reply([asking]), isStreaming: false }],
    forkOrigin: {
      parentConversationId: 1,
      parentTitle: "Plan",
      context: null,
      copiedMessageCount: 2,
    },
  });
  // As the fork's chat restores a question its last reply left unanswered.
  await React.act(async () =>
    view.interactions.restoreInteraction(
      { messageId: "a1", toolCallId: "c1", payload: QUESTION },
      () => {}
    )
  );
  await view.settle();
  assert.match(view.host.textContent, /Forked from/);
  assert.ok(view.host.querySelector("[data-interaction-card]"), "the question is on screen");
  assert.equal(view.host.querySelector(COMPOSER).getAttribute("placeholder"), "Answer here…");
});

test("a held command over a waiting connect card types with the usual placeholder", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await view.ask("c1", { kind: "connection", target: "slack" });
  await view.settle();
  await React.act(async () => view.button("Expand").click());
  await view.settle();
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  // A wake-word command while the turn runs waits in the typing composer.
  await React.act(async () => view.main.handlers.command({ text: "and Linear too" }));
  await view.settle();
  assert.equal(view.layout(), "typing");
  assert.notEqual(
    view.host.querySelector("textarea").getAttribute("placeholder"),
    "Answer on the card above…",
    "no card shows above this composer"
  );
});

test("only the pill that reads Waiting for answer, or a notice, asks for the wide window", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await view.settle();
  assert.deepEqual(
    [view.main.layouts.at(-1).layout, view.main.layouts.at(-1).wide],
    ["pill", undefined],
    "the thinking pill stays narrow"
  );
  await view.ask("c1", QUESTION);
  await view.settle();
  await React.act(async () => view.button("Expand").click());
  await view.settle();
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.deepEqual(
    [view.main.layouts.at(-1).layout, view.main.layouts.at(-1).wide],
    ["pill", true]
  );
  await React.act(async () => view.button("Expand").click());
  await view.settle();
  await React.act(async () => view.host.querySelector('[role="radio"]').click());
  await view.settle();
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.deepEqual(
    [view.main.layouts.at(-1).layout, view.main.layouts.at(-1).wide],
    ["pill", undefined],
    "narrow again once answered"
  );

  // A notice in the pill (here: the hotkey while dictation has the mic).
  await view.chat({ busy: false, messages: [user, { ...reply([], "Done."), isStreaming: false }] });
  await view.settle();
  globalThis.__voice.startResult = "refused";
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  assert.match(view.host.textContent, /Dictation is using the mic/);
  assert.deepEqual(
    [view.main.layouts.at(-1).layout, view.main.layouts.at(-1).wide],
    ["pill", true],
    "a notice has room to read"
  );
});

test("an answer card the reply opened the modal for still opens it again after a minimize", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([slackCall])] });
  await view.askApproval("c5");
  await view.settle();
  assert.equal(view.layout(), "modal", "the reply's step opened it");
  // In the modal the card has its own Send: the voice pill is the turn's, not waiting.
  assert.ok(view.host.querySelector("[data-approval-card]"));
  assert.doesNotMatch(view.host.textContent, /Waiting for answer/);

  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill");
  assert.match(view.host.textContent, /Waiting for answer/);
  assert.ok(view.button("Expand").className.includes("agent-expand-cue"));
  await view.wait(2800);
  assert.equal(view.layout(), "pill");
  await view.wait(1500);
  await view.settle();
  assert.equal(view.layout(), "modal", "opened about four seconds after the minimize");
  assert.equal(composers(view), 0, "a voice request opens with no composer");
});

test("in the voice modal the pill waits for a question, and Expand adds no composer", async (t) => {
  const view = await mountWindow(t);
  await askWhileCompact(view);
  await React.act(async () => view.button("Expand").click());
  await view.settle();
  assert.equal(view.layout(), "modal");
  assert.equal(composers(view), 0);
  assert.match(view.host.textContent, /Waiting for answer/);
});

test("a click on a card above the pill asks for the keyboard", async (t) => {
  const view = await mountWindow(t);
  await askWhileCompact(view);
  assert.equal(view.main.layouts.at(-1).focus, false);
  const card = view.host.querySelector("[data-interaction-card]");
  await React.act(async () =>
    card.dispatchEvent(new view.happyWindow.PointerEvent("pointerdown", { bubbles: true }))
  );
  await view.settle();
  assert.deepEqual(
    [view.main.layouts.at(-1).layout, view.main.layouts.at(-1).focus],
    ["standalone", true]
  );
});

test("a reply never reopens a modal the user opened and then minimized", async (t) => {
  const view = await mountWindow(t);
  await askWhileCompact(view);
  await React.act(async () => view.button("Expand").click());
  await view.settle();
  await React.act(async () => view.host.querySelector('[role="radio"]').click());
  await view.settle();
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(view.layout(), "pill");

  await view.chat({
    messages: [user, reply([{ ...askUser, status: "completed" }], "Optimizing for speed.")],
  });
  await view.settle();
  assert.equal(view.layout(), "pill");
});

test("a step's moment to show its card starts once, however often the reply streams", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  const search = { id: "c2", name: "search_notes", arguments: "{}", status: "completed" };
  const streaming = (reasoning) => ({ ...reply([search]), reasoning });
  await view.chat({ busy: true, messages: [user, streaming("a")] });
  // Reasoning streams in every 60 ms, well inside the 300 ms each time.
  for (let i = 0; i < 8; i++) {
    await view.wait(60);
    await view.chat({ messages: [user, streaming("a".repeat(i + 2))] });
  }
  assert.equal(view.layout(), "modal");
});

test("a card restored from a turn that ended doesn't wait anything", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ messages: [user, { ...reply([askUser]), isStreaming: false }] });
  await React.act(async () =>
    view.interactions.restoreInteraction(
      { messageId: "a1", toolCallId: "c1", payload: QUESTION },
      () => {}
    )
  );
  await view.settle();
  assert.equal(view.layout(), "pill");
  assert.doesNotMatch(view.host.textContent, /Waiting for answer/);
  assert.ok(!view.button("Expand")?.className.includes("agent-expand-cue"));
});

test("on a connect card the composer points at the card", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await view.ask("c1", { kind: "connection", target: "slack" });
  await view.settle();
  const composer = view.host.querySelector("textarea");
  assert.equal(composer.getAttribute("placeholder"), "Answer on the card above…");
});

for (const [what, payload] of [
  ["a key card", { kind: "apiKey", provider: "openai", providerName: "OpenAI" }],
  ["a text question", TEXT_QUESTION],
]) {
  test(`${what} that arrives while a message is being typed opens in the modal and leaves the message the keyboard`, async (t) => {
    const view = await mountWindow(t);
    const { document } = view.happyWindow;
    document.hasFocus = () => true;
    await React.act(async () => view.main.handlers.hotkey({ external: false }));
    await view.settle();
    await view.chat({ busy: true, messages: [user, reply([askUser])] });
    await React.act(async () => view.button("Type").click());
    await view.settle();
    const typing = view.host.querySelector("textarea");
    typing.focus();
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(
        view.happyWindow.HTMLTextAreaElement.prototype,
        "value"
      ).set.call(typing, "and also check my cal");
      typing.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
    });

    await view.ask("c1", payload);
    // Not even during the fade: the card never takes the keyboard from the message.
    const field = () => view.host.querySelector("[data-interaction-card] input");
    assert.ok(document.activeElement !== field(), "the card's field doesn't take it on arrival");
    await view.settle();
    assert.equal(view.layout(), "modal");
    assert.equal(view.host.querySelector(`${COMPOSER}`).value, "and also check my cal");
    assert.ok(document.activeElement !== field(), "nor once the modal shows");
    // Compared by identity: a failed deep-equal of two DOM nodes inspects the whole document.
    assert.ok(
      document.activeElement === view.host.querySelector(COMPOSER),
      "the message keeps the keyboard"
    );
    assert.equal(field().value, "", "nothing landed in the card");
  });
}

test("the typing composer never answers a restored question it doesn't show", async (t) => {
  const view = await mountWindow(t);
  await view.chat({ messages: [user, { ...reply([askUser]), isStreaming: false }] });
  const answered = [];
  await React.act(async () =>
    view.interactions.restoreInteraction(
      { messageId: "a1", toolCallId: "c1", payload: QUESTION },
      (result) => answered.push(result)
    )
  );
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  assert.equal(view.layout(), "typing");
  const composer = view.host.querySelector("textarea");
  assert.notEqual(composer.getAttribute("placeholder"), "Answer here…");
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      view.happyWindow.HTMLTextAreaElement.prototype,
      "value"
    ).set.call(composer, "What is on my calendar today?");
    composer.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });
  await React.act(async () => view.button("Send").click());
  assert.deepEqual(globalThis.__chat.sent, ["What is on my calendar today?"], "a new request");
  assert.deepEqual(answered, [], "the old question is left as it was");
});

test("a question that arrives at the pill opens the card without widening the pill first", async (t) => {
  const view = await mountWindow(t);
  await askWhileCompact(view);
  const firstCard = view.main.layouts.findIndex((request) => request.layout === "standalone");
  assert.ok(firstCard > 0);
  assert.ok(
    view.main.layouts.slice(0, firstCard).every((request) => !request.wide),
    "no wide pill shown for a moment before the card"
  );
});

for (const [what, payload] of [
  ["a question", QUESTION],
  ["a key card", KEY_CARD],
]) {
  test(`the timed open of ${what} never takes the keyboard from the app the user went to`, async (t) => {
    const view = await mountWindow(t);
    const { document } = view.happyWindow;
    await React.act(async () => view.main.handlers.open({ layout: "modal" }));
    await view.settle();
    await view.chat({ busy: true, messages: [user, reply([askUser])] });
    await view.ask("c1", payload);
    await view.settle();
    await React.act(async () => view.button("Minimize").click());
    await view.settle();
    // The window lost the keyboard (main blurred it on Windows and Linux; on
    // macOS the user is in another app), and the user types there.
    document.hasFocus = () => false;
    await view.wait(4300);
    await view.settle();
    assert.equal(view.layout(), "modal", "the timed open");
    assert.equal(view.main.layouts.at(-1).focus, false, "main isn't asked for the keyboard");
    assert.ok(!view.host.querySelector("[data-interaction-card]").contains(document.activeElement));

    // Pointing at the window gives it the keyboard.
    document.hasFocus = () => true;
    await pointer(view, view.host.querySelector(".agent-window-content"), "pointerdown");
    await view.settle();
    assert.equal(view.main.layouts.at(-1).focus, true);
  });
}

test("a message typed before a question arrives is never sent as its answer", async (t) => {
  const view = await mountWindow(t);
  const { document } = view.happyWindow;
  document.hasFocus = () => true;
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await React.act(async () => view.button("Type").click());
  await view.settle();
  const typing = view.host.querySelector("textarea");
  typing.focus();
  await setDraft(view, typing, "and also check my cal");
  const results = await view.ask("c1", TEXT_QUESTION);
  await view.settle();
  assert.equal(view.layout(), "modal");
  const composer = view.host.querySelector(COMPOSER);
  assert.equal(composer.value, "and also check my cal");
  assert.equal(view.button("Send").disabled, true, "Send stays off: the turn is busy");
  await React.act(async () =>
    composer.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    )
  );
  assert.deepEqual(results, [], "Enter doesn't answer the question with the message");
  assert.deepEqual(globalThis.__chat.sent, []);

  // Once the message is gone, the composer answers the question as usual.
  await setDraft(view, composer, "");
  assert.equal(composer.getAttribute("placeholder"), "Answer here…");
  await setDraft(view, composer, "Friday");
  await React.act(async () => view.button("Send").click());
  assert.deepEqual(results, [{ status: "answered", answers: { deadline: "Friday" } }]);
});

test("a spoken command that arrives while a question waits is held as a message, never its answer", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  const results = await view.ask("c1", TEXT_QUESTION);
  await view.settle();
  // A wake-word command while the question waits goes into the composer.
  await React.act(async () => view.main.handlers.command({ text: "and email Dana" }));
  await view.settle();
  const composer = view.host.querySelector(COMPOSER);
  assert.equal(composer.value, "and email Dana");
  assert.notEqual(composer.getAttribute("placeholder"), "Answer here…");
  await React.act(async () =>
    composer.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    )
  );
  assert.deepEqual(results, [], "Enter doesn't answer the question with the command");
  assert.deepEqual(globalThis.__chat.sent, []);

  // Answered on its card, the question goes; once the turn ends the command can be sent.
  const field = view.host.querySelector("[data-interaction-card] input");
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(view.happyWindow.HTMLInputElement.prototype, "value").set.call(
      field,
      "Friday"
    );
    field.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });
  await React.act(async () => field.form.requestSubmit());
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { deadline: "Friday" } }]);
  await view.chat({ busy: false, messages: [user, { ...reply([askUser]), isStreaming: false }] });
  await view.settle();
  await React.act(async () => view.button("Send").click());
  assert.deepEqual(globalThis.__chat.sent, ["and email Dana"]);
});

test("back to the window by focus alone, a key card that came meanwhile takes the keyboard from the empty composer", async (t) => {
  const view = await mountWindow(t);
  const { document } = view.happyWindow;
  document.hasFocus = () => true;
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.settle();
  const composer = view.host.querySelector(COMPOSER);
  assert.ok(document.activeElement === composer, "the empty composer has the caret");
  // The user goes to another app (the caret stays put); the key card arrives meanwhile.
  document.hasFocus = () => false;
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await view.ask("c1", KEY_CARD);
  await view.settle();
  assert.ok(document.activeElement === composer, "nothing moves while the user is away");
  // Back by Alt-Tab: the window gets focus, nothing is clicked.
  document.hasFocus = () => true;
  await React.act(async () => view.happyWindow.dispatchEvent(new view.happyWindow.Event("focus")));
  await view.settle();
  assert.ok(
    document.activeElement === view.host.querySelector(KEY_FIELD),
    "a pasted key lands in the key field"
  );
});

test("Keyboard on a waiting key card puts the keyboard in the key field, not the composer", async (t) => {
  const view = await mountWindow(t);
  const { document } = view.happyWindow;
  document.hasFocus = () => true;
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await view.ask("c1", KEY_CARD);
  await view.settle();
  const type = view.button("Type");
  type.focus();
  await React.act(async () => type.click());
  await view.settle();
  await view.settle();
  assert.equal(view.layout(), "modal");
  assert.ok(document.activeElement === view.host.querySelector(KEY_FIELD), "after the fade too");
});

test("a restored question never takes the keyboard, so Esc still closes the window", async (t) => {
  const view = await mountWindow(t);
  const { document } = view.happyWindow;
  document.hasFocus = () => true;
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await view.chat({ messages: [user, { ...reply([askUser]), isStreaming: false }] });
  const answered = [];
  await React.act(async () =>
    view.interactions.restoreInteraction(
      { messageId: "a1", toolCallId: "c1", payload: QUESTION },
      (result) => answered.push(result)
    )
  );
  await view.settle();
  const expand = view.button("Expand");
  expand.focus();
  await React.act(async () => expand.click());
  await view.settle();
  assert.equal(view.layout(), "modal");
  const card = view.host.querySelector("[data-interaction-card]");
  assert.ok(card);
  assert.ok(!card.contains(document.activeElement), "no focus in the restored card");
  await React.act(async () => view.happyWindow.dispatchEvent(new view.happyWindow.Event("focus")));
  assert.ok(!card.contains(document.activeElement), "nor when the window gets the keyboard");
  assert.deepEqual(answered, []);
});

test("a card laid out under a resting cursor keeps its timed open", async (t) => {
  const view = await mountWindow(t);
  await askWhileCompact(view);
  const frame = view.host.querySelector("[data-interaction-card]").closest(".agent-chat-scroll");
  // Chromium replays a resting cursor's position after layout, with no movement.
  await pointer(view, frame, "pointerover");
  await pointer(view, frame, "pointermove");
  await view.wait(4300);
  await view.settle();
  assert.equal(view.layout(), "modal", "the timed open still happens");
});

test("moving the pointer over a card above the pill uses up its timed open", async (t) => {
  const view = await mountWindow(t);
  await askWhileCompact(view);
  const frame = view.host.querySelector("[data-interaction-card]").closest(".agent-chat-scroll");
  await pointer(view, frame, "pointermove", { movementX: 4, movementY: 1 });
  await view.wait(4300);
  await view.settle();
  assert.equal(view.layout(), "standalone", "the user pointing at it keeps it above the pill");
  assert.ok(!view.button("Expand").className.includes("agent-expand-cue"));
});

for (const [what, payload, draft] of [
  ["a key card, with a message being written", KEY_CARD, "and also check my cal"],
  ["a text question", TEXT_QUESTION, ""],
  ["a text question, with a message being written", TEXT_QUESTION, "and also check my cal"],
]) {
  test(`back from another app, the field the user clicks on ${what} keeps the keyboard`, async (t) => {
    const view = await mountWindow(t);
    const { document } = view.happyWindow;
    document.hasFocus = () => true;
    await React.act(async () => view.main.handlers.hotkey({ external: false }));
    await view.settle();
    await view.chat({ busy: true, messages: [user, reply([askUser])] });
    await React.act(async () => view.button("Type").click());
    await view.settle();
    const typing = view.host.querySelector("textarea");
    typing.focus();
    if (draft) await setDraft(view, typing, draft);
    // The user goes to another app; the card arrives meanwhile.
    typing.blur();
    document.hasFocus = () => false;
    await view.ask("c1", payload);
    await view.settle();
    // Back, a click into the card's own field.
    const field = view.host.querySelector("[data-interaction-card] input");
    document.hasFocus = () => true;
    await pointer(view, field, "pointerdown");
    field.focus();
    await React.act(async () =>
      view.happyWindow.dispatchEvent(new view.happyWindow.Event("focus"))
    );
    await view.settle();
    await view.settle();
    // Compared by identity: a failed deep-equal of two DOM nodes inspects the whole document.
    assert.ok(document.activeElement === field, "the composer doesn't take it back");
  });
}

test("the modal's composer never takes the keyboard while a restored key card shows", async (t) => {
  const view = await mountWindow(t);
  const { document } = view.happyWindow;
  document.hasFocus = () => true;
  await view.chat({ messages: [user, { ...reply([askUser]), isStreaming: false }] });
  await React.act(async () =>
    view.interactions.restoreInteraction(
      { messageId: "a1", toolCallId: "c1", payload: KEY_CARD },
      () => {}
    )
  );
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.settle();
  assert.ok(view.host.querySelector(KEY_FIELD), "the restored key card shows");
  assert.ok(
    document.activeElement !== view.host.querySelector(COMPOSER),
    "a pasted key can't land in the message"
  );
});

test("a spoken command after a timed open made while away asks for the keyboard again", async (t) => {
  const view = await mountWindow(t);
  const { document } = view.happyWindow;
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  await view.ask("c1", QUESTION);
  await view.settle();
  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  document.hasFocus = () => false;
  await view.wait(4300);
  await view.settle();
  assert.equal(view.main.layouts.at(-1).focus, false, "the timed open while away");
  await React.act(async () => view.interactions.cancelInteraction("a1::c1"));
  const done = { ...reply([{ ...askUser, status: "completed" }], "ok"), isStreaming: false };
  await view.chat({ busy: false, messages: [user, done] });
  await view.settle();
  // A wake-word command, whose reply asks a text question.
  await React.act(async () => view.main.handlers.command({ text: "draft a reply" }));
  const asking = {
    id: "a2",
    role: "assistant",
    content: "",
    isStreaming: true,
    toolCalls: [{ id: "c9", name: "ask_user", arguments: "{}", status: "executing" }],
  };
  const second = { id: "u2", role: "user", content: "draft a reply", isStreaming: false };
  await view.chat({ busy: true, messages: [user, done, second, asking] });
  await view.ask("c9", TEXT_QUESTION, "a2");
  await view.settle();
  assert.equal(view.main.layouts.at(-1).focus, true, "the question can be typed into");
});

test("a reply that still claims an action nothing did says it wasn't done", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.chat({
    messages: [
      { id: "u1", role: "user", content: "Email Gabe", isStreaming: false },
      {
        id: "a1",
        role: "assistant",
        content: "I've sent it.",
        isStreaming: false,
        turn: { startedAt: 1, finishedAt: 2, status: "complete", unbackedClaim: true },
      },
    ],
  });
  await view.settle();
  assert.match(
    view.host.textContent,
    /Not actually done: nothing ran for what this reply says it did\./
  );
});

const finished = { ...reply([], "Here is the plan."), isStreaming: false };

test("Close starts a new chat, and a command that arrives after it goes to that chat", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ messages: [user, finished] });

  await React.act(async () => view.button("Close").click());
  assert.equal(globalThis.__chat.newChats, 1);
  await React.act(async () => view.main.handlers.command({ text: "What's next?" }));
  await view.settle();
  assert.deepEqual(globalThis.__chat.sent, ["What's next?"]);
  assert.deepEqual(globalThis.__chat.sentAfterNewChats, [1], "sent in the new chat");
  assert.equal(globalThis.__chat.newChats, 1, "only one new chat");
  assert.equal(view.main.requestsStarted, 1, "main hears of the new request");
});

test("Continue carries on a paused turn, keeping that turn's Slack window", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({
    messages: [user, { ...finished, turn: { startedAt: 1, status: "step_limit" } }],
  });
  await React.act(async () => view.button("Continue").click());
  await view.settle();
  assert.equal(globalThis.__chat.sent.length, 1, "the turn carries on");
  assert.equal(view.main.requestsStarted, 0, "as the same request");
});

test("Esc on an idle window starts a new chat; over a running reply it only stops the reply", async (t) => {
  const view = await mountWindow(t);
  const escape = () =>
    React.act(async () =>
      view.happyWindow.document.dispatchEvent(
        new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
    );
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: true, messages: [user, reply([], "Here is")] });
  await escape();
  assert.equal(globalThis.__chat.cancels, 1);
  assert.equal(globalThis.__chat.newChats, 0, "the reply stops, the chat stays");

  await view.chat({ busy: false, messages: [user, finished] });
  await escape();
  await view.settle();
  assert.equal(globalThis.__chat.newChats, 1);
});

test("in a call, Esc stops a running turn the call isn't speaking (a Regenerate)", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ messages: [user, finished] });
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({ busy: true, messages: [user, reply([], "Here is")] });

  await React.act(async () =>
    view.happyWindow.document.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  assert.equal(globalThis.__chat.cancels, 1);
  assert.ok(view.button("End call"), "the call goes on");
  await view.waitForLayout("modal");
  assert.ok(!view.main.layouts.at(-1).call, "a call in the modal isn't resized as one");
});

test("in a call, Esc while a card sends stops only speech: the send's turn goes on", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ messages: [user, finished] });
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({ busy: true, messages: [user, reply([slackCall], "Posting it.")] });
  await view.askApproval("c5");
  await sendCard(view, "c5");

  await React.act(async () =>
    view.happyWindow.document.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  assert.equal(globalThis.__chat.cancels, 0, "its outcome is still told");
  assert.ok(view.button("End call"), "the call goes on");
  await view.waitForLayout("modal");
});

test("in a call, Esc in a waiting card's field stops its turn, as the card has no Cancel", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ messages: [user, finished] });
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({ busy: true, messages: [user, reply([slackCall], "Posting it.")] });
  await view.askApproval("c5");

  await React.act(async () =>
    view.host
      .querySelector("[data-approval-card] textarea")
      .dispatchEvent(
        new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
  );
  assert.equal(globalThis.__chat.cancels, 1);
  assert.ok(view.button("End call"), "the call goes on");
});

test("a call's transcript shrinks into its pill before the compact pill takes its place", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ messages: [user, finished] });
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.waitForLayout("modal");
  const modal = () => view.host.querySelector(".agent-modal");
  const headerMinimize = view.host.querySelector(
    '.agent-modal header button[aria-label="Minimize"]'
  );

  await React.act(async () => headerMinimize.click());
  assert.equal(modal()?.dataset.callPanel, "leaving", "the panel shrinks first");
  assert.match(
    modal().style.getPropertyValue("--call-pill-inset"),
    /^-?[\d.]+px -?[\d.]+px -?[\d.]+px -?[\d.]+px$/,
    "into the pill's box"
  );
  assert.equal(view.layout(), "modal", "while the window still holds it");
  assert.equal(
    view.host.querySelector(".agent-window-content").dataset.instant,
    "true",
    "and the pill will show again at once"
  );

  await view.wait(400);
  assert.equal(modal(), null, "then the window goes back to the call's compact pill");
  assert.ok(view.host.querySelector("[data-voice-pill]"));
});

test("Esc over selected text clears the selection and keeps the chat", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: false, messages: [user, finished] });
  const { document } = view.happyWindow;
  const selection = view.happyWindow.getSelection();
  selection.selectAllChildren(document.body);
  assert.equal(selection.isCollapsed, false);

  await React.act(async () =>
    document.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  await view.settle();
  assert.equal(globalThis.__chat.newChats, 0, "the chat stays");
  assert.equal(selection.isCollapsed, true);
});

test("main's dismiss starts a new chat; Minimize keeps it", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ messages: [user, finished] });

  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.equal(globalThis.__chat.newChats, 0);

  await React.act(async () => view.main.handlers.dismiss());
  await view.settle();
  assert.equal(globalThis.__chat.newChats, 1);
});

const defer = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const write = async (view, text) => {
  const field = view.host.querySelector("textarea");
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      view.happyWindow.HTMLTextAreaElement.prototype,
      "value"
    ).set.call(field, text);
    field.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });
  await React.act(async () => view.button("Send").click());
};
test("an unreadable optional selection does not replace the assistant's voice status", async (t) => {
  const view = await mountWindow(t);
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "unavailable",
    code: "accessibility_unavailable",
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();
  assert.doesNotMatch(view.host.textContent, /could not safely read/);
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Hello", "submit"));
  assert.deepEqual(globalThis.__chat.sent, ["Hello"]);
  assert.equal(globalThis.__chat.sentOptions[0].selectedContext, undefined);
});

test("a selection known to be too large still warns instead of being silently dropped", async (t) => {
  const view = await mountWindow(t);
  view.happyWindow.electronAPI.captureSelectedText = async () => ({ status: "too_large" });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();
  assert.match(view.host.textContent, /selection is too large/i);
});

test("voice errors keep typing and expansion available and expire without hiding the chat", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await React.act(async () => globalThis.__voice.callbacks.onError("A provider failure"));
  await view.settle();
  assert.match(view.host.textContent, /Couldn't transcribe that/);
  assert.equal(
    view.host.querySelector('span[title*="A provider failure"]').title,
    "Couldn't transcribe that\nA provider failure"
  );
  assert.ok(view.button("Expand"));
  assert.ok(view.button("Type"));
  await view.wait(5200);
  await view.settle();
  assert.doesNotMatch(view.host.textContent, /Couldn't transcribe that/);
  assert.equal(view.layout(), "pill");
  assert.equal(view.main.layouts.at(-1).wide, undefined);
  assert.equal(globalThis.__chat.newChats, 0);
});

test("a new take clears a voice error before its notice timer fires", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await React.act(async () => globalThis.__voice.callbacks.onEmpty());
  await view.settle();
  assert.match(view.host.textContent, /Didn't catch that/);
  await React.act(async () => view.button("Speak").click());
  await view.settle();
  assert.doesNotMatch(view.host.textContent, /Didn't catch that/);
  assert.deepEqual(
    globalThis.__voice.events.filter((event) => event === "start"),
    ["start", "start"]
  );
});

test("late press capture cannot enter the next request", async (t) => {
  const view = await mountWindow(t);
  const settings = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  settings.useSettingsStore.setState({ voiceAgentScreenContext: true });
  const selection = defer(),
    screen = defer();
  view.happyWindow.electronAPI.captureSelectedText = () => selection.promise;
  let screenCaptures = 0;
  view.happyWindow.electronAPI.captureScreenContext = () =>
    ++screenCaptures === 1 ? screen.promise : Promise.resolve(null);
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.wait(20);
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("first unrelated request", "submit")
  );
  await view.wait(3150);
  assert.equal(globalThis.__chat.sent.length, 1);
  assert.equal(globalThis.__chat.sentOptions[0].attachment, undefined);
  await React.act(async () => {
    selection.resolve({ status: "selected", text: "OLD PRIVATE SELECTION" });
    screen.resolve({ data: "OLD_SCREEN_IMAGE", mediaType: "image/jpeg" });
  });
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  await write(view, "second unrelated request");
  assert.equal(globalThis.__chat.sentOptions[1].selectedContext, undefined);
  assert.equal(globalThis.__chat.sentOptions[1].attachment, undefined);
});

for (const result of ["A fuller introduction.", null]) {
  test(`selected-text voice ${result === null ? "questions stay in chat" : "edits replace the selection"}`, async (t) => {
    const view = await mountWindow(t);
    const replacements = [];
    view.happyWindow.electronAPI.captureSelectedText = async () => ({
      status: "selected",
      sessionId: "selection-1",
      text: "Short introduction.",
      characterCount: 19,
    });
    view.happyWindow.electronAPI.replaceSelectedText = async (...args) => {
      replacements.push(args);
      return { success: true };
    };
    globalThis.__selectionEdits.result = result;
    await React.act(async () => view.main.handlers.hotkey({ external: true }));
    const instruction = result === null ? "What does this mean?" : "Elaborate this introduction";
    await React.act(async () => globalThis.__voice.callbacks.onTranscript(instruction, "submit"));
    if (result === null) {
      assert.deepEqual(replacements, []);
      assert.deepEqual(globalThis.__chat.sent, [instruction]);
      assert.equal(globalThis.__chat.sentOptions[0].selectedContext.text, "Short introduction.");
      assert.equal("sessionId" in globalThis.__chat.sentOptions[0].selectedContext, false);
    } else {
      assert.deepEqual(replacements, [
        ["selection-1", result, { restoreClipboard: true, allowClipboardFallback: false }],
      ]);
      assert.deepEqual(globalThis.__chat.sent, []);
    }
  });
}

for (const instruction of [
  "Clean up the highlighted text.",
  "Paste the cleaned up version of the highlighted text.",
  "Add emojis to this",
]) {
  test(`selected-text natural edit invokes editSelectedText: ${instruction}`, async (t) => {
    const view = await mountWindow(t);
    const replacements = [];
    view.happyWindow.electronAPI.captureSelectedText = async () => ({
      status: "selected",
      sessionId: "selection-natural",
      text: "rough draft text",
      characterCount: 16,
    });
    view.happyWindow.electronAPI.replaceSelectedText = async (...args) => {
      replacements.push(args);
      return { success: true };
    };
    globalThis.__selectionEdits.result = "Cleaned up text.";
    await React.act(async () => view.main.handlers.hotkey({ external: true }));
    await React.act(async () => globalThis.__voice.callbacks.onTranscript(instruction, "submit"));
    assert.equal(globalThis.__selectionEdits.calls.length, 1, instruction);
    assert.equal(globalThis.__selectionEdits.calls[0].instruction, instruction);
    assert.equal(globalThis.__selectionEdits.calls[0].selectedText, "rough draft text");
    assert.deepEqual(
      replacements,
      [
        [
          "selection-natural",
          "Cleaned up text.",
          { restoreClipboard: true, allowClipboardFallback: false },
        ],
      ],
      instruction
    );
    assert.deepEqual(globalThis.__chat.sent, [], instruction);
  });
}

test("selected-text pass-through returning null falls back to chat and releases the capture", async (t) => {
  const view = await mountWindow(t);
  const replacements = [];
  const released = [];
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "selection-fallback",
    text: "rough draft text",
    characterCount: 16,
  });
  view.happyWindow.electronAPI.replaceSelectedText = async (...args) => {
    replacements.push(args);
    return { success: true };
  };
  view.happyWindow.electronAPI.cancelSelectionEdit = async (id) => {
    released.push(id);
    return { success: true };
  };
  globalThis.__selectionEdits.result = null;
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Add emojis to this", "submit")
  );
  assert.equal(globalThis.__selectionEdits.calls.length, 1);
  assert.deepEqual(replacements, []);
  assert.deepEqual(released, ["selection-fallback"]);
  assert.deepEqual(globalThis.__chat.sent, ["Add emojis to this"]);
  assert.equal(globalThis.__chat.sentOptions[0].selectedContext.text, "rough draft text");
});

test("selected-text non-edit assistant command skips editSelectedText and releases the capture", async (t) => {
  const view = await mountWindow(t);
  const released = [];
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "selection-stale",
    text: "unrelated highlighted text",
    characterCount: 26,
  });
  view.happyWindow.electronAPI.cancelSelectionEdit = async (id) => {
    released.push(id);
    return { success: true };
  };
  globalThis.__selectionEdits.result = "SHOULD NOT RUN";
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Check my calendar", "submit")
  );
  assert.deepEqual(globalThis.__selectionEdits.calls, []);
  assert.deepEqual(released, ["selection-stale"]);
  assert.deepEqual(globalThis.__chat.sent, ["Check my calendar"]);
});

// Use the same final text across requests unless a case needs a specific reply.
async function spokenResponse(
  t,
  path,
  request,
  {
    selected,
    success = true,
    onlyRead = true,
    content = "**All set**",
    history = [],
    tools = [],
    noTarget = false,
  } = {}
) {
  const view = await mountWindow(t, { platform: "darwin" });
  const writes = [];
  const released = [];
  let hides = 0;
  const target = selected
    ? { status: "selected", sessionId: "selection", text: "Original" }
    : { status: "editable", sessionId: "original" };
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => (noTarget ? { status: "none" } : target),
    desktopAgent: {
      evaluateInstant: async ({ text }) => {
        writes.push(["instant", text]);
        return { matched: false };
      },
    },
    pasteAtCapturedTarget: async (...args) => {
      writes.push(["insert", ...args]);
      return { success };
    },
    replaceSelectedText: async (...args) => {
      writes.push(["replace", ...args]);
      return { success };
    },
    cancelSelectionEdit: async (id) => released.push(id),
    agentWindowHide: async () => {
      hides++;
      return true;
    },
  });
  if (path === "call") {
    await callTurn(view, request);
  } else {
    await React.act(async () => view.main.handlers.hotkey({ external: true }));
    await React.act(async () => globalThis.__voice.callbacks.onTranscript(request, "submit"));
  }
  const options = globalThis.__chat.sentOptions[0];
  assert.deepEqual(globalThis.__chat.sent, [request]);
  const answer = reply(tools, content);
  const messages = [...history, { ...user, content: request }];
  await view.chat({ busy: true, messages: [...messages, answer] });
  await React.act(async () =>
    options.onComplete?.({
      assistantId: answer.id,
      content: answer.content,
      toolCalls: answer.toolCalls,
      onlyRead,
    })
  );
  await view.chat({ busy: false, messages: [...messages, { ...answer, isStreaming: false }] });
  await view.settle();
  assert.equal(hides, 0);
  return { view, options, writes, released };
}

for (const path of ["shortcut", "call"]) {
  for (const request of [
    "What is the weather in Tokyo?",
    "Tell me about Tokyo",
    "Write a thank-you note to my team",
    "Maybe put something here",
  ]) {
    test(`${path}: ${request} stays in the panel until Insert`, async (t) => {
      const { view, options, writes } = await spokenResponse(t, path, request);
      assert.equal(options.plainTextResponse, undefined);
      if (path === "call") assert.ok(options.voice);
      assert.equal(view.layout(), "modal");
      assert.match(view.host.textContent, /All set/);
      assert.deepEqual(writes, []);
      const insert = view.button("Insert");
      assert.ok(insert);
      await React.act(async () => {
        insert.click();
        insert.click();
      });
      assert.deepEqual(writes, [["insert", "original", "All set", { manual: true }]]);
      assert.equal(view.button("Insert"), undefined);
    });
  }

  for (const noTarget of [false, true]) {
    test(`${path}: cloud chat instructions stay in the panel ${noTarget ? "without" : "with"} a focused composer`, async (t) => {
      const { view, options, writes } = await spokenResponse(
        t,
        path,
        "How do I create a new cloud chat instead of a local one in Codex?",
        { content: "Start a new cloud chat", noTarget }
      );
      assert.equal(options.plainTextResponse, undefined);
      assert.equal(view.layout(), "modal");
      assert.match(view.host.textContent, /Start a new cloud chat/);
      assert.deepEqual(writes, []);
      assert.equal(Boolean(view.button("Insert")), !noTarget);
    });
  }

  // Synthetic action history covers both boundaries. The observed Calendar
  // title alone tells us neither the request nor whether an action ran.
  for (const followUp of [false, true]) {
    test(`${path}: a conversational ${followUp ? "follow-up" : "action response"} never fills a focused Calendar title`, async (t) => {
      const content = "Great! Let me know if you'd like any changes or anything else.";
      const action = { id: "tool1", name: "desktop_action", arguments: "{}", status: "completed" };
      const { view, writes, options } = await spokenResponse(t, path, "Thanks", {
        content,
        onlyRead: followUp,
        tools: followUp ? [] : [action],
        history: followUp
          ? [
              { ...user, id: "previous-user", content: "Insert a title here" },
              { ...finished, id: "previous-answer", toolCalls: [action] },
            ]
          : [],
      });
      assert.equal(options.plainTextResponse, undefined);
      assert.deepEqual(writes, []);
      assert.equal(view.layout(), "modal");
      assert.ok(view.host.textContent.includes(content));
      assert.equal(Boolean(view.button("Insert")), followUp);
    });
  }

  test(`${path}: a changed target on Insert leaves the answer and Copy available`, async (t) => {
    const { view, writes } = await spokenResponse(t, path, "Help me with a reply", {
      success: false,
    });
    await React.act(async () => view.button("Insert").click());
    assert.deepEqual(writes, [["insert", "original", "All set", { manual: true }]]);
    assert.match(view.host.textContent, /Couldn’t insert/);
    assert.ok(view.button("Copy"));
    assert.equal(view.button("Insert"), undefined);
    assert.equal(view.layout(), "modal");
  });

  test(`${path}: a changed target on automatic insert opens the answer`, async (t) => {
    const { view, writes, options } = await spokenResponse(t, path, "Paste the answer here", {
      success: false,
    });
    assert.equal(options.plainTextResponse, true);
    assert.deepEqual(writes, [["insert", "original", "All set"]]);
    assert.equal(view.layout(), "modal");
    assert.match(view.host.textContent, /All set/);
    assert.equal(view.button("Insert"), undefined);
  });

  test(`${path}: an interaction or a write cannot be inserted`, async (t) => {
    const { view, writes, released } = await spokenResponse(t, path, "Insert a reply here", {
      onlyRead: false,
    });
    assert.deepEqual(writes, []);
    assert.deepEqual(released, ["original"]);
    assert.equal(view.button("Insert"), undefined);
    assert.equal(view.layout(), "modal");
  });

  test(`${path}: a question over a selection never runs the editor`, async (t) => {
    const { view, writes, released, options } = await spokenResponse(
      t,
      path,
      "How do I rewrite this?",
      { selected: true }
    );
    assert.deepEqual(globalThis.__selectionEdits.calls, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(released, ["selection"]);
    if (path === "call") assert.equal(options.selectedContext, undefined);
    assert.equal(view.layout(), "modal");
    assert.equal(view.button("Insert"), undefined);
  });

  test(`${path}: a new request retires a pending Insert`, async (t) => {
    const { view, writes, released } = await spokenResponse(t, path, "Draft a reply");
    const insert = view.button("Insert");
    assert.ok(insert);
    await React.act(async () => {
      if (path === "call") globalThis.__call.options.onSpeechStart();
      else view.main.handlers.hotkey({ external: true });
      insert.click();
    });
    assert.deepEqual(writes, []);
    assert.ok(released.includes("original"));
    assert.equal(view.button("Insert"), undefined);
  });
}

for (const success of [true, false]) {
  test(`call: explicit selection edit with a ${success ? "valid" : "changed"} target`, async (t) => {
    const { view, writes, options } = await spokenResponse(t, "call", "Rewrite the selected text", {
      selected: true,
      success,
    });
    assert.equal(options.plainTextResponse, true);
    assert.equal(options.selectedContext.text, "Original");
    assert.deepEqual(writes, [
      [
        "replace",
        "selection",
        "All set",
        {
          restoreClipboard: true,
          allowClipboardFallback: false,
        },
      ],
    ]);
    assert.equal(view.layout(), success ? "pill" : "modal");
  });
}

// A take spoken over a writable field in another app, answered with only reads.
async function caretTake(
  t,
  { onlyRead = true, pasted = true, firstReply = reply([], "**Thanks**, team!"), beforeAnswer } = {}
) {
  const view = await mountWindow(t);
  const probes = [];
  const pastes = [];
  const released = [];
  let hides = 0;
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async (options) => {
      probes.push(options);
      return { status: "editable", sessionId: "caret-1" };
    },
    pasteAtCapturedTarget: async (...args) => {
      pastes.push(args);
      return { success: pasted };
    },
    cancelSelectionEdit: async (sessionId) => released.push(sessionId),
    agentWindowHide: async () => {
      hides += 1;
      return true;
    },
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Insert a thank-you note to my team here", "submit")
  );
  const options = globalThis.__chat.sentOptions[0];
  // The reply streams in before its turn hands it to the caret.
  await view.chat({ busy: true, messages: [user, firstReply] });
  await view.settle();
  const streamedIn = view.layout();
  if (beforeAnswer) await beforeAnswer(view);
  await React.act(async () =>
    options.onComplete({ assistantId: "a1", content: "**Thanks**, team!", onlyRead })
  );
  const answer = { ...reply([], "**Thanks**, team!"), isStreaming: false };
  await view.chat({ busy: false, messages: [user, answer] });
  await view.settle();
  const modal = () => view.main.layouts.some((request) => request.layout === "modal");
  return { view, options, probes, pastes, released, hides: () => hides, streamedIn, modal };
}

test("an explicit insert request types plain text at the captured caret", async (t) => {
  const { view, options, probes, pastes, released, hides, streamedIn, modal } = await caretTake(t);

  assert.equal(streamedIn, "pill", "the answer streams in the pill");
  assert.equal(modal(), false, "the modal never opens over the field");
  assert.equal(
    view.host.querySelector(".agent-modal-glow"),
    null,
    "nor lays out behind the hidden window once its turn ends"
  );
  assert.deepEqual(probes, [{ probeEditable: true }]);
  assert.equal(options.plainTextResponse, true);
  assert.deepEqual(pastes, [["caret-1", "Thanks, team!"]]);
  assert.deepEqual(released, []);
  assert.equal(hides(), 1, "the window steps aside once the answer is in the field");
  assert.equal(globalThis.__chat.newChats, 0, "the chat stays for a follow-up");
});

test("an answer whose turn asked or acted stays in the window", async (t) => {
  const { pastes, released, hides, streamedIn, modal } = await caretTake(t, { onlyRead: false });

  assert.deepEqual(pastes, []);
  assert.deepEqual(released, ["caret-1"]);
  assert.equal(hides(), 0);
  assert.equal(streamedIn, "pill", "it may still be typed while the turn runs");
  assert.equal(modal(), true, "the modal opens to show it once the turn ends");
});

test("an answer a newer request overtook stays in the window", async (t) => {
  const { pastes, released, hides } = await caretTake(t, {
    beforeAnswer: (view) =>
      React.act(async () => view.main.handlers.command({ text: "Another request" })),
  });

  assert.deepEqual(pastes, []);
  assert.deepEqual(released, ["caret-1"]);
  assert.equal(hides(), 0);
});

test("an answer the field refused stays in the window", async (t) => {
  const { pastes, hides, streamedIn, modal } = await caretTake(t, { pasted: false });

  assert.equal(pastes.length, 1);
  assert.equal(hides(), 0);
  assert.equal(streamedIn, "pill");
  assert.equal(modal(), true, "the modal opens to show it");
  assert.equal(globalThis.__chat.newChats, 0);
});

// A spoken turn of a call started from the typing layout.
async function callTurn(view, text, turn = {}) {
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  const ended = [];
  await React.act(async () => globalThis.__call.options.onSpeechStart());
  await React.act(async () =>
    globalThis.__call.options.onUserTurn({
      text,
      speech: { onEnd: (outcome) => ended.push(outcome) },
      replyLanguage: null,
      dryRunWrites: false,
      joinedRequest: null,
      isCurrent: () => true,
      heard: Promise.resolve(true),
      ...turn,
    })
  );
  return ended;
}

for (const dismiss of [true, false]) {
  test(`a delayed instant action cannot fall through to chat after ${dismiss ? "dismissal" : "abort"}`, async (t) => {
    const view = await mountWindow(t, { desktopControlEnabled: true });
    const instant = defer();
    const requests = [];
    view.happyWindow.electronAPI.desktopAgent = {
      evaluateInstant: ({ text }) => {
        requests.push(text);
        return instant.promise;
      },
    };
    await React.act(async () => view.main.handlers.hotkey({ external: true }));
    await view.settle();
    await React.act(async () =>
      globalThis.__voice.callbacks.onTranscript("Open Calculator", "submit")
    );
    assert.deepEqual(requests, ["Open Calculator"]);
    if (dismiss) await React.act(async () => view.main.handlers.dismiss());
    await React.act(async () =>
      instant.resolve(
        dismiss
          ? { matched: false }
          : {
              matched: true,
              executed: false,
              action: { kind: "open" },
              executionReason: "aborted",
            }
      )
    );
    assert.deepEqual(globalThis.__chat.sent, []);
  });
}

test("partially inserted text warns the user and never retries through chat", async (t) => {
  const view = await mountWindow(t, { desktopControlEnabled: true });
  view.happyWindow.electronAPI.desktopAgent = {
    evaluateInstant: async () => ({
      matched: true,
      executed: false,
      action: { kind: "type" },
      executionReason: "text_inserted_focus_lost",
    }),
  };
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Type hello and submit", "submit")
  );
  await view.settle();
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.match(view.host.textContent, /Text was inserted/);
});

test("dropping a voice reply aborts an active instant action and never resends it", async (t) => {
  const view = await mountWindow(t, { desktopControlEnabled: true });
  const instant = defer();
  const aborts = [];
  view.happyWindow.electronAPI.desktopAgent = {
    evaluateInstant: () => instant.promise,
    abortExecution: async (request) => aborts.push(request),
  };
  const ended = await callTurn(view, "Type hello");
  await React.act(async () => globalThis.__call.options.onReplyDropped());
  assert.deepEqual(aborts, [{ reason: "voice_interrupted" }]);
  await React.act(async () =>
    instant.resolve({
      matched: true,
      executed: false,
      action: { kind: "type" },
      executionReason: "aborted",
    })
  );
  assert.deepEqual(ended, ["stopped"]);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("desktop preview from a take or a call reports no changes and records no writes", async (t) => {
  const view = await mountWindow(t, { desktopControlEnabled: true });
  const { useDesktopModeStore } = await view.vite.ssrLoadModule("/stores/desktopModeStore.ts");
  await React.act(async () => useDesktopModeStore.setState({ mode: "preview", hydrated: true }));
  const requests = [];
  view.happyWindow.electronAPI.desktopAgent = {
    evaluateInstant: async ({ text, mode }) => {
      requests.push({ text, mode });
      return {
        matched: true,
        executed: false,
        executionReason: "preview",
        ...(text === "Open Calculator"
          ? {
              action: { kind: "open", target: "Calculator" },
              resolvedTarget: { displayName: "Calculator" },
            }
          : { action: { kind: "type" } }),
      };
    },
  };
  const preview = "Preview only. Nothing changed.";
  globalThis.__chat.instantTurns = [];
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Open Calculator", "submit")
  );
  assert.deepEqual(globalThis.__chat.instantTurns, [
    { userText: "Open Calculator", assistantText: preview },
  ]);

  const spoken = [];
  const writes = [];
  await callTurn(view, "Type hello", {
    speech: {
      onText: (text) => spoken.push(text),
      onWriteRun: (...args) => writes.push(args),
      onEnd: (outcome) => spoken.push(outcome),
    },
  });
  assert.deepEqual(requests, [
    { text: "Open Calculator", mode: "preview" },
    { text: "Type hello", mode: "preview" },
  ]);
  assert.deepEqual(spoken, [preview, "complete"]);
  assert.deepEqual(writes, []);
  assert.deepEqual(globalThis.__chat.instantTurns.at(-1), {
    userText: "Type hello",
    assistantText: preview,
  });
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("Gemini Live needs per-call consent, selected BYOK, sharing and policy, and stops when revoked", async (t) => {
  const view = await mountWindow(t, { desktopControlEnabled: true });
  const { useDesktopModeStore } = await view.vite.ssrLoadModule("/stores/desktopModeStore.ts");
  const { usePolicyStore } = await view.vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  view.happyWindow.electronAPI.desktopAgent = { startLiveSession: async () => ({ ok: true }) };
  await React.act(async () => {
    useDesktopModeStore.setState({ mode: "control", hydrated: true });
    usePolicyStore.setState({ status: "unmanaged" });
    useSettingsStore.setState({ voiceAgentScreenContext: true, geminiApiKey: "test-only-key" });
    view.main.handlers.open({ layout: "modal" });
  });
  // Radix uses these globals to position the popover and manage focus.
  for (const key of [
    "getComputedStyle",
    "MutationObserver",
    "NodeFilter",
    "HTMLInputElement",
    "CustomEvent",
  ]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] =
      key === "getComputedStyle"
        ? view.happyWindow.getComputedStyle.bind(view.happyWindow)
        : view.happyWindow[key];
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const trigger = () => view.button("Gemini Live");
  assert.equal(trigger(), undefined, "a stored key alone does not select Gemini");
  await React.act(async () => {
    useSettingsStore.setState({
      dictationAgentProvider: "gemini",
      dictationAgentModel: "gemini-2.5-flash",
    });
    useDesktopModeStore.setState({ mode: "assist" });
  });
  assert.equal(trigger(), undefined);
  await React.act(async () => useDesktopModeStore.setState({ mode: "preview" }));
  assert.ok(trigger(), "the selected Gemini agent offers a dedicated call");
  await React.act(async () => trigger().click());
  const dialog = view.happyWindow.document.querySelector('[role="dialog"]');
  assert.match(
    dialog.textContent,
    /microphone audio, screen images and control labels to Google Gemini/
  );
  assert.equal(globalThis.__call.starts, 0);
  await React.act(async () => dialog.querySelector("button").click());
  assert.deepEqual(globalThis.__call.startOptions, {
    liveMultimodal: { mode: "preview", scopedApp: null },
  });
  assert.equal(globalThis.__call.starts, 1);
  await React.act(async () => useSettingsStore.setState({ voiceAgentScreenContext: false }));
  assert.equal(globalThis.__call.ends, 1);
  assert.equal(trigger(), undefined);
  await React.act(async () => {
    useSettingsStore.setState({ voiceAgentScreenContext: true });
    usePolicyStore.setState({ status: "loading" });
  });
  assert.equal(trigger(), undefined, "unresolved policy is not consent");
  await React.act(async () => usePolicyStore.setState({ status: "unmanaged" }));
  assert.equal(globalThis.__call.starts, 1, "restoring sharing never reconnects");
  const { managedPolicy } = require("../helpers/harness/policyFixtures");
  const gemini = { allowedModes: ["providers"], allowedByokProviders: ["gemini"] };
  const applyPolicy = (llm, transcription) =>
    React.act(async () => {
      const policy = managedPolicy({ llm, transcription });
      policy.features.agentEnabled = true;
      usePolicyStore.setState({ status: "managed", policy });
    });
  await applyPolicy({}, gemini);
  assert.equal(trigger(), undefined, "the workspace must permit Gemini for inference");
  await applyPolicy(gemini, gemini);
  await React.act(async () => trigger().click());
  await React.act(async () =>
    view.happyWindow.document.querySelector('[role="dialog"] button').click()
  );
  assert.equal(globalThis.__call.starts, 2);
  await applyPolicy(gemini, {});
  assert.equal(globalThis.__call.ends, 2, "revoking audio permission stops the live call");
  assert.equal(trigger(), undefined);
  await React.act(async () => usePolicyStore.setState({ status: "unmanaged", policy: null }));
  await callTurn(view, "Hello");
  assert.equal(globalThis.__call.starts, 3);
  assert.equal(
    globalThis.__call.startOptions,
    undefined,
    "ordinary calls never reuse live consent"
  );
});

test("release gate hides mode selector and Gemini Live in AgentWindow and emits zero desktop-agent IPC across lifecycle, calls, barge-in, and close", async (t) => {
  const desktopIpcCalls = [];
  const record =
    (name, result = { ok: true }) =>
    async (...args) => {
      desktopIpcCalls.push({ name, args });
      return result;
    };
  const recordListener = (name) => () => {
    desktopIpcCalls.push({ name, args: [] });
    return () => {};
  };
  const view = await mountWindow(t, {
    desktopAgent: {
      getMode: record("getMode", { mode: "control", scopedApp: "Notes", modeRevision: 1 }),
      setMode: record("setMode", { ok: true, mode: "assist", scopedApp: null, modeRevision: 2 }),
      setWindowActive: record("setWindowActive"),
      evaluateInstant: record("evaluateInstant", {
        matched: true,
        executed: true,
        action: { kind: "open", target: "Calculator" },
      }),
      startLiveSession: record("startLiveSession"),
      abortExecution: record("abortExecution"),
      clearGuide: record("clearGuide"),
      reportEscape: record("reportEscape", { triggered: false, stopped: false }),
      resetKillswitch: record("resetKillswitch", { stopped: false }),
      onEmergencyStop: recordListener("onEmergencyStop"),
      onHumanTakeover: recordListener("onHumanTakeover"),
      onApprovalRequested: recordListener("onApprovalRequested"),
      onApprovalResolved: recordListener("onApprovalResolved"),
      onModeChanged: recordListener("onModeChanged"),
    },
  });
  const { useDesktopModeStore } = await view.vite.ssrLoadModule("/stores/desktopModeStore.ts");
  const { usePolicyStore } = await view.vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await view.vite.ssrLoadModule("/stores/settingsStore.ts");

  // Satisfy every prerequisite for liveEligible except the release gate so hiding Gemini Live
  // cannot pass as a false positive from unhydrated/assist mode state.
  await React.act(async () => {
    useDesktopModeStore.setState({ mode: "control", hydrated: true });
    usePolicyStore.setState({ status: "unmanaged", policy: null });
    useSettingsStore.setState({
      useDictationAgent: true,
      dictationAgentMode: "providers",
      dictationAgentProvider: "gemini",
      dictationAgentModel: "gemini-2.5-flash",
      voiceAgentScreenContext: true,
      geminiApiKey: "test-only-key",
    });
    view.main.handlers.open({ layout: "modal" });
  });
  await view.settle();

  assert.equal(view.host.querySelector("[data-desktop-mode-trigger]"), null);
  assert.equal(view.button("Gemini Live"), undefined);
  assert.deepEqual(desktopIpcCalls, [], "mount and open must emit zero desktopAgent IPC");

  // Spoken command goes straight to ordinary chat without calling evaluateInstant or resetKillswitch.
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Open Calculator", "submit")
  );
  await view.settle();
  assert.deepEqual(globalThis.__chat.sent, ["Open Calculator"]);

  // Ordinary voice call starts with undefined options (not Gemini Live) and sends a non-stop turn.
  const normalEnded = await callTurn(view, "Summarize my notes");
  assert.equal(globalThis.__call.starts, 1);
  assert.equal(globalThis.__call.startOptions, undefined);
  assert.deepEqual(globalThis.__chat.sent, ["Open Calculator", "Summarize my notes"]);
  assert.deepEqual(normalEnded, []);

  // Barge-in (onReplyDropped) during an active reply cancels locally without desktopAgent.abortExecution IPC.
  await view.chat({
    busy: true,
    messages: [
      { id: "u1", role: "user", content: "Summarize my notes", isStreaming: false },
      reply([], "Working on it..."),
    ],
  });
  const cancelsBeforeDrop = globalThis.__chat.cancels;
  await React.act(async () => globalThis.__call.options.onReplyDropped("barge_in"));
  assert.equal(
    globalThis.__chat.cancels,
    cancelsBeforeDrop + 1,
    "barge-in must still cancel the active turn"
  );

  // Active spoken "Stop" during an in-flight reply cancels locally and never sends "Stop" to chat
  // or calls evaluateInstant. (Because the mock cancel() does not clear state.busy before settled(),
  // sendSpokenTurn calls cancelTurn() on interrupts and again inside isVoiceStopCommand.)
  const cancelsBeforeStop = globalThis.__chat.cancels;
  const stopEnded = [];
  await React.act(async () => globalThis.__call.options.onSpeechStart());
  await React.act(async () =>
    globalThis.__call.options.onUserTurn({
      text: "Stop",
      speech: { onEnd: (outcome) => stopEnded.push(outcome) },
      replyLanguage: null,
      dryRunWrites: false,
      joinedRequest: null,
      isCurrent: () => true,
      heard: Promise.resolve(true),
    })
  );
  assert.deepEqual(stopEnded, ["stopped"]);
  assert.equal(
    globalThis.__chat.cancels,
    cancelsBeforeStop + 2,
    "active spoken Stop must cancel the active turn"
  );
  assert.deepEqual(
    globalThis.__chat.sent,
    ["Open Calculator", "Summarize my notes"],
    "spoken Stop must be intercepted locally and not forwarded to chat"
  );

  // Idle spoken "Stop" is also intercepted locally without forwarding to chat or calling evaluateInstant.
  await view.chat({ busy: false, messages: [] });
  const cancelsBeforeIdleStop = globalThis.__chat.cancels;
  const idleStopEnded = [];
  await React.act(async () =>
    globalThis.__call.options.onUserTurn({
      text: "Stop",
      speech: { onEnd: (outcome) => idleStopEnded.push(outcome) },
      replyLanguage: null,
      dryRunWrites: false,
      joinedRequest: null,
      isCurrent: () => true,
      heard: Promise.resolve(true),
    })
  );
  assert.deepEqual(idleStopEnded, ["stopped"]);
  assert.equal(globalThis.__chat.cancels, cancelsBeforeIdleStop);
  assert.deepEqual(globalThis.__chat.sent, ["Open Calculator", "Summarize my notes"]);

  // Escape, close, and dismiss must not emit reportEscape, clearGuide, or abortExecution IPC.
  await React.act(async () => view.main.handlers.cancel());
  await view.settle();
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  const closeButton = view.button("Close");
  assert.ok(closeButton, "Close button is rendered in modal layout");
  await React.act(async () => closeButton.click());
  await view.settle();
  await React.act(async () => view.main.handlers.dismiss());
  await view.settle();

  assert.deepEqual(
    desktopIpcCalls,
    [],
    "zero desktopAgent IPC calls across mount, spoken command, ordinary call, active Stop, barge-in, Escape, close, and dismiss"
  );
});

test("Call stays off while a turn waits on a card that a take may answer", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.chat({
    busy: true,
    messages: [
      { id: "u1", role: "user", content: "Plan it", isStreaming: false },
      reply([askUser]),
    ],
  });
  await view.ask("c1", TEXT_QUESTION);
  await view.settle();

  assert.equal(view.button("Start Voice Agent").disabled, true, "the turn wasn't sent for speech");
});

test("a call's words for a question the card moved past ask the one on screen again", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({
    busy: true,
    messages: [
      { id: "u1", role: "user", content: "Plan it", isStreaming: false },
      reply([askUser]),
    ],
  });
  const questions = [
    ...TEXT_QUESTION.questions,
    { id: "owner", kind: "text", prompt: "Who owns it?" },
  ];
  await view.ask("c1", { kind: "questions", questions });
  await view.settle();
  const store = await view.vite.ssrLoadModule("/stores/agentInteractionStore.ts");
  const [key] = Object.keys(store.useAgentInteractionStore.getState().entries);
  const draft = () => store.useAgentInteractionStore.getState().entries[key].draft;
  const { options } = globalThis.__call;

  await React.act(async () => options.onSpeechStart());
  // The user moves the card on while still speaking.
  await React.act(async () => store.goToQuestion(key, 1));
  let taken;
  await React.act(async () => {
    taken = options.answersCard("Friday");
  });
  await view.settle();
  assert.equal(taken, true, "the words never become a request of their own");
  assert.deepEqual(draft(), {}, "the next question doesn't take them");
  assert.match(view.host.textContent, /Answer this question again/);

  await React.act(async () => options.onSpeechStart());
  await React.act(async () => options.answersCard("Sam"));
  assert.deepEqual(draft(), { owner: "Sam" });
});

test("a spoken stop silences a question without submitting it or losing the next answer", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  const results = await view.ask("c1", TEXT_QUESTION);
  await view.settle();
  const { options } = globalThis.__call;
  await React.act(async () => options.onSpeechStart());
  await React.act(async () => {
    assert.equal(options.answersCard("Please stop.", true), true);
  });
  assert.deepEqual(results, []);
  await React.act(async () => options.onSpeechStart());
  await React.act(async () => options.answersCard("No", false));
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { deadline: "No" } }]);
});

test("a lone word over the question read-out asks for a repeat before a free-text answer", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  const results = await view.ask("c1", TEXT_QUESTION);
  await view.settle();
  const { options } = globalThis.__call;
  await React.act(async () => options.onSpeechStart(true));
  await React.act(async () => {
    assert.equal(options.answersCard("Glow.", false), true);
  });
  assert.deepEqual(results, []);
  assert.match(view.host.textContent, /Answer this question again/);
  await React.act(async () => options.onSpeechStart(false));
  await React.act(async () => options.answersCard("Friday", false));
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { deadline: "Friday" } }]);
});

test("a short answer started while the stop is still transcribing follows a paused question", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  const results = await view.ask("c1", TEXT_QUESTION);
  await view.settle();
  const { options } = globalThis.__call;
  // A paused player still has audio queued when the second segment starts.
  await React.act(async () => options.onSpeechStart(true));
  await React.act(async () => options.onSpeechStart(true));
  await React.act(async () => options.answersCard("Please stop.", true));
  await React.act(async () => options.answersCard("Friday.", false));
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { deadline: "Friday." } }]);
});

test("an explicit option can be spoken over a question read-out", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({ busy: true, messages: [user, reply([askUser])] });
  const results = await view.ask("c1", QUESTION);
  await view.settle();
  const { options } = globalThis.__call;
  await React.act(async () => options.onSpeechStart(true));
  await React.act(async () => options.answersCard("Speed.", false));
  await view.settle();
  assert.deepEqual(results, [{ status: "answered", answers: { goal: "Speed." } }]);
});

test("a call's answers spoken back to back answer a question stack in turn", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.chat({
    busy: true,
    messages: [
      { id: "u1", role: "user", content: "Plan it", isStreaming: false },
      reply([askUser]),
    ],
  });
  const results = await view.ask("c1", {
    kind: "questions",
    questions: [...TEXT_QUESTION.questions, { id: "owner", kind: "text", prompt: "Who owns it?" }],
  });
  await view.settle();
  const { options } = globalThis.__call;

  // "Friday." [pause] "Sam.": the second began before the first was heard.
  await React.act(async () => options.onSpeechStart());
  await React.act(async () => options.onSpeechStart());
  await React.act(async () => options.answersCard("Friday"));
  await React.act(async () => options.answersCard("Sam"));
  await view.settle();

  assert.doesNotMatch(view.host.textContent, /Answer this question again/);
  assert.deepEqual(results, [
    { status: "answered", answers: { deadline: "Friday", owner: "Sam" } },
  ]);
});

test("a call inserts at the captured caret on explicit request and stays in its pill", async (t) => {
  const view = await mountWindow(t);
  const probes = [];
  const pastes = [];
  let finishPaste;
  let hides = 0;
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async (options) => {
      probes.push(options);
      return { status: "editable", sessionId: "caret-1" };
    },
    pasteAtCapturedTarget: (...args) => {
      pastes.push(args);
      return new Promise((resolve) => {
        finishPaste = () => resolve({ success: true });
      });
    },
    cancelSelectionEdit: async () => {},
    agentWindowHide: async () => {
      hides += 1;
      return true;
    },
  });
  await callTurn(view, "Write a thank-you note to my team here");
  const options = globalThis.__chat.sentOptions[0];

  assert.deepEqual(probes, [{ probeEditable: true, refreshTarget: true }]);
  assert.equal(view.main.requestsStarted, 1, "its Slack posts go where it was spoken over");
  assert.equal(options.plainTextResponse, true);
  assert.ok(options.voice, "the reply is still spoken");
  let completed = false;
  await React.act(async () => {
    void Promise.resolve(
      options.onComplete({ assistantId: "a1", content: "**Thanks**, team!", onlyRead: true })
    ).then(() => {
      completed = true;
    });
  });
  await view.settle();
  assert.deepEqual(pastes, [["caret-1", "Thanks, team!"]]);
  assert.ok(completed, "the turn ends, and its last sentence is spoken, while the answer is typed");
  await React.act(async () => finishPaste());
  await view.settle();
  assert.equal(hides, 0, "the call goes on");
  assert.ok(view.button("End call"), "in its pill");
});

test("a call turn spoken with no writable field in front is answered as before", async (t) => {
  const view = await mountWindow(t);
  const released = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "selected", sessionId: "selection-1", text: "Hi" }),
    cancelSelectionEdit: async (sessionId) => released.push(sessionId),
  });
  await callTurn(view, "What's on my calendar?");
  const options = globalThis.__chat.sentOptions[0];

  assert.deepEqual(released, ["selection-1"], "a selection there is left alone");
  assert.equal(options.plainTextResponse, undefined);
  assert.equal(options.onComplete, undefined);
});

test("a call types its answer only once its reply is heard", async (t) => {
  const view = await mountWindow(t);
  const pastes = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "caret-1" }),
    pasteAtCapturedTarget: async (...args) => {
      pastes.push(args);
      return { success: true };
    },
    cancelSelectionEdit: async () => {},
  });
  let hear;
  await callTurn(view, "Please insert a thank-you note at my cursor", {
    heard: new Promise((resolve) => {
      hear = resolve;
    }),
  });
  const { onComplete } = globalThis.__chat.sentOptions[0];
  await React.act(async () =>
    onComplete({ assistantId: "a1", content: "Thanks!", onlyRead: true })
  );
  await view.settle();
  assert.deepEqual(pastes, [], "held for the user's speech, the request may yet go on");
  await React.act(async () => hear(true));
  await view.settle();
  assert.deepEqual(pastes, [["caret-1", "Thanks!"]]);
});

test("a delayed call transcript cannot take the next utterance's field", async (t) => {
  const view = await mountWindow(t);
  const pastes = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "new-field" }),
    pasteAtCapturedTarget: async (...args) => pastes.push(args),
  });
  await callTurn(view, "Insert a reply here", { speakingAgain: true });
  const first = globalThis.__chat.sentOptions[0];
  assert.equal(first.plainTextResponse, undefined);
  assert.equal(first.onComplete, undefined);
  assert.deepEqual(pastes, []);
});

test("a call cannot deliver after another utterance starts while playback is pending", async (t) => {
  const view = await mountWindow(t);
  const heard = defer();
  const pastes = [];
  const released = [];
  let probe = 0;
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "field-" + ++probe }),
    pasteAtCapturedTarget: async (...args) => {
      pastes.push(args);
      return { success: true };
    },
    cancelSelectionEdit: async (id) => released.push(id),
  });
  await callTurn(view, "Insert a reply here", { heard: heard.promise });
  await React.act(async () =>
    globalThis.__chat.sentOptions[0].onComplete({
      assistantId: "a1",
      content: "Old reply",
      onlyRead: true,
    })
  );
  await React.act(async () => globalThis.__call.options.onSpeechStart());
  await React.act(async () => heard.resolve(true));
  assert.deepEqual(pastes, []);
  assert.deepEqual(released, ["field-1"]);
});

test("a call whose synthesis produces no audio never pastes into the focused field", async (t) => {
  const view = await mountWindow(t);
  const pastes = [];
  const cancelled = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "caret-silent" }),
    pasteAtCapturedTarget: async (...args) => {
      pastes.push(args);
      return { success: true };
    },
    cancelSelectionEdit: async (id) => {
      cancelled.push(id);
    },
  });
  let hear;
  await callTurn(view, "Please insert a thank-you note at my cursor", {
    heard: new Promise((resolve) => {
      hear = resolve;
    }),
  });
  const { onComplete } = globalThis.__chat.sentOptions[0];
  await React.act(async () =>
    onComplete({ assistantId: "a1", content: "Thanks!", onlyRead: true })
  );
  await React.act(async () => hear(false));
  await view.settle();
  assert.deepEqual(pastes, []);
  assert.ok(cancelled.includes("caret-silent"));
});

for (const [kind, joinedRequest] of [
  ["a pause cut short", "Write a thank-you note to my team"],
  ["talked over after a tool call", null],
]) {
  test(`a request ${kind} refreshes Slack context without taking a new insertion target`, async (t) => {
    const view = await mountWindow(t);
    const probes = [];
    Object.assign(view.happyWindow.electronAPI, {
      captureSelectedText: async (options) => {
        probes.push(options);
        return { status: "editable", sessionId: `caret-${probes.length}` };
      },
      cancelSelectionEdit: async () => {},
    });
    await callTurn(view, "Write a thank-you note");
    await React.act(async () =>
      globalThis.__call.options.onUserTurn({
        text: "to my team",
        speech: { onEnd() {} },
        replyLanguage: null,
        dryRunWrites: false,
        joinedRequest,
        isCurrent: () => true,
        heard: Promise.resolve(true),
      })
    );
    await view.settle();

    assert.equal(probes.length, 2);
    assert.equal(
      probes[1].readSelection,
      false,
      "a late refresh cannot pick a new insertion target"
    );
    assert.equal(globalThis.__chat.sentOptions[1].onComplete, undefined);
    assert.equal(globalThis.__chat.sent[1], joinedRequest ?? "to my team");
    assert.equal(globalThis.__chat.sentOptions[1].plainTextResponse, undefined);
  });
}

test("a call started from the agent pill grows its pill out of that one, then settles", async (t) => {
  const view = await mountWindow(t, { platform: "darwin" });
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  // happy-dom lays nothing out: the agent pill's width as a real window measures it.
  const agentPill = view.button("Start Voice Agent").closest(".rounded-full.border");
  agentPill.getBoundingClientRect = () => ({ width: 181, height: 40 });
  await React.act(async () => view.button("Start Voice Agent").click());
  const pill = () => view.host.querySelector("[data-voice-pill]");
  assert.equal(pill().dataset.callEnter, "", "it grows out of the agent pill");
  assert.equal(pill().style.getPropertyValue("--call-enter-from"), "181px");
  assert.equal(
    pill().style.getPropertyValue("--call-enter-drop"),
    "12px",
    "from its place, in the transcript's window"
  );
  assert.equal(
    view.host.querySelector(".agent-window-content").dataset.instant,
    "true",
    "in place of the usual fade"
  );
  // Settings above the pill get a window of their own, with no room below the pill.
  await React.act(async () => view.button("Settings").click());
  assert.equal(pill().style.getPropertyValue("--call-enter-drop"), "0px", "so it grows in place");
  await view.waitForLayout("standalone");
  await view.settle();
  assert.equal(pill().dataset.callEnter, undefined, "and is done once it has grown");
});

test("Call on a take still listening drops it and starts once the take lets go of the microphone", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.set("recording"));
  await React.act(async () => view.button("Start Voice Agent").click());

  assert.equal(globalThis.__voice.cancels, 1);
  assert.equal(globalThis.__call.starts, 0, "the take still holds the microphone");
  await React.act(async () => globalThis.__voice.set("idle"));
  await view.settle();
  assert.equal(globalThis.__call.starts, 1);
  assert.ok(view.button("End call"));
  assert.deepEqual(globalThis.__chat.sent, [], "what the take heard is never sent");

  // The press no longer owns the window: Esc on a later take only drops it.
  await React.act(async () => view.button("End call").click());
  await React.act(async () => view.button("Speak").click());
  await React.act(async () => globalThis.__voice.set("recording"));
  await React.act(async () =>
    view.happyWindow.document.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  await view.settle();
  assert.equal(globalThis.__chat.newChats, 0, "the chat stays");
});

// A call whose setup card says why it couldn't start (its voice models are missing).
async function callThatCouldNotStart(t) {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  globalThis.__call.failWith = { ready: false, reason: "voice-models-missing", missingBytes: 1e8 };
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();
  assert.match(view.host.textContent, /Download/);
  globalThis.__voice.events.length = 0;
  return view;
}

test("a hotkey press over a call that couldn't start starts a take", async (t) => {
  const view = await callThatCouldNotStart(t);
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();

  assert.ok(globalThis.__voice.events.includes("start"));
  assert.doesNotMatch(view.host.textContent, /Download/, "its setup card is gone");
});

test("a wake-word command over a call that couldn't start shows its reply", async (t) => {
  const view = await callThatCouldNotStart(t);
  await React.act(async () =>
    view.main.handlers.command({
      text: "What's the weather?",
      selectedContext: null,
      attachment: null,
    })
  );
  await view.chat({
    busy: false,
    messages: [
      { id: "u9", role: "user", content: "What's the weather?", isStreaming: false },
      { id: "a9", role: "assistant", content: "Sunny and 20 degrees.", isStreaming: false },
    ],
  });
  await view.settle();

  assert.deepEqual(globalThis.__chat.sent, ["What's the weather?"]);
  assert.ok(view.host.textContent.includes("Sunny and 20 degrees."));
});

test("an answer stopped on its way to the caret stays in the pill", async (t) => {
  const { pastes, hides, modal } = await caretTake(t, {
    beforeAnswer: (view) => React.act(async () => view.button("Stop").click()),
  });

  assert.deepEqual(pastes, []);
  assert.equal(hides(), 0);
  assert.equal(modal(), false);
});

test("a caret take whose reply asks a question first is never typed, so its answer opens the modal", async (t) => {
  let afterQuestion;
  const { pastes, released } = await caretTake(t, {
    onlyRead: false,
    firstReply: reply([askUser]),
    beforeAnswer: async (view) => {
      await view.ask("c1", TEXT_QUESTION);
      await view.settle();
      const store = await view.vite.ssrLoadModule("/stores/agentInteractionStore.ts");
      const [key] = Object.keys(store.useAgentInteractionStore.getState().entries);
      await React.act(async () => store.answerWithText(key, "Friday"));
      await view.chat({
        busy: true,
        messages: [user, reply([{ ...askUser, status: "completed" }], "**Thanks**, team!")],
      });
      await view.settle();
      afterQuestion = view.layout();
    },
  });

  assert.equal(afterQuestion, "modal", "the answer shows while the turn runs");
  assert.deepEqual(pastes, []);
  assert.deepEqual(released, ["caret-1"]);
  assert.equal(globalThis.__chat.newChats, 0);
});

test("a caret answer an answer card then waits on opens the modal while its turn runs", async (t) => {
  const { pastes, released } = await caretTake(t, {
    onlyRead: false,
    beforeAnswer: async (view) => {
      // Text streamed first, so only the card arriving can open the modal.
      await view.chat({ busy: true, messages: [user, reply([slackCall], "**Thanks**, team!")] });
      await view.askApproval("c5");
      await view.wait(1000);
      assert.equal(view.layout(), "modal", "at once, not when the card's 4 s nudge fires");
    },
  });

  assert.deepEqual(pastes, []);
  assert.deepEqual(released, ["caret-1"], "a card means it won't be typed");
});

for (const action of ["dismiss", "Stop", "account change", "unmount", "newer request"]) {
  test(`${action} cancels a voice answer while native caret validation is pending`, async (t) => {
    const view = await mountWindow(t);
    const Module = require("node:module");
    const originalLoad = Module._load;
    Module._load = function loadWithoutElectronLogger(request, parent, isMain) {
      if (request === "./debugLogger") return { info() {}, debug() {}, warn() {} };
      return originalLoad.call(this, request, parent, isMain);
    };
    let SelectionManager;
    try {
      SelectionManager = require("../../src/helpers/selectionManager");
    } finally {
      Module._load = originalLoad;
    }
    const probe = defer();
    const pasted = [];
    const manager = new SelectionManager({
      clipboardManager: {
        runClipboardOperation: (operation) => operation(),
        _pasteText: async (text) => {
          pasted.push(text);
          return { pasted: true };
        },
      },
      textEditMonitor: {},
      platform: "win32",
      now: () => 1000,
    });
    manager.sessions.set("pending-caret", {
      kind: "caret",
      target: { kind: "win-hwnd", id: "123" },
      expiresAt: 2000,
    });
    manager._readCurrentSelection = () => probe.promise;
    Object.assign(view.happyWindow.electronAPI, {
      captureSelectedText: async () => ({ status: "editable", sessionId: "pending-caret" }),
      pasteAtCapturedTarget: (...args) => manager.pasteAtCapturedTarget(...args),
      cancelSelectionEdit: async (sessionId) => manager.cancelSelectionEdit(sessionId),
    });
    await React.act(async () => view.main.handlers.hotkey({ external: true }));
    await React.act(async () =>
      globalThis.__voice.callbacks.onTranscript("Insert a note here", "submit")
    );
    await view.chat({ busy: true });
    let delivery;
    await React.act(async () => {
      delivery = globalThis.__chat.sentOptions[0].onComplete({
        content: "Old answer",
        onlyRead: true,
      });
    });
    if (action === "dismiss") await React.act(async () => view.main.handlers.dismiss());
    else if (action === "Stop") {
      await React.act(async () => view.main.handlers.open({ layout: "modal" }));
      await view.settle();
      await React.act(async () => view.button("Stop").click());
      assert.equal(globalThis.__chat.cancels, 1);
    } else if (action === "account change") {
      const auth = await view.vite.ssrLoadModule("/lib/authRequestContext.ts");
      await React.act(async () =>
        auth.observeAuthTokenStateEvent({ generation: 1, hasToken: true })
      );
    } else if (action === "unmount") await view.unmount();
    else await React.act(async () => view.main.handlers.command({ text: "Newer request" }));
    await React.act(async () => {
      probe.resolve({ status: "editable" });
      await delivery;
    });
    await view.settle();
    assert.deepEqual(
      pasted,
      [],
      "a cancelled answer cannot insert after its native check finishes"
    );
  });
}

test("without auto-paste the press skips the writable-field probe", async (t) => {
  const view = await mountWindow(t);
  const settings = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  settings.useSettingsStore.setState({ autoPasteEnabled: false });
  const probes = [];
  view.happyWindow.electronAPI.captureSelectedText = async (options) => {
    probes.push(options);
    return { status: "none" };
  };
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Insert a note here", "submit")
  );

  assert.deepEqual(probes, [{ probeEditable: false }]);
  assert.equal(globalThis.__chat.sentOptions[0].plainTextResponse, undefined);
  assert.equal(globalThis.__chat.sentOptions[0].onComplete, undefined);
});

test("a changed native selection keeps the replacement available without an unguarded paste", async (t) => {
  const view = await mountWindow(t);
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "stale",
    text: "Original",
  });
  const calls = [];
  view.happyWindow.electronAPI.replaceSelectedText = async (...args) => {
    calls.push(args);
    return { success: false, code: "selection_changed" };
  };
  globalThis.__selectionEdits.result = "Rewritten";
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Rewrite this", "submit"));
  assert.equal(calls.length, 1);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.host.querySelector("textarea").value, "Rewritten");
  await view.waitForLayout("typing");
});

test("closing during a selection edit aborts it and cannot replace text later", async (t) => {
  const view = await mountWindow(t);
  const edit = defer();
  globalThis.__selectionEdits.result = edit.promise;
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "s1",
    text: "Original",
  });
  const replacements = [];
  view.happyWindow.electronAPI.replaceSelectedText = async (...args) => {
    replacements.push(args);
    return { success: true };
  };
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Rewrite this", "submit"));
  await React.act(async () => view.main.handlers.dismiss());
  assert.equal(globalThis.__selectionEdits.calls[0].signal.aborted, true);
  await React.act(async () => edit.resolve("Late replacement"));
  assert.deepEqual(replacements, []);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("closing cancels the captured session while native replacement is still pending", async (t) => {
  const view = await mountWindow(t);
  const replacement = defer();
  const cancelled = [];
  globalThis.__selectionEdits.result = "Edited";
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "pending-native",
    text: "Original",
  });
  view.happyWindow.electronAPI.replaceSelectedText = () => replacement.promise;
  view.happyWindow.electronAPI.cancelSelectionEdit = async (sessionId) => cancelled.push(sessionId);
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Rewrite this", "submit"));
  await React.act(async () => view.main.handlers.dismiss());
  assert.deepEqual(cancelled, ["pending-native"]);
  await React.act(async () => replacement.resolve({ success: false, code: "cancelled" }));
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("the modal shows Thinking... once: in the pill, unless the streaming reply's row shows it", async (t) => {
  const view = await mountWindow(t);
  const shown = () => view.host.textContent.split("Thinking...").length - 1;
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();

  await view.chat({ busy: true, messages: [user] });
  assert.equal(shown(), 1, "before the reply exists, the pill shows it");
  await view.chat({ messages: [user, reply([])] });
  assert.equal(shown(), 1, "once the reply streams, only its row shows it");
  assert.equal(
    view.host.querySelector("[data-agent-message]")?.textContent.includes("Thinking..."),
    true
  );
  assert.ok(view.button("Stop"));

  // A selection edit adds nothing to the conversation.
  await view.chat({ busy: false, messages: [] });
  const edit = defer();
  globalThis.__selectionEdits.result = edit.promise;
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "s1",
    text: "Original",
  });
  view.happyWindow.electronAPI.replaceSelectedText = async () => ({ success: true });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Rewrite this", "submit"));
  assert.equal(view.layout(), "modal");
  assert.equal(shown(), 1, "a selection edit shows it in the pill");
  await React.act(async () => edit.resolve("Rewritten"));
});

test("composer Stop cancels a selection edit after switching to the keyboard", async (t) => {
  const view = await mountWindow(t);
  const edit = defer();
  globalThis.__selectionEdits.result = edit.promise;
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "s1",
    text: "Original",
  });
  const replacements = [];
  view.happyWindow.electronAPI.replaceSelectedText = async (...args) => {
    replacements.push(args);
    return { success: true };
  };
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Rewrite this", "submit"));
  await React.act(async () => view.button("Type").click());
  await view.settle();
  await React.act(async () => view.button("Stop").click());
  const aborted = globalThis.__selectionEdits.calls[0].signal.aborted;
  await React.act(async () => edit.resolve("Late replacement"));
  assert.equal(aborted, true);
  assert.deepEqual(replacements, []);
  assert.equal(globalThis.__chat.cancels, 0, "only the selection edit is cancelled");
});

for (const verb of ["email", "slackPost"]) {
  for (const stale of [false, true]) {
    test(`voice edits a selected ${verb} card line${stale ? " only while its draft is unchanged" : " without sending it"}`, async (t) => {
      const view = await mountWindow(t);
      await React.act(async () => view.main.handlers.open({ layout: "modal" }));
      await view.chat({ busy: true, messages: [user, reply([slackCall])] });
      await view.askApproval("c5");
      const key = "a1::c5";
      if (verb === "email") {
        await React.act(async () =>
          view.approvals.useConnectorApprovalStore.setState(({ entries }) => ({
            entries: {
              ...entries,
              [key]: {
                ...entries[key],
                preview: { ...entries[key].preview, verbKey: "email" },
                draft: {
                  ...entries[key].draft,
                  fields: {
                    to: ["qa@example.test"],
                    cc: [],
                    subject: "Draft",
                    body: SLACK_PREVIEW.body,
                  },
                },
              },
            },
          }))
        );
      }
      await view.settle();
      const field = view.host.querySelector("[data-approval-card] [data-approval-field=body]");
      field.focus();
      field.setSelectionRange(4, 12); // homepage
      const edit = defer();
      globalThis.__selectionEdits.result = edit.promise;
      globalThis.__voice.events.length = 0;
      await React.act(async () => view.main.handlers.hotkey({ external: false }));
      assert.ok(
        globalThis.__voice.events.includes("start"),
        "the approval wait allows this selected field's take"
      );
      await React.act(async () =>
        globalThis.__voice.callbacks.onTranscript("Change it to landing page", "submit")
      );
      assert.equal(globalThis.__selectionEdits.calls[0].selectedText, "homepage");
      assert.equal(
        globalThis.__selectionEdits.calls[0].appCategory,
        verb === "email" ? "email" : "work"
      );
      if (stale)
        await React.act(async () =>
          view.approvals.updateApprovalDraft(
            key,
            verb === "email"
              ? { fields: { body: "Newer typed draft" } }
              : { body: "Newer typed draft" }
          )
        );
      await React.act(async () => edit.resolve("landing page"));
      const entry = view.approvals.useConnectorApprovalStore.getState().entries[key];
      assert.equal(
        entry.draft.fields?.body ?? entry.draft.body,
        stale ? "Newer typed draft" : "The landing page draft is ready."
      );
      assert.equal(entry.state, "pending");
      assert.equal(entry.actionId, "act-1");
      assert.deepEqual(globalThis.__chat.sent, []);
      assert.equal(globalThis.__chat.cancels, 0);
      await view.settle();
    });
  }
}

test("a typed follow-up captures no screen; only a voice take does", async (t) => {
  const view = await mountWindow(t);
  const settings = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  settings.useSettingsStore.setState({ voiceAgentScreenContext: true });
  let captures = 0;
  view.happyWindow.electronAPI.captureScreenContext = async () => ({
    data: `screen-${++captures}`,
    mediaType: "image/jpeg",
  });
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Translate this email", "submit")
  );
  assert.equal(globalThis.__chat.sentOptions[0].attachment?.image, "screen-1");
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  await write(view, "What else is on screen?");
  assert.equal(globalThis.__chat.sentOptions[1].attachment, undefined);
  assert.equal(captures, 1);
});
test("New chat drops the previous press capture", async (t) => {
  const view = await mountWindow(t);
  const selection = defer();
  view.happyWindow.electronAPI.captureSelectedText = () => selection.promise;
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await React.act(async () => view.button("New chat").click());
  await React.act(async () =>
    selection.resolve({ status: "selected", text: "PREVIOUS CHAT CONTEXT" })
  );
  await write(view, "new chat request");
  assert.equal(globalThis.__chat.newChats, 1);
  assert.equal(globalThis.__chat.sentOptions[0].selectedContext, undefined);
});

test("an account boundary drops a transcript already waiting on press capture", async (t) => {
  const view = await mountWindow(t);
  const selection = defer();
  view.happyWindow.electronAPI.captureSelectedText = () => selection.promise;
  const auth = await view.vite.ssrLoadModule("/lib/authRequestContext.ts");
  await React.act(async () => auth.observeAuthTokenStateEvent({ generation: 1, hasToken: true }));
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("previous account task", "submit")
  );
  await React.act(async () => {
    auth.observeAuthTokenStateEvent({ generation: 2, hasToken: true });
    selection.resolve({ status: "selected", text: "previous account selection" });
  });
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("an unsuccessful agent fork leaves the current take intact", async (t) => {
  const view = await mountWindow(t);
  await view.chat({
    messages: [
      { id: "saved", dbId: 1, role: "assistant", content: "Saved reply", isStreaming: false },
    ],
  });
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await React.act(async () => globalThis.__voice.set("recording"));
  const cancelled = globalThis.__voice.cancels;
  await React.act(async () => view.button("Fork").click());
  assert.equal(globalThis.__voice.cancels, cancelled);
});

test("a delayed transcript cannot edit the next take's selected text", async (t) => {
  const view = await mountWindow(t);
  const first = defer();
  let captures = 0;
  view.happyWindow.electronAPI.captureSelectedText = () =>
    ++captures === 1
      ? first.promise
      : Promise.resolve({
          status: "selected",
          sessionId: "new-session",
          text: "NEW SELECTED TEXT",
        });
  const replacements = [];
  view.happyWindow.electronAPI.replaceSelectedText = async (...args) => {
    replacements.push(args);
    return { success: true };
  };
  globalThis.__selectionEdits.result = "REPLACEMENT FROM OLD INSTRUCTION";
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Rewrite this", "submit"));
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => first.resolve({ status: "none" }));
  assert.deepEqual(
    replacements,
    [],
    "a first transcript must not replace a second capture's session"
  );
  globalThis.__selectionEdits.result = "Replacement from the new instruction";
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Rewrite the selected text", "submit")
  );
  assert.equal(globalThis.__selectionEdits.calls.at(-1).selectedText, "NEW SELECTED TEXT");
  assert.equal(replacements.at(-1)[0], "new-session");
  assert.equal(replacements.at(-1)[1], "Replacement from the new instruction");
});
test("a typed request awaiting a screenshot stays available if a voice take supersedes it", async (t) => {
  const view = await mountWindow(t);
  const settings = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  settings.useSettingsStore.setState({ voiceAgentScreenContext: true });
  const screen = defer();
  let captures = 0;
  view.happyWindow.electronAPI.captureScreenContext = () =>
    ++captures === 1 ? screen.promise : Promise.resolve(null);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  const field = view.host.querySelector("textarea");
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      view.happyWindow.HTMLTextAreaElement.prototype,
      "value"
    ).set.call(field, "Original typed request");
    field.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });
  await React.act(async () => view.button("Send").click());
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await React.act(async () => screen.resolve({ data: "typed-screen", mediaType: "image/jpeg" }));
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  assert.ok(
    globalThis.__chat.sent.includes("Original typed request") ||
      view.host.querySelector("textarea")?.value === "Original typed request",
    "the first request must be sent or restored"
  );
});

test("a newer follow-up selection survives an older send awaiting its screenshot", async (t) => {
  const view = await mountWindow(t);
  const settings = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  await React.act(async () =>
    settings.useSettingsStore.setState({ voiceAgentScreenContext: true })
  );
  const screen = defer();
  view.happyWindow.electronAPI.captureScreenContext = () => screen.promise;
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.chat({
    messages: [
      { id: "answer", role: "assistant", content: "New follow-up context.", isStreaming: false },
    ],
  });
  await view.settle();
  await setDraft(view, view.host.querySelector(COMPOSER), "Initial typed request");
  await React.act(async () => view.button("Send").click());
  const range = view.happyWindow.document.createRange();
  range.selectNodeContents(view.host.querySelector("[data-agent-answer]"));
  view.happyWindow.getSelection().addRange(range);
  await React.act(async () =>
    view.happyWindow.document.dispatchEvent(
      new view.happyWindow.MouseEvent("mouseup", { bubbles: true })
    )
  );
  await React.act(async () => view.host.querySelector('[role="toolbar"] button').click());
  const hasContext = () =>
    [...view.host.querySelectorAll("button")].some((button) =>
      /remove.*context/i.test(button.getAttribute("aria-label") ?? "")
    );
  assert.equal(hasContext(), true);
  await React.act(async () => screen.resolve({ data: "screen", mediaType: "image/jpeg" }));
  assert.equal(hasContext(), true, "the older send must not consume the newer context");
  assert.equal(globalThis.__chat.sentOptions[0].selectedContext, undefined);
  await setDraft(view, view.host.querySelector(COMPOSER), "Explain this selected part");
  await React.act(async () => view.button("Send").click());
  assert.equal(globalThis.__chat.sentOptions.at(-1).selectedContext.text, "New follow-up context.");
});

test("with the Voice Assistant off, another app's selection goes to the chat, not an edit", async (t) => {
  const view = await mountWindow(t);
  const { useSettingsStore } = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({ useDictationAgent: false });
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "selection-off",
    text: "Short introduction.",
    characterCount: 19,
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Make it formal", "submit")
  );
  assert.deepEqual(globalThis.__selectionEdits.calls, []);
  assert.deepEqual(globalThis.__chat.sent, ["Make it formal"]);
  assert.equal(globalThis.__chat.sentOptions[0].selectedContext.text, "Short introduction.");
});

test("a selection edit that fails keeps the spoken request in the composer", async (t) => {
  const view = await mountWindow(t);
  view.happyWindow.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    sessionId: "selection-failed",
    text: "Original",
  });
  const failed = Promise.reject(new Error("provider down"));
  failed.catch(() => {});
  globalThis.__selectionEdits.result = failed;
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Rewrite this", "submit"));
  assert.equal(globalThis.__selectionEdits.calls.length, 1);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.host.querySelector("textarea").value, "Rewrite this");
  await view.waitForLayout("typing");
});

test("Esc while a take is transcribing drops the take and keeps the chat", async (t) => {
  const view = await mountWindow(t);
  let hides = 0;
  view.happyWindow.electronAPI.agentWindowHide = async () => {
    hides += 1;
    return true;
  };
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await view.chat({ busy: false, messages: [user, finished] });
  await React.act(async () => globalThis.__voice.set("transcribing"));
  const cancels = globalThis.__voice.cancels;
  await React.act(async () =>
    view.happyWindow.document.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  await view.settle();
  assert.equal(globalThis.__voice.cancels, cancels + 1, "the take is dropped");
  assert.equal(globalThis.__chat.newChats, 0, "the chat stays");
  assert.equal(globalThis.__chat.cancels, 0);
  assert.equal(hides, 0);
});

test("closing a failed setup card never lets a later language change silently start a call in a hidden window", async (t) => {
  const view = await mountWindow(t);
  const { useSettingsStore } = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  globalThis.__call.failWith = { reason: "language-model-missing" };
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();
  assert.equal(globalThis.__call.starts, 1);

  // Dismiss hides the window; changing voiceCallLanguage in Settings afterwards must not start a call.
  await React.act(async () => view.main.handlers.dismiss());
  await view.settle();
  globalThis.__call.failWith = null;
  await React.act(async () => useSettingsStore.setState({ voiceCallLanguage: "es" }));
  await view.settle();
  assert.equal(globalThis.__call.starts, 1);
});

test("a call refreshes the Slack target even when auto-paste is off, without requesting a selection read", async (t) => {
  const view = await mountWindow(t);
  const { useSettingsStore } = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
  await React.act(async () => useSettingsStore.setState({ autoPasteEnabled: false }));
  const probes = [];
  view.happyWindow.electronAPI.captureSelectedText = async (options) => {
    probes.push(options);
    return { status: "none" };
  };
  await callTurn(view, "Send that to Slack");
  await view.settle();
  assert.deepEqual(probes, [{ probeEditable: false, refreshTarget: true, readSelection: false }]);
  assert.equal(globalThis.__chat.sentOptions[0].plainTextResponse, undefined);
});

test("a setup card download keeps progress across Minimize and cancels on Back to typing or Escape without leaving Stopped", async (t) => {
  const view = await mountWindow(t);
  let download = defer();
  let cancelled = 0;
  let onProgress = null;
  view.happyWindow.electronAPI.voiceConversation = {
    downloadModels: () => download.promise,
    cancelModelDownload: async () => {
      cancelled += 1;
    },
    onDownloadProgress: (listener) => {
      onProgress = listener;
      return () => {
        onProgress = null;
      };
    },
  };
  globalThis.__call.failWith = { reason: "voice-models-missing", missingBytes: 100_000_000 };
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();
  await React.act(async () => view.button("Download").click());
  await view.settle();
  await React.act(async () =>
    onProgress?.({ model: "supertonic-tts", downloadedBytes: 42_000_000, totalBytes: 100_000_000 })
  );
  assert.match(view.host.textContent, /42%/);

  // Minimizing from modal to compact preserves the active download and its progress.
  await React.act(async () => view.button("Minimize").click());
  await view.wait(220);
  await view.settle();
  assert.match(view.host.textContent, /42%/);
  assert.equal(cancelled, 0);

  // Leaving via Back to typing cancels the in-flight download cleanly.
  const backButton = [...view.host.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "Back to typing"
  );
  await React.act(async () => backButton.click());
  await view.settle();
  assert.equal(cancelled, 1);

  // Starting again in the modal and pressing Escape cancels the download and leaves the call cleanly.
  download = defer();
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();
  await React.act(async () => view.button("Download").click());
  await view.settle();
  await React.act(async () =>
    view.happyWindow.document.dispatchEvent(
      new view.happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    )
  );
  await view.settle();
  assert.equal(cancelled, 2);
  assert.doesNotMatch(view.host.textContent, /Back to typing/);
  // Resolving the cancelled download later must not restart the call.
  const startsAfterEscape = globalThis.__call.starts;
  await React.act(async () => download.resolve({ ready: true }));
  await view.settle();
  assert.equal(globalThis.__call.starts, startsAfterEscape);
});

test("pre-card barge-in speech is not submitted as the answer to a newly-arrived question card", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();

  // User starts speaking before any question card exists.
  await React.act(async () => globalThis.__call.options.onSpeechStart());
  // While STT transcribes, ask_user opens a question card.
  const results = await view.ask("q-1", {
    kind: "questions",
    questions: [{ id: "q1", kind: "text", prompt: "Which project?" }],
  });
  await view.chat({
    busy: true,
    messages: [
      user,
      {
        id: "a1",
        role: "assistant",
        content: "",
        isStreaming: true,
        toolCalls: [{ id: "q-1", name: "ask_user", status: "running" }],
      },
    ],
  });
  await view.settle();

  let answered = true;
  await React.act(async () => {
    answered = globalThis.__call.options.answersCard("actually check my calendar instead");
  });
  assert.equal(answered, false, "pre-card barge-in does not answer the new question card");
  assert.deepEqual(results, []);
});

test("VoiceCallSettings requests keyboard focus from a compact call and closes on outside click", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.hotkey({ external: false }));
  await view.settle();
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();

  // Opening Settings from a compact voice call requests keyboard focus for Esc / LanguagePicker.
  await React.act(async () => view.button("Settings").click());
  await view.settle();
  assert.equal(view.main.layouts.at(-1).focus, true);
  assert.ok(view.host.querySelector('[role="dialog"]'));

  // Clicking outside the settings dialog dismisses it.
  await React.act(async () =>
    view.happyWindow.document.body.dispatchEvent(
      new view.happyWindow.PointerEvent("pointerdown", { bubbles: true })
    )
  );
  await view.settle();
  assert.equal(view.host.querySelector('[role="dialog"]'), null);
});

test("double-clicking Start Voice Agent from typing keeps typing as the return layout", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();

  const callButton = view.button("Start Voice Agent");
  await React.act(async () => {
    callButton.click();
    callButton.click();
  });
  await view.settle();
  assert.equal(globalThis.__call.starts, 1);

  await React.act(async () => view.button("End call").click());
  await view.settle();
  assert.equal(view.layout(), "typing");
});

test("VoiceCallSetupCard surfaces disk-space download errors directly", async (t) => {
  const view = await mountWindow(t);
  let rejectDownload;
  const failed = new Promise((_, reject) => {
    rejectDownload = reject;
  });
  failed.catch(() => {});
  view.happyWindow.electronAPI.voiceConversation = {
    downloadModels: () => failed,
    cancelModelDownload: async () => {},
    onDownloadProgress: () => () => {},
  };
  globalThis.__call.failWith = { reason: "voice-models-missing", missingBytes: 100_000_000 };
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();
  await React.act(async () => view.button("Download").click());
  await view.settle();

  await React.act(async () => {
    rejectDownload(
      new Error(
        "Error invoking remote method 'voice-conversation:download-models': Error: Not enough disk space. Need ~414MB, only 50MB available."
      )
    );
  });
  await view.settle();
  assert.match(view.host.textContent, /Not enough disk space\. Need ~414MB, only 50MB available\./);
  assert.doesNotMatch(view.host.textContent, /Error invoking remote method/);
});

test("minimizing a stopped call leaves the stopped call instead of stranding a dead compact pill", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();
  await React.act(async () => view.button("End call").click());
  await view.settle();
  assert.match(view.host.textContent, /Back to typing/);

  await React.act(async () => view.button("Minimize").click());
  await view.settle();
  assert.doesNotMatch(view.host.textContent, /Back to typing/);
  assert.equal(view.layout(), "typing");
});

test("pointerdown on VoicePill does not dismiss compact VoiceCallSettings before click lands", async (t) => {
  const view = await mountWindow(t);
  await React.act(async () => view.main.handlers.open({ layout: "pill" }));
  await view.settle();
  await React.act(async () => view.button("Start Voice Agent").click());
  await view.settle();
  await React.act(async () => view.button("Settings").click());
  await view.settle();
  assert.ok(view.host.querySelector('[role="dialog"]'), "settings dialog opens");

  // Pressing down on End call on the pill must keep settings mounted until click runs.
  const endButton = view.button("End call");
  await React.act(async () => {
    endButton.dispatchEvent(new view.happyWindow.PointerEvent("pointerdown", { bubbles: true }));
  });
  assert.ok(view.host.querySelector('[role="dialog"]'), "settings stay open through pointerdown");
});

test("a refused spoken turn in a call surfaces a notice instead of vanishing silently", async (t) => {
  const view = await mountWindow(t);
  globalThis.__chat.sendResult = false;
  const ended = await callTurn(view, "Do something while another window owns the chat");
  assert.deepEqual(ended, ["refused"]);
  assert.match(view.host.textContent, /wasn't sent/i);
});

for (const change of ["opt out", "switch provider", "opt out during capture and restore"]) {
  test(`automatic press context is discarded on ${change}`, async (t) => {
    const view = await mountWindow(t);
    const { useSettingsStore } = await view.vite.ssrLoadModule("/stores/settingsStore.ts");
    await React.act(async () => useSettingsStore.setState({ voiceAgentScreenContext: true }));
    const capture = defer();
    let captured = false;
    view.happyWindow.electronAPI.captureScreenContext = () => {
      captured = true;
      return capture.promise;
    };
    await React.act(async () => view.main.handlers.hotkey({ external: true }));
    assert.equal(captured, true);
    const resolve = () =>
      capture.resolve({
        data: "PRIVATE_IMAGE",
        mediaType: "image/jpeg",
        elementSummary: "PRIVATE_LABEL",
      });
    if (change !== "opt out during capture and restore") await React.act(async () => resolve());
    await React.act(async () =>
      useSettingsStore.setState(
        change === "switch provider"
          ? { dictationAgentProvider: "gemini", dictationAgentModel: "gemini-3.6-flash" }
          : { voiceAgentScreenContext: false }
      )
    );
    if (change === "opt out during capture and restore")
      await React.act(async () => {
        useSettingsStore.setState({ voiceAgentScreenContext: true });
        resolve();
      });
    await React.act(async () =>
      globalThis.__voice.callbacks.onTranscript("Please explain this", "submit")
    );
    assert.equal(globalThis.__chat.sentOptions.length, 1);
    assert.equal(globalThis.__chat.sentOptions[0].attachment, undefined);
  });
}

test("clicking Insert does not steal panel focus via pointerdown and stays disabled in place while pasting", async (t) => {
  const view = await mountWindow(t, { platform: "win32" });
  const focusCalls = [];
  const pendingPaste = defer();
  Object.assign(view.happyWindow.electronAPI, {
    agentWindowSetLayout: async (payload) => {
      focusCalls.push(payload?.focus);
      return true;
    },
    captureSelectedText: async () => ({ status: "editable", sessionId: "caret-focus" }),
    pasteAtCapturedTarget: () => pendingPaste.promise,
    cancelSelectionEdit: async () => {},
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Write a thank-you note to my team", "submit")
  );
  const options = globalThis.__chat.sentOptions[0];
  const answer = reply([], "Thanks everyone!");
  await view.chat({
    busy: true,
    messages: [{ ...user, content: "Write a thank-you note to my team" }, answer],
  });
  await React.act(async () =>
    options.onComplete?.({
      assistantId: answer.id,
      content: answer.content,
      toolCalls: [],
      onlyRead: true,
    })
  );
  await view.chat({
    busy: false,
    messages: [
      { ...user, content: "Write a thank-you note to my team" },
      { ...answer, isStreaming: false },
    ],
  });
  await view.settle();
  focusCalls.length = 0;

  const insertBtn = view.button("Insert");
  assert.ok(insertBtn);
  await React.act(async () => {
    insertBtn.dispatchEvent(new view.happyWindow.Event("pointerdown", { bubbles: true }));
    insertBtn.click();
  });
  await view.settle();

  // pointerdown on Insert must not flip cardClicked/surfaceFocus to true.
  assert.equal(focusCalls.includes(true), false, "Insert must not request window focus");
  // While paste is in flight, Insert stays disabled instead of flashing selectionHint.
  const inFlightBtn = view.button("Insert");
  assert.ok(inFlightBtn);
  assert.equal(inFlightBtn.disabled, true);

  await React.act(async () => pendingPaste.resolve({ success: true }));
  await view.settle();
  assert.equal(view.button("Insert"), undefined);
});

test("voice-call speech-start noise while playback is pending cancels paste and expands the answer instead of stranding it", async (t) => {
  const view = await mountWindow(t);
  const heard = defer();
  const pastes = [];
  const released = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "call-caret" }),
    pasteAtCapturedTarget: async (...args) => {
      pastes.push(args);
      return { success: true };
    },
    cancelSelectionEdit: async (id) => released.push(id),
  });
  await callTurn(view, "Insert a reply here", { heard: heard.promise });
  const answer = reply([], "All set");
  await view.chat({
    busy: true,
    messages: [{ ...user, content: "Insert a reply here" }, answer],
  });
  await React.act(async () =>
    globalThis.__chat.sentOptions[0].onComplete({
      assistantId: answer.id,
      content: answer.content,
      onlyRead: true,
    })
  );
  await view.chat({
    busy: false,
    messages: [
      { ...user, content: "Insert a reply here" },
      { ...answer, isStreaming: false },
    ],
  });
  assert.equal(view.layout(), "pill");

  // Background noise / cough triggers speech-start before playback starts.
  await React.act(async () => globalThis.__call.options.onSpeechStart());
  await React.act(async () => heard.resolve(true));
  await view.settle();

  assert.deepEqual(pastes, []);
  assert.ok(released.includes("call-caret"));
  assert.equal(
    view.layout(),
    "modal",
    "cancelled automatic reply must expand so it is not stranded"
  );
});

test("onSettled releases captured caret on stream error or empty reply and expands an automatic voice call", async (t) => {
  const view = await mountWindow(t);
  const released = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "err-caret" }),
    cancelSelectionEdit: async (id) => released.push(id),
  });
  await callTurn(view, "Insert a reply here");
  await React.act(async () => globalThis.__chat.sentOptions[0].onSettled?.());
  await view.settle();
  assert.ok(released.includes("err-caret"));
  assert.equal(view.layout(), "modal");
});

test("shortcut mode allows instant Open Calculator over a writable field while typing bare Type hello at the captured caret", async (t) => {
  const view = await mountWindow(t, { platform: "darwin", desktopControlEnabled: true });
  const instantCalls = [];
  const released = [];
  const pastes = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "field-1" }),
    cancelSelectionEdit: async (id) => released.push(id),
    pasteAtCapturedTarget: async (...args) => {
      pastes.push(args);
      return { success: true };
    },
    desktopAgent: {
      evaluateInstant: async ({ text }) => {
        instantCalls.push(text);
        return { matched: true, executed: true, action: { kind: "open", target: "Calculator" } };
      },
    },
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Open Calculator", "submit")
  );
  await view.settle();
  assert.deepEqual(instantCalls, ["Open Calculator"]);
  assert.ok(released.includes("field-1"));

  // Bare "Type hello" over a captured caret skips evaluateInstant, suppresses desktop tools,
  // asks for a plain-text reply, and automatically pastes into the captured caret session.
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Type hello", "submit"));
  await view.settle();
  assert.deepEqual(instantCalls, ["Open Calculator"]);
  const typeOpts = globalThis.__chat.sentOptions.at(-1);
  assert.equal(typeOpts?.suppressDesktopActions, true);
  assert.equal(typeOpts?.plainTextResponse, true);
  await React.act(async () =>
    typeOpts?.onComplete?.({ assistantId: "a-type", content: "hello", onlyRead: true })
  );
  await view.settle();
  assert.deepEqual(pastes, [["field-1", "hello"]]);

  // "Type hello and submit" over a captured caret still routes to desktop control.
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Type hello and submit", "submit")
  );
  await view.settle();
  assert.deepEqual(instantCalls, ["Open Calculator", "Type hello and submit"]);

  // Without a captured caret, "Type hello" routes to desktop control and never claims caret insertion.
  view.happyWindow.electronAPI.captureSelectedText = async () => ({ status: "none" });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Type hello", "submit"));
  await view.settle();
  assert.deepEqual(instantCalls, ["Open Calculator", "Type hello and submit", "Type hello"]);
});

test("voice call automatically pastes unquoted Type hello into the captured caret", async (t) => {
  const view = await mountWindow(t, { platform: "darwin", desktopControlEnabled: true });
  const pastes = [];
  const instantCalls = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "call-type-1" }),
    pasteAtCapturedTarget: async (...args) => {
      pastes.push(args);
      return { success: true };
    },
    cancelSelectionEdit: async () => {},
    desktopAgent: {
      evaluateInstant: async ({ text }) => {
        instantCalls.push(text);
        return { matched: true, executed: true, action: { kind: "type", text: "hello" } };
      },
    },
  });
  await callTurn(view, "Type hello");
  const options = globalThis.__chat.sentOptions[0];
  assert.deepEqual(instantCalls, []);
  assert.equal(options?.suppressDesktopActions, true);
  assert.equal(options?.plainTextResponse, true);
  await React.act(async () =>
    options?.onComplete?.({ assistantId: "a-call-type", content: "hello", onlyRead: true })
  );
  await view.settle();
  assert.deepEqual(pastes, [["call-type-1", "hello"]]);
});

test("manual Insert syncs surfaceFocus back to false after panel interaction and preserves retry on modifiers_held", async (t) => {
  const view = await mountWindow(t, { platform: "win32" });
  const focusCalls = [];
  const released = [];
  let pasteAttempt = 0;
  Object.assign(view.happyWindow.electronAPI, {
    agentWindowSetLayout: async (payload) => {
      focusCalls.push(payload?.focus);
      return true;
    },
    captureSelectedText: async () => ({ status: "editable", sessionId: "caret-retry" }),
    pasteAtCapturedTarget: async () => {
      pasteAttempt += 1;
      return pasteAttempt === 1 ? { success: false, code: "modifiers_held" } : { success: true };
    },
    cancelSelectionEdit: async (id) => released.push(id),
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () =>
    globalThis.__voice.callbacks.onTranscript("Write a thank-you note to my team", "submit")
  );
  const options = globalThis.__chat.sentOptions[0];
  const answer = reply([], "Thanks everyone!");
  await view.chat({
    busy: true,
    messages: [{ ...user, content: "Write a thank-you note to my team" }, answer],
  });
  await React.act(async () =>
    options.onComplete?.({
      assistantId: answer.id,
      content: answer.content,
      toolCalls: [],
      onlyRead: true,
    })
  );
  await view.chat({
    busy: false,
    messages: [
      { ...user, content: "Write a thank-you note to my team" },
      { ...answer, isStreaming: false },
    ],
  });
  await view.settle();

  // Clicking inside the modal turns surfaceFocus on (cardClicked = true).
  const contentRoot = view.host.querySelector(".agent-window-content");
  await React.act(async () => {
    contentRoot.dispatchEvent(new view.happyWindow.Event("pointerdown", { bubbles: true }));
  });
  await view.settle();
  assert.equal(focusCalls.at(-1), true, "clicking modal requests keyboard focus");
  focusCalls.length = 0;

  // First Insert hits transient modifiers_held: releases focus in React and keeps Insert retryable.
  await React.act(async () => view.button("Insert").click());
  await view.settle();
  assert.equal(focusCalls.at(-1), false, "manual Insert syncs surfaceFocus back to false");
  assert.deepEqual(released, [], "transient modifiers_held must not release the captured session");
  const retryBtn = view.button("Insert");
  assert.ok(retryBtn, "Insert button stays available for retry after modifiers_held");
  assert.equal(retryBtn.disabled, false);

  // Clicking Insert again retries and succeeds.
  await React.act(async () => retryBtn.click());
  await view.settle();
  assert.equal(pasteAttempt, 2);
  assert.equal(view.button("Insert"), undefined);

  // Clicking the modal afterwards re-requests focus=true cleanly (no focus desync).
  focusCalls.length = 0;
  await React.act(async () => {
    contentRoot.dispatchEvent(new view.happyWindow.Event("pointerdown", { bubbles: true }));
  });
  await view.settle();
  assert.equal(focusCalls.at(-1), true, "subsequent modal click re-requests keyboard focus");
});

test("removing an external selection context chip releases its captured session", async (t) => {
  const view = await mountWindow(t, { platform: "darwin" });
  const released = [];
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({
      status: "selected",
      sessionId: "ext-sel-1",
      text: "Selected text",
    }),
    cancelSelectionEdit: async (id) => released.push(id),
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await view.settle();
  // Switch to the typing composer while the captured external selection is still active.
  const typeBtn = view.button("Type");
  assert.ok(typeBtn, "Type button must be visible on the pill");
  await React.act(async () => typeBtn.click());
  await view.settle();
  released.length = 0;

  const removeBtn = Array.from(view.host.querySelectorAll("button")).find((btn) =>
    /remove|clear|dismiss/i.test(btn.getAttribute("aria-label") || btn.title || "")
  );
  assert.ok(removeBtn, "SelectedContextBlock remove button must be mounted in typing layout");
  await React.act(async () => removeBtn.click());
  assert.deepEqual(released, ["ext-sel-1"]);
});

test("unconfirmed automatic paste in a dormant Chromium browser expands the panel instead of auto-hiding", async (t) => {
  const view = await mountWindow(t, { platform: "darwin" });
  let hides = 0;
  Object.assign(view.happyWindow.electronAPI, {
    captureSelectedText: async () => ({ status: "editable", sessionId: "chrome-typed-1" }),
    pasteAtCapturedTarget: async () => ({ success: true, unconfirmed: true }),
    cancelSelectionEdit: async () => {},
    hideAgentWindow: async () => {
      hides += 1;
    },
  });
  await React.act(async () => view.main.handlers.hotkey({ external: true }));
  await React.act(async () => globalThis.__voice.callbacks.onTranscript("Type hello", "submit"));
  const options = globalThis.__chat.sentOptions[0];
  await React.act(async () =>
    options.onComplete?.({ assistantId: "a-unconfirmed", content: "hello", onlyRead: true })
  );
  await view.settle();
  assert.equal(hides, 0, "unconfirmed typed paste must not auto-hide the panel");
  assert.equal(view.layout(), "modal", "panel expands so the reply stays accessible");
});

test("Voice Assistant push-to-talk start never double-toggles off and stop submits or cleans up opening state", async (t) => {
  const view = await mountWindow(t, { platform: "darwin" });
  let hides = 0;
  view.happyWindow.electronAPI.agentWindowHide = async () => {
    hides += 1;
    return true;
  };

  // Stop while idle is a safe no-op
  await React.act(async () => view.main.handlers.stopVoiceAgent());
  assert.deepEqual(globalThis.__voice.events, []);
  assert.deepEqual(globalThis.__chat.sent, []);

  // Push start opens pill and begins recording; duplicate start does not stop recording
  await React.act(async () => {
    view.main.handlers.startVoiceAgent({ external: true });
    globalThis.__voice.set("recording");
  });
  await view.settle();
  assert.equal(view.layout(), "pill");
  assert.ok(globalThis.__voice.events.includes("start"));

  const eventsBeforeDuplicate = [...globalThis.__voice.events];
  await React.act(async () => view.main.handlers.startVoiceAgent({ external: true }));
  assert.deepEqual(globalThis.__voice.events, eventsBeforeDuplicate);

  // Push release stops with "submit" intent
  await React.act(async () => view.main.handlers.stopVoiceAgent());
  assert.equal(globalThis.__voice.events.at(-1), "stop:submit");

  // Releasing synchronously before React commits opening=true cancels cleanly via getPhase()
  let hidesBeforeSyncRace = hides;
  let cancelsBeforeSyncRace = globalThis.__voice.cancels;
  globalThis.__voice.set("idle");
  globalThis.__voice.setOpening(false);
  globalThis.__voice.onStartSync = () => {
    // Mimic useAgentVoice setting openingRef=true synchronously before React commits
    globalThis.__voice.setOpening(true);
  };
  await React.act(async () => {
    view.main.handlers.startVoiceAgent({ external: true });
    view.main.handlers.stopVoiceAgent();
  });
  globalThis.__voice.onStartSync = null;
  await React.act(async () => globalThis.__voice.setOpening(false));
  await view.settle();
  assert.ok(
    globalThis.__voice.cancels > cancelsBeforeSyncRace,
    "synchronous stop during opening cancels take"
  );
  assert.ok(hides > hidesBeforeSyncRace, "pill closes cleanly after fast release");
  assert.equal(globalThis.__chat.newChats, 0, "a hold let go of early keeps the chat");

  // A take the microphone barely opened for is dropped, never sent
  globalThis.__voice.recordedMs = 120;
  const cancelsBeforeShortTake = globalThis.__voice.cancels;
  const eventsBeforeShortTake = globalThis.__voice.events.length;
  await React.act(async () => {
    view.main.handlers.startVoiceAgent({ external: true });
    globalThis.__voice.set("recording");
  });
  await React.act(async () => view.main.handlers.stopVoiceAgent());
  await React.act(async () => globalThis.__voice.set("idle"));
  await view.settle();
  globalThis.__voice.recordedMs = undefined;
  assert.ok(globalThis.__voice.cancels > cancelsBeforeShortTake);
  assert.ok(!globalThis.__voice.events.slice(eventsBeforeShortTake).includes("stop:submit"));
  assert.equal(globalThis.__chat.newChats, 0);

  // Dedicated cancelVoiceAgent during an idle open modal does NOT close the modal
  await React.act(async () => view.main.handlers.open({ layout: "modal" }));
  await view.settle();
  assert.equal(view.layout(), "modal");
  const hidesBeforeModalCancel = hides;
  await React.act(async () => view.main.handlers.cancelVoiceAgent());
  await view.settle();
  assert.equal(view.layout(), "modal", "Fn+key push cancel must not close an open modal");
  assert.equal(hides, hidesBeforeModalCancel);
});
