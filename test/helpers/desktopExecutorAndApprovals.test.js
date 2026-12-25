const test = require("node:test");
const { before, after } = require("node:test");
const assert = require("node:assert/strict");
const {
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");

before(() => setDesktopControlReleaseOverrideForTests(true));
after(() => setDesktopControlReleaseOverrideForTests(null));
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const { DesktopAgentClient } = require("../../src/helpers/desktop/desktopAgentClient");
const {
  DesktopApprovalLedger,
  DesktopExecutor,
  summarizeDesktopStep,
} = require("../../src/helpers/desktop/desktopExecutor");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const { DesktopObserver } = require("../../src/helpers/desktop/desktopObserver");
const { KillswitchMonitor } = require("../../src/helpers/desktop/killswitchMonitor");

function createMockDaemonSpawner(onCommand) {
  return () => {
    const child = new EventEmitter();
    child.pid = 7310;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();

    const send = (obj) => {
      child.stdout.write(`${JSON.stringify(obj)}\n`);
    };
    child.pushDaemonEvent = send;

    let buf = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) onCommand(JSON.parse(line), send, child);
        idx = buf.indexOf("\n");
      }
    });

    child.stdin.on("end", () => {
      setImmediate(() => child.emit("close", 0, null));
    });
    child.kill = () => {
      setImmediate(() => child.emit("close", 0, "SIGTERM"));
    };

    setImmediate(() => {
      send({
        type: "hello",
        protocol: "desktop-agent-v1",
        platform: "macos",
        pid: child.pid,
      });
    });

    return child;
  };
}

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handle: (channel, fn) => handlers.set(channel, fn),
    invoke: (channel, payload, senderEvent = {}) => {
      const fn = handlers.get(channel);
      assert.ok(fn, `Missing IPC handler for ${channel}`);
      return fn(senderEvent, payload);
    },
  };
}

