const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

test("suppressed automatic requests finish once without restoring layout; only hotkey bypasses", async () => {
  const { handleMeetingRecordingRequest } =
    await import("../../src/helpers/meetingRecordingRequest.ts");
  for (const trigger of [undefined, "calendar-join", "manual", "future", "hotkey"]) {
    const calls = [];
    await handleMeetingRecordingRequest({
      args: { noteId: 1, noteTitle: "Meeting", folderId: null, autoEndEligible: true },
      trigger,
      canAutoStart: () => false,
      startRecording: async () => {
        calls.push("record");
        return true;
      },
      restoreFromMeetingMode: () => calls.push("restore"),
      onSuppressed: () => calls.push("note-only"),
      onHandled: () => calls.push("handled"),
    });
    assert.deepEqual(
      calls,
      trigger === "hotkey" ? ["handled", "record"] : ["handled", "note-only"]
    );
  }
});

test("policy refusal during preparation cannot replay or restore an automatic request", async () => {
  const { handleMeetingRecordingRequest } =
    await import("../../src/helpers/meetingRecordingRequest.ts");
  let allowed = true;
  const calls = [];
  await handleMeetingRecordingRequest({
    args: { noteId: 1, noteTitle: "Meeting", folderId: null, autoEndEligible: true },
    canAutoStart: () => allowed,
    startRecording: async (args) => {
      allowed = false;
      assert.equal(args.canAutoStart(), false);
      allowed = true;
      assert.equal(args.canAutoStart(), false);
      return false;
    },
    restoreFromMeetingMode: () => calls.push("restore"),
    onSuppressed: () => calls.push("note-only"),
    onHandled: () => calls.push("handled"),
  });
  assert.deepEqual(calls, ["handled", "note-only"]);
});

test("a request refused for another note's recording keeps that recording's layout", async () => {
  const { handleMeetingRecordingRequest } =
    await import("../../src/helpers/meetingRecordingRequest.ts");
  for (const trigger of [undefined, "calendar-join", "hotkey"]) {
    const calls = [];
    await handleMeetingRecordingRequest({
      args: { noteId: 2, noteTitle: "Meeting", folderId: null, autoEndEligible: true },
      trigger,
      canAutoStart: () => true,
      startRecording: async () => "busy",
      restoreFromMeetingMode: () => calls.push("restore"),
      onSuppressed: () => calls.push("note-only"),
      onHandled: () => calls.push("handled"),
    });
    assert.deepEqual(calls, ["handled", "note-only"]);
  }
});

test("policy refusals release the note session and hotkey cancellations restore layout", async () => {
  const { handleMeetingRecordingRequest } =
    await import("../../src/helpers/meetingRecordingRequest.ts");
  for (const [trigger, result, expected] of [
    [undefined, false, ["handled", "restore", "note-only"]],
    ["hotkey", false, ["handled", "restore", "note-only"]],
    ["hotkey", "cancelled", ["handled", "restore", "note-only"]],
    ["calendar-join", "cancelled", ["handled", "note-only"]],
  ]) {
    const calls = [];
    await handleMeetingRecordingRequest({
      args: { noteId: 3, noteTitle: "Meeting", folderId: null, autoEndEligible: true },
      trigger,
      startRecording: async () => result,
      restoreFromMeetingMode: () => calls.push("restore"),
      onSuppressed: () => calls.push("note-only"),
      onHandled: () => calls.push("handled"),
    });
    assert.deepEqual(calls, expected, `${String(trigger)}:${String(result)}`);
  }
});

