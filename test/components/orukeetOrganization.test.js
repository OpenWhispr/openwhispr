const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const noop = () => {};
async function renderer(t, windowProps = {}) {
  installBrowserGlobals(t, {
    window: {
      location: { search: "" },
      electronAPI: { getPlatform: () => "darwin" },
      ...windowProps,
    },
  });
  return createRendererServer(t, {
    cachePrefix: "openwhispr-oruk-organization-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": `export function useTranslation() { return {t(key) {return key;}}; }`,
    },
  });
}

async function render(vite, element) {
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  return renderToStaticMarkup(React.createElement(ToastProvider, null, element));
}

test("all three model pickers restore the Oruk tab from the persisted Orukeet choice", async (t) => {
  const vite = await renderer(t);
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  for (const transcriptionContext of ["dictation", "upload", "meeting"]) {
    const markup = await render(
      vite,
      React.createElement(Picker, {
        transcriptionContext,
        selectedLocalProvider: "nvidia",
        selectedLocalModel: "orukeet-v0.1.0",
        useLocalWhisper: true,
        onLocalModelSelect: noop,
        onModeChange: noop,
      })
    );
    assert.match(markup, />Orukeet</, transcriptionContext);
    assert.doesNotMatch(markup, />Parakeet TDT/, transcriptionContext);
  }
});

function findElement(tree, predicate) {
  if (Array.isArray(tree)) return tree.map((node) => findElement(node, predicate)).find(Boolean);
  if (!React.isValidElement(tree)) return undefined;
  return predicate(tree) ? tree : findElement(tree.props.children, predicate);
}

test("deleting Orukeet warns about notes and refreshes both open speech pickers", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const orukeet = "orukeet-v0.1.0";
  const nemotron = "nemotron-speech-streaming-en-0.6b";
  const events = new EventTarget();
  const installed = new Set([orukeet, nemotron]);
  let reads = 0;
  let activeModel = null;
  const toasts = [];
  let finishDelete;
  const vite = await renderer(t, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    electronAPI: {
      onWhisperDownloadProgress: () => noop,
      onParakeetDownloadProgress: () => noop,
      listWhisperModels: async () => ({
        success: true,
        models: [{ model: "tiny", downloaded: true }],
      }),
      listParakeetModels: async () => {
        reads += 1;
        return {
          success: true,
          models: [orukeet, nemotron].map((model) => ({ model, downloaded: installed.has(model) })),
        };
      },
      isMeetingSpeechModelInUse: async (family, model) =>
        family === "parakeet" && model === activeModel,
      deleteParakeetModel: (id) =>
        new Promise((resolve) => {
          finishDelete = () => {
            installed.delete(id);
            resolve({ success: true });
          };
        }),
    },
  });
  const container = installHookDom(t);
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { MeetingTranscriptionPanel } = await vite.ssrLoadModule(
    "/components/settings/MeetingSettings.tsx"
  );
  const { ToastContext } = await vite.ssrLoadModule("/components/ui/useToast.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const settings = useSettingsStore.getState;
  settings().setMeetingTranscriptionMode("local");
  settings().setMeetingLocalTranscriptionProvider("nvidia");
  settings().setMeetingParakeetModel(orukeet);
  settings().setParakeetModel(nemotron);
  const trees = {};
  function Dictation() {
    const model = useSettingsStore((state) => state.parakeetModel);
    trees.dictation = Picker({
      transcriptionContext: "dictation",
      selectedLocalProvider: "nvidia",
      selectedLocalModel: model,
      useLocalWhisper: true,
      onLocalModelSelect: noop,
      onModeChange: noop,
    });
    return null;
  }
  function Meeting() {
    const panel = MeetingTranscriptionPanel();
    const picker = findElement(panel, (node) => node.type === Picker);
    trees.meeting = Picker(picker.props);
    return null;
  }
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(
        ToastContext.Provider,
        {
          value: { toast: (message) => toasts.push(message) },
        },
        React.createElement(Dictation),
        React.createElement(Meeting)
      )
    )
  );
  const card = (context, id) => findElement(trees[context], (node) => node.props.modelId === id);
  const dialog = () =>
    findElement(trees.dictation, (node) => typeof node.props.onConfirm === "function");
  const browseOruk = (context) =>
    findElement(trees[context], (node) =>
      node.props.providers?.some((provider) => provider.id === "oruk")
    ).props.onSelect("oruk");
  assert.equal(card("meeting", orukeet).props.isSelected, true);
  // A recording can still use a model after Settings switches to a different one.
  activeModel = nemotron;
  await React.act(async () => card("dictation", nemotron).props.onDelete());
  assert.equal(dialog().props.open, false);
  assert.match(toasts.at(-1).description, /stop.*recording/i);
  assert.equal(finishDelete, undefined);
  activeModel = null;
  await React.act(async () => card("dictation", nemotron).props.onDelete());
  assert.match(dialog().props.description, /re-download/);
  await React.act(async () => dialog().props.onOpenChange(false));
  await React.act(async () => browseOruk("dictation"));
  await React.act(async () => card("dictation", orukeet).props.onDelete());
  assert.match(dialog().props.description, /Note Recording.*Orukeet|Orukeet.*Note Recording/i);
  await React.act(async () => dialog().props.onOpenChange(false));
  assert.equal(finishDelete, undefined);
  assert.equal(settings().meetingParakeetModel, orukeet);

  // Choosing another model while the IPC is in flight takes precedence.
  await React.act(async () => card("dictation", orukeet).props.onDelete());
  let deletion;
  await React.act(async () => {
    deletion = dialog().props.onConfirm();
    settings().setMeetingParakeetModel(nemotron);
  });
  const readsBefore = reads;
  await React.act(async () => {
    finishDelete();
    await deletion;
  });
  assert.equal(settings().meetingParakeetModel, nemotron);
  assert.equal(settings().meetingRemovedLocalModel, "");
  assert.equal(reads - readsBefore, 2, "one inventory read per mounted picker");
  await React.act(async () => browseOruk("meeting"));
  for (const context of ["dictation", "meeting"])
    assert.equal(card(context, orukeet).props.isDownloaded, false);

  // Delete the Note Recording selection without switching away this time.
  await React.act(async () => {
    installed.add(orukeet);
    settings().setMeetingParakeetModel(orukeet);
    events.dispatchEvent(new Event("openwhispr-local-models-changed"));
  });
  await React.act(async () => card("dictation", orukeet).props.onDelete());
  await React.act(async () => {
    deletion = dialog().props.onConfirm();
    finishDelete();
    await deletion;
  });
  assert.equal(settings().meetingRemovedLocalModel, orukeet);
  assert.equal(localStorage.getItem("meetingRemovedLocalModel"), orukeet);
  assert.equal(settings().meetingParakeetModel, "");
  assert.equal(settings().parakeetModel, nemotron);
  await React.act(async () => browseOruk("meeting"));
  for (const context of ["dictation", "meeting"])
    assert.equal(card(context, orukeet).props.isDownloaded, false);

  // The compatibility fallback can switch the provider to one with a remembered model.
  await React.act(async () => {
    settings().setMeetingWhisperModel("tiny");
    settings().setMeetingLocalTranscriptionProvider("whisper");
  });
  assert.equal(card("meeting", "tiny").props.isSelected, false);
  await React.act(async () => card("meeting", "tiny").props.onSelect());
  assert.equal(settings().meetingRemovedLocalModel, "");
  assert.equal(card("meeting", "tiny").props.isSelected, true);
});