test("DesktopExecutor enforces guide refusal, preview resolution, disabled elements, password holds, and takeover interruption", async () => {
  let activeChild = null;
  const executedEnvelopes = [];
  let abortedReasons = [];
  let clock = 50_000;

  const spawner = createMockDaemonSpawner((msg, reply, child) => {
    activeChild = child;
    if (msg.type === "configure") {
      reply({ ok: true, reqId: msg.reqId });
      return;
    }
    if (msg.type === "execute_step") {
      executedEnvelopes.push(msg);
      reply({
        ok: true,
        reqId: msg.reqId,
        mechanism: msg.mode === "background" ? "ax_action" : "cgevent_hid",
      });
      return;
    }
    if (msg.type === "abort_execution") {
      abortedReasons.push(msg.reason);
      reply({ ok: true, reqId: msg.reqId });
    }
  });

  const client = new DesktopAgentClient({
    platform: "darwin",
    binaryPath: "/fake/macos-desktop-agent",
    spawnProcess: spawner,
    pidTracker: { write: () => {}, clear: () => {} },
    now: () => clock,
  });
  const observer = new DesktopObserver({ client, platform: "darwin", now: () => clock });
  const killswitch = new KillswitchMonitor();
  const executor = new DesktopExecutor({
    observer,
    launcher: {
      openTarget: async (target, opts) => ({
        ok: true,
        target: { kind: "app", displayName: target, mode: opts.mode },
      }),
    },
    killswitch,
    platform: "darwin",
    now: () => clock,
  });

  await observer.start();
  observer._ingestElements({
    snapshotId: "e1",
    frontmostApp: "Finder",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "New Folder",
        enabled: true,
        bounds: { x: 100, y: 80, width: 90, height: 28 },
        screenBounds: { x: 200, y: 160, width: 90, height: 28 },
      },
      {
        id: 2,
        role: "AXButton",
        name: "Compress",
        enabled: false,
        bounds: { x: 220, y: 80, width: 90, height: 28 },
      },
    ],
  });

  // 1. Guide mode refuses acting UI commands while allowing annotations
  const guideClick = await executor.executeStep({ type: "click", elementId: 1 }, { mode: "guide" });
  assert.equal(guideClick.ok, false);
  assert.equal(guideClick.reason, "guide_mode_refuses_actions");

  const guideRing = await executor.executeStep(
    { type: "ring", elementId: 1, label: "Click here" },
    { mode: "guide" }
  );
  assert.equal(guideRing.ok, true);

  // 2. Disabled and missing elements fail closed before calling native daemon
  const disabledClick = await executor.executeStep(
    { type: "click", elementId: 2 },
    { mode: "control" }
  );
  assert.equal(disabledClick.ok, false);
  assert.equal(disabledClick.reason, "element_disabled");

  const missingClick = await executor.executeStep(
    { type: "click", elementId: 99 },
    { mode: "control" }
  );
  assert.equal(missingClick.ok, false);
  assert.equal(missingClick.reason, "element_not_found");

  // 3. Preview mode resolves target element without invoking native daemon
  const previewClick = await executor.executeStep(
    { type: "click", elementId: 1 },
    { mode: "preview" }
  );
  assert.equal(previewClick.ok, true);
  assert.equal(previewClick.preview, true);
  assert.equal(previewClick.resolvedElement.name, "New Folder");
  assert.equal(executedEnvelopes.length, 0);

  // 4. Background & Control execution round-trip and update lastSyntheticInputAt
  clock = 55_000;
  const bgRes = await executor.executeStep({ type: "click", elementId: 1 }, { mode: "background" });
  assert.equal(bgRes.ok, true);
  assert.equal(bgRes.mechanism, "ax_action");
  assert.equal(executor.lastSyntheticInputAt, 55_000);
  assert.equal(executedEnvelopes.length, 1);
  assert.equal(executedEnvelopes[0].resolvedElement.name, "New Folder");

  // 5. Password hold blocks execution and invalidates prior holdGeneration
  const genBeforeHold = observer.holdGeneration;
  activeChild.pushDaemonEvent({ type: "frames_held", reason: "secure_input" });
  const staleRes = await executor.executeStep(
    { type: "type", text: "hello" },
    { mode: "control", holdGeneration: genBeforeHold }
  );
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.reason, "password_hold_generation_changed");

  // Resume normal frame
  activeChild.pushDaemonEvent({
    type: "frame",
    frameId: "f1",
    width: 1280,
    height: 800,
    jpegBase64: Buffer.from("img").toString("base64"),
  });

  // 6. Human takeover interrupts in-flight wait immediately
  let takeoverEvent = null;
  executor.once("human_takeover", (ev) => {
    takeoverEvent = ev;
  });
  const waitPromise = executor.executeStep({ type: "wait", durationMs: 5000 }, { mode: "control" });
  activeChild.pushDaemonEvent({
    type: "user_event",
    kind: "human_takeover",
    detail: "mouse_move",
  });
  const waitRes = await waitPromise;
  assert.equal(waitRes.ok, false);
  assert.equal(waitRes.reason, "human_takeover");
  assert.equal(takeoverEvent.detail, "mouse_move");

  // Subsequent control steps fail closed until human takeover is cleared for a new user turn
  const blockedByTakeover = await executor.executeStep(
    { type: "click", elementId: 1 },
    { mode: "control" }
  );
  assert.equal(blockedByTakeover.ok, false);
  assert.equal(blockedByTakeover.reason, "human_takeover");
  executor.clearHumanTakeover();

  // 7. Native daemon double-Escape triggers KillswitchMonitor and aborts active execution
  clock = 60_000;
  activeChild.pushDaemonEvent({ type: "user_event", kind: "escape_down" });
  clock = 60_250;
  activeChild.pushDaemonEvent({ type: "user_event", kind: "escape_down" });
  assert.equal(killswitch.stopped, true);
  assert.ok(abortedReasons.includes("emergency_stop"));

  await observer.stop();
});

