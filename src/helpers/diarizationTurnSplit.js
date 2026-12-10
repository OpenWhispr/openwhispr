const { applyConfirmedSpeaker, isSpeakerLocked } = require("./speakerAssignmentPolicy");

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "vs",
  "etc",
  "fig",
  "no",
  "inc",
  "ltd",
  "corp",
  "e.g",
  "i.e",
  "u.s",
  "u.k",
]);

const SENTENCE_BOUNDARY_RE = /([.!?؟…]+["'”’)\]]*)(?=\s+\S)|([。！？…]+["'”’）」』】]*)(?=\s*\S)/gu;
const MIN_TURN_DURATION_TO_SPLIT_SECONDS = 8.0;
const MIN_MULTI_SPEAKER_OVERLAP_SECONDS = 1.5;
const SHORT_FLIP_MAX_SECONDS = 0.8;
const SHORT_FLIP_KEEP_RATIO = 0.35;

/**
 * Splits transcript text into sentence spans with character offsets into `text.trim()`.
 * Respects common English abbreviations, single-letter initials, CJK, and Arabic punctuation.
 */
function splitIntoSentenceSpans(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];

  const boundaries = [];
  const re = new RegExp(SENTENCE_BOUNDARY_RE.source, SENTENCE_BOUNDARY_RE.flags);
  let match;
  while ((match = re.exec(trimmed)) !== null) {
    const tokenWithQuotes = match[1] || match[2];
    const endIdx = match.index + tokenWithQuotes.length;

    if (tokenWithQuotes.startsWith(".")) {
      const prefix = trimmed.slice(0, match.index);
      const wordMatch = prefix.match(/([A-Za-z]+(?:\.[A-Za-z]+)*)$/);
      if (wordMatch) {
        const token = wordMatch[1].toLowerCase();
        if (ABBREVIATIONS.has(token) || token.length === 1) {
          continue;
        }
      }
    }

    if (endIdx > 0 && endIdx < trimmed.length) {
      boundaries.push(endIdx);
    }
  }

  if (boundaries.length === 0) {
    return [{ text: trimmed, start: 0, end: trimmed.length }];
  }

  const spans = [];
  let cursor = 0;
  for (const boundary of boundaries) {
    const rawSlice = trimmed.slice(cursor, boundary);
    const leadingSpaces = rawSlice.length - rawSlice.trimStart().length;
    const sentenceText = rawSlice.trim();
    if (sentenceText) {
      const start = cursor + leadingSpaces;
      spans.push({ text: sentenceText, start, end: start + sentenceText.length });
    }
    cursor = boundary;
  }

  const tailRaw = trimmed.slice(cursor);
  const tailLeading = tailRaw.length - tailRaw.trimStart().length;
  const tailText = tailRaw.trim();
  if (tailText) {
    const start = cursor + tailLeading;
    spans.push({ text: tailText, start, end: start + tailText.length });
  }

  return spans;
}

/**
 * Maps each sentence span to an estimated [start, end] time range inside [segStart, segEnd],
 * using monotonic streaming sentence-arrival anchors when available and falling back to
 * character-proportional interpolation.
 */
function estimateSentenceTimeRanges(sentences, totalLength, segStart, segEnd, sentenceTimings) {
  const duration = Math.max(0, segEnd - segStart);
  if (sentences.length === 0 || totalLength <= 0 || duration <= 0) {
    return sentences.map(() => ({ start: segStart, end: segEnd }));
  }

  const anchors = [{ charPos: 0, time: segStart }];
  if (Array.isArray(sentenceTimings) && sentenceTimings.length > 0) {
    for (const raw of sentenceTimings) {
      const charPos = Number(raw?.charEnd);
      const time = Number(raw?.at ?? raw?.atMs);
      const prev = anchors[anchors.length - 1];
      if (
        Number.isFinite(charPos) &&
        Number.isFinite(time) &&
        charPos > prev.charPos &&
        charPos < totalLength &&
        time > prev.time &&
        time < segEnd
      ) {
        anchors.push({ charPos, time });
      }
    }
  }
  anchors.push({ charPos: totalLength, time: segEnd });

  const interpolateTime = (charPos) => {
    const clamped = Math.max(0, Math.min(totalLength, charPos));
    for (let i = 1; i < anchors.length; i += 1) {
      const left = anchors[i - 1];
      const right = anchors[i];
      if (clamped <= right.charPos) {
        const span = right.charPos - left.charPos;
        if (span <= 0) return left.time;
        return left.time + ((clamped - left.charPos) / span) * (right.time - left.time);
      }
    }
    return segEnd;
  };

  return sentences.map((sentence) => ({
    start: interpolateTime(sentence.start),
    end: interpolateTime(sentence.end),
  }));
}

function scoreSentenceSpeakers(sentStart, sentEnd, diarizationSegments, maxNearestDistance) {
  const midpoint = sentStart + (sentEnd - sentStart) / 2;
  const overlapBySpeaker = new Map();
  let bestOverlapSpeaker = null;
  let bestOverlap = 0;
  let nearestSpeaker = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const dSeg of diarizationSegments) {
    const overlap = Math.min(sentEnd, dSeg.end) - Math.max(sentStart, dSeg.start);
    if (overlap > 0) {
      const total = (overlapBySpeaker.get(dSeg.speaker) || 0) + overlap;
      overlapBySpeaker.set(dSeg.speaker, total);
      if (total > bestOverlap) {
        bestOverlap = total;
        bestOverlapSpeaker = dSeg.speaker;
      }
    }

    const distance =
      midpoint < dSeg.start ? dSeg.start - midpoint : midpoint > dSeg.end ? midpoint - dSeg.end : 0;
    if (distance < bestDistance) {
      bestDistance = distance;
      nearestSpeaker = dSeg.speaker;
    }
  }

  const speaker =
    bestOverlapSpeaker ?? (bestDistance <= maxNearestDistance ? nearestSpeaker : null);

  return { speaker, overlapBySpeaker, bestOverlap };
}

