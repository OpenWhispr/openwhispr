const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");
const { installMicCaptureGlobals } = require("../lib/rendererTestHarness");
const {
  createSystemDefaultMicrophoneResolver,
} = require("../../src/helpers/systemDefaultMicrophone");

// Starting a dictation must never sit behind the default-mic lookup, which on
// Windows is a PowerShell process compiling C# (#2765). The real resolver runs
// here with a lookup the test controls. A regression waits forever on a lookup
// that never ends, so every test has a timeout: fail, don't hang. The timeout
// also covers loading AudioManager through Vite, which alone can pass 30 s on a
// busy Windows machine.

const TIMEOUT = { timeout: 120_000 };
const NATIVE_ANSWER = '{"name":"Desk Microphone","id":"1"}';

const DEVICES = [
  { kind: "audioinput", deviceId: "default", label: "Default - Desk Microphone" },
  { kind: "audioinput", deviceId: "communications", label: "Communications - Desk Microphone" },
  { kind: "audioinput", deviceId: "desk-id", label: "Desk Microphone" },
];

const never = () => new Promise(() => {});

async function setup(t, run) {
  const { window, AudioManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-mic-constraints-test-",
    settingsKey: "__micConstraintsSettings",
    settings: { microphoneSelectionMode: "system" },
  });
  const resolve = createSystemDefaultMicrophoneResolver({ platform: "win32", run });
  window.electronAPI = { getSystemDefaultMicrophone: resolve };
  const opened = [];
  installMicCaptureGlobals(t);
  navigator.mediaDevices.enumerateDevices = async () => DEVICES;
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    opened.push(constraints);
    return {};
  };
  return { AudioManager, opened };
}

const deviceId = (constraints) => constraints.audio.deviceId?.exact;

test("no way of starting a dictation waits for the lookup", TIMEOUT, async (t) => {
  const { AudioManager, opened } = await setup(t, never);
  // Refusing the open ends each path right there, so nothing after it needs a stub.
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    opened.push(constraints);
    throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
  };
  const manager = new AudioManager();

  await manager.prepareMicCapture();
  await manager.startRecording();
  await manager.startStreamingRecording();

  assert.deepEqual(opened.map(deviceId), ["default", "default", "default"]);
});

test("the stale-device retry doesn't wait for its forced lookup", TIMEOUT, async (t) => {
  const { AudioManager, opened } = await setup(t, never);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    opened.push(constraints);
    throw Object.assign(new Error("gone"), {
      name: "OverconstrainedError",
      constraint: "deviceId",
    });
  };

  for (const start of ["startRecording", "startStreamingRecording"]) {
    opened.length = 0;
    const manager = new AudioManager();
    manager.cachedMicDeviceId = "desk-id";

    await manager[start]();

    assert.deepEqual(opened.map(deviceId), ["desk-id", "default"], start);
  }
});

test("the silent-device hop doesn't wait for its forced lookup", TIMEOUT, async (t) => {
  let lookups = 0;
  const { AudioManager, opened } = await setup(t, () => {
    lookups += 1;
    return lookups === 1 ? Promise.resolve(NATIVE_ANSWER) : never();
  });
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    opened.push(constraints);
    const track = {
      readyState: deviceId(constraints) === "default" ? "live" : "ended",
      stop() {},
    };
    return { getAudioTracks: () => [track], getTracks: () => [track] };
  };
  const manager = new AudioManager();
  await manager.cacheMicrophoneDeviceId();

  await manager.prepareMicCapture();
  manager.cancelPreparedMicCapture();

  assert.deepEqual(opened.map(deviceId), ["desk-id", "desk-id", "default"]);
  assert.equal(manager.rejectedMicDeviceId, "desk-id");
  assert.equal(lookups, 2, "the valid cache doesn't stand in for the forced lookup");
});

test("the press after the lookup finishes pins the physical device", TIMEOUT, async (t) => {
  const lookup = deferred();
  const { AudioManager } = await setup(t, () => lookup.promise);
  const manager = new AudioManager();

  assert.equal(deviceId(await manager.getAudioConstraints()), "default");

  lookup.resolve(NATIVE_ANSWER);
  await new Promise((done) => setImmediate(done));

  assert.equal(deviceId(await manager.getAudioConstraints()), "desk-id");
  assert.equal(manager.cachedMicDeviceId, "desk-id");
});

test("a press during a device-change refresh never opens the old mic", TIMEOUT, async (t) => {
  let lookups = 0;
  const { AudioManager } = await setup(t, () => {
    lookups += 1;
    return lookups === 1 ? Promise.resolve(NATIVE_ANSWER) : never();
  });
  const manager = new AudioManager();
  await manager.cacheMicrophoneDeviceId();
  assert.equal(manager.cachedMicDeviceId, "desk-id");

  manager._onDeviceChange();

  assert.equal(deviceId(await manager.getAudioConstraints()), "default");
});

