const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Registers the real handler closures against a fake `this` (the scaffolding
// from granolaImportIpc.test.js) so the sync-notification-preferences adapter
// runs its real code path into a recording meeting detection engine.
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }

    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

const applied = [];
let target;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  // Mirrors the constructor's initial detector-gating state.
  target = {
    meetingProcessDetection: true,
    windowManager: { notificationPrefs: {} },
    meetingDetectionEngine: { setPreferences: (prefs) => applied.push(prefs) },
  };
  Ctor.prototype.setupHandlers.call(
    withDevicePolicy(
      new Proxy(target, {
        get: (value, property) => (property in value ? value[property] : anything()),
      })
    )
  );
});

test.after(() => {
  Module._load = originalLoad;
});

const sync = (prefs) => handlers.get("sync-notification-preferences")({}, prefs);

const ENABLED_SNAPSHOT = {
  notificationsEnabled: true,
  notifyMeetingDetection: true,
  notifyCalendarReminders: true,
  meetingProcessDetection: true,
};

test("the saved snapshot drives both detectors", async () => {
  applied.length = 0;
  await sync({ ...ENABLED_SNAPSHOT, meetingProcessDetection: false });
  assert.equal(target.meetingProcessDetection, false);
  assert.deepEqual(applied, [{ audioDetection: true, processDetection: false }]);

  applied.length = 0;
  await sync(ENABLED_SNAPSHOT);
  assert.deepEqual(applied, [{ audioDetection: true, processDetection: true }]);

  applied.length = 0;
  await sync({ ...ENABLED_SNAPSHOT, notifyMeetingDetection: false });
  assert.deepEqual(applied, [{ audioDetection: false, processDetection: false }]);
});

test("a partial update re-derives from the retained state", async () => {
  await sync(ENABLED_SNAPSHOT);
  applied.length = 0;
  await sync({ notificationsEnabled: false });
  assert.deepEqual(applied, [{ audioDetection: false, processDetection: false }]);
  assert.equal(target.windowManager.notificationPrefs.notifyMeetingDetection, true);
});

test("a non-object payload is rejected without touching the detectors", async () => {
  applied.length = 0;
  assert.deepEqual(await sync(null), { success: false, error: "Invalid preferences" });
  assert.deepEqual(applied, []);
});

test("the ignored-app list reaches the engine as app ids", async () => {
  const ignored = [];
  target.meetingDetectionEngine.setIgnoredApps = (appIds) => ignored.push(appIds);
  await sync({
    meetingDetectionIgnoredApps: [{ id: "orca.exe", name: "Orca" }, { name: "no id" }],
  });
  assert.deepEqual(ignored, [["orca.exe"]]);
});

test("the quiet limit reaches the engine only when it is sent", async () => {
  const limits = [];
  target.meetingDetectionEngine.setQuietStopMinutes = (minutes) => limits.push(minutes);
  await sync({ recordingQuietStopMinutes: 5 });
  await sync({ recordingQuietStopMinutes: "5" });
  await sync(ENABLED_SNAPSHOT);
  assert.deepEqual(limits, [5]);
});

test("disabled audio features refuse direct IPC calls before native, network or file work", async () => {
  const { createAudioFeaturePolicy } = require("../../src/helpers/audioFeaturePolicy");
  target._audioFeaturePolicy = createAudioFeaturePolicy({
    getPolicy: async () => ({
      success: true,
      managed: true,
      policy: { features: { meetingRecordingEnabled: false, audioUploadEnabled: false } },
    }),
  });
  for (const channel of [
    "meeting-transcription-prepare",
    "meeting-transcription-start",
    "start-manual-meeting",
    "select-audio-file",
    "download-url-audio",
    "transcribe-audio-file",
    "diarize-audio-file",
    "transcribe-audio-file-cloud",
    "transcribe-audio-file-byok",
  ]) {
    const result = await handlers.get(channel)({ sender: {} });
    assert.equal(result.success, false, channel);
    assert.equal(
      result.code,
      channel.includes("meeting")
        ? "POLICY_MEETING_RECORDING_DISABLED"
        : "POLICY_AUDIO_UPLOAD_DISABLED",
      channel
    );
  }
});

test("a refused notification Join still opens the meeting and refuses only the recording", async (t) => {
  const { createAudioFeaturePolicy } = require("../../src/helpers/audioFeaturePolicy");
  target._audioFeaturePolicy = createAudioFeaturePolicy({
    getPolicy: async () => ({
      success: true,
      managed: true,
      policy: { features: { meetingRecordingEnabled: false, audioUploadEnabled: true } },
    }),
  });
  const owner = { prompt: { detectionId: "calendar:event" } };
  const calls = [];
  target.meetingAuditLog = { recordingRefused: (entry) => calls.push(["refused", entry]) };
  t.after(() => {
    delete target.meetingAuditLog;
  });
  target.windowManager.captureMeetingNotificationOwner = () => owner;
  target.meetingDetectionEngine = {
    setPreferences: (prefs) => applied.push(prefs),
    openNotificationJoinUrl: (joined) => calls.push(["open", joined]),
    handleNotificationResponse: (_id, action) => {
      calls.push([action]);
      return { success: true, value: null };
    },
  };
  const respond = (action) =>
    handlers.get("meeting-notification-respond")({ sender: {} }, "calendar:event", action, {});

  const joined = await respond("join");
  assert.equal(joined.code, "POLICY_MEETING_RECORDING_DISABLED");
  assert.deepEqual(calls, [
    ["open", owner],
    [
      "refused",
      { noteId: undefined, trigger: "prompt", reason: "POLICY_MEETING_RECORDING_DISABLED" },
    ],
  ]);

  // A join-only card's Join records nothing, so the policy has no say in it.
  calls.length = 0;
  assert.equal((await respond("open")).success, true);
  assert.deepEqual(calls, [["open"]]);

  // Ignoring the app that raised the prompt records nothing either.
  calls.length = 0;
  assert.equal((await respond("ignore")).success, true);
  assert.deepEqual(calls, [["ignore"]]);
});

test("a refused calendar Join reports the refusal to the panel that asked", async () => {
  const refusal = { success: false, code: "POLICY_MEETING_RECORDING_DISABLED", error: "off" };
  let next = refusal;
  target.meetingDetectionEngine = {
    setPreferences: (prefs) => applied.push(prefs),
    joinCalendarMeeting: async () => next,
  };
  const join = () => handlers.get("join-calendar-meeting")({ sender: {} }, "event-1");
  assert.deepEqual(await join(), refusal);
  next = undefined;
  assert.deepEqual(await join(), { success: true });
});
