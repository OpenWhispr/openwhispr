const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

const load = (t) =>
  loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-level-context-",
    settingsKey: "__audioLevelContextSettings",
  });

test("getOrCreateAudioContext recycles a persistent context whose resume hangs", async (t) => {
  const { createManager } = await load(t);
  let closed = 0;
  const wedged = {
    state: "suspended",
    resume: () => new Promise(() => {}),
    close: async () => {
      closed += 1;
    },
  };
  let createdCount = 0;
  const OriginalAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class FreshAudioContext {
    constructor(opts) {
      createdCount += 1;
      this.sampleRate = opts?.sampleRate ?? 16000;
      this.state = "running";
    }
    async resume() {}
    async close() {}
  };
  t.after(() => {
    globalThis.AudioContext = OriginalAudioContext;
  });

  const manager = createManager({
    persistentAudioContext: wedged,
    workletModuleLoaded: true,
  });

  const ctx = await manager.getOrCreateAudioContext();
  assert.notEqual(ctx, wedged);
  assert.equal(ctx.state, "running");
  assert.equal(closed, 1);
  assert.equal(createdCount, 1);
  assert.equal(manager.workletModuleLoaded, false);
});

test("getOrCreateAudioContext recycles an interrupted persistent context", async (t) => {
  const { createManager } = await load(t);
  let closed = 0;
  const interrupted = {
    state: "interrupted",
    resume: async () => {},
    close: async () => {
      closed += 1;
    },
  };
  const OriginalAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class FreshAudioContext {
    constructor() {
      this.state = "running";
    }
    async resume() {}
    async close() {}
  };
  t.after(() => {
    globalThis.AudioContext = OriginalAudioContext;
  });

  const manager = createManager({
    persistentAudioContext: interrupted,
    workletModuleLoaded: true,
  });

  const ctx = await manager.getOrCreateAudioContext();
  assert.notEqual(ctx, interrupted);
  assert.equal(ctx.state, "running");
  assert.equal(closed, 1);
  assert.equal(manager.workletModuleLoaded, false);
});

test("getRecordingAudioLevel reads float tail window with sub-byte precision for quiet headsets", async (t) => {
  const { createManager } = await load(t);
  const fftSize = 2048;
  const samples = new Float32Array(fftSize);
  // Put a loud burst in the stale opening half and quiet AirPods-level speech
  // (0.006, below 8-bit 1/128 quantization) in the latest ~35ms tail.
  samples.fill(0.5, 0, 1024);
  samples.fill(0.006, 1488);

  const manager = createManager({
    streamingAudioContext: { state: "running", sampleRate: 16000 },
    streamingAnalyser: {
      fftSize,
      getFloatTimeDomainData(target) {
        target.set(samples);
      },
    },
  });

  const rms = manager.getRecordingAudioLevel();
  assert.ok(rms !== null);
  assert.ok(Math.abs(rms - 0.006) < 0.0005, `expected ~0.006 from tail window, got ${rms}`);
});

test("getRecordingAudioLevel nudges interrupted contexts awake and returns null", async (t) => {
  const { createManager } = await load(t);
  let resumed = 0;
  const manager = createManager({
    streamingAudioContext: {
      state: "interrupted",
      resume: async () => {
        resumed += 1;
      },
    },
    streamingAnalyser: { fftSize: 2048 },
  });

  assert.equal(manager.getRecordingAudioLevel(), null);
  assert.equal(resumed, 1);
});

test("devicechange recycles idle persistentAudioContext without cancelling an in-flight mic open", async (t) => {
  const { AudioManager } = await load(t);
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

  const manager = new AudioManager();

  try {
    let closed = 0;
    let cancelled = 0;
    manager.persistentAudioContext = {
      state: "suspended",
      close: async () => {
        closed += 1;
      },
    };
    manager.workletModuleLoaded = true;
    manager.cancelPreparedMicCapture = () => {
      cancelled += 1;
    };
    // Simulate AirPods A2DP -> HFP firing devicechange mid-acquire.
    manager.preparedMicCapture.pending = Promise.resolve(null);
    listeners.get("devicechange")?.();
    assert.equal(cancelled, 0, "in-flight prepare must not be aborted by Bluetooth profile switch");
    assert.equal(closed, 1, "idle persistent AudioContext should be recycled");
    assert.equal(manager.persistentAudioContext, null);
    assert.equal(manager.workletModuleLoaded, false);

    // Once idle, devicechange still cancels a stale cached prepared capture.
    manager.preparedMicCapture.pending = null;
    listeners.get("devicechange")?.();
    assert.equal(cancelled, 1);
  } finally {
    manager.cleanup();
  }
});

