// Opening + closing marks models wrap generated titles in despite the prompt,
// across language conventions (”…” is Swedish and Finnish). ’’ is left out:
// both ends can be elisions (’Tis Workin’).
// prettier-ignore
const WRAPPING_PAIRS = new Set([
  '""', "''", "“”", "””", "‘’", "‘'", "'’", "„“", "„”", "‚‘", "‚’", "«»", "»«", "»»", "「」", "『』", "《》",
]);
const WRAPPING_QUOTES = new Set([...WRAPPING_PAIRS].join(""));

// Apostrophe-shaped marks are never stripped one-sided: at a single end they
// are usually part of the word (Workin’, ’Tis the Season), not a wrapper.
const APOSTROPHES = new Set(["'", "‘", "’"]);

const WORD_CHAR = /[\p{L}\p{N}]/u;

const isQuoteMark = (char: string): boolean => WRAPPING_QUOTES.has(char) && !APOSTROPHES.has(char);

const hasQuoteBesides = (text: string, index: number): boolean => {
  for (let i = 0; i < text.length; i += 1) {
    if (i !== index && isQuoteMark(text[i])) return true;
  }
  return false;
};

// Whether the marks at both ends wrap the whole title, rather than belong to
// two quoted phrases (“Alpha” vs “Beta”) or to different styles (“Ship 「v2」).
const isWrapped = (text: string): boolean => {
  const first = text[0];
  const last = text[text.length - 1];
  const inner = text.slice(1, -1).split("");
  const innerMarks = inner.flatMap((char, index) => (isQuoteMark(char) ? [index] : []));
  const isPair = WRAPPING_PAIRS.has(first + last);
  // Ends that don't match ("Weekly standup”) are a sloppy wrapper only when
  // there is no other mark either could belong to.
  if (innerMarks.length === 0) return isPair || (isQuoteMark(first) && isQuoteMark(last));
  if (!isPair) return false;

  // A mark that looks the same on both sides opens before a word and closes after one.
  const firstInner = innerMarks[0];
  const lastInner = innerMarks[innerMarks.length - 1];
  const closesFirst =
    WRAPPING_PAIRS.has(first + inner[firstInner]) &&
    (inner[firstInner] !== first || !WORD_CHAR.test(inner[firstInner + 1] ?? ""));
  const opensLast =
    WRAPPING_PAIRS.has(inner[lastInner] + last) &&
    (inner[lastInner] !== last || !WORD_CHAR.test(inner[lastInner - 1] ?? ""));
  return !(closesFirst && opensLast);
};

function stripWrappingQuotes(text: string): string {
  let cleaned = text.trim();
  while (cleaned.length >= 2 && isWrapped(cleaned)) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // An unterminated wrapper ("Weekly standup) leaves a quote at exactly one
  // end with no counterpart anywhere else in the string; strip it.
  if (cleaned.length > 1) {
    const last = cleaned.length - 1;
    if (isQuoteMark(cleaned[0]) && !hasQuoteBesides(cleaned, 0)) {
      cleaned = cleaned.slice(1).trim();
    } else if (isQuoteMark(cleaned[last]) && !hasQuoteBesides(cleaned, last)) {
      cleaned = cleaned.slice(0, -1).trim();
    }
  }

  return cleaned.length === 1 && WRAPPING_QUOTES.has(cleaned) ? "" : cleaned;
}

export function sanitizeGeneratedTitle(raw: string): string {
  const cleaned = stripWrappingQuotes(raw);
  return cleaned.length < 100 ? cleaned : "";
}
