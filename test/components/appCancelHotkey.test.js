const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { Window } = require("happy-dom");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Main sends the cancel key's message on Escape, and also when the control panel
// loads, which can happen while a dictation is being transcribed.
test("the cancel key stops a recording or a transform, never a dictation being transcribed", async (t) => {
  let root = null;
  let pressCancel = null;
  const calls = [];
  const happyWindow = new Window();
  const recording = {
    toggleListening() {},
    getAudioLevel: () => 0,
    cancelRecording: () => calls.push("recording"),
    cancelProcessing: () => calls.push("processing"),
    cancelTransform: () => calls.push("transform"),
  };
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    await happyWindow.happyDOM.close();
    delete globalThis.__appRecording;
  });
  installBrowserGlobals(t, {
    windowInstance: happyWindow,
    window: {
      electronAPI: {
        onCancelHotkeyPressed: (handler) => {
          pressCancel = handler;
          return () => {};
        },
      },
    },
    globals: {
      document: happyWindow.document,
      HTMLElement: happyWindow.HTMLElement,
      ResizeObserver: happyWindow.ResizeObserver,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      IS_REACT_ACT_ENVIRONMENT: true,
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-app-cancel-",
    mockModules: {
      "/hooks/useAudioRecording":
        "export const useAudioRecording = () => globalThis.__appRecording;",
      "/hooks/useOnboardingAssistantDemo":
        "export const useOnboardingAssistantDemo = () => () => {};",
      "/hooks/usePolicy": "export const useTranscriptionContextAllowed = () => true;",
      "/ui/useToast": `const toast = { toast() {}, dismiss() {}, toastCount: 0, dictationErrorActionCount: 0, dismissByPresentation() {} };
        export const useToast = () => toast;`,
      "/dictation/VoicePill": "export const VoicePill = () => null;",
      "/dictation/VoiceModePanelCore": "export const VoiceModePanelCore = () => null;",
      "/dictation/LiveTranscriptPanel": "export const LiveTranscriptPanel = () => null;",
    },
  });
  const { default: App } = await vite.ssrLoadModule("/App.jsx");
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.append(container);
  root = createRoot(container);
  const cancelWhile = async (state) => {
    globalThis.__appRecording = { ...recording, ...state };
    await React.act(async () => root.render(React.createElement(App)));
    calls.length = 0;
    await React.act(async () => pressCancel());
    return [...calls];
  };

  assert.deepEqual(await cancelWhile({ isRecording: true, isProcessing: false }), ["recording"]);
  assert.deepEqual(await cancelWhile({ isRecording: false, isProcessing: true }), ["transform"]);
});
