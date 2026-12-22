const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const test = require("node:test");
const { setImmediate } = require("node:timers/promises");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const { DesktopAppLauncher } = require("../../src/helpers/desktop/appLauncher");
const { DesktopObserver } = require("../../src/helpers/desktop/desktopObserver");
const { createDesktopActionTool } = require("../../src/services/tools/desktopActionTool.ts");
const {
  createOpenDesktopTargetTool,
} = require("../../src/services/tools/openDesktopTargetTool.ts");
const { useDesktopModeStore } = require("../../src/stores/desktopModeStore.ts");

function setup(t, options = {}) {
  const handlers = new Map();
  const event = { sender: Object.assign(new EventEmitter(), { id: 42, send: () => {} }) };
  const invoke = (channel, data) => handlers.get("desktop-agent:" + channel)(event, data);
  const actions = [];
  const started = [];
  const opened = [];
  let snapshots = 0;
  let clock = 10000;
  const state = {
    frontmostApp: "Mail",
    frontmostPid: 12,
    windowTitle: "Inbox",
    elements: [
      { id: 1, role: "AXButton", name: "Compose", enabled: true },
      { id: 2, role: "AXTextField", name: "Subject", enabled: true },
    ],
  };
  const client = Object.assign(new EventEmitter(), {
    isRunning: false,
    isAvailable: () => true,
    start: async (config) => {
      started.push(config);
      client.isRunning = true;
      return { ok: true };
    },
    stop: async () => {
      client.isRunning = false;
      return { ok: true };
    },
    abortExecution: async () => ({ ok: true }),
    configure: async () => ({ ok: true }),
    executeStep: async (payload) => {
      actions.push(payload);
      return { ok: true };
    },
    snapshot: async () => ({
      ok: true,
      frame: {
        ...structuredClone(state),
        frameId: ++snapshots,
        elementSnapshotId: "e" + snapshots,
        capturedAt: clock,
        jpegBase64: "jpeg",
        width: 800,
        height: 600,
      },
    }),
  });
  const now = () => clock;
  const observer = new DesktopObserver({ client, now });
  const agent = registerDesktopAgentIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    BrowserWindowClass: { getAllWindows: () => [] },
    warmCatalogOnStart: false,
    routinesDbPath: ":memory:",
    observer,
    appLauncher: {
      openTarget: async (target) => {
        opened.push(target);
        return { ok: true, target: { kind: "app", displayName: target } };
      },
    },
    now,
    ...options,
  });
  const previous = globalThis.window;
  const api = {};
  for (const channel of [
    "run-plan",
    "get-observation",
    "open-target",
    "replay-routine",
    "abort-execution",
    "cancel-approval",
    "wait-for-approval",
    "reset-killswitch",
  ]) {
    api[channel.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = (args) =>
      invoke(channel, args);
  }
  globalThis.window = { electronAPI: { desktopAgent: api } };
  useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: true });
  t.after(() => {
    agent.dispose();
    globalThis.window = previous;
    useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: false });
  });
  const desktopSession = {};
  return {
    agent,
    invoke,
    client,
    actions,
    started,
    state,
    opened,
    api,
    desktopSession,
    tool: createDesktopActionTool({ desktopSession }),
    open: createOpenDesktopTargetTool({ desktopSession }),
    snapshots: () => snapshots,
    approve: async (approvalId) => {
      clock += 500;
      return invoke("confirm-approval", { approvalId, isTrusted: true });
    },
  };
}

const click = { type: "click", elementId: 1 };
const tab = { type: "key", key: "Tab" };
const drag = { type: "drag", from: { elementId: 1 }, to: { elementId: 2 } };

test("observe -> act rejects reassigned IDs, either end of a drag and changed app/window identities", async (t) => {
  const { tool, actions, state } = setup(t);
  for (const [step, change] of [
    [
      click,
      () => {
        state.elements[0].name = "Folders";
      },
    ],
    [
      { type: "type", elementId: 2, text: "Draft" },
      () => {
        state.elements[1].name = "To";
      },
    ],
    [
      drag,
      () => {
        state.elements[0].role = "AXMenu";
      },
    ],
    [
      drag,
      () => {
        state.elements[1].name = "Recipient";
      },
    ],
    [
      click,
      () => {
        state.frontmostPid++;
      },
    ],
    [
      click,
      () => {
        state.windowTitle = "Sent";
      },
    ],
  ]) {
    const seen = await tool.execute({ action: "observe", forceFresh: true });
    assert.equal(seen.success, true);
    change();
    const result = await tool.execute({ action: "act", steps: [step] });
    assert.equal(result.data.status, "stale_observation", JSON.stringify(result));
    assert.equal(actions.length, 0);
  }
  const unbound = await tool.execute({ action: "act", steps: [click] });
  assert.equal(unbound.data.reason, "observation_required");
});