test("Hardened DesktopApprovalLedger and IPC reject untrusted, clickjacked, synthetic-cooldown, and replayed approvals", async () => {
  let clock = 100_000;
  const executedSteps = [];
  const broadcasts = [];

  const spawner = createMockDaemonSpawner((msg, reply) => {
    if (msg.type === "configure") {
      reply({ ok: true, reqId: msg.reqId });
      return;
    }
    if (msg.type === "snapshot") {
      const { elements, frontmostApp, frontmostBundleId } = observer.elements.latest();
      reply({
        reqId: msg.reqId,
        ok: true,
        frame: {
          frameId: clock,
          elementSnapshotId: clock,
          jpegBase64: "jpeg",
          elements,
          frontmostApp,
          frontmostBundleId,
          windowTitle: "Test window",
        },
      });
      return;
    }
    if (msg.type === "execute_step") {
      executedSteps.push(msg.step);
      reply({ ok: true, reqId: msg.reqId });
    }
  });

  const client = new DesktopAgentClient({
    platform: "darwin",
    binaryPath: "/fake/macos-desktop-agent",
    spawnProcess: spawner,
    pidTracker: { write: () => {}, clear: () => {} },
    now: () => clock,
  });
  const observer = new DesktopObserver({ client, platform: "darwin", now: () => clock });
  await observer.start();
  observer._ingestElements({
    snapshotId: "e1",
    windowTitle: "Test window",
    frontmostApp: "Terminal",
    frontmostBundleId: "com.apple.Terminal",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "Delete Repository",
        enabled: true,
        bounds: { x: 40, y: 40, width: 120, height: 32 },
      },
    ],
  });

  const ipcMain = createFakeIpcMain();
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel, payload) => broadcasts.push({ channel, payload }),
    },
  };

  const desktop = registerDesktopAgentIpc({
    ipcMain,
    BrowserWindowClass: { getAllWindows: () => [fakeWindow] },
    observer,
    warmCatalogOnStart: false,
    now: () => clock,
  });

  assert.equal(
    summarizeDesktopStep(
      { type: "click", elementId: 1 },
      { role: "AXButton", name: "Delete Repository" }
    ),
    'Click on AXButton "Delete Repository"'
  );

  // Destructive button click requires confirmation and mints single-use approvalId
  const execAttempt = await ipcMain.invoke("desktop-agent:execute-step", {
    step: { type: "click", elementId: 1 },
    mode: "control",
    platform: "darwin",
  });
  assert.equal(execAttempt.ok, false);
  assert.equal(execAttempt.reason, "confirmation_required");
  assert.ok(execAttempt.pendingApproval?.approvalId);
  const approvalId = execAttempt.pendingApproval.approvalId;
  assert.equal(
    broadcasts.some((b) => b.channel === "desktop-agent:approval-requested"),
    true
  );
  assert.equal(executedSteps.length, 0);

  // 1. Sub-400ms clickjacking dwell is rejected
  clock = 100_150;
  const tooFast = await ipcMain.invoke("desktop-agent:confirm-approval", {
    approvalId,
    isTrusted: true,
  });
  assert.equal(tooFast.ok, false);
  assert.equal(tooFast.reason, "approval_dwell_too_short");

  // 2. Untrusted DOM click (isTrusted: false) is rejected even after dwell
  clock = 100_600;
  const untrusted = await ipcMain.invoke("desktop-agent:confirm-approval", {
    approvalId,
    isTrusted: false,
  });
  assert.equal(untrusted.ok, false);
  assert.equal(untrusted.reason, "untrusted_gesture_rejected");

  // 3. Approval within 400ms of synthetic input injection is rejected (anti-self-approval)
  desktop.executor.lastSyntheticInputAt = 100_450;
  const selfClick = await ipcMain.invoke("desktop-agent:confirm-approval", {
    approvalId,
    isTrusted: true,
  });
  assert.equal(selfClick.ok, false);
  assert.equal(selfClick.reason, "synthetic_input_cooldown");
  assert.equal(executedSteps.length, 0);

  // 4. Genuine trusted user click after dwell & synthetic cooldown succeeds ONCE
  clock = 101_000;
  const confirmed = await ipcMain.invoke("desktop-agent:confirm-approval", {
    approvalId,
    isTrusted: true,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.approved, true);
  assert.equal(executedSteps.length, 1);

  // 5. Replaying the consumed single-use approvalId fails closed
  clock = 102_000;
  const replayed = await ipcMain.invoke("desktop-agent:confirm-approval", {
    approvalId,
    isTrusted: true,
  });
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, "approval_not_found");
  assert.equal(executedSteps.length, 1);

  // 6. Password hold generation shift invalidates a pending approval
  const secondAttempt = await ipcMain.invoke("desktop-agent:execute-step", {
    step: { type: "click", elementId: 1 },
    mode: "control",
    platform: "darwin",
  });
  const secondId = secondAttempt.pendingApproval.approvalId;
  observer._ingestHold({ reason: "secure_input" });
  observer._ingestFrame({
    frameId: "f2",
    width: 1280,
    height: 800,
    jpegBase64: Buffer.from("img").toString("base64"),
  });
  clock = 103_000;
  const afterHold = await ipcMain.invoke("desktop-agent:confirm-approval", {
    approvalId: secondId,
    isTrusted: true,
  });
  assert.equal(afterHold.ok, false);
  assert.equal(afterHold.reason, "password_hold_generation_changed");

  assert.ok(DesktopApprovalLedger);
  desktop.dispose();
});

