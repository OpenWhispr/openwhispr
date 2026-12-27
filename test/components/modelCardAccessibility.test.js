const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

const en = require("../../src/locales/en/translation.json");
const fr = require("../../src/locales/fr/translation.json");
function translate(dict, key, params = {}) {
  return String(key.split(".").reduce((s, k) => s?.[k], dict) ?? key).replace(
    /\{\{(\w+)\}\}/g,
    (_, key) => params[key] ?? ""
  );
}

test("real model cards expose native named selections, button-scoped aria-disabled, and clickable accessories", async (t) => {
  const { dom, root, container, render } = await mountAuditDom(t);
  globalThis.__cardT = (key, params) => translate(en, key, params);
  t.after(() => delete globalThis.__cardT);
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({t: globalThis.__cardT});`,
    },
  });
  const { ModelCard } = await vite.ssrLoadModule("/components/ui/ModelCardList.tsx");
  const calls = [];
  dom.electronAPI = { openExternal: (url) => calls.push(["link", url]) };
  const card = (model, local = true, accessory) =>
    React.createElement(ModelCard, {
      key: model.value,
      model,
      isSelected: model.value === "active",
      onSelect: (id) => calls.push(["select", id]),
      accessory,
      ...(local
        ? {
            onDownload: (id) => calls.push(["download", id]),
            onDelete: (id) => calls.push(["delete", id]),
            onCancelDownload: (id) => calls.push(["cancel", id]),
          }
        : {}),
    });
  const models = [
    { value: "active", label: "Active", isDownloaded: true, specUrl: "https://example.test/spec" },
    { value: "installed", label: "Installed", isDownloaded: true },
    { value: "missing", label: "Missing" },
    { value: "pending", label: "Pending", isDownloading: true, isCancelling: true },
    { value: "blocked", label: "Blocked", isDownloaded: true, policyBlocked: true },
  ];
  const accessoryControl = React.createElement(
    "button",
    {
      type: "button",
      "aria-label": "Choose language",
      onClick: (event) => {
        event.stopPropagation();
        calls.push(["accessory"]);
      },
    },
    "English"
  );
  const draw = () =>
    render(
      React.createElement(
        React.Fragment,
        null,
        ...models.map((m) => card(m)),
        card({ value: "cloud", label: "Cloud" }, false, accessoryControl)
      )
    );
  await draw();
  const selection = (name) => container.querySelector(`button[aria-label="${name}"]`);
  assert.equal(container.querySelector("button button, button a"), null);
  for (const name of ["Active", "Installed", "Cloud"]) {
    assert.equal(selection(name).type, "button");
  }
  assert.equal(selection("Active").getAttribute("aria-pressed"), "true");
  assert.equal(selection("Installed").getAttribute("aria-pressed"), "false");
  assert.equal(selection("Missing").disabled, true);
  assert.equal(selection("Pending").disabled, true);

  // M8: aria-disabled sits on the interactive stretched button, not the outer <div>.
  const blockedButton = selection("Blocked");
  assert.equal(blockedButton.getAttribute("aria-disabled"), "true");
  assert.equal(blockedButton.parentElement.getAttribute("aria-disabled"), null);
  assert.equal(selection("Installed").getAttribute("aria-disabled"), null);

  // #3510: accessory sits inside a pointer-events-auto wrapper above the stretched card button.
  const accessoryButton = container.querySelector('button[aria-label="Choose language"]');
  assert.ok(accessoryButton.parentElement.className.includes("pointer-events-auto"));
  await React.act(async () => accessoryButton.click());
  assert.deepEqual(calls, [["accessory"]]);

  await React.act(async () => selection("Installed").click());
  assert.deepEqual(calls.slice(1), [["select", "installed"]]);
  const deleteButton = (name) => {
    const cardRoot = [...container.querySelectorAll("div.group")].find((c) =>
      c.querySelector(`button[aria-label="${name}"]`)
    );
    return [...cardRoot.querySelectorAll("button")].find((b) =>
      b.className.includes("group-focus-within:opacity-100")
    );
  };
  await React.act(async () => deleteButton("Installed").click());
  await React.act(async () =>
    [...container.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "Download")
      .click()
  );
  assert.deepEqual(calls.slice(2), [
    ["delete", "installed"],
    ["download", "missing"],
  ]);
  assert.equal(
    [...container.querySelectorAll("button")].find((b) => b.textContent === "...").disabled,
    true
  );
  assert.ok(container.querySelector("a[href]"));
  globalThis.__cardT = (key, params) => translate(fr, key, params);
  await draw();
  assert.ok(deleteButton("Installed"), "delete control survives a locale change");
  await React.act(async () => root.unmount());
});

test("real ASR picker cards keep downloaded-only selection, button aria-disabled, and disabled cancellation", async (t) => {
  const { dom, container, render } = await mountAuditDom(t);
  const calls = [];
  globalThis.__asrCalls = calls;
  t.after(() => delete globalThis.__asrCalls);
  dom.electronAPI = {
    getPlatform: () => "darwin",
    checkParakeetInstallation: async () => ({ supported: true }),
    listWhisperModels: async () => ({
      success: true,
      models: [
        { model: "tiny", downloaded: true },
        { model: "base", downloaded: true },
        { model: "small", downloaded: false },
        { model: "medium", downloaded: true, success: false },
      ],
    }),
  };
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({t: (key) => key});`,
      "/i18n": `export const normalizeUiLanguage = value => value || "en"; export default {language: "en", changeLanguage: async () => {}};`,
      "/stores/settingsStore": `export * from "/stores/settingsStore.ts";`,
      "/hooks/usePolicy": `export const usePolicySnapshot = () => ({status:"unmanaged"}); export const useAssemblyAiDictationCleanup = () => false; export const useGeminiSmartModeAllowed = () => true; export const useByokTranscriptionModelAllowed = () => () => true;`,
      "/hooks/useModelDownload": `export const LOCAL_MODELS_CHANGED_EVENT = "openwhispr-local-models-changed"; export const useModelDownload = () => ({ downloads: {}, downloadModel() {}, confirmDeleteModel: (_id, show) => show({}), deleteModel() {}, cancelDownload() {}, isDownloadingModel: id => id === "small", isCancellingModel: id => id === "small" });`,
      "/hooks/useDialogs": `export const useDialogs = () => ({confirmDialog: {}, showConfirmDialog: () => globalThis.__asrCalls.push("confirm"), hideConfirmDialog() {}});`,
      "/ui/dialog": `export const ConfirmDialog = () => null;`,
    },
  });
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  await render(
    React.createElement(Picker, {
      mode: "local",
      useLocalWhisper: true,
      selectedLocalModel: "tiny",
      selectedLocalProvider: "whisper",
      selectedCloudProvider: "openai",
      selectedCloudModel: "",
      onCloudProviderSelect() {},
      onCloudModelSelect() {},
      onModeChange() {},
      onLocalModelSelect: (id, provider) => calls.push([id, provider]),
    })
  );
  const selections = [...container.querySelectorAll("button[aria-pressed]")].filter((b) =>
    b.className.includes("absolute inset-0")
  );
  assert.equal(selections.length, 4);
  assert.equal(selections[0].getAttribute("aria-pressed"), "true");
  assert.equal(selections[1].disabled, false);
  assert.equal(selections[2].disabled, true);
  // M8: unavailable card puts aria-disabled on the stretched button, never the outer <div>.
  assert.equal(selections[3].getAttribute("aria-disabled"), "true");
  assert.equal(selections[3].parentElement.getAttribute("aria-disabled"), null);
  await React.act(async () => selections[1].click());
  assert.deepEqual(calls, [["base", "whisper"]]);
  await React.act(async () =>
    [...container.querySelectorAll("button")]
      .find((b) => b.className.includes("group-focus-within:opacity-100"))
      .click()
  );
  assert.equal(calls.at(-1), "confirm", "delete opens consent, not selection or native deletion");
  assert.equal(container.querySelector("button button, button a"), null);
  assert.equal(
    [...container.querySelectorAll("button")].find((b) => b.textContent === "...").disabled,
    true
  );
});
