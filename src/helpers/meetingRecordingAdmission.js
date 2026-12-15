const { meetingAttendeeVerdict, meetingAttendeeRefusalCode } = require("./meetingAttendeePolicy");
const {
  PARTICIPANT_NOTICE_METHODS,
  isValidParticipantNoticeMethod,
  blocksExternalAttendees,
  requiresParticipantNotification,
  requiresMeetingAdmission,
} = require("./meetingRecordingPolicy");

const cancelled = { success: false, code: "AUDIO_OPERATION_CANCELLED" };
const unverifiable = "POLICY_ATTENDEES_UNVERIFIABLE";
const noticeRequired = "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED";
const RECENT_NOTICE_TTL_MS = 90_000;

function createMeetingRecordingAdmission({
  getPolicy,
  resolveFeature,
  getNote,
  getEvent,
  generation,
  confirmInternal,
  confirmNotification,
  onRevoked,
  now = Date.now,
}) {
  const pending = new Map();
  let active = null;
  let recentNotice = null;

  function readInvite(noteId) {
    if (noteId === null) return { eventId: null };
    try {
      const note = getNote(noteId);
      if (note) return { eventId: note.calendar_event_id || null };
    } catch {
      // A linked note that cannot be read must never become an in-person meeting.
    }
    return null;
  }

  function safeGetEvent(eventId) {
    if (!eventId) return null;
    try {
      return getEvent(eventId) ?? null;
    } catch {
      return null;
    }
  }

  function newAttempt(owner, { noteId = null, sessionId }) {
    return {
      owner,
      noteId,
      sessionId,
      generation: generation(),
      // Pin the original event even if blocking is turned on later in the call.
      eventId: readInvite(noteId)?.eventId ?? null,
      confirmed: false,
      pastInternalConfirm: false,
      notificationMethod: null,
      approved: false,
      refusal: null,
      featureDenial: null,
    };
  }

  function verdict(attempt) {
    const meetings = getPolicy();
    if (!blocksExternalAttendees(meetings)) return "allow";
    const link = readInvite(attempt.noteId);
    if (!link || (link.eventId && attempt.eventId && link.eventId !== attempt.eventId)) {
      return "unverifiable";
    }
    attempt.eventId ||= link.eventId;
    if (!attempt.eventId) return "confirm";
    const event = getEvent(attempt.eventId);
    return event ? meetingAttendeeVerdict(event, meetings) : "unverifiable";
  }

  function refusal(attempt) {
    const decision = verdict(attempt);
    if (decision === "allow" || (decision === "confirm" && attempt.confirmed)) return null;
    return meetingAttendeeRefusalCode(decision) ?? unverifiable;
  }

  function rememberRecentNotice(attempt) {
    if (!attempt?.notificationMethod || attempt.refusal) return;
    recentNotice = {
      owner: attempt.owner,
      noteId: attempt.noteId,
      eventId: attempt.eventId,
      generation: attempt.generation,
      method: attempt.notificationMethod,
      expiresAt: now() + RECENT_NOTICE_TTL_MS,
    };
  }

  function consumeRecentNotice(attempt) {
    if (!recentNotice) return null;
    const match =
      recentNotice.owner === attempt.owner &&
      recentNotice.noteId === attempt.noteId &&
      recentNotice.eventId === attempt.eventId &&
      recentNotice.generation === attempt.generation &&
      now() < recentNotice.expiresAt;
    if (!match) return null;
    const method = recentNotice.method;
    recentNotice = null;
    return method;
  }

  function attachOwnerListeners(owner, attempt) {
    owner.once?.("destroyed", attempt.lost);
    owner.once?.("render-process-gone", attempt.lost);
    owner.on?.("did-start-navigation", attempt.navigated);
  }

  function release(owner, sessionId) {
    const attempt = pending.get(owner);
    if (!attempt || attempt.sessionId !== sessionId) return;
    pending.delete(owner);
    owner.removeListener?.("destroyed", attempt.lost);
    owner.removeListener?.("render-process-gone", attempt.lost);
    owner.removeListener?.("did-start-navigation", attempt.navigated);
    attempt.controller.abort();
  }

  async function prepare(owner, options) {
    if (
      !owner ||
      typeof options?.sessionId !== "string" ||
      !options.sessionId ||
      (options.noteId != null && !Number.isSafeInteger(options.noteId))
    )
      return cancelled;
    const previous = pending.get(owner);
    if (previous) release(owner, previous.sessionId);
    const attempt = newAttempt(owner, options);
    const controller = new AbortController();
    attempt.controller = controller;
    attempt.lost = () => release(owner, attempt.sessionId);
    attempt.navigated = (details) => {
      if (details?.isMainFrame && !details.isSameDocument) attempt.lost();
    };
    attachOwnerListeners(owner, attempt);
    pending.set(owner, attempt);
    const current = () => !controller.signal.aborted && attempt.generation === generation();
    try {
      const denied = await resolveFeature();
      if (attempt.featureDenial) return attempt.featureDenial;
      if (attempt.refusal) return { success: false, code: attempt.refusal };
      if (!current()) return cancelled;
      if (denied) return denied;
      if (verdict(attempt) === "confirm") {
        attempt.confirmed = await Promise.resolve()
          .then(() => confirmInternal(owner, controller.signal))
          .catch(() => false);
        if (attempt.featureDenial) return attempt.featureDenial;
        if (attempt.refusal) return { success: false, code: attempt.refusal };
        if (!current() || !attempt.confirmed) return cancelled;
        // The feature may have been switched off while the native sheet was open.
        const updatedFailure = await resolveFeature();
        if (attempt.featureDenial) return attempt.featureDenial;
        if (attempt.refusal) return { success: false, code: attempt.refusal };
        if (!current()) return cancelled;
        if (updatedFailure) return updatedFailure;
      }
      const code = refusal(attempt);
      if (code) return { success: false, code };
      attempt.pastInternalConfirm = true;
      let reusedMethod = null;
      if (requiresParticipantNotification(getPolicy())) {
        reusedMethod = options.reuseRecentNotice ? consumeRecentNotice(attempt) : null;
        if (reusedMethod) {
          attempt.notificationMethod = reusedMethod;
        } else {
          const checkBeforePost = async () => {
            if (!current()) {
              return attempt.refusal
                ? { ok: false, refusal: { success: false, code: attempt.refusal } }
                : { ok: false, cancelled: true };
            }
            const featureDenied = await resolveFeature();
            if (attempt.featureDenial) {
              return { ok: false, refusal: attempt.featureDenial };
            }
            if (attempt.refusal) {
              return { ok: false, refusal: { success: false, code: attempt.refusal } };
            }
            if (!current()) return { ok: false, cancelled: true };
            if (featureDenied) {
              attempt.featureDenial = featureDenied;
              return { ok: false, refusal: featureDenied };
            }
            const attendeeCode = refusal(attempt);
            if (attendeeCode) {
              attempt.refusal = attendeeCode;
              return { ok: false, refusal: { success: false, code: attendeeCode } };
            }
            if (!requiresParticipantNotification(getPolicy())) {
              return { ok: false, notRequired: true };
            }
            return { ok: true };
          };
          const noticeOutcome = await Promise.resolve()
            .then(() =>
              confirmNotification(owner, controller.signal, {
                sessionId: attempt.sessionId,
                noteId: attempt.noteId,
                event: safeGetEvent(attempt.eventId),
                getEvent: () => safeGetEvent(attempt.eventId),
                canContinue: () => current() && !refusal(attempt),
                checkBeforePost,
              })
            )
            .catch(() => false);
          if (attempt.featureDenial) return attempt.featureDenial;
          if (attempt.refusal) return { success: false, code: attempt.refusal };
          if (noticeOutcome === "not-required" && !requiresParticipantNotification(getPolicy())) {
            // Policy turned off participant notifications while the prompt was open.
          } else {
            const resolvedMethod = isValidParticipantNoticeMethod(noticeOutcome)
              ? noticeOutcome
              : noticeOutcome === true
                ? PARTICIPANT_NOTICE_METHODS.MANUAL
                : null;
            if (!current() || !resolvedMethod) return cancelled;
            const deniedAfterNotice = await resolveFeature();
            if (attempt.featureDenial) return attempt.featureDenial;
            if (attempt.refusal) return { success: false, code: attempt.refusal };
            if (!current()) return cancelled;
            if (deniedAfterNotice) return deniedAfterNotice;
            const attendeeRefusal = refusal(attempt);
            if (attendeeRefusal) return { success: false, code: attendeeRefusal };
            attempt.notificationMethod = resolvedMethod;
          }
        }
      }
      attempt.approved = true;
      if (!reusedMethod) rememberRecentNotice(attempt);
      return attempt.notificationMethod
        ? { success: true, notificationMethod: attempt.notificationMethod }
        : { success: true };
    } finally {
      if (!attempt.approved && pending.get(owner) === attempt) release(owner, attempt.sessionId);
    }
  }

  function checkStart(owner, options) {
    const attempt = pending.get(owner);
    const matches =
      attempt?.approved &&
      attempt.sessionId === options.sessionId &&
      attempt.noteId === (options.noteId ?? null) &&
      attempt.generation === generation();
    const recording = matches ? attempt : newAttempt(owner, options);
    const code = refusal(recording);
    if (code) return { success: false, code };
    if (requiresParticipantNotification(getPolicy()) && !recording.notificationMethod)
      return { success: false, code: noticeRequired };
    if (!matches && blocksExternalAttendees(getPolicy())) {
      return { success: false, code: unverifiable };
    }
    return { success: true, recording };
  }

  function start(owner, options) {
    const decision = checkStart(owner, options);
    if (!decision.success) return decision;
    release(owner, options.sessionId);
    active = decision.recording;
    return { success: true, notificationMethod: active.notificationMethod };
  }

  function recheck(noteId) {
    if (recentNotice && (noteId === undefined || recentNotice.noteId === noteId)) {
      const checkAttempt = {
        owner: recentNotice.owner,
        noteId: recentNotice.noteId,
        eventId: recentNotice.eventId,
        confirmed: false,
      };
      if (refusal(checkAttempt) || recentNotice.generation !== generation()) {
        recentNotice = null;
      }
    }
    for (const attempt of [...pending.values(), active]) {
      if (!attempt || attempt.refusal) continue;
      if (noteId !== undefined && noteId !== attempt.noteId) continue;
      if (!attempt.approved && attempt !== active) {
        // Abort an in-flight lobby wait or open notice prompt immediately if the
        // meeting is now policy-blocked (e.g., an external guest joined the invite),
        // without aborting an in-person start that is still at confirmInternal().
        const decision = verdict(attempt);
        const pendingCode =
          decision === "allow"
            ? null
            : decision === "confirm"
              ? attempt.pastInternalConfirm && !attempt.confirmed
                ? unverifiable
                : null
              : (meetingAttendeeRefusalCode(decision) ?? unverifiable);
        if (!pendingCode) continue;
        attempt.refusal = pendingCode;
        release(attempt.owner, attempt.sessionId);
        continue;
      }
      // This policy governs starts. A change while waiting for capture must
      // invalidate the approval, even if the invite still allows recording.
      const missingNotice =
        attempt !== active &&
        requiresParticipantNotification(getPolicy()) &&
        !attempt.notificationMethod;
      const code = refusal(attempt) ?? (missingNotice ? noticeRequired : null);
      if (!code) continue;
      attempt.refusal = code;
      if (attempt !== active) release(attempt.owner, attempt.sessionId);
      onRevoked(attempt, code, attempt === active);
    }
  }

  return {
    prepare,
    checkStart,
    start,
    release,
    recheck,
    cancelPending() {
      recentNotice = null;
      for (const attempt of pending.values()) {
        release(attempt.owner, attempt.sessionId);
        if (attempt.approved && requiresMeetingAdmission(getPolicy()))
          onRevoked(attempt, cancelled.code, false);
      }
    },
    denyPendingFeature(code) {
      recentNotice = null;
      for (const attempt of [...pending.values()]) {
        if (attempt.approved) continue;
        attempt.featureDenial = { success: false, code };
        release(attempt.owner, attempt.sessionId);
      }
    },
    clearRecentNotice() {
      recentNotice = null;
    },
    activeRefusal: () => active?.refusal ?? null,
    hasActive: (owner) => Boolean(active && !active.refusal && (!owner || active.owner === owner)),
    end(sessionId, { restorePending = false } = {}) {
      if (active?.sessionId !== sessionId) return;
      const ending = active;
      active = null;
      if (
        restorePending &&
        ending.approved &&
        !ending.refusal &&
        !ending.owner?.isDestroyed?.() &&
        !pending.has(ending.owner)
      ) {
        ending.controller = new AbortController();
        attachOwnerListeners(ending.owner, ending);
        pending.set(ending.owner, ending);
      }
    },
  };
}

module.exports = { createMeetingRecordingAdmission };
