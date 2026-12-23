const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom, deferred } = require("../lib/settingsAuditHarness");

const model = "qwen3.5-4b-q4_k_m";
const server = {
  running: true,
  modelName: "Qwen_Qwen3.5-4B-Q4_K_M",
  backend: "cpu",
  gpuFailed: true,
};

async function setup(t) {
  const { dom, container, render } = await mountAuditDom(t);
  const starts = [];
  dom.electronAPI = {
    llamaServerStatus: async () => server,
    llamaServerStart: async (id) => {
      starts.push(id);
      return { success: true, port: 8221 };
    },
  };
  const vite = await createRendererServer(t, {
    mockModules: { "react-i18next": "export const useTranslation = () => ({t: key => key});" },
  });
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
  await render(React.createElement(ControlCalibration, { scope: "dictationAgent", model }));
  const button = container.querySelector("button");
  const click = () => React.act(async () => button.click());
  const state = () => button.dataset.controlCalibration;
  return { api: dom.electronAPI, starts, settings, policy, click, state, container, render };
}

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
  api.llamaServerStatus = async () => ({ ...server, backend: "vulkan", gpuFailed: false });
  await click();
  assert.equal(state(), "done");
  assert.match(container.textContent, /Vulkan/);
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
