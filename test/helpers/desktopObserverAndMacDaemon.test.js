const test = require("node:test");
const { before, after } = require("node:test");
const assert = require("node:assert/strict");
const {
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");

before(() => setDesktopControlReleaseOverrideForTests(true));
after(() => setDesktopControlReleaseOverrideForTests(null));
const EventEmitter = require("node:events");
const { PassThrough } = require("node:stream");

const {
  DesktopAgentClient,
  PROTOCOL_VERSION,
  resolveDesktopAgentBinary,
} = require("../../src/helpers/desktop/desktopAgentClient");
const {
  BusyRegionGate,
  DesktopObserver,
  ElementSnapshotStore,
  FrameRing,
  ScopedFrameLeakGuard,
  formatElementSummary,
} = require("../../src/helpers/desktop/desktopObserver");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");

function createMockDaemonChild({ onLine } = {}) {
  const child = new EventEmitter();
  child.pid = 42424;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.emit("close", 0, "SIGTERM");
  };

  let buf = "";
  child.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line && onLine) {
        onLine(JSON.parse(line), child);
      }
      idx = buf.indexOf("\n");
    }
  });
  child.stdin.on("end", () => {
    queueMicrotask(() => child.emit("close", 0, null));
  });

  queueMicrotask(() => {
    child.stdout.write(
      `${JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        platform: "macos",
        pid: child.pid,
      })}\n`
    );
  });

  return child;
}

test("DesktopAgentClient correlates NDJSON requests, emits pushed events, tracks sidecar PID, and exits on stop", async () => {
  const trackedPids = [];
  let activeMock = null;

  const client = new DesktopAgentClient({
    platform: "macos",
    binaryPath: "/mock/macos-desktop-agent",
    pidTracker: {
      write: (pid) => trackedPids.push(["write", pid]),
      clear: () => trackedPids.push(["clear"]),
    },
    spawnProcess: () => {
      activeMock = createMockDaemonChild({
        onLine: (msg, proc) => {
          if (msg.type === "configure") {
            proc.stdout.write(
              `${JSON.stringify({ ok: true, reqId: msg.reqId, streaming: true })}\n`
            );
          } else if (msg.type === "snapshot") {
            proc.stdout.write(
              `${JSON.stringify({
                ok: true,
                reqId: msg.reqId,
                frame: {
                  type: "frame",
                  frameId: "f1",
                  capturedAt: 1000,
                  width: 1280,
                  height: 800,
                  jpegBase64: "AAA=",
                  elements: [{ id: 1, role: "AXButton", name: "Submit", enabled: true }],
                },
              })}\n`
            );
          }
        },
      });
      return activeMock;
    },
  });

  const frames = [];
  client.on("frame", (f) => frames.push(f));

  const started = await client.start({ fps: 2, maxEdge: 1280 });
  assert.equal(started.ok, true);
  assert.equal(client.isRunning, true);
  assert.deepEqual(trackedPids[0], ["write", 42424]);

  activeMock.stdout.write(
    `${JSON.stringify({
      type: "frame",
      frameId: "f-stream",
      capturedAt: 1100,
      width: 1280,
      height: 800,
      jpegBase64: "BBB=",
    })}\n`
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].frameId, "f-stream");

  const snap = await client.snapshot();
  assert.equal(snap.ok, true);
  assert.equal(snap.frame.frameId, "f1");

  await client.stop();
  assert.equal(client.isRunning, false);
  assert.deepEqual(trackedPids.at(-1), ["clear"]);
});

