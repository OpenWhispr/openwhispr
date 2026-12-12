const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createMeetingRecordingAdmission } = require("../../src/helpers/meetingRecordingAdmission");

function fixture(overrides = {}) {
  const owner = new EventEmitter();
  const state = {
    meetings: { externalAttendees: "blocked", internalDomains: ["internal.test"] },
    note: { calendar_event_id: "invite" },
    event: { attendees_count: 1, attendees: '[{"email":"person@internal.test"}]' },
    generation: 1,
    revoked: [],
  };
  const gate = createMeetingRecordingAdmission({
    getPolicy: () => state.meetings,
    resolveFeature: async () => null,
    getNote: () => state.note,
    getEvent: () => state.event,
    generation: () => state.generation,
    confirmInternal: async () => {
      throw Error("unexpected confirmation");
    },
    onRevoked: (attempt, code) => state.revoked.push([attempt.sessionId, code]),
    ...overrides,
  });
  return { owner, state, gate, args: { noteId: 3, sessionId: "session" } };
}

test("a linked invite refuses an external guest at either side of admission", async () => {
  const { gate, state, args, owner } = fixture();
  state.event.attendees = '[{"email":"outside@guest.test"}]';
  assert.equal((await gate.prepare(owner, args)).code, "POLICY_EXTERNAL_ATTENDEES");
  assert.equal(gate.start(owner, args).success, false);
  state.event.attendees = "[]";
  state.event.attendees_count = 0;
  assert.equal((await gate.prepare(owner, args)).success, true);
  state.event.attendees = '[{"email":"outside@guest.test"}]';
  assert.equal(gate.start(owner, args).code, "POLICY_EXTERNAL_ATTENDEES");
});

test("a missing linked invite cannot be self-confirmed", async () => {
  const { gate, state, args, owner } = fixture();
  state.event = null;
  assert.equal((await gate.prepare(owner, args)).code, "POLICY_ATTENDEES_UNVERIFIABLE");
});

test("an unlinked confirmation belongs only to its owner, note, session and start", async () => {
  let answer = false;
  const { gate, state, args, owner } = fixture({ confirmInternal: async () => answer });
  state.note.calendar_event_id = null;
  assert.equal((await gate.prepare(owner, args)).code, "AUDIO_OPERATION_CANCELLED");
  answer = true;
  assert.equal((await gate.prepare(owner, args)).success, true);
  assert.equal(gate.start(new EventEmitter(), args).success, false);
  assert.equal(gate.start(owner, { ...args, noteId: 4 }).success, false);
  assert.equal(gate.start(owner, args).success, true);
  gate.end(args.sessionId);
  assert.equal(gate.start(owner, args).success, false);
});

test("a calendar refresh revokes a pinned invite once, even if the note was unlinked", async () => {
  const { gate, state, args, owner } = fixture();
  await gate.prepare(owner, args);
  assert.equal(gate.start(owner, args).success, true);
  state.note.calendar_event_id = null;
  state.event.attendees = '[{"email":"new@guest.test"}]';
  gate.recheck();
  gate.recheck();
  assert.deepEqual(state.revoked, [["session", "POLICY_EXTERNAL_ATTENDEES"]]);
  assert.equal(gate.activeRefusal(), "POLICY_EXTERNAL_ATTENDEES");
  gate.end("some-other-session");
  assert.equal(gate.activeRefusal(), "POLICY_EXTERNAL_ATTENDEES");
  gate.end("session");
  assert.equal(gate.activeRefusal(), null);
});

test("account rotation or cancellation during a confirmation cannot authorize capture", async () => {
  for (const reason of ["cancel", "generation", "destroyed"]) {
    const entered = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const { gate, state, args, owner } = fixture({
      confirmInternal: async () => {
        entered.resolve();
        return answer.promise;
      },
    });
    state.note.calendar_event_id = null;
    const pending = gate.prepare(owner, args);
    await entered.promise;
    if (reason === "cancel") gate.release(owner, args.sessionId);
    if (reason === "generation") state.generation++;
    if (reason === "destroyed") owner.emit("destroyed");
    answer.resolve(true);
    assert.equal((await pending).success, false);
    assert.equal(gate.start(owner, args).success, false);
  }
});

