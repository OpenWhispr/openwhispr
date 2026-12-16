const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const enginePath = require.resolve("../../src/helpers/meetingDetectionEngine");
const originalLoad = Module._load;
const openedUrls = [];

function loadEngine() {
  delete require.cache[enginePath];

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return { shell: { openExternal: async (url) => openedUrls.push(url) } };
    }
    if (request === "./externalUrlOpener") {
      return { openExternalUrl: async (url) => openedUrls.push(url) };
    }
    if (request === "./debugLogger") {
      return { info() {}, warn() {}, debug() {}, error() {} };
    }
    if (request === "./windowBroadcast") {
      return { broadcastToWindows() {} };
    }
    // ESM module; the app loads it through a transpiling loader.
    if (request === "./meetingJoinUrl") {
      return { getMeetingJoinUrl: (event) => event?.hangout_link ?? null };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(enginePath);
  } finally {
    Module._load = originalLoad;
  }
}

function createEngine(engineOptions) {
  const MeetingDetectionEngine = loadEngine();

  const reminderScheduler = {
    getActiveMeetingState: () => ({ activeMeeting: null, activeEvents: [], upcomingEvents: [] }),
  };
  const processDetector = new EventEmitter();
  processDetector.running = false;
  processDetector.start = () => {
    processDetector.running = true;
  };
  processDetector.stop = () => {
    processDetector.running = false;
  };

  const audioDetector = new EventEmitter();
  audioDetector.dismissals = 0;
  audioDetector.dismiss = () => audioDetector.dismissals++;
  audioDetector.resetPrompt = () => {};
  audioDetector.releases = 0;
  audioDetector.releasePrompt = () => audioDetector.releases++;
  audioDetector.getExternalMicState = () => ({ reliable: true, externalMicActive: true });
  audioDetector.setUserRecording = () => {};
  audioDetector.setMicWarmHold = () => {};
  audioDetector.meetingAppNotifications = 0;
  audioDetector.notifyMeetingAppsChanged = () => audioDetector.meetingAppNotifications++;
  audioDetector.ignoredApps = null;
  audioDetector.setIgnoredApps = (appIds) => {
    audioDetector.ignoredApps = appIds;
  };
  audioDetector.running = false;
  audioDetector.start = () => {
    audioDetector.running = true;
  };
  audioDetector.stop = () => {
    audioDetector.running = false;
  };

  const shown = [];
  const meetingNavigations = [];
  const noteNavigations = [];
  const refusals = [];
  const switches = [];
  const windowManager = {
    notificationPrefs: {},
    showMeetingNotification: (data) => shown.push(data),
    dismissMeetingNotification: () => {},
    queueMeetingNoteNavigation: async (payload) => meetingNavigations.push(payload),
    queueNoteNavigation: async (payload) => noteNavigations.push(payload),
    sendMeetingStartRefused: (code) => refusals.push(code),
    sendMeetingRecordingSwitched: (title) => switches.push(title),
  };

  const engine = new MeetingDetectionEngine(
    reminderScheduler,
    processDetector,
    audioDetector,
    windowManager,
    {},
    engineOptions
  );

  return {
    engine,
    audioDetector,
    processDetector,
    windowManager,
    shown,
    meetingNavigations,
    noteNavigations,
    refusals,
    switches,
  };
}

// Answers a stop request the way the recording renderer does: main ends the
// session, which lets a start for another meeting go ahead.
function stoppingRenderer(engine) {
  const requests = [];
  return {
    requests,
    isDestroyed: () => false,
    send: (channel, payload) => {
      requests.push([channel, payload]);
      setImmediate(() => engine.endRecordingSession(payload.sessionId));
    },
  };
}

test("an unanswered audio prompt expires without cooling down the mic detector", () => {
  const { engine, audioDetector, shown } = createEngine();

  engine.setPreferences({ audioDetection: true, processDetection: true });
  audioDetector.emit("sustained-audio-detected", { durationMs: 2000, detectedAt: 0 });
  assert.equal(shown.length, 1, "the detection must reach the overlay");

  engine.handleNotificationTimeout();

  assert.equal(audioDetector.dismissals, 0, "a timeout is not a decline; no cooldown may start");
  assert.equal(engine.activeDetections.size, 0, "expired detections must be cleared");
});

test("explicitly dismissing an audio prompt still starts the mic cooldown", async () => {
  const { engine, audioDetector, shown } = createEngine();

  engine.setPreferences({ audioDetection: true, processDetection: true });
  audioDetector.emit("sustained-audio-detected", { durationMs: 2000, detectedAt: 0 });
  const owner = { prompt: shown[0], detection: engine.activeDetections.get(shown[0].detectionId) };
  await engine.handleNotificationResponse(shown[0].detectionId, "dismiss", {}, owner);

  assert.equal(audioDetector.dismissals, 1, "an explicit decline must keep its cooldown");
});

test("ignoring the app behind an audio prompt closes it without a mic cooldown", async () => {
  const { engine, audioDetector, shown } = createEngine();
  const app = { id: "orca.exe", name: "Orca" };

  engine.setPreferences({ audioDetection: true, processDetection: true });
  audioDetector.emit("sustained-audio-detected", { durationMs: 2000, detectedAt: 0, apps: [app] });
  assert.deepEqual(shown[0].apps, [app], "the card must know which app to offer");
  // The card's "Don't ask for Orca": the list syncs, then the card answers.
  engine.setIgnoredApps(["orca.exe"]);
  assert.deepEqual(audioDetector.ignoredApps, ["orca.exe"]);
  const owner = { prompt: shown[0], detection: engine.activeDetections.get(shown[0].detectionId) };
  const result = await engine.handleNotificationResponse(shown[0].detectionId, "ignore", {}, owner);

  assert.equal(result.success, true);
  assert.equal(audioDetector.dismissals, 0, "a real meeting right after must still prompt");
  assert.equal(audioDetector.releases, 1, "a call held back by this prompt must get its own");
  assert.equal(engine.activeDetections.size, 0);
});

test("an audio prompt matched to a calendar event offers no app to ignore", () => {
  const { engine, audioDetector, shown } = createEngine();
  engine.reminderScheduler.getActiveMeetingState = () => ({
    activeMeeting: {
      id: "evt-1",
      summary: "Weekly standup",
      start_time: new Date(Date.now() - 60_000).toISOString(),
    },
    activeEvents: [],
    upcomingEvents: [],
  });

  engine.setPreferences({ audioDetection: true, processDetection: true });
  audioDetector.emit("sustained-audio-detected", {
    durationMs: 2000,
    detectedAt: 0,
    apps: [{ id: "orca.exe", name: "Orca" }],
  });

  assert.equal(shown[0].variant, "underway");
  assert.equal(shown[0].apps, undefined, "the calendar says this is a meeting");
});

test("an audio prompt from a browser or calling app offers no app to ignore", () => {
  const { engine, audioDetector, shown } = createEngine();

  engine.setPreferences({ audioDetection: true, processDetection: true });
  audioDetector.emit("sustained-audio-detected", {
    durationMs: 2000,
    detectedAt: 0,
    apps: [{ id: "google chrome", name: "Google Chrome" }],
  });
  engine.handleDetectionNotificationClosed(shown[0].detectionId);
  audioDetector.emit("sustained-audio-detected", {
    durationMs: 2000,
    detectedAt: 1,
    apps: [{ id: "zoom.us", name: "zoom.us" }],
  });

  assert.equal(shown.length, 2);
  assert.equal(shown[0].apps, undefined, "ignoring Chrome would silence every Meet call in it");
  assert.equal(shown[1].apps, undefined);
});

test("a detection card closed without a response allows the next prompt", () => {
  const { engine, audioDetector, shown } = createEngine();

  engine.setPreferences({ audioDetection: true, processDetection: true });
  audioDetector.emit("sustained-audio-detected", { durationMs: 2000, detectedAt: 0 });
  engine.handleDetectionNotificationClosed(shown[0].detectionId);
  audioDetector.emit("sustained-audio-detected", { durationMs: 4000, detectedAt: 1 });

  assert.equal(shown.length, 2);
});

test("a meeting app appearing asks the mic detector to re-evaluate unattributed activity", () => {
  const { audioDetector, processDetector, shown } = createEngine();

  processDetector.emit("meeting-process-detected", {
    processKey: "zoom",
    appName: "Zoom",
    detectedAt: 0,
  });

  assert.equal(audioDetector.meetingAppNotifications, 1);
  assert.equal(shown.length, 0, "a running meeting app alone stays context-only");
});

// The bare {} databaseManager is the assertion that no note was created: reaching
// the note path at all would throw on getActiveEvents.
test("a manual meeting start during a live recording surfaces that note, not a new one", async () => {
  const { engine, noteNavigations } = createEngine();
  engine._recordingSession = { sessionId: "s1", noteId: 42 };

  await engine.startManualMeeting();

  assert.deepEqual(noteNavigations, [{ noteId: 42, recordingSessionId: "s1" }]);
});

test("a live recording with no note id still blocks a second manual meeting", async () => {
  const { engine, noteNavigations } = createEngine();
  engine._recordingSession = { sessionId: "s2", noteId: null };

  await engine.startManualMeeting();

  assert.deepEqual(noteNavigations, []);
});

