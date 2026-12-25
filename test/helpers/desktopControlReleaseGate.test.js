const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const React = require("react");

const {
  DESKTOP_CONTROL_RELEASE_ENABLED,
  isDesktopControlReleaseEnabled,
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const { DesktopObserver } = require("../../src/helpers/desktop/desktopObserver");
const { DesktopRoutinesStore } = require("../../src/helpers/desktop/desktopRoutinesStore");
const { productOperationAllowed } = require("../../src/helpers/productPolicy");
const {
  createOpenDesktopTargetTool,
} = require("../../src/services/tools/openDesktopTargetTool.ts");
const { createDesktopActionTool } = require("../../src/services/tools/desktopActionTool.ts");
const {
  applyRemoteDesktopModeChange,
  hydrateDesktopMode,
  setDesktopControlMode,
  useDesktopModeStore,
} = require("../../src/stores/desktopModeStore.ts");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

test("release gate defaults off and blocks all main-process desktop-agent execution, warmup, observer, and killswitch paths", async (t) => {
  t.after(() => setDesktopControlReleaseOverrideForTests(null));
  assert.equal(DESKTOP_CONTROL_RELEASE_ENABLED, false);
  assert.equal(isDesktopControlReleaseEnabled(), false);

  const handlers = new Map();
  const broadcasts = [];
  let warmUpCalls = 0;
  let openCalls = 0;
  let observerStartCalls = 0;
  let observerSnapshotCalls = 0;
  let executeStepCalls = 0;
  let listAppsCalls = 0;
  let liveConnectCalls = 0;
  let clock = 10_000;

  const globeStub = new EventEmitter();
  const winKeyStub = new EventEmitter();
  const fakeClient = Object.assign(new EventEmitter(), {
    isAvailable: () => true,
    isRunning: false,
    start: async () => {
      observerStartCalls += 1;
      fakeClient.isRunning = true;
      return { ok: true };
    },
    stop: async () => {
      fakeClient.isRunning = false;
      return { ok: true };
    },
    snapshot: async () => {
      observerSnapshotCalls += 1;
      return { ok: true, frame: { frameId: "f1", width: 1280, height: 800, jpegBase64: "abc" } };
    },
  });
  const observer = new DesktopObserver({ client: fakeClient, now: () => clock });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-desktop-gate-"));
  const routinesDbPath = path.join(tmpDir, "desktop-routines.db");
  let controller = null;
  // node:test executes t.after hooks in FIFO order: dispose SQLite handles before removing tmpDir.
  t.after(() => {
    controller?.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Seed an existing upgraded-user routines database before registering gated IPC.
  const seedStore = new DesktopRoutinesStore({ dbPath: routinesDbPath, now: () => clock });
  seedStore.saveRoutine({
    id: "rtn_existing",
    accountId: "acct-1",
    name: "Existing Routine",
    platform: "macos",
    steps: [{ step: { type: "open", target: "Notes" } }],
  });
  seedStore.close();

  controller = registerDesktopAgentIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), removeHandler: () => {} },
    BrowserWindowClass: {
      getAllWindows: () => [
        {
          isDestroyed: () => false,
          webContents: {
            isDestroyed: () => false,
            send: (ch, payload) => broadcasts.push([ch, payload]),
          },
        },
      ],
    },
    isAllowedSender: () => true,
    getPolicySnapshot: () => ({ success: true, status: "unmanaged", managed: false, policy: null }),
    canStreamScreen: () => true,
    canUseLive: () => true,
    getGeminiApiKey: () => "fake-gemini-key",
    globeKeyManager: globeStub,
    windowsKeyManager: winKeyStub,
    observer,
    routinesDbPath,
    warmCatalogOnStart: true,
    autoStartObserver: true,
    listApps: async () => {
      listAppsCalls += 1;
      return [{ name: "Notes" }];
    },
    appLauncher: {
      warmUp: async () => {
        warmUpCalls += 1;
      },
      openTarget: async () => {
        openCalls += 1;
        return { ok: true };
      },
    },
    liveTransport: Object.assign(new EventEmitter(), {
      connected: false,
      resuming: false,
      isSessionRotationDue: false,
      mode: "assist",
      scopedApp: null,
      connect: async () => {
        liveConnectCalls += 1;
      },
      disconnect: async () => {},
      sendAudioPcm16: () => true,
    }),
    executeStep: async () => {
      executeStepCalls += 1;
      return { ok: true };
    },
    now: () => clock,
  });

  const event = { sender: Object.assign(new EventEmitter(), { id: 1 }) };
  const invoke = (name, payload) => handlers.get(`desktop-agent:${name}`)(event, payload);

  assert.equal(warmUpCalls, 0, "startup must not warm app launcher catalog while gated");
  assert.equal(controller.controlWarmupSignal(event), null, "control prewarm signal stays null");

  // Default mode is Assist; switching to any active mode or scoped app is refused.
  assert.deepEqual(await invoke("get-mode"), { mode: "assist", scopedApp: null, modeRevision: 0 });
  assert.deepEqual(await invoke("set-mode", { mode: "control" }), {
    ok: false,
    reason: "feature_disabled",
  });
  assert.deepEqual(await invoke("set-mode", { mode: "background", scopedApp: "Notes" }), {
    ok: false,
    reason: "feature_disabled",
  });
  assert.deepEqual(await invoke("set-mode", { mode: "assist", scopedApp: "Notes" }), {
    ok: false,
    reason: "feature_disabled",
  });

  // Activating the assistant window must not start the native observer daemon.
  assert.deepEqual(await invoke("set-window-active", { active: true }), {
    ok: true,
    active: false,
    streaming: false,
  });
  assert.equal(observerStartCalls, 0);

  // Double-Escape on native key listeners or renderer report-escape must not fire emergency-stop.
  globeStub.emit("escape-down");
  clock += 100;
  globeStub.emit("escape-down");
  winKeyStub.emit("escape-down");
  clock += 100;
  winKeyStub.emit("escape-down");
  assert.deepEqual(await invoke("report-escape"), { triggered: false, stopped: false });
  clock += 100;
  assert.deepEqual(await invoke("report-escape"), { triggered: false, stopped: false });
  assert.deepEqual(broadcasts, []);

  // Every execution, observation, launcher, instant, routine, guide, and Live channel refuses cleanly.
  assert.deepEqual(await invoke("evaluate-instant", { text: "Open Calculator.", mode: "assist" }), {
    matched: false,
    isStop: false,
  });
  assert.deepEqual(await invoke("evaluate-instant", { text: "scroll down", mode: "control" }), {
    matched: false,
    isStop: false,
  });
  assert.equal(
    (await invoke("open-target", { target: "Notes", mode: "control" })).reason,
    "feature_disabled"
  );
  assert.equal(
    (await invoke("execute-step", { step: { type: "click", elementId: 1 }, mode: "control" }))
      .reason,
    "feature_disabled"
  );
  const runPlanRes = await invoke("run-plan", {
    steps: [{ type: "click", elementId: 1 }],
    mode: "control",
  });
  assert.equal(runPlanRes.ok, false);
  assert.equal(runPlanRes.status, "feature_disabled");
  assert.equal(runPlanRes.reason, "feature_disabled");
  assert.equal((await invoke("start-observer", { fps: 2 })).reason, "feature_disabled");
  assert.equal((await invoke("get-observation", { forceFresh: true })).reason, "feature_disabled");
  assert.equal(
    (await invoke("inspect-region", { rect: { x: 0, y: 0, width: 10, height: 10 } })).reason,
    "feature_disabled"
  );
  assert.equal((await invoke("list-running-apps")).reason, "feature_disabled");
  assert.equal((await invoke("list-routines", { accountId: "acct-1" })).reason, "feature_disabled");
  assert.equal(
    (await invoke("save-routine", { name: "New", steps: [] })).reason,
    "feature_disabled"
  );
  assert.equal((await invoke("delete-routine", { id: "rtn_existing" })).reason, "feature_disabled");
  const replayRoutineRes = await invoke("replay-routine", {
    idOrName: "rtn_existing",
    mode: "control",
  });
  assert.equal(replayRoutineRes.ok, false);
  assert.equal(replayRoutineRes.status, "feature_disabled");
  assert.equal(replayRoutineRes.reason, "feature_disabled");
  assert.equal(
    (await invoke("start-live-session", { mode: "control" })).reason,
    "feature_disabled"
  );
  assert.equal((await invoke("send-live-audio", { pcmBase64: "AAAA" })).reason, "feature_disabled");
  assert.deepEqual(await invoke("get-live-session-state"), {
    connected: false,
    rotationDue: false,
    mode: "assist",
    scopedApp: null,
  });
  assert.equal(await invoke("get-guide-state"), null);
  assert.equal(
    (await invoke("set-guide-interactive", { interactive: true })).reason,
    "feature_disabled"
  );
  assert.equal((await invoke("dismiss-guide-annotation", { id: "a1" })).reason, "feature_disabled");
  assert.equal((await invoke("clear-guide")).reason, "feature_disabled");
  assert.equal(
    (await invoke("confirm-approval", { approvalId: "a1", isTrusted: true })).reason,
    "feature_disabled"
  );
  assert.equal(
    (await invoke("wait-for-approval", { approvalId: "a1" })).reason,
    "feature_disabled"
  );
  assert.equal((await invoke("cancel-approval", { approvalId: "a1" })).reason, "feature_disabled");
  assert.equal((await invoke("abort-execution", { reason: "test" })).reason, "feature_disabled");

  assert.equal(openCalls, 0);
  assert.equal(observerStartCalls, 0);
  assert.equal(observerSnapshotCalls, 0);
  assert.equal(executeStepCalls, 0);
  assert.equal(listAppsCalls, 0);
  assert.equal(liveConnectCalls, 0);

  // resetSession keeps mode at Assist.
  controller.resetSession();
  assert.equal(controller.guideOverlay.mode, "assist");

  // Product policy denies Gemini Live while release-gated even when Gemini permissions are granted.
  assert.equal(
    productOperationAllowed(
      {
        success: true,
        managed: false,
        policy: null,
      },
      "1.12.7",
      "desktop-agent:start-live-session"
    ),
    false
  );

  // Upgrade compatibility: existing routines remain intact on disk until re-enabled, and
  // account deletion still wipes them cleanly while gated.
  assert.equal(fs.existsSync(routinesDbPath), true);
  setDesktopControlReleaseOverrideForTests(true);
  const restoredList = await invoke("list-routines", { accountId: "acct-1" });
  assert.equal(restoredList.ok, true);
  assert.equal(restoredList.routines.length, 1);
  assert.equal(restoredList.routines[0].id, "rtn_existing");

  setDesktopControlReleaseOverrideForTests(null);
  const wiped = controller.deleteAccountRoutines("acct-1");
  assert.equal(wiped.deletedCount, 1);
});

