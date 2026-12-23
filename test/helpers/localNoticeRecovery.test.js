const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const app = "OrchidLab";
const prompt = "Click the Mark ready button in OrchidLab. If a notice blocks it, dismiss it first.";
const observe = { action: "observe" };
const dismiss = { action: "act", steps: [{ type: "click", elementId: 2 }] };

// Synthetic Windows UIA scene. The title bar contributes several buttons
// and the requested target appears under a new ID after dismissal.
function observation(scene) {
  const controls = {
    alert: [
      ["MenuItem", "System"],
      ["Button", "Dismiss"],
    ],
    home: [
      ["Button", "Mark ready"],
      ["Button", "Next"],
      ["Edit", "Message"],
      ["MenuItem", "System"],
    ],
    ready: [["MenuItem", "System"]],
  };
  const elements = [
    ...controls[scene],
    ["MenuItem", "Restore"],
    ["Button", "Minimize"],
    ["Button", "Maximize"],
    ["Button", "Close"],
  ].map(([role, name], i) => ({ role, name, id: i + 1, enabled: true }));
  return {
    ok: true,
    frontmostPid: 616,
    windowTitle: app,
    frontmostApp: app,
    observationId: scene,
    elements,
    elementSummary: elements.map((e) => `#${e.id} ${e.role} "${e.name}"`).join("\n"),
  };
}

// Replay the Windows benchmark's tool sequences with a scripted final reply.
async function replay(
  t,
  {
    model = "gpt-oss-20b-mxfp4",
    provider = "openai-oss",
    calls = [observe],
    change = () => {},
    voice,
    stop,
    stalled,
  } = {}
) {
  const clicks = [];
  let scene = "alert";
  let snapshot;
  const observations = [];
  const desktopAgent = {
    openTarget: async () => {
      throw new Error("Unexpected launch");
    },
    getObservation: async ({ forceFresh }) => {
      observations.push([scene, forceFresh]);
      snapshot = observation(scene);
      change(snapshot, scene);
      return snapshot;
    },
    runPlan: async ({ steps, observationId }) => {
      assert.equal(observationId, scene);
      assert.equal(steps.length, 1);
      const [step] = steps;
      assert.equal(step.type, "click");
      const { name } = snapshot.elements.find((e) => e.id === step.elementId);
      if (stop && scene === "home")
        return { ok: false, status: "stopped", reason: "killswitch_active" };
      clicks.push(name);
      if (name === "Dismiss") scene = "home";
      if (name === "Mark ready") scene = "ready";
      const { elements, elementSummary } = observation(scene);
      return {
        ok: true,
        status: "completed_batch",
        executedSteps: steps,
        observationId: scene,
        clickedButton: { app, name },
        afterAction: { activeApp: app, elementCount: elements.length, elementSummary },
        verification: { status: stalled ? "stalled" : "continue" },
      };
    },
  };
  const electronAPI = {
    desktopAgent,
    getPlatform: () => "win32",
    llamaServerStart: async () => ({ success: true, port: 8221 }),
  };
  installBrowserGlobals(t, { window: { electronAPI } });
  const vite = await createRendererServer(t);
  const { createChatTurnEngine } = await vite.ssrLoadModule("/components/chat/chatTurnEngine.ts");
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  (await vite.ssrLoadModule("/stores/policyStore.ts")).usePolicyStore.setState({
    status: "unmanaged",
    policy: null,
  });
  (await vite.ssrLoadModule("/stores/desktopModeStore.ts")).useDesktopModeStore.setState({
    mode: "background",
    scopedApp: app,
    hydrated: true,
  });
  (await vite.ssrLoadModule("/stores/settingsStore.ts")).useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: provider,
    dictationAgentModel: model,
    dictationAgentDisableThinking: true,
    voiceAgentScreenContext: true,
    isSignedIn: false,
    useDictationAgentVisionModel: false,
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), "http://127.0.0.1:8221/v1/chat/completions");
    const call = calls[requests++];
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: "tool" + requests,
              type: "function",
              function: { name: "desktop_action", arguments: JSON.stringify(call) },
            },
          ],
        }
      : { content: "I couldn’t locate a “Mark ready” button in the current view of OrchidLab." };
    const event = { choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] };
    return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const user = { id: "u", role: "user", content: prompt };
  let messages = [user];
  const engine = createChatTurnEngine(
    () => ({
      userName: null,
      inferenceScope: "dictationAgent",
      screenOnRequest: true,
      productHelpEnabled: false,
      skillsEnabled: false,
      allowConnectors: false,
      allowNoteApprovals: true,
      allowInteractions: false,
    }),
    {
      setMessages: (update) => {
        messages = update(messages);
      },
      setAgentState() {},
      setToolStatus() {},
      setActiveToolName() {},
    }
  );
  const spoken = [];
  const speech = {
    onText(part) {
      spoken.push(part);
    },
    onToolCalls() {},
    onEnd() {},
  };
  await engine.send(prompt, [user], voice ? { voice: { replyLanguage: "en", speech } } : undefined);
  return {
    clicks,
    scene,
    observations,
    requests,
    reply: messages.at(-1).content,
    spoken: spoken.join(""),
  };
}

const complete = "I clicked “Dismiss” and then “Mark ready”.";

