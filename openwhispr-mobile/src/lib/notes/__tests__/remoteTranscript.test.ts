import type { Segment, Speaker } from '@/data/types';
import {
  MIC_SPEAKER_LABEL,
  parseRemoteTranscript,
  serializeSegmentsForSync,
} from '../remoteTranscript';

// A realistic desktop-serialized transcript (shape from
// openwhispr/src/utils/transcriptSpeakerState.ts serializeTranscriptSegments).
const desktopRaw = JSON.stringify([
  {
    text: 'Hello everyone.',
    source: 'mic',
    timestamp: 1_000_000,
  },
  {
    text: 'Hi, glad to be here.',
    source: 'system',
    timestamp: 1_000_500,
    speaker: 'speaker_0',
    speakerName: 'Alice',
    speakerStatus: 'confirmed',
    speakerLocked: true,
    speakerLockSource: 'user',
  },
  {
    text: 'Same, thanks for setting this up.',
    source: 'system',
    timestamp: 1_002_000,
    speaker: 'speaker_1',
    speakerName: 'Speaker 2',
    speakerIsPlaceholder: true,
    speakerStatus: 'provisional',
  },
  {
    text: "Let's get started.",
    source: 'mic',
    timestamp: 1_003_000,
  },
]);

describe('parseRemoteTranscript', () => {
  it('returns null for malformed / non-array / empty input', () => {
    expect(parseRemoteTranscript('')).toBeNull();
    expect(parseRemoteTranscript('not json')).toBeNull();
    expect(parseRemoteTranscript('{"foo":1}')).toBeNull();
    expect(parseRemoteTranscript('[unclosed')).toBeNull();
  });

  it('returns null (never throws) for arrays with non-object members', () => {
    expect(parseRemoteTranscript('[null]')).toBeNull();
    expect(parseRemoteTranscript('[1]')).toBeNull();
    expect(parseRemoteTranscript('["oops"]')).toBeNull();
    expect(parseRemoteTranscript(JSON.stringify([{ text: 'ok', source: 'mic' }, null]))).toBeNull();
  });

  it('parses an empty array to empty segments/speakers', () => {
    expect(parseRemoteTranscript('[]')).toEqual({ segments: [], speakers: [] });
  });

  it('decomposes segments and dedupes speakers in first-seen order', () => {
    const result = parseRemoteTranscript(desktopRaw);
    expect(result).not.toBeNull();
    const { segments, speakers } = result!;

    expect(segments).toHaveLength(4);
    // Two named speakers + the synthetic mic author = 3.
    expect(speakers).toHaveLength(3);

    // mic author is synthesized first (first segment is mic with no speaker).
    expect(speakers[0]).toMatchObject({
      speakerLabel: MIC_SPEAKER_LABEL,
      displayName: 'You',
      sortOrder: 0,
    });
    expect(speakers[1]).toMatchObject({
      speakerLabel: 'speaker_0',
      displayName: 'Alice',
      speakerStatus: 'confirmed',
      speakerLocked: 1,
      speakerLockSource: 'user',
      sortOrder: 1,
    });
    expect(speakers[2]).toMatchObject({
      speakerLabel: 'speaker_1',
      displayName: 'Speaker 2',
      speakerStatus: 'provisional',
      speakerLocked: 0,
      sortOrder: 2,
    });
  });

  it('maps segment fields and derives offsets relative to the earliest timestamp', () => {
    const { segments } = parseRemoteTranscript(desktopRaw)!;
    expect(segments[0]).toMatchObject({
      text: 'Hello everyone.',
      speakerLabel: MIC_SPEAKER_LABEL,
      startMs: 0,
      sortOrder: 0,
    });
    // second segment is 500ms after the first
    expect(segments[1]).toMatchObject({ speakerLabel: 'speaker_0', startMs: 500 });
    expect(segments[2]).toMatchObject({ speakerLabel: 'speaker_1', startMs: 2000 });
    expect(segments[3]).toMatchObject({ speakerLabel: MIC_SPEAKER_LABEL, startMs: 3000 });
    // endMs of each is the next segment's start (clamped), last collapses to its own start.
    expect(segments[0].endMs).toBe(500);
    expect(segments[2].endMs).toBe(3000);
    expect(segments[3].endMs).toBe(3000);
  });

  it('falls back to monotonic offsets when timestamps are missing', () => {
    const raw = JSON.stringify([
      { text: 'a', source: 'mic', speaker: 'speaker_0' },
      { text: 'b', source: 'mic', speaker: 'speaker_0' },
    ]);
    const { segments } = parseRemoteTranscript(raw)!;
    expect(segments.map((s) => s.startMs)).toEqual([0, 0]);
    expect(segments.every((s) => Number.isInteger(s.startMs) && s.startMs >= 0)).toBe(true);
  });

  it('marks a line with no timestamp untimed and keeps it in its place', () => {
    const raw = JSON.stringify([
      { text: 'a', timestamp: 5_000 },
      { text: 'no time' },
      { text: 'c', timestamp: 9_000 },
    ]);
    const { segments } = parseRemoteTranscript(raw)!;
    expect(segments.map((s) => [s.text, s.untimed, s.startMs, s.sortOrder])).toEqual([
      ['a', 0, 0, 0],
      ['no time', 1, 0, 1],
      ['c', 0, 4000, 2],
    ]);
  });

  it('reads a stated end instead of stretching the line to the next one', () => {
    const raw = JSON.stringify([
      { text: 'a', timestamp: 10_000, endTimestamp: 11_200 },
      { text: 'b', timestamp: 15_000 },
      { text: 'c', timestamp: 20_000, endTimestamp: 26_500 },
    ]);
    const { segments } = parseRemoteTranscript(raw)!;
    expect(segments.map((s) => [s.startMs, s.endMs])).toEqual([
      [0, 1200],
      [5000, 10_000],
      [10_000, 16_500],
    ]);
  });

  it('ignores an end that comes before its line starts', () => {
    const raw = JSON.stringify([
      { text: 'a', timestamp: 10_000, endTimestamp: 9_000 },
      { text: 'b', timestamp: 12_000 },
    ]);
    expect(parseRemoteTranscript(raw)!.segments[0]).toMatchObject({ startMs: 0, endMs: 2000 });
  });

  it('counts offsets from the stated recording start, not the first line', () => {
    const raw = JSON.stringify([
      { text: 'a', timestamp: 104_000, recordingStartTimestamp: 100_000 },
      { text: 'b', timestamp: 109_000 },
    ]);
    expect(parseRemoteTranscript(raw)!.segments.map((s) => s.startMs)).toEqual([4000, 9000]);
  });

  it('reads a line with neither source nor speaker as nobody, not the microphone', () => {
    const raw = JSON.stringify([
      { text: 'plain', timestamp: 1000 },
      { text: 'mine', source: 'mic', timestamp: 2000 },
    ]);
    const { segments, speakers } = parseRemoteTranscript(raw)!;
    expect(segments.map((s) => s.speakerLabel)).toEqual([null, MIC_SPEAKER_LABEL]);
    expect(speakers.map((s) => s.speakerLabel)).toEqual([MIC_SPEAKER_LABEL]);
  });
});

