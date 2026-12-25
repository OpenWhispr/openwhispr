const TOKEN_COVERAGE_THRESHOLD = 0.6;
const TOKEN_SEQUENCE_THRESHOLD = 0.6;
const MIN_TOKENS_FOR_OVERLAP = 3;
const MEANINGFUL_TOKEN_COVERAGE_THRESHOLD = 0.55;
const MEANINGFUL_TOKEN_SEQUENCE_THRESHOLD = 0.55;
const MIN_MEANINGFUL_TOKENS_FOR_OVERLAP = 4;
const MIN_SINGLE_TOKEN_CONTAINMENT_LENGTH = 5;
const MIN_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO = 4;
const MIN_WORDS_FOR_VERBATIM_BLEED_TAIL = 3;
const MIN_MEANINGFUL_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO = 2;
const MIN_TOKENS_FOR_PARTIAL_RUN_OVERLAP = 4;
const UNFLAGGED_SYSTEM_ECHO_SEQUENCE_THRESHOLD = 0.8;
const UNFLAGGED_SYSTEM_ECHO_MAX_SPAN_RATIO = 1.5;

const LOW_SIGNAL_TOKENS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "but",
  "by",
  "d",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "here",
  "his",
  "how",
  "i",
  "if",
  "in",
  "is",
  "it",
  "ll",
  "m",
  "me",
  "my",
  "of",
  "on",
  "or",
  "our",
  "out",
  "re",
  "s",
  "she",
  "so",
  "t",
  "that",
  "the",
  "their",
  "them",
  "there",
  "these",
  "they",
  "this",
  "those",
  "to",
  "ve",
  "was",
  "we",
  "well",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "without",
  "you",
  "your",
]);

const normalizeTranscriptText = (text) =>
  String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const longestCommonTokenSubsequence = (a, b) => {
  const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));

  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  return dp[a.length][b.length];
};

const countCommonTokens = (a, b) => {
  const counts = new Map();
  let common = 0;

  for (const token of a) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }

  for (const token of b) {
    const remaining = counts.get(token) || 0;
    if (remaining <= 0) continue;
    counts.set(token, remaining - 1);
    common += 1;
  }

  return common;
};

const toMeaningfulTokens = (text) =>
  text
    .split(" ")
    .filter(Boolean)
    .filter((token) => token.length > 1 && !LOW_SIGNAL_TOKENS.has(token));

const NO_SPACE_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]/u;
const MIN_NO_SPACE_CONTAINMENT_CHARS = 3;
const MIN_BOUNDARY_PREFIX_CHARS = 3;

const hasNoSpaceScriptOverlap = (normalizedA, normalizedB) => {
  if (!NO_SPACE_SCRIPT_RE.test(normalizedA) || !NO_SPACE_SCRIPT_RE.test(normalizedB)) {
    return false;
  }
  const compactA = normalizedA.replace(/\s+/g, "");
  const compactB = normalizedB.replace(/\s+/g, "");
  const shorter = compactA.length <= compactB.length ? compactA : compactB;
  const longer = compactA.length <= compactB.length ? compactB : compactA;
  return shorter.length >= MIN_NO_SPACE_CONTAINMENT_CHARS && longer.includes(shorter);
};

const containsTokenSequence = (haystack, needle, { allowTrailingPrefix = false } = {}) => {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  if (needle.length === 1) {
    if (needle[0].length < MIN_SINGLE_TOKEN_CONTAINMENT_LENGTH) return false;
    if (LOW_SIGNAL_TOKENS.has(needle[0])) return false;
    return haystack.includes(needle[0]);
  }

  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let matched = true;
    for (let j = 0; j < needle.length; j += 1) {
      const h = haystack[i + j];
      const n = needle[j];
      if (h === n) continue;
      if (
        allowTrailingPrefix &&
        j === needle.length - 1 &&
        n.length >= MIN_BOUNDARY_PREFIX_CHARS &&
        h.startsWith(n)
      ) {
        continue;
      }
      matched = false;
      break;
    }
    if (matched) return true;
  }

  return false;
};

const hasTokenSequenceOverlap = (tokensA, tokensB, options) =>
  containsTokenSequence(tokensA, tokensB, options) ||
  containsTokenSequence(tokensB, tokensA, options);