test("stopping the live recording asks its renderer to stop that session", () => {
  const { engine } = createEngine();
  const renderer = stoppingRenderer(engine);
  engine._recordingSession = { sessionId: "s3", noteId: 7, ownerWebContents: renderer };

  assert.equal(engine.hasActiveRecording(), true);
  assert.equal(engine.stopActiveRecording(), true);

  assert.deepEqual(renderer.requests, [["meeting-stop-requested", { sessionId: "s3" }]]);
});

test("stopping with no live recording, or with its window gone, does nothing", () => {
  const { engine } = createEngine();
  assert.equal(engine.hasActiveRecording(), false);
  assert.equal(engine.stopActiveRecording(), false);

  const requests = [];
  engine._recordingSession = {
    sessionId: "s4",
    noteId: 8,
    ownerWebContents: { isDestroyed: () => true, send: (...args) => requests.push(args) },
  };
  assert.equal(engine.stopActiveRecording(), false);
  assert.deepEqual(requests, []);
});

// Join & transcribe resumes only a note the user owns for the event: a
// teammate's synced note for the same invite never comes back from the lookup,
// so the join must create the user's own note rather than record into theirs.
function createJoinDatabase(ownNote) {
  const lookups = [];
  const saved = [];
  const databaseManager = {
    getCalendarEventById: (id) => ({ id, summary: "Weekly sync" }),
    getOwnNoteByCalendarEventId: (id) => {
      lookups.push(id);
      return ownNote;
    },
    getMeetingsFolder: () => ({ id: 7 }),
    saveNote: (title) => {
      saved.push(title);
      return { note: { id: 99, title, space_id: 1 } };
    },
    updateNote: (id, updates) => ({ note: { id, ...updates } }),
  };
  return { databaseManager, lookups, saved };
}

test("a note-only meeting releases detection at once without restoring layout", async () => {
  const { engine, meetingNavigations, shown, windowManager } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  windowManager.restoreFromMeetingMode = () => assert.fail("note-only cleanup changed layout");
  await engine.joinCalendarMeeting("event-1");
  const id = meetingNavigations[0].noteSessionId;
  assert.equal(typeof id, "string");
  assert.equal(engine._meetingModeActive, true);
  engine.markMeetingNoteOnly(id);
  assert.equal(engine._meetingModeActive, false);
  engine.handleCalendarReminder({ id: "next", summary: "Next" });
  assert.equal(shown.length, 1);
  engine.closeMeetingNote(id);
  assert.equal(engine._meetingNoteSession, null);
  engine.stop();
});

test("a note left open with no calendar event never silences later meetings", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, shown } = createEngine();
  engine.preferences.audioDetection = true;
  const id = engine._beginMeetingNoteSession(null);
  engine._meetingModeActive = true;
  engine.markMeetingNoteOnly(id);
  t.mock.timers.tick(3 * 24 * 60 * 60 * 1000);
  engine.handleCalendarReminder({ id: "tomorrow", summary: "Tomorrow" });
  assert.equal(shown.length, 1);
  engine.activeDetections.clear();
  engine._handleDetection("audio", "sustained-audio", { attributed: true });
  assert.equal(shown.length, 2);
  engine.stop();
});

test("the next meeting's reminder prompts while the last one's note-only event runs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations, shown } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(Date.now() + 60_000).toISOString(),
  });
  await engine.joinCalendarMeeting("current");
  engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
  engine.handleCalendarReminder({ id: "current", summary: "Current" });
  assert.equal(shown.length, 0, "the open note's own event does not prompt");
  engine.handleCalendarReminder({ id: "next", summary: "Next" });
  assert.equal(shown.length, 1);
  engine.stop();
});

test("a joined event's call is claimed once and a later call still prompts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations, shown } = createEngine();
  engine.preferences.audioDetection = true;
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(Date.now() + 60_000).toISOString(),
  });
  await engine.joinCalendarMeeting("event");
  engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
  engine._handleDetection("audio", "sustained-audio", { attributed: true });
  assert.equal(shown.length, 0, "the mic of the meeting just joined is not news");
  engine._handleDetection("audio", "sustained-audio", { attributed: true });
  assert.equal(shown.length, 1, "a second detection is a different call");
  engine.stop();
});

test("a joined event stops claiming detections once it ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations, shown } = createEngine();
  engine.preferences.audioDetection = true;
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(Date.now() + 1000).toISOString(),
  });
  await engine.joinCalendarMeeting("event");
  engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
  t.mock.timers.tick(1000);
  engine._handleDetection("audio", "sustained-audio", { attributed: true });
  assert.equal(shown.length, 1);
  engine.stop();
});

test("a stale close cannot release a newer meeting note", async () => {
  const { engine, meetingNavigations } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  await engine.joinCalendarMeeting("first");
  const first = meetingNavigations[0].noteSessionId;
  await engine.joinCalendarMeeting("second");
  const second = meetingNavigations[1].noteSessionId;
  engine.markMeetingNoteOnly(first);
  engine.closeMeetingNote(first);
  assert.equal(engine._meetingModeActive, true);
  assert.equal(engine._meetingNoteSession.id, second);
  engine.stop();
});

test("recording from a note-only meeting holds detection until Stop", async () => {
  const { engine, meetingNavigations, shown } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  let promptResets = 0;
  engine.audioActivityDetector.resetPrompt = () => (promptResets += 1);
  await engine.joinCalendarMeeting("event");
  const id = meetingNavigations[0].noteSessionId;
  engine.markMeetingNoteOnly(id);
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 41 });
  engine.closeMeetingNote(id);
  assert.equal(engine._meetingModeActive, true);
  assert.equal(engine._recordingSession.sessionId, "live");
  engine.handleCalendarReminder({ id: "during", summary: "During" });
  assert.equal(shown.length, 0);
  assert.equal(engine.endRecordingSession("live"), true);
  assert.equal(engine._meetingModeActive, false);
  assert.equal(promptResets, 1, "Stop releases the prompt identity as after an automatic start");
  engine.stop();
});

test("joining a calendar meeting resumes the user's own note for the event", async () => {
  const { engine, meetingNavigations } = createEngine();
  const db = createJoinDatabase({ id: 5, folder_id: 3 });
  engine.databaseManager = db.databaseManager;

  await engine.joinCalendarMeeting("event-1");

  assert.deepEqual(db.lookups, ["event-1"]);
  assert.deepEqual(db.saved, []);
  assert.equal(meetingNavigations.length, 1);
  assert.equal(meetingNavigations[0].noteId, 5);
  assert.equal(meetingNavigations[0].folderId, 3);
});

test("resuming a root meeting preserves its space and null folder", async () => {
  const { engine, meetingNavigations } = createEngine();
  const db = createJoinDatabase({ id: 5, space_id: 1, folder_id: null });
  engine.databaseManager = db.databaseManager;

  await engine.joinCalendarMeeting("event-1");

  assert.deepEqual(db.saved, []);
  assert.equal(meetingNavigations[0].spaceId, 1);
  assert.equal(meetingNavigations[0].folderId, null);
});

test("a joined meeting's new note tags the event's guests, keeps the user and skips rooms and declines", async () => {
  const { engine } = createEngine();
  const db = createJoinDatabase(null);
  const updates = [];
  const me = { email: "me@x.com", displayName: "Me", self: true };
  db.databaseManager.getCalendarEventById = (id) => ({
    id,
    summary: "Weekly sync",
    attendees: JSON.stringify([
      { email: "dana@x.com", displayName: "Dana", self: false },
      me,
      { email: "room@x.com", displayName: "Room 4", self: false, resource: true },
      { email: "kim@x.com", displayName: "Kim", responseStatus: "declined", self: false },
    ]),
  });
  db.databaseManager.updateNote = (id, update) => {
    updates.push(update);
    return { note: { id, ...update } };
  };
  engine.databaseManager = db.databaseManager;

  await engine.joinCalendarMeeting("event-1");

  assert.equal(updates.length, 1);
  assert.equal(updates[0].calendar_event_id, "event-1");
  assert.deepEqual(JSON.parse(updates[0].participants), [
    { email: "dana@x.com", displayName: "Dana", self: false, addedByEvent: "event-1" },
    me,
  ]);
});

test("joining a calendar meeting with no note of the user's own creates one", async () => {
  const { engine, meetingNavigations } = createEngine();
  const db = createJoinDatabase(null);
  engine.databaseManager = db.databaseManager;

  await engine.joinCalendarMeeting("event-1");

  assert.deepEqual(db.saved, ["Weekly sync"]);
  assert.equal(meetingNavigations.length, 1);
  assert.equal(meetingNavigations[0].noteId, 99);
  assert.equal(meetingNavigations[0].folderId, 7);
});

// A signed-out device, or an account whose defaults haven't arrived, has no
// Meetings folder; saveNote then files the note at the space root.
test("a meeting with no Meetings folder opens its note at the space root", async () => {
  const { engine, meetingNavigations } = createEngine();
  const db = createJoinDatabase(null);
  engine.databaseManager = {
    ...db.databaseManager,
    getMeetingsFolder: () => null,
    getActiveEvents: () => [],
  };

  await engine.startManualMeeting();
  await engine.joinCalendarMeeting("event-1");

  assert.deepEqual(
    meetingNavigations.map((navigation) => [
      navigation.noteId,
      navigation.spaceId,
      navigation.folderId,
    ]),
    [
      [99, 1, null],
      [99, 1, null],
    ]
  );
});

