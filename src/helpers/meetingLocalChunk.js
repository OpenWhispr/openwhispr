const {
  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
  computeChunkStats,
} = require("./meetingMicGate");
const { findQuietestEnergyWindow } = require("./parakeetSegmentation");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const BYTES_PER_SAMPLE = 2;
const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_FRAME_MS = 100;

const SLICE_FRAME_MS = 20;
const MIN_FRESH_CHUNK_MS = 3200;
const MAX_FRESH_CHUNK_MS = 5600;
// Whisper costs about the same for any audio inside one 30 s window, so a backlog
// chunk fills it, leaving room for the overlap prefix.
const MAX_BACKLOG_CHUNK_MS = 29000;
const PAUSE_SILENCE_MS = 240;
const VALLEY_WINDOW_MS = 100;
const VALLEY_SEARCH_MS = 2000;
const POST_VALLEY_PAD_MS = 60;
const OVERLAP_PREFIX_MS = 480;
const CAPTURE_GAP_MS = 50;
const SEAM_EDGE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

function bufferDurationMs(buffer, sampleRate = DEFAULT_SAMPLE_RATE) {
  return ((buffer.length / BYTES_PER_SAMPLE) * 1000) / sampleRate;
}

function firstFreshEntryIndex(entries) {
  let index = 0;
  while (index < entries.length && entries[index].isOverlapPrefix) {
    index += 1;
  }
  return index;
}

function hasAudibleFrame(frameAudible, endFrame) {
  for (let i = 0; i < endFrame; i += 1) {
    if (frameAudible[i]) return true;
  }
  return false;
}

function bufferEntriesDurationMs(entries, sampleRate = DEFAULT_SAMPLE_RATE) {
  if (!entries?.length) return 0;
  let bytes = 0;
  for (let i = firstFreshEntryIndex(entries); i < entries.length; i += 1) {
    bytes += entries[i].buffer.length;
  }
  return ((bytes / BYTES_PER_SAMPLE) * 1000) / sampleRate;
}

// A capture time is the true start of the audio; the receipt time only says when it
// arrived, so the start is worked back from it by the buffer's length.
function localBufferEntry(buffer, { capturedAt = null, receivedAt = null, now = Date.now } = {}) {
  const startAt = capturedAt ?? (receivedAt ?? now()) - bufferDurationMs(buffer);
  return { buffer, startAt };
}

function isAudible({ rms, peak }) {
  return rms >= MEETING_MIC_SILENCE_RMS || peak >= MEETING_MIC_SILENCE_PEAK;
}

function alignEvenBytes(bytes) {
  return Math.max(0, bytes - (bytes % BYTES_PER_SAMPLE));
}

function describeLocalChunk(
  entries,
  { sampleRate = DEFAULT_SAMPLE_RATE, frameMs = DEFAULT_FRAME_MS } = {}
) {
  if (!entries.length) return null;

  const freshIndex = firstFreshEntryIndex(entries);
  let overlapMs = 0;
  for (let i = 0; i < freshIndex; i += 1) {
    overlapMs += bufferDurationMs(entries[i].buffer, sampleRate);
  }
  const freshEntries = freshIndex > 0 ? entries.slice(freshIndex) : entries;
  const contentStartAt = freshEntries.length > 0 ? freshEntries[0].startAt : entries[0].startAt;

  const metricEntries = freshEntries.length > 0 ? freshEntries : entries;
  const frameBytes = Math.round((frameMs / 1000) * sampleRate) * BYTES_PER_SAMPLE;
  let speechStartAt = null;
  let speechEndAt = null;
  let audibleSumSq = 0;
  let audibleSamples = 0;

  for (const { buffer, startAt } of metricEntries) {
    const entryEndAt = startAt + bufferDurationMs(buffer, sampleRate);
    // Frames never cross entries, so a gap between entries can't shift later frames' times.
    for (let offset = 0, index = 0; offset < buffer.length; offset += frameBytes, index += 1) {
      const frame = buffer.subarray(offset, Math.min(buffer.length, offset + frameBytes));
      const stats = computeChunkStats(frame);
      if (!isAudible(stats)) continue;
      const frameStartAt = startAt + index * frameMs;
      speechStartAt ??= frameStartAt;
      speechEndAt = Math.min(frameStartAt + frameMs, entryEndAt);
      audibleSumSq += stats.rms * stats.rms * stats.sampleCount;
      audibleSamples += stats.sampleCount;
    }
  }

  const last = entries[entries.length - 1];
  const startAt = entries[0].startAt;
  const endAt = last.startAt + bufferDurationMs(last.buffer, sampleRate);
  const audibleRms = audibleSamples > 0 ? Math.sqrt(audibleSumSq / audibleSamples) : null;

  return {
    pcm: Buffer.concat(entries.map(({ buffer }) => buffer)),
    startAt,
    endAt,
    contentStartAt,
    overlapMs,
    speechStartAt: speechStartAt ?? contentStartAt,
    speechEndAt: speechEndAt ?? endAt,
    audibleRms,
  };
}

