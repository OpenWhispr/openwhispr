/**
 * Joins the final segments of one dictation into a single transcript.
 *
 * A streaming provider reports one final per turn, and Chinese speech arrives
 * as many short turns, down to one turn per character when the speaker is slow.
 * Joining those with a space invents gaps between Chinese characters
 * ("現 在 語 音 識 別") that no ASR model produced. Chinese, Japanese and Korean
 * write without word spaces, so adjacent wide characters and wide punctuation
 * are joined directly, while Latin words, acronyms, model names and numbers
 * keep the space a reader expects. Line breaks a segment carries are kept.
 *
 * See #3196.
 */

// Han, kana and Hangul, plus the wide punctuation and symbols that sit beside
// them without a space (、。「」！？, and the fullwidth forms). Fullwidth
// letters and digits are included, since they are wide like their neighbours.
const WIDE_CHAR =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff65]/u;
// Punctuation a Chinese sentence ends on that Latin text also uses. It takes no
// space next to a wide character, and still reads as English punctuation beside
// a Latin one.
const SHARED_PUNCTUATION = /[\u2018\u2019\u201c\u201d\u2026\u2014]/u;

const FIRST_CHAR = /^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S])/;
const LAST_CHAR = /(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S])$/;

function needsSpaceBetween(left, right) {
  // A segment that already ends or starts with whitespace keeps what it has.
  if (/\s$/u.test(left) || /^\s/u.test(right)) return false;

  const before = left.match(LAST_CHAR)?.[0] ?? "";
  const after = right.match(FIRST_CHAR)?.[0] ?? "";
  const beforeWide = WIDE_CHAR.test(before);
  const afterWide = WIDE_CHAR.test(after);
  if (beforeWide && afterWide) return false;
  if (beforeWide && SHARED_PUNCTUATION.test(after)) return false;
  if (afterWide && SHARED_PUNCTUATION.test(before)) return false;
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