const transcriptsOverlap = (a, b) => {
  const normalizedA = typeof a === "string" ? normalizeTranscriptText(a) : a;
  const normalizedB = typeof b === "string" ? normalizeTranscriptText(b) : b;
  if (!normalizedA || !normalizedB) return false;
  if (normalizedA === normalizedB) return true;
  if (hasNoSpaceScriptOverlap(normalizedA, normalizedB)) return true;

  const tokensA = normalizedA.split(" ");
  const tokensB = normalizedB.split(" ");
  if (hasTokenSequenceOverlap(tokensA, tokensB)) return true;

  const shorter = Math.min(tokensA.length, tokensB.length);
  if (shorter < MIN_TOKENS_FOR_OVERLAP) return false;

  const common = countCommonTokens(tokensA, tokensB);
  if (common / shorter >= TOKEN_COVERAGE_THRESHOLD) {
    return true;
  }

  const sequence = longestCommonTokenSubsequence(tokensA, tokensB);
  return sequence / shorter >= TOKEN_SEQUENCE_THRESHOLD;
};

const transcriptsLooselyOverlap = (a, b) => {
  const normalizedA = typeof a === "string" ? normalizeTranscriptText(a) : a;
  const normalizedB = typeof b === "string" ? normalizeTranscriptText(b) : b;
  if (!normalizedA || !normalizedB) return false;
  if (normalizedA === normalizedB) return true;
  if (hasNoSpaceScriptOverlap(normalizedA, normalizedB)) return true;

  const rawTokensA = normalizedA.split(" ");
  const rawTokensB = normalizedB.split(" ");
  if (hasTokenSequenceOverlap(rawTokensA, rawTokensB, { allowTrailingPrefix: true })) return true;

  const tokensA = toMeaningfulTokens(normalizedA);
  const tokensB = toMeaningfulTokens(normalizedB);
  const shorter = Math.min(tokensA.length, tokensB.length);
  if (shorter < MIN_MEANINGFUL_TOKENS_FOR_OVERLAP) return false;

  const common = countCommonTokens(tokensA, tokensB);
  if (common / shorter >= MEANINGFUL_TOKEN_COVERAGE_THRESHOLD) {
    return true;
  }

  const sequence = longestCommonTokenSubsequence(tokensA, tokensB);
  return sequence / shorter >= MEANINGFUL_TOKEN_SEQUENCE_THRESHOLD;
};

const resolveSegmentInterval = (seg) => {
  if (seg.timestamp == null) return null;
  const start = seg.timestamp;
  let end = start;
  if (seg.endTimestamp != null && seg.endTimestamp >= start) {
    end = seg.endTimestamp;
  } else if (seg.committedAt != null && start > 1e9 && seg.committedAt >= start) {
    end = seg.committedAt;
  }
  return { start, end };
};

const intervalGap = (startA, endA, startB, endB) => Math.max(0, startA - endB, startB - endA);

const buildMergedCandidates = ({
  segments,
  timestamp,
  endTimestamp = null,
  windowMs,
  mergeLimit,
  extraSegment = null,
}) => {
  const targetEnd =
    timestamp != null && endTimestamp != null && endTimestamp >= timestamp
      ? endTimestamp
      : timestamp;
  const nearby = segments.filter((seg) => {
    if (!seg.text) return false;
    if (seg.timestamp == null || timestamp == null) return true;
    const range = resolveSegmentInterval(seg);
    return intervalGap(range.start, range.end, timestamp, targetEnd) <= windowMs;
  });

  if (extraSegment?.text) {
    nearby.push({
      text: extraSegment.text,
      timestamp: extraSegment.timestamp ?? timestamp ?? Date.now(),
      ...(extraSegment.endTimestamp != null ? { endTimestamp: extraSegment.endTimestamp } : {}),
    });
  }

  nearby.sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0));

  const texts = new Set();
  for (let start = 0; start < nearby.length; start += 1) {
    let merged = "";
    for (let end = start; end < nearby.length && end < start + mergeLimit; end += 1) {
      merged += `${merged ? " " : ""}${nearby[end].text}`;
      texts.add(merged);
    }
  }

  return [...texts];
};

const hasMultiWordEchoPhrase = (text, { allowThreeWordVerbatim = false } = {}) => {
  const normalized = normalizeTranscriptText(text);
  const tokens = normalized.split(" ").filter(Boolean);
  if (tokens.length >= MIN_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO) {
    return true;
  }
  if (allowThreeWordVerbatim && tokens.length >= MIN_WORDS_FOR_VERBATIM_BLEED_TAIL) {
    return toMeaningfulTokens(normalized).length >= MIN_MEANINGFUL_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO;
  }
  return false;
};

