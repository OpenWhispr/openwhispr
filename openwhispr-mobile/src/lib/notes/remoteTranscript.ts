import type { NewSegment, NewSpeaker, Note, Segment, Speaker } from '@/data/types';
import { tryParseNoteTimestamp } from '@/lib/parseNoteTimestamp';

/**
 * Bridges the desktop transcript format (a denormalized JSON array stored in
 * notes.transcript) and mobile's normalized transcript_segments + speakers
 * tables. Desktop is the origin of the wire format; see
 * openwhispr/src/utils/transcriptSpeakerState.ts serializeTranscriptSegments.
 *
 * Pure functions only — no DB or network — mirroring cloudMeetingSegments.ts.
 */

/** Synthetic speaker label for desktop `source: 'mic'` lines with no explicit speaker. */
export const MIC_SPEAKER_LABEL = '__mic__';

export type ParsedSegment = Omit<NewSegment, 'noteId'>;
export type ParsedSpeaker = Omit<NewSpeaker, 'noteId'>;

export interface ParsedTranscript {
  segments: ParsedSegment[];
  speakers: ParsedSpeaker[];
}

type DesktopSegment = {
  text?: unknown;
  source?: unknown;
  timestamp?: unknown;
  endTimestamp?: unknown;
  recordingStartTimestamp?: unknown;
  speaker?: unknown;
  speakerName?: unknown;
  speakerStatus?: unknown;
  speakerLocked?: unknown;
  speakerLockSource?: unknown;
};

const SPEAKER_STATUSES = new Set(['provisional', 'suggested', 'confirmed', 'locked']);
const LOCK_SOURCES = new Set(['user', 'diarization', 'suggestion']);

const asSpeakerStatus = (value: unknown): Speaker['speakerStatus'] =>
  typeof value === 'string' && SPEAKER_STATUSES.has(value)
    ? (value as Speaker['speakerStatus'])
    : null;

const asLockSource = (value: unknown): Speaker['speakerLockSource'] =>
  typeof value === 'string' && LOCK_SOURCES.has(value)
    ? (value as Speaker['speakerLockSource'])
    : null;

const labelFor = (item: DesktopSegment): string | null => {
  if (typeof item.speaker === 'string' && item.speaker) return item.speaker;
  if (item.source === 'mic') return MIC_SPEAKER_LABEL;
  return null;
};

const SPEAKER_WIRE_FIELDS = [
  ['displayName', 'speakerName'],
  ['speakerStatus', 'speakerStatus'],
  ['speakerLocked', 'speakerLocked'],
  ['speakerLockSource', 'speakerLockSource'],
] as const;

// Where the recording began, as desktop reads it: the earliest time any line carries.
const recordingStartOf = (items: DesktopSegment[]): number | null => {
  const times = items
    .flatMap((item) => [item.timestamp, item.recordingStartTimestamp])
    .filter((value): value is number => typeof value === 'number');
  return times.length ? Math.min(...times) : null;
};

/** The epoch time a note's segment offsets count from, for lines the cloud copy gives no time. */
export const recordingStartMsOf = (
  note: Pick<Note, 'recordingStartedAt' | 'createdAt'>,
): number | null =>
  note.recordingStartedAt ?? tryParseNoteTimestamp(note.createdAt)?.getTime() ?? null;

/**
 * Decomposes a desktop transcript JSON string into mobile segment + speaker
 * rows (minus noteId, injected at write time). Returns null for malformed or
 * non-array input so callers can leave local data untouched.
 *
 * Timestamps are desktop ms-epoch; mobile stores offsets, so they are rebased
 * to the recording's start. A line with no timestamp takes the offset of the
 * line before it, to keep the offsets monotonic, and is marked untimed.
 */
