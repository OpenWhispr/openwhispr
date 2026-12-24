const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

const small = { id: "qwen3.5-4b-q4_k_m", name: "Small", sizeBytes: 3013027808 };
const large = { id: "ministral-3-8b-instruct-2512-q4_k_m", name: "Large", sizeBytes: 5198911904 };

test("control memory suggestions account for the installed sizes of catalog models", async () => {
  const { computerControlModels } = await import("../../src/models/computerControlModels.ts");
  const catalog = require("../../src/models/modelRegistryData.json").localProviders.flatMap(
    (p) => p.models
  );
  for (const [id, bytes] of [
    [small.id, small.sizeBytes],
    [large.id, large.sizeBytes],
    ["qwen3.5-9b-q4_k_m", 6169341984],
    ["gpt-oss-20b-mxfp4", 12109566624],
  ]) {
    const model = catalog.find((m) => m.id === id);
    assert.equal(model.sizeBytes, bytes, id);
    const minimum = 16 + Math.ceil((2 * (bytes - small.sizeBytes)) / 1024 ** 3);
    const choices = (memoryGb) => computerControlModels([model], { platform: "win32", memoryGb });
    assert.deepEqual(choices(minimum - 1), []);
    assert.equal(choices(minimum)[0].model.id, id);
  }
});

test("control trials inform the order only among eligible models that fit", async () => {
  const { computerControlModels } = await import("../../src/models/computerControlModels.ts");
  const catalog = require("../../src/models/modelRegistryData.json").localProviders.flatMap(
    (p) => p.models
  );
  const qwen = "qwen3.5-9b-q4_k_m";
  const gpt = "gpt-oss-20b-mxfp4";
  const choices = (memoryGb, models = catalog) =>
    computerControlModels(models, { platform: "win32", memoryGb }).map(({ model }) => model.id);
  assert.deepEqual(choices(16), [small.id]);
  assert.equal(choices(24)[0], qwen);
  assert.ok(!choices(32).includes(gpt));
  assert.deepEqual(choices(48), [qwen, gpt]);
  const restricted = catalog.map((m) => (m.id === qwen ? { ...m, supportsTools: false } : m));
  assert.equal(choices(48, restricted)[0], gpt);
  assert.ok(!choices(48, restricted).includes(qwen));
});

test("local desktop suggestions respect memory, drafts and explicit model capabilities", async () => {
  const { computerControlModels } = await import("../../src/models/computerControlModels.ts");
  const models = [
    small,
    large,
    { ...large, id: "denied-30b", supportsTools: false },
    { ...large, id: "legacy-10b", legacy: true },
    { ...small, id: "tiny-2b" },
  ];
  for (const platform of ["darwin", "linux", "win32"]) {
    const choices = (memoryGb) =>
      computerControlModels(models, { memoryGb, platform }).map(({ model }) => model.id);
    assert.deepEqual(choices(8), []);
    assert.deepEqual(choices(16), [small.id]);
    assert.deepEqual(choices(24), [large.id, small.id]);
    assert.deepEqual(choices(0), [large.id, small.id]);
  }
  const profile = { platform: "darwin", memoryGb: 16 };
  assert.deepEqual(computerControlModels([{ ...small, draftSizeBytes: 1024 ** 3 }], profile), []);
  assert.equal(computerControlModels([{ ...small, supportsTools: false }], profile), null);
  assert.equal(
    computerControlModels([{ ...small, id: "explicit-2b", supportsTools: true }], profile)[0].tier,
    "experimental"
  );
});