test("opening an app supplies the target identity, and a valid action returns verification without a second post-action snapshot", async (t) => {
  const { open, tool, actions, state, snapshots } = setup(t);
  const result = await open.execute({ target: "Mail" });
  assert.equal(result.success, true);
  assert.match(result.data.observation.elementSummary, /Compose/);
  state.elements[0].name = "Folders";
  const changed = await tool.execute({ action: "act", steps: [click] });
  assert.equal(changed.data.reason, "element_identity_changed");
  assert.equal(actions.length, 0);
  await tool.execute({ action: "observe" });
  const before = snapshots();
  const acted = await tool.execute({ action: "act", steps: [tab] });
  assert.equal(acted.success, true, JSON.stringify(acted));
  assert.equal(actions.length, 1);
  assert.ok(acted.data.verification.status);
  assert.equal(snapshots() - before, 2);
});

test("changing mode or scope invalidates pending approval cards and rejects old requests", async (t) => {
  const { agent, invoke, opened, approve } = setup(t);
  for (const next of [{ mode: "preview" }, { mode: "control", scopedApp: "Mail" }]) {
    await invoke("set-mode", { mode: "control", scopedApp: null });
    const request = await invoke("open-target", { target: "Terminal", mode: "control" });
    assert.equal(request.reason, "confirmation_required");
    const { approvalId } = request.pendingApproval;
    const pending = invoke("wait-for-approval", { approvalId });
    await invoke("set-mode", next);
    assert.equal((await pending).status, "cancelled");
    assert.equal((await approve(approvalId)).ok, false);
    assert.equal(agent.approvals.size, 0);
    const stale = await invoke("open-target", {
      mode: "control",
      scopedApp: "Notes",
      target: "Mail",
    });
    assert.equal(stale.reason, "mode_changed");
    assert.deepEqual(opened, []);
  }
});

test("stop, account reset and Preview cancel both running and queued batches", async (t) => {
  const { invoke, agent, actions } = setup(t);
  for (const cancel of [
    () => invoke("abort-execution", { reason: "window_closed" }),
    () => agent.resetSession(),
    () => invoke("set-mode", { mode: "preview" }),
  ]) {
    await invoke("set-mode", { mode: "background" });
    const active = invoke("run-plan", {
      mode: "background",
      steps: [{ type: "wait", durationMs: 1000 }, tab],
    });
    const queued = invoke("run-plan", { mode: "background", steps: [tab] });
    await setImmediate();
    assert.equal(agent.executor._activeWaits.size, 1);
    await cancel();
    const results = await Promise.all([active, queued]);
    assert.deepEqual(
      results.map((r) => r.status),
      ["stopped", "stopped"]
    );
    assert.deepEqual(actions, []);
  }
});

test("turn cancellation never resets Stop or leaves a late approval actionable", async (t) => {
  const { api, tool, open, agent, actions, opened } = setup(t);
  let resets = 0;
  api.resetKillswitch = async () => {
    resets++;
  };
  for (const [client, args] of [
    [tool, { action: "act", steps: [tab] }],
    [tool, { action: "replay_routine", routineName: "Task" }],
    [open, { target: "Terminal" }],
  ]) {
    const controller = new AbortController();
    const request = client.execute(args, { signal: controller.signal });
    controller.abort();
    const result = await request;
    assert.equal(result.data.reason, "aborted");
    assert.equal(agent.approvals.size, 0);
  }
  assert.equal(resets, 0);
  assert.deepEqual(actions, []);
  assert.deepEqual(opened, []);
});

test("routine approval reports the first unexecuted step and never claims completion", async (t) => {
  const { invoke, tool, api, actions, approve } = setup(t);
  const saved = await invoke("save-routine", {
    name: "Submit and move",
    steps: [{ type: "key", key: "Enter" }, tab],
  });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  api.waitForApproval = async ({ approvalId }) => {
    // Confirm before the listener attaches to reproduce a fast click.
    const approved = await approve(approvalId);
    assert.equal(approved.ok, true);
    return invoke("wait-for-approval", { approvalId });
  };
  const result = await tool.execute({ action: "replay_routine", routineName: "Submit and move" });
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.data.reason, "partial_completion");
  assert.equal(result.data.completedSteps, 1);
  assert.equal(result.data.firstUnexecutedStep, 2);
  assert.deepEqual(
    actions.map(({ step }) => step.key.toLowerCase()),
    ["enter"]
  );
});

