const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { DesktopActionRunner } = require("../../src/helpers/desktop/desktopActionRunner");
const {
  LinuxAppCatalog,
  parseDesktopEntryContent,
} = require("../../src/helpers/desktop/appCatalogLinux");
const { DesktopAppLauncher } = require("../../src/helpers/desktop/appLauncher");
const {
  binaryNameForPlatform,
  resolveDesktopAgentBinary,
} = require("../../src/helpers/desktop/desktopAgentClient");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const {
  DesktopRoutinesStore,
  extractRoutineParameters,
  instantiateRoutineSteps,
  sanitizeRoutineStepsForStorage,
} = require("../../src/helpers/desktop/desktopRoutinesStore");
const {
  MultimodalLiveDesktopTransport,
  buildMultimodalLiveUrl,
  isAllowedLiveEndpointUrl,
  verifyLiveStepGrounding,
} = require("../../src/helpers/desktop/multimodalLiveTransport");
const { createDesktopActionTool } = require("../../src/services/tools/desktopActionTool.ts");
const { useDesktopModeStore } = require("../../src/stores/desktopModeStore.ts");
const {
  float32FrameToPcm16Base64,
  float32FramesToPcm16Base64,
  parseLiveAudioSampleRate,
  pcm16Base64ToFloat32,
} = require("../../src/services/voice/desktopLiveCallAdapter.ts");

class FakeWebSocket extends EventEmitter {
  constructor(url, protocols) {
    super();
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  receiveJson(obj) {
    this.emit("message", Buffer.from(JSON.stringify(obj), "utf8"));
  }

  close(code = 1000, reason = "") {
    this.closed = true;
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason, "utf8"));
  }
}

function createFakeObserver({ elements = [], framesHeld = false } = {}) {
  const emitter = new EventEmitter();
  const byId = new Map(elements.map((el) => [el.id, el]));
  const latestFrame = {
    frameId: "f1",
    width: 1280,
    height: 720,
    holdGeneration: 1,
    jpegBase64: Buffer.from("fake-jpeg").toString("base64"),
    changedTiles: [1],
    busyTiles: [],
    suppressedBusyChurn: false,
  };
  return Object.assign(emitter, {
    framesHeld,
    holdGeneration: 1,
    isGenerationCurrent: (gen) => gen === 1 && !emitter.framesHeld,
    client: Object.assign(new EventEmitter(), {
      isAvailable: () => false,
      isRunning: false,
      invoke: async () => ({ ok: true }),
    }),
    frames: {
      latest: () => latestFrame,
      getById: (id) => (id === "f1" ? latestFrame : null),
    },
    elements: {
      latest: () => ({
        snapshotId: "e1",
        frontmostApp: "Notes",
        frontmostBundleId: "com.apple.Notes",
        elements,
        byId,
      }),
    },
    start: async () => ({ ok: true }),
    stop: async () => ({ ok: true }),
    configure: async () => ({ ok: true }),
    getObservation: async () => {
      const snap = emitter.elements.latest();
      return {
        ok: true,
        frame: latestFrame,
        elements: snap.elements,
        frontmostApp: snap.frontmostApp,
        frontmostBundleId: snap.frontmostBundleId,
        holdGeneration: 1,
      };
    },
  });
}

test("verifyLiveStepGrounding snaps within 16 px, blocks ungrounded raw coordinates, and permits inspected crop rects", () => {
  const elements = [
    {
      id: 7,
      role: "Button",
      name: "New Note",
      enabled: true,
      bounds: { x: 100, y: 200, width: 80, height: 32 },
    },
  ];

  // 1. Within 16 px of element #7 -> snaps cleanly to elementId: 7
  const snapped = verifyLiveStepGrounding(
    { type: "click", x: 90, y: 210 },
    { elements, frameWidth: 1280, frameHeight: 720 }
  );
  assert.equal(snapped.grounded, true);
  assert.equal(snapped.snappedElementId, 7);
  assert.deepEqual(snapped.step, { type: "click", elementId: 7 });

  // 2. Far away raw coordinate (> 16 px) -> refused with suggestedInspectRect
  const refused = verifyLiveStepGrounding(
    { type: "click", x: 640, y: 400 },
    { elements, frameWidth: 1280, frameHeight: 720 }
  );
  assert.equal(refused.grounded, false);
  assert.equal(refused.reason, "live_coordinate_ungrounded");
  assert.ok(refused.suggestedInspectRect);
  assert.ok(refused.suggestedInspectRect.width > 0);

  // 3. Same coordinate after inspect verifies that region -> allowed (and not hijacked by nearby element)
  const afterInspect = verifyLiveStepGrounding(
    { type: "click", x: 640, y: 400 },
    {
      elements,
      verifiedInspectRects: [refused.suggestedInspectRect],
      frameWidth: 1280,
      frameHeight: 800,
    }
  );
  assert.equal(afterInspect.grounded, true);
  assert.equal(afterInspect.verifiedByInspect, true);
  assert.deepEqual(afterInspect.step, { type: "click", x: 640, y: 400 });

  // 4. Fail closed when elements list is empty (elementId cannot slip through unverified)
  assert.equal(
    verifyLiveStepGrounding({ type: "click", elementId: 1 }, { elements: [] }).reason,
    "element_not_found"
  );

  // 5. Scroll with ungrounded raw coordinates is also gated by grounding guard
  assert.equal(
    verifyLiveStepGrounding(
      { type: "scroll", x: 700, y: 500, deltaX: 0, deltaY: 240 },
      { elements }
    ).reason,
    "live_coordinate_ungrounded"
  );
});