function loadMeetingDetectionEngine() {
  const originalLoad = Module._load;
  Module._load = function loadWithMeetingMocks(request, parent, isMain) {
    if (request === "electron") {
      return { shell: { openExternal: async () => {} } };
    }
    if (request === "./windowBroadcast") {
      return { broadcastToWindows() {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const modulePath = require.resolve("../../src/helpers/meetingDetectionEngine");
    delete require.cache[modulePath];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

const blockedMeetingPolicy = {
  version: 1,
  transcription: { allowedModes: [], allowedByokProviders: [] },
  llm: {
    allowedModes: ["openwhispr"],
    allowedByokProviders: [],
    allowedEnterpriseProviders: [],
  },
  features: { agentEnabled: false, webSearchEnabled: false },
  sharing: { externalLinkSharing: "disabled" },
  dataRetention: {
    audioRetentionMaxDays: null,
    localHistoryMode: "user_choice",
    cloudBackupAllowed: false,
  },
  minAppVersion: null,
};

test("a policy-rejected automatic meeting start consumes the request and restores manager mode", async (t) => {
  const MeetingDetectionEngine = loadMeetingDetectionEngine();
  const reminderScheduler = { getActiveMeetingState: () => ({}) };
  const processDetector = new EventEmitter();
  const audioDetector = Object.assign(new EventEmitter(), {
    resetPrompt() {},
    setUserRecording() {},
  });
  let navigationRequest = null;
  const windowManager = {
    notificationPrefs: {},
    queueMeetingNoteNavigation: async (request) => {
      navigationRequest = request;
    },
  };
  const databaseManager = {
    getActiveEvents: () => [],
    saveNote: () => ({ note: { id: 41, title: "New note" } }),
    getMeetingsFolder: () => ({ id: 7 }),
  };
  const engine = new MeetingDetectionEngine(
    reminderScheduler,
    processDetector,
    audioDetector,
    windowManager,
    databaseManager
  );

  await engine.startManualMeeting();
  assert.equal(engine._meetingModeActive, true);
  assert.deepEqual(
    { noteId: navigationRequest.noteId, folderId: navigationRequest.folderId },
    { noteId: 41, folderId: 7 }
  );

  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-policy-test-",
  });

  const { handleMeetingRecordingRequest } = await vite.ssrLoadModule(
    "/helpers/meetingRecordingRequest.ts"
  );
  const { startRecording, useMeetingRecordingStore } = await vite.ssrLoadModule(
    "/stores/meetingRecordingStore.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.8.1",
    policy: blockedMeetingPolicy,
  });

  const lifecycle = [];
  await handleMeetingRecordingRequest({
    args: {
      noteId: navigationRequest.noteId,
      noteTitle: "New note",
      folderId: navigationRequest.folderId,
    },
    startRecording,
    restoreFromMeetingMode: async () => {
      lifecycle.push("restored");
      engine.setMeetingModeActive(false);
    },
    onHandled: () => lifecycle.push("handled"),
  });

  assert.equal(engine._meetingModeActive, false);
  assert.deepEqual(lifecycle, ["handled", "restored"]);
  assert.equal(
    useMeetingRecordingStore.getState().error,
    "policyRestricted",
    "the store must hold the sentinel key so the mount can localize it"
  );

  const rejectionLifecycle = [];
  await assert.rejects(
    handleMeetingRecordingRequest({
      args: { noteId: 42, noteTitle: "New note", folderId: null },
      startRecording: async () => {
        throw new Error("start failed");
      },
      restoreFromMeetingMode: () => rejectionLifecycle.push("restored"),
      onHandled: () => rejectionLifecycle.push("handled"),
    }),
    /start failed/,
    "a failed start must still propagate its error"
  );
  assert.deepEqual(
    rejectionLifecycle,
    ["handled"],
    "a failed start must still clear the pending request so it is not re-attempted"
  );
});

test("a repeated policy denial re-notifies the toast effect", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-denial-test-",
  });

  const { startRecording, useMeetingRecordingStore } = await vite.ssrLoadModule(
    "/stores/meetingRecordingStore.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.8.1",
    policy: blockedMeetingPolicy,
  });

  assert.equal(await startRecording({ noteId: 1, noteTitle: "A", folderId: null }), false);
  const first = useMeetingRecordingStore.getState();
  assert.equal(first.error, "policyRestricted");

  assert.equal(await startRecording({ noteId: 1, noteTitle: "A", folderId: null }), false);
  assert.equal(
    useMeetingRecordingStore.getState().errorNonce,
    first.errorNonce + 1,
    "an identical repeated denial must still produce a distinct notification"
  );
});

