import { assignSpeakersToSegments } from '../assignSpeakers';
import { UNKNOWN_SPEAKER_LABEL } from '../diarizationBridge';
import type { SpeakerTurn } from '../mergeSegments';
import { endsWithSentence } from '../sentenceBoundaries';
import { splitIntoSentenceSpans, splitMultiSpeakerTurn } from '../turnSplit';

const sentencesOf = (text: string): string[] => splitIntoSentenceSpans(text).map((s) => s.text);
const row = (text: string, startMs: number, endMs: number) => ({ text, startMs, endMs });
const turn = (speakerLabel: string, startMs: number, endMs: number): SpeakerTurn => ({
  speakerLabel,
  startMs,
  endMs,
});

// Four sentences of equal length, so each takes a quarter of the turn.
const FOUR = 'Alpha one two. Bravo one two. Delta one two. Gamma one two.';

describe('sentence boundaries', () => {
  it('end at punctuation, not at abbreviations, initials or decimals', () => {
    expect(
      sentencesOf('Dr. Smith met J. Doe at 3.5 miles. "Are you sure?" Yes, e.g. yesterday! '),
    ).toEqual(['Dr. Smith met J. Doe at 3.5 miles.', '"Are you sure?"', 'Yes, e.g. yesterday!']);
    expect(sentencesOf('Did it ship? No. We are waiting on QA.')).toEqual([
      'Did it ship?',
      'No.',
      'We are waiting on QA.',
    ]);
    expect(sentencesOf('Just one sentence')).toEqual(['Just one sentence']);
    expect(sentencesOf('   ')).toEqual([]);
  });

  it('end in CJK, Arabic and Devanagari text', () => {
    expect(sentencesOf('今日は晴れています。明日も晴れるでしょうか？そうですね！')).toEqual([
      '今日は晴れています。',
      '明日も晴れるでしょうか？',
      'そうですね！',
    ]);
    expect(sentencesOf('你好!今天天气很好?是的.')).toEqual(['你好!', '今天天气很好?', '是的.']);
    expect(sentencesOf('هل أنت متأكد؟ نعم بالتأكيد.')).toEqual(['هل أنت متأكد؟', 'نعم بالتأكيد.']);
    expect(sentencesOf('यह ठीक है। हाँ बिल्कुल।')).toEqual(['यह ठीक है।', 'हाँ बिल्कुल।']);
  });

  it('tell a finished sentence from an abbreviation', () => {
    expect(endsWithSentence('Meet Dr.')).toBe(false);
    expect(endsWithSentence('Plan A...')).toBe(true);
    expect(endsWithSentence('Are we meeting at 9 a.m.?')).toBe(true);
    expect(endsWithSentence('Yes')).toBe(false);
  });

  it('stay linear on repeated punctuation', () => {
    const startedAt = Date.now();
    expect(sentencesOf(`${'.'.repeat(50_000)}a`)).toHaveLength(1);
    expect(sentencesOf('。'.repeat(50_000))).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });
});

