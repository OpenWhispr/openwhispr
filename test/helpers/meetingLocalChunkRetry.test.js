const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  MAX_BACKLOG_CHUNK_MS,
  MAX_FRESH_CHUNK_MS,
  OVERLAP_PREFIX_MS,
  bufferDurationMs,
  bufferEntriesDurationMs,
  localBufferEntry,
  describeLocalChunk,
  silenceEchoWindows,
  takeReadyLocalChunk,
  deduplicateChunkSeam,
} = require("../../src/helpers/meetingLocalChunk");
const {
  requeueSelfHostedEntries,
  isTransientSelfHostedMeetingError,
} = require("../../src/helpers/selfHostedMeetingTranscription");
const { isLocalModelPolicyRefusal } = require("../../src/helpers/localModelPolicyGate");
const {
  fragmentFilterLanguages,
  isWrongScriptFragment,
} = require("../../src/helpers/meetingFragmentFilter");
const {
  computeChunkStats: realComputeChunkStats,
  resolveMicChunkAction,
} = require("../../src/helpers/meetingMicGate");
const { makeSine, toInt16Buffer } = require("./harness/pcmFixtures");

const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");

const sliceBetween = (startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return source.slice(start, end);
};

const speechEntry = (startAt, durationMs = 2000, freq = 320) =>
  localBufferEntry(toInt16Buffer(makeSine({ durationMs, freq })), { startAt });

function createRetryHarness({
  provider = "nvidia",
  model = "parakeet-tdt-0.6b-v3",
  nowFn = () => 1000,
  onRetrySleep,
  onTranscribe,
} = {}) {
  const rows = [];
  const errors = [];
  const stoppedForPolicy = [];
  const debugLogs = [];
  const retryWaits = [];
  const context = {
    rows,
    errors,
    stoppedForPolicy,
    debugLogs,
    retryWaits,
    meetingLocalBuffers: { mic: [], system: [] },
    meetingLocalTranscript: "",
    meetingLocalProvider: provider,
    meetingLocalModel: model,
    meetingLocalLanguage: "en",
    meetingConnectionOptions: null,
    meetingStartedAt: 0,
    meetingSpeakerIndexBase: 0,
    meetingDiarizationSegments: [],
    meetingLocalMode: true,
    meetingNoteId: null,
    meetingLocalWin: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (channel, payload) => {
          if (channel === "meeting-transcription-error") errors.push(payload);
        },
      },
    },
    parakeetManager: {
      transcribeLocalParakeet: async (...args) => onTranscribe("parakeet", ...args),
    },
    whisperManager: {
      transcribeLocalWhisper: async (...args) => onTranscribe("whisper", ...args),
    },
    debugLogger: {
      debug: (...args) => debugLogs.push(["debug", ...args]),
      error: (...args) => debugLogs.push(["error", ...args]),
    },
    _audioFeaturePolicy: { activeFailure: () => null },
    _meetingAdmission: { activeRefusal: () => null },
    _activeLocalMeetingLease: null,
    _localModelPolicy: { runWithLease: (_lease, fn) => fn() },
    _resolveWhisperVadOptions: () => ({}),
    _stopMeetingForPolicy: (code) => stoppedForPolicy.push(code),
    isSherpaLocalProvider: (value) => value === "nvidia" || value === "cohere",
    requeueSelfHostedEntries,
    isTransientSelfHostedMeetingError,
    isLocalModelPolicyRefusal,
    assertMeetingAllowed: () => {},
    assertMeetingProductAllowed: () => {},
    MAX_BACKLOG_CHUNK_MS,
    MAX_FRESH_CHUNK_MS,
    OVERLAP_PREFIX_MS,
    LOCAL_MEETING_CHUNK_INTERVAL_MS: 5000,
    LOCAL_MEETING_STOP_DRAIN_ERROR_LIMIT: 2,
    LOCAL_MEETING_RETRY_MAX_DECODE_MS: 30_000,
    LOCAL_MEETING_STOP_RETRY_DELAY_MS: 500,
    setTimeout: (fn, ms) => {
      retryWaits.push(ms);
      onRetrySleep?.(ms);
      queueMicrotask(fn);
      return 0;
    },
    bufferDurationMs,
    bufferEntriesDurationMs,
    localBufferEntry,
    describeLocalChunk,
    silenceEchoWindows,
    takeReadyLocalChunk,
    deduplicateChunkSeam,
    fragmentFilterLanguages,
    isWrongScriptFragment,
    downsample24kTo16k: (pcm) => pcm,
    pcm16ToWav: (pcm) => pcm,
    computeChunkStats: realComputeChunkStats,
    resolveMicChunkAction,
    isMeetingMicGateEnabled: () => false,
    evaluateMeetingMicEcho: () => ({ isEcho: false, shouldSuppress: false, reason: null }),
    isLiveSpeechCapturedInSystemSpool: () => false,
    shouldSuppressMicTranscriptSegment: () => ({ suppress: false }),
    shouldSkipDuplicateMicSegment: () => false,
    removePendingMicFinalsFor: () => [],
    removeRacingMicEntriesFor: () => [],
    hasRiskyMicDuplicateProfile: () => false,
    sendMeetingFinalSegment: ({ text }) => rows.push(text),
    getMeetingLatencyNowMs: () => 5000,
    Date: { now: () => nowFn() },
    Error,
    WeakSet,
    Math,
    Promise,
  };

  vm.createContext(context);
  const fns = vm.runInContext(
    `
    let meetingSelfHostedConfig = null;
    let meetingLocalTranscribePromise = null;
    const decodingLocalAudioStart = { mic: null, system: null };
    const shouldStopLocalDrain = () => Boolean(meetingLocalBuffers.drainAborted);
    ` +
      sliceBetween(
        "const transcribeLocalMeetingChunk =",
        "const settleLocalMeetingTranscription ="
      ) +
      "\n;({ transcribeLocalMeetingChunk, transcribeAllLocalBuffers });",
    context
  );

  return {
    context,
    rows,
    errors,
    stoppedForPolicy,
    retryWaits,
    nonOverlapCount: (channel = "system") =>
      context.meetingLocalBuffers[channel].filter((entry) => !entry.isOverlapPrefix).length,
    transcribeChunk: (channel = "system", opts = {}) =>
      fns.transcribeLocalMeetingChunk(channel, opts),
    transcribeAll: (opts = {}) => fns.transcribeAllLocalBuffers(opts),
  };
}