// An echo check keeps or drops everything it covers, so one verdict over a long
// backlog chunk would take the user's replies out with the echo around them. Judges
// windows as long as a real-time chunk instead and silences only the echo.
// `checkEcho(startAt, endAt)` returns the detector's verdict for a window.
function silenceEchoWindows(entries, checkEcho) {
  const kept = [];
  const result = [];
  let window = [];
  const closeWindow = () => {
    const last = window.at(-1);
    const verdict = checkEcho(window[0].startAt, last.startAt + bufferDurationMs(last.buffer));
    if (!verdict.suppress) kept.push(verdict);
    for (const entry of window) {
      result.push(
        verdict.suppress ? { ...entry, buffer: Buffer.alloc(entry.buffer.length) } : entry
      );
    }
    window = [];
  };
  for (const entry of entries) {
    window.push(entry);
    if (bufferEntriesDurationMs(window) >= MIN_FRESH_CHUNK_MS) closeWindow();
  }
  if (window.length > 0) closeWindow();
  return { entries: result, kept };
}

function splitEntriesAtByteOffset(entries, cutBytes, sampleRate) {
  const alignedCut = alignEvenBytes(cutBytes);
  const head = [];
  const tail = [];
  let seen = 0;
  let cutWallTime = entries[0]?.startAt ?? 0;

  for (const entry of entries) {
    const len = entry.buffer.length;
    if (seen + len <= alignedCut) {
      head.push(entry);
      seen += len;
      cutWallTime = entry.startAt + bufferDurationMs(entry.buffer, sampleRate);
      continue;
    }
    if (seen < alignedCut) {
      const take = alignEvenBytes(alignedCut - seen);
      const takeMs = ((take / BYTES_PER_SAMPLE) * 1000) / sampleRate;
      if (take > 0) {
        head.push({ ...entry, buffer: entry.buffer.subarray(0, take) });
        cutWallTime = entry.startAt + takeMs;
      }
      if (take < len) {
        tail.push({
          buffer: entry.buffer.subarray(take),
          startAt: entry.startAt + takeMs,
        });
      }
      seen = alignedCut;
      continue;
    }
    tail.push(entry);
  }

  return { head, tail, cutWallTime };
}