test("DesktopObserver enforces FrameRing capacity, holdGeneration on password holds, ScopedFrameLeakGuard, and BusyRegionGate", () => {
  const ring = new FrameRing(3);
  ring.push({ frameId: "f1" });
  ring.push({ frameId: "f2" });
  ring.push({ frameId: "f3" });
  ring.push({ frameId: "f4" });
  assert.equal(ring.size, 3);
  assert.equal(ring.all()[0].frameId, "f2");

  const store = new ElementSnapshotStore(4);
  const snap = store.push({
    snapshotId: "e1",
    frontmostApp: "Safari",
    windowTitle: "Dashboard",
    focusedElementId: 2,
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "New Issue",
        enabled: true,
        bounds: { x: 20, y: 40, width: 90, height: 28 },
      },
      {
        id: 2,
        role: "AXSearchField",
        name: "Filter",
        enabled: true,
        bounds: { x: 140, y: 40, width: 220, height: 28 },
      },
    ],
  });
  const summary = formatElementSummary(snap);
  assert.match(summary, /Active window: Safari — Dashboard/);
  assert.match(summary, /#2 \[AXSearchField\] "Filter" \[focused\] @\(140,40 220x28\)/);

  // ScopedFrameLeakGuard blocks >0.5% non-black pixels outside scoped window rects and blocks PID reuse
  const guard = new ScopedFrameLeakGuard();
  const cleanSamples = new Array(160).fill(0);
  cleanSamples[0] = 200; // inside allowed top-left rect (0,0 400x300)
  const okScoped = guard.verifyFrame({
    width: 1280,
    height: 800,
    scopedApp: "Notes",
    scopedPid: 900,
    scopedProcessStart: "170000:123",
    allowedRects: [{ x: 0, y: 0, width: 400, height: 300 }],
    lumaGrid: { cols: 16, rows: 10, samples: cleanSamples },
  });
  assert.equal(okScoped.ok, true);

  const reusedPid = guard.verifyFrame({
    width: 1280,
    height: 800,
    scopedApp: "Notes",
    scopedPid: 900,
    scopedProcessStart: "170099:999",
    allowedRects: [{ x: 0, y: 0, width: 400, height: 300 }],
    lumaGrid: { cols: 16, rows: 10, samples: cleanSamples },
  });
  assert.equal(reusedPid.ok, false);
  assert.equal(reusedPid.reason, "scoped_pid_reused");

  const leakySamples = new Array(160).fill(0);
  leakySamples[159] = 180; // bottom-right corner outside allowed rect -> 1/160 = 0.625% > 0.5%!
  const leakyGuard = new ScopedFrameLeakGuard();
  const leaked = leakyGuard.verifyFrame({
    width: 1280,
    height: 800,
    scopedApp: "Notes",
    scopedPid: 901,
    scopedProcessStart: "170000:123",
    allowedRects: [{ x: 0, y: 0, width: 400, height: 300 }],
    lumaGrid: { cols: 16, rows: 10, samples: leakySamples },
  });
  assert.equal(leaked.ok, false);
  assert.equal(leaked.reason, "scoped_frame_pixel_leak");

  // BusyRegionGate suppresses localized video-tile churn while UI elements stay identical
  const busy = new BusyRegionGate();
  let lastEval;
  for (let i = 0; i < 5; i += 1) {
    lastEval = busy.evaluate([3], "ui-hash-1");
  }
  assert.equal(lastEval.suppressed, true);
  assert.deepEqual(lastEval.busyTiles, [3]);

  // As soon as UI elements change, BusyRegionGate lifts suppression immediately
  const onUiChange = busy.evaluate([3], "ui-hash-2");
  assert.equal(onUiChange.suppressed, false);

  // DesktopObserver increments holdGeneration monotonically whenever frames_held fires
  const mockClient = new EventEmitter();
  mockClient.isAvailable = () => true;
  mockClient.isRunning = true;
  const observer = new DesktopObserver({ client: mockClient });
  assert.equal(observer.holdGeneration, 0);
  assert.equal(observer.isGenerationCurrent(0), true);

  mockClient.emit("frames_held", { reason: "secure_input" });
  assert.equal(observer.holdGeneration, 1);
  assert.equal(observer.framesHeld, true);
  assert.equal(observer.isGenerationCurrent(0), false);
  assert.equal(observer.isGenerationCurrent(1), false); // still held!

  mockClient.emit("frame", {
    frameId: "f-after-hold",
    width: 1280,
    height: 800,
    jpegBase64: "CCC=",
    changedTiles: [0],
  });
  assert.equal(observer.framesHeld, false);
  assert.equal(observer.isGenerationCurrent(1), true);
});

