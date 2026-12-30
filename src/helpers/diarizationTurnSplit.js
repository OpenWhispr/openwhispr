const { applyConfirmedSpeaker, isSpeakerLocked } = require("./speakerAssignmentPolicy");
const { findSentenceBoundaries } = require("./sentenceBoundaries.js");

const MIN_TURN_DURATION_TO_SPLIT_SECONDS = 3.0;
const MIN_MULTI_SPEAKER_OVERLAP_SECONDS = 1.5;
const MIN_SPAN_TIMED_OVERLAP_SECONDS = 1.0;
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

function isSpanTimingEntry(timing) {
  return Boolean(
    timing &&
    (Number.isFinite(timing.startTime) ||
      Number.isFinite(timing.endTime) ||
      Number.isFinite(timing.startOffsetMs) ||
      Number.isFinite(timing.endOffsetMs))
  );
}

function resolveSpanTimingSeconds(timing, segStart, segEnd) {
  const hasExplicitSeconds = Number.isFinite(timing?.startTime) || Number.isFinite(timing?.endTime);
  const hasOffsetMs =
    Number.isFinite(timing?.startOffsetMs) || Number.isFinite(timing?.endOffsetMs);
  if (!hasExplicitSeconds && !hasOffsetMs) return null;

  let start = Number.isFinite(timing?.startTime)
    ? Number(timing.startTime)
    : Number.isFinite(timing?.startOffsetMs)
      ? Number(timing.startOffsetMs) / 1000
      : null;
  let end = Number.isFinite(timing?.endTime)
    ? Number(timing.endTime)
    : Number.isFinite(timing?.endOffsetMs)
      ? Number(timing.endOffsetMs) / 1000
      : null;

  if (!hasExplicitSeconds && hasOffsetMs && Math.abs(segStart) > 0.5) {
    const turnDuration = segEnd - segStart;
    const rawStart = start ?? 0;
    const rawEnd = end ?? turnDuration;
    const fitsStreamOffset = rawStart >= segStart - 0.5 && rawEnd <= segEnd + 0.5;
    const fitsTurnRelative = rawStart >= -0.05 && rawEnd <= turnDuration + 0.5;
    if (!fitsStreamOffset && fitsTurnRelative) {
      if (start !== null) start += segStart;
      if (end !== null) end += segStart;
    }
  }

  if (start === null || end === null || !(end > start)) return null;
  const clampedStart = Math.max(segStart, Math.min(segEnd, start));
  const clampedEnd = Math.max(segStart, Math.min(segEnd, end));
  return clampedEnd > clampedStart ? { start: clampedStart, end: clampedEnd } : null;
}

function allocateSentenceWindows(sentences, totalLength, segStart, segEnd, sentenceTimings) {
  const timings = Array.isArray(sentenceTimings) ? sentenceTimings : [];
  if (sentences.length > 0 && timings.some(isSpanTimingEntry)) {
    const matchedByIndex = new Map();
    let searchFrom = 0;
    let prevEnd = segStart;

    for (let tIdx = 0; tIdx < timings.length && searchFrom < sentences.length; tIdx += 1) {
      const timing = timings[tIdx];
      if (!isSpanTimingEntry(timing)) continue;
      const range = resolveSpanTimingSeconds(timing, segStart, segEnd);
      if (!range) continue;

      const trimmedTimingText = typeof timing.text === "string" ? timing.text.trim() : "";
      let matchedIndex = -1;
      if (trimmedTimingText) {
        for (let sIdx = searchFrom; sIdx < sentences.length; sIdx += 1) {
          if (sentences[sIdx].text === trimmedTimingText) {
            matchedIndex = sIdx;
            break;
          }
        }
      } else if (timings.length === sentences.length && tIdx >= searchFrom) {
        matchedIndex = tIdx;
      }
      if (matchedIndex === -1) continue;

      const adjustedStart = Math.max(range.start, prevEnd);
      if (range.end <= adjustedStart) continue;

      matchedByIndex.set(matchedIndex, { start: adjustedStart, end: range.end });
      prevEnd = range.end;
      searchFrom = matchedIndex + 1;
    }

    if (matchedByIndex.size === sentences.length) {
      return sentences.map((_, idx) => matchedByIndex.get(idx));
    }

    if (matchedByIndex.size > 0) {
      const anchors = [{ charPos: 0, time: segStart }];
      for (const [idx, range] of matchedByIndex) {
        const sentence = sentences[idx];
        const last = anchors[anchors.length - 1];
        if (sentence.start > last.charPos && range.start >= last.time && range.start < segEnd) {
          anchors.push({ charPos: sentence.start, time: range.start });
        }
        const afterStart = anchors[anchors.length - 1];
        if (
          sentence.end > afterStart.charPos &&
          sentence.end < totalLength &&
          range.end > afterStart.time &&
          range.end < segEnd
        ) {
          anchors.push({ charPos: sentence.end, time: range.end });
        }
      }
      anchors.push({ charPos: totalLength, time: segEnd });

      const timeAt = (charPos) => {
        const right = anchors.findIndex((anchor, i) => i > 0 && charPos <= anchor.charPos);
        const from = anchors[right - 1];
        const to = anchors[right];
        return (
          from.time +
          ((charPos - from.charPos) / (to.charPos - from.charPos)) * (to.time - from.time)
        );
      };

      return sentences.map(
        (sentence, idx) =>
          matchedByIndex.get(idx) ?? {
            start: timeAt(sentence.start),
            end: timeAt(sentence.end),
          }
      );
    }
  }

  const anchors = [{ charPos: 0, time: segStart }];
  for (const timing of timings) {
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

const estimateSentenceTimeRanges = allocateSentenceWindows;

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
  { segStart, segEnd, speakerMap, maxNearestDistance, diarizationStartSec = 0 }
) {
  if (!segment?.text || isSpeakerLocked(segment)) return null;
  if (
    !Number.isFinite(segStart) ||
    !Number.isFinite(segEnd) ||
    segEnd <= diarizationStartSec ||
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

  const hasSentenceTimings =
    Array.isArray(segment.sentenceTimings) && segment.sentenceTimings.length > 0;
  const minSpeakerOverlap = hasSentenceTimings
    ? MIN_SPAN_TIMED_OVERLAP_SECONDS
    : MIN_MULTI_SPEAKER_OVERLAP_SECONDS;
  const activeSpeakers = new Set();
  let namedSpeaker = null;
  let maxSpeakerSeconds = 0;
  for (const [speaker, seconds] of secondsBySpeaker) {
    if (seconds >= minSpeakerOverlap) activeSpeakers.add(speaker);
    if (seconds > maxSpeakerSeconds) {
      maxSpeakerSeconds = seconds;
      namedSpeaker = speaker;
    }
  }
  if (activeSpeakers.size < 2) return null;

  // Only speakers heard at length in this turn can take a sentence.
  const activeTurns = diarizationSegments.filter((turn) => activeSpeakers.has(turn.speaker));

  const ranges = allocateSentenceWindows(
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
  MIN_TURN_DURATION_TO_SPLIT_SECONDS,
  MIN_MULTI_SPEAKER_OVERLAP_SECONDS,
  splitIntoSentenceSpans,
  allocateSentenceWindows,
  estimateSentenceTimeRanges,
  pickSpeakerForWindow,
  splitMultiSpeakerTurn,
};
