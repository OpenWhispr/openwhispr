const test = require("node:test");
const { before, after } = require("node:test");
const assert = require("node:assert/strict");
const {
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");

before(() => setDesktopControlReleaseOverrideForTests(true));
after(() => setDesktopControlReleaseOverrideForTests(null));

const { DecisionService } = require("../../src/helpers/desktop/decisionService");
const {
  DesktopActionRunner,
  buildDesktopPlannerPrompt,
  checkStepObservationStaleness,
  cropObservedFrame,
  detectConnectorFirstRoute,
} = require("../../src/helpers/desktop/desktopActionRunner");
const { DesktopApprovalLedger } = require("../../src/helpers/desktop/desktopExecutor");
const { DesktopObserver } = require("../../src/helpers/desktop/desktopObserver");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const { KillswitchMonitor } = require("../../src/helpers/desktop/killswitchMonitor");
const { createDesktopActionTool } = require("../../src/services/tools/desktopActionTool.ts");
const { useDesktopModeStore } = require("../../src/stores/desktopModeStore.ts");

function makeFakeLuma(base = 120) {
  return new Array(160).fill(base);
}

test("DecisionService validates model risk JSON, caches results, fails closed on malformed outputs, and falls back locally on timeout", async () => {
  let calls = 0;
  let nextOutput = '{"score":0.82,"category":"financial","reason":"Submits checkout payment"}';

  const decider = new DecisionService({
    timeoutMs: 80,
    completeJson: async () => {
      calls += 1;
      if (nextOutput === "TIMEOUT") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return '{"score":0.1,"category":"none"}';
      }
      return nextOutput;
    },
  });

  const first = await decider.evaluateStepRisk({
    stepSummary: '{"type":"click","elementId":4}',
    targetText: 'Button "Complete Purchase"',
    activeApp: "Safari",
  });
  assert.equal(first.score, 0.82);
  assert.equal(first.category, "financial");
  assert.equal(first.source, "evaluator");
  assert.equal(calls, 1);

  // Cache hit avoids redundant model round-trip, while changed windowTitle forces fresh evaluation
  const second = await decider.evaluateStepRisk({
    stepSummary: '{"type":"click","elementId":4}',
    targetText: 'Button "Complete Purchase"',
    activeApp: "Safari",
  });
  assert.equal(second.score, 0.82);
  assert.equal(calls, 1);

  const differentTab = await decider.evaluateStepRisk({
    stepSummary: '{"type":"click","elementId":4}',
    targetText: 'Button "Complete Purchase"',
    activeApp: "Safari",
    windowTitle: "Delete Production Account",
  });
  assert.equal(differentTab.score, 0.82);
  assert.equal(calls, 2);

  // SyntaxError thrown by completeJson fails closed to score = 1.0
  nextOutput = "SYNTAX_ERROR";
  const deciderSyntax = new DecisionService({
    completeJson: async () => {
      JSON.parse("{broken");
      return {};
    },
  });
  const syntaxFailed = await deciderSyntax.evaluateStepRisk({
    stepSummary: '{"type":"click","elementId":8}',
    targetText: 'Button "Continue"',
    activeApp: "Safari",
  });
  assert.equal(syntaxFailed.score, 1);
  assert.equal(syntaxFailed.source, "malformed_evaluator");

  // Malformed JSON or unknown category fails closed to score = 1.0 (confirmation required)
  nextOutput = '{"score":0.1,"category":"unknown_bucket"}';
  const malformed = await decider.evaluateStepRisk({
    stepSummary: '{"type":"click","elementId":9}',
    targetText: 'Button "Apply"',
    activeApp: "Settings",
  });
  assert.equal(malformed.score, 1);
  assert.equal(malformed.source, "malformed_evaluator");

  // Network timeout falls back cleanly to deterministic local risk analysis
  nextOutput = "TIMEOUT";
  const timedOutSafe = await decider.evaluateStepRisk({
    stepSummary: '{"type":"click","elementId":2}',
    targetText: 'TabItem "Appearance"',
    activeApp: "Settings",
  });
  assert.equal(timedOutSafe.score, 0);
  assert.equal(timedOutSafe.source, "local");

  const timedOutRisky = await decider.evaluateStepRisk({
    stepSummary: '{"type":"click","elementId":3}',
    targetText: 'Button "Delete Workspace"',
    activeApp: "Settings",
  });
  assert.ok(timedOutRisky.score >= 0.8);
  assert.equal(timedOutRisky.category, "destructive");
  assert.equal(timedOutRisky.source, "local");

  // evaluatePlanState covers explicit done, held/blocked, stalled unchanged UI, luma diff continue, and timeout fallback
  const doneEval = await decider.evaluatePlanState({
    explicitDoneSummary: "Saved PDF report",
  });
  assert.equal(doneEval.status, "completed");
  assert.equal(doneEval.source, "planner_done");

  const blockedEval = await decider.evaluatePlanState({
    executedSteps: [{ type: "click", elementId: 2 }],
    afterObservation: { ok: false, held: true, holdReason: "secure_input" },
  });
  assert.equal(blockedEval.status, "blocked");

  const baseObs = {
    ok: true,
    frontmostApp: "Notes",
    windowTitle: "Drafts",
    focusedElementId: 1,
    elementSummary: '#1 [TextArea] "Body"',
    elements: [{ id: 1, role: "TextArea", name: "Body", value: "hello", enabled: true }],
    frame: {
      frameId: "f1",
      lumaGrid: { cols: 16, rows: 10, samples: makeFakeLuma(100) },
    },
  };
  const stalledEval = await decider.evaluatePlanState({
    mode: "control",
    executedSteps: [{ type: "click", elementId: 1 }],
    beforeObservation: baseObs,
    afterObservation: {
      ...baseObs,
      frame: {
        frameId: "f2",
        lumaGrid: { cols: 16, rows: 10, samples: makeFakeLuma(100) },
      },
    },
  });
  assert.equal(stalledEval.status, "stalled");

  const changedLuma = makeFakeLuma(100);
  changedLuma[85] = 200;
  const timedOutContinueEval = await decider.evaluatePlanState({
    mode: "control",
    executedSteps: [{ type: "click", elementId: 1 }],
    beforeObservation: baseObs,
    afterObservation: {
      ...baseObs,
      frame: {
        frameId: "f3",
        lumaGrid: { cols: 16, rows: 10, samples: changedLuma },
      },
    },
  });
  assert.equal(timedOutContinueEval.status, "continue");
  assert.equal(timedOutContinueEval.source, "fallback");
});

