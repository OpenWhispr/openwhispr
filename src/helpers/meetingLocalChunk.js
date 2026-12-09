const {
  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
  computeChunkStats,
} = require("./meetingMicGate");

const BYTES_PER_SAMPLE = 2;
const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_FRAME_MS = 100;
const MIN_BOUNDARY_CHUNK_MS = 1500;
const MIN_SPEAKER_CHANGE_CHUNK_MS = 350;
const MAX_LOCAL_CHUNK_MS = 6000;
const HARD_MAX_LOCAL_CHUNK_MS = 9000;
const LOCAL_CHUNK_POLL_MS = 500;
const DEFAULT_QUIET_SEARCH_WINDOW_MS = 1000;

function bufferDurationMs(buffer, sampleRate = DEFAULT_SAMPLE_RATE) {
  return ((buffer.length / BYTES_PER_SAMPLE) * 1000) / sampleRate;
}

function bufferedDurationMs(entries, { sampleRate = DEFAULT_SAMPLE_RATE } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  let total = 0;
  for (const entry of entries) {
    if (entry?.buffer?.length) {
      total += bufferDurationMs(entry.buffer, sampleRate);
    }
  }
  return total;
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

function describeLocalChunk(
  entries,
  { sampleRate = DEFAULT_SAMPLE_RATE, frameMs = DEFAULT_FRAME_MS } = {}
) {
  if (!entries.length) return null;

  const frameBytes = Math.round((frameMs / 1000) * sampleRate) * BYTES_PER_SAMPLE;
  let speechStartAt = null;
  let speechEndAt = null;

  for (const { buffer, startAt } of entries) {
    const entryEndAt = startAt + bufferDurationMs(buffer, sampleRate);
    // Frames never cross entries, so a gap between entries can't shift later frames' times.
    for (let offset = 0, index = 0; offset < buffer.length; offset += frameBytes, index += 1) {
      const frame = buffer.subarray(offset, Math.min(buffer.length, offset + frameBytes));
      if (!isAudible(computeChunkStats(frame))) continue;
      const frameStartAt = startAt + index * frameMs;
      speechStartAt ??= frameStartAt;
      speechEndAt = Math.min(frameStartAt + frameMs, entryEndAt);
    }
  }

  const last = entries[entries.length - 1];
  const startAt = entries[0].startAt;
  const endAt = last.startAt + bufferDurationMs(last.buffer, sampleRate);

  return {
    pcm: Buffer.concat(entries.map(({ buffer }) => buffer)),
    startAt,
    endAt,
    speechStartAt: speechStartAt ?? startAt,
    speechEndAt: speechEndAt ?? endAt,
  };
}

/**
 * Sample-accurately split buffered 16-bit mono PCM entries around splitAtMs.
 * Never splits mid-sample (always aligned to BYTES_PER_SAMPLE = 2).
 */
function splitLocalBuffersAtTime(entries, splitAtMs, { sampleRate = DEFAULT_SAMPLE_RATE } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { before: [], after: [] };
  }
  if (!Number.isFinite(splitAtMs)) {
    return { before: entries.slice(), after: [] };
  }

  const before = [];
  const after = [];

  for (const entry of entries) {
    const { buffer, startAt } = entry;
    if (!buffer?.length) continue;
    const durationMs = bufferDurationMs(buffer, sampleRate);
    const endAt = startAt + durationMs;

    if (endAt <= splitAtMs) {
      before.push(entry);
      continue;
    }
    if (startAt >= splitAtMs) {
      after.push(entry);
      continue;
    }

    const offsetSamples = Math.round(((splitAtMs - startAt) / 1000) * sampleRate);
    const splitBytes = Math.max(
      0,
      Math.min(buffer.length - (buffer.length % BYTES_PER_SAMPLE), offsetSamples * BYTES_PER_SAMPLE)
    );
    if (splitBytes > 0) {
      before.push({ buffer: buffer.subarray(0, splitBytes), startAt });
    }
    if (splitBytes < buffer.length) {
      const consumedMs = bufferDurationMs(buffer.subarray(0, splitBytes), sampleRate);
      after.push({ buffer: buffer.subarray(splitBytes), startAt: startAt + consumedMs });
    }
  }

  return { before, after };
}

/**
 * Find the quietest frame timestamp inside the trailing searchWindowMs of entries
 * (guaranteeing at least minChunkMs before the split), for clean cuts on long
 * single-speaker monologues.
 */
function entriesHaveAudibleAudio(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  for (const entry of entries) {
    if (entry?.buffer?.length && isAudible(computeChunkStats(entry.buffer))) {
      return true;
    }
  }
  return false;
}

