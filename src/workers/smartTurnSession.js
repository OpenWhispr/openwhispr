// Pipecat Smart Turn v3 end-of-turn classifier on ONNX Runtime Web (WASM).
// WASM, not onnxruntime-node: it covers Intel Macs, which onnxruntime-node
// >= 1.24 has no binding for.
const {
  prepareSmartTurnAudio,
  whisperLogMel,
  SMART_TURN_MELS,
  SMART_TURN_FRAMES,
} = require("../helpers/smartTurnFeatures");

const { clampWasmThreads } = require("./voiceOrt");

async function createSmartTurnSession({ model, numThreads = 4 }) {
  const ort = require("onnxruntime-web");
  ort.env.wasm.numThreads = clampWasmThreads(numThreads);
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
  try {
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];

    /** Probability (0-1) that the speaker has finished, from up to the last 8 s of 16 kHz audio. */
    async function predict(samples) {
      const features = whisperLogMel(prepareSmartTurnAudio(samples));
      const outputs = await session.run({
        [inputName]: new ort.Tensor("float32", features, [1, SMART_TURN_MELS, SMART_TURN_FRAMES]),
      });
      return Number(outputs[outputName].data[0]);
    }

    // The first WASM run compiles kernels (~2x a warm run); pay it at load time.
    await predict(new Float32Array(16000));
    return { predict, release: () => Promise.resolve(session.release?.()).catch(() => {}) };
  } catch (error) {
    await Promise.resolve(session.release?.()).catch(() => {});
    throw error;
  }
}

module.exports = { createSmartTurnSession };
