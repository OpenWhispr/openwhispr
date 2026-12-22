const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("DictationAgentSettings prompts to set a shortcut only when enabled and unbound", async (t) => {
  const { Window } = await import("happy-dom");
  const dom = new Window();
  const originalDocument = globalThis.document;
  const originalAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    globalThis.document = originalDocument;
    globalThis.IS_REACT_ACT_ENVIRONMENT = originalAct;
    delete globalThis.__agentSettingsStore;
    delete globalThis.__agentAllowedByPolicy;
    await dom.happyDOM.close();
  });

  installBrowserGlobals(t);
  globalThis.window = dom;
  globalThis.document = dom.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-agent-shortcut-notice-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (key) => key });`,
      "/components/icons": `export const Monitor = () => null;`,
      "/stores/settingsStore": `
        import { create } from "zustand";
        const store = create((set) => ({
          useDictationAgent: true,
          setUseDictationAgent: (value) => set({ useDictationAgent: value }),
          voiceAgentKey: "",
          voiceAgentScreenContext: false,
          setVoiceAgentScreenContext: (value) => set({ voiceAgentScreenContext: value }),
          useDictationAgentVisionModel: false,
          setUseDictationAgentVisionModel: (value) => set({ useDictationAgentVisionModel: value }),
          enterpriseSetupMode: "manual",
        }));
        globalThis.__agentSettingsStore = store;
        export const useSettingsStore = (selector) => store(selector);
      `,
      "/stores/policyStore": `export const usePolicyStore = (selector) => selector({ agentAllowed: globalThis.__agentAllowedByPolicy ?? true });`,
      "/stores/policyRules": `
        export const isAgentAllowed = (state) => state.agentAllowed;
        export const isModeAllowedByPolicy = () => true;
        export const isScreenContextAllowed = () => true;
      `,
      "/stores/enterpriseIdentityStore": `export const useManagedScopeResolution = () => ({ kind: "manual" });`,
      "/hooks/useScreenRecordingPermission": `
        export const useScreenRecordingPermission = () => ({
          isMacOS: false,
          granted: true,
          supported: true,
          needsRelaunch: false,
          request: async () => {},
        });
      `,
      "./InferenceConfigEditor": `export default function InferenceConfigEditor() { return null; }`,
      "../ui/PermissionCard": `export default function PermissionCard() { return null; }`,
      "../ui/PromptStudio": `export default function PromptStudio() { return null; }`,
    },
  });

  const { default: DictationAgentSettings } = await vite.ssrLoadModule(
    "/components/settings/DictationAgentSettings.tsx"
  );

  let opened = 0;
  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(DictationAgentSettings, { onOpenHotkeys: () => opened++ }));
  });

  const actionButton = () =>
    Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "dictationAgent.shortcutMissingAction"
    );

  assert.ok(actionButton(), "shows Set shortcut button when voiceAgentKey is empty");
  await React.act(async () => {
    actionButton().click();
  });
  assert.equal(opened, 1, "clicking Set shortcut opens the Shortcuts section");

  await React.act(async () => {
    globalThis.__agentSettingsStore.setState({ voiceAgentKey: "   ", useDictationAgent: true });
  });
  assert.ok(actionButton(), "still shows notice when voiceAgentKey is whitespace only");

  await React.act(async () => {
    globalThis.__agentSettingsStore.setState({ voiceAgentKey: "Control+Shift+Space" });
  });
  assert.equal(actionButton(), undefined, "hides notice once a shortcut is bound");

  await React.act(async () => {
    globalThis.__agentSettingsStore.setState({ voiceAgentKey: "", useDictationAgent: false });
  });
  assert.equal(actionButton(), undefined, "hides notice when voice assistant is turned off");

  globalThis.__agentAllowedByPolicy = false;
  await React.act(async () => {
    globalThis.__agentSettingsStore.setState({ voiceAgentKey: "", useDictationAgent: true });
    root.render(React.createElement(DictationAgentSettings, { onOpenHotkeys: () => opened++ }));
  });
  assert.equal(actionButton(), undefined, "hides notice when org policy disables the assistant");
});
