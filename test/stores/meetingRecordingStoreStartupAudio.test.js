const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

const START_ARGS = {
  noteId: null,
  noteTitle: null,
  folderId: null,
  autoEndEligible: false,
  diarizationEnabled: false,
};
const CONNECTED = {
  success: true,
  systemAudioMode: "unsupported",
  systemAudioStrategy: "unsupported",
};
const LOOPBACK = { mode: "loopback", strategy: "loopback", status: "granted", granted: true };

for (const unresolvedPolicy of [false, true]) {
  test(`automatic start revoked during access checks never opens capture (unresolved: ${unresolvedPolicy})`, async (t) => {
    const checking = Promise.withResolvers();
    const access = Promise.withResolvers();
    let allowed = true;
    let captures = 0;
    installMicCaptureGlobals(t);
    navigator.mediaDevices.getUserMedia = async () => {
      captures++;
      throw new Error("unexpected capture");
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
            throw new Error("unexpected start");
          },
        },
      },
    });
    const vite = await createRendererServer(t, { cachePrefix: "meeting-auto-start-revoked-" });
    const { startRecording, useMeetingRecordingStore } = await vite.ssrLoadModule(
      "/stores/meetingRecordingStore.ts"
    );
    const starting = startRecording({
      ...START_ARGS,
      noteId: 7,
      noteTitle: "Standup",
      folderId: 3,
      seedSegments: [{ id: "earlier", text: "Earlier", source: "mic", timestamp: 1 }],
      canAutoStart: () => allowed,
    });
    await checking.promise;
    allowed = false;
    if (unresolvedPolicy) {
      const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
      usePolicyStore.setState({ status: "loading", policy: null });
    }
    access.resolve({
      mode: "unsupported",
      strategy: "unsupported",
      status: "unsupported",
      granted: false,
    });
    assert.equal(await starting, false);
    assert.equal(await startRecording({ ...START_ARGS, canAutoStart: () => false }), false);
    assert.equal(captures, 0);
    const state = useMeetingRecordingStore.getState();
    assert.equal(state.isRecording, false);
    assert.equal(state.error, null);
    assert.equal(state.recordingNoteId, null, "a start that never captured owns no note");
    assert.equal(state.recordingNoteTitle, null);
    assert.equal(state.recordingFolderId, null);
    assert.equal(state.recordingStartedAt, null);
    assert.deepEqual(state.segments, []);
    assert.equal(state.transcript, "");
  });
}

async function pendingStartup(
  t,
  {
    prewarm = false,
    loopback = false,
    canAutoStart,
    onDisplayRequest,
    noteId = null,
    admission = false,
    settings = {},
    onAddModule,
    noteArgs,
    micUnavailable = false,
  } = {}
) {
  const ready = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const captured = Promise.withResolvers();
  const availabilityRequested = Promise.withResolvers();
  const availability = Promise.withResolvers();
  const sent = [];
  const sources = [];
  const capturedAt = [];
  const worklets = [];
  let stoppedTracks = 0;
  let closedContexts = 0;
  let mainStarts = 0;
  let mainStops = 0;
  let sessionId;
  let progressListener;
  const releasedNotes = [];
  const noop = () => () => {};
  const api = {
    checkSystemAudioAccess: async () =>
      loopback
        ? LOOPBACK
        : { mode: "unsupported", strategy: "unsupported", status: "unsupported", granted: false },
    meetingTranscriptionPrepare: () => {
      requested.resolve();
      return ready.promise;
    },
    meetingTranscriptionStart: (options) => {
      mainStarts += 1;
      sessionId = options.sessionId;
      requested.resolve();
      return prewarm ? Promise.resolve(CONNECTED) : ready.promise;
    },
    onMeetingTranscriptionStartProgress: (listener) => {
      progressListener = listener;
      return () => {
        progressListener = undefined;
      };
    },
    meetingNoteOpenedWithoutRecording: async (id) => {
      releasedNotes.push(id);
    },
    meetingTranscriptionStop: async () => {
      mainStops += 1;
      return { success: true };
    },
    meetingTranscriptionSetSystemAudioAvailable: () => {
      availabilityRequested.resolve();
      return loopback ? availability.promise : Promise.resolve({ success: true });
    },
    meetingTranscriptionSend: (buffer, source, at) => {
      sent.push([...new Int16Array(buffer)]);
      sources.push(source);
      capturedAt.push(at);
    },
    onMeetingTranscriptionSegment: noop,
    onMeetingSpeakerIdentified: noop,
    onMeetingSpeakersMerged: noop,
    onMeetingSessionSpeakerConfigUpdated: noop,
    onMeetingTranscriptionError: noop,
    onMeetingTranscriptionFatalError: noop,
    onMeetingSystemAudioSilent: noop,
    onMeetingSystemAudioInterrupted: noop,
    onMeetingSystemAudioResumed: noop,
    ...(admission && {
      checkMeetingRecordingStart: async () => ({ success: true }),
      releaseMeetingRecordingStart: () => {},
    }),
  };
  installMicCaptureGlobals(t);
  const acquire = navigator.mediaDevices.getUserMedia;
  const micTracks = [];
  navigator.mediaDevices.getUserMedia = async (...args) => {
    if (micUnavailable) {
      captured.resolve();
      throw Object.assign(new Error("Requested device not found"), { name: "NotFoundError" });
    }
    const stream = await acquire(...args);
    for (const track of stream.getTracks()) {
      track.stop = () => (stoppedTracks += 1);
      track.listeners ??= {};
      track.addEventListener = (type, listener) =>
        (track.listeners[type] ??= new Set()).add(listener);
      track.removeEventListener = (type, listener) => track.listeners[type]?.delete(listener);
      micTracks.push(track);
    }
    captured.resolve();
    return stream;
  };
  navigator.mediaDevices.getDisplayMedia = async (...args) => {
    onDisplayRequest?.();
    return acquire(...args);
  };
  const Context = global.AudioContext;
  const mediaSources = [];
  const analysers = [];
  global.AudioContext = class extends Context {
    constructor(...args) {
      super(...args);
      const originalAddModule = this.audioWorklet.addModule;
      this.audioWorklet.addModule = async (...moduleArgs) => {
        await onAddModule?.();
        return originalAddModule.apply(this.audioWorklet, moduleArgs);
      };
    }
    createMediaStreamSource(...args) {
      const src = super.createMediaStreamSource(...args);
      src.connectedTo = [];
      const connect = src.connect;
      src.connect = (target) => {
        src.connectedTo.push(target);
        return connect.call(src, target);
      };
      mediaSources.push(src);
      return src;
    }
    createAnalyser(...args) {
      const analyser = super.createAnalyser(...args);
      analysers.push(analyser);
      return analyser;
    }
    async close() {
      closedContexts += 1;
    }
  };
  const Worklet = global.AudioWorkletNode;
  global.AudioWorkletNode = class extends Worklet {
    constructor(...args) {
      super(...args);
      this.args = args;
      this.posted = [];
      this.connectedTo = [];
      const connect = this.connect;
      this.connect = (target) => {
        this.connectedTo.push(target);
        return connect.call(this, target);
      };
      const post = this.port.postMessage;
      this.port.postMessage = (message) => {
        this.posted.push(message);
        post.call(this.port, message);
      };
      worklets.push(this);
    }
  };
  installBrowserGlobals(t, { window: { electronAPI: api, setTimeout } });
  for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value);
  const vite = await createRendererServer(t, { cachePrefix: "ow-meeting-startup-audio-" });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const preparing = prewarm ? store.prepareTranscription() : Promise.resolve();
  const starting = store.startRecording({ ...START_ARGS, noteId, ...noteArgs, canAutoStart });
  t.after(async () => {
    ready.resolve(CONNECTED);
    availability.resolve({ success: true });
    await Promise.all([preparing, starting]);
    await store.stopRecording();
  });
  await Promise.all([requested.promise, captured.promise]);
  await new Promise((resolve) => setImmediate(resolve));
  return {
    store,
    useSettingsStore,
    api,
    sent,
    sources,
    capturedAt,
    starting,
    ready,
    accepted: (id = sessionId) => progressListener?.(id, "accepted"),
    retrying: (id = sessionId) => progressListener?.(id, "retrying"),
    releasedNotes,
    availabilityRequested: availabilityRequested.promise,
    availability,
    finish: async (result = CONNECTED) => {
      ready.resolve(result);
      await Promise.all([preparing, starting]);
    },
    worklets,
    mediaSources,
    analysers,
    micTracks,
    speak: (samples) => worklets[0]?.port.onmessage?.({ data: new Int16Array(samples).buffer }),
    speakSystem: (samples) =>
      worklets.at(-1)?.port.onmessage?.({ data: new Int16Array(samples).buffer }),
    resources: () => ({ stoppedTracks, closedContexts, mainStarts, mainStops }),
  };
}

