const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

test("DesktopGuideOverlay renders rings/boxes/arrows/callouts, syncs dark theme, and hit-tests DOM-measured Clear & Dismiss buttons", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const happyWindow = await installHappyDom(t);
  const { act } = React;
  const { createRoot } = require("react-dom/client");

  let settingCallback = null;
  let interactiveChanges = [];
  let dismissedIds = [];
  let clearCalls = 0;

  const initialSnapshot = {
    displayId: 1,
    width: 1440,
    height: 900,
    mode: "guide",
    annotations: [
      {
        kind: "ring",
        id: "ring-1",
        x: 320,
        y: 220,
        radius: 36,
        label: "Export PDF",
        color: "#2563eb",
      },
      {
        kind: "box",
        id: "box-1",
        rect: { x: 520, y: 180, width: 160, height: 48 },
        label: "Filter",
        color: "#2563eb",
      },
      {
        kind: "callout",
        id: "callout-1",
        anchor: { x: 800, y: 300 },
        cardRect: { x: 818, y: 268, width: 248, height: 64 },
        closeRect: { x: 1032, y: 280, width: 22, height: 22 },
        text: "Click Export PDF to save your report.",
        color: "#2563eb",
      },
    ],
    pointer: {
      visible: true,
      x: 420,
      y: 350,
      mode: "preview",
      label: "Click Export",
      pulsing: true,
    },
  };

  happyWindow.localStorage.setItem("theme", "light");
  happyWindow.electronAPI = {
    onSettingUpdated: (cb) => {
      settingCallback = cb;
      return () => {};
    },
    desktopAgent: {
      getGuideState: async () => initialSnapshot,
      onGuideOverlayState: () => () => {},
      setGuideInteractive: async (interactive) => {
        interactiveChanges.push(interactive);
        return { ok: true, interactive };
      },
      dismissGuideAnnotation: async (id) => {
        dismissedIds.push(id);
        return { ok: true, activeCount: 2 };
      },
      clearGuide: async () => {
        clearCalls += 1;
        return { ok: true };
      },
    },
  };

  const vite = await createRendererServer(t);
  await vite.ssrLoadModule("/i18n.ts");
  const overlayMod = await vite.ssrLoadModule("/components/agent/DesktopGuideOverlay.tsx");

  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  root = createRoot(host);

  await act(async () => {
    root.render(React.createElement(overlayMod.DesktopGuideOverlay));
  });
  await act(async () => {});

  assert.equal(happyWindow.document.documentElement.dataset.guideOverlayWindow, "true");
  assert.equal(happyWindow.document.documentElement.classList.contains("dark"), false);

  // Dynamic theme update switches .dark class without touching SettingsProvider
  happyWindow.localStorage.setItem("theme", "dark");
  await act(async () => {
    settingCallback?.({ key: "theme", value: "dark" });
  });
  assert.equal(happyWindow.document.documentElement.classList.contains("dark"), true);

  assert.ok(host.querySelector('[data-guide-annotation="ring-1"]'));
  assert.ok(host.querySelector('[data-guide-annotation="box-1"]'));
  assert.ok(host.querySelector('[data-guide-callout="callout-1"]'));
  assert.ok(host.querySelector('[data-openwhispr-pointer="preview"]'));

  const clearBtn = host.querySelector("[data-guide-clear]");
  assert.ok(clearBtn, "renders Clear Guide chip");
  clearBtn.getBoundingClientRect = () => ({
    left: 1240,
    top: 16,
    right: 1424,
    bottom: 48,
    width: 184,
    height: 32,
  });

  // Interior of ring stays click-through
  await act(async () => {
    happyWindow.dispatchEvent(
      new happyWindow.MouseEvent("mousemove", { clientX: 320, clientY: 220 })
    );
  });
  assert.deepEqual(interactiveChanges, []);

  // Moving over DOM-measured Clear Guide chip flips interactive=true, and moving away flips interactive=false
  await act(async () => {
    happyWindow.dispatchEvent(
      new happyWindow.MouseEvent("mousemove", { clientX: 1260, clientY: 28 })
    );
  });
  assert.deepEqual(interactiveChanges, [true]);

  await act(async () => {
    happyWindow.dispatchEvent(
      new happyWindow.MouseEvent("mousemove", { clientX: 550, clientY: 200 })
    );
  });
  assert.deepEqual(interactiveChanges, [true, false]);

  // Dismiss and Clear actions invoke bridge handlers
  const dismissBtn = host.querySelector('[data-guide-dismiss="callout-1"]');
  await act(async () => {
    dismissBtn.click();
  });
  assert.deepEqual(dismissedIds, ["callout-1"]);

  await act(async () => {
    clearBtn.click();
  });
  assert.equal(clearCalls, 1);
});

