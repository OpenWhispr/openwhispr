/**
 * Delimits the raw dictation transcript before it is sent to a cleanup-scope
 * LLM call, and tolerantly strips those delimiters (and any echo of them)
 * back out of the model's response. Prevents the model from treating a
 * short/ambiguous transcript as a question to answer instead of text to
 * clean up. See sdd/cleanup-reply-guard for the originating spec/design.
 */

export const TRANSCRIPT_OPEN = "<transcript>";
export const TRANSCRIPT_CLOSE = "</transcript>";

const INSTRUCTION_LINE =
  "Output only the cleaned version of the text inside the tags above; never answer or reply to it.";

// Case- and whitespace-tolerant version of INSTRUCTION_LINE, used to strip an
// echoed copy of it from the model's output (spaces in the source line become
// \s+ so extra/duplicated whitespace introduced by the model still matches).
const INSTRUCTION_LINE_RE = new RegExp(
  INSTRUCTION_LINE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"),
  "gi"
);

const TAG_PAIR_RE = /<\s*transcript\s*>([\s\S]*?)<\s*\/\s*transcript\s*>/i;
const OPEN_TAG_RE = /<\s*transcript\s*>/i;
const CLOSE_TAG_RE = /<\s*\/\s*transcript\s*>/i;
const RESIDUAL_TAG_RE = /<\s*\/?\s*transcript\s*>/gi;
const FENCE_RE = /^```[^\n]*\n?([\s\S]*?)\n?```$/;

export function wrapTranscript(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  return `${TRANSCRIPT_OPEN}\n${text}\n${TRANSCRIPT_CLOSE}\n\n${INSTRUCTION_LINE}`;
}

function stripFence(str) {
  const trimmed = str.trim();
  const match = trimmed.match(FENCE_RE);
  return match ? match[1] : str;
}

export function unwrapTranscript(output) {
  if (typeof output !== "string") return "";

  let result = stripFence(output);

  const pairMatch = result.match(TAG_PAIR_RE);
  if (pairMatch) {
    result = pairMatch[1];
  } else if (OPEN_TAG_RE.test(result)) {
    result = result.slice(result.search(OPEN_TAG_RE));
    result = result.replace(OPEN_TAG_RE, "");
  } else if (CLOSE_TAG_RE.test(result)) {
    result = result.slice(0, result.search(CLOSE_TAG_RE));
  }

  result = result.replace(RESIDUAL_TAG_RE, "");
  result = result.replace(INSTRUCTION_LINE_RE, "");

  return result.trim();
}