test("DesktopApprovalLedger clears prior humanTakeover on physical confirm, enforces element identity continuity, and resolves waitForResolution + expiry", async () => {
  let clock = 200_000;
  const executedEnvelopes = [];
  const expiredEvents = [];

  const spawner = createMockDaemonSpawner((msg, reply) => {
    if (msg.type === "configure") {
      reply({ ok: true, reqId: msg.reqId });
      return;
    }
    if (msg.type === "snapshot") {
      const { elements, frontmostApp, frontmostBundleId } = observer.elements.latest();
      reply({
        reqId: msg.reqId,
        ok: true,
        frame: {
          frameId: clock,
          elementSnapshotId: clock,
          jpegBase64: "jpeg",
          elements,
          frontmostApp,
          frontmostBundleId,
          windowTitle: "Test window",
        },
      });
      return;
    }
    if (msg.type === "execute_step") {
      executedEnvelopes.push(msg);
      reply({ ok: true, reqId: msg.reqId, mechanism: "cgevent_hid" });
    }
  });

  const client = new DesktopAgentClient({
    platform: "darwin",
    binaryPath: "/fake/macos-desktop-agent",
    spawnProcess: spawner,
    pidTracker: { write: () => {}, clear: () => {} },
    now: () => clock,
  });
  const observer = new DesktopObserver({ client, platform: "darwin", now: () => clock });
  await observer.start();
  observer._ingestElements({
    snapshotId: "e1",
    windowTitle: "Test window",
    frontmostApp: "Finder",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "Empty Trash",
        enabled: true,
        bounds: { x: 50, y: 50, width: 100, height: 30 },
      },
    ],
  });

  const killswitch = new KillswitchMonitor();
  const executor = new DesktopExecutor({
    observer,
    launcher: { openTarget: async () => ({ ok: true }) },
    killswitch,
    platform: "darwin",
    now: () => clock,
  });
  const ledger = new DesktopApprovalLedger({
    executor,
    observer,
    killswitch,
    ttlMs: 40,
    onExpired: (ev) => expiredEvents.push(ev),
    now: () => clock,
  });

  // 1. Moving the physical mouse to click Approve (which may have latched humanTakeoverActive)
  //    is cleared by a verified physical click on Approve.
  executor.humanTakeoverActive = true;
  const pending1 = ledger.createPending({
    step: { type: "click", elementId: 1 },
    verdict: { decision: "confirm", category: "destructive", reason: "Destructive" },
    mode: "control",
    platform: "darwin",
    resolvedElement: observer.elements.latest().byId.get(1),
  });
  const wait1 = ledger.waitForResolution(pending1.approvalId, { timeoutMs: 5000 });
  clock += 500;
  // Reset ttl check by keeping clock within ttlMs for a longer-TTL ledger check below; first verify expiry:
  const expiredConfirm = await ledger.confirm(pending1.approvalId, { isTrusted: true });
  assert.equal(expiredConfirm.ok, false);
  assert.equal(expiredConfirm.reason, "approval_expired");
  const waitedExpired = await wait1;
  assert.equal(waitedExpired.status, "failed");
  assert.equal(waitedExpired.reason, "approval_expired");

  // 2. Real TTL timer auto-expires idle approval and invokes onExpired
  const timerLedger = new DesktopApprovalLedger({
    executor,
    observer,
    killswitch,
    ttlMs: 25,
    onExpired: (ev) => expiredEvents.push(ev),
  });
  const timedPending = timerLedger.createPending({
    step: { type: "click", elementId: 1 },
    verdict: { decision: "confirm", category: "destructive", reason: "Destructive" },
  });
  const timedResolution = await timerLedger.waitForResolution(timedPending.approvalId, {
    timeoutMs: 1000,
  });
  assert.equal(timedResolution.reason, "approval_expired");
  assert.ok(expiredEvents.some((e) => e.approvalId === timedPending.approvalId));

  // 3. Normal-TTL ledger clears humanTakeoverActive on physical confirm, then rejects element identity swap
  const normalLedger = new DesktopApprovalLedger({
    executor,
    observer,
    killswitch,
    now: () => clock,
  });
  executor.humanTakeoverActive = true;
  const pending2 = normalLedger.createPending({
    step: { type: "click", elementId: 1 },
    verdict: { decision: "confirm", category: "destructive", reason: "Destructive" },
    mode: "control",
    platform: "darwin",
    resolvedElement: observer.elements.latest().byId.get(1),
  });
  const wait2 = normalLedger.waitForResolution(pending2.approvalId);
  clock += 600;
  const okConfirm = await normalLedger.confirm(pending2.approvalId, { isTrusted: true });
  assert.equal(okConfirm.ok, true);
  assert.equal(executor.humanTakeoverActive, false);
  assert.equal((await wait2).status, "approved");

  // 4. If element #1 mutates to a different button before confirm, execution fails closed
  const pending3 = normalLedger.createPending({
    step: { type: "click", elementId: 1 },
    verdict: { decision: "confirm", category: "destructive", reason: "Destructive" },
    mode: "control",
    platform: "darwin",
    resolvedElement: observer.elements.latest().byId.get(1),
  });
  observer._ingestElements({
    snapshotId: "e2",
    windowTitle: "Test window",
    frontmostApp: "Finder",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "Format Disk",
        enabled: true,
        bounds: { x: 50, y: 50, width: 100, height: 30 },
      },
    ],
  });
  clock += 600;
  const swappedConfirm = await normalLedger.confirm(pending3.approvalId, { isTrusted: true });
  assert.equal(swappedConfirm.ok, false);
  assert.equal(swappedConfirm.reason, "element_identity_changed");

  executor.destroy();
  await observer.stop();
});

