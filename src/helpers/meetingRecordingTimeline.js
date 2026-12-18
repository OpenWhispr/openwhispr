const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_LINE_MS = 1200;
const MAX_LINE_MS = 15000;
const MS_PER_WORD = 400;

const isEpoch = (value) => Number.isFinite(value) && value > 1e9;

function streamOffsetForElapsed(gaps, elapsed) {
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  let prevSkipped = 0;
  for (const gap of gaps || []) {
    const beforeGapElapsed = gap.offsetMs + prevSkipped;
    if (elapsed <= beforeGapElapsed) return Math.max(0, elapsed - prevSkipped);
    const afterGapElapsed = gap.offsetMs + gap.skippedMs;
    if (elapsed <= afterGapElapsed) return gap.offsetMs;
    prevSkipped = gap.skippedMs;
  }
  return Math.max(0, elapsed - prevSkipped);
}

function lineRangeKey(source, timestamp) {
  if (!Number.isFinite(timestamp)) return null;
  return `${source || ""}|${timestamp.toFixed(2)}`;
}

function toEpoch(manifest, value) {
  if (!Number.isFinite(value)) return null;
  if (isEpoch(value)) return value;
  if (!isEpoch(manifest?.startMs)) return null;
  return manifest.startMs + value * 1000;
}

function estimateLineMs(text) {
  const words = String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(MIN_LINE_MS, Math.min(MAX_LINE_MS, Math.max(1, words) * MS_PER_WORD));
}

function lineEpochRange(manifest, line, nextLineStart = null) {
  if (!line) return null;
  const start = toEpoch(manifest, line.timestamp);
  if (start == null) return null;
  const known = manifest?.lineRanges?.[lineRangeKey(line.source, line.timestamp)];
  const knownEnd = toEpoch(manifest, known);
  if (knownEnd != null && knownEnd > start) return { start, end: knownEnd };
  const estimate = start + estimateLineMs(line.text);
  const next = toEpoch(manifest, nextLineStart);
  const end = next != null && next > start ? Math.min(next, estimate) : estimate;
  return { start, end };
}

function trackRange(manifest, source, epochStart, epochEnd) {
  const track = manifest?.tracks?.[source];
  if (!track || !Number.isFinite(track.firstSampleAt)) return null;
  if (!Number.isFinite(epochStart) || !Number.isFinite(epochEnd) || epochEnd <= epochStart) {
    return null;
  }
  const startOffset = streamOffsetForElapsed(track.gaps, epochStart - track.firstSampleAt);
  let endOffset = streamOffsetForElapsed(track.gaps, epochEnd - track.firstSampleAt);
  if (Number.isFinite(track.durationMs)) endOffset = Math.min(endOffset, track.durationMs);
  if (endOffset - startOffset <= 0) return null;
  return { offsetMs: startOffset, durationMs: endOffset - startOffset };
}

function trackCovers(track, epoch) {
  if (!track || !Number.isFinite(track.firstSampleAt) || !Number.isFinite(epoch)) return false;
  const skipped = (track.gaps || []).reduce((max, gap) => Math.max(max, gap.skippedMs || 0), 0);
  const end = track.firstSampleAt + (track.durationMs ?? 0) + skipped;
  return epoch >= track.firstSampleAt - 2000 && epoch <= end + 2000;
}

function manifestForLine(manifests, line) {
  if (!line || !Array.isArray(manifests)) return null;
  if (line.recordingId)
    return manifests.find((manifest) => manifest.id === line.recordingId) || null;
  if (!isEpoch(line.timestamp)) {
    return manifests.length === 1 && isEpoch(manifests[0].startMs) ? manifests[0] : null;
  }
  return (
    manifests.find((manifest) => trackCovers(manifest.tracks?.[line.source], line.timestamp)) ||
    null
  );
}

const DEFAULT_RETENTION_DAYS = 30;

function recordingExpiresAt(createdAt, retentionDays) {
  if (!Number.isFinite(createdAt)) return null;
  const days =
    Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : DEFAULT_RETENTION_DAYS;
  return createdAt + days * DAY_MS;
}

function daysLeft(expiresAt, now = Date.now()) {
  if (!Number.isFinite(expiresAt)) return null;
  return Math.max(0, Math.ceil((expiresAt - now) / DAY_MS));
}

module.exports = {
  DAY_MS,
  daysLeft,
  estimateLineMs,
  isEpoch,
  lineEpochRange,
  lineRangeKey,
  manifestForLine,
  recordingExpiresAt,
  streamOffsetForElapsed,
  toEpoch,
  trackCovers,
  trackRange,
};
