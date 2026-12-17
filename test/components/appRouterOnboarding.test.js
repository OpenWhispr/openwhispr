const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

async function createRouterHarness(t, initialStorage = {}) {
  let root;
  const noteFilesRequests = [];
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    initialStorage,
    window: {
      location: { search: "?control-panel=true" },
      electronAPI: {
        noteFilesSetEnabled: (...args) => {
          noteFilesRequests.push(args);
          return Promise.resolve({ success: true });
        },
      },
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (key) => key });`,
      "/App.jsx": `export default function App() { return null; }`,
      "/components/MeetingNotificationOverlay.tsx": `export default function MeetingNotificationOverlay() { return null; }`,
      "/components/onboarding/PermissionGuideOverlay": `export function PermissionGuideOverlay() { return null; }`,
      "/components/onboarding/BackgroundModelDownloadTray.tsx": `export default function BackgroundModelDownloadTray() { return null; }`,
      "/hooks/useControlPanelWindowDrag": `export function useControlPanelWindowDrag() {}`,
      "/hooks/useTheme": `export function useTheme() {}`,
      "/stores/settingsStore": `
        export const useSettingsStore = {
          getState: () => ({
            noteFilesEnabled: localStorage.getItem("noteFilesEnabled") === "true",
            noteFilesPath: localStorage.getItem("noteFilesPath") ?? "",
          }),
        };
      `,
      "/components/ui/button": `export function Button({ children }) { return children; }`,
      "/utils/windowContext.ts": `export const isControlPanelWindow = () => true; export const isAgentWindow = () => false;`,
      "/components/ControlPanel.tsx": `export default function ControlPanel() { return "control-panel"; }`,
      "/components/agent/AgentWindow.tsx": `export default function AgentWindow() { return null; }`,
      "/components/OnboardingFlow.tsx": `export default function OnboardingFlow() { return "onboarding"; }`,
    },
  });
  const { default: AppRouter } = await vite.ssrLoadModule("/AppRouter.jsx");
  await Promise.all([
    vite.ssrLoadModule("/components/OnboardingFlow.tsx"),
    vite.ssrLoadModule("/components/ControlPanel.tsx"),
  ]);
  root = createRoot(container);
  const render = async () => {
    await React.act(async () => {
      root.render(React.createElement(AppRouter));
    });
  };
  return { render, noteFilesRequests };
}

test("the control panel requests note-file recovery once at startup", async (t) => {
  const { noteFilesRequests, render } = await createRouterHarness(t, {
    noteFilesEnabled: "true",
    noteFilesPath: "/tmp/note-exports",
  });
  await render();
  await render();
  assert.deepEqual(noteFilesRequests, [[true, "/tmp/note-exports", { startup: true }]]);
});
