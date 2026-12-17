const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

const removed = "orukeet-v0.1.0";
const installed = "nemotron-3.5-asr-streaming-0.6b";
const startArgs = { noteId: 17, noteTitle: "Standup", folderId: null, autoEndEligible: false };

async function setup(t) {
  const checked = Promise.withResolvers();
  const starts = [];
  let micRequests = 0;
  installMicCaptureGlobals(t);
  const acquire = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = (...args) => {
    micRequests++;
    return acquire(...args);
  };
  const api = {
    getSpaces: async () => [{ id: 1, kind: "private", workspace_id: null }],
    getNote: async (id) => ({
      id,
      title: "Standup",
      space_id: 1,
      folder_id: null,
      note_type: "meeting",
    }),
    checkParakeetModelStatus: async (model) => {
      checked.resolve();
      return { model, success: true, downloaded: model === installed };
    },
    checkParakeetInstallation: async () => ({ working: true, supported: true }),
    meetingTranscriptionStart: async (options) => {
      starts.push(options);
      return { success: false, error: "Test connection closed" };
    },
  };
  installBrowserGlobals(t, { window: { electronAPI: api } });
  const vite = await createRendererServer(t, { cachePrefix: "ow-meeting-model-recovery-" });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  useSettingsStore.setState({
    meetingTranscriptionMode: "local",
    meetingLocalTranscriptionProvider: "nvidia",
    meetingParakeetModel: removed,
    parakeetModel: installed,
    preferredLanguage: "en",
  });
  t.after(() => store.stopRecording());
  return { vite, store, starts, micRequests: () => micRequests, api, checked, useSettingsStore };
}

async function nextRequest(recovery) {
  const request = recovery.useMeetingModelRecovery.getState().request;
  if (request) return request;
  return new Promise((resolve) => {
    const unsubscribe = recovery.useMeetingModelRecovery.subscribe(({ request }) => {
      if (request) {
        unsubscribe();
        resolve(request);
      }
    });
  });
}

test("missing model pauses the original note before media or timer, then records with its confirmed replacement", async (t) => {
  const { vite, store, starts, micRequests, checked, useSettingsStore } = await setup(t);
  const starting = store.startRecording(startArgs);
  await Promise.race([starting, checked.promise]);
  assert.equal(starts.length, 0, "missing model never starts main");
  assert.equal(micRequests(), 0);
  assert.equal(store.useMeetingRecordingStore.getState().recordingStartedAt, null);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const request = await nextRequest(recovery);
  assert.equal(request.modelId, removed);
  const duplicate = store.startRecording(startArgs);
  recovery.answerMeetingModelRecovery(request.sessionId, {
    kind: "local",
    provider: "nvidia",
    modelId: installed,
  });
  await Promise.all([starting, duplicate]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].localModel, installed);
  assert.equal(starts[0].noteId, startArgs.noteId);
  assert.equal(useSettingsStore.getState().meetingParakeetModel, installed);
});

test("a later note supersedes a pending choice and a stale answer cannot start either note", async (t) => {
  const { vite, store, starts, micRequests } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const first = store.startRecording(startArgs);
  const previous = await nextRequest(recovery);
  const second = store.startRecording({ ...startArgs, noteId: 18, startSource: "calendar-join" });
  assert.equal(await first, "cancelled");
  const current = await nextRequest(recovery);
  assert.equal(current.background, true);
  recovery.answerMeetingModelRecovery(previous.sessionId, {
    kind: "local",
    provider: "nvidia",
    modelId: installed,
  });
  assert.equal(recovery.useMeetingModelRecovery.getState().request.sessionId, current.sessionId);
  await store.stopRecording();
  assert.equal(await second, "cancelled");
  assert.equal(recovery.useMeetingModelRecovery.getState().request, null);
  assert.equal(micRequests(), 0);
  assert.deepEqual(starts, []);
});

test("a model disappearing at native start returns to the chooser and releases capture", async (t) => {
  const { vite, store, api } = await setup(t);
  api.checkParakeetModelStatus = async (model) => ({ model, success: true, downloaded: true });
  let starts = 0;
  api.meetingTranscriptionStart = async () => {
    starts++;
    return { success: false, code: "MEETING_LOCAL_MODEL_MISSING" };
  };
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const starting = store.startRecording(startArgs);
  const request = await nextRequest(recovery);
  assert.equal(starts, 1);
  assert.equal(request.modelId, removed);
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(store.useMeetingRecordingStore.getState().recordingStartedAt, null);
  recovery.answerMeetingModelRecovery(request.sessionId, { kind: "cancel" });
  assert.equal(await starting, "cancelled");
});