// The persistent streaming context lives in the always-open dictation window.
// On a real output its pull nodes kept the device's stream started after a
// dictation, which held Windows' audio power request and blocked sleep (#2270).
function createSuspendableContext({ suspend = "immediate" } = {}) {
  const ctx = {
    state: "running",
    suspendCalls: 0,
    resumeCalls: 0,
    closeCalls: 0,
    finishSuspend: null,
  };
  ctx.suspend = () => {
    ctx.suspendCalls += 1;
    if (suspend === "never") return new Promise(() => {});
    if (suspend === "deferred") {
      return new Promise((resolve) => {
        ctx.finishSuspend = () => {
          ctx.state = "suspended";
          resolve();
        };
      });
    }
    ctx.state = "suspended";
    return Promise.resolve();
  };
  ctx.resume = async () => {
    ctx.resumeCalls += 1;
    ctx.state = "running";
  };
  ctx.close = async () => {
    ctx.closeCalls += 1;
    ctx.state = "closed";
  };
  return ctx;
}

// Lets a scheduled idle suspend (idleSuspendDelayMs: 0) fire, then waits for it.
const idleSuspendSettled = (manager) =>
  new Promise((resolve) => setTimeout(resolve, 0)).then(() => manager._idleSuspend?.settled);

function installFreshAudioContext(t) {
  const created = [];
  const OriginalAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class FreshAudioContext {
    constructor(options) {
      this.options = options;
      this.state = "running";
      created.push(this);
    }
    async resume() {}
    async close() {}
  };
  t.after(() => {
    globalThis.AudioContext = OriginalAudioContext;
  });
  return created;
}

test("getOrCreateAudioContext opens the streaming context on the silent sink", async (t) => {
  const { createManager } = await load(t);
  const created = installFreshAudioContext(t);
  const manager = createManager({ persistentAudioContext: null });

  await manager.getOrCreateAudioContext();

  assert.equal(created.length, 1);
  assert.deepEqual(created[0].options, {
    sampleRate: 16000,
    latencyHint: "playback",
    sinkId: { type: "none" },
  });
});

test("tearing down a streaming session's audio suspends the idle persistent context", async (t) => {
  const { createManager } = await load(t);
  const ctx = createSuspendableContext();
  const manager = createManager({
    persistentAudioContext: ctx,
    streamingAudioContext: ctx,
    workletModuleLoaded: true,
    streamingStartInProgress: false,
    idleSuspendDelayMs: 0,
  });

  manager.cleanupStreamingAudio();
  await idleSuspendSettled(manager);

  assert.equal(ctx.suspendCalls, 1);
  assert.equal(ctx.state, "suspended");
  assert.equal(manager.persistentAudioContext, ctx, "kept for the next dictation");
  assert.equal(manager.workletModuleLoaded, true, "the worklet module survives a suspend");
  assert.equal(ctx.closeCalls, 0);
});

test("the idle suspend waits out its delay, and using the context again calls it off", async (t) => {
  const { createManager } = await load(t);
  const ctx = createSuspendableContext();
  const manager = createManager({ persistentAudioContext: ctx, idleSuspendDelayMs: 20 });

  manager._scheduleIdlePersistentAudioContextSuspend();
  assert.equal(ctx.suspendCalls, 0, "a stop's last worklet frames may still be on their way");
  // The next dictation reaches for the context before the delay runs out.
  assert.equal(await manager.getOrCreateAudioContext(), ctx);
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(ctx.suspendCalls, 0);
  assert.equal(ctx.state, "running");
  assert.equal(manager._idleSuspendTimer, null);
});

