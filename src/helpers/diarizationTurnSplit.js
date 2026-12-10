const { applyConfirmedSpeaker, isSpeakerLocked } = require("./speakerAssignmentPolicy");
const { findSentenceBoundaries } = require("./sentenceBoundaries.js");

const MIN_TURN_DURATION_TO_SPLIT_SECONDS = 8.0;
const MIN_MULTI_SPEAKER_OVERLAP_SECONDS = 1.5;
const SHORT_FLIP_MAX_SECONDS = 0.8;
const SHORT_FLIP_KEEP_RATIO = 0.35;
// Sentences one partial completed together share an arrival time.
const SAME_ARRIVAL_SECONDS = 0.05;

/** Sentences of `text.trim()` as `{ text, start, end }`, offsets into the trimmed text. */
function splitIntoSentenceSpans(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];

  const spans = [];
  let cursor = 0;
  for (const end of [...findSentenceBoundaries(trimmed), trimmed.length]) {
    const raw = trimmed.slice(cursor, end);
    const start = cursor + (raw.length - raw.trimStart().length);
    spans.push({ text: raw.trim(), start, end });
    cursor = end;
  }
  return spans;
}

/**
 * Estimates each sentence's [start, end] time inside [segStart, segEnd]: linear
 * in characters between the times the provider reported sentences ending
 * (`sentenceTimings`, `{ charEnd, at }` in seconds), and across the whole turn
 * without them.
 */
function estimateSentenceTimeRanges(sentences, totalLength, segStart, segEnd, sentenceTimings) {
  const anchors = [{ charPos: 0, time: segStart }];
  for (const timing of Array.isArray(sentenceTimings) ? sentenceTimings : []) {
    const charPos = Number(timing?.charEnd);
    const time = Number(timing?.at);
    const prev = anchors[anchors.length - 1];
    if (!(charPos > prev.charPos && charPos < totalLength && time > segStart && time < segEnd)) {
      continue;
    }
    if (anchors.length > 1 && time - prev.time < SAME_ARRIVAL_SECONDS) {
      // Only the last sentence of a batch ended near the batch's arrival.
      if (time >= prev.time) prev.charPos = charPos;
    } else if (time > prev.time) {
      anchors.push({ charPos, time });
    }
  }
  anchors.push({ charPos: totalLength, time: segEnd });

  const timeAt = (charPos) => {
    const right = anchors.findIndex((anchor, i) => i > 0 && charPos <= anchor.charPos);
    const from = anchors[right - 1];
    const to = anchors[right];
    return (
      from.time + ((charPos - from.charPos) / (to.charPos - from.charPos)) * (to.time - from.time)
    );
  };

  return sentences.map((sentence) => ({
    start: timeAt(sentence.start),
    end: timeAt(sentence.end),
  }));
}

function overlapSeconds(start, end, turn) {
  return Math.max(0, Math.min(end, turn.end) - Math.max(start, turn.start));
}

// The speaker heard longest in [start, end], else the one speaking nearest to it.
function pickSentenceSpeaker(start, end, turns, maxNearestDistance) {
  const midpoint = (start + end) / 2;
  const overlapBySpeaker = new Map();
  let nearestSpeaker = null;
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (const turn of turns) {
    const overlap = overlapSeconds(start, end, turn);
    if (overlap > 0) {
      overlapBySpeaker.set(turn.speaker, (overlapBySpeaker.get(turn.speaker) || 0) + overlap);
    }
    const distance = Math.max(turn.start - midpoint, midpoint - turn.end, 0);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestSpeaker = turn.speaker;
    }
  }

  let speaker = null;
  let bestOverlap = 0;
  for (const [candidate, overlap] of overlapBySpeaker) {
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      speaker = candidate;
    }
  }
  if (!speaker && nearestDistance <= maxNearestDistance) speaker = nearestSpeaker;

  return { speaker, overlapBySpeaker, bestOverlap };
}

/**
 * Splits one transcript row into a row per speaker when post-call diarization
 * heard two or more speakers for a substantial time inside its speech range.
 * `segStart`/`segEnd` must be the row's own measured range: the cut points are
 * estimated from it. Returns the replacement rows, or `null` to keep the row.
 */