test("only the owning note can reuse a starting or live recording", async (t) => {
  const session = await pendingStartup(t, { noteId: 11 });
  const start = (noteId, canAutoStart) =>
    session.store.startRecording({ ...START_ARGS, noteId, canAutoStart });
  assert.equal(await start(11), true);
  assert.equal(session.store.useMeetingRecordingStore.getState().error, null);
  assert.equal(await start(12), "busy");
  const queued = start(12, () => true);
  await session.finish();
  assert.equal(await queued, "busy");
  assert.equal(await start(12), "busy");
  assert.equal(await start(11), true);
  const state = session.store.useMeetingRecordingStore.getState();
  assert.equal(state.recordingNoteId, 11);
  assert.equal(state.error, "recordingInAnotherNote");
  assert.equal(state.errorNonce, 3, "each competing request re-notifies");
  assert.equal(session.resources().mainStarts, 1);

  await session.store.stopRecording();
  assert.equal(
    session.store.useMeetingRecordingStore.getState().error,
    null,
    "busy notice clears when the recording stops"
  );
  assert.equal(await start(12), true);
  assert.equal(session.store.useMeetingRecordingStore.getState().recordingNoteId, 12);
  assert.equal(session.resources().mainStarts, 2);
  await session.store.stopRecording();
});

test("a queued start another note replaced reports its cancellation, not the live recording", async (t) => {
  const session = await pendingStartup(t, { noteId: 10, admission: true });
  const start = (noteId) =>
    session.store.startRecording({ ...START_ARGS, noteId, canAutoStart: () => true });
  const replaced = start(11);
  const latest = start(12);
  await session.finish();
  assert.equal(await replaced, "cancelled");
  assert.equal(await latest, "busy");
  const state = session.store.useMeetingRecordingStore.getState();
  assert.equal(state.recordingNoteId, 10);
  assert.equal(state.error, "recordingInAnotherNote");
  assert.equal(state.errorNonce, 1, "only the request that still stood was refused");
  assert.equal(session.resources().mainStarts, 1);
});

test("a replaced queued start skips policy checks when the active start fails", async (t) => {
  const session = await pendingStartup(t, { noteId: 10, admission: true });
  let disabledChecks = 0;
  let refusedReports = 0;
  globalThis.window.electronAPI.isMeetingRecordingDisabled = async () => {
    disabledChecks += 1;
    return true;
  };
  globalThis.window.electronAPI.meetingRecordingRefused = () => {
    refusedReports += 1;
  };
  const start = (noteId) =>
    session.store.startRecording({ ...START_ARGS, noteId, canAutoStart: () => true });
  const replaced = start(11);
  const latest = start(12);
  await session.finish({ success: false, error: "connect failed" });
  assert.equal(await replaced, "cancelled");
  assert.equal(await latest, false);
  assert.equal(disabledChecks, 1, "only the surviving queued request ran the disabled check");
  assert.equal(refusedReports, 1, "the replaced request never reported a policy refusal");
});

test("a queued automatic start that loses consent suppresses silently instead of reporting busy", async (t) => {
  const session = await pendingStartup(t, { noteId: 10 });
  let autoAllowed = true;
  const queued = session.store.startRecording({
    ...START_ARGS,
    noteId: 11,
    canAutoStart: () => autoAllowed,
  });
  autoAllowed = false;
  await session.finish();
  assert.equal(await queued, false);
  const state = session.store.useMeetingRecordingStore.getState();
  assert.equal(state.recordingNoteId, 10);
  assert.equal(state.error, null);
});

test("stopRecording clears awaitingMeetingAdmission so an explicit Record on that note starts", async (t) => {
  const session = await pendingStartup(t, { noteId: 10, admission: true });
  const queued = session.store.startRecording({
    ...START_ARGS,
    noteId: 11,
    canAutoStart: () => true,
  });
  const stopping = session.store.stopRecording();
  const explicit = session.store.startRecording({ ...START_ARGS, noteId: 11 });
  await session.finish();
  await stopping;
  assert.equal(await queued, "cancelled");
  assert.equal(await explicit, true);
  assert.equal(session.store.useMeetingRecordingStore.getState().recordingNoteId, 11);
  await session.store.stopRecording();
});

const EXHAUSTED = {
  success: false,
  code: "MEETING_CONNECTION_RETRIES_EXHAUSTED",
  error: "OpenAI Realtime connection timeout",
};

