import type { OnnxGpuStatus } from "../types/electron";

export type OnnxGpuBackend = "cuda" | "dml";

// Which GPU backend the shared ONNX card describes (Cohere Transcribe 2 Nano & 2B).
// Main's `inUse` pick comes first so Remove/Disable and Retry always act on the
// backend main runs or remembers as failed. On Linux x64, NVIDIA cards below the
// CUDA 13 floor (sm_75 / R580) are never offered the CUDA pack. On Windows,
// bundled DirectML is offered on any DirectX 12 hardware GPU.
export function pickOnnxGpuBackend(
  status: OnnxGpuStatus | null | undefined
): OnnxGpuBackend | null {
  if (!status) return null;
  if (status.cuda?.inUse) return "cuda";
  if (status.directml?.inUse) return "dml";

  const cudaEligible =
    !!status.cuda?.supported &&
    !!status.gpuInfo?.hasNvidiaGpu &&
    !!status.gpuInfo?.onnxCudaSupported;
  const cudaBelowFloor =
    !!status.cuda?.supported &&
    !!status.gpuInfo?.hasNvidiaGpu &&
    !status.gpuInfo?.onnxCudaSupported;

  if (cudaEligible && status.cuda?.downloaded) return "cuda";
  if (status.directml?.available && status.directml?.enabled) return "dml";
  if (status.cuda?.needsUpdate && !cudaBelowFloor) return "cuda";
  if (status.cuda?.bundledGpu) return null;
  if (cudaEligible) return "cuda";
  if (status.directml?.available) return "dml";
  return null;
}
