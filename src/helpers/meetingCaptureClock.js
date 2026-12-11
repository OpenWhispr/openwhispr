// A 24 kHz mono PCM16 meeting track carries 48 bytes per millisecond.
const captureStartFromDelivery = (buffer, deliveredAt) => deliveredAt - buffer.length / 48;

// bytesPerMs may be a function for a stream whose rate is only known once its
// session opens.
function createMeetingCaptureClock(bytesPerMs = 48) {
  const resolveRate = typeof bytesPerMs === "function" ? bytesPerMs : () => bytesPerMs;
  let bytes = 0;
  let firstSampleAt = null;
  let skippedMs = 0;
  const gaps = [];
  return {
    get firstSampleAt() {
      return firstSampleAt;
    },
    append(buffer, capturedAt) {
      firstSampleAt ??= capturedAt;
      const offsetMs = bytes / resolveRate();
      const observedSkip = capturedAt - firstSampleAt - offsetMs;
      if (observedSkip > skippedMs + 250) {
        skippedMs = observedSkip;
        gaps.push({ offsetMs, skippedMs });
      } else if (observedSkip < skippedMs) {
        // Delivery only gives an upper bound on capture time. After a stall,
        // consecutive reads can drain a backlog faster than realtime. Trim the
        // newest inferred gaps first so an earlier, real pause stays in place.
        skippedMs = Math.max(0, observedSkip);
        while (gaps.length && (gaps.at(-2)?.skippedMs ?? 0) >= skippedMs) gaps.pop();
        if (gaps.length) gaps.at(-1).skippedMs = skippedMs;
        if (observedSkip < 0) firstSampleAt += observedSkip;
      }
      bytes += buffer.length;
    },
    elapsedMs(offsetMs, endExclusive = false) {
      // A window ending exactly where capture paused still belongs to the
      // earlier audio. A word starting there belongs to the resumed stream.
      const gap = gaps.findLast((point) =>
        endExclusive ? point.offsetMs < offsetMs : point.offsetMs <= offsetMs
      );
      return offsetMs + (gap?.skippedMs ?? 0);
    },
    // The reverse of elapsedMs: where in the recording the audio captured at that
    // time sits. A time inside a pause maps to where the recording resumes.
    offsetMs(elapsedMs) {
      let skipped = 0;
      for (const gap of gaps) {
        if (elapsedMs < gap.offsetMs + skipped) break;
        if (elapsedMs < gap.offsetMs + gap.skippedMs) return gap.offsetMs;
        skipped = gap.skippedMs;
      }
      return elapsedMs - skipped;
    },
  };
}

module.exports = { captureStartFromDelivery, createMeetingCaptureClock };
