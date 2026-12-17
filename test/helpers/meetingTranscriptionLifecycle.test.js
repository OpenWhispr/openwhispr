const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const createMeetingTranscriptionLifecycle = require("../../src/helpers/meetingTranscriptionLifecycle");

function createDeferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createOwnerWebContents() {
  const ownerWebContents = new EventEmitter();
  ownerWebContents.isDestroyed = () => false;
  return ownerWebContents;
}

test("a stop requested during startup waits for startup and tears down that session", async () => {
  const startDeferred = createDeferred();
  const events = [];
  let captureActive = false;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => {
      events.push(`start:${sessionId}:begin`);
      captureActive = true;
      await startDeferred.promise;
      events.push(`start:${sessionId}:end`);
      return { success: true, sessionId };
    },
    stop: async (sessionId) => {
      events.push(`stop:${sessionId}`);
      captureActive = false;
      return { success: true };
    },
  });

  const startPromise = lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  await Promise.resolve();
  const stopPromise = lifecycle.stopSession("meeting-1");

  assert.equal(captureActive, true);
  assert.deepEqual(events, ["start:meeting-1:begin"]);

  startDeferred.resolve();
  assert.equal((await startPromise).success, true);
  assert.equal((await stopPromise).success, true);

  assert.equal(captureActive, false);
  assert.deepEqual(events, ["start:meeting-1:begin", "start:meeting-1:end", "stop:meeting-1"]);
});

test("owner loss cancels reconnect during a user stop and preserves its audit reason", async () => {
  const owner = createOwnerWebContents();
  const wait = createDeferred();
  const events = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async () => ({ success: true }),
    stop: async (id, reason) => {
      events.push([id, reason]);
      await wait.promise;
      return { success: true };
    },
    onOwnerLost: (id) => events.push([id, "cancel reconnect"]),
  });
  await lifecycle.startSession({ sessionId: "take", ownerWebContents: owner });
  const stopped = lifecycle.stopSession("take", "user");
  await Promise.resolve();
  owner.emit("render-process-gone");
  wait.resolve();
  await stopped;
  assert.deepEqual(events, [
    ["take", "user"],
    ["take", "cancel reconnect"],
  ]);
});

test("owner loss during startup tears down after the deferred start settles", async () => {
  const startDeferred = createDeferred();
  const stopCompleted = createDeferred();
  const ownerWebContents = createOwnerWebContents();
  let captureActive = false;
  let countdownVisible = false;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => {
      captureActive = true;
      countdownVisible = true;
      await startDeferred.promise;
      return { success: true, sessionId };
    },
    stop: async () => {
      captureActive = false;
      countdownVisible = false;
      stopCompleted.resolve();
      return { success: true };
    },
  });

  const startPromise = lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents,
    options: {},
  });
  await Promise.resolve();
  ownerWebContents.emit("destroyed");
  startDeferred.resolve();

  await startPromise;
  await stopCompleted.promise;
  await Promise.resolve();

  assert.equal(captureActive, false);
  assert.equal(countdownVisible, false);
  assert.equal(ownerWebContents.listenerCount("destroyed"), 0);
  assert.equal(ownerWebContents.listenerCount("render-process-gone"), 0);
});

for (const ownerLossEvent of ["destroyed", "render-process-gone"]) {
  test(`${ownerLossEvent} tears down an active session without renderer cooperation`, async () => {
    const stopCompleted = createDeferred();
    const ownerWebContents = createOwnerWebContents();
    let captureActive = false;
    let countdownVisible = false;
    const lifecycle = createMeetingTranscriptionLifecycle({
      start: async ({ sessionId }) => {
        captureActive = true;
        countdownVisible = true;
        return { success: true, sessionId };
      },
      stop: async () => {
        captureActive = false;
        countdownVisible = false;
        stopCompleted.resolve();
        return { success: true };
      },
    });

    await lifecycle.startSession({
      sessionId: "meeting-1",
      ownerWebContents,
      options: {},
    });
    ownerWebContents.emit(ownerLossEvent, {}, { reason: "crashed" });
    await stopCompleted.promise;
    await Promise.resolve();

    assert.equal(captureActive, false);
    assert.equal(countdownVisible, false);
    assert.equal(ownerWebContents.listenerCount("destroyed"), 0);
    assert.equal(ownerWebContents.listenerCount("render-process-gone"), 0);
  });
}

