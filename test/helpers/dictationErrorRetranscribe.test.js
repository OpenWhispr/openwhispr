const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");
const { loadAudioManager } = require("./harness/audioManager");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("AudioManager keeps silent recordings across batch, speech-gate, and streaming when audio retention is on", async (t) => {
  const RETENTION_ON = {
    useLocalWhisper: true,
    localTranscriptionProvider: "whisper",
    whisperModel: "base",
    cloudTranscriptionMode: "byok",
    isSignedIn: false,
    dataRetentionEnabled: true,
    audioRetentionDays: 30,
  };
  const { AudioManager, createManager, setSettings } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-silent-retention-",
    settingsKey: "__silentRetentionSettings",
    settings: RETENTION_ON,
  });

  const silentBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
  const savedRows = [];
  const savedAudio = [];
  let nextId = 100;
  let audioSaveSucceeds = true;
  globalThis.window.electronAPI.saveTranscription = async (text, rawText, meta) => {
    const id = ++nextId;
    savedRows.push({ id, text, rawText, meta });
    return { id };
  };
  globalThis.window.electronAPI.saveTranscriptionAudio = async (id) => {
    savedAudio.push({ id, ok: audioSaveSucceeds });
    return { success: audioSaveSucceeds };
  };

  await t.test("batch No audio detected resolves saved recording handle", async () => {
    setSettings(RETENTION_ON);
    const manager = createManager({
      isProcessing: true,
      _localSpeechGateState: null,
      lastAudioBlob: silentBlob,
      processWithLocalWhisper: async () => {
        throw new Error("No audio detected");
      },
      onStateChange: () => {},
      onNoAudio: () => {},
    });

    await manager.processAudio(silentBlob);
    const pending = manager.takeLastFailedRecordingSave();
    assert.ok(pending, "returns pending save handle when retention is enabled");
    assert.deepEqual(await pending, { id: 101 });
    assert.equal(manager.takeLastFailedRecordingSave(), null, "handle is cleared once taken");
    assert.equal(savedRows.at(-1).meta.status, "failed");
    assert.equal(savedRows.at(-1).meta.errorMessage, "No audio detected");
  });

  await t.test("pre-STT speech gate skip keeps quiet audio only when retention is on", async () => {
    setSettings(RETENTION_ON);
    const { createLocalSpeechGateState, recordLocalSpeechWindow } =
      await import("../../src/helpers/localSpeechGate.js");
    const quietGateState = () => {
      const state = createLocalSpeechGateState();
      recordLocalSpeechWindow(state, 0.0005, 0.001);
      return state;
    };
    const completions = [];
    const manager = createManager({
      isProcessing: true,
      _localSpeechGateState: quietGateState(),
      lastAudioBlob: silentBlob,
      onStateChange: () => {},
      onTranscriptionComplete: (res) => completions.push(res),
    });

    await manager.processAudio(silentBlob);
    assert.deepEqual(completions, [{ success: true, text: "" }]);
    const saved = await manager.takeLastFailedRecordingSave();
    assert.deepEqual(saved, { id: 102 });
    assert.equal(savedRows.at(-1).meta.errorCode, "NO_SPEECH_DETECTED");

    // Disabled audio retention skips audio persistence and exposes no retry handle.
    setSettings({ ...RETENTION_ON, audioRetentionDays: 0 });
    const audioCountBefore = savedAudio.length;
    const managerNoAudio = createManager({
      isProcessing: true,
      _localSpeechGateState: quietGateState(),
      lastAudioBlob: silentBlob,
      onStateChange: () => {},
      onTranscriptionComplete: () => {},
    });
    await managerNoAudio.processAudio(silentBlob);
    assert.equal(managerNoAudio.takeLastFailedRecordingSave(), null);
    assert.equal(savedAudio.length, audioCountBefore);

    // Disabled data retention skips both row and audio persistence.
    setSettings({ ...RETENTION_ON, dataRetentionEnabled: false });
    const rowsBeforeDisabled = savedRows.length;
    const managerNoHistory = createManager({
      isProcessing: true,
      _localSpeechGateState: quietGateState(),
      lastAudioBlob: silentBlob,
      onStateChange: () => {},
      onTranscriptionComplete: () => {},
    });
    await managerNoHistory.processAudio(silentBlob);
    assert.equal(managerNoHistory.takeLastFailedRecordingSave(), null);
    assert.equal(savedRows.length, rowsBeforeDisabled);
    assert.equal(savedAudio.length, audioCountBefore);
  });

  await t.test("audio write failure resolves saved recording handle to null", async () => {
    setSettings(RETENTION_ON);
    audioSaveSucceeds = false;
    t.after(() => {
      audioSaveSucceeds = true;
    });
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      isProcessing: true,
      _localSpeechGateState: null,
      pendingAssistantConversation: null,
      pendingSelectionEdit: null,
      lastAudioBlob: silentBlob,
      processWithLocalWhisper: async () => {
        throw new Error("No audio detected");
      },
      onStateChange: () => {},
      onNoAudio: () => {},
      _historyRoute: () => ({ routeKind: null }),
    });
    await manager.processAudio(silentBlob);
    assert.equal(await manager.takeLastFailedRecordingSave(), null);
  });
});