test("retry progress belongs to the starting note, and the open note shows exhaustion in place", async (t) => {
  const session = await pendingStartup(t, {
    noteArgs: { noteId: 23, noteSessionId: "reminder-23" },
  });
  const state = session.store.useMeetingRecordingStore.getState;
  const leaveNote = session.store.watchConnectionStartStatus(23);
  session.retrying("previous-start");
  assert.equal(state().connectionStartStatus, null);
  session.retrying();
  assert.equal(state().connectionStartStatus, "retrying");
  await session.finish(EXHAUSTED);
  assert.equal(state().isRecording, false);
  assert.equal(state().recordingStartedAt, null);
  assert.equal(state().connectionStartStatus, "failed");
  assert.equal(state().recordingNoteId, 23);
  assert.equal(state().error, null, "the note says it with Retry; a toast would say it twice");
  assert.deepEqual(session.releasedNotes, ["reminder-23"]);
  assert.equal(session.resources().stoppedTracks, 1);
  leaveNote();
  await Promise.resolve();
  assert.equal(state().connectionStartStatus, null, "leaving the note ends its notice");
});

test("watchConnectionStartStatus survives a StrictMode mount/unmount/remount and is idempotent", async (t) => {
  const session = await pendingStartup(t, { noteArgs: { noteId: 26 } });
  const state = session.store.useMeetingRecordingStore.getState;
  await session.finish(EXHAUSTED);
  assert.equal(state().connectionStartStatus, "failed");

  // StrictMode runs mount -> cleanup -> mount synchronously before microtasks.
  const firstMount = session.store.watchConnectionStartStatus(26);
  firstMount();
  firstMount(); // Idempotent: a second call must not decrement a later viewer.
  const secondMount = session.store.watchConnectionStartStatus(26);
  await Promise.resolve();
  assert.equal(
    state().connectionStartStatus,
    "failed",
    "opening a failed note later survives StrictMode double-mount"
  );

  // Real navigation unmounts without remounting, clearing the banner on the microtask.
  secondMount();
  await Promise.resolve();
  assert.equal(state().connectionStartStatus, null);
});

test("a retry that succeeds clears the reconnecting notice without releasing the reminder", async (t) => {
  const session = await pendingStartup(t, {
    noteArgs: { noteId: 27, noteSessionId: "reminder-27" },
  });
  const state = session.store.useMeetingRecordingStore.getState;
  session.retrying();
  assert.equal(state().connectionStartStatus, "retrying");
  await session.finish(CONNECTED);
  assert.equal(state().isRecording, true);
  assert.equal(state().connectionStartStatus, null);
  assert.deepEqual(session.releasedNotes, []);
});

test("startup mic audio buffer caps at 30 seconds across long retries, keeping the newest speech", async (t) => {
  const session = await pendingStartup(t, { noteArgs: { noteId: 28 } });
  // Push 16 chunks of 100 KB (1.6 MB total > 1.44 MB cap); oldest chunks must be dropped.
  const chunkSamples = new Array(50_000).fill(0);
  for (let i = 1; i <= 16; i++) {
    chunkSamples[0] = i;
    session.speak(chunkSamples);
  }
  await session.finish(CONNECTED);
  const micSent = session.sent.filter((_, index) => session.sources[index] === "mic");
  const totalBytes = micSent.reduce((sum, samples) => sum + samples.length * 2, 0);
  assert.ok(
    totalBytes <= 30 * 24_000 * 2,
    `buffered bytes (${totalBytes}) must stay under 30s cap`
  );
  assert.equal(micSent[micSent.length - 1][0], 16, "most recent chunk is retained");
  assert.ok(micSent[0][0] > 1, "oldest chunks were evicted");
});

for (const [label, result, expectedError] of [
  ["a generic failure", EXHAUSTED, "connectionStartFailed"],
  [
    "a classified network failure",
    { ...EXHAUSTED, messageKey: "streaming.errors.cloudUnreachable.timeout" },
    "managedConfig:streaming.errors.cloudUnreachable.timeout",
  ],
]) {
  test(`exhaustion while the note isn't open is toasted, worded for ${label}`, async (t) => {
    const session = await pendingStartup(t, { noteArgs: { noteId: 24 } });
    const state = session.store.useMeetingRecordingStore.getState;
    session.retrying();
    await session.finish(result);
    assert.equal(state().error, expectedError);
    assert.equal(state().connectionStartStatus, "failed", "opening the note later shows Retry");
    session.store.dismissConnectionStartFailure();
    assert.equal(state().connectionStartStatus, null);
  });
}

test("a start that finds no audio source after a retry clears the reconnecting notice", async (t) => {
  const session = await pendingStartup(t, { micUnavailable: true, noteArgs: { noteId: 25 } });
  const state = session.store.useMeetingRecordingStore.getState;
  session.retrying();
  assert.equal(state().connectionStartStatus, "retrying");
  await session.finish(CONNECTED);
  assert.equal(state().isRecording, false);
  assert.match(state().error, /No microphone is available/);
  assert.equal(state().connectionStartStatus, null);
});

for (const prewarm of [false, true]) {
  test(`microphone speech during ${prewarm ? "prewarming" : "cloud connection"} is delivered after startup`, async (t) => {
    const session = await pendingStartup(t, { prewarm });
    session.speak([1234, -4567]);
    session.speak([111, 222]);
    assert.deepEqual(session.sent, [], "Audio must wait for the authenticated connection");
    if (prewarm) assert.equal(session.resources().mainStarts, 0);

    await session.finish();
    session.speak([333, 444]);
    assert.deepEqual(session.sent, [
      [1234, -4567],
      [111, 222],
      [333, 444],
    ]);
    await session.store.stopRecording();
    assert.deepEqual(session.resources(), {
      stoppedTracks: 1,
      closedContexts: 1,
      mainStarts: 1,
      mainStops: 1,
    });
  });
}

