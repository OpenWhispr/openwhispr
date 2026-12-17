const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

function loadPreloadApi() {
  let exposedApi;
  const listeners = new Map();
  const invocations = [];
  const sends = [];
  const events = new EventEmitter();
  const ipcRenderer = {
    invoke: async (...args) => {
      invocations.push(args);
      return undefined;
    },
    on: (channel, listener) => {
      events.on(channel, listener);
      listeners.set(channel, listener);
    },
    removeListener: (channel, listener) => {
      events.removeListener(channel, listener);
      if (listeners.get(channel) === listener) listeners.delete(channel);
    },
    send: (...args) => sends.push(args),
    sendSync: () => undefined,
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_name, api) => {
        exposedApi = api;
      },
    },
    ipcRenderer,
    webUtils: {},
  };
  const source = fs.readFileSync(path.join(__dirname, "../../preload.js"), "utf8");
  vm.runInNewContext(source, {
    require: (specifier) => {
      if (specifier === "electron") return electron;
      throw new Error(`Unexpected preload dependency: ${specifier}`);
    },
    process,
  });
  return { api: exposedApi, invocations, listeners, sends };
}

test("conversation release subscribes with a real listener and forwards only its payload", () => {
  const { api, listeners } = loadPreloadApi();
  let received;
  const unsubscribe = api.onAgentConversationReleased((payload) => (received = payload));
  const payload = { conversationId: 42 };
  listeners.get("agent-conversation-released")({ sender: {} }, payload);
  assert.equal(received, payload);
  unsubscribe();
  assert.equal(listeners.has("agent-conversation-released"), false);
});

test("meeting stop forwards the optional expected recording session ID and stop reason", async () => {
  const { api, invocations } = loadPreloadApi();

  await api.meetingTranscriptionStop("meeting-2", "auto-end");

  assert.deepEqual(invocations, [["meeting-transcription-stop", "meeting-2", "auto-end"]]);
});

test("meeting system-audio availability forwards the scoped session", async () => {
  const { api, invocations } = loadPreloadApi();

  await api.meetingTranscriptionSetSystemAudioAvailable("meeting-2", true);

  assert.deepEqual(invocations, [
    ["meeting-transcription-set-system-audio-available", "meeting-2", true],
  ]);
});

for (const [method, channel, payload] of [
  ["onMeetingAutoEndRequested", "meeting-auto-end-requested", { sessionId: "meeting-2" }],
  ["onMeetingStopRequested", "meeting-stop-requested", { sessionId: "meeting-2" }],
  ["onMeetingRecordingSwitched", "meeting-recording-switched", "Standup"],
]) {
  test(`${channel} listener strips the event and can unsubscribe`, () => {
    const { api, listeners } = loadPreloadApi();
    let received;
    const unsubscribe = api[method]((request) => {
      received = request;
    });

    listeners.get(channel)?.({ sender: "ipc" }, payload);

    assert.equal(received, payload);
    unsubscribe();
    assert.equal(listeners.has(channel), false);
  });
}

test("dictation lifecycle reports reach main", async () => {
  const { api, invocations } = loadPreloadApi();

  await api.dictationLifecycleStateChanged("preparing", "take-1");
  await api.dictationLifecycleStateChanged("recording", "take-1", true);

  assert.deepEqual(invocations, [
    ["dictation-lifecycle-state-changed", "preparing", "take-1", false],
    ["dictation-lifecycle-state-changed", "recording", "take-1", true],
  ]);
});

test("the agent window's bridges reach their channels and strip the Electron event", async () => {
  const { api, invocations, listeners, sends } = loadPreloadApi();
  const command = { text: "hi", attachment: null, selectedContext: null };

  api.agentWindowReady();
  await api.agentWindowSetLayout({ layout: "modal", focus: true });
  await api.agentWindowHide();
  await api.agentWindowSetVoiceState("recording", "take-1");
  await api.openAgentWindow();
  await api.submitAgentCommand(command);

  assert.deepEqual(sends, [["agent-window-ready"]]);
  assert.deepEqual(invocations, [
    ["agent-window-set-layout", { layout: "modal", focus: true }],
    ["agent-window-hide"],
    ["agent-window-voice-state", "recording", "take-1"],
    ["open-agent-window"],
    ["agent-window-submit-command", command],
  ]);

  let received;
  const unsubscribe = api.onAgentWindowHotkey((payload) => (received = payload));
  listeners.get("agent-window-hotkey")({ sender: {} }, { external: true });
  assert.deepEqual(received, { external: true });
  unsubscribe();
  assert.equal(listeners.has("agent-window-hotkey"), false);
});

test("enterprise reasoning cancellation is forwarded to the main process", () => {
  const { api, sends } = loadPreloadApi();

  api.cancelEnterpriseReasoning();

  api.cancelEnterpriseReasoning("note-b");

  assert.deepEqual(sends, [
    ["enterprise-reasoning-cancel"],
    ["enterprise-reasoning-cancel", "note-b"],
  ]);
});

test("cloud transcription cancellation is forwarded to the main process", () => {
  const { api, sends } = loadPreloadApi();

  api.cancelCloudTranscription();

  assert.deepEqual(sends, [["cloud-transcribe-cancel"]]);
});

test("prepare-dictation calls back without the Electron event", () => {
  const { api, listeners } = loadPreloadApi();
  const received = [];
  const dispose = api.onPrepareDictation((...args) => received.push(args));

  listeners.get("prepare-dictation")?.({ senderId: 1 });

  dispose();
  assert.deepEqual(received, [[]]);
  assert.equal(listeners.has("prepare-dictation"), false);
});

test("dictionary deltas reach their channel", async () => {
  const { api, invocations } = loadPreloadApi();

  await api.applyDictionaryChanges({ add: ["Word"] });
  await api.applyDictionaryChanges({ remove: ["Word"] });

  assert.deepEqual(invocations, [
    ["db-apply-dictionary-changes", { add: ["Word"] }],
    ["db-apply-dictionary-changes", { remove: ["Word"] }],
  ]);
});

test("the private space lookup reaches its channel", async () => {
  const { api, invocations } = loadPreloadApi();

  await api.getPrivateSpaceId();

  assert.deepEqual(invocations, [["get-private-space-id"]]);
});