async function mountErrorCardHook(t, { retryFn, pasteFn, saveFn } = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__retranscribeManager;
  });

  const toasts = [];
  const dismissed = [];
  const pastes = [];
  const retryCalls = [];
  const saves = [];
  const noopDispose = () => () => {};

  const { window } = installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getPlatform: () => "win32",
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onStopDictation: noopDispose,
        hideDictationPreview: async () => {},
        completeDictationPreview: async () => {},
        dismissDictationPreview: async () => {},
        dictationLifecycleStateChanged: async () => true,
        getActiveAccountScope: async () => ({ accountId: "acct-1", authGeneration: 1 }),
        getSttConfig: async () => ({ success: true }),
        resolveDictationTarget: async () => null,
        writeClipboard: async () => ({ success: true }),
        retryTranscription: async (id, settings) => {
          retryCalls.push({ id, settings });
          return retryFn
            ? retryFn(id, settings)
            : { success: true, transcription: { id, text: "Recovered words" } };
        },
        updateTranscriptionText: async (_id, text, rawText) => ({
          success: true,
          transcription: { id: 42, text, raw_text: rawText },
        }),
      },
    },
  });

  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-error-retranscribe-hook-",
    mockModules: {
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
      "/utils/visualFrame": "export async function waitForVisualFrames() {}",
      "/helpers/audioManager": `export default class FakeAudioManager {
        constructor() {
          this.voiceAgentRequested = false;
          this.sttConfig = { success: true };
          this.starts = 0;
          this._pendingSave = null;
          globalThis.__retranscribeManager = this;
        }
        setCallbacks(callbacks) { this.callbacks = callbacks; }
        getState() { return { isRecording: false, isProcessing: false }; }
        shouldUseStreaming() { return false; }
        isSttConfigStale() { return false; }
        setVoiceAgentRequested(value) { this.voiceAgentRequested = value; }
        setTranslationRequested() {}
        async startRecording() { this.starts += 1; return true; }
        takeLastFailedRecordingSave() {
          const p = this._pendingSave;
          this._pendingSave = null;
          return p;
        }
        async safePaste(text, options) {
          return globalThis.__retranscribePaste(text, options);
        }
        async saveTranscription(...args) {
          return globalThis.__retranscribeSave(...args);
        }
        cleanup() {}
      }`,
    },
  });

  globalThis.__retranscribePaste = async (text, options) => {
    pastes.push({ text, options });
    return pasteFn ? pasteFn(text, options) : { pasted: true };
  };
  globalThis.__retranscribeSave = async (...args) => {
    saves.push(args);
    return saveFn ? saveFn(...args) : true;
  };
  t.after(() => {
    delete globalThis.__retranscribePaste;
    delete globalThis.__retranscribeSave;
  });

  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  useSettingsStore.setState({
    autoPasteEnabled: true,
    keepTranscriptionInClipboard: false,
    snippets: [],
    useLocalWhisper: true,
    localTranscriptionProvider: "whisper",
    whisperModel: "base",
    preferredLanguage: "en",
    useCleanupModel: false,
    pauseMediaOnDictation: false,
    appDictationRules: [],
  });

  const toast = (value) => toasts.push(value);
  function Harness() {
    useAudioRecording(toast, {
      dismissDictationError: () => dismissed.push(true),
    });
    return null;
  }

  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));

  return {
    manager: globalThis.__retranscribeManager,
    settings: useSettingsStore,
    api: window.electronAPI,
    toasts,
    dismissed,
    pastes,
    retryCalls,
    saves,
    lastCard: () => toasts.at(-1),
  };
}

test("error card offers Transcribe again and Record again when saved audio exists, delivering recovered text without duplicating History", async (t) => {
  const h = await mountErrorCardHook(t, {
    retryFn: async (id) => ({
      success: true,
      transcription: {
        id,
        text: "Transcribed once server came up",
        provider: "custom",
        route_kind: null,
      },
    }),
  });

  const saveDeferred = deferred();
  h.manager._pendingSave = saveDeferred.promise;

  await React.act(async () => {
    h.manager.callbacks.onError({
      title: "Transcription Error",
      description: "Connection refused",
    });
  });

  const card = h.lastCard();
  assert.equal(card.actions[0].label, "Transcribe again");
  assert.equal(card.actions[0].pendingLabel, "Re-transcribing...");
  assert.equal(card.actions[0].icon, "retry");
  assert.equal(card.actions[0].dismissOnClick, false);
  assert.equal(card.actions[1].label, "Record again");
  assert.equal(card.actions[1].icon, "mic");

  // User turns on OpenAI fallback / updates settings before clicking Transcribe again.
  h.settings.setState({ preferredLanguage: "fr" });

  // Clicking Transcribe again before the save promise settles waits for the saved ID cleanly.
  const clicking = React.act(async () => {
    const promise = card.actions[0].onClick();
    saveDeferred.resolve({ id: 77 });
    await promise;
  });
  await clicking;

  assert.equal(h.retryCalls.length, 1);
  assert.equal(h.retryCalls[0].id, 77);
  assert.equal(h.retryCalls[0].settings.preferredLanguage, "fr");
  assert.deepEqual(
    h.pastes.map((p) => p.text),
    ["Transcribed once server came up"]
  );
  assert.equal(h.saves.length, 0, "must not duplicate the History row already updated by retry");
  assert.ok(h.dismissed.length >= 1, "dismisses error card after recovered delivery");
});

