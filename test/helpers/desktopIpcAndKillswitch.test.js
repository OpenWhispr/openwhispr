const test = require("node:test");
const { before, after } = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const {
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");

before(() => setDesktopControlReleaseOverrideForTests(true));
after(() => setDesktopControlReleaseOverrideForTests(null));

const {
  KillswitchMonitor,
  OPENWHISPR_INJECTED_EVENT_TAG,
} = require("../../src/helpers/desktop/killswitchMonitor");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");

test("KillswitchMonitor triggers on double-Escape within 1.0 s and deduplicates simultaneous cross-source reports", () => {
  assert.equal(OPENWHISPR_INJECTED_EVENT_TAG, 0x4f574650);

  const monitor = new KillswitchMonitor({ windowMs: 1000, crossSourceDedupMs: 40 });
  const events = [];
  monitor.on("triggered", (payload) => events.push(payload));

  // Single physical press reported by both native hook and focused renderer up to 120 ms apart must NOT trigger.
  assert.equal(monitor.onEscape(1000, { source: "native" }), false);
  assert.equal(monitor.onEscape(1120, { source: "renderer" }), false);
  assert.equal(monitor.stopped, false);

  // Second press >1000 ms later resets the window without triggering.
  assert.equal(monitor.onEscape(2500, { source: "native" }), false);
  assert.equal(monitor.stopped, false);

  // Second Escape 320 ms later triggers emergency stop.
  assert.equal(monitor.onEscape(2820, { source: "native" }), true);
  assert.equal(monitor.stopped, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].source, "double-escape");

  monitor.reset();
  assert.equal(monitor.stopped, false);
});

