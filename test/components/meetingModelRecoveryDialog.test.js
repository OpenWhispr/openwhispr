const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom, interactions } = require("../lib/happyDomDialog");

const NEMOTRON = "nemotron-speech-streaming-en-0.6b";
const COHERE = "cohere-transcribe-03-2026";
let browser;
let createRoot;
let vite;
let settings;
let prompt;
let choiceLog;

async function checkCandidate(provider, modelId) {
  const { checkMeetingRecoveryInstallation, isMeetingRecoveryCandidateEligible } =
    await vite.ssrLoadModule("/helpers/meetingRecoveryCandidates.ts");
  return isMeetingRecoveryCandidateEligible(
    provider,
    modelId,
    await checkMeetingRecoveryInstallation(provider, modelId)
  );
}

test.before(async (t) => {
  ({ happyWindow: browser, createRoot } = await installHappyDom());
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: browser.localStorage,
  });
  vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-model-recovery-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": ENGLISH_I18N_MOCK,
      "/stores/meetingModelRecovery": `
        import { answerMeetingModelRecovery as answerRequest } from "/stores/meetingModelRecovery.ts";
        export { useMeetingModelRecovery } from "/stores/meetingModelRecovery.ts";
        export const answers = [];
        export const answerMeetingModelRecovery = (id, answer) => {
          answers.push([id, answer]);
          answerRequest(id, answer);
        };
      `,
    },
  });
  ({ useSettingsStore: settings } = await vite.ssrLoadModule("/stores/settingsStore.ts"));
  ({ useMeetingModelRecovery: prompt, answers: choiceLog } = await vite.ssrLoadModule(
    "/stores/meetingModelRecovery"
  ));
});
test.after(async () => browser?.happyDOM.close());

test.beforeEach(() => {
  choiceLog.length = 0;
  prompt.setState({ request: null });
  settings.setState({
    useLocalWhisper: true,
    transcriptionMode: "local",
    preferredLanguage: "en",
    spokenLanguages: [],
    localTranscriptionProvider: "nvidia",
    parakeetModel: NEMOTRON,
  });
  const inventory = (ids) => ({
    success: true,
    models: ids.map((model) => ({ model, success: true, downloaded: true })),
  });
  browser.electronAPI = {
    checkModelStatus: async (model) => ({ model, success: true, downloaded: false }),
    checkParakeetModelStatus: async (model) => ({ model, success: true, downloaded: false }),
    listWhisperModels: async () => inventory(["small", "base"]),
    listParakeetModels: async () => inventory([COHERE, NEMOTRON]),
    checkWhisperInstallation: async () => ({ installed: true, working: true }),
    checkParakeetInstallation: async () => ({ installed: true, supported: true, working: true }),
  };
});

test("ranks Dictation before registry recommendations and excludes incompatible models", async () => {
  const { loadMeetingRecoveryCandidates } = await vite.ssrLoadModule(
    "/helpers/meetingRecoveryCandidates.ts"
  );
  const ids = async () =>
    (await loadMeetingRecoveryCandidates()).map((candidate) => candidate.modelId);
  assert.deepEqual((await ids()).slice(0, 2), [NEMOTRON, "base"]);
  settings.setState({ preferredLanguage: "zh-TW" });
  assert.deepEqual(await ids(), ["base", "small", COHERE]);
  browser.electronAPI.checkParakeetInstallation = async () => ({
    working: false,
    supported: false,
  });
  assert.deepEqual(await ids(), ["base", "small"]);
  browser.electronAPI.checkModelStatus = async (model) => ({
    success: true,
    model,
    downloaded: false,
  });
  assert.equal(await checkCandidate("whisper", "small"), false);
  browser.electronAPI.checkModelStatus = async () => ({ success: false });
  await assert.rejects(checkCandidate("whisper", "small"));
});

