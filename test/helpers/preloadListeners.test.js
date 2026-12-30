const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

function load({ search = "", webFrame, platform = process.platform } = {}) {
  let api;
  const ipc = new EventEmitter();
  ipc.invoked = [];
  ipc.invoke = (channel, ...args) => {
    ipc.invoked.push({ channel, args });
    return Promise.resolve({ success: true });
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("../../preload.js"), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => (api = value) },
      ipcRenderer: ipc,
      webFrame,
    }),
    process: { ...process, platform },
    location: { search },
    setTimeout,
    clearTimeout,
  });
  return { api, ipc };
}

test("every named preload listener discards native event/sender and removes only its wrapper", () => {
  const { api, ipc } = load();
  const native = { sender: ipc, ports: [{ privileged: true }] };
  const payload = { type: "progress", model: "tiny", modelId: "fake", percent: 42 };
  const legacy = new Set([
    "onWhisperDownloadProgress",
    "onParakeetDownloadProgress",
    "onModelDownloadProgress",
    "onUpdateAvailable",
    "onUpdateNotAvailable",
    "onUpdateDownloaded",
    "onUpdateDownloadProgress",
    "onUpdateError",
  ]);
  for (const [name, subscribe] of Object.entries(api).filter(([name]) => name.startsWith("on"))) {
    const received = [];
    const dispose = subscribe((...args) => received.push(args));
    const [channel] = ipc.eventNames();
    assert.equal(typeof channel, "string", name);
    const other = () => {};
    ipc.on(channel, other);
    ipc.emit(channel, native, payload, "extra");
    assert.equal(received.length, 1, name);
    assert.equal(received[0].includes(native), false, name);
    assert.equal(received[0].includes(ipc), false, name);
    if (legacy.has(name)) {
      assert.equal(received[0][0], undefined, name);
      assert.equal(received[0][1], payload, name);
      assert.equal(received[0][2], "extra", name);
    } else if (received[0].length) {
      assert.equal(received[0][0], payload, name);
    }
    dispose();
    dispose();
    assert.equal(ipc.listenerCount(channel), 1, name);
    ipc.emit(channel, native, payload);
    assert.equal(received.length, 1, name);
    ipc.removeListener(channel, other);

    const noopDispose = subscribe(null);
    assert.equal(typeof noopDispose, "function", `${name} non-function guard`);
    assert.equal(ipc.listenerCount(channel), 0, `${name} ignores non-function callback`);
    ipc.emit(channel, native, payload);
    noopDispose();
    assert.equal(ipc.listenerCount(channel), 0, `${name} noop dispose leaves zero listeners`);
  }
  assert.equal(ipc.eventNames().length, 0);
});

test("hidden Mac panel replays visibility and only trims a large idle cache after five minutes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const images = { size: 32 * 1024 * 1024, liveSize: 0 };
  const webFrame = { clearCache: t.mock.fn(), getResourceUsage: () => ({ images }) };
  const { api, ipc } = load({ search: "?panel=true", webFrame, platform: "darwin" });
  const setVisible = (visible) => ipc.emit("control-panel-visibility-changed", {}, visible);
  setVisible(false);
  const states = [];
  const dispose = api.onControlPanelVisibilityChanged((visible) => states.push(visible));
  t.mock.timers.tick(299_999);
  setVisible(true);
  t.mock.timers.tick(300_000);
  assert.equal(webFrame.clearCache.mock.callCount(), 0);
  assert.deepEqual(states, [false, true]);
  dispose();

  images.liveSize = images.size;
  setVisible(false);
  t.mock.timers.tick(300_000);
  assert.equal(webFrame.clearCache.mock.callCount(), 0);
  setVisible(true);
  images.liveSize = 0;
  setVisible(false);
  t.mock.timers.tick(600_000);
  assert.equal(webFrame.clearCache.mock.callCount(), 1);
  assert.deepEqual(states, [false, true]);
});

test("every BYOK manifest key ships a working get/save bridge on its own channel", () => {
  const { api, ipc } = load();
  const { BYOK_API_KEYS } = require("../../src/config/secretKeys");
  for (const k of BYOK_API_KEYS) {
    assert.equal(typeof api[k.get], "function", `${k.get} missing from the preload API`);
    assert.equal(typeof api[k.save], "function", `${k.save} missing from the preload API`);
    api[k.get]();
    const getter = ipc.invoked.at(-1);
    assert.equal(getter.channel, `get-${k.base}-key`, k.get);
    assert.deepEqual(getter.args, [], k.get);
    api[k.save]("fake-key");
    const saver = ipc.invoked.at(-1);
    assert.equal(saver.channel, `save-${k.base}-key`, k.save);
    assert.deepEqual(saver.args, ["fake-key"], k.save);
  }
});
