import { countSpokenWords } from '@/lib/wordCount';
import type { Transcript } from '@/types';

const DAY_MS = 86_400_000;
const WEEKDAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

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

function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dayNumber(key: string): number {
  return Math.floor(Date.parse(`${key}T00:00:00Z`) / DAY_MS);
}

function calculateStreaks(
  activeDays: readonly string[],
  todayKey: string,
): { currentStreakDays: number; longestStreakDays: number } {
  const days = [...new Set(activeDays)].sort();
  if (days.length === 0) return { currentStreakDays: 0, longestStreakDays: 0 };

  let run = 1;
  let longestStreakDays = 1;
  for (let index = 1; index < days.length; index += 1) {
    run = dayNumber(days[index]) - dayNumber(days[index - 1]) === 1 ? run + 1 : 1;
    longestStreakDays = Math.max(longestStreakDays, run);
  }

  if (dayNumber(todayKey) - dayNumber(days[days.length - 1]) > 1) {
    return { currentStreakDays: 0, longestStreakDays };
  }

  let currentStreakDays = 1;
  for (let index = days.length - 1; index > 0; index -= 1) {
    if (dayNumber(days[index]) - dayNumber(days[index - 1]) !== 1) break;
    currentStreakDays += 1;
  }
  return { currentStreakDays, longestStreakDays };
}

function countTranscriptWords(transcript: Transcript): number {
  const source = (transcript.originalText || transcript.text).trim();
  if (!source) return 0;
  // countSpokenWords returns null for CJK on Hermes (no Intl.Segmenter); fall back to whitespace
  // tokens so the local counter still reflects activity instead of showing 0.
  return countSpokenWords(source) ?? source.split(/\s+/).length;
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
  const todayDayNum = dayNumber(todayKey);
  const daily = new Map<string, { words: number; dictations: number }>();

  let totalWords = 0;
  let totalDictations = 0;

  for (const transcript of transcripts) {
    if (transcript.status === 'failed' || transcript.requestContext === 'file') continue;
    const words = countTranscriptWords(transcript);
    if (words === 0) continue;

    const rawKey = localDateKey(new Date(transcript.createdAt));
    const key = dayNumber(rawKey) > todayDayNum ? todayKey : rawKey;
    const existing = daily.get(key);
    if (existing) {
      existing.words += words;
      existing.dictations += 1;
    } else {
      daily.set(key, { words, dictations: 1 });
    }
    totalWords += words;
    totalDictations += 1;
  }

  const todayBucket = daily.get(todayKey);
  const { currentStreakDays, longestStreakDays } = calculateStreaks([...daily.keys()], todayKey);

  const last7Days: DictationDayBucket[] = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const key = localDateKey(date);
    const bucket = daily.get(key);
    last7Days.push({
      date: key,
      dayLetter: WEEKDAY_LETTERS[date.getDay()],
      words: bucket?.words ?? 0,
      dictations: bucket?.dictations ?? 0,
      active: (bucket?.dictations ?? 0) > 0,
      isToday: offset === 0,
    });
  }

  return {
    totalWords,
    wordsToday: todayBucket?.words ?? 0,
    totalDictations,
    dictationsToday: todayBucket?.dictations ?? 0,
    averageWordsPerDictation: totalDictations > 0 ? Math.round(totalWords / totalDictations) : 0,
    currentStreakDays,
    longestStreakDays,
    last7Days,
  };
}