test("a manual meeting passes its options to whichever note it opens", async () => {
  // The meeting hotkey asks for an open panel to stay behind the call.
  const { engine, windowManager } = createEngine();
  const options = { activate: false };
  const received = [];
  windowManager.queueNoteNavigation = async (_payload, opts) => received.push(opts);
  windowManager.queueMeetingNoteNavigation = async (_payload, opts) => received.push(opts);

  engine._recordingSession = { sessionId: "s1", noteId: 42 };
  await engine.startManualMeeting(options);
  engine._recordingSession = null;

  const db = createJoinDatabase({ id: 5, folder_id: 3 });
  engine.databaseManager = { ...db.databaseManager, getActiveEvents: () => [{ id: "event-1" }] };
  await engine.startManualMeeting(options);
  engine.databaseManager = createJoinDatabase(null).databaseManager;
  await engine.joinCalendarMeeting("event-1", "hotkey", options);
  engine.databaseManager = {
    ...createJoinDatabase(null).databaseManager,
    getActiveEvents: () => [],
  };
  await engine.startManualMeeting(options);

  assert.deepEqual(received, [options, options, options, options]);
});

// With meeting recording off by policy, a manual start or a calendar join used to
// create an empty "meeting" note before the control panel refused to record.
test("a meeting start the org refuses creates no note and explains the refusal", async () => {
  const { engine, windowManager, meetingNavigations, noteNavigations } = createEngine();
  const refusal = { success: false, code: "POLICY_MEETING_RECORDING_DISABLED", error: "off" };
  const pillRefusals = [];
  windowManager.resolveMeetingRecordingRefusal = async () => refusal;
  windowManager.sendMeetingStartRefused = (code) => pillRefusals.push(code);
  const db = createJoinDatabase(null);
  engine.databaseManager = { ...db.databaseManager, getActiveEvents: () => [{ id: "event-1" }] };

  await engine.startManualMeeting({ activate: false });
  engine.databaseManager.getActiveEvents = () => [];
  await engine.startManualMeeting();
  // The panel's Join explains its own refusal, so the pill stays out of it.
  assert.equal(await engine.joinCalendarMeeting("event-1"), refusal);

  assert.deepEqual(db.saved, []);
  assert.deepEqual(db.lookups, []);
  assert.deepEqual(meetingNavigations, []);
  assert.deepEqual(noteNavigations, []);
  assert.equal(engine._meetingModeActive, false);
  assert.deepEqual(pillRefusals, Array(2).fill("POLICY_MEETING_RECORDING_DISABLED"));
});

// #3029: the local audit log records each refused start and where it came from.
test("a refused meeting start reports its code and start source", async () => {
  const refused = [];
  let disabled = true;
  const { engine, windowManager } = createEngine({
    isMeetingRecordingDisabled: () => disabled,
    onStartRefused: (code, startSource) => refused.push([code, startSource]),
  });
  windowManager.resolveMeetingRecordingRefusal = async () => ({
    success: false,
    code: "POLICY_UNRESOLVABLE",
    error: "unresolved",
  });
  windowManager.sendMeetingStartRefused = () => {};
  engine.databaseManager = createJoinDatabase(null).databaseManager;

  await engine.startManualMeeting({ startSource: "tray" });
  await engine.joinCalendarMeeting("event-1", "calendar-join", { startSource: "calendar-join" });
  disabled = false;
  await engine.startManualMeeting({ startSource: "pill" });
  await engine.joinCalendarMeeting("event-1", "calendar-join", { startSource: "calendar-join" });

  assert.deepEqual(refused, [
    ["POLICY_MEETING_RECORDING_DISABLED", "tray"],
    ["POLICY_MEETING_RECORDING_DISABLED", "calendar-join"],
    ["POLICY_UNRESOLVABLE", "pill"],
    ["POLICY_UNRESOLVABLE", "calendar-join"],
  ]);
});

test("every note a manual or calendar start opens carries its start source", async () => {
  const { engine, meetingNavigations } = createEngine();
  // A new note, then an active event with a new note, then the user's own event note.
  engine.databaseManager = {
    ...createJoinDatabase(null).databaseManager,
    getActiveEvents: () => [],
  };
  await engine.startManualMeeting({ startSource: "hotkey" });
  engine.databaseManager.getActiveEvents = () => [{ id: "event-1" }];
  await engine.startManualMeeting({ startSource: "tray" });
  engine.databaseManager = createJoinDatabase({ id: 5, folder_id: 3 }).databaseManager;
  await engine.joinCalendarMeeting("event-1", "calendar-join", { startSource: "calendar-join" });

  assert.deepEqual(
    meetingNavigations.map(({ trigger, startSource }) => [trigger, startSource]),
    [
      ["hotkey", "hotkey"],
      ["hotkey", "tray"],
      ["calendar-join", "calendar-join"],
    ]
  );
});

test("with meeting recording off, only a reminder with a link shows, and only to join", () => {
  const { engine, windowManager, shown } = createEngine();
  let refusal = { code: "POLICY_MEETING_RECORDING_DISABLED" };
  windowManager.getMeetingRecordingRefusal = () => refusal;
  engine.setPreferences({ audioDetection: true, processDetection: true });

  engine.handleCalendarReminder({ id: "standup" });
  engine._userRecording = true;
  engine._handleDetection("audio", "sustained-audio", {});
  engine._userRecording = false;
  engine._flushNotificationQueue();
  assert.deepEqual(shown, []);
  assert.equal(engine.activeDetections.size, 0);

  engine.handleCalendarReminder({ id: "retro", hangout_link: "https://meet.example/retro" });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].joinUrl, "https://meet.example/retro");
  assert.equal(shown[0].recordingRefusal, "POLICY_MEETING_RECORDING_DISABLED");
  engine.handleDetectionNotificationClosed(shown[0].detectionId);

  refusal = null;
  engine.handleCalendarReminder({ id: "standup" });
  assert.equal(shown.length, 2);
  assert.equal("recordingRefusal" in shown[1], false);
});

test("a reminder that beats the first policy load waits for the policy instead of being judged", async () => {
  const { engine, windowManager, shown } = createEngine();
  let refusal = { code: "POLICY_UNRESOLVABLE" };
  windowManager.getMeetingRecordingRefusal = () => refusal;
  windowManager.resolveMeetingRecordingRefusal = async () => {
    refusal = null;
    return refusal;
  };

  engine.handleCalendarReminder({ id: "standup" });
  assert.deepEqual(shown, []);
  await new Promise(setImmediate);
  assert.equal(shown.length, 1);
  assert.equal("recordingRefusal" in shown[0], false);
});

function scheduledReminder(t, provider = "google") {
  const CalendarReminderScheduler = require("../../src/helpers/calendarReminderScheduler");
  const { engine, shown, windowManager } = createEngine();
  const db = engine.databaseManager;
  const scheduler = new CalendarReminderScheduler(db);
  engine.reminderScheduler = scheduler;
  scheduler.meetingDetectionEngine = engine;
  t.after(() => scheduler.stop());

  const event = {
    id: "invite",
    provider,
    summary: "Planning",
    attendees_count: 1,
    start_time: new Date(Date.now() - 1000).toISOString(),
    end_time: new Date(Date.now() + 60_000).toISOString(),
  };
  db.activeAccountId = "a";
  db.getUpcomingEvents = () => [event];
  const switchTo = (accountId) => {
    engine.retireNotificationScope();
    db.activeAccountId = accountId;
    scheduler.scheduleNextMeeting();
  };
  const waitForPolicy = () => {
    let finish;
    windowManager.getMeetingRecordingRefusal = () => ({ code: "POLICY_UNRESOLVABLE" });
    windowManager.resolveMeetingRecordingRefusal = () =>
      new Promise((resolve, reject) => {
        finish = (error) => (error ? reject(error) : resolve());
      });
    scheduler.scheduleNextMeeting();
    windowManager.getMeetingRecordingRefusal = () => null;
    return async (error) => {
      finish(error);
      await new Promise(setImmediate);
    };
  };
  return { db, event, scheduler, engine, shown, switchTo, waitForPolicy };
}

test("sign-out cancels a reminder awaiting policy and re-arms it on return", async (t) => {
  const { db, event, shown, switchTo, waitForPolicy } = scheduledReminder(t);
  db.getUpcomingEvents = () => (db.activeAccountId ? [event] : []);
  const settle = waitForPolicy();
  switchTo(null);
  await settle();
  assert.deepEqual(shown, []);
  switchTo("a");
  assert.deepEqual(
    shown.map((prompt) => prompt.event),
    [event]
  );
});