describe('serializeSegmentsForSync', () => {
  const seg = (over: Partial<Segment>): Segment =>
    ({
      id: 1,
      noteId: 1,
      startMs: 0,
      endMs: 0,
      text: '',
      speakerLabel: null,
      sortOrder: 0,
      clientId: null,
      remoteId: null,
      deletedAt: null,
      pendingSync: 0,
      createdAt: null,
      updatedAt: null,
      ...over,
    }) as Segment;

  const speaker = (over: Partial<Speaker>): Speaker =>
    ({
      id: 1,
      noteId: 1,
      speakerLabel: 'speaker_0',
      displayName: null,
      profileId: null,
      color: null,
      sortOrder: 0,
      speakerStatus: null,
      speakerLocked: 0,
      speakerLockSource: null,
      clientId: null,
      remoteId: null,
      deletedAt: null,
      pendingSync: 0,
      createdAt: null,
      updatedAt: null,
      ...over,
    }) as Speaker;

  it('emits desktop-shape objects with mic/system sources, ordered by sortOrder', () => {
    const segments = [
      seg({ id: 2, sortOrder: 1, text: 'second', speakerLabel: 'speaker_0' }),
      seg({ id: 1, sortOrder: 0, text: 'first', speakerLabel: MIC_SPEAKER_LABEL }),
    ];
    const speakers = [speaker({ speakerLabel: 'speaker_0', displayName: 'Alice' })];

    const parsed = JSON.parse(serializeSegmentsForSync(segments, speakers));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ text: 'first', source: 'mic' });
    expect(parsed[1]).toEqual({
      text: 'second',
      source: 'system',
      speaker: 'speaker_0',
      speakerName: 'Alice',
    });
    expect(parsed.every((p: Record<string, unknown>) => !('timestamp' in p))).toBe(true);
  });

  const RECORDING_START = Date.parse('2026-09-01T12:00:00.000Z');

  it('writes a line with no speaker with neither a source nor a speaker', () => {
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'unlabelled', startMs: 0, endMs: 900 }),
      seg({
        id: 2,
        sortOrder: 1,
        text: 'mine',
        startMs: 1000,
        endMs: 1900,
        speakerLabel: MIC_SPEAKER_LABEL,
      }),
      seg({
        id: 3,
        sortOrder: 2,
        text: 'theirs',
        startMs: 2000,
        endMs: 2900,
        speakerLabel: 'speaker_0',
      }),
    ];
    const parsed = JSON.parse(serializeSegmentsForSync(segments, [speaker({})]));

    expect(parsed[0]).toEqual({ text: 'unlabelled' });
    expect(parsed[1]).toEqual({ text: 'mine', source: 'mic' });
    expect(parsed[2]).toEqual({ text: 'theirs', source: 'system', speaker: 'speaker_0' });
  });

  it('an unlabelled transcript stays unlabelled through serialize and parse', () => {
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'one', startMs: 0, endMs: 900 }),
      seg({ id: 2, sortOrder: 1, text: 'two', startMs: 1000, endMs: 1900 }),
    ];
    const reparsed = parseRemoteTranscript(
      serializeSegmentsForSync(segments, [], null, RECORDING_START),
    )!;

    expect(reparsed.speakers).toEqual([]);
    expect(reparsed.segments.map((s) => s.speakerLabel)).toEqual([null, null]);
  });

  it('writes each line its start and end as times of day', () => {
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'one', startMs: 0, endMs: 900 }),
      seg({ id: 2, sortOrder: 1, text: 'two', startMs: 4000, endMs: 6500 }),
    ];
    const parsed = JSON.parse(serializeSegmentsForSync(segments, [], null, RECORDING_START));

    expect(parsed).toEqual([
      { text: 'one', timestamp: RECORDING_START, endTimestamp: RECORDING_START + 900 },
      { text: 'two', timestamp: RECORDING_START + 4000, endTimestamp: RECORDING_START + 6500 },
    ]);
  });

  it('offsets and ends survive serialize and parse, even when speech starts late', () => {
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'one', startMs: 7000, endMs: 8200 }),
      seg({ id: 2, sortOrder: 1, text: 'two', startMs: 9000, endMs: 9000 }),
      seg({ id: 3, sortOrder: 2, text: 'three', startMs: 12_000, endMs: 15_000 }),
    ];
    const raw = serializeSegmentsForSync(segments, [], null, RECORDING_START);
    const reparsed = parseRemoteTranscript(raw)!;

    expect(JSON.parse(raw)[0].recordingStartTimestamp).toBe(RECORDING_START);
    expect(reparsed.segments.map((s) => [s.startMs, s.endMs, s.untimed])).toEqual([
      [7000, 8200, 0],
      // No end of its own, so it runs to the next line.
      [9000, 12_000, 0],
      [12_000, 15_000, 0],
    ]);
  });

  it('writes no time when the recording start is unknown', () => {
    const segments = [seg({ id: 1, text: 'one', startMs: 4000, endMs: 5000 })];
    expect(JSON.parse(serializeSegmentsForSync(segments, []))).toEqual([{ text: 'one' }]);
  });

  it('writes no time for an untimed line, and it comes back untimed', () => {
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'timed', startMs: 1000, endMs: 2000 }),
      seg({ id: 2, sortOrder: 1, text: 'untimed', startMs: 1000, endMs: 1000, untimed: 1 }),
    ];
    const raw = serializeSegmentsForSync(segments, [], null, RECORDING_START);

    expect(JSON.parse(raw)[1]).toEqual({ text: 'untimed' });
    expect(parseRemoteTranscript(raw)!.segments.map((s) => s.untimed)).toEqual([0, 1]);
  });

  it('makes up no times for a transcript whose lines never had any', () => {
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'one' }),
      seg({ id: 2, sortOrder: 1, text: 'two' }),
    ];
    const parsed = JSON.parse(serializeSegmentsForSync(segments, [], null, RECORDING_START));
    expect(parsed).toEqual([{ text: 'one' }, { text: 'two' }]);
  });

  it('times new lines from the start the cloud copy implies, not the fallback', () => {
    const cloudRaw = JSON.stringify([{ text: 'one', source: 'mic', timestamp: 50_000 }]);
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'one', speakerLabel: MIC_SPEAKER_LABEL, endMs: 900 }),
      seg({ id: 2, sortOrder: 1, text: 'added here', startMs: 3000, endMs: 4000 }),
    ];
    const parsed = JSON.parse(serializeSegmentsForSync(segments, [], cloudRaw, RECORDING_START));

    expect(parsed[0]).toEqual({ text: 'one', source: 'mic', timestamp: 50_000 });
    expect(parsed[1]).toEqual({ text: 'added here', timestamp: 53_000, endTimestamp: 54_000 });
  });

  it('rewrites a cloud copy an older build uploaded: unlabelled lines lose the microphone and gain times', () => {
    const olderUpload = JSON.stringify([
      { text: 'one', source: 'mic' },
      { text: 'two', source: 'mic' },
      { text: 'really mine', source: 'mic' },
    ]);
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'one', startMs: 0, endMs: 900 }),
      seg({ id: 2, sortOrder: 1, text: 'two', startMs: 1000, endMs: 1900 }),
      seg({
        id: 3,
        sortOrder: 2,
        text: 'really mine',
        startMs: 2000,
        endMs: 2900,
        speakerLabel: MIC_SPEAKER_LABEL,
      }),
    ];
    const parsed = JSON.parse(serializeSegmentsForSync(segments, [], olderUpload, RECORDING_START));

    expect(parsed).toEqual([
      { text: 'one', timestamp: RECORDING_START, endTimestamp: RECORDING_START + 900 },
      { text: 'two', timestamp: RECORDING_START + 1000, endTimestamp: RECORDING_START + 1900 },
      {
        text: 'really mine',
        source: 'mic',
        timestamp: RECORDING_START + 2000,
        endTimestamp: RECORDING_START + 2900,
      },
    ]);
  });

  it("clearing a line's speaker drops every speaker field desktop wrote for it", () => {
    const cloudRaw = JSON.stringify([
      {
        text: 'hello',
        source: 'system',
        timestamp: 50_000,
        speaker: 'speaker_0',
        speakerName: 'Alice',
        speakerStatus: 'confirmed',
        speakerLocked: true,
        speakerLockSource: 'user',
      },
    ]);
    const segments = [seg({ id: 1, text: 'hello', endMs: 900 })];
    const parsed = JSON.parse(serializeSegmentsForSync(segments, [], cloudRaw));

    expect(parsed).toEqual([{ text: 'hello', timestamp: 50_000 }]);
  });

  it('round-trips speaker identity through parse(serialize(x))', () => {
    const segments = [
      seg({ id: 1, sortOrder: 0, text: 'hi', speakerLabel: 'speaker_0' }),
      seg({ id: 2, sortOrder: 1, text: 'there', speakerLabel: 'speaker_1' }),
    ];
    const speakers = [
      speaker({ speakerLabel: 'speaker_0', displayName: 'Alice', speakerStatus: 'confirmed' }),
      speaker({ speakerLabel: 'speaker_1', displayName: 'Bob', speakerStatus: 'suggested' }),
    ];

    const reparsed = parseRemoteTranscript(serializeSegmentsForSync(segments, speakers))!;
    expect(reparsed.segments.map((s) => ({ text: s.text, speakerLabel: s.speakerLabel }))).toEqual([
      { text: 'hi', speakerLabel: 'speaker_0' },
      { text: 'there', speakerLabel: 'speaker_1' },
    ]);
    expect(
      reparsed.speakers.map((s) => ({
        label: s.speakerLabel,
        name: s.displayName,
        status: s.speakerStatus,
      })),
    ).toEqual([
      { label: 'speaker_0', name: 'Alice', status: 'confirmed' },
      { label: 'speaker_1', name: 'Bob', status: 'suggested' },
    ]);
  });
});

