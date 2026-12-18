const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const originalLoad = Module._load;
Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") {
    return {
      shell: { openExternal: async () => undefined },
      BrowserWindow: { getAllWindows: () => [] },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const MeetingDetectionEngine = require("../../src/helpers/meetingDetectionEngine");
const { MEETING_INDICATOR_LEVEL_HOLD_MS } = require("../../src/helpers/meetingIndicatorLevel");
Module._load = originalLoad;

const LOUD_CHUNK = (() => {
  const buffer = Buffer.alloc(1600);
  for (let i = 0; i < 800; i += 1) buffer.writeInt16LE(3000, i * 2);
  return buffer;
})();

class FakeDetector extends EventEmitter {
  start() {}
  stop() {}
  getDetectedProcesses() {
    return [];
  }
  getExternalMicState() {
    return { reliable: false, externalMicActive: false };
  }
}

function createEngine() {
  let now = 10_000;
  const states = [];
  const windowManager = {
    notificationPrefs: {},
    setMeetingIndicatorState: (state) => states.push(state),
  };
  const engine = new MeetingDetectionEngine(
    {},
    new FakeDetector(),
    new FakeDetector(),
    windowManager,
    {},
    { now: () => now, setInterval: () => 0, clearInterval: () => undefined }
  );
  const owner = () => {
    const messages = [];
    return {
      messages,
      isDestroyed: () => false,
      send: (channel, payload) => messages.push({ channel, payload }),
    };
  };
  const begin = (sessionId, ownerWebContents = owner()) =>
    engine.beginRecordingSession({ sessionId, autoEndEligible: false, ownerWebContents });
  return { engine, states, owner, begin, advance: (ms) => (now += ms) };
}

test("the indicator follows the recording session, with a generation per session", async () => {
  const { engine, states, owner, begin } = createEngine();
  const ownerWebContents = owner();

  await begin("meeting-1", ownerWebContents);
  engine.setRecordingMicMuted("meeting-1", true, ownerWebContents);
  engine.setRecordingMicMuted("meeting-1", true, ownerWebContents);
  engine.setRecordingMicMuted("meeting-2", false, ownerWebContents);
  engine.endRecordingSession("meeting-1");
  await begin("meeting-2");
  engine.endRecordingSession("other");
  engine.stop();
  engine.stop();

  assert.deepEqual(states, [
    { active: true, generation: 1, micMuted: false },
    { active: true, generation: 1, micMuted: true },
    { active: false, generation: 1, micMuted: false },
    { active: true, generation: 2, micMuted: false },
    { active: false, generation: 2, micMuted: false },
  ]);
});

test("a session replaced without ending still starts a new generation", async () => {
  const { states, begin } = createEngine();

  await begin("meeting-1");
  await begin("meeting-2");

  assert.deepEqual(
    states.map(({ active, generation }) => ({ active, generation })),
    [
      { active: true, generation: 1 },
      { active: true, generation: 2 },
    ]
  );
});

test("the pill's stop ends only the session of the generation it saw", async () => {
  const { engine, owner, begin } = createEngine();
  const first = owner();
  const second = owner();

  assert.equal(engine.stopRecordingFromIndicator(0), false);
  await begin("meeting-1", first);
  engine.endRecordingSession("meeting-1");
  await begin("meeting-2", second);

  assert.equal(engine.stopRecordingFromIndicator(1), false);
  assert.equal(engine.stopRecordingFromIndicator("2"), false);
  assert.deepEqual(first.messages, []);
  assert.deepEqual(second.messages, []);

  assert.equal(engine.stopRecordingFromIndicator(2), true);
  assert.deepEqual(second.messages, [
    { channel: "meeting-stop-requested", payload: { sessionId: "meeting-2" } },
  ]);
});

test("the pill's stop does nothing once the recording renderer is gone", async () => {
  const { engine, begin } = createEngine();
  await begin("meeting-1", {
    isDestroyed: () => true,
    send: () => assert.fail("sent to a destroyed renderer"),
  });

  assert.equal(engine.stopRecordingFromIndicator(1), false);
});

test("the indicator level reads live chunks of the current session only", async () => {
  const { engine, owner, begin, advance } = createEngine();
  const ownerWebContents = owner();

  engine.recordMeetingAudioChunk("mic", LOUD_CHUNK);
  assert.equal(engine.takeRecordingIndicatorLevel(), null);

  await begin("meeting-1", ownerWebContents);
  assert.equal(engine.takeRecordingIndicatorLevel(), 0);

  engine.recordMeetingAudioChunk("system", LOUD_CHUNK, true);
  advance(50);
  assert.equal(engine.takeRecordingIndicatorLevel(), null);

  engine.recordMeetingAudioChunk("system", LOUD_CHUNK);
  advance(50);
  assert.ok(engine.takeRecordingIndicatorLevel() > 0.05);

  advance(MEETING_INDICATOR_LEVEL_HOLD_MS);
  assert.equal(engine.takeRecordingIndicatorLevel(), 0);

  engine.setRecordingMicMuted("meeting-1", true, ownerWebContents);
  engine.recordMeetingAudioChunk("mic", LOUD_CHUNK);
  advance(50);
  assert.equal(engine.takeRecordingIndicatorLevel(), null);

  engine.endRecordingSession("meeting-1");
  assert.equal(engine.takeRecordingIndicatorLevel(), null);
});

test("a new session does not inherit the previous session's level", async () => {
  const { engine, begin } = createEngine();

  await begin("meeting-1");
  engine.recordMeetingAudioChunk("mic", LOUD_CHUNK);
  engine.endRecordingSession("meeting-1");
  await begin("meeting-2");

  assert.equal(engine.takeRecordingIndicatorLevel(), 0);
});