export function parseRemoteTranscript(raw: string): ParsedTranscript | null {
  if (typeof raw !== 'string' || !raw.startsWith('[')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  // Every member must be a non-null object; a stray primitive (e.g. [null], [1])
  // would otherwise throw mid-parse and abort the whole pull. Treat as malformed.
  if (parsed.some((item) => typeof item !== 'object' || item === null)) return null;

  const items = parsed as DesktopSegment[];
  const recordingStart = recordingStartOf(items) ?? 0;

  const speakerOrder: string[] = [];
  const speakerByLabel = new Map<string, ParsedSpeaker>();
  const segments: ParsedSegment[] = [];
  const endsKnown = new Set<number>();
  let prevStart = 0;

  items.forEach((item, index) => {
    const label = labelFor(item);
    const timed = typeof item.timestamp === 'number';
    const startMs = timed
      ? Math.max(0, Math.round((item.timestamp as number) - recordingStart))
      : prevStart;
    prevStart = startMs;
    const statedEndMs =
      timed && typeof item.endTimestamp === 'number'
        ? Math.round(item.endTimestamp - recordingStart)
        : null;
    const endKnown = statedEndMs !== null && statedEndMs >= startMs;
    if (endKnown) endsKnown.add(index);

    segments.push({
      text: typeof item.text === 'string' ? item.text : '',
      startMs,
      // Without a stated end, patched to the next segment's start below.
      endMs: endKnown ? statedEndMs : startMs,
      speakerLabel: label,
      untimed: timed ? 0 : 1,
      sortOrder: index,
    });

    if (label && !speakerByLabel.has(label)) {
      const explicitName =
        typeof item.speakerName === 'string' && item.speakerName ? item.speakerName : null;
      speakerOrder.push(label);
      speakerByLabel.set(label, {
        speakerLabel: label,
        displayName: label === MIC_SPEAKER_LABEL ? (explicitName ?? 'You') : explicitName,
        speakerStatus: asSpeakerStatus(item.speakerStatus),
        speakerLocked: item.speakerLocked === true ? 1 : 0,
        speakerLockSource: asLockSource(item.speakerLockSource),
        sortOrder: speakerOrder.length - 1,
      });
    }
  });

  for (let i = 0; i < segments.length; i += 1) {
    if (endsKnown.has(i)) continue;
    const nextStart = i + 1 < segments.length ? segments[i + 1].startMs : segments[i].startMs;
    segments[i].endMs = Math.max(segments[i].startMs, nextStart);
  }

  return { segments, speakers: speakerOrder.map((label) => speakerByLabel.get(label)!) };
}

/**
 * Serializes local segments + speakers into the desktop transcript JSON shape
 * for push. Existing desktop lines retain their original metadata. A line the
 * cloud copy gives no time is timed from the recording's start: the one the
 * cloud copy's own timestamps imply, else `recordingStartMs`. Only the
 * microphone's lines say `source: 'mic'`; a line with no speaker carries
 * neither a source nor a speaker, which desktop reads as plain transcript.
 */
export function serializeSegmentsForSync(
  segments: Segment[],
  speakers: Speaker[],
  originalRaw?: string | null,
  recordingStartMs?: number | null,
): string {
  const original = originalRaw ? parseRemoteTranscript(originalRaw) : null;
  const originalItems: Record<string, unknown>[] =
    original && originalRaw ? JSON.parse(originalRaw) : [];
  // Offsets that are all zero are a transcript that never had times (an untimed one pulled before
  // lines were marked untimed), so no time is made up for it.
  const hasOffsets = segments.some((segment) => segment.startMs > 0 || segment.endMs > 0);
  const recordingStart = hasOffsets
    ? (recordingStartOf(originalItems) ?? recordingStartMs ?? null)
    : null;
  const originalSpeakers = new Map(
    original?.speakers.map((speaker) => [speaker.speakerLabel, speaker]),
  );
  const speakerByLabel = new Map<string, Speaker>();
  for (const speaker of speakers) {
    if (speaker.speakerLabel) speakerByLabel.set(speaker.speakerLabel, speaker);
  }

  const ordered = [...segments].sort((a, b) =>
    a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.startMs - b.startMs,
  );

  const withTiming = (
    item: Record<string, unknown>,
    segment: Segment,
    index: number,
  ): Record<string, unknown> => {
    if (recordingStart === null || segment.untimed || typeof item.timestamp === 'number')
      return item;
    item.timestamp = recordingStart + segment.startMs;
    if (segment.endMs > segment.startMs) item.endTimestamp = recordingStart + segment.endMs;
    // Without it desktop would take the first line's time as the recording's start.
    if (index === 0 && segment.startMs > 0) item.recordingStartTimestamp = recordingStart;
    return item;
  };

  const items = ordered.map((segment, index) => {
    const isMic = segment.speakerLabel === MIC_SPEAKER_LABEL;
    const speaker = segment.speakerLabel ? speakerByLabel.get(segment.speakerLabel) : undefined;
    const originalSegment = original?.segments[segment.sortOrder];
    const originalItem =
      originalSegment?.text === segment.text ? originalItems[segment.sortOrder] : undefined;
    if (originalItem) {
      // Preserve each desktop line, including fields mobile cannot interpret.
      // A speaker edit applies its complete state to every affected line.
      const item = { ...originalItem };
      const labelChanged = segment.speakerLabel !== originalSegment?.speakerLabel;
      if (labelChanged) {
        if (isMic) item.source = 'mic';
        else if (segment.speakerLabel) item.source = 'system';
        else delete item.source;
        if (isMic || !segment.speakerLabel) delete item.speaker;
        else item.speaker = segment.speakerLabel;
        if (!segment.speakerLabel) {
          for (const [, wireKey] of SPEAKER_WIRE_FIELDS) delete item[wireKey];
        }
      }
      const previousSpeaker = segment.speakerLabel
        ? originalSpeakers.get(segment.speakerLabel)
        : undefined;
      if (speaker) {
        const speakerChanged = SPEAKER_WIRE_FIELDS.some(
          ([localKey]) => speaker[localKey] !== previousSpeaker?.[localKey],
        );
        if (labelChanged || speakerChanged) {
          delete item.suggestedName;
          delete item.suggestedProfileId;
          for (const [localKey, wireKey] of SPEAKER_WIRE_FIELDS) {
            const value = speaker[localKey];
            if (value == null) delete item[wireKey];
            else item[wireKey] = localKey === 'speakerLocked' ? Boolean(value) : value;
          }
        }
      }
      return withTiming(item, segment, index);
    }
    const item: Record<string, unknown> = { text: segment.text };

    if (isMic) item.source = 'mic';
    else if (segment.speakerLabel) {
      item.source = 'system';
      item.speaker = segment.speakerLabel;
      if (speaker?.displayName) item.speakerName = speaker.displayName;
      if (speaker?.speakerStatus) item.speakerStatus = speaker.speakerStatus;
      if (speaker?.speakerLocked) item.speakerLocked = true;
      if (speaker?.speakerLockSource) item.speakerLockSource = speaker.speakerLockSource;
    }

    return withTiming(item, segment, index);
  });

  return JSON.stringify(items);
}