function splitMultiSpeakerTurn(
  segment,
  diarizationSegments,
  { segStart, segEnd, speakerMap, maxNearestDistance }
) {
  if (!segment?.text || isSpeakerLocked(segment)) return null;
  if (
    !Number.isFinite(segStart) ||
    !Number.isFinite(segEnd) ||
    segEnd <= 0 ||
    segEnd - segStart < MIN_TURN_DURATION_TO_SPLIT_SECONDS
  ) {
    return null;
  }

  const trimmed = segment.text.trim();
  const sentences = splitIntoSentenceSpans(trimmed);
  if (sentences.length < 2) return null;

  // A brief diarization blip never shatters one speaker's monologue, and never
  // takes a sentence: only speakers heard at length in this turn can.
  const secondsBySpeaker = new Map();
  for (const turn of diarizationSegments) {
    const overlap = overlapSeconds(segStart, segEnd, turn);
    if (overlap > 0) {
      secondsBySpeaker.set(turn.speaker, (secondsBySpeaker.get(turn.speaker) || 0) + overlap);
    }
  }
  const activeTurns = diarizationSegments.filter(
    (turn) => secondsBySpeaker.get(turn.speaker) >= MIN_MULTI_SPEAKER_OVERLAP_SECONDS
  );
  if (new Set(activeTurns.map((turn) => turn.speaker)).size < 2) return null;

  const ranges = estimateSentenceTimeRanges(
    sentences,
    trimmed.length,
    segStart,
    segEnd,
    segment.sentenceTimings
  );
  const scored = sentences.map((sentence, idx) => ({
    sentence,
    ...ranges[idx],
    ...pickSentenceSpeaker(ranges[idx].start, ranges[idx].end, activeTurns, maxNearestDistance),
  }));

  // A sentence no speaker was heard near takes its neighbor's.
  for (let i = 0; i < scored.length; i += 1) {
    if (scored[i].speaker) continue;
    scored[i].speaker =
      scored[i - 1]?.speaker ?? scored.slice(i + 1).find((item) => item.speaker)?.speaker ?? null;
  }

  // An isolated A -> B -> A flip under 0.8 s stays with A while A was still heard in it.
  for (let i = 1; i < scored.length - 1; i += 1) {
    const prevSpeaker = scored[i - 1].speaker;
    const current = scored[i];
    if (prevSpeaker !== scored[i + 1].speaker || current.speaker === prevSpeaker) continue;
    if (current.end - current.start >= SHORT_FLIP_MAX_SECONDS) continue;
    const prevOverlap = current.overlapBySpeaker.get(prevSpeaker) || 0;
    if (current.bestOverlap <= 0 || prevOverlap >= current.bestOverlap * SHORT_FLIP_KEEP_RATIO) {
      current.speaker = prevSpeaker;
    }
  }

  const groups = [];
  for (const item of scored) {
    const last = groups[groups.length - 1];
    if (last && last.speaker === item.speaker) {
      last.textEnd = item.sentence.end;
      last.end = item.end;
    } else {
      groups.push({
        speaker: item.speaker,
        textStart: item.sentence.start,
        textEnd: item.sentence.end,
        start: item.start,
        end: item.end,
      });
    }
  }
  if (groups.length < 2 || groups.some((group) => !group.speaker)) return null;

  // The row's live name belongs to one voice: the one heard longest keeps it.
  // null, not undefined: the renderer keeps a line's old value for an undefined field.
  const namedSpeaker = [...secondsBySpeaker].reduce((best, entry) =>
    entry[1] > best[1] ? entry : best
  )[0];

  const groupId = segment.id ?? `split-${segStart}`;
  return groups.map((group, partIndex) => {
    const part = {
      ...segment,
      id: `${groupId}-part-${partIndex}`,
      text: trimmed.slice(group.textStart, group.textEnd),
      timestamp: Number(group.start.toFixed(3)),
      endTimestamp: Number(group.end.toFixed(3)),
      splitGroupId: groupId,
      splitParentText: segment.text,
    };
    delete part.sentenceTimings;
    applyConfirmedSpeaker(part, {
      speaker: speakerMap.get(group.speaker) || group.speaker,
      speakerIsPlaceholder: false,
      ...(group.speaker === namedSpeaker
        ? {}
        : { speakerName: null, suggestedName: null, suggestedProfileId: null }),
    });
    return part;
  });
}

module.exports = {
  splitIntoSentenceSpans,
  estimateSentenceTimeRanges,
  splitMultiSpeakerTurn,
};