test("registerDesktopAgentIpc evaluates instant commands into JSON steps, enforces policy & safety gate, and broadcasts Mac/Windows double-Escape stop", async () => {
  const handlers = new Map();
  const broadcasts = [];
  let clock = 5000;
  let policySnapshot = {
    success: true,
    status: "unmanaged",
    managed: false,
    policy: null,
  };
  const executedSteps = [];
  const globeStub = new EventEmitter();
  const winKeyStub = new EventEmitter();

  const fakeIpcMain = {
    handle: (channel, fn) => handlers.set(channel, fn),
  };
  const FakeBrowserWindow = {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (channel, payload) => broadcasts.push([channel, payload]),
        },
      },
    ],
  };

  const controller = registerDesktopAgentIpc({
    ipcMain: fakeIpcMain,
    BrowserWindowClass: FakeBrowserWindow,
    isAllowedSender: (ev) => ev?.trusted === true,
    getPolicySnapshot: () => policySnapshot,
    globeKeyManager: globeStub,
    windowsKeyManager: winKeyStub,
    executeStep: async (step) => {
      executedSteps.push(step);
      return { ok: true };
    },
    now: () => clock,
  });

  const evaluate = handlers.get("desktop-agent:evaluate-instant");
  const reset = handlers.get("desktop-agent:reset-killswitch");
  const trustedEvent = { trusted: true };
  assert.equal(controller.controlWarmupSignal({}), null);
  const warmup = controller.controlWarmupSignal(trustedEvent);
  assert.equal(warmup.aborted, false);

  // 1. Live instant scroll executes structured JSON step and seeds 15-second repeat state
  const res1 = await evaluate(trustedEvent, {
    text: "scroll down 2",
    mode: "background",
    platform: "macos",
  });
  assert.equal(res1.matched, true);
  assert.equal(res1.executed, true);
  assert.deepEqual(executedSteps, [{ type: "scroll", x: 640, y: 400, deltaX: 0, deltaY: 240 }]);

  clock += 3000;
  // Calling reset-killswitch while NOT stopped (as AgentWindow does on each turn) preserves scrollRepeat
  await reset(trustedEvent);
  const resRepeat = await evaluate(trustedEvent, {
    text: "a little more",
    mode: "background",
    platform: "macos",
  });
  assert.equal(resRepeat.executed, true);
  assert.deepEqual(executedSteps, [
    { type: "scroll", x: 640, y: 400, deltaX: 0, deltaY: 240 },
    { type: "scroll", x: 640, y: 400, deltaX: 0, deltaY: 120 },
  ]);

  // 2. Dangerous typed shell command is denied by DesktopSafetyGate
  const dangerous = await evaluate(trustedEvent, {
    text: 'type "rm -rf /tmp/data"',
    mode: "control",
    platform: "macos",
  });
  assert.equal(dangerous.matched, true);
  assert.equal(dangerous.executed, false);
  assert.equal(dangerous.executionReason, "denied");
  assert.equal(dangerous.verdicts[0].decision, "deny");

  // 3. Stop utterance is flagged without matching as an action, and Assist mode only matches `open`
  const stopRes = await evaluate(trustedEvent, { text: "please stop" });
  assert.deepEqual(stopRes, { matched: false, isStop: true });

  const assistNonOpen = await evaluate(trustedEvent, { text: "zoom in", mode: "assist" });
  assert.deepEqual(assistNonOpen, { matched: false, isStop: false });

  const assistOpen = await evaluate(trustedEvent, { text: "open github.com", mode: "assist" });
  assert.equal(assistOpen.matched, true);
  assert.equal(assistOpen.action.kind, "open");

  // 4. Managed org policy disabling desktopControlEnabled refuses instant actions
  policySnapshot = {
    success: true,
    status: "managed",
    managed: true,
    policy: {
      features: {
        agentEnabled: true,
        screenContextEnabled: true,
        desktopControlEnabled: false,
      },
    },
  };
  const blockedByOrg = await evaluate(trustedEvent, {
    text: "zoom in",
    mode: "background",
  });
  assert.equal(blockedByOrg.matched, true);
  assert.equal(blockedByOrg.executed, false);
  assert.equal(blockedByOrg.blockedReason, "policy_blocked");
  assert.equal(controller.controlWarmupSignal(trustedEvent), null);
  assert.equal(warmup.aborted, true);
  assert.ok(
    broadcasts.some(
      ([channel, payload]) => channel === "desktop-agent:mode-changed" && payload?.mode === "assist"
    )
  );

  policySnapshot = { success: true, status: "unmanaged", managed: false, policy: null };
  const stopBroadcasts = () =>
    broadcasts.filter(([channel]) => channel === "desktop-agent:emergency-stop");

  // 5. macOS native double-Escape via globeKeyManager broadcasts emergency stop & blocks until reset
  await handlers.get("desktop-agent:set-mode")(trustedEvent, { mode: "background" });
  const background = controller.controlWarmupSignal(trustedEvent);
  await handlers.get("desktop-agent:set-mode")(trustedEvent, {
    mode: "background",
    scopedApp: "Editor",
  });
  assert.equal(background.aborted, false);
  assert.equal(controller.controlWarmupSignal(trustedEvent), background);
  globeStub.emit("escape-down");
  clock += 250;
  globeStub.emit("escape-down");
  assert.equal(stopBroadcasts().length, 1);
  assert.equal(background.aborted, true);
  assert.equal(controller.controlWarmupSignal(trustedEvent), null);

  const whileStopped = await evaluate(trustedEvent, { text: "zoom in", mode: "background" });
  assert.equal(whileStopped.blockedReason, "killswitch_active");

  await reset(trustedEvent);
  await handlers.get("desktop-agent:set-mode")(trustedEvent, { mode: "preview" });
  const afterReset = await evaluate(trustedEvent, { text: "zoom in", mode: "preview" });
  assert.equal(afterReset.blockedReason, undefined);
  assert.equal(afterReset.executionReason, "preview");

  // 6. Windows native ESCAPE_DOWN deduplicates multi-listener bursts and triggers on distinct Esc x2
  clock += 2000;
  winKeyStub.emit("escape-down", "F8");
  clock += 5;
  winKeyStub.emit("escape-down", "RightAlt");
  assert.equal(stopBroadcasts().length, 1);
  clock += 300;
  winKeyStub.emit("escape-down", "F8");
  assert.equal(stopBroadcasts().length, 2);

  controller.dispose();
});