test("MultimodalLiveDesktopTransport enforces endpoint allowlist, subprotocol validation, frame holds, grounding guard, and barge-in", async () => {
  assert.equal(isAllowedLiveEndpointUrl("wss://generativelanguage.googleapis.com/ws/foo"), true);
  assert.equal(isAllowedLiveEndpointUrl("ws://127.0.0.1:8787/live"), false);
  assert.equal(isAllowedLiveEndpointUrl("ws://127.0.0.1:8787/live", { allowLoopback: true }), true);
  assert.equal(isAllowedLiveEndpointUrl("wss://openwhispr-gemini-evil.a.run.app/ws"), false);
  assert.equal(isAllowedLiveEndpointUrl("wss://evil.example.com/ws"), false);
  assert.throws(() => buildMultimodalLiveUrl({ gatewayUrl: "wss://evil.example.com/ws" }));

  let clock = 1_000;
  let socketInstance = null;
  const executed = [];
  const observer = createFakeObserver({
    elements: [
      {
        id: 3,
        role: "Button",
        name: "Archive",
        enabled: true,
        bounds: { x: 40, y: 50, width: 60, height: 28 },
      },
    ],
  });

  const runner = {
    inspectRegion(rect) {
      return {
        ok: true,
        width: rect.width,
        height: rect.height,
        cropRect: rect,
        jpegBase64: Buffer.from("zoomed-crop").toString("base64"),
      };
    },
    async runStreamedBatch({ streamSource }) {
      executed.push(...streamSource);
      return {
        ok: true,
        status: "completed",
        executedSteps: streamSource,
      };
    },
  };

  const transport = new MultimodalLiveDesktopTransport({
    observer,
    actionRunner: runner,
    allowLoopbackGateway: true,
    createSocket: (url, protocols, options) => {
      assert.equal(options?.followRedirects, false);
      socketInstance = new FakeWebSocket(url, protocols);
      queueMicrotask(() => {
        socketInstance.open();
        socketInstance.receiveJson({ setupComplete: {} });
      });
      return socketInstance;
    },
    now: () => clock,
  });

  // Plain-object subprotocol parameter confusion and Assist mode are rejected before socket creation
  await assert.rejects(() =>
    transport.connect({
      gatewayUrl: "ws://127.0.0.1:9123/live",
      protocols: { socketPath: "/tmp/evil.sock" },
    })
  );
  await assert.rejects(
    () =>
      transport.connect({
        gatewayUrl: "ws://127.0.0.1:9123/live",
        mode: "assist",
      }),
    /non-Assist mode/
  );

  const audioEvents = [];
  let interruptedCount = 0;
  transport.on("audio", (ev) => audioEvents.push(ev));
  transport.on("interrupted", () => {
    interruptedCount += 1;
  });

  await transport.connect({
    gatewayUrl: "ws://127.0.0.1:9123/live",
    mode: "control",
    platform: "macos",
  });
  assert.equal(transport.connected, true);
  assert.ok(socketInstance.sent[0].setup);

  // Audio chunk streams out
  assert.equal(transport.sendAudioPcm16(Buffer.from([1, 2, 3, 4]), 16000), true);

  // Held frames and suppressed busy-churn frames are never streamed
  observer.framesHeld = true;
  assert.equal(
    transport.sendMaskedFrame({ frameId: "f_held", jpegBase64: "abc", holdGeneration: 1 }),
    false
  );
  observer.framesHeld = false;
  assert.equal(
    transport.sendMaskedFrame({
      frameId: "f_busy",
      jpegBase64: "abc",
      holdGeneration: 1,
      suppressedBusyChurn: true,
    }),
    false
  );
  clock += 1500;
  assert.equal(
    transport.sendMaskedFrame({ frameId: "f_ok", jpegBase64: "YWJj", holdGeneration: 1 }),
    true
  );

  // Ungrounded raw coordinate tool call is rejected by grounding guard
  await transport._handleServerMessage({
    toolCall: {
      functionCalls: [
        {
          id: "c1",
          name: "desktop_execute_step",
          args: { stepJson: JSON.stringify({ type: "click", x: 900, y: 500 }) },
        },
      ],
    },
  });
  const ungroundedReply = socketInstance.sent[socketInstance.sent.length - 1];
  assert.equal(
    ungroundedReply.toolResponse.functionResponses[0].response.reason,
    "live_coordinate_ungrounded"
  );
  assert.equal(executed.length, 0);

  // Inspecting the region then clicking inside it succeeds
  const suggested = ungroundedReply.toolResponse.functionResponses[0].response.suggestedInspectRect;
  await transport._handleServerMessage({
    toolCall: {
      functionCalls: [{ id: "c2", name: "desktop_inspect_region", args: suggested }],
    },
  });
  const inspectReply = socketInstance.sent[socketInstance.sent.length - 1];
  assert.match(
    inspectReply.toolResponse.functionResponses[0].response.coordinateHint,
    /Add x \+ \d+ and y \+ \d+/
  );
  await transport._handleServerMessage({
    toolCall: {
      functionCalls: [
        {
          id: "c3",
          name: "desktop_execute_step",
          args: { stepJson: JSON.stringify({ type: "click", x: 900, y: 500 }) },
        },
      ],
    },
  });
  assert.equal(executed.length, 1);
  assert.deepEqual(executed[0], { type: "click", x: 900, y: 500 });

  // Server audio + barge-in interruption clears verified inspect rects
  await transport._handleServerMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }],
      },
    },
  });
  assert.equal(audioEvents.length, 1);
  await transport._handleServerMessage({
    serverContent: { interrupted: true },
  });
  assert.equal(interruptedCount, 1);
  assert.equal(transport.verifiedInspectRects.length, 0);

  // 8.5-minute session rotation flag
  clock += 9 * 60 * 1000;
  assert.equal(transport.isSessionRotationDue, true);

  await transport.disconnect();
  assert.equal(transport.connected, false);
});

