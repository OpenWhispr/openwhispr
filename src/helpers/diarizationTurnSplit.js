const { applyConfirmedSpeaker, isSpeakerLocked } = require("./speakerAssignmentPolicy");
const { findSentenceBoundaries } = require("./sentenceBoundaries.js");

const MIN_TURN_DURATION_TO_SPLIT_SECONDS = 8.0;
const MIN_MULTI_SPEAKER_OVERLAP_SECONDS = 1.5;
const SHORT_FLIP_MAX_SECONDS = 0.8;
const SHORT_FLIP_KEEP_RATIO = 0.35;
const SAME_ARRIVAL_SECONDS = 0.05;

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
      // Only the last sentence in a single partial batch ended near its arrival.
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

function pickSpeakerForWindow(start, end, turns, maxNearestDistance) {
  const midpoint = (start + end) / 2;
  const overlapBySpeaker = new Map();
  let overlapSpeaker = null;
  let bestOverlap = 0;
  let nearestSpeaker = null;
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (const turn of turns) {
    const overlap = overlapSeconds(start, end, turn);
    if (overlap > 0) {
      const totalOverlap = (overlapBySpeaker.get(turn.speaker) || 0) + overlap;
      overlapBySpeaker.set(turn.speaker, totalOverlap);
      if (totalOverlap > bestOverlap) {
        bestOverlap = totalOverlap;
        overlapSpeaker = turn.speaker;
      }
    }
    const distance = Math.max(turn.start - midpoint, midpoint - turn.end, 0);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestSpeaker = turn.speaker;
    }
  }

  const speaker = overlapSpeaker ?? (nearestDistance <= maxNearestDistance ? nearestSpeaker : null);
  return { speaker, overlapBySpeaker, bestOverlap };
}

// `segStart`/`segEnd` must be the row's own measured speech range.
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

  const secondsBySpeaker = new Map();
  for (const turn of diarizationSegments) {
    const overlap = overlapSeconds(segStart, segEnd, turn);
    if (overlap > 0) {
      secondsBySpeaker.set(turn.speaker, (secondsBySpeaker.get(turn.speaker) || 0) + overlap);
    }
  }

  const activeSpeakers = new Set();
  let namedSpeaker = null;
  let maxSpeakerSeconds = 0;
  for (const [speaker, seconds] of secondsBySpeaker) {
    if (seconds >= MIN_MULTI_SPEAKER_OVERLAP_SECONDS) activeSpeakers.add(speaker);
    if (seconds > maxSpeakerSeconds) {
      maxSpeakerSeconds = seconds;
      namedSpeaker = speaker;
    }
  }
  if (activeSpeakers.size < 2) return null;

  // Only speakers heard at length in this turn can take a sentence.
  const activeTurns = diarizationSegments.filter((turn) => activeSpeakers.has(turn.speaker));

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
    ...pickSpeakerForWindow(ranges[idx].start, ranges[idx].end, activeTurns, maxNearestDistance),
  }));

  for (let i = 0; i < scored.length; i += 1) {
    if (scored[i].speaker) continue;
    scored[i].speaker =
      scored[i - 1]?.speaker ?? scored.slice(i + 1).find((item) => item.speaker)?.speaker ?? null;
  }

  // Keep isolated short A -> B -> A flips with A while A was still heard in them.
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
    // null (not undefined) signals the renderer to clear inherited live names on other voices.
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
  pickSpeakerForWindow,
  splitMultiSpeakerTurn,
};
