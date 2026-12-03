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

// A command goes to the agent window through main, or during onboarding to
// the headless responder; both sit behind the account check.
async function renderHook(
  t,
  accountChanged,
  { onboarded = true, keepHistory = true, snippets = null, delivered = true } = {}
) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const noopDispose = () => () => {};
  const checkedTimes = [];
  const commands = [];
  const toasts = [];
  const demoEvents = [];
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
        accountChangedSince: async (occurredAt) => {
          checkedTimes.push(occurredAt);
          return typeof accountChanged === "function" ? accountChanged() : accountChanged;
        },
        submitAgentCommand: async (command) => {
          commands.push(command);
          return delivered;
        },
      },
    },
  });
  if (onboarded) localStorage.setItem("onboardingCompleted", "true");
  if (!keepHistory) localStorage.setItem("dataRetentionEnabled", "false");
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
      onDemoEvent: (event) => demoEvents.push(event),
      onOnboardingAssistantCommand: (command) => commands.push(command),
    });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useEnterpriseIdentityStore, captureInferenceOwner } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  return {
    manager: managers.at(-1),
    commands,
    checkedTimes,
    toasts,
    demoEvents,
    useSettingsStore,
    useEnterpriseIdentityStore,
    captureInferenceOwner,
  };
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
  test(`a voice command spoken before an account switch never reaches the next account's ${surface}`, async (t) => {
    const { manager, commands, checkedTimes } = await renderHook(t, true, { onboarded });

    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
    });

    assert.deepEqual(checkedTimes, [voiceCommandResult.analyticsOccurredAt]);
    assert.deepEqual(commands, []);
  });

  test(`a voice command dropped from the ${surface} says so in the dictation pill`, async (t) => {
    const { manager, toasts } = await renderHook(t, true, { onboarded });
    // What a streamed command leaves behind, which other pills offer as the transcript.
    manager.streamingFinalText = voiceCommandResult.text;

    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
    });

    const copy = en.hooks.audioRecording.commandAccountChanged;
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].presentation, "dictation-error");
    assert.equal(toasts[0].title, copy.title);
    assert.equal(toasts[0].description, copy.description, "it points to that account's history");
    assert.deepEqual(
      toasts[0].actions.map((action) => action.label),
      [en.common.retry],
      "the departed account's transcript isn't offered to the one signed in now"
    );
  });

  test(`a voice command reaching the ${surface} shows no account notice`, async (t) => {
    const { manager, toasts } = await renderHook(t, false, { onboarded });

    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
    });

    assert.deepEqual(toasts, []);
  });

  test(`a voice command reaches the ${surface} when the account is unchanged`, async (t) => {
    const { manager, commands } = await renderHook(t, false, { onboarded });

    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
    });

    assert.equal(commands.length, 1);
    assert.equal(commands[0].text, "what's on my calendar");
  });
}

const managedIdentity = {
  accountId: "member",
  workspaceId: "workspace-a",
  authGeneration: 1,
  managedScopes: ["dictationAgent"],
};
const personalIdentity = { accountId: "member", workspaceId: "workspace-a", authGeneration: 1 };

test("a managed command carries the time, route and workspace it was spoken under", async (t) => {
  const { manager, commands, useEnterpriseIdentityStore, captureInferenceOwner } = await renderHook(
    t,
    false
  );
  useEnterpriseIdentityStore.setState(managedIdentity);

  await React.act(async () => {
    await manager.callbacks.onTranscriptionComplete(
      { ...voiceCommandResult },
      captureInferenceOwner(["dictationCleanup", "dictationAgent", "dictationTranslation"])
    );
  });

  assert.equal(commands[0].spokenAt, voiceCommandResult.analyticsOccurredAt);
  assert.equal(commands[0].inferenceRoute, "managed:member:workspace-a");
  assert.equal(commands[0].workspaceId, "workspace-a");
});

test("a personal command carries its route and no workspace for main to check", async (t) => {
  const { manager, commands, useEnterpriseIdentityStore, captureInferenceOwner } = await renderHook(
    t,
    false
  );
  useEnterpriseIdentityStore.setState(personalIdentity);

  await React.act(async () => {
    await manager.callbacks.onTranscriptionComplete(
      { ...voiceCommandResult },
      captureInferenceOwner(["dictationCleanup", "dictationAgent", "dictationTranslation"])
    );
  });

  assert.equal(commands[0].inferenceRoute, "personal");
  assert.equal("workspaceId" in commands[0], false);
});