function buildOverlapPrefixEntry(entriesBeforeCut, overlapBytes, sampleRate) {
  if (!entriesBeforeCut.length || overlapBytes <= 0) return null;
  const slices = [];
  let needed = alignEvenBytes(overlapBytes);
  let nextStartAt = null;

  for (let i = entriesBeforeCut.length - 1; i >= 0 && needed > 0; i -= 1) {
    const entry = entriesBeforeCut[i];
    const entryEndAt = entry.startAt + bufferDurationMs(entry.buffer, sampleRate);
    // Stop walking backward across a capture gap so the prefix stays contiguous audio.
    if (nextStartAt !== null && Math.abs(nextStartAt - entryEndAt) > CAPTURE_GAP_MS) {
      break;
    }
    const take = Math.min(entry.buffer.length, alignEvenBytes(needed));
    if (take <= 0) break;
    const sub = entry.buffer.subarray(entry.buffer.length - take);
    slices.push(sub);
    needed -= take;
    nextStartAt =
      entry.startAt +
      bufferDurationMs(entry.buffer.subarray(0, entry.buffer.length - take), sampleRate);
  }

  if (!slices.length || nextStartAt === null) return null;
  slices.reverse();
  return {
    buffer: Buffer.concat(slices),
    startAt: nextStartAt,
    isOverlapPrefix: true,
  };
}