test("the startup pre-cache waits for the lookup a press doesn't", TIMEOUT, async (t) => {
  const lookup = deferred();
  const { AudioManager } = await setup(t, () => lookup.promise);
  const manager = new AudioManager();

  const preCache = manager.cacheMicrophoneDeviceId();
  assert.equal(deviceId(await manager.getAudioConstraints()), "default");

  lookup.resolve(NATIVE_ANSWER);
  await preCache;

  assert.equal(manager.cachedMicDeviceId, "desk-id");
});

test("mid-recording recovery waits for the lookup a press doesn't", TIMEOUT, async (t) => {
  const lookup = deferred();
  const { AudioManager, opened } = await setup(t, () => lookup.promise);
  const manager = new AudioManager();

  const acquiring = manager.micRecovery.acquire("devicechange");
  assert.equal(deviceId(await manager.getAudioConstraints()), "default");
  await new Promise((done) => setImmediate(done));
  assert.equal(opened.length, 0, "recovery hasn't opened a device yet");

  lookup.resolve(NATIVE_ANSWER);
  await acquiring;

  assert.equal(deviceId(opened[0]), "desk-id");
});

test("recovery's fallback waits for the lookup a start's fallback doesn't", TIMEOUT, async (t) => {
  const refresh = deferred();
  let lookups = 0;
  const { AudioManager, opened } = await setup(t, () => {
    lookups += 1;
    return lookups === 1 ? Promise.resolve(NATIVE_ANSWER) : refresh.promise;
  });
  const manager = new AudioManager();
  const open = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    navigator.mediaDevices.getUserMedia = open;
    opened.push(constraints);
    throw new Error("the preferred mic is gone");
  };

  const acquiring = manager.micRecovery.acquire("ended");
  await new Promise((done) => setImmediate(done));

  assert.equal(deviceId(await manager.getAudioConstraints(true)), "default");
  await new Promise((done) => setImmediate(done));
  assert.equal(opened.length, 1, "recovery's fallback hasn't opened a device yet");

  refresh.resolve(NATIVE_ANSWER);
  await acquiring;

  assert.equal(deviceId(opened[1]), "desk-id");
});

test(
  "OverconstrainedError clears cachedMicDeviceId and remaps by label before falling back to default",
  TIMEOUT,
  async (t) => {
    const updatedSelections = [];
    const { window, AudioManager } = await loadAudioManager(t, {
      cachePrefix: "openwhispr-mic-stale-remap-test-",
      settingsKey: "__micStaleRemapSettings",
      settings: {
        microphoneSelectionMode: "specific",
        selectedMicDeviceId: "old-airpods-id",
        selectedMicDeviceLabel: "AirPods Pro (Bluetooth)",
        setSelectedMicDevice: (id, label) => updatedSelections.push([id, label]),
      },
    });
    window.electronAPI = { getSystemDefaultMicrophone: async () => null };
    installMicCaptureGlobals(t);
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: "audioinput", deviceId: "default", label: "Default - MacBook Pro Microphone" },
      { kind: "audioinput", deviceId: "macbook-id", label: "MacBook Pro Microphone (Built-in)" },
      { kind: "audioinput", deviceId: "new-airpods-id", label: "AirPods Pro" },
    ];

    for (const start of ["startRecording", "startStreamingRecording"]) {
      const opened = [];
      updatedSelections.length = 0;
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        opened.push(constraints);
        const id = deviceId(constraints);
        if (id === "old-airpods-id") {
          throw Object.assign(new Error("gone"), {
            name: "OverconstrainedError",
            constraint: "deviceId",
          });
        }
        // Stop right after proving the remapped deviceId was opened.
        throw Object.assign(new Error("stop-after-remap"), { name: "NotAllowedError" });
      };

      const manager = new AudioManager();
      manager.cachedMicDeviceId = "old-airpods-id";

      await manager[start]();

      assert.deepEqual(opened.map(deviceId), ["old-airpods-id", "new-airpods-id"], start);
      assert.deepEqual(updatedSelections, [["new-airpods-id", "AirPods Pro"]], start);
    }
  }
);

