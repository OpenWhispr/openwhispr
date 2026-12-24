const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const DEFAULT_MAX_WINDOW_WORDS = 140;
const DEFAULT_KEEP_WINDOW_WORDS = 60;

// Hold standalone formatting commands until the next spoken utterance commits so
// trimming trailing whitespace on the LLM output does not swallow a blank line.
const STANDALONE_FORMAT_COMMAND_RE =
  /^(?:new\s+paragraph|next\s+paragraph|new\s+line|next\s+line)[\s.,!?;:]*$/i;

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
    const trailingRaw = joinTranscriptSegments([pendingText, activeText]);
    const text = joinTranscriptSegments([settledText, trailingRaw]);
    const settledLength = settledText
      ? trailingRaw
        ? Math.max(0, text.length - trailingRaw.length)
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
};
