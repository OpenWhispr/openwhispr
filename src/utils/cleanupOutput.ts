import logger from "./logger";
import {
  createLexicalMatcher,
  foldCapitalIDot,
  SHARED_WORD_SEGMENTER,
  type LexicalMatcher,
} from "./snippets";

const cleanupLabel =
  /^(?:Cleaned transcript:|\*\*Cleaned transcript:\*\*|\*\*Cleaned transcript\*\*:)$/i;
const LIST_SEPARATOR_GAP =
  /^(?:[\s*"'“”‘’`[\]()]*[,、，،;][\s*"'“”‘’`[\]()]*|[\t ]*\r?\n[\s*\-•"'“”‘’`[\]()]*(?:\d+[.)]\s*)?)$/u;
const DEFAULT_INTERNAL_TOKEN_GAP = /^[\s\-/'’]*$/u;
const LEADING_TOKEN_SIGIL = /^[@/#$]$/;
const TRAILING_TOKEN_SIGILS = /^[+#]+/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

export interface CleanupValidationOptions {
  /**
   * Ordered dictionary lists sent in the cleanup prompt (e.g. personal words
   * and shared team words), used to detect prompt-copy hallucinations.
   */
  dictionaryLists?: ReadonlyArray<readonly string[]>;
}

interface IndexedToken {
  token: string;
  start: number;
  end: number;
}

function comparisonTokens(text: string): string[] {
  // Keep contractions as one word when punctuation is discarded.
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]/gu, "")
    .replace(/\p{P}/gu, " ");
  return Array.from(SHARED_WORD_SEGMENTER.segment(normalized))
    .filter((segment) => segment.isWordLike)
    .map((segment) => segment.segment);
}

function indexedTokens(text: string): IndexedToken[] {
  const result: IndexedToken[] = [];
  for (const segment of SHARED_WORD_SEGMENTER.segment(text)) {
    if (!segment.isWordLike) continue;
    let start = segment.index;
    let end = segment.index + segment.segment.length;
    let rawSeg = segment.segment;
    // Keep leading sigils (@alice, #general, /review, $NVDA) attached when not
    // preceded by a word character so they stay distinct and don't break gaps.
    if (
      start > 0 &&
      LEADING_TOKEN_SIGIL.test(text[start - 1]) &&
      (start === 1 || !WORD_CHAR_RE.test(text[start - 2]))
    ) {
      rawSeg = text[start - 1] + rawSeg;
      start -= 1;
    }
    // Keep trailing language/tech sigils (C++, C#, F#) attached to their token
    // so they stay distinct and don't break list-separator detection.
    const trailing = TRAILING_TOKEN_SIGILS.exec(text.slice(end));
    if (trailing) {
      rawSeg += trailing[0];
      end += trailing[0].length;
    }
    const token = foldCapitalIDot(rawSeg.normalize("NFKC")).toLowerCase().replace(/['’]/gu, "");
    if (!token) continue;
    result.push({ token, start, end });
  }
  return result;
}

// Normalizes the separator between adjacent tokens inside a multi-token entry
// so punctuated entries ("Dr. Smith", "AT&T", "U.S.A.", "foo–bar") match their
// own punctuation without allowing plain entries ("Open Source") to cross `. `.
function normalizeInternalGap(gap: string): string {
  return gap.replace(/\s+/gu, " ").trim();
}

// Checks whether the anchor-aligned output slice containing a dictionary run
// actually added words/content compared to the replaced spoken span in rawText.
// Legitimate 1-for-1 phonetic or verbalized repairs of adjacent dictionary terms
// ("ana beyorn cheedy" -> "Anna, Björn, Chidi", "q three, q four" -> "Q3, Q4",
// "node dot js, next dot js" -> "Node.js, Next.js") do not grow the span, while
// prompt-copy leaks inject net-new words/characters.
function hasGrowthAroundRun(
  rawTokens: readonly IndexedToken[],
  outTokens: readonly IndexedToken[],
  runStart: number,
  runEnd: number
): boolean {
  const findNearestBigram = (
    tokA: string,
    tokB: string,
    minIdx: number,
    maxIdx: number,
    targetIdx: number
  ): number => {
    let best = -1;
    let bestDist = Infinity;
    const limit = Math.min(maxIdx, rawTokens.length - 2);
    for (let i = Math.max(0, minIdx); i <= limit; i++) {
      if (rawTokens[i].token === tokA && rawTokens[i + 1].token === tokB) {
        const dist = Math.abs(i - targetIdx);
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
    }
    return best;
  };

  const findNearestToken = (
    tok: string,
    minIdx: number,
    maxIdx: number,
    targetIdx: number
  ): number => {
    let best = -1;
    let bestDist = Infinity;
    const limit = Math.min(maxIdx, rawTokens.length - 1);
    for (let i = Math.max(0, minIdx); i <= limit; i++) {
      if (rawTokens[i].token === tok) {
        const dist = Math.abs(i - targetIdx);
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
    }
    return best;
  };

  // Locate nearest left anchor in rawTokens before runStart.
  let outSpanStart = 0;
  let rawSpanStart = 0;
  if (runStart > 0 && rawTokens.length > 0) {
    const leftLimit = Math.max(0, runStart - 12);
    for (let l = runStart - 1; l >= leftLimit; l--) {
      if (l > 0) {
        const bi = findNearestBigram(
          outTokens[l - 1].token,
          outTokens[l].token,
          0,
          rawTokens.length - 2,
          l - 1
        );
        if (bi !== -1) {
          outSpanStart = l + 1;
          rawSpanStart = bi + 2;
          break;
        }
      }
      const single = findNearestToken(outTokens[l].token, 0, rawTokens.length - 1, l);
      if (single !== -1) {
        outSpanStart = l + 1;
        rawSpanStart = single + 1;
        break;
      }
    }
  }

  // Locate nearest right anchor in rawTokens at or after rawSpanStart.
  let outSpanEnd = outTokens.length;
  let rawSpanEnd = rawTokens.length;
  if (runEnd < outTokens.length && rawSpanStart < rawTokens.length) {
    const rightLimit = Math.min(outTokens.length - 1, runEnd + 11);
    const expectedRawEnd = rawSpanStart + (runEnd - outSpanStart);
    for (let r = runEnd; r <= rightLimit; r++) {
      if (r + 1 < outTokens.length) {
        const bi = findNearestBigram(
          outTokens[r].token,
          outTokens[r + 1].token,
          rawSpanStart,
          rawTokens.length - 2,
          expectedRawEnd
        );
        if (bi !== -1) {
          outSpanEnd = r;
          rawSpanEnd = bi;
          break;
        }
      }
      const single = findNearestToken(
        outTokens[r].token,
        rawSpanStart,
        rawTokens.length - 1,
        expectedRawEnd
      );
      if (single !== -1) {
        outSpanEnd = r;
        rawSpanEnd = single;
        break;
      }
    }
  }

  const outCount = Math.max(0, outSpanEnd - outSpanStart);
  const rawCount = Math.max(0, rawSpanEnd - rawSpanStart);
  let outChars = 0;
  for (let i = outSpanStart; i < outSpanEnd; i++) outChars += outTokens[i].token.length;
  let rawChars = 0;
  for (let i = rawSpanStart; i < rawSpanEnd; i++) rawChars += rawTokens[i].token.length;

  return (
    outCount >= rawCount + 2 ||
    (outCount > rawCount && (outChars >= rawChars + 6 || outChars >= Math.ceil(rawChars * 2))) ||
    (outChars >= rawChars + 12 && outChars >= Math.ceil(rawChars * 1.5))
  );
}

// Rejects prompt-copy hallucinations where the cleanup model copies a
// consecutive list-separated run of >=2 dictionary entries in prompt order,
// at least 2 copied entries have no plausible match in the raw transcript, and
// the aligned span actually grew beyond the spoken words it replaced.
function containsUngroundedDictionaryRun(
  rawText: string,
  output: string,
  dictionaryLists?: ReadonlyArray<readonly string[]>
): boolean {
  if (!dictionaryLists?.length) return false;
  const outTokens = indexedTokens(output);
  if (outTokens.length < 2) return false;

  let rawMatcher: LexicalMatcher | null = null;
  let rawTokensCache: IndexedToken[] | null = null;
  const groundedCache = new Map<string, boolean>();
  const isGrounded = (entry: string): boolean => {
    const cached = groundedCache.get(entry);
    if (cached !== undefined) return cached;
    rawMatcher ??= createLexicalMatcher(rawText);
    const result = rawMatcher.hasMatch(entry);
    groundedCache.set(entry, result);
    return result;
  };

  for (const list of dictionaryLists) {
    if (!Array.isArray(list) || list.length < 2) continue;
    const entries: Array<{
      raw: string;
      tokens: string[];
      internalGaps: string[];
      trailingPunct: string;
    }> = [];
    for (const item of list) {
      if (typeof item !== "string") continue;
      const itemTokens = indexedTokens(item);
      if (itemTokens.length === 0) continue;
      const tokens = itemTokens.map((t) => t.token);
      const prev = entries[entries.length - 1];
      if (
        prev &&
        prev.tokens.length === tokens.length &&
        prev.tokens.every((t, i) => t === tokens[i])
      ) {
        continue;
      }
      const internalGaps: string[] = [];
      for (let i = 1; i < itemTokens.length; i++) {
        internalGaps.push(
          normalizeInternalGap(item.slice(itemTokens[i - 1].end, itemTokens[i].start))
        );
      }
      const trailingPunct = item.slice(itemTokens[itemTokens.length - 1].end).trim();
      entries.push({ raw: item, tokens, internalGaps, trailingPunct });
    }
    if (entries.length < 2) continue;

    // Index entries by their exact normalized token sequence (capped at 12
    // tokens) so lookup at each output position is bounded O(maxKeyLen) even
    // for pathological dictionaries sharing common prefixes.
    const MAX_INDEX_KEY_TOKENS = 12;
    const entriesByKey = new Map<string, number[]>();
    let maxKeyLen = 1;
    for (let i = 0; i < entries.length - 1; i++) {
      const toks = entries[i].tokens;
      const keyLen = Math.min(toks.length, MAX_INDEX_KEY_TOKENS);
      if (keyLen > maxKeyLen) maxKeyLen = keyLen;
      const key = keyLen === 1 ? toks[0] : toks.slice(0, keyLen).join("\0");
      const bucket = entriesByKey.get(key);
      if (bucket) bucket.push(i);
      else entriesByKey.set(key, [i]);
    }

    const matchesAt = (
      pos: number,
      entry: { tokens: string[]; internalGaps: string[] }
    ): boolean => {
      if (pos + entry.tokens.length > outTokens.length) return false;
      for (let i = 0; i < entry.tokens.length; i++) {
        if (outTokens[pos + i].token !== entry.tokens[i]) return false;
        if (i > 0) {
          const internalGap = output.slice(outTokens[pos + i - 1].end, outTokens[pos + i].start);
          const expectedGap = entry.internalGaps[i - 1];
          if (
            !DEFAULT_INTERNAL_TOKEN_GAP.test(internalGap) &&
            (!expectedGap || normalizeInternalGap(internalGap) !== expectedGap)
          ) {
            return false;
          }
        }
      }
      return true;
    };

    const visitedStart = new Set<string>();
    for (let pos = 0; pos < outTokens.length; pos++) {
      const limit = Math.min(maxKeyLen, outTokens.length - pos);
      let lookupKey = "";
      for (let len = 1; len <= limit; len++) {
        lookupKey =
          len === 1 ? outTokens[pos].token : `${lookupKey}\0${outTokens[pos + len - 1].token}`;
        const candidates = entriesByKey.get(lookupKey);
        if (!candidates) continue;
        for (const startEntry of candidates) {
          const key = `${pos}:${startEntry}`;
          if (visitedStart.has(key)) continue;
          if (!matchesAt(pos, entries[startEntry])) continue;

          let cursor = pos + entries[startEntry].tokens.length;
          let endEntry = startEntry;
          const matchedPositions: Array<[number, number]> = [[pos, startEntry]];
          while (endEntry + 1 < entries.length) {
            const next = entries[endEntry + 1];
            if (cursor >= outTokens.length) break;
            let gap = output.slice(outTokens[cursor - 1].end, outTokens[cursor].start);
            const trailingPunct = entries[endEntry].trailingPunct;
            if (trailingPunct && gap.startsWith(trailingPunct)) {
              gap = gap.slice(trailingPunct.length);
            }
            if (!LIST_SEPARATOR_GAP.test(gap)) break;
            if (!matchesAt(cursor, next)) break;
            matchedPositions.push([cursor, endEntry + 1]);
            cursor += next.tokens.length;
            endEntry++;
          }

          if (endEntry > startEntry) {
            for (const [mPos, mEntry] of matchedPositions) visitedStart.add(`${mPos}:${mEntry}`);
            let ungroundedCount = 0;
            for (let e = startEntry; e <= endEntry; e++) {
              if (!isGrounded(entries[e].raw)) {
                ungroundedCount++;
                if (ungroundedCount >= 2) break;
              }
            }
            if (ungroundedCount >= 2) {
              rawTokensCache ??= indexedTokens(rawText);
              if (hasGrowthAroundRun(rawTokensCache, outTokens, pos, cursor)) {
                return true;
              }
            }
          }
        }
      }
    }
  }
  return false;
}

export function assertValidCleanupOutput(
  rawText: string,
  output: string,
  options?: CleanupValidationOptions
): void {
  if (containsUngroundedDictionaryRun(rawText, output, options?.dictionaryLists)) {
    logger.logReasoning("CLEANUP_OUTPUT_REJECTED", {
      reason: "dictionary_prompt_leak",
      inputLength: rawText.length,
      outputLength: output.length,
    });
    throw Object.assign(
      new Error("AI cleanup leaked dictionary terms. The original text was kept."),
      {
        code: "CLEANUP_OUTPUT_INVALID",
        messageKey: "hooks.audioRecording.errorDescriptions.cleanupDictionaryLeak",
      }
    );
  }

  // Collapse stutters ("the the") so they don't read as saying a word twice.
  const originalTokens = comparisonTokens(rawText).filter(
    (token, index, all) => token !== all[index - 1]
  );
  const tokens: string[] = [];
  for (const line of output.split(/\r?\n/u)) {
    if (cleanupLabel.test(line.trim())) continue;
    for (const token of comparisonTokens(line)) tokens.push(token);
  }

  const halfLength = tokens.length / 2;
  if (!Number.isInteger(halfLength) || halfLength < 6) return;
  const copy = tokens.slice(0, halfLength);
  if (!copy.every((token, index) => token === tokens[index + halfLength])) return;
  // A speaker who really said it twice said most of its words twice: each word
  // in the copy uses up two of its occurrences in the raw transcript.
  const rawCounts = new Map<string, number>();
  for (const token of originalTokens) rawCounts.set(token, (rawCounts.get(token) ?? 0) + 1);
  let saidTwice = 0;
  for (const token of copy) {
    const remaining = rawCounts.get(token) ?? 0;
    if (remaining < 2) continue;
    rawCounts.set(token, remaining - 2);
    saidTwice++;
  }
  if (saidTwice * 2 > halfLength) return;

  logger.logReasoning("CLEANUP_OUTPUT_REJECTED", {
    reason: "duplicated_transcript",
    inputLength: rawText.length,
    outputLength: output.length,
  });
  throw Object.assign(
    new Error("AI cleanup repeated the transcript. The original text was kept."),
    {
      code: "CLEANUP_OUTPUT_INVALID",
      messageKey: "hooks.audioRecording.errorDescriptions.cleanupDuplicated",
    }
  );
}

const FILLER_WORDS = new Set(
  "um uh er erm ah hmm mm mhm like so yeah okay ok well right".split(" ")
);
// An empty answer is right when the speech was only filler, so it takes this
// many other words before it reads as a failure.
const MIN_SPOKEN_WORDS_FOR_EMPTY_CHECK = 4;
const countSpokenWords = (tokens: string[]): number =>
  tokens.filter((token) => !FILLER_WORDS.has(token)).length;

/** Whether nothing was said but filler words or punctuation. */
export function isFillerOnly(text: string): boolean {
  return countSpokenWords(comparisonTokens(text)) === 0;
}

// Cleanup removes words far more often than it adds them. Short dictations can
// still grow a lot in proportion (spelled-out numbers, expanded shorthand).
const RUNAWAY_WORD_RATIO = 1.5;
const RUNAWAY_MIN_WORDS = 8;

/**
 * A wider check than assertValidCleanupOutput, for models with a cleanup prompt
 * profile: rejects an empty answer to real speech and an answer far longer than
 * what was said (a runaway repeat, or the model answering instead of cleaning).
 * Throws the same error code, so the raw text is kept and the notice is raised.
 */
export function assertPlausibleCleanupOutput(rawText: string, output: string): void {
  const rawTokens = comparisonTokens(rawText);
  const outputTokens = comparisonTokens(output);

  let reason: string;
  let message: string;
  let messageKey: string | undefined;
  if (outputTokens.length === 0) {
    if (countSpokenWords(rawTokens) < MIN_SPOKEN_WORDS_FOR_EMPTY_CHECK) return;
    reason = "empty_output";
    message = "AI cleanup returned nothing. The original text was kept.";
    messageKey = "hooks.audioRecording.errorDescriptions.cleanupEmptyReply";
  } else if (
    outputTokens.length > RUNAWAY_MIN_WORDS &&
    outputTokens.length > rawTokens.length * RUNAWAY_WORD_RATIO
  ) {
    reason = "runaway_output";
    // English only for now: the one profiled model is English only.
    message = "AI cleanup returned far more text than was dictated. The original text was kept.";
  } else {
    return;
  }

  logger.logReasoning("CLEANUP_OUTPUT_REJECTED", {
    reason,
    inputLength: rawText.length,
    outputLength: output.length,
  });
  throw Object.assign(new Error(message), {
    code: "CLEANUP_OUTPUT_INVALID",
    ...(messageKey ? { messageKey } : {}),
  });
}

const COMBINED_TRUNCATION_MIN_SPOKEN_WORDS = 60;
const COMBINED_TRUNCATION_MIN_RATIO = 0.25;

/**
 * Safety net for inline streaming-gateway cleanup: if a multi-sentence dictation
 * comes back far shorter than spoken (e.g. a partial-session slice), return false
 * so audioManager seamlessly falls back to /api/reason on the full transcript
 * without raising an error toast or blocking genuine self-corrections.
 */
export function isPlausibleCombinedCleanup(rawText: string, cleanupText: string): boolean {
  const spokenCount = countSpokenWords(comparisonTokens(rawText));
  if (spokenCount < COMBINED_TRUNCATION_MIN_SPOKEN_WORDS) return true;
  const outputTokens = comparisonTokens(cleanupText);
  return outputTokens.length >= spokenCount * COMBINED_TRUNCATION_MIN_RATIO;
}
