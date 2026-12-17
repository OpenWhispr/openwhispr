const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { FileMatcher } = require("app-builder-lib/out/fileMatcher");

const electronBuilderConfig = require("../../electron-builder.json");
const {
  PROTOCOL_VERSION,
  binaryNameForPlatform,
  DesktopAgentClient,
} = require("../../src/helpers/desktop/desktopAgentClient");
const {
  DesktopObserver,
  formatElementSummary,
} = require("../../src/helpers/desktop/desktopObserver");
const { DesktopExecutor } = require("../../src/helpers/desktop/desktopExecutor");

function createSimulatedWinDaemonSpawner(handler) {
  return () => {
    const child = new EventEmitter();
    child.pid = 8420;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;

    const sendJson = (obj) => {
      child.stdout.write(`${JSON.stringify(obj)}\n`);
    };

    let stdinBuf = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk) => {
      stdinBuf += chunk;
      let nl = stdinBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdinBuf.slice(0, nl).trim();
        stdinBuf = stdinBuf.slice(nl + 1);
        if (line) {
          handler(JSON.parse(line), sendJson, child);
        }
        nl = stdinBuf.indexOf("\n");
      }
    });

    child.stdin.on("end", () => {
      setImmediate(() => child.emit("close", 0, null));
    });

    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit("close", 0, "SIGTERM"));
    };

    setImmediate(() => {
      sendJson({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        platform: "windows",
        pid: child.pid,
      });
    });

    return child;
  };
}

test("resolves windows-desktop-agent.exe for win32 and packages desktop binaries in electron-builder.json", (t) => {
  assert.equal(binaryNameForPlatform("win32"), "windows-desktop-agent.exe");
  assert.equal(binaryNameForPlatform("windows"), "windows-desktop-agent.exe");

  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-bin-filter-"));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));

  const extraEntry = electronBuilderConfig.extraResources.find(
    (resource) => resource.from === "resources/bin/"
  );
  assert.ok(extraEntry, "expected resources/bin/ extraResources entry");

  const filter = new FileMatcher(
    binDir,
    "bin",
    (pattern) => pattern,
    extraEntry.filter
  ).createFilter();

  const expectedPackaged = [
    "macos-app-launcher",
    "macos-desktop-agent",
    "windows-app-launcher.exe",
    "windows-desktop-agent.exe",
  ];
  const matched = expectedPackaged.filter((file) => {
    const fullPath = path.join(binDir, file);
    fs.writeFileSync(fullPath, "");
    return filter(fullPath, fs.statSync(fullPath));
  });

  assert.deepEqual(matched, expectedPackaged);
});