describe('desktop metadata preservation', () => {
  function roundTrip(raw: string, rename = false): unknown {
    const parsed = parseRemoteTranscript(raw)!;
    const segments = parsed.segments.map((segment, id) => ({
      ...segment,
      id,
      noteId: 1,
    })) as Segment[];
    const speakers = parsed.speakers.map((speaker, id) => ({
      ...speaker,
      id,
      noteId: 1,
      ...(rename && speaker.speakerLabel === 'speaker_0' ? { displayName: 'Renamed' } : {}),
    })) as Speaker[];
    return JSON.parse(serializeSegmentsForSync(segments, speakers, raw));
  }

  it('preserves the complete desktop wire format without edits', () => {
    const entries = JSON.parse(desktopRaw);
    entries[1].suggestedName = 'Candidate';
    entries[1].futureMetadata = { confidence: 0.91 };
    entries.push({
      text: 'another line',
      source: 'mic',
      timestamp: 1004000,
      speaker: 'speaker_0',
      speakerName: 'Per-line name',
      speakerLocked: false,
    });
    expect(roundTrip(JSON.stringify(entries))).toEqual(entries);
  });

  it('changes a speaker name without discarding timestamps, source or unknown fields', () => {
    const entries = JSON.parse(desktopRaw);
    const expected = JSON.parse(desktopRaw);
    expected[1].speakerName = 'Renamed';
    expect(roundTrip(JSON.stringify(entries), true)).toEqual(expected);
  });
});
