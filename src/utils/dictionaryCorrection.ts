// Local sherpa-onnx models mostly decode without the dictionary, so a name they
// mishear stays wrong unless AI cleanup runs (#3117). This replaces words that
// are nearly spelled like a dictionary entry, or sound like one in English.

const MAX_NGRAM = 3;
const MAX_KEY_LENGTH = 50;
// Share of characters that may differ. At 0.2 ordinary words start to match.
const MAX_DISTANCE = 0.18;
// Words with the same Soundex code may differ more, but not freely: "proceed"
// and "Parakeet" share one too.
const MAX_PHONETIC_DISTANCE = 0.3;
// In a short word the first letter carries too much: "phone" is not "iPhone".
const MIN_LENGTH_FOR_NEW_INITIAL = 8;

interface Entry {
  word: string;
  key: string;
  wordCount: number;
  soundex: string | null;
  letters: Uint8Array;
}

/** A stretch of the transcript, as character offsets, that must stay as spoken. */
export interface ProtectedRange {
  start: number;
  end: number;
}

interface Token {
  prefix: string;
  core: string;
  suffix: string;
  key: string;
}

/** Letters and digits only, lowercased, without accents. Empty for non-Latin scripts. */
function matchKey(text: string): string {
  const key = text
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
  return /^[a-zß-ÿœø0-9]+$/.test(key) ? key : "";
}

const SOUNDEX_CODES: Record<string, string> = {};
for (const [letters, code] of [
  ["bfpv", "1"],
  ["cgjkqsxz", "2"],
  ["dt", "3"],
  ["l", "4"],
  ["mn", "5"],
  ["r", "6"],
]) {
  for (const letter of letters) SOUNDEX_CODES[letter] = code;
}

// null unless the code has all three digits: a padded one says too little about
// the sound ("next" and "Nuxt" are both N230).
function fullSoundex(key: string): string | null {
  if (!/^[a-z]+$/.test(key)) return null;
  let code = key[0];
  let previous = SOUNDEX_CODES[key[0]] ?? "";
  for (const letter of key.slice(1)) {
    const digit = SOUNDEX_CODES[letter] ?? "";
    if (digit && digit !== previous) code += digit;
    if (code.length === 4) return code;
    if (letter !== "h" && letter !== "w") previous = digit;
  }
  return null;
}

// Counts of a-z, 0-9 and everything else. Two keys can't be closer than their
// counts are, which rules out most of a large dictionary without the full
// edit distance.
const LETTER_BINS = 37;
function letterCounts(key: string): Uint8Array {
  const counts = new Uint8Array(LETTER_BINS);
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if (code >= 97 && code <= 122) counts[code - 97]++;
    else if (code >= 48 && code <= 57) counts[code - 22]++;
    else counts[36]++;
  }
  return counts;
}