async function setupSelectorWindow(t) {
  let root = null;
  let modeStoreMod = null;
  const origCustomEvent = globalThis.CustomEvent;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    await new Promise((r) => setTimeout(r, 15));
    modeStoreMod?.useDesktopModeStore.setState({
      mode: "control",
      scopedApp: null,
      hydrated: false,
    });
    globalThis.CustomEvent = origCustomEvent;
    delete globalThis.getComputedStyle;
    delete globalThis.MutationObserver;
    delete globalThis.PointerEvent;
    delete globalThis.MouseEvent;
  });
  const happyWindow = await installHappyDom(t);
  globalThis.CustomEvent = happyWindow.CustomEvent;
  globalThis.getComputedStyle = happyWindow.getComputedStyle.bind(happyWindow);
  globalThis.MutationObserver = happyWindow.MutationObserver;
  globalThis.PointerEvent = happyWindow.PointerEvent;
  globalThis.MouseEvent = happyWindow.MouseEvent;
  const { act } = React;
  const { createRoot } = require("react-dom/client");

  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  root = createRoot(host);
  const vite = await createRendererServer(t);
  const release = await vite.ssrLoadModule("/config/desktopControlRelease.js");
  release.setDesktopControlReleaseOverrideForTests(true);
  t.after(() => release.setDesktopControlReleaseOverrideForTests(null));
  await vite.ssrLoadModule("/i18n.ts");
  const platformMod = await vite.ssrLoadModule("/utils/platform.ts");
  platformMod.resetPlatformCache?.();
  modeStoreMod = await vite.ssrLoadModule("/stores/desktopModeStore.ts");
  modeStoreMod.useDesktopModeStore.setState({ mode: "control", scopedApp: null, hydrated: false });
  const selectorMod = await vite.ssrLoadModule("/components/agent/DesktopModeSelector.tsx");
  return { act, root, host, happyWindow, vite, modeStoreMod, selectorMod };
}