test("fresh gate-on startup initializes Control mode, catalog warmup, observer activation, and emergency stop", async (t) => {
  setDesktopControlReleaseOverrideForTests(true);
  let controller = null;
  t.after(() => {
    controller?.dispose();
    setDesktopControlReleaseOverrideForTests(null);
  });

  const handlers = new Map();
  const broadcasts = [];
  let warmUpCalls = 0;
  let observerStartCalls = 0;
  let clock = 20_000;
  const globeStub = new EventEmitter();
  const fakeClient = Object.assign(new EventEmitter(), {
    isAvailable: () => true,
    isRunning: false,
    start: async () => {
      observerStartCalls += 1;
      fakeClient.isRunning = true;
      return { ok: true };
    },
    stop: async () => {
      fakeClient.isRunning = false;
      return { ok: true };
    },
    snapshot: async () => ({
      ok: true,
      frame: { frameId: "f1", width: 1280, height: 800, jpegBase64: "abc" },
    }),
  });
  const observer = new DesktopObserver({ client: fakeClient, now: () => clock });
  controller = registerDesktopAgentIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), removeHandler: () => {} },
    BrowserWindowClass: {
      getAllWindows: () => [
        {
          isDestroyed: () => false,
          webContents: {
            isDestroyed: () => false,
            send: (ch, payload) => broadcasts.push([ch, payload]),
          },
        },
      ],
    },
    isAllowedSender: () => true,
    getPolicySnapshot: () => ({ success: true, status: "unmanaged", managed: false, policy: null }),
    canStreamScreen: () => true,
    canUseLive: () => true,
    globeKeyManager: globeStub,
    observer,
    warmCatalogOnStart: true,
    autoStartObserver: true,
    appLauncher: {
      warmUp: async () => {
        warmUpCalls += 1;
      },
      openTarget: async () => ({ ok: true }),
    },
    now: () => clock,
  });

  const event = { sender: Object.assign(new EventEmitter(), { id: 2 }) };
  const invoke = (name, payload) => handlers.get(`desktop-agent:${name}`)(event, payload);

  assert.equal(warmUpCalls, 1, "fresh gate-on startup warms app launcher catalog");
  assert.deepEqual(await invoke("get-mode"), { mode: "control", scopedApp: null, modeRevision: 0 });
  const activeRes = await invoke("set-window-active", { active: true });
  assert.equal(activeRes.ok, true);
  assert.equal(activeRes.active, true);
  assert.equal(observerStartCalls, 1, "fresh gate-on startup activates observer when window opens");

  globeStub.emit("escape-down");
  clock += 100;
  globeStub.emit("escape-down");
  assert.equal(
    broadcasts.some(([ch]) => ch === "desktop-agent:emergency-stop"),
    true,
    "fresh gate-on startup registers native double-Escape emergency stop"
  );
});