for (const cancel of [false, true]) {
  test(`overlapping automatic joins each release their note when the pending start is ${cancel ? "cancelled" : "suppressed"}`, async (t) => {
    const MeetingDetectionEngine = loadMeetingDetectionEngine();
    const checking = Promise.withResolvers();
    const access = Promise.withResolvers();
    let allowed = true;
    let captures = 0;
    installMicCaptureGlobals(t);
    navigator.mediaDevices.getUserMedia = async () => {
      captures++;
      throw new Error("unexpected microphone capture");
    };
    installBrowserGlobals(t, {
      window: {
        electronAPI: {
          checkSystemAudioAccess: () => {
            checking.resolve();
            return access.promise;
          },
          meetingTranscriptionStart: async () => {
            captures++;
            throw new Error("unexpected main capture");
          },
        },
      },
    });
    const navigations = [];
    const shown = [];
    const engine = new MeetingDetectionEngine(
      { getActiveMeetingState: () => ({}) },
      Object.assign(new EventEmitter(), { stop() {} }),
      Object.assign(new EventEmitter(), { stop() {}, resetPrompt() {} }),
      {
        notificationPrefs: {},
        queueMeetingNoteNavigation: async (payload) => navigations.push(payload),
        showMeetingNotification: (payload) => shown.push(payload),
      },
      {
        getCalendarEventById: (id) => ({ id, summary: id }),
        getOwnNoteByCalendarEventId: (id) => ({ id: id === "first" ? 1 : 2, folder_id: 7 }),
      }
    );
    t.after(() => engine.stop());
    const vite = await createRendererServer(t, { cachePrefix: "meeting-overlapping-start-" });
    const { startRecording, stopRecording, useMeetingRecordingStore } = await vite.ssrLoadModule(
      "/stores/meetingRecordingStore.ts"
    );
    const { handleMeetingRecordingRequest } = await vite.ssrLoadModule(
      "/helpers/meetingRecordingRequest.ts"
    );
    const handled = [];
    const results = [];
    const request = (note) =>
      handleMeetingRecordingRequest({
        args: { noteId: note.noteId, noteTitle: "Meeting", folderId: 7, autoEndEligible: true },
        trigger: "calendar-join",
        canAutoStart: () => allowed,
        startRecording: async (args) => {
          const result = await startRecording(args);
          results.push(result);
          return result;
        },
        onSuppressed: () => engine.markMeetingNoteOnly(note.noteSessionId),
        onHandled: () => handled.push(note.noteSessionId),
        restoreFromMeetingMode: () => assert.fail("suppression must preserve the layout"),
      });
    await engine.joinCalendarMeeting("first");
    const first = request(navigations[0]);
    await checking.promise;
    await engine.joinCalendarMeeting("second");
    const second = request(navigations[1]);
    const stopping = cancel ? stopRecording() : null;
    if (!cancel) allowed = false;
    access.resolve({
      mode: "unsupported",
      strategy: "unsupported",
      status: "unsupported",
      granted: false,
    });
    await Promise.all([first, second, stopping]);
    assert.deepEqual(results, cancel ? ["cancelled", "cancelled"] : [false, false]);
    assert.equal(captures, 0);
    assert.equal(useMeetingRecordingStore.getState().isRecording, false);
    assert.equal(engine._meetingModeActive, false);
    assert.equal(engine._meetingNoteSession.id, navigations[1].noteSessionId);
    assert.equal(engine._meetingNoteSession.noteOnly, true);
    assert.deepEqual(new Set(handled), new Set(navigations.map((note) => note.noteSessionId)));
    assert.equal(handled.length, 2);
    engine.handleCalendarReminder({ id: "third", summary: "Third" });
    assert.equal(shown.length, 1, "a later meeting prompts with the second note still open");
  });
}