test("desktop model guidance follows the active assistant, Chat fallback and image override", async (t) => {
  const { act, root, host, happyWindow, vite, selectorMod } = await setupSelectorWindow(t);
  const { providerSupportsImages: imageSupport } = await vite.ssrLoadModule(
    "/services/ai/inferenceProviders/index.ts"
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  const opened = [];
  const checks = [];
  happyWindow.electronAPI = {
    getPlatform: () => "win32",
    openSettingsSection: async (target) => opened.push(target),
    modelCheck: async (id) => {
      checks.push(id);
      return true;
    },
  };
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-0.8b-q4_k_m",
    voiceAgentScreenContext: true,
    chatAgentMode: "local",
    chatAgentProvider: "qwen",
    chatAgentModel: "qwen3.5-4b-q4_k_m",
  });
  const render = (props) =>
    act(async () => root.render(React.createElement(selectorMod.DesktopModeSelector, props)));
  await render({ imageSupport });
  const trigger = host.querySelector("[data-desktop-mode-trigger]");
  const open = () =>
    act(async () =>
      trigger.dispatchEvent(
        new happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      )
    );
  const banner = () => happyWindow.document.body.querySelector("[data-desktop-model]");
  const warning = () => happyWindow.document.body.querySelector("[data-windows-control-warning]");
  const calibration = () => banner()?.querySelector("[data-control-calibration]");
  const view = () => act(async () => banner().querySelector('[role="menuitem"]').click());
  assert.match(trigger.textContent, /unavailable/i);
  assert.doesNotMatch(trigger.title, /Drive cursor/);
  await open();
  assert.equal(banner().dataset.desktopModel, "unsupported");
  assert.equal(warning(), null);
  assert.equal(calibration(), null);
  assert.deepEqual(checks, []);
  assert.match(banner().textContent, /View recommended models/);
  await view();
  assert.deepEqual(opened, ["dictationAgent"]);

  await act(async () => useSettingsStore.setState({ useDictationAgent: false }));
  assert.equal(trigger.textContent, "Control");
  await open();
  assert.equal(banner().dataset.desktopModel, "experimental");
  assert.deepEqual(checks, ["qwen3.5-4b-q4_k_m"]);
  assert.match(warning().textContent, /Local computer control may be slow/);
  assert.match(warning().textContent, /Performance depends on your hardware/);
  assert.doesNotMatch(warning().textContent, /over a minute/);
  assert.match(trigger.title, /control may be slow/);
  assert.match(trigger.getAttribute("aria-description"), /GPU acceleration is recommended/);
  assert.equal(calibration().getAttribute("role"), "menuitem");
  assert.equal(calibration().textContent, "Test performance");
  assert.equal(calibration().dataset.controlCalibration, "idle");
  await act(async () => banner().querySelector("[data-desktop-model-settings]").click());
  assert.deepEqual(opened, ["dictationAgent", "agentMode"]);
  await act(async () => useSettingsStore.setState({ voiceAgentScreenContext: false }));
  await open();
  assert.match(trigger.title, /turn on Voice Assistant/);
  assert.match(banner().textContent, /switches from the Chat model/);
  assert.equal(calibration(), null);
  assert.equal(warning(), null);
  await view();
  assert.equal(opened.at(-1), "dictationAgent");
  assert.equal(useSettingsStore.getState().useDictationAgent, false);
  await open();
  await act(async () => banner().querySelectorAll('[role="menuitem"]')[1].click());
  assert.equal(opened.at(-1), "agentMode");

  await act(async () =>
    useSettingsStore.setState({
      useDictationAgent: true,
      voiceAgentScreenContext: true,
      dictationAgentModel: "qwen3.5-9b-q4_k_m",
      useDictationAgentVisionModel: true,
      dictationAgentVisionMode: "providers",
      dictationAgentVisionProvider: "gemini",
      dictationAgentVisionModel: "gemini-2.5-flash",
    })
  );
  await open();
  assert.equal(banner().dataset.desktopModel, "capable");
  assert.match(banner().textContent, /screenshots/);
  assert.match(warning().textContent, /GPU acceleration/);
  assert.equal(checks.at(-1), "qwen3.5-9b-q4_k_m");
  assert.ok(calibration());
  await act(async () => useSettingsStore.setState({ voiceAgentScreenContext: false }));
  assert.match(trigger.title, /screen context/);
  assert.match(trigger.textContent, /unavailable/i);
  await view();
  assert.equal(opened.at(-1), "dictationAgent");
  assert.equal(useSettingsStore.getState().voiceAgentScreenContext, false);
  await act(async () => useSettingsStore.setState({ voiceAgentScreenContext: true }));
  await open();
  await render({ imageSupport, hasScreenContext: true });
  assert.equal(banner(), null);
  assert.equal(warning(), null);
  assert.equal(trigger.getAttribute("aria-description"), null);
  await render({ imageSupport, hasScreenContext: false });
  assert.equal(banner().dataset.desktopModel, "capable");
  assert.equal(trigger.textContent, "Control");
  // The action tool checks the configured image route even without a screenshot.
  await act(async () =>
    useSettingsStore.setState({
      dictationAgentVisionProvider: "groq",
      dictationAgentVisionModel: "openai/gpt-oss-120b",
    })
  );
  assert.match(trigger.textContent, /unavailable/i);
  assert.match(trigger.title, /vision-capable model/i);
  assert.match(banner().textContent, /vision-capable model/i);
  assert.equal(calibration(), null);
  await view();
  assert.equal(opened.at(-1), "dictationAgent");
  assert.equal(useSettingsStore.getState().useDictationAgentVisionModel, true);
  await open();
  await act(async () => useSettingsStore.setState({ useDictationAgentVisionModel: false }));
  assert.equal(trigger.textContent, "Control");
  await act(async () => useSettingsStore.setState({ dictationAgentModel: "" }));
  assert.equal(banner().dataset.desktopModel, "missing");
  assert.match(trigger.textContent, /unavailable/i);
  assert.match(trigger.title, /isn't downloaded/);
  await act(async () => usePolicyStore.setState({ status: "loading" }));
  assert.equal(banner().dataset.desktopModel, "blocked");
  assert.equal(warning(), null);
  assert.equal(banner().querySelector('[role="menuitem"]'), null);
  await act(async () => usePolicyStore.setState({ status: "unmanaged" }));
  assert.equal(banner().dataset.desktopModel, "missing");
  await act(async () =>
    useSettingsStore.setState({
      dictationAgentMode: "openwhispr",
      dictationAgentCloudMode: "openwhispr",
      isSignedIn: true,
    })
  );
  assert.equal(banner(), null);
});

