const { hasMultiWordEchoPhrase } = require("./transcriptText");

const MAX_SYSTEM_ECHO_MIC_RATIO = 1.35;

/**
 * Partitions buffered ("risky") meeting mic finals into entries still inside
 * their holdback window, confirmed system-audio duplicates, and entries to
 * release.
 *
 * Policy: a text match (`isDuplicate`) is the only condition that may drop a
 * held-back segment. Audio-only echo evidence delays a segment, never
 * discards it — field logs showed genuine local speech scoring correlations
 * of 0.73–0.81 during double-talk, above every audio gate. Released segments
 * with bleed flags can still be retracted when a matching system transcript
 * arrives late (see removeRacingMicEntriesFor in ipcHandlers.js).
 */
const partitionPendingMicFinals = ({
  pending,
  now,
  force = false,
  isDuplicate,
  shouldDefer = null,
}) => {
  const deferred = [];
  const duplicates = [];
  const releases = [];

  for (const entry of pending) {
    if (!force && entry.releaseAt > now) {
      deferred.push(entry);
      continue;
    }

    if (isDuplicate(entry)) {
      duplicates.push(entry);
      continue;
    }

    if (!force && shouldDefer && shouldDefer(entry, now)) {
      deferred.push(entry);
      continue;
    }

    releases.push(entry);
  }

  return { deferred, duplicates, releases };
};

/**
 * A committed mic segment may be retracted by an arriving system transcript
 * when the two plausibly describe the same audio. Capture timestamps race
 * directly for segments committed on arrival; held-back segments commit only
 * after their holdback window, so their confirming transcript — delayed by up
 * to a transcription cycle — races their commit time instead. Without the
 * commit-time comparison, a segment released at capture + holdback could
 * never be retracted: the confirming transcript always arrives more than
 * `holdback` away from the capture timestamp.
 */
const isWithinRetractWindow = ({
  candidate,
  systemTimestamp,
  systemEndTimestamp = null,
  windowMs,
}) => {
  const systemEnd =
    systemEndTimestamp != null && systemEndTimestamp >= systemTimestamp
      ? systemEndTimestamp
      : systemTimestamp;
  const candidateEnd = Math.max(candidate.timestamp, candidate.endTimestamp ?? candidate.timestamp);
  if (Math.max(0, candidate.timestamp - systemEnd, systemTimestamp - candidateEnd) <= windowMs) {
    return true;
  }

  return (
    candidate.committedAt != null &&
    systemEnd >= candidate.timestamp &&
    Math.abs(candidate.committedAt - systemEnd) <= windowMs
  );
};

/**
 * A mic final is "risky" (held back rather than committed on arrival) when
 * acoustic bleed evidence exists for the segment, during brief startup warmup
 * before bleed can be ruled out (when native AEC is off), or when the system
 * was speaking and bleed was recently observed in this session.
 * Bare `systemSpeaking` without bleed evidence (e.g. headphone calls) or active
 * AEC without residual bleed does NOT trigger holdback.
 * @returns {boolean}
 */
const isRiskyMicDuplicateProfile = ({
  suppression = null,
  inStartupWarmup = false,
  aecEnabled = false,
  recentBleedObserved = false,
  recentTextEchoObserved = false,
  echoesActiveSystemPartial = false,
} = {}) => {
  const hasActualBleed =
    !!suppression &&
    (suppression.reason === "double_talk" ||
      suppression.reason === "render_bleed" ||
      !!suppression.hasBleedEvidence ||
      !!suppression.likelyRenderBleed);

  if (hasActualBleed || echoesActiveSystemPartial) {
    return true;
  }

  if (suppression?.systemSpeaking && recentTextEchoObserved) {
    return true;
  }

  if (aecEnabled) {
    return false;
  }

  if (inStartupWarmup) {
    return true;
  }

  return !!(suppression?.systemSpeaking && recentBleedObserved);
};

/**
 * Whether the system tap was speaking over a mic final that was not clearly louder than it.
 * The ratio is only measured over bleed-like chunks, so none (`null`) says nothing either way.
 */
const isSystemEchoCandidate = (suppression) =>
  !!suppression?.systemSpeaking &&
  (suppression.averageMicToSystemRatio == null ||
    suppression.averageMicToSystemRatio <= MAX_SYSTEM_ECHO_MIC_RATIO);

/**
 * Text-layer duplicate check for a mic final: strict overlap when bleed
 * evidence exists, relaxed overlap for double-talk, and a near-verbatim match
 * (`unflaggedEcho`) for a multi-word line with no audio evidence that was spoken
 * over system audio. `hasNearbyTranscriptMatch` is ipcHandlers' closure over
 * the committed system segments.
 */
