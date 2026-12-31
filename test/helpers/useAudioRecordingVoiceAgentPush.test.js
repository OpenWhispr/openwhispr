const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.state = { isRecording: false, isProcessing: false, isPreparing: false };
    this.voiceAgentRequested = false;
    this.prepareCalls = 0;
    this.cancelPrepareCalls = 0;
    this.selectionCaptures = 0;
    this.startCalls = [];
    this.stopCalls = 0;
    globalThis.__vaPushAudioManager = this;
  }
  getState() { return this.state; }
  setCallbacks(callbacks) { this.callbacks = callbacks; }
  setVoiceAgentRequested(val) { this.voiceAgentRequested = Boolean(val); }
  setTranslationRequested() {}
  beginSelectionCapture() { this.selectionCaptures += 1; }
  async prepareMicCapture() {
    this.prepareCalls += 1;
    this.state.isPreparing = true;
  }
  cancelPreparedMicCapture() {
    this.cancelPrepareCalls += 1;
    this.state.isPreparing = false;
  }
  async startRecording() {
    this.startCalls.push({ voiceAgentRequested: this.voiceAgentRequested });
    this.state.isPreparing = false;
    this.state.isRecording = true;
    return true;
  }
  async stopRecording() {
    this.stopCalls += 1;
    this.state.isRecording = false;
    return true;
  }
  cancelRecording() {
    this.state.isRecording = false;
    return true;
  }
  shouldUseStreaming() { return false; }
  getRecordingAudioLevel() { return 0; }
  isSttConfigStale() { return false; }
  cleanup() {}
}
`;

async function mountAudioRecording(t) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  const listeners = {};
  const noopDispose = () => () => {};
  const capture = (name) => (cb) => {
    listeners[name] = cb;
    return () => {
      if (listeners[name] === cb) delete listeners[name];
    };
  };

  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onStopDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStartVoiceAgent: capture("startVoiceAgent"),
        onStopVoiceAgent: capture("stopVoiceAgent"),
        onPrepareVoiceAgent: capture("prepareVoiceAgent"),
        onCancelVoiceAgentPreparation: capture("cancelVoiceAgentPreparation"),
        onDictationForceStopped: noopDispose,
        onRunTransform: noopDispose,
        dictationLifecycleStateChanged: async () => true,
        registerCancelHotkey: async () => ({ success: true }),
        unregisterCancelHotkey: async () => ({ success: true }),
        getSttConfig: async () => ({ success: true }),
        captureDictationTarget: async () => ({ success: true, pid: 123 }),
      },
    },
  });

  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-va-push-recording-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/stores/settingsStore": `export const getSettings = () => ({ snippets: [], uiLanguage: "en", autoPasteEnabled: true, pauseMediaOnDictation: false, showTranscriptionPreview: false, voiceAgentScreenContext: false, useLocalWhisper: false, transcriptionMode: "openwhispr" });`,
      "/stores/policyStore": `
        let state = { status: "unmanaged" };
        globalThis.__setVaPushPolicy = (next) => { state = next; };
        export const usePolicyStore = { getState: () => state, subscribe: () => () => {} };
      `,
      "/utils/logger": `const n = () => {}; export default { trace: n, debug: n, info: n, warn: n, error: n, fatal: n, logReasoning: n };`,
      "/i18n": `export default { language: "en", t: (k) => k };`,
      "react-i18next": `export const useTranslation = () => ({ t: (k) => k }); export const initReactI18next = { type: "3rdParty", init() {} };`,
    },
  });

  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  let latestHook = null;
  const stableToast = () => {};

  function Harness() {
    latestHook = useAudioRecording(stableToast);
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });

  return {
    listeners,
    getHook: () => latestHook,
    getManager: () => globalThis.__vaPushAudioManager,
  };
}

test("useAudioRecording handles voiceAgent push prepare, start, stop, and short-tap cancel cleanly", async (t) => {
  const { listeners, getHook, getManager } = await mountAudioRecording(t);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  // Short tap: prepare then cancel without starting recording
  await React.act(async () => {
    listeners.prepareVoiceAgent();
    await flush();
  });
  assert.equal(getManager().prepareCalls, 1);

  await React.act(async () => {
    listeners.cancelVoiceAgentPreparation();
    await flush();
  });
  assert.equal(getManager().cancelPrepareCalls, 1);
  assert.equal(getManager().startCalls.length, 0);
  assert.equal(getHook().isPreparing, false);
  assert.equal(getHook().isAssistantVoice, false);

  // Full hold: prepare -> start -> duplicate start ignored -> stop
  await React.act(async () => {
    listeners.prepareVoiceAgent();
    await flush();
  });
  await React.act(async () => {
    listeners.startVoiceAgent();
    await flush();
  });
  assert.deepEqual(getManager().startCalls, [{ voiceAgentRequested: true }]);
  assert.equal(getManager().selectionCaptures, 1);

  // Duplicate start while already recording must NOT toggle recording off
  await React.act(async () => {
    listeners.startVoiceAgent();
    await flush();
  });
  assert.equal(getManager().stopCalls, 0);

  await React.act(async () => {
    listeners.stopVoiceAgent();
    await flush();
  });
  assert.equal(getManager().stopCalls, 1);

  // Escape (cancelRecording) during prepare-voice-agent resets isAssistantVoice
  await React.act(async () => {
    listeners.prepareVoiceAgent();
    await flush();
  });
  assert.equal(getHook().isAssistantVoice, true);
  await React.act(async () => {
    await getHook().cancelRecording();
    await flush();
  });
  assert.equal(getHook().isAssistantVoice, false);

  // Org policy disabling assistant blocks prepare-voice-agent
  const prepareBeforePolicy = getManager().prepareCalls;
  globalThis.__setVaPushPolicy({
    status: "managed",
    policy: { features: { agentEnabled: false } },
  });
  await React.act(async () => {
    listeners.prepareVoiceAgent();
    await flush();
  });
  assert.equal(
    getManager().prepareCalls,
    prepareBeforePolicy,
    "disallowed assistant policy must not prepare mic capture"
  );
});