test("an older policy response cannot displace either invitee's reminder", async (t) => {
  const { db, event, shown, switchTo, waitForPolicy } = scheduledReminder(t, "microsoft");
  db.getUpcomingEvents = () => [{ ...event, summary: db.activeAccountId }];
  const settle = waitForPolicy();
  switchTo("b");
  switchTo("a");
  await settle();
  switchTo("b");
  switchTo("a");
  assert.deepEqual(
    shown.map((prompt) => prompt.event.summary),
    ["b", "a"]
  );
});

test("a pending Apple reminder is re-armed once for the device", async (t) => {
  const { shown, switchTo, waitForPolicy } = scheduledReminder(t, "apple");
  const settle = waitForPolicy();
  switchTo("b");
  await settle();
  switchTo("a");
  assert.equal(shown.length, 1);
});

test("a delayed reminder uses current event details and skips a cancelled meeting", async (t) => {
  const { db, event, shown, waitForPolicy } = scheduledReminder(t);
  const first = waitForPolicy();
  db.getUpcomingEvents = () => [];
  await first();
  assert.deepEqual(shown, []);
  db.getUpcomingEvents = () => [event];
  const second = waitForPolicy();
  const updated = { ...event, hangout_link: "https://meet.google.com/abc-defg-hij" };
  db.getUpcomingEvents = () => [updated];
  await second();
  assert.equal(shown[0].joinUrl, updated.hangout_link);
});

test("policy and calendar read failures release the reminder for the next refresh", async (t) => {
  const { db, event, scheduler, shown, waitForPolicy } = scheduledReminder(t);
  const first = waitForPolicy();
  await first(new Error("Policy unavailable"));
  const second = waitForPolicy();
  db.getUpcomingEvents = () => {
    throw new Error("Calendar unavailable");
  };
  await second();
  assert.deepEqual(shown, []);
  db.getUpcomingEvents = () => [event];
  scheduler.scheduleNextMeeting();
  assert.equal(shown.length, 1);
});

test("resetting a calendar replaces a pending reminder without letting it cancel the new one", async (t) => {
  const { scheduler, shown, waitForPolicy } = scheduledReminder(t);
  const settle = waitForPolicy();
  scheduler.reset("google");
  await settle();
  scheduler.scheduleNextMeeting();
  assert.equal(shown.length, 1);
});

test("changing calendar selection keeps a still-eligible reminder queued once", (t) => {
  const { db, event, scheduler, engine, shown } = scheduledReminder(t);
  engine._userRecording = true;
  scheduler.scheduleNextMeeting();
  const updated = { ...event, summary: "Updated planning" };
  db.getUpcomingEvents = () => [updated];
  scheduler.reset("google");
  assert.equal(engine._notificationQueue.length, 1);
  engine._userRecording = false;
  engine._flushNotificationQueue();
  scheduler.scheduleNextMeeting();
  assert.deepEqual(
    shown.map((prompt) => prompt.event),
    [updated]
  );
});

test("a reminder queued during dictation is released on sign-out and refreshed before showing", (t) => {
  const { db, event, scheduler, engine, shown, switchTo } = scheduledReminder(t);
  db.getUpcomingEvents = () => (db.activeAccountId ? [event] : []);
  engine._userRecording = true;
  scheduler.scheduleNextMeeting();
  switchTo(null);
  assert.deepEqual(engine._notificationQueue, []);
  switchTo("a");
  const updated = { ...event, summary: "Rescheduled" };
  db.getUpcomingEvents = () => [updated];
  engine._userRecording = false;
  engine._flushNotificationQueue();
  assert.deepEqual(
    shown.map((prompt) => prompt.event),
    [updated]
  );
});

test("a join-only card opens the meeting without recording or cooling the mic down", async () => {
  const { engine, audioDetector, windowManager, meetingNavigations } = createEngine();
  let dismissed = 0;
  windowManager.dismissMeetingNotification = () => dismissed++;
  openedUrls.length = 0;
  const detection = {
    source: "calendar",
    key: "event",
    event: { id: "event", summary: "Weekly", hangout_link: "https://meet.example/join-only" },
  };
  engine.activeDetections.set("calendar:event", detection);
  const owner = { prompt: { detectionId: "calendar:event" }, detection };

  const result = await engine.handleNotificationResponse("calendar:event", "open", {}, owner);
  assert.deepEqual(result, { success: true, value: null });
  assert.deepEqual(openedUrls, ["https://meet.example/join-only"]);
  assert.deepEqual(meetingNavigations, []);
  assert.equal(audioDetector.dismissals, 0);
  assert.equal(dismissed, 1);
  assert.equal(engine.activeDetections.has("calendar:event"), false);

  // Join opens the call once per card, however it gets there.
  engine.openNotificationJoinUrl(owner);
  assert.equal(openedUrls.length, 1);
});

// The IPC adapter derives detector preferences through this policy; the engine
// only has to honour whatever it is handed (adapter coverage lives in
// meetingDetectionPreferencesIpc.test.js).
const { deriveDetectorPreferences } = require("../../src/helpers/meetingDetectionPreferencePolicy");

const ENABLED_SNAPSHOT = {
  notificationsEnabled: true,
  notifyMeetingDetection: true,
  meetingProcessDetection: true,
};

function applySnapshot(engine, snapshot) {
  engine.setPreferences(deriveDetectorPreferences(snapshot));
}

// The bare {} databaseManager is the assertion that nothing reaches the note path.
test("an administrator-disabled build never runs detectors, prompts, or starts a meeting", async () => {
  let disabled = true;
  const {
    engine,
    audioDetector,
    processDetector,
    shown,
    meetingNavigations,
    noteNavigations,
    refusals,
    windowManager,
  } = createEngine({ isMeetingRecordingDisabled: () => disabled });

  engine.start();
  applySnapshot(engine, ENABLED_SNAPSHOT);
  assert.equal(audioDetector.running, false);
  assert.equal(processDetector.running, false);

  audioDetector.emit("sustained-audio-detected", { durationMs: 2000, detectedAt: 0 });
  engine.handleCalendarReminder({ id: "event-1" });
  assert.deepEqual(shown, []);

  // Both starts say why, rather than doing nothing, naming the device's ban even
  // when the effective verdict has its own reason.
  windowManager.resolveMeetingRecordingRefusal = async () => ({ code: "POLICY_UNRESOLVABLE" });
  await engine.startManualMeeting();
  assert.deepEqual(refusals, ["POLICY_MEETING_RECORDING_DISABLED"]);
  assert.equal(
    (await engine.joinCalendarMeeting("event-1"))?.code,
    "POLICY_MEETING_RECORDING_DISABLED"
  );
  assert.deepEqual(meetingNavigations, []);
  assert.deepEqual(noteNavigations, []);

  // Removing the profile takes effect on the next preference sync.
  disabled = false;
  applySnapshot(engine, ENABLED_SNAPSHOT);
  assert.equal(audioDetector.running, true);
  assert.equal(processDetector.running, true);
});

test("startup waits for saved notification preferences before starting prompt detectors", () => {
  const { engine, audioDetector, processDetector } = createEngine();
  engine.start();
  assert.equal(audioDetector.running, false);
  assert.equal(processDetector.running, false);
});

test("a snapshot with meeting prompts disabled never starts prompt detectors", () => {
  const { engine, audioDetector, processDetector } = createEngine();
  engine.start();
  applySnapshot(engine, { ...ENABLED_SNAPSHOT, notifyMeetingDetection: false });
  assert.equal(audioDetector.running, false);
  assert.equal(processDetector.running, false);
});

test("notification toggles gate both detectors and retain the process preference", () => {
  const { engine, audioDetector, processDetector } = createEngine();
  applySnapshot(engine, ENABLED_SNAPSHOT);
  assert.equal(audioDetector.running, true);
  assert.equal(processDetector.running, true);
  applySnapshot(engine, { ...ENABLED_SNAPSHOT, notificationsEnabled: false });
  assert.equal(audioDetector.running, false);
  assert.equal(processDetector.running, false);
  applySnapshot(engine, { ...ENABLED_SNAPSHOT, meetingProcessDetection: false });
  assert.equal(audioDetector.running, true);
  assert.equal(processDetector.running, false);
  applySnapshot(engine, { ...ENABLED_SNAPSHOT, notifyMeetingDetection: false });
  assert.equal(audioDetector.running, false);
  assert.equal(processDetector.running, false);
  applySnapshot(engine, ENABLED_SNAPSHOT);
  assert.equal(audioDetector.running, true);
  assert.equal(processDetector.running, true);
});

test("repeated preference snapshots preserve the detector listener registrations", () => {
  const { engine, audioDetector, processDetector } = createEngine();
  for (let index = 0; index < 3; index += 1) applySnapshot(engine, ENABLED_SNAPSHOT);
  assert.equal(audioDetector.listenerCount("sustained-audio-detected"), 1);
  assert.equal(processDetector.listenerCount("meeting-process-detected"), 1);
});

test("disabling notifications preserves active auto-end and releases both detectors at session end", async (t) => {
  const { engine, audioDetector, processDetector } = createEngine();
  t.after(() => engine.stop());
  applySnapshot(engine, ENABLED_SNAPSHOT);
  await engine.beginRecordingSession({
    sessionId: "active-meeting",
    autoEndEligible: true,
    systemAudioAvailable: true,
  });
  applySnapshot(engine, { ...ENABLED_SNAPSHOT, notificationsEnabled: false });
  assert.equal(audioDetector.running, true);
  assert.equal(processDetector.running, true);
  assert.equal(engine.endRecordingSession("active-meeting"), true);
  assert.equal(audioDetector.running, false);
  assert.equal(processDetector.running, false);
});