test("registerDesktopAgentIpc exposes observer start, stop, and get-observation channels with policy enforcement", async () => {
  const handlers = new Map();
  let policy = { success: true, status: "unmanaged", managed: false, policy: null };

  const fakeClient = new EventEmitter();
  fakeClient.isAvailable = () => true;
  fakeClient.isRunning = false;
  fakeClient.start = async () => {
    fakeClient.isRunning = true;
    return { ok: true };
  };
  fakeClient.stop = async () => {
    fakeClient.isRunning = false;
    return { ok: true };
  };
  fakeClient.snapshot = async () => ({
    ok: true,
    frame: {
      frameId: "f-snap",
      capturedAt: 5000,
      width: 1280,
      height: 800,
      jpegBase64: "DDD=",
      frontmostApp: "Finder",
      windowTitle: "Downloads",
      elements: [
        { id: 1, role: "AXButton", name: "Share", enabled: true },
        {
          id: 2,
          role: "AXSearchField",
          placeholder: "Search",
          value: "OpenWhispr",
          focused: true,
          enabled: true,
        },
      ],
      focusedElementId: 2,
    },
  });

  const observer = new DesktopObserver({ client: fakeClient, now: () => 5000 });
  const controller = registerDesktopAgentIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    BrowserWindowClass: { getAllWindows: () => [] },
    getPolicySnapshot: () => policy,
    observer,
    warmCatalogOnStart: false,
  });

  const startObs = handlers.get("desktop-agent:start-observer");
  const getObs = handlers.get("desktop-agent:get-observation");
  const stopObs = handlers.get("desktop-agent:stop-observer");

  const startRes = await startObs({}, { fps: 2 });
  assert.equal(startRes.ok, true);

  const obsRes = await getObs({}, { forceFresh: true });
  assert.equal(obsRes.ok, true);
  assert.equal(obsRes.frame.frameId, "f-snap");
  assert.match(obsRes.elementSummary, /#1 \[AXButton\] "Share"/);
  assert.match(
    obsRes.elementSummary,
    /#2 \[AXSearchField\] "Search" value="OpenWhispr" \[focused\]/
  );

  // Fallback to Accessibility-only collectElements when Screen Recording permission is missing
  fakeClient.snapshot = async () => ({
    ok: false,
    reason: "screen_recording_permission_required",
  });
  fakeClient.collectElements = async () => ({
    ok: true,
    snapshotId: "e-ax-only",
    frontmostApp: "Slack",
    windowTitle: "Gabe, Josh — Slack",
    elements: [{ id: 1, role: "AXRow", name: "Gabe, Josh", enabled: true }],
  });
  const axFallbackObs = await getObs({}, { forceFresh: true });
  assert.equal(axFallbackObs.ok, true);
  assert.equal(axFallbackObs.screenRecordingRequired, true);
  assert.equal(axFallbackObs.frontmostApp, "Slack");
  assert.match(axFallbackObs.elementSummary, /#1 \[AXRow\] "Gabe, Josh"/);

  policy = {
    success: true,
    status: "managed",
    managed: true,
    policy: { features: { agentEnabled: true, screenContextEnabled: false } },
  };
  const blockedObs = await getObs({}, {});
  assert.equal(blockedObs.ok, false);
  assert.equal(blockedObs.reason, "policy_blocked");

  await stopObs({});
  controller.dispose();
});

test(
  "Live macos-desktop-agent native binary passes capabilities, selftest, collect_elements, and <250ms stdin-EOF auto-exit",
  { skip: process.platform !== "darwin" },
  async (t) => {
    if (!resolveDesktopAgentBinary("macos")) {
      t.skip("macos-desktop-agent binary not compiled");
      return;
    }
    const client = new DesktopAgentClient({ platform: "macos" });

    const caps = await client.probeCapabilities();
    assert.equal(caps.ok, true);
    assert.equal(caps.capabilities.protocol, PROTOCOL_VERSION);
    assert.equal(caps.capabilities.platform, "macos");

    const selfTest = await client.runSelfTest();
    assert.equal(selfTest.ok, true);
    assert.ok(selfTest.testsPassed >= 4);

    // Verify daemon handshake, ping/pong, collect_elements serialization, and rapid stdin-EOF auto-exit
    const started = await client.start({ fps: 0 });
    assert.equal(started.ok, true);

    const pong = await client.request("ping");
    assert.equal(pong.ok, true);
    assert.equal(pong.type, "pong");

    const elementsReply = await client.request("collect_elements");
    assert.equal(typeof elementsReply.ok, "boolean");

    const t0 = performance.now();
    await client.stop();
    const stopElapsed = performance.now() - t0;
    assert.ok(
      stopElapsed < 250,
      `Expected macos-desktop-agent to exit rapidly on stdin EOF, took ${stopElapsed.toFixed(1)}ms`
    );
  }
);