for (const [modelId, currentProvider, statusMethod] of [
  [removed, "whisper", "checkParakeetModelStatus"],
  ["small", "nvidia", "checkModelStatus"],
]) {
  test(`a saved deletion of ${modelId} checks its own engine after a provider change`, async (t) => {
    const { vite, store, api, useSettingsStore } = await setup(t);
    useSettingsStore.setState({
      meetingRemovedLocalModel: modelId,
      meetingLocalTranscriptionProvider: currentProvider,
    });
    const unknownModel = async () => {
      throw new Error("Unknown model in this engine");
    };
    api.checkParakeetModelStatus = api.checkModelStatus = unknownModel;
    let downloaded = false;
    api[statusMethod] = async (model) => ({ model, success: true, downloaded });
    const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
    const starting = store.startRecording(startArgs);
    const first = await nextRequest(recovery);
    downloaded = true;
    recovery.answerMeetingModelRecovery(first.sessionId, { kind: "retry" });
    const retried = await nextRequest(recovery);
    recovery.answerMeetingModelRecovery(retried.sessionId, { kind: "cancel" });
    assert.equal(await starting, "cancelled");
    assert.equal(first.modelId, modelId);
    assert.equal(first.inventoryError, false, "the saved deletion is distinct from an I/O error");
    assert.equal(retried.modelAvailable, true, "Retry sees the reinstalled file");
  });
}

test("a saved unknown model can be replaced once the catalog settles", async (t) => {
  const { vite, store, api, useSettingsStore, micRequests } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const registry = await vite.ssrLoadModule("/models/registryData.js");
  const snapshot = registry.getRegistrySnapshot();
  const modelId = "model-from-previous-catalog";
  const catalog = { data: snapshot.data, manifestVersion: snapshot.manifestVersion + 1 };
  registry.replaceRegistryData({ ...catalog, pending: true });
  useSettingsStore.setState({ meetingParakeetModel: modelId });
  const nativeStatus = t.mock.fn(async () => {
    throw new Error("Invalid Parakeet model");
  });
  api.checkParakeetModelStatus = nativeStatus;

  const starting = store.startRecording(startArgs);
  const pending = await nextRequest(recovery);
  registry.replaceRegistryData({ ...catalog, pending: false });
  recovery.answerMeetingModelRecovery(pending.sessionId, { kind: "retry" });
  const settled = await nextRequest(recovery);
  recovery.answerMeetingModelRecovery(settled.sessionId, { kind: "cancel" });
  assert.equal(await starting, "cancelled");
  assert.equal(pending.inventoryError, true, "an incomplete catalog offers Retry");
  assert.equal(
    settled.inventoryError,
    false,
    "a settled catalog knows the saved ID is unavailable"
  );
  assert.equal(settled.modelId, modelId);
  assert.equal(nativeStatus.mock.callCount(), 0, "native status accepts only registered models");
  assert.equal(useSettingsStore.getState().meetingParakeetModel, modelId);
  assert.equal(micRequests(), 0);
});

test("an unreadable inventory can be retried", async (t) => {
  const { vite, store, starts, micRequests, api } = await setup(t);
  api.checkParakeetModelStatus = async () => {
    throw new Error("unreadable");
  };
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const starting = store.startRecording(startArgs);
  const request = await nextRequest(recovery);
  assert.equal(request.inventoryError, true);
  recovery.answerMeetingModelRecovery(request.sessionId, { kind: "retry" });
  const unreadable = await nextRequest(recovery);
  assert.equal(unreadable.inventoryError, true, "Retry verifies the exact file again");
  api.checkParakeetModelStatus = async (model) => ({ model, downloaded: true, success: true });
  recovery.answerMeetingModelRecovery(unreadable.sessionId, { kind: "retry" });
  const refreshed = await nextRequest(recovery);
  assert.equal(refreshed.inventoryError, false);
  assert.equal(refreshed.modelAvailable, true, "a recovered file can be chosen explicitly");
  recovery.answerMeetingModelRecovery(refreshed.sessionId, { kind: "cancel" });
  assert.equal(await starting, "cancelled");
  assert.equal(micRequests(), 0);
  assert.deepEqual(starts, []);
});