describe('splitMultiSpeakerTurn', () => {
  it('cuts a turn two speakers share where the speaker changes, with each part timed', () => {
    const parts = splitMultiSpeakerTurn(row(FOUR, 0, 20_000), [
      turn('speaker_0', 0, 10_000),
      turn('speaker_1', 10_000, 20_000),
    ]);

    expect(parts).toHaveLength(2);
    expect(parts?.map((part) => [part.speakerLabel, part.text])).toEqual([
      ['speaker_0', 'Alpha one two. Bravo one two.'],
      ['speaker_1', 'Delta one two. Gamma one two.'],
    ]);
    expect(parts?.[0].startMs).toBe(0);
    expect(parts?.[1].endMs).toBe(20_000);
    expect(parts?.[0].endMs).toBeLessThanOrEqual(parts?.[1].startMs ?? 0);
  });

  it("holds the row's text exactly, with no spaces added between CJK sentences", () => {
    const text = '今日は晴れています。明日も晴れるでしょうか。そうですね。そう思います。';
    const parts = splitMultiSpeakerTurn(row(text, 0, 10_000), [
      turn('speaker_0', 0, 5000),
      turn('speaker_1', 5000, 10_000),
    ]);

    expect(parts?.length).toBe(2);
    expect(parts?.map((part) => part.text).join('')).toBe(text);
  });

  it('never splits a turn shorter than 8 s', () => {
    const halves = (endMs: number): SpeakerTurn[] => [
      turn('speaker_0', 0, endMs / 2),
      turn('speaker_1', endMs / 2, endMs),
    ];

    expect(splitMultiSpeakerTurn(row(FOUR, 0, 7999), halves(7999))).toBeNull();
    expect(splitMultiSpeakerTurn(row(FOUR, 0, 8000), halves(8000))).toHaveLength(2);
  });

  it('leaves a stretch longer than 30 s whole', () => {
    expect(
      splitMultiSpeakerTurn(row(FOUR, 0, 30_001), [
        turn('speaker_0', 0, 15_000),
        turn('speaker_1', 15_000, 30_001),
      ]),
    ).toBeNull();
  });

  it('needs the second speaker for 1.5 s inside the turn', () => {
    const withSecondSpeakerFor = (ms: number): SpeakerTurn[] => [
      turn('speaker_0', 0, 20_000 - ms),
      turn('speaker_1', 20_000 - ms, 20_000),
    ];

    expect(splitMultiSpeakerTurn(row(FOUR, 0, 20_000), withSecondSpeakerFor(1499))).toBeNull();
    expect(splitMultiSpeakerTurn(row(FOUR, 0, 20_000), withSecondSpeakerFor(5000))).toHaveLength(2);
  });

  it('never gives a sentence to a speaker heard only briefly', () => {
    const parts = splitMultiSpeakerTurn(row(FOUR, 0, 20_000), [
      turn('speaker_0', 0, 9000),
      turn('speaker_2', 9000, 10_000),
      turn('speaker_1', 10_000, 20_000),
    ]);

    expect(parts?.map((part) => part.speakerLabel)).toEqual(['speaker_0', 'speaker_1']);
  });

  it('keeps an isolated flip under 0.8 s with the speaker around it', () => {
    const text = `${'Alpha alpha alpha alpha alpha alpha alpha alpha. '}Ok. ${'Bravo bravo bravo bravo bravo bravo bravo bravo. '}${'Delta delta delta delta delta delta delta delta.'}`;
    const spans = splitIntoSentenceSpans(text);
    const msAt = (charPos: number): number => (charPos / text.trim().length) * 20_000;
    // "Ok." lasts under 0.8 s; speaker_1 takes most of it but speaker_0 is still heard in it.
    const okStart = msAt(spans[1].start);
    const okEnd = msAt(spans[1].end);
    expect(okEnd - okStart).toBeLessThan(800);
    const mid = okStart + (okEnd - okStart) * 0.4;
    const parts = splitMultiSpeakerTurn(row(text, 0, 20_000), [
      turn('speaker_0', 0, mid),
      turn('speaker_1', mid, okEnd),
      turn('speaker_0', okEnd, msAt(spans[2].end)),
      turn('speaker_1', msAt(spans[2].end), 20_000),
    ]);

    expect(parts?.map((part) => part.speakerLabel)).toEqual(['speaker_0', 'speaker_1']);
    expect(parts?.[0].text.includes('Ok.')).toBe(true);
  });

  it('leaves one sentence, one speaker, or unknown voices whole', () => {
    const twoSpeakers = [turn('speaker_0', 0, 10_000), turn('speaker_1', 10_000, 20_000)];

    expect(
      splitMultiSpeakerTurn(row('No sentence break in this row at all', 0, 20_000), twoSpeakers),
    ).toBeNull();
    expect(splitMultiSpeakerTurn(row(FOUR, 0, 20_000), [turn('speaker_0', 0, 20_000)])).toBeNull();
    expect(
      splitMultiSpeakerTurn(row(FOUR, 0, 20_000), [
        turn('speaker_0', 0, 10_000),
        turn(UNKNOWN_SPEAKER_LABEL, 10_000, 20_000),
      ]),
    ).toBeNull();
  });
});

describe('assignSpeakersToSegments with a shared turn', () => {
  it('returns a row per speaker and keeps the other fields on each', () => {
    const out = assignSpeakersToSegments(
      [
        { text: 'Hello there.', startMs: 0, endMs: 3000, sortOrder: 0, noteId: 4 },
        { text: FOUR, startMs: 4000, endMs: 24_000, sortOrder: 1, noteId: 4 },
      ],
      [turn('speaker_0', 0, 14_000), turn('speaker_1', 14_000, 24_000)],
    );

    expect(out.map((segment) => [segment.speakerLabel, segment.text])).toEqual([
      ['speaker_0', 'Hello there.'],
      ['speaker_0', 'Alpha one two. Bravo one two.'],
      ['speaker_1', 'Delta one two. Gamma one two.'],
    ]);
    expect(out.every((segment) => segment.noteId === 4)).toBe(true);
  });
});