test(
  "OverconstrainedError falls back to system default if the re-resolved device also fails",
  TIMEOUT,
  async (t) => {
    const { window, AudioManager } = await loadAudioManager(t, {
      cachePrefix: "openwhispr-mic-stale-fallback-test-",
      settingsKey: "__micStaleFallbackSettings",
      settings: {
        microphoneSelectionMode: "specific",
        selectedMicDeviceId: "old-usb-id",
        selectedMicDeviceLabel: "Shure MV7",
        setSelectedMicDevice: () => {},
      },
    });
    window.electronAPI = { getSystemDefaultMicrophone: async () => null };
    installMicCaptureGlobals(t);
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: "audioinput", deviceId: "default", label: "Default - MacBook Pro Microphone" },
      { kind: "audioinput", deviceId: "new-usb-id", label: "Shure MV7" },
    ];

    for (const start of ["startRecording", "startStreamingRecording"]) {
      const opened = [];
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        opened.push(constraints);
        throw Object.assign(new Error("gone"), {
          name: "OverconstrainedError",
          constraint: "deviceId",
        });
      };

      const manager = new AudioManager();
      manager.cachedMicDeviceId = "old-usb-id";

      await manager[start]();

      assert.deepEqual(opened.map(deviceId), ["old-usb-id", "new-usb-id", "default"], start);
    }
  }
);

test(
  "rejectedMicDeviceId expires after cooldown so a transient wake failure does not hijack the session",
  TIMEOUT,
  async (t) => {
    const { window, AudioManager, vite } = await loadAudioManager(t, {
      cachePrefix: "openwhispr-mic-reject-cooldown-test-",
      settingsKey: "__micRejectCooldownSettings",
      settings: {
        microphoneSelectionMode: "specific",
        selectedMicDeviceId: "usb-mic-id",
        selectedMicDeviceLabel: "Shure MV7",
      },
    });
    const { REJECTED_MIC_COOLDOWN_MS } = await vite.ssrLoadModule("/helpers/audioManager.js");
    window.electronAPI = { getSystemDefaultMicrophone: async () => null };
    installMicCaptureGlobals(t);
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: "audioinput", deviceId: "default", label: "Default - MacBook Pro Microphone" },
      { kind: "audioinput", deviceId: "usb-mic-id", label: "Shure MV7" },
    ];

    const realNow = Date.now;
    let fakeNow = 100_000;
    Date.now = () => fakeNow;
    t.after(() => {
      Date.now = realNow;
    });

    const manager = new AudioManager();
    manager._rejectMicDevice("usb-mic-id");
    assert.equal(manager.rejectedMicDeviceId, "usb-mic-id");

    // During cooldown, falls back to browser default (unpinned).
    const duringCooldown = await manager.getAudioConstraints();
    assert.equal(deviceId(duringCooldown), undefined);

    // Just before cooldown expiry, still bypassed.
    fakeNow += REJECTED_MIC_COOLDOWN_MS - 1;
    assert.equal(deviceId(await manager.getAudioConstraints()), undefined);

    // Once cooldown expires, clears rejection and selects the user's mic again.
    fakeNow += 1;
    assert.equal(deviceId(await manager.getAudioConstraints()), "usb-mic-id");
    assert.equal(manager.rejectedMicDeviceId, null);
  }
);

test(
  "system mode expires cached physical deviceId so switching macOS default input without devicechange is picked up",
  TIMEOUT,
  async (t) => {
    const { window, AudioManager, vite } = await loadAudioManager(t, {
      cachePrefix: "openwhispr-mic-system-refresh-test-",
      settingsKey: "__micSystemRefreshSettings",
      settings: { microphoneSelectionMode: "system" },
    });
    const { SYSTEM_MIC_CACHE_TTL_MS } = await vite.ssrLoadModule("/helpers/audioManager.js");
    const realNow = Date.now;
    let fakeNow = 10_000;
    Date.now = () => fakeNow;
    t.after(() => {
      Date.now = realNow;
    });

    let nativeDefaultName = "MacBook Pro Microphone";
    const resolve = createSystemDefaultMicrophoneResolver({
      platform: "darwin",
      now: () => fakeNow,
      resolveBinary: () => "/fake/macos-mic-listener",
      run: async () => JSON.stringify({ name: nativeDefaultName, id: nativeDefaultName }),
    });
    window.electronAPI = { getSystemDefaultMicrophone: resolve };
    installMicCaptureGlobals(t);
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: "audioinput", deviceId: "default", label: `Default - ${nativeDefaultName}` },
      { kind: "audioinput", deviceId: "macbook-id", label: "MacBook Pro Microphone (Built-in)" },
      { kind: "audioinput", deviceId: "shure-id", label: "Shure MV7" },
    ];

    const manager = new AudioManager();
    await manager.cacheMicrophoneDeviceId();
    assert.equal(deviceId(await manager.getAudioConstraints()), "macbook-id");

    // User switches macOS default input in System Settings without unplugging anything.
    nativeDefaultName = "Shure MV7";
    fakeNow += SYSTEM_MIC_CACHE_TTL_MS;

    // First press after TTL uses Chromium "default" immediately while refreshing CoreAudio in background.
    assert.equal(deviceId(await manager.getAudioConstraints()), "default");
    await new Promise((done) => setImmediate(done));

    // Next press pins the newly resolved physical deviceId.
    assert.equal(deviceId(await manager.getAudioConstraints()), "shure-id");
  }
);
