// Pure, side-effect-free guard for cleanup-scope LLM output. Replaces the
// old blanket "1.5x + 60" bound with a scaling growth bound plus a
// language-neutral novelty check, so a chat-tuned model replying to a
// dictated phrase (instead of cleaning it) is rejected regardless of the
// dictation language.

export const CLEANUP_GROWTH_FRACTION = 0.35;
export const CLEANUP_GROWTH_SLACK_CHARS = 24;
export const CLEANUP_MAX_NOVELTY_RATIO = 0.35;
export const CLEANUP_MIN_TOKENS_FOR_NOVELTY = 4;

const normalize = (s) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

// Han, Hiragana, Katakana, Hangul and related blocks: scripts written
// without spaces between words. Without per-character segmentation an
// entire CJK sentence collapses into one token, which would leave the
// novelty check inert for those languages.
const CJK_CHAR = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/u;
const CJK_SEGMENT = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]|[^぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]+/gu;

function tokenize(text) {
  const normalized = normalize(text);
  if (!normalized) return [];
  return normalized.split(" ").flatMap((word) => {
    if (!word) return [];
    if (!CJK_CHAR.test(word)) return [word];
    return word.match(CJK_SEGMENT) || [];
  });
}

/**
 * Decides whether a cleanup LLM's output should be accepted or rejected,
 * given the original (post-unwrap) input text and the (post-unwrap) output.
 * Never throws on well-formed or malformed string/non-string arguments.
 *
 * @param {unknown} input
 * @param {unknown} output
 * @returns {{ accepted: boolean, reason: string|null, metrics: { inputLength: number, outputLength: number, maxAllowedLength: number, noveltyRatio: number } }}
 */
export function evaluateCleanupOutput(input, output) {
  const inputIsUsableString = typeof input === "string" && input.trim().length > 0;

  // Non-string/empty INPUT is a distinct, non-blocking code path: the
  // pipeline has nothing meaningful to compare against, so the output is
  // accepted as-is rather than evaluated further.
  if (!inputIsUsableString) {
    return {
      accepted: true,
      reason: null,
      metrics: {
        inputLength: 0,
        outputLength: typeof output === "string" ? output.trim().length : 0,
        maxAllowedLength: 0,
        noveltyRatio: 0,
      },
    };
  }

  const trimmedInput = input.trim();
  const inputLength = trimmedInput.length;
  const maxAllowedLength =
    inputLength +
    Math.max(CLEANUP_GROWTH_SLACK_CHARS, Math.ceil(inputLength * CLEANUP_GROWTH_FRACTION));

  if (typeof output !== "string" || output.trim().length === 0) {
    return {
      accepted: false,
      reason: "empty_output",
      metrics: {
        inputLength,
        outputLength: 0,
        maxAllowedLength,
        noveltyRatio: 0,
      },
    };
  }

  const trimmedOutput = output.trim();
  const outputLength = trimmedOutput.length;

  if (outputLength <= inputLength) {
    return {
      accepted: true,
      reason: null,
      metrics: { inputLength, outputLength, maxAllowedLength, noveltyRatio: 0 },
    };
  }

  if (outputLength > maxAllowedLength) {
    return {
      accepted: false,
      reason: "growth_exceeds_bound",
      metrics: { inputLength, outputLength, maxAllowedLength, noveltyRatio: 0 },
    };
  }

  const inputTokens = new Set(tokenize(trimmedInput));
  const uniqueOutputTokens = new Set(tokenize(trimmedOutput));

  if (uniqueOutputTokens.size < CLEANUP_MIN_TOKENS_FOR_NOVELTY) {
    return {
      accepted: true,
      reason: null,
      metrics: { inputLength, outputLength, maxAllowedLength, noveltyRatio: 0 },
    };
  }

  let novelCount = 0;
  for (const token of uniqueOutputTokens) {
    if (!inputTokens.has(token)) novelCount++;
  }
  const noveltyRatio = novelCount / uniqueOutputTokens.size;

  if (noveltyRatio > CLEANUP_MAX_NOVELTY_RATIO) {
    return {
      accepted: false,
      reason: "excessive_novel_content",
      metrics: { inputLength, outputLength, maxAllowedLength, noveltyRatio },
    };
  }

  return {
    accepted: true,
    reason: null,
    metrics: { inputLength, outputLength, maxAllowedLength, noveltyRatio },
  };
}
