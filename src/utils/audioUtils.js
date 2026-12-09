// Causal linear-phase Blackman-windowed sinc 3:2 polyphase FIR for 24 kHz -> 16 kHz.
// Group delay of 7.5 input samples keeps both phases within the current 3-sample group,
// so chunked streaming is zero-lookahead and bit-identical to one-shot conversion.
const DOWNSAMPLE_CUTOFF = 7000 / 24000;
const DOWNSAMPLE_HISTORY = 15;

function buildLinearPhaseKernel(numTaps) {
  const kernel = new Float64Array(numTaps);
  const center = (numTaps - 1) / 2;
  let sum = 0;
  for (let k = 0; k < numTaps; k += 1) {
    const x = k - center;
    const sinc =
      Math.abs(x) < 1e-12
        ? 2 * DOWNSAMPLE_CUTOFF
        : Math.sin(2 * Math.PI * DOWNSAMPLE_CUTOFF * x) / (Math.PI * x);
    const wPos = (k + 0.5) / numTaps;
    const blackman =
      0.42 - 0.5 * Math.cos(2 * Math.PI * wPos) + 0.08 * Math.cos(4 * Math.PI * wPos);
    kernel[k] = sinc * blackman;
    sum += kernel[k];
  }
  for (let k = 0; k < numTaps; k += 1) {
    kernel[k] /= sum;
  }
  return kernel;
}

const PHASE_KERNELS = [buildLinearPhaseKernel(16), buildLinearPhaseKernel(17)];

function createDownsample24kTo16kState() {
  return {
    prev: new Int16Array(DOWNSAMPLE_HISTORY),
    initialized: false,
  };
}

function downsample24kTo16k(pcmBuffer, state = null) {
  const inputLength = pcmBuffer.length >> 1;
  const outputLength = Math.floor(inputLength / 1.5);
  const output = new Int16Array(outputLength);
  if (inputLength === 0) {
    return Buffer.from(output.buffer);
  }

  let input;
  if ((pcmBuffer.byteOffset & 1) === 0) {
    input = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, inputLength);
  } else {
    input = new Int16Array(inputLength);
    for (let i = 0; i < inputLength; i += 1) {
      input[i] = pcmBuffer.readInt16LE(i * 2);
    }
  }

  let prev = null;
  const firstSample = input[0];
  if (state) {
    if (!state.initialized) {
      state.prev.fill(firstSample);
      state.initialized = true;
    }
    prev = state.prev;
  }

  for (let i = 0; i < outputLength; i += 1) {
    const phase = i & 1;
    const kernel = PHASE_KERNELS[phase];
    const base = (i >> 1) * 3 - DOWNSAMPLE_HISTORY + phase;
    let acc = 0;
    if (base >= 0) {
      for (let k = 0; k < kernel.length; k += 1) {
        acc += input[base + k] * kernel[k];
      }
    } else {
      for (let k = 0; k < kernel.length; k += 1) {
        const idx = base + k;
        const sample = idx < 0 ? (prev ? prev[DOWNSAMPLE_HISTORY + idx] : firstSample) : input[idx];
        acc += sample * kernel[k];
      }
    }
    const rounded = Math.round(acc);
    output[i] = rounded < -32768 ? -32768 : rounded > 32767 ? 32767 : rounded;
  }

  if (prev) {
    if (inputLength >= DOWNSAMPLE_HISTORY) {
      prev.set(input.subarray(inputLength - DOWNSAMPLE_HISTORY, inputLength), 0);
    } else {
      prev.copyWithin(0, inputLength);
      prev.set(input, DOWNSAMPLE_HISTORY - inputLength);
    }
  }

  return Buffer.from(output.buffer);
}

function pcm16ToWav(pcmBuffer, sampleRate = 16000, channels = 1) {
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function pcm16ToFloat32(pcmBuffer) {
  const input = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.length / 2);
  const output = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    output[i] = input[i] / 32768;
  }
  return output;
}

// Energy floors below which a meeting channel is treated as silent. Shared by
// the echo-leak detector and the auto-end activity monitor so both agree on
// what "audible" means.
const MEETING_MIC_ACTIVITY_RMS = 0.006;
const MEETING_SYSTEM_ACTIVITY_RMS = 0.004;

// RMS of raw s16le PCM in [0, 1]. Tolerates the odd-length and unaligned
// buffers that helper stdout reads produce (an Int16Array view would throw on
// an odd byteOffset), which is why it doesn't reuse pcm16ToFloat32.
function computePcm16Rms(pcmBuffer) {
  if (!pcmBuffer || pcmBuffer.length < 2) return 0;

  const sampleCount = pcmBuffer.length >> 1;
  let sumSquares = 0;

  if ((pcmBuffer.byteOffset & 1) === 0) {
    const samples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      const sample = samples[i] / 32768;
      sumSquares += sample * sample;
    }
  } else {
    for (let i = 0; i < sampleCount; i++) {
      const sample = pcmBuffer.readInt16LE(i * 2) / 32768;
      sumSquares += sample * sample;
    }
  }

  return Math.sqrt(sumSquares / sampleCount);
}

module.exports = {
  createDownsample24kTo16kState,
  downsample24kTo16k,
  pcm16ToWav,
  pcm16ToFloat32,
  computePcm16Rms,
  MEETING_MIC_ACTIVITY_RMS,
  MEETING_SYSTEM_ACTIVITY_RMS,
};
