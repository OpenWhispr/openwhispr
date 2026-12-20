const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const detectorModulePath = require.resolve("../../src/helpers/audioActivityDetector");
const originalLoad = Module._load;

function loadDetector(spawn, logEntries) {
  delete require.cache[detectorModulePath];

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "./debugLogger") {
      return {
        info(message, data) {
          logEntries.push({ message, data });
        },
        warn() {},
        debug() {},
        error() {},
      };
    }
    if (request === "child_process") {
      return { ...childProcess, spawn };
    }
    // Binary resolution hits the real filesystem, so without this the tests
    // would depend on whether the listener binary happens to be built.
    if (request === "./binaryResolver") {
      return { resolveBundledBinary: (name) => `/fake/bin/${name}` };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(detectorModulePath);
  } finally {
    Module._load = originalLoad;
  }
}

// Mirrors child_process: "spawn" and "error" are both delivered on the nextTick
// queue, which drains before the promise microtasks awaiting start().
function createFakeChild(spawnError) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    process.nextTick(() => child.emit("exit", null));
    return true;
  };
  process.nextTick(() => {
    if (spawnError) child.emit("error", new Error(spawnError));
    else child.emit("spawn");
  });
  return child;
}

// `ownPids` is the #1392 spelling of the same injection: outside Electron the
// real provider can only see the main pid, so child-process PIDs are supplied
// here. Both spellings feed the detector's excluded-pid provider.
function createDetector({
  excludedProcessIds,
  ownPids,
  spawnError,
  isMeetingAppRunning,
  resolveCaptureApps,
} = {}) {
  const getExcludedProcessIds =
    excludedProcessIds ?? (ownPids ? () => [...ownPids] : () => [process.pid]);
  const children = [];
  const logEntries = [];
  const AudioActivityDetector = loadDetector(() => {
    const child = createFakeChild(spawnError);
    children.push(child);
    return child;
  }, logEntries);

  const detector = new AudioActivityDetector(
    getExcludedProcessIds,
    isMeetingAppRunning,
    resolveCaptureApps
  );
  return { detector, children, logEntries };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
// flush() pends on the mocked setTimeout, so mock-timer tests drain promise
// chains through the unmocked immediate queue instead.
const flushImmediate = () => new Promise((resolve) => setImmediate(resolve));

test("a listener that fails to launch uses only a safe fallback", async (t) => {
  const { detector } = createDetector({ spawnError: "spawn ENOENT" });
  t.after(() => detector.stop());

  await detector.start();

  assert.equal(detector._eventDriven, false);
  assert.equal(detector._listenerProcess, null);
  detector.stop();
});

test("a listener that launches stays event-driven", async () => {
  const { detector, children } = createDetector();

  await detector.start();

  assert.equal(detector._eventDriven, true);
  detector.stop();
  assert.equal(children[0].killed, true, "stop() must kill the listener");
});

test("stop() during launch kills the listener and starts nothing", async () => {
  const { detector, children } = createDetector();

  const starting = detector.start();
  detector.stop();
  await starting;
  await flush();

  assert.equal(detector._eventDriven, false);
  assert.equal(children[0].killed, true, "the orphaned listener must be killed");
});

test("restarting does not orphan the previous listener", async () => {
  const { detector, children } = createDetector();

  await detector.start();
  detector.stop();
  await detector.start();
  await flush();

  assert.equal(children.length, 2);
  assert.equal(children[0].killed, true, "the first listener must be killed");
  assert.equal(detector._listenerProcess, children[1], "the live listener must be tracked");

  detector.stop();
  assert.equal(children[1].killed, true, "the second listener must be killed");
});

test("listener output after stop() cannot emit a detection", async () => {
  const { detector, children } = createDetector();
  let emitted = false;
  detector.on("sustained-audio-detected", () => (emitted = true));

  await detector.start();
  detector.stop();
  children[0].stdout.emit("data", "MIC_ACTIVE\nCAPABILITY PID\nMIC_START 42\n");
  await flush();

  assert.equal(emitted, false);
  assert.equal(detector._sustainedTimer, null);
});

test("attributed microphone transitions drive the sustained timer", async () => {
  const { detector, children } = createDetector();

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  assert.notEqual(detector._sustainedTimer, null);

  children[0].stdout.emit("data", "MIC_STOP 900\n");
  assert.equal(detector._sustainedTimer, null);
  detector.stop();
});

test("MIC_START/MIC_STOP pids are tracked across partial chunks", async () => {
  const { detector, children } = createDetector();

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\nMIC_STA");
  children[0].stdout.emit("data", "RT 22\n");
  assert.deepEqual([...detector._activeMicPids], [11, 22]);

  children[0].stdout.emit("data", "MIC_STOP 11\n");
  assert.notEqual(detector._sustainedTimer, null, "one mic is still active");

  children[0].stdout.emit("data", "MIC_STOP 22\n");
  assert.equal(detector._sustainedTimer, null);
  detector.stop();
});

test("PID events exclude current OpenWhispr processes and continue during recording", async () => {
  let excludedProcessIds = [101, 102];
  const { detector, children } = createDetector({
    excludedProcessIds: () => excludedProcessIds,
  });
  const externalStates = [];
  detector.on("external-mic-state-changed", (state) => externalStates.push(state));

  await detector.start();
  detector.setUserRecording(true);
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 101\nMIC_START 201\n");
  children[0].stdout.emit("data", "MIC_START 202\nMIC_STOP 201\n");

  assert.deepEqual(detector.getExternalMicState(), {
    reliable: true,
    externalMicActive: true,
  });
  assert.deepEqual(externalStates, [
    { reliable: true, externalMicActive: false },
    { reliable: true, externalMicActive: true },
  ]);
  assert.equal(detector._sustainedTimer, null, "recording must still suppress meeting prompts");
  assert.deepEqual([...detector._activeMicPids], [202], "own pids never enter the set");

  // The exclusion list is read live: a helper that spawned after start() is
  // excluded from its first MIC_START.
  excludedProcessIds = [101, 102, 103];
  children[0].stdout.emit("data", "MIC_START 103\nMIC_STOP 202\n");

  assert.deepEqual(detector.getExternalMicState(), {
    reliable: true,
    externalMicActive: false,
  });
  assert.deepEqual([...detector._activeMicPids], []);
  assert.deepEqual(externalStates, [
    { reliable: true, externalMicActive: false },
    { reliable: true, externalMicActive: true },
    { reliable: true, externalMicActive: false },
  ]);
  detector.stop();
});

test("aggregate playback cannot prompt without a running meeting app, even after gates lift", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  t.after(() => detector.stop());
  const externalStates = [];
  const detections = [];
  detector.on("external-mic-state-changed", (state) => externalStates.push(state));
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  detector.setUserRecording(true);
  detector.dismiss();
  children[0].stdout.emit("data", "CAPABILITY AGGREGATE\nMIC_ACTIVE\n");
  detector.setUserRecording(false);
  t.mock.timers.tick(COOLDOWN_MS);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.deepEqual(detector.getExternalMicState(), {
    reliable: false,
    externalMicActive: false,
  });
  assert.deepEqual(externalStates, []);
  assert.deepEqual(detections, []);
  assert.equal(detector._sustainedTimer, null);
  detector.stop();
});