test("restart/upgrade lifecycle preserves persisted routines across gate-on -> gate-off -> gate-on boots", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-desktop-upgrade-"));
  const routinesDbPath = path.join(tmpDir, "desktop-routines.db");
  let activeController = null;
  t.after(() => {
    activeController?.dispose();
    setDesktopControlReleaseOverrideForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const boot = (enabled) => {
    activeController?.dispose();
    setDesktopControlReleaseOverrideForTests(enabled);
    const handlers = new Map();
    const broadcasts = [];
    let warmUpCalls = 0;
    let observerStartCalls = 0;
    let clock = 30_000;
    const globeStub = new EventEmitter();
    const fakeClient = Object.assign(new EventEmitter(), {
      isAvailable: () => true,
      isRunning: false,
      start: async () => {
        observerStartCalls += 1;
        fakeClient.isRunning = true;
        return { ok: true };
      },
      stop: async () => {
        fakeClient.isRunning = false;
        return { ok: true };
      },
      snapshot: async () => ({
        ok: true,
        frame: { frameId: "f1", width: 1280, height: 800, jpegBase64: "abc" },
      }),
    });
    const observer = new DesktopObserver({ client: fakeClient, now: () => clock });
    activeController = registerDesktopAgentIpc({
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), removeHandler: () => {} },
      BrowserWindowClass: {
        getAllWindows: () => [
          {
            isDestroyed: () => false,
            webContents: {
              isDestroyed: () => false,
              send: (ch, payload) => broadcasts.push([ch, payload]),
            },
          },
        ],
      },
      isAllowedSender: () => true,
      getPolicySnapshot: () => ({
        success: true,
        status: "unmanaged",
        managed: false,
        policy: null,
      }),
      canStreamScreen: () => true,
      canUseLive: () => true,
      globeKeyManager: globeStub,
      observer,
      routinesDbPath,
      warmCatalogOnStart: true,
      autoStartObserver: true,
      appLauncher: {
        warmUp: async () => {
          warmUpCalls += 1;
        },
        openTarget: async () => ({ ok: true }),
      },
      now: () => clock,
    });
    const event = { sender: Object.assign(new EventEmitter(), { id: 10 }) };
    return {
      invoke: (name, payload) => handlers.get(`desktop-agent:${name}`)(event, payload),
      broadcasts,
      globeStub,
      advanceClock: (ms) => {
        clock += ms;
      },
      warmUpCalls: () => warmUpCalls,
      observerStartCalls: () => observerStartCalls,
    };
  };

  // Boot 1 (prior release, gate ON): save a routine on disk.
  const prior = boot(true);
  assert.equal(prior.warmUpCalls(), 1);
  assert.deepEqual(await prior.invoke("get-mode"), {
    mode: "control",
    scopedApp: null,
    modeRevision: 0,
  });
  const saved = await prior.invoke("save-routine", {
    accountId: "acct-upgrade",
    name: "Open Notes",
    platform: "macos",
    steps: [{ type: "open", target: "Notes" }],
  });
  assert.equal(saved.ok, true);

  // Boot 2 (gated release, gate OFF): hides/disables execution, warmup, and observer while preserving DB.
  const gated = boot(false);
  assert.equal(gated.warmUpCalls(), 0);
  assert.deepEqual(await gated.invoke("get-mode"), {
    mode: "assist",
    scopedApp: null,
    modeRevision: 0,
  });
  assert.equal(
    (await gated.invoke("list-routines", { accountId: "acct-upgrade" })).reason,
    "feature_disabled"
  );
  assert.equal(
    (await gated.invoke("replay-routine", { idOrName: "Open Notes", mode: "control" })).status,
    "feature_disabled"
  );
  assert.equal(gated.observerStartCalls(), 0);
  assert.equal(fs.existsSync(routinesDbPath), true);

  // Boot 3 (future release, gate ON): restores Control mode, warmup, observer, emergency stop, and saved routine.
  const restored = boot(true);
  assert.equal(restored.warmUpCalls(), 1);
  assert.deepEqual(await restored.invoke("get-mode"), {
    mode: "control",
    scopedApp: null,
    modeRevision: 0,
  });
  const listed = await restored.invoke("list-routines", { accountId: "acct-upgrade" });
  assert.equal(listed.ok, true);
  assert.equal(listed.routines.length, 1);
  assert.equal(listed.routines[0].name, "Open Notes");
  const activeRes = await restored.invoke("set-window-active", { active: true });
  assert.equal(activeRes.ok, true);
  assert.equal(restored.observerStartCalls(), 1);
  restored.globeStub.emit("escape-down");
  restored.advanceClock(100);
  restored.globeStub.emit("escape-down");
  assert.equal(
    restored.broadcasts.some(([ch]) => ch === "desktop-agent:emergency-stop"),
    true
  );
});

