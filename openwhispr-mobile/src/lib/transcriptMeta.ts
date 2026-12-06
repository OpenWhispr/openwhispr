import type { Transcript } from '@/types';

const SOURCE_LABELS: Record<NonNullable<Transcript['requestContext']>, string> = {
  keyboard: 'Keyboard',
  file: 'Upload',
  recording: 'Recording',
};

function timeLabel(createdAt: number, now: number): string {
  const minutes = Math.floor((now - createdAt) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  return new Date(createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** A recording's length the way a person says it: "45 sec", "3 min", "1 hr 5 min". */
export function formatDurationShort(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${Math.max(total, 1)} sec`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

/**
 * The line above a history row: when it happened, where it came from and, for an uploaded
 * file, how long it was. "2 min ago · Keyboard", "9:14 AM · Upload · 3 min".
 */
export function transcriptMeta(transcript: Transcript, now: number = Date.now()): string {
  const parts = [timeLabel(transcript.createdAt, now)];
  if (transcript.requestContext) parts.push(SOURCE_LABELS[transcript.requestContext]);
  if (transcript.requestContext === 'file' && transcript.duration && transcript.duration > 0) {
    parts.push(formatDurationShort(transcript.duration));
  }
  return parts.join(' · ');
}
