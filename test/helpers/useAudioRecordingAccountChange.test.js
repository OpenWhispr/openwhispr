const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const en = require("../../src/locales/en/translation.json");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const FAKE_AUDIO_MANAGER_SOURCE = `
export const managers = [];
export default class FakeAudioManager {
  constructor() {
    managers.push(this);
  }
  getState() {
    return {};
  }
  setCallbacks(callbacks) {
    this.callbacks = callbacks;
  }
  recoverInterruptedRecordings() {}
  shouldUseStreaming() {
    return false;
  }
  cancelPreparedMicCapture() {}
  cleanup() {}
  async saveTranscription(...args) {
    (this.saved ||= []).push(args);
    return true;
  }
}
`;

async function renderHook(t, { onboarded = true, snippets = null, delivered = true } = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const noopDispose = () => () => {};
  const commands = [];
  const toasts = [];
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
        dictationLifecycleStateChanged: () => {},
        submitAgentCommand: async (command) => {
          commands.push(command);
          return delivered;
        },
      },
    },
  });
  if (onboarded) localStorage.setItem("onboardingCompleted", "true");
  if (snippets) localStorage.setItem("snippets", JSON.stringify(snippets));
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-account-change-",
    mockModules: { "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { managers } = await vite.ssrLoadModule("/helpers/audioManager");

  function Harness() {
    useAudioRecording((toast) => toasts.push(toast), {
      onOnboardingAssistantCommand: (command) => commands.push(command),
    });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  return { manager: managers.at(-1), commands, toasts, useSettingsStore };
}

const voiceCommandResult = {
  success: true,
  text: "what's on my calendar",
  rawText: "what's on my calendar",
  source: "local",
  analyticsOccurredAt: "2026-11-03T10:00:00.000Z",
  assistantConversation: { transcript: "what's on my calendar" },
};

for (const [surface, onboarded] of [
  ["agent window", true],
  ["onboarding demo", false],
]) {
  test(`a voice command reaches the ${surface}`, async (t) => {
    const { manager, commands } = await renderHook(t, { onboarded });

    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
    });

    assert.equal(commands.length, 1);
    assert.equal(commands[0].text, "what's on my calendar");
  });
}

test("a command main refuses says so instead of vanishing", async (t) => {
  const { manager, commands, toasts } = await renderHook(t, { delivered: false });

  await React.act(async () => {
    await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
  });

  assert.equal(commands.length, 1);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, en.hooks.audioRecording.commandNotAnswered);
});

test("snippets expand in a dictation", async (t) => {
  const { manager, useSettingsStore } = await renderHook(t, {
    snippets: [{ trigger: "addr", replacement: "1 Main St" }],
  });
  assert.equal(useSettingsStore.getState().snippets.length, 1, "the fixture loaded");
  const saved = [];
  manager.saveTranscription = async (text) => {
    saved.push(text);
    return true;
  };
  manager.safePaste = async () => ({ success: true });

  await React.act(async () => {
    await manager.callbacks.onTranscriptionComplete({
      success: true,
      text: "send my addr",
      rawText: "send my addr",
      source: "local",
      analyticsOccurredAt: voiceCommandResult.analyticsOccurredAt,
    });
  });

  assert.equal(saved[0] ?? null, "send my 1 Main St");
});
