const { findSentenceBoundaries } = require("./sentenceBoundaries");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const DEFAULT_TOKEN_DURATION_SEC = 0.08;
const MIN_SPAN_DURATION_SEC = 0.04;

function cleanQwenAsrText(text) {
  const stripped = text.replace(
    /^(?:(?:language|\*\*language|\$lang(?:uage)?) [A-Za-z -]{1,40})?<asr_text>\s*/i,
    ""
  );
  return stripped === "<message" ? "" : stripped;
}

function extractSherpaTokenTimings(parsed) {
  if (!parsed || !Array.isArray(parsed.tokens) || !Array.isArray(parsed.timestamps)) {
    return null;
  }
  const len = Math.min(parsed.tokens.length, parsed.timestamps.length);
  if (len === 0) return null;
  const durations = Array.isArray(parsed.durations) ? parsed.durations : null;
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const token = String(parsed.tokens[i] ?? "");
    const startTime = Number(parsed.timestamps[i]);
    if (!token || !Number.isFinite(startTime) || startTime < 0) continue;
    const rawDur = durations ? Number(durations[i]) : NaN;
    const nextStart = i + 1 < len ? Number(parsed.timestamps[i + 1]) : NaN;
    const inferredEnd =
      Number.isFinite(rawDur) && rawDur > 0
        ? startTime + rawDur
        : Number.isFinite(nextStart) && nextStart > startTime
          ? Math.min(nextStart, startTime + 0.32)
          : startTime + DEFAULT_TOKEN_DURATION_SEC;
    out.push({ token, startTime, endTime: inferredEnd });
  }
  return out.length > 0 ? out : null;
}

function parseOfflineResult(message, modelType) {
  let text = String(message || "").trim();
  let tokenTimings = null;
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.text === "string") text = parsed.text.trim();
    tokenTimings = extractSherpaTokenTimings(parsed);
  } catch {
    // Some versions send plain text.
  }
  if (modelType === "qwen3-asr") {
    text = cleanQwenAsrText(text);
  }
  return tokenTimings && text ? { text, tokenTimings } : { text };
}

function parseOfflineMessage(message, modelType) {
  return parseOfflineResult(message, modelType).text;
}

function buildSentenceTimingsFromTokens(text, tokenTimings) {
  const trimmed = String(text || "").trim();
  if (!trimmed || !Array.isArray(tokenTimings) || tokenTimings.length === 0) {
    return null;
  }

  const boundaries = [...findSentenceBoundaries(trimmed), trimmed.length];
  const sentences = [];
  let cursor = 0;
  for (const end of boundaries) {
    const raw = trimmed.slice(cursor, end);
    const start = cursor + (raw.length - raw.trimStart().length);
    const spanText = raw.trim();
    if (spanText) {
      sentences.push({ text: spanText, start, end: start + spanText.length });
    }
    cursor = end;
  }
  if (sentences.length < 2) return null;

  const charStartSec = new Float64Array(trimmed.length).fill(NaN);
  const charEndSec = new Float64Array(trimmed.length).fill(NaN);
  let textPos = 0;

  for (const entry of tokenTimings) {
    const tStart = Number(entry?.startTime);
    if (!Number.isFinite(tStart) || tStart < 0) continue;
    const rawEnd = Number(entry?.endTime);
    const tEnd =
      Number.isFinite(rawEnd) && rawEnd > tStart ? rawEnd : tStart + DEFAULT_TOKEN_DURATION_SEC;
    const normalizedToken = String(entry?.token ?? "").replace(/\u2581/g, " ");

    for (let k = 0; k < normalizedToken.length; k += 1) {
      const ch = normalizedToken[k];
      if (/\s/.test(ch)) continue;
      while (textPos < trimmed.length && /\s/.test(trimmed[textPos])) {
        textPos += 1;
      }
      if (textPos >= trimmed.length) break;
      const targetLower = ch.toLowerCase();
      if (trimmed[textPos].toLowerCase() !== targetLower) {
        let foundAt = -1;
        const limit = Math.min(trimmed.length, textPos + 5);
        for (let look = textPos + 1; look < limit; look += 1) {
          if (!/\s/.test(trimmed[look]) && trimmed[look].toLowerCase() === targetLower) {
            foundAt = look;
            break;
          }
        }
        if (foundAt === -1) continue;
        textPos = foundAt;
      }
      charStartSec[textPos] = tStart;
      charEndSec[textPos] = tEnd;
      textPos += 1;
    }
  }

  const timings = [];
  let prevEndMs = 0;
  for (const sentence of sentences) {
    let firstStartSec = NaN;
    let lastEndSec = NaN;
    for (let i = sentence.start; i < sentence.end; i += 1) {
      if (!Number.isFinite(firstStartSec) && Number.isFinite(charStartSec[i])) {
        firstStartSec = charStartSec[i];
      }
      if (Number.isFinite(charEndSec[i])) {
        lastEndSec = charEndSec[i];
      }
    }
    if (!Number.isFinite(firstStartSec) || !Number.isFinite(lastEndSec)) {
      return null;
    }
    const startOffsetMs = Math.max(prevEndMs, Math.round(firstStartSec * 1000));
    const endOffsetMs = Math.max(
      startOffsetMs + Math.round(MIN_SPAN_DURATION_SEC * 1000),
      Math.round(lastEndSec * 1000)
    );
    timings.push({ text: sentence.text, startOffsetMs, endOffsetMs });
    prevEndMs = endOffsetMs;
  }

  return timings.length === sentences.length ? timings : null;
}

// Latest-wins per finalized segment id (the server refines a segment before its
// endpoint); text() joins segments in first-arrival order plus the trailing partial.
function createOnlineAccumulator() {
  const finalizedSegments = new Map();
  let partialText = "";
  let partialSegment = null;
  let fallbackKey = 0;

  const text = () => {
    // Chinese segments arrive short, so each boundary is joined the way the
    // script needs instead of always with a space (#3196).
    const finalizedText = joinTranscriptSegments(Array.from(finalizedSegments.values()));
    if (!finalizedText || !partialText) return finalizedText || partialText;
    return joinTranscriptSegments([finalizedText, partialText]);
  };

  return {
    push(message) {
      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch {
        parsed = { text: message };
      }
      if (!parsed || typeof parsed !== "object") return text();

      const messageText = String(parsed.text ?? "").trim();
      if (!messageText) return text();

      if (!parsed.is_final) {
        partialText = finalizedSegments.has(parsed.segment) ? "" : messageText;
        partialSegment = parsed.segment ?? null;
        return text();
      }

      const segment = parsed.segment ?? `fallback:${fallbackKey++}`;
      finalizedSegments.set(segment, messageText);
      if (partialSegment === null || partialSegment === segment) {
        partialText = "";
        partialSegment = null;
      }
      return text();
    },
    text,
  };
}

function parseOnlineMessages(messages) {
  const accumulator = createOnlineAccumulator();
  for (const message of messages) {
    accumulator.push(message);
  }
  return accumulator.text();
}

module.exports = {
  parseOfflineMessage,
  parseOfflineResult,
  buildSentenceTimingsFromTokens,
  parseOnlineMessages,
  createOnlineAccumulator,
};
