import type { Segment, Speaker } from '@/data/types';
import {
  formatTranscriptForExport,
  formatTranscriptTimestamp,
  getSpeakerDisplayColor,
  getSpeakerDisplayName,
  groupTranscriptSegments,
  groupTranscriptSegmentsForDisplay,
  UNLABELED_BLOCK_MAX_MS,
} from '../transcriptDisplay';

const speaker = (overrides: Partial<Speaker>): Speaker =>
  ({
    id: 1,
    noteId: 7,
    speakerLabel: 'SPEAKER_00',
    displayName: null,
    profileId: null,
    color: null,
    sortOrder: 0,
    speakerStatus: 'provisional',
    speakerLocked: 0,
    speakerLockSource: null,
    clientId: null,
    remoteId: null,
    deletedAt: null,
    pendingSync: 0,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  }) as Speaker;

const segment = (overrides: Partial<Segment>): Segment =>
  ({
    id: 1,
    noteId: 7,
    startMs: 0,
    endMs: 1000,
    text: '',
    speakerLabel: null,
    sortOrder: 0,
    clientId: null,
    remoteId: null,
    deletedAt: null,
    pendingSync: 0,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  }) as Segment;

describe('transcriptDisplay', () => {
  it('formats stable timestamps', () => {
    expect(formatTranscriptTimestamp(3_450)).toBe('0:03');
    expect(formatTranscriptTimestamp(3_724_000)).toBe('1:02:04');
  });

  it('falls back from displayName to Speaker N', () => {
    expect(getSpeakerDisplayName(speaker({ displayName: ' Alice ', sortOrder: 4 }), 0)).toBe(
      'Alice',
    );
    expect(getSpeakerDisplayName(speaker({ displayName: null, sortOrder: 1 }), 0)).toBe(
      'Speaker 2',
    );
  });

  it('marks suggested speaker names as tentative', () => {
    expect(
      getSpeakerDisplayName(
        speaker({ displayName: 'Alice', speakerStatus: 'suggested', sortOrder: 0 }),
        0,
      ),
    ).toBe('Alice?');
  });

  it('sorts and groups adjacent segments by speaker', () => {
    const blocks = groupTranscriptSegments(
      [
        segment({
          id: 3,
          speakerLabel: 'SPEAKER_01',
          startMs: 2_000,
          endMs: 3_000,
          text: 'Reply',
          sortOrder: 2,
        }),
        segment({
          id: 1,
          speakerLabel: 'SPEAKER_00',
          startMs: 0,
          endMs: 900,
          text: 'Hello',
          sortOrder: 0,
        }),
        segment({
          id: 2,
          speakerLabel: 'SPEAKER_00',
          startMs: 950,
          endMs: 1_500,
          text: '  world ',
          sortOrder: 1,
        }),
      ],
      [
        speaker({ id: 10, speakerLabel: 'SPEAKER_00', displayName: 'Alice', sortOrder: 0 }),
        speaker({ id: 11, speakerLabel: 'SPEAKER_01', displayName: 'Bob', sortOrder: 1 }),
      ],
    );

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual(
      expect.objectContaining({
        speakerId: 10,
        speakerName: 'Alice',
        timestamp: '0:00',
        text: 'Hello world',
        segmentIds: [1, 2],
      }),
    );
    expect(blocks[1]).toEqual(
      expect.objectContaining({ speakerName: 'Bob', timestamp: '0:02', text: 'Reply' }),
    );
  });

  it('uses stored speaker color and deterministic fallback colors', () => {
    const stored = speaker({ color: '#123456', sortOrder: 2 });
    const fallback = speaker({ color: null, sortOrder: 2 });

    expect(getSpeakerDisplayColor(stored, 0)).toBe('#123456');
    expect(getSpeakerDisplayColor(fallback, 0)).toBe(getSpeakerDisplayColor(fallback, 99));
    expect(getSpeakerDisplayColor(fallback, 0)).not.toBe('#8E8E93');
  });

  it('exports title, speaker names, timestamps, and text in order', () => {
    const text = formatTranscriptForExport({
      title: 'Weekly Review',
      segments: [
        segment({
          id: 2,
          speakerLabel: 'SPEAKER_01',
          startMs: 62_000,
          endMs: 64_000,
          text: 'Looks good.',
          sortOrder: 1,
        }),
        segment({
          id: 1,
          speakerLabel: 'SPEAKER_00',
          startMs: 3_000,
          endMs: 4_000,
          text: 'Ship it.',
          sortOrder: 0,
        }),
      ],
      speakers: [
        speaker({ id: 10, speakerLabel: 'SPEAKER_00', displayName: 'Alice', sortOrder: 0 }),
        speaker({ id: 11, speakerLabel: 'SPEAKER_01', displayName: null, sortOrder: 1 }),
      ],
    });

    expect(text).toBe('Weekly Review\n\n[0:03] Alice: Ship it.\n\n[1:02] Speaker 2: Looks good.');
  });

  it('suppresses only unlabeled speaker names for meeting-note generation', () => {
    const segments = [
      segment({
        id: 1,
        startMs: 0,
        endMs: 1000,
        text: 'Ship the onboarding fix.',
        speakerLabel: null,
        sortOrder: 0,
      }),
      segment({
        id: 2,
        startMs: 2000,
        endMs: 3000,
        text: 'I will review it.',
        speakerLabel: 'SPEAKER_00',
        sortOrder: 1,
      }),
      segment({
        id: 3,
        startMs: 4000,
        endMs: 5000,
        text: 'I will publish it.',
        speakerLabel: 'SPEAKER_01',
        sortOrder: 2,
      }),
    ];
    const speakers = [
      speaker({ id: 10, speakerLabel: 'SPEAKER_00', displayName: 'Alice', sortOrder: 0 }),
      speaker({ id: 11, speakerLabel: 'SPEAKER_01', displayName: null, sortOrder: 1 }),
    ];

    expect(formatTranscriptForExport({ segments, speakers })).toContain(
      '[0:00] Unknown speaker: Ship the onboarding fix.',
    );
    expect(
      formatTranscriptForExport({
        segments,
        speakers,
        suppressUnlabeledSpeakerNames: true,
      }),
    ).toBe(
      '[0:00] Ship the onboarding fix.\n\n' +
        '[0:02] Alice: I will review it.\n\n' +
        '[0:04] Speaker 2: I will publish it.',
    );
  });
});

