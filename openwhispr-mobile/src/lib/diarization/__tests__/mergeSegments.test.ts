import { mergeWordsWithSpeakers, type Word, type SpeakerTurn } from '../mergeSegments';

const turns: SpeakerTurn[] = [
  { speakerLabel: 'A', startMs: 0, endMs: 2000 },
  { speakerLabel: 'B', startMs: 2000, endMs: 4000 },
];

describe('mergeWordsWithSpeakers', () => {
  it('returns [] for no words', () => {
    expect(mergeWordsWithSpeakers([], turns)).toEqual([]);
  });

  it('groups consecutive same-speaker words into one segment per turn', () => {
    const words: Word[] = [
      { text: 'hello', startMs: 100, endMs: 600 },
      { text: 'there', startMs: 700, endMs: 1200 },
      { text: 'hi', startMs: 2100, endMs: 2600 },
    ];
    const out = mergeWordsWithSpeakers(words, turns);
    expect(out).toEqual([
      { text: 'hello there', startMs: 100, endMs: 1200, speakerLabel: 'A' },
      { text: 'hi', startMs: 2100, endMs: 2600, speakerLabel: 'B' },
    ]);
  });

  it('assigns each word to the max-overlap turn', () => {
    // word straddles the A/B boundary but mostly overlaps B
    const words: Word[] = [{ text: 'word', startMs: 1900, endMs: 2400 }];
    const out = mergeWordsWithSpeakers(words, turns);
    expect(out[0].speakerLabel).toBe('B');
  });

  it('falls back to the previous label when a word overlaps no turn', () => {
    const words: Word[] = [
      { text: 'a', startMs: 100, endMs: 600 },
      { text: 'b', startMs: 5000, endMs: 5500 }, // past all turns
    ];
    const out = mergeWordsWithSpeakers(words, turns);
    expect(out).toHaveLength(1);
    expect(out[0].speakerLabel).toBe('A');
  });

  it('fully converges with >10 consecutive blips (would stall under old cap=10)', () => {
    // One long leading A segment followed by 12 alternating B/A/B/A… blips of ~100ms each.
    // All blips are < 500ms, so with minSegmentMs=500 they must all be absorbed into A.
    const blipCount = 12;
    const blipMs = 100;
    const leadEnd = 2000;

    const testTurns: SpeakerTurn[] = [{ speakerLabel: 'A', startMs: 0, endMs: leadEnd }];
    for (let i = 0; i < blipCount; i++) {
      const start = leadEnd + i * blipMs;
      testTurns.push({
        speakerLabel: i % 2 === 0 ? 'B' : 'A',
        startMs: start,
        endMs: start + blipMs,
      });
    }

    const testWords: Word[] = [{ text: 'lead', startMs: 100, endMs: leadEnd }];
    for (let i = 0; i < blipCount; i++) {
      const start = leadEnd + i * blipMs;
      testWords.push({ text: `blip${i}`, startMs: start, endMs: start + blipMs });
    }

    const out = mergeWordsWithSpeakers(testWords, testTurns, { minSegmentMs: 500 });
    const lastWord = testWords[testWords.length - 1];

    expect(out).toHaveLength(1);
    expect(out[0].speakerLabel).toBe('A');
    expect(out[0].startMs).toBe(100);
    expect(out[0].endMs).toBe(lastWord.endMs);
  });

  it('absorbs a short blip into the surrounding speaker (no phantom segment)', () => {
    // B "blip" of 200ms surrounded by A on both sides → should stay one A segment
    const blipTurns: SpeakerTurn[] = [
      { speakerLabel: 'A', startMs: 0, endMs: 1000 },
      { speakerLabel: 'B', startMs: 1000, endMs: 1200 },
      { speakerLabel: 'A', startMs: 1200, endMs: 3000 },
    ];
    const words: Word[] = [
      { text: 'I', startMs: 100, endMs: 400 },
      { text: 'yeah', startMs: 1000, endMs: 1180 },
      { text: 'think', startMs: 1300, endMs: 1700 },
      { text: 'so', startMs: 1800, endMs: 2100 },
    ];
    const out = mergeWordsWithSpeakers(words, blipTurns, { minSegmentMs: 1500 });
    expect(out).toEqual([
      { text: 'I yeah think so', startMs: 100, endMs: 2100, speakerLabel: 'A' },
    ]);
  });

  describe('short replies', () => {
    const MIN = 800;
    const word = (text: string, startMs: number, endMs: number): Word => ({ text, startMs, endMs });
    const speakers = (out: { speakerLabel: string }[]): string[] => out.map((s) => s.speakerLabel);

    it('keeps a one-word answer to a question with the person who gave it', () => {
      const replyTurns: SpeakerTurn[] = [
        { speakerLabel: 'A', startMs: 0, endMs: 2000 },
        { speakerLabel: 'B', startMs: 2000, endMs: 2400 },
        { speakerLabel: 'A', startMs: 2400, endMs: 5000 },
      ];
      const out = mergeWordsWithSpeakers(
        [
          word('Did', 100, 400),
          word('it', 500, 700),
          word('ship?', 800, 1900),
          word('Yes', 2050, 2350),
          word('Great', 2500, 3000),
          word('news.', 3100, 3600),
        ],
        replyTurns,
        { minSegmentMs: MIN },
      );

      expect(out).toEqual([
        { text: 'Did it ship?', startMs: 100, endMs: 1900, speakerLabel: 'A' },
        { text: 'Yes', startMs: 2050, endMs: 2350, speakerLabel: 'B' },
        { text: 'Great news.', startMs: 2500, endMs: 3600, speakerLabel: 'A' },
      ]);
    });

    it.each(['Yes.', 'No!', 'はい。'])(
      'keeps a short segment that is a whole reply (%s)',
      (reply) => {
        const out = mergeWordsWithSpeakers(
          [
            word('We should ship', 100, 1900),
            word(reply, 2050, 2350),
            word('then we wait', 2500, 3600),
          ],
          [
            { speakerLabel: 'A', startMs: 0, endMs: 2000 },
            { speakerLabel: 'B', startMs: 2000, endMs: 2400 },
            { speakerLabel: 'A', startMs: 2400, endMs: 5000 },
          ],
          { minSegmentMs: MIN },
        );

        expect(speakers(out)).toEqual(['A', 'B', 'A']);
      },
    );

    it('never absorbs the last segment', () => {
      const out = mergeWordsWithSpeakers(
        [word('We should ship today', 100, 1900), word('okay', 2050, 2350)],
        [
          { speakerLabel: 'A', startMs: 0, endMs: 2000 },
          { speakerLabel: 'B', startMs: 2000, endMs: 2400 },
        ],
        { minSegmentMs: MIN },
      );

      expect(speakers(out)).toEqual(['A', 'B']);
    });

    it('keeps a short segment between two different speakers', () => {
      const out = mergeWordsWithSpeakers(
        [
          word('We should ship', 100, 1900),
          word('mm', 2050, 2350),
          word('I agree with that', 2500, 3600),
        ],
        [
          { speakerLabel: 'A', startMs: 0, endMs: 2000 },
          { speakerLabel: 'B', startMs: 2000, endMs: 2400 },
          { speakerLabel: 'C', startMs: 2400, endMs: 5000 },
        ],
        { minSegmentMs: MIN },
      );

      expect(speakers(out)).toEqual(['A', 'B', 'C']);
    });

    it('keeps a segment of 0.8 s or more, and absorbs a shorter one inside a sentence', () => {
      const inside = (blipEndMs: number): string[] =>
        speakers(
          mergeWordsWithSpeakers(
            [
              word('We should', 100, 1900),
              word('really', 2000, blipEndMs),
              word('ship it', 2900, 3600),
            ],
            [
              { speakerLabel: 'A', startMs: 0, endMs: 2000 },
              { speakerLabel: 'B', startMs: 2000, endMs: 2850 },
              { speakerLabel: 'A', startMs: 2850, endMs: 5000 },
            ],
            { minSegmentMs: MIN },
          ),
        );

      expect(inside(2800)).toEqual(['A', 'B', 'A']);
      expect(inside(2799)).toEqual(['A']);
    });
  });

  describe('word pieces', () => {
    const token = (text: string, startMs: number, startsWord: boolean): Word => ({
      text,
      startMs,
      endMs: startMs + 200,
      startsWord,
    });
    const oneSpeaker: SpeakerTurn[] = [{ speakerLabel: 'A', startMs: 0, endMs: 60_000 }];

    it('joins the pieces of a word and its punctuation without spaces', () => {
      const out = mergeWordsWithSpeakers(
        [
          token('I', 0, true),
          token("'m", 200, false),
          token('going', 400, true),
          token(',', 600, false),
          token('un', 800, true),
          token('believ', 1000, false),
          token('able', 1200, false),
          token('.', 1400, false),
        ],
        oneSpeaker,
      );

      expect(out.map((s) => s.text)).toEqual(["I'm going, unbelievable."]);
    });

    it('keeps words that carry no flag apart, as whole-word engines send them', () => {
      const out = mergeWordsWithSpeakers(
        [
          { text: 'hello', startMs: 0, endMs: 200 },
          { text: 'there', startMs: 200, endMs: 400 },
        ],
        oneSpeaker,
      );

      expect(out[0].text).toBe('hello there');
    });

    it('never splits a word or its punctuation between two speakers', () => {
      const out = mergeWordsWithSpeakers(
        [
          token('Ship', 1000, true),
          token('ping', 1900, false),
          token('?', 2100, false),
          token('Sure', 2400, true),
        ],
        [
          { speakerLabel: 'A', startMs: 0, endMs: 2000 },
          { speakerLabel: 'B', startMs: 2000, endMs: 4000 },
        ],
      );

      expect(out.map((s) => [s.speakerLabel, s.text])).toEqual([
        ['A', 'Shipping?'],
        ['B', 'Sure'],
      ]);
    });

    it('joins Chinese and Japanese tokens without spaces and still changes speaker between them', () => {
      const out = mergeWordsWithSpeakers(
        [
          token('今天', 0, true),
          token('天气', 400, false),
          token('很好', 800, false),
          token('。', 1000, false),
          token('是', 2100, false),
          token('的', 2400, false),
          token('。', 2600, false),
        ],
        [
          { speakerLabel: 'A', startMs: 0, endMs: 2000 },
          { speakerLabel: 'B', startMs: 2000, endMs: 4000 },
        ],
      );

      expect(out.map((s) => [s.speakerLabel, s.text])).toEqual([
        ['A', '今天天气很好。'],
        ['B', '是的。'],
      ]);
    });

    it('rejoins an absorbed blip as the engine spaced it', () => {
      const out = mergeWordsWithSpeakers(
        [token('今天', 0, true), token('天气', 2000, false), token('很好', 2300, false)],
        [
          { speakerLabel: 'A', startMs: 0, endMs: 2000 },
          { speakerLabel: 'B', startMs: 2000, endMs: 2250 },
          { speakerLabel: 'A', startMs: 2250, endMs: 4000 },
        ],
        { minSegmentMs: 800 },
      );

      expect(out.map((s) => [s.speakerLabel, s.text])).toEqual([['A', '今天天气很好']]);
    });
  });
});
