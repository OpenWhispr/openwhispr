import { meetingAttendeeRefusalKey } from "./meetingAttendeePolicy.js";

/** A meeting start the main process refused under policy, by its refusal code. */
export const meetingStartRefusalKey = (code) =>
  meetingAttendeeRefusalKey(code) ??
  (code === "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED"
    ? "notes.meeting.participantNoticeRefused"
    : code === "POLICY_UNRESOLVABLE"
      ? "common.policyUnresolved"
      : "notes.meeting.recordingDisabledByOrg");
