const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveObjectURL } = require("node:buffer");
const { loadAudioManager } = require("./harness/audioManager");

function installMediaDevices(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { mediaDevices: { addEventListener() {}, removeEventListener() {} } },
    configurable: true,
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete globalThis.navigator;
  });
}

// useAudioRecording builds a new AudioManager whenever its effect re-runs (a UI
// language change gives it a new `t`) and cleans up the old one. Every manager in
// the window gets the same cached worklet URL, so the old manager must not revoke
// it: addModule on the new manager's context would fetch a dead URL and fail.
test("cleanup leaves the shared PCM worklet URL usable by the next manager", async (t) => {
  const { AudioManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-worklet-url-test-",
    settingsKey: "__workletUrlSettings",
  });
  installMediaDevices(t);

  const first = new AudioManager();
  const url = first.getWorkletBlobUrl();
  assert.ok(resolveObjectURL(url), "the URL serves the worklet before any cleanup");
  first.cleanup();

  const second = new AudioManager();
  try {
    assert.equal(second.getWorkletBlobUrl(), url);
    assert.ok(resolveObjectURL(url), "a revoked URL fails every later addModule");
  } finally {
    second.cleanup();
  }
});
