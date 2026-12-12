# Shared ONNX Runtime GPU Pack Architecture

OpenWhispr runs both **[Cohere Transcribe 2 Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano)** (`cohere-transcribe-2.0-nano`, 450M) and **[Cohere Transcribe 2B](https://huggingface.co/CohereLabs/cohere-transcribe-2.0)** (`cohere-transcribe-2.0`, 2B, added upstream in `#3704`) locally on the bundled `onnxruntime-node` runtime inside an isolated Electron `utilityProcess`.

A single **Shared ONNX Runtime GPU Pack** accelerates ONNX workloads without bundling gigabytes of CUDA libraries in the default desktop installer:

- **Linux (`x86_64` + NVIDIA GPU):** Downloads six pinned CUDA 13.0 / cuDNN 9.13 PyPI wheels on demand, verifies every SHA-256 checksum, extracts the `.so` libraries with SONAME symlinks into `userData/onnx-cuda/`, and launches the worker with `CUDAExecutionProvider`. **Verified end-to-end on Ubuntu with an NVIDIA GeForce RTX 2070 (OpenWhispr `1.12.6` packaged build).**
- **Windows (`x64` + DX12 GPU):** Uses the DirectML execution provider (`DmlExecutionProvider`) already bundled in `onnxruntime-node`, exposed as an opt-in toggle in Settings with no extra download. Nano and 2B completed transcription in the Electron worker on Windows 10 with an RTX 2070.
- **macOS (`arm64`) / CPU fallback:** Runs on `CPUExecutionProvider` (`darwin/x64` remains gated because `onnxruntime-node` 1.24+ ships no Intel macOS prebuilt binding).

---

## System Overview (Mermaid)

```mermaid
flowchart TB
  subgraph Renderer["1. Renderer (React 19 / TypeScript)"]
    PICKER["TranscriptionModelPicker.tsx"]
    CARD["TranscriptionGpuCard.tsx<br/>(Whisper + ONNX GPU Card)"]
    HOOKS["useGpuBannerAvailability.ts<br/>useMainProcessNotifications.tsx"]
  end

  subgraph Bridge["2. Preload IPC Bridge (preload.js · electron.ts)"]
    IPC["get-onnx-gpu-status · download/cancel/delete-onnx-cuda-pack<br/>set-onnx-dml-enabled · onnx-gpu-retry · fallback/status events"]
  end

  subgraph Main["3. Electron Main Process"]
    HANDLERS["ipcHandlers.js · environment.js<br/>onnxGpuUpgradeReset.js"]
    PACK["onnxCudaManager.js<br/>gpuDetection.js (SM>=7.5, R580+ / DX12)"]
    SERVER["parakeet.js · parakeetServer.js<br/>cohereOnnxServer.js · onnxSpawnEnv.js<br/>onnxGpuFailureReason.js"]
  end

  subgraph Worker["4. Isolated utilityProcess (cohereOnnxWorker.js)"]
    SESS["buildSessionOptions(cuda | dml | cpu)<br/>Parallel Session Load + Warm-up (#3704)"]
    CUDA["CUDA EP (Linux)<br/>6 pinned PyPI wheels"]
    DML["DirectML EP (Windows)<br/>bundled opt-in toggle"]
    CPU["CPU EP<br/>auto fallback + macOS"]
  end

  PICKER --> CARD
  CARD --> IPC
  HOOKS --> IPC
  IPC --> HANDLERS
  HANDLERS --> PACK
  HANDLERS --> SERVER
  PACK -->|"cudaLibDir + GPU UUID"| SERVER
  SERVER -->|"LD_LIBRARY_PATH / CUDA_VISIBLE_DEVICES"| SESS
  SESS --> CUDA
  SESS --> DML
  SESS --> CPU
  SESS -.->|"on GPU failure: classify + CPU respawn"| SERVER
```

## Detailed System Architecture

![Shared ONNX Runtime GPU Pack Architecture](diagrams/onnx-gpu-architecture.svg)

## Runtime, Fallback & Recovery Workflow

![Shared ONNX Runtime GPU Pack Runtime, Fallback, and Recovery Workflow](diagrams/onnx-gpu-workflow.svg)

---

## Platform & Hardware Requirements

| Platform       | Backend  | Detection Gate                                                                                  | Install Artifact                                                                           | Status                                         |
| -------------- | -------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| Linux `x86_64` | CUDA     | `detectNvidiaGpu()` — NVIDIA GPU with compute capability `>= 7.5` (Turing+) and driver `>= 580` | 6 pinned PyPI wheels (~1.14 GB) extracted to `userData/onnx-cuda/` (`cu13.0-cudnn9.13-v1`) | Verified (Ubuntu RTX 2070)                     |
| Windows `x64`  | DirectML | `detectDirectMlGpu()` — DX12-capable GPU + bundled DirectML EP (`isDirectMlBundled()`)          | Bundled with `onnxruntime-node` (opt-in toggle, no extra download)                         | Verified (Windows 10 RTX 2070, Nano and 2B)    |
| macOS `arm64`  | CPU      | Default `CPUExecutionProvider`                                                                  | Bundled `onnxruntime-node`                                                                 | Supported                                      |
| macOS `x64`    | —        | Gated (`isOnnxRuntimeBindingAvailable()` returns `false`)                                       | No `onnxruntime-node` 1.24+ prebuilt binding                                               | Unsupported (falls back to Whisper / Parakeet) |

### DirectML reshape handling

In ONNX Runtime 1.27.0, DirectML copies an inferred dimension (`-1`) literally when a Reshape has `allowzero=1`. This breaks the encoder's `node_view` during inference and can prevent the decoder from loading. ONNX disallows combining a literal zero with an inferred dimension when `allowzero=1`, so setting `allowzero=0` preserves valid shapes on nodes whose target always contains `-1`. [DirectML reshape implementation](https://github.com/microsoft/onnxruntime/blob/v1.27.0/onnxruntime/core/providers/dml/OperatorAuthorHelper/OperatorHelper.cpp) · [ONNX Reshape specification](https://onnx.ai/onnx/operators/onnx__Reshape.html)

The Windows worker applies the change in memory when a graph matches a known SHA-256 digest, verifies the resulting digest, and loads external weights from the model directory. For new exports, run `python scripts/generate-cohere-dml-reshapes.py <nano-bundle-dir> <2b-bundle-dir>` with the Python `onnx` package and the repository's JavaScript dependencies installed. The generator identifies qualifying attributes and writes the offsets and checksums used by the worker.

### Pinned Linux CUDA 13.0 / cuDNN 9.13 Wheels (`src/helpers/onnxCudaManager.js`)

Only `libcuda.so.1` is loaded from the host NVIDIA driver. Every other shared library needed by `libonnxruntime_providers_cuda.so` (verified via `readelf -d`) comes from these six SHA-256-pinned PyPI wheels (`files.pythonhosted.org`, documented in `docs/network-allowlist.md`):

| PyPI Package          | Version     | Compressed Size | Provided SONAME(s)                     |
| --------------------- | ----------- | --------------- | -------------------------------------- |
| `nvidia-cuda-runtime` | `13.0.96`   | 2.2 MB          | `libcudart.so.13`                      |
| `nvidia-cublas`       | `13.1.0.3`  | 423.1 MB        | `libcublas.so.13`, `libcublasLt.so.13` |
| `nvidia-curand`       | `10.4.0.35` | 59.5 MB         | `libcurand.so.10`                      |
| `nvidia-cufft`        | `12.0.0.61` | 214.1 MB        | `libcufft.so.12`                       |
| `nvidia-cuda-nvrtc`   | `13.0.88`   | 90.2 MB         | `libnvrtc.so.13`                       |
| `nvidia-cudnn-cu13`   | `9.13.0.50` | 348.6 MB        | `libcudnn.so.9`                        |

Install safety guarantees:

- Pre-flight disk space check (`2.5x` multiplier) and stale download cleanup.
- Resumable per-wheel downloads with cancellation support (`cancel-onnx-cuda-download`).
- Strict ZIP entry path validation and per-file SHA-256 verification before extraction.
- Atomic directory swap with `.pack-manifest.json` version tracking (`PACK_VERSION = "cu13.0-cudnn9.13-v1"`).
- Power-user overrides: `ONNX_CUDA_LIB_DIR` points to a custom library directory; a `.custom-build` sentinel inside `userData/onnx-cuda/` prevents auto-overwrite or update prompts.

---

## Process Isolation, Shared Spawn Contract & Automatic Fallback

1. **Strict execution providers (preserving `#3704` optimizations):** `buildSessionOptions(provider, manifest)` in `src/workers/cohereOnnxWorker.js` preserves upstream `#3704`'s parallel session loading, `graphOptimizationLevel` (`"all"` for Nano, `"basic"` for 2B), CPU `enableCpuMemArena` tuning, and warm-up pass while passing `[{ name: "cuda", deviceId: 0 }]` or `[{ name: "dml", deviceId: 0 }]` (with `enableMemPattern: false` on DirectML) **without** appending `"cpu"`. If GPU initialization fails, ORT throws explicitly instead of silently running on CPU while the UI claims GPU acceleration.
2. **Shared spawn-environment helper (`src/helpers/onnxSpawnEnv.js`):** `buildOnnxWorkerSpawnEnv({ cudaLibDir, gpuUuid })` builds `LD_LIBRARY_PATH`, `CUDA_DEVICE_ORDER=PCI_BUS_ID`, and optional `CUDA_VISIBLE_DEVICES` (from `TRANSCRIPTION_GPU_UUID`) so both `CohereOnnxServer` and any future ONNX `utilityProcess` worker (such as local speaker diarization) share one deterministic environment contract. Because `ld.so` reads `LD_LIBRARY_PATH` only at process launch, `CohereOnnxServer` automatically respawns its worker whenever `cudaLibDir` or `gpuUuid` changes.
3. **Failure classification & automatic CPU fallback:** When a GPU load, inference, or worker process fails, `CohereOnnxServer` inspects the error message, the 64-line stderr ring buffer, exit code, and signal through `extractOnnxGpuFailureReason()` (`src/helpers/onnxGpuFailureReason.js`). It classifies missing `.so` libraries, `CUDA failure` / `cudaError*`, `CUDNN_STATUS_*`, DirectML / DXGI `0x887A*` device errors, and OOM (`bad_alloc` / `E_OUTOFMEMORY`), sanitizes home paths and control characters into a single LTR-safe line, persists `ONNX_GPU_FAILED` and `ONNX_GPU_FAILED_REASON_{CUDA,DML}`, respawns on `["cpu"]` to finish the dictation, and emits `onnx-gpu-fallback-notification` so the renderer displays a toast and updates the Settings card.
4. **Upgrade reset:** On launch (`main.js`), `resetOnnxGpuFailureOnUpgrade()` (`src/helpers/onnxGpuUpgradeReset.js`) compares `app.getVersion()` with `userData/.onnx-gpu-retry-version`. When the app upgrades, remembered GPU failures are cleared once so driver or ONNX Runtime improvements automatically get a fresh attempt.
5. **Unified GPU Settings card (`src/components/TranscriptionGpuCard.tsx`):** Extracts the Whisper GPU card and adds Cohere ONNX GPU support using the same `usePanelVisible()` visibility gating and `gpuRequests` race guards (`#3697`) and design tokens (`#2649`).

---

## IPC Contract & Persisted `.env` Keys

### Preload / Main IPC (`preload.js`, `src/helpers/ipcHandlers.js`, `src/types/electron.ts`)

| Direction       | Channel                          | Purpose                                                                                              |
| --------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Invoke          | `get-onnx-gpu-status`            | Returns hardware info, CUDA pack status, DirectML toggle state, active provider, and failure reasons |
| Invoke          | `download-onnx-cuda-pack`        | Stops worker, downloads & verifies the 6 Linux CUDA/cuDNN wheels, enables CUDA, and restarts         |
| Invoke          | `cancel-onnx-cuda-download`      | Aborts an in-flight CUDA pack download                                                               |
| Invoke          | `delete-onnx-cuda-pack`          | Stops worker, removes `userData/onnx-cuda/`, clears `ONNX_CUDA_ENABLED`, and reloads on CPU          |
| Invoke          | `set-onnx-dml-enabled`           | Toggles `ONNX_DML_ENABLED` on Windows, clears DML failure state, and restarts                        |
| Invoke          | `onnx-gpu-retry`                 | Clears session failures, GPU proofs, and persisted failure flags, then restarts on GPU               |
| Event (Main→UI) | `onnx-cuda-download-progress`    | `{ downloadedBytes, totalBytes, percentage }`                                                        |
| Event (Main→UI) | `onnx-gpu-fallback-notification` | `{ backend: "cuda" \| "dml" }` — triggers fallback toast in `useMainProcessNotifications.tsx`        |
| Event (Main→UI) | `onnx-gpu-status-changed`        | Prompts `TranscriptionGpuCard.tsx` and `useGpuBannerAvailability.ts` to refresh                      |

### Persisted `.env` Keys (`src/helpers/environment.js`)

- `ONNX_CUDA_ENABLED` — `"true"` / `"false"` (Linux CUDA pack enablement)
- `ONNX_DML_ENABLED` — `"true"` (Windows DirectML opt-in toggle)
- `ONNX_GPU_FAILED` — comma-separated failed backends (`cuda`, `dml`)
- `ONNX_GPU_FAILED_REASON_CUDA` / `ONNX_GPU_FAILED_REASON_DML` — sanitized single-line diagnostic rendered with `dir="ltr"`
- `TRANSCRIPTION_GPU_UUID` — optional GPU UUID for multi-GPU pinning (`CUDA_VISIBLE_DEVICES`)

---

## File Map

| Area            | Key Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main / GPU Pack | `src/helpers/onnxCudaManager.js`, `src/helpers/onnxSpawnEnv.js`, `src/utils/gpuDetection.js`, `src/helpers/onnxGpuFailureReason.js`, `src/helpers/onnxGpuUpgradeReset.js`, `src/helpers/environment.js`, `main.js`                                                                                                                                                                                                                                                                                            |
| Worker & Host   | `src/workers/cohereOnnxWorker.js`, `src/workers/cohereDirectMlSession.js`, `src/workers/cohereDmlReshapes.json`, `src/helpers/cohereOnnxServer.js`, `src/helpers/parakeet.js`, `src/helpers/parakeetServer.js`                                                                                                                                                                                                                                                                                                |
| IPC & Bridge    | `src/helpers/ipcHandlers.js`, `preload.js`, `src/types/electron.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Renderer UI     | `src/components/TranscriptionGpuCard.tsx`, `src/components/TranscriptionModelPicker.tsx`, `src/utils/onnxGpuPack.ts`, `src/utils/gpuBannerPolicy.ts`, `src/hooks/useGpuBannerAvailability.ts`, `src/hooks/useMainProcessNotifications.tsx`, `src/locales/*/translation.json`                                                                                                                                                                                                                                  |
| Tests           | `test/helpers/cohereOnnxGpu.test.js`, `test/helpers/cohereOnnxLocalModel.test.js`, `test/helpers/onnxCudaManager.test.js`, `test/helpers/onnxGpuFailureReason.test.js`, `test/helpers/onnxGpuUpgradeReset.test.js`, `test/helpers/onnxGpuIpc.test.js`, `test/helpers/gpuDetection.test.js`, `test/components/onnxGpuCard.test.js`, `test/components/modelGpuStatusLifecycle.test.js`, `test/utils/onnxGpuPack.test.js`, `test/hooks/gpuBannerAvailability.test.js`, `test/hooks/onnxGpuFallbackToast.test.js` |

---

## Verification & Testing Guide

### Automated checks

```bash
# Quality gate (registry verify, ESLint, Prettier, TypeScript) and i18n
npm run quality-check
npm run i18n:check

# Focused ONNX GPU, Cohere worker/server, IPC, lifecycle, and UI test suites
ELECTRON_OVERRIDE_DIST_PATH=/tmp node --import tsx --test \
  test/helpers/cohereOnnxGpu.test.js \
  test/helpers/cohereOnnxLocalModel.test.js \
  test/helpers/onnxCudaManager.test.js \
  test/helpers/onnxGpuFailureReason.test.js \
  test/helpers/onnxGpuUpgradeReset.test.js \
  test/helpers/onnxGpuIpc.test.js \
  test/helpers/gpuDetection.test.js \
  test/components/onnxGpuCard.test.js \
  test/components/modelGpuStatusLifecycle.test.js \
  test/components/gpuFailureReasonCard.test.js \
  test/components/directionalContentPolicy.test.js \
  test/utils/onnxGpuPack.test.js \
  test/utils/gpuBannerPolicy.test.js \
  test/hooks/gpuBannerAvailability.test.js \
  test/hooks/onnxGpuFallbackToast.test.js
```

### Manual verification checklist

- **Linux NVIDIA (verified on Ubuntu + RTX 2070):**
  1. Open **Settings → Transcription → Local → Cohere** and download **Cohere Transcribe 2 Nano** and/or **Cohere Transcribe 2B**.
  2. Click **Enable CUDA** on the GPU card; verify download progress, extraction to `userData/onnx-cuda/`, and status transition to **CUDA acceleration active**.
  3. Dictate and confirm GPU transcription completes cleanly and survives switching between Nano and 2B.
  4. Verify **Remove** deletes `userData/onnx-cuda/` and falls back cleanly to CPU.
- **Windows DirectML settings and dictation checks:**
  1. Open **Settings → Transcription → Local → Cohere** on a DX12-capable Windows machine.
  2. Confirm the GPU card offers the bundled **Enable DirectML** toggle without downloading external wheels.
  3. Toggle DirectML on, dictate with **Cohere Transcribe 2 Nano** and **Cohere Transcribe 2B**, verify status reaches **DirectML acceleration active**, and verify disabling or simulating a DirectML failure falls back cleanly to CPU with a toast and LTR diagnostic reason.