describe('groupTranscriptSegments unlabeled blocks', () => {
  it('starts a new unlabeled block after a 2 s pause', () => {
    const blocks = groupTranscriptSegments(
      [
        segment({ id: 1, startMs: 0, endMs: 3_000, text: 'one' }),
        segment({ id: 2, startMs: 3_500, endMs: 6_000, text: 'two' }),
        segment({ id: 3, startMs: 8_000, endMs: 9_000, text: 'three' }),
      ],
      [],
    );
    expect(blocks.map((block) => block.timestamp)).toEqual(['0:00', '0:08']);
    expect(blocks[0].text).toBe('one two');
  });

  it('starts a new unlabeled block once one has run for a minute', () => {
    const segments = Array.from({ length: 13 }, (_, index) =>
      segment({
        id: index + 1,
        startMs: index * 10_000,
        endMs: (index + 1) * 10_000,
        text: `s${index}`,
      }),
    );
    const blocks = groupTranscriptSegments(segments, []);
    expect(blocks.map((block) => block.timestamp)).toEqual(['0:00', '1:00', '2:00']);
    expect(UNLABELED_BLOCK_MAX_MS).toBe(60_000);
  });

  it('merges consecutive segments of a labeled speaker across pauses under a minute', () => {
    const segments = Array.from({ length: 4 }, (_, index) =>
      segment({
        id: index + 1,
        startMs: index * 20_000,
        endMs: index * 20_000 + 1_000,
        text: `s${index}`,
        speakerLabel: 'SPEAKER_00',
      }),
    );
    const blocks = groupTranscriptSegments(segments, [speaker({})]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toBe('s0 s1 s2 s3');
  });

  it('starts a new block for the same speaker once one has run for 90 s', () => {
    const segments = Array.from({ length: 13 }, (_, index) =>
      segment({
        id: index + 1,
        startMs: index * 20_000,
        endMs: (index + 1) * 20_000,
        text: `s${index}`,
        speakerLabel: 'SPEAKER_00',
      }),
    );
    const blocks = groupTranscriptSegmentsForDisplay(segments, [speaker({})]);
    expect(blocks.map((block) => block.timestamp)).toEqual(['0:00', '1:40', '3:20']);
    expect(new Set(blocks.map((block) => block.speakerName)).size).toBe(1);
  });

  // Builds before the display breaks wrote one block per run of a speaker. The summary's input
  // hash is taken from this text, so it must not change for notes summarized by those builds.
  it('keeps a long stretch by one speaker as one block in exported and hashed text', () => {
    const monologue = Array.from({ length: 13 }, (_, index) =>
      segment({
        id: index + 1,
        startMs: index * 20_000,
        endMs: (index + 1) * 20_000,
        text: `s${index}`,
        speakerLabel: 'SPEAKER_00',
      }),
    );
    const afterPause = segment({
      id: 14,
      startMs: 600_000,
      endMs: 601_000,
      text: 'later',
      speakerLabel: 'SPEAKER_00',
    });
    const segments = [...monologue, afterPause];
    const text = `${monologue.map((row) => row.text).join(' ')} later`;

    const blocks = groupTranscriptSegments(segments, [speaker({})]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ startMs: 0, endMs: 601_000, timestamp: '0:00', text });
    expect(formatTranscriptForExport({ title: 'Standup', segments, speakers: [speaker({})] })).toBe(
      `Standup\n\n[0:00] Speaker 1: ${text}`,
    );
    expect(
      formatTranscriptForExport({
        blocks: groupTranscriptSegmentsForDisplay(segments, [speaker({})]),
      }),
    ).not.toBe(formatTranscriptForExport({ segments, speakers: [speaker({})] }));
  });

  it('starts a new block for the same speaker after a 60 s gap', () => {
    const at = (id: number, startMs: number): Segment =>
      segment({ id, startMs, endMs: startMs + 1000, text: `s${id}`, speakerLabel: 'SPEAKER_00' });

    expect(
      groupTranscriptSegmentsForDisplay([at(1, 0), at(2, 60_999)], [speaker({})]),
    ).toHaveLength(1);
    expect(
      groupTranscriptSegmentsForDisplay([at(1, 0), at(2, 61_000)], [speaker({})]),
    ).toHaveLength(2);
  });

  it('keeps unlabeled segments with identical fallback timings in one block', () => {
    const blocks = groupTranscriptSegments(
      [
        segment({ id: 1, startMs: 0, endMs: 0, text: 'one' }),
        segment({ id: 2, startMs: 0, endMs: 0, text: 'two' }),
        segment({ id: 3, startMs: 0, endMs: 0, text: 'three' }),
      ],
      [],
    );
    expect(blocks).toHaveLength(1);
  });

  it('keeps an overlapping unlabeled segment in the same block', () => {
    const blocks = groupTranscriptSegments(
      [
        segment({ id: 1, startMs: 0, endMs: 5_000, text: 'one' }),
        segment({ id: 2, startMs: 4_000, endMs: 6_000, text: 'two' }),
      ],
      [],
    );
    expect(blocks).toHaveLength(1);
  });

  it('starts a new unlabeled block when the timeline jumps backwards', () => {
    const blocks = groupTranscriptSegments(
      [
        segment({ id: 1, sortOrder: 0, startMs: 1_800_000, endMs: 1_801_000, text: 'before' }),
        segment({ id: 2, sortOrder: 1, startMs: 500, endMs: 1_500, text: 'after' }),
      ],
      [],
    );
    expect(blocks.map((block) => block.text)).toEqual(['before', 'after']);
    expect(blocks.map((block) => block.timestamp)).toEqual(['30:00', '0:00']);
  });

  it('splits unlabeled lines on a pause inside a note that has speakers', () => {
    const blocks = groupTranscriptSegments(
      [
        segment({
          id: 1,
          sortOrder: 0,
          startMs: 0,
          endMs: 1_000,
          text: 'a1',
          speakerLabel: 'SPEAKER_00',
        }),
        segment({
          id: 2,
          sortOrder: 1,
          startMs: 20_000,
          endMs: 21_000,
          text: 'a2',
          speakerLabel: 'SPEAKER_00',
        }),
        segment({ id: 3, sortOrder: 2, startMs: 22_000, endMs: 23_000, text: 'u1' }),
        segment({ id: 4, sortOrder: 3, startMs: 23_500, endMs: 24_000, text: 'u2' }),
        segment({ id: 5, sortOrder: 4, startMs: 27_000, endMs: 28_000, text: 'u3' }),
      ],
      [speaker({ displayName: 'Alice' })],
    );
    expect(blocks.map((block) => [block.speakerName, block.text])).toEqual([
      ['Alice', 'a1 a2'],
      ['Unknown speaker', 'u1 u2'],
      ['Unknown speaker', 'u3'],
    ]);
  });
});

