export type SortKey = "az" | "za" | "newest" | "oldest";

export const SORT_LABEL_KEYS: Record<SortKey, string> = {
  az: "dictionary.shared.sort.az",
  za: "dictionary.shared.sort.za",
  newest: "dictionary.shared.sort.newest",
  oldest: "dictionary.shared.sort.oldest",
};

export interface DictionaryRow {
  key: string;
  word: string;
  // The word's place in the dictionary, which keeps the order words were added.
  addedIndex: number;
}

// One collator for every comparison: localeCompare builds one per call, which
// costs hundreds of milliseconds per keystroke on a large dictionary.
const wordCollator = new Intl.Collator(undefined, { sensitivity: "base" });

// Keyed by the exact spelling: case variants are separate words.
function toRows(words: string[]): DictionaryRow[] {
  return words.map((word, addedIndex) => ({ key: word, word, addedIndex }));
}

// Newest and oldest follow the order words were added to the dictionary.
function sortRows(rows: DictionaryRow[], sort: SortKey): DictionaryRow[] {
  const byWord = (left: DictionaryRow, right: DictionaryRow): number =>
    wordCollator.compare(left.word, right.word);
  if (sort === "az") return [...rows].sort(byWord);
  if (sort === "za") return [...rows].sort((left, right) => byWord(right, left));
  const direction = sort === "newest" ? -1 : 1;
  return [...rows].sort((left, right) => direction * (left.addedIndex - right.addedIndex));
}

// A case-insensitive substring match; run over sorted rows, it keeps their order.
export function filterRows(rows: DictionaryRow[], search: string): DictionaryRow[] {
  const needle = search.trim().toLowerCase();
  return needle ? rows.filter((row) => row.word.toLowerCase().includes(needle)) : rows;
}

export function dictionaryRows(words: string[], sort: SortKey): DictionaryRow[] {
  return sortRows(toRows(words), sort);
}