test("Windows menu requires a downloaded model and cancels its opt-in sample on Escape", async (t) => {
  const { act, root, host, happyWindow, vite, selectorMod } = await setupSelectorWindow(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  const model = "qwen3.5-4b-q4_k_m";
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: model,
    voiceAgentScreenContext: true,
  });
  const starts = [];
  const settings = [];
  let downloaded = false;
  let request;
  happyWindow.electronAPI = {
    getPlatform: () => "win32",
    modelCheck: async () => downloaded,
    openSettingsSection: async (target) => settings.push(target),
    llamaServerStatus: async () => ({ running: false }),
    llamaServerStart: async (id) => {
      starts.push(id);
      return { success: true, port: 8221 };
    },
  };
  t.mock.method(globalThis, "fetch", (_url, init) => {
    request = init;
    return new Promise(() => {});
  });
  await act(async () =>
    root.render(
      React.createElement(selectorMod.DesktopModeSelector, {
        imageSupport: () => false,
      })
    )
  );
  const key = (element, value) =>
    act(async () => {
      element.dispatchEvent(
        new happyWindow.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true })
      );
    });
  const trigger = host.querySelector("[data-desktop-mode-trigger]");
  const banner = () => happyWindow.document.body.querySelector("[data-desktop-model]");
  const sample = () => banner()?.querySelector("[data-control-calibration]");
  await key(trigger, "Enter");
  assert.equal(sample(), null);
  assert.equal(banner().dataset.desktopModel, "missing");
  await act(async () => banner().querySelector("[data-desktop-model-settings]").click());
  assert.deepEqual(settings, ["dictationAgent"]);
  downloaded = true;
  await key(trigger, "Enter");
  assert.deepEqual(starts, []);
  await key(sample(), "Enter");
  assert.deepEqual(starts, [model]);
  assert.equal(sample().dataset.controlCalibration, "running");
  assert.equal(request.signal.aborted, false);
  await key(sample(), "Escape");
  assert.equal(request.signal.aborted, true);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  await key(trigger, "Enter");
  assert.equal(sample().dataset.controlCalibration, "idle");
  assert.deepEqual(starts, [model]);
});

