// Kaldi-compatible log-mel filterbank features for the 3D-Speaker CAMPPlus
// speaker-embedding model. The model was trained on kaldi fbank + per-utterance
// mean normalization (3D-Speaker FBank mean_nor=True), so the preprocessing here
// mirrors that exactly: per-frame DC-offset removal, 0.97 pre-emphasis, a Povey
// window, triangular mel filters evaluated in mel-frequency space, and CMN.
//
// Any change that alters the produced feature/embedding space MUST bump
// EMBEDDING_VERSION in src/constants/speakerDetection.json so stored embeddings
// are re-enrolled instead of matched cross-space.

const FBANK_SAMPLE_RATE = 16000;
const FBANK_FRAME_LENGTH_MS = 25;
const FBANK_FRAME_SHIFT_MS = 10;
const FBANK_NUM_MELS = 80;
const FBANK_FRAME_LENGTH = Math.round((FBANK_SAMPLE_RATE * FBANK_FRAME_LENGTH_MS) / 1000);
const FBANK_FRAME_SHIFT = Math.round((FBANK_SAMPLE_RATE * FBANK_FRAME_SHIFT_MS) / 1000);
const FBANK_FFT_SIZE = 512;
const FBANK_LOW_FREQ = 20;
const FBANK_PREEMPH_COEFF = 0.97;
// Kaldi floors mel energies at float epsilon before taking the log.
const FBANK_ENERGY_FLOOR = 1.1920929e-7;

function hzToMel(freq) {
  return 1127 * Math.log(1 + freq / 700);
}

let _melFilterbank = null;
function getMelFilterbank() {
  if (_melFilterbank) return _melFilterbank;

  const numBins = FBANK_FFT_SIZE / 2 + 1;
  const highFreq = FBANK_SAMPLE_RATE / 2;
  const melLow = hzToMel(FBANK_LOW_FREQ);
  const melHigh = hzToMel(highFreq);
  const melDelta = (melHigh - melLow) / (FBANK_NUM_MELS + 1);

  // Mel frequency of each FFT bin center. Kaldi evaluates the triangular filters
  // in mel space at each bin's true frequency rather than snapping to bin indices.
  const binMel = new Float64Array(numBins);
  for (let k = 0; k < numBins; k++) {
    binMel[k] = hzToMel((k * FBANK_SAMPLE_RATE) / FBANK_FFT_SIZE);
  }

  const filter = new Float32Array(numBins);
  _melFilterbank = new Array(FBANK_NUM_MELS);
  for (let m = 0; m < FBANK_NUM_MELS; m++) {
    const leftMel = melLow + m * melDelta;
    const centerMel = melLow + (m + 1) * melDelta;
    const rightMel = melLow + (m + 2) * melDelta;
    // Each triangle covers a contiguous span of bins; store only the nonzero slice.
    let start = -1;
    let end = 0;
    for (let k = 0; k < numBins; k++) {
      const mel = binMel[k];
      if (mel <= leftMel || mel >= rightMel) continue;
      if (start === -1) start = k;
      end = k + 1;
      filter[k] =
        mel <= centerMel
          ? (mel - leftMel) / (centerMel - leftMel)
          : (rightMel - mel) / (rightMel - centerMel);
    }
    _melFilterbank[m] = {
      start: start === -1 ? 0 : start,
      weights: start === -1 ? new Float32Array(0) : filter.slice(start, end),
    };
  }

  return _melFilterbank;
}

let _poveyWindow = null;
function getPoveyWindow() {
  if (_poveyWindow) return _poveyWindow;
  const window = new Float32Array(FBANK_FRAME_LENGTH);
  for (let i = 0; i < FBANK_FRAME_LENGTH; i++) {
    window[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FBANK_FRAME_LENGTH - 1)), 0.85);
  }
  _poveyWindow = window;
  return _poveyWindow;
}

let _fftTables = null;
function getFFTTables() {
  if (_fftTables) return _fftTables;
  const n = FBANK_FFT_SIZE;

  const bitReversed = new Uint16Array(n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    bitReversed[i] = j;
  }

  // Twiddles of the stage with half-length h sit at h..2h-1. They come from the
  // repeated multiplication the FFT used to do inline, not from Math.cos per entry:
  // that differs in the last bits, and features must not change (EMBEDDING_VERSION).
  const twiddleRe = new Float64Array(n);
  const twiddleIm = new Float64Array(n);
  for (let half = 1; half < n; half <<= 1) {
    const angle = (-2 * Math.PI) / (half * 2);
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    let curRe = 1;
    let curIm = 0;
    for (let j = 0; j < half; j++) {
      twiddleRe[half + j] = curRe;
      twiddleIm[half + j] = curIm;
      const tmpRe = curRe * wRe - curIm * wIm;
      curIm = curRe * wIm + curIm * wRe;
      curRe = tmpRe;
    }
  }

  _fftTables = { bitReversed, twiddleRe, twiddleIm };
  return _fftTables;
}

