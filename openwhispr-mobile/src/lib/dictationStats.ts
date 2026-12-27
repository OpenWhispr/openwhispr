import { localDateKey } from '@/lib/groupByDay';
import { countSpokenWords } from '@/lib/wordCount';
import type { Transcript } from '@/types';

const DAY_MS = 86_400_000;
const WEEKDAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;
// Han, Hiragana, and Katakana have no spaces between words; Hangul is space-delimited like Latin.
const CJK_UNSPACED_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;

export interface DictationDayBucket {
  /** Local calendar day as `YYYY-MM-DD`. */
  date: string;
  dayLetter: string;
  words: number;
  dictations: number;
  active: boolean;
  isToday: boolean;
}

export interface DictationStats {
  totalWords: number;
  wordsToday: number;
  wordsLast7Days: number;
  totalDictations: number;
  dictationsToday: number;
  averageWordsPerDictation: number;
  currentStreakDays: number;
  longestStreakDays: number;
  /** Oldest to newest across the 7 local calendar days ending on today. */
  last7Days: DictationDayBucket[];
}

export function normalizeSpokenDurationMs(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.round(value);
}

function dayNumber(key: string): number {
  return Math.floor(Date.parse(`${key}T00:00:00Z`) / DAY_MS);
}

function calculateStreaks(
  activeDays: readonly string[],
  todayKey: string,
): { currentStreakDays: number; longestStreakDays: number } {
  const todayDayNum = dayNumber(todayKey);
  const dayNums = [...new Set(activeDays)]
    .sort()
    .map(dayNumber)
    .filter((value) => Number.isFinite(value));
  if (dayNums.length === 0 || !Number.isFinite(todayDayNum)) {
    return { currentStreakDays: 0, longestStreakDays: 0 };
  }

  let run = 1;
  let longestStreakDays = 1;
  for (let index = 1; index < dayNums.length; index += 1) {
    run = dayNums[index] - dayNums[index - 1] === 1 ? run + 1 : 1;
    longestStreakDays = Math.max(longestStreakDays, run);
  }

  if (todayDayNum - dayNums[dayNums.length - 1] > 1) {
    return { currentStreakDays: 0, longestStreakDays };
  }

  let currentStreakDays = 1;
  for (let index = dayNums.length - 1; index > 0; index -= 1) {
    if (dayNums[index] - dayNums[index - 1] !== 1) break;
    currentStreakDays += 1;
  }
  return { currentStreakDays, longestStreakDays };
}

function countWordsWithoutSegmenter(text: string): number {
  const cjkChars = text.match(CJK_UNSPACED_CHAR_PATTERN)?.length ?? 0;
  const remainder = text.replace(CJK_UNSPACED_CHAR_PATTERN, ' ').trim();
  const spacedWords = remainder ? remainder.split(/\s+/).length : 0;
  return cjkChars + spacedWords;
}

function countTranscriptWords(transcript: Transcript): number {
  const original =
    typeof transcript.originalText === 'string' ? transcript.originalText.trim() : '';
  const fallback = typeof transcript.text === 'string' ? transcript.text.trim() : '';
  const source = original || fallback;
  if (!source) return 0;
  // countSpokenWords returns null for CJK on Hermes (no Intl.Segmenter); fall back to counting
  // unspaced CJK characters alongside whitespace-delimited tokens so Chinese/Japanese don't collapse to 1.
  return countSpokenWords(source) ?? countWordsWithoutSegmenter(source);
}

/**
 * Computes local dictation analytics for the Record screen from stored transcripts.
 * Failed transcripts and file uploads (`requestContext === 'file'`) are excluded.
 */
export function computeDictationStats(
  transcripts: readonly Transcript[],
  now: Date = new Date(),
): DictationStats {
  const todayKey = localDateKey(now);
  const daily = new Map<string, { words: number; dictations: number }>();

  let totalWords = 0;
  let totalDictations = 0;

  for (const transcript of transcripts) {
    if (transcript.status === 'failed' || transcript.requestContext === 'file') continue;
    const words = countTranscriptWords(transcript);
    if (words === 0) continue;

    totalWords += words;
    totalDictations += 1;

    if (typeof transcript.createdAt !== 'number' || !Number.isFinite(transcript.createdAt)) {
      continue;
    }
    const createdDate = new Date(transcript.createdAt);
    const year = createdDate.getFullYear();
    if (!Number.isFinite(year) || year < 1970) continue;

    const rawKey = localDateKey(createdDate);
    const key = rawKey > todayKey ? todayKey : rawKey;
    const existing = daily.get(key);
    if (existing) {
      existing.words += words;
      existing.dictations += 1;
    } else {
      daily.set(key, { words, dictations: 1 });
    }
  }

  const todayBucket = daily.get(todayKey);
  const { currentStreakDays, longestStreakDays } = calculateStreaks([...daily.keys()], todayKey);

  const last7Days: DictationDayBucket[] = [];
  let wordsLast7Days = 0;
  for (let offset = 6; offset >= 0; offset -= 1) {
    // Local noon avoids DST midnight transitions shifting calendar dates.
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset, 12);
    const key = localDateKey(date);
    const bucket = daily.get(key);
    const dayWords = bucket?.words ?? 0;
    wordsLast7Days += dayWords;
    last7Days.push({
      date: key,
      dayLetter: WEEKDAY_LETTERS[date.getDay()],
      words: dayWords,
      dictations: bucket?.dictations ?? 0,
      active: (bucket?.dictations ?? 0) > 0,
      isToday: offset === 0,
    });
  }

  return {
    totalWords,
    wordsToday: todayBucket?.words ?? 0,
    wordsLast7Days,
    totalDictations,
    dictationsToday: todayBucket?.dictations ?? 0,
    averageWordsPerDictation: totalDictations > 0 ? Math.round(totalWords / totalDictations) : 0,
    currentStreakDays,
    longestStreakDays,
    last7Days,
  };
}