test("a main-frame navigation of the owner tears down the session; same-document does not", async () => {
  const stopCompleted = createDeferred();
  const ownerWebContents = createOwnerWebContents();
  let stopCalls = 0;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => ({ success: true, sessionId }),
    stop: async () => {
      stopCalls += 1;
      stopCompleted.resolve();
      return { success: true };
    },
  });

  await lifecycle.startSession({ sessionId: "meeting-1", ownerWebContents, options: {} });
  ownerWebContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  ownerWebContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  await Promise.resolve();
  assert.equal(stopCalls, 0);

  ownerWebContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await stopCompleted.promise;
  await Promise.resolve();

  assert.equal(stopCalls, 1);
  assert.equal(ownerWebContents.listenerCount("did-start-navigation"), 0);
});

test("a restart from the same owner retires its stale session instead of being refused", async () => {
  const ownerWebContents = createOwnerWebContents();
  const otherOwner = createOwnerWebContents();
  const stopped = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => ({ success: true, sessionId }),
    stop: async (sessionId) => {
      stopped.push(sessionId);
      return { success: true };
    },
  });

  await lifecycle.startSession({ sessionId: "meeting-1", ownerWebContents, options: {} });
  const refused = await lifecycle.startSession({
    sessionId: "meeting-2",
    ownerWebContents: otherOwner,
    options: {},
  });
  assert.deepEqual(refused, { success: false, error: "Operation in progress" });

  const restarted = await lifecycle.startSession({
    sessionId: "meeting-3",
    ownerWebContents,
    options: {},
  });
  assert.equal(restarted.success, true);
  assert.deepEqual(stopped, ["meeting-1"]);
});

test("a replacement start waits for a deferred accepted stop to finish", async () => {
  const stopDeferred = createDeferred();
  const oldOwner = createOwnerWebContents();
  const newOwner = createOwnerWebContents();
  const starts = [];
  const stops = [];
  let activeCaptureSessionId = null;
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => {
      starts.push(sessionId);
      activeCaptureSessionId = sessionId;
      return { success: true, sessionId };
    },
    stop: async (sessionId) => {
      stops.push(sessionId);
      await stopDeferred.promise;
      activeCaptureSessionId = null;
      return { success: true };
    },
  });

  await lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents: oldOwner,
    options: {},
  });
  const stopPromise = lifecycle.stopSession("meeting-1");
  await Promise.resolve();
  const replacementPromise = lifecycle.startSession({
    sessionId: "meeting-2",
    ownerWebContents: newOwner,
    options: {},
  });
  await Promise.resolve();

  assert.deepEqual(starts, ["meeting-1"]);
  assert.deepEqual(stops, ["meeting-1"]);
  assert.equal(activeCaptureSessionId, "meeting-1");

  stopDeferred.resolve();
  await stopPromise;
  assert.equal((await replacementPromise).success, true);

  assert.deepEqual(starts, ["meeting-1", "meeting-2"]);
  assert.equal(activeCaptureSessionId, "meeting-2");
  assert.equal(oldOwner.listenerCount("destroyed"), 0);
  assert.equal(oldOwner.listenerCount("render-process-gone"), 0);
  assert.equal(newOwner.listenerCount("destroyed"), 1);
  assert.equal(newOwner.listenerCount("render-process-gone"), 1);

  oldOwner.emit("destroyed");
  await Promise.resolve();
  assert.deepEqual(stops, ["meeting-1"]);
  assert.equal(activeCaptureSessionId, "meeting-2");
});

// #3029: the audit log says why a recording stopped; the first stop's reason wins.
test("a stop passes its reason through, owner loss stops as window-lost", async () => {
  const reasons = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ sessionId }) => ({ success: true, sessionId }),
    stop: async (sessionId, reason) => {
      reasons.push([sessionId, reason]);
      return { success: true };
    },
  });

  await lifecycle.startSession({ sessionId: "s1", ownerWebContents: createOwnerWebContents() });
  const first = lifecycle.stopSession("s1", "auto-end");
  const second = lifecycle.stopSession("s1", "user");
  assert.equal(first, second);
  await first;

  const owner = createOwnerWebContents();
  await lifecycle.startSession({ sessionId: "s2", ownerWebContents: owner });
  owner.emit("destroyed");
  await lifecycle.stopSession("s2");

  assert.deepEqual(reasons, [
    ["s1", "auto-end"],
    ["s2", "window-lost"],
  ]);
});