test("losing PID capability cancels pending prompts and discards stale ownership", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  t.after(() => detector.stop());
  const externalStates = [];
  const detections = [];
  detector.on("external-mic-state-changed", (state) => externalStates.push(state));
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\nCAPABILITY AGGREGATE\n");
  children[0].stdout.emit("data", "MIC_ACTIVE\nMIC_START 901\n");
  t.mock.timers.tick(SUSTAINED_MS);

  assert.deepEqual(externalStates.at(-1), {
    reliable: false,
    externalMicActive: false,
  });
  assert.deepEqual(detections, []);
  assert.equal(detector._activeMicPids.size, 0);

  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 902\n");
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(detections.length, 1, "an attributed call must be detected after recovery");
  children[0].stdout.emit("data", "MIC_STOP 902\n");
  assert.deepEqual(detector.getExternalMicState(), { reliable: true, externalMicActive: false });
  detector.stop();
});

test("listener exit emits reliability loss and cancels pending audio prompts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  t.after(() => detector.stop());
  const externalStates = [];
  const detections = [];
  detector.on("external-mic-state-changed", (state) => externalStates.push(state));
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  children[0].emit("exit", 1);
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 901\n");
  t.mock.timers.tick(SUSTAINED_MS);

  assert.deepEqual(externalStates.at(-1), {
    reliable: false,
    externalMicActive: false,
  });
  assert.deepEqual(detections, []);
  detector.stop();
});