test("Windows prepares only confirmed local control gestures and drops stale work", async (t) => {
  const { act, root, host, happyWindow, vite, modeStoreMod, selectorMod } =
    await setupSelectorWindow(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { observeAuthTokenStateEvent } = await vite.ssrLoadModule("/lib/authRequestContext.ts");
  const model = "qwen3.5-4b-q4_k_m";
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: model,
    dictationAgentDisableThinking: true,
    useDictationAgentVisionModel: false,
    voiceAgentScreenContext: true,
  });
  const starts = [];
  const cancelled = [];
  let installed = true;
  let stop;
  const desktop = {
    getMode: async () => ({ mode: "control" }),
    setMode: async () => ({ ok: false }),
    listRunningApps: async () => ({ apps: [{ name: "Editor" }] }),
    openTarget: assert.fail,
    runPlan: assert.fail,
    onEmergencyStop: (callback) => {
      stop = callback;
      return () => {
        stop = undefined;
      };
    },
  };
  happyWindow.electronAPI = {
    getPlatform: () => "win32",
    modelCheck: async () => installed,
    desktopAgent: desktop,
    llamaServerPrewarmControl: (model, id, prompt) => {
      const pending = Promise.withResolvers();
      starts.push({ model, id, prompt, resolve: pending.resolve });
      return pending.promise;
    },
    llamaServerCancelStart: async (id) => {
      cancelled.push(id);
      starts.find((s) => s.id === id).resolve();
    },
  };
  const render = (canPrewarm, busy = false) =>
    act(async () =>
      root.render(
        React.createElement(selectorMod.DesktopModeSelector, {
          imageSupport: () => false,
          canPrewarm,
          busy,
        })
      )
    );
  await render(true);
  const trigger = host.querySelector("[data-desktop-mode-trigger]");
  const select = async (mode) => {
    if (trigger.getAttribute("aria-expanded") !== "true") {
      await act(async () =>
        trigger.dispatchEvent(
          new happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
        )
      );
    }
    await act(async () =>
      happyWindow.document.querySelector(`[data-desktop-mode-option="${mode}"]`).click()
    );
  };
  assert.equal(starts.length, 0, "restoring Control must not launch a model");
  await select("control");
  assert.equal(starts.length, 0, "rejected selection");
  const confirmation = Promise.withResolvers();
  desktop.setMode = () => confirmation.promise;
  await select("background");
  assert.equal(starts.length, 0, "optimistic mode is not confirmed");
  await act(async () => confirmation.resolve({ ok: true }));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].model, model);
  assert.equal(starts[0].prompt.tools.length, 2);
  assert.equal(starts[0].prompt.messages[1].content, ".");
  await act(async () =>
    happyWindow.document.querySelector('[data-desktop-scope-option="Editor"]').click()
  );
  assert.equal(starts.length, 1, "app changes reuse the shared prompt");
  await act(async () => starts[0].resolve(false));
  await select("background");
  assert.equal(starts.length, 2, "a busy server can be retried by explicit selection");
  await act(async () => starts[1].resolve(true));
  await select("background");
  assert.equal(starts.length, 3, "after an idle unload the next gesture must recheck the server");
  await render(true, true);
  assert.deepEqual(cancelled, []);
  await render(true);
  await select("control");
  assert.deepEqual(cancelled, [starts[2].id]);
  assert.equal(starts[3].prompt.tools.length, 1);
  stop();
  assert.equal(cancelled.at(-1), starts[3].id);
  await select("control");
  await render(false);
  assert.equal(cancelled.at(-1), starts[4].id);
  await render(true, true);
  await select("control");
  await render(true);
  assert.equal(starts.length, 5, "becoming idle is not a new gesture");
  await select("control");
  await act(async () => observeAuthTokenStateEvent({ generation: 88, hasToken: false }));
  assert.equal(cancelled.at(-1), starts[5].id);
  await select("control");
  await act(async () => usePolicyStore.setState({ status: "loading" }));
  assert.equal(cancelled.at(-1), starts[6].id);
  await select("control");
  await act(async () => usePolicyStore.setState({ status: "unmanaged" }));
  installed = false;
  await select("control");
  assert.equal(starts.length, 7);
  installed = true;
  await select("control");
  assert.equal(starts.length, 8);
  await act(async () => useSettingsStore.setState({ dictationAgentModel: "qwen3.5-0.8b-q4_k_m" }));
  assert.equal(cancelled.at(-1), starts[7].id);
  await select("control");
  await act(async () => useSettingsStore.setState({ dictationAgentModel: model }));
  await select("guide");
  await select("preview");
  await select("assist");
  await act(async () =>
    useSettingsStore.setState({ dictationAgentMode: "openwhispr", isSignedIn: true })
  );
  await select("control");
  assert.equal(starts.length, 8);
  assert.equal(modeStoreMod.useDesktopModeStore.getState().mode, "control");
});