function ownedNotification(t, detectionOverrides = {}) {
  const ctx = createEngine();
  const { createDb } = require("./harness/db");
  const db = createDb(t);
  if (!db) return null;
  ctx.engine.databaseManager = db;
  const detection = {
    source: "calendar",
    key: "event",
    event: { id: "event", calendar_id: "test-calendar", summary: "Weekly" },
    ...detectionOverrides,
  };
  const detectionId = `${detection.source}:${detection.key}`;
  ctx.engine.activeDetections.set(detectionId, detection);
  const owner = {
    prompt: { detectionId },
    detection,
    selectedDestination: null,
  };
  let current = true;
  Object.assign(ctx.windowManager, {
    meetingRecentDestinations: [],
    isMeetingNotificationOwner: (o) => current && o === owner,
    updateMeetingNotificationPause() {},
    dismissMeetingNotification() {
      current = false;
    },
    queueMeetingNoteNavigation: async (payload) => {
      ctx.meetingNavigations.push(payload);
      return { success: true, value: db.getNote(payload.noteId) };
    },
  });
  return {
    ...ctx,
    db,
    owner,
    respond: (options) =>
      ctx.engine.handleNotificationResponse(detectionId, "start", options, owner),
  };
}

for (const action of ["start", "join"]) {
  test(`a card's ${action} for another meeting stops the live recording and records its own`, async (t) => {
    openedUrls.length = 0;
    const c = ownedNotification(t, {
      event: {
        id: "event",
        calendar_id: "test-calendar",
        summary: "Weekly",
        hangout_link: "https://meet.google.com/abc-defg-hij",
      },
    });
    if (!c) return;
    const live = c.db.saveNote("Standup", "", "meeting").note;
    const renderer = stoppingRenderer(c.engine);
    const sessionAtNavigation = [];
    const queueMeetingNoteNavigation = c.windowManager.queueMeetingNoteNavigation;
    c.windowManager.queueMeetingNoteNavigation = (payload, options) => {
      sessionAtNavigation.push(c.engine._recordingSession);
      return queueMeetingNoteNavigation(payload, options);
    };
    await c.engine.beginRecordingSession({
      sessionId: "live",
      autoEndEligible: false,
      noteId: live.id,
      ownerWebContents: renderer,
    });

    const result = await c.engine.handleNotificationResponse(
      c.owner.prompt.detectionId,
      action,
      {},
      c.owner
    );

    assert.equal(result.success, true);
    assert.deepEqual(renderer.requests, [["meeting-stop-requested", { sessionId: "live" }]]);
    assert.deepEqual(sessionAtNavigation, [null], "the recording ended before the meeting opened");
    assert.deepEqual(c.switches, ["Standup"]);
    assert.equal(c.db.getNotes().length, 2, "the card's meeting gets its own note");
    assert.equal(c.meetingNavigations.length, 1);
    assert.notEqual(c.meetingNavigations[0].noteId, live.id);
    assert.deepEqual(c.noteNavigations, []);
    assert.deepEqual(c.refusals, []);
    assert.deepEqual(openedUrls, action === "join" ? ["https://meet.google.com/abc-defg-hij"] : []);
    assert.equal(c.engine._meetingModeActive, true, "the old recording's end left the new hold");
    c.engine.stop();
  });
}

test("a card for the meeting already recording opens that note, not a new one", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  const live = c.db.saveNote("Weekly", "", "meeting").note;
  c.db.updateNote(live.id, { calendar_event_id: "event" });
  const renderer = stoppingRenderer(c.engine);
  await c.engine.beginRecordingSession({
    sessionId: "live",
    autoEndEligible: false,
    noteId: live.id,
    ownerWebContents: renderer,
  });

  const result = await c.respond();

  assert.deepEqual(result, { success: true, value: null });
  assert.deepEqual(renderer.requests, []);
  assert.deepEqual(c.noteNavigations, [{ noteId: live.id, recordingSessionId: "live" }]);
  assert.deepEqual(c.meetingNavigations, []);
  assert.equal(c.db.getNotes().length, 1);
  assert.equal(c.windowManager.isMeetingNotificationOwner(c.owner), false, "the card closes");
  assert.equal(c.engine.activeDetections.has(c.owner.prompt.detectionId), false);
  assert.equal(c.engine._recordingSession.noteId, live.id);
  c.engine.stop();
});

test("a card replaced while opening the active recording note is not dismissed", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  let dismissals = 0;
  let replaced = false;
  c.windowManager.isMeetingNotificationOwner = (o) => !replaced && o === c.owner;
  c.windowManager.dismissMeetingNotification = () => {
    dismissals += 1;
  };
  c.windowManager.queueNoteNavigation = async (payload) => {
    c.noteNavigations.push(payload);
    replaced = true;
  };
  const live = c.db.saveNote("Weekly", "", "meeting").note;
  c.db.updateNote(live.id, { calendar_event_id: "event" });
  await c.engine.beginRecordingSession({
    sessionId: "live",
    autoEndEligible: false,
    noteId: live.id,
  });

  const result = await c.engine.handleNotificationResponse(
    c.owner.prompt.detectionId,
    "start",
    {},
    c.owner
  );

  assert.deepEqual(result, { success: true, value: null });
  assert.equal(dismissals, 0, "the replacement card stays visible");
  assert.equal(c.engine.activeDetections.has(c.owner.prompt.detectionId), true);
  c.engine.stop();
});

test("under manual transcription policy, a card still opens its note beside a live recording", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  c.windowManager.getMeetingAttendeePolicy = () => ({ transcriptionStart: "manual" });
  await c.engine.beginRecordingSession({
    sessionId: "live",
    autoEndEligible: false,
    noteId: 500,
  });

  const result = await c.respond();

  assert.equal(result.success, true);
  assert.equal(c.meetingNavigations.length, 1);
  assert.deepEqual(c.noteNavigations, []);
  assert.deepEqual(c.refusals, []);
  assert.equal(c.engine._recordingSession.noteId, 500);
  c.engine.stop();
});

test("notification Start saves directly in selected folder and duplicate clicks share navigation", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  const folder = c.db.createFolder("Chosen").folder;
  c.owner.selectedDestination = { folderId: folder.id, spaceId: folder.space_id };
  let finish;
  let navigationOptions;
  c.windowManager.queueMeetingNoteNavigation = (payload, options) => {
    c.meetingNavigations.push(payload);
    navigationOptions = options;
    return new Promise((r) => (finish = r));
  };
  const one = c.respond();
  const two = c.respond();
  await new Promise(setImmediate);
  assert.equal(c.meetingNavigations.length, 1);
  assert.equal(navigationOptions.activate, true, "Start brings the panel forward");
  const note = c.db.getNote(c.meetingNavigations[0].noteId);
  assert.equal(note.folder_id, folder.id);
  assert.equal(note.space_id, folder.space_id);
  finish({ success: true, value: note });
  assert.equal((await one).success, true);
  assert.equal((await two).success, true);
  assert.equal(c.db.getNotes().length, 1);
});

test("notification Start's new note tags the event's attendees", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  const dana = { email: "dana@x.com", displayName: "Dana", self: false };
  const me = { email: "me@x.com", displayName: "Me", self: true };
  const room = { email: "room@x.com", displayName: "Room 4", self: false, resource: true };
  c.db.saveGoogleTokens({
    google_email: me.email,
    access_token: "access",
    refresh_token: "refresh",
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
    account_id: c.db.activeAccountId,
  });
  c.db.saveGoogleCalendars([{ id: "test-calendar", summary: "Work", is_primary: true }], me.email);
  c.db.upsertCalendarEvents([
    {
      id: "event",
      calendar_id: "test-calendar",
      account_email: me.email,
      provider: "google",
      summary: "Weekly",
      start_time: "2026-07-22T10:00:00Z",
      end_time: "2026-07-22T11:00:00Z",
      is_all_day: false,
      status: "confirmed",
      attendees: JSON.stringify([dana, me, room]),
    },
  ]);

  assert.equal((await c.respond()).success, true);

  const note = c.db.getNote(c.meetingNavigations[0].noteId);
  assert.equal(note.calendar_event_id, "event");
  assert.deepEqual(
    JSON.parse(note.participants),
    [{ ...dana, addedByEvent: "event" }, me],
    "the user's own row survives removing the event, and the room never joins"
  );
});

test("a linked root note requires current acknowledgment and is never moved or copied", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  const note = c.db.saveNote("Linked", "", "meeting").note;
  c.db.updateNote(note.id, { calendar_event_id: "event", folder_id: null });
  const first = await c.respond();
  assert.equal(first.code, "LINKED_NOTE_CHANGED");
  assert.equal(first.context.existingNote.folderId, null);
  assert.equal(c.meetingNavigations.length, 0);
  assert.equal(c.db.getNotes().length, 1);
  const second = await c.respond({
    existingNote: { noteId: note.id, spaceId: note.space_id, folderId: null },
  });
  assert.equal(second.success, true);
  assert.equal(c.meetingNavigations[0].folderId, null);
  assert.equal(c.db.getNotes().length, 1);
});