function minimumEdits(a: Uint8Array, b: Uint8Array): number {
  let extra = 0;
  let missing = 0;
  for (let i = 0; i < LETTER_BINS; i++) {
    const difference = a[i] - b[i];
    if (difference > 0) extra += difference;
    else missing -= difference;
  }
  return Math.max(extra, missing);
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

// "parakeets" for the entry "Parakeet" is an inflection, not a misspelling.
function isInflection(a: string, b: string): boolean {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.startsWith(short) && /^(?:s|es|d|ed|r|er|ly)$/.test(long.slice(short.length));
}

/** How far the spoken words are from the entry, or null when they don't match. */
function matchScore(
  key: string,
  count: number,
  letters: Uint8Array,
  soundex: string | null,
  entry: Entry
): number | null {
  if (key === entry.key) return 0;
  const length = Math.max(key.length, entry.key.length);
  if (Math.abs(key.length - entry.key.length) > Math.max(2, length * 0.25)) return null;
  if (minimumEdits(letters, entry.letters) >= length * MAX_PHONETIC_DISTANCE) return null;
  if (count === 1 && isInflection(key, entry.key)) return null;

  const distance = editDistance(key, entry.key) / length;
  const soundsAlike = soundex !== null && soundex === entry.soundex;
  // Joining or splitting words on spelling alone turns "open a file" into "OpenAI file".
  if (count !== entry.wordCount && !soundsAlike) return null;

  if (key[0] !== entry.key[0] && length < MIN_LENGTH_FOR_NEW_INITIAL) return null;
  return distance < (soundsAlike ? MAX_PHONETIC_DISTANCE : MAX_DISTANCE) ? distance : null;
}

function toToken(text: string): Token {
  const [, prefix, rest] = /^([^\p{L}\p{N}]*)(.*)$/su.exec(text)!;
  const [, core, suffix] = /^(.*?)((?:['’]s)?[^\p{L}\p{N}]*)$/su.exec(rest)!;
  return { prefix, core, suffix, key: matchKey(core) };
}

// The dictionary decides the spelling; only an all-lowercase entry takes the
// capital that opens a sentence.
function withSentenceCase(word: string, spoken: string): string {
  return word === word.toLowerCase() && /^\p{Lu}/u.test(spoken)
    ? word.charAt(0).toUpperCase() + word.slice(1)
    : word;
}

// "C++", "C#" and ".NET" keep their symbols only in the entry: the key is the
// bare letters, so matching on it would turn every "C" into "C++".
const PLAIN_EDGES = /^[\p{L}\p{N}](?:.*[\p{L}\p{N}])?$/su;

/**
 * Replaces misheard dictionary words in `text` with their dictionary spelling.
 * `language` is the spoken language, or undefined/"auto" when unknown: Soundex
 * describes English sounds, so any other language matches on spelling alone.
 * Words inside `protectedRanges` (snippet triggers) are left as spoken.
 */
export function correctDictionaryWords(
  text: string,
  dictionary: readonly string[],
  language?: string | null,
  protectedRanges: readonly ProtectedRange[] = []
): string {
  const phonetic = !language || language === "auto" || /^en\b/i.test(language);
  const entries: Entry[] = [];
  for (const raw of dictionary) {
    const word = raw.trim();
    const key = matchKey(word);
    if (key && key.length <= MAX_KEY_LENGTH && PLAIN_EDGES.test(word)) {
      entries.push({
        word,
        key,
        wordCount: word.split(/\s+/).length,
        soundex: phonetic ? fullSoundex(key) : null,
        letters: letterCounts(key),
      });
    }
  }
  if (!text || entries.length === 0) return text;
  const exactKeys = new Set(entries.map((entry) => entry.key));
  const byLength = new Map<number, Entry[]>();
  for (const entry of entries) {
    const group = byLength.get(entry.key.length);
    if (group) group.push(entry);
    else byLength.set(entry.key.length, [entry]);
  }

  // Odd items are the whitespace between words, which is kept as it was.
  const parts = text.split(/(\s+)/);
  let offset = 0;
  const tokens = parts.map((part, i) => {
    const start = offset;
    offset += part.length;
    if (i % 2 === 1) return null;
    const token = toToken(part);
    if (protectedRanges.some((range) => range.start < offset && range.end > start)) token.key = "";
    return token;
  });

  // A long dictation repeats most of its words, so each spelling is matched once.
  const matches = new Map<string, { score: number; entry: Entry } | null>();
  const bestMatch = (key: string, count: number, hasExactWord: boolean) => {
    const id = `${count}:${hasExactWord ? 1 : 0}:${key}`;
    let match = matches.get(id);
    if (match === undefined) {
      match = null;
      const letters = letterCounts(key);
      const soundex = phonetic ? fullSoundex(key) : null;
      // Only entries of a similar length can match.
      const reach = Math.ceil(key.length / 3) + 2;
      for (
        let length = key.length - reach;
        length <= key.length + reach && match?.score !== 0;
        length++
      ) {
        for (const entry of byLength.get(length) ?? []) {
          const score = matchScore(key, count, letters, soundex, entry);
          // A word already spelled like an entry is right, so it is not a piece
          // of another one: with "Source" saved, "Open Source Code" is not "OpenSauce_Code".
          if (score && hasExactWord && count > 1 && count !== entry.wordCount) continue;
          if (score !== null && (match === null || score < match.score)) match = { score, entry };
        }
      }
      matches.set(id, match);
    }
    return match;
  };

  let output = "";
  for (let i = 0; i < parts.length;) {
    const first = tokens[i];
    let best: { score: number; entry: Entry; last: number } | null = null;

    if (first?.key) {
      let key = "";
      let hasExactWord = false;
      for (let count = 1; count <= MAX_NGRAM; count++) {
        const last = i + (count - 1) * 2;
        const token = tokens[last];
        if (!token?.key || (count > 1 && token.prefix)) break;
        key += token.key;
        if (key.length > MAX_KEY_LENGTH) break;
        hasExactWord ||= exactKeys.has(token.key);
        const match = bestMatch(key, count, hasExactWord);
        if (match && (best === null || match.score < best.score)) best = { ...match, last };
        // Punctuation ends the phrase: "Charge B, then" never joins "then".
        if (token.suffix) break;
      }
    }

    if (first && best) {
      output += first.prefix + withSentenceCase(best.entry.word, first.core);
      output += tokens[best.last]!.suffix;
      i = best.last + 1;
    } else {
      output += parts[i];
      i += 1;
    }
  }
  return output;
}
