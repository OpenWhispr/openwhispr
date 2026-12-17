const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { deferred } = require("../helpers/harness/deferred");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

test("chat mic takes carry dictation purpose through local and BYOK file dispatch", async (t) => {
  let root;
  const originalRecorder = globalThis.MediaRecorder;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    if (originalRecorder === undefined) delete globalThis.MediaRecorder;
    else globalThis.MediaRecorder = originalRecorder;
    delete globalThis.__voiceDraftPurposeSettings;
  });
  const calls = [];
  const result = (lane, options) => {
    calls.push({ lane, options });
    return Promise.resolve({ success: true, text: "Dictated text" });
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        saveTempAudio: async () => ({ path: "/tmp/voice.webm" }),
        deleteTempAudio: async () => {},
        transcribeAudioFile: (_path, options) => result("local", options),
        transcribeAudioFileByok: (options) => result("byok", options),
      },
    },
  });
  const container = installHookDom(t);
  installMicCaptureGlobals(t);
  globalThis.MediaRecorder = class {
    start() {}
    stop() {
      this.ondataavailable({ data: new Blob(["voice"], { type: "audio/webm" }) });
      this.onstop();
    }
  };
  const settings = {
    useLocalWhisper: true,
    whisperModel: "base",
    localTranscriptionProvider: "whisper",
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "openai",
    cloudTranscriptionBaseUrl: "",
    cloudTranscriptionModel: "whisper-1",
    preferredLanguage: "en",
    transcriptionMode: "providers",
    openaiApiKey: "sk-test",
  };
  globalThis.__voiceDraftPurposeSettings = settings;
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-voice-draft-purpose-",
    mockModules: {
      "/stores/settingsStore":
        "export const getSettings = () => globalThis.__voiceDraftPurposeSettings; export const useSettingsStore = (selector) => selector(getSettings());",
      "/models/ModelRegistry":
        'export const getTranscriptionProviders = () => [{ id: "openai", baseUrl: "https://api.openai.com/v1" }];',
    },
  });
  const { useVoiceDraft } = await vite.ssrLoadModule("/components/chat/useVoiceDraft.ts");
  const { transcribeFile } = await vite.ssrLoadModule("/services/fileTranscription.ts");
  let voice;
  let finished;
  const errors = [];
  function Harness() {
    voice = useVoiceDraft({
      onTranscript: (text) => finished.resolve(text),
      onError: (message) => {
        errors.push(message);
        finished.resolve();
      },
    });
    return null;
  }
  root = createRoot(container);
  let now = 100;
  t.mock.method(performance, "now", () => now);
  for (const lane of ["local", "byok"]) {
    if (lane === "byok") {
      settings.cloudTranscriptionProvider = "assemblyai";
      settings.cloudTranscriptionModel = "dictation";
      settings.assemblyaiApiKey = "fixture";
    }
    settings.useLocalWhisper = lane === "local";
    await React.act(async () => root.render(React.createElement(Harness)));
    await React.act(async () => voice.start());
    finished = deferred();
    now += 1201 * 1000;
    await React.act(async () => {
      voice.stop();
      assert.equal(await finished.promise, "Dictated text", errors.join("; "));
    });
    assert.equal(calls.at(-1).lane, lane);
    assert.equal(calls.at(-1).options.purpose, "dictation");
    if (lane === "byok") assert.equal(calls.at(-1).options.durationSeconds, 1201);
    assert.deepEqual(errors, []);

    await transcribeFile(
      "/tmp/upload.webm",
      {
        ...settings,
        getApiKey: () => "sk-test",
        language: "en",
      },
      false
    );
    assert.equal(calls.at(-1).options.purpose, undefined, "uploads keep the default purpose");
  }
  assert.equal(calls.length, 4);
});
