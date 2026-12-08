const FFT_SIZE = 512;
const LOG_GUARD = Math.pow(2, -24);
const STD_EPSILON = 1e-5;
const BYTE_TOKEN_RE = /^<0x([0-9A-Fa-f]{2})>$/;

const BIT_REV = new Uint16Array(FFT_SIZE);
const COS_TABLE = new Float32Array(FFT_SIZE / 2);
const SIN_TABLE = new Float32Array(FFT_SIZE / 2);

for (let i = 0; i < FFT_SIZE; i++) {
  let x = i;
  let r = 0;
  for (let b = 0; b < 9; b++) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV[i] = r;
}
for (let i = 0; i < FFT_SIZE / 2; i++) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

function fft512(re, im) {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REV[i];
    if (i < j) {
      let tmp = re[i];
      re[i] = re[j];
      re[j] = tmp;
      tmp = im[i];
      im[i] = im[j];
      im[j] = tmp;
    }
  }
  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const step = FFT_SIZE / len;
    for (let i = 0; i < FFT_SIZE; i += len) {
      for (let j = 0; j < half; j++) {
        const k = j * step;
        const wr = COS_TABLE[k];
        const wi = SIN_TABLE[k];
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wr - im[i + j + half] * wi;
        const vIm = re[i + j + half] * wi + im[i + j + half] * wr;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
      }
    }
  }
}

// Computes log-Mel spectrogram features per Cohere Transcribe 2 ONNX spec:
// pre-emphasis -> centered Hann window -> symmetric 512-pt FFT -> 128-bin mel
// -> log(E + 2^-24) -> per-bin valid-frame mean/std normalization + 1 zero pad frame.
function computeFeatures(samples, frontendFloat32, manifest) {
  const winSize = manifest.window_size || 400;
  const hopSize = manifest.hop_size || 160;
  const nMels = manifest.feature_bins || 128;
  const nBins = FFT_SIZE / 2 + 1;
  const preemph = manifest.preemphasis ?? 0.97;
  const window = frontendFloat32.subarray(0, winSize);
  const melMatrix = frontendFloat32.subarray(winSize, winSize + nMels * nBins);

  const sampleCount = samples.length;
  const emphasized = new Float32Array(sampleCount);
  if (sampleCount > 0) {
    emphasized[0] = samples[0];
    for (let t = 1; t < sampleCount; t++) {
      emphasized[t] = samples[t] - preemph * samples[t - 1];
    }
  }

  const validFrames = Math.floor(sampleCount / hopSize);
  const totalFrames = validFrames + 1;
  const features = new Float32Array(totalFrames * nMels);
  const mask = new Uint8Array(totalFrames);
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const power = new Float32Array(nBins);
  const padLeft = (FFT_SIZE - winSize) >> 1;
  const halfWin = winSize >> 1;

  for (let f = 0; f < validFrames; f++) {
    mask[f] = 1;
    const start = f * hopSize - halfWin;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < winSize; i++) {
      const idx = start + i;
      if (idx >= 0 && idx < sampleCount) {
        re[padLeft + i] = emphasized[idx] * window[i];
      }
    }
    fft512(re, im);
    for (let k = 0; k < nBins; k++) {
      power[k] = re[k] * re[k] + im[k] * im[k];
    }
    const frameOffset = f * nMels;
    for (let m = 0; m < nMels; m++) {
      const rowOffset = m * nBins;
      let sum = 0;
      for (let k = 0; k < nBins; k++) {
        sum += melMatrix[rowOffset + k] * power[k];
      }
      features[frameOffset + m] = Math.log(sum + LOG_GUARD);
    }
  }

  if (validFrames > 0) {
    for (let m = 0; m < nMels; m++) {
      let mean = 0;
      for (let f = 0; f < validFrames; f++) mean += features[f * nMels + m];
      mean /= validFrames;
      let varSum = 0;
      for (let f = 0; f < validFrames; f++) {
        const diff = features[f * nMels + m] - mean;
        varSum += diff * diff;
      }
      const std = validFrames > 1 ? Math.sqrt(varSum / (validFrames - 1)) : 0;
      const denom = std + STD_EPSILON;
      for (let f = 0; f < validFrames; f++) {
        features[f * nMels + m] = (features[f * nMels + m] - mean) / denom;
      }
    }
  }

  return { features, mask, totalFrames, validFrames, nMels };
}