test("local invalid_response retries once and delivers transcript when retry succeeds", async () => {
  for (const [provider, model] of [
    ["nvidia", "parakeet-tdt-0.6b-v3"],
    ["whisper", "base"],
  ]) {
    let calls = 0;
    const h = createRetryHarness({
      provider,
      model,
      onTranscribe: async () => {
        calls++;
        if (calls === 1) {
          return {
            success: false,
            error: "invalid_response",
            message: "Worker returned invalid JSON",
          };
        }
        return { success: true, text: "recovered line" };
      },
    });

    h.context.meetingLocalBuffers.system.push(speechEntry(0));

    assert.equal(await h.transcribeChunk("system"), "requeued");
    assert.deepEqual([...h.rows], []);
    assert.deepEqual([...h.errors], []);
    assert.equal(h.nonOverlapCount("system"), 1);

    assert.equal(await h.transcribeChunk("system"), true);
    assert.deepEqual([...h.rows], ["recovered line"]);
    assert.deepEqual([...h.errors], []);
    assert.equal(h.nonOverlapCount("system"), 0);
  }
});

test("thrown engine error retries once and recovers cleanly", async () => {
  let calls = 0;
  const h = createRetryHarness({
    onTranscribe: async () => {
      calls++;
      if (calls === 1) {
        throw new Error("connection closed");
      }
      return { success: true, text: "after crash recovery" };
    },
  });

  h.context.meetingLocalBuffers.mic.push(speechEntry(0));

  assert.equal(await h.transcribeChunk("mic"), "requeued");
  assert.deepEqual([...h.errors], []);
  assert.equal(h.nonOverlapCount("mic"), 1);

  assert.equal(await h.transcribeChunk("mic"), true);
  assert.deepEqual([...h.rows], ["after crash recovery"]);
  assert.deepEqual([...h.errors], []);
  assert.equal(h.nonOverlapCount("mic"), 0);
});

test("second failure on the same entry drops audio and reports meeting-transcription-error", async () => {
  const h = createRetryHarness({
    onTranscribe: async () => ({
      success: false,
      error: "invalid_response",
      message: "Worker returned invalid JSON",
    }),
  });

  h.context.meetingLocalBuffers.system.push(speechEntry(0));

  assert.equal(await h.transcribeChunk("system"), "requeued");
  assert.deepEqual([...h.errors], []);
  assert.equal(h.nonOverlapCount("system"), 1);

  assert.equal(await h.transcribeChunk("system"), "error");
  assert.deepEqual([...h.errors], ["Worker returned invalid JSON"]);
  assert.equal(h.nonOverlapCount("system"), 0);
});

