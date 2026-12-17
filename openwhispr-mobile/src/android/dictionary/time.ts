import { settingsT } from '../settings/strings';
import { relativeTime } from '../settings/kit';

const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();

function getShortDateFormatter(language: string): Intl.DateTimeFormat | null {
  const key = language || 'default';
  const cached = shortDateFormatters.get(key);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat(language || undefined, {
      day: 'numeric',
      month: 'short',
    });
    shortDateFormatters.set(key, formatter);
    return formatter;
  } catch {
    return null;
  }
}

const MAX_DATE_MS = 8.64e15;

/** "3 Nov": a word's date in the list. */
export function shortDate(ms: number, language: string): string {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return '';
  const formatter = getShortDateFormatter(language);
  if (formatter) return formatter.format(ms);
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** "2h ago" within a week, the date after that (the review card's "· 2h"). */
export function sinceLearned(ms: number, language: string): string {
  if (Date.now() - ms > WEEK) return shortDate(ms, language);
  return relativeTime(new Date(ms).toISOString(), settingsT);
}