test("DesktopObserver ingests Windows WGC + UIA frames, 144-DPI scaling, Store apps, and password masks", async () => {
  const blackLuma = new Array(160).fill(0);
  // Allowed window covers upper-left quadrant (cols 0..7, rows 0..4)
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 8; c += 1) {
      blackLuma[r * 16 + c] = 195;
    }
  }
  // Masked password box at row 2, col 3 painted solid black prior to WIC JPEG encode
  blackLuma[2 * 16 + 3] = 0;

  const spawner = createSimulatedWinDaemonSpawner((msg, reply) => {
    if (msg.type === "configure") {
      reply({
        ok: true,
        reqId: msg.reqId,
        fps: msg.config?.fps ?? 2,
        maxEdge: msg.config?.maxEdge ?? 1280,
        scopedApp: msg.config?.scopedApp ?? null,
      });
      return;
    }
    if (msg.type === "snapshot") {
      reply({
        ok: true,
        reqId: msg.reqId,
        frame: {
          type: "frame",
          frameId: "f1",
          elementSnapshotId: "e1",
          capturedAt: 1_700_000_500,
          width: 1280,
          height: 720,
          displayId: 1,
          monitorBounds: { x: 0, y: 0, width: 1920, height: 1080 },
          scaleFactor: 1.5,
          jpegBase64: Buffer.from("fake-wic-jpeg").toString("base64"),
          maskedRects: [{ x: 210, y: 140, width: 168, height: 36 }],
          changedTiles: [0, 1, 4, 5],
          lumaGrid: { cols: 16, rows: 10, samples: blackLuma },
          frontmostPid: 5120,
          frontmostApp: "CalculatorApp",
          frontmostBundleId: "CalculatorApp.exe",
          windowTitle: "Calculator",
          focusedElementId: 2,
          scopedApp: "Calculator",
          scopedPid: 5120,
          scopedProcessStart: "31094812:284719201",
          allowedRects: [{ x: 0, y: 0, width: 640, height: 360 }],
          elements: [
            {
              id: 1,
              role: "Button",
              subrole: "button",
              name: "Seven",
              description: "",
              placeholder: "",
              value: "",
              containerName: "Number pad",
              layer: "window",
              enabled: true,
              focused: false,
              bounds: { x: 80, y: 220, width: 64, height: 48 },
              screenBounds: { x: 120, y: 330, width: 96, height: 72 },
            },
            {
              id: 2,
              role: "Button",
              subrole: "button",
              name: "Equals",
              description: "",
              placeholder: "",
              value: "",
              containerName: "Standard operators",
              layer: "window",
              enabled: true,
              focused: true,
              bounds: { x: 310, y: 290, width: 64, height: 48 },
              screenBounds: { x: 465, y: 435, width: 96, height: 72 },
            },
          ],
        },
      });
    }
  });

  const client = new DesktopAgentClient({
    platform: "win32",
    binaryPath: "C:\\OpenWhispr\\resources\\bin\\windows-desktop-agent.exe",
    spawnProcess: spawner,
    pidTracker: { write: () => {}, clear: () => {} },
    now: () => 1_700_000_600,
  });
  const observer = new DesktopObserver({
    client,
    platform: "win32",
    now: () => 1_700_000_600,
  });

  const obs = await observer.getObservation({ forceFresh: true, scopedApp: "Calculator" });
  assert.equal(obs.ok, true);
  assert.equal(obs.held, false);
  assert.equal(obs.frontmostApp, "CalculatorApp");
  assert.equal(obs.frontmostBundleId, "CalculatorApp.exe");
  assert.equal(obs.windowTitle, "Calculator");
  assert.equal(obs.focusedElementId, 2);
  assert.equal(obs.frame.scaleFactor, 1.5);
  assert.deepEqual(obs.frame.monitorBounds, { x: 0, y: 0, width: 1920, height: 1080 });
  assert.equal(obs.frame.maskedRects.length, 1);
  assert.equal(obs.elements.length, 2);
  assert.equal(obs.elements[0].containerName, "Number pad");
  assert.match(obs.elementSummary, /Active window: CalculatorApp — Calculator/);
  assert.match(obs.elementSummary, /#2 \[Button\] "Equals" \[focused\]/);

  const summary = formatElementSummary({
    frontmostApp: obs.frontmostApp,
    windowTitle: obs.windowTitle,
    focusedElementId: obs.focusedElementId,
    elements: obs.elements,
  });
  assert.match(summary, /#1 \[Button\] "Seven"/);

  await observer.stop();
});