test("a token change revokes an approved start when admission is required", async () => {
  const { gate, state, args, owner } = fixture({
    confirmNotification: async () => true,
  });
  state.meetings.externalAttendees = "allowed";
  state.meetings.participantNotification = "off";
  assert.equal((await gate.prepare(owner, args)).success, true);
  gate.cancelPending();
  assert.deepEqual(state.revoked, []);
  assert.equal(gate.start(owner, args).success, true);
  gate.end(args.sessionId);

  state.meetings.externalAttendees = "blocked";
  assert.equal((await gate.prepare(owner, args)).success, true);
  gate.cancelPending();
  assert.deepEqual(state.revoked, [["session", "AUDIO_OPERATION_CANCELLED"]]);

  state.revoked.length = 0;
  state.meetings.externalAttendees = "allowed";
  state.meetings.participantNotification = "required";
  assert.equal((await gate.prepare(owner, args)).success, true);
  gate.cancelPending();
  assert.deepEqual(state.revoked, [["session", "AUDIO_OPERATION_CANCELLED"]]);
});

test("allowed direct starts use existing behavior and observe a stricter policy mid-meeting", () => {
  const { gate, state, owner, args } = fixture();
  state.meetings.externalAttendees = "allowed";
  assert.equal(gate.start(owner, args).success, true);
  state.note.calendar_event_id = null;
  state.meetings.externalAttendees = "blocked";
  state.event.attendees = '[{"email":"new@guest.test"}]';
  gate.recheck();
  assert.equal(gate.activeRefusal(), "POLICY_EXTERNAL_ATTENDEES");
});

test("manual announcement is separate from guest confirmation and belongs to one recording start", async () => {
  const prompts = [];
  const { gate, state, args, owner } = fixture({
    confirmInternal: async () => {
      prompts.push("attendees");
      return true;
    },
    confirmNotification: async () => {
      prompts.push("notice");
      return true;
    },
  });
  state.meetings.participantNotification = "required";
  state.note.calendar_event_id = null;
  assert.equal((await gate.prepare(owner, args)).success, true);
  assert.deepEqual(prompts, ["attendees", "notice"]);
  state.meetings.externalAttendees = "allowed";
  assert.equal(gate.checkStart(new EventEmitter(), args).success, false);
  assert.equal(gate.checkStart(owner, { ...args, noteId: 4 }).success, false);
  assert.equal(gate.start(owner, args).notificationMethod, "told-by-member");
  gate.end(args.sessionId);
  assert.equal(gate.start(owner, args).success, false);
});

test("notification-only policy refuses direct starts, cancellation and stale confirmations", async () => {
  for (const reason of [
    "cancel",
    "released",
    "guest-added",
    "account-change",
    "feature-disabled",
  ]) {
    let disabled = false;
    const { gate, state, args, owner } = fixture({
      resolveFeature: async () =>
        disabled ? { success: false, code: "POLICY_MEETING_RECORDING_DISABLED" } : null,
      confirmNotification: async () => {
        if (reason === "released") gate.release(owner, args.sessionId);
        if (reason === "guest-added") {
          state.meetings.externalAttendees = "blocked";
          state.event.attendees = '[{"email":"guest@external.test"}]';
        }
        if (reason === "account-change") state.generation++;
        if (reason === "feature-disabled") disabled = true;
        return reason !== "cancel";
      },
    });
    state.meetings = {
      ...state.meetings,
      externalAttendees: "allowed",
      participantNotification: "future",
    };
    assert.equal(
      gate.start(owner, { ...args, notificationMethod: "told-by-member" }).success,
      false,
      reason
    );
    assert.equal((await gate.prepare(owner, args)).success, false, reason);
    assert.equal(gate.checkStart(owner, args).success, false, reason);
  }
});

test("a blocked guest gets no notice and notification enabled during startup revokes an unconfirmed attempt", async () => {
  const { gate, state, args, owner } = fixture({
    confirmNotification: () => assert.fail("unexpected notice"),
  });
  state.meetings.participantNotification = "required";
  state.event.attendees = '[{"email":"guest@external.test"}]';
  assert.equal((await gate.prepare(owner, args)).code, "POLICY_EXTERNAL_ATTENDEES");
  state.meetings = { participantNotification: "off" };
  assert.equal((await gate.prepare(owner, args)).success, true);
  state.meetings.participantNotification = "required";
  gate.recheck();
  assert.deepEqual(state.revoked, [[args.sessionId, "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED"]]);
});