for (const [name, failure, expectedError] of [
  [
    "refused key",
    { success: false, error: "Provider rejected the API key" },
    "Provider rejected the API key",
  ],
  [
    "classified refused key",
    {
      success: false,
      messageKey: "providerErrors.authFailed",
      messageParams: { provider: "ElevenLabs" },
    },
    "ElevenLabs rejected your API key.",
  ],
  ["expired sign-in", { success: false, code: "AUTH_REQUIRED" }, "signInRequired"],
  ["policy refusal", { success: false, code: "POLICY_MODEL_BLOCKED" }, "POLICY_MODEL_BLOCKED"],
  [
    "external guest discovered by the backend",
    { success: false, code: "POLICY_EXTERNAL_ATTENDEES" },
    "POLICY_EXTERNAL_ATTENDEES",
  ],
  [
    "thrown policy refusal",
    Object.assign(new Error("Blocked"), { code: "POLICY_MODEL_BLOCKED" }),
    "POLICY_MODEL_BLOCKED",
  ],
  [
    "IPC rejection",
    Object.assign(new Error("Configuration changed"), {
      messageKey: "common.managedConfigUnavailable",
    }),
    "managedConfig:common.managedConfigUnavailable",
  ],
]) {
  test(`${name} ends startup before pending device prompts resolve`, async (t) => {
    installMicCaptureGlobals(t);
    const mic = await navigator.mediaDevices.getUserMedia();
    const stopMic = t.mock.method(mic.getTracks()[0], "stop");
    const displayTrack = { stop: t.mock.fn() };
    const display = {
      getTracks: () => [displayTrack],
      getAudioTracks: () => [displayTrack],
      getVideoTracks: () => [],
    };
    const micPermission = Promise.withResolvers();
    const displayPermission = Promise.withResolvers();
    const requestedMic = Promise.withResolvers();
    const requestedDisplay = Promise.withResolvers();
    const startedMain = Promise.withResolvers();
    const connection = Promise.withResolvers();
    let sessionId;
    navigator.mediaDevices.getUserMedia = () => {
      requestedMic.resolve();
      return micPermission.promise;
    };
    navigator.mediaDevices.getDisplayMedia = () => {
      requestedDisplay.resolve();
      return displayPermission.promise;
    };
    const stopMain = t.mock.fn(async () => ({ success: true }));
    const api = {
      checkSystemAudioAccess: async () => LOOPBACK,
      meetingTranscriptionStart: (args) => {
        sessionId = args.sessionId;
        startedMain.resolve();
        return connection.promise;
      },
      meetingTranscriptionStop: stopMain,
    };
    installBrowserGlobals(t, { window: { electronAPI: api, setTimeout } });
    const vite = await createRendererServer(t, { cachePrefix: "meeting-refused-setup-" });
    const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
    const starting = store.startRecording(START_ARGS);
    await Promise.all([startedMain.promise, requestedMic.promise, requestedDisplay.promise]);
    try {
      if (failure instanceof Error) connection.reject(failure);
      else connection.resolve(failure);
      await new Promise((resolve) => setImmediate(resolve));
      const state = store.useMeetingRecordingStore.getState();
      assert.equal(state.error, expectedError);
      assert.equal(state.isRecording, false);
      assert.equal(state.isTranscribing, false);
      assert.equal(await starting, expectedError !== "POLICY_EXTERNAL_ATTENDEES");
      if (failure instanceof Error) {
        assert.deepEqual(
          stopMain.mock.calls.map(({ arguments: args }) => args),
          [[sessionId, "error"]]
        );
      } else {
        assert.equal(stopMain.mock.callCount(), 0, "main already rolled back its refusal");
      }
    } finally {
      micPermission.resolve(mic);
      displayPermission.resolve(display);
      await starting;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(stopMic.mock.callCount(), 1);
    assert.equal(displayTrack.stop.mock.callCount(), 1);
    assert.equal(store.useMeetingRecordingStore.getState().error, expectedError);
  });
}

test("failed cloud startup discards captured speech and releases the microphone", async (t) => {
  const session = await pendingStartup(t);
  session.speak([1234, -4567]);
  await session.finish({ success: false, error: "Connection failed" });
  assert.deepEqual(session.sent, []);
  assert.equal(session.store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(session.resources().stoppedTracks, 1);
  assert.equal(session.resources().closedContexts, 1);

  session.api.meetingTranscriptionStart = async () => CONNECTED;
  await session.store.startRecording(START_ARGS);
  assert.deepEqual(
    session.sent,
    [],
    "A new recording must not receive an earlier recording's audio"
  );
  await session.store.stopRecording();
});

test("stopping during cloud startup discards captured speech and releases the microphone", async (t) => {
  const session = await pendingStartup(t);
  session.speak([1234, -4567]);
  const stopping = session.store.stopRecording();
  await session.finish();
  await stopping;
  assert.deepEqual(session.sent, []);
  assert.equal(session.store.useMeetingRecordingStore.getState().isRecording, false);
  assert.deepEqual(session.resources(), {
    stoppedTracks: 1,
    closedContexts: 1,
    mainStarts: 1,
    mainStops: 1,
  });
});

test("buffered startup speech tells main when it was captured; live speech does not", async (t) => {
  const session = await pendingStartup(t);
  const before = Date.now();
  session.speak([1234, -4567]);
  const after = Date.now();
  await session.finish();
  session.speak([333, 444]);
  assert.equal(session.capturedAt.length, 2);
  assert.ok(session.capturedAt[0] >= before && session.capturedAt[0] <= after);
  assert.equal(session.capturedAt[1], undefined);
  await session.store.stopRecording();
});

test("buffered system audio tells main when it was captured, like buffered mic audio", async (t) => {
  const session = await pendingStartup(t, { loopback: true });
  session.ready.resolve({
    ...CONNECTED,
    systemAudioMode: "loopback",
    systemAudioStrategy: "loopback",
  });
  // Main confirms system audio before the renderer marks its socket ready.
  await session.availabilityRequested;
  const before = Date.now();
  session.speakSystem([5, 6]);
  const after = Date.now();
  assert.deepEqual(session.sent, [], "System audio must wait for the authenticated connection");

  session.availability.resolve({ success: true });
  await session.starting;
  session.speakSystem([7, 8]);
  assert.deepEqual(session.sources, ["system", "system"]);
  assert.deepEqual(session.sent, [
    [5, 6],
    [7, 8],
  ]);
  assert.ok(session.capturedAt[0] >= before && session.capturedAt[0] <= after);
  assert.equal(session.capturedAt[1], undefined);
  await session.store.stopRecording();
});

// The worklet reads one channel of the device (meetingWorkletSource.ts), so its
// node must hand over every channel rather than let Web Audio average them
// first. Only the microphone's reads the chosen input and looks for a voice on
// input 2. Meeting counterpart of #2893 / #3437.
test("meeting worklets get every channel; the mic's streams Input 1 and watches Input 2", async (t) => {
  const session = await pendingStartup(t, { loopback: true });
  session.ready.resolve({
    ...CONNECTED,
    systemAudioMode: "loopback",
    systemAudioStrategy: "loopback",
  });
  await session.availabilityRequested;
  session.availability.resolve({ success: true });
  await session.starting;
  assert.equal(session.worklets.length, 2, "one worklet for the mic, one for system audio");
  for (const [label, worklet] of [
    ["mic", session.worklets[0]],
    ["system", session.worklets[1]],
  ]) {
    assert.equal(worklet.args[1], "meeting-pcm-processor", label);
    assert.equal(worklet.args[2]?.channelCountMode, "max", `${label} worklet gets every channel`);
    assert.equal(worklet.args[2]?.channelCount, undefined, `${label} worklet isn't forced mono`);
    assert.deepEqual(worklet.args[2]?.outputChannelCount, [1], `${label} worklet outputs mono`);
  }
  assert.ok(
    session.worklets[0].connectedTo.includes(session.analysers[0]),
    "mic analyser meters the worklet's selected-channel mono output"
  );
  assert.ok(
    !session.mediaSources[0].connectedTo.includes(session.analysers[0]),
    "mic analyser does not tap raw multi-channel source"
  );
  assert.deepEqual(session.worklets[0].args[2].processorOptions, {
    channel: 0,
    suggestInput2: true,
  });
  assert.deepEqual(session.worklets[1].args[2].processorOptions, {});
  await session.store.stopRecording();
});

for (const [label, settings, expected] of [
  ["Input 2 chosen", { meetingMicChannel: "1" }, { channel: 1, suggestInput2: false }],
  [
    "the suggestion turned down",
    { meetingMicChannelHintDismissed: "true" },
    { channel: 0, suggestInput2: false },
  ],
  ["a hand-edited channel", { meetingMicChannel: "5" }, { channel: 0, suggestInput2: true }],
]) {
  test(`the mic worklet follows the saved channel (${label})`, async (t) => {
    const session = await pendingStartup(t, { settings });
    await session.finish();
    assert.deepEqual(session.worklets[0].args[2].processorOptions, expected);
    await session.store.stopRecording();
  });
}

const suggestInput2 = (worklet) => worklet.port.onmessage({ data: "suggest-input-2" });

test("taking the Input 2 suggestion saves it and switches the live recording", async (t) => {
  const session = await pendingStartup(t);
  await session.finish();
  const micWorklet = session.worklets[0];
  const state = () => session.store.useMeetingRecordingStore.getState();
  assert.equal(state().micInput2Suggested, false);
  suggestInput2(micWorklet);
  assert.equal(state().micInput2Suggested, true);
  assert.deepEqual(micWorklet.posted, [], "a suggestion switches nothing by itself");
  assert.equal(session.useSettingsStore.getState().meetingMicChannel, 0);
  session.store.acceptMicInput2Suggestion();
  assert.equal(state().micInput2Suggested, false);
  assert.equal(session.useSettingsStore.getState().meetingMicChannel, 1);
  assert.equal(localStorage.getItem("meetingMicChannel"), "1");
  assert.deepEqual(micWorklet.posted, [{ channel: 1 }]);
  // A choice made in Settings mid-recording applies as well.
  session.useSettingsStore.getState().setMeetingMicChannel(0);
  assert.deepEqual(micWorklet.posted, [{ channel: 1 }, { channel: 0 }]);
  await session.store.stopRecording();
});

test("keeping Input 1 turns the suggestion down for good and switches nothing", async (t) => {
  const session = await pendingStartup(t);
  await session.finish();
  const micWorklet = session.worklets[0];
  suggestInput2(micWorklet);
  session.store.dismissMicInput2Suggestion();
  assert.equal(session.store.useMeetingRecordingStore.getState().micInput2Suggested, false);
  assert.equal(session.useSettingsStore.getState().meetingMicChannelHintDismissed, true);
  assert.equal(localStorage.getItem("meetingMicChannelHintDismissed"), "true");
  assert.equal(session.useSettingsStore.getState().meetingMicChannel, 0);
  assert.deepEqual(micWorklet.posted, []);
  await session.store.stopRecording();
});

test("an unanswered suggestion ends with the recording", async (t) => {
  const session = await pendingStartup(t);
  await session.finish();
  const state = () => session.store.useMeetingRecordingStore.getState();
  suggestInput2(session.worklets[0]);
  await session.store.stopRecording();
  assert.equal(state().micInput2Suggested, false);
  assert.equal(session.worklets[0].port.onmessage, null, "a stopped worklet reports nothing");
  assert.equal(session.useSettingsStore.getState().meetingMicChannel, 0);
});

test("mic recovery clears an open suggestion, resets the worklet, and keeps analyser routed through it", async (t) => {
  const session = await pendingStartup(t);
  await session.finish();
  const micWorklet = session.worklets[0];
  suggestInput2(micWorklet);
  assert.equal(session.store.useMeetingRecordingStore.getState().micInput2Suggested, true);
  const [track] = session.micTracks;
  assert.ok(track?.listeners?.ended?.size, "recovery watches the microphone track");
  const replacement = {
    readyState: "live",
    label: "Replacement Mic",
    stop() {},
    getSettings: () => ({}),
    addEventListener() {},
    removeEventListener() {},
  };
  navigator.mediaDevices.getUserMedia = async () => ({
    getTracks: () => [replacement],
    getAudioTracks: () => [replacement],
    getVideoTracks: () => [],
  });
  track.readyState = "ended";
  for (const listener of track.listeners.ended) listener();
  for (let i = 0; i < 100 && !micWorklet.posted.includes("reset"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(micWorklet.posted, ["reset"], "the mic worklet is reset once, and not stopped");
  assert.equal(
    session.store.useMeetingRecordingStore.getState().micInput2Suggested,
    false,
    "a suggestion for the unplugged device is cleared on recovery"
  );
  const replacementSource = session.mediaSources.at(-1);
  assert.ok(replacementSource.connectedTo.includes(micWorklet));
  assert.ok(!replacementSource.connectedTo.includes(session.analysers[0]));
  await session.store.stopRecording();
});

test("manual Settings changes clear an open suggestion and block stale worklet suggestions", async (t) => {
  const session = await pendingStartup(t);
  await session.finish();
  const micWorklet = session.worklets[0];
  const state = () => session.store.useMeetingRecordingStore.getState();

  suggestInput2(micWorklet);
  assert.equal(state().micInput2Suggested, true);
  session.useSettingsStore.getState().setMeetingMicChannel(1);
  assert.equal(
    state().micInput2Suggested,
    false,
    "switching channel in Settings clears open prompt"
  );
  assert.deepEqual(micWorklet.posted, [{ channel: 1 }]);

  // A cross-thread suggestion arriving after channel switched to Input 2 is ignored.
  suggestInput2(micWorklet);
  assert.equal(state().micInput2Suggested, false);

  // Back on Input 1 with the hint permanently dismissed: stale suggestion is also ignored.
  session.useSettingsStore.getState().setMeetingMicChannel(0);
  session.useSettingsStore.getState().setMeetingMicChannelHintDismissed(true);
  suggestInput2(micWorklet);
  assert.equal(state().micInput2Suggested, false);
  await session.store.stopRecording();
});

test("a channel change during async worklet startup applies to the new worklet", async (t) => {
  const gate = Promise.withResolvers();
  const addModuleEntered = Promise.withResolvers();
  const session = await pendingStartup(t, {
    onAddModule: async () => {
      addModuleEntered.resolve();
      await gate.promise;
    },
  });
  await addModuleEntered.promise;
  assert.equal(session.worklets.length, 0, "worklet not instantiated yet");
  session.useSettingsStore.getState().setMeetingMicChannel(1);
  gate.resolve();
  await session.finish();
  assert.deepEqual(session.worklets[0].args[2].processorOptions, {
    channel: 1,
    suggestInput2: false,
  });
  await session.store.stopRecording();
});

test("a failed startup clears an early Input 2 suggestion", async (t) => {
  const session = await pendingStartup(t);
  suggestInput2(session.worklets[0]);
  assert.equal(session.store.useMeetingRecordingStore.getState().micInput2Suggested, true);
  await session.finish({ success: false, error: "Provider down" });
  assert.equal(session.store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(session.store.useMeetingRecordingStore.getState().micInput2Suggested, false);
});

test("cross-window storage events snap meetingMicChannel and sync hint dismissal", async (t) => {
  const listeners = new Map();
  installBrowserGlobals(t, {
    window: {
      electronAPI: undefined,
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "ow-settings-mic-channel-sync-" });
  const { initializeSettings, useSettingsStore } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  await initializeSettings();
  const emitStorage = (key, newValue) => {
    for (const fn of listeners.get("storage") ?? [])
      fn({ key, newValue, storageArea: localStorage });
  };
  emitStorage("meetingMicChannel", "1");
  assert.equal(useSettingsStore.getState().meetingMicChannel, 1);
  emitStorage("meetingMicChannel", "abc");
  assert.equal(
    useSettingsStore.getState().meetingMicChannel,
    1,
    "NaN preserves current valid value"
  );
  emitStorage("meetingMicChannel", "9");
  assert.equal(useSettingsStore.getState().meetingMicChannel, 0, "out-of-range value snaps to 0");
  emitStorage("meetingMicChannelHintDismissed", "true");
  assert.equal(useSettingsStore.getState().meetingMicChannelHintDismissed, true);
});

test("stopping during a slow connect releases the microphone before main settles", async (t) => {
  const session = await pendingStartup(t);
  const stopping = session.store.stopRecording();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.resources().stoppedTracks, 1, "the mic is off while main still connects");
  assert.equal(
    session.resources().mainStops,
    0,
    "main hasn't confirmed the session, so a stop now would be discarded as stale"
  );
  session.accepted();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    session.resources().mainStops,
    1,
    "once main has the session, the stop cancels its first connect attempt"
  );
  session.retrying();
  await session.finish();
  await stopping;
  assert.deepEqual(session.resources(), {
    stoppedTracks: 1,
    closedContexts: 1,
    mainStarts: 1,
    mainStops: 1,
  });
});

test("automatic consent stays live while both prewarm and microphone selection are pending", async (t) => {
  const ready = Promise.withResolvers();
  const selecting = Promise.withResolvers();
  const selected = Promise.withResolvers();
  let allowed = true;
  const captures = [];
  installMicCaptureGlobals(t);
  navigator.mediaDevices.getUserMedia = async () => {
    captures.push("mic");
    throw new Error("unexpected microphone capture");
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        meetingTranscriptionPrepare: () => ready.promise,
        meetingTranscriptionStart: async () => {
          captures.push("main");
          return CONNECTED;
        },
        checkSystemAudioAccess: async () => ({
          mode: "unsupported",
          strategy: "unsupported",
          status: "unsupported",
          granted: false,
        }),
        meetingTranscriptionStop: async () => ({ success: true }),
      },
    },
  });
  globalThis.__meetingMicrophoneSelection = () => {
    selecting.resolve();
    return selected.promise;
  };
  t.after(() => delete globalThis.__meetingMicrophoneSelection);
  const vite = await createRendererServer(t, {
    cachePrefix: "meeting-pending-auto-consent-",
    mockModules: {
      "../helpers/microphoneSelection":
        "export const resolvePreferredMicrophone = () => globalThis.__meetingMicrophoneSelection();",
    },
  });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const preparing = store.prepareTranscription();
  const starting = store.startRecording({ ...START_ARGS, canAutoStart: () => allowed });
  await selecting.promise;
  allowed = false;
  ready.resolve({ success: true });
  selected.resolve({ device: null });
  await preparing;
  assert.equal(await starting, false);
  assert.deepEqual(captures, []);
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(store.useMeetingRecordingStore.getState().error, null);
});

for (const nativeCapture of [false, true]) {
  test(`automatic main setup ${nativeCapture ? "with" : "without"} native capture waits for microphone selection`, async (t) => {
    const selecting = Promise.withResolvers();
    const devices = Promise.withResolvers();
    let store;
    let starting;
    t.after(async () => {
      devices.resolve([]);
      await starting;
      await store?.stopRecording();
    });
    let allowed = true;
    let microphoneCalls = 0;
    let mainStarts = 0;
    let mainStops = 0;
    installMicCaptureGlobals(t);
    const acquire = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.enumerateDevices = () => {
      selecting.resolve();
      return devices.promise;
    };
    navigator.mediaDevices.getUserMedia = async (...args) => {
      microphoneCalls++;
      return acquire(...args);
    };
    const strategy = nativeCapture ? "native" : "unsupported";
    installBrowserGlobals(t, {
      window: {
        electronAPI: {
          checkSystemAudioAccess: async () => ({
            mode: strategy,
            strategy,
            status: nativeCapture ? "granted" : "unsupported",
            granted: nativeCapture,
          }),
          meetingTranscriptionStart: async () => {
            mainStarts++;
            return { success: true, systemAudioMode: strategy, systemAudioStrategy: strategy };
          },
          meetingTranscriptionStop: async () => {
            mainStops++;
            return { success: true };
          },
        },
      },
    });
    const vite = await createRendererServer(t, { cachePrefix: "meeting-main-capture-consent-" });
    store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
    starting = store.startRecording({ ...START_ARGS, canAutoStart: () => allowed });
    await selecting.promise;
    assert.equal(mainStarts, 0, "main setup cannot consume the note session before capture");
    allowed = false;
    devices.resolve([]);
    assert.equal(await starting, false);
    assert.equal(microphoneCalls, 0);
    assert.equal(mainStarts, 0);
    assert.equal(mainStops, 0);
    assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
    assert.equal(store.useMeetingRecordingStore.getState().error, null);
  });
}

for (const automatic of [false, true]) {
  for (const microphoneFails of [false, true]) {
    test(`${automatic ? "automatic" : "explicit"} native startup preserves capture ordering and continuity (microphone fails: ${microphoneFails})`, async (t) => {
      const connecting = Promise.withResolvers();
      const connected = Promise.withResolvers();
      const requestedMicrophone = Promise.withResolvers();
      const calls = [];
      let allowed = true;
      let store;
      let starting;
      t.after(async () => {
        connected.resolve({
          success: true,
          systemAudioMode: "native",
          systemAudioStrategy: "native",
        });
        await starting;
        await store?.stopRecording();
      });
      installMicCaptureGlobals(t);
      const acquire = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async (...args) => {
        calls.push("mic");
        requestedMicrophone.resolve();
        if (microphoneFails) throw new Error("Microphone unavailable");
        return acquire(...args);
      };
      installBrowserGlobals(t, {
        window: {
          electronAPI: {
            checkSystemAudioAccess: async () => ({
              mode: "native",
              strategy: "native",
              status: "granted",
              granted: true,
            }),
            meetingTranscriptionStart: () => {
              calls.push("main");
              connecting.resolve();
              return connected.promise;
            },
            meetingTranscriptionStop: async () => ({ success: true }),
          },
        },
      });
      const vite = await createRendererServer(t, { cachePrefix: "meeting-native-start-order-" });
      store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
      starting = store.startRecording({
        ...START_ARGS,
        canAutoStart: automatic ? () => allowed : undefined,
      });
      await Promise.all([connecting.promise, requestedMicrophone.promise]);
      assert.deepEqual(calls, automatic ? ["mic", "main"] : ["main", "mic"]);
      allowed = false;
      connected.resolve({
        success: true,
        systemAudioMode: "native",
        systemAudioStrategy: "native",
      });
      assert.equal(
        await starting,
        true,
        "a policy flip after the first capture request keeps the recording"
      );
      assert.equal(store.useMeetingRecordingStore.getState().isRecording, true);
    });
  }
}

test("policy changes after capture begins do not interrupt pending connection or live audio", async (t) => {
  let allowed = true;
  const session = await pendingStartup(t, { prewarm: true, canAutoStart: () => allowed });
  allowed = false;
  session.speak([100, 200]);
  await session.finish();
  session.speak([300, 400]);
  assert.equal(await session.starting, true);
  assert.equal(session.store.useMeetingRecordingStore.getState().isRecording, true);
  assert.deepEqual(session.sent, [
    [100, 200],
    [300, 400],
  ]);
  await session.store.stopRecording();
});

test("display capture latches consent while the prewarm still holds main's start", async (t) => {
  let allowed = true;
  const session = await pendingStartup(t, {
    prewarm: true,
    loopback: true,
    canAutoStart: () => allowed,
    onDisplayRequest: () => (allowed = false),
  });
  session.availability.resolve({ success: true });
  await session.finish();
  assert.equal(await session.starting, true);
  assert.equal(session.store.useMeetingRecordingStore.getState().isRecording, true);
  await session.store.stopRecording();
});

test("consent lost before capture preparation never shows a recording state", async (t) => {
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, { window: { electronAPI: {} } });
  const vite = await createRendererServer(t, { cachePrefix: "meeting-auto-no-flash-" });
  const { startRecording, useMeetingRecordingStore } = await vite.ssrLoadModule(
    "/stores/meetingRecordingStore.ts"
  );
  const states = [];
  const unsubscribe = useMeetingRecordingStore.subscribe((state) => states.push(state.isRecording));
  t.after(unsubscribe);
  let checks = 0;
  const started = await startRecording({
    ...START_ARGS,
    // Allowed at the first check, gone by the second, past the previous recording's stop.
    canAutoStart: () => (checks += 1) === 1,
  });
  assert.equal(started, false);
  assert.equal(states.includes(true), false);
});