for (const cancel of [false, true]) {
  test(`${cancel ? "cancellation during microphone permission" : "suppression during microphone selection"} keeps the joined event's note identity`, async (t) => {
    const MeetingDetectionEngine = loadMeetingDetectionEngine();
    const selecting = Promise.withResolvers();
    const devices = Promise.withResolvers();
    const microphoneRequested = Promise.withResolvers();
    const permission = Promise.withResolvers();
    let allowed = true;
    let store;
    let request;
    t.after(async () => {
      devices.resolve([]);
      permission.resolve();
      await request;
      await store?.stopRecording();
    });
    installMicCaptureGlobals(t);
    const acquire = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async (...args) => {
      microphoneRequested.resolve();
      await permission.promise;
      return acquire(...args);
    };
    navigator.mediaDevices.enumerateDevices = () => {
      selecting.resolve();
      return devices.promise;
    };
    const navigations = [];
    const shown = [];
    const engine = new MeetingDetectionEngine(
      { getActiveMeetingState: () => ({}) },
      Object.assign(new EventEmitter(), { stop() {} }),
      Object.assign(new EventEmitter(), { start() {}, stop() {}, resetPrompt() {} }),
      {
        notificationPrefs: {},
        queueMeetingNoteNavigation: async (payload) => navigations.push(payload),
        showMeetingNotification: (payload) => shown.push(payload),
      },
      {
        getCalendarEventById: (id) => ({
          id,
          end_time: new Date(Date.now() + 60_000).toISOString(),
        }),
        getOwnNoteByCalendarEventId: () => ({ id: 1, folder_id: 7 }),
      }
    );
    t.after(() => engine.stop());
    engine.preferences.audioDetection = true;
    installBrowserGlobals(t, {
      window: {
        electronAPI: {
          checkSystemAudioAccess: async () => ({
            mode: "unsupported",
            strategy: "unsupported",
            status: "unsupported",
            granted: false,
          }),
          meetingTranscriptionStart: async (args) => {
            await engine.beginRecordingSession(args);
            return {
              success: true,
              systemAudioMode: "unsupported",
              systemAudioStrategy: "unsupported",
            };
          },
          meetingTranscriptionStop: async (id) => {
            engine.endRecordingSession(id);
            return { success: true };
          },
        },
      },
    });
    const vite = await createRendererServer(t, { cachePrefix: "meeting-note-selection-consent-" });
    store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
    const { handleMeetingRecordingRequest } = await vite.ssrLoadModule(
      "/helpers/meetingRecordingRequest.ts"
    );
    await engine.joinCalendarMeeting("joined");
    const note = navigations[0];
    request = handleMeetingRecordingRequest({
      args: { noteId: note.noteId, noteTitle: "Meeting", folderId: 7, autoEndEligible: true },
      trigger: "calendar-join",
      canAutoStart: () => allowed,
      startRecording: store.startRecording,
      onSuppressed: () => engine.markMeetingNoteOnly(note.noteSessionId),
      onHandled() {},
      restoreFromMeetingMode: () => assert.fail("suppression must preserve the layout"),
    });
    await selecting.promise;
    if (cancel) {
      devices.resolve([]);
      await microphoneRequested.promise;
    }
    const stopping = cancel ? store.stopRecording() : null;
    allowed = cancel;
    devices.resolve([]);
    permission.resolve();
    await request;
    await stopping;
    assert.equal(engine._meetingNoteSession?.id, note.noteSessionId);
    assert.equal(engine._meetingModeActive, false);
    engine.handleCalendarReminder({ id: "joined", summary: "Joined" });
    engine._handleDetection("audio", "sustained-audio", { attributed: true });
    assert.equal(shown.length, 0, "the note's own reminder and first call stay quiet");
    engine.handleCalendarReminder({ id: "next", summary: "Next" });
    assert.equal(shown.length, 1, "a later meeting still prompts");
  });
}