// Splits waveforms longer than max_chunk_samples at lowest-energy windows near the boundary.
function splitLongAudio(samples, manifest) {
  const maxChunk = manifest.max_chunk_samples || 560000;
  if (samples.length <= maxChunk) return [samples];

  const searchSamples = Math.min(manifest.boundary_search_samples || 80000, maxChunk - 1);
  const windowSamples = Math.max(1, manifest.energy_window_samples || 1600);
  const chunks = [];
  let offset = 0;

  while (offset < samples.length) {
    if (samples.length - offset <= maxChunk) {
      chunks.push(samples.subarray(offset));
      break;
    }
    const limit = offset + maxChunk;
    const searchStart = Math.max(offset + windowSamples, limit - searchSamples);
    let bestCut = limit;
    let bestEnergy = Infinity;

    for (let pos = searchStart; pos + windowSamples <= limit; pos += windowSamples) {
      let energy = 0;
      for (let i = 0; i < windowSamples; i++) {
        const v = samples[pos + i];
        energy += v * v;
      }
      if (energy < bestEnergy) {
        bestEnergy = energy;
        bestCut = pos + (windowSamples >> 1);
      }
    }
    chunks.push(samples.subarray(offset, bestCut));
    offset = bestCut;
  }

  return chunks;
}

function createTokenDecoder(tokenizerJson) {
  const idToPiece = new Map();
  for (const [piece, id] of Object.entries(tokenizerJson.model?.vocab || {})) {
    idToPiece.set(id, piece);
  }
  const specialIds = new Set();
  for (const tok of tokenizerJson.added_tokens || []) {
    idToPiece.set(tok.id, tok.content);
    if (tok.special) specialIds.add(tok.id);
  }

  return function decodeTokens(ids) {
    const bytes = [];
    for (const id of ids) {
      if (specialIds.has(id)) continue;
      const piece = idToPiece.get(id);
      if (!piece) continue;
      const byteMatch = BYTE_TOKEN_RE.exec(piece);
      if (byteMatch) {
        bytes.push(parseInt(byteMatch[1], 16));
      } else {
        const replaced = piece.replace(/\u2581/g, " ");
        for (const byte of Buffer.from(replaced, "utf8")) bytes.push(byte);
      }
    }
    let text = Buffer.from(bytes).toString("utf8");
    if (text.startsWith(" ")) text = text.slice(1);
    return text.trim();
  };
}

function normalizeLanguageKey(language) {
  if (typeof language !== "string") return "auto";
  const base = language.trim().replace(/_/g, "-").split("-")[0].toLowerCase();
  return !base || base === "auto" ? "auto" : base;
}

function resolvePromptIds(manifest, language, transcriptMode = "clean") {
  const mode = transcriptMode === "verbatim" ? "verbatim" : "clean";
  const key = normalizeLanguageKey(language);
  const entry = manifest.prompts?.[key] || manifest.prompts?.auto;
  const ids = entry?.[mode] || entry?.clean || manifest.prompts?.auto?.clean;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error(`Missing prompt token IDs for language "${key}" (${mode})`);
  }
  return ids;
}

function argmax(values) {
  let bestId = 0;
  let bestVal = -Infinity;
  for (let i = 0; i < values.length; i++) {
    if (values[i] > bestVal) {
      bestVal = values[i];
      bestId = i;
    }
  }
  return bestId;
}

module.exports = {
  FFT_SIZE,
  fft512,
  computeFeatures,
  splitLongAudio,
  createTokenDecoder,
  normalizeLanguageKey,
  resolvePromptIds,
  argmax,
};