test("DesktopModeSelector switches modes, shows macOS permission buttons, locks Background scopedApp, and reports Assist modeOff capability", async (t) => {
  const { act, root, host, happyWindow, vite, modeStoreMod, selectorMod } =
    await setupSelectorWindow(t);
  let setModeCalls = [];
  const notices = [];
  let openAxCalls = 0;
  let openScreenCalls = 0;

  happyWindow.electronAPI = {
    getPlatform: () => "darwin",
    checkAccessibilityTrusted: async () => false,
    checkScreenRecordingAccess: async () => ({
      granted: false,
      status: "denied",
      supported: true,
    }),
    openAccessibilitySettings: async () => {
      openAxCalls += 1;
      return { success: true };
    },
    openScreenRecordingSettings: async () => {
      openScreenCalls += 1;
      return { success: true };
    },
    desktopAgent: {
      getMode: async () => ({ mode: "guide", scopedApp: null }),
      listRoutines: async () => ({
        ok: true,
        routines: [{ id: "daily", name: "Daily", parameters: [] }],
      }),
      replayRoutine: async () => ({
        ok: false,
        pendingApproval: { approvalId: "confirm" },
        remainingSteps: 1,
      }),
      waitForApproval: async () => ({ ok: true, status: "approved" }),
      setMode: async (req) => {
        setModeCalls.push(req);
        return { ok: true, mode: req.mode, scopedApp: req.scopedApp ?? null };
      },
      listRunningApps: async () => ({
        ok: true,
        apps: [
          { name: "Notes", bundleId: "com.apple.Notes" },
          { name: "Safari", bundleId: "com.apple.Safari" },
        ],
      }),
    },
  };

  const capMod = await vite.ssrLoadModule("/config/agentCapabilities.ts");

  const unavailable = capMod.resolveUnavailableCapabilities({
    supportsTools: true,
    isSignedIn: true,
    webSearch: { allowed: true, blockedByOrg: false },
    calendarConnected: true,
    locations: {
      account: "Settings -> Account",
      plans: "Settings -> Plans",
      calendars: "Integrations -> Calendars",
      connectors: "Integrations -> Connectors",
      models: "Settings -> Models",
    },
    desktopControl: {
      allowed: true,
      blockedByOrg: false,
      modeOff: true,
      where: "Desktop control mode",
    },
  });
  const described = capMod.describeUnavailable(unavailable);
  assert.match(described, /off while in Assist mode/);
  assert.match(described, /Guide/);

  await act(async () => {
    root.render(
      React.createElement(selectorMod.DesktopModeSelector, {
        onRoutineNotice: (notice) => notices.push(notice),
      })
    );
  });
  await act(async () => {});

  const trigger = host.querySelector("[data-desktop-mode-trigger]");
  assert.ok(trigger, "renders mode trigger chip");
  assert.equal(trigger.getAttribute("data-desktop-mode-trigger"), "guide");
  assert.ok(
    host.querySelector('[data-desktop-mode-permission-indicator="true"]'),
    "shows subtle permission warning icon on macOS when permissions are missing"
  );

  // Open Radix DropdownMenu via pointerdown + click
  await act(async () => {
    trigger.dispatchEvent(
      new happyWindow.PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
    );
    trigger.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
  });
  await act(async () => {});

  const grantAxBtn = happyWindow.document.body.querySelector('[data-grant-accessibility="true"]');
  const grantScreenBtn = happyWindow.document.body.querySelector(
    '[data-grant-screen-recording="true"]'
  );
  assert.ok(grantAxBtn, "shows inline Enable Accessibility action");
  assert.ok(grantScreenBtn, "shows inline Enable Screen Recording action");

  await act(async () => {
    grantAxBtn.click();
    grantScreenBtn.click();
  });
  assert.equal(openAxCalls, 1);
  assert.equal(openScreenCalls, 1);

  // Switch to Background mode (keeps menu open so user can pick a Target App)
  const bgOption = happyWindow.document.body.querySelector(
    '[data-desktop-mode-option="background"]'
  );
  assert.ok(bgOption);
  await act(async () => {
    bgOption.click();
  });
  await act(async () => {});

  assert.equal(modeStoreMod.useDesktopModeStore.getState().mode, "background");
  const notesScopeOption = happyWindow.document.body.querySelector(
    '[data-desktop-scope-option="Notes"]'
  );
  assert.ok(notesScopeOption, "lists running apps under Target app (Background)");

  await act(async () => {
    notesScopeOption.click();
  });
  await act(async () => {});

  assert.equal(modeStoreMod.useDesktopModeStore.getState().scopedApp, "Notes");
  assert.match(trigger.textContent, /Background · Notes/);
  assert.deepEqual(setModeCalls.at(-1), { mode: "background", scopedApp: "Notes" });

  await act(async () => {
    await modeStoreMod.setDesktopControlMode("control");
  });
  assert.match(trigger.textContent, /Control · Notes/);
  assert.match(trigger.title, /Notes/);

  for (const [key, reason] of [
    ["desktopRoutineIncomplete"],
    ["desktopRoutineFailed", "routine_storage_error"],
    ["desktopRoutineSharingDisabled", "screen_sharing_disabled"],
    ["desktopRoutineModeChanged", "mode_changed"],
    ["desktopPausedForUser", "killswitch_active"],
  ]) {
    if (reason)
      happyWindow.electronAPI.desktopAgent.replayRoutine = async () => ({
        ok: false,
        status: reason === "routine_storage_error" ? reason : "stopped",
        reason,
      });
    await act(async () => {
      trigger.dispatchEvent(
        new happyWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    });
    await act(async () => {
      happyWindow.document.body.querySelector('[data-run-routine="daily"]').click();
    });
    assert.equal(notices.at(-1), "agentWindow." + key);
  }
});