test("renderer desktop mode store, desktop tools, prewarm, and mode selection fail closed while release-gated", async (t) => {
  const prevWindow = globalThis.window;
  let ipcCalls = 0;
  t.after(() => {
    setDesktopControlReleaseOverrideForTests(null);
    globalThis.window = prevWindow;
    useDesktopModeStore.setState({
      mode: "assist",
      scopedApp: null,
      hydrated: false,
      modeRevision: 0,
    });
  });
  globalThis.window = {
    electronAPI: {
      getPlatform: () => "win32",
      modelCheck: async () => {
        ipcCalls += 1;
        return true;
      },
      llamaServerPrewarmControl: async () => {
        ipcCalls += 1;
        return true;
      },
      desktopAgent: {
        getMode: async () => {
          ipcCalls += 1;
          return { mode: "control", scopedApp: "Notes", modeRevision: 3 };
        },
        setMode: async () => {
          ipcCalls += 1;
          return { ok: true, mode: "control", scopedApp: null, modeRevision: 4 };
        },
        openTarget: async () => {
          ipcCalls += 1;
          return { ok: true };
        },
        runPlan: async () => {
          ipcCalls += 1;
          return { ok: true };
        },
        getObservation: async () => {
          ipcCalls += 1;
          return { ok: true };
        },
      },
    },
  };

  await hydrateDesktopMode();
  assert.equal(useDesktopModeStore.getState().mode, "assist");
  assert.equal(useDesktopModeStore.getState().scopedApp, null);
  assert.equal(useDesktopModeStore.getState().hydrated, true);
  assert.equal(await setDesktopControlMode("control"), false);
  assert.equal(await setDesktopControlMode("background", "Notes"), false);
  assert.equal(await setDesktopControlMode("assist", "Notes"), false);
  // Setting assist mode locally while gated succeeds without emitting setMode IPC.
  useDesktopModeStore.setState({ mode: "control", scopedApp: "Notes" });
  assert.equal(await setDesktopControlMode("assist"), true);
  assert.equal(useDesktopModeStore.getState().mode, "assist");
  assert.equal(useDesktopModeStore.getState().scopedApp, null);
  assert.equal(await setDesktopControlMode("assist", null), true);
  applyRemoteDesktopModeChange({ mode: "control", scopedApp: "Notes", modeRevision: 5 });
  assert.equal(useDesktopModeStore.getState().mode, "assist");
  assert.equal(useDesktopModeStore.getState().scopedApp, null);

  const openRes = await createOpenDesktopTargetTool().execute({ target: "Notes" });
  assert.equal(openRes.success, false);
  assert.equal(openRes.data.reason, "feature_disabled");

  const actRes = await createDesktopActionTool().execute({ action: "observe" });
  assert.equal(actRes.success, false);
  assert.equal(actRes.data.reason, "feature_disabled");

  const { prewarmDesktopControl } = require("../../src/components/chat/prewarmDesktopControl.ts");
  assert.equal(
    await prewarmDesktopControl("qwen3.5-4b-q4_k_m", "control", new AbortController().signal, true),
    false,
    "prewarmDesktopControl must fail closed while release-gated"
  );

  assert.equal(
    ipcCalls,
    0,
    "renderer store, tools, and prewarm must not call desktop-agent or prewarm IPC while gated"
  );

  // Re-enabling the gate restores prewarmDesktopControl.
  setDesktopControlReleaseOverrideForTests(true);
  assert.equal(
    await prewarmDesktopControl("qwen3.5-4b-q4_k_m", "control", new AbortController().signal, true),
    true
  );
  assert.equal(ipcCalls, 2, "gate-on prewarm checks model and invokes llamaServerPrewarmControl");
});

