function normalizeOnnxProvider(provider) {
  return provider === "cuda" || provider === "dml" ? provider : "cpu";
}

function buildOnnxWorkerSpawnEnv({
  cudaLibDir = null,
  gpuUuid = null,
  platform = process.platform,
  baseEnv = process.env,
} = {}) {
  const env = { ...baseEnv };
  if (cudaLibDir && platform === "linux") {
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${cudaLibDir}:${env.LD_LIBRARY_PATH}` : cudaLibDir;
  }
  if (cudaLibDir || gpuUuid) {
    env.CUDA_DEVICE_ORDER = "PCI_BUS_ID";
  }
  if (gpuUuid) {
    env.CUDA_VISIBLE_DEVICES = gpuUuid;
  }
  return env;
}

module.exports = {
  normalizeOnnxProvider,
  buildOnnxWorkerSpawnEnv,
};
