/**
 * Joins the final segments of one dictation into a single transcript.
 *
 * A streaming provider reports one final per turn, and Chinese speech arrives
 * as many short turns, down to one turn per character when the speaker is slow.
 * Joining those with a space invents gaps between Chinese characters
 * ("現 在 語 音 識 別") that no ASR model produced. Chinese and Japanese write
 * without word spaces, so adjacent unspaced CJK characters and punctuation are
 * joined directly, while Korean (Hangul), Latin words, acronyms, model names,
 * and numbers keep the space a reader expects. Line breaks inside a segment are
 * preserved.
 *
 * See #3196.
 */

// Unspaced scripts (Han, kana) and CJK punctuation (Symbols and Punctuation,
// Fullwidth/Halfwidth Forms, Vertical Forms, Compatibility Forms). Hangul is
// excluded on purpose — Korean separates words and sentences with spaces.
const UNSPACED_CJK_CHAR = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uff65\ufe10-\ufe1f\ufe30-\ufe4f`;
// General Punctuation quotes, dashes, and leaders (“ ” ‘ ’ — ― … ‥) shared by
// Chinese/Japanese and Latin text. They count as CJK only when anchored to a
// CJK character so Latin text like `He said “hi”` keeps its trailing space.
const SHARED_CJK_PUNCTUATION = String.raw`\u2014\u2015\u2018\u2019\u201c\u201d\u2025\u2026`;

export const ENDS_WITH_UNSPACED_CJK = new RegExp(
  `[${UNSPACED_CJK_CHAR}][${SHARED_CJK_PUNCTUATION}]*$`,
  "u"
);
const STARTS_WITH_UNSPACED_CJK = new RegExp(
  `^[${SHARED_CJK_PUNCTUATION}]*[${UNSPACED_CJK_CHAR}]`,
  "u"
);
const ONLY_SHARED_CJK_PUNCTUATION = new RegExp(`^[${SHARED_CJK_PUNCTUATION}]+$`, "u");

function needsSpaceBetween(left, right) {
  // A segment that already ends or starts with whitespace keeps what it has.
  if (/\s$/u.test(left) || /^\s/u.test(right)) return false;

  const leftIsCjk = ENDS_WITH_UNSPACED_CJK.test(left);
  const rightIsCjk = STARTS_WITH_UNSPACED_CJK.test(right);
  if (leftIsCjk && rightIsCjk) return false;
  if (leftIsCjk && ONLY_SHARED_CJK_PUNCTUATION.test(right)) return false;
  if (rightIsCjk && ONLY_SHARED_CJK_PUNCTUATION.test(left)) return false;
  return true;
}

/**
 * @param {Array<string | null | undefined>} segments Final segments in spoken order.
 * @returns {string}
 */
export function joinTranscriptSegments(segments) {
  if (!Array.isArray(segments)) return "";
  let text = "";
  for (const segment of segments) {
    if (typeof segment !== "string" || !segment.trim()) continue;
    if (!text) {
      text = segment;
      continue;
    }
    text += needsSpaceBetween(text, segment) ? ` ${segment}` : segment;
  }
  return text;
}