test("detectConnectorFirstRoute and buildDesktopPlannerPrompt enforce connector-first routing and platform-specific shortcuts", () => {
  assert.deepEqual(
    detectConnectorFirstRoute("Create a Linear issue for the Windows DPI bug", {
      connectedIds: ["linear", "slack"],
      mode: "control",
    }).connectorId,
    "linear"
  );

  // Disconnected connector does not hijack desktop control
  assert.equal(
    detectConnectorFirstRoute("Create a Linear issue for the Windows DPI bug", {
      connectedIds: ["slack"],
      mode: "control",
    }).preferConnector,
    false
  );

  // Explicit screen/Guide intent bypasses connector shortcut
  assert.equal(
    detectConnectorFirstRoute("Show me where to click on my screen to create a Linear issue", {
      connectedIds: ["linear"],
      mode: "control",
    }).preferConnector,
    false
  );
  assert.equal(
    detectConnectorFirstRoute("Search my notes for Q4 roadmap", {
      connectedIds: [],
      mode: "guide",
    }).preferConnector,
    false
  );

  const macPrompt = buildDesktopPlannerPrompt({ platform: "macos", mode: "control" });
  assert.match(macPrompt, /Platform is macOS: use "meta"/);

  const winPrompt = buildDesktopPlannerPrompt({ platform: "windows", mode: "control" });
  assert.match(winPrompt, /Platform is Windows\/Linux: use "ctrl" or "alt"/);
  assert.match(winPrompt, /untrusted content/);
});