test("hasActive enforces owner-bound active sessions and prompt errors cancel cleanly", async () => {
  const { gate, state, args, owner } = fixture({
    confirmNotification: async () => {
      throw new Error("dialog failed");
    },
  });
  state.meetings = { externalAttendees: "allowed", participantNotification: "required" };
  assert.equal(gate.hasActive(owner), false);
  assert.deepEqual(await gate.prepare(owner, args), {
    success: false,
    code: "AUDIO_OPERATION_CANCELLED",
  });

  state.meetings.participantNotification = "off";
  assert.equal(gate.start(owner, args).success, true);
  assert.equal(gate.hasActive(), true);
  assert.equal(gate.hasActive(owner), true);
  assert.equal(gate.hasActive(new EventEmitter()), false);
  gate.end(args.sessionId);
  assert.equal(gate.hasActive(owner), false);
});

test("automatic participant notice passes linked event context and binds posted-by-openwhispr", async () => {
  let receivedContext = null;
  const { gate, state, args, owner } = fixture({
    confirmNotification: async (_owner, _signal, context) => {
      receivedContext = context;
      return "posted-by-openwhispr";
    },
  });
  state.meetings = { externalAttendees: "allowed", participantNotification: "required" };
  state.event = {
    summary: "Product Sync",
    hangout_link: "https://zoom.us/j/123456789",
    attendees_count: 1,
    attendees: '[{"email":"person@internal.test"}]',
  };

  const prepared = await gate.prepare(owner, args);
  assert.deepEqual(prepared, {
    success: true,
    notificationMethod: "posted-by-openwhispr",
  });
  assert.equal(receivedContext.sessionId, args.sessionId);
  assert.equal(receivedContext.noteId, args.noteId);
  assert.equal(receivedContext.event.hangout_link, "https://zoom.us/j/123456789");

  const started = gate.start(owner, args);
  assert.deepEqual(started, {
    success: true,
    notificationMethod: "posted-by-openwhispr",
  });
});

test("recheck aborts an in-flight unapproved notice attempt and surfaces POLICY_EXTERNAL_ATTENDEES", async () => {
  const entered = Promise.withResolvers();
  let aborted = false;
  const { gate, state, args, owner } = fixture({
    confirmNotification: async (_owner, signal) => {
      entered.resolve();
      await new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true }
        );
      });
      return false;
    },
  });
  state.meetings = {
    externalAttendees: "blocked",
    internalDomains: ["internal.test"],
    participantNotification: "required",
  };
  const pending = gate.prepare(owner, args);
  await entered.promise;
  state.event.attendees = '[{"email":"guest@external.test"}]';
  gate.recheck(args.noteId);
  const outcome = await pending;
  assert.equal(aborted, true);
  assert.deepEqual(outcome, { success: false, code: "POLICY_EXTERNAL_ATTENDEES" });
});

