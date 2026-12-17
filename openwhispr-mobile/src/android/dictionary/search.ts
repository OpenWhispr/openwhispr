import type { DictionaryEntry } from '@/android/store/useDictionaryStore';
import type { Snippet } from '@/android/dictation/snippets';

let scratchPrev = new Int32Array(64);
let scratchCurr = new Int32Array(64);

function distance(a: string, b: string): number {
  if (a === b) return 0;
  const cols = b.length + 1;
  if (scratchPrev.length < cols) {
    scratchPrev = new Int32Array(cols);
    scratchCurr = new Int32Array(cols);
  }
  for (let j = 0; j < cols; j++) scratchPrev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    scratchCurr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const sub = scratchPrev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      const del = scratchPrev[j] + 1;
      const ins = scratchCurr[j - 1] + 1;
      scratchCurr[j] = Math.min(del, ins, sub);
    }
    const swap = scratchPrev;
    scratchPrev = scratchCurr;
    scratchCurr = swap;
  }
  return scratchPrev[b.length];
}

export type WordSearch = {
  /** A word spelled exactly as typed (any case): no Add row then. */
  exact: DictionaryEntry | null;
  /** Words containing the query or a near spelling of it, closest first. */
  matches: DictionaryEntry[];
};

/**
 * C5: what the search shows. "Synty" finds "Synthesia" (contains) and "Sintra" (near), so
 * someone checking a spelling sees what is close to it.
 */
export function searchWords(entries: DictionaryEntry[], query: string): WordSearch {
  const q = query.trim().toLowerCase();
  if (!q) return { exact: null, matches: [] };
  let exact: DictionaryEntry | null = null;
  const scored: { entry: DictionaryEntry; score: number }[] = [];
  const allowNear = q.length >= 3;
  const headLen = Math.max(q.length, 3);
  const maxNear = Math.max(1, Math.floor(q.length * 0.4));
  for (const entry of entries) {
    const word = entry.word.toLowerCase();
    if (exact === null && word === q) {
      exact = entry;
      continue;
    }
    if (word.includes(q)) {
      scored.push({ entry, score: word.startsWith(q) ? 0 : 1 });
      continue;
    }
    if (!allowNear) continue;
    // Compare against the start of the word, so a short query can match a longer word.
    const near = distance(word.slice(0, headLen), q);
    if (near <= maxNear) scored.push({ entry, score: 2 + near });
  }
  scored.sort((a, b) => a.score - b.score || a.entry.word.localeCompare(b.entry.word));
  return { exact, matches: scored.map((item) => item.entry) };
}

export function searchSnippets(snippets: Snippet[], query: string): Snippet[] {
  const q = query.trim().toLowerCase();
  if (!q) return snippets;
  return snippets.filter(
    (snippet) =>
      snippet.trigger.toLowerCase().includes(q) || snippet.replacement.toLowerCase().includes(q),
  );
}

/** "Your words": newest first; words with no date (old rows) after, A to Z. */
export function sortWords(entries: DictionaryEntry[]): DictionaryEntry[] {
  return [...entries].sort((a, b) => {
    if (a.addedAt != null && b.addedAt != null) return b.addedAt - a.addedAt;
    if (a.addedAt != null) return -1;
    if (b.addedAt != null) return 1;
    return a.word.localeCompare(b.word, undefined, { sensitivity: 'base' });
  });
}

/** The comma list split into words, without empties or repeats (case-insensitive). */
export function splitWords(input: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of input.split(',')) {
    const word = raw.trim();
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    words.push(word);
  }
  return words;
}