// The match for a mic line the audio layer did not flag: with no waveform evidence, it is
// speaker bleed only when nearly all of its words (and meaningful words) appear in order
// within one bounded local span of what the system said. Global LCS across merged turns
// would match scattered stopwords in ordinary headphone replies.
const transcriptEchoesSystem = (micText, systemText, { allowThreeWordVerbatim = false } = {}) => {
  const normalizedMic = normalizeTranscriptText(micText);
  const normalizedSystem = normalizeTranscriptText(systemText);
  const micTokens = normalizedMic.split(" ").filter(Boolean);
  const systemTokens = normalizedSystem.split(" ").filter(Boolean);
  const micMeaningful = toMeaningfulTokens(normalizedMic);
  if (micMeaningful.length < MIN_MEANINGFUL_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO) {
    return false;
  }
  if (
    allowThreeWordVerbatim &&
    micTokens.length === MIN_WORDS_FOR_VERBATIM_BLEED_TAIL &&
    systemTokens.length >= MIN_WORDS_FOR_VERBATIM_BLEED_TAIL
  ) {
    return containsTokenSequence(systemTokens, micTokens);
  }
  if (
    micTokens.length < MIN_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO ||
    systemTokens.length < MIN_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO
  ) {
    return false;
  }
  const micTokenSet = new Set(micTokens);
  const maxSpan = Math.max(
    micTokens.length,
    Math.ceil(micTokens.length * UNFLAGGED_SYSTEM_ECHO_MAX_SPAN_RATIO)
  );
  const lastStart = Math.max(
    0,
    systemTokens.length - Math.ceil(micTokens.length * UNFLAGGED_SYSTEM_ECHO_SEQUENCE_THRESHOLD)
  );
  for (let start = 0; start <= lastStart; start += 1) {
    if (!micTokenSet.has(systemTokens[start])) continue;
    const windowTokens = systemTokens.slice(start, start + maxSpan);
    if (
      longestCommonTokenSubsequence(micTokens, windowTokens) / micTokens.length <
      UNFLAGGED_SYSTEM_ECHO_SEQUENCE_THRESHOLD
    ) {
      continue;
    }
    const windowMeaningful = windowTokens.filter(
      (token) => token.length > 1 && !LOW_SIGNAL_TOKENS.has(token)
    );
    if (
      windowMeaningful.length >= MIN_MEANINGFUL_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO &&
      longestCommonTokenSubsequence(micMeaningful, windowMeaningful) / micMeaningful.length >=
        UNFLAGGED_SYSTEM_ECHO_SEQUENCE_THRESHOLD
    ) {
      return true;
    }
  }
  return false;
};

const hasSharedContiguousPhrase = (tokensA, tokensB) => {
  if (
    tokensA.length < MIN_TOKENS_FOR_PARTIAL_RUN_OVERLAP ||
    tokensB.length < MIN_TOKENS_FOR_PARTIAL_RUN_OVERLAP
  ) {
    return false;
  }
  for (let i = 0; i <= tokensA.length - MIN_TOKENS_FOR_PARTIAL_RUN_OVERLAP; i += 1) {
    const slice = tokensA.slice(i, i + MIN_TOKENS_FOR_PARTIAL_RUN_OVERLAP);
    const meaningfulCount = slice.filter(
      (token) => token.length > 1 && !LOW_SIGNAL_TOKENS.has(token)
    ).length;
    if (meaningfulCount < MIN_MEANINGFUL_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO) {
      continue;
    }
    if (containsTokenSequence(tokensB, slice)) {
      return true;
    }
  }
  return false;
};

// Ephemeral live-partial echo check: suppresses duplicate mic previews while the
// system stream is actively transcribing the same words, without dropping finals.
const transcriptPartialEchoesSystem = (micPartial, systemText, { recentBleed = false } = {}) => {
  const normalizedMic = normalizeTranscriptText(micPartial);
  const normalizedSystem = normalizeTranscriptText(systemText);
  if (!normalizedMic || !normalizedSystem) return false;
  if (hasNoSpaceScriptOverlap(normalizedMic, normalizedSystem)) return true;

  const micTokens = normalizedMic.split(" ").filter(Boolean);
  const systemTokens = normalizedSystem.split(" ").filter(Boolean);
  if (micTokens.length >= MIN_WORDS_FOR_UNFLAGGED_SYSTEM_ECHO) {
    if (containsTokenSequence(systemTokens, micTokens, { allowTrailingPrefix: true })) {
      return true;
    }
    if (transcriptEchoesSystem(normalizedMic, normalizedSystem)) {
      return true;
    }
    if (hasSharedContiguousPhrase(micTokens, systemTokens)) {
      return true;
    }
  }
  if (recentBleed && micTokens.length >= 2) {
    const micMeaningful = toMeaningfulTokens(normalizedMic);
    if (
      micMeaningful.length >= 1 &&
      containsTokenSequence(systemTokens, micTokens, { allowTrailingPrefix: true })
    ) {
      return true;
    }
  }
  return false;
};

module.exports = {
  transcriptsOverlap,
  transcriptsLooselyOverlap,
  buildMergedCandidates,
  hasMultiWordEchoPhrase,
  transcriptEchoesSystem,
  transcriptPartialEchoesSystem,
};