test("slow failed decode exceeding retry budget is not requeued and reports error", async () => {
  let now = 1000;
  const h = createRetryHarness({
    nowFn: () => now,
    onTranscribe: async () => {
      now += 30_001;
      throw new Error("timed out");
    },
  });

  h.context.meetingLocalBuffers.system.push(speechEntry(0));

  assert.equal(await h.transcribeChunk("system"), "error");
  assert.deepEqual([...h.errors], ["timed out"]);
  assert.equal(h.nonOverlapCount("system"), 0);
});

test("mixed batch drops retried entry, keeps fresh entry for retry, and still reports lost audio", async () => {
  let calls = 0;
  const h = createRetryHarness({
    onTranscribe: async () => {
      calls++;
      if (calls <= 2) {
        return {
          success: false,
          error: "invalid_response",
          message: "Malformed worker output",
        };
      }
      return { success: true, text: "second chunk survived" };
    },
  });

  // Fail chunk A once so it gets marked in the WeakSet and requeued.
  h.context.meetingLocalBuffers.system.push(speechEntry(0, 2000));
  assert.equal(await h.transcribeChunk("system"), "requeued");
  assert.equal(h.nonOverlapCount("system"), 1);

  // New chunk B arrives before the retry runs; both fit into the next 15s decode.
  h.context.meetingLocalBuffers.system.push(speechEntry(2000, 2000));
  assert.equal(await h.transcribeChunk("system"), "error");

  // Chunk A was dropped (so audio was lost and an error must surface), while B stays queued.
  assert.deepEqual([...h.errors], ["Malformed worker output"]);
  assert.equal(h.nonOverlapCount("system"), 1);

  assert.equal(await h.transcribeChunk("system"), true);
  assert.deepEqual([...h.rows], ["second chunk survived"]);
  assert.equal(h.nonOverlapCount("system"), 0);
});

test("silence and skipped outcomes never retry and never emit errors", async () => {
  const silenceOutcomes = [
    { success: false, code: "NO_SPEECH_DETECTED", message: "No audio detected" },
    { success: false, message: "No audio detected" },
    { success: true, text: "", skipped: true },
  ];

  for (const outcome of silenceOutcomes) {
    const h = createRetryHarness({
      onTranscribe: async () => outcome,
    });
    h.context.meetingLocalBuffers.system.push(speechEntry(0));

    assert.equal(await h.transcribeChunk("system"), true);
    assert.deepEqual([...h.rows], []);
    assert.deepEqual([...h.errors], []);
    assert.equal(h.nonOverlapCount("system"), 0);
  }
});

test("policy refusal never retries, emits its code, and stops the meeting", async () => {
  const h = createRetryHarness({
    onTranscribe: async () => {
      const error = new Error("Model blocked by policy");
      error.code = "POLICY_MODEL_BLOCKED";
      throw error;
    },
  });

  h.context.meetingLocalBuffers.system.push(speechEntry(0));

  assert.equal(await h.transcribeChunk("system"), "error");
  assert.equal(h.nonOverlapCount("system"), 0);
  assert.equal(h.context.meetingLocalBuffers.drainAborted, true);
  assert.deepEqual([...h.errors], ["POLICY_MODEL_BLOCKED"]);
  assert.deepEqual([...h.stoppedForPolicy], ["POLICY_MODEL_BLOCKED"]);
});

test("overlap prefix entry is not requeued when a chunk fails", async () => {
  let calls = 0;
  const h = createRetryHarness({
    onTranscribe: async () => {
      calls++;
      if (calls === 1) {
        return {
          success: false,
          error: "invalid_response",
          message: "Malformed worker output",
        };
      }
      return { success: true, text: "fresh chunk recovered" };
    },
  });

  const overlap = Object.assign(
    localBufferEntry(toInt16Buffer(makeSine({ durationMs: 480, freq: 220 })), {
      startAt: 0,
    }),
    { isOverlapPrefix: true }
  );
  const fresh = speechEntry(480, 2000);
  h.context.meetingLocalBuffers.system.push(overlap, fresh);

  assert.equal(await h.transcribeChunk("system"), "requeued");
  assert.deepEqual([...h.errors], []);
  assert.equal(h.context.meetingLocalBuffers.system.length, 1);
  assert.equal(h.context.meetingLocalBuffers.system[0], fresh);

  assert.equal(await h.transcribeChunk("system"), true);
  assert.deepEqual([...h.rows], ["fresh chunk recovered"]);
  assert.deepEqual([...h.errors], []);
  assert.equal(h.nonOverlapCount("system"), 0);
});

