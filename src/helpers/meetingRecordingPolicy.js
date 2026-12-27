export const PARTICIPANT_NOTICE_METHODS = Object.freeze({
  AUTOMATIC: "posted-by-openwhispr",
  MANUAL: "told-by-member",
});

/** Backward-compatible default manual method constant. */
export const PARTICIPANT_NOTICE_METHOD = PARTICIPANT_NOTICE_METHODS.MANUAL;

export const PARTICIPANT_NOTICE_FALLBACK_REASONS = Object.freeze([
  "permission_denied",
  "unsupported_platform",
  "unsupported_client",
  "no_active_meeting",
  "lobby_waiting",
  "ambiguous_meeting",
  "chat_disabled",
  "private_chat_only",
  "draft_present",
  "delivery_uncertain",
  "chat_unavailable",
]);

// Never allow automatic retry on delivery_uncertain (risk of double-posting) or unsupported clients.
export const RETRYABLE_PARTICIPANT_NOTICE_REASONS = Object.freeze([
  "permission_denied",
  "no_active_meeting",
  "lobby_waiting",
  "ambiguous_meeting",
  "chat_disabled",
  "private_chat_only",
  "draft_present",
  "chat_unavailable",
]);

const FALLBACK_REASON_SET = new Set(PARTICIPANT_NOTICE_FALLBACK_REASONS);
const RETRYABLE_REASON_SET = new Set(RETRYABLE_PARTICIPANT_NOTICE_REASONS);

export function isValidParticipantNoticeMethod(method) {
  return (
    method === PARTICIPANT_NOTICE_METHODS.AUTOMATIC || method === PARTICIPANT_NOTICE_METHODS.MANUAL
  );
}

export function normalizeParticipantNoticeFallbackReason(reason) {
  return typeof reason === "string" && FALLBACK_REASON_SET.has(reason)
    ? reason
    : "chat_unavailable";
}

export function isRetryableParticipantNoticeReason(reason) {
  return typeof reason === "string" && RETRYABLE_REASON_SET.has(reason);
}

/** Unknown policy strings use the restrictive behavior until the client understands them. */
export function blocksExternalAttendees(meetings) {
  return (meetings?.externalAttendees ?? "allowed") !== "allowed";
}

export function requiresParticipantNotification(meetings) {
  return (meetings?.participantNotification ?? "off") !== "off";
}

export function requiresMeetingAdmission(meetings) {
  return blocksExternalAttendees(meetings) || requiresParticipantNotification(meetings);
}
