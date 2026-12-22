const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { isTransientMeetingConnectionError } = require("../../src/helpers/meetingConnectionStartup");
const { sendMeetingStreamingAudio } = require("../../src/helpers/meetingStreamingProviders");
const { isOpenAiLiveTranscribeModel } = require("../../src/models/appTranscriptionProviders");

// The meeting dispatch/start/teardown paths live inside the IPCHandlers
// registration closure, so — like ipcPolicyHeaderCoverage.test.js — this pins
// the wiring at the source level.
const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");

test("every meeting realtime connect labels the stream and gives system its own VAD threshold", () => {
  assert.match(source, /const MEETING_SYSTEM_VAD_THRESHOLD = 0\.3;/);
  // Initial connect and mid-meeting reconnect both go through the helper; a
  // bare ...connectOpts spread would silently drop the system channel's
  // threshold and its stream label.
  assert.equal(
    (
      source.match(
        /\.\.\.withMeetingSourceConnectOpts\(connectOpts, source, options\.provider\)/g
      ) ?? []
    ).length,
    2
  );
  assert.doesNotMatch(source, /connect\(\{ apiKey: secret, token: secret, \.\.\.connectOpts \}\)/);
});

test("meeting sockets request manual turns only for BYOK OpenAI GPT-Live-Transcribe", () => {
  const start = source.indexOf("const withMeetingSourceConnectOpts =");
  const end = source.indexOf("const reconnectMeetingStreams =", start);
  assert.ok(start >= 0 && end > start);
  const getConnectOpts = vm.runInNewContext(
    `${source.slice(start, end)}\nwithMeetingSourceConnectOpts`,
    { isOpenAiLiveTranscribeModel, MEETING_SYSTEM_VAD_THRESHOLD: 0.3 }
  );
  const byok = { mode: "byok", model: "gpt-live-transcribe" };
  const mic = getConnectOpts(byok, "mic", "openai-realtime");
  assert.deepEqual({ ...mic }, { ...byok, streamLabel: "mic", manualMeetingTurns: true });

  const snapshot = { ...byok, model: "gpt-live-transcribe-2026-08-21" };
  const system = getConnectOpts(snapshot, "system", "openai-realtime");
  assert.deepEqual(
    { ...system },
    { ...snapshot, streamLabel: "system", manualMeetingTurns: true, vadThreshold: 0.3 }
  );

  assert.equal(
    getConnectOpts({ ...byok, mode: "openwhispr" }, "mic", "openai-realtime").manualMeetingTurns,
    undefined
  );
  assert.equal(getConnectOpts(byok, "mic", "enterprise-realtime").manualMeetingTurns, undefined);
  assert.equal(
    getConnectOpts({ ...byok, model: "gpt-4o-mini-transcribe" }, "mic", "openai-realtime")
      .manualMeetingTurns,
    undefined
  );
});

test("failed meeting commits mark the transcript incomplete while completed silence does not", async () => {
  const start = source.indexOf("const drainMeetingStream =");
  const end = source.indexOf("const resetMeetingStreamingState =", start);
  assert.ok(start >= 0 && end > start);
  const context = { meetingTranscriptIncomplete: false, drainingMeetingStreams: new Map() };
  const drain = vm.runInNewContext(`${source.slice(start, end)}\ndrainMeetingStream`, context);
  const runDrain = async (result) => {
    context.meetingTranscriptIncomplete = false;
    drain({ disconnect: async () => result });
    await Promise.all(context.drainingMeetingStreams.values());
    return context.meetingTranscriptIncomplete;
  };

  assert.equal(await runDrain({ text: "", finalStatus: "completed" }), false);
  assert.equal(await runDrain({ text: "", finalStatus: "failed" }), true);
  assert.equal(await runDrain({ text: "some text", partialTranscript: true }), true);
});

test("streaming dispatch logs system-channel levels", () => {
  assert.match(
    source,
    /source === "system" && buffer\.length >= 2[\s\S]{0,400}?"Meeting system audio stats"/
  );
});

