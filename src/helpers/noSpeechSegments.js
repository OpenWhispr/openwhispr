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
// A prompt can depress no_speech_prob on a short trailing silence (#3876).
// Relax the threshold only for the final remaining segment after kept speech,
// when its logprob is low and its no-speech score is elevated, and its shape
// is short or sparse.
const PROMPTED_TRAILING_NO_SPEECH_THRESHOLD = 0.3;
const PROMPTED_TRAILING_MAX_DURATION_SEC = 1.0;
const PROMPTED_TRAILING_MAX_COMPRESSION_RATIO = 0.6;
const PROMPTED_TRAILING_FALLBACK_COMPRESSION_RATIO = 0.5;

const isLowConfidenceSegment = (segment, minNoSpeechProb) =>
  Number.isFinite(segment?.no_speech_prob) &&
  Number.isFinite(segment?.avg_logprob) &&
  segment.no_speech_prob > minNoSpeechProb &&
  segment.avg_logprob <= LOGPROB_THRESHOLD;

const isNoSpeechSegment = (segment) => isLowConfidenceSegment(segment, NO_SPEECH_THRESHOLD);

const isShortTrailingSegment = (segment) => {
  const hasTiming = segment?.start !== undefined || segment?.end !== undefined;
  const hasCompressionRatio = segment?.compression_ratio !== undefined;
  if (hasTiming) {
    if (
      !Number.isFinite(segment.start) ||
      !Number.isFinite(segment.end) ||
      segment.end <= segment.start ||
      segment.end - segment.start > PROMPTED_TRAILING_MAX_DURATION_SEC
    )
      return false;
    if (!hasCompressionRatio) return true;
    return (
      Number.isFinite(segment.compression_ratio) &&
      segment.compression_ratio > 0 &&
      segment.compression_ratio < PROMPTED_TRAILING_MAX_COMPRESSION_RATIO
    );
  }
  return (
    hasCompressionRatio &&
    Number.isFinite(segment.compression_ratio) &&
    segment.compression_ratio > 0 &&
    segment.compression_ratio < PROMPTED_TRAILING_FALLBACK_COMPRESSION_RATIO
  );
};

const isPromptedTrailingNoSpeechSegment = (segment) =>
  isLowConfidenceSegment(segment, PROMPTED_TRAILING_NO_SPEECH_THRESHOLD) &&
  isShortTrailingSegment(segment);

// Returns the transcript without no-speech segments, or the response's text
// unchanged when there is nothing to drop or the segments can't be trusted to
// rebuild it (they must hold every character of the text, whitespace aside).
export function dropNoSpeechSegments(result, options) {
  const hasPrompt = Boolean(options?.hasPrompt);
  const text = result?.text;
  const segments = result?.segments;
  if (typeof text !== "string" || !Array.isArray(segments) || !segments.length) return text;
  const dropped = segments.map(isNoSpeechSegment);
  if (hasPrompt) {
    const kept = dropped.filter((isDropped) => !isDropped).length;
    let lastKeptIndex = segments.length - 1;
    while (lastKeptIndex >= 0 && dropped[lastKeptIndex]) lastKeptIndex--;
    if (kept > 1 && isPromptedTrailingNoSpeechSegment(segments[lastKeptIndex])) {
      dropped[lastKeptIndex] = true;
    }
  }
  if (!dropped.some(Boolean)) return text;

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