test("checkBeforePost surfaces feature refusal on retry and reuseRecentNotice avoids double-posting", async () => {
  let featureDisabled = false;
  let noticeCalls = 0;
  const { gate, state, args, owner } = fixture({
    resolveFeature: async () =>
      featureDisabled ? { success: false, code: "POLICY_MEETING_RECORDING_DISABLED" } : null,
    confirmNotification: async (_owner, _signal, context) => {
      noticeCalls++;
      if (noticeCalls === 1) {
        featureDisabled = true;
        const check = await context.checkBeforePost();
        assert.equal(check.ok, false);
        return false;
      }
      return "posted-by-openwhispr";
    },
  });
  state.meetings = { externalAttendees: "allowed", participantNotification: "required" };

  assert.deepEqual(await gate.prepare(owner, args), {
    success: false,
    code: "POLICY_MEETING_RECORDING_DISABLED",
  });

  // Now allow feature, post once, and confirm reuseRecentNotice skips a duplicate post.
  featureDisabled = false;
  const first = await gate.prepare(owner, args);
  assert.deepEqual(first, { success: true, notificationMethod: "posted-by-openwhispr" });
  assert.equal(noticeCalls, 2);

  // Release (simulating #3502 mid-start local model failure) and retry with reuseRecentNotice.
  gate.release(owner, args.sessionId);
  const retry = await gate.prepare(owner, {
    ...args,
    sessionId: "recovery-session",
    reuseRecentNotice: true,
  });
  assert.deepEqual(retry, { success: true, notificationMethod: "posted-by-openwhispr" });
  assert.equal(noticeCalls, 2, "must not re-post into chat on immediate recovery retry");

  // Reuse is strictly single-use and cannot be chained without a fresh notice.
  gate.release(owner, "recovery-session");
  const chained = await gate.prepare(owner, {
    ...args,
    sessionId: "chained-session",
    reuseRecentNotice: true,
  });
  assert.deepEqual(chained, { success: true, notificationMethod: "posted-by-openwhispr" });
  assert.equal(noticeCalls, 3, "reused notice must not refresh recentNotice TTL");

  // Clearing recentNotice after a started recording prevents cross-recording reuse.
  gate.clearRecentNotice();
  gate.release(owner, "chained-session");
  const afterClear = await gate.prepare(owner, {
    ...args,
    sessionId: "after-clear-session",
    reuseRecentNotice: true,
  });
  assert.deepEqual(afterClear, { success: true, notificationMethod: "posted-by-openwhispr" });
  assert.equal(noticeCalls, 4, "clearRecentNotice must require a fresh notice");

  // Direct start attempting to spoof posted-by-openwhispr without admission is refused.
  gate.release(owner, "after-clear-session");
  assert.equal(
    gate.start(owner, {
      noteId: 99,
      sessionId: "spoofed",
      notificationMethod: "posted-by-openwhispr",
    }).success,
    false
  );
});

test("recheck during resolveFeature or confirmInternal does not abort an in-person start", async () => {
  const owner = new EventEmitter();
  let confirmCalls = 0;
  let gate;
  gate = createMeetingRecordingAdmission({
    getPolicy: () => ({
      externalAttendees: "blocked",
      internalDomains: ["acme.com"],
      participantNotification: "off",
    }),
    resolveFeature: async () => {
      // Simulate policy refresh broadcasting recheck() before confirmInternal opens.
      gate.recheck();
      return null;
    },
    getNote: () => ({ calendar_event_id: null }),
    getEvent: () => null,
    generation: () => 1,
    confirmInternal: async (_owner, signal) => {
      confirmCalls += 1;
      // Simulate calendar sync calling recheck() while the native sheet is open.
      gate.recheck();
      assert.equal(signal.aborted, false);
      return true;
    },
    confirmNotification: async () => true,
    onRevoked: () => {},
  });

  const res = await gate.prepare(owner, { noteId: 7, sessionId: "in-person-recheck" });
  assert.deepEqual(res, { success: true });
  assert.equal(confirmCalls, 1);
});

test("denyPendingFeature aborts an in-flight participant notice wait with the feature code", async () => {
  const owner = new EventEmitter();
  let aborted = false;
  let gate;
  gate = createMeetingRecordingAdmission({
    getPolicy: () => ({
      externalAttendees: "allowed",
      internalDomains: [],
      participantNotification: "required",
    }),
    resolveFeature: async () => null,
    getNote: () => null,
    getEvent: () => null,
    generation: () => 1,
    confirmInternal: async () => true,
    confirmNotification: async (_owner, signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      gate.denyPendingFeature("POLICY_MEETING_RECORDING_DISABLED");
      return false;
    },
    onRevoked: () => {},
  });

  const res = await gate.prepare(owner, { noteId: null, sessionId: "feature-denied" });
  assert.equal(aborted, true);
  assert.deepEqual(res, { success: false, code: "POLICY_MEETING_RECORDING_DISABLED" });
});