test("every meeting start source waits for admission before requesting microphone, system audio or transcription", async (t) => {
  const sources = [
    "record-button",
    "prompt",
    "calendar-join",
    "hotkey",
    "tray",
    "pill",
    "new-note",
  ];
  let decision;
  let requested;
  let captureRequests = 0;
  installMicCaptureGlobals(t);
  navigator.mediaDevices.getUserMedia = async () => {
    captureRequests++;
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        checkMeetingRecordingStart: ({ noteId, sessionId }) => {
          assert.equal(noteId, 11);
          assert.equal(typeof sessionId, "string");
          requested.resolve();
          return decision.promise;
        },
        checkSystemAudioAccess: () => {
          captureRequests++;
        },
        meetingTranscriptionStart: () => {
          captureRequests++;
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "meeting-admission-sources-" });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  for (const startSource of sources) {
    decision = Promise.withResolvers();
    requested = Promise.withResolvers();
    const start = store.startRecording({ ...START_ARGS, startSource, noteId: 11 });
    await requested.promise;
    assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
    assert.equal(captureRequests, 0);
    decision.resolve({ success: false, code: "POLICY_EXTERNAL_ATTENDEES" });
    assert.equal(await start, false);
    assert.equal(store.useMeetingRecordingStore.getState().error, "POLICY_EXTERNAL_ATTENDEES");
    assert.equal(captureRequests, 0);
  }
  decision = Promise.withResolvers();
  requested = Promise.withResolvers();
  const start = store.startRecording({ ...START_ARGS, noteId: 11 });
  await requested.promise;
  decision.resolve({ success: false, code: "AUDIO_OPERATION_CANCELLED" });
  assert.equal(await start, "cancelled");
  assert.equal(captureRequests, 0);
});