test("DesktopObserver enforces Windows UIPI, Session 0, shared-host refusal, WGC scoped fail-closed, and PID-reuse TOCTOU holds", async () => {
  let snapshotMode = "elevated_foreground";

  const spawner = createSimulatedWinDaemonSpawner((msg, reply) => {
    if (msg.type === "configure") {
      reply({ ok: true, reqId: msg.reqId });
      return;
    }
    if (msg.type === "snapshot") {
      if (snapshotMode === "elevated_foreground") {
        reply({ ok: false, reqId: msg.reqId, held: true, reason: "elevated_foreground" });
      } else if (snapshotMode === "secure_desktop") {
        reply({ ok: false, reqId: msg.reqId, held: true, reason: "secure_desktop" });
      } else if (snapshotMode === "session_0") {
        reply({ ok: false, reqId: msg.reqId, held: true, reason: "session_0_unsupported" });
      } else if (snapshotMode === "shared_host") {
        reply({ ok: false, reqId: msg.reqId, reason: "shared_host_process_refused" });
      } else if (snapshotMode === "wgc_unavailable_scoped") {
        reply({ ok: false, reqId: msg.reqId, reason: "wgc_unavailable_for_scoped_app" });
      } else if (snapshotMode === "valid_scoped_first") {
        reply({
          ok: true,
          reqId: msg.reqId,
          frame: {
            type: "frame",
            frameId: "f10",
            capturedAt: 1_700_001_000,
            width: 1280,
            height: 720,
            jpegBase64: Buffer.from("ok-jpeg").toString("base64"),
            lumaGrid: { cols: 16, rows: 10, samples: new Array(160).fill(0) },
            scopedApp: "Notepad",
            scopedPid: 9001,
            scopedProcessStart: "31000001:1000",
            allowedRects: [{ x: 100, y: 100, width: 400, height: 300 }],
            elements: [],
          },
        });
      } else if (snapshotMode === "pid_reused") {
        reply({
          ok: true,
          reqId: msg.reqId,
          frame: {
            type: "frame",
            frameId: "f11",
            capturedAt: 1_700_001_500,
            width: 1280,
            height: 720,
            jpegBase64: Buffer.from("reused-pid-jpeg").toString("base64"),
            lumaGrid: { cols: 16, rows: 10, samples: new Array(160).fill(0) },
            scopedApp: "Notepad",
            scopedPid: 9001,
            scopedProcessStart: "31000001:9999999",
            allowedRects: [{ x: 100, y: 100, width: 400, height: 300 }],
            elements: [],
          },
        });
      }
    }
  });

  const client = new DesktopAgentClient({
    platform: "win32",
    binaryPath: "C:\\OpenWhispr\\resources\\bin\\windows-desktop-agent.exe",
    spawnProcess: spawner,
    pidTracker: { write: () => {}, clear: () => {} },
    now: () => 1_700_001_000,
  });
  const observer = new DesktopObserver({
    client,
    platform: "win32",
    now: () => 1_700_001_000,
  });

  const startGen = observer.holdGeneration;
  const elevatedRes = await observer.getObservation({ forceFresh: true });
  assert.equal(elevatedRes.ok, false);
  assert.equal(elevatedRes.held, true);
  assert.equal(elevatedRes.reason, "elevated_foreground");
  assert.equal(observer.holdGeneration, startGen + 1);
  assert.equal(observer.isGenerationCurrent(startGen), false);

  snapshotMode = "secure_desktop";
  const uacRes = await observer.getObservation({ forceFresh: true });
  assert.equal(uacRes.held, true);
  assert.equal(uacRes.reason, "secure_desktop");
  assert.equal(observer.holdGeneration, startGen + 2);

  snapshotMode = "session_0";
  const s0Res = await observer.getObservation({ forceFresh: true });
  assert.equal(s0Res.held, true);
  assert.equal(s0Res.reason, "session_0_unsupported");

  snapshotMode = "shared_host";
  const hostRes = await observer.getObservation({
    forceFresh: true,
    scopedApp: "WindowsTerminal",
  });
  assert.equal(hostRes.ok, false);
  assert.equal(hostRes.reason, "shared_host_process_refused");

  snapshotMode = "wgc_unavailable_scoped";
  const noWgcRes = await observer.getObservation({
    forceFresh: true,
    scopedApp: "Notepad",
  });
  assert.equal(noWgcRes.ok, false);
  assert.equal(noWgcRes.reason, "wgc_unavailable_for_scoped_app");

  snapshotMode = "valid_scoped_first";
  const pinnedRes = await observer.getObservation({ forceFresh: true });
  assert.equal(pinnedRes.ok, true);
  assert.equal(observer.framesHeld, false);

  // Recycled Windows PID with mismatched GetProcessTimes CreationTime is blocked fail-closed
  snapshotMode = "pid_reused";
  let leakReason = null;
  observer.once("privacy_leak_blocked", (ev) => {
    leakReason = ev.reason;
  });
  const reusedRes = await observer.getObservation({ forceFresh: true });
  assert.equal(reusedRes.ok, false);
  assert.equal(reusedRes.held, true);
  assert.equal(reusedRes.reason, "scoped_pid_reused");
  assert.equal(leakReason, "scoped_pid_reused");

  await observer.stop();
});