// Emits a chunk as soon as >= minFreshMs of new audio ends in or contains a
// natural >= pauseSilenceMs silence (zero overlap needed), or at >= maxFreshMs
// cuts at the quietest 100 ms energy valley and carries an overlapMs prefix onto
// remainingEntries so continuous or overlapping multi-speaker speech never slices
// a word in half. Caps every emitted slice to maxChunkMs of fresh audio so a
// slow decode backlog never merges minutes of speech into one chunk.
function takeReadyLocalChunk(
  entries,
  {
    sampleRate = DEFAULT_SAMPLE_RATE,
    minFreshMs = MIN_FRESH_CHUNK_MS,
    maxFreshMs = MAX_FRESH_CHUNK_MS,
    maxChunkMs = MAX_BACKLOG_CHUNK_MS,
    pauseSilenceMs = PAUSE_SILENCE_MS,
    valleyWindowMs = VALLEY_WINDOW_MS,
    valleySearchMs = VALLEY_SEARCH_MS,
    postValleyPadMs = POST_VALLEY_PAD_MS,
    overlapMs = OVERLAP_PREFIX_MS,
    force = false,
  } = {}
) {
  if (!entries?.length) return null;

  const freshIndex = firstFreshEntryIndex(entries);
  const freshEntries = freshIndex > 0 ? entries.slice(freshIndex) : entries;
  if (!freshEntries.length) return null;

  let overlapEntries = freshIndex > 0 ? entries.slice(0, freshIndex) : [];
  if (overlapEntries.length > 0) {
    const lastOverlap = overlapEntries[overlapEntries.length - 1];
    const overlapEndAt = lastOverlap.startAt + bufferDurationMs(lastOverlap.buffer, sampleRate);
    // Drop stale overlap prefix when a capture gap separates it from the next fresh entry.
    if (Math.abs(freshEntries[0].startAt - overlapEndAt) > CAPTURE_GAP_MS) {
      overlapEntries = [];
    }
  }

  const freshBytes = freshEntries.reduce((sum, e) => sum + e.buffer.length, 0);
  const bytesPerMs = (sampleRate * BYTES_PER_SAMPLE) / 1000;
  const freshMs = freshBytes / bytesPerMs;
  const maxChunkBytes = alignEvenBytes(Math.round(Math.max(maxFreshMs, maxChunkMs) * bytesPerMs));

  if (force && freshBytes <= maxChunkBytes) {
    const freshChunk = describeLocalChunk(freshEntries, { sampleRate });
    const chunk =
      overlapEntries.length > 0 && freshChunk?.audibleRms != null
        ? describeLocalChunk([...overlapEntries, ...freshEntries], { sampleRate })
        : freshChunk;
    return {
      chunk,
      consumedEntries: freshEntries,
      remainingEntries: [],
    };
  }

  if (!force && freshMs < minFreshMs) return null;

  const frameBytes = alignEvenBytes(Math.round(SLICE_FRAME_MS * bytesPerMs));
  const scanSlices = [];
  let scanBytes = 0;
  for (const entry of freshEntries) {
    if (scanBytes >= maxChunkBytes) break;
    const remaining = maxChunkBytes - scanBytes;
    if (entry.buffer.length <= remaining) {
      scanSlices.push(entry.buffer);
      scanBytes += entry.buffer.length;
    } else {
      const take = alignEvenBytes(remaining);
      if (take > 0) {
        scanSlices.push(entry.buffer.subarray(0, take));
        scanBytes += take;
      }
      break;
    }
  }
  const freshPcm = Buffer.concat(scanSlices);
  const totalFrames = Math.floor(freshPcm.length / frameBytes);
  if (totalFrames === 0) return null;

  const frameAudible = new Array(totalFrames);
  const frameEnergy = new Float64Array(totalFrames);
  let anyFreshAudible = false;
  for (let i = 0; i < totalFrames; i += 1) {
    const off = i * frameBytes;
    const stats = computeChunkStats(freshPcm.subarray(off, off + frameBytes));
    const audible = isAudible(stats);
    frameAudible[i] = audible;
    frameEnergy[i] = stats.rms * stats.rms;
    if (audible) anyFreshAudible = true;
  }

  // Pure silence: wait until maxFreshMs, then drain without carrying stale speech overlap.
  if (!anyFreshAudible) {
    if (freshMs < maxFreshMs) return null;
    if (freshBytes <= maxChunkBytes) {
      return {
        chunk: describeLocalChunk(freshEntries, { sampleRate }),
        consumedEntries: freshEntries,
        remainingEntries: [],
      };
    }
    const { head, tail } = splitEntriesAtByteOffset(
      freshEntries,
      totalFrames * frameBytes,
      sampleRate
    );
    return {
      chunk: describeLocalChunk(head, { sampleRate }),
      consumedEntries: head,
      remainingEntries: tail,
    };
  }

  const minFreshFrames = Math.ceil(minFreshMs / SLICE_FRAME_MS);
  const pauseFrames = Math.max(1, Math.ceil(pauseSilenceMs / SLICE_FRAME_MS));

  // 1. Prefer the latest clean silence pause (>= pauseSilenceMs) at or past minFreshMs.
  let latestPauseMidFrame = null;
  let silentStart = null;
  for (let i = 0; i <= totalFrames; i += 1) {
    const isSilent = i < totalFrames && !frameAudible[i];
    if (isSilent) {
      silentStart ??= i;
      continue;
    }
    if (silentStart !== null) {
      const runLen = i - silentStart;
      if (runLen >= pauseFrames) {
        const mid = Math.floor((silentStart + i) / 2);
        if (mid >= minFreshFrames) {
          latestPauseMidFrame = mid;
        } else if (i - Math.ceil(pauseFrames / 2) >= minFreshFrames) {
          // Long silence spanning across minFreshFrames: cut inside the silent run past minFreshMs.
          latestPauseMidFrame = Math.min(i - 1, Math.max(minFreshFrames, mid));
        }
      }
      silentStart = null;
    }
  }

  if (latestPauseMidFrame !== null) {
    const { head, tail } = splitEntriesAtByteOffset(
      freshEntries,
      latestPauseMidFrame * frameBytes,
      sampleRate
    );
    const chunkEntries = hasAudibleFrame(frameAudible, latestPauseMidFrame)
      ? [...overlapEntries, ...head]
      : head;
    return {
      chunk: describeLocalChunk(chunkEntries, { sampleRate }),
      consumedEntries: head,
      remainingEntries: tail,
    };
  }

  // 2. No natural pause yet: wait up to maxFreshMs before cutting through active speech.
  if (freshMs < maxFreshMs) return null;

  // 3. Continuous or overlapping multi-speaker speech: find the quietest 100 ms valley
  // in the trailing search window, cut slightly past the dip, and carry an overlap prefix.
  const valleyFrames = Math.max(1, Math.round(valleyWindowMs / SLICE_FRAME_MS));
  const searchFrames = Math.max(valleyFrames, Math.round(valleySearchMs / SLICE_FRAME_MS));
  const padFrames = Math.round(postValleyPadMs / SLICE_FRAME_MS);
  const searchStart = Math.max(
    minFreshFrames,
    Math.min(totalFrames - valleyFrames, totalFrames - searchFrames)
  );
  const searchEnd = Math.max(searchStart, totalFrames - valleyFrames);

  const found = findQuietestEnergyWindow(frameEnergy, valleyFrames, {
    fromFrame: searchStart,
    toFrame: totalFrames,
  });
  const bestStart = found ? found.runStart : searchEnd;
  const valleyMidFrame = found
    ? found.midFrame
    : Math.floor((searchEnd + searchEnd + valleyFrames) / 2);
  let valleyAllSilent = true;
  for (let k = bestStart; k < Math.min(totalFrames, bestStart + valleyFrames); k += 1) {
    if (frameAudible[k]) {
      valleyAllSilent = false;
      break;
    }
  }

  const cutFrame = valleyAllSilent
    ? valleyMidFrame
    : Math.min(totalFrames, valleyMidFrame + padFrames);
  const { head, tail, cutWallTime } = splitEntriesAtByteOffset(
    freshEntries,
    cutFrame * frameBytes,
    sampleRate
  );
  const chunkEntries = [...overlapEntries, ...head];
  const hasGapAfterCut =
    tail.length > 0 && Math.abs(tail[0].startAt - cutWallTime) > CAPTURE_GAP_MS;

  const overlapEntry =
    valleyAllSilent || hasGapAfterCut
      ? null
      : buildOverlapPrefixEntry(chunkEntries, Math.round(overlapMs * bytesPerMs), sampleRate);
  const remainingEntries = overlapEntry ? [overlapEntry, ...tail] : tail;

  return {
    chunk: describeLocalChunk(chunkEntries, { sampleRate }),
    consumedEntries: head,
    remainingEntries,
  };
}