test("a stop aborts the start it interrupts, and a stop after the start succeeded still stops cleanly", async () => {
  const startDeferred = createDeferred();
  let startSignal;
  const stops = [];
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ signal }) => {
      startSignal = signal;
      await startDeferred.promise;
      return signal.aborted ? { success: false, error: "aborted" } : { success: true };
    },
    stop: async (sessionId, reason) => {
      stops.push([sessionId, reason]);
      return { success: true };
    },
  });

  const startPromise = lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents: createOwnerWebContents(),
    options: {},
  });
  await Promise.resolve();
  assert.equal(startSignal.aborted, false);
  const stopPromise = lifecycle.stopSession("meeting-1", "user");
  assert.equal(startSignal.aborted, true, "the connect is told at once, not after it settles");
  startDeferred.resolve();
  assert.equal((await startPromise).success, false);
  assert.deepEqual(await stopPromise, { success: true });

  const liveLifecycle = createMeetingTranscriptionLifecycle({
    start: async ({ signal }) => {
      startSignal = signal;
      return { success: true };
    },
    stop: async (sessionId, reason) => {
      stops.push([sessionId, reason]);
      return { success: true };
    },
  });
  assert.equal(
    (
      await liveLifecycle.startSession({
        sessionId: "meeting-2",
        ownerWebContents: createOwnerWebContents(),
        options: {},
      })
    ).success,
    true
  );
  assert.equal(startSignal.aborted, false);
  assert.deepEqual(await liveLifecycle.stopSession("meeting-2", "user"), { success: true });
  assert.deepEqual(stops, [["meeting-2", "user"]]);
});

test("onQueued runs once a stop can find the session", async () => {
  const startDeferred = createDeferred();
  const stops = [];
  let lifecycle;
  lifecycle = createMeetingTranscriptionLifecycle({
    start: async () => {
      await startDeferred.promise;
      return { success: true };
    },
    stop: async (sessionId) => {
      stops.push(sessionId);
      return { success: true };
    },
  });
  let stopFromQueued;
  const startPromise = lifecycle.startSession({
    sessionId: "meeting-1",
    ownerWebContents: createOwnerWebContents(),
    options: {},
    onQueued: () => {
      stopFromQueued = lifecycle.stopSession("meeting-1", "user");
    },
  });
  startDeferred.resolve();
  assert.deepEqual(await startPromise, {
    success: false,
    error: "Start canceled",
    reason: "canceled",
    sessionId: "meeting-1",
  });
  assert.deepEqual(await stopFromQueued, { success: true });
  assert.deepEqual(stops, [], "a start that never ran has nothing to stop");
});

test("quitting stops starts still in progress and leaves a live recording to its own stop", async () => {
  const live = createMeetingTranscriptionLifecycle({
    start: async () => ({ success: true }),
    stop: async () => ({ success: true }),
  });
  await live.startSession({ sessionId: "live", ownerWebContents: createOwnerWebContents() });
  assert.deepEqual(await live.stopStartingSessions("app-quit"), []);

  const startDeferred = createDeferred();
  let startSignal;
  const starting = createMeetingTranscriptionLifecycle({
    start: async ({ signal }) => {
      startSignal = signal;
      await startDeferred.promise;
      return { success: false };
    },
    stop: async () => ({ success: true }),
  });
  const startPromise = starting.startSession({
    sessionId: "connecting",
    ownerWebContents: createOwnerWebContents(),
  });
  await Promise.resolve();
  const quitting = starting.stopStartingSessions("app-quit");
  assert.equal(startSignal.aborted, true);
  startDeferred.resolve();
  await startPromise;
  assert.deepEqual(await quitting, [{ status: "fulfilled", value: { success: true } }]);
});

test("audio from the main process belongs to the live session; a renderer must own it", async () => {
  const owner = createOwnerWebContents();
  const other = createOwnerWebContents();
  const lifecycle = createMeetingTranscriptionLifecycle({
    start: async () => ({ success: true }),
    stop: async () => ({ success: true }),
  });

  assert.equal(lifecycle.owns(null), false);
  await lifecycle.startSession({ sessionId: "meeting-1", ownerWebContents: owner, options: {} });
  assert.equal(lifecycle.owns(null), true);
  assert.equal(lifecycle.owns(owner), true);
  assert.equal(lifecycle.owns(other), false);
  await lifecycle.stopSession("meeting-1");
  assert.equal(lifecycle.owns(null), false);
});
