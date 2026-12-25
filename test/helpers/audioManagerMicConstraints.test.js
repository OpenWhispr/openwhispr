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
  window.electronAPI = { getPlatform: () => "win32", getSystemDefaultMicrophone: resolve };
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

const SPECIFIC_USB = {
  microphoneSelectionMode: "specific",
  selectedMicDeviceId: "usb-id",
  selectedMicDeviceLabel: "Shure MV7",
  setSelectedMicDevice: () => {},
};

test("recovery's fallback isn't kept as the selected mic", TIMEOUT, async (t) => {
  const { AudioManager } = await setup(t, () => Promise.resolve(NATIVE_ANSWER));
  globalThis.__micConstraintsSettings = SPECIFIC_USB;
  navigator.mediaDevices.enumerateDevices = async () => [
    ...DEVICES,
    { kind: "audioinput", deviceId: "usb-id", label: "Shure MV7" },
  ];
  const opened = [];
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    opened.push(deviceId(constraints));
    if (opened.length === 1) throw new Error("the selected mic dropped out");
    return {};
  };
  const manager = new AudioManager();

  await manager.micRecovery.acquire("ended");
  assert.deepEqual(opened, ["usb-id", "desk-id"]);
  assert.equal(deviceId(await manager.getAudioConstraints()), "usb-id");
});
const MAC_DEVICES = [
  { kind: "audioinput", deviceId: "default", label: "Default - MacBook Pro Microphone" },
  { kind: "audioinput", deviceId: "macbook-id", label: "MacBook Pro Microphone (Built-in)" },
  { kind: "audioinput", deviceId: "usb-id", label: "Shure MV7" },
];

// A macOS renderer whose inputs answer by the device behind the requested ID:
// "default" and an unpinned request open the first entry's mic. `dead` devices end at once.
async function setupMac(
  t,
  { settings, devices = MAC_DEVICES, dead = new Set(), onOpened = () => {} }
) {
  const { window, AudioManager, vite } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-mic-mac-test-",
    settingsKey: "__micMacSettings",
    settings,
  });
  let lookups = 0;
  window.electronAPI = {
    getPlatform: () => "darwin",
    getSystemDefaultMicrophone: async () => {
      lookups += 1;
      return { name: "MacBook Pro Microphone" };
    },
  };
  installMicCaptureGlobals(t);
  const realNow = Date.now;
  const realMediaStream = globalThis.MediaStream;
  let now = 100_000;
  Date.now = () => now;
  class FakeMediaStream {
    constructor(tracks) {
      this.tracks = tracks;
    }
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks;
    }
  }
  globalThis.MediaStream = FakeMediaStream;
  t.after(() => {
    Date.now = realNow;
    globalThis.MediaStream = realMediaStream;
  });

  const opened = [];
  // The physical input behind "Default - <label>", whatever suffix its own label has.
  const defaultMic = () => {
    const label = devices[0].label.replace("Default - ", "");
    return devices.slice(1).find((device) => device.label.startsWith(label)).deviceId;
  };
  const makeTrack = (device) => ({
    device,
    readyState: dead.has(device) ? "ended" : "live",
    muted: false,
    stop() {
      this.readyState = "ended";
    },
    clone: () => makeTrack(device),
  });
  navigator.mediaDevices.enumerateDevices = async () => devices;
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const id = deviceId(constraints);
    opened.push(id);
    if (id && !devices.some((device) => device.deviceId === id)) {
      throw Object.assign(new Error("gone"), {
        name: "OverconstrainedError",
        constraint: "deviceId",
      });
    }
    const stream = new FakeMediaStream([makeTrack(!id || id === "default" ? defaultMic() : id)]);
    await onOpened(id);
    return stream;
  };

  const manager = new AudioManager();
  Object.assign(manager.micStreamHold, { setTimer: () => 0, clearTimer: () => {} });
  const press = async () => {
    opened.length = 0;
    const stream = await manager._acquireCaptureStream(await manager.getAudioConstraints());
    const [track] = stream.getAudioTracks();
    track.stop();
    manager._markCaptureStreamReleased();
    return { device: track.device, opened: [...opened] };
  };
  const { REJECTED_MIC_COOLDOWN_MS } = await vite.ssrLoadModule("/helpers/audioManager.js");
  return {
    manager,
    press,
    dead,
    opened,
    lookups: () => lookups,
    advance: (ms) => {
      now += ms;
    },
    COOLDOWN: REJECTED_MIC_COOLDOWN_MS,
  };
}

test(
  "a silent mic is tried again after a cooldown that grows while it stays dead",
  TIMEOUT,
  async (t) => {
    const { manager, press, dead, advance, COOLDOWN } = await setupMac(t, {
      settings: SPECIFIC_USB,
      dead: new Set(["usb-id"]),
    });
    const bypassed = { device: "macbook-id", opened: [undefined] };

    assert.deepEqual((await press()).opened, ["usb-id", "usb-id", "default"]);
    advance(COOLDOWN - 1);
    assert.deepEqual(await press(), bypassed);

    advance(1);
    assert.deepEqual((await press()).opened, ["usb-id", "usb-id", "default"]);
    advance(COOLDOWN);
    assert.deepEqual(await press(), bypassed, "a second rejection waits longer");

    advance(COOLDOWN * 4);
    dead.clear();
    assert.deepEqual(await press(), { device: "usb-id", opened: ["usb-id"] });
    assert.equal(manager.rejectedMicDeviceId, null, "a healthy open starts the count over");
  }
);

