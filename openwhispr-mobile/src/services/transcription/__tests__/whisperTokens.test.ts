import { markWordStarts } from '../whisperTokens';
import { whisperSegmentsToWords } from '@/lib/diarization/diarizationBridge';
import { mergeWordsWithSpeakers } from '@/lib/diarization/mergeSegments';

const tokens = (...texts: string[]) =>
  texts.map((text, index) => ({ text, t0: index * 20, t1: index * 20 + 20 }));
const joined = (...texts: string[]): string =>
  mergeWordsWithSpeakers(whisperSegmentsToWords(markWordStarts(tokens(...texts))), [
    { speakerLabel: 'A', startMs: 0, endMs: 60_000 },
  ])
    .map((segment) => segment.text)
    .join('|');

describe('markWordStarts', () => {
  it('marks a token as starting a word by its leading space', () => {
    expect(
      markWordStarts(tokens(' I', "'m", ' going', ',', ' un', 'believ', 'able', '.')).map(
        (token) => token.startsWord,
      ),
    ).toEqual([true, false, true, false, true, false, false, false]);
  });

  it('always starts a word with the first token', () => {
    expect(markWordStarts(tokens('Hello', ' there'))[0].startsWord).toBe(true);
  });

  it('puts broken words back together through the diarization bridge', () => {
    expect(joined(' I', "'m", ' going', ',', ' un', 'believ', 'able', '.')).toBe(
      "I'm going, unbelievable.",
    );
  });

  it('joins Chinese and Japanese tokens, which carry no spaces, without adding any', () => {
    expect(joined('今天', '天气', '很好', '。')).toBe('今天天气很好。');
    expect(joined('今日は', '晴れ', 'です', '。')).toBe('今日は晴れです。');
  });

  it('keeps a space before a Latin word inside Chinese text', () => {
    expect(joined('我们', '用', ' OpenWhispr', '。')).toBe('我们用 OpenWhispr。');
  });

  it('leaves tokens unmarked when the engine sent no word boundaries', () => {
    const whole = tokens('hello', 'there');
    expect(markWordStarts(whole)).toEqual(whole);
    expect(joined('hello', 'there')).toBe('hello there');
  });

  it('drops tokens that are only whitespace', () => {
    expect(joined(' Hi', ' ', ' there')).toBe('Hi there');
    expect(joined('Hi', ' ', 'there')).toBe('Hi there');
  });

  it('reassembles a single-word BPE utterance whose first token starts with a space', () => {
    expect(joined(' Un', 'believ', 'able', '.')).toBe('Unbelievable.');
  });
});