const isDuplicateMicSegment = ({
  text,
  timestamp,
  endTimestamp = null,
  suppression = null,
  allowThreeWordVerbatim = false,
  hasNearbyTranscriptMatch,
}) => {
  const endOpt = endTimestamp != null ? { endTimestamp } : null;
  if (
    suppression?.likelyRenderBleed ||
    suppression?.hasBleedEvidence ||
    suppression?.reason === "render_bleed"
  ) {
    if (
      endOpt
        ? hasNearbyTranscriptMatch("system", text, timestamp, endOpt)
        : hasNearbyTranscriptMatch("system", text, timestamp)
    ) {
      return true;
    }
  } else if (
    isSystemEchoCandidate(suppression) &&
    hasMultiWordEchoPhrase(text, { allowThreeWordVerbatim }) &&
    hasNearbyTranscriptMatch("system", text, timestamp, {
      ...(endOpt ?? {}),
      unflaggedEcho: true,
      ...(allowThreeWordVerbatim ? { allowThreeWordVerbatim: true } : {}),
    })
  ) {
    return true;
  }

  if (suppression?.reason === "double_talk") {
    return hasNearbyTranscriptMatch("system", text, timestamp, {
      ...(endOpt ?? {}),
      relaxed: true,
    });
  }

  return false;
};

/**
 * Indices (descending) of committed mic segments that an arriving system final
 * proves to be echo. Every row is checked against its own window: the windows
 * differ per candidate, so an out-of-window row says nothing about older ones.
 */
const selectRacingMicEntryIndices = ({
  segments,
  systemText,
  systemTimestamp,
  systemEndTimestamp = null,
  recentTextEcho = false,
  hasNearbyTranscriptMatch,
  duplicateWindowMs,
  retractWindowMs,
}) => {
  const removedIndices = [];
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const candidate = segments[i];
    if (candidate.source !== "mic" || candidate.timestamp == null) continue;
    const hasBleedFlags =
      candidate.hasBleedEvidence ||
      candidate.likelyRenderBleed ||
      candidate.suppressionReason === "render_bleed";
    const isDoubleTalk = candidate.suppressionReason === "double_talk";
    const allowThreeWordVerbatim = Boolean(recentTextEcho || candidate.recentTextEcho);
    const hasSystemSpeakingEchoRisk =
      !!candidate.systemSpeaking &&
      hasMultiWordEchoPhrase(candidate.text, { allowThreeWordVerbatim });
    if (systemTimestamp != null) {
      const windowMs =
        hasBleedFlags || hasSystemSpeakingEchoRisk ? duplicateWindowMs : retractWindowMs;
      if (!isWithinRetractWindow({ candidate, systemTimestamp, systemEndTimestamp, windowMs })) {
        continue;
      }
    }
    const hasMicDuplicateRisk = hasBleedFlags || hasSystemSpeakingEchoRisk || isDoubleTalk;
    const overlapsSystem = hasNearbyTranscriptMatch("system", candidate.text, candidate.timestamp, {
      endTimestamp: candidate.endTimestamp ?? null,
      extraSegment: {
        text: systemText,
        timestamp: systemTimestamp,
        ...(systemEndTimestamp != null ? { endTimestamp: systemEndTimestamp } : {}),
      },
      relaxed: isDoubleTalk,
      unflaggedEcho: !isDoubleTalk && !hasBleedFlags,
      allowThreeWordVerbatim,
    });
    if (hasMicDuplicateRisk && overlapsSystem) {
      removedIndices.push(i);
    }
  }
  return removedIndices;
};

/**
 * Splits the pending (held-back) mic finals into those that overlap an
 * arriving system final (`removed`) and the rest (`kept`). No risk-flag check
 * today — any overlapping pending final is dropped (design plan Phase 2 routes
 * this into the pending pipeline).
 */
const partitionOverlappingPendingMicFinals = ({
  pending,
  systemText,
  systemTimestamp,
  systemEndTimestamp = null,
  recentTextEcho = false,
  hasNearbyTranscriptMatch,
}) => {
  const kept = [];
  const removed = [];
  for (const candidate of pending) {
    const suppression = candidate.micSuppression || null;
    const hasBleedFlags = !!(
      suppression?.likelyRenderBleed ||
      suppression?.hasBleedEvidence ||
      suppression?.reason === "render_bleed"
    );
    const isDoubleTalk = suppression?.reason === "double_talk";
    const allowThreeWordVerbatim = Boolean(recentTextEcho || suppression?.recentTextEcho);
    const isUnflaggedSystemHoldback =
      !hasBleedFlags && !isDoubleTalk && !!suppression?.systemSpeaking;
    if (
      isUnflaggedSystemHoldback &&
      (!isSystemEchoCandidate(suppression) ||
        !hasMultiWordEchoPhrase(candidate.text, { allowThreeWordVerbatim }))
    ) {
      kept.push(candidate);
      continue;
    }
    const overlapsSystem = hasNearbyTranscriptMatch("system", candidate.text, candidate.timestamp, {
      endTimestamp: candidate.endTimestamp ?? null,
      extraSegment: {
        text: systemText,
        timestamp: systemTimestamp,
        ...(systemEndTimestamp != null ? { endTimestamp: systemEndTimestamp } : {}),
      },
      relaxed: isDoubleTalk,
      ...(isUnflaggedSystemHoldback ? { unflaggedEcho: true, allowThreeWordVerbatim } : {}),
    });
    (overlapsSystem ? removed : kept).push(candidate);
  }
  return { kept, removed };
};

module.exports = {
  partitionPendingMicFinals,
  isWithinRetractWindow,
  isRiskyMicDuplicateProfile,
  isSystemEchoCandidate,
  isDuplicateMicSegment,
  selectRacingMicEntryIndices,
  partitionOverlappingPendingMicFinals,
};
