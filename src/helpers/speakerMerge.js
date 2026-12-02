function splitIntoSentences(text) {
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    try {
      const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
      return Array.from(segmenter.segment(text), (s) => s.segment.trim()).filter(
        (s) => s.length > 0
      );
    } catch {
      // fall through to regex
    }
  }
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function formatTimestamp(seconds) {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function mergeSpeakersWithText(segments, text, durationSeconds, startSeconds = 0) {
  if (!segments || segments.length === 0) {
    return [{ speaker: "speaker_0", text, start: 0, end: durationSeconds || 0 }];
  }

  // Segments arrive in stdout order, not sorted — never assume the last one ends latest.
  const maxSegmentEnd = segments.reduce((max, s) => Math.max(max, s.end || 0), 0);

  const sentences = splitIntoSentences(text);
  if (sentences.length === 0) {
    return [{ speaker: segments[0].speaker, text, start: segments[0].start, end: maxSegmentEnd }];
  }

  const totalDuration = durationSeconds || maxSegmentEnd || 1;
  const totalChars = sentences.reduce((sum, s) => sum + s.length, 0);

  const assigned = [];
  let charOffset = 0;

  for (const sentence of sentences) {
    const sentenceMidpoint =
      startSeconds + ((charOffset + sentence.length / 2) / totalChars) * totalDuration;
    charOffset += sentence.length;

    let bestSegment = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const seg of segments) {
      const distance =
        sentenceMidpoint < seg.start
          ? seg.start - sentenceMidpoint
          : sentenceMidpoint > seg.end
            ? sentenceMidpoint - seg.end
            : 0;
      if (distance < bestDistance) {
        bestDistance = distance;
        bestSegment = seg;
      }
      if (distance === 0) break;
    }

    assigned.push({
      speaker: bestSegment.speaker,
      text: sentence,
      start: bestSegment.start,
      end: bestSegment.end,
    });
  }

  return consolidateSpeakerTurns(assigned);
}

function consolidateSpeakerTurns(assigned) {
  const consolidated = [];
  for (const item of assigned) {
    const prev = consolidated[consolidated.length - 1];
    if (prev && prev.speaker === item.speaker) {
      prev.text += " " + item.text;
      prev.end = Math.max(prev.end, item.end);
    } else {
      consolidated.push({ ...item });
    }
  }

  return consolidated;
}

function formatSpeakerTranscript(mergedSegments) {
  const speakerMap = new Map();
  let nextIndex = 1;

  return mergedSegments
    .map((seg) => {
      const timeRange = `${formatTimestamp(seg.start)} - ${formatTimestamp(seg.end)}`;
      if (!seg.speaker) return `${timeRange}\n${seg.text}`;
      if (!speakerMap.has(seg.speaker)) {
        speakerMap.set(seg.speaker, nextIndex++);
      }
      const label = `Speaker ${speakerMap.get(seg.speaker)}`;
      return `[${label}] ${timeRange}\n${seg.text}`;
    })
    .join("\n\n");
}

export {
  mergeSpeakersWithText,
  consolidateSpeakerTurns,
  formatSpeakerTranscript,
  splitIntoSentences,
  formatTimestamp,
};
