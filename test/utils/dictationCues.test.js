const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

function createFakeAudioContextClass({
  initialState = "running",
  resumeBehavior = "succeed",
} = {}) {
  const instances = [];

  class FakeAudioContext {
    constructor() {
      this.state = initialState;
      this.currentTime = 1;
      this.destination = {};
      this.closed = false;
      this.startedAt = [];
      this.resumeCalls = 0;
      instances.push(this);
    }

    async resume() {
      this.resumeCalls += 1;
      if (resumeBehavior === "hang") {
        return new Promise(() => {});
      }
      if (resumeBehavior === "stay-interrupted") {
        return;
      }
      this.state = "running";
    }

    async close() {
      this.closed = true;
      this.state = "closed";
    }

    createOscillator() {
      const ctx = this;
      return {
        type: "sine",
        frequency: { setValueAtTime() {} },
        connect() {},
        start(when) {
          ctx.startedAt.push(when);
        },
        stop() {},
      };
    }

    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
  }

  return { FakeAudioContext, instances };
}

async function setupCueModule(t, { audioCuesEnabled = true } = {}) {
  installBrowserGlobals(t);
  const listeners = new Map();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: {
      mediaDevices: {
        addEventListener: (event, cb) => listeners.set(event, cb),
        removeEventListener: (event) => listeners.delete(event),
      },
    },
    configurable: true,
  });
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  });

  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-dictation-cues-" });
  const settingsStore = await vite.ssrLoadModule("/stores/settingsStore.ts");
  settingsStore.useSettingsStore.setState({ audioCuesEnabled });
  const cues = await vite.ssrLoadModule("/utils/dictationCues.js");
  return { cues, listeners };
}

test("playStartCue gives a freshly opened context Bluetooth lead-in and uses minimal delay once warm", async (t) => {
  const { cues } = await setupCueModule(t);
  const { FakeAudioContext, instances } = createFakeAudioContextClass({ initialState: "running" });
  globalThis.window.AudioContext = FakeAudioContext;

  await cues.playStartCue();
  assert.equal(instances.length, 1);
  assert.equal(instances[0].startedAt.length, 2);
  assert.ok(
    instances[0].startedAt[0] >= 1.055,
    `fresh context should include Bluetooth lead-in, got ${instances[0].startedAt[0]}`
  );

  await cues.playStopCue();
  assert.equal(instances.length, 1, "warm context should be reused");
  assert.equal(instances[0].startedAt.length, 4);
  assert.ok(
    instances[0].startedAt[2] < 1.02,
    `warm context should play immediately, got ${instances[0].startedAt[2]}`
  );
});

test("devicechange recycles the cue context so AirPods route switches play on a fresh context", async (t) => {
  const { cues, listeners } = await setupCueModule(t);
  const { FakeAudioContext, instances } = createFakeAudioContextClass({ initialState: "running" });
  globalThis.window.AudioContext = FakeAudioContext;

  await cues.playStartCue();
  assert.equal(instances.length, 1);

  listeners.get("devicechange")?.();
  assert.equal(instances[0].closed, true);

  await cues.playStartCue();
  assert.equal(instances.length, 2);
  assert.equal(instances[1].startedAt.length, 2);
});

test("playStartCue recycles an interrupted context that fails to resume", async (t) => {
  const { cues } = await setupCueModule(t);
  let call = 0;
  const instances = [];

  class FlakyAudioContext {
    constructor() {
      call += 1;
      this.state = "running";
      this.currentTime = 2;
      this.destination = {};
      this.closed = false;
      this.startedAt = [];
      instances.push(this);
    }

    async resume() {
      if (this.state === "interrupted") return;
      this.state = "running";
    }

    async close() {
      this.closed = true;
      this.state = "closed";
    }

    createOscillator() {
      const ctx = this;
      return {
        type: "sine",
        frequency: { setValueAtTime() {} },
        connect() {},
        start(when) {
          ctx.startedAt.push(when);
        },
        stop() {},
      };
    }

    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
  }

  globalThis.window.AudioContext = FlakyAudioContext;

  await cues.playStartCue();
  assert.equal(call, 1);

  // Simulate macOS AirPods route switch wedging the cached context in interrupted state.
  instances[0].state = "interrupted";

  await cues.playStartCue();
  assert.equal(instances[0].closed, true);
  assert.equal(call, 2);
  assert.equal(instances[1].startedAt.length, 2);
});