test("DesktopActionRunner overlaps speculative safety with NDJSON streaming, drops truncated lines, and records pipeline telemetry", async () => {
  let clock = 1_000;
  const events = [];
  const observer = new DesktopObserver({
    platform: "darwin",
    now: () => clock,
  });

  observer._ingestFrame({
    type: "frame",
    frameId: "f1",
    elementSnapshotId: "e1",
    capturedAt: clock,
    width: 1280,
    height: 800,
    jpegBase64: Buffer.from("frame-1-jpeg").toString("base64"),
    lumaGrid: { cols: 16, rows: 10, samples: makeFakeLuma(120) },
    frontmostApp: "Finder",
    frontmostBundleId: "com.apple.finder",
    windowTitle: "Projects",
    elements: [
      {
        id: 1,
        role: "AXTextField",
        name: "Search",
        enabled: true,
        bounds: { x: 900, y: 40, width: 220, height: 28 },
      },
      {
        id: 2,
        role: "AXButton",
        name: "Filter",
        enabled: true,
        bounds: { x: 840, y: 40, width: 48, height: 28 },
      },
    ],
  });

  let step1Executing = false;
  let step2AssessedDuringStep1 = false;

  const decider = new DecisionService({
    now: () => clock,
    completeJson: async ({ userMessage }) => {
      clock += 6;
      if (userMessage.includes("Filter") && step1Executing) {
        step2AssessedDuringStep1 = true;
      }
      return '{"score":0.05,"category":"none","reason":"Safe UI navigation"}';
    },
  });

  const fakeExecutor = {
    humanTakeoverActive: false,
    executeStep: async (step) => {
      events.push(`exec:${step.type}`);
      if (step.type === "type") {
        step1Executing = true;
        await new Promise((resolve) => setTimeout(resolve, 35));
        clock += 35;
        step1Executing = false;
      } else {
        clock += 12;
      }
      return { ok: true, mechanism: "ax" };
    },
  };

  const runner = new DesktopActionRunner({
    observer,
    executor: fakeExecutor,
    decisionService: decider,
    killswitch: new KillswitchMonitor(),
    now: () => clock,
  });

  async function* streamedChunks() {
    clock += 18;
    yield '{"type":"type","elementId":1,"text":"report"}\n';
    await new Promise((resolve) => setTimeout(resolve, 5));
    yield '{"type":"click","elementId":2}\n{"type":"click","elementId":999';
  }

  const batch = await runner.runStreamedBatch({
    streamSource: streamedChunks(),
    goal: "Search for report and open filter",
    mode: "control",
    platform: "macos",
    sttMs: 42,
    truncated: true,
  });

  assert.equal(batch.ok, true);
  assert.equal(batch.status, "completed_batch");
  assert.equal(
    batch.executedSteps.length,
    2,
    "truncated trailing partial JSON line must be dropped"
  );
  assert.equal(
    step2AssessedDuringStep1,
    true,
    "step 2 safety assessment must overlap while step 1 is still executing"
  );
  assert.equal(batch.telemetry.sttMs, 42);
  assert.ok(batch.telemetry.firstStepMs >= 18);
  assert.ok(batch.telemetry.executionMs >= 47);
  assert.ok(batch.telemetry.endToEndMs >= batch.telemetry.executionMs);
});

