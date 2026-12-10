const test = require("node:test");
const assert = require("node:assert/strict");

const { createDownsample24kTo16kState, downsample24kTo16k } = require("../../src/utils/audioUtils");

function makeSinePcm24k(frequencyHz, durationSec, amplitude = 0.8) {
  const sampleCount = Math.round(24000 * durationSec);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const val = amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / 24000);
    samples[i] = Math.round(val * 32767);
  }
  return Buffer.from(samples.buffer);
}

function rmsSteadyState(pcmBuffer, trimSamples = 64) {
  const samples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.length >> 1);
  let sumSq = 0;
  let count = 0;
  for (let i = trimSamples; i < samples.length - trimSamples; i += 1) {
    const v = samples[i] / 32768;
    sumSq += v * v;
    count += 1;
  }
  return Math.sqrt(sumSq / count);
}

test("downsample24kTo16k preserves exact 3:2 output length and handles empty/short buffers", () => {
  assert.equal(downsample24kTo16k(Buffer.alloc(0)).length, 0);
  assert.equal(downsample24kTo16k(Buffer.alloc(2)).length, 0);
  assert.equal(downsample24kTo16k(Buffer.alloc(4)).length, 2);
  // 2400 samples @ 24 kHz (100 ms) -> 1600 samples @ 16 kHz (3200 bytes)
  assert.equal(downsample24kTo16k(Buffer.alloc(4800)).length, 3200);
});

test("downsample24kTo16k maintains unit DC gain and clamps Int16 bounds", () => {
  const dc = new Int16Array(600).fill(12345);
  const out = downsample24kTo16k(Buffer.from(dc.buffer));
  const outSamples = new Int16Array(out.buffer, out.byteOffset, out.length >> 1);
  assert.equal(outSamples.length, 400);
  for (let i = 0; i < outSamples.length; i += 1) {
    assert.ok(Math.abs(outSamples[i] - 12345) <= 1, `sample ${i} was ${outSamples[i]}`);
  }

  const maxPos = new Int16Array(120).fill(32767);
  const outMax = downsample24kTo16k(Buffer.from(maxPos.buffer));
  const outMaxSamples = new Int16Array(outMax.buffer, outMax.byteOffset, outMax.length >> 1);
  assert.ok(outMaxSamples.every((s) => s >= -32768 && s <= 32767));
});

test("downsample24kTo16k preserves speech passband (1 kHz & 4 kHz) with minimal attenuation", () => {
  for (const freqHz of [1000, 4000]) {
    const input = makeSinePcm24k(freqHz, 0.2, 0.8);
    const inputRms = rmsSteadyState(input);
    const output = downsample24kTo16k(input);
    const outputRms = rmsSteadyState(output);
    const ratio = outputRms / inputRms;
    assert.ok(
      ratio > 0.95 && ratio < 1.05,
      `passband ${freqHz} Hz gain ratio ${ratio.toFixed(4)} out of range`
    );
  }
});

test("downsample24kTo16k strongly attenuates stopband frequencies above 8 kHz Nyquist (anti-aliasing)", () => {
  // 10 kHz at 24 kHz would alias to 6 kHz under naive linear interpolation (~0.25 amplitude).
  const input = makeSinePcm24k(10000, 0.2, 0.8);
  const inputRms = rmsSteadyState(input);
  const output = downsample24kTo16k(input);
  const outputRms = rmsSteadyState(output);
  const attenuationDb = 20 * Math.log10(outputRms / inputRms);
  assert.ok(
    attenuationDb < -30,
    `expected > 30 dB attenuation at 10 kHz, got ${attenuationDb.toFixed(1)} dB`
  );
});

test("downsample24kTo16k stateful carry stays bit-identical across arbitrary non-multiple-of-3 chunk sizes", () => {
  const full = makeSinePcm24k(1200, 0.05, 0.7); // 1200 samples (multiple of 3)
  const expected = downsample24kTo16k(full);

  const state = createDownsample24kTo16kState();
  const sampleChunkSizes = [1, 1, 2, 4, 5, 7, 13, 1, 17, 29, 31, 64, 128];
  const outputs = [];
  let sampleOffset = 0;
  let idx = 0;
  const totalSamples = full.length >> 1;
  while (sampleOffset < totalSamples) {
    const take = Math.min(
      totalSamples - sampleOffset,
      sampleChunkSizes[idx % sampleChunkSizes.length]
    );
    outputs.push(
      downsample24kTo16k(full.subarray(sampleOffset * 2, (sampleOffset + take) * 2), state)
    );
    sampleOffset += take;
    idx += 1;
  }

  assert.equal(state.remainderLength, 0);
  assert.deepEqual(Buffer.concat(outputs), expected);
});