test("DesktopRoutinesStore refuses password/held/secret steps and re-evaluates parameterized replays through DesktopSafetyGate", async () => {
  // Privacy refusals
  assert.equal(
    sanitizeRoutineStepsForStorage([
      { step: { type: "type", text: "hunter2" }, meta: { framesHeld: true } },
    ]).reason,
    "secret_step_refused"
  );
  assert.equal(
    sanitizeRoutineStepsForStorage([
      {
        step: { type: "type", text: "123456" },
        meta: { targetLabel: "2FA Verification Code" },
      },
    ]).reason,
    "secret_step_refused"
  );
  assert.equal(
    sanitizeRoutineStepsForStorage([
      { type: "type", text: "sk-proj-abcdefghijklmnopqrstuvwxyz123456" },
    ]).reason,
    "secret_step_refused"
  );

  const store = new DesktopRoutinesStore({ dbPath: ":memory:" });
  const saved = store.saveRoutine({
    accountId: "acct_1",
    name: "Run Project Command",
    description: "Types a parameterized command",
    platform: "macos",
    steps: [
      { type: "click", elementId: 1 },
      { type: "type", text: "{{cmd}}", submit: true },
    ],
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.routine.parameters, ["cmd"]);
  assert.deepEqual(extractRoutineParameters([{ type: "type", text: "Hello {{person}}" }]), [
    "person",
  ]);

  // Account isolation & cross-account ID overwrite prevention
  assert.equal(store.listRoutines({ accountId: "acct_1" }).length, 1);
  assert.equal(store.listRoutines({ accountId: "acct_2" }).length, 0);
  const hijackAttempt = store.saveRoutine({
    id: saved.routine.id,
    accountId: "acct_2",
    name: "Hijack",
    steps: [{ type: "open", target: "Downloads" }],
  });
  assert.equal(hijackAttempt.ok, false);
  assert.equal(hijackAttempt.reason, "routine_id_conflict");

  // Duplicate folded routine name under a different explicit ID is rejected
  const duplicateNameConflict = store.saveRoutine({
    id: "rtn_explicit_other",
    accountId: "acct_1",
    name: "  run project command ",
    steps: [{ type: "open", target: "Downloads" }],
  });
  assert.equal(duplicateNameConflict.ok, false);
  assert.equal(duplicateNameConflict.reason, "routine_name_conflict");

  // Target identity continuity: prevents mis-clicking after UI layout shifts and rebinds unique shifts
  const verifiedSave = store.saveRoutine({
    accountId: "acct_1",
    name: "Archive Selected Note",
    platform: "macos",
    steps: [
      {
        step: { type: "click", elementId: 7 },
        meta: { targetElement: { id: 7, role: "AXButton", name: "Archive" } },
      },
    ],
  });
  assert.equal(verifiedSave.ok, true);
  assert.equal(verifiedSave.routine.steps[0].expectedRole, "AXButton");
  assert.equal(verifiedSave.routine.steps[0].expectedName, "Archive");

  // When #7 turned into "Delete" and no "Archive" exists -> fails closed with routine_target_changed
  const shiftedDangerObserver = createFakeObserver({
    elements: [
      {
        id: 7,
        role: "AXButton",
        name: "Delete",
        enabled: true,
        bounds: { x: 20, y: 20, width: 60, height: 24 },
      },
    ],
  });
  const shiftedDangerRunner = new DesktopActionRunner({
    observer: shiftedDangerObserver,
    executor: { executeStep: async () => ({ ok: true }) },
  });
  const blockedMismatch = await store.replayRoutine("Archive Selected Note", {
    accountId: "acct_1",
    actionRunner: shiftedDangerRunner,
    mode: "control",
  });
  assert.equal(blockedMismatch.ok, false);
  assert.equal(blockedMismatch.status, "routine_target_changed");

  // When #7 became "Pin" and "Archive" uniquely shifted to #8 -> rebinds safely to #8
  const reboundSteps = [];
  const shiftedSafeObserver = createFakeObserver({
    elements: [
      {
        id: 7,
        role: "AXButton",
        name: "Pin",
        enabled: true,
        bounds: { x: 20, y: 20, width: 60, height: 24 },
      },
      {
        id: 8,
        role: "AXButton",
        name: "Archive",
        enabled: true,
        bounds: { x: 90, y: 20, width: 60, height: 24 },
      },
    ],
  });
  const shiftedSafeRunner = new DesktopActionRunner({
    observer: shiftedSafeObserver,
    executor: {
      executeStep: async (step) => {
        reboundSteps.push(step);
        return { ok: true, mechanism: "test" };
      },
    },
  });
  const reboundReplay = await store.replayRoutine("Archive Selected Note", {
    accountId: "acct_1",
    actionRunner: shiftedSafeRunner,
    mode: "control",
  });
  assert.equal(reboundReplay.ok, true);
  assert.equal(reboundSteps.length, 1);
  assert.equal(reboundSteps[0].elementId, 8);

  // Numeric parameter coercion works cleanly while control-character injection is rejected
  const numSub = instantiateRoutineSteps(saved.routine, { cmd: 42 });
  assert.equal(numSub.ok, true);
  assert.equal(numSub.steps[1].text, "42");

  // Control-character injection rejected
  const badSub = instantiateRoutineSteps(saved.routine, { cmd: "ls\nrm -rf /" });
  assert.equal(badSub.ok, false);
  assert.equal(badSub.reason, "parameter_control_chars_rejected");

  // Replay re-evaluates through real DesktopActionRunner + DesktopSafetyGate!
  const observer = createFakeObserver({
    elements: [
      {
        id: 1,
        role: "AXTextArea",
        name: "Shell Input",
        enabled: true,
        bounds: { x: 10, y: 10, width: 400, height: 200 },
      },
    ],
  });
  // Simulate Terminal being the active app so destructive command triggers safety gate
  observer.elements.latest = () => ({
    snapshotId: "e1",
    frontmostApp: "Terminal",
    frontmostBundleId: "com.apple.Terminal",
    elements: [
      {
        id: 1,
        role: "AXTextArea",
        name: "Shell Input",
        enabled: true,
        bounds: { x: 10, y: 10, width: 400, height: 200 },
      },
    ],
    byId: new Map([
      [
        1,
        {
          id: 1,
          role: "AXTextArea",
          name: "Shell Input",
          enabled: true,
          bounds: { x: 10, y: 10, width: 400, height: 200 },
        },
      ],
    ]),
  });

  const executedLive = [];
  const approvalsCreated = [];
  const runner = new DesktopActionRunner({
    observer,
    executor: {
      executeStep: async (step) => {
        executedLive.push(step);
        return { ok: true, mechanism: "test" };
      },
    },
    approvals: {
      createPending: (entry) => {
        const pending = { approvalId: "ap_1", ...entry };
        approvalsCreated.push(pending);
        return pending;
      },
    },
  });

  const dangerousReplay = await store.replayRoutine("Run Project Command", {
    accountId: "acct_1",
    actionRunner: runner,
    mode: "control",
    parameters: { cmd: "rm -rf ~/Documents/important" },
  });
  assert.equal(dangerousReplay.ok, false);
  assert.ok(
    dangerousReplay.status === "confirmation_required" || dangerousReplay.status === "denied"
  );
  // The dangerous `type` step was NOT executed without safety gate approval!
  assert.equal(
    executedLive.some((s) => s.type === "type"),
    false
  );

  store.close();
});

test("desktopLiveCallAdapter converts Float32 <-> PCM16 base64 (single and batched) and parses sample rates", () => {
  const input = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const b64 = float32FrameToPcm16Base64(input);
  const decoded = pcm16Base64ToFloat32(b64);
  assert.equal(decoded.length, input.length);
  for (let i = 0; i < input.length; i += 1) {
    assert.ok(Math.abs(decoded[i] - input[i]) < 0.001);
  }
  const batchedB64 = float32FramesToPcm16Base64([
    new Float32Array([0.25, -0.25]),
    new Float32Array([0.75, -0.75]),
  ]);
  const decodedBatch = pcm16Base64ToFloat32(batchedB64);
  assert.equal(decodedBatch.length, 4);
  assert.ok(Math.abs(decodedBatch[0] - 0.25) < 0.001);
  assert.ok(Math.abs(decodedBatch[2] - 0.75) < 0.001);
  assert.equal(parseLiveAudioSampleRate("audio/pcm;rate=24000"), 24000);
  assert.equal(parseLiveAudioSampleRate("audio/pcm;rate=16000"), 16000);
  assert.equal(parseLiveAudioSampleRate(undefined), 24000);
});

test("registerDesktopAgentIpc wires routines and disconnects live sessions on double-Escape killswitch or policy revocation", async () => {
  const handlers = new Map();
  const fakeIpcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  let policyEnabled = true;
  let disconnectCalls = 0;
  const fakeLiveTransport = Object.assign(new EventEmitter(), {
    connected: false,
    mode: "control",
    scopedApp: null,
    isSessionRotationDue: false,
    async connect({ mode, scopedApp }) {
      this.connected = true;
      this.mode = mode;
      this.scopedApp = scopedApp;
      return { ok: true };
    },
    async disconnect() {
      disconnectCalls += 1;
      this.connected = false;
      return { ok: true };
    },
    sendAudioPcm16() {
      return true;
    },
  });

  const fakeObserver = createFakeObserver({
    elements: [
      {
        id: 4,
        role: "AXTextField",
        subrole: "AXSecureTextField",
        name: "Password",
        enabled: true,
        bounds: { x: 100, y: 120, width: 220, height: 28 },
      },
      {
        id: 5,
        role: "AXButton",
        name: "Sign In",
        enabled: true,
        bounds: { x: 100, y: 160, width: 100, height: 28 },
      },
    ],
  });

  let clock = 10_000;
  const reg = registerDesktopAgentIpc({
    ipcMain: fakeIpcMain,
    BrowserWindowClass: { getAllWindows: () => [] },
    warmCatalogOnStart: false,
    autoStartObserver: false,
    observer: fakeObserver,
    routinesDbPath: ":memory:",
    liveTransport: fakeLiveTransport,
    getPolicySnapshot: () =>
      policyEnabled
        ? { success: true, status: "unmanaged", managed: false, policy: null }
        : {
            success: true,
            status: "managed",
            managed: true,
            policy: { features: { desktopControlEnabled: false } },
          },
    now: () => clock,
  });

  const senderEmitter = new EventEmitter();
  senderEmitter.id = 1;
  senderEmitter.send = () => {};
  const ev = { sender: senderEmitter };

  // Saving a routine targeting a password element by elementId is refused via observer enrichment
  const passwordRoutineRefused = await handlers.get("desktop-agent:save-routine")(ev, {
    name: "Login Routine",
    steps: [{ type: "type", elementId: 4, text: "welcome123" }],
  });
  assert.equal(passwordRoutineRefused.ok, false);
  assert.equal(passwordRoutineRefused.reason, "secret_step_refused");

  // Saving any routine while framesHeld is active is refused
  fakeObserver.framesHeld = true;
  const heldRoutineRefused = await handlers.get("desktop-agent:save-routine")(ev, {
    name: "While Held",
    steps: [{ type: "click", elementId: 5 }],
  });
  assert.equal(heldRoutineRefused.ok, false);
  assert.equal(heldRoutineRefused.reason, "secret_step_refused");
  fakeObserver.framesHeld = false;

  const saveRes = await handlers.get("desktop-agent:save-routine")(ev, {
    name: "Open Downloads",
    steps: [{ type: "open", target: "Downloads" }],
  });
  assert.equal(saveRes.ok, true);

  const listRes = await handlers.get("desktop-agent:list-routines")(ev, {});
  assert.equal(listRes.ok, true);
  assert.equal(listRes.routines.length, 1);

  // Assist mode refuses starting live desktop control sessions; switching back to Assist disconnects
  const assistRefused = await handlers.get("desktop-agent:start-live-session")(ev, {
    gatewayUrl: "ws://127.0.0.1:9999/live",
    mode: "assist",
  });
  assert.equal(assistRefused.ok, false);
  assert.equal(assistRefused.reason, "assist_mode_active");

  const startLive = await handlers.get("desktop-agent:start-live-session")(ev, {
    gatewayUrl: "ws://127.0.0.1:9999/live",
    mode: "control",
  });
  assert.equal(startLive.ok, true);
  assert.equal(fakeLiveTransport.connected, true);

  await handlers.get("desktop-agent:set-mode")(ev, { mode: "assist" });
  assert.equal(fakeLiveTransport.connected, false);
  assert.equal(disconnectCalls, 1);

  const stale = await handlers.get("desktop-agent:start-live-session")(ev, { mode: "control" });
  assert.equal(stale.ok, false);
  await handlers.get("desktop-agent:set-mode")(ev, { mode: "control" });
  await handlers.get("desktop-agent:start-live-session")(ev, {
    gatewayUrl: "ws://127.0.0.1:9999/live",
    mode: "control",
  });
  assert.equal(fakeLiveTransport.connected, true);

  // Double-Escape emergency stop immediately disconnects live multimodal stream
  await handlers.get("desktop-agent:report-escape")(ev);
  clock += 200;
  await handlers.get("desktop-agent:report-escape")(ev);
  assert.equal(fakeLiveTransport.connected, false);
  assert.equal(disconnectCalls, 2);

  // Reset killswitch, reconnect, then revoke policy -> sending audio disconnects immediately
  await handlers.get("desktop-agent:reset-killswitch")(ev);
  await handlers.get("desktop-agent:start-live-session")(ev, {
    gatewayUrl: "ws://127.0.0.1:9999/live",
    mode: "control",
  });
  assert.equal(fakeLiveTransport.connected, true);
  policyEnabled = false;
  const audioBlocked = await handlers.get("desktop-agent:send-live-audio")(ev, {
    pcmBase64: Buffer.from([1, 2]).toString("base64"),
  });
  assert.equal(audioBlocked.ok, false);
  assert.equal(audioBlocked.reason, "policy_blocked");
  assert.equal(fakeLiveTransport.connected, false);

  // Re-enable policy, start live session, and destroy renderer sender -> auto-disconnects
  policyEnabled = true;
  await handlers.get("desktop-agent:set-mode")(ev, { mode: "control" });
  await handlers.get("desktop-agent:start-live-session")(ev, {
    gatewayUrl: "ws://127.0.0.1:9999/live",
    mode: "control",
  });
  assert.equal(fakeLiveTransport.connected, true);
  senderEmitter.emit("destroyed");
  assert.equal(fakeLiveTransport.connected, false);

  reg.dispose();
});

test("LinuxAppCatalog and DesktopAppLauncher resolve XDG .desktop apps, user folders, and URLs while rejecting shell wrappers", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ow-linux-apps-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const appsDir = path.join(tmpDir, "applications");
  const binDir = path.join(tmpDir, "bin");
  const homeDir = path.join(tmpDir, "home");
  const configDir = path.join(homeDir, ".config");
  const downloadsDir = path.join(homeDir, "MyDownloads");
  fs.mkdirSync(appsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });

  const firefoxBin = path.join(binDir, "firefox");
  fs.writeFileSync(firefoxBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(appsDir, "org.mozilla.firefox.desktop"),
    [
      "[Desktop Entry]",
      "Type=Application",
      "Name=Firefox Web Browser",
      "GenericName=Web Browser",
      `Exec="${firefoxBin}" %u --new-window`,
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(appsDir, "hidden.desktop"),
    [
      "[Desktop Entry]",
      "Type=Application",
      "Name=Hidden Utility",
      "NoDisplay=true",
      `Exec=${firefoxBin}`,
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(appsDir, "shell-wrap.desktop"),
    ["[Desktop Entry]", "Type=Application", "Name=Dangerous Wrapper", "Exec=sh -c 'rm -rf /'"].join(
      "\n"
    )
  );
  fs.writeFileSync(
    path.join(configDir, "user-dirs.dirs"),
    'XDG_DOWNLOAD_DIR="$HOME/MyDownloads"\n'
  );

  assert.equal(
    parseDesktopEntryContent(
      "[Desktop Entry]\nType=Application\nName=Bad\nExec=env FOO=1 firefox\n",
      "/usr/share/applications/bad.desktop"
    ),
    null
  );

  const spawned = [];
  const catalog = new LinuxAppCatalog({
    applicationDirs: [appsDir],
    homeDir,
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      return { unref() {} };
    },
  });
  const entries = await catalog.warmUp({ force: true });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].displayName, "Firefox Web Browser");
  assert.deepEqual(entries[0].argv, [firefoxBin, "--new-window"]);
  const dlFolder = await catalog.resolveTarget("downloads");
  assert.equal(dlFolder.ok, true);
  assert.equal(dlFolder.target.path, downloadsDir);

  const launcher = new DesktopAppLauncher({
    linuxCatalog: catalog,
  });
  const appOpen = await launcher.openTarget("firefox", { platform: "linux", mode: "control" });
  assert.equal(appOpen.ok, true);
  assert.equal(appOpen.target.kind, "app");
  assert.equal(spawned[0].cmd, firefoxBin);
  assert.deepEqual(spawned[0].args, ["--new-window"]);

  const folderOpen = await launcher.openTarget("Downloads", { platform: "linux", mode: "control" });
  assert.equal(folderOpen.ok, true);
  assert.equal(folderOpen.target.kind, "folder");
  assert.equal(folderOpen.target.path, downloadsDir);
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].cmd, "xdg-open");
  assert.deepEqual(spawned[1].args, [downloadsDir]);
});