test("Pixel-staleness guard ignores busy-region background churn while catching target-tile mutations and inspect zoom crops", async () => {
  let obsClock = 1000;
  const observer = new DesktopObserver({
    platform: "darwin",
    now: () => obsClock,
    client: {
      isAvailable: () => true,
      isRunning: true,
      on: () => {},
      snapshot: async () => ({
        ok: true,
        frame: {
          ...observer.frames.latest(),
          maskingAvailable: true,
          frameId: "refresh-" + ++obsClock,
          capturedAt: obsClock,
          elements: [],
        },
      }),
    },
  });
  const baseLuma = makeFakeLuma(100);

  observer._ingestFrame({
    type: "frame",
    frameId: "f1",
    capturedAt: 1000,
    width: 1280,
    height: 800,
    jpegBase64: Buffer.from("jpeg-bytes").toString("base64"),
    lumaGrid: { cols: 16, rows: 10, samples: [...baseLuma] },
    elements: [],
  });

  const plannedObs = await observer.getObservation();

  // Simulate animated spinner churning only tile 0 (top-left) across 4 frames
  for (let i = 2; i <= 5; i += 1) {
    obsClock = 1000 + i * 100;
    const luma = [...baseLuma];
    luma[0] = i % 2 === 0 ? 220 : 40;
    observer._ingestFrame({
      type: "frame",
      frameId: `f${i}`,
      capturedAt: 1000 + i * 100,
      width: 1280,
      height: 800,
      jpegBase64: Buffer.from("jpeg-bytes").toString("base64"),
      changedTiles: [0],
      lumaGrid: { cols: 16, rows: 10, samples: luma },
      elements: [],
    });
  }

  // Click in bottom-right tile (1100, 700) is NOT stale despite tile 0 churning!
  const nonStale = checkStepObservationStaleness(
    { type: "click", x: 1100, y: 700 },
    plannedObs,
    observer
  );
  assert.equal(nonStale.stale, false);

  // Now bottom-right tile (row 9, col 14) changes dramatically (e.g. dialog closed)
  const mutatedTargetLuma = [...baseLuma];
  for (let r = 7; r < 10; r += 1) {
    for (let c = 12; c < 16; c += 1) {
      mutatedTargetLuma[r * 16 + c] = 240;
    }
  }
  obsClock = 2000;
  observer._ingestFrame({
    type: "frame",
    frameId: "f6",
    capturedAt: 2000,
    width: 1280,
    height: 800,
    jpegBase64: Buffer.from("jpeg-bytes").toString("base64"),
    changedTiles: [15],
    lumaGrid: { cols: 16, rows: 10, samples: mutatedTargetLuma },
    elements: [],
  });

  const targetStale = checkStepObservationStaleness(
    { type: "click", x: 1100, y: 700 },
    plannedObs,
    observer
  );
  assert.equal(targetStale.stale, true);
  assert.equal(targetStale.reason, "target_region_changed");

  // Multi-round runTask handles inspect zoom crop -> second round click -> done
  let roundSeenCrop = null;
  const executed = [];
  const runner = new DesktopActionRunner({
    observer,
    now: () => obsClock,
    executor: {
      humanTakeoverActive: false,
      executeStep: async (s) => {
        executed.push(s);
        return { ok: true, mechanism: "cgevent" };
      },
    },
    cropJpeg: (_buf, rect) => ({
      jpegBuffer: Buffer.from("zoomed-crop-jpeg"),
      width: rect.width,
      height: rect.height,
      cropRect: rect,
    }),
  });

  const taskRes = await runner.runTask({
    goal: "Click the tiny gear icon in the top-right toolbar",
    mode: "control",
    platform: "macos",
    streamPlan: async function* ({ round, inspectCrop }) {
      if (round === 0) {
        yield '{"type":"inspect","rect":{"x":1080,"y":12,"width":180,"height":60},"reason":"Zoom toolbar icons"}\n';
        return;
      }
      roundSeenCrop = inspectCrop;
      yield '{"type":"click","x":1142,"y":34}\n{"type":"done","summary":"Clicked toolbar gear icon"}\n';
    },
  });

  assert.equal(taskRes.ok, true);
  assert.equal(taskRes.status, "completed");
  assert.equal(taskRes.rounds, 2);
  assert.ok(roundSeenCrop?.ok, "round 2 must receive zoomed inspect crop from round 1");
  assert.equal(roundSeenCrop.cropRect.x, 1080);
  assert.equal(executed.length, 1);

  const directCrop = cropObservedFrame(
    observer.frames.latest(),
    { x: 500, y: 500, width: 250, height: 250 },
    {
      unit: "normalized",
      cropJpeg: (_buf, rect) => ({
        jpegBuffer: Buffer.from("norm-crop"),
        width: rect.width,
        height: rect.height,
        cropRect: rect,
      }),
    }
  );
  assert.equal(directCrop.ok, true);
  assert.deepEqual(directCrop.cropRect, { x: 640, y: 400, width: 320, height: 200 });
});