test("windows-desktop-agent.cpp enforces static CRT, DPI V2, WGC multithreading, and UIA password invariants", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const cppSource = fs.readFileSync(
    path.join(repoRoot, "resources", "windows-desktop-agent.cpp"),
    "utf8"
  );
  const buildScript = fs.readFileSync(
    path.join(repoRoot, "scripts", "build-windows-desktop-agent.js"),
    "utf8"
  );
  const workflowYaml = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "build-windows-desktop-agent.yml"),
    "utf8"
  );

  // Static CRT (/MT) + C++17 + required Windows SDK libraries across build script & CI workflow
  assert.match(buildScript, /"\/MT"/);
  assert.match(buildScript, /"\/std:c\+\+17"/);
  assert.match(buildScript, /"shcore\.lib"/);
  assert.match(workflowYaml, /\/std:c\+\+17 \/O2 \/MT \/EHsc \/nologo/);
  assert.match(workflowYaml, /--selftest/);

  // Per-Monitor DPI V2, Session 0 check, D3D11 multithread guard (<d3d11_4.h>), free-threaded WGC + IAgileObject + shared_ptr lifetime
  assert.match(cppSource, /#include <d3d11_4\.h>/);
  assert.match(cppSource, /std::make_shared<WgcOneShotState>/);
  assert.match(cppSource, /DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2/);
  assert.match(cppSource, /ProcessIdToSessionId/);
  assert.match(cppSource, /SetMultithreadProtected\(TRUE\)/);
  assert.match(cppSource, /CreateFreeThreaded/);
  assert.match(cppSource, /IID_IAgileObject/);
  assert.match(cppSource, /mapped\.RowPitch/);

  // App-scoped privacy: DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, shared host refusal, TOCTOU GetProcessTimes
  assert.match(cppSource, /DWMWA_CLOAKED/);
  assert.match(cppSource, /DWMWA_EXTENDED_FRAME_BOUNDS/);
  assert.match(cppSource, /windowsterminal\.exe/);
  assert.match(cppSource, /applicationframehost\.exe/);
  assert.match(cppSource, /GetProcessTimes/);
  assert.match(cppSource, /wgc_unavailable_for_scoped_app/);

  // Store app unwrapping & Explorer desktop/taskbar filtering
  assert.match(cppSource, /Windows\.UI\.Core\.CoreWindow/);
  assert.match(cppSource, /CabinetWClass/);
  assert.match(cppSource, /Shell_TrayWnd/);

  // UIA bulk cache: caches IsPassword, NEVER bulk-caches ValuePattern.Value
  assert.match(cppSource, /AddProperty\(UIA_IsPasswordPropertyId\)/);
  assert.doesNotMatch(cppSource, /AddProperty\(UIA_ValueValuePropertyId\)/);
  assert.match(cppSource, /applySolidBlackPasswordMasks/);

  // PR 6 Executor protections: UIA pattern cascade, PostMessageW, 15 ms pacing, 8-mod guard, UIPI rollback, WH_LL hooks
  const fixtureSource = fs.readFileSync(
    path.join(repoRoot, "test", "native", "windowsDesktopExecutorFixture.cpp"),
    "utf8"
  );
  assert.match(fixtureSource, /#include <cwchar>/);
  assert.match(cppSource, /runExecutionLoop/);
  assert.match(cppSource, /drainPendingExecRequests/);
  assert.match(cppSource, /areHooksActive\(\)/);
  assert.match(cppSource, /scoped_app_not_foreground/);
  assert.match(cppSource, /get_CachedNativeWindowHandle/);
  assert.match(cppSource, /UIA_InvokePatternId/);
  assert.match(cppSource, /UIA_TogglePatternId/);
  assert.match(cppSource, /UIA_ValuePatternId/);
  assert.match(cppSource, /PostMessageW/);
  assert.match(cppSource, /modifier_requires_control/);
  assert.match(cppSource, /CONTROL_CHAR_PACING_MS = 15/);
  assert.match(cppSource, /VkKeyScanExW/);
  assert.match(cppSource, /rollbackPressedKeys/);
  assert.match(cppSource, /uipi_elevated/);
  assert.match(cppSource, /WH_KEYBOARD_LL/);
  assert.match(cppSource, /WH_MOUSE_LL/);
  assert.match(cppSource, /0x4F574650/);
  assert.match(cppSource, /anyUnheldPhysicalModifierDown/);
  assert.match(cppSource, /isSafeWin32StandardTextControlClass/);
  assert.match(cppSource, /verifyUiaElementIdentity/);
  assert.match(cppSource, /setTakeoverArmed/);
});