test("output from a replaced listener cannot downgrade the current microphone owner", async (t) => {
  const { detector, children } = createDetector();
  t.after(() => detector.stop());
  await detector.start();
  detector.stop();
  await detector.start();
  children[1].stdout.emit("data", "CAPABILITY PID\nMIC_START 902\n");
  children[0].stdout.emit("data", "CAPABILITY AGGREGATE\nMIC_INACTIVE\n");
  assert.deepEqual(detector.getExternalMicState(), { reliable: true, externalMicActive: true });
  assert.deepEqual([...detector._activeMicPids], [902]);
});

test("legacy aggregate messages cannot start an audio prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));
  await detector.start();
  children[0].stdout.emit("data", "MIC_ACTIVE\nMIC_START 900\n");
  t.mock.timers.tick(SUSTAINED_MS);
  assert.deepEqual(detections, []);
  assert.equal(detector._activeMicPids.size, 0);
});

test("capability changes are logged at info level", async (t) => {
  const { detector, children, logEntries } = createDetector();
  t.after(() => detector.stop());
  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nCAPABILITY AGGREGATE\n");
  assert.deepEqual(
    logEntries.filter(({ message }) => message === "macOS microphone detection capability"),
    [
      { message: "macOS microphone detection capability", data: { capability: "PID" } },
      { message: "macOS microphone detection capability", data: { capability: "AGGREGATE" } },
    ]
  );
});

test("aggregate activity prompts once a running meeting app corroborates it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({ isMeetingAppRunning: () => true });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY AGGREGATE\nMIC_ACTIVE\n");
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 1);
  assert.equal(detections[0].attributed, false);
  assert.deepEqual(detector.getExternalMicState(), { reliable: false, externalMicActive: false });

  children[0].stdout.emit("data", "MIC_INACTIVE\n");
  assert.equal(detector._sustainedTimer, null);
});

test("a meeting app launching during aggregate activity is re-evaluated", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  let meetingAppRunning = false;
  const { detector, children } = createDetector({
    isMeetingAppRunning: () => meetingAppRunning,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY AGGREGATE\nMIC_ACTIVE\n");
  t.mock.timers.tick(SUSTAINED_MS);
  assert.deepEqual(detections, [], "device activity alone is not a meeting");

  meetingAppRunning = true;
  detector.notifyMeetingAppsChanged();
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(detections.length, 1, "the running meeting app corroborates the live device");
  assert.equal(detections[0].attributed, false);
});

test("a meeting app quitting before the sustained window cancels the aggregate prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  let meetingAppRunning = true;
  const { detector, children } = createDetector({
    isMeetingAppRunning: () => meetingAppRunning,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY AGGREGATE\nMIC_ACTIVE\n");
  meetingAppRunning = false;
  t.mock.timers.tick(SUSTAINED_MS);

  assert.deepEqual(detections, []);
  assert.equal(detector.hasPrompted, false, "an uncorroborated edge must not consume the prompt");
});

test("attributed transitions prompt without a running meeting app", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({ isMeetingAppRunning: () => false });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 1);
  assert.equal(detections[0].attributed, true);
});

test("regaining PID capability discards unattributed aggregate state", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  let meetingAppRunning = false;
  const { detector, children } = createDetector({
    isMeetingAppRunning: () => meetingAppRunning,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY AGGREGATE\nMIC_ACTIVE\nCAPABILITY PID\n");
  meetingAppRunning = true;
  detector.notifyMeetingAppsChanged();
  t.mock.timers.tick(SUSTAINED_MS);

  assert.deepEqual(detections, [], "the PID transitions that follow are the only evidence");
  assert.equal(detector._lastKnownMicState, false);
});

test("a crashed listener is respawned with backoff and attributed detection resumes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  children[0].emit("exit", 1);
  assert.equal(children.length, 1, "the respawn must wait for the backoff delay");

  t.mock.timers.tick(RESPAWN_MS);
  await flushImmediate();
  assert.equal(children.length, 2);
  assert.equal(detector._eventDriven, true);

  children[1].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(detections.length, 1);
  assert.deepEqual(detector.getExternalMicState(), { reliable: true, externalMicActive: true });
});

test("repeated listener crashes back off exponentially", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  t.after(() => detector.stop());

  await detector.start();
  children[0].emit("exit", 1);
  t.mock.timers.tick(RESPAWN_MS);
  await flushImmediate();
  assert.equal(children.length, 2);

  children[1].emit("exit", 1);
  t.mock.timers.tick(RESPAWN_MS);
  await flushImmediate();
  assert.equal(children.length, 2, "the second retry must wait twice as long");
  t.mock.timers.tick(RESPAWN_MS);
  await flushImmediate();
  assert.equal(children.length, 3);
});