test("valid legacy inheritance works, while a missing default and an explicitly removed model prompt", async (t) => {
  const { vite, store, starts, useSettingsStore } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  useSettingsStore.setState({ meetingParakeetModel: "" });
  await store.startRecording(startArgs);
  assert.equal(starts[0].localModel, installed);
  useSettingsStore.setState({ parakeetModel: "" });
  const missingDefault = store.startRecording(startArgs);
  let request = await nextRequest(recovery);
  assert.equal(request.modelId, "parakeet-tdt-0.6b-v3");
  recovery.answerMeetingModelRecovery(request.sessionId, { kind: "cancel" });
  await missingDefault;
  useSettingsStore.setState({ meetingRemovedLocalModel: removed, parakeetModel: installed });
  const afterDeletion = store.startRecording(startArgs);
  request = await nextRequest(recovery);
  assert.equal(request.modelId, removed);
  recovery.answerMeetingModelRecovery(request.sessionId, { kind: "cancel" });
  await afterDeletion;
  assert.equal(starts.length, 1);
});

test("a newer note wins while a failed native model start is releasing its session", async (t) => {
  const { vite, store, starts, api } = await setup(t);
  const stopping = Promise.withResolvers();
  const release = Promise.withResolvers();
  api.checkParakeetModelStatus = async (model) => ({ model, success: true, downloaded: true });
  api.meetingTranscriptionStart = async (options) => {
    starts.push(options);
    return options.noteId === startArgs.noteId
      ? { success: false, code: "MEETING_LOCAL_MODEL_MISSING" }
      : { success: false, error: "Test connection closed" };
  };
  api.meetingTranscriptionStop = async () => {
    stopping.resolve();
    await release.promise;
    return { success: true };
  };
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const first = store.startRecording(startArgs);
  await stopping.promise;
  const second = store.startRecording({ ...startArgs, noteId: 42 });
  release.resolve();
  await second;
  const oldRequest = recovery.useMeetingModelRecovery.getState().request;
  if (oldRequest) recovery.answerMeetingModelRecovery(oldRequest.sessionId, { kind: "cancel" });
  assert.deepEqual(
    starts.map(({ noteId }) => noteId),
    [17, 42],
    "native retry never supersedes newer user intent"
  );
  assert.equal(await first, "cancelled");
});

test("a microphone granted while a failed model is releasing never belongs to the chooser", async (t) => {
  const { vite, store, api } = await setup(t);
  const permission = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const finishStop = Promise.withResolvers();
  const stopTrack = t.mock.fn();
  navigator.mediaDevices.getUserMedia = () => {
    requested.resolve();
    return permission.promise;
  };
  api.checkParakeetModelStatus = async (model) => ({ model, success: true, downloaded: true });
  api.meetingTranscriptionStart = async () => {
    await requested.promise;
    return { success: false, code: "MEETING_LOCAL_MODEL_MISSING" };
  };
  api.meetingTranscriptionStop = async () => {
    releasing.resolve();
    await finishStop.promise;
    return { success: true };
  };
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const starting = store.startRecording(startArgs);
  await releasing.promise;
  permission.resolve({ getTracks: () => [{ stop: stopTrack }], getAudioTracks: () => [] });
  await new Promise((resolve) => setImmediate(resolve));
  finishStop.resolve();
  const request = await nextRequest(recovery);
  recovery.answerMeetingModelRecovery(request.sessionId, { kind: "cancel" });
  await starting;
  assert.equal(stopTrack.mock.callCount(), 1, "late microphone grant was discarded");
});

