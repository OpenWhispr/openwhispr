import type { TranscriptSegment } from "../stores/meetingRecordingStore";
import type { VoiceLine } from "../types/people";
import { isTranscriptSpeakerLocked } from "./transcriptSpeakerState";

export function toVoiceLine(segment: TranscriptSegment | undefined | null): VoiceLine | null {
  if (!segment || !Number.isFinite(segment.timestamp)) return null;
  return {
    source: segment.source,
    timestamp: segment.timestamp as number,
    ...(Number.isFinite(segment.endTimestamp) ? { end: segment.endTimestamp } : {}),
    text: segment.text,
    speaker: segment.speaker ?? null,
    recordingId: segment.recordingId ?? null,
  };
}

export const voiceLines = (rows: TranscriptSegment[]) =>
  rows.map(toVoiceLine).filter((line): line is VoiceLine => Boolean(line));

export const labelledByOwner = (segment: TranscriptSegment) =>
  isTranscriptSpeakerLocked(segment) &&
  (segment.speakerLockSource ?? "user") === "user" &&
  Boolean(segment.speakerName);