function findQuietSplitPointMs(
  entries,
  {
    minChunkMs = MIN_BOUNDARY_CHUNK_MS,
    maxSplitMs = null,
    searchWindowMs = DEFAULT_QUIET_SEARCH_WINDOW_MS,
    sampleRate = DEFAULT_SAMPLE_RATE,
    frameMs = 50,
  } = {}
) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const firstStart = entries[0].startAt;
  const last = entries[entries.length - 1];
  const rawLastEnd = last.startAt + bufferDurationMs(last.buffer, sampleRate);
  const effectiveEnd = Number.isFinite(maxSplitMs) ? Math.min(rawLastEnd, maxSplitMs) : rawLastEnd;
  if (effectiveEnd - firstStart <= minChunkMs) return effectiveEnd;

  const searchStart = Math.max(firstStart + minChunkMs, effectiveEnd - searchWindowMs);
  const frameBytes = Math.max(
    BYTES_PER_SAMPLE,
    Math.round((frameMs / 1000) * sampleRate) * BYTES_PER_SAMPLE
  );

  let bestRms = Infinity;
  let bestSplitMs = effectiveEnd;

  for (const { buffer, startAt } of entries) {
    if (!buffer?.length) continue;
    const entryEnd = startAt + bufferDurationMs(buffer, sampleRate);
    if (entryEnd < searchStart || startAt > effectiveEnd) continue;

    for (let offset = 0; offset < buffer.length; offset += frameBytes) {
      const endOffset = Math.min(buffer.length, offset + frameBytes);
      const frame = buffer.subarray(offset, endOffset);
      if (frame.length < BYTES_PER_SAMPLE) continue;
      const frameStart = startAt + ((offset / BYTES_PER_SAMPLE) * 1000) / sampleRate;
      const frameDur = bufferDurationMs(frame, sampleRate);
      const frameMid = frameStart + frameDur / 2;
      if (frameMid < searchStart || frameMid > effectiveEnd) continue;

      const { rms } = computeChunkStats(frame);
      if (rms < bestRms) {
        bestRms = rms;
        bestSplitMs = frameMid;
      }
    }
  }

  return bestSplitMs;
}

/**
 * Under backpressure (queue.length > maxDepth), coalesce adjacent queued chunks
 * ONLY when they belong to the same audio source and share the same speakerId.
 * Never merges across a speaker boundary so single-speaker bubbles stay intact
 * for models without word timestamps (Cohere Nano, Cohere 2B, Parakeet, Whisper).
 */
function coalesceLocalChunkQueue(queue, { maxDepth = 4 } = {}) {
  if (!Array.isArray(queue) || queue.length <= maxDepth) {
    return Array.isArray(queue) ? queue.slice() : [];
  }

  const result = queue.slice();
  while (result.length > maxDepth) {
    let merged = false;
    for (let i = 0; i < result.length - 1; i += 1) {
      const a = result[i];
      const b = result[i + 1];
      if (a.source !== b.source) continue;
      const sameSpeaker =
        (a.speakerId ?? null) === (b.speakerId ?? null) &&
        !(a.speakerId === null && b.speakerId === null && a.source === "system" && a.boundarySplit);
      if (!sameSpeaker) continue;

      const mergedEntries =
        a.entries || b.entries ? [...(a.entries || []), ...(b.entries || [])] : undefined;
      result.splice(i, 2, {
        source: a.source,
        speakerId: a.speakerId ?? null,
        boundarySplit: Boolean(b.boundarySplit),
        ...(mergedEntries ? { entries: mergedEntries } : {}),
        chunk: {
          pcm: Buffer.concat([a.chunk.pcm, b.chunk.pcm]),
          startAt: a.chunk.startAt,
          endAt: b.chunk.endAt,
          speechStartAt: Math.min(a.chunk.speechStartAt, b.chunk.speechStartAt),
          speechEndAt: Math.max(a.chunk.speechEndAt, b.chunk.speechEndAt),
        },
      });
      merged = true;
      break;
    }
    if (!merged) break;
  }

  return result;
}

module.exports = {
  MIN_BOUNDARY_CHUNK_MS,
  MIN_SPEAKER_CHANGE_CHUNK_MS,
  MAX_LOCAL_CHUNK_MS,
  HARD_MAX_LOCAL_CHUNK_MS,
  LOCAL_CHUNK_POLL_MS,
  DEFAULT_QUIET_SEARCH_WINDOW_MS,
  bufferDurationMs,
  bufferedDurationMs,
  entriesHaveAudibleAudio,
  localBufferEntry,
  describeLocalChunk,
  splitLocalBuffersAtTime,
  findQuietSplitPointMs,
  coalesceLocalChunkQueue,
};
