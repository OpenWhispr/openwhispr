const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const test = require("node:test");
const { before, after } = require("node:test");
const { setImmediate } = require("node:timers/promises");
const {
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");

before(() => setDesktopControlReleaseOverrideForTests(true));
after(() => setDesktopControlReleaseOverrideForTests(null));
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const { DesktopAppLauncher } = require("../../src/helpers/desktop/appLauncher");
const { DesktopObserver } = require("../../src/helpers/desktop/desktopObserver");
const { createDesktopActionTool } = require("../../src/services/tools/desktopActionTool.ts");
const {
  createOpenDesktopTargetTool,
} = require("../../src/services/tools/openDesktopTargetTool.ts");
const {
  applyRemoteDesktopModeChange,
  useDesktopModeStore,
} = require("../../src/stores/desktopModeStore.ts");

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
    focusedElementId: 3,
    elements: [
      { id: 1, role: "AXButton", name: "Compose", enabled: true },
      { id: 2, role: "AXTextField", name: "Subject", enabled: true },
      { id: 3, role: "AXTextArea", name: "Message", enabled: true },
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
      openTarget: async (target, { mode }) => {
        if (mode === "preview") return { ok: true, preview: true };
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
    "list-routines",
    "delete-routine",
    "save-routine",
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
  useDesktopModeStore.setState({
    mode: "control",
    scopedApp: null,
    modeRevision: 0,
    hydrated: true,
  });
  t.after(() => {
    agent.dispose();
    globalThis.window = previous;
    useDesktopModeStore.setState({
      mode: "control",
      scopedApp: null,
      modeRevision: 0,
      hydrated: false,
    });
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

test("a scoped task prefers observation and asks for help when several processes match", async (t) => {
  const { api, actions, opened } = setup(t);
  useDesktopModeStore.setState({ mode: "background", scopedApp: "Editor" });
  const open = createOpenDesktopTargetTool();
  assert.match(open.description, /action='observe' first/);
  api.getObservation = async () => ({ ok: false, reason: "scoped_app_ambiguous" });
  const result = await createDesktopActionTool().execute({ action: "observe" });
  assert.equal(result.success, false);
  assert.equal(result.data.reason, "scoped_app_ambiguous");
  assert.match(result.displayText, /Do not launch another copy/);
  assert.deepEqual(opened, []);
  assert.deepEqual(actions, []);
  api.openTarget = async () => ({ ok: false, reason: "launch_failed" });
  const failed = await open.execute({ target: "Editor" });
  assert.match(failed.displayText, /found "Editor" but failed to open/);
  useDesktopModeStore.setState({ scopedApp: null });
  assert.doesNotMatch(createOpenDesktopTargetTool().description, /action='observe' first/);
});

test("repeated invisible app observations ask for recovery without acting on stale controls", async (t) => {
  const { api, tool, actions } = setup(t);
  const observe = () => tool.execute({ action: "observe", forceFresh: true });
  const getObservation = api.getObservation;
  assert.equal((await observe()).success, true);
  const missing = { ok: false, reason: "scoped_app_no_visible_windows" };
  api.getObservation = async () => missing;
  assert.doesNotMatch((await observe()).displayText, /Stop retrying/);
  const retry = await observe();
  assert.equal(retry.data.reason, missing.reason);
  assert.match(retry.displayText, /Stop retrying.*bring its window on screen/);
  const result = await tool.execute({ action: "act", steps: [click] });
  assert.equal(result.data.reason, "observation_required");
  assert.deepEqual(actions, []);
  api.getObservation = getObservation;
  assert.equal((await observe()).success, true);
  api.getObservation = async () => missing;
  assert.doesNotMatch((await observe()).displayText, /Stop retrying/);
});

test("background observation, action recheck and result use the same offscreen AX scope", async (t) => {
  const { invoke, client, actions, state, agent } = setup(t);
  applyRemoteDesktopModeChange(await invoke("set-mode", { mode: "background", scopedApp: "Mail" }));
  const tool = createDesktopActionTool();
  client.platform = "macos";
  client.snapshot = async () => ({ ok: false, reason: "scoped_app_no_visible_windows" });
  let collections = 0;
  client.collectElements = async ({ offscreenScope }) => {
    collections++;
    return {
      ...structuredClone(state),
      ok: true,
      snapshotId: "e" + collections,
      scopedApp: "Mail",
      offscreenScope,
      offscreenWindowId: 1,
      scopedPid: state.frontmostPid,
      scopedProcessStart: "p1",
      axPermissionGranted: true,
    };
  };
  const seen = await tool.execute({ action: "observe" });
  assert.equal(seen.success, true);
  assert.match(seen.data, /Compose/);
  const clicked = await tool.execute({ action: "act", steps: [click] });
  assert.equal(clicked.success, true);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].mode, "background");
  assert.equal(actions[0].offscreenSnapshotId, "e2");
  assert.equal(actions[0].resolvedElement.name, "Compose");
  assert.ok(collections >= 3);
  assert.equal(agent.observer.frames.latest(), null);
  state.frontmostPid++;
  const switched = await tool.execute({ action: "act", steps: [click] });
  assert.equal(switched.success, false);
  assert.equal(actions.length, 1);
});

test("a renderer override cannot enable offscreen access outside the selected Background app", async (t) => {
  const { invoke, client, actions } = setup(t);
  client.platform = "macos";
  client.snapshot = async () => ({ ok: false, reason: "scoped_app_no_visible_windows" });
  let collections = 0;
  client.collectElements = async () => {
    collections++;
    return { ok: false };
  };
  const override = { mode: "background", scopedApp: "Mail" };
  for (const selection of [
    { mode: "control", scopedApp: "Mail" },
    { mode: "background", scopedApp: null },
  ]) {
    await invoke("set-mode", selection);
    assert.equal((await invoke("get-observation", override)).ok, false);
    assert.equal((await invoke("run-plan", { ...override, steps: [click] })).ok, false);
  }
  assert.equal(collections, 0);
  assert.deepEqual(actions, []);
});

test("visible and hidden controls cannot substitute for each other between observation, action and approval", async (t) => {
  const { invoke, client, state, actions, approve } = setup(t);
  const scope = { mode: "background", scopedApp: "Mail" };
  await invoke("set-mode", scope);
  const identity = {
    scopedApp: scope.scopedApp,
    scopedPid: state.frontmostPid,
    scopedProcessStart: "p1",
  };
  client.platform = "macos";
  const originalSnapshot = client.snapshot;
  let hidden = true;
  let windowId = 1;
  client.snapshot = async () => {
    if (hidden) return { ok: false, reason: "scoped_app_no_visible_windows" };
    const { frame } = await originalSnapshot();
    return { ok: true, frame: { ...frame, ...identity } };
  };
  client.collectElements = async ({ offscreenScope }) => ({
    ...structuredClone(state),
    ...identity,
    ok: true,
    offscreenScope,
    offscreenWindowId: windowId,
    snapshotId: "e7",
    axPermissionGranted: true,
  });
  for (const first of [true, false]) {
    hidden = first;
    const seen = await invoke("get-observation", { ...scope, forceFresh: true });
    assert.equal(seen.ok, true);
    hidden = !first;
    const changed = await invoke("run-plan", {
      ...scope,
      observationId: seen.observationId,
      steps: [click],
    });
    assert.equal(changed.reason, "active_window_changed");
  }
  hidden = true;
  const previous = await invoke("get-observation", { ...scope, forceFresh: true });
  windowId++;
  const replaced = await invoke("run-plan", {
    ...scope,
    observationId: previous.observationId,
    steps: [click],
  });
  assert.equal(replaced.reason, "active_window_changed");
  const seen = await invoke("get-observation", { ...scope, forceFresh: true });
  const plan = await invoke("run-plan", {
    ...scope,
    observationId: seen.observationId,
    steps: [enter],
  });
  assert.equal(plan.status, "confirmation_required");
  windowId++;
  assert.equal((await approve(plan.pendingApproval.approvalId)).reason, "active_window_changed");
  const next = await invoke("get-observation", { ...scope, forceFresh: true });
  const nextPlan = await invoke("run-plan", {
    ...scope,
    observationId: next.observationId,
    steps: [enter],
  });
  hidden = false;
  assert.equal(
    (await approve(nextPlan.pendingApproval.approvalId)).reason,
    "active_window_changed"
  );
  assert.deepEqual(actions, []);
});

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
  await setImmediate();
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

const enter = { type: "key", key: "Enter" };

test("confirmation refreshes the exact application, window and focused control before dispatch", async (t) => {
  const { invoke, approve, state, actions, snapshots, client } = setup(t);
  const original = structuredClone(state);
  const snapshot = client.snapshot;
  for (const change of [
    { focusedElementId: 2 },
    { focusedElementId: null },
    { elements: state.elements.map((el) => (el.id === 3 ? { ...el, name: "Other message" } : el)) },
    { windowTitle: "New message" },
    { frontmostApp: "Browser" },
    { frontmostPid: 99 },
    null,
  ]) {
    Object.assign(state, original);
    await invoke("get-observation", { forceFresh: true });
    const plan = await invoke("run-plan", { steps: [enter] });
    const { approvalId } = plan.pendingApproval;
    const before = snapshots();
    if (change) Object.assign(state, change);
    else client.snapshot = async () => ({ ok: false, reason: "unavailable" });
    assert.equal((await approve(approvalId)).reason, "active_window_changed");
    assert.equal((await approve(approvalId)).reason, "approval_not_found");
    assert.equal((await invoke("wait-for-approval", { approvalId })).status, "failed");
    if (change) assert.equal(snapshots(), before + 1);
    client.snapshot = snapshot;
  }
  assert.deepEqual(actions, []);
});

test("cancelling a pending approval while its fresh observation is in flight revokes dispatch", async (t) => {
  const { invoke, approve, client, actions } = setup(t);
  const { pendingApproval } = await invoke("run-plan", { steps: [enter] });
  const pending = Promise.withResolvers();
  const snapshot = client.snapshot;
  client.snapshot = () => pending.promise;
  const confirmation = approve(pendingApproval.approvalId);
  assert.equal((await invoke("cancel-approval", pendingApproval)).cancelled, true);
  pending.resolve(await snapshot());
  assert.equal((await confirmation).reason, "aborted");
  assert.deepEqual(actions, []);
});

test("observed placeholder, native ID and duplicate controls protect actions and routine drag endpoints", async (t) => {
  const { tool, state, actions, invoke, agent } = setup(t);
  const field = state.elements[1];
  field.name = "";
  field.placeholder = "Subject";
  field.nativeId = "field-1";
  const type = { type: "type", elementId: 2, text: "Draft" };
  for (const mutate of [
    () => {
      field.placeholder = "To";
    },
    () => {
      field.nativeId = "field-2";
    },
    () => {
      state.elements.push({ ...field, id: 4 });
    },
  ]) {
    await tool.execute({ action: "observe", forceFresh: true });
    mutate();
    const result = await tool.execute({ action: "act", steps: [type] });
    assert.equal(result.data.reason, "element_identity_changed");
  }
  state.elements.pop();
  const save = { action: "save_routine", routineName: "Drag", steps: [drag] };
  assert.equal((await tool.execute(save)).data.reason, "observation_required");
  await tool.execute({ action: "observe", forceFresh: true });
  state.elements[0].name = "Folders";
  await agent.observer.getObservation({ forceFresh: true });
  assert.equal((await tool.execute(save)).data.reason, "element_identity_changed");
  await tool.execute({ action: "observe", forceFresh: true });
  assert.equal((await tool.execute(save)).success, true);
  for (const mutate of [
    () => {
      field.placeholder = "Cc";
    },
    () => {
      field.placeholder = "To";
      state.elements[0].name = "Compose";
    },
    () => {
      state.elements[0].name = "Folders";
      state.elements.push({ ...field, id: 4 });
    },
  ]) {
    mutate();
    const replay = await invoke("replay-routine", { idOrName: "Drag" });
    assert.equal(replay.reason, "routine_target_changed");
  }
  assert.deepEqual(actions, []);
  state.elements.pop();
  state.elements[0].id = 5;
  field.id = 6;
  assert.equal((await invoke("replay-routine", { idOrName: "Drag" })).ok, true);
  assert.equal(actions[0].resolvedFrom.id, 5);
  assert.equal(actions[0].resolvedTo.id, 6);
});

test("delayed tools retain turn mode and scope through round trips and late renderer notifications", async (t) => {
  const { invoke, actions, opened } = setup(t);
  for (const [from, to] of [
    [{ mode: "control" }, { mode: "preview" }],
    [{ mode: "preview" }, { mode: "control" }],
    [
      { mode: "background", scopedApp: "Mail" },
      { mode: "background", scopedApp: "Notes" },
    ],
  ]) {
    applyRemoteDesktopModeChange(await invoke("set-mode", from));
    const tool = createDesktopActionTool();
    const open = createOpenDesktopTargetTool();
    const changed = await invoke("set-mode", to);
    assert.equal((await tool.execute({ action: "act", steps: [tab] })).data.reason, "mode_changed");
    assert.equal((await open.execute({ target: "Mail" })).data.reason, "mode_changed");
    const reverted = await invoke("set-mode", from);
    assert.equal((await tool.execute({ action: "act", steps: [tab] })).data.reason, "mode_changed");
    applyRemoteDesktopModeChange(changed);
    applyRemoteDesktopModeChange(reverted);
    assert.equal((await tool.execute({ action: "act", steps: [tab] })).data.reason, "mode_changed");
    assert.equal((await open.execute({ target: "Mail" })).data.reason, "mode_changed");
  }
  assert.deepEqual(actions, []);
  assert.deepEqual(opened, []);
});

test("a cancelled routine lookup cannot delete the matched routine", async (t) => {
  const { tool, api } = setup(t);
  const pending = Promise.withResolvers();
  const controller = new AbortController();
  api.listRoutines = () => pending.promise;
  api.deleteRoutine = t.mock.fn();
  const request = tool.execute(
    { action: "delete_routine", routineName: "Example" },
    { signal: controller.signal }
  );
  controller.abort();
  pending.resolve({ ok: true, routines: [{ name: "Example", id: "1" }] });
  assert.equal((await request).data.reason, "aborted");
  assert.equal(api.deleteRoutine.mock.callCount(), 0);
});

test("approved preview actions, routines and launches report no writes even with a late waiter", async (t) => {
  const { invoke, actions, opened, api, approve } = setup(t);
  applyRemoteDesktopModeChange(await invoke("set-mode", { mode: "preview" }));
  const tool = createDesktopActionTool();
  const open = createOpenDesktopTargetTool();
  await invoke("save-routine", { name: "Submit", steps: [enter] });
  const batch = await invoke("run-plan", { steps: [tab] });
  assert.deepEqual(batch.executedSteps, []);
  assert.equal(batch.previewedSteps.length, 1);
  api.waitForApproval = async ({ approvalId }) => {
    assert.equal((await approve(approvalId)).preview, true);
    const outcome = await invoke("wait-for-approval", { approvalId });
    assert.equal(outcome.preview, true);
    return outcome;
  };
  for (const [client, args] of [
    [tool, { action: "act", steps: [tab, enter] }],
    [tool, { action: "replay_routine", routineName: "Submit" }],
    [open, { target: "Terminal" }],
  ]) {
    const result = await client.execute(args);
    assert.equal(result.data.preview, true, JSON.stringify(result));
    assert.equal(result.data.approved, true);
    assert.equal(result.data.opened, undefined);
    assert.match(result.displayText, /Preview only/);
    if (client === tool) assert.equal(result.data.completedSteps, 0);
  }
  assert.deepEqual(actions, []);
  assert.deepEqual(opened, []);
});

test("partial text insertion is propagated through regular and approved plans", async (t) => {
  const { tool, api, invoke, approve, client } = setup(t);
  client.executeStep = async () => ({
    ok: false,
    textInserted: true,
    reason: "text_inserted_caret_failed",
  });
  api.waitForApproval = async ({ approvalId }) => {
    await approve(approvalId);
    return invoke("wait-for-approval", { approvalId });
  };
  for (const submit of [false, true]) {
    const result = await tool.execute({
      action: "act",
      steps: [{ type: "type", text: "Draft", submit }],
    });
    assert.equal(result.success, false);
    assert.equal(result.data.textInserted, true, JSON.stringify(result));
    assert.match(result.displayText, /Text was inserted/);
    assert.equal(result.data.completedSteps, 0);
  }
});

for (const [host, platform] of [
  ["win32", "windows"],
  ["linux", "linux"],
]) {
  test(`routine save and replay normalize keys and launchers for ${platform}, including legacy defaults`, async (t) => {
    const launch = t.mock.fn(async () => ({ ok: true }));
    const { agent, actions, tool, invoke, approve } = setup(t, {
      appLauncher: { openTarget: launch },
    });
    const store = agent.getRoutinesStore();
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: host });
    t.after(() => Object.defineProperty(process, "platform", descriptor));
    const deleteKey = { type: "key", key: "Delete" };
    const open = { type: "open", target: "Downloads" };
    const saved = await tool.execute({
      action: "save_routine",
      routineName: "Test key",
      steps: [deleteKey],
    });
    assert.equal(saved.success, true, JSON.stringify(saved));
    const routine = store.getRoutine("Test key");
    assert.equal(routine.platform, platform);
    assert.equal(routine.steps[0].key, "delete");
    const replay = await invoke("replay-routine", { idOrName: routine.id });
    assert.equal(replay.status, "confirmation_required");
    assert.equal((await approve(replay.pendingApproval.approvalId)).ok, true);
    assert.equal(actions[0].step.key, "delete");
    await tool.execute({ action: "save_routine", routineName: "Launcher", steps: [open] });
    await invoke("replay-routine", { idOrName: "Launcher" });
    assert.equal(launch.mock.calls[0].arguments[1].platform, platform);
    store.saveRoutine({ name: "Legacy launcher", platform: "macos", steps: [open] });
    await invoke("replay-routine", { idOrName: "Legacy launcher" });
    assert.equal(launch.mock.calls[1].arguments[1].platform, platform);
    store.saveRoutine({ name: "Legacy key", platform: "macos", steps: [deleteKey] });
    assert.equal(
      (await invoke("replay-routine", { idOrName: "Legacy key" })).reason,
      "routine_needs_resave"
    );
    assert.equal(actions.length, 1);
  });
}

test("a button receipt uses the pinned label, never the next page's reused ID or a stalled click", async (t) => {
  const { state, client } = setup(t);
  state.lumaGrid = { cols: 16, rows: 10, samples: Array(160).fill(80) };
  const buttons = [];
  const tool = createDesktopActionTool({ onButtonClick: (button) => buttons.push(button) });
  const act = () => tool.execute({ action: "act", steps: [click] });
  await tool.execute({ action: "observe" });
  assert.equal((await act()).data.verification.status, "stalled");
  assert.deepEqual(buttons, []);
  client.executeStep = async () => {
    state.elements =
      state.elements[0].name === "Compose"
        ? [{ id: 1, role: "Button", name: "Continue", enabled: true }]
        : [];
    return { ok: true };
  };
  const done = await act();
  assert.equal(done.success, true, JSON.stringify(done));
  assert.deepEqual(buttons, [{ app: "Mail", name: "Compose" }]);
  assert.equal(done.data.clickedButton, undefined);
  assert.doesNotMatch(JSON.stringify(done.data), /Compose/);
  const final = await act();
  assert.equal(final.data.afterAction.elementCount, 0);
  assert.deepEqual(buttons[1], { app: "Mail", name: "Continue" });
});

test("background typing verifies the exact value in the same unique field without reading a label as evidence", async (t) => {
  const { invoke, client, state } = setup(t);
  applyRemoteDesktopModeChange(await invoke("set-mode", { mode: "background", scopedApp: "Mail" }));
  const snapshot = client.snapshot;
  client.snapshot = async () => {
    const result = await snapshot();
    Object.assign(result.frame, { scopedApp: "Mail", scopedPid: 12, scopedProcessStart: "p1" });
    return result;
  };
  const verified = [];
  const tool = createDesktopActionTool({ onVerifiedField: (field) => verified.push(field) });
  state.elements[1].role = "Edit";
  const original = structuredClone(state);
  for (const change of [
    () => {},
    () => {
      state.elements[1].value = "Blue extra";
    },
    () => {
      state.elements[1].value = "";
      state.elements[2].value = "Blue";
    },
    () => {
      state.elements[1].name = 'Subject value="Blue"';
    },
    () => {
      state.elements.push({ ...state.elements[1], id: 4 });
    },
    () => {
      state.windowTitle = "Another message";
    },
  ]) {
    Object.assign(state, structuredClone(original));
    await tool.execute({ action: "observe", forceFresh: true });
    client.executeStep = async () => {
      state.elements[1].value = "Blue";
      change();
      return { ok: true };
    };
    const result = await tool.execute({
      action: "act",
      steps: [{ type: "type", elementId: 2, text: "Blue", submit: false }],
    });
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.data.verifiedField, undefined);
    assert.deepEqual(verified, [{ app: "Mail", name: "Subject" }]);
  }
});

test("implicit keystrokes and typing cannot move to a different field after observation", async (t) => {
  const { state, tool, actions } = setup(t);
  for (const step of [tab, { type: "type", text: "Draft" }]) {
    await tool.execute({ action: "observe", forceFresh: true });
    state.focusedElementId = state.focusedElementId === 2 ? 3 : 2;
    const result = await tool.execute({ action: "act", steps: [step] });
    assert.equal(result.data.reason, "focused_element_changed");
  }
  assert.deepEqual(actions, []);
});

test("a missing element snapshot cannot be replaced by an unrelated cached list", async (t) => {
  const { agent, invoke, actions } = setup(t);
  await invoke("get-observation", { forceFresh: true });
  const observation = await agent.observer.getObservation();
  agent.observer.getObservation = async () => ({
    ...observation,
    elements: [],
    frame: { ...observation.frame, elementSnapshotId: "missing" },
  });
  const result = await invoke("run-plan", { steps: [click] });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.deepEqual(actions, []);
});
