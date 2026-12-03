import { meetingAttendeeRefusalKey } from "./meetingAttendeePolicy.js";

/** A meeting start the main process refused, by its refusal code. */
export const meetingStartRefusalKey = (code) =>
  code === "RECORDING_IN_PROGRESS"
    ? "upcoming.recordingInProgress"
    : (meetingAttendeeRefusalKey(code) ??
      (code === "POLICY_UNRESOLVABLE"
        ? "common.policyUnresolved"
        : "notes.meeting.recordingDisabledByOrg"));