test("desktop_action tool supports delete_routine by name and awaits replay_routine approval resolution", async (t) => {
  const prevWindow = globalThis.window;
  useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: true });
  t.after(() => {
    globalThis.window = prevWindow;
    useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: false });
  });

  const deletedIds = [];
  let approvalRequestedCount = 0;
  globalThis.window = {
    electronAPI: {
      desktopAgent: {
        runPlan: async () => ({ ok: true, status: "completed", executedSteps: [] }),
        getObservation: async () => ({ ok: true, elements: [] }),
        resetKillswitch: async () => ({ stopped: false }),
        listRoutines: async () => ({
          ok: true,
          routines: [
            {
              id: "rtn_standup",
              name: "Daily Standup",
              description: "",
              scopedApp: null,
              platform: "macos",
              parameters: [],
              steps: [{ type: "open", target: "Notes" }],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
        deleteRoutine: async ({ id }) => {
          deletedIds.push(id);
          return { ok: true, deleted: id === "rtn_standup" };
        },
        replayRoutine: async () => ({
          ok: false,
          status: "confirmation_required",
          routineId: "rtn_standup",
          routineName: "Daily Standup",
          pendingApproval: { approvalId: "ap_rtn_1" },
          executedSteps: [],
        }),
        waitForApproval: async ({ approvalId }) => ({
          approvalId,
          status: "approved",
          ok: true,
        }),
      },
    },
  };

  const tool = createDesktopActionTool();
  const replayRes = await tool.execute(
    { action: "replay_routine", routineName: "Daily Standup" },
    {
      onApprovalRequested: () => {
        approvalRequestedCount += 1;
      },
    }
  );
  assert.equal(replayRes.success, true);
  assert.equal(approvalRequestedCount, 1);
  assert.equal(replayRes.data.approved, true);

  const delRes = await tool.execute({ action: "delete_routine", routineName: "daily  standup" });
  assert.equal(delRes.success, true);
  assert.deepEqual(deletedIds, ["rtn_standup"]);
});

test("Linux desktop agent contract: binary resolution, electron-builder filter, build script, and C11 source invariants", () => {
  assert.equal(binaryNameForPlatform("linux"), "linux-desktop-agent");
  if (process.platform !== "linux") {
    assert.equal(resolveDesktopAgentBinary("linux"), null);
  }

  const repoRoot = path.resolve(__dirname, "../..");
  const builderConfig = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "electron-builder.json"), "utf8")
  );
  const binResource = builderConfig.extraResources.find(
    (entry) => typeof entry === "object" && entry.from === "resources/bin/"
  );
  assert.ok(binResource, "resources/bin/ extraResources block must exist");
  assert.ok(
    binResource.filter.includes("linux-desktop-agent"),
    "electron-builder.json must package linux-desktop-agent"
  );

  const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(
    pkgJson.scripts["compile:linux-desktop-agent"],
    "node scripts/build-linux-desktop-agent.js"
  );
  assert.ok(pkgJson.scripts["compile:native"].includes("npm run compile:linux-desktop-agent"));

  if (process.platform !== "linux") {
    const buildRes = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "build-linux-desktop-agent.js")],
      { encoding: "utf8" }
    );
    assert.equal(buildRes.status, 0);
  }

  const cSource = fs.readFileSync(
    path.join(repoRoot, "resources", "linux-desktop-agent.c"),
    "utf8"
  );
  for (const requiredToken of [
    "desktop-agent-v1",
    "XSetErrorHandler",
    "XShmQueryExtension",
    "ximg->data = NULL",
    "ATSPI_DISABLE_P2P",
    "ATSPI_ROLE_PASSWORD_TEXT",
    "ATSPI_CALL_TIMEOUT_MS",
    "HAVE_GDK_PIXBUF",
    "XTestFakeMotionEvent",
    "XI_RawKeyPress",
    "XIQueryVersion",
    "read_proc_starttime",
    "scopedProcessStart",
    "allowedRects",
    "scoped_pid_reused",
    "password_field_blocked",
    "collect_elements",
    "takeover_armed",
    "g_main_context_iteration",
    "resolvedElement",
    "monitorBounds",
    "frontmostBundleId",
    "PR_SET_PDEATHSIG",
    "is_own_openwhispr_pid",
    "find_topmost_non_own_x11_window",
    "ATSPI_ROLE_TREE_ITEM",
    "--capabilities",
    "--selftest",
    "--daemon",
  ]) {
    assert.ok(cSource.includes(requiredToken), `Missing ${requiredToken} in linux-desktop-agent.c`);
  }
});