/**
 * Splits a multi-sentence transcript segment when post-call diarization detects
 * multiple distinct speakers with substantial speech inside its time bounds.
 * Returns an array of replacement segments, or `null` to keep the segment intact.
 */
function splitMultiSpeakerTurn(
  segment,
  diarizationSegments,
  {
    segStart,
    segEnd,
    speakerMap,
    maxNearestDistance = 5,
    minTurnDuration = MIN_TURN_DURATION_TO_SPLIT_SECONDS,
    minSpeakerOverlap = MIN_MULTI_SPEAKER_OVERLAP_SECONDS,
  }
) {
  if (!segment?.text || isSpeakerLocked(segment)) return null;
  if (
    !Number.isFinite(segStart) ||
    !Number.isFinite(segEnd) ||
    segEnd <= 0 ||
    segEnd - segStart < minTurnDuration
  ) {
    return null;
  }

  const trimmed = segment.text.trim();
  const sentences = splitIntoSentenceSpans(trimmed);
  if (sentences.length < 2) return null;

  // Require at least two distinct speakers with substantial overlap inside this
  // utterance so a brief diarization blip never shatters a single speaker's monologue.
  const totalBySpeaker = new Map();
  for (const dSeg of diarizationSegments) {
    const overlap = Math.min(segEnd, dSeg.end) - Math.max(segStart, dSeg.start);
    if (overlap > 0) {
      totalBySpeaker.set(dSeg.speaker, (totalBySpeaker.get(dSeg.speaker) || 0) + overlap);
    }
  }
  const activeSpeakers = [...totalBySpeaker.entries()].filter(
    ([, secs]) => secs >= minSpeakerOverlap
  );
  if (activeSpeakers.length < 2) return null;

  const ranges = estimateSentenceTimeRanges(
    sentences,
    trimmed.length,
    segStart,
    segEnd,
    segment.sentenceTimings
  );

  const scored = sentences.map((sentence, idx) => {
    const range = ranges[idx];
    const result = scoreSentenceSpeakers(
      range.start,
      range.end,
      diarizationSegments,
      maxNearestDistance
    );
    return {
      sentence,
      start: range.start,
      end: range.end,
      speaker: result.speaker,
      overlapBySpeaker: result.overlapBySpeaker,
      bestOverlap: result.bestOverlap,
    };
  });

  // Fill any unlabelled gap sentence from its nearest labelled neighbor.
  for (let i = 0; i < scored.length; i += 1) {
    if (scored[i].speaker) continue;
    if (i > 0 && scored[i - 1].speaker) {
      scored[i].speaker = scored[i - 1].speaker;
    } else {
      const next = scored.slice(i + 1).find((s) => s.speaker);
      if (next) scored[i].speaker = next.speaker;
    }
  }

  // Anti-chatter smoothing: avoid an isolated <0.8s A -> B -> A flip when A still
  // holds meaningful overlap on that sentence.
  for (let i = 1; i < scored.length - 1; i += 1) {
    const prevSpk = scored[i - 1].speaker;
    const currSpk = scored[i].speaker;
    const nextSpk = scored[i + 1].speaker;
    if (!prevSpk || !currSpk || prevSpk !== nextSpk || currSpk === prevSpk) continue;
    const sentDuration = scored[i].end - scored[i].start;
    if (sentDuration >= SHORT_FLIP_MAX_SECONDS) continue;
    const prevOverlap = scored[i].overlapBySpeaker.get(prevSpk) || 0;
    if (
      scored[i].bestOverlap <= 0 ||
      prevOverlap >= scored[i].bestOverlap * SHORT_FLIP_KEEP_RATIO
    ) {
      scored[i].speaker = prevSpk;
    }
  }

  // Coalesce consecutive sentences that belong to the same speaker.
  const groups = [];
  for (const item of scored) {
    if (!item.speaker) continue;
    const last = groups[groups.length - 1];
    if (last && last.speaker === item.speaker) {
      last.texts.push(item.sentence.text);
      last.end = item.end;
    } else {
      groups.push({
        speaker: item.speaker,
        texts: [item.sentence.text],
        start: item.start,
        end: item.end,
      });
    }
  }

  if (groups.length < 2) return null;

  const parentId = segment.id || null;
  const parentText = segment.text;
  return groups.map((group, partIndex) => {
    const part = {
      ...segment,
      id: parentId ? `${parentId}-part-${partIndex}` : undefined,
      text: group.texts.join(" "),
      timestamp: Number(group.start.toFixed(3)),
      endTimestamp: Number(group.end.toFixed(3)),
      splitGroupId: parentId || `split-${segStart.toFixed(3)}`,
      splitParentText: parentText,
    };
    delete part.sentenceTimings;
    applyConfirmedSpeaker(part, {
      speaker: speakerMap.get(group.speaker) || group.speaker,
      speakerIsPlaceholder: false,
    });
    return part;
  });
}

module.exports = {
  splitIntoSentenceSpans,
  estimateSentenceTimeRanges,
  splitMultiSpeakerTurn,
};