for (const [route, identity, kept] of [
  ["managed", managedIdentity, false],
  ["personal", personalIdentity, true],
]) {
  test(`a workspace switch during the account check ${kept ? "keeps" : "drops"} a ${route} spoken command`, async (t) => {
    let switchWorkspace;
    const { manager, commands, toasts, useEnterpriseIdentityStore, captureInferenceOwner } =
      await renderHook(t, () => {
        switchWorkspace();
        return false;
      });
    useEnterpriseIdentityStore.setState(identity);
    switchWorkspace = () => useEnterpriseIdentityStore.setState({ workspaceId: "workspace-b" });
    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete(
        { ...voiceCommandResult },
        captureInferenceOwner(["dictationCleanup", "dictationAgent", "dictationTranslation"])
      );
    });
    assert.equal(commands.length, kept ? 1 : 0);
    assert.deepEqual(
      toasts.map((toast) => toast.title),
      kept ? [] : [en.hooks.audioRecording.workspaceChanged.title]
    );
  });
}

test("a command main refuses says so instead of vanishing", async (t) => {
  const { manager, commands, toasts } = await renderHook(t, false, { delivered: false });

  await React.act(async () => {
    await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
  });

  const copy = en.hooks.audioRecording.commandWorkspaceChanged;
  assert.equal(commands.length, 1);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, copy.title);
  assert.equal(toasts[0].description, copy.description);
});

test("a dropped onboarding command ends the demo's processing state", async (t) => {
  const { manager, demoEvents } = await renderHook(t, true, { onboarded: false });

  await React.act(async () => {
    await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
  });

  assert.equal(demoEvents.at(-1).status, "error");
});

for (const [label, accountChanged, expected] of [
  ["the next account's snippets never expand into", true, "send my addr"],
  ["the account's own snippets still expand in", false, "send my 1 Main St"],
]) {
  test(`${label} a dictation spoken before an account switch`, async (t) => {
    const { manager, useSettingsStore } = await renderHook(t, accountChanged, {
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

    assert.equal(saved[0] ?? null, expected);
  });
}

test("with local history off, the dropped command's notice doesn't promise a saved transcript", async (t) => {
  const { manager, toasts } = await renderHook(t, true, { keepHistory: false });

  await React.act(async () => {
    await manager.callbacks.onTranscriptionComplete({ ...voiceCommandResult });
  });

  assert.equal(toasts.length, 1);
  assert.equal(
    toasts[0].description,
    en.hooks.audioRecording.commandAccountChanged.descriptionNotSaved
  );
});

for (const keepHistory of [true, false]) {
  test(`a dictation whose managed route was left is ${keepHistory ? "kept in history" : "not saved"}, never pasted`, async (t) => {
    const { manager, commands, toasts, useEnterpriseIdentityStore, captureInferenceOwner } =
      await renderHook(t, false, { keepHistory });
    useEnterpriseIdentityStore.setState({
      ...managedIdentity,
      managedScopes: ["dictationCleanup"],
    });
    const sameOwner = captureInferenceOwner([
      "dictationCleanup",
      "dictationAgent",
      "dictationTranslation",
    ]);
    useEnterpriseIdentityStore.setState({ workspaceId: "workspace-b", managedScopes: [] });
    await React.act(async () => {
      await manager.callbacks.onTranscriptionComplete(
        {
          success: true,
          text: "Cleaned under the workspace",
          rawText: "cleaned under the workspace",
          clientTranscriptionId: "dictation-1",
          analyticsOccurredAt: "2026-12-01T10:00:00.000Z",
        },
        sameOwner
      );
    });
    assert.deepEqual(manager.saved, [
      [
        "Cleaned under the workspace",
        "cleaned under the workspace",
        { clientTranscriptionId: "dictation-1", analyticsOccurredAt: "2026-12-01T10:00:00.000Z" },
      ],
    ]);
    assert.equal(commands.length, 0);
    assert.deepEqual(
      toasts.map((toast) => toast.description),
      [
        keepHistory
          ? en.hooks.audioRecording.workspaceChanged.descriptionSaved
          : en.hooks.audioRecording.workspaceChanged.description,
      ]
    );
  });
}

test("route-fenced dictation toast distinguishes transcript, audio-only, and failed recovery", async (t) => {
  const { manager, toasts } = await renderHook(t, false, { keepHistory: true });
  await React.act(async () => {
    manager.callbacks.onRouteFenced({ saved: true, kind: "transcript" });
    manager.callbacks.onRouteFenced({ saved: true, kind: "audio" });
    manager.callbacks.onRouteFenced({ saved: false, kind: "none" });
  });
  assert.deepEqual(
    toasts.map((toast) => toast.description),
    [
      en.hooks.audioRecording.workspaceChanged.descriptionSaved,
      en.hooks.audioRecording.workspaceChanged.descriptionAudioSaved,
      en.hooks.audioRecording.workspaceChanged.description,
    ]
  );
});