test("a duplicate shares the pending confirmation and a different note supersedes it", async (t) => {
  const prompts = [];
  const firstPrompt = Promise.withResolvers();
  const secondPrompt = Promise.withResolvers();
  const answers = new Map();
  let starts = 0;
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        checkMeetingRecordingStart: ({ noteId, sessionId }) => {
          const answer = Promise.withResolvers();
          answers.set(sessionId, answer);
          prompts.push(noteId);
          (noteId === 1 ? firstPrompt : secondPrompt).resolve(answer);
          return answer.promise;
        },
        releaseMeetingRecordingStart: (sessionId) =>
          answers.get(sessionId)?.resolve({ success: false, code: "AUDIO_OPERATION_CANCELLED" }),
        meetingTranscriptionStart: () => {
          starts++;
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "meeting-superseded-admission-" });
  const { startRecording } = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const first = startRecording({ ...START_ARGS, noteId: 1 });
  await firstPrompt.promise;
  const duplicate = startRecording({ ...START_ARGS, noteId: 1 });
  const replacement = startRecording({ ...START_ARGS, noteId: 2 });
  const answer = await secondPrompt.promise;
  answer.resolve({ success: false, code: "POLICY_EXTERNAL_ATTENDEES" });
  assert.deepEqual(await Promise.all([first, duplicate, replacement]), [
    "cancelled",
    "cancelled",
    false,
  ]);
  assert.deepEqual(prompts, [1, 2]);
  assert.equal(starts, 0);
});