describe('untimed lines', () => {
  const segments = [
    segment({ id: 1, sortOrder: 0, text: 'No time here.', untimed: 1 }),
    segment({
      id: 2,
      sortOrder: 1,
      text: 'Timed.',
      startMs: 65_000,
      endMs: 66_000,
      speakerLabel: 'SPEAKER_00',
    }),
  ];
  const speakers = [speaker({ displayName: 'Ana' })];

  it('gives a block that starts with an untimed line no time instead of 0:00', () => {
    const blocks = groupTranscriptSegments(segments, speakers);
    expect(blocks.map((block) => block.timestamp)).toEqual([null, '1:05']);
  });

  it('exports an untimed line without a time prefix', () => {
    const exported = formatTranscriptForExport({
      segments,
      speakers,
      suppressUnlabeledSpeakerNames: true,
    });
    expect(exported).toBe('No time here.\n\n[1:05] Ana: Timed.');
  });
});

describe('untimed lines as shown', () => {
  const line = 'x'.repeat(99);
  const untimed = (count: number, speakerLabel: string | null): Segment[] =>
    Array.from({ length: count }, (_, index) =>
      segment({
        id: index + 1,
        sortOrder: index,
        startMs: 0,
        endMs: 0,
        untimed: 1,
        text: line,
        speakerLabel,
      }),
    );
  const speakers = [speaker({ displayName: 'Ana' })];

  it.each([
    ['one speaker', 'SPEAKER_00'],
    ['no speaker', null],
  ])('breaks a long run from %s into paragraph-sized blocks', (_label, speakerLabel) => {
    const blocks = groupTranscriptSegmentsForDisplay(untimed(20, speakerLabel), speakers);

    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.map((block) => block.segmentIds.length)).toEqual([6, 6, 6, 2]);
    expect(blocks.every((block) => block.timestamp === null)).toBe(true);
    expect(blocks.flatMap((block) => block.segmentIds)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
  });

  it('keeps a few short untimed lines of one speaker together', () => {
    const segments = untimed(3, 'SPEAKER_00').map((row) => ({ ...row, text: 'Short line.' }));
    expect(groupTranscriptSegmentsForDisplay(segments, speakers)).toHaveLength(1);
  });

  it('starts a new block where timed lines follow untimed ones, so the time shows', () => {
    const segments = [
      ...untimed(1, 'SPEAKER_00'),
      segment({
        id: 50,
        sortOrder: 5,
        startMs: 0,
        endMs: 900,
        text: 'Timed.',
        speakerLabel: 'SPEAKER_00',
      }),
    ];

    const blocks = groupTranscriptSegmentsForDisplay(segments, speakers);

    expect(blocks.map((block) => block.timestamp)).toEqual([null, '0:00']);
  });

  it('leaves the export and hash grouping as one block per speaker run', () => {
    expect(groupTranscriptSegments(untimed(20, 'SPEAKER_00'), speakers)).toHaveLength(1);
    expect(groupTranscriptSegments(untimed(20, null), speakers)).toHaveLength(1);
  });
});