test("disabled screen sharing blocks all captures, keeps launches and permits keyboard shortcuts without streaming", async (t) => {
  let consent = false;
  const { agent, invoke, snapshots, started, opened } = setup(t, {
    canStreamScreen: () => consent,
    autoStartObserver: true,
  });
  await invoke("set-window-active", { active: true });
  for (const channel of [
    "get-observation",
    "inspect-region",
    "run-plan",
    "replay-routine",
    "start-live-session",
    "start-observer",
  ]) {
    const result = await invoke(channel, { steps: [tab] });
    assert.equal(result.ok, false, channel);
  }
  assert.equal((await invoke("open-target", { target: "Mail" })).ok, true);
  assert.deepEqual(opened, ["Mail"]);
  assert.equal(snapshots(), 0);
  assert.equal(started.length, 0);
  const shortcut = await invoke("evaluate-instant", { text: "zoom in", mode: "control" });
  assert.equal(shortcut.executed, true, JSON.stringify(shortcut));
  assert.equal(started[0].fps, 0);
  assert.equal(started[0].includeElements, false);
  consent = true;
  await agent.refreshScreenConsent();
  assert.equal((await invoke("get-observation")).ok, true);
  consent = false;
  await agent.refreshScreenConsent();
  assert.equal(agent.observer.frames.latest(), null);
  assert.equal(agent.observer.client.isRunning, false);
});

test("revocation during snapshot startup discards the response and stops the pending observer", async (t) => {
  let consent = true;
  const { agent, client, invoke } = setup(t, { canStreamScreen: () => consent });
  const pending = Promise.withResolvers();
  let stopped = 0;
  client.start = () => pending.promise;
  client.stop = async () => {
    stopped++;
  };
  const observing = invoke("get-observation");
  consent = false;
  await agent.refreshScreenConsent();
  assert.equal(stopped, 1);
  pending.resolve({ ok: true });
  const result = await observing;
  assert.equal(result.ok, false);
  assert.equal(result.frame, undefined);
});

test("mode switch while an app lookup is outstanding cancels the actual launch", async (t) => {
  const launch = t.mock.fn();
  const pending = Promise.withResolvers();
  const appLauncher = new DesktopAppLauncher({ openExternal: launch });
  appLauncher.resolveTarget = () => pending.promise;
  const { invoke } = setup(t, { appLauncher });
  const request = invoke("open-target", { target: "Mail", mode: "control" });
  await setImmediate();
  await invoke("set-mode", { mode: "preview" });
  pending.resolve({ ok: true, target: { kind: "url", url: "https://example.com" } });
  assert.equal((await request).reason, "aborted");
  assert.equal(launch.mock.callCount(), 0);
});

test("approval is single-use even during dispatch, and Stop resolves the waiter before a late reply", async (t) => {
  const { invoke, approve, client } = setup(t);
  const pending = Promise.withResolvers();
  client.executeStep = () => pending.promise;
  const plan = await invoke("run-plan", { steps: [{ type: "key", key: "Enter" }] });
  const { approvalId } = plan.pendingApproval;
  const confirmation = approve(approvalId);
  const waiter = invoke("wait-for-approval", { approvalId });
  assert.equal((await approve(approvalId)).reason, "approval_not_found");
  await invoke("abort-execution");
  assert.equal((await waiter).status, "cancelled");
  pending.resolve({ ok: true });
  assert.equal((await confirmation).ok, false);
});

test("live IPC uses main credentials and current scope, and revocation disconnects immediately", async (t) => {
  const liveTransport = Object.assign(new EventEmitter(), {
    connected: false,
    connect: async (config) => {
      liveTransport.connected = true;
      liveTransport.config = config;
    },
    disconnect: async () => {
      liveTransport.connected = false;
      return { ok: true };
    },
  });
  let live = true;
  const { agent, invoke } = setup(t, {
    liveTransport,
    getGeminiApiKey: () => "main",
    canUseLive: () => live,
  });
  await invoke("set-mode", { mode: "background", scopedApp: "Mail" });
  assert.equal((await invoke("start-live-session", { mode: "control" })).ok, false);
  const start = await invoke("start-live-session", {
    mode: "background",
    apiKey: "renderer",
    gatewayUrl: "https://example.com",
    model: "renderer",
    platform: "other",
  });
  assert.equal(start.ok, true);
  assert.deepEqual(liveTransport.config, { apiKey: "main", mode: "background", scopedApp: "Mail" });
  live = false;
  await agent.refreshScreenConsent();
  assert.equal(liveTransport.connected, false);
  assert.equal((await invoke("send-live-audio", { pcmBase64: "AA==" })).ok, false);
});

test("ending a live call during setup reports cancellation if the pending handshake later fails", async (t) => {
  const connection = Promise.withResolvers();
  const liveTransport = Object.assign(new EventEmitter(), {
    connected: false,
    connect: () => connection.promise,
    disconnect: async () => ({ ok: true }),
  });
  const { invoke } = setup(t, { liveTransport });
  const start = invoke("start-live-session", { mode: "control" });
  await invoke("stop-live-session");
  connection.reject(new Error("closed during setup"));
  assert.equal((await start).reason, "session_cancelled");
});