async function noticeStartup(t) {
  const captures = [];
  installMicCaptureGlobals(t);
  navigator.mediaDevices.getUserMedia = async () => {
    captures.push("mic");
  };
  navigator.mediaDevices.getDisplayMedia = async () => {
    captures.push("display");
  };
  const api = {
    checkSystemAudioAccess: async () => {
      captures.push("access");
      return LOOPBACK;
    },
    meetingTranscriptionStart: async () => {
      captures.push("main");
      return { success: false };
    },
  };
  installBrowserGlobals(t, { window: { electronAPI: api } });
  const vite = await createRendererServer(t, { cachePrefix: "meeting-notice-bridge-" });
  const { startRecording, useMeetingRecordingStore } = await vite.ssrLoadModule(
    "/stores/meetingRecordingStore.ts"
  );
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { defaultDevicePolicy } = require("../../src/helpers/managedDevicePolicy");
  const policy = defaultDevicePolicy();
  const setMode = (participantNotification) =>
    usePolicyStore.setState({
      status: "managed",
      policy: { ...policy, meetings: { participantNotification } },
    });
  setMode("required");
  return { api, captures, setMode, startRecording, useMeetingRecordingStore };
}

test("required notice keeps capture off with an absent, failing or outdated admission bridge", async (t) => {
  const { api, captures, setMode, startRecording, useMeetingRecordingStore } =
    await noticeStartup(t);
  const refused = async (bridge, code) => {
    api.checkMeetingRecordingStart = bridge;
    useMeetingRecordingStore.setState({ error: null });
    assert.equal(await startRecording(START_ARGS), false);
    assert.equal(useMeetingRecordingStore.getState().error, code);
    assert.equal(useMeetingRecordingStore.getState().isRecording, false);
    assert.equal(useMeetingRecordingStore.getState().recordingStartedAt, null);
    assert.deepEqual(captures, []);
  };
  for (const bridge of [
    undefined,
    async () => {
      throw new Error("unavailable");
    },
    async () => ({ success: true }),
    async () => ({ success: false }),
    async () => ({}),
  ])
    await refused(bridge, "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED");
  // A refusal without a code or a malformed payload fails closed even when no notice is required.
  setMode("off");
  await refused(async () => ({ success: false }), "POLICY_ATTENDEES_UNVERIFIABLE");
  await refused(async () => ({}), "POLICY_ATTENDEES_UNVERIFIABLE");
});

