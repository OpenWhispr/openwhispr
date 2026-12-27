// Silero VAD (MIT, Copyright 2020-present Silero Team) on ONNX Runtime, with the segmenting
// rules of sherpa-onnx's voice activity detector (Apache-2.0, Copyright 2023 Xiaomi Corporation).

const SAMPLE_RATE = 16000;
// A turn that runs past maxSpeechDuration ends at the next short, confident pause.
const LONG_TURN_MIN_SILENCE_SECONDS = 0.1;
const LONG_TURN_THRESHOLD = 0.9;
const NEGATIVE_THRESHOLD_MARGIN = 0.15;
const INITIAL_BUFFER_SAMPLES = SAMPLE_RATE * 60;
// Relative to the caller's recent sustained RMS so low-gain mics work too.
const ONSET_LEVEL_RATIO = 0.1;
const PEAK_LEVEL_RATIO = 2.5; // About 8 dB above typical voiced frames.
const LEVEL_HALF_LIFE_SECONDS = 30;

/** Samples addressed by their position in the stream, dropped from the front once used. */
function createSampleBuffer(capacity = INITIAL_BUFFER_SAMPLES) {
  let data = new Float32Array(capacity);
  let head = 0;
  let tail = 0;

  function read(start, length) {
    const target = new Float32Array(length);
    const offset = start % data.length;
    const firstPart = Math.min(length, data.length - offset);
    target.set(data.subarray(offset, offset + firstPart));
    target.set(data.subarray(0, length - firstPart), firstPart);
    return target;
  }

  return {
    get head() {
      return head;
    },
    get tail() {
      return tail;
    },
    get size() {
      return tail - head;
    },
    push(samples) {
      if (tail - head + samples.length > data.length) {
        const grown = new Float32Array(Math.max(data.length * 2, tail - head + samples.length));
        const kept = read(head, tail - head);
        // Positions keep counting, so the kept samples go where the new size addresses them.
        for (let index = 0; index < kept.length; index += 1) {
          grown[(head + index) % grown.length] = kept[index];
        }
        data = grown;
      }
      for (let index = 0; index < samples.length; index += 1) {
        data[(tail + index) % data.length] = samples[index];
      }
      tail += samples.length;
    },
    get: (start, length) => read(start, length),
    pop(count) {
      head += count;
    },
    reset() {
      head = 0;
      tail = 0;
    },
  };
}

/**
 * Turns per-window speech probabilities into speech segments. `readProbability` runs the
 * model on one window, and windows are read one at a time, so the caller must await each
 * acceptWaveform before the next.
 */
