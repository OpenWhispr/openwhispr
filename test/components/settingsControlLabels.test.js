const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

const translations = require("../../src/locales/en/translation.json");
const translate = (key) => {
  const value = key.split(".").reduce((object, part) => object?.[part], translations);
  assert.equal(typeof value, "string", `existing translation: ${key}`);
  return value;
};

// These checks use native labels/ARIA attributes, not a browser accessibility tree.
test("shared controls keep explicit names, native labels, and non-duplicated placeholder aria-labels", async (t) => {
  const { root, container } = await mountAuditDom(t);
  globalThis.__controlLabels = { t: translate };
  t.after(() => delete globalThis.__controlLabels);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-control-labels-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({t: globalThis.__controlLabels.t});`,
    },
  });
  const { SettingsRow } = await vite.ssrLoadModule("/components/ui/SettingsSection.tsx");
  const { Toggle } = await vite.ssrLoadModule("/components/ui/toggle.tsx");
  const { SettingsLayoutProvider } = await vite.ssrLoadModule(
    "/components/ui/useSettingsLayout.ts"
  );
  const { default: LanguageSelector } = await vite.ssrLoadModule(
    "/components/ui/LanguageSelector.tsx"
  );
  let switched = 0;
  let submitted = 0;
  const render = (label, compact = false, language = "en") =>
    React.act(async () =>
      root.render(
        React.createElement(
          SettingsLayoutProvider,
          { value: { isCompact: compact } },
          React.createElement(
            "form",
            {
              onSubmit: (event) => {
                event.preventDefault();
                submitted++;
              },
              "data-compact": compact,
            },
            React.createElement(
              SettingsRow,
              { label, htmlFor: "choice" },
              React.createElement(
                "select",
                { id: "choice" },
                React.createElement("option", null, "One")
              ),
              React.createElement("button", { type: "button" }, "Save")
            ),
            React.createElement(Toggle, {
              checked: false,
              ariaLabel: label,
              onChange: () => switched++,
            }),
            React.createElement(Toggle, {
              checked: true,
              disabled: true,
              ariaLabel: "Disabled",
              onChange: () => switched++,
            }),
            React.createElement(LanguageSelector, {
              value: language,
              onChange() {},
              ariaLabel: label,
              options: [
                { value: "en", label: "English", flag: "" },
                { value: "fr", label: "Français", flag: "" },
              ],
            }),
            React.createElement(LanguageSelector, {
              value: "",
              onChange() {},
              ariaLabel: "Add language",
              placeholder: "Add language",
              options: [{ value: "es", label: "Español", flag: "" }],
            })
          )
        )
      )
    );
  await render("Language");
  const select = container.querySelector("select");
  assert.equal(select.labels[0].textContent, "Language");
  assert.equal(container.querySelector('button[type="button"]').textContent, "Save");
  const switches = container.querySelectorAll('[role="switch"]');
  assert.equal(switches[0].getAttribute("type"), "button");
  assert.equal(switches[0].getAttribute("aria-label"), "Language");
  await React.act(async () => {
    switches[0].click();
    switches[1].click();
  });
  assert.equal(switched, 1);
  assert.equal(submitted, 0, "switches do not submit their containing form");
  assert.equal(switches[1].getAttribute("aria-checked"), "true");
  const languageTriggers = container.querySelectorAll('[aria-haspopup="listbox"]');
  assert.equal(languageTriggers[0].getAttribute("aria-label"), "Language, English");
  assert.equal(
    languageTriggers[1].getAttribute("aria-label"),
    "Add language",
    "empty selection with matching placeholder must not duplicate aria-label"
  );
  await render("Langue", true, "fr");
  assert.equal(select.labels[0].textContent, "Langue");
  assert.ok(select.closest(".flex-col"), "compact rows retain the stacked layout");
  assert.equal(switches[0].getAttribute("aria-label"), "Langue");
  assert.equal(languageTriggers[0].getAttribute("aria-label"), "Langue, Français");
});

test("GPU StrictMode reads keep the saved purpose, mark chevron decorative, and roll back a failed save", async (t) => {
  const { dom, root, container } = await mountAuditDom(t);
  const toasts = [];
  globalThis.__controlLabels = { t: translate, toast: (value) => toasts.push(value) };
  t.after(() => delete globalThis.__controlLabels);
  const gpuReads = [];
  const saved = [];
  const pending = (queue) => new Promise((resolve, reject) => queue.push({ resolve, reject }));
  globalThis.window.electronAPI = {
    listGpus: async () => [
      { index: 0, uuid: "GPU-one", name: "One", vramMb: 8192 },
      { index: 1, uuid: "GPU-two", name: "Two", vramMb: 8192 },
    ],
    getGpuDeviceIndex: () => pending(gpuReads),
    setGpuDeviceIndex: async (purpose, uuid) => {
      saved.push([purpose, uuid]);
      if (uuid === "GPU-one") throw new Error("IPC save failed");
      return { success: uuid === "GPU-two" };
    },
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-device-readers-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({t: globalThis.__controlLabels.t});`,
      "/ui/useToast": `export const useToast = () => ({toast: globalThis.__controlLabels.toast});`,
    },
  });
  const { default: Gpu } = await vite.ssrLoadModule("/components/settings/GpuDeviceSelector.tsx");
  const renderGpu = (purpose) =>
    React.act(async () =>
      root.render(
        React.createElement(React.StrictMode, null, React.createElement(Gpu, { purpose }))
      )
    );
  await renderGpu("transcription");
  assert.equal(gpuReads.length, 2);
  await renderGpu("intelligence");
  await React.act(async () => gpuReads[2].resolve("GPU-two"));
  await React.act(async () => {
    gpuReads[0].resolve("GPU-one");
    gpuReads[1].resolve("GPU-one");
  });
  const select = container.querySelector("select");
  assert.equal(select.getAttribute("aria-label"), "Intelligence GPU");
  assert.equal(select.value, "GPU-two");
  assert.equal(container.querySelector("svg").getAttribute("aria-hidden"), "true");
  await React.act(async () => {
    select.value = "GPU-one";
    select.dispatchEvent(new dom.Event("change", { bubbles: true }));
  });
  assert.deepEqual(saved, [["intelligence", "GPU-one"]]);
  assert.equal(select.value, "GPU-two", "a rejected save puts the saved GPU back");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].variant, "destructive");
});

