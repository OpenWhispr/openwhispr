const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Writable } = require("node:stream");

// Mic audio the renderer held while main connected arrives in one burst. These
// run the real ipcHandlers.js code paths (sliced, as meetingSystemAudioDegrade
// does) to pin that it is placed at its capture time, not its arrival.
const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");

const sliceBetween = (startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return source.slice(start, end);
};

const maxAgeMs = Number(
  /MEETING_STARTUP_AUDIO_MAX_AGE_MS = ([\d_]+);/.exec(source)[1].replace(/_/g, "")
);
const CHUNK = Buffer.alloc(480);
const privateTemp = path.resolve("private-temp");

function harness() {
  const events = [];
  const handlers = {};
  const spools = [];
  const context = {
    effectivePolicyManager: { getCurrent: () => ({ success: true, managed: false }) },
    app: { getVersion: () => "1.11.1" },
    productOperationAllowed: require("../../src/helpers/productPolicy").productOperationAllowed,
    meetingConnectionOptions: null,
    meetingClockByPcm: new WeakMap(),
    ...require("../../src/helpers/meetingCaptureClock"),
    Buffer,
    Date,
    path,
    debugLogger: { warn() {} },
    getUserTempDir: () => privateTemp,
    fs: {
      createWriteStream: (spoolPath, options) => {
        spools.push({ spoolPath, options });
        return new Writable({ write: (_buffer, _encoding, done) => done() });
      },
    },
    MEETING_STARTUP_AUDIO_MAX_AGE_MS: maxAgeMs,
    MEETING_MIC_REFERENCE_ALIGNMENT_MS: { native: 400 },
    meetingSystemAudioStrategy: "native",
    meetingSystemAudioHeard: false,
    meetingMicDiarizationStream: null,
    meetingMicDiarizationStartedAt: null,
    meetingMicDiarizationOpenFailed: false,
    meetingPendingMicChunks: [],
    meetingPendingAnalysisMicChunks: [],
    meetingAecEnabled: false,
    meetingLocalMode: false,
    meetingSystemAudioHandover: { acceptRendererChunk: () => "send" },
    _audioFeaturePolicy: { activeFailure: () => null },
    meetingDetectionEngine: null,
    isStartupBacklogChunk: require("../../src/helpers/meetingIndicatorLevel").isStartupBacklogChunk,
    processMeetingMicWithAec: () => false,
    meetingMicNeedsReferenceAlignment: () => true,
    meetingEchoLeakDetector: {
      analyzeMicChunk: (_buffer, at) => {
        events.push(["analyze", at]);
        return null;
      },
    },
    dispatchMeetingAudioBuffer: (_buffer, source, _synthetic, capturedAt) =>
      events.push(["dispatch", source, capturedAt]),
    ipcMain: { on: (channel, handler) => (handlers[channel] = handler) },
  };
  vm.createContext(context);
  vm.runInContext(
    `${sliceBetween("const flushPendingMeetingMicChunks =", "const meetingMicNeedsReferenceAlignment =")}
    ${sliceBetween("const sendMeetingAudio =", "// The Windows helper reports")}
    ${sliceBetween('ipcMain.on("meeting-transcription-send"', "this._stopMeetingForPolicy =")}`,
    context
  );
  return {
    context,
    events,
    handlers,
    spools,
    send: (capturedAt) => handlers["meeting-transcription-send"]({}, CHUNK, "mic", capturedAt),
  };
}

test("buffered startup mic audio anchors the in-person timeline at its capture time", () => {
  const { context, events, send } = harness();
  const capturedAt = Date.now() - 5000;
  send(capturedAt);
  assert.equal(context.meetingMicDiarizationStartedAt, capturedAt);
  // Analysed under its capture time and released at once: its reference would
  // have arrived long ago.
  assert.deepEqual(events, [
    ["analyze", capturedAt],
    ["dispatch", "mic", capturedAt],
  ]);

  events.length = 0;
  send(undefined);
  assert.deepEqual(events, [], "live audio still waits for its system reference");
});

test("a renderer's capture time is clamped to the connect window", () => {
  for (const [offset, expected] of [
    [60_000, 0],
    [-10 * maxAgeMs, -maxAgeMs],
  ]) {
    const { context, send } = harness();
    const before = Date.now();
    send(before + offset);
    const anchor = context.meetingMicDiarizationStartedAt - before;
    assert.ok(Math.abs(anchor - expected) < 1000, `offset ${offset} anchored at ${anchor}`);
  }
  const { context, send } = harness();
  const before = Date.now();
  send("not a time");
  assert.ok(context.meetingMicDiarizationStartedAt >= before);
});

// The spool holds the microphone for the whole meeting; on Linux the system temp
// dir is shared with every other account.
test("the raw mic spool is written to the private temp dir, readable by the user only", () => {
  const { spools, send } = harness();
  send(Date.now());
  assert.equal(spools.length, 1);
  assert.equal(path.dirname(spools[0].spoolPath), privateTemp);
  assert.match(path.basename(spools[0].spoolPath), /^ow-diarize-raw-mic-\d+-[a-z0-9]+\.pcm$/);
  assert.equal(spools[0].options?.mode, 0o600);
});

test("without private storage the mic keeps dispatching and does not retry a partial spool", () => {
  const { context, events, send } = harness();
  let attempts = 0;
  context.getUserTempDir = () => {
    attempts++;
    throw new Error("No private temp directory");
  };
  const capturedAt = Date.now() - 5000;
  send(capturedAt);
  send(capturedAt + 10);
  assert.equal(attempts, 1);
  assert.deepEqual(
    events.filter(([event]) => event === "dispatch"),
    [
      ["dispatch", "mic", capturedAt],
      ["dispatch", "mic", capturedAt + 10],
    ]
  );
});

// The floating pill's level skips the burst of held startup audio but follows
// every live chunk, native or from the renderer, Sarvam's filled-in capture
// time included.
test("only held startup audio is flagged as backlog for the pill's level", () => {
  for (const provider of [null, "sarvam-realtime"]) {
    const { context, handlers } = harness();
    context.meetingConnectionOptions = provider ? { provider } : null;
    const flags = [];
    context.meetingDetectionEngine = {
      recordMeetingAudioChunk: (_source, _buffer, startupBacklog) => flags.push(startupBacklog),
    };
    const renderer = { sender: { id: "control-panel" } };

    handlers["meeting-transcription-send"](renderer, CHUNK, "mic");
    handlers["meeting-transcription-send"](renderer, CHUNK, "mic", Date.now() - 2000);
    context.chunk = CHUNK;
    vm.runInContext(`sendMeetingAudio(chunk, "mic", false, ${Date.now()})`, context);

    assert.deepEqual(flags, [false, true, false], provider ?? "default provider");
  }
});
