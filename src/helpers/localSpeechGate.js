const SILENCE_RMS_THRESHOLD = 0.002;
const SPEECH_WINDOW_RMS_THRESHOLD = 0.003;
const SPEECH_WINDOW_PEAK_THRESHOLD = 0.02;
const STRONG_SPEECH_RMS_THRESHOLD = 0.006;
// Room noise stays level, speech doesn't (#367).
const FLAT_LEVEL_RATIO = 4;
const BACKGROUND_PERCENTILE = 0.2;

export const createLocalSpeechGateState = () => ({
  peakRms: 0,
  peakAmplitude: 0,
  windowCount: 0,
  windowRms: [],
  speechWindowCount: 0,
  consecutiveSpeechWindows: 0,
  maxConsecutiveSpeechWindows: 0,
});

export const recordLocalSpeechWindow = (state, rms, peak) => {
  if (!state) {
    return null;
  }

  state.windowCount += 1;
  state.windowRms.push(rms);
  state.peakRms = Math.max(state.peakRms, rms);
  state.peakAmplitude = Math.max(state.peakAmplitude, peak);

  const isSpeechWindow = rms >= SPEECH_WINDOW_RMS_THRESHOLD && peak >= SPEECH_WINDOW_PEAK_THRESHOLD;
  if (!isSpeechWindow) {
    state.consecutiveSpeechWindows = 0;
    return state;
  }

  state.speechWindowCount += 1;
  state.consecutiveSpeechWindows += 1;
  state.maxConsecutiveSpeechWindows = Math.max(
    state.maxConsecutiveSpeechWindows,
    state.consecutiveSpeechWindows
  );
  return state;
};

const recordSamples = (state, samples, fullScale) => {
  if (!samples.length) return state;
  let sum = 0;
  let peak = 0;
  for (const sample of samples) {
    const value = sample / fullScale;
    sum += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  return recordLocalSpeechWindow(state, Math.sqrt(sum / samples.length), peak);
};

// 8-bit samples read quiet noise as speech (#4120).
export const recordFloatSpeechWindow = (state, samples) => recordSamples(state, samples, 1);

export const recordPcm16SpeechWindow = (state, buffer) =>
  recordSamples(state, new Int16Array(buffer), 0x8000);

const hasFlatLevel = ({ peakRms, windowRms }) => {
  const sorted = windowRms.toSorted((a, b) => a - b);
  const background = sorted[Math.floor(sorted.length * BACKGROUND_PERCENTILE)];
  return peakRms <= background * FLAT_LEVEL_RATIO;
};

export const getLocalSpeechGateDecision = (state) => {
  if (!state?.windowCount) {
    return { skip: false, reason: "unavailable" };
  }

  const metrics = {
    peakRms: state.peakRms,
    peakAmplitude: state.peakAmplitude,
    windowCount: state.windowCount,
    speechWindowCount: state.speechWindowCount,
    maxConsecutiveSpeechWindows: state.maxConsecutiveSpeechWindows,
  };

  const isFlat = hasFlatLevel(state);

  if (isFlat && state.peakRms < SILENCE_RMS_THRESHOLD) {
    return { skip: true, reason: "silence", ...metrics };
  }

  const hasSpeech = state.speechWindowCount >= 1 || state.peakRms >= STRONG_SPEECH_RMS_THRESHOLD;

  if (isFlat && !hasSpeech) {
    return { skip: true, reason: "insufficient_speech", ...metrics };
  }

  return { skip: false, reason: "speech_detected", ...metrics };
};
