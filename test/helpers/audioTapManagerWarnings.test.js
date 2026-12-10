const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const createMeetingSystemAudioWatchdog = require("../../src/helpers/meetingSystemAudioWatchdog");

// The tap helper reports a stranded device as a stderr warning rather than by
// exiting, so the forwarding path is the only thing that can tell the main
// process capture has stopped (#1990). Warnings must never settle or fail the
// start handshake either, which is what the mid-handshake test pins.

const managerModulePath = require.resolve("../../src/helpers/audioTapManager");
const originalLoad = Module._load;

let lastChild = null;

function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit("exit", 0, null));
  };
  return child;
}

function loadManagerClass() {
  delete require.cache[managerModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "child_process") {
      return {
        spawn: () => {
          lastChild = createFakeChild();
          return lastChild;
        },
      };
    }
    if (request === "./debugLogger") {
      return { info() {}, debug() {}, error() {}, warn() {} };
    }
    return originalLoad(request, parent, isMain);
  };
  try {
    return require(managerModulePath);
  } finally {
    Module._load = originalLoad;
  }
}

const AudioTapManager = loadManagerClass();

// Same instance-seam style as windowsLoopbackAudioManager.test.js: the binary
// lookup and the macOS version gate are not what is under test here.
function createManager(options) {
  const manager = new AudioTapManager(options);
  manager.isSupported = () => true;
  manager._prepareBinary = () => "/fake/macos-audio-tap";
  manager._persistPermissionStatus = (status) => {
    if (status === "granted" || status === "denied") {
      manager.permissionStatus = status;
    }
  };
  return manager;
}

const emitLine = (child, message) => child.stderr.emit("data", `${JSON.stringify(message)}\n`);

test("native PCM arriving before its clock retains the source sample time across split reads", async () => {
  for (const legacy of [false, true]) {
    const manager = createManager();
    const received = [];
    const started = manager.start({ onChunk: (pcm, clock) => received.push([pcm.length, clock]) });
    const child = lastChild;
    child.stdout.emit("data", Buffer.alloc(4800));
    emitLine(child, { type: "start", captureClock: !legacy });
    await started;
    child.stdout.emit("data", Buffer.alloc(4800));
    if (!legacy) {
      assert.deepEqual(received, []);
      emitLine(child, { type: "capture-clock", hostMs: 2000, epochMs: 1002000 });
    }
    child.stdout.emit("data", Buffer.alloc(4800));
    assert.deepEqual(
      received.map(([length]) => length),
      [4800, 4800, 4800]
    );
    if (legacy) assert.ok(received.every(([, clock]) => clock == null));
    else
      assert.deepEqual(
        received.map(([, clock]) => clock.hostMs),
        [2000, 2100, 2200]
      );
    await manager.stop();
  }
});

test("split stdout reads keep each PCM16 sample intact at its capture time", async () => {
  const manager = createManager();
  const received = [];
  const started = manager.start({
    onChunk: (pcm, clock) => received.push([Array.from(pcm), clock.hostMs]),
  });
  emitLine(lastChild, { type: "capture-clock", hostMs: 100, epochMs: 1000 });
  emitLine(lastChild, { type: "start", captureClock: true });
  await started;
  lastChild.stdout.emit("data", Buffer.from([1]));
  lastChild.stdout.emit("data", Buffer.from([2, 3, 4, 5]));
  lastChild.stdout.emit("data", Buffer.from([6]));
  assert.deepEqual(received, [
    [[1, 2, 3, 4], 100],
    [[5, 6], 100 + 4 / 48],
  ]);
  await manager.stop();
});

test("a device_invalidated warning reaches onWarning and not onError", async () => {
  const manager = createManager();
  const warnings = [];
  const errors = [];

  const started = manager.start({
    onChunk: () => {},
    onError: (error) => errors.push(error),
    onWarning: (warning) => warnings.push(warning),
  });
  emitLine(lastChild, { type: "start" });
  await started;

  emitLine(lastChild, {
    type: "warning",
    code: "device_invalidated",
    reason: "default_output_changed",
    message: "System audio device changed",
  });

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "device_invalidated");
  assert.equal(warnings[0].reason, "default_output_changed");
  assert.deepEqual(errors, []);
});