test("stop() cancels a pending listener respawn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  t.after(() => detector.stop());

  await detector.start();
  children[0].emit("exit", 1);
  detector.stop();
  // The stale timer would fire inside the restart's spawn window, when no
  // listener is registered yet, and launch a duplicate.
  const restarted = detector.start();
  t.mock.timers.tick(RESPAWN_MS * 64);
  await restarted;
  await flushImmediate();

  assert.equal(children.length, 2, "only the restart may spawn a listener");
});

test("a listener that fails to launch is not respawned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({ spawnError: "spawn ENOENT" });
  t.after(() => detector.stop());

  await detector.start();
  t.mock.timers.tick(RESPAWN_MS * 64);
  await flushImmediate();

  assert.equal(children.length, 1);
});

test("exclusion-provider failure emits reliability loss", async () => {
  let providerFails = false;
  const { detector, children } = createDetector({
    excludedProcessIds: () => {
      if (providerFails) throw new Error("metrics unavailable");
      return [process.pid];
    },
  });
  const externalStates = [];
  detector.on("external-mic-state-changed", (state) => externalStates.push(state));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  providerFails = true;
  children[0].stdout.emit("data", "MIC_START 901\n");

  assert.deepEqual(externalStates.at(-1), {
    reliable: false,
    externalMicActive: false,
  });
  detector.stop();
});

test("current LocalWhispr PIDs are filtered dynamically in JavaScript", async () => {
  let excludedProcessIds = [process.pid, 404];
  const { detector, children } = createDetector({
    excludedProcessIds: () => excludedProcessIds,
  });
  const externalStates = [];
  detector.on("external-mic-state-changed", (state) => externalStates.push(state));

  await detector.start();

  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 404\n");
  assert.deepEqual(externalStates, [{ reliable: true, externalMicActive: false }]);

  excludedProcessIds = [process.pid];
  children[0].stdout.emit("data", "MIC_START 501\n");
  children[0].stdout.emit("data", "MIC_STOP 501\nMIC_STOP 404\n");

  assert.deepEqual(externalStates, [
    { reliable: true, externalMicActive: false },
    { reliable: true, externalMicActive: true },
    { reliable: true, externalMicActive: false },
  ]);
  assert.deepEqual(detector.getExternalMicState(), {
    reliable: true,
    externalMicActive: false,
  });
  detector.stop();
});

test("own microphone activity never starts or sustains the prompt", async () => {
  const { detector, children } = createDetector({
    excludedProcessIds: () => [process.pid],
  });

  await detector.start();
  children[0].stdout.emit("data", `CAPABILITY PID\nMIC_START ${process.pid}\n`);
  assert.equal(detector._sustainedTimer, null, "an excluded pid must not start a prompt");

  children[0].stdout.emit("data", "MIC_START 900\n");
  assert.notEqual(detector._sustainedTimer, null, "an external pid must start a prompt");

  children[0].stdout.emit("data", "MIC_STOP 900\n");
  assert.equal(
    detector._sustainedTimer,
    null,
    "an excluded pid must not keep the external prompt active"
  );
  detector.stop();
});