test("unavailable explicit destination never falls back to Meetings", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  c.owner.selectedDestination = { folderId: 999, spaceId: c.db.getPrivateSpaceId() };
  assert.equal((await c.respond()).code, "FOLDER_UNAVAILABLE");
  assert.equal(c.db.getNotes().length, 0);
  assert.equal(c.meetingNavigations.length, 0);
});

test("strict lookup failure and vanished acknowledged note never create a replacement", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  const lookup = c.db.getOwnNoteByCalendarEventId;
  c.db.getOwnNoteByCalendarEventId = () => {
    throw Error("database busy");
  };
  assert.equal((await c.respond()).success, false);
  assert.equal(c.db.getNotes().length, 0);
  c.db.getOwnNoteByCalendarEventId = lookup;
  assert.equal(
    (await c.respond({ existingNote: { noteId: 999, spaceId: 1, folderId: null } })).code,
    "NOTE_UNAVAILABLE"
  );
  assert.equal(c.db.getNotes().length, 0);
});

test("navigation failure retains committed note and retries without duplicate writes", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  let calls = 0;
  let promptResets = 0;
  c.engine.audioActivityDetector.resetPrompt = () => (promptResets += 1);
  c.windowManager.queueMeetingNoteNavigation = async (payload) => {
    calls++;
    return calls === 1
      ? { success: false, code: "START_FAILED" }
      : { success: true, value: c.db.getNote(payload.noteId) };
  };
  assert.equal((await c.respond()).code, "START_FAILED");
  assert.equal(promptResets, 0, "the same live call must not prompt again");
  c.engine.handleCalendarReminder({ id: "next" });
  assert.equal(c.shown.length, 1, "a failed Start must not leave prompts suppressed");
  assert.equal(c.db.getNotes().length, 1);
  assert.equal((await c.respond()).success, true);
  assert.equal(c.db.getNotes().length, 1);
  assert.equal(calls, 2);
});

const eventEndingIn = (ms) => ({
  id: "event",
  calendar_id: "test-calendar",
  summary: "Weekly",
  end_time: new Date(Date.now() + ms).toISOString(),
});

test("Take notes on a reminder keeps that event quiet and later meetings prompting", async (t) => {
  const c = ownedNotification(t, { event: eventEndingIn(3_600_000) });
  if (!c) return;
  t.after(() => c.engine.stop());
  c.engine.preferences.audioDetection = true;
  assert.equal((await c.respond()).success, true);
  c.engine.markMeetingNoteOnly(c.meetingNavigations[0].noteSessionId);
  assert.equal(c.engine._meetingModeActive, false);

  c.engine.handleCalendarReminder({ id: "event", summary: "Weekly" });
  assert.equal(c.shown.length, 0, "the note's own event is not a new meeting");
  c.engine._handleDetection("audio", "sustained-audio", { attributed: true });
  assert.equal(c.shown.length, 0, "the call it was opened for is not a new meeting");

  c.engine.handleCalendarReminder({ id: "next", summary: "Next" });
  assert.equal(c.shown.length, 1);
});

test("Take notes on a mic prompt claims no later call", async (t) => {
  const c = ownedNotification(t, {
    source: "audio",
    key: "sustained-audio",
    event: eventEndingIn(3_600_000),
  });
  if (!c) return;
  t.after(() => c.engine.stop());
  c.engine.preferences.audioDetection = true;
  c.engine.audioActivityDetector.hasPrompted = true;
  assert.equal((await c.respond()).success, true);
  c.engine.markMeetingNoteOnly(c.meetingNavigations[0].noteSessionId);
  c.engine._handleDetection("audio", "sustained-audio", { attributed: true });
  assert.equal(c.shown.length, 1, "the prompted call is already this note's; a new one prompts");
});

test("Take notes on a mic prompt doesn't prompt that live call again", async (t) => {
  const c = ownedNotification(t, { source: "audio", key: "sustained-audio" });
  if (!c) return;
  t.after(() => c.engine.stop());
  const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
  const detector = new AudioActivityDetector(() => []);
  detector._isMicActive = async () => true;
  detector.on("sustained-audio-detected", (data) =>
    c.engine._handleDetection("audio", "sustained-audio", data)
  );
  c.engine.audioActivityDetector = detector;
  c.engine.preferences.audioDetection = true;
  c.engine.activeDetections.clear();
  await detector._check();
  await detector._check();
  assert.equal(c.shown.length, 1);
  c.owner.detection = c.engine.activeDetections.get(c.owner.prompt.detectionId);

  assert.equal((await c.respond()).success, true);
  const id = c.meetingNavigations[0].noteSessionId;
  c.engine.markMeetingNoteOnly(id);
  await detector._check();
  await detector._check();
  assert.equal(c.shown.length, 1, "accepting the prompt must not re-arm it");
  c.engine.closeMeetingNote(id);
  await detector._check();
  await detector._check();
  assert.equal(c.shown.length, 1, "nor closing the note it opened");
});

test("Join opens the link and suppresses new prompts while navigation is pending", async (t) => {
  const c = ownedNotification(t);
  if (!c) return;
  openedUrls.length = 0;
  c.owner.detection.event.hangout_link = "https://meet.example/join?pwd=1";
  let finish;
  let navigationOptions;
  c.windowManager.queueMeetingNoteNavigation = (_payload, options) => {
    navigationOptions = options;
    return new Promise((r) => (finish = r));
  };
  const joining = c.engine.handleNotificationResponse("calendar:event", "join", {}, c.owner);
  await new Promise(setImmediate);
  assert.deepEqual(openedUrls, ["https://meet.example/join?pwd=1"]);
  assert.equal(navigationOptions.activate, false, "the meeting just opened stays in front");
  c.engine.handleCalendarReminder({ id: "next" });
  assert.equal(c.shown.length, 0);
  finish({ success: true });
  assert.equal((await joining).success, true);
});

test("coalesced audio detections cannot suppress the next meeting after a queued calendar prompt", () => {
  const { engine, shown } = createEngine();
  engine.setPreferences({ audioDetection: true, processDetection: true });
  engine._userRecording = true;
  engine._handleDetection("calendar", "event", { event: { summary: "Queued calendar" } });
  engine._handleDetection("audio", "sustained-audio", {});
  assert.equal(engine.activeDetections.size, 2);
  engine._userRecording = false;
  engine._flushNotificationQueue();
  assert.equal(shown.length, 1);
  assert.equal(engine.activeDetections.has("audio:sustained-audio"), false);
  engine.handleDetectionNotificationClosed("calendar:event");
  engine._handleDetection("audio", "sustained-audio", {});
  assert.equal(shown.length, 2);
});

test("a dictation's end cooldown cannot show a queued prompt during the next dictation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, shown } = createEngine();
  engine.setPreferences({ audioDetection: true, processDetection: true });

  engine.setUserRecording(true);
  engine.handleCalendarReminder({ id: "standup", summary: "Standup" });
  // The dictation lifecycle reports recording -> processing -> idle ->
  // preparing -> recording, and all three states between mean "not recording".
  engine.setUserRecording(false);
  t.mock.timers.tick(500);
  engine.setUserRecording(false);
  t.mock.timers.tick(500);
  engine.setUserRecording(false);
  t.mock.timers.tick(500);
  engine.setUserRecording(true);
  t.mock.timers.tick(5000);

  assert.equal(shown.length, 0, "the reminder must wait until the next dictation ends");
  engine.setUserRecording(false);
  t.mock.timers.tick(2500);
  assert.equal(shown.length, 1);
});

test("a card closing on its own during a dictation holds the queue until the dictation ends", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, audioDetector, shown } = createEngine();
  engine.setPreferences({ audioDetection: true, processDetection: true });
  audioDetector.emit("sustained-audio-detected", { durationMs: 2000, detectedAt: 0 });
  assert.equal(shown.length, 1);

  engine.setUserRecording(true);
  engine.handleCalendarReminder({ id: "standup", summary: "Standup" });
  engine.handleDetectionNotificationClosed(shown[0].detectionId);
  assert.equal(shown.length, 1, "the reminder must not appear mid-dictation");

  engine.setUserRecording(false);
  t.mock.timers.tick(2500);
  assert.equal(shown.length, 2);
});