test("Record in the same note brings a background recovery to the foreground", async (t) => {
  const { vite, store, api, micRequests } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  for (const duringLookup of [false, true]) {
    const reading = Promise.withResolvers();
    const answer = Promise.withResolvers();
    api.checkParakeetModelStatus = async (model) => {
      reading.resolve();
      if (duringLookup) await answer.promise;
      return { model, success: true, downloaded: false };
    };
    const detected = store.startRecording({ ...startArgs, startSource: "calendar-join" });
    await reading.promise;
    if (!duringLookup) assert.equal((await nextRequest(recovery)).background, true);
    const explicit = store.startRecording({ ...startArgs, startSource: "record-button" });
    answer.resolve();
    const request = await nextRequest(recovery);
    recovery.answerMeetingModelRecovery(request.sessionId, { kind: "cancel" });
    await Promise.all([detected, explicit]);
    assert.equal(request.background, false);
    assert.equal(micRequests(), 0);
  }
});

test("recovery resumes from the transcript currently saved in the original note", async (t) => {
  const { vite, store, api } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  const earlier = { text: "Earlier", source: "system", speaker: "speaker_0", timestamp: 1 };
  let transcript = JSON.stringify([earlier]);
  const checking = Promise.withResolvers();
  const checked = Promise.withResolvers();
  api.checkParakeetInstallation = async () => {
    checking.resolve();
    await checked.promise;
    return { working: true, supported: true };
  };
  api.getNote = async (id) => ({ id, title: "Renamed", space_id: 1, folder_id: 4, transcript });
  api.updateNote = async (_id, changes) => {
    transcript = changes.transcript;
    return { success: true };
  };
  api.meetingTranscriptionStart = async () => ({
    success: true,
    systemAudioMode: "unsupported",
    systemAudioStrategy: "unsupported",
  });
  const start = store.startRecording({
    ...startArgs,
    startSource: "calendar-join",
    seedSegments: [{ ...earlier, id: "initial" }],
  });
  const request = await nextRequest(recovery);
  recovery.answerMeetingModelRecovery(request.sessionId, {
    kind: "local",
    provider: "nvidia",
    modelId: installed,
  });
  await checking.promise;
  transcript = JSON.stringify([{ ...earlier, speakerName: "Alice", speakerLocked: true }]);
  checked.resolve();
  assert.equal(await start, true);
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, true);
  await store.stopRecording();
  const [saved] = JSON.parse(transcript);
  assert.equal(saved.speakerName, "Alice");
  assert.equal(saved.speakerLocked, true);
});

test("a note removed while the chooser is open cannot start capture", async (t) => {
  const { vite, store, starts, micRequests, api } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  for (const note of [null, { id: startArgs.noteId, deleted_at: "2026-11-30" }]) {
    const start = store.startRecording(startArgs);
    const request = await nextRequest(recovery);
    api.getNote = async () => note;
    recovery.answerMeetingModelRecovery(request.sessionId, {
      kind: "local",
      provider: "nvidia",
      modelId: installed,
    });
    assert.equal(await start, "cancelled");
    assert.equal(micRequests(), 0);
    assert.deepEqual(starts, []);
  }
});

test("a failed note reload reports the read error without starting", async (t) => {
  const { vite, store, starts, micRequests, api } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  api.getNote = async () => {
    throw new Error("Could not read the note");
  };
  const start = store.startRecording({ ...startArgs, startSource: "calendar-join" });
  const request = await nextRequest(recovery);
  recovery.answerMeetingModelRecovery(request.sessionId, {
    kind: "local",
    provider: "nvidia",
    modelId: installed,
  });
  assert.equal(await start, "cancelled");
  assert.equal(store.useMeetingRecordingStore.getState().error, "Could not read the note");
  assert.equal(micRequests(), 0);
  assert.deepEqual(starts, []);
});

test("a later calendar Join releases the newest detector session while model recovery waits", async (t) => {
  const { vite, store, api, micRequests } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  for (const duringLookup of [false, true]) {
    const checking = Promise.withResolvers();
    const checked = Promise.withResolvers();
    const released = [];
    api.meetingNoteOpenedWithoutRecording = async (id) => released.push(id);
    api.checkParakeetModelStatus = async () => {
      checking.resolve();
      if (duringLookup) await checked.promise;
      return { success: true, downloaded: false };
    };
    const join = (noteSessionId) =>
      store.startRecording({ ...startArgs, startSource: "calendar-join", noteSessionId });
    const first = join("first");
    await checking.promise;
    if (!duringLookup) await nextRequest(recovery);
    const second = join("second");
    checked.resolve();
    const request = await nextRequest(recovery);
    recovery.answerMeetingModelRecovery(request.sessionId, { kind: "cancel" });
    await Promise.all([first, second]);
    assert.ok(released.includes("second"), "the current detector resumes unrelated reminders");
    assert.equal(micRequests(), 0);
  }
});

