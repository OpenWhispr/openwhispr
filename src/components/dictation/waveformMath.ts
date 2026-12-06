// Direction A ("Silky ChatGPT Tape"): 19 visible 2px bars separated by 2px gaps
// inside a 74px lane, gliding continuously left at 30px/s (~133ms per pitch).
// One offscreen buffer bar sits at the right edge so bars lock their height
// before entering the visible lane and glide without mid-flight height jitter.
export const WAVEFORM_BAR_COUNT = 19;
export const WAVEFORM_TRACK_BAR_COUNT = WAVEFORM_BAR_COUNT + 1;
export const WAVEFORM_BAR_WIDTH_PX = 2;
export const WAVEFORM_BAR_GAP_PX = 2;
export const WAVEFORM_BAR_PITCH_PX = WAVEFORM_BAR_WIDTH_PX + WAVEFORM_BAR_GAP_PX;
export const WAVEFORM_LANE_WIDTH_PX =
  WAVEFORM_BAR_COUNT * WAVEFORM_BAR_WIDTH_PX + (WAVEFORM_BAR_COUNT - 1) * WAVEFORM_BAR_GAP_PX;
export const WAVEFORM_BAR_MIN_PX = 2;
export const WAVEFORM_BAR_MAX_PX = 22;
export const WAVEFORM_QUIET_OPACITY = 0.3;
export const WAVEFORM_ACTIVE_OPACITY = 0.94;
export const WAVEFORM_SCROLL_SPEED_PX_PER_SEC = 30;
export const WAVEFORM_EDGE_FADE_LEFT_PX = 8;
export const WAVEFORM_EDGE_FADE_RIGHT_PX = 6;

// Nineteen-bar silhouette for the non-recording resting preview: dotted edges
// rising into crisp asymmetric peaks. Live recording renders only measured
// microphone levels, never this static profile.
export const RESTING_WAVE_SILHOUETTE = [
  2, 4, 8, 13, 6, 3, 9, 16, 11, 5, 19, 22, 14, 7, 16, 12, 6, 4, 2,
];

// Quiet Bluetooth HFP / AirPods speech often sits around 0.006-0.025 RMS
// because transcription capture disables browser AGC, while built-in mics sit
// around 0.03-0.16. Tracking a decaying speech peak above a gentle ambient
// noise floor lets quiet headsets span the full vertical lane without letting
// hot mics clip into a flat wall or room hiss puff up into bars.
const NOISE_FLOOR_MIN = 0.0025;
const NOISE_FLOOR_MAX = 0.008;
const PEAK_FLOOR = 0.016;
const DEFAULT_REFERENCE_PEAK = 0.06;
const DEFAULT_SAMPLE_DT_SEC = WAVEFORM_BAR_PITCH_PX / WAVEFORM_SCROLL_SPEED_PX_PER_SEC;
const PEAK_DECAY_TAU_SEC = 3.2;
const FLOOR_DROP_TAU_SEC = 0.18;
const FLOOR_RISE_TAU_SEC = 2.2;
const LEVEL_EXPONENT = 0.72;

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

export const normalizeWaveformLevel = (
  rms: number,
  referencePeak = DEFAULT_REFERENCE_PEAK,
  noiseFloor = NOISE_FLOOR_MIN
): number => {
  const signal = Math.max(0, rms - noiseFloor);
  if (signal <= 0) return 0;
  const ceiling = Math.max(PEAK_FLOOR, referencePeak);
  return Math.pow(clamp01(signal / ceiling), LEVEL_EXPONENT);
};

export const resolveWaveformBarHeight = (
  rms: number,
  maxPx = WAVEFORM_BAR_MAX_PX,
  referencePeak = DEFAULT_REFERENCE_PEAK,
  noiseFloor = NOISE_FLOOR_MIN
): number =>
  WAVEFORM_BAR_MIN_PX +
  normalizeWaveformLevel(rms, referencePeak, noiseFloor) * (maxPx - WAVEFORM_BAR_MIN_PX);

export const resolveWaveformBarOpacity = (normalizedLevel: number): number => {
  if (normalizedLevel <= 0.01) return WAVEFORM_QUIET_OPACITY;
  return (
    WAVEFORM_QUIET_OPACITY +
    clamp01(normalizedLevel * 1.4) * (WAVEFORM_ACTIVE_OPACITY - WAVEFORM_QUIET_OPACITY)
  );
};

export interface WaveformBarSample {
  normalized: number;
  heightPx: number;
  opacity: number;
}

/**
 * Stateful per-recording envelope tracker that adapts to microphone gain
 * (from quiet AirPods/Bluetooth headsets to loud desktop mics) while keeping
 * silence at a crisp dotted baseline.
 */
export function createWaveformLevelTracker(maxPx = WAVEFORM_BAR_MAX_PX) {
  let noiseFloor = NOISE_FLOOR_MIN;
  let peak = PEAK_FLOOR;

  return {
    reset() {
      noiseFloor = NOISE_FLOOR_MIN;
      peak = PEAK_FLOOR;
    },
    next(rms: number | null, dtSec = DEFAULT_SAMPLE_DT_SEC): WaveformBarSample {
      const safeDt = Number.isFinite(dtSec) && dtSec > 0 ? dtSec : DEFAULT_SAMPLE_DT_SEC;
      const peakDecay = Math.exp(-safeDt / PEAK_DECAY_TAU_SEC);

      if (rms === null || !Number.isFinite(rms) || rms <= 0) {
        peak = Math.max(PEAK_FLOOR, peak * peakDecay);
        return { normalized: 0, heightPx: WAVEFORM_BAR_MIN_PX, opacity: WAVEFORM_QUIET_OPACITY };
      }

      if (rms < noiseFloor) {
        const dropRate = 1 - Math.exp(-safeDt / FLOOR_DROP_TAU_SEC);
        noiseFloor = Math.max(NOISE_FLOOR_MIN, noiseFloor + (rms - noiseFloor) * dropRate);
      } else if (rms < Math.min(NOISE_FLOOR_MAX, noiseFloor * 2.2)) {
        const riseRate = 1 - Math.exp(-safeDt / FLOOR_RISE_TAU_SEC);
        noiseFloor = Math.min(NOISE_FLOOR_MAX, noiseFloor + (rms - noiseFloor) * riseRate);
      }

      const signal = Math.max(0, rms - noiseFloor);
      peak = Math.max(PEAK_FLOOR, peak * peakDecay, signal);

      const normalized = signal <= 0 ? 0 : Math.pow(clamp01(signal / peak), LEVEL_EXPONENT);
      return {
        normalized,
        heightPx: WAVEFORM_BAR_MIN_PX + normalized * (maxPx - WAVEFORM_BAR_MIN_PX),
        opacity: resolveWaveformBarOpacity(normalized),
      };
    },
  };
}