function realFFT(frame, re, im, powerSpectrum) {
  const n = FBANK_FFT_SIZE;
  const { bitReversed, twiddleRe, twiddleIm } = getFFTTables();
  re.fill(0);
  im.fill(0);
  for (let i = 0; i < frame.length && i < n; i++) re[bitReversed[i]] = frame[i];

  for (let half = 1; half < n; half <<= 1) {
    for (let i = 0; i < n; i += half * 2) {
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const wRe = twiddleRe[half + j];
        const wIm = twiddleIm[half + j];
        const vRe = re[b] * wRe - im[b] * wIm;
        const vIm = re[b] * wIm + im[b] * wRe;
        re[b] = re[a] - vRe;
        im[b] = im[a] - vIm;
        re[a] += vRe;
        im[a] += vIm;
      }
    }
  }

  const numBins = n / 2 + 1;
  for (let i = 0; i < numBins; i++) {
    powerSpectrum[i] = re[i] * re[i] + im[i] * im[i];
  }
}

function computeFbank(samples) {
  const numFrames = Math.max(
    0,
    Math.floor((samples.length - FBANK_FRAME_LENGTH) / FBANK_FRAME_SHIFT) + 1
  );
  if (numFrames === 0) return null;

  const window = getPoveyWindow();
  const melBank = getMelFilterbank();
  const features = new Float32Array(numFrames * FBANK_NUM_MELS);
  const frame = new Float32Array(FBANK_FRAME_LENGTH);
  const re = new Float64Array(FBANK_FFT_SIZE);
  const im = new Float64Array(FBANK_FFT_SIZE);
  const power = new Float32Array(FBANK_FFT_SIZE / 2 + 1);

  for (let f = 0; f < numFrames; f++) {
    const frameStart = f * FBANK_FRAME_SHIFT;
    for (let i = 0; i < FBANK_FRAME_LENGTH; i++) {
      frame[i] = samples[frameStart + i] || 0;
    }

    // Kaldi window processing order: remove DC offset, pre-emphasize, then window.
    let mean = 0;
    for (let i = 0; i < FBANK_FRAME_LENGTH; i++) mean += frame[i];
    mean /= FBANK_FRAME_LENGTH;
    for (let i = 0; i < FBANK_FRAME_LENGTH; i++) frame[i] -= mean;

    for (let i = FBANK_FRAME_LENGTH - 1; i > 0; i--) {
      frame[i] -= FBANK_PREEMPH_COEFF * frame[i - 1];
    }
    frame[0] -= FBANK_PREEMPH_COEFF * frame[0];

    for (let i = 0; i < FBANK_FRAME_LENGTH; i++) frame[i] *= window[i];

    realFFT(frame, re, im, power);
    for (let m = 0; m < FBANK_NUM_MELS; m++) {
      let energy = 0;
      const { start: binStart, weights } = melBank[m];
      for (let k = 0; k < weights.length; k++) {
        energy += weights[k] * power[binStart + k];
      }
      features[f * FBANK_NUM_MELS + m] = Math.log(Math.max(energy, FBANK_ENERGY_FLOOR));
    }
  }

  // Per-utterance cepstral mean normalization (3D-Speaker FBank mean_nor=True):
  // subtract each mel band's mean over time. This is what makes the embedding
  // invariant to overall loudness/channel and keeps CAMPPlus on its training
  // distribution — without it embeddings collapse into a narrow, non-discriminative cone.
  for (let m = 0; m < FBANK_NUM_MELS; m++) {
    let mean = 0;
    for (let f = 0; f < numFrames; f++) mean += features[f * FBANK_NUM_MELS + m];
    mean /= numFrames;
    for (let f = 0; f < numFrames; f++) features[f * FBANK_NUM_MELS + m] -= mean;
  }

  return { features, numFrames };
}

module.exports = {
  computeFbank,
  FBANK_SAMPLE_RATE,
  FBANK_FRAME_LENGTH,
  FBANK_FRAME_SHIFT,
  FBANK_NUM_MELS,
  FBANK_FFT_SIZE,
};