test("DesktopExecutor handles Windows Background UIA / PostMessageW and Control UIPI / physical-modifier / takeover outcomes", async () => {
  let nextExecReply = { ok: true, mechanism: "uia_invoke" };
  let activeChild = null;

  const spawner = createSimulatedWinDaemonSpawner((msg, reply, child) => {
    activeChild = child;
    if (msg.type === "configure") {
      reply({ ok: true, reqId: msg.reqId });
      return;
    }
    if (msg.type === "execute_step") {
      reply({ ...nextExecReply, reqId: msg.reqId });
    }
  });

  const client = new DesktopAgentClient({
    platform: "win32",
    binaryPath: "C:\\OpenWhispr\\resources\\bin\\windows-desktop-agent.exe",
    spawnProcess: spawner,
    pidTracker: { write: () => {}, clear: () => {} },
    now: () => 1_700_002_000,
  });
  const observer = new DesktopObserver({
    client,
    platform: "win32",
    now: () => 1_700_002_000,
  });
  const executor = new DesktopExecutor({
    observer,
    launcher: { openTarget: async () => ({ ok: true }) },
    platform: "win32",
    now: () => 1_700_002_000,
  });

  await observer.start();
  observer._ingestElements({
    snapshotId: "e1",
    frontmostApp: "Notepad",
    frontmostBundleId: "notepad.exe",
    elements: [
      {
        id: 1,
        role: "Button",
        name: "Save",
        enabled: true,
        bounds: { x: 40, y: 20, width: 60, height: 24 },
        screenBounds: { x: 60, y: 30, width: 90, height: 36 },
      },
    ],
  });

  const bgInvoke = await executor.executeStep(
    { type: "click", elementId: 1 },
    { mode: "background" }
  );
  assert.equal(bgInvoke.ok, true);
  assert.equal(bgInvoke.mechanism, "uia_invoke");

  nextExecReply = { ok: false, reason: "modifier_requires_control" };
  const bgChord = await executor.executeStep(
    { type: "key", key: "s", modifiers: ["ctrl"] },
    { mode: "background" }
  );
  assert.equal(bgChord.ok, false);
  assert.equal(bgChord.reason, "modifier_requires_control");

  nextExecReply = { ok: false, reason: "uipi_elevated" };
  const uipiBlocked = await executor.executeStep(
    { type: "key", key: "s", modifiers: ["ctrl"] },
    { mode: "control" }
  );
  assert.equal(uipiBlocked.ok, false);
  assert.equal(uipiBlocked.reason, "uipi_elevated");

  nextExecReply = { ok: false, reason: "physical_modifier_held" };
  const modHeld = await executor.executeStep({ type: "type", text: "notes" }, { mode: "control" });
  assert.equal(modHeld.ok, false);
  assert.equal(modHeld.reason, "physical_modifier_held");

  let takeoverDetail = null;
  executor.once("human_takeover", (ev) => {
    takeoverDetail = ev.detail;
  });
  activeChild.stdout.write(
    `${JSON.stringify({ type: "user_event", kind: "human_takeover", detail: "key_down" })}\n`
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(takeoverDetail, "key_down");

  await observer.stop();
});

test(
  "live windows-desktop-agent.exe passes --capabilities and --selftest on Windows",
  { skip: process.platform !== "win32" },
  async (t) => {
    const binPath = path.resolve(
      __dirname,
      "..",
      "..",
      "resources",
      "bin",
      "windows-desktop-agent.exe"
    );
    if (!fs.existsSync(binPath)) {
      t.skip("windows-desktop-agent.exe binary not compiled in local checkout");
      return;
    }

    const client = new DesktopAgentClient({
      platform: "win32",
      binaryPath: binPath,
      pidTracker: { write: () => {}, clear: () => {} },
    });

    const caps = await client.probeCapabilities();
    assert.equal(caps.ok, true);
    assert.equal(caps.capabilities.protocol, PROTOCOL_VERSION);
    assert.equal(caps.capabilities.platform, "windows");

    const selfTest = await client.runSelfTest();
    assert.equal(selfTest.ok, true);
    assert.ok(selfTest.testsPassed >= 7);
  }
);
