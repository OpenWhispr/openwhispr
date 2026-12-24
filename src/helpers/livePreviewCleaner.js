const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const DEFAULT_MAX_WINDOW_WORDS = 140;
const DEFAULT_KEEP_WINDOW_WORDS = 60;

// Hold standalone formatting commands until the next spoken utterance commits so
// trimming trailing whitespace on the LLM output does not swallow a blank line.
const STANDALONE_FORMAT_COMMAND_RE =
  /^(?:new\s+paragraph|next\s+paragraph|new\s+line|next\s+line)[\s.,!?;:]*$/i;

// Words that commonly precede literal uses of "comma" / "period" / "colon" in prose.
const LITERAL_ARTICLE_PREFIX_RE =
  /\b(?:a|an|the|my|your|his|her|its|our|their|no|with|without|semi)$/i;
const LITERAL_PERIOD_PREFIX_RE =
  /\b(?:a|an|the|this|that|my|your|his|her|its|our|their|no|with|without|time|grace|waiting|trial|probation|billing|pay|same|short|long|entire|whole|full|brief|quiet|dark|modern|classical|historical)$/i;

function capitalizeAfterBreaks(text, { capitalizeStart = true } = {}) {
  const re = capitalizeStart
    ? /(^|\n{1,2}|[.!?]["'”’)\]]*\s+)([a-z])/gu
    : /(\n{1,2}|[.!?]["'”’)\]]*\s+)([a-z])/gu;
  return text.replace(re, (_m, prefix, ch) => `${prefix}${ch.toUpperCase()}`);
}

/**
 * Lightweight 0 ms visual formatter for the unpolished live preview tail.
 * Converts spoken punctuation and paragraph/line commands immediately as words
 * arrive (Apple Dictation feel) without mutating the raw text sent to the 2B
 * cleanup model on pause.
 */
function formatSpokenPreviewTail(
  rawText,
  { hasSettledPrefix = false, capitalizeStart = true } = {}
) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  let out = rawText.trim();

  // Paragraph and line breaks first: keep preceding sentence-ending punctuation
  // (e.g. "shut. New paragraph." -> "shut.\n\n") while dropping stray commas.
  out = out.replace(
    /[ \t]*(?:,[ \t]*)?(?:^|\s+)(?:new\s+paragraph|next\s+paragraph)[.,!?;:]*(?=\s|$)/giu,
    "\n\n"
  );
  out = out.replace(
    /[ \t]*(?:,[ \t]*)?(?:^|\s+)(?:new\s+line|next\s+line)[.,!?;:]*(?=\s+(?!of\b)|$)/giu,
    "\n"
  );

  // Unambiguous multi-word / distinct spoken punctuation commands.
  out = out.replace(/[ \t]*[.,;:]?[ \t]+\bquestion\s+mark\b[.,!?;:]*/giu, "?");
  out = out.replace(/[ \t]*[.,;:]?[ \t]+\bexclamation\s+(?:point|mark)\b[.,!?;:]*/giu, "!");
  out = out.replace(/[ \t]*[.,;:]?[ \t]+\bsemicolon\b[.,;:]*/giu, ";");
  out = out.replace(/(^|\s)\b(?:open|begin)\s+quote\b[.,;:]*\s*/giu, '$1"');
  out = out.replace(/[ \t]*[.,;:]?[ \t]+\b(?:close|end)\s+quote\b[.,;:]*/giu, '"');

  // Context-guarded single-word spoken punctuation ("comma", "period", "colon").
  out = out.replace(
    /(\S+)[ \t]*[.,;:]?[ \t]+\b(comma|period|colon)\b[.,;:]?(?=\s|$)/giu,
    (match, prevWord, cmd, offset, full) => {
      const cleanedPrev = prevWord.replace(/^[^a-z]+|[^a-z]+$/giu, "");
      const lower = cmd.toLowerCase();
      if (lower === "period") {
        if (LITERAL_PERIOD_PREFIX_RE.test(cleanedPrev)) return match;
        const after = full.slice(offset + match.length);
        if (/^\s+of\b/iu.test(after)) return match;
        return `${prevWord.replace(/[.,;:]+$/u, "")}.`;
      }
      if (LITERAL_ARTICLE_PREFIX_RE.test(cleanedPrev)) return match;
      if (lower === "comma") {
        return `${prevWord.replace(/[.,;:]+$/u, "")},`;
      }
      return `${prevWord.replace(/[.,;:]+$/u, "")}:`;
    }
  );

  // Clean up duplicate spaces around line breaks while preserving trailing \n / \n\n
  // so pausing right after "New paragraph" visibly opens the next paragraph line.
  out = out.replace(/[ \t]*\n[ \t]*/gu, "\n");
  out = out.replace(/\n{3,}/gu, "\n\n");
  out = out.replace(/[ \t]{2,}/gu, " ");
  if (!hasSettledPrefix) {
    out = out.replace(/^\n+/u, "");
  }
  out = out.replace(/^[ \t]+|[ \t]+$/gu, "");
  return capitalizeAfterBreaks(out, { capitalizeStart });
}

function countWords(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return 0;
  return trimmed.split(/\s+/u).length;
}

function isStandaloneFormattingCommand(text) {
  return typeof text === "string" && STANDALONE_FORMAT_COMMAND_RE.test(text.trim());
}

/**
 * Splits off immutable leading paragraphs (or sentences when one paragraph
 * grows very long) once `cleanedWindow` exceeds `maxWindowWords`, keeping at
 * least `keepWindowWords` editable so cross-sentence self-corrections still
 * have context while LLM latency stays bounded O(1) on long dictations.
 */
function splitOverflowPrefix(cleanedWindow, { maxWindowWords, keepWindowWords }) {
  if (countWords(cleanedWindow) <= maxWindowWords) return null;

  const paragraphs = cleanedWindow.split(/\n{2,}/u);
  if (paragraphs.length > 1) {
    let remainingWords = countWords(cleanedWindow);
    let splitIndex = 0;
    while (splitIndex < paragraphs.length - 1) {
      const paraWords = countWords(paragraphs[splitIndex]);
      if (remainingWords - paraWords < keepWindowWords) break;
      remainingWords -= paraWords;
      splitIndex += 1;
    }
    if (splitIndex > 0) {
      return {
        frozenChunk: paragraphs.slice(0, splitIndex).join("\n\n"),
        remainder: paragraphs.slice(splitIndex).join("\n\n"),
        paragraphBreak: true,
      };
    }
  }

  const boundaryRe = /[.!?]["'”’)\]]*\s+/gu;
  let bestCut = -1;
  let match;
  while ((match = boundaryRe.exec(cleanedWindow)) !== null) {
    const cutPos = match.index + match[0].length;
    const remainder = cleanedWindow.slice(cutPos).trim();
    if (countWords(remainder) >= keepWindowWords) {
      bestCut = cutPos;
    } else {
      break;
    }
  }
  if (bestCut <= 0) return null;

  return {
    frozenChunk: cleanedWindow.slice(0, bestCut).trimEnd(),
    remainder: cleanedWindow.slice(bestCut).trimStart(),
    paragraphBreak: false,
  };
}

/**
 * Incremental local LLM cleanup controller for live dictation preview.
 *
 * Cleans natural-pause committed utterances inside a bounded rolling window
 * (`frozenPrefix` + `cleanedWindow`) using the model's exact native cleanup
 * prompt format, so spoken punctuation, paragraphs, lists, and cross-sentence
 * self-corrections ("actually scratch that, make it Wednesday") resolve live
 * while the user dictates. Coalesces rapid pauses into at most one in-flight
 * inference and cancels immediately on stop/reset so final dictation is never
 * blocked.
 */
function createLivePreviewCleaner({
  cleanText,
  isBusy = () => false,
  onUpdate,
  onError,
  maxWindowWords = DEFAULT_MAX_WINDOW_WORDS,
  keepWindowWords = DEFAULT_KEEP_WINDOW_WORDS,
} = {}) {
  let frozenPrefix = "";
  let cleanedWindow = "";
  let pendingSegments = [];
  let activeText = "";
  let inFlight = false;
  let inFlightController = null;
  let generation = 0;
  let disabled = false;
  let lastEmittedKey = null;

  function buildDisplayState() {
    const settledText = joinTranscriptSegments([frozenPrefix, cleanedWindow]);
    const pendingText = joinTranscriptSegments(pendingSegments);
    const rawTrailing = joinTranscriptSegments([pendingText, activeText]);
    const formattedTrailing = formatSpokenPreviewTail(rawTrailing, {
      hasSettledPrefix: Boolean(settledText),
      capitalizeStart: !settledText || /(?:[.!?]["'”’)\]]*|\n)\s*$/u.test(settledText),
    });
    const text = formattedTrailing
      ? settledText
        ? formattedTrailing.startsWith("\n")
          ? `${settledText}${formattedTrailing}`
          : joinTranscriptSegments([settledText, formattedTrailing])
        : formattedTrailing
      : settledText;
    const settledLength = settledText
      ? formattedTrailing
        ? Math.max(0, text.length - formattedTrailing.length)
        : text.length
      : 0;
    return {
      text,
      settledLength,
      cleaning: inFlight,
    };
  }

  function emitUpdate() {
    const state = buildDisplayState();
    const key = `${state.settledLength}:${state.cleaning ? 1 : 0}:${state.text}`;
    if (key === lastEmittedKey) return state;
    lastEmittedKey = key;
    onUpdate?.(state);
    return state;
  }

  function freezeOverflowIfNeeded() {
    const split = splitOverflowPrefix(cleanedWindow, { maxWindowWords, keepWindowWords });
    if (!split) return;
    const joinedFrozen = joinTranscriptSegments([frozenPrefix, split.frozenChunk]);
    frozenPrefix = split.paragraphBreak ? `${joinedFrozen}\n\n` : joinedFrozen;
    cleanedWindow = split.remainder;
  }

  function countReadyPendingSegments() {
    let count = pendingSegments.length;
    while (count > 0 && isStandaloneFormattingCommand(pendingSegments[count - 1])) {
      count -= 1;
    }
    return count;
  }

  function maybeStartCleanup() {
    if (disabled || inFlight || typeof cleanText !== "function") return;
    const readyCount = countReadyPendingSegments();
    if (readyCount === 0) return;
    if (isBusy()) return;

    const snapSegments = pendingSegments.slice(0, readyCount);
    const inputText = joinTranscriptSegments([cleanedWindow, ...snapSegments]);
    if (!inputText.trim()) {
      pendingSegments.splice(0, readyCount);
      return;
    }

    const gen = generation;
    const controller = new AbortController();
    inFlight = true;
    inFlightController = controller;
    emitUpdate();

    new Promise((resolve) => resolve(cleanText(inputText, { signal: controller.signal })))
      .then((result) => {
        if (gen !== generation || controller.signal.aborted) return;
        inFlight = false;
        inFlightController = null;

        const cleaned = typeof result === "string" ? result : result?.text;
        const rejectedByValidator = Boolean(result?.warning);

        if (typeof cleaned === "string" && !rejectedByValidator) {
          cleanedWindow = cleaned.trim();
          pendingSegments.splice(0, readyCount);
          freezeOverflowIfNeeded();
        } else {
          // Keep raw committed words visible without looping on invalid output.
          cleanedWindow = joinTranscriptSegments([cleanedWindow, ...snapSegments]);
          pendingSegments.splice(0, readyCount);
          freezeOverflowIfNeeded();
        }

        emitUpdate();
        if (countReadyPendingSegments() > 0) {
          maybeStartCleanup();
        }
      })
      .catch((error) => {
        if (gen !== generation || controller.signal.aborted) return;
        inFlight = false;
        inFlightController = null;
        if (
          error?.code === "DEVICE_POLICY_BLOCKED" ||
          error?.code === "LOCAL_MODEL_POLICY_BLOCKED" ||
          error?.code === "MODEL_NOT_FOUND"
        ) {
          disabled = true;
        }
        onError?.(error);
        // Leave pending segments visible as raw text; retry only on the next pause.
        emitUpdate();
      });
  }

  function setActiveText(text) {
    const next = typeof text === "string" ? text.trim() : "";
    if (next === activeText) return buildDisplayState();
    activeText = next;
    return emitUpdate();
  }

  function commitSegment(segment, nextActiveText = "") {
    const trimmed = typeof segment === "string" ? segment.trim() : "";
    activeText = typeof nextActiveText === "string" ? nextActiveText.trim() : "";
    if (trimmed) {
      pendingSegments.push(trimmed);
    }
    maybeStartCleanup();
    return emitUpdate();
  }

  function abort() {
    generation += 1;
    inFlight = false;
    if (inFlightController) {
      inFlightController.abort();
      inFlightController = null;
    }
  }

  function reset() {
    abort();
    frozenPrefix = "";
    cleanedWindow = "";
    pendingSegments = [];
    activeText = "";
    disabled = false;
    lastEmittedKey = null;
  }

  return {
    setActiveText,
    commitSegment,
    getDisplayState: buildDisplayState,
    abort,
    reset,
    isCleaning: () => inFlight,
  };
}

module.exports = {
  createLivePreviewCleaner,
  splitOverflowPrefix,
  isStandaloneFormattingCommand,
  formatSpokenPreviewTail,
};