test("renderer computer-control settings, warnings, calibration, and mode selector stay hidden while gated and restore when re-enabled", async (t) => {
  const { dom, container, render } = await mountAuditDom(t);
  dom.electronAPI = {
    getPlatform: () => "win32",
    getComputerProfile: async () => ({ platform: "win32", memoryGb: 32 }),
    modelGetAll: async () => [{ id: "qwen3.5-4b-q4_k_m", isDownloaded: true }],
    modelGetActiveDownloads: async () => [],
    onModelDownloadProgress: () => () => {},
    llamaServerStatus: async () => ({
      running: true,
      modelName: "Qwen_Qwen3.5-4B-Q4_K_M",
      backend: "cpu",
    }),
  };

  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": "export const useTranslation = () => ({ t: (key) => key });",
      "/ui/dialog": "export const ConfirmDialog = () => null;",
      "/ui/useToast": "export const useToast = () => ({ toast() {} });",
      "/i18n":
        'export const normalizeUiLanguage = v => v || "en"; export default { language: "en" };',
    },
  });
  const release = await vite.ssrLoadModule("/config/desktopControlRelease.js");
  t.after(() => release.setDesktopControlReleaseOverrideForTests(null));

  const { DesktopModeSelector } = await vite.ssrLoadModule(
    "/components/agent/DesktopModeSelector.tsx"
  );
  const { ControlCalibration } = await vite.ssrLoadModule("/components/ControlCalibration.tsx");
  const { ScreenContextControlWarning, WindowsControlWarning } = await vite.ssrLoadModule(
    "/components/WindowsControlWarning.tsx"
  );
  const { default: LocalModelPicker } = await vite.ssrLoadModule(
    "/components/LocalModelPicker.tsx"
  );
  const { useDesktopModeSelection } = await vite.ssrLoadModule(
    "/components/agent/useDesktopModeSelection.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  const selectionIpcCalls = [];
  dom.electronAPI.desktopAgent = {
    setMode: async () => {
      selectionIpcCalls.push("setMode");
      return { ok: true };
    },
    openTarget: async () => {
      selectionIpcCalls.push("openTarget");
      return { ok: true };
    },
    runPlan: async () => {
      selectionIpcCalls.push("runPlan");
      return { ok: true };
    },
    onEmergencyStop: () => {
      selectionIpcCalls.push("onEmergencyStop");
      return () => {};
    },
    onHumanTakeover: () => {
      selectionIpcCalls.push("onHumanTakeover");
      return () => {};
    },
  };
  let selectModeFn = null;
  function SelectionProbe() {
    selectModeFn = useDesktopModeSelection(false, "qwen3.5-4b-q4_k_m", true);
    return null;
  }

  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    useDictationAgent: true,
    voiceAgentScreenContext: false,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-4b-q4_k_m",
  });

  const providers = [
    {
      id: "qwen",
      name: "Qwen",
      models: [
        {
          id: "qwen3.5-4b-q4_k_m",
          name: "Qwen 3.5 4B",
          size: "3.0 GB",
          sizeBytes: 3013027808,
          supportsTools: true,
          recommended: true,
          description: "Local model",
        },
      ],
    },
  ];

  // Default gated-off render: zero computer-control UI anywhere, including direct WindowsControlWarning.
  await render(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(SelectionProbe),
      React.createElement(DesktopModeSelector, { imageSupport: () => false }),
      React.createElement(ControlCalibration, {
        scope: "dictationAgent",
        model: "qwen3.5-4b-q4_k_m",
      }),
      React.createElement(ScreenContextControlWarning),
      React.createElement(WindowsControlWarning),
      React.createElement(LocalModelPicker, {
        providers,
        selectedModel: "qwen3.5-4b-q4_k_m",
        selectedProvider: "qwen",
        onModelSelect: () => {},
        onProviderSelect: () => {},
        modelType: "llm",
        selectionScope: "dictationAgent",
      })
    )
  );
  selectModeFn?.("control");
  assert.deepEqual(
    selectionIpcCalls,
    [],
    "useDesktopModeSelection must not register desktopAgent listeners or invoke IPC while gated"
  );
  assert.equal(container.querySelector("[data-desktop-mode-trigger]"), null);
  assert.equal(container.querySelector("[data-control-calibration]"), null);
  assert.equal(container.querySelector("[data-windows-control-warning]"), null);
  assert.doesNotMatch(container.textContent, /models\.computerControl|models\.controlCalibration/);

  // Re-enabling the single release gate restores mode selector, warnings, calibration, and LocalModelPicker computer-control UI.
  release.setDesktopControlReleaseOverrideForTests(true);
  await render(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(DesktopModeSelector, { imageSupport: () => false }),
      React.createElement(ControlCalibration, {
        scope: "dictationAgent",
        model: "qwen3.5-4b-q4_k_m",
      }),
      React.createElement(ScreenContextControlWarning),
      React.createElement(WindowsControlWarning),
      React.createElement(LocalModelPicker, {
        providers,
        selectedModel: "qwen3.5-4b-q4_k_m",
        selectedProvider: "qwen",
        onModelSelect: () => {},
        onProviderSelect: () => {},
        modelType: "llm",
        selectionScope: "dictationAgent",
      })
    )
  );
  assert.ok(container.querySelector("[data-desktop-mode-trigger]"));
  assert.ok(container.querySelector("[data-control-calibration]"));
  assert.ok(container.querySelectorAll("[data-windows-control-warning]").length >= 2);
  assert.match(container.textContent, /models\.computerControl/);
});

