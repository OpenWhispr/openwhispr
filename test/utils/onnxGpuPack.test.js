const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/onnxGpuPack.ts");

const baseStatus = (overrides = {}) => ({
  platform: "linux",
  arch: "x64",
  gpuInfo: { hasNvidiaGpu: false, cudaSupported: false, onnxCudaSupported: false },
  cuda: {
    supported: true,
    downloaded: false,
    needsUpdate: false,
    downloading: false,
    path: null,
    bundledGpu: false,
    totalDownloadBytes: 1_100_000_000,
    gpuFailed: false,
    gpuFailReason: null,
    inUse: false,
  },
  directml: {
    supported: false,
    enabled: false,
    available: false,
    gpuFailed: false,
    gpuFailReason: null,
    inUse: false,
  },
  activeProvider: "cpu",
  gpuAccelerated: false,
  running: false,
  starting: false,
  ...overrides,
});

test("pickOnnxGpuBackend picks Linux CUDA for Turing+ with R580+ driver", async () => {
  const { pickOnnxGpuBackend } = await load();
  const status = baseStatus({
    gpuInfo: { hasNvidiaGpu: true, cudaSupported: true, onnxCudaSupported: true },
  });
  assert.equal(pickOnnxGpuBackend(status), "cuda");
});

test("pickOnnxGpuBackend refuses CUDA offer for Pascal or older drivers below ONNX floor", async () => {
  const { pickOnnxGpuBackend } = await load();
  const status = baseStatus({
    gpuInfo: { hasNvidiaGpu: true, cudaSupported: true, onnxCudaSupported: false },
  });
  assert.equal(pickOnnxGpuBackend(status), null);
});

test("pickOnnxGpuBackend returns inUse backend even if hardware is below floor (e.g. failed pack)", async () => {
  const { pickOnnxGpuBackend } = await load();
  const status = baseStatus({
    gpuInfo: { hasNvidiaGpu: true, cudaSupported: true, onnxCudaSupported: false },
    cuda: { ...baseStatus().cuda, downloaded: true, gpuFailed: true, inUse: true },
  });
  assert.equal(pickOnnxGpuBackend(status), "cuda");
});

test("pickOnnxGpuBackend offers outdated CUDA pack re-download even when GPU detection fails", async () => {
  const { pickOnnxGpuBackend } = await load();
  const status = baseStatus({
    gpuInfo: { hasNvidiaGpu: false, cudaSupported: false, onnxCudaSupported: false },
    cuda: { ...baseStatus().cuda, needsUpdate: true },
  });
  assert.equal(pickOnnxGpuBackend(status), "cuda");
});

test("pickOnnxGpuBackend hides card when bundledGpu (ONNX_CUDA_LIB_DIR) is active", async () => {
  const { pickOnnxGpuBackend } = await load();
  const status = baseStatus({
    gpuInfo: { hasNvidiaGpu: true, cudaSupported: true, onnxCudaSupported: true },
    cuda: { ...baseStatus().cuda, bundledGpu: true },
  });
  assert.equal(pickOnnxGpuBackend(status), null);
});

test("pickOnnxGpuBackend picks DirectML on Windows with DX12 hardware GPU", async () => {
  const { pickOnnxGpuBackend } = await load();
  const status = baseStatus({
    platform: "win32",
    cuda: { ...baseStatus().cuda, supported: false },
    directml: { ...baseStatus().directml, supported: true, available: true, enabled: false },
  });
  assert.equal(pickOnnxGpuBackend(status), "dml");
});

test("pickOnnxGpuBackend returns null on macOS or unsupported hardware", async () => {
  const { pickOnnxGpuBackend } = await load();
  const mac = baseStatus({
    platform: "darwin",
    arch: "arm64",
    cuda: { ...baseStatus().cuda, supported: false },
  });
  assert.equal(pickOnnxGpuBackend(mac), null);
  assert.equal(pickOnnxGpuBackend(null), null);
});
