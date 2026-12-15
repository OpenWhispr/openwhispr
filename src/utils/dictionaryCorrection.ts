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
function matchScore(key: string, count: number, entry: Entry, phonetic: boolean): number | null {
  if (key === entry.key) return 0;
  const length = Math.max(key.length, entry.key.length);
  if (Math.abs(key.length - entry.key.length) > Math.max(2, length * 0.25)) return null;
  if (count === 1 && isInflection(key, entry.key)) return null;

  const distance = editDistance(key, entry.key) / length;
  const code = phonetic ? fullSoundex(key) : null;
  const soundsAlike = code !== null && code === fullSoundex(entry.key);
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

/**
 * Replaces misheard dictionary words in `text` with their dictionary spelling.
 * `language` is the spoken language, or undefined/"auto" when unknown: Soundex
 * describes English sounds, so any other language matches on spelling alone.
 */
export function correctDictionaryWords(
  text: string,
  dictionary: readonly string[],
  language?: string | null
): string {
  const entries: Entry[] = [];
  for (const raw of dictionary) {
    const word = raw.trim();
    const key = matchKey(word);
    if (key && key.length <= MAX_KEY_LENGTH) {
      entries.push({ word, key, wordCount: word.split(/\s+/).length });
    }
  }
  if (!text || entries.length === 0) return text;

  const phonetic = !language || language === "auto" || /^en\b/i.test(language);
  // Odd items are the whitespace between words, which is kept as it was.
  const parts = text.split(/(\s+)/);
  const tokens = parts.map((part, i) => (i % 2 === 0 ? toToken(part) : null));
  let output = "";

  for (let i = 0; i < parts.length;) {
    const first = tokens[i];
    let best: { score: number; entry: Entry; last: number } | null = null;

    if (first?.key) {
      let key = "";
      for (let count = 1; count <= MAX_NGRAM; count++) {
        const last = i + (count - 1) * 2;
        const token = tokens[last];
        if (!token?.key || (count > 1 && token.prefix)) break;
        key += token.key;
        if (key.length > MAX_KEY_LENGTH) break;
        for (const entry of entries) {
          const score = matchScore(key, count, entry, phonetic);
          if (score !== null && (best === null || score < best.score)) {
            best = { score, entry, last };
          }
        }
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