test("Auto recovery checks every spoken language against the decoder that will run", async () => {
  const { loadMeetingRecoveryCandidates } = await vite.ssrLoadModule(
    "/helpers/meetingRecoveryCandidates.ts"
  );
  const multilingual = "nemotron-3.5-asr-streaming-0.6b";
  const list = browser.electronAPI.listParakeetModels;
  browser.electronAPI.listParakeetModels = async () => {
    const inventory = await list();
    inventory.models.push({ model: multilingual, downloaded: true, success: true });
    return inventory;
  };
  browser.electronAPI.checkParakeetModelStatus = async (model) => ({
    model,
    downloaded: true,
    success: true,
  });
  settings.setState({ preferredLanguage: "auto", spokenLanguages: ["ja-JP", "ko"] });
  const candidates = await loadMeetingRecoveryCandidates();
  assert.deepEqual(
    candidates.map(({ modelId }) => modelId),
    ["base", "small", multilingual]
  );
  assert.equal(await checkCandidate("nvidia", NEMOTRON), false);
  assert.equal(await checkCandidate("cohere", COHERE), false);

  settings.setState({ spokenLanguages: ["en-GB"] });
  const cohere = (await loadMeetingRecoveryCandidates()).find(({ modelId }) => modelId === COHERE);
  assert.deepEqual(cohere.languages, ["en"], "Auto starts this decoder in English");
  settings.setState({ preferredLanguage: "ja-JP" });
  assert.equal(await checkCandidate("cohere", COHERE), true);
  assert.equal(await checkCandidate("nvidia", NEMOTRON), false);
});

test("recovery launch-checks each installed decoder once and rechecks only the chosen runtime", async () => {
  const { loadMeetingRecoveryCandidates } = await vite.ssrLoadModule(
    "/helpers/meetingRecoveryCandidates.ts"
  );
  const probes = [];
  browser.electronAPI.checkWhisperInstallation = async (verify) => {
    if (verify) probes.push("whisper");
    return { working: true };
  };
  browser.electronAPI.checkParakeetInstallation = async (runtime) => {
    if (runtime) probes.push(runtime);
    return { working: true, runtimes: { offline: runtime !== "offline", online: true } };
  };
  const candidates = await loadMeetingRecoveryCandidates();
  assert.deepEqual(probes.sort(), ["offline", "online", "whisper"]);
  assert.equal(
    candidates.some(({ modelId }) => modelId === COHERE),
    false
  );
  probes.length = 0;
  browser.electronAPI.checkParakeetModelStatus = async (model) => ({
    model,
    downloaded: true,
    success: true,
  });
  assert.equal(await checkCandidate("nvidia", NEMOTRON), true);
  assert.deepEqual(probes, ["online"]);
});
test("a working offline Sherpa binary cannot qualify a streaming model", async () => {
  const { loadMeetingRecoveryCandidates } = await vite.ssrLoadModule(
    "/helpers/meetingRecoveryCandidates.ts"
  );
  browser.electronAPI.checkParakeetInstallation = async () => ({
    working: true,
    supported: true,
    runtimes: { offline: true, online: false },
  });
  browser.electronAPI.checkParakeetModelStatus = async (model) => ({
    model,
    success: true,
    downloaded: true,
  });
  const candidates = await loadMeetingRecoveryCandidates();
  assert.ok(candidates.some((candidate) => candidate.modelId === COHERE));
  assert.equal(
    candidates.some((candidate) => candidate.modelId === NEMOTRON),
    false
  );
  assert.equal(await checkCandidate("nvidia", NEMOTRON), false);
});

async function mountChooser(t, request = {}) {
  const { default: Mount } = await vite.ssrLoadModule("/components/MeetingRecordingMount.tsx");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const host = browser.document.createElement("div");
  browser.document.body.appendChild(host);
  const opener = host.appendChild(browser.document.createElement("button"));
  opener.focus();
  const root = createRoot(host.appendChild(browser.document.createElement("div")));
  const ui = interactions(browser);
  await ui.act(() =>
    root.render(React.createElement(ToastProvider, null, React.createElement(Mount)))
  );
  await ui.act(() =>
    prompt.setState({
      request: {
        sessionId: "original",
        modelId: "orukeet-v0.1.0",
        inventoryError: false,
        background: false,
        ...request,
      },
    })
  );
  await ui.act(() => vite.ssrLoadModule("/components/notes/MeetingModelRecoveryDialog.tsx"));
  await ui.settle();
  t.after(async () => {
    await ui.act(() => root.unmount());
    host.remove();
  });
  return {
    ...ui,
    opener,
    dialog: () => browser.document.querySelector('[role="dialog"]'),
    button: (label) =>
      [...browser.document.querySelectorAll("button")].find((button) =>
        button.textContent.includes(label)
      ),
  };
}

