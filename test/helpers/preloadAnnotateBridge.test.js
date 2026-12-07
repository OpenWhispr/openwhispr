const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// The annotate overlay's bridge: narrow channel names, and listeners that
// never hand the renderer the native IPC event.
function loadPreloadApi() {
  let exposedApi;
  const invocations = [];
  const sends = [];
  const listeners = new Map();
  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      invocations.push([channel, ...args]);
      return true;
    },
    on: (channel, listener) => listeners.set(channel, listener),
    removeListener: (channel, listener) => {
      if (listeners.get(channel) === listener) listeners.delete(channel);
    },
    send: (channel, ...args) => sends.push([channel, ...args]),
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

test("the overlay's calls use their own channels", async () => {
  const { api, invocations, sends } = loadPreloadApi();
  const payload = {
    sessionId: "s-1",
    png: new Uint8Array([1]),
    transcript: "hi",
    deliveryMode: "auto",
  };

  api.annotateOverlayReady();
  api.annotateOverlayPainted();
  await api.annotateSetVoiceState("recording", "take-1");
  await api.annotateOverlayCancel();
  await api.annotateOverlaySubmit(payload);

  assert.deepEqual(sends, [["annotate-overlay-ready"], ["annotate-overlay-painted"]]);
  assert.deepEqual(invocations, [
    ["annotate-voice-state", "recording", "take-1"],
    ["annotate-overlay-cancel"],
    ["annotate-overlay-submit", payload],
  ]);
});

test("settings, storage and folder calls use their own channels", async () => {
  const { api, invocations, sends } = loadPreloadApi();
  const settings = { saveFolder: "/tmp/shots", retentionDays: 7 };

  await api.updateAnnotateHotkey("Control+Shift+A");
  await api.getAnnotateKey();
  api.syncAnnotateStorageSettings(settings);
  await api.annotatePickFolder();
  await api.annotateGetDefaultFolder();
  await api.annotateOpenFolder("/etc");

  assert.deepEqual(sends, [["annotate-settings-changed", settings]]);
  assert.deepEqual(invocations, [
    ["update-annotate-hotkey", "Control+Shift+A"],
    ["get-annotate-key"],
    ["annotate-pick-folder"],
    ["annotate-get-default-folder"],
    // Open folder never forwards a path from the renderer.
    ["annotate-open-folder"],
  ]);
});

test("annotate listeners strip the native event and dispose", () => {
  const { api, listeners } = loadPreloadApi();
  const nativeEvent = { sender: "native", senderFrame: {} };
  const cases = [
    ["onAnnotateOverlayOpen", "annotate-overlay-open", { sessionId: "s-1" }],
    ["onAnnotateOverlayHotkey", "annotate-overlay-hotkey", { sessionId: "s-1" }],
    ["onAnnotateResult", "annotate-result", { outcome: "pasted" }],
  ];
  for (const [method, channel, payload] of cases) {
    const received = [];
    const stop = api[method]((...args) => received.push(args));
    listeners.get(channel)(nativeEvent, payload);
    assert.deepEqual(received, [[payload]], method);
    stop();
    assert.equal(listeners.has(channel), false, method);
  }

  const dismissed = [];
  const stop = api.onAnnotateOverlayDismiss((...args) => dismissed.push(args));
  listeners.get("annotate-overlay-dismiss")(nativeEvent);
  assert.deepEqual(dismissed, [[]]);
  stop();
  assert.equal(listeners.has("annotate-overlay-dismiss"), false);
});

test("only the annotate listeners start with on", () => {
  const { api } = loadPreloadApi();
  const names = Object.keys(api)
    .filter((name) => /annotate/i.test(name))
    .sort();
  const listenerNames = [
    "onAnnotateOverlayDismiss",
    "onAnnotateOverlayHotkey",
    "onAnnotateOverlayOpen",
    "onAnnotateResult",
  ];
  assert.deepEqual(
    names,
    [
      "annotateGetDefaultFolder",
      "annotateOpenFolder",
      "annotateOverlayCancel",
      "annotateOverlayPainted",
      "annotateOverlayReady",
      "annotateOverlaySubmit",
      "annotatePickFolder",
      "annotateSetVoiceState",
      "getAnnotateKey",
      ...listenerNames,
      "syncAnnotateStorageSettings",
      "updateAnnotateHotkey",
    ].sort()
  );
  assert.deepEqual(
    names.filter((name) => name.startsWith("on")),
    listenerNames
  );
});