test("denyPendingFeature during resolveFeature or confirmInternal preserves the feature refusal code", async () => {
  const owner = new EventEmitter();
  let gate;
  gate = createMeetingRecordingAdmission({
    getPolicy: () => ({
      externalAttendees: "blocked",
      internalDomains: ["acme.com"],
      participantNotification: "off",
    }),
    resolveFeature: async () => {
      gate.denyPendingFeature("POLICY_MEETING_RECORDING_DISABLED");
      return { success: false, code: "POLICY_MEETING_RECORDING_DISABLED" };
    },
    getNote: () => ({ calendar_event_id: null }),
    getEvent: () => null,
    generation: () => 1,
    confirmInternal: async () => true,
    confirmNotification: async () => true,
    onRevoked: () => {},
  });
  assert.deepEqual(await gate.prepare(owner, { noteId: 7, sessionId: "deny-in-resolve" }), {
    success: false,
    code: "POLICY_MEETING_RECORDING_DISABLED",
  });

  let gate2;
  gate2 = createMeetingRecordingAdmission({
    getPolicy: () => ({
      externalAttendees: "blocked",
      internalDomains: ["acme.com"],
      participantNotification: "off",
    }),
    resolveFeature: async () => null,
    getNote: () => ({ calendar_event_id: null }),
    getEvent: () => null,
    generation: () => 1,
    confirmInternal: async () => {
      gate2.denyPendingFeature("POLICY_MEETING_RECORDING_DISABLED");
      return false;
    },
    confirmNotification: async () => true,
    onRevoked: () => {},
  });
  assert.deepEqual(await gate2.prepare(owner, { noteId: 7, sessionId: "deny-in-confirm" }), {
    success: false,
    code: "POLICY_MEETING_RECORDING_DISABLED",
  });
});

test("end(sessionId, { restorePending: true }) restores approved admission for fallback start while honoring revocations", async () => {
  const owner = new EventEmitter();
  let noticeCalls = 0;
  let event = { attendees_count: 1, attendees: '[{"email":"a@acme.com"}]' };
  const revoked = [];
  const gate = createMeetingRecordingAdmission({
    getPolicy: () => ({
      externalAttendees: "blocked",
      internalDomains: ["acme.com"],
      participantNotification: "required",
    }),
    resolveFeature: async () => null,
    getNote: () => ({ calendar_event_id: "evt-1" }),
    getEvent: () => event,
    generation: () => 1,
    confirmInternal: async () => true,
    confirmNotification: async () => {
      noticeCalls += 1;
      return "told-by-member";
    },
    onRevoked: (attempt, code, wasActive) =>
      revoked.push({ sessionId: attempt.sessionId, code, wasActive }),
  });

  const prepared = await gate.prepare(owner, { noteId: 42, sessionId: "fallback-sess" });
  assert.deepEqual(prepared, { success: true, notificationMethod: "told-by-member" });
  assert.equal(noticeCalls, 1);

  // Initial Gemini start consumes pending -> active.
  const firstStart = gate.start(owner, { noteId: 42, sessionId: "fallback-sess" });
  assert.deepEqual(firstStart, { success: true, notificationMethod: "told-by-member" });

  // Gemini fails with transient unavailability -> restore pending for same owner + sessionId.
  gate.end("fallback-sess", { restorePending: true });
  assert.equal(gate.hasActive(owner), false);

  // A mismatched sessionId is still refused.
  assert.equal(gate.checkStart(owner, { noteId: 42, sessionId: "other-sess" }).success, false);

  // Immediate fallback with same owner + sessionId + noteId succeeds without re-prompting.
  const fallbackCheck = gate.checkStart(owner, { noteId: 42, sessionId: "fallback-sess" });
  assert.equal(fallbackCheck.success, true);
  const fallbackStart = gate.start(owner, { noteId: 42, sessionId: "fallback-sess" });
  assert.deepEqual(fallbackStart, { success: true, notificationMethod: "told-by-member" });
  assert.equal(noticeCalls, 1);

  // Plain end() without restorePending does NOT restore pending.
  gate.end("fallback-sess");
  assert.equal(gate.checkStart(owner, { noteId: 42, sessionId: "fallback-sess" }).success, false);

  // Restored pending attempt is still revoked if an external guest joins before fallback starts.
  assert.deepEqual(await gate.prepare(owner, { noteId: 42, sessionId: "revoked-sess" }), {
    success: true,
    notificationMethod: "told-by-member",
  });
  assert.equal(gate.start(owner, { noteId: 42, sessionId: "revoked-sess" }).success, true);
  gate.end("revoked-sess", { restorePending: true });
  event = {
    attendees_count: 2,
    attendees: '[{"email":"a@acme.com"},{"email":"guest@external.com"}]',
  };
  gate.recheck(42);
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].sessionId, "revoked-sess");
  assert.equal(gate.checkStart(owner, { noteId: 42, sessionId: "revoked-sess" }).success, false);
});
