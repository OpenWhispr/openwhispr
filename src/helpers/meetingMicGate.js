const { MEETING_MIC_ACTIVITY_RMS, toInt16Samples } = require("../utils/audioUtils");

const MEETING_MIC_SILENCE_RMS = 0.0015;
const MEETING_MIC_SILENCE_PEAK = 0.05;
const MEETING_MIC_BLEED_RMS_CEILING = 0.018;
const MEETING_MIC_BLEED_PEAK_CEILING = 0.07;

const SEND = Object.freeze({ action: "send", reason: null });

function computeChunkStats(buffer) {
  const samples = toInt16Samples(buffer);
  if (samples.length === 0) {
    return { rms: 0, peak: 0, sampleCount: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const n = samples[i] / 0x7fff;
    sumSq += n * n;
    const abs = n < 0 ? -n : n;
    if (abs > peak) peak = abs;
  }
  return { rms: Math.sqrt(sumSq / samples.length), peak, sampleCount: samples.length };
}

function resolveMicChunkAction({
  mode,
  source,
  rms,
  peak,
  sampleCount,
  isSystemSpeaking,
  bleedObserved = true,
  echoAnalysis = null,
  localSpeechActive = false,
}) {
  if (!sampleCount) return SEND;

  const isMic = source === "mic";
  const silent = rms < MEETING_MIC_SILENCE_RMS && peak < MEETING_MIC_SILENCE_PEAK;
  const quiet = rms < MEETING_MIC_BLEED_RMS_CEILING && peak < MEETING_MIC_BLEED_PEAK_CEILING;
  const echoState = echoAnalysis?.state ?? null;
  const analysisRms = echoAnalysis?.rms ?? rms;
  const hasLocalSpeech =
    echoState !== "suspected_render_bleed" &&
    (localSpeechActive ||
      (analysisRms >= MEETING_MIC_ACTIVITY_RMS &&
        (echoState === "double_talk" || echoState === "clean_local")));

  if (mode === "local") {
    if (silent) return { action: "skip", reason: "silence" };
    if (isMic && bleedObserved && quiet && !hasLocalSpeech && isSystemSpeaking()) {
      return { action: "skip", reason: "system_dominant" };
    }
    return SEND;
  }

  if (!isMic) return SEND;
  if (silent) return { action: "zero", reason: "silence" };
  if (bleedObserved && quiet && !hasLocalSpeech && isSystemSpeaking()) {
    return { action: "zero", reason: "bleed_floor" };
  }
  return SEND;
}

module.exports = {
  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
  MEETING_MIC_BLEED_RMS_CEILING,
  MEETING_MIC_BLEED_PEAK_CEILING,
  computeChunkStats,
  resolveMicChunkAction,
};