test("a saved stock Parakeet choice opens NVIDIA while retaining Oruk as a selectable organization", async (t) => {
  const vite = await renderer(t);
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const markup = await render(
    vite,
    React.createElement(Picker, {
      selectedLocalProvider: "nvidia",
      selectedLocalModel: "parakeet-tdt-0.6b-v3",
      useLocalWhisper: true,
      onLocalModelSelect: noop,
      onModeChange: noop,
    })
  );
  assert.match(markup, />Oruk</);
  assert.match(markup, />Parakeet TDT/);
  assert.doesNotMatch(markup, />Orukeet</);
});

test("adding Orukeet preserves fresh-install transcription modes and existing backend defaults", async (t) => {
  const vite = await renderer(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const state = useSettingsStore.getState();
  for (const prefix of ["", "meeting", "upload"]) {
    const key = (name) => (prefix ? prefix + name[0].toUpperCase() + name.slice(1) : name);
    assert.equal(state[key("useLocalWhisper")], false);
    assert.equal(state[key("localTranscriptionProvider")], "whisper");
    assert.equal(state[key("parakeetModel")], "");
  }
});

test("Oruk's model-picker tab follows the same unsupported-macOS fallback as Parakeet", async (t) => {
  const vite = await renderer(t);
  const container = installHookDom(t);
  globalThis.window.electronAPI.checkParakeetInstallation = async () => ({
    supported: false,
    minimumMacOSVersion: "15.5",
  });
  globalThis.window.electronAPI.listParakeetModels = async () => ({ success: true, models: [] });
  globalThis.window.electronAPI.listWhisperModels = async () => ({ success: true, models: [] });
  globalThis.window.electronAPI.onWhisperDownloadProgress = () => noop;
  globalThis.window.electronAPI.onParakeetDownloadProgress = () => noop;
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { ToastContext } = await vite.ssrLoadModule("/components/ui/useToast.ts");
  const selectedProviders = [];
  let tree;
  function Harness() {
    tree = Picker({
      selectedLocalProvider: "nvidia",
      selectedLocalModel: "orukeet-v0.1.0",
      useLocalWhisper: true,
      onLocalModelSelect: noop,
      onLocalProviderSelect: (provider) => selectedProviders.push(provider),
      onModeChange: noop,
    });
    return null;
  }
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(
        React.createElement(
          ToastContext.Provider,
          { value: { toast: noop } },
          React.createElement(Harness)
        )
      );
    });
    function find(node) {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!node || typeof node !== "object") return null;
      if (node.props?.providers?.some((provider) => provider.id === "oruk")) return node;
      return find(node.props?.children);
    }
    const tabs = find(tree);
    assert.ok(tabs);
    for (const organization of ["openwhispr", "oruk", "nvidia", "cohere"]) {
      assert.equal(
        tabs.props.providers.find((provider) => provider.id === organization).disabled,
        true
      );
    }
    assert.equal(tabs.props.selectedId, "whisper");
    assert.ok(selectedProviders.includes("whisper"));
  } finally {
    await React.act(async () => root.unmount());
  }
});