test("stop during hello detaches the old daemon even when a new session immediately starts", async () => {
  const commands = [];
  const client = new DesktopAgentClient({
    binaryPath: "/mock/agent",
    pidTracker: { write() {}, clear() {} },
    spawnProcess: () =>
      createMockDaemonChild({
        onLine(msg, child) {
          commands.push(msg);
          child.stdout.write(JSON.stringify({ reqId: msg.reqId, ok: true }) + "\n");
        },
      }),
  });
  const opening = client.start({ fps: 2 });
  const closing = client.stop();
  const reopening = client.start({ fps: 0 });
  assert.equal((await opening).reason, "stopped");
  await closing;
  assert.equal((await reopening).ok, true);
  assert.equal(client.isRunning, true);
  assert.deepEqual(
    commands.map((msg) => msg.config.fps),
    [0]
  );
  await client.stop();
});

test("Windows budgets long typing and waits for a timeout abort acknowledgement", async () => {
  const client = new DesktopAgentClient({ platform: "windows", binaryPath: "/mock/agent" });
  const budgets = [];
  let confirm;
  client._child = {};
  client._running = true;
  client.request = async (type, payload, timeout) => {
    if (type === "abort_execution")
      return new Promise((resolve) => {
        confirm = resolve;
      });
    budgets.push(timeout);
    return timeout === 1 ? { ok: false, reason: "request_timeout" } : { ok: true };
  };
  for (const submit of [true, false]) {
    await client.executeStep({ step: { type: "type", text: "x".repeat(2000), submit } });
  }
  assert.ok(budgets.every((ms) => ms > 30000));
  let settled = false;
  const result = client.executeStep({ step: { type: "type", text: "hello" } }, 1).then((r) => {
    settled = true;
    return r;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  confirm({ ok: true });
  assert.equal((await result).reason, "request_timeout");
});

test("Background rejects late frames and AX snapshots from a different app", async () => {
  let complete;
  const client = Object.assign(new EventEmitter(), {
    isRunning: true,
    isAvailable: () => true,
    configure: async () => ({ ok: true }),
    snapshot: () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
    collectElements: async () => ({ ok: true, frontmostApp: "Outlook", elements: [] }),
  });
  const observer = new DesktopObserver({ client });
  const pending = observer.getObservation({ forceFresh: true });
  await observer.configure({ scopedApp: "Notepad" });
  const frame = { jpegBase64: "private", frontmostApp: "Outlook", elements: [] };
  client.emit("frame", frame);
  complete({ ok: true, frame });
  assert.equal((await pending).ok, false);
  assert.equal(observer.frames.latest(), null);
  assert.equal(observer.elements.latest(), null);
  client.snapshot = async () => ({ ok: false, reason: "screen_recording_permission_required" });
  assert.equal((await observer.getObservation()).ok, false);
  assert.equal(observer.elements.latest(), null);
});

test("only an explicitly scoped background observation may recover an invisible Mac window", async () => {
  const missing = { ok: false, reason: "scoped_app_no_visible_windows" };
  const options = { mode: "background", forceFresh: true, scopedApp: "Notes" };
  const identity = {
    scopedApp: "Notes",
    scopedPid: 19,
    scopedProcessStart: "p1",
    frontmostPid: 19,
  };
  const safe = {
    ...identity,
    ok: true,
    snapshotId: "e1",
    offscreenScope: "Notes",
    offscreenWindowId: 1,
    axPermissionGranted: true,
    elements: [{ id: 1, role: "AXButton", name: "New" }],
  };
  const calls = [];
  const client = Object.assign(new EventEmitter(), {
    platform: "macos",
    isRunning: true,
    isAvailable: () => true,
    configure: async () => ({ ok: true }),
    snapshot: async () => missing,
    collectElements: async (request) => {
      calls.push(request);
      return safe;
    },
  });
  const observer = new DesktopObserver({ client });
  for (const override of [{ scopedApp: null }, { mode: "control" }, { mode: "preview" }]) {
    assert.equal((await observer.getObservation({ ...options, ...override })).ok, false);
  }
  client.platform = "windows";
  assert.equal((await observer.getObservation(options)).ok, false);
  client.platform = "macos";
  await observer.configure({ includeElements: false });
  assert.equal((await observer.getObservation(options)).ok, false);
  await observer.configure({ includeElements: true });
  assert.deepEqual(calls, []);

  client.emit("frame", { ...identity, jpegBase64: "old", elements: [] });
  const obs = await observer.getObservation(options);
  assert.deepEqual(calls, [{ offscreenScope: "Notes" }]);
  assert.equal(obs.ok, true);
  assert.equal(obs.screenRecordingRequired, false);
  assert.equal(obs.offscreenScope, "Notes");
  assert.equal(obs.frame, null);
  assert.equal(observer.frames.latest(), null);
  assert.match(obs.elementSummary, /New/);
  observer.once("elements", () => client.emit("frames_held", { reason: "secure_input" }));
  assert.equal((await observer.getObservation(options)).ok, false);
  assert.equal(observer.framesHeld, true);
  assert.equal(observer.elements.latest(), null);
  assert.equal((await observer.getObservation(options)).held, false);
  for (const override of [
    { offscreenScope: undefined },
    { offscreenWindowId: undefined },
    { offscreenWindowId: 0 },
    { snapshotId: undefined },
    { scopedApp: "Other" },
    { axPermissionGranted: false },
    { frontmostPid: 20 },
    { scopedProcessStart: null },
    { ok: false, reason: "scoped_app_ambiguous" },
  ]) {
    client.collectElements = async () => ({ ...safe, ...override });
    const invalid = await observer.getObservation(options);
    assert.equal(invalid.ok, false);
    if (override.reason) assert.equal(invalid.reason, override.reason);
    assert.equal(observer.elements.latest(), null);
  }
  client.collectElements = async () => ({ ...safe, scopedProcessStart: "p2" });
  const reused = await observer.getObservation(options);
  assert.equal(reused.reason, "scoped_pid_reused");
  assert.equal(reused.held, true);
  assert.equal(observer.elements.latest(), null);
  client.collectElements = async () => safe;
  assert.equal((await observer.getObservation(options)).held, true);
  assert.equal(observer.elements.latest(), null);
});

test("Mac AX-only cold starts and scope changes keep hidden windows restricted to Background", async () => {
  const denied = { ok: false, reason: "screen_recording_permission_required" };
  const calls = [];
  let hidden = true;
  const client = Object.assign(new EventEmitter(), {
    platform: "macos",
    isRunning: false,
    isAvailable: () => true,
    start: async () => {
      client.isRunning = true;
      return denied;
    },
    configure: async () => (client.isRunning ? denied : { ok: true }),
    snapshot: async () => denied,
    collectElements: async (options) => {
      calls.push(options);
      return {
        ok: true,
        scopedApp: "Notes",
        scopedPid: 19,
        scopedProcessStart: "p1",
        frontmostPid: 19,
        snapshotId: "e1",
        axPermissionGranted: true,
        ...(hidden ? { offscreenScope: "Notes", offscreenWindowId: 7 } : {}),
        elements: [],
      };
    },
  });
  const observer = new DesktopObserver({ client });
  const options = { scopedApp: "Notes", mode: "background" };
  const first = await observer.getObservation(options);
  assert.equal(first.ok, true);
  assert.equal(first.offscreenWindowId, 7);
  assert.equal(first.screenRecordingRequired, true);
  assert.equal(first.frame, null);
  assert.equal((await observer.getObservation({ ...options, mode: "control" })).ok, false);
  assert.equal((await observer.getObservation({ ...options, scopedApp: "Mail" })).ok, false);
  hidden = false;
  const visible = await observer.getObservation(options);
  assert.equal(visible.ok, true);
  assert.equal(visible.offscreenScope, undefined);
  assert.deepEqual(calls, [
    { backgroundScope: "Notes" },
    {},
    { backgroundScope: "Mail" },
    { backgroundScope: "Notes" },
  ]);
  client.configure = async () => ({ ok: false, reason: "daemon_error" });
  assert.equal(
    (await observer.getObservation({ ...options, scopedApp: "Mail" })).reason,
    "daemon_error"
  );
  assert.equal(calls.length, 4);
});

test("a racing stream frame cannot be paired with an offscreen element map", async () => {
  const identity = {
    scopedApp: "Editor",
    scopedPid: 42,
    scopedProcessStart: "p1",
    frontmostPid: 42,
  };
  const frame = { ...identity, jpegBase64: "image", elements: [{ id: 1, name: "Visible" }] };
  const client = Object.assign(new EventEmitter(), {
    platform: "macos",
    isRunning: true,
    isAvailable: () => true,
    configure: async () => ({ ok: true }),
    snapshot: async () => ({ ok: false, reason: "scoped_app_no_visible_windows" }),
    collectElements: async ({ offscreenScope }) => {
      client.emit("frame", frame);
      return {
        ...identity,
        ok: true,
        offscreenScope,
        offscreenWindowId: 7,
        snapshotId: "e2",
        axPermissionGranted: true,
        elements: [{ id: 1, name: "Hidden" }],
      };
    },
  });
  const observer = new DesktopObserver({ client });
  const result = await observer.getObservation({ mode: "background", scopedApp: "Editor" });
  assert.equal(result.reason, "observation_invalidated");
  assert.equal(observer.elements.latest().byId.get(1).name, "Visible");
  const refresh = await observer.getObservation({
    mode: "control",
    scopedApp: "Editor",
    forceFresh: true,
  });
  assert.equal(refresh.ok, false);
  assert.equal((await observer.getObservation()).ok, false);
  assert.equal(observer.frames.latest(), null);
  assert.equal(observer.elements.latest(), null);
});

test("fresh safe accessibility-only results release secure input without reviving old approvals", async () => {
  const client = Object.assign(new EventEmitter(), {
    isRunning: true,
    isAvailable: () => true,
    snapshot: async () => ({ ok: false, reason: "screen_recording_permission_required" }),
    collectElements: async () => ({ ok: false, held: true, reason: "secure_input" }),
  });
  const observer = new DesktopObserver({ client });
  const before = observer.holdGeneration;
  client.emit("frame", { jpegBase64: "old", elements: [] });
  assert.equal((await observer.getObservation({ forceFresh: true })).held, true);
  assert.equal(observer.frames.latest(), null);
  client.collectElements = async () => ({ ok: true, elements: [], frontmostPid: 17 });
  const fresh = await observer.getObservation();
  assert.equal(fresh.frontmostPid, 17);
  assert.equal(fresh.held, false);
  assert.equal(observer.isGenerationCurrent(before), false);
  assert.equal(observer.isGenerationCurrent(fresh.holdGeneration), true);
  client.collectElements = async () => {
    client.emit("frames_held", { reason: "secure_input" });
    return { ok: true, elements: [] };
  };
  assert.equal((await observer.getObservation()).ok, false);
  assert.equal(observer.framesHeld, true);
});

test("a restarted helper cannot pair reused frame IDs with an old process's controls or approvals", async (t) => {
  const client = Object.assign(new EventEmitter(), {
    isRunning: true,
    isAvailable: () => true,
    configure: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
  });
  const observer = new DesktopObserver({ client });
  const handlers = new Map();
  const ipc = registerDesktopAgentIpc({
    observer,
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    BrowserWindowClass: { getAllWindows: () => [] },
    warmCatalogOnStart: false,
  });
  t.after(() => ipc.dispose());
  await handlers.get("desktop-agent:set-window-active")({ sender: client }, { active: true });
  await observer.configure({ scopedApp: "Notes" });
  const frame = {
    frameId: "f1",
    elementSnapshotId: "e1",
    scopedApp: "Notes",
    scopedPid: 11,
    scopedProcessStart: "a",
    jpegBase64: "old",
    frontmostPid: 11,
    elements: [{ id: 1, name: "draft11" }],
  };
  client.emit("frame", frame);
  const old = await observer.getObservation();
  assert.match(old.elementSummary, /draft11/);
  assert.equal(
    observer.leakGuard.verifyFrame({ ...frame, scopedPid: 22 }).reason,
    "scoped_pid_changed"
  );
  const card = ipc.approvals.createPending({
    step: { type: "key", key: "Enter" },
    mode: "control",
  });
  client.emit("exit", { code: 1 });
  assert.equal(ipc.approvals.size, 0);
  assert.equal((await ipc.approvals.waitForResolution(card.approvalId)).ok, false);
  assert.equal(observer.isGenerationCurrent(old.holdGeneration), false);
  client.emit("frame", {
    ...frame,
    scopedPid: 22,
    scopedProcessStart: "b",
    frontmostPid: 22,
    jpegBase64: "new",
    elements: [{ id: 1, name: "draft22" }],
  });
  const fresh = await observer.getObservation();
  assert.equal(fresh.frame.jpegBase64, "new");
  assert.equal(fresh.frontmostPid, 22);
  assert.match(fresh.elementSummary, /draft22/);
  assert.doesNotMatch(fresh.elementSummary, /draft11/);
  client.emit("frame", {
    scopedApp: "Notes",
    scopedPid: 22,
    frameId: "f2",
    elementSnapshotId: "e2",
    jpegBase64: "later",
  });
  assert.equal((await observer.getObservation()).elements.length, 0);
});

test("an AX-only scope switch recovers from a missing app only on a matching safe response", async () => {
  const client = Object.assign(new EventEmitter(), {
    isRunning: true,
    isAvailable: () => true,
    configure: async () => ({ ok: true }),
    snapshot: async () => ({ ok: false, reason: "screen_recording_permission_required" }),
    collectElements: async () => ({ ok: false, held: true, reason: "scoped_app_not_running" }),
  });
  const observer = new DesktopObserver({ client });
  const held = await observer.getObservation({ scopedApp: "Notes" });
  assert.equal(held.held, true);
  client.collectElements = async () => ({ ok: true, scopedApp: "Notes", elements: [] });
  assert.equal((await observer.getObservation({ scopedApp: "Mail" })).ok, false);
  assert.equal(observer.framesHeld, true);
  client.collectElements = async () => ({
    ok: true,
    scopedApp: "Mail",
    frontmostApp: "Mail",
    elements: [],
  });
  const fresh = await observer.getObservation();
  assert.equal(fresh.ok, true);
  assert.equal(fresh.held, false);
  assert.equal(observer.isGenerationCurrent(held.holdGeneration), false);
});

test("an empty snapshot reply cannot validate an earlier focused window", async () => {
  const client = Object.assign(new EventEmitter(), {
    isRunning: true,
    isAvailable: () => true,
    snapshot: async () => ({ ok: true }),
  });
  const observer = new DesktopObserver({ client });
  client.emit("frame", { jpegBase64: "cached", frontmostApp: "Notes", elements: [] });
  assert.equal((await observer.getObservation()).ok, true);
  assert.equal((await observer.getObservation({ forceFresh: true })).ok, false);
});

test("the app picker keeps the full X11 class and never uses window titles as Windows identities", async () => {
  const { listRunningUserApps } = require("../../src/helpers/desktop/desktopIpc");
  const linux = await listRunningUserApps({
    platform: "linux",
    run: async () => "0x01 0 editor.org.example.Editor host Notes\n0x02 1 app.Editor host Other",
  });
  assert.deepEqual(linux, [{ name: "Editor" }, { name: "org.example.Editor" }]);
  const windows = await listRunningUserApps({
    platform: "win32",
    run: async () =>
      '"chrome.exe","22","","","","","","","Notepad tips"\n"notepad.exe","11","","","","","","","Untitled"',
  });
  assert.deepEqual(windows, [{ name: "chrome" }, { name: "notepad" }]);
});

test("a failed Live abort stops the unresponsive helper and invalidates its observations", async () => {
  const client = new DesktopAgentClient({
    platform: "macos",
    binaryPath: "/mock/helper",
    spawnProcess: () => createMockDaemonChild(),
    pidTracker: { write() {}, clear() {} },
  });
  const observer = new DesktopObserver({ client });
  await client.start();
  client.emit("frame", { jpegBase64: "old", elements: [] });
  assert.ok(observer.frames.latest());
  client.request = async (type) => {
    assert.equal(type, "abort_execution");
    return { ok: false, reason: "request_timeout" };
  };
  assert.equal((await client.abortExecution("live_interrupted")).ok, false);
  assert.equal(client.isRunning, false);
  assert.equal(observer.frames.latest(), null);
});