test("a device change ends the cooldown and its growth", TIMEOUT, async (t) => {
  const { manager, press, advance, COOLDOWN } = await setupMac(t, {
    settings: SPECIFIC_USB,
    dead: new Set(["usb-id"]),
  });
  await press();
  advance(COOLDOWN);
  await press();

  manager._onDeviceChange();
  assert.equal((await press()).opened[0], "usb-id");
  advance(COOLDOWN);
  assert.equal((await press()).opened[0], "usb-id", "back to the first cooldown");
});

test(
  "the held fallback gives way to the selected mic once its cooldown ends",
  TIMEOUT,
  async (t) => {
    const { press, dead, advance, COOLDOWN } = await setupMac(t, {
      settings: { ...SPECIFIC_USB, micWarmHoldSeconds: 900 },
      dead: new Set(["usb-id"]),
    });

    assert.equal((await press()).device, "macbook-id");
    dead.clear();
    assert.deepEqual(
      await press(),
      { device: "macbook-id", opened: [] },
      "held during the cooldown"
    );

    advance(COOLDOWN);
    assert.deepEqual(await press(), { device: "usb-id", opened: ["usb-id"] });
  }
);

test(
  "macOS system mode opens Chromium's default without a lookup, so a held mic is reused",
  TIMEOUT,
  async (t) => {
    const { manager, press, advance, lookups } = await setupMac(t, {
      settings: { microphoneSelectionMode: "system", micWarmHoldSeconds: 60 },
    });
    await manager.cacheMicrophoneDeviceId();

    assert.deepEqual((await press()).opened, ["default"]);
    for (const gap of [3_000, 17_000, 3_000, 30_000]) {
      advance(gap);
      assert.deepEqual((await press()).opened, [], `reused after ${gap} ms`);
    }
    assert.equal(lookups(), 0);

    manager._onDeviceChange();
    assert.deepEqual((await press()).opened, ["default"], "a switched default is opened afresh");
  }
);

test("a saved mic that is gone never records a silent default", TIMEOUT, async (t) => {
  for (const start of ["startRecording", "startStreamingRecording"]) {
    await t.test(start, async (t) => {
      const { manager, opened } = await setupMac(t, {
        settings: SPECIFIC_USB,
        devices: MAC_DEVICES.slice(0, 2),
        dead: new Set(["macbook-id"]),
      });
      manager.cachedMicDeviceId = "usb-id";
      const errors = [];
      manager.onError = (error) => errors.push(error.code);

      assert.equal(await manager[start](), false);
      assert.deepEqual(opened.slice(0, 2), ["usb-id", "default"]);
      assert.deepEqual(errors, ["MIC_MUTED"]);
    });
  }
});

test("a muted default is still refused once the cooldown is over", TIMEOUT, async (t) => {
  const { press, advance, COOLDOWN } = await setupMac(t, {
    settings: SPECIFIC_USB,
    devices: MAC_DEVICES.slice(0, 2),
    dead: new Set(["macbook-id"]),
  });

  for (const gap of [0, 5_000, COOLDOWN, COOLDOWN]) {
    advance(gap);
    await assert.rejects(press(), { name: "MicUnusableError" }, `after ${gap} ms`);
  }
});

test(
  "a default that switches while the mic opens isn't held as the new one",
  TIMEOUT,
  async (t) => {
    const devices = [...MAC_DEVICES];
    let switchDefault = () => {
      devices[0] = { ...devices[0], label: "Default - Shure MV7" };
      manager._onDeviceChange();
    };
    const { manager, press } = await setupMac(t, {
      settings: { microphoneSelectionMode: "system", micWarmHoldSeconds: 60 },
      devices,
      onOpened: () => {
        switchDefault();
        switchDefault = () => {};
      },
    });

    assert.equal((await press()).device, "macbook-id");
    assert.deepEqual(await press(), { device: "usb-id", opened: ["default"] });
    assert.deepEqual(await press(), { device: "usb-id", opened: [] });
  }
);

test(
  "a device change during the fallback doesn't hold it as the selected mic",
  TIMEOUT,
  async (t) => {
    const { manager, press, dead } = await setupMac(t, {
      settings: { ...SPECIFIC_USB, micWarmHoldSeconds: 60 },
      dead: new Set(["usb-id"]),
      onOpened: (id) => {
        if (id === "default") manager._onDeviceChange();
      },
    });

    assert.equal((await press()).device, "macbook-id");
    dead.clear();
    assert.equal((await press()).device, "usb-id");
  }
);
