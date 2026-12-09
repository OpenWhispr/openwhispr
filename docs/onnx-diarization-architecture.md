# Unified ONNX Speaker Diarization & Boundary-Chunked Local ASR

This document explains OpenWhispr's unified ONNX speaker diarization pipeline, settled-horizon speaker-boundary chunking for local meeting ASR, crash-resumable background diarization jobs, and transcript UI refinements.

## Overview

Previously, live meeting speaker identification relied on Silero VAD silence pauses to cut turns and fell behind on continuous multi-speaker panels, while local meeting models without word timestamps (Cohere Transcribe 2 Nano & 2B, Parakeet, Whisper) flushed on a fixed timer that frequently merged two speakers into a single bubble. Post-recording diarization also ran only in-memory via `sherpa-onnx-diarize` on CPU without progress reporting or crash persistence.

This architecture reuses the **three ONNX models OpenWhispr already downloads** (`silero_vad.onnx`, `pyannote-segmentation-3-0`, and `3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`) inside the existing isolated `onnxWorker` utility process — **zero new model downloads** — and runs completely standalone on CPU today while exposing a clean GPU hook (`src/helpers/onnxSpawnEnv.js` + `onnxWorkerClient.setGpuOptionsResolver(...)`) for the Shared ONNX Runtime GPU Pack (PR #3687).

![Unified ONNX Speaker Diarization & Boundary-Chunked Local ASR Flow](./diagrams/onnx-diarization-flow.svg)

---

## 1. Live Diart-Style Streaming Diarization & Settled-Horizon Local ASR Chunking

```mermaid
flowchart LR
  SYS["System 24k PCM"] --> VAD["Silero VAD (fixed)"]
  SYS --> BUF["System Buffer"]
  VAD -->|speech| SEG["Pyannote Seg 3.0"]
  SEG -->|"settled horizon"| GATE["Horizon Gate <=9s"]
  SEG -->|"turn >=350ms"| SPLIT["Boundary Splitter"]
  GATE --> BUF
  SPLIT --> BUF
  BUF -->|"single-spk chunk"| ASR["Local ASR (Any)"]
  SEG -->|"clean frames"| CAM["CAM++ (onnxWorker)"]
  CAM --> HUNG["Hungarian Match"]
  HUNG --> UI["Transcript Chat"]
  ASR --> UI
  MIC["Mic 24k PCM"] --> AEC["Pre-ASR Echo Gate"]
  AEC -->|"clean mic"| ASR
```

### Key Live Design Decisions

1. **Silero VAD ORT 1.27 Metadata & LSTM Carry Fix (`src/helpers/liveSpeakerIdentifier.js`)**
   - `onnxruntime-node` 1.27+ returns `session.inputMetadata` as an **Array** (not a keyed map), which broke Silero VAD's shape probe and failed to carry `h`/`c` → `new_h`/`new_c` LSTM states across 512-sample windows.
   - `resolveVadIo(session)` now handles both Array and object metadata formats and preserves full LSTM state carry across windows, restoring real speech activity detection (83–92% speech vs. 0% false silence).

2. **Diart-Style Rolling Pyannote Segmentation (`src/helpers/pyannoteSegmentation.js`, `src/helpers/liveSpeakerIdentifier.js`)**
   - Maintains a rolling 10 s (`160,000`-sample) 16 kHz ring buffer and runs `pyannote-segmentation-3-0` in `onnxWorker` every `1.5 s` (GPU) or `2.0 s` (CPU), holding a `0.5 s` right-context margin (`PYANNOTE_RIGHT_CONTEXT_SECONDS`) before emitting settled turns.
   - Decodes the 7-class powerset output (`0 = silence`, `1..3 = single speakers s0..s2`, `4..6 = pairwise overlaps`) and extracts CAM++ embeddings **only from single-speaker non-overlapping frames** (`classes {1, 2, 3}`), preventing overlapping speech from poisoning speaker centroids.
   - Pads single-clip CAM++ fbank tensors to a fixed `T = 800` frames (`[1, 800, 80]`) to eliminate dynamic-shape cuDNN planner stalls when GPU acceleration is active.

3. **Constrained 1-to-1 (Hungarian / Cannot-Link) Matching**
   - `assignLocalToGlobalSpeakers(...)` solves exact 1-to-1 assignment across the `K <= 3` local speakers in each 10 s window so two speakers active in the same window can **never** collapse onto the same global speaker ID.
   - Live confirmation uses `PYANNOTE_AUTO_MATCH_THRESHOLD = 0.58`, candidate matching at `0.52`, and promotion after `>= 2` segments totalling `>= 3.0 s` (or `4.5 s` solo), updating centroids only on clean turns (`>= 1.5 s`, similarity `>= 0.68`).

4. **Settled-Horizon Gating & `350 ms` Speaker-Change Splitting (`src/helpers/meetingLocalChunk.js`, `src/helpers/ipcHandlers.js`)**
   - Polls local buffers every `LOCAL_CHUNK_POLL_MS = 500 ms`.
   - **Why settled-horizon gating matters**: Local ASR models without word timestamps (Cohere Nano, Cohere 2B, Parakeet, Whisper) produce one transcript bubble per audio chunk. Flushing on a blind timer swallowed the next speaker's opening sentence into the previous speaker's bubble before Pyannote had settled the turn change.
   - While live speaker identification is active, `pollLocalMeetingBuffers()` queries `liveSpeakerIdentifier.getSettledTimeSec()` and only flushes audio **at or before the settled horizon** (holding the unsettled tail up to `HARD_MAX_LOCAL_CHUNK_MS = 9000 ms` as a safety cap).
   - When `onSpeakerBoundary` fires with `reason === "speaker_change"`, `sliceAndEnqueueSystemBuffer(...)` cuts sample-accurately (`2`-byte aligned) with a low `MIN_SPEAKER_CHANGE_CHUNK_MS = 350 ms` minimum (and trims dead leading silence ahead of the boundary) so rapid back-and-forth exchanges become clean single-speaker bubbles.
   - Long single-speaker monologues cut at the quietest `50 ms` frame inside the trailing `1000 ms` window (`findQuietSplitPointMs`, `MIN_BOUNDARY_CHUNK_MS = 1500 ms`, `MAX_LOCAL_CHUNK_MS = 6000 ms`).
   - Under backpressure (`maxDepth = 4`), `coalesceLocalChunkQueue` merges **only adjacent chunks with the same audio source and same `speakerId`** — never across a speaker boundary — while preserving original entry object identity for self-hosted transient retry queues (`requeueSelfHostedEntries`).

5. **Pre-ASR Mic Echo Bleed Gate (`src/helpers/ipcHandlers.js`)**
   - Evaluates `shouldSuppressMicTranscriptSegment(chunk.startAt, chunk.endAt)` **before** invoking local or self-hosted ASR on `mic` chunks, skipping confirmed speaker-to-mic render bleed before decode rather than burning ~50% of local ASR capacity only to discard the text afterward.

---

## 2. Offline Refinement, Adaptive Merge Floor & Crash-Resumable Jobs

```mermaid
flowchart LR
  STOP["Stop / App Boot"] --> STORE["Job Store (PCM+JSON)"]
  STORE --> QUEUE["Single-Worker Queue"]
  QUEUE --> S1["1. Batched Pyannote"]
  S1 --> S2["2. Overlap-Free CAM++"]
  S2 --> S3["3. Complete-Link AHC"]
  S3 --> MERGE["Adaptive Merge Floor"]
  MERGE -->|"cannotLink + 0.12"| DB["SQLite + Names"]
  DB --> PILL["Progress Pill + UI"]
```

### Offline Pipeline Stages (`src/helpers/onnxOfflineDiarizer.js`, `src/helpers/diarization.js`)

1. **Stage 1 — Batched Pyannote Segmentation (`0% -> 45%`)**
   - Streams the 16 kHz mono WAV in 10 s windows (step `5.0 s`, `GPU_SEGMENTATION_BATCH_SIZE = 6` on GPU / `CPU_SEGMENTATION_BATCH_SIZE = 1` on CPU) through `onnxWorker`'s `segmentation.runBatch`.
   - Extracts overlap-free speaker snippets (`>= 0.75 s`) and records **cannot-link speaker pairs** whenever two local speakers co-occur inside the same 10 s window.

2. **Stage 2 — Precomputed-FFT Fbank + Batched CAM++ (`45% -> 85%`)**
   - `src/workers/speakerFbank.js` replaces the naïve DFT with a precomputed-twiddle radix-2 Cooley-Tukey FFT (`3.5×` faster, bit-identical output).
   - `src/workers/onnxWorker.js` batches CAM++ inference at fixed **`SPEAKER_GPU_BATCH_SIZE = 8`** (`[8, 800, 80]`) on GPU — keeping VRAM comfortably bounded alongside Cohere 2B on 8 GB GPUs — and automatically reloads the session on CPU (`retryOnCpu`) if a GPU OOM or EP execution error occurs.

3. **Stage 3 — Complete-Linkage AHC, Hanning Stitching & Adaptive Merge Floor (`85% -> 100%`)**
   - Clusters embeddings with **complete-linkage cosine AHC** (`clusterEmbeddingsAHC`, matching `sherpa-onnx` `HCLUST_METHOD_COMPLETE` and `diarizationPolicy.js`'s `0.60–0.70` duration-ramped thresholds).
   - Stitches overlapping window frame votes with a Hanning window, reuses precomputed cluster centroids (eliminating the redundant second-pass embedding extraction), and runs `mergeClustersByVoice(...)` with:
     - `ONNX_VOICE_MERGE_SIMILARITY = 0.65` (higher than the legacy sherpa `0.50` bar because ONNX clusters are already globally AHC-clustered on overlap-free embeddings), and
     - **Adaptive `cannotLinkPairs` floor**: computes the maximum centroid cosine similarity among speaker clusters known to co-occur in the same window (`cannotLinkPairs`) and raises the post-AHC merge threshold to `Math.max(0.65, maxCannotLinkSim + 0.12)` (`CANNOT_LINK_FLOOR_MARGIN = 0.12`). This prevents broadcast/podcast shared room-tone floors from collapsing 5 distinct speakers down into 2.
   - If `onnxOfflineDiarizer` is unavailable, `src/helpers/diarization.js` falls back cleanly to `sherpa-onnx-diarize` with multi-threaded `--segmentation.num-threads` and `--embedding.num-threads` (2–4 threads).

4. **Crash-Resumable Persistence & Single-Worker Queue (`src/helpers/diarizationJobStore.js`)**
   - On meeting stop, `DiarizationJobStore` persists `<userData>/pending-diarization/<jobId>.json` + `<jobId>.pcm` atomically via temp-file rename.
   - `DiarizationJobQueue` runs one offline job at a time and broadcasts `meeting-diarization-progress` (`{ jobId, sessionId, noteId, stage, percent, resumed }`) to all open windows.
   - On app startup (`main.js` → `ipcHandlers.resumePendingDiarizationJobs()`), interrupted jobs are pruned if older than 7 days or `>= 3` attempts, and surviving jobs automatically resume. If the original note window closed or the app restarted, `_persistBackgroundDiarizationToDb(...)` merges refined speaker IDs/embeddings directly into SQLite while preserving user-renamed speaker mappings, then deletes the `.pcm`/`.json` files.

---

## 3. Transcript UI & UX Improvements

- **`Auto` Speaker Stepper (`src/components/notes/MeetingTranscriptChat.tsx`)**: Displays `Auto` (`notes.speaker.pill.autoCount`) until the user explicitly adjusts the stepper or calendar attendees populate a count, removing the misleading `"assuming 2 — adjust if more"` hint.
- **Periodic Speaker Labels**: Repeats speaker headers every `REPEAT_SPEAKER_LABEL_INTERVAL = 5` consecutive bubbles or after `REPEAT_SPEAKER_LABEL_ELAPSED_SEC = 45` seconds elapsed during long monologues so scrolling long notes always shows who is speaking.
- **Live & Resumed Diarization Progress Pill**: Hydrates active/resumed jobs via `getPendingDiarizationJobs` (`hydratePendingDiarizationJobs` in `meetingRecordingStore.ts`) and renders stage text (`stageQueued`, `stageResuming`, `stagePreparing`, `stageSegmenting`, `stageEmbedding`, `stageClustering`, `stageMatching`, `finalizing`), percentage, and an accessible `role="progressbar"` styled with `#2649` theme tokens (`bg-surface-tertiary`, `bg-brand-solid`, `text-secondary`) across all 11 locales.

---

## 4. Standalone CPU Execution & Shared ONNX GPU Pack Integration

- **Standalone today**: Without any GPU pack installed, `onnxWorkerClient` runs on CPU (`executionProviders: ["cpu"]`), with full live Pyannote + CAM++ diarization, boundary-chunked local ASR, offline ONNX diarization, crash resumption, and UI progress.
- **GPU Pack hook (PR #3687)**: `src/helpers/onnxSpawnEnv.js` (byte-identical to PR #3687) and `onnxWorkerClient.setGpuOptionsResolver(...)` + `onnxWorkerClient.syncGpuPreference()` allow PR #3687's Shared ONNX Runtime GPU Pack (CUDA on Linux/Windows, DirectML on Windows) to accelerate `onnxWorker` with a minimal ~15-line wiring in `main.js` / `ipcHandlers.js` and zero merge conflicts.
- **Verified combined GPU performance (Linux RTX 2070 8 GB, CUDA 13.0 / cuDNN 9.13)**: ~33–35 s per hour of audio (>100× real time) offline, 11.1× real time live streaming, 151 MiB VRAM for Pyannote + CAM++ (~1.16 GiB total with Cohere Nano, ~4.49 GiB total with Cohere 2B).