test("evaluate-instant forwards live DIP viewport + monitorBounds and enforces focused password-field safety", async () => {
  let clock = 300_000;
  const executedEnvelopes = [];

  const spawner = createMockDaemonSpawner((msg, reply) => {
    if (msg.type === "configure") {
      reply({ ok: true, reqId: msg.reqId });
      return;
    }
    if (msg.type === "execute_step") {
      executedEnvelopes.push(msg);
      reply({ ok: true, reqId: msg.reqId, mechanism: "cgevent_hid" });
    }
  });

  const client = new DesktopAgentClient({
    platform: "darwin",
    binaryPath: "/fake/macos-desktop-agent",
    spawnProcess: spawner,
    pidTracker: { write: () => {}, clear: () => {} },
    now: () => clock,
  });
  const observer = new DesktopObserver({ client, platform: "darwin", now: () => clock });
  await observer.start();
  // Observer holds a 1280x800 downscaled frame from Monitor 1, while live cursor is on Monitor 2 (1728x1117 DIP)
  observer._ingestFrame({
    frameId: "f1",
    width: 1280,
    height: 800,
    displayId: 1,
    monitorBounds: { x: 0, y: 0, width: 1440, height: 900 },
    jpegBase64: Buffer.from("img").toString("base64"),
  });

  const ipcMain = createFakeIpcMain();
  const desktop = registerDesktopAgentIpc({
    ipcMain,
    BrowserWindowClass: { getAllWindows: () => [] },
    screenApi: {
      getCursorScreenPoint: () => ({ x: 2228, y: 400 }),
      getDisplayNearestPoint: () => ({
        id: 2,
        bounds: { x: 1728, y: 0, width: 1728, height: 1117 },
      }),
    },
    observer,
    warmCatalogOnStart: false,
    now: () => clock,
  });

  const clickInstant = await ipcMain.invoke("desktop-agent:evaluate-instant", {
    text: "click",
    mode: "control",
    platform: "darwin",
  });
  assert.equal(clickInstant.matched, true);
  assert.equal(clickInstant.executed, true);
  assert.equal(executedEnvelopes.length, 1);
  assert.equal(executedEnvelopes[0].frameWidth, 1728);
  assert.equal(executedEnvelopes[0].frameHeight, 1117);
  assert.equal(executedEnvelopes[0].displayId, 2);
  assert.deepEqual(executedEnvelopes[0].monitorBounds, {
    x: 1728,
    y: 0,
    width: 1728,
    height: 1117,
  });
  assert.deepEqual(executedEnvelopes[0].step, {
    type: "click",
    x: 500,
    y: 400,
  });

  // Focused sensitive PIN/password field in observer blocks instant typing without confirmation
  observer._ingestElements({
    snapshotId: "e3",
    frontmostApp: "System Settings",
    focusedElementId: 7,
    elements: [
      {
        id: 7,
        role: "AXTextField",
        name: "Enter Passcode",
        enabled: true,
        focused: true,
        bounds: { x: 100, y: 100, width: 160, height: 28 },
      },
    ],
  });
  const blockedType = await ipcMain.invoke("desktop-agent:evaluate-instant", {
    text: "type 1234",
    mode: "control",
    platform: "darwin",
  });
  assert.equal(blockedType.matched, true);
  assert.equal(blockedType.executed, false);
  assert.equal(blockedType.executionReason, "confirmation_required");

  desktop.dispose();
  await observer.stop();
});

test(
  "Live macos-desktop-agent binary advertises executor features, passes native self-tests, and handles abort_execution",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const binPath = path.resolve(__dirname, "..", "..", "resources", "bin", "macos-desktop-agent");
    if (!fs.existsSync(binPath)) {
      t.skip("macos-desktop-agent binary not compiled");
      return;
    }

    const client = new DesktopAgentClient({
      platform: "darwin",
      binaryPath: binPath,
      pidTracker: { write: () => {}, clear: () => {} },
    });

    const caps = await client.probeCapabilities();
    assert.equal(caps.ok, true);
    assert.ok(caps.capabilities.features.includes("background_exec"));
    assert.ok(caps.capabilities.features.includes("control_exec"));
    assert.ok(caps.capabilities.features.includes("takeover_tap"));

    const selfTest = await client.runSelfTest();
    assert.equal(selfTest.ok, true);
    assert.ok(selfTest.testsPassed >= 8);

    const started = await client.start();
    assert.equal(started.ok, true);

    const abortReply = await client.abortExecution("test_abort");
    assert.equal(abortReply.ok, true);

    await client.stop();
  }
);