test("gate-off ordinary voice call path runs useVoiceCall -> voiceConversation -> chatTurnEngine with barge-in and zero desktopAgent IPC", async (t) => {
  const { createRoot } = require("react-dom/client");
  const rootRef = { current: null };
  t.after(async () => {
    if (rootRef.current) await React.act(async () => rootRef.current.unmount());
  });

  const desktopIpcCalls = [];
  const trackDesktop = (name) => async (...args) => {
    desktopIpcCalls.push({ name, args });
    return { ok: false, reason: "feature_disabled" };
  };
  const trackDesktopListener = (name) => () => {
    desktopIpcCalls.push({ name, args: [] });
    return () => {};
  };

  let emitVoiceEvent = () => {};
  const voiceStarts = [];
  const voiceStops = [];
  const spoken = [];
  const cancelledSpeech = [];
  let micStopped = 0;

  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        agentWindowSetVoiceState: async () => true,
        voiceConversation: {
          isHarness: async () => false,
          onEvent: (cb) => {
            emitVoiceEvent = cb;
            return () => {};
          },
          getReadiness: async () => ({ ready: true }),
          start: async (options) => {
            voiceStarts.push(options);
            return { sessionId: 42, sampleRate: 44100 };
          },
          stop: async (sessionId) => {
            voiceStops.push(sessionId);
            return { stopped: true };
          },
          sendMic: () => {},
          pauseInput: async () => true,
          holdReply: () => {},
          keepModelWarm: async () => {},
          setLanguage: async () => true,
          cancelSpeech: async (id) => {
            cancelledSpeech.push(id);
            return { cancelled: true };
          },
          prepareSpeech: async (req) => ({ queued: req.texts.length }),
          speak: async ({ utteranceId, text }) => {
            spoken.push({ utteranceId, text });
            return {};
          },
          reportTurn: () => {},
          reportTurnEvent: () => {},
        },
        desktopAgent: {
          getMode: trackDesktop("getMode"),
          setMode: trackDesktop("setMode"),
          setWindowActive: trackDesktop("setWindowActive"),
          evaluateInstant: trackDesktop("evaluateInstant"),
          startLiveSession: trackDesktop("startLiveSession"),
          sendLiveAudio: trackDesktop("sendLiveAudio"),
          stopLiveSession: trackDesktop("stopLiveSession"),
          abortExecution: trackDesktop("abortExecution"),
          clearGuide: trackDesktop("clearGuide"),
          openTarget: trackDesktop("openTarget"),
          runPlan: trackDesktop("runPlan"),
          getObservation: trackDesktop("getObservation"),
          onEmergencyStop: trackDesktopListener("onEmergencyStop"),
          onHumanTakeover: trackDesktopListener("onHumanTakeover"),
          onLiveEvent: trackDesktopListener("onLiveEvent"),
        },
      },
    },
  });

  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-gate-ordinary-call-",
    mockModules: {
      "/utils/logger": "export default { info() {}, warn() {}, error() {}, debug() {} };",
      "/utils/dictationCues":
        "export const playCallStartCue = async () => {}; export const playCallEndCue = async () => {};",
      "/services/voice/micStream": `
        export async function startMicStream() {
          return { stop: async () => { globalThis.__gateCallMicStopped?.(); }, readLevel: () => 0 };
        }
      `,
      "/services/voice/pcmPlayer": `
        export function createPcmPlayer() {
          return {
            enqueue() {}, flush() {}, pause() {}, resume() {},
            isPlaying: () => false, readLevel: () => 0, close: async () => {},
          };
        }
      `,
    },
  });
  globalThis.__gateCallMicStopped = () => {
    micStopped += 1;
  };
  t.after(() => delete globalThis.__gateCallMicStopped);

  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { createChatTurnEngine } = await vite.ssrLoadModule("/components/chat/chatTurnEngine.ts");
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useVoiceCall } = await vite.ssrLoadModule("/components/agent/useVoiceCall.ts");

  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
    voiceAgentScreenContext: true,
    localTranscriptionProvider: "nvidia",
    parakeetModel: "parakeet-unified-en-0.6b",
    voiceCallVoice: "aurora",
    voiceCallSpeed: 1.0,
    voiceCallLanguage: "en",
  });

  let messages = [];
  let busy = false;
  let turn2Signal = null;
  let turn3Signal = null;
  const offeredPerTurn = [];
  let droppedCount = 0;
  let turnNumber = 0;

  t.mock.method(service, "processTextStreamingCloud", async function* (_msgs, opts, signal) {
    turnNumber += 1;
    offeredPerTurn.push(opts.tools?.map((tool) => tool.name) ?? []);
    if (turnNumber === 1) {
      yield { type: "content", text: "Here is your summary." };
      return;
    }
    if (turnNumber === 2) {
      turn2Signal = signal;
      yield { type: "content", text: "Starting a longer reply." };
      await new Promise((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", resolve, { once: true });
      });
      return;
    }
    if (turnNumber === 3) {
      turn3Signal = signal;
      yield { type: "content", text: "Second story beginning." };
      await new Promise((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", resolve, { once: true });
      });
      return;
    }
    yield { type: "content", text: "Your calendar is clear." };
  });

  const engine = createChatTurnEngine(
    () => ({
      userName: null,
      inferenceScope: "dictationAgent",
      screenOnRequest: false,
      productHelpEnabled: false,
      skillsEnabled: false,
      allowConnectors: false,
      allowNoteApprovals: false,
      allowInteractions: false,
    }),
    {
      setMessages: (update) => {
        messages = update(messages);
      },
      setAgentState: (next) => {
        busy = next !== "idle";
      },
      setToolStatus() {},
      setActiveToolName() {},
    }
  );

  const hook = { current: null };
  let activeTurnPromise = null;
  const turnPromises = [];
  function CallHarness() {
    hook.current = useVoiceCall({
      answersCard: () => false,
      onSpeechStart: () => {},
      onUserTurn: (turn) => {
        const userMsg = { id: `u-${turnPromises.length + 1}`, role: "user", content: turn.text };
        messages = [...messages, userMsg];
        activeTurnPromise = engine.send(turn.text, messages, {
          voice: {
            replyLanguage: turn.replyLanguage,
            speech: turn.speech,
            dryRunWrites: turn.dryRunWrites,
            isCurrent: turn.isCurrent,
          },
        });
        turnPromises.push(activeTurnPromise);
      },
      onReplyDropped: () => {
        droppedCount += 1;
        engine.cancel({ explicit: true });
      },
      onEnded: () => {},
      onTranscriptionFailed: () => {},
      isBusy: () => busy,
    });
    return null;
  }

  const root = createRoot(container);
  await React.act(async () => root.render(React.createElement(CallHarness)));
  rootRef.current = root;

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  // Start ordinary voice call with undefined options.
  let started = false;
  await React.act(async () => {
    started = await hook.current.start();
    await flush();
  });
  assert.equal(started, true);
  assert.equal(hook.current.session, "active");
  assert.equal(hook.current.liveRequest, null);
  assert.equal(voiceStarts.length, 1);

  // Turn 1: non-stop spoken turn flows from voiceConversation -> useVoiceCall -> chatTurnEngine -> TTS speak.
  await React.act(async () => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 42,
      text: "Summarize my notes",
      speechMs: 900,
      sttMs: 50,
      endedAt: 0,
      endpoint: null,
    });
    await flush();
    await activeTurnPromise;
    await flush();
  });
  assert.equal(offeredPerTurn.length, 1);
  assert.equal(offeredPerTurn[0].includes("desktop_action"), false);
  assert.equal(offeredPerTurn[0].includes("open_desktop_target"), false);
  assert.equal(messages.at(-1).content, "Here is your summary.");
  assert.equal(
    spoken.some((item) => /Here is your summary/.test(item.text)),
    true,
    "ordinary call must speak the assistant reply"
  );

  // Turn 2: spoken "Stop" interruption drops the reply via onReplyDropped and genuinely aborts signal.
  await React.act(async () => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 42,
      text: "Tell me a long story",
      speechMs: 900,
      sttMs: 50,
      endedAt: 1000,
      endpoint: null,
    });
    await flush();
  });
  assert.equal(busy, true, "second turn should be active before spoken Stop");
  await React.act(async () => {
    emitVoiceEvent({ type: "speech-start", sessionId: 42, at: 1100 });
    emitVoiceEvent({
      type: "transcript",
      sessionId: 42,
      text: "Stop",
      speechMs: 300,
      sttMs: 40,
      endedAt: 1400,
      endpoint: null,
    });
    await activeTurnPromise;
    await flush();
  });
  assert.equal(droppedCount, 1, "spoken Stop must trigger onReplyDropped");
  assert.equal(turn2Signal?.aborted, true, "onReplyDropped must genuinely abort turn 2 signal");
  assert.equal(busy, false, "spoken Stop must settle the cancelled turn");

  // Turn 3 -> Turn 4: non-stop multi-word barge-in drops turn 3 via onReplyDropped, aborts its signal,
  // and dispatches the replacement turn cleanly through chatTurnEngine.
  await React.act(async () => {
    emitVoiceEvent({
      type: "transcript",
      sessionId: 42,
      text: "Tell me another story",
      speechMs: 900,
      sttMs: 50,
      endedAt: 2000,
      endpoint: null,
    });
    await flush();
  });
  assert.equal(busy, true, "third turn should be active before multi-word barge-in");
  const turn3Promise = activeTurnPromise;
  await React.act(async () => {
    emitVoiceEvent({ type: "speech-start", sessionId: 42, at: 2100 });
    emitVoiceEvent({
      type: "transcript",
      sessionId: 42,
      text: "Actually check my calendar instead",
      speechMs: 900,
      sttMs: 50,
      endedAt: 3000,
      endpoint: null,
    });
    await Promise.all([turn3Promise, activeTurnPromise]);
    await flush();
  });
  assert.equal(droppedCount, 2, "multi-word barge-in must trigger onReplyDropped");
  assert.equal(turn3Signal?.aborted, true, "multi-word barge-in must genuinely abort turn 3 signal");
  assert.equal(offeredPerTurn.length, 4, "barge-in must dispatch the replacement turn");
  assert.equal(messages.at(-1).content, "Your calendar is clear.");
  assert.equal(
    spoken.some((item) => /Your calendar is clear/.test(item.text)),
    true,
    "replacement turn after barge-in must speak its reply"
  );
  assert.equal(busy, false);
  assert.equal(
    cancelledSpeech.length >= 2,
    true,
    "both Stop and multi-word barge-in must cancel in-flight speech"
  );

  await React.act(async () => {
    await hook.current.end();
    await flush();
  });
  assert.equal(hook.current.session, "off");
  assert.deepEqual(voiceStops, [42]);
  assert.equal(micStopped, 1);
  assert.deepEqual(
    desktopIpcCalls,
    [],
    "ordinary voice call lifecycle must emit zero desktopAgent IPC"
  );
});
