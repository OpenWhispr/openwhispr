import { computeDictationStats, normalizeSpokenDurationMs } from '@/lib/dictationStats';
import * as wordCountModule from '@/lib/wordCount';
import type { Transcript } from '@/types';

const NOW = new Date(2026, 11, 7, 11, 0, 0); // Mon Dec 7, 2026 11:00 local

function daysAgo(days: number, hour = 10): number {
  return new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - days, hour, 0, 0).getTime();
}

function makeTranscript(overrides: Partial<Transcript> = {}): Transcript {
  return {
    id: Math.random().toString(36).slice(2),
    text: 'hello world',
    createdAt: daysAgo(0),
    updatedAt: daysAgo(0),
    provider: 'cloud',
    requestContext: 'keyboard',
    status: 'completed',
    ...overrides,
  };
}

describe('normalizeSpokenDurationMs', () => {
  it('rounds positive finite durations and drops invalid or zero values', () => {
    expect(normalizeSpokenDurationMs(2456.7)).toBe(2457);
    expect(normalizeSpokenDurationMs(0)).toBeUndefined();
    expect(normalizeSpokenDurationMs(-50)).toBeUndefined();
    expect(normalizeSpokenDurationMs(Number.NaN)).toBeUndefined();
    expect(normalizeSpokenDurationMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(normalizeSpokenDurationMs(null)).toBeUndefined();
    expect(normalizeSpokenDurationMs(undefined)).toBeUndefined();
  });
});

describe('computeDictationStats', () => {
  it('returns clean zeroes and 7 inactive days when history is empty', () => {
    const stats = computeDictationStats([], NOW);
    expect(stats).toMatchObject({
      totalWords: 0,
      wordsToday: 0,
      wordsLast7Days: 0,
      totalDictations: 0,
      dictationsToday: 0,
      averageWordsPerDictation: 0,
      currentStreakDays: 0,
      longestStreakDays: 0,
    });
    expect(stats.last7Days).toHaveLength(7);
    expect(stats.last7Days.map((day) => day.dayLetter)).toEqual([
      'T',
      'W',
      'T',
      'F',
      'S',
      'S',
      'M',
    ]);
    expect(stats.last7Days.every((day) => !day.active && day.words === 0)).toBe(true);
    expect(stats.last7Days[6].isToday).toBe(true);
  });

  it('excludes failed transcripts, file uploads, and blank transcripts', () => {
    const stats = computeDictationStats(
      [
        makeTranscript({ text: 'one two three', requestContext: 'keyboard' }),
        makeTranscript({ text: 'four five', requestContext: 'recording' }),
        makeTranscript({ text: 'uploaded memo with many words', requestContext: 'file' }),
        makeTranscript({ text: 'failed attempt', status: 'failed' }),
        makeTranscript({ text: '   ', originalText: '' }),
      ],
      NOW,
    );

    expect(stats.totalWords).toBe(5);
    expect(stats.wordsToday).toBe(5);
    expect(stats.totalDictations).toBe(2);
    expect(stats.dictationsToday).toBe(2);
    expect(stats.averageWordsPerDictation).toBe(3);
    expect(stats.currentStreakDays).toBe(1);
    expect(stats.longestStreakDays).toBe(1);
  });

  it('prefers originalText when non-blank and falls back to text when originalText is whitespace-only', () => {
    const stats = computeDictationStats(
      [
        makeTranscript({
          originalText: 'send it to my email',
          text: 'Send it to a@b.co.',
        }),
        makeTranscript({
          originalText: '   ',
          text: 'valid cleaned text',
        }),
        // Corrupt stored row missing text should be safely skipped rather than throwing.
        makeTranscript({ text: undefined as unknown as string, originalText: undefined }),
      ],
      NOW,
    );
    expect(stats.totalWords).toBe(8);
    expect(stats.totalDictations).toBe(2);
  });

  it('keeps current streak alive when the latest dictation was yesterday', () => {
    const stats = computeDictationStats(
      [
        makeTranscript({ text: 'a b', createdAt: daysAgo(1) }),
        makeTranscript({ text: 'c d', createdAt: daysAgo(2) }),
        makeTranscript({ text: 'e f', createdAt: daysAgo(3) }),
      ],
      NOW,
    );

    expect(stats.currentStreakDays).toBe(3);
    expect(stats.longestStreakDays).toBe(3);
    expect(stats.wordsToday).toBe(0);
    expect(stats.dictationsToday).toBe(0);
    expect(stats.last7Days.map((day) => day.active)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      false,
    ]);
  });

  it('resets current streak after a gap while preserving longest streak', () => {
    const stats = computeDictationStats(
      [
        makeTranscript({ text: 'a b', createdAt: daysAgo(10) }),
        makeTranscript({ text: 'a b', createdAt: daysAgo(9) }),
        makeTranscript({ text: 'a b', createdAt: daysAgo(8) }),
        makeTranscript({ text: 'a b', createdAt: daysAgo(7) }),
        makeTranscript({ text: 'a b', createdAt: daysAgo(3) }),
        makeTranscript({ text: 'a b', createdAt: daysAgo(2) }),
      ],
      NOW,
    );

    expect(stats.currentStreakDays).toBe(0);
    expect(stats.longestStreakDays).toBe(4);
    expect(stats.totalWords).toBe(12);
    expect(stats.wordsLast7Days).toBe(4);
  });

  it('ignores invalid or pre-epoch createdAt values without corrupting streaks', () => {
    const stats = computeDictationStats(
      [
        makeTranscript({ text: 'one two', createdAt: daysAgo(0) }),
        makeTranscript({ text: 'three four', createdAt: daysAgo(1) }),
        makeTranscript({ text: 'five', createdAt: Number.NaN }),
        makeTranscript({ text: 'six', createdAt: Date.UTC(999, 0, 1) }),
      ],
      NOW,
    );

    expect(stats.currentStreakDays).toBe(2);
    expect(stats.longestStreakDays).toBe(2);
    expect(stats.totalWords).toBe(6);
    expect(stats.totalDictations).toBe(4);
  });

  it('aggregates multiple dictations on the same day into daily sparkline totals', () => {
    const stats = computeDictationStats(
      [
        makeTranscript({ text: 'one two', createdAt: daysAgo(0, 9) }),
        makeTranscript({ text: 'three four five', createdAt: daysAgo(0, 10) }),
        makeTranscript({ text: 'six seven eight nine', createdAt: daysAgo(1, 14) }),
      ],
      NOW,
    );

    expect(stats.totalWords).toBe(9);
    expect(stats.wordsToday).toBe(5);
    expect(stats.totalDictations).toBe(3);
    expect(stats.dictationsToday).toBe(2);
    expect(stats.averageWordsPerDictation).toBe(3);
    expect(stats.currentStreakDays).toBe(2);
    expect(stats.last7Days[5].words).toBe(4);
    expect(stats.last7Days[6].words).toBe(5);
  });

  it('treats future-dated timestamps as today without breaking streaks', () => {
    const future = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + 2, 10).getTime();
    const stats = computeDictationStats(
      [
        makeTranscript({ text: 'one two', createdAt: daysAgo(1) }),
        makeTranscript({ text: 'three four', createdAt: future }),
      ],
      NOW,
    );

    expect(stats.wordsToday).toBe(2);
    expect(stats.currentStreakDays).toBe(2);
  });

  it('counts unspaced CJK characters alongside Latin words when Hermes lacks Intl.Segmenter', () => {
    const spy = jest.spyOn(wordCountModule, 'countSpokenWords').mockReturnValue(null);
    try {
      const stats = computeDictationStats(
        [makeTranscript({ text: '今日はいい天気ですね OpenWhispr' })],
        NOW,
      );
      // 10 Japanese characters + 1 Latin word
      expect(stats.totalWords).toBe(11);
    } finally {
      spy.mockRestore();
    }
  });
});
