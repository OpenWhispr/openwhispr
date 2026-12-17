const { createRequire } = require("node:module");
const requireRepo = createRequire(require("node:path").resolve(__dirname, "../../package.json"));
const test = require("node:test");
const assert = require("node:assert/strict");
const React = requireRepo("react");
const { createRoot } = requireRepo("react-dom/client");
const { createRendererServer, installBrowserGlobals, installHookDom, installMicCaptureGlobals } =
  requireRepo("./test/lib/rendererTestHarness");

async function mountMeetingRecording(t, startResult) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__startToasts;
  });
  const noop = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        checkSystemAudioAccess: async () => ({
          granted: true,
          status: "granted",
          mode: "native",
          strategy: "native",
        }),
        checkModelStatus: async () => ({ success: true, downloaded: true }),
        meetingTranscriptionStart: async () => startResult,
        onMeetingSystemAudioInterrupted: noop,
        onMeetingSystemAudioResumed: noop,
        onMeetingAutoEndRequested: noop,
      },
    },
  });
  installMicCaptureGlobals(t);
  const container = installHookDom(t);
  globalThis.__startToasts = [];
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-start-failure-toast-",
    mockModules: {
      "/ui/useToast": `export const useToast = () => ({ toast: (props) => { globalThis.__startToasts.push(props); return "1"; }, dismiss: () => {} });`,
    },
  });
  const { default: Mount } = await vite.ssrLoadModule("/components/MeetingRecordingMount.tsx");
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Mount)));
  return { i18n, store };
}

async function startWithResult(t, startResult) {
  const { i18n, store } = await mountMeetingRecording(t, startResult);
  await React.act(async () =>
    store.startRecording({ noteId: null, noteTitle: null, folderId: null, autoEndEligible: false })
  );
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(globalThis.__startToasts.length, 1);
  return { toast: globalThis.__startToasts[0], i18n };
}

test("a start failure keeps its message", async (t) => {
  const { toast } = await startWithResult(t, {
    success: false,
    error: "Token request failed: 500",
    status: 500,
  });

  assert.equal(toast.description, "Token request failed: 500");
  assert.equal(toast.actions, undefined);
});

test("exhausted connection retries while the note isn't open toast the translated notice", async (t) => {
  const { toast, i18n } = await startWithResult(t, {
    success: false,
    code: "MEETING_CONNECTION_RETRIES_EXHAUSTED",
    error: "OpenAI Realtime connection timeout",
  });

  assert.ok(i18n.exists("notes.editor.connectionStartFailed"));
  assert.equal(toast.description, i18n.t("notes.editor.connectionStartFailed"));
  assert.equal(toast.actions, undefined);
});