test("error card retains only Retry when no audio was saved", async (t) => {
  const h = await mountErrorCardHook(t);
  h.manager._pendingSave = null;

  await React.act(async () => {
    h.manager.callbacks.onNoAudio();
  });

  const card = h.lastCard();
  assert.deepEqual(
    card.actions.map((a) => a.label),
    ["Retry"]
  );
});

test("Record again starts a fresh recording alongside saved audio", async (t) => {
  const h = await mountErrorCardHook(t);
  h.manager._pendingSave = Promise.resolve({ id: 55 });

  await React.act(async () => {
    h.manager.callbacks.onNoAudio();
  });

  const card = h.lastCard();
  assert.equal(card.actions[0].label, "Transcribe again");
  assert.equal(card.actions[1].label, "Record again");

  await React.act(async () => {
    await card.actions[1].onClick();
  });
  assert.equal(h.manager.starts, 1);
  assert.equal(h.retryCalls.length, 0);
});

test("a failed Transcribe again keeps the saved ID so the user can fix settings and retry again", async (t) => {
  let attempt = 0;
  const h = await mountErrorCardHook(t, {
    retryFn: async (id) => {
      attempt++;
      if (attempt === 1) {
        return {
          success: false,
          code: "OFFLINE",
          error: "You're offline.",
        };
      }
      return {
        success: true,
        transcription: { id, text: "Second attempt worked", provider: "local" },
      };
    },
  });

  h.manager._pendingSave = Promise.resolve({ id: 88 });
  await React.act(async () => {
    h.manager.callbacks.onError({ title: "Transcription Error", description: "Still offline" });
  });

  await React.act(async () => {
    await h.lastCard().actions[0].onClick();
  });

  const failedAgain = h.lastCard();
  assert.equal(failedAgain.title, "You're Offline");
  assert.equal(failedAgain.actions[0].label, "Transcribe again");
  assert.equal(failedAgain.actions[1].label, "Record again");
  assert.equal(h.pastes.length, 0);

  await React.act(async () => {
    await failedAgain.actions[0].onClick();
  });

  assert.equal(h.retryCalls.length, 2);
  assert.equal(h.retryCalls[1].id, 88);
  assert.deepEqual(
    h.pastes.map((p) => p.text),
    ["Second attempt worked"]
  );
});

test("dismissing the error card mid-retranscribe prevents delivering stale recovered text", async (t) => {
  const retryGate = deferred();
  const h = await mountErrorCardHook(t, {
    retryFn: () => retryGate.promise,
  });

  h.manager._pendingSave = Promise.resolve({ id: 91 });
  await React.act(async () => {
    h.manager.callbacks.onNoAudio();
  });

  const inFlight = h.lastCard().actions[0].onClick();
  // User closes the card while re-transcription is running.
  h.lastCard().onClose();

  retryGate.resolve({
    success: true,
    transcription: { id: 91, text: "Too late", provider: "local" },
  });
  await React.act(async () => {
    await inFlight;
  });

  assert.deepEqual(h.pastes, [], "must not paste after the card was dismissed");
});

test("ToastCard shows pendingLabel and Toast pauses auto-dismiss while Transcribe again runs", async (t) => {
  const { container, render } = await mountAuditDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-toast-pending-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (k) => k;
        export const useTranslation = () => ({ t });
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { useToast } = await vite.ssrLoadModule("/components/ui/useToast.ts");

  const gate = deferred();
  let triggerToast;
  function Trigger() {
    const { toast } = useToast();
    triggerToast = toast;
    return null;
  }

  await render(React.createElement(ToastProvider, null, React.createElement(Trigger)));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await React.act(async () => {
      triggerToast({
        title: "Transcription Error",
        description: "Failed",
        variant: "destructive",
        duration: 50,
        actions: [
          {
            label: "Transcribe again",
            pendingLabel: "Re-transcribing...",
            dismissOnClick: false,
            onClick: () => gate.promise,
          },
        ],
      });
    });

    const btn = container.querySelector("button");
    assert.equal(btn.textContent, "Transcribe again");
    assert.equal(btn.disabled, false);

    await React.act(async () => {
      btn.click();
    });

    assert.equal(container.querySelector("button").textContent, "Re-transcribing...");
    assert.equal(container.querySelector("button").disabled, true);

    // Wait past original 50ms auto-dismiss duration while pending.
    await React.act(async () => t.mock.timers.tick(90));
    assert.ok(
      container.querySelector("section"),
      "toast must stay visible while action is pending"
    );

    await React.act(async () => {
      gate.resolve();
      await gate.promise;
    });

    assert.equal(container.querySelector("button").textContent, "Transcribe again");
    assert.equal(container.querySelector("button").disabled, false);
  } finally {
    t.mock.timers.reset();
  }
});