test("native snapshots exclude background speech while preserving meeting capture", async (t) => {
  const compiler = childProcess.spawnSync("swiftc", ["--version"], { encoding: "utf8" });
  if (compiler.error?.code === "ENOENT" || compiler.status !== 0) {
    t.skip("no Swift compiler is available for the native-state test");
    return;
  }

  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-mac-mic-listener-"));
  const executablePath = path.join(temporaryDirectory, "mic-listener-state-test");
  t.after(() => fs.rmSync(temporaryDirectory, { force: true, recursive: true }));

  const compileResult = childProcess.spawnSync(
    "swiftc",
    [
      "-D",
      "MIC_LISTENER_STATE_TEST",
      path.resolve(__dirname, "../../resources/macos-mic-listener.swift"),
      "-module-cache-path",
      path.join(temporaryDirectory, "module-cache"),
      "-framework",
      "CoreAudio",
      "-framework",
      "Foundation",
      "-o",
      executablePath,
    ],
    { encoding: "utf8", timeout: 120_000 }
  );
  assert.equal(compileResult.status, 0, compileResult.error?.message || compileResult.stderr);

  const coreSpeech = {
    objectID: 1,
    pid: 101,
    inputRunning: true,
    bundleID: "com.apple.CoreSpeech",
  };
  const browser = { objectID: 2, pid: 102, inputRunning: true, bundleID: "com.google.Chrome" };
  const unknown = { objectID: 3, pid: 103, inputRunning: true, bundleID: null };
  const scenarios = [
    {
      name: "playback alone keeps PID monitoring available without active meeting capture",
      processes: [coreSpeech],
      expected: { pids: [101], active: [] },
    },
    {
      name: "browser calls and unknown processes survive concurrent background speech",
      processes: [coreSpeech, browser, unknown],
      expected: { pids: [101, 102, 103], active: [102, 103] },
    },
    {
      name: "native meeting apps survive concurrent background speech",
      processes: [coreSpeech, { ...browser, bundleID: "us.zoom.xos" }],
      expected: { pids: [101, 102], active: [102] },
    },
    {
      name: "other Apple apps remain eligible",
      processes: [{ ...browser, bundleID: "com.apple.Safari" }],
      expected: { pids: [102], active: [102] },
    },
    {
      name: "an inactive browser is not meeting capture",
      processes: [{ ...browser, inputRunning: false }],
      expected: { pids: [102], active: [] },
    },
    {
      name: "vanished process objects do not hide a live browser call",
      processes: [{ ...coreSpeech, pid: null }, browser, { ...unknown, inputRunning: null }],
      expected: { pids: [102], active: [102] },
    },
    {
      name: "no processes is a valid idle snapshot",
      processes: [],
      expected: { pids: [], active: [] },
    },
    {
      name: "no readable process objects still signals systemic failure",
      processes: [
        { ...coreSpeech, pid: null },
        { ...browser, inputRunning: null },
      ],
      expected: null,
    },
  ];

  for (const { name, processes, expected } of scenarios) {
    await t.test(name, () => {
      const result = childProcess.spawnSync(executablePath, [JSON.stringify(processes)], {
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), expected);
    });
  }

  // Aggregate mode is entered on transient snapshot failures too, so the
  // heartbeat retries PID monitoring; the JS side already accepts a later
  // CAPABILITY PID.
  const recoveryScenarios = [
    {
      name: "a successful retry re-announces PID capability and the live captures",
      fixture: { startSucceeds: true, activePids: [102, 101] },
      expected: { lines: ["CAPABILITY PID", "MIC_START 101", "MIC_START 102"], mode: "process" },
    },
    {
      name: "a failed retry stays in aggregate mode without emitting anything",
      fixture: { startSucceeds: false, activePids: [] },
      expected: { lines: [], mode: "aggregate" },
    },
  ];
  for (const { name, fixture, expected } of recoveryScenarios) {
    await t.test(name, () => {
      const result = childProcess.spawnSync(
        executablePath,
        ["--recover-from-aggregate", JSON.stringify(fixture)],
        { encoding: "utf8", timeout: 5000 }
      );
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      const lines = result.stdout.trim().split("\n");
      const summary = JSON.parse(lines.pop());
      assert.deepEqual({ lines, mode: summary.mode }, expected);
    });
  }
});

// The native listeners are edge-triggered: they emit only on state transitions,
// so an edge swallowed by a gate is never re-delivered. The detector must
// remember the last known state and re-evaluate it when the gate lifts.
// Mirrors SUSTAINED_EVENT_DRIVEN_MS and COOLDOWN_MS in audioActivityDetector.js.
const SUSTAINED_MS = 2 * 1000;
const COOLDOWN_MS = 5 * 60 * 1000;
// Mirrors LISTENER_RESPAWN_BASE_MS in audioActivityDetector.js.
const RESPAWN_MS = 5 * 1000;

test("a mic edge swallowed by the recording gate is re-evaluated when recording stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  const emitted = [];
  detector.on("sustained-audio-detected", (data) => emitted.push(data));

  await detector.start();
  detector.setUserRecording(true);
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  assert.equal(detector._sustainedTimer, null, "a gated edge must not arm the sustained timer");

  detector.setUserRecording(false);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(emitted.length, 1, "the ongoing call must be detected once the gate lifts");
  detector.stop();
});

test("a mic edge swallowed by the dismissal cooldown is re-evaluated when it expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  const emitted = [];
  detector.on("sustained-audio-detected", (data) => emitted.push(data));

  await detector.start();
  detector.dismiss();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  assert.equal(detector._sustainedTimer, null, "the cooldown must still swallow the prompt");

  // Split ticks: mocked timers do not cascade timers armed inside a callback.
  t.mock.timers.tick(COOLDOWN_MS);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(emitted.length, 1, "a call outlasting the cooldown must still be detected");
  detector.stop();
});

