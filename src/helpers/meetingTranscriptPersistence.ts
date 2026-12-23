import type { TranscriptSegment } from "../stores/meetingRecordingStore";
import { parseTranscriptSegments } from "../utils/parseTranscriptSegments";

export interface TranscriptLine {
  readonly text: string;
  readonly source?: string;
  readonly timestamp?: number;
}

// Shorter text could be found inside another line by chance.
const MIN_SPLIT_LINE_LENGTH = 40;
// Epoch timestamps are >= 1e11 ms; diarized relative timestamps are small seconds values.
const EPOCH_MS_THRESHOLD = 1e11;

export const transcriptRowsOf = (transcript: string): TranscriptLine[] =>
  transcript.startsWith("[") ? parseTranscriptSegments(transcript) : [{ text: transcript }];

const withoutSpaces = (text: string) => text.replace(/\s+/g, "");

const hasDifferentTimeUnits = (a: number | undefined, b: number | undefined): boolean =>
  a == null || b == null || a >= EPOCH_MS_THRESHOLD !== b >= EPOCH_MS_THRESHOLD;

/**
 * Whether the stored transcript holds every line of the recorded one, whatever its speakers are
 * now called. Handles split long lines and live epoch-ms vs diarized relative-seconds timestamps
 * without letting short words match inside unrelated sentences.
 */
export function holdsTranscript(stored: string | null | undefined, recorded: string): boolean {
  if (!stored) return false;
  const rows = transcriptRowsOf(stored);
  const usedExactIndices = new Set<number>();

  return transcriptRowsOf(recorded).every((line) => {
    const exactTimestampIdx = rows.findIndex(
      (row, idx) =>
        !usedExactIndices.has(idx) && row.text === line.text && row.timestamp === line.timestamp
    );
    if (exactTimestampIdx >= 0) {
      usedExactIndices.add(exactTimestampIdx);
      return true;
    }

    const lineText = withoutSpaces(line.text);
    if (!lineText) return true;

    const unitMismatchIdx = rows.findIndex(
      (row, idx) =>
        !usedExactIndices.has(idx) &&
        hasDifferentTimeUnits(row.timestamp, line.timestamp) &&
        withoutSpaces(row.text) === lineText
    );
    if (unitMismatchIdx >= 0) {
      usedExactIndices.add(unitMismatchIdx);
      return true;
    }

    return (
      lineText.length >= MIN_SPLIT_LINE_LENGTH &&
      rows
        .filter((row) => row.source === line.source)
        .map((row) => withoutSpaces(row.text))
        .join("")
        .includes(lineText)
    );
  });
}

/**
 * Whether speaker-labelled diarization output holds every line of a recorded transcript.
 * Short utterances require exact normalized segment matches (preserving multiplicity) so words
 * like "no" or "ok" cannot falsely match inside longer words.
 */
export function labelledTranscriptHolds(
  saved: readonly { text: string }[],
  recorded: string
): boolean {
  const savedNormalized = saved.map((row) => withoutSpaces(row.text));
  const combined = savedNormalized.join("");
  const usedExactIndices = new Set<number>();

  return transcriptRowsOf(recorded).every((line) => {
    const lineText = withoutSpaces(line.text);
    if (!lineText) return true;
    const exactIdx = savedNormalized.findIndex(
      (text, idx) => !usedExactIndices.has(idx) && text === lineText
    );
    if (exactIdx >= 0) {
      usedExactIndices.add(exactIdx);
      return true;
    }
    return lineText.length >= MIN_SPLIT_LINE_LENGTH && combined.includes(lineText);
  });
}

// The final transcript is persisted from the store's stop path, not from a
// notes-view effect: a recording can stop without the user driving it
// (auto-end, owner loss) while another view is open, and any persistence keyed
// to a mounted editor would silently drop the tail since the last periodic
// save. Delayed diarization results are handled by the store's #1495 listener.
//
// The captured segments are final the moment the stop begins, and the note
// editor swaps to the stored transcript as soon as isRecording flips — so they
// are written before the main-side stop (which can take seconds) is awaited.
// Lines main sends during that stop are written once it answers.
// A recording with no new segments also saves main's final transcript.
export async function persistFinalTranscriptAroundStop<T>({
  segments,
  settledSegments,
  seedLength,
  serializeSegments,
  persist,
  stop,
  fallbackTranscript,
}: {
  segments: TranscriptSegment[];
  // The same array as `segments` when the stop changed nothing.
  settledSegments: () => TranscriptSegment[];
  seedLength: number | (() => number);
  serializeSegments: (segments: TranscriptSegment[]) => string;
  persist: (transcript: string) => Promise<void>;
  stop: () => Promise<T>;
  fallbackTranscript: () => string;
}): Promise<T> {
  const segmentWrite = segments.length > 0 ? persist(serializeSegments(segments)) : null;

  const result = await stop();

  if (segmentWrite) {
    await segmentWrite;
  }
  const settled = settledSegments();
  const resolvedSeedLength = typeof seedLength === "function" ? seedLength() : seedLength;
  if (settled.length === resolvedSeedLength) {
    const fallback = fallbackTranscript();
    if (fallback) {
      await persist(fallback);
      return result;
    }
  }
  if (settled !== segments) {
    if (settled.length > 0) {
      await persist(serializeSegments(settled));
    } else if (segments.length > 0) {
      await persist("");
    }
  }
  return result;
}