function normalizeSeamWord(word) {
  return String(word || "")
    .replace(SEAM_EDGE_PUNCT_RE, "")
    .toLowerCase();
}

// Removes boundary words already emitted at the tail of the previous chunk when
// an audio overlap prefix (overlapMs > 0) was carried across a mid-speech cut.
function deduplicateChunkSeam(
  previousText,
  nextText,
  { overlapMs = 0, sentenceTimings = null, maxOverlapWords = 10 } = {}
) {
  const trimmedNext = String(nextText || "").trim();
  if (!trimmedNext) return { text: "", sentenceTimings: null };
  if (!(overlapMs > 0)) {
    return { text: trimmedNext, sentenceTimings };
  }

  let workingText = trimmedNext;
  let workingTimings = Array.isArray(sentenceTimings) ? sentenceTimings : null;

  const prevTrimmed = String(previousText || "").trim();
  if (!prevTrimmed) {
    return { text: workingText, sentenceTimings: workingTimings };
  }

  const prevNorm = prevTrimmed.split(/\s+/).map(normalizeSeamWord).filter(Boolean);
  const prevTailTokens = new Set(prevNorm.slice(-Math.max(maxOverlapWords, 12)));

  // Drop sub-chunk timing spans that ended strictly inside the already-emitted overlap window.
  if (workingTimings && workingTimings.length > 0) {
    const cutoffMs = Math.max(0, overlapMs - 40);
    const kept = workingTimings.filter((s) => {
      if (!(Number.isFinite(s?.endOffsetMs) && s.endOffsetMs <= cutoffMs)) return true;
      if (typeof s?.text !== "string" || !s.text.trim()) return false;
      const spanTokens = s.text.split(/\s+/).map(normalizeSeamWord).filter(Boolean);
      return spanTokens.length > 0 && !spanTokens.some((tok) => prevTailTokens.has(tok));
    });
    if (kept.length !== workingTimings.length) {
      workingTimings = kept.length > 0 ? kept : null;
      if (kept.length === 0) return { text: "", sentenceTimings: null };
      if (kept.every((s) => typeof s?.text === "string" && s.text.trim())) {
        workingText = joinTranscriptSegments(kept.map((s) => s.text.trim()));
      }
    }
  }

  if (!workingText) {
    return { text: "", sentenceTimings: workingTimings };
  }
  const nextWords = workingText.split(/\s+/).filter(Boolean);
  const nextNormWithIdx = [];
  for (let i = 0; i < nextWords.length; i += 1) {
    const norm = normalizeSeamWord(nextWords[i]);
    if (norm) nextNormWithIdx.push({ norm, rawIndex: i });
  }

  if (!prevNorm.length || !nextNormWithIdx.length) {
    return { text: workingText, sentenceTimings: workingTimings };
  }

  const firstTimingStartsInOverlap =
    workingTimings?.[0] &&
    Number.isFinite(workingTimings[0].startOffsetMs) &&
    workingTimings[0].startOffsetMs < overlapMs;

  const limit = Math.min(prevNorm.length, nextNormWithIdx.length, maxOverlapWords);
  for (let k = limit; k >= 1; k -= 1) {
    let matched = true;
    for (let i = 0; i < k; i += 1) {
      if (prevNorm[prevNorm.length - k + i] !== nextNormWithIdx[i].norm) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    if (k === 1) {
      const word = nextNormWithIdx[0].norm;
      if (word.length < 3 && !/\d/.test(word) && !firstTimingStartsInOverlap) {
        continue;
      }
    }
    if (k === nextNormWithIdx.length) {
      return { text: "", sentenceTimings: null };
    }
    const cutRawIndex = nextNormWithIdx[k].rawIndex;
    const dedupedText = nextWords.slice(cutRawIndex).join(" ").trim();
    if (
      workingTimings &&
      workingTimings.length > 0 &&
      typeof workingTimings[0]?.text === "string"
    ) {
      let remainingDrop = cutRawIndex;
      const adjustedTimings = [];
      for (const span of workingTimings) {
        if (remainingDrop <= 0) {
          adjustedTimings.push(span);
          continue;
        }
        const spanWords = String(span.text || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (spanWords.length <= remainingDrop) {
          remainingDrop -= spanWords.length;
        } else {
          adjustedTimings.push({
            ...span,
            text: spanWords.slice(remainingDrop).join(" "),
            ...(Number.isFinite(span.startOffsetMs)
              ? { startOffsetMs: Math.max(span.startOffsetMs, overlapMs) }
              : {}),
          });
          remainingDrop = 0;
        }
      }
      workingTimings = adjustedTimings.length > 0 ? adjustedTimings : null;
    }
    return { text: dedupedText, sentenceTimings: workingTimings };
  }

  return { text: workingText, sentenceTimings: workingTimings };
}

// whisper-server's segments ({ start, end, text }, seconds from the start of the
// chunk's audio) in the shape Parakeet reports its sentences, so the seam
// dedup and the per-sentence row timing treat both engines alike.
function segmentsToSentenceTimings(segments) {
  if (!Array.isArray(segments)) return undefined;
  const timings = [];
  for (const segment of segments) {
    const text = typeof segment?.text === "string" ? segment.text.trim() : "";
    const start = Number(segment?.start);
    const end = Number(segment?.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    timings.push({
      text,
      startOffsetMs: Math.max(0, Math.round(start * 1000)),
      endOffsetMs: Math.max(0, Math.round(end * 1000)),
    });
  }
  return timings.length > 0 ? timings : undefined;
}

module.exports = {
  MIN_FRESH_CHUNK_MS,
  MAX_FRESH_CHUNK_MS,
  MAX_BACKLOG_CHUNK_MS,
  PAUSE_SILENCE_MS,
  OVERLAP_PREFIX_MS,
  bufferDurationMs,
  bufferEntriesDurationMs,
  localBufferEntry,
  describeLocalChunk,
  silenceEchoWindows,
  takeReadyLocalChunk,
  deduplicateChunkSeam,
  segmentsToSentenceTimings,
};