test("a dismissed call that keeps running re-prompts after the cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  const emitted = [];
  detector.on("sustained-audio-detected", (data) => emitted.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(emitted.length, 1);

  detector.dismiss();
  t.mock.timers.tick(COOLDOWN_MS);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(emitted.length, 2, "an ongoing call re-prompts after the cooldown");
  detector.stop();
});

test("a mic that went quiet while recording does not re-prompt when recording stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  const emitted = [];
  detector.on("sustained-audio-detected", (data) => emitted.push(data));

  await detector.start();
  detector.setUserRecording(true);
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  children[0].stdout.emit("data", "MIC_STOP 900\n");
  detector.setUserRecording(false);
  t.mock.timers.tick(SUSTAINED_MS * 2);

  assert.equal(emitted.length, 0, "a released mic must not produce a stale prompt");
  detector.stop();
});

test("a call that outlives the mic warm-hold is detected when the hold releases", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  const emitted = [];
  detector.on("sustained-audio-detected", (data) => emitted.push(data));

  await detector.start();
  detector.setMicWarmHold(true);
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  assert.equal(
    detector._sustainedTimer,
    null,
    "warm-hold evidence must not arm the sustained timer"
  );

  detector.setMicWarmHold(false);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(emitted.length, 1, "a call still holding the mic after our hold ends must prompt");
  detector.stop();
});

test("a warm-hold that releases cleanly does not produce a stale prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  const emitted = [];
  detector.on("sustained-audio-detected", (data) => emitted.push(data));

  await detector.start();
  detector.setMicWarmHold(true);
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 900\n");
  detector.setMicWarmHold(false);
  children[0].stdout.emit("data", "MIC_STOP 900\n");
  t.mock.timers.tick(SUSTAINED_MS * 2);

  assert.equal(emitted.length, 0, "the release edge must cancel the pending re-evaluation");
  detector.stop();
});

test("an unrelated app's mic session ending does not hide an ongoing dismissed call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector();
  const emitted = [];
  detector.on("sustained-audio-detected", (data) => emitted.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(emitted.length, 1);
  detector.dismiss();

  // pid 11 never stopped, so the reference count must still hold it — otherwise
  // pid 22's stop reads as "every mic closed" and cancels the re-evaluation.
  children[0].stdout.emit("data", "MIC_START 22\nMIC_STOP 22\n");
  t.mock.timers.tick(COOLDOWN_MS);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(emitted.length, 2, "the still-running call must re-prompt after the cooldown");
  detector.stop();
});

// #1392: dictation opens the mic from Chromium's audio service, so our own
// capture is reported back to us under a child PID and read as a meeting.
test("a mic session from one of our own child processes is ignored", async () => {
  const AUDIO_SERVICE_PID = 4242;
  const { detector, children } = createDetector({
    ownPids: [process.pid, AUDIO_SERVICE_PID],
  });

  await detector.start();
  children[0].stdout.emit("data", `CAPABILITY PID\nMIC_START ${AUDIO_SERVICE_PID}\n`);

  assert.equal(detector._activeMicPids.size, 0);
  assert.equal(detector._sustainedTimer, null, "our own dictation must not arm detection");
  assert.equal(detector._lastKnownMicState, false, "and must not leave stale state behind");
  detector.stop();
});

test("a mic session from another application is still detected", async () => {
  const { detector, children } = createDetector({
    ownPids: [process.pid, 4242],
  });

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 9001\n");

  assert.deepEqual([...detector._activeMicPids], [9001]);
  assert.notEqual(detector._sustainedTimer, null);
  detector.stop();
});

test("our own capture cannot cancel a real meeting already in progress", async () => {
  const AUDIO_SERVICE_PID = 4242;
  const { detector, children } = createDetector({
    ownPids: [process.pid, AUDIO_SERVICE_PID],
  });

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 9001\n");
  children[0].stdout.emit("data", `MIC_START ${AUDIO_SERVICE_PID}\n`);
  children[0].stdout.emit("data", `MIC_STOP ${AUDIO_SERVICE_PID}\n`);

  // Dropping our own stop must not empty the set while the other app holds it.
  assert.deepEqual([...detector._activeMicPids], [9001]);
  assert.notEqual(detector._sustainedTimer, null);
  detector.stop();
});