test("silent system audio warning arms on start and clears on every teardown path", () => {
  // Armed only when a system-audio strategy is active (never for mic-only).
  assert.match(
    source,
    /result\.systemAudioStrategy && result\.systemAudioStrategy !== "unsupported"[\s\S]{0,160}?armMeetingSystemAudioSilenceTimer\(/
  );
  assert.match(source, /send\("meeting-system-audio-silent", \{ systemAudioStrategy \}\)/);
  // Normal/forced stop and error rollback both clear the one-shot timer.
  const rollbackStart = source.indexOf("const rollbackMeetingTranscriptionStart");
  const stopStart = source.indexOf("const stopMeetingTranscription");
  assert.ok(rollbackStart >= 0 && stopStart > rollbackStart);
  const rollbackSection = source.slice(
    rollbackStart,
    source.indexOf("const setupDictationCallbacks")
  );
  assert.match(rollbackSection, /clearMeetingSystemAudioSilenceTimer\(\);/);
  const stopSection = source.slice(
    stopStart,
    source.indexOf("const meetingTranscriptionLifecycle")
  );
  assert.match(stopSection, /clearMeetingSystemAudioSilenceTimer\(\);/);
});

test("a silent Windows capture hands the live session to renderer loopback", () => {
  // probe/activation success cannot see this failure, so the helper's own
  // capture_silent warning is the only trigger back to the Chromium fallback.
  assert.match(
    source,
    /if \(code === "capture_silent"\) \{\s*degradeMeetingSystemAudioToLoopback\(event\);/
  );
  assert.match(
    source,
    /onChunk: \(chunk, nativeClock\) => \{\s*if \(!meetingSystemAudioHandover\.acceptNativeChunk\(chunk\)\) return;/
  );

  // Leaking the latch across sessions would pin the fallback off for the rest
  // of the app's life, so it resets everywhere the heard-audio latch does.
  assert.equal(
    (
      source.match(
        /meetingSystemAudioHeard = false;\s*\n\s*meetingSystemAudioHandover\.reset\(\);/g
      ) ?? []
    ).length,
    2
  );
});

test("the system-audio watchdog is armed beside the silence timer and torn down with it", () => {
  // Same gate as the one-shot warning: never armed for a mic-only session.
  assert.match(
    source,
    /result\.systemAudioStrategy && result\.systemAudioStrategy !== "unsupported"[\s\S]{0,240}?startMeetingSystemAudioWatchdog\(meetingConnectionWin, result\.systemAudioStrategy\)/
  );
  // Only the macOS tap emits a chunk per period, so only it can be judged on
  // delivery gaps; the loopback helpers may legitimately go idle.
  assert.match(source, /watchesDelivery: systemAudioStrategy === "native"/);

  // The ticker is the only timer the controller owns, and leaking one would
  // keep judging a session that has already ended.
  assert.match(
    source,
    /const stopMeetingSystemAudioWatchdog = \(\) => \{[\s\S]{0,400}?clearMeetingSystemAudioTicker\(\);[\s\S]{0,300}?meetingSystemAudioWatchdog\.stop\(\);/
  );

  // Arming runs after capture has started and attached itself, so it must clear
  // only the ticker. Calling the full teardown here detaches the capture the
  // start path just installed, which is how the first draft shipped a watchdog
  // that reported stalls it could not recover from.
  const armStart = source.indexOf("const startMeetingSystemAudioWatchdog");
  assert.ok(armStart >= 0);
  const armSection = source.slice(
    armStart,
    source.indexOf("const rollbackMeetingTranscriptionStart")
  );
  assert.match(armSection, /clearMeetingSystemAudioTicker\(\);/);
  assert.doesNotMatch(armSection, /stopMeetingSystemAudioWatchdog\(\);/);
  assert.doesNotMatch(armSection, /detachCapture\(\)/);

  // Every path that clears the one-shot timer also stops the watchdog, plus the
  // mic-only fallback, which strands the restart hook on a dead manager.
  for (const [label, from, to] of [
    ["rollback", "const rollbackMeetingTranscriptionStart", "const setupDictationCallbacks"],
    ["stop", "const stopMeetingTranscription", "const meetingTranscriptionLifecycle"],
    ["mic-only fallback", "const fallBackToMicOnly", "const startMeetingSystemAudio = async"],
  ]) {
    const start = source.indexOf(from);
    const end = source.indexOf(to);
    assert.ok(start >= 0 && end > start, `${label} section not found`);
    assert.match(source.slice(start, end), /stopMeetingSystemAudioWatchdog\(\);/, label);
  }
});

test("the watchdog sees every system chunk and the helper's device warning", () => {
  // The audible check used to be skipped once the call had been heard, which is
  // exactly the window in which the tap dies (#1990).
  assert.match(
    source,
    /const audible = rms >= MEETING_MIC_SILENCE_RMS \|\| peak >= MEETING_MIC_SILENCE_PEAK;\s*meetingSystemAudioWatchdog\.recordChunk\(audible\);/
  );
  assert.match(
    source,
    /if \(code === "device_invalidated"\) \{\s*meetingSystemAudioWatchdog\.reportDeviceInvalidated\(\);/
  );

  // Recovery bounces the helper process, so the capture must be attached by the
  // same call that started it, not by the arming path.
  const managedStart = source.indexOf("const startManagedMeetingSystemAudio");
  assert.ok(managedStart >= 0);
  const managedSection = source.slice(managedStart, source.indexOf("const fallBackToMicOnly"));
  assert.match(
    managedSection,
    /meetingSystemAudioWatchdog\.attachCapture\(\{\s*stop: \(\) => manager\.stop\(\),\s*start: startCapture,/
  );

  // The interruption reaches the renderer; a log-only warning would leave the
  // user watching a recording that has stopped hearing the call.
  assert.match(source, /send\("meeting-system-audio-interrupted", payload\)/);
});

test("meeting connects forward the credential mode", () => {
  // The Deepgram client picks its Authorization scheme from `mode`; both meeting
  // connectOpts are built by hand, so omitting it re-authenticates Note Recording
  // as managed (#2140). Scoped by sample rate so an unrelated connectOpts cannot
  // drag the assertion off target.
  const connectOptsBlocks =
    source.match(/const connectOpts = \{[^}]*sampleRate: MEETING_STREAM_SAMPLE_RATE,[^}]*\};/g) ??
    [];
  assert.equal(connectOptsBlocks.length, 2, "initial connect and reconnect each build connectOpts");
  for (const block of connectOptsBlocks) {
    // Anchored: an unanchored match also accepts the key commented out.
    assert.match(block, /^\s*mode: options\.mode,$/m);
  }
});

test("a mid-meeting renewal refused for the session reports the sign-in sentinel", () => {
  // The 55-minute renewal and reconnects mint new tokens; a stale session used to
  // reach the toast as the API's bare "Invalid session" (#2427).
  const reconnectCatch = source.slice(
    source.indexOf('debugLogger.error("Meeting stream reconnect failed"'),
    source.indexOf("return canRestoreOld;")
  );
  assert.match(
    reconnectCatch,
    /"meeting-transcription-error",\s*isSignInRefusal\(error\) \? "signInExpired" : error\.message/
  );
});

const meetingDrainHelpers = source.slice(
  source.indexOf("const stopMeetingReconnect ="),
  source.indexOf("const resetMeetingStreamingState =")
);

test("enterprise renewal cannot restore sockets after policy or configuration refusal", async () => {
  const start = source.indexOf("const reconnectMeetingStreams =");
  const end = source.indexOf("const assertMeetingAllowed =", start);
  assert.ok(start >= 0 && end > start);
  for (const code of [
    "PROVIDER_POLICY_CONFLICT",
    "POLICY_UNRESOLVABLE",
    "MANAGED_CONFIG_CHANGED",
    "ECONNRESET",
  ]) {
    let disconnected = 0;
    const streaming = {
      isConnected: true,
      disconnect: async () => disconnected++,
    };
    const system = { ...streaming };
    const target = { _meetingMicStreaming: streaming, _meetingSystemStreaming: system };
    const reconnect = vm.runInNewContext(
      `(function () { ${meetingDrainHelpers} ${source.slice(start, end)} return reconnectMeetingStreams; }).call(target)`,
      {
        target,
        meetingReconnectPromise: null,
        cancelMeetingReconnect: null,
        drainingMeetingStreams: new Map(),
        meetingLocalMode: false,
        meetingConnectionOptions: { provider: "enterprise-realtime" },
        meetingConnectionWin: { isDestroyed: () => false, webContents: { send() {} } },
        meetingReconnectCount: 0,
        meetingReconnectedAt: 0,
        MAX_MEETING_RECONNECTS: 3,
        MEETING_RECONNECT_STABLE_MS: 10000,
        resolveEnterpriseMeetingOptions: async () => {
          throw Object.assign(new Error("replacement refused"), { code });
        },
        debugLogger: { error() {} },
        requeueUnsentMeetingAudio() {},
        resetMeetingReconnectAudio() {},
        meetingReconnectAudioBytes: { mic: 0, system: 0 },
        isSignInRefusal: () => false,
        isAudioPolicyRefusal: () => false,
      }
    );
    const recoverable = code === "ECONNRESET";
    assert.equal(await reconnect({ restoreOldOnFailure: true }), recoverable, code);
    assert.equal(disconnected, recoverable ? 0 : 2, code);
    assert.equal(target._meetingMicStreaming, recoverable ? streaming : null, code);
    assert.equal(target._meetingSystemStreaming, recoverable ? system : null, code);
  }
});

function reconnectHarness(Streaming, options, overrides = {}) {
  const start = source.indexOf("const reconnectMeetingStreams =");
  const end = source.indexOf("const assertMeetingAllowed =", start);
  const disconnect = source.slice(
    source.indexOf("const disconnectMeetingStreaming ="),
    source.indexOf("const clearMeetingSystemAudioSilenceTimer =")
  );
  const target = {
    _meetingMicStreaming: new Streaming(),
    _meetingSystemStreaming: new Streaming(),
  };
  const context = {
    target,
    cancelMeetingReconnect: null,
    drainingMeetingStreams: new Map(),
    resetMeetingStreamingState() {
      target._meetingMicStreaming = null;
      target._meetingSystemStreaming = null;
    },
    meetingReconnectPromise: null,
    meetingLocalMode: false,
    meetingConnectionOptions: options,
    meetingConnectionWin: { isDestroyed: () => false, webContents: { send() {} } },
    meetingConnectionKey: "key",
    meetingReconnectAudioBytes: { mic: 0, system: 0 },
    meetingTranscriptIncomplete: false,
    MEETING_STOP_REPLAY_TIMEOUT_MS: 100,
    setTimeout,
    clearTimeout,
    meetingReconnectCount: 0,
    meetingReconnectedAt: 0,
    meetingReconnectReplaySources: new Set(),
    MAX_MEETING_RECONNECTS: 3,
    MEETING_RECONNECT_STABLE_MS: 10000,
    MEETING_STREAM_SAMPLE_RATE: 24000,
    credentialGeneration: 0,
    resolveEnterpriseMeetingOptions: async (_event, current) => current,
    enterpriseMeetingConnectOptions: async () => ({}),
    getMeetingConnectionKey: () => "key",
    getMeetingStreamingClient: () => Streaming,
    attachMeetingStreamingHandlers() {},
    fetchRealtimeToken: async (_event, _options, streams) => (streams ? ["k", "k"] : "k"),
    withMeetingSourceConnectOpts: (connectOpts) => connectOpts,
    assertMeetingAllowed() {},
    requeueUnsentMeetingAudio() {},
    replayMeetingReconnectAudio: () => true,
    // A replay empties the queue, as the handler's reset does.
    resetMeetingReconnectAudio() {
      context.meetingReconnectAudioBytes = { mic: 0, system: 0 };
    },
    debugLogger: { error() {}, info() {} },
    isSignInRefusal: () => false,
    isAudioPolicyRefusal: () => false,
    ...overrides,
  };
  const actions = vm.runInNewContext(
    `(function () {
      ${meetingDrainHelpers}
      ${source.slice(start, end)}
      ${disconnect}
      return {reconnect: reconnectMeetingStreams, disconnect: disconnectMeetingStreaming};
    }).call(target)`,
    context
  );
  return { ...actions, target, context };
}

// OpenWhispr Cloud takes the speaker limit only as the system track connects.
function cloudLimitHarness({ connect = async () => {} } = {}) {
  const errors = [];
  const timers = new Map();
  const connected = [];
  let limit = 1;
  class Streaming {
    isConnected = true;
    speakerDiarizationOptions = { enabled: true, maxSpeakers: 1 };
    async connect({ speakerDiarizationOptions }) {
      await connect();
      connected.push(this);
      this.speakerDiarizationOptions = speakerDiarizationOptions;
    }
    async disconnect() {
      this.isConnected = false;
    }
  }
  const { target, context, disconnect } = reconnectHarness(
    Streaming,
    { provider: "gemini-realtime", mode: "openwhispr" },
    {
      setTimeout: (run, ms) => {
        const id = Symbol(ms);
        timers.set(id, run);
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
      meetingReconnectCount: 2,
      meetingConnectionWin: {
        isDestroyed: () => false,
        webContents: { send: (channel) => errors.push(channel) },
      },
      resolveDiarizationEnabled: () => true,
      resolveSessionSpeakerLimit: () => ({ maxSpeakers: limit }),
      withMeetingSourceConnectOpts: (connectOpts, source) => ({
        ...connectOpts,
        ...(source === "system" && {
          speakerDiarizationOptions: { enabled: true, maxSpeakers: limit },
        }),
      }),
      debugLogger: { error() {}, info() {}, debug() {} },
    }
  );
  target._gatewayOnlineDiarizationActive = true;
  return {
    target,
    context,
    disconnect,
    errors,
    timers,
    connected,
    setLimit(next) {
      limit = next;
      target._applyGatewaySpeakerLimit();
    },
    async settle() {
      const due = [...timers.values()];
      timers.clear();
      await Promise.all(due.map((run) => run()));
    },
  };
}

test("a speaker count changed mid-call reaches Cloud through one new system connection", async () => {
  const { target, context, connected, timers, setLimit, settle } = cloudLimitHarness();
  const { _meetingMicStreaming: mic, _meetingSystemStreaming: system } = target;

  for (const next of [2, 3, 4]) setLimit(next);
  assert.equal(timers.size, 1, "a run of presses opens one connection");
  await settle();

  assert.equal(connected.length, 1);
  assert.equal(target._meetingSystemStreaming, connected[0]);
  assert.equal(connected[0].speakerDiarizationOptions.maxSpeakers, 4);
  assert.equal(system.isConnected, false, "the old system socket is drained");
  assert.equal(target._meetingMicStreaming, mic);
  assert.equal(context.meetingReconnectCount, 2, "the allowance for drops is untouched");

  setLimit(4);
  await settle();
  assert.equal(connected.length, 1, "an unchanged count opens nothing");

  setLimit(2);
  target._gatewayOnlineDiarizationActive = false;
  await settle();
  assert.equal(connected.length, 1, "nor does one when Cloud isn't telling speakers apart");
});

test("a speaker count Cloud can't be given keeps the live connection, without an error", async () => {
  const { target, errors, setLimit, settle } = cloudLimitHarness({
    connect: async () => {
      throw new Error("connect failed");
    },
  });
  const system = target._meetingSystemStreaming;
  setLimit(3);
  await settle();
  assert.equal(target._meetingSystemStreaming, system);
  assert.equal(system.isConnected, true);
  assert.deepEqual(errors, []);

  // The old socket dropped meanwhile, so the track really is gone.
  setLimit(3);
  system.isConnected = false;
  await settle();
  assert.deepEqual(errors, ["meeting-transcription-error"]);
});

test("a stopped recording opens no connection for a count changed just before", async () => {
  const { connected, disconnect, timers, setLimit } = cloudLimitHarness();
  setLimit(3);
  await disconnect({ replayQueued: true });
  assert.equal(timers.size, 0);
  assert.equal(connected.length, 0);
});

test("reconnects that keep failing right after they succeed run out; ones that hold start over", async () => {
  let now = 100000;
  class Streaming {
    isConnected = false;
    async connect() {
      this.isConnected = true;
    }
    async disconnect() {}
  }
  const { target, reconnect } = reconnectHarness(
    Streaming,
    { provider: "elevenlabs-realtime", mode: "byok" },
    {
      Date: { now: () => now },
    }
  );
  // The provider accepts each handshake, then drops the new sockets a second later.
  const dropAndReconnect = () => {
    now += 1000;
    target._meetingMicStreaming.isConnected = false;
    target._meetingSystemStreaming.isConnected = false;
    return reconnect();
  };

  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal(await dropAndReconnect(), true, `attempt ${attempt}`);
  }
  assert.equal(await dropAndReconnect(), false, "the fourth quick failure is not retried");

  // Sockets that stayed up past the stability window earn a fresh set of attempts.
  now += 10000;
  assert.equal(await dropAndReconnect(), true);
});

test("single-track drop reconnects only the dropped track and preserves the healthy sibling socket", async () => {
  let connectCount = 0;
  let tokenStreamRequests = [];
  class Streaming {
    constructor() {
      this.isConnected = true;
      this.disconnected = false;
    }
    async connect() {
      connectCount += 1;
      this.isConnected = true;
    }
    async disconnect() {
      this.disconnected = true;
      this.isConnected = false;
    }
  }

  const { target, reconnect } = reconnectHarness(
    Streaming,
    { provider: "deepgram-realtime", mode: "byok" },
    {
      fetchRealtimeToken: async (_event, _options, opts) => {
        tokenStreamRequests.push(opts?.streams ?? 1);
        return opts?.streams === 2 ? ["k1", "k2"] : "k1";
      },
    }
  );
  const healthySystem = target._meetingSystemStreaming;
  const droppedMic = target._meetingMicStreaming;
  droppedMic.isConnected = false;

  assert.equal(await reconnect({ failedSource: "mic" }), true);
  assert.equal(connectCount, 1, "only the dropped mic track should connect");
  assert.deepEqual(tokenStreamRequests, [1], "only 1 token should be requested");
  assert.equal(target._meetingSystemStreaming, healthySystem, "healthy system socket stays intact");
  assert.equal(healthySystem.disconnected, false);
  assert.notEqual(target._meetingMicStreaming, droppedMic, "dropped mic socket is replaced");
});

test("staggered dual-track drop reconnects sibling track if it drops while the first track reconnect is in flight", async () => {
  let releaseMicToken;
  const micTokenGate = new Promise((resolve) => {
    releaseMicToken = resolve;
  });
  let tokenCalls = 0;
  const resetCalls = [];
  const replayedSources = [];

  class Streaming {
    constructor() {
      this.isConnected = true;
    }
    async connect() {
      this.isConnected = true;
    }
    async disconnect() {
      this.isConnected = false;
    }
  }

  const { target, reconnect, context } = reconnectHarness(
    Streaming,
    { provider: "deepgram-realtime", mode: "byok" },
    {
      fetchRealtimeToken: async () => {
        tokenCalls += 1;
        if (tokenCalls === 1) await micTokenGate;
        return `k${tokenCalls}`;
      },
      replayMeetingReconnectAudio: (source) => {
        replayedSources.push(source);
        return true;
      },
      resetMeetingReconnectAudio: (source = null) => {
        resetCalls.push(source);
        if (source) {
          context.meetingReconnectReplaySources.delete(source);
        } else {
          context.meetingReconnectReplaySources.clear();
        }
      },
    }
  );

  const oldMic = target._meetingMicStreaming;
  const oldSystem = target._meetingSystemStreaming;
  oldMic.isConnected = false;

  // 1. Mic drops first and begins reconnecting in flight.
  const micRecovery = reconnect({ failedSource: "mic" });
  await Promise.resolve();

  // 2. While mic token fetch is in flight, system ALSO drops.
  oldSystem.isConnected = false;
  const systemRecovery = reconnect({ failedSource: "system" });
  assert.equal(context.meetingReconnectReplaySources.has("system"), true);

  // 3. Unblock mic reconnect: mic recovers WITHOUT wiping system's replay state, then system recovers.
  releaseMicToken();
  const [micOk, sysOk] = await Promise.all([micRecovery, systemRecovery]);
  assert.equal(micOk, true);
  assert.equal(sysOk, true);
  assert.notEqual(target._meetingMicStreaming, oldMic);
  assert.notEqual(target._meetingSystemStreaming, oldSystem);
  assert.equal(target._meetingMicStreaming.isConnected, true);
  assert.equal(target._meetingSystemStreaming.isConnected, true);
  assert.deepEqual(replayedSources, ["mic", "system"]);
  assert.equal(resetCalls[0], "mic", "first pass clears only mic so system replay audio survives");
  assert.equal(context.meetingReconnectCount, 1, "same outage does not double-count attempts");
});

test("a user stop reports an interrupted Sarvam final and keeps the accepted words", async () => {
  const { EventEmitter } = require("node:events");
  const { SarvamMeetingStreaming } = require("../../src/helpers/sarvamRealtimeStreaming");
  class Socket extends EventEmitter {
    send() {}
    close() {}
    receive(event) {
      this.emit("message", JSON.stringify(event));
    }
  }
  const options = { provider: "sarvam-realtime", model: "saaras:v4", mode: "byok" };
  const { disconnect, target } = reconnectHarness(SarvamMeetingStreaming, options);
  const stream = new SarvamMeetingStreaming(Socket);
  target._meetingMicStreaming = stream;
  const ready = stream.connect({ ...options, apiKey: "saved" });
  stream.ws.receive({ event: "session.begin" });
  await ready;
  stream.sendAudio(Buffer.alloc(4800), 1000);
  stream.ws.receive({ event: "transcript.final", utterance_idx: 0, text: "Opening." });
  stream.ws.receive({ event: "transcript.partial", utterance_idx: 1, text: "Last words." });
  const stopping = disconnect({ replayQueued: true });
  stream.ws.emit("close", 1006);
  assert.equal(await stopping, true);
  assert.deepEqual(stream.completedSegments, ["Opening."]);
});

for (const timing of ["before", "after"]) {
  test(`meeting stop ${timing} the Sarvam replacement handshake closes every socket and drains the original final`, async () => {
    const { EventEmitter } = require("node:events");
    const { SarvamMeetingStreaming } = require("../../src/helpers/sarvamRealtimeStreaming");
    const clients = [];
    class Socket extends EventEmitter {
      send() {}
      close() {
        this.closed = true;
      }
      receive(event) {
        this.emit("message", JSON.stringify(event));
      }
    }
    class Client extends SarvamMeetingStreaming {
      constructor() {
        super(Socket);
        clients.push(this);
      }
    }
    const options = { provider: "sarvam-realtime", model: "saaras:v4", mode: "byok" };
    const { reconnect, disconnect, target } = reconnectHarness(Client, options);
    const original = target._meetingSystemStreaming;
    const ready = original.connect({ ...options, apiKey: "saved" });
    original.ws.receive({ event: "session.begin" });
    await ready;
    original.sendAudio(Buffer.alloc(4800), 1000);
    const finals = [];
    original.onFinalTranscript = (text) => finals.push(text);
    const recovered = reconnect();
    await new Promise(setImmediate);
    const replacements = clients.slice(2);
    assert.equal(replacements.length, 2);
    const finishHandshakes = () => {
      for (const stream of replacements) stream.ws.receive({ event: "session.begin" });
    };
    if (timing === "after") {
      finishHandshakes();
      await recovered;
      assert.equal(target._meetingSystemStreaming, replacements[1]);
    }
    let stopped = false;
    const stopping = disconnect().then(() => {
      stopped = true;
    });
    if (timing === "before") finishHandshakes();
    await recovered;
    await new Promise(setImmediate);
    assert.equal(stopped, false, "the healthy original socket still owes its final");
    assert.ok(replacements.every((stream) => stream.ws.closed && !stream.isConnected));
    original.ws.receive({ event: "transcript.final", utterance_idx: 0, text: "last words" });
    original.ws.receive({ event: "session.end" });
    await stopping;
    assert.deepEqual(finals, ["last words"]);
    assert.equal(original.ws.closed, true);
    assert.equal(target._meetingMicStreaming, null);
    assert.equal(target._meetingSystemStreaming, null);
  });
}

for (const timing of ["ready", "stalled"]) {
  test(`user stop with queued audio gives a ${timing} reconnect a bounded chance to replay`, async () => {
    const gate = Promise.withResolvers();
    const clients = [];
    const sent = [];
    class Client {
      constructor() {
        clients.push(this);
      }
      async connect() {
        await gate.promise;
        this.isConnected = true;
      }
      async disconnect({ commit = true } = {}) {
        this.closed = true;
        this.committed = commit;
      }
    }
    let expire;
    const { reconnect, disconnect } = reconnectHarness(
      Client,
      { provider: "sarvam-realtime" },
      {
        setTimeout: (callback) => {
          expire = callback;
        },
        clearTimeout() {},
        meetingReconnectAudioBytes: { mic: 48000, system: 0 },
        replayMeetingReconnectAudio: (source, client) => {
          if (source === "mic") sent.push(client);
          return true;
        },
      }
    );
    const recovery = reconnect();
    await new Promise(setImmediate);
    const stopping = disconnect({ replayQueued: true });
    await new Promise(setImmediate);
    assert.ok(!clients[2].closed);
    if (timing === "ready") gate.resolve();
    else expire();
    const incomplete = await stopping;
    assert.equal(incomplete, timing === "stalled");
    gate.resolve();
    await recovery;
    assert.deepEqual(sent, timing === "ready" ? [clients[2]] : []);
    assert.ok(clients.every((client) => client.closed));
    assert.equal(clients[2].committed, timing === "ready");
  });
}

test("a user stop whose reconnect was overtaken reports the audio it never replayed", async () => {
  const gate = Promise.withResolvers();
  class Client {
    async connect() {
      await gate.promise;
      this.isConnected = true;
    }
    async disconnect() {
      this.closed = true;
    }
  }
  const replayed = [];
  const { reconnect, disconnect, context } = reconnectHarness(
    Client,
    { provider: "sarvam-realtime" },
    {
      meetingReconnectAudioBytes: { mic: 48000, system: 0 },
      replayMeetingReconnectAudio: (source) => {
        replayed.push(source);
        return true;
      },
    }
  );
  const recovery = reconnect();
  await new Promise(setImmediate);
  const stopping = disconnect({ replayQueued: true });
  await new Promise(setImmediate);
  // The owning window changed, so this reconnect gives up without replaying.
  context.meetingConnectionWin = { isDestroyed: () => false, webContents: { send() {} } };
  gate.resolve();
  assert.equal(await recovery, true);
  assert.equal(await stopping, true, "the queued audio was never transcribed");
  assert.deepEqual(replayed, []);
});

for (const when of ["before token lookup", "during token lookup", "during handshake"]) {
  test(`Sarvam prepare/start refuses a credential replacement ${when}`, async () => {
    let key = "original";
    const gate = Promise.withResolvers();
    const clients = [];
    let reads = 0;
    class Client {
      constructor() {
        clients.push(this);
      }
      async connect() {
        if (when === "during handshake") await gate.promise;
        this.isConnected = true;
      }
      async disconnect() {
        this.closed = true;
      }
    }
    const target = {};
    const start = source.indexOf("const connectRealtimeStreaming =");
    const guard = source.slice(
      source.indexOf("const assertMeetingCredential ="),
      source.indexOf("const resolveEnterpriseMeetingOptions =")
    );
    const code =
      guard + source.slice(start, source.indexOf("// System audio captured in main", start));
    const connect = vm.runInNewContext(
      `(function(){ ${code} return connectRealtimeStreaming; }).call(target)`,
      {
        target,
        changedSarvamCredential: () =>
          Object.assign(new Error("key changed"), { code: "PROVIDER_CREDENTIAL_CHANGED" }),
        getMeetingConnectionKey: () => key,
        getMeetingStreamingClient: () => Client,
        meetingConnectionOptions: null,
        meetingConnectionKey: null,
        BrowserWindow: { fromWebContents: () => ({}) },
        MEETING_STREAM_SAMPLE_RATE: 24000,
        enterpriseMeetingConnectOptions: async () => ({}),
        getMeetingSystemAudioPlan: async () => {
          if (when === "before token lookup") await gate.promise;
          return { mode: "native" };
        },
        fetchRealtimeToken: async () => {
          reads++;
          if (when === "during token lookup") await gate.promise;
          return [key, key];
        },
        attachMeetingStreamingHandlers() {},
        withMeetingSourceConnectOpts: (options) => options,
        assertMeetingAllowed() {},
        assertMeetingProductAllowed() {},
        isTransientMeetingConnectionError,
      }
    );
    const ready = connect(
      { sender: {} },
      { provider: "sarvam-realtime", mode: "byok" },
      new AbortController().signal,
      key
    );
    await new Promise(setImmediate);
    key = "changed";
    gate.resolve();
    await assert.rejects(ready, { code: "PROVIDER_CREDENTIAL_CHANGED" });
    assert.equal(reads, when === "before token lookup" ? 0 : 1);
    assert.equal(clients.length, when === "during handshake" ? 2 : 0);
    assert.ok(clients.every((client) => client.closed));
  });
}

for (const when of ["before reconnect", "during token lookup", "during handshake"]) {
  test(`Sarvam meeting key changed ${when} cannot authenticate or replay the capture under a replacement key`, async () => {
    const gate = Promise.withResolvers();
    const clients = [];
    const replayed = [];
    const policyStops = [];
    let key = when === "before reconnect" ? "changed" : "original";
    let reads = 0;
    class Client {
      constructor() {
        clients.push(this);
      }
      async connect() {
        this.connected = true;
        if (when === "during handshake") await gate.promise;
        this.isConnected = true;
      }
      async disconnect() {
        this.closed = true;
      }
    }
    const { reconnect, target } = reconnectHarness(
      Client,
      { provider: "sarvam-realtime", mode: "byok" },
      {
        meetingConnectionKey: "original",
        getMeetingConnectionKey: () => key,
        fetchRealtimeToken: async () => {
          reads++;
          if (when === "during token lookup") await gate.promise;
          return [key, key];
        },
        replayMeetingReconnectAudio: (source) => {
          replayed.push(source);
          return true;
        },
      }
    );
    target._stopMeetingForPolicy = (reason, _expectedSessionId, auditReason) => {
      policyStops.push([reason, auditReason]);
    };
    const recovery = reconnect();
    await new Promise(setImmediate);
    key = "changed";
    gate.resolve();
    await recovery;
    assert.deepEqual(policyStops, [["sarvamCredentialChanged", "error"]]);
    assert.deepEqual(replayed, []);
    assert.equal(reads, when === "before reconnect" ? 0 : 1);
    assert.ok(clients.slice(2).every((client) => client.closed || !client.connected));
    if (when !== "during handshake") assert.ok(clients.every((client) => !client.connected));
  });
}

test("a late token refusal from a stopped reconnect cannot end the next meeting", async () => {
  const token = Promise.withResolvers();
  class Client {
    async disconnect() {}
  }
  const { target, reconnect, disconnect } = reconnectHarness(
    Client,
    { provider: "enterprise-realtime" },
    {
      fetchRealtimeToken: () => token.promise,
      isAudioPolicyRefusal: () => true,
    }
  );
  const policyStops = [];
  target._stopMeetingForPolicy = (reason) => policyStops.push(reason);
  const recovery = reconnect();
  await new Promise(setImmediate);
  await disconnect();
  const replacement = new Client();
  target._meetingMicStreaming = replacement;
  token.reject(
    Object.assign(new Error("old meeting no longer allowed"), { code: "POLICY_UNRESOLVABLE" })
  );
  await recovery;
  assert.deepEqual(policyStops, []);
  assert.equal(target._meetingMicStreaming, replacement);
});

// Runs the real reconnect with its replay closures. The clients it connects record
// what they are sent, under the source the meeting attached them for.
function reconnectReplayHarness({ mic, system }) {
  const start = source.indexOf("const resetMeetingReconnectAudio =");
  const end = source.indexOf("const assertMeetingAllowed =", start);
  const replayed = { mic: [], system: [] };
  class Streaming {
    isConnected = false;
    async connect() {
      this.isConnected = true;
    }
    async disconnect() {}
    sendAudio(buffer, capturedAt) {
      replayed[this.label].push([buffer[0], capturedAt]);
      return true;
    }
  }
  const target = { _meetingMicStreaming: mic, _meetingSystemStreaming: system };
  const closures = vm.runInNewContext(
    `(function () {
      ${meetingDrainHelpers}
      ${source.slice(start, end)}
      return { reconnectMeetingStreams, queueMeetingReconnectAudio };
    }).call(target)`,
    {
      target,
      Buffer,
      sendMeetingStreamingAudio,
      cancelMeetingReconnect: null,
      drainingMeetingStreams: new Map(),
      meetingTranscriptIncomplete: false,
      withMeetingSourceConnectOpts: (options) => options,
      meetingReconnectPromise: null,
      meetingLocalMode: false,
      meetingConnectionOptions: { provider: "elevenlabs-realtime", mode: "byok" },
      meetingConnectionWin: { isDestroyed: () => false, webContents: { send() {} } },
      meetingConnectionKey: null,
      meetingReconnectCount: 0,
      meetingReconnectedAt: 0,
      meetingReconnectAudioBuffers: { mic: [], system: [] },
      meetingReconnectAudioBytes: { mic: 0, system: 0 },
      meetingReconnectReplaySources: new Set(),
      MAX_MEETING_RECONNECTS: 3,
      MEETING_RECONNECT_STABLE_MS: 10000,
      MEETING_RECONNECT_BUFFER_MAX_BYTES: 24000 * 2 * 30,
      MEETING_STREAM_SAMPLE_RATE: 24000,
      MEETING_SYSTEM_VAD_THRESHOLD: 0.3,
      credentialGeneration: 0,
      resolveEnterpriseMeetingOptions: async (_event, current) => current,
      enterpriseMeetingConnectOptions: async () => ({}),
      getMeetingConnectionKey: () => "key",
      getMeetingStreamingClient: () => Streaming,
      attachMeetingStreamingHandlers: (streaming, _win, label) => {
        streaming.label = label;
      },
      fetchRealtimeToken: async (_event, _options, streams) => (streams ? ["k", "k"] : "k"),
      assertMeetingAllowed() {},
      debugLogger: { error() {}, info() {} },
      isSignInRefusal: () => false,
      isAudioPolicyRefusal: () => false,
    }
  );
  return { ...closures, replayed };
}

test("a reconnect replays what its dropped clients never sent ahead of the outage's audio", async () => {
  // ElevenLabs' client queues what it takes, and hands over once what never left.
  const dropped = (...unsent) => ({
    isConnected: false,
    disconnect: async () => {},
    takeUnsentAudio: () => unsent.splice(0),
  });
  const run = reconnectReplayHarness({
    mic: dropped({ buffer: Buffer.from([1]), capturedAt: 1000 }),
    system: dropped({ buffer: Buffer.from([2]), capturedAt: 2000 }),
  });
  const reconnected = run.reconnectMeetingStreams();
  run.queueMeetingReconnectAudio("mic", Buffer.from([3]), 3000);
  run.queueMeetingReconnectAudio("system", Buffer.from([4]), 4000);
  assert.equal(await reconnected, true);
  assert.deepEqual(run.replayed, {
    mic: [
      [1, 1000],
      [3, 3000],
    ],
    system: [
      [2, 2000],
      [4, 4000],
    ],
  });
});

test("a reconnect leaves the queue of a client that is still connected alone", async () => {
  let asked = false;
  const run = reconnectReplayHarness({
    mic: { isConnected: false, disconnect: async () => {} },
    system: {
      isConnected: true,
      disconnect: async () => {},
      takeUnsentAudio: () => {
        asked = true;
        return [];
      },
    },
  });
  assert.equal(await run.reconnectMeetingStreams(), true);
  assert.equal(asked, false, "its stop still has that queue to send");
});

test("a reconnect takes nothing from a dropped client that queues nothing", async () => {
  // The other providers' clients send what they take, and have no queue to hand over.
  const run = reconnectReplayHarness({
    mic: { isConnected: false, disconnect: async () => {} },
    system: null,
  });
  const reconnected = run.reconnectMeetingStreams();
  run.queueMeetingReconnectAudio("mic", Buffer.from([3]), 3000);
  assert.equal(await reconnected, true);
  assert.deepEqual(run.replayed.mic, [[3, 3000]]);
});

test("a reconnect refused under org policy ends the meeting instead of restoring old sockets", () => {
  const reconnectCatch = source.slice(
    source.indexOf('debugLogger.error("Meeting stream reconnect failed"'),
    source.indexOf("return canRestoreOld;")
  );
  assert.match(
    reconnectCatch,
    /if \(isAudioPolicyRefusal\(error\)\) \{\s*this\._stopMeetingForPolicy\(error\.code\);\s*return true;/
  );
  assert.match(
    source,
    /this\._stopMeetingForPolicy = \(reason = "policyRestricted", expectedSessionId, auditReason\) => \{[\s\S]{0,900}?meetingConnectionOptions = null;[\s\S]{0,900}?broadcastToWindows\("meeting-transcription-error", reason\)/
  );
});

test("meeting connect and reconnect unpack gateway credential objects and pass meetingMode + 24k inputSampleRate", async () => {
  const connectedArgs = [];
  class Client {
    async connect(opts) {
      connectedArgs.push(opts);
      this.isConnected = true;
    }
    async disconnect() {}
  }

  const gatewayUrl = "wss://openwhispr-gemini-stt-us-123.us-east4.run.app/v1/gemini/live";
  const { reconnect } = reconnectHarness(
    Client,
    {
      provider: "gemini-realtime",
      model: "gemini-3.5-transcribe-live",
      mode: "openwhispr",
      language: "en",
      keyterms: ["OpenWhispr", "Alice Chen"],
    },
    {
      fetchRealtimeToken: async () => [
        {
          token: "gw_mic_token_1234567890",
          gatewayUrl,
          model: "gemini-3.5-transcribe-live",
          targetLanguage: "en",
          omitLanguage: false,
        },
        {
          token: "gw_sys_token_1234567890",
          gatewayUrl,
          model: "gemini-3.5-transcribe-live",
          targetLanguage: "en",
          omitLanguage: false,
        },
      ],
    }
  );

  assert.equal(await reconnect(), true);
  assert.equal(connectedArgs.length, 2);
  assert.equal(connectedArgs[0].token, "gw_mic_token_1234567890");
  assert.equal(connectedArgs[1].token, "gw_sys_token_1234567890");
  for (const opts of connectedArgs) {
    assert.equal(opts.gatewayUrl, gatewayUrl);
    assert.equal(opts.websocketUrl, gatewayUrl);
    assert.equal(opts.meetingMode, true);
    assert.equal(opts.inputSampleRate, 24000);
    assert.deepEqual(opts.keyterms, ["OpenWhispr", "Alice Chen"]);
  }
});

test("alternating dual-track _followUp reconnects are capped by MAX_MEETING_RECONNECTS", async () => {
  const gates = [];
  let connectCount = 0;

  class Streaming {
    constructor() {
      this.isConnected = true;
    }
    async connect() {
      connectCount += 1;
      this.isConnected = true;
    }
    async disconnect() {
      this.isConnected = false;
    }
  }

  const { target, reconnect, context } = reconnectHarness(
    Streaming,
    { provider: "deepgram-realtime", mode: "byok" },
    {
      MAX_MEETING_RECONNECTS: 3,
      fetchRealtimeToken: async () => {
        const d = Promise.withResolvers();
        gates.push(d);
        await d.promise;
        return `k${gates.length}`;
      },
    }
  );

  // 1. Mic drops (attempt 1)
  target._meetingMicStreaming.isConnected = false;
  const p1 = reconnect({ failedSource: "mic" });
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 1);

  // 2. System drops while mic reconnect is in flight -> first follow-up (free sibling follow-up)
  target._meetingSystemStreaming.isConnected = false;
  const p2 = reconnect({ failedSource: "system" });
  gates[0].resolve();
  await p1;
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 2);

  // 3. Mic drops while system follow-up is in flight -> follow-up #2 (attempt 2)
  target._meetingMicStreaming.isConnected = false;
  const p3 = reconnect({ failedSource: "mic" });
  gates[1].resolve();
  await p2;
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 3);

  // 4. System drops while mic follow-up is in flight -> follow-up #3 (attempt 3)
  target._meetingSystemStreaming.isConnected = false;
  const p4 = reconnect({ failedSource: "system" });
  gates[2].resolve();
  await p3;
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 4);

  // 5. Mic drops AGAIN while system follow-up is in flight -> follow-up #4 exceeds cap (3) -> refused!
  target._meetingMicStreaming.isConnected = false;
  const p5 = reconnect({ failedSource: "mic" });
  gates[3].resolve();
  assert.equal(await p4, true);
  assert.equal(await p5, false, "alternating follow-up loop must hit MAX_MEETING_RECONNECTS");
  assert.equal(context.meetingReconnectCount, 3);
  assert.equal(connectCount, 4);
});

test("prepareMeetingTranscription and meeting-transcription-cancel guard against superseded/cancel/start races", async () => {
  const prepareSlice = source.slice(
    source.indexOf("const prepareMeetingTranscription ="),
    source.indexOf('handleAudioFeature("meeting-transcription-prepare"')
  );
  const cancelStart = source.indexOf('ipcMain.handle("meeting-transcription-cancel"');
  const cancelEnd = source.indexOf(
    "// Tells the renderer that owns a starting meeting",
    cancelStart
  );
  assert.ok(prepareSlice.length > 0 && cancelStart >= 0 && cancelEnd > cancelStart);
  const cancelSlice = source.slice(cancelStart, cancelEnd);

  const handlers = new Map();
  let planGate = Promise.withResolvers();
  let connectCalls = 0;
  let disconnectCalls = 0;
  const target = {
    _meetingMicStreaming: null,
    _meetingSystemStreaming: null,
  };
  const context = {
    target,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    crypto: require("node:crypto"),
    ALLOWED_MEETING_PROVIDERS: new Set(["deepgram-realtime"]),
    MEETING_PREPARED_IDLE_TIMEOUT_MS: 30_000,
    meetingStartedAt: null,
    meetingLocalTimer: null,
    meetingTranscriptionStartInProgress: false,
    meetingTranscriptionPrepareInProgress: false,
    meetingTranscriptionPreparePromise: null,
    meetingPreparedIdleTimer: null,
    meetingPreparedSessionId: null,
    meetingConnectionKey: null,
    clearMeetingPreparedIdleTimer() {},
    getMeetingConnectionKey: (opts) => opts.provider,
    resolveEnterpriseMeetingOptions: async (_e, opts) => opts,
    getMeetingSystemAudioPlan: async () => {
      await planGate.promise;
      return { mode: "native", strategy: "native" };
    },
    isCloudMeteredMeeting: () => false,
    isMeetingStreamingConnected: () => false,
    assertMeetingCredential() {},
    toPolicyFailure: (err) => ({ success: false, error: err?.message || String(err) }),
    debugLogger: { debug() {}, error() {} },
    connectRealtimeStreaming: async (_e, _opts, signal) => {
      signal.throwIfAborted();
      connectCalls += 1;
      target._meetingMicStreaming = { isConnected: true };
    },
    disconnectMeetingStreaming: async () => {
      disconnectCalls += 1;
      target._meetingMicStreaming = null;
    },
    ipcMain: {
      handle: (channel, fn) => handlers.set(channel, fn),
    },
  };
  const { prepare } = vm.runInNewContext(
    `(function () {
      ${prepareSlice}
      ${cancelSlice}
      return { prepare: prepareMeetingTranscription };
    }).call(target)`,
    context
  );
  const cancel = handlers.get("meeting-transcription-cancel");
  assert.ok(cancel);

  // Case 1: Cancel arrives while prepare #1 is suspended in getMeetingSystemAudioPlan (before connect).
  // While cancel awaits prepare #1, prepare #2 starts and connects.
  // Prepare #1 must NOT connect, must NOT clobber prepare #2's state, and cancel must NOT disconnect prepare #2!
  const p1 = prepare({ sender: {} }, { provider: "deepgram-realtime" });
  await Promise.resolve();
  assert.equal(context.meetingTranscriptionPrepareInProgress, true);

  const cancelPromise = cancel();
  // Prepare #2 starts immediately with a fresh resolved plan gate while cancel awaits p1.
  const firstPlanGate = planGate;
  planGate = { promise: Promise.resolve() };
  const p2 = prepare({ sender: {} }, { provider: "deepgram-realtime" });

  // Unblock p1 now.
  firstPlanGate.resolve();
  const [res1, cancelRes, res2] = await Promise.all([p1, cancelPromise, p2]);

  assert.equal(res1.success, false, "cancelled prepare #1 must abort before connecting");
  assert.equal(cancelRes.success, true);
  assert.equal(res2.success, true, "newer prepare #2 must succeed");
  assert.equal(connectCalls, 1, "only prepare #2 should connect");
  assert.equal(disconnectCalls, 0, "stale cancel must NOT disconnect newer prepare #2");
  assert.ok(target._meetingMicStreaming?.isConnected, "prepare #2's warm stream stays connected");

  // Case 2: Prepare refuses to run when a recording is already active.
  context.meetingStartedAt = Date.now();
  const blocked = await prepare({ sender: {} }, { provider: "deepgram-realtime" });
  assert.equal(blocked.success, false);
  assert.equal(connectCalls, 1);
});

test("R1-H3: stale prepare finishing connect does not tear down a newer prepare's warm sockets", async () => {
  const prepareSlice = source.slice(
    source.indexOf("const prepareMeetingTranscription ="),
    source.indexOf('handleAudioFeature("meeting-transcription-prepare"')
  );
  const cancelStart = source.indexOf('ipcMain.handle("meeting-transcription-cancel"');
  const cancelEnd = source.indexOf(
    "// Tells the renderer that owns a starting meeting",
    cancelStart
  );
  const cancelSlice = source.slice(cancelStart, cancelEnd);

  const handlers = new Map();
  let connectCount = 0;
  let releaseFirstConnect = null;
  const disconnectArgs = [];
  const target = { _meetingMicStreaming: null, _meetingSystemStreaming: null };
  const context = {
    target,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    crypto: require("node:crypto"),
    ALLOWED_MEETING_PROVIDERS: new Set(["deepgram-realtime"]),
    MEETING_PREPARED_IDLE_TIMEOUT_MS: 30_000,
    meetingStartedAt: null,
    meetingLocalTimer: null,
    meetingTranscriptionStartInProgress: false,
    meetingTranscriptionPrepareInProgress: false,
    meetingTranscriptionPreparePromise: null,
    meetingPreparedIdleTimer: null,
    meetingPreparedSessionId: null,
    meetingConnectionKey: null,
    clearMeetingPreparedIdleTimer() {},
    getMeetingConnectionKey: (opts) => opts.provider,
    resolveEnterpriseMeetingOptions: async (_e, opts) => opts,
    getMeetingSystemAudioPlan: async () => ({ mode: "native", strategy: "native" }),
    isCloudMeteredMeeting: () => false,
    isMeetingStreamingConnected: () => false,
    assertMeetingCredential() {},
    toPolicyFailure: (err) => ({ success: false, error: err?.message || String(err) }),
    debugLogger: { debug() {}, error() {} },
    connectRealtimeStreaming: async () => {
      connectCount += 1;
      if (connectCount === 1) {
        await new Promise((resolve) => {
          releaseFirstConnect = resolve;
        });
      }
      target._meetingMicStreaming = { isConnected: true, connectCount };
    },
    disconnectMeetingStreaming: async (opts) => {
      disconnectArgs.push(opts);
      target._meetingMicStreaming = null;
    },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  };
  const { prepare } = vm.runInNewContext(
    `(function () {
      ${prepareSlice}
      ${cancelSlice}
      return { prepare: prepareMeetingTranscription };
    }).call(target)`,
    context
  );
  const cancel = handlers.get("meeting-transcription-cancel");

  // Prepare #1 enters connectRealtimeStreaming and suspends.
  const p1 = prepare({ sender: {} }, { provider: "deepgram-realtime" });
  await new Promise((r) => setImmediate(r));
  assert.ok(releaseFirstConnect);

  // Cancel arrives, then Prepare #2 immediately starts and enters connectRealtimeStreaming.
  const cancelPromise = cancel();
  const p2 = prepare({ sender: {} }, { provider: "deepgram-realtime" });

  // Prepare #1 finishes connectRealtimeStreaming while Prepare #2 is in progress.
  releaseFirstConnect();
  const [res1, cancelRes, res2] = await Promise.all([p1, cancelPromise, p2]);
  assert.equal(res1.success, false);
  assert.equal(cancelRes.success, true);
  assert.equal(res2.success, true);
  assert.equal(disconnectArgs.length, 0, "stale prepare #1 must not disconnect newer prepare #2");
  assert.equal(target._meetingMicStreaming?.isConnected, true);
});

test("R1-L1: disconnectMeetingStreaming forwards commit=false to stream.disconnect", async () => {
  const startIdx = source.indexOf("const drainMeetingStream =");
  const endIdx = source.indexOf("const clearMeetingSystemAudioSilenceTimer =", startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx);
  const slice = source.slice(startIdx, endIdx);

  const micCalls = [];
  const sysCalls = [];
  const makeStream = (calls) => ({
    disconnect: async (...args) => {
      calls.push(args);
      return {};
    },
  });
  const target = {
    _meetingMicStreaming: makeStream(micCalls),
    _meetingSystemStreaming: makeStream(sysCalls),
    _meetingHallucinationGuard: { reset() {} },
  };
  const context = {
    target,
    setTimeout,
    clearTimeout,
    MEETING_STOP_REPLAY_TIMEOUT_MS: 1000,
    drainingMeetingStreams: new Map(),
    meetingTranscriptIncomplete: false,
    meetingReconnectPromise: null,
    cancelMeetingReconnect: null,
    meetingReconnectAudioBytes: { mic: 0, system: 0 },
    meetingConnectionOptions: null,
    meetingSendCounts: { mic: 0, system: 0 },
    meetingMicStatsLogCount: 0,
    meetingLiveSpeakerTarget: null,
    meetingLiveSpeakerStartedAt: null,
    meetingPendingMicChunks: [],
    meetingPendingAnalysisMicChunks: [],
    meetingSystemChunkReceivedAt: null,
    meetingAecEnabled: false,
    meetingFatalErrorSent: false,
    meetingReconnectCount: 0,
    meetingReconnectedAt: 0,
    meetingConnectionWin: null,
    meetingConnectionKey: null,
    meetingPreparedSessionId: null,
    meetingEchoLeakDetector: { reset() {} },
    stopMeetingReconnect() {},
    flushPendingMicFinals() {},
    resetPendingMicFinals() {},
    resetMeetingReconnectAudio() {},
  };
  const { disconnectMeetingStreaming } = vm.runInNewContext(
    `(function () {
      ${slice}
      return { disconnectMeetingStreaming };
    }).call(target)`,
    context
  );

  await disconnectMeetingStreaming({ commit: false });
  assert.equal(micCalls.length, 1);
  assert.equal(micCalls[0].length, 1);
  assert.equal(micCalls[0][0].commit, false);
  assert.equal(sysCalls.length, 1);
  assert.equal(sysCalls[0].length, 1);
  assert.equal(sysCalls[0][0].commit, false);

  target._meetingMicStreaming = makeStream(micCalls);
  target._meetingSystemStreaming = makeStream(sysCalls);
  await disconnectMeetingStreaming();
  assert.equal(micCalls[1].length, 0);
  assert.equal(sysCalls[1].length, 0);
});

test("R2-H1: stopLiveSpeakerIdentification preserves _meetingLiveSpeakerClock until liveSpeakerIdentifier.stop() settles", async () => {
  const startIdx = source.indexOf("const stopLiveSpeakerIdentification =");
  const endIdx = source.indexOf("const startLiveSpeakerIdentification =", startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx);
  const slice = source.slice(startIdx, endIdx);

  const clock = { elapsedMs: () => 42 };
  const target = { _meetingLiveSpeakerClock: clock };
  let clockDuringStop = null;
  let shouldThrow = false;
  const context = {
    target,
    clearInterval,
    meetingLiveSpeakerActive: true,
    meetingReclusterTimer: null,
    meetingLiveSpeakerState: null,
    liveSpeakerIdentifier: {
      stop: async () => {
        clockDuringStop = target._meetingLiveSpeakerClock;
        if (shouldThrow) throw new Error("stop failed");
        return { speaker_0: { name: "Alice" } };
      },
    },
  };
  const stopLiveSpeakerIdentification = vm.runInNewContext(
    `(function () {
      ${slice}
      return stopLiveSpeakerIdentification;
    }).call(target)`,
    context
  );

  const state = await stopLiveSpeakerIdentification();
  assert.equal(clockDuringStop, clock, "clock must stay alive while stop() drains queued chunks");
  assert.equal(target._meetingLiveSpeakerClock, null, "clock must clear after stop() resolves");
  assert.deepEqual(state, { speaker_0: { name: "Alice" } });

  // Also clears in finally when stop() throws.
  context.meetingLiveSpeakerActive = true;
  target._meetingLiveSpeakerClock = clock;
  shouldThrow = true;
  await assert.rejects(() => stopLiveSpeakerIdentification(), /stop failed/);
  assert.equal(target._meetingLiveSpeakerClock, null, "clock must clear in finally on error");
});

test("R2-M4 & R2-L7: cleanupActiveDiarizationSpoolsSync latches shutdown, cleans pending-open streams, and openMeetingPcm uses random suffix", () => {
  const EventEmitter = require("node:events");
  const cleanupStart = source.indexOf("const cleanupMeetingSpoolSync =");
  const cleanupEnd = source.indexOf("const resetMeetingLocalState =", cleanupStart);
  const openStart = source.indexOf("const openMeetingPcm =");
  const openEnd = source.indexOf("const writeMeetingPcm =", openStart);
  assert.ok(
    cleanupStart >= 0 && cleanupEnd > cleanupStart && openStart >= 0 && openEnd > openStart
  );

  const createdPaths = [];
  const unlinkedPaths = [];
  const pendingStream = Object.assign(new EventEmitter(), {
    path: "/tmp/pending-spool.pcm",
    fd: null,
    destroyed: false,
    destroy() {
      this.destroyed = true;
    },
  });
  const target = {};
  const context = {
    target,
    path: require("node:path"),
    fs: {
      closeSync() {},
      unlinkSync(p) {
        unlinkedPaths.push(p);
      },
      createWriteStream(p) {
        createdPaths.push(p);
        return { path: p, on() {} };
      },
    },
    getUserTempDir: () => "/tmp",
    debugLogger: { warn() {} },
    meetingClockByPcm: new Map(),
    meetingDiarizationStream: pendingStream,
    meetingMicDiarizationStream: null,
    meetingDiarizationStartedAt: 1000,
    meetingMicDiarizationStartedAt: null,
    meetingDiarizationOpenFailed: false,
    meetingMicDiarizationOpenFailed: false,
    meetingDiarizationShuttingDown: false,
  };
  const { openMeetingPcm } = vm.runInNewContext(
    `(function () {
      ${source.slice(cleanupStart, cleanupEnd)}
      ${source.slice(openStart, openEnd)}
      return { openMeetingPcm };
    }).call(target)`,
    context
  );

  // Before shutdown: openMeetingPcm creates a path with a random suffix.
  const before = openMeetingPcm("system");
  assert.ok(before);
  assert.match(createdPaths[0], /ow-diarize-raw-\d+-[a-z0-9]{6}\.pcm$/);

  // Sync cleanup latches shutdown and attaches pending-open unlink handlers.
  target.cleanupActiveDiarizationSpoolsSync();
  assert.equal(context.meetingDiarizationShuttingDown, true);
  assert.equal(context.meetingDiarizationOpenFailed, true);
  assert.equal(context.meetingMicDiarizationOpenFailed, true);
  assert.equal(pendingStream.destroyed, true);
  const unlinksAfterSync = unlinkedPaths.length;
  pendingStream.emit("open");
  assert.equal(
    unlinkedPaths.length,
    unlinksAfterSync + 1,
    "pending-open stream unlinks file when open fires"
  );

  // After shutdown latch: openMeetingPcm must refuse to open new spools.
  assert.equal(openMeetingPcm("system"), null);
  assert.equal(openMeetingPcm("mic"), null);
  assert.equal(createdPaths.length, 1);
});

test("R1-H1: ipcHandlers restores pending meeting admission on MEETING_GEMINI_DISABLED / MEETING_GEMINI_UNAVAILABLE", () => {
  assert.match(
    source,
    /const restorePending =\s*result\?\.code === "MEETING_GEMINI_DISABLED" \|\|\s*result\?\.code === "MEETING_GEMINI_UNAVAILABLE";\s*this\._meetingAdmission\.end\(sessionId, \{ restorePending \}\);/
  );
});

test("meeting reconnect builds keyterms prompt for openai-realtime, tinfoil-realtime, and enterprise-realtime, skipping gpt-live-transcribe", async () => {
  const connectedPrompts = [];
  class Client {
    async connect(opts) {
      connectedPrompts.push({ provider: opts.mode, prompt: opts.prompt });
      this.isConnected = true;
    }
    async disconnect() {}
  }

  for (const [provider, model, expectedPrompt] of [
    ["openai-realtime", "gpt-4o-mini-transcribe", "OpenWhispr, Note Generation"],
    ["tinfoil-realtime", "voxtral-mini-4b-realtime", "OpenWhispr, Note Generation"],
    ["enterprise-realtime", "gpt-4o-transcribe", "OpenWhispr, Note Generation"],
    ["openai-realtime", "gpt-live-transcribe", undefined],
  ]) {
    connectedPrompts.length = 0;
    const { reconnect } = reconnectHarness(
      Client,
      {
        provider,
        model,
        mode: provider === "enterprise-realtime" ? "managed" : "byok",
        language: "en",
        keyterms: ["OpenWhispr", "Note Generation"],
      },
      { isOpenAiLiveTranscribeModel }
    );
    assert.equal(await reconnect(), true, provider);
    assert.equal(connectedPrompts[0].prompt, expectedPrompt, `${provider}:${model}`);
  }
});