// The event's own note (41, when it has one) isn't the one recording (40).
for (const [noteId, ownNote] of [
  [40, null],
  [40, { id: 41, space_id: 1, folder_id: 7 }],
  [null, null],
]) {
  test(`calendar Join for another meeting stops the live recording and records its own (${noteId}, ${ownNote?.id ?? "no"} event note)`, async () => {
    const { engine, meetingNavigations, noteNavigations, refusals, switches, windowManager } =
      createEngine();
    const { databaseManager, saved } = createJoinDatabase(ownNote);
    databaseManager.getNote = (id) => (id === 40 ? { id: 40, title: "Standup" } : null);
    engine.databaseManager = databaseManager;
    const sessionAtNavigation = [];
    windowManager.queueMeetingNoteNavigation = async (payload) => {
      sessionAtNavigation.push(engine._recordingSession);
      meetingNavigations.push(payload);
    };
    const renderer = stoppingRenderer(engine);
    await engine.beginRecordingSession({
      sessionId: "live",
      autoEndEligible: false,
      noteId,
      ownerWebContents: renderer,
    });

    const result = await engine.joinCalendarMeeting("other", "calendar-join", {
      activate: false,
      startSource: "calendar-join",
    });

    assert.equal(result, undefined);
    assert.deepEqual(renderer.requests, [["meeting-stop-requested", { sessionId: "live" }]]);
    assert.deepEqual(sessionAtNavigation, [null], "the recording ended before the meeting opened");
    assert.deepEqual(switches, [noteId == null ? "" : "Standup"]);
    assert.equal(meetingNavigations.length, 1);
    assert.equal(meetingNavigations[0].noteId, ownNote?.id ?? 99);
    assert.deepEqual(saved, ownNote ? [] : ["Weekly sync"]);
    assert.deepEqual(noteNavigations, []);
    assert.deepEqual(refusals, []);
    assert.equal(engine._meetingModeActive, true, "the old recording's end left the new hold");
    engine.stop();
  });
}

test("joins racing during one recording ask it to stop once", async () => {
  const { engine, meetingNavigations, switches } = createEngine();
  const { databaseManager } = createJoinDatabase(null);
  databaseManager.getNote = () => ({ id: 40, title: "Standup" });
  engine.databaseManager = databaseManager;
  const renderer = stoppingRenderer(engine);
  await engine.beginRecordingSession({
    sessionId: "live",
    autoEndEligible: false,
    noteId: 40,
    ownerWebContents: renderer,
  });

  await Promise.all([
    engine.joinCalendarMeeting("one", "calendar-join", { activate: false }),
    engine.joinCalendarMeeting("two", "calendar-join", { activate: false }),
  ]);

  assert.equal(renderer.requests.length, 1);
  assert.deepEqual(switches, ["Standup"]);
  assert.equal(meetingNavigations.length, 2);
  engine.stop();
});

test("calendar Join whose recording renderer is gone still opens its meeting, without a notice", async () => {
  const { engine, meetingNavigations, switches } = createEngine();
  engine.databaseManager = createJoinDatabase(null).databaseManager;
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });

  await engine.joinCalendarMeeting("other", "calendar-join", { activate: false });

  assert.equal(meetingNavigations.length, 1);
  assert.deepEqual(switches, []);
  engine.stop();
});

test("calendar Join for the meeting already recording opens its note without a refusal", async () => {
  const { engine, meetingNavigations, noteNavigations, refusals } = createEngine();
  const { databaseManager, saved } = createJoinDatabase({ id: 40, space_id: 1, folder_id: 7 });
  engine.databaseManager = databaseManager;
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });

  const result = await engine.joinCalendarMeeting("standup", "calendar-join", { activate: false });

  assert.equal(result, undefined);
  assert.deepEqual(noteNavigations, [{ noteId: 40, recordingSessionId: "live" }]);
  assert.deepEqual(meetingNavigations, []);
  assert.deepEqual(refusals, []);
  assert.deepEqual(saved, []);
  assert.equal(engine._meetingNoteSession, null);
  assert.equal(engine._recordingSession.sessionId, "live");
  engine.stop();
});

test("calendar Join for a recording that moved to a recovery copy still recognizes its event", async () => {
  const { engine, meetingNavigations, noteNavigations, refusals } = createEngine();
  const { databaseManager } = createJoinDatabase(null);
  databaseManager.getNote = (id) => (id === 40 ? { id: 40, calendar_event_id: "standup" } : null);
  engine.databaseManager = databaseManager;
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });
  // Simulate the original note vanishing after recording started.
  databaseManager.getNote = () => null;

  const result = await engine.joinCalendarMeeting("standup", "calendar-join", { activate: false });

  assert.equal(result, undefined);
  assert.deepEqual(noteNavigations, [{ noteId: 40, recordingSessionId: "live" }]);
  assert.deepEqual(meetingNavigations, []);
  assert.deepEqual(refusals, []);
  engine.stop();
});

test("under manual transcription policy, calendar Join opens the event's note beside a live recording", async () => {
  const { engine, meetingNavigations, noteNavigations, refusals, windowManager } = createEngine();
  windowManager.getMeetingAttendeePolicy = () => ({ transcriptionStart: "manual" });
  engine.databaseManager = createJoinDatabase({
    id: 41,
    space_id: 1,
    folder_id: 7,
  }).databaseManager;
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });

  const result = await engine.joinCalendarMeeting("other", "calendar-join", { activate: false });

  assert.equal(result, null);
  assert.deepEqual(noteNavigations, [{ noteId: 41, spaceId: 1, folderId: 7 }]);
  assert.deepEqual(meetingNavigations, []);
  assert.deepEqual(refusals, []);
  assert.equal(engine._meetingNoteSession, null);
  assert.equal(engine._recordingSession.noteId, 40);
  engine.stop();
});

test("a refused linked calendar join during a live recording returns the refusal without opening a note", async () => {
  const { engine, meetingNavigations, noteNavigations, refusals } = createEngine();
  const { databaseManager } = createJoinDatabase({ id: 41, space_id: 1, folder_id: 7 });
  databaseManager.getCalendarEventById = (id) => ({
    id,
    summary: "External",
    hangout_link: "https://meet.google.com/ext",
  });
  engine.databaseManager = databaseManager;
  engine._attendeeRefusal = () => "POLICY_EXTERNAL_ATTENDEES";
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });

  const result = await engine.joinCalendarMeeting("other", "calendar-join", { activate: false });

  assert.deepEqual(result, { success: false, code: "POLICY_EXTERNAL_ATTENDEES" });
  assert.deepEqual(noteNavigations, []);
  assert.deepEqual(meetingNavigations, []);
  assert.deepEqual(refusals, []);
  assert.equal(engine._recordingSession.noteId, 40);
  engine.stop();
});

test("a calendar join the invite refuses still opens its note beside a live recording", async () => {
  const { engine, meetingNavigations, noteNavigations, refusals } = createEngine();
  engine.databaseManager = createJoinDatabase({
    id: 41,
    space_id: 1,
    folder_id: 7,
  }).databaseManager;
  engine._attendeeRefusal = () => "POLICY_EXTERNAL_ATTENDEES";
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });

  const result = await engine.joinCalendarMeeting("other", "hotkey");

  assert.deepEqual(result, { success: false, code: "POLICY_EXTERNAL_ATTENDEES" });
  assert.deepEqual(refusals, ["POLICY_EXTERNAL_ATTENDEES"]);
  assert.deepEqual(noteNavigations, [{ noteId: 41, spaceId: 1, folderId: 7 }]);
  assert.deepEqual(meetingNavigations, []);
  assert.equal(engine._meetingNoteSession, null);
  assert.equal(engine._recordingSession.noteId, 40);
  engine.stop();
});

// No start path opens a note session beside a live recording, but a stray one
// (a navigation queued just before the recording began) must not release it.
test("a note session opened beside a live recording leaves its meeting hold alone", async () => {
  const { engine } = createEngine();
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });
  engine.setMeetingModeActive(true);
  const id = engine._beginMeetingNoteSession(null);
  engine.markMeetingNoteOnly(id);
  assert.equal(engine._meetingModeActive, true, "the note opened, but the recording still runs");
  assert.equal(engine._meetingNoteSession.noteOnly, false);
  engine.closeMeetingNote(id);
  assert.equal(engine._meetingModeActive, true, "closing it doesn't end the recording's hold");
  assert.equal(engine._recordingSession.sessionId, "live");
  engine.stop();
});

test("an explicit notes-only calendar join can open its note beside a live recording", async () => {
  const { engine, meetingNavigations, noteNavigations } = createEngine();
  engine.databaseManager = createJoinDatabase({
    id: 41,
    space_id: 1,
    folder_id: 7,
  }).databaseManager;
  await engine.beginRecordingSession({ sessionId: "live", autoEndEligible: false, noteId: 40 });
  await engine.joinCalendarMeeting("other", "calendar-join", { notesOnly: true });
  assert.deepEqual(noteNavigations, [{ noteId: 41, spaceId: 1, folderId: 7 }]);
  assert.deepEqual(meetingNavigations, []);
  assert.equal(engine._recordingSession.noteId, 40);
  engine.stop();
});