test("a call that ended behind a gate still lets the next call prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
  for (const [engage, release] of [
    [(detector) => detector.setUserRecording(true), (detector) => detector.setUserRecording(false)],
    [(detector) => detector.setMicWarmHold(true), (detector) => detector.setMicWarmHold(false)],
  ]) {
    const detector = new AudioActivityDetector(() => []);
    detector._running = true;
    detector._eventDriven = true;
    detector._lastKnownMicState = true;
    detector._markPrompted();
    engage(detector);
    detector._onMicStateChanged(false);
    release(detector);
    assert.equal(detector.hasPrompted, true, "the reset still waits out the inactive period");
    t.mock.timers.tick(60000);
    assert.equal(detector.hasPrompted, false);
  }
});

test("a live call keeps its prompt identity when a gate lifts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
  const detector = new AudioActivityDetector(() => []);
  detector._running = true;
  detector._eventDriven = true;
  detector._lastKnownMicState = true;
  detector._markPrompted();
  detector.setUserRecording(true);
  detector.setUserRecording(false);
  t.mock.timers.tick(60000);
  assert.equal(detector.hasPrompted, true);
  detector.stop();
});

test("the reset timer waits for every gate to lift", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
  const detector = new AudioActivityDetector(() => []);
  detector._running = true;
  detector._eventDriven = true;
  detector._markPrompted();
  detector.setUserRecording(true);
  detector.setMicWarmHold(true);
  detector._onMicStateChanged(false);
  detector.setUserRecording(false);
  t.mock.timers.tick(60000);
  assert.equal(detector.hasPrompted, true, "a warm hold is still up");
  detector.setMicWarmHold(false);
  t.mock.timers.tick(60000);
  assert.equal(detector.hasPrompted, false);
  detector.stop();
});

test("a call that returns behind a gate keeps its prompt identity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
  const detector = new AudioActivityDetector(() => []);
  detector._running = true;
  detector._eventDriven = true;
  detector._markPrompted();
  detector._onMicStateChanged(false);
  detector.setUserRecording(true);
  detector._onMicStateChanged(true);
  t.mock.timers.tick(60000);
  assert.equal(detector.hasPrompted, true);
  detector.stop();
});

test("device activity with no meeting app doesn't hold a prompted call's identity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
  const detector = new AudioActivityDetector(
    () => [],
    () => false
  );
  detector._running = true;
  detector._eventDriven = true;
  detector._markPrompted();
  detector._onMicStateChanged(false);
  detector._onMicStateChanged(true, false);
  t.mock.timers.tick(60000);
  assert.equal(detector.hasPrompted, false);
  detector.stop();
});

for (const gate of ["setUserRecording", "setMicWarmHold"]) {
  test(`prompt identity survives ${gate} engaging just before the reset deadline`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
    const detector = new AudioActivityDetector(() => []);
    t.after(() => detector.stop());
    let prompts = 0;
    detector._running = true;
    detector._eventDriven = true;
    detector.on("sustained-audio-detected", () => prompts++);
    detector._markPrompted();
    detector._onMicStateChanged(false);
    t.mock.timers.tick(59000);
    detector[gate](true);
    t.mock.timers.tick(1000);
    assert.equal(detector.hasPrompted, true, "the gate cancels the pending inactivity deadline");
    detector._onMicStateChanged(true);
    detector[gate](false);
    t.mock.timers.tick(SUSTAINED_MS);
    assert.equal(prompts, 0, "the returning call keeps its existing prompt identity");
    detector._onMicStateChanged(false);
    t.mock.timers.tick(60000);
    assert.equal(detector.hasPrompted, false, "a later inactive period still rearms detection");
  });
}

// The apps behind capture pids, as meetingCaptureApps.js names them (#3412).
const CAPTURE_APPS = {
  11: { id: "orca", name: "Orca" },
  22: { id: "microsoft teams", name: "Microsoft Teams" },
};
const resolveTestCaptureApps = async (pids) =>
  new Map(pids.filter((pid) => CAPTURE_APPS[pid]).map((pid) => [pid, CAPTURE_APPS[pid]]));

test("an ignored app holding the mic never prompts, still holds it for auto-end, and prompts once no longer ignored", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({
    resolveCaptureApps: resolveTestCaptureApps,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));
  detector.setIgnoredApps(["orca"]);

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 0);
  assert.deepEqual(detector.getExternalMicState(), { reliable: true, externalMicActive: true });

  // Settings' "Stop ignoring" while Orca still holds the mic.
  detector.setIgnoredApps([]);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 1);
  assert.deepEqual(detections[0].apps, [CAPTURE_APPS[11]]);
});