test("cancelling a required participant notice returns cancelled with no error or refusal audit", async (t) => {
  const { api, captures, startRecording, useMeetingRecordingStore } = await noticeStartup(t);
  const refusals = [];
  api.meetingRecordingRefused = (payload) => refusals.push(payload);
  api.checkMeetingRecordingStart = async () => ({
    success: false,
    code: "AUDIO_OPERATION_CANCELLED",
  });
  useMeetingRecordingStore.setState({ error: null });
  assert.equal(await startRecording(START_ARGS), "cancelled");
  assert.equal(useMeetingRecordingStore.getState().error, null);
  assert.equal(useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(useMeetingRecordingStore.getState().recordingStartedAt, null);
  assert.deepEqual(refusals, []);
  assert.deepEqual(captures, []);
});

test("a notice newly required before capture releases the note whether renderer or main observes it first", async (t) => {
  const { api, captures, setMode, startRecording, useMeetingRecordingStore } =
    await noticeStartup(t);
  setMode("off");
  api.checkMeetingRecordingStart = async () => ({ success: true });
  api.checkSystemAudioAccess = async () => {
    setMode("required");
    return LOOPBACK;
  };
  useMeetingRecordingStore.setState({ error: null });
  assert.equal(await startRecording(START_ARGS), false);
  assert.equal(
    useMeetingRecordingStore.getState().error,
    "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED"
  );
  assert.equal(useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(useMeetingRecordingStore.getState().recordingStartedAt, null);
  assert.deepEqual(captures, []);

  const checking = Promise.withResolvers();
  const access = Promise.withResolvers();
  let revoke;
  let sessionId;
  api.onMeetingRecordingAdmissionRevoked = (callback) => {
    revoke = callback;
    return () => {};
  };
  api.checkMeetingRecordingStart = (options) => {
    sessionId = options.sessionId;
    return Promise.resolve({ success: true });
  };
  setMode("off");
  api.checkSystemAudioAccess = () => {
    checking.resolve();
    return access.promise;
  };
  useMeetingRecordingStore.setState({ error: null });
  const revoked = startRecording(START_ARGS);
  await checking.promise;
  revoke({ sessionId, code: "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED" });
  access.resolve(LOOPBACK);
  assert.equal(await revoked, false, "a revoked start must release its note");
  assert.equal(
    useMeetingRecordingStore.getState().error,
    "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED"
  );
  assert.equal(useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(useMeetingRecordingStore.getState().recordingStartedAt, null);
  assert.deepEqual(captures, []);
});

test("a required notice keeps the timer and capture off until the member confirms and requires fresh confirmation on restart", async (t) => {
  const { api, captures, startRecording, useMeetingRecordingStore } = await noticeStartup(t);
  const requested = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const sessions = [];
  api.checkMeetingRecordingStart = (options) => {
    sessions.push(options.sessionId);
    if (sessions.length === 1) {
      requested.resolve();
      return answer.promise;
    }
    return Promise.resolve({ success: false, code: "AUDIO_OPERATION_CANCELLED" });
  };
  const starting = startRecording(START_ARGS);
  await requested.promise;
  assert.equal(useMeetingRecordingStore.getState().recordingStartedAt, null);
  assert.deepEqual(captures, []);
  answer.resolve({ success: true, notificationMethod: "told-by-member" });
  await starting;
  assert.ok(captures.includes("main"));
  assert.ok(captures.includes("display"));

  // A restart on the same note must request a fresh confirmation with a new sessionId.
  captures.length = 0;
  assert.equal(await startRecording(START_ARGS), "cancelled");
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0], sessions[1]);
  assert.deepEqual(captures, []);
});

test("superseded prepareTranscription awaits meetingTranscriptionCancel before the next prepare starts", async (t) => {
  const events = [];
  const firstPrepare = Promise.withResolvers();
  const firstCancel = Promise.withResolvers();
  const secondPrepareStarted = Promise.withResolvers();
  let prepareCalls = 0;

  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        meetingTranscriptionPrepare: () => {
          prepareCalls += 1;
          const callNum = prepareCalls;
          events.push(`prepare-start-${callNum}`);
          if (callNum === 1) return firstPrepare.promise;
          secondPrepareStarted.resolve();
          return Promise.resolve({ success: true });
        },
        meetingTranscriptionCancel: () => {
          events.push("cancel-start");
          return firstCancel.promise.then(() => {
            events.push("cancel-done");
          });
        },
      },
    },
  });

  const vite = await createRendererServer(t, { cachePrefix: "meeting-prepare-cancel-order-" });
  const { prepareTranscription } = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");

  const p1 = prepareTranscription(["Alice"]);
  // Wait for first prepare IPC to start
  while (prepareCalls < 1) await new Promise((r) => setTimeout(r, 5));

  // Supersede with different attendeeNames -> must wait for p1 AND p1's cancel to finish before prepare-start-2
  const p2 = prepareTranscription(["Bob"]);
  firstPrepare.resolve({ success: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["prepare-start-1", "cancel-start"]);

  firstCancel.resolve();
  await Promise.all([p1, p2, secondPrepareStarted.promise]);
  assert.deepEqual(events, ["prepare-start-1", "cancel-start", "cancel-done", "prepare-start-2"]);
});