test("local actions require exact, safe controls and an explicit dismissal", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { scopedTarget, scopedDesktopCommand } = await vite.ssrLoadModule(
    "/components/chat/localDesktopTools.ts"
  );
  const scene = observation("alert");
  const recovery = scopedDesktopCommand(prompt, app);
  assert.equal(scopedTarget(recovery, scene).id, 2);
  assert.equal(
    scopedTarget(scopedDesktopCommand(prompt.replace("dismiss", "close"), app), scene),
    null
  );
  assert.equal(scopedTarget(recovery, { ...scene, held: true }), null);
  assert.equal(scopedTarget(recovery, { ...scene, frontmostApp: "Other" }), null);
  assert.equal(
    scopedTarget(recovery, {
      ...scene,
      elements: [...scene.elements, { id: 9, role: "Button", name: "Allow" }],
    }),
    null
  );
  const home = observation("home");
  const field = scopedDesktopCommand('Type "test" into the Message field in OrchidLab.', app);
  assert.equal(scopedTarget(field, home).id, 3);
  for (const text of ["test\tit", "test\rit"]) {
    const restricted = scopedDesktopCommand(
      'Type "' + text + '" into the Message field in OrchidLab.',
      app
    );
    assert.equal(restricted.kind, "type");
    assert.equal(scopedTarget(restricted, home), null);
  }
  const edit = home.elements[2];
  for (const patch of [{ enabled: false }, { subrole: "AXSecureTextField" }, { id: 1 }]) {
    assert.equal(
      scopedTarget(field, { ...home, elements: [home.elements[0], { ...edit, ...patch }] }),
      null
    );
  }
});

for (const options of [
  { model: "gpt-oss-20b-mxfp4", provider: "openai-oss", calls: [observe] },
  { model: "ministral-3-8b-instruct-2512-q4_k_m", provider: "mistral", calls: [observe, dismiss] },
]) {
  const lastAction = options.calls.length === 1 ? "observation" : "dismissal";
  test(`local notice recovery when ${options.model} stops after ${lastAction}`, async (t) => {
    const result = await replay(t, options);
    assert.deepEqual(result.clicks, ["Dismiss", "Mark ready"]);
    assert.equal(result.scene, "ready");
    assert.equal(result.reply, complete);
    assert.deepEqual(result.observations, [
      ["alert", true],
      ["home", true],
    ]);
    assert.equal(result.requests, 1);
  });
}

test("voice can act on a new button reusing the old element number", async (t) => {
  const result = await replay(t, {
    voice: true,
    change(obs, scene) {
      if (scene === "home") {
        obs.elements[0].id = 2;
        obs.elements[1].id = 1;
      }
    },
  });
  assert.deepEqual(result.clicks, ["Dismiss", "Mark ready"]);
  assert.equal(result.spoken, complete);
});

for (const patch of [
  { frontmostPid: 720 },
  { windowTitle: "Other" },
  { holdGeneration: 2 },
  { observationId: "alert" },
  { offscreenWindowId: 2 },
]) {
  test(`notice recovery stops if ${Object.keys(patch)[0]} changes or is stale`, async (t) => {
    const result = await replay(t, {
      change(obs, scene) {
        if (scene === "home") Object.assign(obs, patch);
      },
    });
    assert.deepEqual(result.clicks, ["Dismiss"]);
    assert.match(result.reply, /^I clicked “Dismiss”. I can’t confirm/);
    assert.equal(result.requests, 1);
  });
}

test("no second click after an unverified dismissal", async (t) => {
  const result = await replay(t, { stalled: true });
  assert.deepEqual(result.clicks, ["Dismiss"]);
  assert.match(result.reply, /^I can’t confirm/);
});

test("a dialog takes precedence over an enabled window button behind it", async (t) => {
  const result = await replay(t, {
    change(obs, scene) {
      if (scene !== "alert") return;
      obs.elements[1].layer = "dialog";
      obs.elements.push({
        id: 10,
        role: "Button",
        name: "Mark ready",
        enabled: true,
        layer: "window",
      });
    },
  });
  assert.deepEqual(result.clicks, ["Dismiss", "Mark ready"]);
  assert.equal(result.reply, complete);
});

test("a Windows focus probe alone is not a modal overlay", async (t) => {
  const result = await replay(t, {
    change(obs) {
      obs.elements.push({
        id: 12,
        role: "Window",
        name: app,
        focused: true,
        layer: "overlay",
        containerName: "",
      });
    },
  });
  assert.deepEqual(result.clicks, ["Dismiss", "Mark ready"]);
  assert.equal(result.reply, complete);
});

test("a click rejected before observation does not disable exact recovery", async (t) => {
  const result = await replay(t, { calls: [dismiss, observe, dismiss, dismiss] });
  assert.deepEqual(result.clicks, ["Dismiss", "Mark ready"]);
  assert.equal(result.reply, complete);
  assert.equal(result.requests, 2);
});

test("a stalled click followed by another observation never triggers automatic recovery", async (t) => {
  const result = await replay(t, {
    calls: [observe, dismiss, observe],
    stalled: true,
    change(obs, scene) {
      if (scene === "alert") obs.frontmostPid = null;
    },
  });
  assert.deepEqual(result.clicks, ["Dismiss"]);
  assert.notEqual(result.reply, complete);
});

test("emergency stop interrupts the second click without speaking or retrying", async (t) => {
  const result = await replay(t, { voice: true, stop: true });
  assert.deepEqual(result.clicks, ["Dismiss"]);
  assert.equal(result.spoken, "");
  assert.equal(result.requests, 1);
});

test("a duplicate dismissal cannot authorize a model guess", async (t) => {
  const result = await replay(t, {
    calls: [observe, dismiss],
    change(obs) {
      obs.elements.push({ role: "Button", name: "Dismiss", id: 10, enabled: true });
    },
  });
  assert.deepEqual(result.clicks, []);
  assert.equal(result.requests, 1);
});