test("a suppressed request is consumed before delayed IPC so remount cannot replay it", async () => {
  const { handleMeetingRecordingRequest } =
    await import("../../src/helpers/meetingRecordingRequest.ts");
  const notification = Promise.withResolvers();
  let requestPending = true;
  let allowed = false;
  let captures = 0;
  const request = () =>
    handleMeetingRecordingRequest({
      args: { noteId: 1, noteTitle: "Meeting", folderId: null, autoEndEligible: true },
      canAutoStart: () => allowed,
      startRecording: async () => {
        captures++;
        return true;
      },
      onSuppressed: () => notification.promise,
      onHandled: () => {
        requestPending = false;
      },
      restoreFromMeetingMode: () => assert.fail("unexpected layout restoration"),
    });
  const pending = request();
  allowed = true;
  // A fresh view only receives the parent's still-pending request.
  if (requestPending) await request();
  notification.resolve();
  await pending;
  assert.equal(captures, 0);
});

test("another meeting can prompt and replace a background model chooser before capture", async (t) => {
  const MeetingDetectionEngine = loadMeetingDetectionEngine();
  const shown = [];
  const navigations = [];
  const engine = new MeetingDetectionEngine(
    { getActiveMeetingState: () => ({}) },
    Object.assign(new EventEmitter(), { stop() {} }),
    Object.assign(new EventEmitter(), { stop() {}, resetPrompt() {} }),
    {
      notificationPrefs: {},
      queueMeetingNoteNavigation: async (note) => navigations.push(note),
      showMeetingNotification: (notice) => shown.push(notice),
    },
    {
      getCalendarEventById: (id) => ({ id, end_time: new Date(Date.now() + 60_000).toISOString() }),
      getOwnNoteByCalendarEventId: (id) => ({ id: id === "first" ? 17 : 42, folder_id: 4 }),
    }
  );
  t.after(() => engine.stop());
  const api = {
    checkParakeetModelStatus: async () => ({ success: true, downloaded: false }),
    meetingNoteOpenedWithoutRecording: async (id) => engine.markMeetingNoteOnly(id),
  };
  installBrowserGlobals(t, { window: { electronAPI: api } });
  const vite = await createRendererServer(t, { cachePrefix: "meeting-pending-model-detection-" });
  const { startRecording, stopRecording } = await vite.ssrLoadModule(
    "/stores/meetingRecordingStore.ts"
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  useSettingsStore.setState({
    meetingTranscriptionMode: "local",
    meetingLocalTranscriptionProvider: "nvidia",
    meetingParakeetModel: "orukeet-v0.1.0",
  });
  t.after(() => stopRecording());
  const join = async (eventId) => {
    await engine.joinCalendarMeeting(eventId, "calendar-join", { startSource: "calendar-join" });
    const { noteId, noteSessionId, folderId, startSource } = navigations.at(-1);
    const waiting = Promise.withResolvers();
    const unsubscribe = recovery.useMeetingModelRecovery.subscribe(({ request }) => {
      if (request) waiting.resolve(request);
    });
    const result = startRecording({
      noteId,
      noteSessionId,
      folderId,
      startSource,
      autoEndEligible: true,
    });
    const request = await waiting.promise;
    unsubscribe();
    return { result, request };
  };
  const first = await join("first");
  assert.equal(first.request.background, true);
  engine.handleCalendarReminder({ id: "first", summary: "First meeting" });
  assert.equal(shown.length, 0, "the current note still suppresses its own event");
  engine.handleCalendarReminder({ id: "second", summary: "Next meeting" });
  assert.equal(shown.length, 1, "a pending model decision must allow an unrelated reminder");
  const second = await join("second");
  assert.equal(await first.result, "cancelled");
  recovery.answerMeetingModelRecovery(first.request.sessionId, { kind: "cancel" });
  assert.equal(
    recovery.useMeetingModelRecovery.getState().request.sessionId,
    second.request.sessionId
  );
  recovery.answerMeetingModelRecovery(second.request.sessionId, { kind: "cancel" });
  assert.equal(await second.result, "cancelled");
});