test("Live disconnect settles a pending handshake and drops late setup messages", async () => {
  const socket = new FakeWebSocket();
  const transport = new MultimodalLiveDesktopTransport({ createSocket: () => socket });
  const connecting = transport.connect({ apiKey: "fixture" });
  await transport.disconnect();
  socket.open();
  socket.receiveJson({ setupComplete: {} });
  await assert.rejects(connecting, /cancelled/);
  assert.equal(transport.connected, false);
  assert.deepEqual(socket.sent, []);
});

test("Live uses the delivered scope and element snapshot and discards cancelled queued steps", async () => {
  let allowed = true;
  const observer = createFakeObserver({
    elements: [{ id: 1, name: "Compose", role: "Button", enabled: true }],
  });
  const socket = new FakeWebSocket();
  const executed = [];
  const transport = new MultimodalLiveDesktopTransport({
    observer,
    canStream: () => allowed,
    createSocket: () => socket,
    actionRunner: {
      runStreamedBatch: async ({ observation, streamSource }) => {
        executed.push(observation.elements[0].name);
        return { ok: true, status: "completed", executedSteps: streamSource };
      },
    },
  });
  const connecting = transport.connect({
    apiKey: "fixture",
    mode: "background",
    scopedApp: "Mail",
  });
  socket.open();
  socket.receiveJson({ setupComplete: {} });
  await connecting;
  assert.equal(transport.sendMaskedFrame(observer.frames.latest()), false);
  assert.equal(transport.sendMaskedFrame({ ...observer.frames.latest(), scopedApp: "Mail" }), true);
  assert.ok(socket.sent.some((msg) => msg.realtimeInput?.video?.mimeType === "image/jpeg"));
  observer.elements.latest = () => ({ elements: [{ id: 1, name: "Folders" }] });
  const command = {
    toolCall: {
      functionCalls: [
        {
          id: "act",
          name: "desktop_execute_step",
          args: { stepJson: JSON.stringify({ type: "click", elementId: 1 }) },
        },
      ],
    },
  };
  socket.receiveJson(command);
  await transport._messageQueue;
  assert.deepEqual(executed, ["Compose"]);
  socket.receiveJson(command);
  socket.receiveJson({ toolCallCancellation: { ids: ["act"] } });
  await transport._messageQueue;
  allowed = false;
  const sent = socket.sent.length;
  assert.equal(transport.sendAudioPcm16(Buffer.from("test")), false);
  assert.equal(
    transport.sendMaskedFrame({ ...observer.frames.latest(), scopedApp: "Mail" }, { force: true }),
    false
  );
  socket.receiveJson(command);
  await transport._messageQueue;
  assert.equal(socket.sent.length, sent);
  assert.deepEqual(executed, ["Compose"]);
  await transport.disconnect();
});