test("browsing a computer control choice opens its provider without changing the active model", async (t) => {
  const { dom, container, render } = await mountAuditDom(t);
  const selections = [];
  const starts = [];
  const profile = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ message: { content: "2" } }] })
  );
  dom.electronAPI = {
    getPlatform: () => "win32",
    getComputerProfile: () => profile.promise,
    modelGetAll: async () =>
      [small.id, "qwen3.5-2b-q4_k_m"].map((id) => ({ id, isDownloaded: true })),
    modelGetActiveDownloads: async () => [],
    onModelDownloadProgress: () => () => {},
    llamaServerStatus: async () => ({
      running: true,
      modelName: "Qwen_Qwen3.5-4B-Q4_K_M",
      backend: "cpu",
    }),
    llamaServerStart: async (model) => {
      starts.push(model);
      return { success: true, port: 8221 };
    },
  };
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next":
        'export const useTranslation = () => ({t: (key, values) => key + (values?.rating || "")});',
      "/ui/dialog": "export const ConfirmDialog = () => null;",
      "/ui/useToast": "export const useToast = () => ({toast(){}});",
      "/i18n": 'export const normalizeUiLanguage = v => v || "en"; export default {language:"en"};',
    },
  });
  const release = await vite.ssrLoadModule("/config/desktopControlRelease.js");
  release.setDesktopControlReleaseOverrideForTests(true);
  t.after(() => release.setDesktopControlReleaseOverrideForTests(null));
  const { default: Picker } = await vite.ssrLoadModule("/components/LocalModelPicker.tsx");
  const { usePolicyStore: policy } = await vite.ssrLoadModule("/stores/policyStore.ts");
  policy.setState({ status: "unmanaged", policy: null });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: small.id,
  });
  const providers = [
    {
      id: "qwen",
      name: "Qwen",
      models: [small, { ...small, id: "qwen3.5-2b-q4_k_m", name: "Tiny", recommended: true }],
    },
    { id: "mistral", name: "Mistral", models: [large] },
  ];
  function Settings({ scope, model = small.id }) {
    const [selectedProvider, onProviderSelect] = React.useState("qwen");
    return React.createElement(Picker, {
      modelType: "llm",
      providers,
      selectedProvider,
      onProviderSelect,
      selectedModel: model,
      selectionScope: scope,
      onModelSelect: (id) => selections.push(id),
    });
  }
  await render(React.createElement(Settings, { scope: "dictationAgent" }));
  assert.equal(container.querySelectorAll("[data-control-suggestion]").length, 0);
  assert.doesNotMatch(container.textContent, /computerControl.unknown/);
  assert.match(container.textContent, /common.loading/);
  await React.act(async () => profile.resolve({ platform: "win32", arch: "x64", memoryGb: 24 }));
  const choice = (name) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent.startsWith(name));
  assert.match(container.textContent, /computerControl.windowsWarning/);
  assert.doesNotMatch(container.textContent, /computerControl.slow/);
  const calibrate = () => container.querySelector("[data-control-calibration]");
  assert.equal(calibrate().dataset.controlCalibration, "idle");
  assert.match(container.textContent, /computerControl.unsupported/);
  assert.doesNotMatch(container.textContent, /common.recommended/);
  assert.equal(choice("Tiny"), undefined);
  assert.equal(choice("Small").dataset.controlSuggestion, small.id);
  for (const name of ["Large", "Small"]) {
    const card = choice(name);
    assert.match(card.textContent, /computerControl.budget.*computerControl.speedUnknown/);
    const hint = dom.document.getElementById(card.getAttribute("aria-describedby"));
    assert.match(hint.textContent, /computerControl.speedHint/);
  }
  assert.deepEqual(starts, []);
  await React.act(async () => calibrate().click());
  const measured = choice("Small").textContent;
  assert.match(measured, /computerControl.speedMeasured.*rating\.(fast|moderate|slow)/);
  assert.equal(choice("Small").hasAttribute("aria-describedby"), false);
  assert.match(choice("Large").textContent, /computerControl.speedUnknown/);
  await React.act(async () => choice("Large").click());
  await new Promise((resolve) => dom.requestAnimationFrame(resolve));
  const row = container.querySelector(`[data-model-id="${large.id}"]`);
  assert.match(row.textContent, /computerControl.capable/);
  assert.equal(row.contains(dom.document.activeElement), true);
  assert.equal(choice("Small").textContent, measured);
  assert.match(choice("Large").textContent, /computerControl.speedUnknown/);
  assert.deepEqual(selections, []);

  const managed = (enabled) =>
    policy.setState({
      status: "managed",
      appVersion: "1.12.7",
      policy: {
        features: { agentEnabled: true, desktopControlEnabled: enabled },
        llm: { allowedModes: ["local"], allowedLocalModels: [small.id] },
        minAppVersion: null,
      },
    });
  await React.act(async () => managed(true));
  assert.equal(choice("Large"), undefined);
  assert.ok(choice("Small"));
  assert.doesNotMatch(container.textContent, /computerControl.speedHint/);
  await React.act(async () => managed(false));
  assert.doesNotMatch(container.textContent, /computerControl|controlCalibration/);
  await React.act(async () => policy.setState({ status: "unmanaged", policy: null }));
  await render(React.createElement(Settings, { scope: "chatIntelligence" }));
  assert.ok(choice("Large"));
  assert.match(choice("Small").textContent, /computerControl.speedUnknown/);
  assert.doesNotMatch(container.textContent, /computerControl.speedMeasured/);
  assert.equal(calibrate().dataset.controlCalibration, "idle");
  await render(
    React.createElement(Settings, { scope: "chatIntelligence", model: "qwen3.5-2b-q4_k_m" })
  );
  assert.equal(calibrate(), null);
  assert.match(container.textContent, /computerControl.speedHint/);
  await render(React.createElement(Settings, { scope: "dictationCleanup" }));
  assert.doesNotMatch(container.textContent, /computerControl|controlCalibration/);
  assert.deepEqual(selections, []);
  assert.deepEqual(starts, [small.id]);
});

for (const platform of ["win32", "linux", "darwin"]) {
  test(`screen permission warns only for local Windows control before opt-in on ${platform}`, async (t) => {
    const { dom, container, render } = await mountAuditDom(t);
    dom.electronAPI.getPlatform = () => platform;
    const vite = await createRendererServer(t, {
      mockModules: {
        "/hooks/useScreenRecordingPermission":
          "export const useScreenRecordingPermission = () => ({ supported: true });",
        "./InferenceConfigEditor": "export default () => null;",
        "../ui/PromptStudio": "export default () => null;",
      },
    });
    const release = await vite.ssrLoadModule("/config/desktopControlRelease.js");
    release.setDesktopControlReleaseOverrideForTests(true);
    t.after(() => release.setDesktopControlReleaseOverrideForTests(null));
    const { default: AgentSettings } = await vite.ssrLoadModule(
      "/components/settings/DictationAgentSettings.tsx"
    );
    const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
    const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
    usePolicyStore.setState({ status: "unmanaged", policy: null });
    useSettingsStore.setState({
      useDictationAgent: true,
      voiceAgentScreenContext: false,
      dictationAgentMode: "local",
      dictationAgentProvider: "qwen",
      dictationAgentModel: small.id,
    });
    await render(React.createElement(AgentSettings));
    const warning = () => container.querySelector("[data-windows-control-warning]");
    assert.equal(!!warning(), platform === "win32");
    assert.equal(useSettingsStore.getState().voiceAgentScreenContext, false);
    await React.act(async () => useSettingsStore.setState({ voiceAgentScreenContext: true }));
    assert.equal(warning(), null);
    await React.act(async () =>
      useSettingsStore.setState({
        voiceAgentScreenContext: false,
        dictationAgentMode: "openwhispr",
      })
    );
    assert.equal(warning(), null);
  });
}
