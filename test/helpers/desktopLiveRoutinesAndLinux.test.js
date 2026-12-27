const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { before, after } = require("node:test");
const {
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");

before(() => setDesktopControlReleaseOverrideForTests(true));
after(() => setDesktopControlReleaseOverrideForTests(null));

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
    maskingAvailable: true,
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
    transport.sendMaskedFrame({
      frameId: "f_held",
      maskingAvailable: true,
      jpegBase64: "abc",
      holdGeneration: 1,
    }),
    false
  );
  observer.framesHeld = false;
  assert.equal(
    transport.sendMaskedFrame({
      frameId: "f_busy",
      maskingAvailable: true,
      jpegBase64: "abc",
      holdGeneration: 1,
      suppressedBusyChurn: true,
    }),
    false
  );
  clock += 1500;
  assert.equal(
    transport.sendMaskedFrame({
      frameId: "f_ok",
      maskingAvailable: true,
      jpegBase64: "YWJj",
      holdGeneration: 1,
    }),
    true
  );

  // Ungrounded raw coordinate tool call is rejected by grounding guard
  await transport._handleServerMessage({
    toolCall: {
      functionCalls: [
        {
          id: "c1",
          name: "desktop_execute_step",
          args: {
            observationId: transport.lastObservation.observationId,
            stepJson: JSON.stringify({ type: "click", x: 900, y: 500 }),
          },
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
      functionCalls: [
        {
          id: "c2",
          name: "desktop_inspect_region",
          args: { ...suggested, observationId: transport.lastObservation.observationId },
        },
      ],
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
          args: {
            observationId: transport.lastObservation.observationId,
            stepJson: JSON.stringify({ type: "click", x: 900, y: 500 }),
          },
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
      {
        step: { type: "click", elementId: 1 },
        meta: { targetElement: { id: 1, role: "AXTextArea", name: "Shell Input" } },
      },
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
    observationId: (await handlers.get("desktop-agent:get-observation")(ev, {})).observationId,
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
  // Exec consumes backslash escapes even inside a quoted executable path.
  const firefoxExec = firefoxBin.replaceAll("\\", "\\\\");
  fs.writeFileSync(firefoxBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(appsDir, "org.mozilla.firefox.desktop"),
    [
      "[Desktop Entry]",
      "Type=Application",
      "Name=Firefox Web Browser",
      "GenericName=Web Browser",
      `Exec="${firefoxExec}" %u --new-window`,
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(appsDir, "hidden.desktop"),
    [
      "[Desktop Entry]",
      "Type=Application",
      "Name=Hidden Utility",
      "NoDisplay=true",
      `Exec="${firefoxExec}"`,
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

test("Live resumes on a clean checkpoint, with fresh observations and no audio replay", async () => {
  for (const trigger of ["deadline", "goAway", "lost connection"]) {
    const sockets = [];
    let clock = 100;
    const observer = createFakeObserver();
    const transport = new MultimodalLiveDesktopTransport({
      observer,
      now: () => clock,
      createSocket: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const start = transport.connect({ apiKey: "fixture", scopedApp: "org.example.Editor" });
    const [first] = sockets;
    first.open();
    first.receiveJson({ setupComplete: {} });
    await start;
    assert.deepEqual(first.sent[0].setup.contextWindowCompression, { slidingWindow: {} });
    assert.deepEqual(first.sent[0].setup.sessionResumption, {});
    transport.sendAudioPcm16(Buffer.from([1, 2]));
    transport.lastObservation = { observationId: "old" };
    if (trigger === "deadline") clock += 9 * 60 * 1000;
    if (trigger === "goAway") first.receiveJson({ goAway: { timeLeft: "10s" } });
    first.receiveJson({ sessionResumptionUpdate: { resumable: false, newHandle: "unsafe" } });
    assert.equal(sockets.length, 1);
    first.receiveJson({ sessionResumptionUpdate: { resumable: true, newHandle: "safe" } });
    if (trigger === "lost connection") first.close(1006);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sockets.length, 2, trigger);
    const next = sockets[1];
    assert.equal(first.closed, true);
    assert.equal(transport.lastObservation, null);
    assert.equal(transport.sendAudioPcm16(Buffer.from([3, 4])), true);
    next.open();
    assert.equal(next.sent[0].setup.sessionResumption.handle, "safe");
    assert.deepEqual(next.sent[0].setup.systemInstruction, first.sent[0].setup.systemInstruction);
    next.receiveJson({ setupComplete: {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(next.sent.length, 2);
    assert.equal(next.sent[1].realtimeInput.audio.data, "AwQ=");
    assert.equal(observer.listenerCount("frame"), 1);
    await transport.disconnect();
    assert.equal(observer.listenerCount("frame"), 0);
  }
});

const checkpoint = { sessionResumptionUpdate: { resumable: true, newHandle: "fixture-handle" } };

test("Live delivers queued turn completion before resuming and never retries a policy close", async () => {
  for (const code of [1000, 1006, 1012, 1008]) {
    const first = new FakeWebSocket();
    const second = new FakeWebSocket();
    const events = [];
    const transport = new MultimodalLiveDesktopTransport({
      createSocket: () => (first.closed ? second : first),
    });
    transport.on("turn_complete", () => events.push("complete"));
    transport.on("close", ({ code }) => events.push(code));
    const start = transport.connect({ apiKey: "fixture" });
    first.open();
    first.receiveJson({ setupComplete: {} });
    await start;
    first.receiveJson({ serverContent: { turnComplete: true } });
    first.receiveJson(checkpoint);
    if (code === 1000 || code === 1008) first.receiveJson({ goAway: {} });
    first.close(code);
    await new Promise((resolve) => setImmediate(resolve));
    if (code === 1008) {
      assert.equal(transport.ws, null);
      assert.deepEqual(events, [code]);
    } else {
      assert.deepEqual(events, ["complete"]);
      assert.equal(transport.ws, second);
    }
    await transport.disconnect();
  }
});

test("Live drops handoff audio on interruption, lost consent, overflow or failed setup", async () => {
  for (const reason of ["interrupted", "disabled", "overflow", "rejected"]) {
    let allowed = true;
    const sockets = [];
    const closed = [];
    const transport = new MultimodalLiveDesktopTransport({
      canStream: () => allowed,
      createSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    transport.on("close", ({ reason }) => closed.push(reason));
    const start = transport.connect({ apiKey: "fixture" });
    const [first] = sockets;
    first.open();
    first.receiveJson({ setupComplete: {} });
    await start;
    first.receiveJson(checkpoint);
    first.close(1006);
    await new Promise((resolve) => setImmediate(resolve));
    const next = sockets[1];
    next.open();
    assert.equal(transport.sendAudioPcm16(Buffer.alloc(320)), true);
    if (reason === "interrupted") transport.interruptTurn();
    if (reason === "disabled") allowed = false;
    if (reason === "overflow") assert.equal(transport.sendAudioPcm16(Buffer.alloc(64000)), false);
    if (reason === "rejected") next.close(1008);
    next.receiveJson({ setupComplete: {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(next.sent.length, 1);
    assert.equal(transport.resuming, false);
    assert.equal(transport.connected, reason === "interrupted");
    assert.deepEqual(
      closed,
      reason === "interrupted"
        ? []
        : [reason === "overflow" ? "resume_audio_overflow" : "resume_failed"]
    );
    await transport.disconnect();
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
          args: {
            observationId: transport.lastObservation.observationId,
            stepJson: JSON.stringify({ type: "click", elementId: 1 }),
          },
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

function liveDesktop(t, { isMeetingRecording } = {}) {
  const { DesktopObserver } = require("../../src/helpers/desktop/desktopObserver");
  const handlers = new Map();
  const sender = Object.assign(new EventEmitter(), { id: 101, send: () => {} });
  const invoke = (name, data) => handlers.get("desktop-agent:" + name)({ sender }, data);
  const socket = new FakeWebSocket();
  let clock = 10000;
  let seq = 0;
  const writes = [];
  const aborts = [];
  const cards = [];
  const frame = (name = "Compose") => ({
    frameId: "f" + ++seq,
    elementSnapshotId: "e" + seq,
    maskingAvailable: true,
    frontmostApp: "Mail",
    frontmostPid: 10,
    windowTitle: "Inbox",
    focusedElementId: 2,
    jpegBase64: "fixture",
    width: 800,
    height: 600,
    capturedAt: clock,
    elements: [
      { id: 1, name, role: "AXButton", enabled: true },
      { id: 2, role: "AXTextField", name: "Message", enabled: true },
    ],
  });
  const client = Object.assign(new EventEmitter(), {
    isRunning: false,
    isAvailable: () => true,
    start: async () => {
      client.isRunning = true;
      return { ok: true };
    },
    stop: async () => {
      client.isRunning = false;
      return { ok: true };
    },
    configure: async () => ({ ok: true }),
    snapshot: async () => ({ ok: true, frame: frame() }),
    executeStep: async ({ step }) => {
      writes.push(step);
      return { ok: true };
    },
    abortExecution: async (reason) => {
      aborts.push(reason);
      return { ok: true };
    },
  });
  const now = () => clock;
  const agent = registerDesktopAgentIpc({
    ipcMain: { handle: (key, fn) => handlers.set(key, fn) },
    BrowserWindowClass: {
      getAllWindows: () => [
        {
          webContents: {
            send: (name, data) => {
              if (name === "desktop-agent:approval-requested") cards.push(data);
            },
          },
        },
      ],
    },
    observer: new DesktopObserver({ client, now }),
    now,
    getGeminiApiKey: () => "fixture",
    isMeetingRecording,
    warmCatalogOnStart: false,
    autoStartObserver: true,
  });
  t.after(() => agent.dispose());
  const live = agent.liveTransport;
  live.createSocket = () => socket;
  const feed = (overrides = {}) => {
    clock += 1500;
    client.emit("frame", { ...frame(), ...overrides });
  };
  const connect = async (mode = "control") => {
    await invoke("set-mode", { mode });
    await invoke("set-window-active", { active: true });
    const opening = invoke("start-live-session", { mode });
    socket.open();
    socket.receiveJson({ setupComplete: {} });
    assert.equal((await opening).ok, true);
    feed();
  };
  const calls = (...steps) => ({
    toolCall: {
      functionCalls: steps.map((step, i) => ({
        id: "call" + i,
        name: "desktop_execute_step",
        args: { observationId: live.lastObservation.observationId, stepJson: JSON.stringify(step) },
      })),
    },
  });
  const confirm = async () => {
    clock += 600;
    return invoke("confirm-approval", { isTrusted: true, approvalId: cards[0].approvalId });
  };
  return {
    invoke,
    agent,
    sender,
    socket,
    live,
    client,
    connect,
    feed,
    calls,
    writes,
    aborts,
    cards,
    confirm,
  };
}

test("refreshing consent in Assist does not require a meeting detector", async (t) => {
  let reads = 0;
  const { agent, invoke } = liveDesktop(t, {
    isMeetingRecording: () => {
      reads++;
      return false;
    },
  });
  await invoke("set-mode", { mode: "assist" });
  reads = 0;
  await agent.refreshScreenConsent();
  assert.equal(reads, 0);
});

test("Live refuses a recording meeting before connecting and recovers when it ends", async (t) => {
  let recording = true;
  const { invoke, live, connect } = liveDesktop(t, { isMeetingRecording: () => recording });
  const opening = invoke("start-live-session", { mode: "control" });
  assert.equal(live.ws, null);
  assert.equal((await opening).reason, "meeting-recording");
  recording = false;
  await connect();
  assert.equal(live.connected, true);
});

test("a meeting starting during Live setup cancels the handshake without fallback", async (t) => {
  let recording = false;
  const { invoke, agent, socket } = liveDesktop(t, { isMeetingRecording: () => recording });
  const opening = invoke("start-live-session", { mode: "control" });
  socket.open();
  recording = true;
  agent.endLiveSessionForMeeting();
  socket.receiveJson({ setupComplete: {} });
  assert.equal((await opening).reason, "meeting-recording");
  assert.equal(socket.closed, true);
});

test("a meeting stops Live audio and video and cancels pending approvals", async (t) => {
  let recording = false;
  const { agent, connect, sender, socket, calls, feed, invoke, cards, confirm, writes } =
    liveDesktop(t, { isMeetingRecording: () => recording });
  const events = [];
  sender.send = (channel, data) => events.push([channel, data]);
  await connect();
  socket.receiveJson(calls({ type: "key", key: "Enter" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cards.length, 1);
  const sent = socket.sent.length;
  recording = true;
  agent.endLiveSessionForMeeting();
  assert.equal(socket.closed, true);
  assert.ok(
    events.some(
      ([name, data]) =>
        name === "desktop-agent:live-event" && data.type === "close" && data.reason === "meeting"
    )
  );
  feed();
  assert.equal((await invoke("send-live-audio", { pcmBase64: "AA==" })).ok, false);
  assert.equal(socket.sent.length, sent);
  assert.equal((await confirm()).ok, false);
  assert.deepEqual(writes, []);
});

test("Live binds its owner before setup and rejects setup after renderer destruction", async (t) => {
  const { invoke, sender, socket, client, feed } = liveDesktop(t);
  await invoke("set-window-active", { active: true });
  const starting = invoke("start-live-session", { mode: "control" });
  socket.open();
  sender.emit("destroyed");
  socket.receiveJson({ setupComplete: {} });
  assert.equal((await starting).reason, "session_cancelled");
  feed();
  assert.equal(socket.closed, true);
  assert.equal(client.isRunning, false);
  assert.equal(
    socket.sent.some((m) => m.realtimeInput?.video),
    false
  );
});

for (const event of ["did-navigate", "render-process-gone", "inactive"]) {
  test("Live stops streaming on " + event, async (t) => {
    const { connect, sender, socket, client, feed, invoke } = liveDesktop(t);
    await connect();
    assert.equal(
      socket.sent.some((m) => m.realtimeInput?.video),
      true
    );
    if (event === "inactive") await invoke("set-window-active", { active: false });
    else sender.emit(event);
    const before = socket.sent.length;
    feed();
    assert.equal(socket.sent.length, before);
    assert.equal(socket.closed, true);
    assert.equal(client.isRunning, false);
  });
}

test("capture stops after a local renderer crash or dismissal of the last inactive guide", async (t) => {
  const { agent, sender, client, invoke } = liveDesktop(t);
  await invoke("set-window-active", { active: true });
  assert.equal(client.isRunning, true);
  sender.emit("render-process-gone");
  assert.equal(client.isRunning, false);
  for (const channel of ["dismiss-guide-annotation", "clear-guide"]) {
    await invoke("set-window-active", { active: true });
    agent.guideOverlay.budget.apply({ type: "ring", id: "done", x: 42, y: 42 });
    await invoke("set-window-active", { active: false });
    assert.equal(client.isRunning, true);
    await invoke(channel, { id: "done" });
    assert.equal(agent.guideOverlay.budget.size, 0);
    assert.equal(client.isRunning, false);
  }
});

test("Live refuses unverified masking and missing accessibility permission", async (t) => {
  const { connect, socket, feed, live } = liveDesktop(t);
  await connect();
  const before = socket.sent.length;
  feed({ axPermissionGranted: false });
  feed({ maskingAvailable: false });
  feed({ maskingAvailable: undefined });
  assert.equal(socket.sent.length, before);
  assert.equal(live.lastObservation, null);
  feed();
  assert.ok(socket.sent.length > before);
});

test("a late Live command cannot retarget a recycled control ID", async (t) => {
  const { connect, socket, feed, calls, live, writes } = liveDesktop(t);
  await connect();
  const request = calls({ type: "click", elementId: 1 });
  const id = live.lastObservation.observationId;
  assert.ok(socket.sent.some((m) => m.realtimeInput?.text?.includes("observationId=" + id)));
  feed();
  assert.equal(live.lastObservation.observationId, id);
  feed({ elements: [{ id: 1, name: "Folders", role: "AXButton" }] });
  assert.notEqual(live.lastObservation.observationId, id);
  socket.receiveJson(request);
  await live._messageQueue;
  assert.equal(
    socket.sent.at(-1).toolResponse.functionResponses[0].response.reason,
    "observation_changed"
  );
  assert.deepEqual(writes, []);
});

test("Live stops at confirmation and discards sibling and queued calls after approval", async (t) => {
  const { connect, socket, calls, live, writes, cards, confirm } = liveDesktop(t);
  await connect();
  const tab = { type: "key", key: "Tab" };
  socket.receiveJson(calls({ type: "key", key: "Enter" }, tab));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cards.length, 1);
  socket.receiveJson(calls(tab));
  assert.deepEqual(writes, []);
  assert.equal((await confirm()).ok, true);
  await live._messageQueue;
  assert.deepEqual(
    writes.map((step) => step.key),
    ["enter"]
  );
});

test("Live never carries a pending approval to a resumed connection", async (t) => {
  const { connect, socket, calls, live, writes, cards, confirm } = liveDesktop(t);
  await connect();
  socket.receiveJson(calls({ type: "key", key: "Enter" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cards.length, 1);
  socket.receiveJson({ serverContent: { turnComplete: true } });
  socket.receiveJson(checkpoint);
  socket.close(1006);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live.ws, null);
  assert.equal((await confirm()).ok, false);
  assert.deepEqual(writes, []);
});

test("Live abort-execution clears microphone input during handoff", async (t) => {
  const { connect, socket, live, invoke } = liveDesktop(t);
  await connect();
  const next = new FakeWebSocket();
  live.createSocket = () => next;
  socket.receiveJson(checkpoint);
  socket.receiveJson({ goAway: {} });
  await new Promise((resolve) => setImmediate(resolve));
  next.open();
  assert.equal((await invoke("send-live-audio", { pcmBase64: "AQI=" })).ok, true);
  await invoke("abort-execution", { reason: "voice_interrupted" });
  assert.equal((await invoke("send-live-audio", { pcmBase64: "AwQ=" })).ok, true);
  next.receiveJson({ setupComplete: {} });
  assert.deepEqual(
    next.sent.filter((p) => p.realtimeInput?.audio).map((p) => p.realtimeInput.audio.data),
    ["AwQ="]
  );
});

test("Live cancellation invalidates an outstanding physical approval", async (t) => {
  const { connect, socket, calls, live, writes, cards, confirm } = liveDesktop(t);
  await connect();
  socket.receiveJson(calls({ type: "key", key: "Enter" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cards.length, 1);
  socket.receiveJson({ toolCallCancellation: { ids: ["call0"] } });
  await live._messageQueue;
  assert.equal((await confirm()).ok, false);
  assert.deepEqual(writes, []);
});

for (const message of [
  { serverContent: { interrupted: true } },
  { toolCallCancellation: { ids: ["call0"] } },
  { rendererStop: true },
]) {
  test("Live aborts an in-flight native step on " + Object.keys(message)[0], async (t) => {
    const { connect, socket, calls, live, aborts, client, invoke, writes } = liveDesktop(t);
    await connect();
    const pending = Promise.withResolvers();
    let started = false;
    client.executeStep = () => {
      if (started) writes.push("unexpected follow-up");
      started = true;
      return pending.promise;
    };
    socket.receiveJson(calls({ type: "type", text: "hello" }, { type: "key", key: "Tab" }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(started, true);
    if (message.rendererStop) await invoke("abort-execution", { reason: "voice_interrupted" });
    else socket.receiveJson(message);
    assert.deepEqual(aborts, [message.rendererStop ? "voice_interrupted" : "live_interrupted"]);
    pending.resolve({ ok: false, reason: "aborted" });
    await live._messageQueue;
    assert.deepEqual(writes, []);
    assert.equal(
      socket.sent.some((m) => m.toolResponse),
      false
    );
  });
}

test("Live Preview counts only simulated steps, including approved steps", async (t) => {
  const { connect, socket, calls, live, writes, confirm } = liveDesktop(t);
  await connect("preview");
  for (const step of [
    { type: "type", text: "hello" },
    { type: "key", key: "Enter" },
  ]) {
    socket.receiveJson(calls(step));
    if (step.key) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal((await confirm()).ok, true);
    }
    await live._messageQueue;
    const result = socket.sent.at(-1).toolResponse.functionResponses[0].response;
    assert.equal(result.preview, true);
    assert.equal(result.executedCount, 0);
    assert.equal(result.previewedCount, 1);
  }
  assert.deepEqual(writes, []);
});