test("another app beside an ignored one still prompts, naming only that app", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({
    resolveCaptureApps: resolveTestCaptureApps,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));
  detector.setIgnoredApps(["orca"]);

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\nMIC_START 22\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 1);
  assert.deepEqual(detections[0].apps, [CAPTURE_APPS[22]]);
});

test("ignoring an app while its prompt is pending cancels the prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({
    resolveCaptureApps: resolveTestCaptureApps,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  await flushImmediate();
  detector.setIgnoredApps(["orca"]);
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 0);
});

test("a capture whose app can't be named still prompts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({
    resolveCaptureApps: async () => {
      throw new Error("process list unavailable");
    },
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));
  detector.setIgnoredApps(["orca"]);

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 1);
  assert.deepEqual(detections[0].apps, []);
});

// A process listing can take seconds on a busy Mac, longer than the sustained
// threshold, and every new capture looks its app up again.
function createSlowLookupDetector(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  let finishLookup;
  const { detector, children } = createDetector({
    resolveCaptureApps: () =>
      new Promise((resolve) => {
        finishLookup = (pids) => resolve(new Map(pids.map((pid) => [pid, CAPTURE_APPS[pid]])));
      }),
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));
  return { detector, children, detections, finishLookup: (pids) => finishLookup(pids) };
}

test("an ignored app doesn't prompt when its lookup outlasts the sustained threshold", async (t) => {
  const { detector, children, detections, finishLookup } = createSlowLookupDetector(t);
  detector.setIgnoredApps(["orca"]);

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(detections.length, 0, "the prompt waits for the capture's app");

  finishLookup([11]);
  await flushImmediate();
  t.mock.timers.tick(5000);
  assert.equal(detections.length, 0);
});

test("a slow lookup that names another app prompts once it is named", async (t) => {
  const { detector, children, detections, finishLookup } = createSlowLookupDetector(t);
  detector.setIgnoredApps(["orca"]);

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 22\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(detections.length, 0);

  finishLookup([22]);
  await flushImmediate();
  t.mock.timers.tick(250);
  assert.equal(detections.length, 1);
  assert.deepEqual(detections[0].apps, [CAPTURE_APPS[22]], "the card can offer to ignore it");
});

test("a lookup that never finishes still prompts after a bounded wait", async (t) => {
  const { detector, children, detections } = createSlowLookupDetector(t);
  detector.setIgnoredApps(["orca"]);

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS + 2500);
  assert.equal(detections.length, 0);

  t.mock.timers.tick(500);
  assert.equal(detections.length, 1, "a stuck lookup must never cost a meeting");
  assert.deepEqual(detections[0].apps, []);
});

test("a prompt with a capture it can't name names no app", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({
    resolveCaptureApps: resolveTestCaptureApps,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\nMIC_START 33\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 1);
  assert.deepEqual(detections[0].apps, []);
});

test("after ignoring the app a prompt was for, a meeting app still prompts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({
    resolveCaptureApps: resolveTestCaptureApps,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(detections.length, 1);

  // The card's "Don't ask for Orca", while Orca still holds the mic.
  detector.setIgnoredApps(["orca"]);
  children[0].stdout.emit("data", "MIC_START 22\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 2);
  assert.deepEqual(detections[1].apps, [CAPTURE_APPS[22]]);
});

test("a call that started while the ignored app's card was open prompts once it's ignored", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { detector, children } = createDetector({
    resolveCaptureApps: resolveTestCaptureApps,
  });
  t.after(() => detector.stop());
  const detections = [];
  detector.on("sustained-audio-detected", (data) => detections.push(data));

  await detector.start();
  children[0].stdout.emit("data", "CAPABILITY PID\nMIC_START 11\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);
  children[0].stdout.emit("data", "MIC_START 22\n");
  await flushImmediate();
  t.mock.timers.tick(SUSTAINED_MS);
  assert.equal(detections.length, 1, "Orca's prompt holds back the call");

  // The card's "Don't ask for Orca": the list syncs, then the card answers.
  detector.setIgnoredApps(["orca"]);
  detector.releasePrompt();
  t.mock.timers.tick(SUSTAINED_MS);

  assert.equal(detections.length, 2);
  assert.deepEqual(detections[1].apps, [CAPTURE_APPS[22]]);
});