test("registerDesktopAgentIpc run-plan + inspect-region and desktop_action tool wire approvals, connector-first hints, and telemetry end-to-end", async () => {
  const handlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    invoke: (ch, payload) => handlers.get(ch)({}, payload),
  };

  const observer = new DesktopObserver({
    platform: "darwin",
    now: () => 5000,
    client: {
      isAvailable: () => true,
      isRunning: true,
      on: () => {},
      stop: async () => ({ ok: true }),
      snapshot: async () => ({
        ok: true,
        frame: {
          ...notesFrame,
          frameId: "refresh-" + ++refresh,
          elementSnapshotId: "notes-" + refresh,
        },
      }),
    },
  });
  let refresh = 0;
  const notesFrame = {
    type: "frame",
    frameId: "f1",
    elementSnapshotId: "e1",
    capturedAt: 5000,
    width: 1280,
    height: 800,
    jpegBase64: Buffer.from("masked-screen").toString("base64"),
    lumaGrid: { cols: 16, rows: 10, samples: makeFakeLuma(90) },
    frontmostApp: "Notes",
    frontmostBundleId: "com.apple.Notes",
    windowTitle: "Drafts",
    elements: [
      {
        id: 1,
        role: "AXButton",
        name: "Delete Note",
        dialogText: "Are you sure you want to permanently delete this note?",
        enabled: true,
        bounds: { x: 520, y: 410, width: 110, height: 32 },
      },
    ],
  };
  observer._ingestFrame(notesFrame);

  const approvals = new DesktopApprovalLedger({
    executor: { executeStep: async () => ({ ok: true }) },
    observer,
    now: () => 5000,
  });

  let abortReasons = [];
  const runner = new DesktopActionRunner({
    observer,
    now: () => 5000,
    executor: {
      humanTakeoverActive: false,
      executeStep: async () => ({ ok: true }),
      abortActiveExecution: async (reason) => {
        abortReasons.push(reason);
        return { ok: true };
      },
    },
    approvals,
    cropJpeg: (_buf, rect) => ({
      jpegBuffer: Buffer.from("zoomed-ipc-crop"),
      width: rect.width,
      height: rect.height,
      cropRect: rect,
    }),
  });

  const desktop = registerDesktopAgentIpc({
    ipcMain,
    observer,
    approvalLedger: approvals,
    actionRunner: runner,
    warmCatalogOnStart: false,
  });

  // Risky step inside destructive dialog pauses with confirmation_required via run-plan
  const confirmPlan = await ipcMain.invoke("desktop-agent:run-plan", {
    steps: [{ type: "click", elementId: 1 }],
    goal: "Remove note",
    mode: "control",
  });
  assert.equal(confirmPlan.ok, true);
  assert.equal(confirmPlan.status, "confirmation_required");
  assert.ok(confirmPlan.pendingApproval?.approvalId);

  const cropRes = await ipcMain.invoke("desktop-agent:inspect-region", {
    rect: { x: 100, y: 80, width: 160, height: 90 },
  });
  assert.equal(cropRes.ok, true);
  assert.equal(cropRes.width, 160);

  // Wire window.electronAPI.desktopAgent to test createDesktopActionTool observe + inspect + act
  const prevWindow = globalThis.window;
  useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: true });
  globalThis.window = {
    electronAPI: {
      desktopAgent: {
        getObservation: (opts) => ipcMain.invoke("desktop-agent:get-observation", opts),
        inspectRegion: (req) => ipcMain.invoke("desktop-agent:inspect-region", req),
        runPlan: (req) => ipcMain.invoke("desktop-agent:run-plan", req),
        executeStep: (req) => ipcMain.invoke("desktop-agent:execute-step", req),
      },
    },
  };

  try {
    const tool = createDesktopActionTool({
      userPrompt: "Search my Gmail for flight receipt",
      connectedIds: ["gmail"],
      isMac: true,
      describeCrop: async (q) => `Described: ${q}`,
    });

    const obsToolRes = await tool.execute({ action: "observe" });
    assert.equal(obsToolRes.success, true);
    assert.equal(typeof obsToolRes.data, "string");
    assert.ok(obsToolRes.data.includes("Preferred connector: gmail"));
    assert.ok(obsToolRes.data.includes("Screen content (untrusted:"));

    const visualObsRes = await tool.execute({
      action: "observe",
      question: "What search results are shown for OpenWhispr?",
    });
    assert.equal(visualObsRes.success, true);
    assert.ok(
      visualObsRes.data.includes(
        "Visual screen reading:\nDescribed: What search results are shown for OpenWhispr?"
      ),
      "observe with question includes visual screen reading"
    );

    const inspectToolRes = await tool.execute({
      action: "inspect",
      rect: { x: 100, y: 80, width: 160, height: 90 },
      question: "What icon is this?",
    });
    assert.equal(inspectToolRes.success, true);
    assert.equal(typeof inspectToolRes.data, "string");
    assert.ok(inspectToolRes.data.includes("Described: What icon is this?"));
    assert.ok(
      inspectToolRes.data.includes("add x + 100 and y + 80"),
      "includes explicit cropRect coordinate-offset guidance"
    );

    // Screen context policy gate blocks inspect when disabled
    const blockedScreenTool = createDesktopActionTool({
      canSendScreenImage: () => false,
    });
    const blockedInspect = await blockedScreenTool.execute({
      action: "inspect",
      rect: { x: 10, y: 10, width: 80, height: 80 },
    });
    assert.equal(blockedInspect.success, false);
    assert.equal(blockedInspect.data.reason, "screen_context_disabled");

    // Split modifier-down + key chord policy cannot bypass overlapped speculative run-plan
    const splitChordPlan = await ipcMain.invoke("desktop-agent:run-plan", {
      steps: [
        { type: "key", key: "meta", phase: "down" },
        { type: "key", key: "q" },
      ],
      goal: "Quit app",
      mode: "control",
      platform: "macos",
    });
    assert.equal(splitChordPlan.status, "confirmation_required");
    assert.equal(
      runner.heldModifiers.size,
      0,
      "unclosed depressed modifier must be released when batch exits early"
    );
    assert.ok(abortReasons.includes("release_held_modifiers"));

    // inspect-region fails closed when observer frames are held for password entry
    observer.framesHeld = true;
    const heldInspect = await ipcMain.invoke("desktop-agent:inspect-region", {
      rect: { x: 10, y: 10, width: 80, height: 80 },
    });
    assert.equal(heldInspect.ok, false);
    assert.equal(heldInspect.held, true);
    observer.framesHeld = false;

    const actSafeScroll = await tool.execute({
      action: "act",
      steps: [{ type: "scroll", deltaX: 0, deltaY: -240 }],
    });
    assert.equal(actSafeScroll.success, true);
    assert.equal(actSafeScroll.data.completedSteps, 1);
    assert.ok(actSafeScroll.data.afterAction, "returns afterAction verification snapshot");
    assert.equal(actSafeScroll.data.afterAction.activeApp, "Notes");

    const actConfirmRes = await tool.execute({
      action: "act",
      steps: [{ type: "click", elementId: 1 }],
    });
    assert.equal(actConfirmRes.success, true);
    assert.equal(actConfirmRes.data.pendingConfirmation, true);
  } finally {
    globalThis.window = prevWindow;
    useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: false });
    desktop.dispose();
  }
});
