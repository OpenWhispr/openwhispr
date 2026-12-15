const {
  buildMergedCandidates,
  transcriptEchoesSystem,
  transcriptPartialEchoesSystem,
} = require("./transcriptText");

const PARTIAL_CONTEXT_MAX_AGE_MS = 8000;
const PARTIAL_ECHO_WINDOW_MS = 6000;
const PARTIAL_ECHO_MERGE_LIMIT = 3;
const MAX_PARTIAL_ECHO_DEFER_MS = 25000;
const PARTIAL_ECHO_DEFER_STEP_MS = 2000;

function createMeetingPartialEchoTracker({
  getRecentSystemSegments = () => [],
  isRecentBleed = () => false,
  isRecentTextEcho = () => false,
  onConfirmedTextEcho = () => {},
} = {}) {
  let latestMic = "";
  let latestMicAt = 0;
  let latestSystem = "";
  let latestSystemAt = 0;

  const hasActiveSystemPartial = (now) =>
    Boolean(latestSystem) && now - latestSystemAt <= PARTIAL_CONTEXT_MAX_AGE_MS;

  const hasActiveMicPartial = (now) =>
    Boolean(latestMic) && now - latestMicAt <= PARTIAL_CONTEXT_MAX_AGE_MS;

  const buildSystemContexts = (now, extraSegment = null) => {
    const segments = getRecentSystemSegments() || [];
    const activeSystemPartial = hasActiveSystemPartial(now)
      ? { text: latestSystem, timestamp: latestSystemAt, endTimestamp: now }
      : null;

    const combinedSegments = activeSystemPartial ? [...segments, activeSystemPartial] : segments;
    return buildMergedCandidates({
      segments: combinedSegments,
      timestamp: now,
      windowMs: PARTIAL_ECHO_WINDOW_MS,
      mergeLimit: PARTIAL_ECHO_MERGE_LIMIT,
      extraSegment,
    });
  };

  const micEchoesContexts = (micText, now, extraSegment = null) => {
    if (!micText) return false;
    const contexts = buildSystemContexts(now, extraSegment);
    if (!contexts.length) return false;

    for (const ctx of contexts) {
      if (transcriptPartialEchoesSystem(micText, ctx, { recentBleed: false })) {
        // Only record confirmed session bleed when meaningful content words matched,
        // never on a stopword-only opening phrase like "To them, they are".
        if (transcriptEchoesSystem(micText, ctx)) {
          onConfirmedTextEcho(now);
        }
        return true;
      }
    }

    if (isRecentBleed(now)) {
      for (const ctx of contexts) {
        if (transcriptPartialEchoesSystem(micText, ctx, { recentBleed: true })) {
          return true;
        }
      }
    }

    return false;
  };

  return {
    reset() {
      latestMic = "";
      latestMicAt = 0;
      latestSystem = "";
      latestSystemAt = 0;
    },

    hasRecentTextEcho(now = Date.now()) {
      return Boolean(isRecentTextEcho(now));
    },

    recordConfirmedTextEcho(now = Date.now()) {
      onConfirmedTextEcho(now);
    },

    onSystemPartial(text, now = Date.now()) {
      latestSystem = text || "";
      latestSystemAt = latestSystem ? now : 0;
      if (latestSystem && hasActiveMicPartial(now) && micEchoesContexts(latestMic, now)) {
        latestMic = "";
        latestMicAt = 0;
        return { shouldClearMicPartial: true };
      }
      return { shouldClearMicPartial: false };
    },

    onMicPartial(text, now = Date.now()) {
      if (!text) {
        latestMic = "";
        latestMicAt = 0;
        return { suppress: false };
      }
      if (micEchoesContexts(text, now)) {
        latestMic = "";
        latestMicAt = 0;
        return { suppress: true };
      }
      latestMic = text;
      latestMicAt = now;
      return { suppress: false };
    },

    onSystemFinal(text, timestamp = null, endTimestamp = null, now = Date.now()) {
      latestSystem = "";
      latestSystemAt = 0;
      if (
        text &&
        hasActiveMicPartial(now) &&
        micEchoesContexts(latestMic, now, {
          text,
          timestamp: timestamp ?? now,
          ...(endTimestamp != null ? { endTimestamp } : {}),
        })
      ) {
        latestMic = "";
        latestMicAt = 0;
        return { shouldClearMicPartial: true };
      }
      return { shouldClearMicPartial: false };
    },

    onMicFinal(text, now = Date.now()) {
      latestMic = "";
      latestMicAt = 0;
      if (!text || !hasActiveSystemPartial(now)) {
        return { echoesActiveSystemPartial: false };
      }
      if (transcriptEchoesSystem(text, latestSystem, { allowThreeWordVerbatim: false })) {
        onConfirmedTextEcho(now);
        return { echoesActiveSystemPartial: true };
      }
      if (
        isRecentBleed(now) &&
        transcriptEchoesSystem(text, latestSystem, { allowThreeWordVerbatim: true })
      ) {
        return { echoesActiveSystemPartial: true };
      }
      return { echoesActiveSystemPartial: false };
    },

    shouldDeferPendingMicFinal(entry, now = Date.now()) {
      if (
        !entry?.text ||
        !hasActiveSystemPartial(now) ||
        entry.queuedAt == null ||
        now - entry.queuedAt >= MAX_PARTIAL_ECHO_DEFER_MS
      ) {
        return false;
      }
      const allowThreeWordVerbatim = Boolean(
        entry.micSuppression?.recentTextEcho || isRecentBleed(now)
      );
      if (transcriptEchoesSystem(entry.text, latestSystem, { allowThreeWordVerbatim })) {
        entry.releaseAt = now + PARTIAL_ECHO_DEFER_STEP_MS;
        return true;
      }
      return false;
    },
  };
}

module.exports = {
  createMeetingPartialEchoTracker,
};