test("focuses the foreground chooser, offers an installed alternative with language coverage, and confirms that choice only", async (t) => {
  const ui = await mountChooser(t);
  assert.match(ui.dialog().textContent, /Orukeet is no longer installed/);
  assert.ok(ui.dialog().contains(browser.document.activeElement));
  assert.ok(ui.button("Record with Nemotron"));
  assert.match(ui.dialog().textContent, /used for Dictation/);
  assert.equal(ui.button("Use Cloud"), undefined);
  const select = ui.dialog().querySelector("select");
  assert.match(select.textContent, /English/);
  await ui.act(() => {
    select.value = "base";
    select.dispatchEvent(new browser.Event("change", { bubbles: true }));
  });
  assert.deepEqual(choiceLog, []);
  await ui.click(ui.button("Record with Base"));
  assert.deepEqual(choiceLog, [
    ["original", { kind: "local", provider: "whisper", modelId: "base" }],
  ]);
});

test("keeps background focus until interaction and allows Escape to cancel", async (t) => {
  const ui = await mountChooser(t, { background: true });
  assert.equal(ui.dialog(), null);
  assert.ok(browser.document.activeElement === ui.opener);
  await ui.click(ui.button("Choose transcription"));
  await ui.settle();
  assert.ok(ui.dialog()?.contains(browser.document.activeElement));
  await ui.press(browser.document.activeElement, "Escape");
  assert.deepEqual(choiceLog, [["original", { kind: "cancel" }]]);
});

test("download opens Note Recording and cancels the pending start", async (t) => {
  browser.electronAPI.listWhisperModels = browser.electronAPI.listParakeetModels = async () => ({
    success: true,
    models: [],
  });
  const opened = [];
  browser.electronAPI.openSettingsSection = (target) => opened.push(target);
  const ui = await mountChooser(t);
  assert.deepEqual(choiceLog, []);
  await ui.act(() =>
    prompt.setState({
      request: { sessionId: "next", modelId: "base", background: false, inventoryError: false },
    })
  );
  await ui.click(ui.button("Download a local model"));
  assert.deepEqual(opened, ["noteRecording"]);
  assert.deepEqual(choiceLog.at(-1), ["next", { kind: "cancel" }]);
});

test("unreadable inventory offers Retry and leaves the pending start untouched until clicked", async (t) => {
  browser.electronAPI.listWhisperModels = browser.electronAPI.listParakeetModels = async () => ({
    success: false,
  });
  const ui = await mountChooser(t);
  assert.ok(ui.button("Retry"));
  assert.equal(ui.button("Record with"), undefined);
  assert.deepEqual(choiceLog, []);
  await ui.click(ui.button("Retry"));
  assert.deepEqual(choiceLog, [["original", { kind: "retry" }]]);
});

test("an unreadable model or provider still allows a verified replacement from the other provider", async (t) => {
  browser.electronAPI.listWhisperModels = async () => {
    throw new Error("Model storage is unavailable");
  };
  const ui = await mountChooser(t, { modelId: "small", inventoryError: true });
  assert.ok(ui.button("Record with Nemotron"));
  assert.ok(ui.button("Retry"));
  assert.deepEqual(choiceLog, []);
  await ui.click(ui.button("Record with Nemotron"));
  assert.deepEqual(choiceLog, [
    ["original", { kind: "local", modelId: NEMOTRON, provider: "nvidia" }],
  ]);
});