test("stop flush retries a transient chunk failure automatically and continues draining", async () => {
  let calls = 0;
  const h = createRetryHarness({
    onTranscribe: async () => {
      calls++;
      if (calls === 1) {
        return {
          success: false,
          error: "invalid_response",
          message: "Worker returned invalid JSON",
        };
      }
      return { success: true, text: "line " + calls };
    },
  });

  // Four 7.5s entries (30s) exceed MAX_BACKLOG_CHUNK_MS (29s) so stop flush drains in two chunks
  // while staying within MAX_REQUEUE_BYTES (30s).
  h.context.meetingLocalBuffers.system.push(
    speechEntry(0, 7500),
    speechEntry(7500, 7500),
    speechEntry(15_000, 7500),
    speechEntry(22_500, 7500)
  );

  await h.transcribeAll({ periodic: false });

  assert.equal(calls, 3);
  assert.deepEqual([...h.errors], []);
  assert.equal(h.nonOverlapCount("system"), 0);
  assert.deepEqual([...h.rows], ["line 2", "line 3"]);
});

test("stop flush stops after two consecutive failures and reports error", async () => {
  let calls = 0;
  const h = createRetryHarness({
    onTranscribe: async () => {
      calls++;
      return {
        success: false,
        error: "invalid_response",
        message: "Persistent failure",
      };
    },
  });

  h.context.meetingLocalBuffers.system.push(speechEntry(0, 2000));

  await h.transcribeAll({ periodic: false });

  assert.equal(calls, 2);
  assert.deepEqual([...h.retryWaits], [500]);
  assert.equal(h.nonOverlapCount("system"), 0);
  assert.deepEqual([...h.errors], ["Persistent failure"]);
});

test("stop flush waits 500 ms before retrying so a crashed local engine can recover", async () => {
  let serverReady = false;
  let calls = 0;
  const h = createRetryHarness({
    onRetrySleep: () => {
      serverReady = true;
    },
    onTranscribe: async () => {
      calls++;
      if (!serverReady) {
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8178"), {
          code: "ECONNREFUSED",
        });
      }
      return { success: true, text: "last sentence saved" };
    },
  });

  h.context.meetingLocalBuffers.system.push(speechEntry(0, 2000));

  await h.transcribeAll({ periodic: false });

  assert.equal(calls, 2);
  assert.deepEqual([...h.retryWaits], [500]);
  assert.deepEqual([...h.errors], []);
  assert.equal(h.nonOverlapCount("system"), 0);
  assert.deepEqual([...h.rows], ["last sentence saved"]);
});

test("stop flush continues to later chunks after one chunk fails twice, stopping only on two consecutive failed chunks", async () => {
  // Part 1: Chunk 1 fails both attempts, Chunk 2 still drains cleanly.
  let part1Calls = 0;
  const h1 = createRetryHarness({
    onTranscribe: async () => {
      part1Calls++;
      if (part1Calls <= 2) {
        return { success: false, error: "invalid_response", message: "Chunk 1 corrupted" };
      }
      return { success: true, text: "chunk 2 survived" };
    },
  });
  h1.context.meetingLocalBuffers.system.push(
    speechEntry(0, 10_000),
    speechEntry(10_000, 10_000),
    speechEntry(20_000, 10_000)
  );
  await h1.transcribeAll({ periodic: false });
  assert.equal(part1Calls, 3);
  assert.deepEqual([...h1.errors], ["Chunk 1 corrupted"]);
  assert.deepEqual([...h1.rows], ["chunk 2 survived"]);
  assert.equal(h1.nonOverlapCount("system"), 0);

  // Part 2: Two consecutive permanently failing chunks stop before decoding Chunk 3.
  let part2Calls = 0;
  const h2 = createRetryHarness({
    onTranscribe: async () => {
      part2Calls++;
      if (part2Calls === 3) {
        h2.context.meetingLocalBuffers.system.push(speechEntry(30_000, 5000));
      }
      return { success: false, error: "invalid_response", message: "Engine broken" };
    },
  });
  h2.context.meetingLocalBuffers.system.push(
    speechEntry(0, 10_000),
    speechEntry(10_000, 10_000),
    speechEntry(20_000, 10_000)
  );
  await h2.transcribeAll({ periodic: false });
  assert.equal(part2Calls, 4);
  assert.deepEqual([...h2.errors], ["Engine broken", "Engine broken"]);
  assert.equal(h2.nonOverlapCount("system"), 1);
});