// The earlier call's prompt can outlive it, so it says nothing about the joined event's call.
for (const [order, joinWhileEarlierCallLive] of [
  ["after the earlier call ended", false],
  ["while the earlier call was still on", true],
]) {
  test(`a back-to-back meeting joined ${order} stays quiet`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
    const detector = new AudioActivityDetector(() => []);
    let micOn = true;
    detector._isMicActive = async () => micOn;
    const { engine, meetingNavigations, shown } = createEngine();
    engine.preferences.audioDetection = true;
    engine.audioActivityDetector = detector;
    engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
    engine.databaseManager.getCalendarEventById = (id) => ({
      id,
      end_time: new Date(Date.now() + 3_600_000).toISOString(),
    });
    detector.on("sustained-audio-detected", (data) =>
      engine._handleDetection("audio", "sustained-audio", data)
    );
    await detector._check();
    await detector._check();
    assert.equal(shown.length, 1, "the earlier call prompted");
    engine.handleNotificationTimeout();

    const joinNextMeeting = async () => {
      await engine.joinCalendarMeeting("next");
      engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
    };
    if (joinWhileEarlierCallLive) await joinNextMeeting();
    micOn = false;
    await detector._check();
    if (!joinWhileEarlierCallLive) await joinNextMeeting();
    t.mock.timers.tick(60000);

    micOn = true;
    await detector._check();
    await detector._check();
    assert.equal(shown.length, 1, "the joined meeting's own call is not a new meeting");
    engine.stop();
  });
}

test("recording ownership outlives a note-only event's end and stale closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(2000).toISOString(),
  });
  await engine.joinCalendarMeeting("event");
  const id = meetingNavigations[0].noteSessionId;
  engine.markMeetingNoteOnly(id);
  await engine.beginRecordingSession({
    sessionId: "recording",
    autoEndEligible: false,
    noteId: 41,
  });
  t.mock.timers.tick(1000);
  engine.closeMeetingNote(id);
  assert.equal(engine._meetingModeActive, true);
  assert.equal(engine._recordingSession.sessionId, "recording");
  assert.equal(engine._meetingNoteSession, null);
  engine.stop();
});

test("an ended note-only calendar event claims nothing and shutdown clears the session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations, shown } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(500).toISOString(),
  });
  await engine.joinCalendarMeeting("past");
  engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
  assert.equal(engine._meetingModeActive, false);
  engine.handleCalendarReminder({ id: "past", summary: "Past" });
  assert.equal(shown.length, 1);
  engine.stop();
  assert.equal(engine._meetingNoteSession, null);
});

test("closing a note-only meeting preserves the current audio prompt until a later call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const AudioActivityDetector = require("../../src/helpers/audioActivityDetector");
  const detector = new AudioActivityDetector(() => []);
  let active = true;
  detector._isMicActive = async () => active;
  const { engine, shown } = createEngine();
  engine.preferences.audioDetection = true;
  engine.audioActivityDetector = detector;
  detector.on("sustained-audio-detected", (data) =>
    engine._handleDetection("audio", "sustained-audio", data)
  );
  await detector._check();
  await detector._check();
  assert.equal(shown.length, 1);
  // The member opened this prompt's note; no recording takes ownership.
  const id = engine._beginMeetingNoteSession(null);
  engine._meetingModeActive = true;
  engine.activeDetections.delete("audio:sustained-audio");
  engine.markMeetingNoteOnly(id);
  engine.closeMeetingNote(id);
  await detector._check();
  assert.equal(shown.length, 1, "the same live call must not prompt again");
  active = false;
  await detector._check();
  t.mock.timers.tick(60000);
  active = true;
  await detector._check();
  await detector._check();
  assert.equal(shown.length, 2, "a later call still prompts without a dismissal cooldown");
  engine.stop();
});

test("a failed navigation keeps the prompt identity; a closed note's start resets it", async () => {
  const { engine } = createEngine();
  let promptResets = 0;
  engine.audioActivityDetector.resetPrompt = () => (promptResets += 1);
  let id = engine._beginMeetingNoteSession(null);
  engine._meetingModeActive = true;
  engine.abandonMeetingNote(id);
  assert.equal(engine._meetingModeActive, false);
  assert.equal(promptResets, 0, "the note never opened, so the mic was never ours");
  id = engine._beginMeetingNoteSession(null);
  engine._meetingModeActive = true;
  engine.closeMeetingNote(id);
  assert.equal(engine._meetingModeActive, false);
  assert.equal(promptResets, 1);
  engine.stop();
});

test("a replaced document keeps a session whose navigation is still queued", async () => {
  const { engine, windowManager } = createEngine();
  const id = engine._beginMeetingNoteSession(null);
  engine._meetingModeActive = true;
  windowManager.isMeetingNoteNavigationPending = (sessionId) => sessionId === id;
  engine.closeCurrentMeetingNote();
  assert.equal(engine._meetingModeActive, true);
  assert.equal(engine._meetingNoteSession.id, id);
  windowManager.isMeetingNoteNavigationPending = () => false;
  engine.closeCurrentMeetingNote();
  assert.equal(engine._meetingModeActive, false);
  engine.stop();
});

test("a detection queued before its note opened doesn't prompt when the queue flushes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations, shown } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(Date.now() + 60_000).toISOString(),
  });
  engine.setUserRecording(true);
  engine.handleCalendarReminder({ id: "event", summary: "Joined" });
  engine.setUserRecording(false);
  await engine.joinCalendarMeeting("event");
  engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
  t.mock.timers.tick(2500);
  assert.equal(shown.length, 0);
  assert.equal(engine.activeDetections.has("calendar:event"), false);
  engine.stop();
});

test("the rest of the queue still prompts past a detection its note claims", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations, shown } = createEngine();
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(Date.now() + 60_000).toISOString(),
  });
  engine.setUserRecording(true);
  engine.handleCalendarReminder({ id: "event", summary: "Joined" });
  engine.handleCalendarReminder({ id: "other", summary: "Other" });
  engine.setUserRecording(false);
  await engine.joinCalendarMeeting("event");
  engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
  t.mock.timers.tick(2500);
  assert.equal(shown.length, 1);
  engine.stop();
});

test("a mic detection queued before its note opened doesn't prompt either", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { engine, meetingNavigations, shown } = createEngine();
  engine.preferences.audioDetection = true;
  engine.databaseManager = createJoinDatabase({ id: 41, folder_id: 7 }).databaseManager;
  engine.databaseManager.getCalendarEventById = (id) => ({
    id,
    end_time: new Date(Date.now() + 60_000).toISOString(),
  });
  engine.setUserRecording(true);
  // The real detector marks itself prompted before it emits.
  engine.audioActivityDetector.hasPrompted = true;
  engine._handleDetection("audio", "sustained-audio", { attributed: true });
  engine.setUserRecording(false);
  await engine.joinCalendarMeeting("event");
  engine.markMeetingNoteOnly(meetingNavigations[0].noteSessionId);
  t.mock.timers.tick(2500);
  assert.equal(shown.length, 0);
  engine.stop();
});

test("a calendar prompt offers Join for an outside guest and rechecks a stale Join before scheduling recording", async () => {
  const refused = [];
  const { engine, windowManager, shown, meetingNavigations } = createEngine({
    onStartRefused: (code, startSource) => refused.push([code, startSource]),
  });
  const external = {
    id: "evt",
    calendar_id: "cal",
    hangout_link: "https://meet.example/join",
    attendees: '[{"email":"outside@guest.com"}]',
    attendees_count: 1,
  };
  windowManager.getMeetingAttendeePolicy = () => ({
    externalAttendees: "blocked",
    internalDomains: ["corp.com"],
  });
  engine.databaseManager.getCalendarEventById = () => external;
  windowManager.updateMeetingNotificationPause = () => {};
  engine.handleCalendarReminder(external);
  assert.equal(shown[0].recordingRefusal, "POLICY_EXTERNAL_ATTENDEES");
  const detectionId = shown[0].detectionId;
  const owner = {
    prompt: { ...shown[0], recordingRefusal: undefined },
    detection: { source: "calendar", event: { ...external, attendees: "[]" } },
  };
  openedUrls.length = 0;
  const result = await engine.handleNotificationResponse(detectionId, "join", {}, owner);
  assert.equal(result.success, false);
  assert.equal(result.code, "POLICY_EXTERNAL_ATTENDEES");
  assert.deepEqual(openedUrls, [external.hangout_link]);
  // Once this card becomes Join-only, an obsolete Start must never schedule
  // recording, even if the policy relaxes before the overlay finishes closing.
  windowManager.getMeetingAttendeePolicy = () => ({ externalAttendees: "allowed" });
  const retry = await engine.handleNotificationResponse(detectionId, "start", {}, owner);
  assert.equal(retry.code, "POLICY_EXTERNAL_ATTENDEES");
  assert.deepEqual(meetingNavigations, []);
  // The prompt IPC's policy wrapper audits these refusals; a second entry here
  // would log each click twice.
  assert.deepEqual(refused, []);
});

test("a linkless outside meeting opens an editable note without requesting recording", async () => {
  const { engine, windowManager, meetingNavigations, noteNavigations } = createEngine();
  const { databaseManager } = createJoinDatabase({ id: 41, space_id: 1, folder_id: 7 });
  engine.databaseManager = databaseManager;
  engine.databaseManager.getCalendarEventById = () => ({
    id: "evt",
    attendees: '[{"email":"a@outside.com"}]',
    attendees_count: 1,
  });
  windowManager.getMeetingAttendeePolicy = () => ({
    externalAttendees: "blocked",
    internalDomains: [],
  });
  const result = await engine.joinCalendarMeeting("evt");
  assert.equal(result?.code, "POLICY_EXTERNAL_ATTENDEES");
  assert.equal(noteNavigations[0].noteId, 41);
  assert.deepEqual(meetingNavigations, []);
});