test("the persistent context is suspended again after every dictation", async (t) => {
  const { createManager } = await load(t);
  const ctx = createSuspendableContext();
  const manager = createManager({ persistentAudioContext: ctx, idleSuspendDelayMs: 0 });

  for (let dictation = 1; dictation <= 2; dictation += 1) {
    assert.equal(await manager.getOrCreateAudioContext(), ctx);
    assert.equal(ctx.state, "running");
    manager.streamingAudioContext = ctx;
    manager.cleanupStreamingAudio();
    await idleSuspendSettled(manager);

    assert.equal(ctx.suspendCalls, dictation);
    assert.equal(ctx.state, "suspended");
    assert.equal(manager._idleSuspend, null);
  }
  assert.equal(ctx.closeCalls, 0);
});

test("a start that ends without a session suspends the context once it settles", async (t) => {
  const { createManager } = await load(t);
  const ctx = createSuspendableContext();
  const manager = createManager({
    persistentAudioContext: ctx,
    streamingStartInProgress: true,
    _streamingStartSettlementWaiters: [],
    idleSuspendDelayMs: 0,
  });

  // A suspend armed by the previous dictation fires while the start runs.
  manager._scheduleIdlePersistentAudioContextSuspend();
  await idleSuspendSettled(manager);
  assert.equal(ctx.suspendCalls, 0);

  manager._settleStreamingStart();
  await idleSuspendSettled(manager);

  assert.equal(ctx.suspendCalls, 1);
  assert.equal(ctx.state, "suspended");
});

test("the persistent context is not suspended while a start or a session still uses it", async (t) => {
  const { createManager } = await load(t);
  const ctx = createSuspendableContext();

  const starting = createManager({ persistentAudioContext: ctx, streamingStartInProgress: true });
  starting._suspendIdlePersistentAudioContext();
  const recording = createManager({ persistentAudioContext: ctx, streamingAudioContext: ctx });
  recording._suspendIdlePersistentAudioContext();

  assert.equal(ctx.suspendCalls, 0);
  assert.equal(ctx.state, "running");
});

test("a start racing an idle suspend waits for it, then resumes the same context", async (t) => {
  const { createManager } = await load(t);
  const created = installFreshAudioContext(t);
  const ctx = createSuspendableContext({ suspend: "deferred" });
  const manager = createManager({ persistentAudioContext: ctx, workletModuleLoaded: true });

  manager._suspendIdlePersistentAudioContext();
  // Only a safeguard: Chromium suspends inside suspend() itself today. This fake
  // reads "running" until its suspend lands, as Chromium's experimental
  // AudioContextAsyncStateTransitions does, and must not be handed over before that.
  const acquiring = manager.getOrCreateAudioContext();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.resumeCalls, 0, "must wait for the pending suspend");
  ctx.finishSuspend();

  assert.equal(await acquiring, ctx);
  assert.equal(ctx.state, "running");
  assert.equal(ctx.resumeCalls, 1);
  assert.equal(ctx.closeCalls, 0);
  assert.equal(created.length, 0);
  assert.equal(manager.workletModuleLoaded, true);
  assert.equal(manager._idleSuspend, null, "a later dictation can suspend it again");
});

test("a persistent context whose suspend never lands is recycled", async (t) => {
  const { createManager } = await load(t);
  const created = installFreshAudioContext(t);
  const ctx = createSuspendableContext({ suspend: "never" });
  const manager = createManager({
    persistentAudioContext: ctx,
    workletModuleLoaded: true,
    idleSuspendTimeoutMs: 5,
  });

  manager._suspendIdlePersistentAudioContext();
  const fresh = await manager.getOrCreateAudioContext();

  assert.equal(ctx.closeCalls, 1);
  assert.notEqual(fresh, ctx);
  assert.equal(created.length, 1);
  assert.equal(manager.persistentAudioContext, fresh);
  assert.equal(manager.workletModuleLoaded, false);
});

test("an idle persistent context without suspend() is left running", async (t) => {
  const { createManager } = await load(t);
  const ctx = { state: "running", close: async () => {} };
  const manager = createManager({ persistentAudioContext: ctx });

  manager._suspendIdlePersistentAudioContext();
  await manager._idleSuspend?.settled;

  assert.equal(manager.persistentAudioContext, ctx);
  assert.equal(ctx.state, "running");
});