test("a warning during the start handshake neither resolves nor rejects it", async () => {
  const manager = createManager();
  const warnings = [];
  let settled = false;

  const started = manager.start({ onWarning: (warning) => warnings.push(warning) }).then(() => {
    settled = true;
  });

  const child = lastChild;
  emitLine(child, { type: "warning", code: "listener_unavailable", message: "no listener" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(warnings.length, 1);
  assert.equal(settled, false, "a warning must not be mistaken for the start acknowledgement");

  emitLine(child, { type: "start" });
  await started;
  assert.equal(settled, true);
});

test("restarting an already-running manager re-points the warning handler", async () => {
  const manager = createManager();
  const first = [];
  const second = [];

  const started = manager.start({ onWarning: (warning) => first.push(warning) });
  const child = lastChild;
  emitLine(child, { type: "start" });
  await started;

  // startManagedMeetingSystemAudio calls start() again on the live manager, and
  // the new session's callbacks have to take over from the previous ones.
  await manager.start({ onWarning: (warning) => second.push(warning) });
  emitLine(child, { type: "warning", code: "device_invalidated", message: "changed" });

  assert.deepEqual(first, []);
  assert.equal(second.length, 1);
});

test("stop drops the warning handler along with the rest of the callbacks", async () => {
  const manager = createManager();
  const warnings = [];

  const started = manager.start({ onWarning: (warning) => warnings.push(warning) });
  const child = lastChild;
  emitLine(child, { type: "start" });
  await started;

  await manager.stop();
  assert.equal(manager.onWarning, null);

  emitLine(child, { type: "warning", code: "device_invalidated", message: "changed" });
  assert.deepEqual(warnings, [], "a warning from the dead helper must not reach the new session");
});

test("a device warning beside the replacement start acknowledgement triggers another recovery", async (t) => {
  const manager = createManager();
  const interruptions = [];
  const watchdog = createMeetingSystemAudioWatchdog({
    onInterrupted: (payload) => interruptions.push(payload),
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const startCapture = () =>
    manager.start({
      onWarning: (warning) => {
        if (warning.code === "device_invalidated") watchdog.reportDeviceInvalidated();
      },
    });
  watchdog.attachCapture({ stop: () => manager.stop(), start: startCapture });
  t.after(async () => {
    watchdog.stop();
    await manager.stop();
  });

  const started = startCapture();
  emitLine(lastChild, { type: "start" });
  await started;
  watchdog.start({ systemAudioStrategy: "native", watchesDelivery: true });
  emitLine(lastChild, { type: "warning", code: "device_invalidated" });
  await flush();
  await flush();
  const replacement = lastChild;

  // A busy main process can read both native messages in the same pipe chunk.
  replacement.stderr.emit(
    "data",
    '{"type":"start"}\n{"type":"warning","code":"device_invalidated"}\n'
  );
  await flush();
  await flush();

  assert.notEqual(lastChild, replacement, "the invalidated replacement must be replaced too");
  emitLine(lastChild, { type: "start" });
  await flush();
  assert.equal(interruptions.length, 2);
  assert.ok(
    interruptions.every((entry) => entry.reason === "device_invalidated" && entry.recovering)
  );
});

test("start waits for the interactive TCC grant window when permission is not yet granted", async () => {
  const manager = createManager({ startTimeoutMs: 20, requestTimeoutMs: 250 });
  manager.permissionStatus = "unknown";
  const received = [];

  const started = manager.start({ onChunk: (pcm) => received.push(pcm.length) });
  const child = lastChild;

  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(child.killed, false, "interactive TCC prompt must not time out at startTimeoutMs");

  emitLine(child, { type: "capture-clock", hostMs: 500, epochMs: 1500 });
  emitLine(child, { type: "start", captureClock: true });
  await started;
  child.stdout.emit("data", Buffer.alloc(960));

  assert.equal(manager.permissionStatus, "granted");
  assert.deepEqual(received, [960]);
  await manager.stop();
});

test("a timed-out start drops late PCM flushed during SIGTERM and awaits teardown on retry", async () => {
  const manager = createManager({ startTimeoutMs: 20, requestTimeoutMs: 40 });
  manager.permissionStatus = "granted";
  const leaked = [];

  let holdExit = null;
  const started = manager.start({ onChunk: (pcm) => leaked.push(pcm.length) });
  const timedOutChild = lastChild;
  timedOutChild.kill = () => {
    timedOutChild.killed = true;
    holdExit = () => timedOutChild.emit("exit", 0, null);
  };

  await assert.rejects(started, /Timed out starting macOS audio tap/);
  assert.equal(timedOutChild.killed, true);

  // If the user approves TCC while SIGTERM is still draining on main, persist
  // the grant for the next session without leaking PCM into a torn-down stream.
  manager.permissionStatus = "unknown";
  emitLine(timedOutChild, { type: "capture-clock", hostMs: 100, epochMs: 1000 });
  emitLine(timedOutChild, { type: "start", captureClock: true });
  timedOutChild.stdout.emit("data", Buffer.alloc(4800));
  assert.equal(manager.permissionStatus, "granted");
  assert.deepEqual(leaked, []);

  const retriedChunks = [];
  const retried = manager.start({ onChunk: (pcm) => retriedChunks.push(pcm.length) });
  holdExit();
  await new Promise((resolve) => setImmediate(resolve));

  assert.notEqual(lastChild, timedOutChild, "retry must spawn a fresh helper after stop finishes");
  emitLine(lastChild, { type: "start" });
  await retried;
  lastChild.stdout.emit("data", Buffer.alloc(2400));
  assert.deepEqual(retriedChunks, [2400]);
  await manager.stop();
});
