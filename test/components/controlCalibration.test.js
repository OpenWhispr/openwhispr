const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom, deferred } = require("../lib/settingsAuditHarness");
const copy = require("../../src/locales/en/translation.json").models.controlCalibration;

const model = "qwen3.5-4b-q4_k_m";
const server = {
  running: true,
  modelName: "Qwen_Qwen3.5-4B-Q4_K_M",
  backend: "cpu",
  gpuFailed: true,
};

async function setup(t, { menu = false } = {}) {
  const { dom, container, render } = await mountAuditDom(t);
  const starts = [];
  dom.electronAPI = {
    llamaServerStatus: async () => server,
    llamaServerStart: async (id) => {
      starts.push(id);
      return { success: true, port: 8221 };
    },
  };
  const vite = await createRendererServer(t);
  const release = await vite.ssrLoadModule("/config/desktopControlRelease.js");
  release.setDesktopControlReleaseOverrideForTests(true);
  t.after(() => release.setDesktopControlReleaseOverrideForTests(null));
  const { ControlCalibration } = await vite.ssrLoadModule("/components/ControlCalibration.tsx");
  const { useSettingsStore: settings } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore: policy } = await vite.ssrLoadModule("/stores/policyStore.ts");
  policy.setState({ status: "unmanaged", policy: null });
  settings.setState({
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: model,
    customPrompts: { chatAgent: "personal prompt" },
  });
  const ratings = [];
  const calibration = React.createElement(ControlCalibration, {
    scope: "dictationAgent",
    model,
    menu,
    onRatingChange: (sample) => ratings.push(sample),
  });
  if (menu) {
    const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await vite.ssrLoadModule(
      "/components/ui/dropdown-menu.tsx"
    );
    await render(
      React.createElement(
        DropdownMenu,
        { defaultOpen: true },
        React.createElement(DropdownMenuTrigger, null, "Open"),
        React.createElement(DropdownMenuContent, { container }, calibration)
      )
    );
  } else await render(calibration);
  const button = container.querySelector("[data-control-calibration]");
  const click = () => React.act(async () => button.click());
  const state = () => button.dataset.controlCalibration;
  return {
    api: dom.electronAPI,
    starts,
    settings,
    policy,
    click,
    state,
    container,
    render,
    ratings,
    button,
  };
}

test("rounded sample time drives both the rating and actionable next steps", async (t) => {
  const { state, click, container, ratings, render } = await setup(t);
  let now = 0;
  let duration;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async () => {
    now += duration;
    return Response.json({ choices: [{ message: { content: "2" } }] });
  });
  for (const [ms, seconds, rating] of [
    [2949, "2.9", "fast"],
    [2950, "3.0", "moderate"],
    [9949, "9.9", "moderate"],
    [9950, "10.0", "slow"],
  ]) {
    duration = ms;
    await click();
    assert.equal(state(), "done");
    const status = container.querySelector('[role="status"]').textContent;
    assert.ok(status.includes(copy.rating[rating]), status);
    assert.ok(status.includes(copy.result.replace("{{seconds}}", seconds)), status);
    assert.ok(status.includes(copy.advice[rating]));
    assert.deepEqual(ratings.at(-1), { model, rating });
  }
  await render(null);
  assert.equal(ratings.at(-1), null);
});

test("backend fallback, policy revocation and a new model invalidate displayed ratings", async (t) => {
  const { api, settings, state, click, container, ratings, policy } = await setup(t);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ message: { content: "2" } }] })
  );
  api.llamaServerStatus = async () => ({
    ...server,
    backend: "vulkan",
    gpuAccelerated: true,
    gpuFailed: false,
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  try {
    await click();
    assert.match(container.textContent, /GPU \(Vulkan\)/);
    api.llamaServerStatus = async () => server;
    await React.act(async () => t.mock.timers.tick(5000));
    assert.equal(state(), "idle");
    assert.equal(container.textContent.includes(copy.rating.fast), false);
    assert.doesNotMatch(container.textContent, /Vulkan/);
    assert.equal(ratings.at(-1), null);
    await click();
    assert.match(container.textContent, /CPU/);
    await React.act(async () => policy.setState({ status: "loading" }));
    assert.equal(state(), "idle");
    assert.equal(ratings.at(-1), null);
    policy.setState({ status: "unmanaged" });
    await click();
    assert.equal(state(), "done");
    await React.act(async () => settings.setState({ dictationAgentModel: "other" }));
    assert.equal(state(), "idle");
    assert.equal(ratings.at(-1), null);
  } finally {
    t.mock.timers.reset();
  }
});

