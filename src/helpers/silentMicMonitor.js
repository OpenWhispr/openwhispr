export const SILENT_MIC_WARNING_DELAY_MS = 5000;
export const SILENT_MIC_RMS_THRESHOLD = 0.001;

export function createSilentMicMonitor({
  thresholdMs = SILENT_MIC_WARNING_DELAY_MS,
  rmsThreshold = SILENT_MIC_RMS_THRESHOLD,
  intervalMs = 0,
  now = () => Date.now(),
} = {}) {
  let silentSince = null;
  let silentSamples = 0;
  let silent = false;
  const reset = () => {
    silentSince = null;
    silentSamples = 0;
    return (silent = false);
  };
  const sample = (level, timestamp = now()) => {
    if (typeof level !== "number" || !Number.isFinite(level) || level < 0 || level > rmsThreshold) {
      return reset();
    }
    if (silentSince === null || timestamp < silentSince) {
      silentSince = timestamp;
      silentSamples = 0;
    }
    silentSamples += 1;
    const elapsed = timestamp - silentSince;
    const sampledDuration = intervalMs
      ? Math.min(elapsed, (silentSamples - 1) * intervalMs)
      : elapsed;
    return (silent = sampledDuration >= thresholdMs);
  };
  return { sample, reset, isSilent: () => silent };
}