function createVoiceActivityDetector({ config, readProbability, resetModel = () => {} }) {
  const { windowSize } = config;
  const toSamples = (seconds) => Math.round(SAMPLE_RATE * seconds);
  const minSpeechSamples = toSamples(config.minSpeechDuration);
  const minSilenceSamples = toSamples(config.minSilenceDuration);
  const maxUtteranceSamples = toSamples(config.maxSpeechDuration);
  const threshold = Math.fround(config.threshold);
  const levelDecay = 0.5 ** (windowSize / (SAMPLE_RATE * LEVEL_HALF_LIFE_SECONDS));
  const lookBack = windowSize + minSpeechSamples;
  const buffer = createSampleBuffer();
  const segments = [];
  const voicedLevels = [];

  let pending = new Float32Array(0);
  let start = -1;
  let onsetSamples = 0;
  let silenceSamples = 0;
  let speechLevel = 0;
  let foregroundSamples = 0;
  let foregroundOnset = false;
  // A reset while a window is being read drops whatever that read finds.
  let generation = 0;

  function processWindow(probability, window, continuing) {
    let energy = 0;
    for (const sample of window) energy += sample * sample;
    const level = Math.sqrt(energy / windowSize);
    speechLevel *= levelDecay;

    // Count the first window too: five 32 ms windows meet a 150 ms minimum.
    if (start === -1) {
      onsetSamples = probability > threshold ? onsetSamples + windowSize : 0;
      // A brief impact over distant speech shouldn't inherit its onset time.
      // Require a full speech minimum for peaks, two windows at ordinary levels.
      foregroundSamples =
        onsetSamples && level >= speechLevel * ONSET_LEVEL_RATIO
          ? foregroundSamples + windowSize
          : 0;
      const required = level > speechLevel * PEAK_LEVEL_RATIO ? minSpeechSamples : 2 * windowSize;
      if (!onsetSamples) foregroundOnset = false;
      else if (continuing || !speechLevel || foregroundSamples >= required) foregroundOnset = true;
      buffer.pop(Math.max(0, buffer.size - lookBack));
      if (onsetSamples >= minSpeechSamples && foregroundOnset) {
        start = buffer.head;
        onsetSamples = 0;
        foregroundSamples = 0;
        foregroundOnset = false;
      }
      return;
    }

    const longTurn = buffer.size > maxUtteranceSamples;
    const releaseThreshold =
      (longTurn ? LONG_TURN_THRESHOLD : threshold) - NEGATIVE_THRESHOLD_MARGIN;
    if (probability > Math.max(releaseThreshold, 0.01)) {
      voicedLevels.push(level);
      silenceSamples = 0;
      return;
    }
    silenceSamples += windowSize;
    // Keep the first quiet window with the word. Measuring the pause from
    // its start instead can send Smart Turn a clipped clause too early.
    const required = longTurn ? toSamples(LONG_TURN_MIN_SILENCE_SECONDS) : minSilenceSamples;
    if (silenceSamples - windowSize < required) return;

    // A burst can fill the upper fifth of a short utterance. Limit its effect
    // on the next reply relative to the median of the voiced frames.
    if (voicedLevels.length >= 5) {
      voicedLevels.sort((a, b) => a - b);
      const median = voicedLevels[Math.floor((voicedLevels.length - 1) * 0.5)];
      const upper = voicedLevels[Math.floor((voicedLevels.length - 1) * 0.8)];
      speechLevel = Math.max(speechLevel, Math.min(upper, median * PEAK_LEVEL_RATIO));
    }
    voicedLevels.length = 0;
    const end = buffer.tail - required;
    segments.push({ start, samples: buffer.get(start, end - start) });
    buffer.pop(end - buffer.head);
    start = -1;
    silenceSamples = 0;
  }

  async function acceptWaveform(samples, continuing = false) {
    const joined = new Float32Array(pending.length + samples.length);
    joined.set(pending);
    joined.set(samples, pending.length);
    const windows = Math.floor(joined.length / windowSize);
    pending = joined.slice(windows * windowSize);
    if (windows === 0) return;

    const startedIn = generation;
    for (let index = 0; index < windows; index += 1) {
      const window = joined.slice(index * windowSize, (index + 1) * windowSize);
      buffer.push(window);
      const probability = await readProbability(window);
      if (startedIn !== generation) return;
      processWindow(probability, window, continuing);
    }
  }

  return {
    acceptWaveform,
    isDetected: () => start !== -1,
    hasPendingSpeech: () => foregroundOnset,
    isEmpty: () => segments.length === 0,
    front: () => segments[0],
    pop: () => void segments.shift(),
    reset() {
      generation += 1;
      segments.length = 0;
      buffer.reset();
      resetModel();
      pending = new Float32Array(0);
      start = -1;
      onsetSamples = 0;
      silenceSamples = 0;
      speechLevel = 0;
      voicedLevels.length = 0;
      foregroundSamples = 0;
      foregroundOnset = false;
    },
  };
}

async function createSileroVad({ ort, sessionOptions, config }) {
  const session = await ort.InferenceSession.create(config.model, sessionOptions(1));
  const emptyState = () => new ort.Tensor("float32", new Float32Array(128), [2, 1, 64]);
  let hidden = emptyState();
  let cell = emptyState();
  let modelGeneration = 0;

  return {
    ...createVoiceActivityDetector({
      config,
      readProbability: async (window) => {
        const startedIn = modelGeneration;
        const output = await session.run({
          x: new ort.Tensor("float32", window, [1, window.length]),
          h: hidden,
          c: cell,
        });
        if (startedIn === modelGeneration) {
          hidden = output.new_h;
          cell = output.new_c;
        }
        return output.prob.data[0];
      },
      resetModel: () => {
        modelGeneration += 1;
        hidden = emptyState();
        cell = emptyState();
      },
    }),
    release: () => Promise.resolve(session.release?.()).catch(() => {}),
  };
}

module.exports = { createSampleBuffer, createSileroVad, createVoiceActivityDetector };