test("small Settings controls use current commands, platform and keyboard selection", async (t) => {
  const { dom, container, render } = await mountAuditDom(t);
  const copied = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => copied.push(text) } },
  });
  let platform = "linux";
  dom.electronAPI = { getPlatform: () => platform };
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-small-actions-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = key => key; export const useTranslation = () => ({t});`,
    },
  });
  const { CopyableCommand } = await vite.ssrLoadModule("/components/ui/CopyableCommand.tsx");
  const { default: Warning } = await vite.ssrLoadModule("/components/ui/MicPermissionWarning.tsx");
  const { default: Language } = await vite.ssrLoadModule("/components/ui/LanguageSelector.tsx");
  const feedbackTimers = [];
  const originalTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== 2000) return originalTimeout(callback, delay, ...args);
    feedbackTimers.push(callback);
    return 1;
  });
  const callbacks = [];
  await render(
    React.createElement(CopyableCommand, {
      command: "first",
      onCopied: () => callbacks.push("first"),
    })
  );
  assert.equal(container.querySelector("button").getAttribute("aria-label"), "common.copy");
  await React.act(async () => container.querySelector("button").click());
  assert.equal(container.querySelector("button").getAttribute("aria-label"), "common.copied");
  await React.act(async () => feedbackTimers.splice(0).forEach((callback) => callback()));
  await render(
    React.createElement(CopyableCommand, {
      command: "second",
      copyLabel: "Copy MCP URL",
      onCopied: () => callbacks.push("second"),
    })
  );
  assert.equal(container.querySelector("button").getAttribute("aria-label"), "Copy MCP URL");
  await React.act(async () => container.querySelector("button").click());
  assert.deepEqual(copied, ["first", "second"]);
  assert.deepEqual(callbacks, ["first", "second"]);
  assert.equal(container.querySelector("button").getAttribute("aria-label"), "common.copied");
  await React.act(async () => feedbackTimers.splice(0).forEach((callback) => callback()));
  assert.equal(container.querySelector("button").getAttribute("aria-label"), "Copy MCP URL");
  let sound = 0;
  let privacy = 0;
  for (platform of ["linux", "darwin", "win32"]) {
    await render(
      React.createElement(Warning, {
        error: null,
        onOpenSoundSettings: () => sound++,
        onOpenPrivacySettings: () => privacy++,
      })
    );
    const buttons = container.querySelectorAll("button");
    assert.equal(buttons.length, platform === "linux" ? 1 : 2);
    await React.act(async () => {
      for (const button of buttons) button.click();
    });
  }
  assert.deepEqual([sound, privacy], [3, 2]);
  const selected = [];
  await render(
    React.createElement(Language, {
      value: "en",
      onChange: (value) => selected.push(value),
      options: [
        { value: "en", label: "English", flag: "" },
        { value: "fr", label: "French", flag: "" },
      ],
    })
  );
  const trigger = container.querySelector('button[aria-haspopup="listbox"]');
  const key = (value) =>
    React.act(async () =>
      trigger.dispatchEvent(new dom.KeyboardEvent("keydown", { key: value, bubbles: true }))
    );
  await key("Enter");
  await key("ArrowDown");
  await key("Escape");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  await key("Enter");
  await key("Enter");
  assert.deepEqual(selected, ["en"], "Escape resets the highlighted index before reopening");
});
