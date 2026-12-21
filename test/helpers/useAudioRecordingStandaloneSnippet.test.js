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
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    globalThis.__standaloneSnippetAudioManager = this;
  }
  getState() {
    return {};
  }
  setCallbacks(callbacks) {
    this.callbacks = callbacks;
  }
  complete(result) {
    return this.callbacks.onTranscriptionComplete(result);
  }
  safePaste(text, options) {
    return globalThis.__standaloneSnippetPaste(text, options);
  }
  saveTranscription(...args) {
    return globalThis.__standaloneSnippetSave(...args);
  }
  shouldUseStreaming() {
    return false;
  }
  cleanup() {}
}
`;

const SETTINGS_STORE_SOURCE = `
export const getSettings = () => globalThis.__standaloneSnippetSettings;
`;

const POLICY_STORE_SOURCE = `
export const usePolicyStore = {
  getState: () => ({}),
  subscribe: () => () => {},
};
`;

const LOGGER_SOURCE = `
export default {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  logReasoning() {},
};
`;

const TRANSLATION_SOURCE = `
const translate = (key) => key;
export const useTranslation = () => ({ t: translate });
`;

const NOOP = () => {};

async function mountStandaloneSnippetHarness(t, settings = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__standaloneSnippetAudioManager;
    delete globalThis.__standaloneSnippetPaste;
    delete globalThis.__standaloneSnippetSave;
    delete globalThis.__standaloneSnippetSettings;
  });

  const pastes = [];
  const saves = [];
  const replacements = [];
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        dictationLifecycleStateChanged: async () => true,
        completeDictationPreview: NOOP,
        hideDictationPreview: NOOP,
        setScreenContextEnabled: NOOP,
        writeClipboard: async () => ({ success: true }),
        replaceSelectedText: async (sessionId, text, options) => {
          replacements.push({ sessionId, text, options });
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);

  globalThis.__standaloneSnippetSettings = {
    autoPasteEnabled: true,
    keepTranscriptionInClipboard: false,
    showTranscriptionPreview: false,
    snippets: [{ trigger: "my work email", replacement: "pat@example.com" }],
    uiLanguage: "en",
    useLocalWhisper: false,
    pauseMediaOnDictation: false,
    voiceAgentScreenContext: false,
    ...settings,
  };
  globalThis.__standaloneSnippetPaste = async (text, options) => {
    pastes.push({ text, options });
    return { pasted: true };
  };
  globalThis.__standaloneSnippetSave = async (...args) => {
    saves.push(args);
    return true;
  };

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-standalone-snippet-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/services/runTransform": 'export const runTransformOnText = async () => "";',
      "/stores/settingsStore": SETTINGS_STORE_SOURCE,
      "/stores/policyStore": POLICY_STORE_SOURCE,
      "/utils/logger": LOGGER_SOURCE,
      "react-i18next": TRANSLATION_SOURCE,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  function Harness() {
    useAudioRecording(NOOP, { onDemoEvent: NOOP });
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });

  return {
    pastes,
    replacements,
    saves,
    complete: async (result) => {
      await React.act(async () => {
        await globalThis.__standaloneSnippetAudioManager.complete(result);
      });
    },
  };
}

test("standalone snippet dictation drops the trailing full stop and pastes with raw: true", async (t) => {
  const harness = await mountStandaloneSnippetHarness(t);

  await harness.complete({
    success: true,
    text: "My work email.",
    rawText: "My work email.",
    source: "openai",
  });

  assert.deepEqual(harness.pastes, [
    {
      text: "pat@example.com",
      options: {
        restoreClipboard: true,
        allowClipboardFallback: false,
        raw: true,
      },
    },
  ]);
  assert.equal(harness.saves[0][0], "pat@example.com");
});

test("snippet inside a sentence keeps its punctuation and smart spacing", async (t) => {
  const harness = await mountStandaloneSnippetHarness(t);

  await harness.complete({
    success: true,
    text: "Send my work email.",
    rawText: "Send my work email.",
    source: "openai",
  });

  assert.deepEqual(harness.pastes, [
    {
      text: "Send pat@example.com.",
      options: {
        restoreClipboard: true,
        allowClipboardFallback: false,
      },
    },
  ]);
  assert.equal(harness.saves[0][0], "Send pat@example.com.");
});

test("standalone snippet with a question mark keeps the mark and smart spacing", async (t) => {
  const harness = await mountStandaloneSnippetHarness(t);

  await harness.complete({
    success: true,
    text: "My work email?",
    rawText: "My work email?",
    source: "openai",
  });

  assert.deepEqual(harness.pastes, [
    {
      text: "pat@example.com?",
      options: {
        restoreClipboard: true,
        allowClipboardFallback: false,
      },
    },
  ]);
});

test("selection edit matching a snippet trigger is not expanded or marked raw", async (t) => {
  const harness = await mountStandaloneSnippetHarness(t);

  await harness.complete({
    success: true,
    text: "My work email.",
    rawText: "My work email.",
    selectionEdit: { sessionId: "sel-1" },
    source: "openai",
  });

  assert.deepEqual(harness.pastes, []);
  assert.deepEqual(harness.replacements, [
    {
      sessionId: "sel-1",
      text: "My work email.",
      options: {
        restoreClipboard: true,
        allowClipboardFallback: false,
      },
    },
  ]);
});
