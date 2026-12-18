import type { VoiceSuggestion } from "../../types/people";

const DAY_MS = 86_400_000;

export function formatDay(ms: number | null | undefined, locale?: string) {
  if (ms == null || !Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString(locale, { month: "short", day: "numeric" });
}

export function daysUntil(ms: number | null | undefined, now = Date.now()) {
  if (ms == null || !Number.isFinite(ms)) return null;
  return Math.ceil((ms - now) / DAY_MS);
}

export function suggestionsShown(total: number, shown: number) {
  return Math.min(total, Math.max(3, shown));
}

export function suggestionKey(suggestion: VoiceSuggestion) {
  return suggestion.id;
}