test("an explicit Record uses manual consent after automatic recording is disabled", async (t) => {
  const { vite, store, starts } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  let automatic = true;
  const detected = store.startRecording({
    ...startArgs,
    startSource: "calendar-join",
    canAutoStart: () => automatic,
  });
  await nextRequest(recovery);
  automatic = false;
  const manual = store.startRecording({ ...startArgs, startSource: "record-button" });
  const request = await nextRequest(recovery);
  assert.equal(request.background, false);
  recovery.answerMeetingModelRecovery(request.sessionId, {
    kind: "local",
    provider: "nvidia",
    modelId: installed,
  });
  await Promise.all([detected, manual]);
  assert.deepEqual(
    starts.map(({ startSource }) => startSource),
    ["record-button"]
  );
});

for (const mode of ["local", "self-hosted"]) {
  test(`an explicit Record uses the newly configured ${mode} route after a background request`, async (t) => {
    const { vite, store, starts, useSettingsStore } = await setup(t);
    const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
    const detected = store.startRecording({ ...startArgs, startSource: "calendar-join" });
    await nextRequest(recovery);
    useSettingsStore.setState({
      meetingTranscriptionMode: mode,
      meetingParakeetModel: installed,
      meetingRemoteTranscriptionUrl: "https://stt.example.test",
    });
    const manual = store.startRecording({ ...startArgs, startSource: "record-button" });
    // Drain the local IPC mocks, then dismiss any stale chooser so a regression fails promptly.
    await new Promise((resolve) => setImmediate(resolve));
    const stale = recovery.useMeetingModelRecovery.getState().request;
    if (stale) recovery.answerMeetingModelRecovery(stale.sessionId, { kind: "cancel" });
    await Promise.all([detected, manual]);
    assert.equal(stale, null);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].startSource, "record-button");
    if (mode === "local") assert.equal(starts[0].localModel, installed);
    else assert.equal(starts[0].mode, mode);
  });
}

test("manual Record takes over an automatic resume while its saved transcript is loading", async (t) => {
  const { store, starts, api, micRequests, useSettingsStore } = await setup(t);
  useSettingsStore.setState({ meetingParakeetModel: installed });
  store.useMeetingRecordingStore.setState({ recordingNoteId: startArgs.noteId });
  const reading = Promise.withResolvers();
  const finishRead = Promise.withResolvers();
  const getNote = api.getNote;
  api.getNote = async (id) => {
    api.getNote = getNote;
    reading.resolve();
    await finishRead.promise;
    return getNote(id);
  };

  const args = { ...startArgs, noteTranscript: "Earlier transcript" };
  let automatic = true;
  const detected = store.startRecording({
    ...args,
    startSource: "calendar-join",
    canAutoStart: () => automatic,
  });
  await reading.promise;
  automatic = false;
  const manual = store.startRecording({ ...args, startSource: "record-button" });
  assert.equal(micRequests(), 0);
  finishRead.resolve();
  assert.deepEqual(await Promise.all([detected, manual]), [true, true]);
  assert.deepEqual(
    starts.map(({ startSource }) => startSource),
    ["record-button"]
  );
});

test("a mid-start local model failure offers recovery and records with the chosen replacement", async (t) => {
  const { vite, store, api, starts } = await setup(t);
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  api.checkParakeetModelStatus = async (model) => ({ model, success: true, downloaded: true });
  api.meetingTranscriptionStart = async (options) => {
    starts.push(options);
    if (starts.length === 1) return { success: false, code: "MEETING_LOCAL_MODEL_MISSING" };
    return { success: false, error: "Test connection closed" };
  };

  const starting = store.startRecording(startArgs);
  const request = await nextRequest(recovery);
  assert.equal(request.modelId, removed);
  recovery.answerMeetingModelRecovery(request.sessionId, {
    kind: "local",
    provider: "nvidia",
    modelId: installed,
  });
  await starting;
  assert.equal(recovery.useMeetingModelRecovery.getState().request, null);
  assert.equal(starts.length, 2);
  assert.equal(starts[0].localModel, removed);
  assert.equal(starts[1].localModel, installed);
});
