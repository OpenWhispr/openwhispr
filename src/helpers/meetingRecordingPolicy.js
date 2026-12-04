export const PARTICIPANT_NOTICE_METHOD = "told-by-member";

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
