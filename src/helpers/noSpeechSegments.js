import { usesOnlyPromptWords } from "../utils/dictionaryEchoFilter.js";

// Drops the segments a cloud Whisper decoder itself would have skipped as
// silence, so a quiet stretch it filled with training-data boilerplate ("Thank
// you for watching!", "Sous-titres par…", #462) isn't pasted. Reads the
// verbose_json `segments` that OpenAI whisper-1 and Groq return.
//
// The rule and thresholds are Whisper's own no-speech check (openai/whisper
// transcribe.py, defaults no_speech_threshold=0.6, logprob_threshold=-1.0):
// skip when no_speech_prob > 0.6, unless avg_logprob > -1.0 says the decoder
// was confident in the words anyway. Both signals are required, so quiet real
// speech, which keeps a good logprob, stays.
const NO_SPEECH_THRESHOLD = 0.6;
const LOGPROB_THRESHOLD = -1.0;
// Not Whisper's: a prompt can depress no_speech_prob on trailing silence, so the
// decoder's own check misses a stray "S." there (#3876). A prompted request gets
// a lower bar for its last segment, when that is both brief and tiny. Text this
// short doesn't compress, so the ratio only measures its size: under 0.6 is about
// 11 UTF-8 bytes. Longer made-up phrases are kept, since they could be speech.
const PROMPTED_TAIL_NO_SPEECH_THRESHOLD = 0.3;
const PROMPTED_TAIL_MAX_DURATION_SEC = 1.0;
const PROMPTED_TAIL_MAX_COMPRESSION_RATIO = 0.6;

const isLowConfidenceSegment = (segment, noSpeechThreshold) =>
  Number.isFinite(segment?.no_speech_prob) &&
  Number.isFinite(segment?.avg_logprob) &&
  segment.no_speech_prob > noSpeechThreshold &&
  segment.avg_logprob <= LOGPROB_THRESHOLD;

const isNoSpeechSegment = (segment) => isLowConfidenceSegment(segment, NO_SPEECH_THRESHOLD);

// A tail of prompt words is a dictionary name, or the end of a recited prompt
// that the echo checks only recognize whole.
const isPromptedNoSpeechTail = (segment, prompt) =>
  isLowConfidenceSegment(segment, PROMPTED_TAIL_NO_SPEECH_THRESHOLD) &&
  segment.end - segment.start <= PROMPTED_TAIL_MAX_DURATION_SEC &&
  segment.compression_ratio < PROMPTED_TAIL_MAX_COMPRESSION_RATIO &&
  !usesOnlyPromptWords(segment.text, prompt);

// Returns the transcript without no-speech segments, or the response's text
// unchanged when there is nothing to drop or the segments can't be trusted to
// rebuild it (they must hold every character of the text, whitespace aside).
// `prompt` is the one the request carried, if any.
export function dropNoSpeechSegments(result, { prompt } = {}) {
  const text = result?.text;
  const segments = result?.segments;
  if (typeof text !== "string" || !Array.isArray(segments) || !segments.length) return text;
  const dropped = segments.map(isNoSpeechSegment);
  if (prompt) {
    // Whisper can return blank segments, which are neither speech nor a tail.
    const hasKeptText = (segment, index) =>
      !dropped[index] && typeof segment?.text === "string" && segment.text.trim() !== "";
    const tail = segments.findLastIndex(hasKeptText);
    if (segments.findIndex(hasKeptText) < tail && isPromptedNoSpeechTail(segments[tail], prompt)) {
      dropped[tail] = true;
    }
  }
  if (!dropped.includes(true)) return text;

  // Segment strings can omit spaces or normalize paragraphs. Match their
  // non-whitespace characters in order, but copy kept spans from the original.
  const originalCharacters = /\S/gu;
  const kept = [];
  for (const [index, segment] of segments.entries()) {
    if (typeof segment?.text !== "string") return text;
    const start = originalCharacters.lastIndex;
    for (const character of segment.text.replace(/\s/g, "")) {
      if (originalCharacters.exec(text)?.[0] !== character) return text;
    }
    if (!dropped[index]) kept.push(text.slice(start, originalCharacters.lastIndex));
  }
  if (originalCharacters.test(text)) return text;
  return kept.join("").trim();
}
