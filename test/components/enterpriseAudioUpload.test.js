const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

async function setup(t) {
  let root;
  t.after(async () => {
    await React.act(async () => root?.unmount());
    delete globalThis.__enterpriseUpload;
  });
  const fixture = {
    buttons: [],
    selection: ["/tmp/hour.wav"],
    size: 115 * 1024 * 1024,
  };
  globalThis.__enterpriseUpload = fixture;
  installBrowserGlobals(t, {
    initialStorage: { _providerSettingsMigrated: "1", uploadTranscriptionMigrated: "true" },
    window: {
      electronAPI: {
        selectAudioFile: async () => ({ filePaths: fixture.selection }),
        getFileSize: async () => fixture.size,
        getSpaces: async () => [],
        getFolders: async () => [],
        getDiarizationModelStatus: async () => ({ modelsDownloaded: false }),
        onUploadTranscriptionProgress: () => () => {},
        cancelUploadTranscription() {},
        cancelUrlDownload() {},
      },
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-enterprise-upload-ui-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/ui/useToast": "export const useToast = () => ({ toast: () => {} });",
      "react-i18next": `const t=(key, options)=>key+(options ? JSON.stringify(options) : ""); export const useTranslation=()=>({t}); export const initReactI18next={type:"3rdParty",init(){}};`,
      "/ui/button": `import React from 'react'; export function Button(props){globalThis.__enterpriseUpload.buttons.push(props); const {children,variant,size,...rest}=props; return React.createElement('button',rest,children);}`,
      "/ui/dialog":
        "export const Dialog=()=>null; export const DialogContent=()=>null; export const DialogHeader=()=>null; export const DialogTitle=()=>null; export const DialogFooter=()=>null;",
      "/services/fileTranscription": `
        export const getTranscriptionApiKey=(_provider, keys)=>keys.openaiApiKey;
        export const shouldUseByokDiarize=()=>false;
        export const resolveDiarizationSettings=async()=>({enabled:false,localModelsReady:false,numSpeakers:null});
        export function transcribeFileWithSpeakers(){ return new Promise(() => {}); }
      `,
      "/services/uploadNotes":
        "export const saveUploadNote=async()=>({success:true,note:{id:42}}); export const uploadTitleFallback=()=> 'Uploaded note';",
      "/utils/generateTitle": "export const generateNoteTitle=async()=>'';",
      "/utils/logger": "export default {warn(){},error(){},info(){},debug(){}};",
    },
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const queue = await vite.ssrLoadModule("/stores/batchQueueStore.ts");
  const { default: UploadAudioView } = await vite.ssrLoadModule(
    "/components/notes/UploadAudioView.tsx"
  );
  useSettingsStore.setState({
    useCleanupModel: false,
    autoGenerateNoteTitle: false,
    openaiApiKey: "personal-key",
  });
  root = createRoot(container);
  const render = async (mode) => {
    await React.act(async () => {
      queue.clearBatchQueue();
      useSettingsStore.setState({
        uploadTranscriptionMode: mode,
        uploadUseLocalWhisper: mode === "local",
        uploadCloudTranscriptionMode: "byok",
        uploadCloudTranscriptionProvider: "openai",
        uploadCloudTranscriptionModel: "personal-model",
      });
      root.render(React.createElement(UploadAudioView, { key: mode }));
    });
  };
  const browse = () => {
    const nodes = [container];
    while (nodes.length) {
      const node = nodes.pop();
      if (node.getAttribute?.("aria-label") === "notes.upload.dropOrBrowse")
        return node[Object.keys(node).find((name) => name.startsWith("__reactProps$"))].onClick();
      nodes.push(...node.childNodes);
    }
    assert.fail("Missing file picker");
  };
  return { container, render, browse };
}

test("a personal provider upload over its size limit says so", async (t) => {
  const f = await setup(t);
  await f.render("providers");
  await React.act(async () => f.browse());
  assert.match(f.container.textContent, /byokTooLarge/);
});