test("a single installed model is offered directly and waits for confirmation", async (t) => {
  browser.electronAPI.listWhisperModels = async () => ({ success: true, models: [] });
  browser.electronAPI.listParakeetModels = async () => ({
    success: true,
    models: [{ model: NEMOTRON, success: true, downloaded: true }],
  });
  const ui = await mountChooser(t);
  assert.ok(ui.button("Record with Nemotron"));
  assert.equal(ui.dialog().querySelector("select"), null);
  assert.equal(ui.button("Use Cloud"), undefined);
  await ui.act(() => browser.dispatchEvent(new browser.Event("localwhispr-local-models-changed")));
  assert.deepEqual(choiceLog, []);
  await ui.click(ui.button("Record with Nemotron"));
  assert.deepEqual(choiceLog, [
    ["original", { kind: "local", modelId: NEMOTRON, provider: "nvidia" }],
  ]);
});

test("a recovered model is offered first and recording waits for explicit confirmation", async (t) => {
  const ui = await mountChooser(t, { modelId: "small", modelAvailable: true });
  assert.match(ui.dialog().textContent, /Small is available again\. Recording hasn’t started\./);
  assert.equal(ui.dialog().querySelector("select").options[0].value, "small");
  assert.deepEqual(choiceLog, []);
  await ui.click(ui.button("Record with Small"));
  assert.deepEqual(choiceLog, [
    ["original", { kind: "local", modelId: "small", provider: "whisper" }],
  ]);
});

test("installing the original model while the chooser is open updates the suggestion without starting", async (t) => {
  const ui = await mountChooser(t);
  assert.match(ui.dialog().textContent, /Orukeet is no longer installed/);
  const installed = browser.electronAPI.listParakeetModels;
  browser.electronAPI.listParakeetModels = async () => {
    const inventory = await installed();
    inventory.models.push({ model: "orukeet-v0.1.0", downloaded: true, success: true });
    return inventory;
  };
  await ui.act(() => browser.dispatchEvent(new browser.Event("localwhispr-local-models-changed")));
  assert.match(ui.dialog().textContent, /Orukeet is available again/);
  assert.ok(ui.button("Record with Orukeet"));
  assert.deepEqual(choiceLog, []);
});

test("retired saved models omitted from the picker inventory remain available for recovery", async (t) => {
  const registry = await vite.ssrLoadModule("/models/registryData.js");
  const original = registry.getRegistrySnapshot().data;
  const changed = structuredClone(original);
  changed.whisperModels.tiny.retired = true;
  changed.parakeetModels[NEMOTRON].retired = true;
  registry.replaceRegistryData({
    data: changed,
    manifestVersion: registry.getRegistryVersion() + 1,
  });
  t.after(() =>
    registry.replaceRegistryData({
      data: original,
      manifestVersion: registry.getRegistryVersion() + 1,
    })
  );
  browser.electronAPI.listParakeetModels = async () => ({ success: true, models: [] });
  const probes = [];
  const status = (engine) => async (model) => {
    probes.push([engine, model]);
    return { model, success: true, downloaded: true };
  };
  browser.electronAPI.checkModelStatus = status("whisper");
  browser.electronAPI.checkParakeetModelStatus = status("parakeet");
  const { loadMeetingRecoveryCandidates } = await vite.ssrLoadModule(
    "/helpers/meetingRecoveryCandidates.ts"
  );
  const candidates = await loadMeetingRecoveryCandidates("tiny");
  assert.deepEqual(
    candidates.slice(0, 2).map((candidate) => [candidate.modelId, candidate.usedForDictation]),
    [
      ["tiny", false],
      [NEMOTRON, true],
    ]
  );
  assert.deepEqual(probes.sort(), [
    ["parakeet", NEMOTRON],
    ["whisper", "tiny"],
  ]);
  assert.ok(await checkCandidate("nvidia", NEMOTRON));
  assert.ok(await checkCandidate("whisper", "tiny"));
  probes.length = 0;
  await loadMeetingRecoveryCandidates(NEMOTRON);
  assert.deepEqual(probes, [["parakeet", NEMOTRON]], "the same saved model is checked once");
  probes.length = 0;
  settings.setState({ preferredLanguage: "de" });
  assert.equal(
    (await loadMeetingRecoveryCandidates("unknown-model")).some(
      (candidate) => candidate.modelId === NEMOTRON
    ),
    false
  );
  assert.deepEqual(probes, [], "unknown or unsuitable models are never queried");
});