test("compact menu stays open for test and cancel, unavailable server does not start", async (t) => {
  const { api, button, starts, container, click, state } = await setup(t, { menu: true });
  assert.equal(button.getAttribute("role"), "menuitem");
  assert.equal(container.textContent.includes(copy.hint), false);
  assert.equal(button.textContent, copy.start);
  api.llamaServerStatus = async () => ({ available: false, running: false });
  await click();
  assert.equal(state(), "failed");
  assert.equal(starts.length, 0);
  api.llamaServerStatus = async () => server;
  let signal;
  t.mock.method(globalThis, "fetch", (_url, init) => {
    signal = init.signal;
    return deferred().promise;
  });
  await click();
  assert.equal(state(), "running");
  assert.ok(button.isConnected);
  assert.equal(
    container.querySelector('[role="status"]').id,
    button.getAttribute("aria-describedby")
  );
  await click();
  assert.ok(signal.aborted);
  assert.equal(state(), "idle");
  assert.ok(button.isConnected);
});

test("speed test runs a synthetic request on demand, respects CPU fallback and rejects wrong models", async (t) => {
  const { api, starts, click, state, container } = await setup(t);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({ choices: [{ message: { content: "2" } }] });
  });
  assert.deepEqual(starts, []);
  await click();
  assert.equal(state(), "done");
  assert.match(container.textContent, /Qwen3.5 4B · CPU/);
  assert.deepEqual(starts, [model]);
  assert.equal(requests.length, 1);
  const [{ url, init }] = requests;
  assert.equal(url, "http://127.0.0.1:8221/v1/chat/completions");
  assert.equal(init.redirect, "error");
  assert.equal(init.credentials, "omit");
  assert.doesNotMatch(init.body, /tools|personal prompt|image/);
  assert.equal(JSON.parse(init.body).messages.length, 1);
  api.llamaServerStatus = async () => ({ ...server, modelName: "Other" });
  await click();
  assert.equal(state(), "busy");
  assert.equal(starts.length, 1);
  api.llamaServerStatus = async () => ({
    ...server,
    backend: "vulkan",
    gpuAccelerated: true,
    gpuFailed: false,
  });
  await click();
  assert.equal(state(), "done");
  assert.match(container.textContent, /Vulkan/);
  let reads = 0;
  api.llamaServerStatus = async () =>
    ++reads === 1
      ? server
      : { ...server, backend: "vulkan", gpuAccelerated: true, gpuFailed: false };
  await click();
  assert.equal(state(), "failed");
  assert.doesNotMatch(container.textContent, /CPU|Vulkan/);
  api.llamaServerStatus = async () => ({ running: false });
  await click();
  assert.equal(state(), "failed");
  assert.doesNotMatch(container.textContent, /CPU|Vulkan/);
});

test("cancel, deadline, policy and route changes prevent stale calibration results", async (t) => {
  const { api, policy, settings, click, state, render } = await setup(t);
  const pending = deferred();
  const signals = [];
  t.mock.method(globalThis, "fetch", (_url, init) => {
    signals.push(init.signal);
    return pending.promise;
  });
  await click();
  assert.equal(state(), "running");
  await click();
  assert.ok(signals[0].aborted);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await click();
    await React.act(async () => t.mock.timers.tick(30_000));
    assert.equal(state(), "timeout");
    assert.ok(signals[1].aborted);
  } finally {
    t.mock.timers.reset();
  }
  await click();
  await React.act(async () => policy.setState({ status: "loading" }));
  assert.ok(signals[2].aborted);
  assert.equal(state(), "idle");
  policy.setState({ status: "unmanaged" });
  const starting = deferred();
  let cancelled;
  api.llamaServerStart = () => starting.promise;
  api.llamaServerCancelStart = (id) => {
    cancelled = id;
  };
  await click();
  await React.act(async () => settings.setState({ dictationAgentMode: "openwhispr" }));
  assert.ok(cancelled);
  await React.act(async () => starting.resolve({ success: true, port: 8221 }));
  await click();
  assert.equal(state(), "idle");
  assert.equal(signals.length, 3);
  settings.setState({ dictationAgentMode: "local" });
  await click();
  await render(null);
  assert.ok(signals[3].aborted);
  pending.resolve(Response.json({ choices: [{ message: { content: "2" } }] }));
});
